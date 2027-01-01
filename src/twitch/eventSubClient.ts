import { TwitchApiClient } from './helixClient';
import type { TwitchEventSubSubscription, TwitchUser } from './types';
import logger from '../util/logger';
import { sleep } from '../util/util';

export interface TwitchEvent {
	[key: string]: unknown;
	userName: string;
	userDisplayName: string;
	broadcasterName: string;
	broadcasterDisplayName: string;
	gifterDisplayName: string;
	amount: number;
	cumulativeAmount: number;
	tier: string;
	messageText: string;
	cumulativeMonths: number;
	streakMonths: number;
	isGift: boolean;
	bits: number;
	message: string;
	viewers: number;
	type: string;
	currentAmount: number;
	targetAmount: number;
	startDate: string;
	endDate: string;
	getUser(): Promise<TwitchUser>;
	getGifter(): Promise<TwitchUser>;
	getBroadcaster(): Promise<TwitchUser>;
	getStream(): Promise<import('./types').TwitchStream | null>;
	getRaidedBroadcaster(): Promise<TwitchUser>;
	getRaidingBroadcaster(): Promise<TwitchUser>;
}
type EventHandler = (event: TwitchEvent) => void | Promise<void>;
type SubscriptionHandler = (subscription: TwitchEventSubSubscription, error?: Error) => void | Promise<void>;
type SocketHandler = (userId: string, error?: Error) => void | Promise<void>;
type Registration = {
	type: string;
	version: string;
	condition: Record<string, string>;
	authUserId: string;
	handlers: EventHandler[];
};
type SubscriptionEnsureTrigger = 'registration' | 'session_welcome' | 'resume';

export interface EventSubSubscriptionRemovalResult {
	deleted: number;
	errors: Array<{ subscriptionId?: string; error: string }>;
}

const EVENTSUB_URL = new URL('wss://eventsub.wss.twitch.tv/ws?keepalive_timeout_seconds=30');
const KEEPALIVE_GRACE_MS = 2000;

function getTwitchReconnectUrl(value: string): URL | null {
	let reconnectUrl: URL;
	try {
		reconnectUrl = new URL(value);
	} catch {
		return null;
	}
	if (
		reconnectUrl.protocol !== 'wss:' ||
		reconnectUrl.hostname !== 'eventsub.wss.twitch.tv' ||
		reconnectUrl.port !== '' ||
		reconnectUrl.username !== '' ||
		reconnectUrl.password !== '' ||
		!['/', '/ws'].includes(reconnectUrl.pathname) ||
		reconnectUrl.hash !== ''
	) {
		return null;
	}
	const trustedUrl = new URL('wss://eventsub.wss.twitch.tv');
	trustedUrl.pathname = reconnectUrl.pathname;
	trustedUrl.search = reconnectUrl.search;
	return trustedUrl;
}

/** Stable key for deduplicating registrations with equivalent conditions. */
function registrationKey(type: string, condition: Record<string, string>): string {
	const entries = Object.entries(condition)
		// Twitch returns an empty reward_id for subscriptions covering every reward.
		.filter(([key, value]) => key !== 'reward_id' || value !== '')
		.sort(([a], [b]) => a.localeCompare(b));
	return `${type}:${entries.map(([key, value]) => `${key}=${value}`).join('&')}`;
}

function userView(user: TwitchUser): TwitchUser {
	return {
		...user,
		broadcasterType: user.broadcasterType ?? '',
		offlinePlaceholderUrl: user.profilePictureUrl,
	};
}

