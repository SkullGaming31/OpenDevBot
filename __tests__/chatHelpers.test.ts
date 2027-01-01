describe('chat helpers', () => {
	beforeEach(() => {
		jest.resetModules();
		jest.clearAllMocks();
	});

	test('getUsernamesFromDatabase only returns the broadcaster login', async () => {
		const tokens = [{ user_id: '123', login: 'one' }, { user_id: '659523613', login: 'bot' }];
		const TokenModel = { find: jest.fn().mockResolvedValue(tokens) } as any;
		jest.doMock('../src/database/models/tokenModel', () => ({ TokenModel }));
		const { getUsernamesFromDatabase } = await import('../src/chat');
		const res = await getUsernamesFromDatabase();
		expect(res).toEqual(['one']);
		tokens.push({ user_id: '456', login: 'two' });
		await expect(getUsernamesFromDatabase()).rejects.toThrow('Multiple broadcaster');
	});

	test('getUsernamesFromDatabase throws on DB error', async () => {
		const TokenModel = { find: jest.fn().mockRejectedValue(new Error('fail')) } as any;
		jest.doMock('../src/database/models/tokenModel', () => ({ TokenModel }));
		const { getUsernamesFromDatabase } = await import('../src/chat');
		await expect(getUsernamesFromDatabase()).rejects.toThrow('fail');
	});
});
