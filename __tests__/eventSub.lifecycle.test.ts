/* eslint-disable @typescript-eslint/no-explicit-any */

describe('EventSub listener lifecycle and handlers', () => {
	let handlers: Record<string, (...args: any[]) => unknown>;
	let listenerInstances: any[];
	let SubscriptionModel: any;
	let retryManager: any;
	let apiClient: any;
	let chatClient: any;
	let enqueueWebhook: jest.Mock;
	let broadcast: jest.Mock;
	let logger: any;
	let lurkingUsers: Set<string>;
	let previousEnvironment: string | undefined;
	let previousChatFlag: string | undefined;
	let getExistingChatClient: jest.Mock;
	let initializeConstants: jest.Mock;
	let sleep: jest.Mock;
	let grantCheckInWallet: jest.Mock;
	let channelModel: { findOne: jest.Mock };
	const environment = process.env as Record<string, string | undefined>;

	function deferred<T>() {
		let resolve!: (value: T) => void;
		const promise = new Promise<T>(done => { resolve = done; });
		return { promise, resolve };
	}

	const loadModule = async (channels = [{ id: '31124455', name: 'canadiendragon' }]) => {
		jest.resetModules();
		handlers = {};
		listenerInstances = [];
		SubscriptionModel = {
			findOne: jest.fn().mockResolvedValue(null),
			find: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
			updateOne: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(undefined) }),
			findOneAndDelete: jest.fn().mockResolvedValue(null),
			deleteMany: jest.fn().mockResolvedValue(undefined),
		};
		retryManager = {
			markFailed: jest.fn().mockResolvedValue(undefined),
			markSucceeded: jest.fn().mockResolvedValue(undefined),
		};
		apiClient = {
			chat: { sendAnnouncement: jest.fn().mockResolvedValue(undefined) },
			listEventSubSubscriptions: jest.fn().mockResolvedValue({ data: [] }),
		};
		chatClient = {
			say: jest.fn().mockResolvedValue(undefined),
			isConnected: true,
		};
		getExistingChatClient = jest.fn(() => chatClient);
		enqueueWebhook = jest.fn().mockResolvedValue(undefined);
		broadcast = jest.fn();
		logger = {
			debug: jest.fn(),
			info: jest.fn(),
			warn: jest.fn(),
			error: jest.fn(),
		};
		lurkingUsers = new Set(['viewer']);
		initializeConstants = jest.fn().mockResolvedValue(undefined);
		sleep = jest.fn().mockResolvedValue(undefined);
		grantCheckInWallet = jest.fn().mockResolvedValue(true);
		channelModel = { findOne: jest.fn() };

		class MockEventSubWsListener {
			start = jest.fn();
			stop = jest.fn();
			callbacks: Record<string, (...args: any[]) => unknown> = {};
			constructor(_options: unknown) {
				const proxy = new Proxy(this, {
					get: (target, property, receiver) => {
						if (Reflect.has(target, property)) return Reflect.get(target, property, receiver);
						if (typeof property === 'string' && property.startsWith('on')) {
							return (...args: any[]) => {
								handlers[property] = args[args.length - 1];
								target.callbacks[property] = args[args.length - 1];
								if (args.length > 1) {
									target.callbacks[`${property}:${args[0]}`] = args[args.length - 1];
								}
							};
						}
						return undefined;
					},
				});
				listenerInstances.push(proxy);
				return proxy;
			}
		}

		jest.doMock('../src/twitch/eventSubClient', () => ({ TwitchEventSubClient: MockEventSubWsListener }));
		apiClient.channels = { getChannelInfoById: jest.fn().mockResolvedValue({ gameId: 'game-1' }) };
		jest.doMock('../src/api/userApiClient', () => ({ getUserApi: jest.fn().mockResolvedValue(apiClient) }));
		jest.doMock('../src/chat', () => ({ getExistingChatClient }));
		jest.doMock('../src/database/models/eventSubscriptions', () => ({ SubscriptionModel }));
		jest.doMock('../src/EventSub/retryManager', () => ({ __esModule: true, default: retryManager }));
		jest.doMock('../src/EventSub/subscriptionLimiter', () => ({ __esModule: true, default: { schedule: jest.fn() } }));
		jest.doMock('../src/Discord/webhookQueue', () => ({ enqueueWebhook }));
		jest.doMock('../src/util/logger', () => ({ __esModule: true, default: logger }));
		jest.doMock('../src/util/monitorBroadcaster', () => ({ broadcast }));
		jest.doMock('../src/util/constants', () => ({
			initializeConstants,
			broadcasterInfo: channels,
			moderatorIDs: [],
			openDevBotID: '659523613',
			PromoteWebhookID: 'live-webhook',
			PromoteWebhookToken: 'live-token',
			TwitchActivityWebhookID: 'activity-webhook',
			TwitchActivityWebhookToken: 'activity-token',
		}));
		jest.doMock('../src/util/util', () => ({ sleep }));
		jest.doMock('../src/Commands/Information/lurk', () => ({ lurkingUsers }));
		jest.doMock('../src/database/models/LurkModel', () => ({
			LurkMessageModel: { deleteMany: jest.fn().mockResolvedValue(undefined) },
		}));
		jest.doMock('../src/database/models/channel', () => ({ __esModule: true, default: channelModel }));
		jest.doMock('../src/services/balanceAdapter', () => ({ creditWallet: jest.fn().mockResolvedValue(undefined) }));
		jest.doMock('../src/services/economyService', () => ({ grantChannelPointsWalletReward: grantCheckInWallet }));
		jest.doMock('../src/database/models/followMessages', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
		return import('../src/EventSubEvents');
	};

	beforeEach(() => {
		previousEnvironment = environment.ENVIRONMENT;
		previousChatFlag = environment.ENABLE_CHAT;
		environment.ENVIRONMENT = 'test';
		environment.ENABLE_CHAT = 'true';
		jest.clearAllMocks();
	});

	afterEach(() => {
		jest.restoreAllMocks();
		if (previousEnvironment === undefined) delete environment.ENVIRONMENT;
		else environment.ENVIRONMENT = previousEnvironment;
		if (previousChatFlag === undefined) delete environment.ENABLE_CHAT;
		else environment.ENABLE_CHAT = previousChatFlag;
	});

	test('persists a newly created subscription and clears its retry record', async () => {
		const { getEventSubs } = await loadModule();
		await getEventSubs();

		await handlers.onSubscriptionCreateSuccess({
			id: 'sub-1',
			authUserId: 'user-1',
			type: 'channel.follow',
			version: '2',
			condition: { broadcaster_user_id: '31124455' },
			status: 'enabled',
			transport: { method: 'websocket' },
		});

		expect(SubscriptionModel.updateOne).toHaveBeenCalledWith(
			{ subscriptionId: 'sub-1', authUserId: 'user-1' },
			{ $set: expect.objectContaining({ type: 'channel.follow', version: '2', status: 'enabled' }) },
			{ upsert: true },
		);
		expect(retryManager.markSucceeded).toHaveBeenCalledWith('sub-1', 'user-1');
	});

	test('removes local subscription rows no longer present in Twitch', async () => {
		const { getEventSubs } = await loadModule();
		SubscriptionModel.find.mockReturnValue({
			lean: jest.fn().mockResolvedValue([
				{ subscriptionId: 'stale-sub', authUserId: 'user-1' },
				{ subscriptionId: 'active-sub', authUserId: 'user-1' },
			]),
		});
		apiClient.listEventSubSubscriptions.mockResolvedValue({
			data: [{ id: 'active-sub' }],
		});
		await getEventSubs();

		await handlers.onUserSocketConnect('user-1');

		expect(SubscriptionModel.find).toHaveBeenCalledWith({ authUserId: 'user-1' });
		expect(SubscriptionModel.findOneAndDelete).toHaveBeenCalledTimes(1);
		expect(SubscriptionModel.findOneAndDelete).toHaveBeenCalledWith({
			subscriptionId: 'stale-sub',
			authUserId: 'user-1',
		});
	});

	test('treats an existing subscription as idempotent and does not overwrite it', async () => {
		const { getEventSubs } = await loadModule();
		SubscriptionModel.findOne.mockResolvedValue({ subscriptionId: 'sub-1' });
		await getEventSubs();

		await handlers.onSubscriptionCreateSuccess({ id: 'sub-1', authUserId: 'user-1' });

		expect(SubscriptionModel.updateOne).not.toHaveBeenCalled();
		expect(retryManager.markSucceeded).not.toHaveBeenCalled();
	});

	test('on create failure, removes stale duplicate records and records a retry', async () => {
		const { getEventSubs } = await loadModule();
		await getEventSubs();
		const conflict = new Error('Twitch returned 409 conflict');

		await handlers.onSubscriptionCreateFailure(
			{ id: 'sub-1', authUserId: 'user-1' },
			conflict,
		);

		expect(SubscriptionModel.findOneAndDelete).toHaveBeenCalledWith({
			subscriptionId: 'sub-1',
			authUserId: 'user-1',
		});
		expect(retryManager.markFailed).toHaveBeenCalledWith('sub-1', 'user-1', conflict.toString());
	});

	test('keeps event handlers on the same listener when the socket disconnects', async () => {
		const { initializeTwitchEventSub, getEventSubs } = await loadModule();
		await initializeTwitchEventSub();
		const listener = listenerInstances[0];
		const followHandler = listener.callbacks.onChannelFollow;
		await listener.callbacks.onUserSocketDisconnect('user-1', new Error('connection lost'));
		expect(await getEventSubs()).toBe(listener);
		expect(listenerInstances).toHaveLength(1);
		expect(listener.stop).not.toHaveBeenCalled();
		expect(listener.callbacks.onChannelFollow).toBe(followHandler);
		expect(logger.error).toHaveBeenCalledWith('Socket disconnected for user user-1', expect.any(Error));
	});

	test('stops the EventSub listener and prevents recreating it during shutdown', async () => {
		const { getEventSubs, shutdownTwitchEventSub } = await loadModule();
		const listener = await getEventSubs();

		await shutdownTwitchEventSub();

		expect(listener.stop).toHaveBeenCalledTimes(1);
		await expect(getEventSubs()).rejects.toThrow('Cannot create an EventSub listener after shutdown has started');
		await expect(shutdownTwitchEventSub()).resolves.toBeUndefined();
		expect(listenerInstances).toHaveLength(1);
	});

	test('reloads one listener with functional handlers and coalesces concurrent reloads', async () => {
		const { initializeTwitchEventSub, recreateEventSubs } = await loadModule();
		await initializeTwitchEventSub();
		const old = listenerInstances[0];
		await Promise.all([recreateEventSubs(), recreateEventSubs()]);
		expect(initializeConstants).toHaveBeenCalledTimes(1);
		expect(old.stop).toHaveBeenCalledTimes(1);
		expect(listenerInstances).toHaveLength(2);
		const replacement = listenerInstances[1];
		expect(replacement.callbacks.onChannelFollow).toEqual(expect.any(Function));
		await replacement.callbacks.onChannelFollow({
			userDisplayName: 'PixelPilot',
			getUser: jest.fn().mockResolvedValue({ description: '', displayName: 'PixelPilot', profilePictureUrl: 'https://example.com/p.png' }),
		});
		expect(broadcast).toHaveBeenCalledWith('eventsub:follow', { broadcaster: 'canadiendragon', user: 'PixelPilot' });
	});

	test('preserves the existing listener if broadcaster refresh fails', async () => {
		const { initializeTwitchEventSub, recreateEventSubs, getEventSubs } = await loadModule();
		await initializeTwitchEventSub();
		const old = listenerInstances[0];
		initializeConstants.mockRejectedValueOnce(new Error('refresh failed'));
		await expect(recreateEventSubs()).rejects.toThrow('refresh failed');
		expect(old.stop).not.toHaveBeenCalled();
		expect(await getEventSubs()).toBe(old);
		expect(old.callbacks.onChannelFollow).toEqual(expect.any(Function));
	});

	test('allows a later reload after replacement initialization fails', async () => {
		const { initializeTwitchEventSub, recreateEventSubs } = await loadModule();
		await initializeTwitchEventSub();
		const old = listenerInstances[0];
		const getUserApi = require('../src/api/userApiClient').getUserApi;
		getUserApi.mockRejectedValueOnce(new Error('API unavailable'));
		await expect(recreateEventSubs()).rejects.toThrow('API unavailable');
		expect(old.stop).toHaveBeenCalledTimes(1);
		await expect(recreateEventSubs()).resolves.toBeUndefined();
		expect(listenerInstances).toHaveLength(2);
		expect(listenerInstances[1].callbacks.onChannelFollow).toEqual(expect.any(Function));
	});

	test('emits the matching stream monitor event on each transition', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		await handlers.onStreamOnline({
			getStream: jest.fn().mockResolvedValue({ userDisplayName: 'Streamer' }),
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		});
		expect(broadcast.mock.calls.filter(call => call[0].startsWith('eventsub:stream'))).toEqual([
			['eventsub:streamOnline', { broadcaster: 'canadiendragon', displayName: 'Streamer' }],
		]);
		await handlers.onStreamOffline({ getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }) });
		expect(broadcast.mock.calls.filter(call => call[0].startsWith('eventsub:stream'))).toEqual([
			['eventsub:streamOnline', { broadcaster: 'canadiendragon', displayName: 'Streamer' }],
			['eventsub:streamOffline', { broadcaster: 'canadiendragon', displayName: 'Streamer' }],
		]);
	});

	test('does not announce an online event whose lookup finishes after offline', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		const stream = deferred<{ userDisplayName: string }>();
		const online = handlers.onStreamOnline({
			getStream: jest.fn().mockReturnValue(stream.promise),
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		});
		await handlers.onStreamOffline({ getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }) });
		stream.resolve({ userDisplayName: 'Streamer' });
		await online;

		expect(broadcast.mock.calls.filter(call => call[0].startsWith('eventsub:stream'))).toEqual([
			['eventsub:streamOffline', { broadcaster: 'canadiendragon', displayName: 'Streamer' }],
		]);
		expect(apiClient.chat.sendAnnouncement).toHaveBeenCalledTimes(1);
		expect(apiClient.chat.sendAnnouncement).toHaveBeenCalledWith('31124455', expect.objectContaining({ color: 'primary' }));
		expect(enqueueWebhook).toHaveBeenCalledTimes(1);
		expect(enqueueWebhook).toHaveBeenCalledWith('live-webhook', 'live-token', { content: 'Streamer has gone offline' });
		expect(chatClient.say).toHaveBeenCalledTimes(1);
	});

	test('does not announce online when its broadcaster lookup finishes after offline', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		const broadcaster = deferred<{ displayName: string }>();
		const started = deferred<void>();
		const online = handlers.onStreamOnline({
			getStream: jest.fn().mockResolvedValue({ userDisplayName: 'Streamer' }),
			getBroadcaster: jest.fn(() => { started.resolve(); return broadcaster.promise; }),
		});
		await started.promise;
		await handlers.onStreamOffline({ getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }) });
		broadcaster.resolve({ displayName: 'Streamer' });
		await online;
		expect(broadcast.mock.calls.filter(call => call[0].startsWith('eventsub:stream')).map(call => call[0]))
			.toEqual(['eventsub:streamOffline']);
		expect(enqueueWebhook).toHaveBeenCalledTimes(1);
	});

	test('does not emit stale offline messages or clear new lurks after a new online event', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		const broadcaster = deferred<{ displayName: string }>();
		const started = deferred<void>();
		const offline = handlers.onStreamOffline({
			getBroadcaster: jest.fn(() => { started.resolve(); return broadcaster.promise; }),
		});
		await started.promise;
		await handlers.onStreamOnline({
			getStream: jest.fn().mockResolvedValue({ userDisplayName: 'Streamer' }),
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		});
		lurkingUsers.add('new-viewer');
		broadcaster.resolve({ displayName: 'Streamer' });
		await offline;

		expect(broadcast.mock.calls.filter(call => call[0].startsWith('eventsub:stream'))).toEqual([
			['eventsub:streamOnline', { broadcaster: 'canadiendragon', displayName: 'Streamer' }],
		]);
		expect(apiClient.chat.sendAnnouncement).toHaveBeenCalledTimes(1);
		expect(enqueueWebhook).toHaveBeenCalledTimes(1);
		expect(lurkingUsers.has('new-viewer')).toBe(true);
		expect(require('../src/database/models/LurkModel').LurkMessageModel.deleteMany).toHaveBeenCalledTimes(1);
	});

	test('stops remaining online notifications when offline arrives during the delay', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		const waiting = deferred<void>();
		const reachedDelay = deferred<void>();
		sleep.mockImplementationOnce(() => Promise.resolve())
			.mockImplementationOnce(() => { reachedDelay.resolve(); return waiting.promise; });
		const online = handlers.onStreamOnline({
			getStream: jest.fn().mockResolvedValue({ userDisplayName: 'Streamer' }),
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		});
		await reachedDelay.promise;
		await handlers.onStreamOffline({ getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }) });
		waiting.resolve();
		await online;

		expect(enqueueWebhook).toHaveBeenCalledTimes(1);
		expect(enqueueWebhook).toHaveBeenCalledWith('live-webhook', 'live-token', { content: 'Streamer has gone offline' });
		expect(chatClient.say).toHaveBeenCalledTimes(1);
	});

	test('waits for an in-flight online announcement before completing the offline transition', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		const announcement = deferred<void>();
		const started = deferred<void>();
		apiClient.chat.sendAnnouncement.mockImplementationOnce(() => { started.resolve(); return announcement.promise; });
		const online = handlers.onStreamOnline({
			getStream: jest.fn().mockResolvedValue({ userDisplayName: 'Streamer' }),
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		});
		await started.promise;
		let offlineCompleted = false;
		const offline = Promise.resolve(handlers.onStreamOffline({
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		})).then(() => { offlineCompleted = true; });
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(offlineCompleted).toBe(false);
		expect(broadcast).not.toHaveBeenCalledWith('eventsub:streamOffline', expect.anything());
		announcement.resolve();
		await Promise.all([online, offline]);
		expect(offlineCompleted).toBe(true);
		expect(broadcast.mock.calls.filter(call => call[0].startsWith('eventsub:stream')).map(call => call[0]))
			.toEqual(['eventsub:streamOnline', 'eventsub:streamOffline']);
		expect(enqueueWebhook).toHaveBeenCalledTimes(1);
	});

	test('waits for an in-flight offline webhook before announcing the next online transition', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		const webhook = deferred<void>();
		const started = deferred<void>();
		enqueueWebhook.mockImplementationOnce(() => { started.resolve(); return webhook.promise; });
		const offline = handlers.onStreamOffline({
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		});
		await started.promise;
		let onlineCompleted = false;
		const online = Promise.resolve(handlers.onStreamOnline({
			getStream: jest.fn().mockResolvedValue({ userDisplayName: 'Streamer' }),
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		})).then(() => { onlineCompleted = true; });
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(onlineCompleted).toBe(false);
		expect(broadcast).not.toHaveBeenCalledWith('eventsub:streamOnline', expect.anything());
		webhook.resolve();
		await Promise.all([offline, online]);
		expect(broadcast.mock.calls.filter(call => call[0].startsWith('eventsub:stream')).map(call => call[0]))
			.toEqual(['eventsub:streamOffline', 'eventsub:streamOnline']);
		expect(chatClient.say).toHaveBeenCalledTimes(1);
		expect(chatClient.say).toHaveBeenCalledWith('canadiendragon', expect.stringContaining('!help'));
	});

	test('invalidates delayed stream notifications across EventSub listener reloads', async () => {
		const { initializeTwitchEventSub, recreateEventSubs } = await loadModule();
		await initializeTwitchEventSub();
		const stream = deferred<{ userDisplayName: string }>();
		const oldOnline = listenerInstances[0].callbacks.onStreamOnline({
			getStream: jest.fn().mockReturnValue(stream.promise),
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		});
		await recreateEventSubs();
		await listenerInstances[1].callbacks.onStreamOffline({
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		});
		stream.resolve({ userDisplayName: 'Streamer' });
		await oldOnline;
		expect(broadcast.mock.calls.filter(call => call[0].startsWith('eventsub:stream')).map(call => call[0]))
			.toEqual(['eventsub:streamOffline']);
		expect(enqueueWebhook).toHaveBeenCalledTimes(1);
	});

	test('keeps stream transition cancellation scoped to each broadcaster', async () => {
		const { initializeTwitchEventSub } = await loadModule([
			{ id: '31124455', name: 'canadiendragon' },
			{ id: 'other-id', name: 'anotherchannel' },
		]);
		await initializeTwitchEventSub();
		const stream = deferred<{ userDisplayName: string }>();
		const online = listenerInstances[0].callbacks['onStreamOnline:31124455']({
			getStream: jest.fn().mockReturnValue(stream.promise),
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		});
		await listenerInstances[0].callbacks['onStreamOffline:other-id']({
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Other' }),
		});
		stream.resolve({ userDisplayName: 'Streamer' });
		await online;
		expect(broadcast.mock.calls.filter(call => call[0].startsWith('eventsub:stream'))).toEqual([
			['eventsub:streamOffline', { broadcaster: 'anotherchannel', displayName: 'Other' }],
			['eventsub:streamOnline', { broadcaster: 'canadiendragon', displayName: 'Streamer' }],
		]);
	});

	test('continues processing later transitions after a notification fails', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		const error = new Error('webhook unavailable');
		enqueueWebhook.mockRejectedValueOnce(error);
		await handlers.onStreamOffline({ getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }) });
		await handlers.onStreamOnline({
			getStream: jest.fn().mockResolvedValue({ userDisplayName: 'Streamer' }),
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		});
		expect(logger.error).toHaveBeenCalledWith(error);
		expect(broadcast.mock.calls.filter(call => call[0].startsWith('eventsub:stream')).map(call => call[0]))
			.toEqual(['eventsub:streamOffline', 'eventsub:streamOnline']);
		expect(enqueueWebhook).toHaveBeenCalledTimes(2);
	});

	test('uses broadcaster name when the online stream lookup fails', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		const error = new Error('stream lookup unavailable');
		await expect(handlers.onStreamOnline({
			getStream: jest.fn().mockRejectedValue(error),
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		})).resolves.toBeUndefined();
		expect(logger.warn).toHaveBeenCalledWith('Failed to look up online stream details', error);
		expect(broadcast).toHaveBeenCalledWith('eventsub:streamOnline', { broadcaster: 'canadiendragon', displayName: 'Streamer' });
		expect(apiClient.chat.sendAnnouncement).toHaveBeenCalledWith('31124455', expect.objectContaining({ message: expect.stringContaining('Streamer') }));
		expect(enqueueWebhook).toHaveBeenCalledTimes(1);
	});

	test('uses the configured channel name when both online lookups fail', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		const error = new Error('Twitch unavailable');
		await expect(handlers.onStreamOnline({
			getStream: jest.fn().mockRejectedValue(error),
			getBroadcaster: jest.fn().mockRejectedValue(error),
		})).resolves.toBeUndefined();
		expect(logger.warn).toHaveBeenCalledWith('Failed to look up online stream details', error);
		expect(logger.warn).toHaveBeenCalledWith('Failed to look up online stream broadcaster', error);
		expect(broadcast).toHaveBeenCalledWith('eventsub:streamOnline', { broadcaster: 'canadiendragon', displayName: 'canadiendragon' });
		expect(enqueueWebhook).toHaveBeenCalledTimes(1);
	});

	test('uses stream metadata when the online broadcaster lookup fails', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		const error = new Error('broadcaster unavailable');
		await handlers.onStreamOnline({
			getStream: jest.fn().mockResolvedValue({ userDisplayName: 'Streamer' }),
			getBroadcaster: jest.fn().mockRejectedValue(error),
		});
		expect(logger.warn).toHaveBeenCalledWith('Failed to look up online stream broadcaster', error);
		expect(broadcast).toHaveBeenCalledWith('eventsub:streamOnline', { broadcaster: 'canadiendragon', displayName: 'Streamer' });
	});

	test('uses the configured channel name and clears lurks when offline lookup fails', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		const error = new Error('broadcaster lookup unavailable');
		await expect(handlers.onStreamOffline({ getBroadcaster: jest.fn().mockRejectedValue(error) })).resolves.toBeUndefined();
		expect(logger.warn).toHaveBeenCalledWith('Failed to look up offline stream broadcaster', error);
		expect(broadcast).toHaveBeenCalledWith('eventsub:streamOffline', { broadcaster: 'canadiendragon', displayName: 'canadiendragon' });
		expect(enqueueWebhook).toHaveBeenCalledTimes(1);
		expect(lurkingUsers.size).toBe(0);
		expect(require('../src/database/models/LurkModel').LurkMessageModel.deleteMany).toHaveBeenCalledWith({});
	});

	test('clears lurks even if offline webhook delivery fails', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		const error = new Error('webhook queue unavailable');
		enqueueWebhook.mockRejectedValue(error);
		await expect(handlers.onStreamOffline({
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		})).resolves.toBeUndefined();
		expect(logger.error).toHaveBeenCalledWith(error);
		expect(lurkingUsers.size).toBe(0);
		expect(require('../src/database/models/LurkModel').LurkMessageModel.deleteMany).toHaveBeenCalledWith({});
	});

	test('logs offline lurk persistence cleanup failures', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		const error = new Error('database unavailable');
		require('../src/database/models/LurkModel').LurkMessageModel.deleteMany.mockRejectedValue(error);
		await expect(handlers.onStreamOffline({
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		})).resolves.toBeUndefined();
		expect(logger.error).toHaveBeenCalledWith('Failed to clear lurk messages after stream offline', error);
		expect(lurkingUsers.size).toBe(0);
		expect(broadcast).toHaveBeenCalledWith('eventsub:streamOffline', expect.anything());
	});

	test.each([null, { gameId: '' }])('uses default follow messages without a category (%p)', async channel => {
		const { initializeTwitchEventSub } = await loadModule();
		apiClient.channels.getChannelInfoById.mockResolvedValue(channel);
		const FollowMessage = require('../src/database/models/followMessages').default;
		FollowMessage.findOne.mockResolvedValue({ messages: ['Welcome ${e.userDisplayName}'] });
		await initializeTwitchEventSub();
		await handlers.onChannelFollow({
			userDisplayName: 'PixelPilot',
			getUser: jest.fn().mockResolvedValue({ description: '', displayName: 'PixelPilot', profilePictureUrl: 'https://example.com/p.png' }),
		});
		expect(FollowMessage.findOne).toHaveBeenCalledWith({ name: 'default' });
		expect(enqueueWebhook).toHaveBeenCalledTimes(1);
		expect(broadcast).toHaveBeenCalledWith('eventsub:follow', expect.objectContaining({ user: 'PixelPilot' }));
	});

	test('offline handler announces the end of stream and clears lurk state', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		const lurkModel = require('../src/database/models/LurkModel').LurkMessageModel;

		await handlers.onStreamOffline({
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		});

		expect(apiClient.chat.sendAnnouncement).toHaveBeenCalledWith('31124455', {
			color: 'primary',
			message: 'Streamer has gone offline, thank you for stopping by!',
		});
		expect(enqueueWebhook).toHaveBeenCalledWith('live-webhook', 'live-token', {
			content: 'Streamer has gone offline',
		});
		expect(chatClient.say).toHaveBeenCalledWith(
			'canadiendragon',
			'dont forget you can join the Discord Server too, https://discord.com/invite/UhQuaASkKR',
		);
		expect(lurkingUsers.size).toBe(0);
		expect(lurkModel.deleteMany).toHaveBeenCalledWith({});
	});

	test('offline handler logs chat failures and continues other event processing', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		apiClient.chat.sendAnnouncement.mockRejectedValue(new Error('announcement unavailable'));
		await initializeTwitchEventSub();

		await expect(handlers.onStreamOffline({
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		})).resolves.toBeUndefined();

		expect(logger.warn).toHaveBeenCalledWith('EventSub chat API action failed', expect.any(Error));
		expect(enqueueWebhook).toHaveBeenCalled();
		expect(lurkingUsers.has('viewer')).toBe(false);
	});

	test('registers EventSub without starting chat and skips chat output while disabled', async () => {
		environment.ENABLE_CHAT = 'false';
		const { initializeTwitchEventSub } = await loadModule();
		await initializeTwitchEventSub();
		expect(getExistingChatClient).not.toHaveBeenCalled();
		expect(handlers.onStreamOffline).toEqual(expect.any(Function));

		await handlers.onStreamOffline({
			getBroadcaster: jest.fn().mockResolvedValue({ displayName: 'Streamer' }),
		});

		expect(getExistingChatClient).not.toHaveBeenCalled();
		expect(chatClient.say).not.toHaveBeenCalled();
		expect(apiClient.chat.sendAnnouncement).not.toHaveBeenCalled();
		expect(enqueueWebhook).toHaveBeenCalled();
		expect(lurkingUsers.size).toBe(0);
	});

	test('handles missing and restarted chat clients at event time without stopping notifications', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		getExistingChatClient.mockReturnValue(undefined);
		await initializeTwitchEventSub();
		expect(getExistingChatClient).not.toHaveBeenCalled();
		const event = {
			userDisplayName: 'PixelPilot',
			getUser: jest.fn().mockResolvedValue({
				description: '', displayName: 'PixelPilot', profilePictureUrl: 'https://example.com/profile.png',
			}),
		};
		await handlers.onChannelFollow(event);
		expect(logger.warn).toHaveBeenCalledWith('EventSub chat message skipped: chat is not connected');
		expect(enqueueWebhook).toHaveBeenCalledTimes(1);
		expect(broadcast).toHaveBeenCalledWith('eventsub:follow', expect.anything());

		getExistingChatClient.mockReturnValue(chatClient);
		chatClient.say.mockRejectedValueOnce(new Error('chat unavailable'));
		await handlers.onChannelFollow(event);
		expect(logger.warn).toHaveBeenCalledWith('EventSub chat message failed', expect.any(Error));
		expect(enqueueWebhook).toHaveBeenCalledTimes(2);
		await handlers.onChannelFollow(event);
		expect(chatClient.say).toHaveBeenCalledTimes(2);
		expect(enqueueWebhook).toHaveBeenCalledTimes(3);
	});

	test.each(['onChannelSubscription', 'onChannelSubscriptionGift', 'onChannelSubscriptionMessage'])(
		'%s sends only to the broadcaster login', async handler => {
			const { initializeTwitchEventSub } = await loadModule([{ id: '1234', name: 'streamer' }, { id: '5678', name: 'other' }]);
			await initializeTwitchEventSub();
			const viewer = async () => ({ name: 'viewer', displayName: 'Viewer', profilePictureUrl: 'https://example.com/user.png' });
			const event = {
				getUser: viewer, getGifter: viewer, getBroadcaster: async () => ({ broadcasterType: 'affiliate' }),
				userName: 'viewer', userDisplayName: 'Viewer', gifterDisplayName: 'Viewer', broadcasterName: 'streamer',
				broadcasterDisplayName: 'Streamer', amount: 1, tier: '1000', cumulativeMonths: 3, streakMonths: 2, messageText: 'hello',
			};
			const callbacks = listenerInstances[0].callbacks;
			await callbacks[handler + ':5678']({ ...event, broadcasterName: 'other' });
			await callbacks[handler + ':1234'](event);
			expect(chatClient.say.mock.calls.map(([channel]: string[]) => channel)).toEqual(['other', 'streamer']);
		},
	);

	test('warning acknowledgement goes to the matching broadcaster ID', async () => {
		const { initializeTwitchEventSub } = await loadModule([{ id: '1234', name: 'first' }, { id: '5678', name: 'second' }]);
		apiClient.whispers = { sendWhisper: jest.fn() };
		await initializeTwitchEventSub();
		await listenerInstances[0].callbacks['onChannelWarningAcknowledge:5678']({ userDisplayName: 'Viewer' });
		expect(apiClient.whispers.sendWhisper).toHaveBeenCalledWith('659523613', '5678', expect.any(String));
	});

	test('follow handler uses built-in welcome messages when no configured messages exist', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		const FollowMessage = require('../src/database/models/followMessages').default;
		jest.spyOn(Math, 'random').mockReturnValue(0);
		await initializeTwitchEventSub();

		await handlers.onChannelFollow({
			userDisplayName: 'PixelPilot',
			getUser: jest.fn().mockResolvedValue({
				description: '',
				displayName: 'PixelPilot',
				profilePictureUrl: 'https://example.com/profile.png',
			}),
		});

		expect(FollowMessage.findOne).toHaveBeenNthCalledWith(1, { gameId: 'game-1' });
		expect(FollowMessage.findOne).toHaveBeenNthCalledWith(2, { name: 'default' });
		expect(chatClient.say).toHaveBeenCalledWith(
			'canadiendragon',
			expect.stringContaining('PixelPilot'),
		);
		expect(enqueueWebhook).toHaveBeenCalledWith(
			'activity-webhook',
			'activity-token',
			{ embeds: [expect.anything()] },
		);
		expect(broadcast).toHaveBeenCalledWith('eventsub:follow', {
			broadcaster: 'canadiendragon',
			user: 'PixelPilot',
		});
		expect(logger.warn).toHaveBeenCalledWith(
			'No default follow messages found; using built-in follow messages.',
		);
	});

	test('grants the fixed wallet amount for Check In without applying the legacy cost-based award', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		enqueueWebhook.mockRejectedValueOnce(new Error('Discord unavailable'));
		await initializeTwitchEventSub();

		await handlers.onChannelPointsCustomRewardRedemptionAdd({
			id: 'redemption-1',
			redeemed_at: '2024-01-01T23:59:59Z',
			user_id: 'viewer-1',
			userDisplayName: 'PixelPilot',
			reward: { title: 'Check In', cost: 500 },
			user_input: '',
		});

		expect(grantCheckInWallet).toHaveBeenCalledWith(
			'redemption-1',
			'viewer-1',
			'PixelPilot',
			'Check In',
			150,
			{ bonus: 0, capDays: 7, redeemedAt: '2024-01-01T23:59:59Z' },
		);
		expect(require('../src/services/balanceAdapter').creditWallet).not.toHaveBeenCalled();
		expect(channelModel.findOne).not.toHaveBeenCalled();
		expect(logger.warn).toHaveBeenCalledWith(
			'Failed to enqueue channel points redemption webhook',
			expect.any(Error),
		);
		expect(broadcast).toHaveBeenCalledWith('eventsub:redemption', {
			broadcaster: 'canadiendragon',
			user: 'PixelPilot',
			reward: 'Check In',
			cost: 500,
			message: '',
		});
		expect(logger.info).not.toHaveBeenCalledWith('Channel Points Check In reward granted', expect.anything());
	});

	test('broadcasts a redemption to the monitor even when its wallet payout fails', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		grantCheckInWallet.mockRejectedValueOnce(new Error('SQLite unavailable'));
		await initializeTwitchEventSub();

		await handlers.onChannelPointsCustomRewardRedemptionAdd({
			id: 'redemption-failed-payout',
			user_id: 'viewer-1',
			userDisplayName: 'PixelPilot',
			reward: { title: 'Check In', cost: 500 },
			user_input: '',
		});

		expect(broadcast).toHaveBeenCalledWith('eventsub:redemption', {
			broadcaster: 'canadiendragon',
			user: 'PixelPilot',
			reward: 'Check In',
			cost: 500,
			message: '',
		});
		expect(logger.error).toHaveBeenCalledWith('Error in channel points redemption handler', expect.any(Error));
	});

	test('keeps the existing optional cost-based wallet credit for other rewards', async () => {
		const { initializeTwitchEventSub } = await loadModule();
		channelModel.findOne.mockResolvedValue({ channelPointsEnabled: true });
		await initializeTwitchEventSub();

		await handlers.onChannelPointsCustomRewardRedemptionAdd({
			id: 'redemption-2',
			user_id: 'viewer-2',
			userDisplayName: 'PixelPilot',
			reward: { title: 'Hydrate', cost: 250 },
			user_input: '',
		});

		expect(require('../src/services/balanceAdapter').creditWallet)
			.toHaveBeenCalledWith('viewer-2', 250, 'PixelPilot', '31124455');
		expect(grantCheckInWallet).not.toHaveBeenCalled();
	});
});