export interface TwitchEventSubListener {
	start(): void;
	stop(): void;
	pauseSubscriptionsForAuthUser(authUserId: string): Promise<EventSubSubscriptionRemovalResult>;
	resumeSubscriptionsForAuthUser(authUserId: string): Promise<boolean>;
	onStreamOnline(id: string, handler: EventHandler): Promise<void>;
	onStreamOffline(id: string, handler: EventHandler): Promise<void>;
	onChannelSubscriptionGift(id: string, handler: EventHandler): Promise<void>;
	onChannelSubscriptionMessage(id: string, handler: EventHandler): Promise<void>;
	onChannelFollow(broadcasterId: string, moderatorId: string, handler: EventHandler): Promise<void>;
	onChannelSubscription(id: string, handler: EventHandler): Promise<void>;
	onChannelCheer(id: string, handler: EventHandler): Promise<void>;
	onChannelRaidTo(id: string, handler: EventHandler): Promise<void>;
	onChannelRaidFrom(id: string, handler: EventHandler): Promise<void>;
	onChannelGoalBegin(id: string, handler: EventHandler): Promise<void>;
	onChannelGoalProgress(id: string, handler: EventHandler): Promise<void>;
	onChannelGoalEnd(id: string, handler: EventHandler): Promise<void>;
	onChannelWarningSend(broadcasterId: string, moderatorId: string, handler: EventHandler): Promise<void>;
	onChannelWarningAcknowledge(broadcasterId: string, moderatorId: string, handler: EventHandler): Promise<void>;
	onChannelVipAdd(id: string, handler: EventHandler): Promise<void>;
	onChannelVipRemove(id: string, handler: EventHandler): Promise<void>;
	onChannelModeratorAdd(id: string, handler: EventHandler): Promise<void>;
	onChannelModeratorRemove(id: string, handler: EventHandler): Promise<void>;
	onChannelPointsCustomRewardRedemptionAdd(id: string, handler: EventHandler): Promise<void>;
	onUserSocketDisconnect(handler: SocketHandler): void;
	onUserSocketConnect(handler: SocketHandler): void;
	onSubscriptionCreateSuccess(handler: SubscriptionHandler): void;
	onSubscriptionCreateFailure(handler: SubscriptionHandler): void;
	onSubscriptionDeleteSuccess(handler: SubscriptionHandler): void;
	onSubscriptionDeleteFailure(handler: SubscriptionHandler): void;
}

/**
 * Manages one authenticated user's EventSub websocket session, including
 * reconnect/migration, notification dispatch, and subscription reconciliation.
 */
class TwitchEventSubSessionClient implements TwitchEventSubListener {
	get connected(): boolean {
		return this.started && !!this.sessionId && this.socket?.readyState === 1;
	}

	private socket: WebSocket | null = null;
	private previousSocket: WebSocket | null = null;
	private sessionId: string | null = null;
	private started = false;
	private keepaliveTimeoutSeconds = 10;
	private welcomeTimer?: NodeJS.Timeout;
	private retries = 0;
	private keepaliveTimer: NodeJS.Timeout | null = null;
	private reconnectTimer: NodeJS.Timeout | null = null;
	// Keep delivery IDs across socket migrations, bounded per authenticated user.
	private readonly deliveries = new Map<string, number>();
	private readonly registrations = new Map<string, Registration>();
	private readonly pendingCreates = new Map<string, Promise<void>>();
	private readonly knownSubscriptions = new Map<string, TwitchEventSubSubscription>();
	private readonly pausedAuthUsers = new Set<string>();
	private subscriptionSnapshot: {
		sessionId: string;
		promise: ReturnType<TwitchApiClient['listEventSubSubscriptions']>;
	} | null = null;
	private readonly disconnectHandlers: SocketHandler[] = [];
	private readonly connectHandlers: SocketHandler[] = [];
	private readonly createSuccessHandlers: SubscriptionHandler[] = [];
	private readonly createFailureHandlers: SubscriptionHandler[] = [];
	private readonly deleteSuccessHandlers: SubscriptionHandler[] = [];
	private readonly deleteFailureHandlers: SubscriptionHandler[] = [];

	constructor(
		private readonly api: TwitchApiClient,
		private readonly sessionUserId: string,
	) {}

	start(): void {
		if (this.started) return;
		this.started = true;
		this.open(EVENTSUB_URL, false);
	}

	stop(): void {
		this.started = false;
		this.sessionId = null;
		this.clearTimers();
		this.subscriptionSnapshot = null;
		this.socket?.close(1000, 'OpenDevBot stopped');
		this.previousSocket?.close(1000, 'OpenDevBot stopped');
		this.socket = null;
		this.previousSocket = null;
	}

	async pauseSubscriptionsForAuthUser(authUserId: string): Promise<EventSubSubscriptionRemovalResult> {
		if (authUserId !== this.sessionUserId) return { deleted: 0, errors: [] };
		this.pausedAuthUsers.add(authUserId);
		const keys = [...this.registrations.entries()]
			.filter(([, registration]) => registration.authUserId === authUserId)
			.map(([key]) => key);
		for (const key of keys) this.knownSubscriptions.delete(key);
		await Promise.all(keys
			.map(key => this.pendingCreates.get(key))
			.filter((pending): pending is Promise<void> => Boolean(pending))
			.map(pending => pending.catch(() => undefined)));
		this.subscriptionSnapshot = null;

		let subscriptions: Awaited<ReturnType<TwitchApiClient['listEventSubSubscriptions']>>;
		try {
			subscriptions = await this.api.listEventSubSubscriptions(authUserId);
		} catch (error) {
			const failure = error instanceof Error ? error.message : String(error);
			return { deleted: 0, errors: [{ error: failure }] };
		}

		let deleted = 0;
		const errors: EventSubSubscriptionRemovalResult['errors'] = [];
		for (const subscription of subscriptions.data) {
			try {
				await this.api.deleteEventSubSubscription(subscription.id, authUserId);
				deleted++;
				for (const callback of this.deleteSuccessHandlers) {
					await this.invoke(() => callback({ ...subscription, authUserId }));
				}
			} catch (error) {
				const failure = error instanceof Error ? error.message : String(error);
				errors.push({ subscriptionId: subscription.id, error: failure });
				for (const callback of this.deleteFailureHandlers) {
					await this.invoke(() => callback({ ...subscription, authUserId }, error instanceof Error ? error : new Error(failure)));
				}
				logger.warn(`Failed to delete Twitch EventSub subscription ${subscription.id} for user ${authUserId}`, error);
			}
			await sleep(100);
		}
		this.subscriptionSnapshot = null;
		return { deleted, errors };
	}

