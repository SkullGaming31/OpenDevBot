/* eslint-disable @typescript-eslint/no-explicit-any */

describe('chat lifecycle and message handling', () => {
	let chatClient: any;
	let lurkingUsers: Set<string>;
	let UserModel: any;
	let LurkMessageModel: any;
	let userApiClient: any;
	let usernames: string[];
	let broadcast: jest.Mock;

	beforeEach(() => {
		jest.resetModules();
		jest.clearAllMocks();
		jest.useFakeTimers();

		chatClient = {
			handlers: {} as Record<string, (...args: any[]) => unknown>,
			onJoin: jest.fn(function (this: any, cb) { this.handlers.join = cb; }),
			onPart: jest.fn(function (this: any, cb) { this.handlers.part = cb; }),
			onMessage: jest.fn(function (this: any, cb) { this.handlers.message = cb; }),
			onAuthenticationFailure: jest.fn(),
			connect: jest.fn(),
			join: jest.fn().mockResolvedValue(undefined),
			part: jest.fn().mockResolvedValue(undefined),
			reconnect: jest.fn(),
			say: jest.fn().mockResolvedValue(undefined),
			action: jest.fn().mockResolvedValue(undefined),
			disconnect: jest.fn().mockResolvedValue(undefined),
			isConnected: true,
		};
		lurkingUsers = new Set<string>();
		usernames = ['firstchannel', 'OpenDevBot'];
		UserModel = {
			find: jest.fn().mockResolvedValue([]),
			findOne: jest.fn().mockResolvedValue(null),
			findOneAndUpdate: jest.fn().mockResolvedValue(null),
			create: jest.fn().mockResolvedValue(null),
		};
		LurkMessageModel = {
			findOne: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(null) }),
			deleteOne: jest.fn().mockResolvedValue(undefined),
		};
		userApiClient = {
			streams: { getStreamByUserId: jest.fn().mockResolvedValue(null) },
			users: { getUserByName: jest.fn().mockResolvedValue({ id: 'user-1' }) },
			channels: {
				getChannelInfoById: jest.fn().mockResolvedValue({ id: '31124455' }),
				getChannelEditors: jest.fn().mockResolvedValue([]),
			},
			moderation: { checkUserMod: jest.fn().mockResolvedValue(true) },
			chat: { getChatters: jest.fn().mockResolvedValue({ data: [] }) },
		};
		broadcast = jest.fn();

		jest.doMock('../src/twitch/chatClient', () => ({
			TwitchChatClient: jest.fn(() => chatClient),
		}));
		jest.doMock('fs', () => ({
			...jest.requireActual('fs'),
			readdirSync: jest.fn(() => []),
		}));
		jest.doMock('../src/api/userApiClient', () => ({ getUserApi: jest.fn().mockResolvedValue(userApiClient) }));
		jest.doMock('../src/auth/authProvider', () => ({ getChatAuthProvider: jest.fn().mockResolvedValue({}) }));
		jest.doMock('../src/database/tokenStore', () => ({ getUsernamesFromDatabase: jest.fn().mockResolvedValue(usernames) }));
		jest.doMock('../src/database/models/userModel', () => ({ UserModel }));
		jest.doMock('../src/database/models/LurkModel', () => ({ LurkMessageModel }));
		jest.doMock('../src/database/models/knownBotsModel', () => ({ __esModule: true, default: { findOne: jest.fn().mockResolvedValue(null) } }));
		jest.doMock('../src/Commands/Information/lurk', () => ({ lurkingUsers }));
		jest.doMock('../src/util/constants', () => ({
			TwitchActivityWebhookID: 'webhook-id',
			TwitchActivityWebhookToken: 'webhook-token',
			broadcasterInfo: [{ id: '31124455', name: 'firstchannel' }],
			openDevBotID: '659523613',
		}));
		jest.doMock('../src/util/util', () => ({ sleep: jest.fn().mockResolvedValue(undefined) }));
		jest.doMock('../src/util/monitorBroadcaster', () => ({ broadcast }));
		jest.doMock('../src/services/balanceAdapter', () => ({ creditWallet: jest.fn().mockResolvedValue(undefined) }));
		jest.doMock('../src/Discord/webhookQueue', () => ({ enqueueWebhook: jest.fn().mockResolvedValue(undefined) }));
	});

	afterEach(async () => {
		try {
			const { shutdownChat } = await import('../src/chat');
			await shutdownChat();
		} finally {
			jest.useRealTimers();
		}
	});

	test('connects once without interrupting authentication, and joins after the startup delay', async () => {
		const { initializeChat, joinedChannels } = await import('../src/chat');
		await initializeChat();

		expect(chatClient.connect).toHaveBeenCalledTimes(1);
		expect(chatClient.reconnect).not.toHaveBeenCalled();
		expect(joinedChannels.has('opendevbot')).toBe(false);
		expect(joinedChannels.has('firstchannel')).toBe(true);

		await jest.advanceTimersByTimeAsync(2000);
		expect(chatClient.join).toHaveBeenCalledWith('firstchannel');
		expect(joinedChannels.has('firstchannel')).toBe(true);
		expect(chatClient.join).not.toHaveBeenCalledWith('OpenDevBot');
	});

	test('normalizes dynamic channel joins and ignores the bot channel and duplicate joins', async () => {
		const { getChatClient, joinChannel, joinedChannels } = await import('../src/chat');
		await getChatClient();

		await joinChannel('#NewChannel');
		expect(chatClient.join).toHaveBeenCalledWith('NewChannel');
		expect(joinedChannels.has('NewChannel')).toBe(true);

		await joinChannel('OpenDevBot');
		expect(chatClient.join).toHaveBeenCalledTimes(1);

		chatClient.join.mockRejectedValueOnce(new Error('Already joined'));
		await expect(joinChannel('NewChannel')).resolves.toBeUndefined();
		expect(joinedChannels.has('NewChannel')).toBe(true);
	});

	test('message handler broadcasts, removes a chatter from lurk, and answers a mentioned saved lurk message', async () => {
		const savedMessage = { displayName: 'lurker', message: 'back soon' };
		LurkMessageModel.findOne
			.mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(savedMessage) });
		lurkingUsers.add('Chatter');

		const { initializeChat } = await import('../src/chat');
		await initializeChat();

		const msg = {
			id: 'msg-1',
			userInfo: {
				displayName: 'Chatter',
				userId: 'user-1',
				isMod: false,
				isBroadcaster: false,
			},
		};
		await chatClient.handlers.message('#canadiendragon', 'Chatter', 'hello @lurker', msg);

		expect(broadcast).toHaveBeenCalledWith('chat:message', {
			channel: '#canadiendragon',
			user: 'Chatter',
			text: 'hello @lurker',
			id: 'msg-1',
			displayName: 'Chatter',
		});
		expect(lurkingUsers.has('Chatter')).toBe(false);
		expect(LurkMessageModel.deleteOne).toHaveBeenCalledWith({ id: 'user-1' });
		expect(chatClient.say).toHaveBeenNthCalledWith(1, '#canadiendragon', 'Chatter is no longer lurking');
		expect(chatClient.say).toHaveBeenNthCalledWith(2, '#canadiendragon', "Chatter, lurker's lurk message: back soon");
	});

	test("100 repeated lookups should leave one periodic save and none after shutdown", async () => {
		usernames = [];
		const { getChatClient, shutdownChat } = await import("../src/chat");
		const start = jest.getTimerCount();
		for (let i = 0; i < 100; i++)
			await getChatClient();
		const active = jest.getTimerCount() - start;
		await shutdownChat();
		expect([active, jest.getTimerCount() - start]).toEqual([1, 0]);
	});
	test("runtime restart installs a command listener on the replacement client", async () => {
		const { initializeChat, restartChat } = await import("../src/chat");
		await initializeChat();
		chatClient.onMessage.mockClear();
		await Promise.all([restartChat(), restartChat()]);
		expect(chatClient.onMessage).toHaveBeenCalledTimes(1);
		await restartChat();
		expect(chatClient.onMessage).toHaveBeenCalledTimes(2);
	});
	test("10 viewer joins should not produce bot moderator instructions", async () => {
		usernames = [];
		userApiClient.streams.getStreamByUserId.mockResolvedValue({ id: "stream" });
		userApiClient.moderation.checkUserMod.mockResolvedValue(false);
		const { getChatClient } = await import("../src/chat");
		await getChatClient();
		for (let i = 0; i < 10; i++)
			await chatClient.handlers.join("firstchannel", "viewer" + i);
		expect([chatClient.say.mock.calls.length, chatClient.action.mock.calls.length]).toEqual([0, 0]);
	});
	test("unknown chat commands should not require Twitch editor API calls", async () => {
		const { initializeChat } = await import("../src/chat");
		await initializeChat();
		for (let i = 0; i < 50; i++)
			await chatClient.handlers.message("firstchannel", "viewer", "!unknown", { userInfo: { userId: "42", userName: "viewer", displayName: "Viewer" }, channelId: "31124455" });
		expect(userApiClient.channels.getChannelEditors).not.toHaveBeenCalled();
	});
	test("watch time pauses after stream stops even if viewer stays in IRC", async () => {
		usernames = [];
		userApiClient.streams.getStreamByUserId.mockResolvedValue({ id: "stream" });
		UserModel.findOne.mockResolvedValue({ watchTime: 0, save: jest.fn() });
		const { getChatClient } = await import("../src/chat");
		await getChatClient();
		await chatClient.handlers.join("firstchannel", "viewer");
		await jest.advanceTimersByTimeAsync(30000);
		userApiClient.streams.getStreamByUserId.mockResolvedValue(null);
		await jest.advanceTimersByTimeAsync(120000);
		const last = UserModel.findOneAndUpdate.mock.calls.reduce((sum: number, call: any) => sum + call[1].$inc.watchTime, 0);
		expect(last).toBe(30000);
	});
	test('credit timer waits for a broadcaster and resumes after configuration', async () => {
		usernames = [];
		const { broadcasterInfo } = await import('../src/util/constants');
		const saved = broadcasterInfo.splice(0);
		const { initializeChat } = await import('../src/chat');
		await initializeChat();
		await jest.advanceTimersByTimeAsync(60000);
		expect(userApiClient.streams.getStreamByUserId).not.toHaveBeenCalled();
		broadcasterInfo.push(...saved);
		await jest.advanceTimersByTimeAsync(60000);
		expect(userApiClient.streams.getStreamByUserId).toHaveBeenCalledWith(saved[0].id);
	});

	test('failed moderator lookup skips the reminder and allows a later join to retry', async () => {
		usernames = [];
		userApiClient.moderation.checkUserMod.mockRejectedValueOnce(new Error('401'));
		const { getChatClient } = await import('../src/chat');
		await getChatClient();
		await chatClient.handlers.join('firstchannel', 'opendevbot');
		await chatClient.handlers.join('firstchannel', 'opendevbot');
		expect(userApiClient.moderation.checkUserMod).toHaveBeenCalledTimes(2);
		expect(chatClient.say).not.toHaveBeenCalled();
	});

	test('reward intervals update without restarting, roles do not stack and failed lookups preserve base pay', async () => {
		const room = await import('../src/services/controlRoom');
		const config = room.defaults();
		Object.assign(config.economy, { rewardSeconds: 90, reward: 101, subscriberMultiplier: 1.5, vipMultiplier: 2, moderatorMultiplier: 3 });
		const settings = jest.spyOn(room, 'readSettings').mockReturnValue({ revision: 1, config });
		try {
			const { initializeChat } = await import('../src/chat');
			const { creditWallet } = await import('../src/services/balanceAdapter');
			userApiClient.streams.getStreamByUserId.mockResolvedValue({ id: 'stream' });
			userApiClient.chat.getChatters.mockResolvedValue({ data: ['11', '12', '13', '11'].map(userId => ({ userId, userName: 'viewer' + userId })) });
			userApiClient.getChatterRoleIds = jest.fn(async (role: string) => {
				if (role === 'moderator') throw new Error('missing scope');
				return role === 'subscriber' ? ['11', '12'] : ['11'];
			});
			await initializeChat();
			await jest.advanceTimersByTimeAsync(89999);
			expect(creditWallet).not.toHaveBeenCalled();
			await jest.advanceTimersByTimeAsync(1);
			expect((creditWallet as jest.Mock).mock.calls.map(c => c.slice(0, 2))).toEqual([['11', 202], ['12', 151], ['13', 101]]);
			expect(userApiClient.getChatterRoleIds).toHaveBeenCalledTimes(3);
			Object.assign(config.economy, { rewardSeconds: 30, subscriberMultiplier: 1, moderatorMultiplier: 1, vipMultiplier: 1 });
			await jest.advanceTimersByTimeAsync(30000);
			expect(creditWallet).toHaveBeenCalledTimes(6);
			expect(userApiClient.getChatterRoleIds).toHaveBeenCalledTimes(3);
			config.economy.reward = 0;
			await jest.advanceTimersByTimeAsync(30000);
			expect(creditWallet).toHaveBeenCalledTimes(6);
		} finally { settings.mockRestore(); }
	});

	test("known bot exclusions and normal chatter credit", async () => {
		usernames = [];
		const { initializeChat } = await import("../src/chat");
		userApiClient.streams.getStreamByUserId.mockResolvedValue({ id: "stream" });
		userApiClient.chat.getChatters.mockResolvedValue({ data: [{ userName: "helperbot", userId: "71" }, { userName: "viewer", userId: "72" }] });
		const known = (await import("../src/database/models/knownBotsModel")).default;
		(known.findOne as jest.Mock).mockResolvedValueOnce({ username: "helperbot" });
		const { creditWallet } = await import("../src/services/balanceAdapter");
		await initializeChat();
		await jest.advanceTimersByTimeAsync(60000);
		expect((creditWallet as jest.Mock).mock.calls.map(x => x[0])).toEqual(["72"]);
	});
	test("one viewer in a second channel records time against that channel", async () => {
		usernames = [];
		const { broadcasterInfo } = await import("../src/util/constants");
		broadcasterInfo.push({ ...broadcasterInfo[0], id: "2222", name: "other" });
		userApiClient.streams.getStreamByUserId.mockResolvedValue({ id: "stream" });
		const { getChatClient } = await import("../src/chat");
		await getChatClient();
		await chatClient.handlers.join("other", "viewer");
		expect(userApiClient.streams.getStreamByUserId).toHaveBeenCalledWith("2222");
	});
	test("one viewer after 50 client lookups should reuse the joined viewer identity", async () => {
		process.env.ENVIRONMENT = "prod";
		usernames = [];
		userApiClient.streams.getStreamByUserId.mockResolvedValue({ id: "stream" });
		UserModel.findOne.mockResolvedValue({ watchTime: 0, save: jest.fn() });
		const { getChatClient } = await import("../src/chat");
		for (let i = 0; i < 50; i++)
			await getChatClient();
		await chatClient.handlers.join("firstchannel", "viewer");
		userApiClient.users.getUserByName.mockClear();
		userApiClient.channels.getChannelInfoById.mockClear();
		await jest.advanceTimersByTimeAsync(60000);
		expect([userApiClient.users.getUserByName.mock.calls.length, userApiClient.channels.getChannelInfoById.mock.calls.length]).toEqual([0, 0]);
	});
});
