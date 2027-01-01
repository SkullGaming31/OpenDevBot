import request from 'supertest';
import { useInMemorySqliteDatabase } from './sqliteTestSetup';
import { catalog, defaults, eventReply, readSettings, saveSettings, registerBuiltin, renderMessage, usage, Rule } from '../src/services/controlRoom';
import { commandRunner, moderationFilter, timerRunner } from '../src/services/chatAutomation';
import { exportRoom, restoreRoom } from '../src/services/roomBackup';
import { exportCommand, importCommand, previewCommand } from '../src/services/commandFile';
import crypto from 'node:crypto';
import { getSqliteDatabase } from '../src/database/sqliteConnection';
import { UserModel } from '../src/database/models/userModel';
import Bank from '../src/database/models/bankAccount';
import Settings from '../src/database/models/dashboardSettings';
import type { ChatMessage, TwitchChatClient } from '../src/twitch/types';
import type { TwitchApiClient } from '../src/twitch/helixClient';

useInMemorySqliteDatabase();
beforeEach(() => { catalog.clear(); });
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });
const custom = (): Rule => ({ id: 'custom:test', name: 'hello', aliases: ['hi'], response: '{user} {target} {broadcaster} {count}',
	enabled: true, liveOnly: false, permission: 'everyone', globalSeconds: 0, userSeconds: 0 });
function message(id = '42', channelId = '88') {
	return { id: 'msg', userInfo: { userId: id, userName: 'sam', isMod: false, isBroadcaster: false }, channelId } as ChatMessage;
}
function fixture() {
	const say = jest.fn().mockResolvedValue(undefined);
	const live = jest.fn().mockResolvedValue(null);
	const client = { say, isConnected: true } as unknown as TwitchChatClient;
	const api = { streams: { getStreamByUserId: live }, chat: { getChatters: async () => ({ data: [{ userName: 'pat' }] }) } } as unknown as TwitchApiClient;
	const execute = jest.fn();
	const hello = { name: 'hello', description: 'Test', execute };
	const run = commandRunner(client, api, { original: { ...hello, name: 'original' } }, async () => new Set());
	return { say, live, run, client, api, execute };
}

test('admin token protects catalog and changes; stale revisions cannot overwrite', async () => {
	jest.replaceProperty(process, 'env', { ...process.env, ADMIN_API_TOKEN: 'test-admin' });
	const app = (await import('../src/util/createApp')).default();
	const url = '/api/v1/admin/control-room';
	await request(app).get(url).expect(401);
	await request(app).put(url).send({}).expect(401);
	const get = await request(app).get(url).set('x-admin-token', 'test-admin').expect(200);
	expect(get.body.builtins.length).toBeGreaterThan(20);
	for (const name of ['gta', 'spaceengineers', 'warframe']) {
		expect(get.body.builtins).not.toContainEqual(expect.objectContaining({ name }));
	}
	expect(get.body.templates).toHaveLength(6);
	const data = { revision: 0, config: { ...defaults(), rules: [custom()] } };
	await request(app).put(url).set('x-admin-token', 'test-admin').send(data).expect(200);
	await request(app).put(url).set('x-admin-token', 'test-admin').send(data).expect(409);
	expect(readSettings().config.rules[0].name).toBe('hello');
});

test('game templates are opt-in, editable and share the custom command path', async () => {
	const { gameTemplates } = await import('../src/services/controlRoom');
	const { run, say } = fixture();
	await run('room', 'sam', '!se', message());
	expect(say).not.toHaveBeenCalled();
	const rules = gameTemplates.map(t => ({ ...custom(), ...t, id: 'custom:' + t.name }));
	saveSettings({ ...defaults(), rules }, 0);
	for (const rule of rules) {
		await run('room', 'sam', '!' + (rule.aliases[0] || rule.name), message());
		expect(say).toHaveBeenLastCalledWith('room', rule.response);
	}
	expect(say).toHaveBeenCalledTimes(6);
});

test('old game overrides restore as disabled custom rules without blocking future edits', () => {
	const legacy = { ...custom(), id: 'warframe', name: 'frames', response: '' };
	saveSettings({ ...defaults(), rules: [legacy] }, 0);
	const saved = readSettings().config;
	expect(saved.rules[0]).toMatchObject({ id: 'custom:legacy-warframe', enabled: false, name: 'frames',
		response: expect.stringContaining('Digital Extremes') });
	expect(saveSettings(saved, 1).revision).toBe(2);
});