	async resumeSubscriptionsForAuthUser(authUserId: string): Promise<boolean> {
		if (authUserId !== this.sessionUserId) return false;
		this.pausedAuthUsers.delete(authUserId);
		this.subscriptionSnapshot = null;
		const registrations = [...this.registrations.entries()]
			.filter(([, registration]) => registration.authUserId === authUserId)
			.map(([, registration]) => registration);
		if (registrations.length === 0) return false;
		for (const registration of registrations) {
			this.knownSubscriptions.delete(registrationKey(registration.type, registration.condition));
		}
		await Promise.all(registrations.map(registration => this.ensureSubscription(registration, 'resume')));
		return true;
	}

	private open(url: URL, reconnecting: boolean): void {
		if (!this.started) return;
		let socket: WebSocket;
		try {
			socket = new WebSocket(url);
		} catch (error) {
			this.notifyDisconnect(error instanceof Error ? error : new Error(String(error)));
			this.scheduleReconnect();
			return;
		}
		if (reconnecting) this.previousSocket = this.socket;
		this.socket = socket;
		this.clearTimers();
		this.welcomeTimer = setTimeout(() => {
			if (socket !== this.socket || !this.started) return;
			this.notifyDisconnect(new Error('Twitch EventSub welcome timeout'));
			this.scheduleReconnect();
		}, 15000);
		socket.addEventListener('message', event => {
			if (socket !== this.socket && socket !== this.previousSocket) return;
			if (socket === this.socket && !this.welcomeTimer) this.resetKeepalive(socket);
			void this.handleMessage(String(event.data), socket);
		});
		socket.addEventListener('error', () => {
			this.notifyDisconnect(new Error('Twitch EventSub WebSocket error'));
		});
		socket.addEventListener('close', event => {
			if (socket === this.previousSocket) {
				this.previousSocket = null;
				return;
			}
			if (socket === this.socket) {
				this.socket = null;
				this.sessionId = null;
				this.clearKeepalive();
				if (this.started) {
					this.notifyDisconnect(new Error(`Twitch EventSub WebSocket closed (${event.code})`));
					this.scheduleReconnect();
				}
			}
		});
	}

