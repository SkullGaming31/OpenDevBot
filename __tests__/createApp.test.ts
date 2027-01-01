/* eslint-disable @typescript-eslint/no-explicit-any */
jest.resetModules();
jest.setTimeout(20000);

const fetchMock = jest.fn();

const tokenDoc = { scope: ['chat:read', 'chat:edit'] };
const findOneAndUpdateMock = jest.fn().mockResolvedValue(tokenDoc);
const TokenModelMock: any = { find: () => ({ execSync: () => [] }), findOneAndUpdate: findOneAndUpdateMock };

jest.doMock('../src/database/models/tokenModel', () => ({ TokenModel: TokenModelMock }));

import request from 'supertest';

describe('createApp', () => {
	const environment = process.env as Record<string, string | undefined>;
	let previousChatFlag: string | undefined;

	beforeEach(() => {
		previousChatFlag = environment.ENABLE_CHAT;
		jest.clearAllMocks();
		fetchMock.mockReset();
		jest.spyOn(global, 'fetch').mockImplementation(fetchMock);
		process.env.TWITCH_CLIENT_ID = 'cid';
		process.env.TWITCH_CLIENT_SECRET = 'csecret';
		process.env.TWITCH_REDIRECT_URL = 'http://localhost/api/v1/auth/twitch/callback';
		environment.ENABLE_CHAT = 'false';
	});

	afterEach(() => {
		jest.restoreAllMocks();
		if (previousChatFlag === undefined) delete environment.ENABLE_CHAT;
		else environment.ENABLE_CHAT = previousChatFlag;
	});

	it('redirects to Twitch authorize URL', async () => {
		const createApp = (await import('../src/util/createApp')).default as any;
		const app = createApp();
		const res = await request(app).get('/api/v1/twitch');
		expect(res.status).toBe(302);
		expect(res.headers.location).toContain('id.twitch.tv/oauth2/authorize');
		expect(res.headers.location).toContain('client_id=cid');
		expect(new URL(res.headers.location).searchParams.get('state')).toMatch(/^[a-f0-9]{64}$/);
	});

	it.each(['user', 'bot'])('prompts to verify the Twitch account for %s signup', async type => {
		const createApp = (await import('../src/util/createApp')).default as any;
		const app = createApp();
		const res = await request(app).get('/api/v1/twitch').query({ type });

		expect(res.status).toBe(302);
		expect(new URL(res.headers.location).searchParams.get('force_verify')).toBe('true');
	});

	it('handles oauth callback success and saves token', async () => {
		fetchMock
			.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: 'chat:read chat:edit' })))
			.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: 'u1', login: 'tester', broadcaster_type: '' }] })));

		const createApp = (await import('../src/util/createApp')).default as any;
		const app = createApp();
		const authorization = await request(app).get('/api/v1/twitch');
		const state = new URL(authorization.headers.location).searchParams.get('state');

		const res = await request(app).get('/api/v1/auth/twitch/callback').query({ code: 'abc', state: state ?? '' });
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ userId: 'u1', username: 'tester' });
		expect(findOneAndUpdateMock).toHaveBeenCalledWith(
			{ user_id: 'u1' },
			expect.objectContaining({ $set: expect.objectContaining({ login: 'tester' }) }),
			{ upsert: true, returnDocument: 'after' }
		);
	});

	it('returns 500 when Twitch rejects the token exchange', async () => {
		fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'invalid_grant' }), { status: 400 }));

		const createApp = (await import('../src/util/createApp')).default as any;
		const app = createApp();
		const authorization = await request(app).get('/api/v1/twitch');
		const state = new URL(authorization.headers.location).searchParams.get('state');

		const res = await request(app).get('/api/v1/auth/twitch/callback').query({ code: 'abc', state: state ?? '' });
		expect(res.status).toBe(500);
		expect(res.body).toHaveProperty('details');
	});

	it('rejects the bot account during streamer signup without overwriting its token', async () => {
		process.env.OPENDEVBOT_ID = '659523613';
		fetchMock
			.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'bot-at', refresh_token: 'bot-rt', expires_in: 3600, scope: 'chat:read' })))
			.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: '659523613', login: 'opendevbot' }] })));

		const createApp = (await import('../src/util/createApp')).default as any;
		const app = createApp();
		const authorization = await request(app).get('/api/v1/twitch').query({ type: 'user' });
		const state = new URL(authorization.headers.location).searchParams.get('state');

		const res = await request(app).get('/api/v1/auth/twitch/callback').query({ code: 'abc', state: state ?? '' });

		expect(res.status).toBe(409);
		expect(res.body.error).toContain('Wrong Twitch account');
		expect(findOneAndUpdateMock).not.toHaveBeenCalled();
	});

	it('rejects callbacks without a valid OAuth state before exchanging the code', async () => {
		const createApp = (await import('../src/util/createApp')).default as any;
		const app = createApp();

		const res = await request(app).get('/api/v1/auth/twitch/callback').query({ code: 'abc', state: 'invalid' });

		expect(res.status).toBe(400);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