test('renaming a command replaces its original trigger and disabling it stops aliases immediately', async () => {
	const { run, execute } = fixture();
	registerBuiltin({ name: 'original', description: '', execute });
	const rule = { ...custom(), id: 'original', response: '' };
	saveSettings({ ...defaults(), rules: [rule] }, 0);
	for (const text of ['!original', '!hi', '!hello']) await run('stream', 'sam', text, message());
	expect(execute).toHaveBeenCalledTimes(2);
	saveSettings({ ...defaults(), rules: [{ ...rule, enabled: false }] }, 1);
	await run('stream', 'sam', '!hi', message());
	expect(execute).toHaveBeenCalledTimes(2);
	expect(usage()[0].uses).toBe(2);
	saveSettings(defaults(), 2);
	await run('stream', 'sam', '!original', message());
	expect(execute).toHaveBeenCalledTimes(3);
});

test('rejects a built-in collision, staff downgrade, invalid template and wager bounds', () => {
	registerBuiltin({ name: 'staff', moderator: true, description: '', execute: jest.fn() });
	for (const r of [{ ...custom(), aliases: ['staff'] }, { ...custom(), id: 'staff', response: '' },
		{ ...custom(), response: '👋'.repeat(120) }, { ...custom(), name: 'join' }]) {
		expect(() => saveSettings({ ...defaults(), rules: [r] }, 0)).toThrow();
	}
	const config = defaults();
	config.economy.minBet = 10;
	config.economy.maxBet = 3;
	expect(() => saveSettings(config, 0)).toThrow();
	expect(readSettings().revision).toBe(0);
});

test('random replies use the selected variables and share counts across aliases', async () => {
	const { run, live, say } = fixture();
	const rule = { ...custom(), category: 'Games', response: 'Hi {user} {count}', alternatives: ['{game} {count}'] };
	saveSettings({ ...defaults(), rules: [rule] }, 0);
	const pick = jest.spyOn(crypto, 'randomInt').mockImplementationOnce(() => 1).mockImplementationOnce(() => 0);
	live.mockResolvedValue({ gameName: 'Chess', startDate: new Date() });
	await run('room', 'sam', '!hi', message());
	await run('room', 'sam', '!hello', message());
	expect(pick).toHaveBeenCalledWith(2);
	expect(live).toHaveBeenCalledTimes(1);
	expect(say.mock.calls).toEqual([['room', 'Chess 1'], ['room', 'Hi sam 2']]);
	expect(exportRoom().config.rules).toEqual([rule]);
});

test('single command imports create fresh drafts without changing stored settings', () => {
	const rule = { ...custom(), category: 'Games', alternatives: ['Hello {user}'], privateField: 'exclude' };
	saveSettings({ ...defaults(), rules: [rule] }, 0);
	const file = exportCommand(rule);
	expect(file).not.toContain('exclude');
	expect(file).not.toContain(rule.id);
	const draft = importCommand(file);
	expect(draft).toEqual({ ...readSettings().config.rules[0], id: expect.stringMatching(/^custom:/) });
	expect(draft.id).not.toBe(rule.id);
	expect(() => saveSettings({ ...defaults(), rules: [rule, draft] }, 1)).toThrow('duplicate');
	expect(readSettings().revision).toBe(1);
	expect(() => exportCommand({ ...rule, id: 'staff' })).toThrow();
	expect(() => importCommand('{}')).toThrow();
});

test('invalid categories and alternative replies cannot be saved or imported', () => {
	for (const change of [{ category: 'x'.repeat(33) }, { alternatives: [' '] }, { alternatives: ['line\nbreak'] },
		{ alternatives: ['👋'.repeat(113)] }, { alternatives: Array(5).fill('reply') }]) {
		const rule = { ...custom(), ...change };
		expect(() => importCommand(exportCommand(rule))).toThrow();
		expect(() => saveSettings({ ...defaults(), rules: [rule] }, 0)).toThrow();
	}
});

test('preview renders sample values without writing usage or settings', () => {
	expect(previewCommand(['Hi {user}', '{target} {count} {game}'])).toEqual(['Hi Alex', 'Sam 7 Chess']);
	expect(usage()).toEqual([]);
	expect(readSettings().revision).toBe(0);
});

