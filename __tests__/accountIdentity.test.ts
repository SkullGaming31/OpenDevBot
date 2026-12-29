import Bank from '../src/database/models/bankAccount';
import { UserModel } from '../src/database/models/userModel';
import { resolveAccountId } from '../src/services/accountIdentity';
import { creditWallet, getWalletBalance } from '../src/services/balanceAdapter';
import { useInMemorySqliteDatabase } from './sqliteTestSetup';

useInMemorySqliteDatabase();

test('a login and its Twitch ID share one wallet after reconciliation', async () => {
	await Bank.create({ userId: 'alice', balance: { bank: 2, wallet: 3 } });
	await Bank.create({ username: 'Alice', balance: { bank: 4, wallet: 5 } });
	await Bank.create({ userId: '123', balance: { bank: 6, wallet: 7 } });
	await UserModel.create({ id: '123', username: 'alice' });
	expect(await creditWallet('123', 1, 'Alice')).toBe(16);
	expect(await getWalletBalance('alice')).toBe(16);
	expect(await Bank.countDocuments({})).toBe(1);
	expect((await Bank.findOne({ userId: '123' }))?.balance.bank).toBe(12);
});

test('conflicting Twitch IDs never merge based on a shared login', async () => {
	await Bank.create({ userId: '123', username: 'alice', balance: { bank: 0, wallet: 5 } });
	await UserModel.create({ id: '456', username: 'alice' });
	expect(resolveAccountId('alice', '456')).toBe('456');
	expect(() => resolveAccountId('alice')).toThrow('Ambiguous');
	expect((await Bank.findOne({ userId: '123' }))?.balance.wallet).toBe(5);
});
