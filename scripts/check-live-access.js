// GET only. Never print raw errors, URLs or response bodies containing credentials.
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
require('dotenv').config({ quiet: true });
const env = process.env;

function report(label, ok, detail) {
	console.log(ok ? 'PASS' : 'FAIL', label, detail);
	if (!ok) process.exitCode = 1;
}

async function check(label, url, headers, verify) {
	try {
		const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(10000) });
		if (!response.ok) return report(label, false, 'HTTP ' + response.status);
		report(label, verify(await response.json()), 'HTTP ' + response.status);
	} catch {
		report(label, false, 'Network or response error');
	}
}

async function main() {
	const id = env.DEV_DISCORD_TWITCH_ACTIVITY_ID;
	const token = env.DEV_DISCORD_TWITCH_ACTIVITY_TOKEN;
	if (id && token) {
		await check('Discord activity webhook', 'https://discord.com/api/webhooks/' + encodeURIComponent(id) + '/' + encodeURIComponent(token),
			{}, body => body.id === id);
	} else report('Discord activity webhook', false, 'Missing configuration');

	const file = process.argv[2] || path.join(env.APPDATA, 'Electron', 'opendevbot.sqlite');
	const db = new DatabaseSync(file, { readOnly: true });
	let accounts;
	try {
		accounts = db.prepare("SELECT json_extract(document, '$.user_id') AS id, json_extract(document, '$.access_token') AS token FROM application_documents WHERE collection = ?").all('usertokens');
	} finally {
		db.close();
	}
	const bot = env.OPENDEVBOT_ID || env.OPEN_DEV_BOT_ID || '659523613';
	for (const role of ['bot', 'broadcaster']) {
		const rows = accounts.filter(row => (String(row.id) === bot) === (role === 'bot'));
		if (!rows.length) report(role, false, 'No account');
		for (const [index, row] of rows.entries()) {
			const label = 'Twitch ' + role + ' ' + (index + 1);
			if (!row.token) report(label, false, 'No access token');
			else await check(label, 'https://id.twitch.tv/oauth2/validate', { Authorization: 'OAuth ' + row.token },
				body => body.user_id === String(row.id) && body.client_id === env.TWITCH_CLIENT_ID);
		}
	}
}

main().catch(() => report('Twitch', false, 'Check the SQLite profile path and schema'));
