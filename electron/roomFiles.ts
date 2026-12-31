import { app, dialog, ipcMain } from 'electron';
import { promises as fs, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { exportRoom, restoreRoom, validateBackup } from '../src/services/roomBackup';

export async function recentSessions(directory: string) {
	const files = (await fs.readdir(directory)).filter(name => name.endsWith('.jsonl')).sort().reverse().slice(0, 20);
	const sessions = [];
	for (const file of files) {
		const lines = (await fs.readFile(path.join(directory, file), 'utf8')).trim().split('\n');
		const rows = lines.flatMap(line => {
			try { return [JSON.parse(line)]; }
			catch { return []; } // A crash may have interrupted the final append.
		}).filter(row => row?.timestamp && Number.isFinite(row.desktopMiB));
		if (!rows.length) continue;
		const last = rows[rows.length - 1];
		const step = Math.ceil(rows.length / 90);
		sessions.push({
			start: rows[0].timestamp, last,
			series: rows.filter((_, i) => i % step === 0 || i === rows.length - 1).map(row => row.desktopMiB),
			peak: Math.max(...rows.map(row => row.peakDesktopMiB)),
		});
	}
	return sessions;
}

export function registerRoomFiles() {
	const dashboard = pathToFileURL(path.resolve(__dirname, '../../public/admin/dashboard.html')).href;
	let busy = false;
	ipcMain.handle('room:files', async (event, action: string) => {
		if (event.senderFrame !== event.sender.mainFrame || event.senderFrame?.url !== dashboard) throw new Error('Dashboard only');
		const root = app.getPath('userData');
		if (action === 'sessions') return recentSessions(path.join(root, 'logs', 'sessions'));
		if (busy) throw new Error('Another backup operation is running');
		busy = true;
		try {
			await (await import('../src/chat')).ensureCommandCatalog();
			const filters = [{ name: 'OpenDevBot backup', extensions: ['json'] }];
			const filename = 'OpenDevBot-' + new Date().toISOString().replace(/:/g, '-') + '.json';
			if (action === 'export') {
				const result = await dialog.showSaveDialog({ filters, defaultPath: filename });
				if (result.canceled || !result.filePath) return;
				await fs.writeFile(result.filePath, JSON.stringify(exportRoom()), { flag: 'wx', mode: 0o600 });
				return 'Backup saved.';
			}
			if (action !== 'restore') throw new Error('Unknown operation');
			const result = await dialog.showOpenDialog({ filters, properties: ['openFile'] });
			if (result.canceled) return;
			const backup = validateBackup(JSON.parse(await fs.readFile(result.filePaths[0], 'utf8')));
			const choice = await dialog.showMessageBox({
				type: 'warning', buttons: ['Cancel', 'Restore'], defaultId: 0, cancelId: 0,
				message: 'Replace current settings, viewer profiles, inventory and balances?',
				detail: 'Backup from ' + backup.created + ' contains ' + backup.records.Users.length + ' profiles and ' +
					backup.records.BankAccount.length + ' accounts. Restore only while offline with no games in progress. A recovery copy will be saved first.',
			});
			if (choice.response !== 1) return;
			const folder = path.join(root, 'recovery');
			await fs.mkdir(folder, { recursive: true });
			// No async boundary between the safety snapshot and the SQLite transaction.
			const recovery = path.join(folder, filename);
			writeFileSync(recovery, JSON.stringify(exportRoom()), { flag: 'wx', mode: 0o600 });
			restoreRoom(backup);
			return 'Restored. Recovery copy: ' + recovery;
		} finally { busy = false; }
	});
}
