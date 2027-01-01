import { getSqliteDatabase } from '../src/database/sqliteConnection';

// Read only display metadata. Never send OAuth secrets or webhook payloads to the dashboard.
export function databaseHealth(now = Date.now()) {
	try {
		const db = getSqliteDatabase();
		db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
		const bot = process.env.OPENDEVBOT_ID || process.env.OPEN_DEV_BOT_ID || '659523613';
		const rows = db.prepare(`SELECT json_extract(document, '$.login') AS login,
			json_extract(document, '$.user_id') AS id,
			json_extract(document, '$.obtainmentTimestamp') AS obtained,
			json_extract(document, '$.expires_in') AS lifetime
			FROM application_documents WHERE collection = 'usertokens'`).all();
		const accounts = rows.map(row => {
			const obtained = Number(row.obtained), lifetime = Number(row.lifetime);
			const expiry = (obtained > 1e12 ? obtained : obtained * 1000) + lifetime * 1000;
			const expires = obtained > 0 && lifetime > 0 && Number.isFinite(new Date(expiry).getTime()) ? expiry : null;
			return {
				role: String(row.id) === bot ? 'Bot' : 'Broadcaster',
				login: typeof row.login === 'string' && /^\w{1,25}$/.test(row.login) ? row.login : 'Unknown',
				expires, state: !expires ? 'Unknown' : expires <= now ? 'Expired' : expires - now <= 900000 ? 'Due soon' : 'Current',
			};
		});
		return { readable: true, accounts };
	} catch {
		return { readable: false, accounts: [] };
	}
}

export function resourceHealth(metrics: Array<{ memory: { workingSetSize: number }; cpu: { percentCPUUsage: number } }>) {
	return {
		desktopMiB: Math.round(metrics.reduce((sum, m) => sum + m.memory.workingSetSize, 0) / 1024),
		cpu: Math.round(metrics.reduce((sum, m) => sum + m.cpu.percentCPUUsage, 0) * 10) / 10,
		heapMiB: Math.round(process.memoryUsage().heapUsed / 1048576),
		uptime: Math.floor(process.uptime()),
	};
}
