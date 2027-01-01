import { exportRoom, restoreRoom } from '../src/services/roomBackup';
import BankAccount from '../src/database/models/bankAccount';
import ChannelPointsRedemptionGrant from '../src/database/models/channelPointsRedemption';
import MarketplaceItem from '../src/database/models/marketplaceItem';
import TransactionLog from '../src/database/models/transactionLog';
import { closeSqliteDatabase, getSqliteDatabase, openSqliteDatabase } from '../src/database/sqliteConnection';
import {
	buyItem,
	moveBankFunds,
	deposit,
	EconomyError,
	grantChannelPointsWalletReward,
	getOrCreateAccount,
	transfer,
	withdraw,
} from '../src/services/economyService';

describe('economyService', () => {
	beforeAll(() => {
		openSqliteDatabase(':memory:');
	});

	beforeEach(() => {
		const db = getSqliteDatabase();
		db.exec(`CREATE TABLE IF NOT EXISTS application_documents (
			collection TEXT NOT NULL,
			id TEXT NOT NULL,
			document TEXT NOT NULL,
			PRIMARY KEY (collection, id)
		)`);
		db.prepare('DELETE FROM application_documents').run();
	});

	afterAll(() => {
		closeSqliteDatabase();
	});

	test('bank moves conserve funds and reject overdrafts', async () => {
		await BankAccount.create({ userId: '7', balance: { bank: 5, wallet: 10 } });
		expect(moveBankFunds('7', 8, 'deposit').balance).toEqual({ bank: 13, wallet: 2 });
		expect(() => moveBankFunds('7', 3, 'deposit')).toThrow('Insufficient');
		expect(moveBankFunds('7', 13, 'withdraw').balance).toEqual({ bank: 0, wallet: 15 });
		expect(() => moveBankFunds('7', 1, 'withdraw')).toThrow('Insufficient');
		expect(await TransactionLog.countDocuments({})).toBe(2);
	});

	test.each(['deposit', 'withdraw'] as const)('rolls back %s when logging fails', async direction => {
		const balance = { bank: 20, wallet: 10 };
		await BankAccount.create({ userId: '7', balance });
		const spy = jest.spyOn(TransactionLog, 'createSync').mockImplementationOnce(() => { throw new Error('disk full'); });
		try {
			expect(() => moveBankFunds('7', 5, direction)).toThrow('disk full');
			expect((await BankAccount.findOne({ userId: '7' }))?.balance).toEqual(balance);
		} finally { spy.mockRestore(); }
	});

	test('getOrCreateAccount initializes and reuses the account', async () => {
		const first = await getOrCreateAccount('user-1');
		const second = await getOrCreateAccount('user-1');

		expect(first.balance).toEqual({ bank: 0, wallet: 0 });
		expect(second._id).toBe(first._id);
	});

	test('deposit validates the amount, updates balance, and records metadata', async () => {
		await expect(deposit('user-1', 0)).rejects.toBeInstanceOf(EconomyError);
		const account = await deposit('user-1', 50, { reason: 'test' });
		const log = await TransactionLog.findOne({ type: 'deposit' });

		expect(account.balance).toEqual({ bank: 50, wallet: 0 });
		expect(log?.to).toBe('user-1');
		expect(log?.meta).toEqual({ reason: 'test' });
	});

	test('withdraw rejects insufficient funds and debits a funded account', async () => {
		await BankAccount.create({ userId: 'user-1', balance: { bank: 20, wallet: 0 } });

		await expect(withdraw('user-1', 30)).rejects.toThrow('Insufficient funds');
		const account = await withdraw('user-1', 5);

		expect(account.balance).toEqual({ bank: 15, wallet: 0 });
	});

	test('credits a channel-points reward once per redemption and records it', async () => {
		await expect(grantChannelPointsWalletReward('redemption-1', 'user-1', 'Viewer', 'Check In', 150))
			.resolves.toBe(true);
		await expect(grantChannelPointsWalletReward('redemption-1', 'user-1', 'Viewer', 'Check In', 150))
			.resolves.toBe(false);

		expect((await BankAccount.findOne({ userId: 'user-1' }))?.balance).toEqual({ bank: 0, wallet: 150 });
		expect(await ChannelPointsRedemptionGrant.countDocuments({ redemptionId: 'redemption-1' })).toBe(1);
		expect(await TransactionLog.findOne({ type: 'reward' })).toMatchObject({
			to: 'user-1',
			amount: 150,
			meta: { source: 'twitch_channel_points', redemptionId: 'redemption-1', rewardTitle: 'Check In' },
		});
	});

	test('Check In advances once per UTC day, caps the bonus and resets after a gap', async () => {
		const redeem = (id: string, time: string, user = 'viewer') =>
			grantChannelPointsWalletReward(id, user, user, 'Check In', 150, {
				bonus: 10, capDays: 3, redeemedAt: '2024-01-' + time + 'Z',
			});
		await redeem('a', '01T23:59:59');
		expect(await Promise.all([redeem('b', '02T00:00:00'), redeem('b', '02T00:00:00')])).toEqual([true, false]);
		await redeem('c', '02T12:00:00');
		await redeem('late', '01T12:00:00');
		await redeem('other', '02T12:00:00', 'other');
		expect(await BankAccount.findOne({ userId: 'other' })).toMatchObject({ checkInStreak: 1, balance: { wallet: 150 } });
		const backup = exportRoom();
		await BankAccount.deleteMany({});
		restoreRoom(backup);
		expect(await BankAccount.findOne({ userId: 'viewer' })).toMatchObject({ checkInStreak: 2, balance: { wallet: 610 } });
		await redeem('d', '03T00:00:00');
		await redeem('e', '04T00:00:00');
		expect(await BankAccount.findOne({ userId: 'viewer' })).toMatchObject({ checkInStreak: 4, balance: { wallet: 950 } });
		await redeem('f', '06T00:00:00');
		expect(await BankAccount.findOne({ userId: 'viewer' })).toMatchObject({ checkInStreak: 1, balance: { wallet: 1100 } });
		delete backup.records.BankAccount[0].checkInDay;
		expect(() => restoreRoom(backup)).toThrow('Invalid Check In streak');
	});

	test('a failed Check In audit rolls back the wallet, streak and redemption marker', async () => {
		const redeem = () => grantChannelPointsWalletReward('retry', 'viewer', 'Viewer', 'Check In', 150,
			{ bonus: 10, capDays: 7, redeemedAt: '' });
		const audit = jest.spyOn(TransactionLog, 'createSync').mockImplementationOnce(() => { throw new Error('audit unavailable'); });
		try {
			await expect(redeem()).rejects.toThrow('audit unavailable');
		} finally {
			audit.mockRestore();
		}
		expect(await BankAccount.findOne({ userId: 'viewer' })).toBeNull();
		await expect(redeem()).resolves.toBe(true);
		expect(await BankAccount.findOne({ userId: 'viewer' })).toMatchObject({ checkInStreak: 1, balance: { wallet: 150 } });
	});

	test('preserves a legacy numeric bank balance when awarding a wallet reward', async () => {
		getSqliteDatabase().prepare(
			'INSERT INTO application_documents (collection, id, document) VALUES (?, ?, ?)',
		).run(
			'BankAccount',
			'legacy-account',
			JSON.stringify({ _id: 'legacy-account', userId: 'legacy-user', username: 'LegacyViewer', balance: 75 }),
		);

		await grantChannelPointsWalletReward('redemption-legacy', 'legacy-user', 'LegacyViewer', 'Check In', 150);

		expect((await BankAccount.findOne({ userId: 'legacy-user' }))?.balance).toEqual({ bank: 75, wallet: 150 });
	});

	test('rejects invalid channel-points reward grants', async () => {
		await expect(grantChannelPointsWalletReward('', 'user-1', 'Viewer', 'Check In', 150))
			.rejects.toBeInstanceOf(EconomyError);
		await expect(grantChannelPointsWalletReward('redemption-2', 'user-1', 'Viewer', 'Check In', 0))
			.rejects.toBeInstanceOf(EconomyError);
	});

	test('transfer debits and credits accounts atomically', async () => {
		await BankAccount.create([
			{ userId: 'sender', balance: { bank: 40, wallet: 0 } },
			{ userId: 'recipient', balance: { bank: 5, wallet: 0 } },
		]);

		await expect(transfer('sender', 'recipient', 50)).rejects.toThrow('Insufficient funds');
		expect((await BankAccount.findOne({ userId: 'sender' }))?.balance.bank).toBe(40);

		await transfer('sender', 'recipient', 10, { reason: 'gift' });

		expect((await BankAccount.findOne({ userId: 'sender' }))?.balance.bank).toBe(30);
		expect((await BankAccount.findOne({ userId: 'recipient' }))?.balance.bank).toBe(15);
		expect(await TransactionLog.countDocuments({ type: 'transfer' })).toBe(1);
		await expect(transfer('sender', 'recipient', 0)).rejects.toBeInstanceOf(EconomyError);
	});

	test('buyItem transfers payment, removes the listing, and records the purchase', async () => {
		await BankAccount.create([
			{ userId: 'buyer', balance: { bank: 25, wallet: 0 } },
			{ userId: 'seller', balance: { bank: 0, wallet: 0 } },
		]);
		await MarketplaceItem.create({ itemId: 'item-1', sellerId: 'seller', price: 10 });

		await expect(buyItem('buyer', 'missing')).rejects.toThrow('Item not found');
		await expect(buyItem('buyer', 'item-1')).resolves.toEqual({ success: true });

		expect((await BankAccount.findOne({ userId: 'buyer' }))?.balance.bank).toBe(15);
		expect((await BankAccount.findOne({ userId: 'seller' }))?.balance.bank).toBe(10);
		expect(await MarketplaceItem.findOne({ itemId: 'item-1' })).toBeNull();
		expect(await TransactionLog.countDocuments({ type: 'purchase' })).toBe(1);
	});
});
