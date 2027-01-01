import { TwitchEventSubClient } from '../src/twitch/eventSubClient';
import type { TwitchApiClient } from '../src/twitch/helixClient';
import logger from '../src/util/logger';

type MockSocketEvent = { data?: string; code?: number };

class FakeWebSocket {
	readyState = 1;
	static instances: FakeWebSocket[] = [];
	readonly listeners = new Map<string, Array<(event: MockSocketEvent) => void>>();
	readonly url: string;

	constructor(url: string | URL) {
		this.url = String(url);
		FakeWebSocket.instances.push(this);
	}

	addEventListener(type: string, listener: (event: MockSocketEvent) => void): void {
		const listeners = this.listeners.get(type) ?? [];
		listeners.push(listener);
		this.listeners.set(type, listeners);
	}

	emit(type: string, event: MockSocketEvent = {}): void {
		for (const listener of this.listeners.get(type) ?? []) listener(event);
	}

	close(_code?: number, _reason?: string): void {
		this.emit('close', { code: 1000 });
	}
}

describe('native Twitch EventSub client', () => {
	const originalWebSocket = globalThis.WebSocket;
	const environmentVariables = process.env as Record<string, string | undefined>;
	const originalEnvironment = environmentVariables.ENVIRONMENT;

	beforeEach(() => {
		FakeWebSocket.instances = [];
		Object.defineProperty(globalThis, 'WebSocket', {
			configurable: true,
			value: FakeWebSocket as unknown as typeof WebSocket,
		});
	});

	afterEach(() => {
		jest.useRealTimers();
		if (originalEnvironment === undefined) delete environmentVariables.ENVIRONMENT;
		else environmentVariables.ENVIRONMENT = originalEnvironment;
		Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: originalWebSocket });
	});

	test('creates session-bound subscriptions and dispatches normalized notifications', async () => {
		process.env.ENVIRONMENT = 'dev';
		const api = {
			listEventSubSubscriptions: jest.fn().mockResolvedValue({ data: [], totalCost: 0, total: 0 }),
			createEventSubSubscription: jest.fn().mockResolvedValue({
				id: 'subscription-1',
				type: 'channel.cheer',
				version: '1',
				status: 'enabled',
				condition: { broadcaster_user_id: '31124455' },
				transport: { method: 'websocket', session_id: 'session-1' },
				cost: 1,
			}),
			users: {
				getUserById: jest.fn().mockResolvedValue({
					id: '42',
					name: 'viewer',
					displayName: 'Viewer',
					profilePictureUrl: '',
					creationDate: '',
				}),
			},
			streams: { getStreamByUserId: jest.fn().mockResolvedValue(null) },
		} as unknown as TwitchApiClient;
		const listener = new TwitchEventSubClient(api);
		const onCheer = jest.fn();
		await listener.onChannelCheer('31124455', async event => {
			onCheer(await event.getUser(), event.bits, event.message);
		});
		listener.start();
		const socket = FakeWebSocket.instances[0];
		expect(listener.socketHealth).toEqual({ total: 1, connected: 0 });
		socket.emit('message', {
			data: JSON.stringify({
				metadata: { message_type: 'session_welcome' },
				payload: { session: { id: 'session-1', keepalive_timeout_seconds: 60 } },
			}),
		});
		await new Promise<void>(resolve => setImmediate(resolve));

		expect(listener.socketHealth).toEqual({ total: 1, connected: 1 });
		expect(api.createEventSubSubscription).toHaveBeenCalledWith({
			type: 'channel.cheer',
			version: '1',
			condition: { broadcaster_user_id: '31124455' },
			sessionId: 'session-1',
			authUserId: '31124455',
		});
		expect(logger.info).toHaveBeenCalledWith('Created Twitch EventSub subscription', {
			id: 'subscription-1',
			type: 'channel.cheer',
			authUserId: '31124455',
			sessionId: 'session-1',
			trigger: 'session_welcome',
		});
		socket.emit('message', {
			data: JSON.stringify({
				metadata: { message_type: 'notification' },
				payload: {
					subscription: { type: 'channel.cheer', condition: { broadcaster_user_id: '31124455' } },
					event: {
						broadcaster_user_id: '31124455',
						user_id: '42',
						user_login: 'viewer',
						user_name: 'Viewer',
						bits: 100,
						message: 'cheer message',
					},
				},
			}),
		});
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(onCheer).toHaveBeenCalledWith(expect.objectContaining({ id: '42', displayName: 'Viewer' }), 100, 'cheer message');
		listener.stop();
		expect(listener.socketHealth.connected).toBe(0);
	});

	test('dispatches Twitch custom reward redemption notifications with the documented fields', async () => {
		process.env.ENVIRONMENT = 'dev';
		const api = {
			listEventSubSubscriptions: jest.fn().mockResolvedValue({ data: [], totalCost: 0, total: 0 }),
			createEventSubSubscription: jest.fn().mockResolvedValue({
				id: 'redemption-subscription',
				type: 'channel.channel_points_custom_reward_redemption.add',
				version: '1',
				status: 'enabled',
				condition: { broadcaster_user_id: '31124455' },
				transport: { method: 'websocket', session_id: 'redemption-session' },
				cost: 1,
			}),
			users: { getUserById: jest.fn() },
			streams: { getStreamByUserId: jest.fn() },
		} as unknown as TwitchApiClient;
		const listener = new TwitchEventSubClient(api);
		const onRedemption = jest.fn();
		await listener.onChannelPointsCustomRewardRedemptionAdd('31124455', onRedemption);
		listener.start();
		const socket = FakeWebSocket.instances[0];
		socket.emit('message', {
			data: JSON.stringify({
				metadata: { message_type: 'session_welcome' },
				payload: { session: { id: 'redemption-session', keepalive_timeout_seconds: 60 } },
			}),
		});
		await new Promise<void>(resolve => setImmediate(resolve));

		expect(api.createEventSubSubscription).toHaveBeenCalledWith({
			type: 'channel.channel_points_custom_reward_redemption.add',
			version: '1',
			condition: { broadcaster_user_id: '31124455' },
			sessionId: 'redemption-session',
			authUserId: '31124455',
		});
		socket.emit('message', {
			data: JSON.stringify({
				metadata: { message_type: 'notification' },
				payload: {
					subscription: {
						id: 'redemption-subscription',
						type: 'channel.channel_points_custom_reward_redemption.add',
						condition: { broadcaster_user_id: '31124455', reward_id: '' },
					},
					event: {
						id: 'redemption-1',
						broadcaster_user_id: '31124455',
						user_id: 'viewer-1',
						user_login: 'pixelpilot',
						user_name: 'PixelPilot',
						user_input: '',
						redeemed_at: '2026-12-04T12:00:00Z',
						reward: { id: 'reward-1', title: 'Check In', cost: 500 },
					},
				},
			}),
		});
		await new Promise<void>(resolve => setImmediate(resolve));

		expect(onRedemption).toHaveBeenCalledWith(expect.objectContaining({
			id: 'redemption-1',
			user_id: 'viewer-1',
			userName: 'pixelpilot',
			userDisplayName: 'PixelPilot',
			reward: { id: 'reward-1', title: 'Check In', cost: 500 },
		}));
		expect(logger.info).not.toHaveBeenCalledWith(
			'Received Twitch Channel Points redemption notification',
			expect.anything(),
		);
		expect(logger.warn).not.toHaveBeenCalledWith(
			'Twitch Channel Points redemption notification has no active local handler',
			expect.anything(),
		);
		listener.stop();
	});

	test.each(['dev', 'debug'])('logs created subscriptions in %s mode', async environment => {
		environmentVariables.ENVIRONMENT = environment;
		const api = {
			listEventSubSubscriptions: jest.fn().mockResolvedValue({ data: [], totalCost: 0, total: 0 }),
			createEventSubSubscription: jest.fn().mockResolvedValue({
				id: 'subscription-1',
				type: 'channel.cheer',
				version: '1',
				status: 'enabled',
				condition: { broadcaster_user_id: '31124455' },
				transport: { method: 'websocket', session_id: 'session-1' },
				cost: 1,
			}),
		} as unknown as TwitchApiClient;
		const listener = new TwitchEventSubClient(api);
		await listener.onChannelCheer('31124455', jest.fn());
		listener.start();
		FakeWebSocket.instances[0].emit('message', {
			data: JSON.stringify({
				metadata: { message_type: 'session_welcome' },
				payload: { session: { id: 'session-1', keepalive_timeout_seconds: 60 } },
			}),
		});
		await new Promise<void>(resolve => setImmediate(resolve));

		expect(logger.info).toHaveBeenCalledWith('Created Twitch EventSub subscription', expect.any(Object));
		listener.stop();
	});

	test.each(['prod', 'test'])('does not log created subscriptions in %s mode', async environment => {
		environmentVariables.ENVIRONMENT = environment;
		const api = {
			listEventSubSubscriptions: jest.fn().mockResolvedValue({ data: [], totalCost: 0, total: 0 }),
			createEventSubSubscription: jest.fn().mockResolvedValue({
				id: 'subscription-1',
				type: 'channel.cheer',
				version: '1',
				status: 'enabled',
				condition: { broadcaster_user_id: '31124455' },
				transport: { method: 'websocket', session_id: 'session-1' },
				cost: 1,
			}),
		} as unknown as TwitchApiClient;
		const listener = new TwitchEventSubClient(api);
		await listener.onChannelCheer('31124455', jest.fn());
		listener.start();
		FakeWebSocket.instances[0].emit('message', {
			data: JSON.stringify({
				metadata: { message_type: 'session_welcome' },
				payload: { session: { id: 'session-1', keepalive_timeout_seconds: 60 } },
			}),
		});
		await new Promise<void>(resolve => setImmediate(resolve));

		expect(logger.info).not.toHaveBeenCalledWith('Created Twitch EventSub subscription', expect.anything());
		listener.stop();
	});

	test('uses the server-provided keepalive timeout after subsequent messages', () => {
		jest.useFakeTimers();
		const api = {
			listEventSubSubscriptions: jest.fn().mockResolvedValue({ data: [], totalCost: 0, total: 0 }),
			createEventSubSubscription: jest.fn().mockResolvedValue({
				id: 'subscription-1',
				type: 'channel.cheer',
				version: '1',
				status: 'enabled',
				condition: { broadcaster_user_id: '31124455' },
				transport: { method: 'websocket', session_id: 'session-1' },
				cost: 1,
			}),
			users: { getUserById: jest.fn() },
			streams: { getStreamByUserId: jest.fn() },
		} as unknown as TwitchApiClient;
		const listener = new TwitchEventSubClient(api);
		listener.start();
		void listener.onChannelCheer('31124455', jest.fn());
		const socket = FakeWebSocket.instances[0];
		expect(socket.url).toBe('wss://eventsub.wss.twitch.tv/ws?keepalive_timeout_seconds=30');
		const close = jest.spyOn(socket, 'close');
		socket.emit('message', {
			data: JSON.stringify({
				metadata: { message_type: 'session_welcome' },
				payload: { session: { id: 'session-1', keepalive_timeout_seconds: 30 } },
			}),
		});
		socket.emit('message', {
			data: JSON.stringify({ metadata: { message_type: 'session_keepalive' } }),
		});

		jest.advanceTimersByTime(31_999);
		expect(close).not.toHaveBeenCalled();
		jest.advanceTimersByTime(1);
		expect(close).toHaveBeenCalledTimes(1);
		listener.stop();
	});

	test('reconnects only to the trusted Twitch EventSub WebSocket origin', async () => {
		const api = {
			listEventSubSubscriptions: jest.fn().mockResolvedValue({ data: [], totalCost: 0, total: 0 }),
			createEventSubSubscription: jest.fn(),
		} as unknown as TwitchApiClient;
		const listener = new TwitchEventSubClient(api);
		await listener.onChannelCheer('31124455', jest.fn());
		listener.start();
		const originalSocket = FakeWebSocket.instances[0];
		originalSocket.emit('message', {
			data: JSON.stringify({
				metadata: { message_type: 'session_reconnect' },
				payload: { session: { reconnect_url: 'wss://eventsub.wss.twitch.tv/ws?session=test' } },
			}),
		});
		await new Promise<void>(resolve => setImmediate(resolve));

		expect(FakeWebSocket.instances).toHaveLength(2);
		expect(FakeWebSocket.instances[1].url).toBe('wss://eventsub.wss.twitch.tv/ws?session=test');
		listener.stop();
	});

	test.each([
		'https://eventsub.wss.twitch.tv/ws?session=test',
		'wss://eventsub.wss.twitch.tv.attacker.example/ws?session=test',
		'wss://attacker.example/ws?session=test',
		'wss://user@eventsub.wss.twitch.tv/ws?session=test',
		'wss://eventsub.wss.twitch.tv:8443/ws?session=test',
	])('rejects untrusted EventSub reconnect URL %s', async reconnectUrl => {
		const api = {
			listEventSubSubscriptions: jest.fn().mockResolvedValue({ data: [], totalCost: 0, total: 0 }),
			createEventSubSubscription: jest.fn(),
		} as unknown as TwitchApiClient;
		const listener = new TwitchEventSubClient(api);
		await listener.onChannelCheer('31124455', jest.fn());
		listener.start();
		FakeWebSocket.instances[0].emit('message', {
			data: JSON.stringify({
				metadata: { message_type: 'session_reconnect' },
				payload: { session: { reconnect_url: reconnectUrl } },
			}),
		});
		await new Promise<void>(resolve => setImmediate(resolve));

		expect(FakeWebSocket.instances).toHaveLength(1);
		expect(logger.warn).toHaveBeenCalledWith('Ignoring invalid Twitch EventSub reconnect URL');
		listener.stop();
	});

	test('reuses one subscription snapshot and removes stale matching subscriptions before creating replacements', async () => {
		const api = {
			listEventSubSubscriptions: jest.fn().mockResolvedValue({
				data: [
					{
						id: 'old-online',
						type: 'stream.online',
						version: '1',
						status: 'websocket_disconnected',
						condition: { broadcaster_user_id: '31124455' },
						transport: { method: 'websocket', session_id: 'old-session' },
						cost: 0,
					},
					{
						id: 'old-offline',
						type: 'stream.offline',
						version: '1',
						status: 'websocket_disconnected',
						condition: { broadcaster_user_id: '31124455' },
						transport: { method: 'websocket', session_id: 'old-session' },
						cost: 0,
					},
				],
				totalCost: 0,
				total: 2,
			}),
			deleteEventSubSubscription: jest.fn().mockResolvedValue(undefined),
			createEventSubSubscription: jest.fn().mockImplementation(async (subscription: {
				type: string;
				condition: Record<string, string>;
				sessionId: string;
			}) => ({
				id: `new-${subscription.type}`,
				type: subscription.type,
				version: '1',
				status: 'enabled',
				condition: subscription.condition,
				transport: { method: 'websocket', session_id: subscription.sessionId },
				cost: 0,
			})),
			users: { getUserById: jest.fn() },
			streams: { getStreamByUserId: jest.fn() },
		} as unknown as TwitchApiClient;
		const listener = new TwitchEventSubClient(api);
		await listener.onStreamOnline('31124455', jest.fn());
		await listener.onStreamOffline('31124455', jest.fn());
		listener.start();
		FakeWebSocket.instances[0].emit('message', {
			data: JSON.stringify({
				metadata: { message_type: 'session_welcome' },
				payload: { session: { id: 'session-1', keepalive_timeout_seconds: 60 } },
			}),
		});
		await new Promise<void>(resolve => setImmediate(resolve));
		await new Promise<void>(resolve => setImmediate(resolve));

		expect(api.listEventSubSubscriptions).toHaveBeenCalledTimes(1);
		expect(api.deleteEventSubSubscription).toHaveBeenNthCalledWith(1, 'old-online', '31124455');
		expect(api.deleteEventSubSubscription).toHaveBeenNthCalledWith(2, 'old-offline', '31124455');
		expect(logger.info).toHaveBeenCalledWith('Removed stale Twitch EventSub subscription', {
			id: 'old-online',
			type: 'stream.online',
			authUserId: '31124455',
			sessionId: 'session-1',
			trigger: 'session_welcome',
		});
		expect(api.createEventSubSubscription).toHaveBeenCalledTimes(2);
		listener.stop();
	});

	test('removes all matching subscriptions from old sessions before creating one replacement', async () => {
		const api = {
			listEventSubSubscriptions: jest.fn().mockResolvedValue({
				data: ['old-online-1', 'old-online-2'].map(id => ({
					id,
					type: 'stream.online',
					version: '1',
					status: 'enabled',
					condition: { broadcaster_user_id: '31124455' },
					transport: { method: 'websocket', session_id: 'old-session' },
					cost: 0,
				})),
				totalCost: 0,
				total: 2,
			}),
			deleteEventSubSubscription: jest.fn().mockResolvedValue(undefined),
			createEventSubSubscription: jest.fn().mockResolvedValue({
				id: 'new-online',
				type: 'stream.online',
				version: '1',
				status: 'enabled',
				condition: { broadcaster_user_id: '31124455' },
				transport: { method: 'websocket', session_id: 'session-1' },
				cost: 0,
			}),
			users: { getUserById: jest.fn() },
			streams: { getStreamByUserId: jest.fn() },
		} as unknown as TwitchApiClient;
		const listener = new TwitchEventSubClient(api);
		await listener.onStreamOnline('31124455', jest.fn());
		listener.start();
		FakeWebSocket.instances[0].emit('message', {
			data: JSON.stringify({
				metadata: { message_type: 'session_welcome' },
				payload: { session: { id: 'session-1', keepalive_timeout_seconds: 60 } },
			}),
		});
		await new Promise<void>(resolve => setImmediate(resolve));
		await new Promise<void>(resolve => setImmediate(resolve));

		expect(api.deleteEventSubSubscription).toHaveBeenNthCalledWith(1, 'old-online-1', '31124455');
		expect(api.deleteEventSubSubscription).toHaveBeenNthCalledWith(2, 'old-online-2', '31124455');
		expect(api.createEventSubSubscription).toHaveBeenCalledTimes(1);
		listener.stop();
	});

	test('does not create another subscription when stale cleanup fails', async () => {
		const api = {
			listEventSubSubscriptions: jest.fn().mockResolvedValue({
				data: [{
					id: 'old-online',
					type: 'stream.online',
					version: '1',
					status: 'websocket_disconnected',
					condition: { broadcaster_user_id: '31124455' },
					transport: { method: 'websocket', session_id: 'old-session' },
					cost: 0,
				}],
				totalCost: 0,
				total: 1,
			}),
			deleteEventSubSubscription: jest.fn().mockRejectedValue(new Error('delete unavailable')),
			createEventSubSubscription: jest.fn().mockResolvedValue({
				id: 'new-online',
				type: 'stream.online',
				version: '1',
				status: 'enabled',
				condition: { broadcaster_user_id: '31124455' },
				transport: { method: 'websocket', session_id: 'session-1' },
				cost: 0,
			}),
			users: { getUserById: jest.fn() },
			streams: { getStreamByUserId: jest.fn() },
		} as unknown as TwitchApiClient;
		const listener = new TwitchEventSubClient(api);
		const onDeleteFailure = jest.fn();
		listener.onSubscriptionDeleteFailure(onDeleteFailure);
		await listener.onStreamOnline('31124455', jest.fn());
		listener.start();
		FakeWebSocket.instances[0].emit('message', {
			data: JSON.stringify({
				metadata: { message_type: 'session_welcome' },
				payload: { session: { id: 'session-1', keepalive_timeout_seconds: 60 } },
			}),
		});
		await new Promise<void>(resolve => setImmediate(resolve));
		await new Promise<void>(resolve => setImmediate(resolve));

		expect(onDeleteFailure).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'old-online' }),
			expect.any(Error),
		);
		expect(api.createEventSubSubscription).not.toHaveBeenCalled();
		listener.stop();
	});

	test('uses a distinct WebSocket session for each authenticating user', async () => {
		const api = {
			listEventSubSubscriptions: jest.fn().mockResolvedValue({ data: [], totalCost: 0, total: 0 }),
			createEventSubSubscription: jest.fn().mockResolvedValue({
				id: 'subscription-1',
				type: 'stream.online',
				version: '1',
				status: 'enabled',
				condition: {},
				transport: { method: 'websocket' },
				cost: 1,
			}),
			users: { getUserById: jest.fn() },
			streams: { getStreamByUserId: jest.fn() },
		} as unknown as TwitchApiClient;
		const listener = new TwitchEventSubClient(api);
		await listener.onStreamOnline('31124455', jest.fn());
		await listener.onStreamOnline('659523613', jest.fn());
		listener.start();

		expect(FakeWebSocket.instances).toHaveLength(2);
		FakeWebSocket.instances.forEach((socket, index) => {
			socket.emit('message', {
				data: JSON.stringify({
					metadata: { message_type: 'session_welcome' },
					payload: { session: { id: `session-${index + 1}`, keepalive_timeout_seconds: 60 } },
				}),
			});
		});
		await new Promise<void>(resolve => setImmediate(resolve));
		await new Promise<void>(resolve => setImmediate(resolve));

		expect(api.createEventSubSubscription).toHaveBeenNthCalledWith(1, expect.objectContaining({
			sessionId: 'session-1',
			authUserId: '31124455',
		}));
		expect(api.createEventSubSubscription).toHaveBeenNthCalledWith(2, expect.objectContaining({
			sessionId: 'session-2',
			authUserId: '659523613',
		}));
		listener.stop();
	});

	test('deletes subscriptions on PART and recreates retained registrations on JOIN', async () => {
		const remoteSubscriptions: Array<{
			id: string;
			type: string;
			version: string;
			status: string;
			condition: Record<string, string>;
			transport: { method: string; session_id: string };
			cost: number;
		}> = [];
		const api = {
			listEventSubSubscriptions: jest.fn().mockImplementation(async () => ({
				data: [...remoteSubscriptions],
				totalCost: remoteSubscriptions.length,
				total: remoteSubscriptions.length,
			})),
			deleteEventSubSubscription: jest.fn().mockImplementation(async (id: string) => {
				const index = remoteSubscriptions.findIndex(subscription => subscription.id === id);
				if (index >= 0) remoteSubscriptions.splice(index, 1);
			}),
			createEventSubSubscription: jest.fn().mockImplementation(async (subscription: {
				type: string;
				version: string;
				condition: Record<string, string>;
				sessionId: string;
			}) => {
				const created = {
					id: `subscription-${remoteSubscriptions.length + 1}`,
					type: subscription.type,
					version: subscription.version,
					status: 'enabled',
					condition: subscription.condition,
					transport: { method: 'websocket', session_id: subscription.sessionId },
					cost: 1,
				};
				remoteSubscriptions.push(created);
				return created;
			}),
			users: { getUserById: jest.fn() },
			streams: { getStreamByUserId: jest.fn() },
		} as unknown as TwitchApiClient;
		const listener = new TwitchEventSubClient(api);
		await listener.onStreamOnline('31124455', jest.fn());
		listener.start();
		FakeWebSocket.instances[0].emit('message', {
			data: JSON.stringify({
				metadata: { message_type: 'session_welcome' },
				payload: { session: { id: 'session-1', keepalive_timeout_seconds: 60 } },
			}),
		});
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(remoteSubscriptions).toHaveLength(1);

		const paused = await listener.pauseSubscriptionsForAuthUser('31124455');
		expect(paused).toEqual({ deleted: 1, errors: [] });
		expect(remoteSubscriptions).toHaveLength(0);

		await listener.onStreamOffline('31124455', jest.fn());
		expect(api.createEventSubSubscription).toHaveBeenCalledTimes(1);

		await expect(listener.resumeSubscriptionsForAuthUser('31124455')).resolves.toBe(true);
		expect(api.createEventSubSubscription).toHaveBeenCalledTimes(3);
		expect(remoteSubscriptions).toHaveLength(2);
		listener.stop();
	});

	test("silent EventSub connection retries without an initial welcome", async () => {
		jest.useFakeTimers();
		const listener = new TwitchEventSubClient({} as TwitchApiClient);
		await listener.onChannelCheer("42", jest.fn());
		listener.start();
		await jest.advanceTimersByTimeAsync(300000);
		listener.stop();
		expect(FakeWebSocket.instances.length).toBeGreaterThan(1);
	});
});
