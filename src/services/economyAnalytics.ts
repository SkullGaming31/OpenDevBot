import { getSqliteDatabase } from '../database/sqliteConnection';
import { getEconomyCurrencyName } from './economyCurrency';

const day = 86400000;
const types = ['deposit', 'withdraw', 'transfer', 'purchase', 'reward', 'other'];

/** Read balances independently of the audit log. Transfers also log both bank legs. */
export async function economyAnalytics(now = Date.now()) {
	const db = getSqliteDatabase();
	const currency = await getEconomyCurrencyName();
	const balances = db.prepare(`
		WITH accounts AS (
			SELECT CASE WHEN json_type(document, '$.balance') IN ('integer','real')
				THEN json_extract(document, '$.balance')
				ELSE coalesce(json_extract(document, '$.balance.bank'),0) END AS bank,
				coalesce(json_extract(document, '$.balance.wallet'),0) AS wallet
			FROM application_documents WHERE collection = 'BankAccount'
		)
		SELECT count(*) AS accounts, count(*) FILTER (WHERE bank + wallet > 0) AS funded,
			coalesce(sum(bank),0) AS bank, coalesce(sum(wallet),0) AS wallet FROM accounts
	`).get() as { accounts: number; funded: number; bank: number; wallet: number };
	const total = balances.bank + balances.wallet;
	if (![balances.bank, balances.wallet, total].every(Number.isSafeInteger)) throw new Error('Unsafe circulation total');

	// Aggregate in SQLite so only a bounded number of rows reach the dashboard.
	const since = (days: number) => new Date(now - days * day).toISOString();
	const rows = db.prepare(`
		WITH entries AS (
			SELECT json_extract(document, '$.type') AS kind, json_extract(document, '$.amount') AS amount,
				coalesce(json_extract(document, '$.createdAt.__sqliteDate'), json_extract(document, '$.createdAt')) AS stamp
			FROM application_documents WHERE collection = 'TransactionLog'
		)
		SELECT CASE WHEN kind IN ('deposit','withdraw','transfer','purchase','reward') THEN kind ELSE 'other' END AS category,
			CASE WHEN stamp > ? THEN 0 WHEN stamp >= ? THEN 1 WHEN stamp >= ? THEN 7
				WHEN stamp >= ? THEN 30 ELSE 0 END AS bucket,
			count(*) AS entries, coalesce(sum(amount),0) AS volume
		FROM entries GROUP BY category, bucket
	`).all(since(0), since(1), since(7), since(30));
	const periods = [1, 7, 30, 0].map(days => {
		const groups = types.map(type => {
			const matches = rows.filter(row => row.category === type && (!days || (Number(row.bucket) > 0 && Number(row.bucket) <= days)));
			const count = matches.reduce((sum, row) => sum + Number(row.entries), 0);
			const amount = matches.reduce((sum, row) => sum + Number(row.volume), 0);
			if (!Number.isSafeInteger(amount)) throw new Error('Unsafe transaction total');
			return { type, count, amount };
		}).filter(group => group.count);
		return { days, groups, entries: groups.reduce((sum, group) => sum + group.count, 0) };
	});
	return { at: now, currency, ...balances, total, periods };
}
