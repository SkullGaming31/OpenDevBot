import { singleBroadcaster } from '../util/broadcaster';
import { TokenModel } from '../database/models/tokenModel';
import { UserModel } from '../database/models/userModel';
import Bank from '../database/models/bankAccount';
import Transactions from '../database/models/transactionLog';
import { getSqliteDatabase, withSqliteTransaction } from '../database/sqliteConnection';

export class ViewerError extends Error {
	constructor(readonly status: number, message: string) { super(message); }
}

// Match the broadcaster used for timers and chatter credits, including offline desktop use.
function broadcasterId() {
	try {
		const account = singleBroadcaster(TokenModel.find({}, 'user_id').execSync());
		if (account) return account.user_id;
	} catch (error) {
		if (error instanceof RangeError) throw new ViewerError(409, error.message);
		throw error;
	}
	throw new ViewerError(409, 'Check the broadcaster account under Settings > Twitch Accounts.');
}

export function viewers(query: string, page: number) {
	const search = query.trim().toLowerCase().replace(/^@/, '');
	const rows = UserModel.find({ channelId: broadcasterId() }).sort({ username: 1, _id: 1 }).execSync()
		.filter(row => [row.username, row.id].some(value => String(value).toLowerCase().includes(search)));
	const limit = 25;
	const start = (page - 1) * limit;
	return { total: rows.length, limit, page, items: rows.slice(start, start + limit)
		.map(({ _id, id, username }) => ({ _id, id, username })) };
}

function profile(key: string) {
	const row = UserModel.findOne({ _id: key, channelId: broadcasterId() }).execSync();
	if (!row) throw new ViewerError(404, 'Viewer profile not found');
	return row;
}

export function viewerDetail(key: string) {
	const { _id, id, username, channelId, roles, watchTime, lastSeen, inventory } = profile(key);
	const account = id ? Bank.findOne({ userId: id }).execSync() : null;
	// Limit in SQLite so inspecting one viewer never hydrates the full transaction log.
	const history = !id ? [] : getSqliteDatabase().prepare(`
		SELECT document FROM application_documents WHERE collection = 'TransactionLog'
		AND (json_extract(document, '$.meta.channel') IS NULL OR json_extract(document, '$.meta.channel') = ?)
		AND (json_extract(document, '$.from') = ? OR json_extract(document, '$.to') = ?)
		ORDER BY json_extract(document, '$.createdAt.__sqliteDate') DESC, rowid DESC LIMIT 50
	`).all(channelId, id, id).map(row => {
		const entry = JSON.parse(String(row.document));
		return { ...entry, createdAt: entry.createdAt?.__sqliteDate ?? entry.createdAt };
	})
		.map(({ type, amount, from, to, createdAt, meta }) => ({
			type, amount, from, to, createdAt, action: meta?.action,
			...(type === 'adjustment' ? { reason: meta?.reason, item: meta?.item,
				before: meta?.before, after: meta?.after } : {}),
		}));
	return { _id, id, username, roles, watchTime, lastSeen, inventory: inventory ?? [],
		balance: account?.balance ?? null, history };
}

export function adjustViewer(key: string, body: Record<string, unknown>) {
	const { action, expected, delta, item, reason } = body;
	if (typeof reason !== 'string' || !reason.trim() || reason.length > 200 || /[\r\n\0]/.test(reason)) {
		throw new ViewerError(400, 'Enter a one-line reason of up to 200 characters');
	}
	return withSqliteTransaction(() => {
		const row = profile(key);
		if (!row.id || !row.channelId || !row.username) throw new ViewerError(400, 'Incomplete channel profile');
		if (body.userId !== row.id) throw new ViewerError(409, 'Profile changed. Reload first.');
		let before: number, after: number;
		if (action === 'bank' || action === 'wallet') {
			if (!/^\d+$/.test(row.id)) throw new ViewerError(400, 'A numeric Twitch ID is required');
			if (typeof delta !== 'number' || !Number.isSafeInteger(delta) || !delta) throw new ViewerError(400, 'Use a nonzero whole number');
			const userId = row.id;
			const account = Bank.findOne({ userId }).execSync();
			if (!account && Bank.find({}).execSync().some(a => a.userId?.toLowerCase() === row.username.toLowerCase() && !/^\d+$/.test(a.userId))) {
				throw new ViewerError(409, 'This login has a legacy account. Review it in Economy before creating a balance.');
			}
			const balance = account?.balance ?? { wallet: 0, bank: 0 };
			before = balance[action];
			after = before + delta;
			if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after) || after < 0) throw new ViewerError(400, 'Invalid resulting balance');
			if (before !== expected) throw new ViewerError(409, 'Balance changed. Reload before adjusting.');
			Bank.findOneAndUpdate({ userId }, { $set: { username: row.username, balance: { ...balance, [action]: after } } }, { upsert: true }).execSync();
		} else if (action === 'add' || action === 'remove') {
			if (typeof item !== 'string' || !item.trim() || item !== item.trim() || item.length > 80 || /[\r\n\0]/.test(item)) {
				throw new ViewerError(400, 'Choose a valid inventory item');
			}
			const inventory = [...row.inventory ?? []];
			before = inventory.filter(value => value === item).length;
			if (before !== expected || (action === 'remove' && !before)) throw new ViewerError(409, 'Inventory changed. Reload first.');
			if (action === 'add') inventory.push(item);
			else inventory.splice(inventory.indexOf(item), 1);
			after = before + (action === 'add' ? 1 : -1);
			UserModel.findByIdAndUpdate(key, { $set: { inventory } }).execSync();
		} else throw new ViewerError(400, 'Unknown adjustment');
		Transactions.createSync({ type: 'adjustment', from: 'admin', to: row.id,
			amount: action === 'wallet' || action === 'bank' ? after - before : 0,
			meta: { action, channel: row.channelId, before, after, reason: reason.trim(),
				...(action === 'add' || action === 'remove' ? { item } : {}) } });
		return viewerDetail(key);
	});
}
