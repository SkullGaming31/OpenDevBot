jest.mock('../src/api/userApiClient', () => ({
	getUserApi: async () => ({
		streams: { getStreamByUserId: jest.fn().mockResolvedValue(null) },
		users: { getUserByName: jest.fn().mockResolvedValue(null) },
		channels: { getChannelInfoById: jest.fn().mockResolvedValue({ id: 'chan' }) },
		moderation: { checkUserMod: jest.fn().mockResolvedValue(false) },
		chat: { getChatters: jest.fn().mockResolvedValue({ data: [] }) },
	}),
}));

jest.mock('../src/auth/authProvider', () => ({
	getChatAuthProvider: async () => ({ getChatCredentials: jest.fn().mockResolvedValue({ accessToken: 'token', login: 'opendevbot' }) }),
}));

jest.mock('../src/database/tokenStore', () => ({
	getUsernamesFromDatabase: async () => [],
}));

const mockConnect = jest.fn();
const mockDisconnect = jest.fn().mockResolvedValue(undefined);
const mockChatClient = {
	onJoin: jest.fn(),
	onPart: jest.fn(),
	onMessage: jest.fn(),
	onAuthenticationFailure: jest.fn(),
	connect: mockConnect,
	join: jest.fn(),
	part: jest.fn(),
	reconnect: jest.fn(),
	say: jest.fn(),
	action: jest.fn(),
	isConnected: true,
	disconnect: mockDisconnect,
	quit: jest.fn().mockResolvedValue(undefined),
};

jest.mock('../src/twitch/chatClient', () => ({
	TwitchChatClient: jest.fn(() => mockChatClient),
}));

// Prevent other DB models from causing import-time side effects in this test
jest.mock('../src/database/models/userModel', () => ({
	UserModel: { find: jest.fn().mockResolvedValue([]), findOne: jest.fn().mockResolvedValue(null), create: jest.fn() },
}));

describe('chat module (unit)', () => {
	beforeEach(() => {
		jest.resetModules();
		jest.clearAllMocks();
	});

	test('getChatClient initializes and shutdownChat disconnects', async () => {
		const chat = await import('../src/chat');
		const { getChatClient, shutdownChat } = chat;

		const client = await getChatClient();
		expect(client).toBeDefined();

		// calling shutdownChat should attempt to disconnect the client without throwing
		await expect(shutdownChat()).resolves.toBeUndefined();

		expect(mockDisconnect).toHaveBeenCalledTimes(1);
	});
});
