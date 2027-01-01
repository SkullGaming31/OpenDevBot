import { getSqliteDatabase, withSqliteTransaction } from '../database/sqliteConnection';
import { Config, readSettings, requireValid, saveSettings, validateConfig } from './controlRoom';
import { exceedsChatLimit } from '../twitch/chatLimits';

type Row = Record<string, unknown>;
const fields = {
	FollowMessage: '_id broadcasterName name gameId messages',
	Users: '_id id username channelId roles balance lastBegTime challengedUser duelChallengeAccepted inventory watchTime',
	BankAccount: '_id userId username balance checkInDay checkInStreak createdAt updatedAt',
	DashboardSettings: '_id monitor quickButtons revision economy createdAt updatedAt',
};
type Collection = keyof typeof fields;
const collections = Object.keys(fields) as Collection[];
const settingsIds = ['dashboard-monitor', 'quick-buttons', 'dashboard-economy'];
export interface RoomBackup {
	format: 'OpenDevBot/1';
	created: string;
	config: Config;
	records: Record<Collection, Row[]>;
}
const plain = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !/[\r\n\0]/.test(v);
const amount = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0;
function validateDashboard(row: Row) {
	const { monitor, quickButtons, economy } = row;
	requireValid(settingsIds.includes(String(row._id)), 'Invalid dashboard record');
	if (row._id === 'dashboard-economy') {
		requireValid(plain(economy) && text(economy.currencyName) && economy.currencyName.length <= 32, 'Invalid currency');
		return { _id: row._id, economy: { currencyName: economy.currencyName } };
	}
	if (row._id === 'quick-buttons') {
		const ids = new Set<string>();
		requireValid(Array.isArray(quickButtons) && quickButtons.length <= 50, 'Invalid buttons');
		return { _id: row._id, quickButtons: quickButtons.map(b => {
			requireValid(plain(b) && text(b.id) && /^[\w-]{1,64}$/.test(b.id) && !ids.has(b.id) &&
				text(b.name) && b.name.length <= 40 && text(b.message) && !exceedsChatLimit(b.message), 'Invalid quick button');
			ids.add(b.id);
			return { id: b.id, name: b.name, message: b.message };
		}) };
	}
	requireValid(plain(monitor), 'Missing monitor filters');
	const { bitsThreshold, totalMax, perEventMax, perEventVisible } = monitor;
	const limit = (n: unknown) => amount(n) && Number(n) <= 10000;
	const map = (value: unknown, check: (x: unknown) => boolean) => plain(value) &&
		Object.entries(value).every(([key, v]) => /^[a-zA-Z][\w-]{0,63}$/.test(key) && check(v));
	requireValid(limit(bitsThreshold) && limit(totalMax) && map(perEventMax, limit) && map(perEventVisible, v => typeof v === 'boolean'), 'Invalid filters');
	return { _id: row._id, monitor: { bitsThreshold, totalMax, perEventMax, perEventVisible } };
}

