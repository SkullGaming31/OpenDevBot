import BankAccount from '../database/models/bankAccount';
import { UserModel } from '../database/models/userModel';
import { withSqliteTransaction } from '../database/sqliteConnection';

function funds(value: unknown) {
	if (typeof value === 'number') return { bank: value, wallet: 0 };
	const balance = value as { bank?: number; wallet?: number } | null;
	return { bank: balance?.bank ?? 0, wallet: balance?.wallet ?? 0 };
}

/** Resolve a Twitch login and consolidate only unambiguous legacy rows. */
export function resolveAccountId(login: string, twitchId?: string): string {
	const name = login.trim().toLowerCase();
	if (!name && !twitchId) throw new Error('Missing account identity');
	if (twitchId && (!name || name === twitchId)) return twitchId;
	return withSqliteTransaction(() => {
		const match = /^[a-z0-9_]+$/.test(name) ? new RegExp('^' + name + '$', 'i') : name;
		const users = UserModel.find({ username: match }).execSync();
		const ids = new Set(users.map(user => user.id).filter(id => /^\d+$/.test(id)));
		const accounts = BankAccount.find({ $or: [{ username: match }, { userId: match }] }).execSync();
		for (const row of accounts) {
			if (/^\d+$/.test(row.userId)) ids.add(row.userId);
		}
		if (twitchId) ids.add(twitchId);
		if (ids.size > 1) {
			// A recycled login must never transfer another ID's funds.
			if (twitchId) return twitchId;
			throw new Error('Ambiguous account name');
		}
		const id = twitchId || [...ids][0] || name;
		const legacy = accounts.filter(row => !row.userId || (row.userId.toLowerCase() === name && !/^\d+$/.test(name) && row.userId !== id));
		const current = BankAccount.findOne({ userId: id }).execSync();
		if (!legacy.length && (!current || typeof current.balance !== 'number')) return id;
		const balance = funds(current?.balance);
		for (const row of legacy) {
			const previous = funds(row.balance);
			balance.bank += previous.bank;
			balance.wallet += previous.wallet;
			BankAccount.findOneAndDeleteSync({ _id: row._id });
		}
		if (!Number.isFinite(balance.bank) || !Number.isFinite(balance.wallet)) throw new Error('Invalid legacy balance');
		BankAccount.findOneAndUpdate({ userId: id }, { $set: { username: name, balance } }, { upsert: true }).execSync();
		return id;
	});
}
