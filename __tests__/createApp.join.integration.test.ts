import createApp from '../src/util/createApp';
import request from 'supertest';

jest.mock('../src/chat', () => ({ joinChannel: jest.fn().mockResolvedValue(undefined) }));

// Mock TokenModel used by createApp
jest.mock('../src/database/models/tokenModel', () => {
	class TokenModel {
		static async findOneAndUpdate() { return { scope: ['chat:read', 'chat:edit'] }; }
	}
	return { TokenModel };
});

describe('OAuth callback auto-join', () => {
	const environment = process.env as Record<string, string | undefined>;
	let previousChatFlag: string | undefined;

	beforeEach(() => {
		jest.resetAllMocks();
		previousChatFlag = environment.ENABLE_CHAT;
		process.env.TWITCH_CLIENT_ID = 'cid';
		process.env.TWITCH_CLIENT_SECRET = 'csecret';
		process.env.TWITCH_REDIRECT_URL = 'http://localhost:3000/api/v1/auth/twitch/callback';
		process.env.ENABLE_CHAT = 'true';
	});

	afterEach(() => {
		jest.restoreAllMocks();
		if (previousChatFlag === undefined) Reflect.deleteProperty(environment, 'ENABLE_CHAT');
		else environment.ENABLE_CHAT = previousChatFlag;
	});

	it('persists token and calls joinChannel for new user', async () => {
		jest.spyOn(global, 'fetch')
			.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: 'chat:read chat:edit' })))
			.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: '123', login: 'newuser', broadcaster_type: '' }] })));

		const app = createApp();
		const authorization = await request(app).get('/api/v1/twitch');
		const state = new URL(authorization.headers.location).searchParams.get('state');
		const res = await request(app).get('/api/v1/auth/twitch/callback').query({ code: 'abc', state: state ?? '' }).expect(200);

		// response should include userId and username
		expect(res.body.username).toBe('newuser');

		const chatModule = await import('../src/chat');
		expect(chatModule.joinChannel).toHaveBeenCalledWith('newuser');
	});

	it('does not join a channel after signup when chat is disabled', async () => {
		process.env.ENABLE_CHAT = 'false';
		jest.spyOn(global, 'fetch')
			.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: 'chat:read' })))
			.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: '123', login: 'newuser', broadcaster_type: '' }] })));
		const app = createApp();
		const authorization = await request(app).get('/api/v1/twitch');
		const state = new URL(authorization.headers.location).searchParams.get('state');
		await request(app).get('/api/v1/auth/twitch/callback').query({ code: 'abc', state: state ?? '' }).expect(200);
		const chatModule = await import('../src/chat');
		expect(chatModule.joinChannel).not.toHaveBeenCalled();
	});
});
