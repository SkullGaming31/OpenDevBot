import request from 'supertest';
import Bank from '../src/database/models/bankAccount';
import Log from '../src/database/models/transactionLog';
import { getSqliteDatabase } from '../src/database/sqliteConnection';
import { economyAnalytics } from '../src/services/economyAnalytics';
import { saveEconomyCurrencyName } from '../src/services/economyCurrency';
import { transfer } from '../src/services/economyService';
import { useInMemorySqliteDatabase } from './sqliteTestSetup';

useInMemorySqliteDatabase();
afterEach(() => jest.restoreAllMocks());

test('empty economy has no transactions or balances', async () => {
	const result = await economyAnalytics();
	expect(result).toMatchObject({ bank: 0, wallet: 0, total: 0, funded: 0, accounts: 0 });
	expect(result.periods.map(p => p.entries)).toEqual([0, 0, 0, 0]);
});

test('admin analytics keeps circulation independent of transfer legs and hides viewer details', async () => {
	jest.replaceProperty(process, 'env', { ...process.env, ADMIN_API_TOKEN: 'test-admin' });
	const app = (await import('../src/util/createApp')).default();
	const url = '/api/v1/admin/control-room/economy-analytics';
	await request(app).get(url).expect(401);
	await saveEconomyCurrencyName('coins');
	Bank.createSync({ userId: 'private-a', balance: { wallet: 10, bank: 100 } });
	Bank.createSync({ userId: 'private-b', balance: { wallet: 0, bank: 0 } });
	Bank.createSync({ userId: 'private-c', balance: { wallet: 0, bank: 0 } });
	getSqliteDatabase().prepare('INSERT INTO application_documents(collection,id,document) VALUES (?,?,?)')
		.run('BankAccount', 'legacy', JSON.stringify({ _id: 'legacy', userId: 'private-d', balance: 30 }));
	await transfer('private-a', 'private-b', 40, { reason: 'private-note' });
	const reply = await request(app).get(url).set('x-admin-token', 'test-admin').expect(200);
	expect(reply.text).not.toContain('private-');
	expect(reply.body).toMatchObject({ currency: 'coins', total: 140, bank: 130, wallet: 10, accounts: 4, funded: 3 });
	expect(reply.body.periods[0].groups).toEqual(['deposit', 'withdraw', 'transfer'].map(type => ({ type, count: 1, amount: 40 })));
});

test('rolling windows include their exact boundary and exclude future entries', async () => {
	const now = Date.parse('2026-01-01T12:00:00Z');
	for (const days of [-1, 0, 1, 2, 7, 8, 30, 31]) {
		Log.createSync({ type: 'reward', amount: 10, createdAt: new Date(now - days * 86400000) });
	}
	const { periods } = await economyAnalytics(now);
	expect(periods.map(p => [p.days, p.entries, p.groups[0].amount])).toEqual([
		[1, 2, 20], [7, 4, 40], [30, 6, 60], [0, 8, 80],
	]);
});
