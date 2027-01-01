import { app, dialog, ipcMain, shell } from 'electron';
import { promises as fs, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { exportRoom, restoreRoom, validateBackup } from '../src/services/roomBackup';

import { AutomaticBackups, backupDefaults } from './automaticBackups';
import logger from '../src/util/logger';
import { databaseHealth, resourceHealth } from './connectionHealth';
import { exportCommand, importCommand, previewCommand } from '../src/services/commandFile';
import { readSettings } from '../src/services/controlRoom';

const prepare = async () => (await import('../src/chat')).ensureCommandCatalog();
let backups: AutomaticBackups;

export async function startBackups() {
	backups = new AutomaticBackups(app.getPath('userData'), prepare, message => logger.warn('Automatic backup: ' + message));
	await backups.start();
}

export async function stopBackups() {
	await backups?.stop();
}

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
	ipcMain.handle('room:command', async (event, action: string, input: string | string[]) => {
		if (event.senderFrame !== event.sender.mainFrame || event.senderFrame?.url !== dashboard) throw new Error('Dashboard only');
		if (action === 'preview' && Array.isArray(input)) return previewCommand(input);
		const filters = [{ name: 'OpenDevBot command', extensions: ['json'] }];
		if (action === 'import') {
			const result = await dialog.showOpenDialog({ filters, properties: ['openFile'] });
			if (result.canceled) return;
			const file = result.filePaths[0];
			const stat = await fs.stat(file);
			if (!stat.isFile() || stat.size > 32768) throw new Error('Choose a command file of up to 32 KiB');
			await prepare();
			return importCommand(await fs.readFile(file, 'utf8'));
		}
		if (action !== 'export') throw new Error('Unknown command action');
		const rule = readSettings().config.rules.find(r => r.id === input);
		if (!rule) throw new Error('Save the command before exporting');
		const text = exportCommand(rule);
		const result = await dialog.showSaveDialog({ filters, defaultPath: 'command-' + rule.name + '.json' });
		if (result.canceled || !result.filePath) return;
		await fs.writeFile(result.filePath, text, { flag: 'wx', mode: 0o600 });
		return true;
	});
	ipcMain.handle('room:files', async (event, action: string, input: string | typeof backupDefaults) => {
		if (event.senderFrame !== event.sender.mainFrame || event.senderFrame?.url !== dashboard) throw new Error('Dashboard only');
		const root = app.getPath('userData');
		if (action === 'health') {
			const chat = await import('../src/chat');
			const events = await import('../src/EventSubEvents');
			const { activityWebhookHealth } = await import('../src/Discord/webhookQueue');
			const { recentIssues } = await import('./logsBridge');
			const enabled = (key: string) => process.env.ENVIRONMENT !== 'test' && process.env[key]?.trim().toLowerCase() === 'true';
			return {
				at: Date.now(),
				chat: { enabled: enabled('ENABLE_CHAT'), connected: !!chat.getExistingChatClient()?.isConnected, drops: chat.getChatDisconnectCount() },
				events: { enabled: enabled('ENABLE_EVENTSUB'), ...events.getEventSubSocketHealth(), drops: events.getEventSubDisconnectCount() },
				discord: activityWebhookHealth(), database: databaseHealth(),
				resources: resourceHealth(app.getAppMetrics()), issues: recentIssues(),
			};
		}
		if (action === 'sessions') return recentSessions(path.join(root, 'logs', 'sessions'));
		if (!backups) throw new Error('Backup service unavailable');
		return backups.exclusive(async () => {
			if (action === 'configure' && typeof input === 'object') {
				await backups.configure(input);
				return 'Backup settings saved.';
			}
			if (action === 'folder') {
				await fs.mkdir(backups.folder, { recursive: true });
				const error = await shell.openPath(backups.folder);
				if (error) throw new Error(error);
				return;
			}
			if (action === 'delete' && typeof input === 'string') {
				const choice = await dialog.showMessageBox({
					type: 'warning', buttons: ['Cancel', 'Delete'], defaultId: 0, cancelId: 0,
					message: 'Permanently delete this automatic backup?', detail: input,
				});
				if (choice.response !== 1) return;
				await backups.remove(input);
				return 'Backup deleted.';
			}
			await prepare();
			if (action === 'status') return backups.status();
			const filters = [{ name: 'OpenDevBot backup', extensions: ['json'] }];
			const filename = 'OpenDevBot-' + new Date().toISOString().replace(/:/g, '-') + '.json';
			if (action === 'export') {
				const result = await dialog.showSaveDialog({ filters, defaultPath: filename });
				if (result.canceled || !result.filePath) return;
				await fs.writeFile(result.filePath, JSON.stringify(exportRoom()), { flag: 'wx', mode: 0o600 });
				return 'Backup saved.';
			}
			let backup;
			if (action === 'restoreAuto' && typeof input === 'string') {
				backup = await backups.read(input);
			} else {
				if (action !== 'restore') throw new Error('Unknown operation');
				const result = await dialog.showOpenDialog({ filters, properties: ['openFile'] });
				if (result.canceled) return;
				backup = validateBackup(JSON.parse(await fs.readFile(result.filePaths[0], 'utf8')));
			}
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
		});
	});
}
