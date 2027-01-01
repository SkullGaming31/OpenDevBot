import { useInMemorySqliteDatabase } from '../sqliteTestSetup';
import { jest } from '@jest/globals';

describe('beg command', () => {
	beforeEach(() => {
		jest.resetModules();
		jest.clearAllMocks();
	});

	useInMemorySqliteDatabase();

	test('cooldown path informs user to wait', async () => {
		const say = jest.fn();
		jest.doMock('../../src/chat', () => ({ getChatClient: async () => ({ say }) }));
		// Keep the real Twitch API and auth provider out of this unit test.
		jest.doMock('../../src/api/userApiClient', () => ({ getUserApi: async () => ({ users: { getUserByName: (jest.fn() as any).mockReturnValue(undefined) } }) }));

		const { UserModel } = await import('../../src/database/models/userModel');
		UserModel.createSync({ id: 'u1', username: 'user', lastBegTime: new Date() });

		const cmd = await import('../../src/Commands/Fun/beg');
		const msg: any = { channelId: 'chan', userInfo: { userId: 'u1', userName: 'u1' } };

		await cmd.default.execute('#chan', 'User', [], '', msg);

		expect(say).toHaveBeenCalled();
		const called = String(say.mock.calls[0][1]);
		expect(called).toMatch(/you must wait/i);
	});

	test('configured chance, shorter cooldown and fixed payout apply together', async () => {
		jest.doMock('../../src/services/controlRoom', () => ({
			readSettings: () => ({ config: { economy: { begHours: 1, begChance: 100, begMin: 250, begMax: 250 } } })
		}));
		jest.doMock('../../src/chat', () => ({ getChatClient: async () => ({ say: jest.fn() }) }));
		const creditWallet = jest.fn();
		jest.doMock('../../src/services/balanceAdapter', () => ({ creditWallet }));
		const { UserModel } = await import('../../src/database/models/userModel');
		UserModel.createSync({ id: '1', username: 'user', lastBegTime: new Date(Date.now() - 3600000) });
		jest.doMock('crypto', () => ({ ...jest.requireActual<typeof import('crypto')>('crypto'), randomInt: (_min: number, max: number) => max - 1 }));
		try {
			const cmd = await import('../../src/Commands/Fun/beg');
			await cmd.default.execute('#chan', 'User', [], '!beg', { channelId: 'chan', userInfo: { userId: '1', userName: 'user' } } as any);
			expect(creditWallet).toHaveBeenCalledWith('1', 250, 'user', 'chan');
		} finally {
			jest.dontMock('../../src/services/controlRoom');
		}
	});

	test('successful beg credits wallet and announces', async () => {
		const say = jest.fn();
		jest.doMock('../../src/chat', () => ({ getChatClient: async () => ({ say }) }));
		// Keep the real Twitch API and auth provider out of this unit test.
		jest.doMock('../../src/api/userApiClient', () => ({ getUserApi: async () => ({ users: { getUserByName: (jest.fn() as any).mockReturnValue(undefined) } }) }));

		// mock crypto.randomInt for success, amount, and selection
		jest.doMock('crypto', () => ({ ...jest.requireActual<typeof import('crypto')>('crypto'), randomInt: (jest.fn() as any).mockReturnValueOnce(1).mockReturnValueOnce(10).mockReturnValueOnce(0) }));

		// mock balanceAdapter.creditWallet
		jest.doMock('../../src/services/balanceAdapter', () => ({ creditWallet: (jest.fn() as any).mockResolvedValue(undefined) }));

		const cmd = await import('../../src/Commands/Fun/beg');
		const msg: any = { channelId: 'chan', userInfo: { userId: 'u1', userName: 'u1' } };

		await cmd.default.execute('#chan', 'User', [], '!beg', msg);

		// creditWallet should have been called with amount 10
		const bal = await import('../../src/services/balanceAdapter');
		expect((bal as any).creditWallet).toHaveBeenCalled();
		expect(say).toHaveBeenCalled();
		const found = say.mock.calls.find((c: any[]) => /points/i.test(String(c[1])));
		expect(found).toBeDefined();
		const announced = String(found ? found[1] : '');
		expect(announced).toMatch(/points/i);
	});

	test('a loss blocks overlapping and subsequent attempts until expiry', async () => {
		const say = jest.fn();
		jest.doMock('../../src/chat', () => ({ getChatClient: async () => ({ say }) }));
		// Keep the real Twitch API and auth provider out of this unit test.
		jest.doMock('../../src/api/userApiClient', () => ({ getUserApi: async () => ({ users: { getUserByName: (jest.fn() as any).mockReturnValue(undefined) } }) }));

		// force failure (randomInt > success threshold)
		jest.doMock('crypto', () => ({ ...jest.requireActual<typeof import('crypto')>('crypto'), randomInt: (jest.fn() as any).mockReturnValueOnce(99).mockReturnValueOnce(0).mockReturnValueOnce(99).mockReturnValueOnce(0) }));
		jest.doMock('../../src/services/balanceAdapter', () => ({ creditWallet: (jest.fn() as any) }));

		const cmd = await import('../../src/Commands/Fun/beg');
		const msg: any = { channelId: 'chan', userInfo: { userId: 'u1', userName: 'u1' } };

		const attempt = () => cmd.default.execute('#chan', 'User', [], '!beg', msg);
		jest.useFakeTimers();
		try {
			await Promise.all([attempt(), attempt()]);
			expect(say.mock.calls[0][1]).toMatch(/Try again in 12h/);
			expect(say.mock.calls[1][1]).toMatch(/must wait 12h/);
			jest.advanceTimersByTime(12 * 3600000 - 1000);
			await attempt();
			expect(say.mock.calls[2][1]).toMatch(/must wait 0h 0m 1s/);
			jest.advanceTimersByTime(1000);
			await attempt();
			expect(say.mock.calls[3][1]).toMatch(/Try again in 12h/);
			const bal = await import('../../src/services/balanceAdapter');
			expect((bal as any).creditWallet).not.toHaveBeenCalled();
		} finally {
			jest.useRealTimers();
		}
	});
});
