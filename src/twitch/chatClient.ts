import tls, { TLSSocket } from 'node:tls';
import { TwitchTokenManager } from './auth';
import type { ChatMessage } from './types';
import logger from '../util/logger';

type MessageHandler = (channel: string, user: string, text: string, message: ChatMessage) => void | Promise<void>;
type ChannelHandler = (channel: string, user: string) => void | Promise<void>;
type QueuedLine = { line: string; resolve: () => void; reject: (error: Error) => void };
type IrcMessage = { tags: Record<string, string>; prefix: string; command: string; params: string[]; trailing: string };

/** Parse Twitch's IRC tags, prefix, command, parameters, and trailing message. */
function parseIrcLine(line: string): IrcMessage | null {
	let rest = line;
	const tags: Record<string, string> = {};
	if (rest.startsWith('@')) {
		const end = rest.indexOf(' ');
		if (end === -1) return null;
		for (const tag of rest.slice(1, end).split(';')) {
			const [key, ...valueParts] = tag.split('=');
			if (key) tags[key] = valueParts.join('=').replace(/\\s/g, ' ').replace(/\\:/g, ';').replace(/\\\\/g, '\\');
		}
		rest = rest.slice(end + 1);
	}
	let prefix = '';
	if (rest.startsWith(':')) {
		const end = rest.indexOf(' ');
		if (end === -1) return null;
		prefix = rest.slice(1, end);
		rest = rest.slice(end + 1);
	}
	const trailingIndex = rest.indexOf(' :');
	const head = trailingIndex === -1 ? rest : rest.slice(0, trailingIndex);
	const trailing = trailingIndex === -1 ? '' : rest.slice(trailingIndex + 2);
	const parts = head.split(' ').filter(Boolean);
	const command = parts.shift();
	if (!command) return null;
	return { tags, prefix, command: command.toUpperCase(), params: parts, trailing };
}

function badge(tags: Record<string, string>, name: string): boolean {
	return (tags['badges'] ?? '').split(',').some(value => value.startsWith(`${name}/`));
}

/**
 * Owns the secure IRC connection, reconnect lifecycle, channel membership,
 * incoming event dispatch, and rate-limited outgoing chat queue.
 */
export class TwitchChatClient {
	private socket: TLSSocket | null = null;
	private buffer = '';
	private connecting = false;
	private connected = false;
	private stopped = false;
	private retryCount = 0;
	private reconnectTimer: NodeJS.Timeout | null = null;
	private sendTimer: NodeJS.Timeout | null = null;
	private readonly channels = new Set<string>();
	private readonly queue: QueuedLine[] = [];
	private readonly messageHandlers: MessageHandler[] = [];
	private readonly joinHandlers: ChannelHandler[] = [];
	private readonly partHandlers: ChannelHandler[] = [];
	private readonly authFailureHandlers: Array<(message: string, retryCount: number) => void> = [];

	constructor(private readonly auth: TwitchTokenManager, initialChannels: string[] = []) {
		for (const channel of initialChannels) this.channels.add(this.normalizeChannel(channel));
	}

	get isConnected(): boolean {
		return this.connected && this.socket !== null && !this.socket.destroyed;
	}

	onMessage(handler: MessageHandler): void { this.messageHandlers.push(handler); }
	onJoin(handler: ChannelHandler): void { this.joinHandlers.push(handler); }
	onPart(handler: ChannelHandler): void { this.partHandlers.push(handler); }
	onAuthenticationFailure(handler: (message: string, retryCount: number) => void): void { this.authFailureHandlers.push(handler); }

	connect(): void {
		this.stopped = false;
		this.openSocket();
	}

	private openSocket(): void {
		if (this.stopped || this.connecting) return;
		this.connecting = true;
		const socket = tls.connect({ host: 'irc.chat.twitch.tv', port: 6697, servername: 'irc.chat.twitch.tv' });
		this.socket = socket;
		socket.setEncoding('utf8');
		socket.once('secureConnect', () => {
			void this.authenticate(socket).catch(error => {
				logger.error('Failed to authenticate Twitch IRC connection', error);
				socket.destroy();
			});
		});
		socket.on('data', data => this.consume(String(data)));
		socket.on('error', error => logger.warn('Twitch IRC socket error', error));
		socket.once('close', () => {
			if (this.socket === socket) this.socket = null;
			this.connecting = false;
			this.connected = false;
			if (this.sendTimer) clearTimeout(this.sendTimer);
			this.sendTimer = null;
			if (!this.stopped) this.scheduleReconnect();
		});
	}

	private async authenticate(socket: TLSSocket): Promise<void> {
		const credentials = await this.auth.getChatCredentials();
		if (this.socket !== socket || socket.destroyed) return;
		socket.write('CAP REQ :twitch.tv/tags twitch.tv/commands twitch.tv/membership\r\n');
		socket.write(`PASS oauth:${credentials.accessToken}\r\n`);
		socket.write(`NICK ${credentials.login}\r\n`);
	}

	private consume(chunk: string): void {
		this.buffer += chunk;
		const lines = this.buffer.split(/\r\n/);
		this.buffer = lines.pop() ?? '';
		for (const line of lines) {
			if (!line) continue;
			const parsed = parseIrcLine(line);
			if (parsed) void this.handleMessage(parsed);
		}
	}

