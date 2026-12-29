jest.setTimeout(10000);

describe('duel command (unit)', () => {
	beforeEach(() => jest.resetModules());

	test.each([true, false])('settles only accepted duels without charging the wallet (accepted=%s)', async accepted => {
		// Prepare mocks before loading the duel module
		jest.doMock('../src/chat', () => ({ getChatClient: jest.fn().mockResolvedValue({ say: jest.fn() }) }));
		jest.doMock('../src/services/balanceAdapter', () => ({
			getOrCreate: jest.fn().mockResolvedValue({ userId: 'opponent', balance: { bank: 100, wallet: 0 } }),
			debitWallet: jest.fn().mockResolvedValue(true),
			transfer: jest.fn().mockResolvedValue({}),
		}));

		// Mock sleep to auto-accept the duel by calling acceptDuel on the module when sleep is awaited
		jest.doMock('../src/util/util', () => ({
			sleep: async (ms: number) => {
				void ms;
				// require the duel module and accept the pending duel for '@opponent'
				// eslint-disable-next-line @typescript-eslint/no-var-requires
				const duelMod = require('../src/Commands/Fun/duel');
				if (duelMod && typeof duelMod.acceptDuel === 'function') {
					if (accepted) duelMod.acceptDuel('opponent');
					else duelMod.declineDuel('opponent');
				}
				return Promise.resolve();
			}
		}));

		// Now import the duel module (with mocks applied)
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const duelModule = require('../src/Commands/Fun/duel');
		const duelCommand = duelModule.default;
		const balanceAdapter = require('../src/services/balanceAdapter');

		const channel = '#test';
		const user = 'challenger';
		const args = ['@opponent', '10'];
		const text = '!duel @opponent 10';
		const msg: any = { userInfo: { userId: '111', userName: 'challenger', displayName: 'Challenger' }, channelId: '1' };

		await duelCommand.execute(channel, user, args, text, msg);

		expect(balanceAdapter.debitWallet).not.toHaveBeenCalled();
		expect(balanceAdapter.transfer).toHaveBeenCalledTimes(accepted ? 1 : 0);
	});
});
