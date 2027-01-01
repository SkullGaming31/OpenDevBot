import request from 'supertest';
import { useInMemorySqliteDatabase } from './sqliteTestSetup';
import { TokenModel } from '../src/database/models/tokenModel';
import { UserModel } from '../src/database/models/userModel';
import Bank from '../src/database/models/bankAccount';
import Transactions from '../src/database/models/transactionLog';
import { adjustViewer, viewers, viewerDetail } from '../src/services/viewers';
import { exportRoom, restoreRoom } from '../src/services/roomBackup';
import { getSqliteDatabase } from '../src/database/sqliteConnection';

useInMemorySqliteDatabase();
const base = { id: '42', username: 'sam', roles: 'User', watchTime: 61000, lastSeen: 1800000000000 };
const change = { userId: '42', action: 'wallet', delta: 5, expected: 0, reason: 'Test reward' };
let key: string, legacy: string;
beforeEach(() => {
	TokenModel.createSync({ user_id: '88', login: 'streamer' });
	key = String(UserModel.createSync({ ...base, channelId: '88', inventory: ['hat','hat'] })._id);
	legacy = String(UserModel.createSync({ ...base, channelId: '99' })._id);
});
afterEach(() => jest.restoreAllMocks());

test('viewer endpoints require admin and reject stale updates', async () => {
	jest.replaceProperty(process, 'env', { ...process.env, ADMIN_API_TOKEN: 'viewer-test' });
	const app = (await import('../src/util/createApp')).default();
	const url = '/api/v1/admin/viewers';
	const detail = url + '/' + key;
	const auth = { 'x-admin-token': 'viewer-test' };
	await request(app).get(url).expect(401);
	await request(app).get(detail).expect(401);
	await request(app).post(detail + '/adjust').send(change).expect(401);
	const result = await request(app).get(url + '?q=@SAM').set(auth).expect(200);
	expect(result.body.total).toEqual(1);
	await request(app).get(detail).set(auth).expect(200);
	await request(app).post(detail + '/adjust').set(auth).send(change).expect(200);
	await request(app).post(detail + '/adjust').set(auth).send(change).expect(409);
	expect(viewerDetail(key).balance).toEqual({ wallet: 5, bank: 0 });
});

test('legacy profiles stay inaccessible and audit history survives restore', () => {
	expect(viewers('99', 1).total).toBe(0);
	expect(() => viewerDetail(legacy)).toThrow('not found');
	expect(() => adjustViewer(legacy, change)).toThrow('not found');
	adjustViewer(key, change);
	adjustViewer(key, { ...change, action: 'bank', delta: 8 });
	const backup = exportRoom();
	const result = adjustViewer(key, { ...change, action: 'remove', item: 'hat', expected: 2 });
	expect(result.inventory).toEqual(['hat']);
	expect(viewerDetail(key)).toMatchObject({ balance: { wallet: 5, bank: 8 } });
	expect(result.history).toContainEqual(expect.objectContaining({ action: 'remove', item: 'hat', before: 2, after: 1, reason: 'Test reward' }));
	restoreRoom(backup);
	expect(viewerDetail(key)).toMatchObject({ inventory: ['hat','hat'], lastSeen: base.lastSeen });
	expect(viewerDetail(key).history).toHaveLength(3);
});

test('invalid edits cannot create accounts or logs', () => {
	for (const patch of [{ delta: -1 }, { delta: 1.1 }, { delta: 0 }, { reason: ' ' }, { userId: '99' },
		{ action: 'add', item: 'bad\nname' }, { action: 'remove', item: 'missing' }, { delta: 1e20 }]) {
		expect(() => adjustViewer(key, { ...change, ...patch })).toThrow();
	}
	expect(viewerDetail(key)).toMatchObject({ balance: null, history: [] });
});

test('offline viewer management refuses to guess between saved broadcaster accounts', () => {
	TokenModel.createSync({ user_id: '99', login: 'legacy' });
	expect(() => viewers('', 1)).toThrow('Twitch Accounts');
	expect(() => adjustViewer(key, change)).toThrow('Twitch Accounts');
	expect(Bank.find({}).execSync()).toHaveLength(0);
});

test('a failed audit insert rolls back account creation and inventory changes', () => {
	Transactions.find({}).execSync();
	getSqliteDatabase().exec("CREATE TRIGGER block_audit BEFORE INSERT ON application_documents WHEN NEW.collection='TransactionLog' BEGIN SELECT RAISE(ABORT,'audit failure'); END");
	expect(() => adjustViewer(key, change)).toThrow('audit failure');
	expect(() => adjustViewer(key, { ...change, action: 'add', item: 'boots' })).toThrow('audit failure');
	expect(Bank.find({}).execSync()).toHaveLength(0);
	expect(viewerDetail(key).inventory).toEqual(['hat', 'hat']);
});