	private async handleMessage(message: IrcMessage): Promise<void> {
		if (message.command === 'PING') {
			this.writeRaw(`PONG :${message.trailing || message.params[0] || 'tmi.twitch.tv'}`);
			return;
		}
		if (message.command === '001') {
			this.connecting = true;
			this.connected = true;
			this.retryCount = 0;
			for (const channel of this.channels) this.writeRaw(`JOIN #${channel}`);
			this.flushQueue();
			return;
		}
		if (message.command === 'RECONNECT') {
			this.socket?.end();
			return;
		}
		if (message.command === 'NOTICE' || message.command === '464' || message.command === 'ERROR') {
			const reason = message.trailing || message.params.join(' ');
			if (message.tags['msg-id']?.includes('auth') || message.command === '464') {
				for (const handler of this.authFailureHandlers) handler(reason, this.retryCount);
			}
			logger.warn('Twitch IRC notice', { command: message.command, reason });
			return;
		}

		const channel = message.params[0]?.replace(/^#/, '').toLowerCase();
		if (!channel) return;
		const user = message.prefix.split('!')[0]?.toLowerCase() ?? '';
		if (message.command === 'JOIN') {
			for (const handler of this.joinHandlers) await this.invoke(handler, channel, user);
			return;
		}
		if (message.command === 'PART') {
			for (const handler of this.partHandlers) await this.invoke(handler, channel, user);
			return;
		}
		if (message.command !== 'PRIVMSG') return;

		const tags = message.tags;
		const chatMessage: ChatMessage = {
			id: tags['id'] ?? '',
			channelId: tags['room-id'] ?? '',
			channelName: channel,
			text: message.trailing,
			userInfo: {
				userId: tags['user-id'] ?? '',
				userName: tags['login'] ?? user,
				displayName: tags['display-name'] ?? user,
				isMod: tags['mod'] === '1',
				isBroadcaster: badge(tags, 'broadcaster'),
				isSubscriber: tags['subscriber'] === '1' || badge(tags, 'subscriber'),
				isVip: badge(tags, 'vip'),
				isFounder: badge(tags, 'founder'),
				isFirstMessage: tags['first-msg'] === '1',
			},
		};
		for (const handler of this.messageHandlers) {
			await this.invoke(handler, channel, chatMessage.userInfo.userName, chatMessage.text, chatMessage);
		}
	}

	private async invoke<T extends unknown[]>(handler: (...args: T) => void | Promise<void>, ...args: T): Promise<void> {
		try {
			await handler(...args);
		} catch (error) {
			logger.error('Twitch IRC event handler failed', error);
		}
	}

	private scheduleReconnect(): void {
		if (this.reconnectTimer || this.stopped) return;
		this.retryCount++;
		const delay = Math.min(60_000, 1_000 * (2 ** Math.min(this.retryCount - 1, 6)));
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			this.openSocket();
		}, delay);
	}

	private normalizeChannel(channel: string): string {
		const normalized = channel.trim().replace(/^#/, '').toLowerCase();
		if (!/^[a-z0-9_]{1,25}$/.test(normalized)) throw new Error(`Invalid Twitch channel name: ${channel}`);
		return normalized;
	}

	private writeRaw(line: string): void {
		if (this.socket && !this.socket.destroyed) this.socket.write(`${line}\r\n`);
	}

	private enqueue(line: string): Promise<void> {
		if (!this.isConnected) return Promise.reject(new Error('Twitch IRC is not connected'));
		return new Promise<void>((resolve, reject) => {
			this.queue.push({ line, resolve, reject });
			this.flushQueue();
		});
	}

	private flushQueue(): void {
		const socket = this.socket;
		if (this.sendTimer || !this.connected || !socket || socket.destroyed || this.queue.length === 0) return;
		const next = this.queue.shift();
		if (!next) return;
		socket.write(`${next.line}\r\n`, error => {
			if (error) {
				next.reject(error);
				return;
			}
			next.resolve();
			this.sendTimer = setTimeout(() => {
				this.sendTimer = null;
				this.flushQueue();
			}, 1600);
		});
	}

	async join(channel: string): Promise<void> {
		const normalized = this.normalizeChannel(channel);
		if (this.channels.has(normalized)) return;
		this.channels.add(normalized);
		if (this.isConnected) this.writeRaw(`JOIN #${normalized}`);
	}

	async part(channel: string): Promise<void> {
		const normalized = this.normalizeChannel(channel);
		this.channels.delete(normalized);
		if (this.isConnected) this.writeRaw(`PART #${normalized}`);
	}

	async say(channel: string, message: string): Promise<void> {
		const normalized = this.normalizeChannel(channel);
		const cleanMessage = message.replace(/[\r\n]/g, ' ');
		if (Buffer.byteLength(cleanMessage, 'utf8') > 450) throw new Error('Twitch chat message exceeds the 450-byte safety limit');
		return this.enqueue(`PRIVMSG #${normalized} :${cleanMessage}`);
	}

	async action(channel: string, message: string): Promise<void> {
		const normalized = this.normalizeChannel(channel);
		const cleanMessage = message.replace(/[\r\n]/g, ' ');
		if (Buffer.byteLength(cleanMessage, 'utf8') > 440) throw new Error('Twitch chat action exceeds the 440-byte safety limit');
		return this.enqueue(`PRIVMSG #${normalized} :\u0001ACTION ${cleanMessage}\u0001`);
	}

	reconnect(): void {
		this.socket?.destroy();
	}

	async quit(channel?: string): Promise<void> {
		if (channel) return this.part(channel);
		return this.disconnect();
	}

	async disconnect(): Promise<void> {
		this.stopped = true;
		if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
		if (this.sendTimer) clearTimeout(this.sendTimer);
		this.reconnectTimer = null;
		this.sendTimer = null;
		for (const line of this.queue.splice(0)) line.reject(new Error('Twitch IRC client disconnected'));
		const socket = this.socket;
		this.socket = null;
		this.connecting = false;
		this.connected = false;
		if (socket && !socket.destroyed) {
			socket.write('QUIT\r\n');
			socket.end();
		}
	}
}