test('legacy backups retain reward amounts and default to neutral role multipliers', () => {
	const backup = JSON.parse(JSON.stringify(exportRoom()));
	for (const key of ['checkInBonus', 'checkInCapDays', 'begHours', 'begChance', 'begMin', 'begMax', 'rewardSeconds', 'subscriberMultiplier', 'moderatorMultiplier', 'vipMultiplier']) delete backup.config.economy[key];
	backup.config.economy.reward = 55;
	restoreRoom(backup);
	expect(readSettings().config.economy).toEqual({ ...defaults().economy, reward: 55 });
});

test('invalid economy edits leave saved settings intact', () => {
	for (const patch of [{ checkInBonus: -1 }, { checkInCapDays: 1 }, { checkInCapDays: 366 },
		{ begHours: 0 }, { begHours: 169 }, { begChance: 101 }, { begMin: 101 }, { begMax: 1.5 },
		{ rewardSeconds: 45 }, { rewardSeconds: 0 }, { rewardSeconds: 3630 },
		{ subscriberMultiplier: 1.01 }, { vipMultiplier: 0 }, { moderatorMultiplier: 11 }]) {
		const config = defaults();
		Object.assign(config.economy, patch);
		expect(() => saveSettings(config, 0)).toThrow();
	}
	expect(readSettings().revision).toBe(0);
});

test('custom aliases share user and global cooldowns within the channel', async () => {
	jest.useFakeTimers();
	const { run, say } = fixture();
	saveSettings({ ...defaults(), rules: [{ ...custom(), globalSeconds: 3, userSeconds: 5 }] }, 0);
	await run('#room', 'sam', '!hi @jill', message());
	expect(say).toHaveBeenLastCalledWith('#room', 'sam jill room 1');
	await run('#room', 'pat', '!hello', message('43'));
	expect(say).toHaveBeenLastCalledWith('#room', expect.stringContaining('3 seconds'));
	jest.advanceTimersByTime(3000);
	await run('#room', 'sam', '!hello', message());
	expect(say).toHaveBeenLastCalledWith('#room', expect.stringContaining('2 seconds'));
	await run('#other', 'sam', '!hello', message('42', '89'));
	expect(say).toHaveBeenLastCalledWith('#other', 'sam sam other 2');
});

test('custom commands respect permissions and live state and expand stream variables', async () => {
	const { run, say, live } = fixture();
	saveSettings({ ...defaults(), rules: [{ ...custom(), permission: 'broadcaster', liveOnly: true, response: '{game} {uptime} {randomViewer}' }] }, 0);
	const msg = message();
	await run('room', 'sam', '!hello', msg);
	expect(live).not.toHaveBeenCalled();
	msg.userInfo.isBroadcaster = true;
	await run('room', 'sam', '!hello', msg);
	expect(usage()).toHaveLength(0);
	live.mockResolvedValue({ gameName: 'Chess', startDate: new Date(Date.now() - 3660000) });
	await run('room', 'sam', '!hello', msg);
	expect(say).toHaveBeenLastCalledWith('room', 'Chess 1h 1m pat');
	expect(Buffer.byteLength(renderMessage('{user}', { user: '👋'.repeat(200) }))).toBeLessThanOrEqual(450);
});

test('timers skip offline ticks and removed messages without sending a backlog', async () => {
	jest.useFakeTimers();
	const { client, api, say, live } = fixture();
	const tick = timerRunner(client, api, () => ({ id: '88', name: 'room' }));
	saveSettings({ ...defaults(), timers: [{ message: 'Hi {broadcaster}', enabled: true, liveOnly: true, minutes: 1 }] }, 0);
	await tick();
	jest.advanceTimersByTime(60000);
	await tick();
	expect(say).not.toHaveBeenCalled();
	live.mockResolvedValue({});
	jest.advanceTimersByTime(60000);
	await Promise.all([tick(), tick()]);
	expect(say).toHaveBeenCalledWith('room', 'Hi room');
	saveSettings(defaults(), 1);
	jest.advanceTimersByTime(60000);
	await tick();
	expect(say).toHaveBeenCalledTimes(1);
});

test('moderation separates users, expires repeat counts and exempts staff', () => {
	jest.useFakeTimers();
	const filter = moderationFilter();
	const config = defaults();
	config.moderation.blocked = ['bad phrase'];
	config.moderation.repeatLimit = 2;
	saveSettings(config, 0);
	expect(filter(message(), 'BAD phrase')).toBe('delete');
	expect(filter(message(), 'hello')).toBeUndefined();
	expect(filter(message('43'), 'hello')).toBeUndefined();
	expect(filter(message(), 'HELLO')).toBe('delete');
	jest.advanceTimersByTime(11000);
	expect(filter(message(), 'hello')).toBeUndefined();
	const mod = message();
	mod.userInfo.isMod = true;
	expect(filter(mod, 'bad phrase')).toBeUndefined();
});

