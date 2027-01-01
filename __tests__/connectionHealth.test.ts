import { databaseHealth, resourceHealth } from '../electron/connectionHealth';
import { TokenModel } from '../src/database/models/tokenModel';
import { closeSqliteDatabase } from '../src/database/sqliteConnection';
import { useInMemorySqliteDatabase } from './sqliteTestSetup';

useInMemorySqliteDatabase();

test('health exposes only account metadata and handles legacy milliseconds and seconds', () => {
	const now = 1800000000000;
	jest.replaceProperty(process, 'env', { ...process.env, OPENDEVBOT_ID: '10' });
	try {
		for (const [index, seconds] of [3600, 60, 1, 0].entries()) {
			TokenModel.createSync({
				user_id: String(10 + index), login: 'account' + index, access_token: 'secret', refresh_token: 'private',
				scope: [], broadcaster_type: '', expires_in: seconds,
				obtainmentTimestamp: index === 0 ? (now - 30000) / 1000 : now - 30000,
			});
		}
		const result = databaseHealth(now);
		expect(result.readable).toBe(true);
		expect(result.accounts.sort((a,b) => a.login.localeCompare(b.login))).toEqual([
			{ role: 'Bot', login: 'account0', state: 'Current', expires: now + 3570000 },
			{ role: 'Broadcaster', login: 'account1', state: 'Due soon', expires: now + 30000 },
			{ role: 'Broadcaster', login: 'account2', state: 'Expired', expires: now - 29000 },
			{ role: 'Broadcaster', login: 'account3', state: 'Unknown', expires: null },
		]);
	} finally { jest.restoreAllMocks(); }
});

test('closed database is reported without throwing', () => {
	closeSqliteDatabase();
	expect(databaseHealth()).toEqual({ readable: false, accounts: [] });
});

test('desktop readings include renderer processes', () => {
	const data = resourceHealth([1,2].map(i => ({ memory: { workingSetSize: i * 1024 }, cpu: { percentCPUUsage: i / 10 } })));
	expect(data).toMatchObject({ desktopMiB: 3, cpu: 0.3 });
});