export function validateBackup(data: RoomBackup): RoomBackup {
	requireValid(data?.format === 'OpenDevBot/1' && text(data.created) && Number.isFinite(Date.parse(data.created)), 'Unsupported backup');
	const records: RoomBackup['records'] = { Users: [], BankAccount: [], DashboardSettings: [], FollowMessage: [] };
	for (const collection of collections) {
		const rows = data.records?.[collection];
		requireValid(Array.isArray(rows), 'Missing ' + collection);
		const ids = new Set<string>();
		const accounts = new Set<string>();
		for (const row of rows) {
			requireValid(plain(row) && text(row._id) && !ids.has(row._id), 'Invalid or duplicate record');
			ids.add(row._id);
			if (collection === 'DashboardSettings') {
				records.DashboardSettings.push(validateDashboard(row));
				continue;
			}
			const clean: Row = {};
			for (const key of fields[collection].split(' ')) {
				const v = row[key];
				if (v === undefined) continue;
				if (key === 'balance' && collection === 'BankAccount') {
					requireValid(plain(v) && amount(v.bank) && amount(v.wallet), 'Invalid account balance');
					clean.balance = { bank: v.bank, wallet: v.wallet };
					continue;
				}
				if (['createdAt','updatedAt','lastBegTime'].includes(key)) {
					requireValid(v === null || (plain(v) && text(v.__sqliteDate) && Number.isFinite(Date.parse(v.__sqliteDate))), 'Invalid date');
					clean[key] = v === null ? null : { __sqliteDate: v.__sqliteDate };
					continue;
				}
				if (key === 'messages') requireValid(Array.isArray(v) && v.every(text), 'Invalid follow replies');
				else if (key === 'inventory') requireValid(Array.isArray(v) && v.every(text), 'Invalid inventory');
				else if (key === 'balance' || key === 'watchTime' || key === 'checkInDay' || key === 'checkInStreak') requireValid(amount(v), 'Invalid viewer amount');
				else if (key === 'duelChallengeAccepted') requireValid(typeof v === 'boolean', 'Invalid challenge');
				else requireValid(typeof v === 'string', 'Invalid ' + key);
				clean[key] = v;
			}
			if (collection === 'FollowMessage') {
				requireValid(Array.isArray(clean.messages), 'Missing follow replies');
			} else if (collection === 'BankAccount') {
				requireValid(text(clean.userId) && clean.balance && !accounts.has(clean.userId), 'Missing or duplicate bank account');
				requireValid((clean.checkInDay === undefined && clean.checkInStreak === undefined) ||
					(Number(clean.checkInDay) <= Math.floor(Date.now() / 86400000) && Number(clean.checkInStreak) >= 1 &&
						Number(clean.checkInStreak) <= Number(clean.checkInDay) + 1), 'Invalid Check In streak');
				accounts.add(clean.userId);
			} else {
				requireValid(text(clean.id) || text(clean.username), 'Missing viewer identity');
				if (clean.id && clean.channelId) {
					const key = JSON.stringify([clean.channelId, clean.id]);
					requireValid(!accounts.has(key), 'Duplicate viewer');
					accounts.add(key);
				}
			}
			records[collection].push(clean);
		}
	}
	return { format: 'OpenDevBot/1', created: data.created, config: validateConfig(data.config), records };
}

export function exportRoom(): RoomBackup {
	const { config } = readSettings();
	const records: RoomBackup['records'] = { Users: [], BankAccount: [], DashboardSettings: [], FollowMessage: [] };
	const query = getSqliteDatabase().prepare('SELECT document FROM application_documents WHERE collection=?');
	for (const name of collections) {
		records[name] = query.all(name).map(row => JSON.parse(String(row.document)))
			.filter(row => name !== 'DashboardSettings' || settingsIds.includes(row._id));
	}
	return validateBackup({ format: 'OpenDevBot/1', created: new Date().toISOString(), config, records });
}

/** The caller must preserve a recovery copy before invoking this replacement. */
export function restoreRoom(input: RoomBackup) {
	const data = validateBackup(input);
	const db = getSqliteDatabase();
	withSqliteTransaction(() => {
		const put = db.prepare('INSERT INTO application_documents(collection,id,document) VALUES(?,?,?)');
		const prior = db.prepare('SELECT document FROM application_documents WHERE collection=\'DashboardSettings\' AND id=\'quick-buttons\'').get();
		const revision = Number(JSON.parse(String(prior?.document ?? '{}')).revision || 0) + 1;
		for (const collection of collections) {
			if (collection === 'DashboardSettings') {
				const del = db.prepare('DELETE FROM application_documents WHERE collection=? AND id=?');
				for (const id of settingsIds) del.run(collection, id);
			} else db.prepare('DELETE FROM application_documents WHERE collection=?').run(collection);
			for (const row of data.records[collection]) {
				if (collection === 'DashboardSettings' && row._id === 'quick-buttons') row.revision = revision;
				put.run(collection, String(row._id), JSON.stringify(row));
			}
		}
		saveSettings(data.config, readSettings().revision);
	});
}