function seed() {
	UserModel.createSync({ id: '42', username: 'sam', channelId: '88', roles: 'User', inventory: ['disguise'], watchTime: 1234 });
	Bank.createSync({ userId: '42', username: 'sam', balance: { bank: 500, wallet: 55 } });
	Settings.createSync({ _id: 'quick-buttons', revision: 4, quickButtons: [{ id: 'btn', name: 'hello', message: 'Hi' }] });
	Settings.createSync({ _id: 'dashboard-economy', economy: { currencyName: 'coins' } });
	saveSettings({ ...defaults(), rules: [custom()] }, 0);
}

test('backup restores inventory, time, balances and rules while leaving credentials untouched', () => {
	seed();
	const db = getSqliteDatabase();
	db.prepare('INSERT INTO application_documents VALUES(?,?,?)').run('usertokens', 'test', '{"secret":"exclude-me"}');
	const backup = exportRoom();
	expect(JSON.stringify(backup)).not.toContain('exclude-me');
	Bank.findOneAndUpdate({ userId: '42' }, { $inc: { 'balance.wallet': 100 } }).execSync();
	UserModel.findOneAndUpdate({ id: '42' }, { $set: { inventory: [] } }).execSync();
	saveSettings(defaults(), 1);
	restoreRoom(JSON.parse(JSON.stringify(backup)));
	expect(readSettings().config.rules[0].name).toBe('hello');
	expect(UserModel.findOne({ id: '42' }).execSync()).toMatchObject({ watchTime: 1234, inventory: ['disguise'] });
	expect(Bank.findOne({ userId: '42' }).execSync()?.balance).toEqual({ wallet: 55, bank: 500 });
	expect(Settings.findById('quick-buttons').execSync()?.revision).toBe(5);
	expect(db.prepare("SELECT id FROM application_documents WHERE collection='usertokens'").get()?.id).toBe('test');
});

test('invalid data and failed inserts cannot partially replace live data', () => {
	seed();
	const backup = exportRoom();
	backup.records.BankAccount[0].balance = { wallet: -1, bank: 10 };
	expect(() => restoreRoom(backup)).toThrow();
	backup.records.BankAccount[0].balance = { wallet: 10, bank: 10 };
	backup.records.Users[0].inventory = [];
	getSqliteDatabase().exec("CREATE TEMP TRIGGER fail_restore BEFORE INSERT ON application_documents WHEN NEW.collection='BankAccount' BEGIN SELECT RAISE(ABORT,'rollback'); END");
	expect(() => restoreRoom(backup)).toThrow('rollback');
	expect(UserModel.findOne({ id: '42' }).execSync()?.inventory).toEqual(['disguise']);
	expect(Bank.findOne({ userId: '42' }).execSync()?.balance.wallet).toBe(55);
	expect(readSettings().revision).toBe(1);
});

test('event replies can replace, suppress or retain the original without evaluating viewer text', () => {
	const config = defaults();
	config.events.raid.message = 'Thanks {user} for bringing {viewers} to {broadcaster}!';
	config.events.bits.enabled = false;
	saveSettings(config, 0);
	expect(eventReply('raid', 'room', '', { user: 'sam', viewers: 12 })).toBe('Thanks sam for bringing 12 to room!');
	expect(eventReply('bits', 'room', 'default', {})).toBeNull();
	expect(eventReply('follow', 'room', 'default', {})).toBe('default');
	expect(renderMessage('{target}', { target: '{count}', count: 7 })).toBe('{count}');
});

test('wager limits stop invalid debits and the configured multiplier pays the winner', async () => {
	seed();
	const config = defaults();
	config.economy = { ...config.economy, minBet: 5, maxBet: 15, winPercent: 100, multiplier: 3 };
	saveSettings(config, 1);
	const { client } = fixture();
	jest.spyOn(await import('../src/chat'), 'getChatClient').mockResolvedValue(client);
	const gamble = (await import('../src/Commands/Fun/gamble')).default;
	for (const wager of ['2', 'all']) await gamble.execute('room', 'sam', [wager], '', message());
	expect(Bank.findOne({ userId: '42' }).execSync()?.balance.wallet).toBe(55);
	await gamble.execute('room', 'sam', ['10'], '', message());
	expect(Bank.findOne({ userId: '42' }).execSync()?.balance.wallet).toBe(75);
});