	private async handleMessage(text: string, socket: WebSocket): Promise<void> {
		let message: {
			metadata?: { message_type?: string; message_id?: string; subscription_type?: string };
			payload?: { session?: { id?: string; keepalive_timeout_seconds?: number; reconnect_url?: string }; subscription?: TwitchEventSubSubscription; event?: Record<string, unknown> };
		};
		try {
			message = JSON.parse(text) as typeof message;
		} catch (error) {
			logger.warn('Ignoring malformed Twitch EventSub message', error);
			return;
		}
		const kind = message.metadata?.message_type;
		if (kind === 'session_welcome') {
			const session = message.payload?.session;
			if (!session?.id || socket !== this.socket) return;
			clearTimeout(this.welcomeTimer);
			this.welcomeTimer = undefined;
			this.retries = 0;
			this.sessionId = session.id;
			const keepaliveTimeoutSeconds = Number(session.keepalive_timeout_seconds ?? this.keepaliveTimeoutSeconds);
			if (Number.isFinite(keepaliveTimeoutSeconds) && keepaliveTimeoutSeconds > 0) {
				this.keepaliveTimeoutSeconds = keepaliveTimeoutSeconds;
			}
			logger.info('Twitch EventSub session established', {
				authUserId: this.sessionUserId,
				sessionId: this.sessionId,
				keepaliveTimeoutSeconds: this.keepaliveTimeoutSeconds,
			});
			this.resetKeepalive(socket);
			for (const handler of this.connectHandlers) await this.invoke(() => handler(this.sessionUserId));
			if (this.previousSocket) {
				this.previousSocket.close(1000, 'EventSub session migrated');
				this.previousSocket = null;
			} else {
				this.knownSubscriptions.clear();
				this.subscriptionSnapshot = null;
				for (const registration of this.registrations.values()) void this.ensureSubscription(registration, 'session_welcome');
			}
			return;
		}
		if (kind === 'session_keepalive') return;
		if (kind === 'session_reconnect') {
			const reconnectUrl = message.payload?.session?.reconnect_url;
			const trustedReconnectUrl = reconnectUrl ? getTwitchReconnectUrl(reconnectUrl) : null;
			if (!trustedReconnectUrl) {
				logger.warn('Ignoring invalid Twitch EventSub reconnect URL');
				this.scheduleReconnect();
				return;
			}
			this.open(trustedReconnectUrl, true);
			return;
		}
		if (kind === 'session_revoke') {
			this.sessionId = null;
			this.socket?.close();
			this.scheduleReconnect();
			return;
		}
		if (kind === 'notification') {
			const subscription = message.payload?.subscription;
			const event = message.payload?.event;
			if (!subscription || !event) return;
			const key = registrationKey(subscription.type, subscription.condition ?? {});
			const registration = this.registrations.get(key);
			if (!registration || this.pausedAuthUsers.has(registration.authUserId)) {
				if (subscription.type === 'channel.channel_points_custom_reward_redemption.add') {
					logger.warn('Twitch Channel Points redemption notification has no active local handler', {
						authUserId: this.sessionUserId,
						subscriptionId: subscription.id,
						condition: subscription.condition,
						handlerRegistered: Boolean(registration),
						paused: Boolean(registration && this.pausedAuthUsers.has(registration.authUserId)),
					});
				}
				return;
			}
			const id = message.metadata?.message_id;
			if (id) {
				const now = Date.now();
				for (const [key, expires] of this.deliveries) {
					if (expires > now) break;
					this.deliveries.delete(key);
				}
				if (this.deliveries.has(id)) return;
				if (this.deliveries.size >= 10_000) {
					const oldest = this.deliveries.keys().next();
					if (!oldest.done) this.deliveries.delete(oldest.value);
				}
				this.deliveries.set(id, now + 10 * 60_000);
			}
			const wrapped = this.wrapEvent(subscription.type, event);
			for (const handler of registration.handlers) await this.invoke(() => handler(wrapped));
		}
	}

	private wrapEvent(type: string, source: Record<string, unknown>): TwitchEvent {
		const userId = String(source['user_id'] ?? '');
		const broadcasterId = String(source['broadcaster_user_id'] ?? source['to_broadcaster_user_id'] ?? '');
		const gifterId = String(source['gifter_user_id'] ?? '');
		const fromId = String(source['from_broadcaster_user_id'] ?? '');
		const toId = String(source['to_broadcaster_user_id'] ?? '');
		const message = source['message'];
		const messageObject = message && typeof message === 'object' ? message as Record<string, unknown> : undefined;
		const resolveUser = async (id: string): Promise<TwitchUser> => {
			if (!id) throw new Error(`Twitch EventSub ${type} event is missing a user ID`);
			const user = await this.api.users.getUserById(id);
			if (!user) throw new Error(`Twitch EventSub user ${id} could not be resolved`);
			return userView(user);
		};
		return {
			...source,
			userName: String(source['user_login'] ?? source['user_name'] ?? ''),
			userDisplayName: String(source['user_name'] ?? source['user_login'] ?? ''),
			broadcasterName: String(source['broadcaster_user_name'] ?? ''),
			broadcasterDisplayName: String(source['broadcaster_user_name'] ?? ''),
			gifterDisplayName: String(source['gifter_user_name'] ?? source['user_name'] ?? ''),
			amount: Number(source['amount'] ?? source['total'] ?? 0),
			cumulativeAmount: Number(source['cumulative_total'] ?? 0),
			tier: String(source['tier'] ?? ''),
			message: typeof message === 'string' ? message : String(messageObject?.['text'] ?? ''),
			messageText: String(messageObject?.['text'] ?? ''),
			cumulativeMonths: Number(source['cumulative_months'] ?? 0),
			streakMonths: Number(source['streak_months'] ?? 0),
			isGift: Boolean(source['is_gift'] ?? false),
			bits: Number(source['bits'] ?? 0),
			viewers: Number(source['viewers'] ?? 0),
			type: String(source['type'] ?? ''),
			currentAmount: Number(source['current_amount'] ?? 0),
			targetAmount: Number(source['target_amount'] ?? 0),
			startDate: String(source['started_at'] ?? ''),
			endDate: String(source['ended_at'] ?? ''),
			getUser: () => resolveUser(userId),
			getGifter: () => resolveUser(gifterId || userId),
			getBroadcaster: () => resolveUser(broadcasterId || fromId || toId),
			getStream: () => this.api.streams.getStreamByUserId(broadcasterId),
			getRaidedBroadcaster: () => resolveUser(toId),
			getRaidingBroadcaster: () => resolveUser(fromId),
		};
	}

