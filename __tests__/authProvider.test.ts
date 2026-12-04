describe('native Twitch token manager', () => {
	const environment = process.env as Record<string, string | undefined>;
	const originalClientId = environment.TWITCH_CLIENT_ID;
	const originalClientSecret = environment.TWITCH_CLIENT_SECRET;

	beforeEach(() => {
		jest.resetModules();
		jest.clearAllMocks();
		environment.TWITCH_CLIENT_ID = 'test-client-id';
		environment.TWITCH_CLIENT_SECRET = 'test-client-secret';
	});

	afterEach(() => {
		jest.restoreAllMocks();
		if (originalClientId === undefined) delete environment.TWITCH_CLIENT_ID;
		else environment.TWITCH_CLIENT_ID = originalClientId;
		if (originalClientSecret === undefined) delete environment.TWITCH_CLIENT_SECRET;
		else environment.TWITCH_CLIENT_SECRET = originalClientSecret;
	});

	test('uses the configured bot token for chat credentials', async () => {
		const tokens = [{
			user_id: '659523613',
			login: 'OpenDevBot',
			access_token: 'bot-access',
			refresh_token: 'bot-refresh',
			scope: ['chat:read', 'chat:edit'],
			expires_in: 3600,
			obtainmentTimestamp: Math.floor(Date.now() / 1000),
		}];
		await jest.isolateModulesAsync(async () => {
			jest.doMock('../src/database/models/tokenModel', () => ({ TokenModel: { find: jest.fn().mockResolvedValue(tokens) } }));
			const { getChatAuthProvider } = await import('../src/auth/authProvider');
			const manager = await getChatAuthProvider();
			await expect(manager.getChatCredentials()).resolves.toEqual({ accessToken: 'bot-access', login: 'opendevbot' });
		});
	});

	test('does not use another account token for bot chat credentials', async () => {
		const streamerToken = {
			user_id: '31124455',
			login: 'canadiendragon',
			access_token: 'streamer-access',
			refresh_token: 'streamer-refresh',
			scope: ['chat:read', 'chat:edit'],
			expires_in: 3600,
			obtainmentTimestamp: Math.floor(Date.now() / 1000),
		};
		await jest.isolateModulesAsync(async () => {
			jest.doMock('../src/database/models/tokenModel', () => ({
				TokenModel: { find: jest.fn().mockResolvedValue([streamerToken]), findOne: jest.fn().mockResolvedValue(null) },
			}));
			const { getChatAuthProvider } = await import('../src/auth/authProvider');
			const manager = await getChatAuthProvider();
			await expect(manager.getChatCredentials()).rejects.toThrow('No Twitch chat token is available for bot user');
		});
	});

	test('coalesces concurrent refreshes and persists the rotated token', async () => {
		const token = {
			user_id: '31124455',
			login: 'canadiendragon',
			access_token: 'expired-access',
			refresh_token: 'old-refresh',
			scope: ['channel:read:subscriptions'],
			expires_in: 3600,
			obtainmentTimestamp: 1,
		};
		const findOneAndUpdate = jest.fn().mockResolvedValue(undefined);
		const fetchMock = jest.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({
				access_token: 'fresh-access',
				refresh_token: 'new-refresh',
				expires_in: 3600,
				scope: ['channel:read:subscriptions'],
			}),
		} as Response);
		jest.spyOn(global, 'fetch').mockImplementation(fetchMock);

		await jest.isolateModulesAsync(async () => {
			jest.doMock('../src/database/models/tokenModel', () => ({
				TokenModel: { find: jest.fn().mockResolvedValue([token]), findOneAndUpdate },
			}));
			const { getAuthProvider } = await import('../src/auth/authProvider');
			const manager = await getAuthProvider();
			await expect(Promise.all([manager.getAccessToken(token.user_id), manager.getAccessToken(token.user_id)]))
				.resolves.toEqual(['fresh-access', 'fresh-access']);
		});

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(findOneAndUpdate).toHaveBeenCalledWith(
			{ user_id: token.user_id },
			{ $set: expect.objectContaining({ access_token: 'fresh-access', refresh_token: 'new-refresh' }) },
			{ upsert: true, returnDocument: 'after' },
		);
	});

	test('refreshes legacy Twurple tokens with millisecond obtainment timestamps', async () => {
		const token = {
			user_id: '31124455',
			login: 'canadiendragon',
			access_token: 'legacy-access',
			refresh_token: 'legacy-refresh',
			scope: ['channel:read:subscriptions'],
			expires_in: 3600,
			obtainmentTimestamp: Date.now() - 4 * 60 * 60 * 1000,
		};
		const fetchMock = jest.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({
				access_token: 'fresh-access',
				refresh_token: 'fresh-refresh',
				expires_in: 3600,
				scope: ['channel:read:subscriptions'],
			}),
		} as Response);
		jest.spyOn(global, 'fetch').mockImplementation(fetchMock);

		await jest.isolateModulesAsync(async () => {
			jest.doMock('../src/database/models/tokenModel', () => ({
				TokenModel: { find: jest.fn().mockResolvedValue([token]), findOneAndUpdate: jest.fn().mockResolvedValue(undefined) },
			}));
			const { getAuthProvider } = await import('../src/auth/authProvider');
			const manager = await getAuthProvider();
			await expect(manager.getAccessToken(token.user_id)).resolves.toBe('fresh-access');
		});

		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test('surfaces expired tokens that cannot be refreshed', async () => {
		const token = {
			user_id: '31124455',
			login: 'canadiendragon',
			access_token: 'expired-access',
			refresh_token: '',
			scope: [],
			expires_in: 3600,
			obtainmentTimestamp: 1,
		};
		await jest.isolateModulesAsync(async () => {
			jest.doMock('../src/database/models/tokenModel', () => ({ TokenModel: { find: jest.fn().mockResolvedValue([token]) } }));
			const { getAuthProvider } = await import('../src/auth/authProvider');
			const manager = await getAuthProvider();
			await expect(manager.getAccessToken(token.user_id)).rejects.toThrow('expired and has no refresh token');
		});
	});
});
