import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AutomaticBackups, backupDefaults } from '../electron/automaticBackups';
import { useInMemorySqliteDatabase } from './sqliteTestSetup';
import { UserModel } from '../src/database/models/userModel';
import { restoreRoom } from '../src/services/roomBackup';

useInMemorySqliteDatabase();
let root: string;
let service: AutomaticBackups;
const report = jest.fn();
const create = () => new AutomaticBackups(root, async () => undefined, report);

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), 'odb-backups-'));
	report.mockClear();
	service = create();
});

afterEach(async () => {
	await service.stop();
	jest.useRealTimers();
	await fs.rm(root, { recursive: true, force: true });
});

test('startup captures restorable data, shutdown rotates only verified automatic snapshots', async () => {
	UserModel.createSync({ id: '42', username: 'sam', channelId: '88', roles: 'User', inventory: ['disguise'], watchTime: 1234 });
	await service.start();
	const first = (await service.status()).rows[0];
	expect(first).toMatchObject({ valid: true, viewers: 1, trigger: 'startup' });
	const saved = await service.read(first.name);
	UserModel.findOneAndUpdate({ id: '42' }, { $set: { inventory: [] } }).execSync();
	restoreRoom(saved);
	expect(UserModel.findOne({ id: '42' }).execSync()?.inventory).toEqual(['disguise']);
	await fs.writeFile(path.join(service.folder, 'manual.json'), 'keep');
	await service.configure({ ...backupDefaults, keep: 1 });
	await service.stop();
	expect(await fs.readdir(service.folder)).toEqual(expect.arrayContaining(['manual.json']));
	expect((await service.status()).rows).toMatchObject([{ trigger: 'shutdown', valid: true }]);
});

test('tampering disables restore and retention leaves the damaged file intact', async () => {
	await service.start();
	const { name } = (await service.status()).rows[0];
	await fs.appendFile(path.join(service.folder, name), ' ');
	await expect(service.read(name)).rejects.toThrow('checksum');
	await service.configure({ ...backupDefaults, keep: 1 });
	await service.stop();
	expect((await service.status()).rows).toContainEqual(expect.objectContaining({ name, valid: false }));
	await expect(service.remove('../manual.json')).rejects.toThrow('Invalid');
	await service.remove(name);
	expect((await service.status()).rows).toHaveLength(1);
});

test('disabled settings survive restart and invalid settings leave them unchanged', async () => {
	await service.configure({ ...backupDefaults, enabled: false });
	await service.start();
	await expect(service.configure({ ...backupDefaults, hours: 0 })).rejects.toThrow('whole hours');
	await service.stop();
	service = create();
	await service.start();
	expect(await service.status()).toMatchObject({ next: null, rows: [], settings: { enabled: false } });
});

test('interval runs after one hour and concurrent manual work is excluded', async () => {
	jest.useFakeTimers();
	await service.configure({ ...backupDefaults, hours: 1, startup: false, shutdown: false });
	await service.start();
	await service.exclusive(async () => {
		await expect(service.exclusive(async () => true)).rejects.toThrow('running');
		await jest.advanceTimersByTimeAsync(3600000);
	});
	expect((await service.status()).rows).toHaveLength(0);
	await jest.advanceTimersByTimeAsync(60000);
	await service.stop();
	expect((await service.status()).rows).toMatchObject([{ trigger: 'interval', valid: true }]);
});

test('invalid persisted settings stop automation and display a warning', async () => {
	await fs.writeFile(path.join(root, 'backup-settings.json'), '{');
	await service.start();
	expect(await service.status()).toMatchObject({ next: null, warning: expect.stringContaining('settings'), rows: [] });
	expect(report).toHaveBeenCalled();
});

test('a blocked folder reports failure without making settings inaccessible', async () => {
	await fs.writeFile(service.folder, 'existing file');
	await service.start();
	const state = await service.status();
	expect(state.warning).toBeTruthy();
	expect(state.settings).toEqual(backupDefaults);
	expect(await fs.readFile(service.folder, 'utf8')).toBe('existing file');
});