	private resetKeepalive(socket: WebSocket | null = this.socket): void {
		if (!socket || socket !== this.socket) return;
		this.clearKeepalive();
		const generation = this.keepaliveGeneration;
		this.keepaliveTimer = setTimeout(() => {
			if (generation !== this.keepaliveGeneration || socket !== this.socket || !this.started) return;
			this.notifyDisconnect(new Error('Twitch EventSub keepalive timeout'));
			socket.close();
			this.scheduleReconnect();
		}, Math.max(1000, this.keepaliveTimeoutSeconds * 1000) + KEEPALIVE_GRACE_MS);
	}

	private keepaliveGeneration = 0;

	private clearKeepalive(): void {
		this.keepaliveGeneration++;
		if (this.keepaliveTimer) clearTimeout(this.keepaliveTimer);
		this.keepaliveTimer = null;
	}

	private clearTimers(): void {
		clearTimeout(this.welcomeTimer);
		this.welcomeTimer = undefined;
		this.clearKeepalive();
		if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
		this.reconnectTimer = null;
	}

	private scheduleReconnect(): void {
		if (!this.started || this.reconnectTimer) return;
		this.clearTimers();
		const sockets = [this.socket, this.previousSocket];
		this.socket = this.previousSocket = null;
		this.sessionId = null;
		for (const socket of sockets) socket?.close();
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			this.open(EVENTSUB_URL, false);
		}, Math.min(30000, 1500 * 2 ** this.retries++));
	}

	private notifyDisconnect(error?: Error): void {
		for (const handler of this.disconnectHandlers) void this.invoke(() => handler(this.sessionUserId, error));
	}

	private getSubscriptionSnapshot(sessionId: string): ReturnType<TwitchApiClient['listEventSubSubscriptions']> {
		if (!this.subscriptionSnapshot || this.subscriptionSnapshot.sessionId !== sessionId) {
			const entry = {
				sessionId,
				promise: this.api.listEventSubSubscriptions(this.sessionUserId),
			};
			this.subscriptionSnapshot = entry;
			void entry.promise.catch(() => {
				if (this.subscriptionSnapshot === entry) this.subscriptionSnapshot = null;
			});
		}
		return this.subscriptionSnapshot.promise;
	}

	private async invoke(action: () => void | Promise<void>): Promise<void> {
		try {
			await action();
		} catch (error) {
			logger.error('Twitch EventSub handler failed', error);
		}
	}

	private async register(type: string, version: string, condition: Record<string, string>, handler: EventHandler): Promise<void> {
		const key = registrationKey(type, condition);
		let registration = this.registrations.get(key);
		if (!registration) {
			registration = { type, version, condition, authUserId: this.sessionUserId, handlers: [] };
			this.registrations.set(key, registration);
		}
		registration.handlers.push(handler);
		if (this.sessionId) await this.ensureSubscription(registration, 'registration');
	}

	private async ensureSubscription(registration: Registration, trigger: SubscriptionEnsureTrigger): Promise<void> {
		if (!this.sessionId || this.pausedAuthUsers.has(registration.authUserId)) return;
		const key = registrationKey(registration.type, registration.condition);
		const existing = this.pendingCreates.get(key);
		if (existing) return existing;
		const sessionId = this.sessionId;
		const create = (async () => {
			try {
				const current = await this.getSubscriptionSnapshot(sessionId);
				if (this.sessionId !== sessionId || this.pausedAuthUsers.has(registration.authUserId) || this.registrations.get(key) !== registration) return;
				const matching = current.data.filter(subscription =>
					subscription.type === registration.type &&
					Object.entries(registration.condition).every(([name, value]) => subscription.condition[name] === value),
				);
				const active = matching.find(subscription =>
					subscription.status === 'enabled' &&
					subscription.transport['method'] === 'websocket' &&
					subscription.transport['session_id'] === sessionId,
				);
				const staleSubscriptions = matching.filter(subscription => subscription.id !== active?.id);
				let staleCleanupFailed = false;
				for (const stale of staleSubscriptions) {
					try {
						await this.api.deleteEventSubSubscription(stale.id, registration.authUserId);
					} catch (error) {
						staleCleanupFailed = true;
						const failure = error instanceof Error ? error : new Error(String(error));
						for (const callback of this.deleteFailureHandlers) {
							await this.invoke(() => callback({ ...stale, authUserId: registration.authUserId }, failure));
						}
						logger.warn(`Failed to remove stale Twitch EventSub subscription ${stale.id}`, failure);
						continue;
					}
					logger.info('Removed stale Twitch EventSub subscription', {
						id: stale.id,
						type: stale.type,
						authUserId: registration.authUserId,
						sessionId,
						trigger,
					});
					const index = current.data.findIndex(subscription => subscription.id === stale.id);
					if (index !== -1) current.data.splice(index, 1);
					current.total = Math.max(0, current.total - 1);
					if (stale.status === 'enabled') {
						current.totalCost = Math.max(0, current.totalCost - Number(stale.cost ?? 0));
					}
					for (const callback of this.deleteSuccessHandlers) {
						await this.invoke(() => callback({ ...stale, authUserId: registration.authUserId }));
					}
				}
				if (active) {
					this.knownSubscriptions.set(key, active);
					return;
				}
				if (staleCleanupFailed) {
					logger.warn(`Skipping replacement for ${registration.type}; stale EventSub subscriptions could not all be removed`);
					return;
				}
				if (this.sessionId !== sessionId || this.pausedAuthUsers.has(registration.authUserId) || this.registrations.get(key) !== registration) return;
				const maxEnabled = Number(process.env.EVENTSUB_MAX_ENABLED ?? 300);
				const maxCost = Number(process.env.EVENTSUB_MAX_TOTAL_COST ?? 10);
				const enabled = current.data.filter(subscription => subscription.status === 'enabled');
				const cost = current.totalCost || enabled.reduce((sum, subscription) => sum + Number(subscription.cost ?? 0), 0);
				if (enabled.length >= maxEnabled || cost + 1 > maxCost) {
					throw new Error(`EventSub limits reached (enabled=${enabled.length}/${maxEnabled}, cost=${cost}/${maxCost})`);
				}
				const created = await this.api.createEventSubSubscription({
					type: registration.type,
					version: registration.version,
					condition: registration.condition,
					sessionId,
					authUserId: registration.authUserId,
				});
				if (process.env.ENVIRONMENT === 'dev' || process.env.ENVIRONMENT === 'debug') {
					logger.info('Created Twitch EventSub subscription', {
						id: created.id,
						type: created.type,
						authUserId: registration.authUserId,
						sessionId,
						trigger,
					});
				}
				current.data.push(created);
				current.total++;
				current.totalCost += Number(created.cost ?? 0);
				this.knownSubscriptions.set(key, created);
				for (const callback of this.createSuccessHandlers) await this.invoke(() => callback({ ...created, authUserId: registration.authUserId } as TwitchEventSubSubscription));
			} catch (error) {
				if (this.sessionId !== sessionId) return;
				const failure = error instanceof Error ? error : new Error(String(error));
				const failedSubscription = {
					id: `${registration.type}.${Object.values(registration.condition).join('.')}`,
					type: registration.type,
					version: registration.version,
					status: 'failed',
					condition: registration.condition,
					transport: { method: 'websocket' },
				} as TwitchEventSubSubscription;
				for (const callback of this.createFailureHandlers) await this.invoke(() => callback({ ...failedSubscription, authUserId: registration.authUserId } as TwitchEventSubSubscription, failure));
				logger.warn(`Failed to create Twitch EventSub subscription ${registration.type}`, failure);
				throw failure;
			}
		})();
		this.pendingCreates.set(key, create);
		try {
			await create;
		} finally {
			if (this.pendingCreates.get(key) === create) this.pendingCreates.delete(key);
		}
	}

	private broadcaster(type: string, id: string, handler: EventHandler): Promise<void> {
		return this.register(type, '1', { broadcaster_user_id: id }, handler);
	}

	onStreamOnline(id: string, handler: EventHandler): Promise<void> { return this.broadcaster('stream.online', id, handler); }
	onStreamOffline(id: string, handler: EventHandler): Promise<void> { return this.broadcaster('stream.offline', id, handler); }
	onChannelSubscriptionGift(id: string, handler: EventHandler): Promise<void> { return this.broadcaster('channel.subscription.gift', id, handler); }
	onChannelSubscriptionMessage(id: string, handler: EventHandler): Promise<void> { return this.broadcaster('channel.subscription.message', id, handler); }
	onChannelFollow(broadcasterId: string, moderatorId: string, handler: EventHandler): Promise<void> {
		return this.register('channel.follow', '2', { broadcaster_user_id: broadcasterId, moderator_user_id: moderatorId }, handler);
	}
	onChannelSubscription(id: string, handler: EventHandler): Promise<void> { return this.broadcaster('channel.subscribe', id, handler); }
	onChannelCheer(id: string, handler: EventHandler): Promise<void> { return this.broadcaster('channel.cheer', id, handler); }
	onChannelRaidTo(id: string, handler: EventHandler): Promise<void> { return this.register('channel.raid', '1', { to_broadcaster_user_id: id }, handler); }
	onChannelRaidFrom(id: string, handler: EventHandler): Promise<void> { return this.register('channel.raid', '1', { from_broadcaster_user_id: id }, handler); }
	onChannelGoalBegin(id: string, handler: EventHandler): Promise<void> { return this.broadcaster('channel.goal.begin', id, handler); }
	onChannelGoalProgress(id: string, handler: EventHandler): Promise<void> { return this.broadcaster('channel.goal.progress', id, handler); }
	onChannelGoalEnd(id: string, handler: EventHandler): Promise<void> { return this.broadcaster('channel.goal.end', id, handler); }
	onChannelWarningSend(broadcasterId: string, moderatorId: string, handler: EventHandler): Promise<void> {
		return this.register('channel.warning.send', '1', { broadcaster_user_id: broadcasterId, moderator_user_id: moderatorId }, handler);
	}
	onChannelWarningAcknowledge(broadcasterId: string, moderatorId: string, handler: EventHandler): Promise<void> {
		return this.register('channel.warning.acknowledge', '1', { broadcaster_user_id: broadcasterId, moderator_user_id: moderatorId }, handler);
	}
	onChannelVipAdd(id: string, handler: EventHandler): Promise<void> { return this.broadcaster('channel.vip.add', id, handler); }
	onChannelVipRemove(id: string, handler: EventHandler): Promise<void> { return this.broadcaster('channel.vip.remove', id, handler); }
	onChannelModeratorAdd(id: string, handler: EventHandler): Promise<void> { return this.broadcaster('channel.moderator.add', id, handler); }
	onChannelModeratorRemove(id: string, handler: EventHandler): Promise<void> { return this.broadcaster('channel.moderator.remove', id, handler); }
	onChannelPointsCustomRewardRedemptionAdd(id: string, handler: EventHandler): Promise<void> {
		return this.broadcaster('channel.channel_points_custom_reward_redemption.add', id, handler);
	}

	onUserSocketDisconnect(handler: SocketHandler): void { this.disconnectHandlers.push(handler); }
	onUserSocketConnect(handler: SocketHandler): void { this.connectHandlers.push(handler); }
	onSubscriptionCreateSuccess(handler: SubscriptionHandler): void { this.createSuccessHandlers.push(handler); }
	onSubscriptionCreateFailure(handler: SubscriptionHandler): void { this.createFailureHandlers.push(handler); }
	onSubscriptionDeleteSuccess(handler: SubscriptionHandler): void { this.deleteSuccessHandlers.push(handler); }
	onSubscriptionDeleteFailure(handler: SubscriptionHandler): void { this.deleteFailureHandlers.push(handler); }
}

