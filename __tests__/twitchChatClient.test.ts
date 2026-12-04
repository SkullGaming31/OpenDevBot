import { EventEmitter } from 'node:events';
import tls, { TLSSocket } from 'node:tls';
import { TwitchChatClient } from '../src/twitch/chatClient';
import type { ChatMessage } from '../src/twitch/types';
import type { TwitchTokenManager } from '../src/twitch/auth';

class FakeTlsSocket extends EventEmitter {
	destroyed = false;
	readonly writes: string[] = [];

	setEncoding(_encoding: string): this {
		return this;
	}

	write(data: string, callback?: (error?: Error | null) => void): boolean {
		this.writes.push(data);
		callback?.();
		return true;
	}

	end(): this {
		this.destroyed = true;
		this.emit('close');
		return this;
	}

	destroy(): this {
		this.destroyed = true;
		this.emit('close');
		return this;
	}
}

describe('native Twitch IRC client', () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});

	test('authenticates, responds to IRC messages, and emits normalized chat DTOs', async () => {
		const socket = new FakeTlsSocket();
		jest.spyOn(tls, 'connect').mockReturnValue(socket as unknown as TLSSocket);
		const auth = {
			getChatCredentials: jest.fn().mockResolvedValue({ accessToken: 'irc-token', login: 'opendevbot' }),
		} as unknown as TwitchTokenManager;
		const client = new TwitchChatClient(auth, ['canadiendragon']);
		let received: ChatMessage | undefined;
		client.onMessage((_channel, _user, _text, message) => { received = message; });

		client.connect();
		socket.emit('secureConnect');
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(socket.writes).toContain('PASS oauth:irc-token\r\n');
		expect(socket.writes).toContain('NICK opendevbot\r\n');

		socket.emit('data', ':tmi.twitch.tv 001 opendevbot :Welcome\r\n');
		expect(client.isConnected).toBe(true);
		expect(socket.writes).toContain('JOIN #canadiendragon\r\n');
		socket.emit('data', 'PING :tmi.twitch.tv\r\n');
		socket.emit('data', '@badges=moderator/1;mod=1;subscriber=1;display-name=Viewer;user-id=42;room-id=31124455;id=msg-1;login=viewer :viewer!viewer@viewer.tmi.twitch.tv PRIVMSG #canadiendragon :hello there\r\n');
		await new Promise<void>(resolve => setImmediate(resolve));

		expect(socket.writes).toContain('PONG :tmi.twitch.tv\r\n');
		expect(received).toMatchObject({
			id: 'msg-1',
			channelId: '31124455',
			text: 'hello there',
			userInfo: {
				userId: '42',
				userName: 'viewer',
				displayName: 'Viewer',
				isMod: true,
				isSubscriber: true,
			},
		});
		await client.disconnect();
	});
});