/** Routes the listener API to persistent websocket sessions, one per auth user. */
export class TwitchEventSubClient implements TwitchEventSubListener {
	get socketHealth() {
		const sessions = [...this.sessions.values()];
		return { total: sessions.length, connected: sessions.filter(session => session.connected).length };
	}

	private started = false;
	private readonly sessions = new Map<string, TwitchEventSubSessionClient>();
	private readonly disconnectHandlers: SocketHandler[] = [];
	private readonly connectHandlers: SocketHandler[] = [];
	private readonly createSuccessHandlers: SubscriptionHandler[] = [];
	private readonly createFailureHandlers: SubscriptionHandler[] = [];
	private readonly deleteSuccessHandlers: SubscriptionHandler[] = [];
	private readonly deleteFailureHandlers: SubscriptionHandler[] = [];

	constructor(private readonly api: TwitchApiClient) {}

	start(): void {
		if (this.started) return;
		this.started = true;
		for (const session of this.sessions.values()) session.start();
	}

	pauseSubscriptionsForAuthUser(authUserId: string): Promise<EventSubSubscriptionRemovalResult> {
		return this.sessions.get(authUserId)?.pauseSubscriptionsForAuthUser(authUserId)
			?? Promise.resolve({ deleted: 0, errors: [] });
	}

	resumeSubscriptionsForAuthUser(authUserId: string): Promise<boolean> {
		return this.sessions.get(authUserId)?.resumeSubscriptionsForAuthUser(authUserId)
			?? Promise.resolve(false);
	}

	stop(): void {
		this.started = false;
		for (const session of this.sessions.values()) session.stop();
	}

	private session(userId: string): TwitchEventSubSessionClient {
		const normalizedUserId = userId.trim();
		if (!normalizedUserId) throw new Error('Twitch EventSub session requires a user ID');
		let session = this.sessions.get(normalizedUserId);
		if (!session) {
			session = new TwitchEventSubSessionClient(this.api, normalizedUserId);
			this.sessions.set(normalizedUserId, session);
			for (const handler of this.disconnectHandlers) session.onUserSocketDisconnect(handler);
			for (const handler of this.connectHandlers) session.onUserSocketConnect(handler);
			for (const handler of this.createSuccessHandlers) session.onSubscriptionCreateSuccess(handler);
			for (const handler of this.createFailureHandlers) session.onSubscriptionCreateFailure(handler);
			for (const handler of this.deleteSuccessHandlers) session.onSubscriptionDeleteSuccess(handler);
			for (const handler of this.deleteFailureHandlers) session.onSubscriptionDeleteFailure(handler);
			if (this.started) session.start();
		}
		return session;
	}

	onStreamOnline(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onStreamOnline(id, handler);
	}

	onStreamOffline(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onStreamOffline(id, handler);
	}

	onChannelSubscriptionGift(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onChannelSubscriptionGift(id, handler);
	}

	onChannelSubscriptionMessage(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onChannelSubscriptionMessage(id, handler);
	}

	onChannelFollow(broadcasterId: string, moderatorId: string, handler: EventHandler): Promise<void> {
		return this.session(moderatorId || broadcasterId).onChannelFollow(broadcasterId, moderatorId, handler);
	}

	onChannelSubscription(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onChannelSubscription(id, handler);
	}

	onChannelCheer(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onChannelCheer(id, handler);
	}

	onChannelRaidTo(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onChannelRaidTo(id, handler);
	}

	onChannelRaidFrom(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onChannelRaidFrom(id, handler);
	}

	onChannelGoalBegin(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onChannelGoalBegin(id, handler);
	}

	onChannelGoalProgress(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onChannelGoalProgress(id, handler);
	}

	onChannelGoalEnd(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onChannelGoalEnd(id, handler);
	}

	onChannelWarningSend(broadcasterId: string, moderatorId: string, handler: EventHandler): Promise<void> {
		return this.session(moderatorId || broadcasterId).onChannelWarningSend(broadcasterId, moderatorId, handler);
	}

	onChannelWarningAcknowledge(broadcasterId: string, moderatorId: string, handler: EventHandler): Promise<void> {
		return this.session(moderatorId || broadcasterId).onChannelWarningAcknowledge(broadcasterId, moderatorId, handler);
	}

	onChannelVipAdd(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onChannelVipAdd(id, handler);
	}

	onChannelVipRemove(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onChannelVipRemove(id, handler);
	}

	onChannelModeratorAdd(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onChannelModeratorAdd(id, handler);
	}

	onChannelModeratorRemove(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onChannelModeratorRemove(id, handler);
	}

	onChannelPointsCustomRewardRedemptionAdd(id: string, handler: EventHandler): Promise<void> {
		return this.session(id).onChannelPointsCustomRewardRedemptionAdd(id, handler);
	}

	onUserSocketDisconnect(handler: SocketHandler): void {
		this.disconnectHandlers.push(handler);
		for (const session of this.sessions.values()) session.onUserSocketDisconnect(handler);
	}

	onUserSocketConnect(handler: SocketHandler): void {
		this.connectHandlers.push(handler);
		for (const session of this.sessions.values()) session.onUserSocketConnect(handler);
	}

	onSubscriptionCreateSuccess(handler: SubscriptionHandler): void {
		this.createSuccessHandlers.push(handler);
		for (const session of this.sessions.values()) session.onSubscriptionCreateSuccess(handler);
	}

	onSubscriptionCreateFailure(handler: SubscriptionHandler): void {
		this.createFailureHandlers.push(handler);
		for (const session of this.sessions.values()) session.onSubscriptionCreateFailure(handler);
	}

	onSubscriptionDeleteSuccess(handler: SubscriptionHandler): void {
		this.deleteSuccessHandlers.push(handler);
		for (const session of this.sessions.values()) session.onSubscriptionDeleteSuccess(handler);
	}

	onSubscriptionDeleteFailure(handler: SubscriptionHandler): void {
		this.deleteFailureHandlers.push(handler);
		for (const session of this.sessions.values()) session.onSubscriptionDeleteFailure(handler);
	}
}
