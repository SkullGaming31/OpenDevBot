import { app, BrowserWindow, ipcMain } from 'electron';
import { randomBytes } from 'node:crypto';
import path from 'path';
import { config } from 'dotenv';

// Exit before loading bot modules or allowing Chromium to start a second cache.
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) {
	app.commandLine.appendSwitch('disable-http-cache');
	app.exit(0);
}

config({
	path: app.isPackaged ? path.join(app.getPath('userData'), '.env') : path.join(__dirname, '..', '..', '.env'),
	quiet: true,
});

import createApp from '../src/util/createApp';
import { startBackups, stopBackups } from './roomFiles';
import { openSqliteDatabase } from '../src/database/sqliteConnection';
import { initializeWebhookQueue } from '../src/Discord/webhookQueue';
import logger, { flushLogs, setApplicationLogFile, setErrorLogFile } from '../src/util/logger';
import { startSessionMonitor } from './sessionMonitor';
import { registerAdminProxy } from './adminProxy';
import { registerTwitchSignupHandler } from './twitchSignup';
import { registerLogsBridge } from './logsBridge';
import { initializeConstants } from '../src/util/constants';
import { getEventSubDisconnectCount, initializeTwitchEventSub, shutdownTwitchEventSub } from '../src/EventSubEvents';
import { startRetryWorker, stopRetryWorker } from '../src/EventSub/retryWorker';
import { getChatDisconnectCount, getExistingChatClient, initializeChat, shutdownChat } from '../src/chat';
import { setBroadcaster } from '../src/util/monitorBroadcaster';
import ErrorHandler from '../src/Handlers/errorHandler';
import { deleteAllInjuries, deleteExpiredInjuries } from '../src/services/injuryCleanup';
import { initMonitoring } from '../src/monitoring';
import { parseMonitorVisibility } from './monitorVisibility';
import { isIntegrationEnabled } from '../src/util/integrationFlags';

// app.disableHardwareAcceleration();
// app.commandLine.appendSwitch('disable-gpu');
// app.commandLine.appendSwitch('disable-gpu-compositing');
// app.commandLine.appendSwitch('disable-software-rasterizer');
// app.commandLine.appendSwitch('disable-gpu-sandbox');
// Windows-specific: DirectComposition frequently fails to negotiate a
// shared GPU context inside VMs (VMware/Hyper-V/VirtualBox) and RDP
// sessions. This is the switch that actually fixes that failure mode.
// app.commandLine.appendSwitch('disable-direct-composition');
// The renderer process itself was crashing (not just the GPU process).
// `in-process-gpu` keeps GPU work inside the browser process instead of a
// separate one, removing the process that was failing to negotiate a
// shared context. `no-sandbox` drops Chromium's renderer sandboxing,
// which is a common crash source when AV/EDR software intercepts
// sandboxed child processes — acceptable here since this window only ever
// loads our own local dashboard.html, never untrusted remote content.
// app.commandLine.appendSwitch('in-process-gpu');
// app.commandLine.appendSwitch('no-sandbox');

let mainWindow: BrowserWindow | null = null;
let stopSessionMonitor: ReturnType<typeof startSessionMonitor> | undefined;
const PORT = Number(process.env.PORT) || 3000;
const localAdminToken = randomBytes(32).toString('hex');
// runtime visibility map controlled by renderer
let monitorVisibility: Record<string, boolean> = {};

ipcMain.on('monitor:visibilityUpdate', (_event, serializedMap: string) => {
	try {
		const map = parseMonitorVisibility(serializedMap);
		if (!map) {
			logger.warn('[electron] Ignoring invalid monitor visibility update');
			return;
		}
		monitorVisibility = Object.assign({}, monitorVisibility, map);
	} catch (err) {
		logger.warn('[electron] Failed to parse monitor visibility update', err as Error);
	}
});

/**
 * Opens the SQLite application database and starts the local Express app.
 */
async function bootstrap(): Promise<void> {
	// Packaging and installers may run without user env vars, so default packaged
	// builds to production and local Electron runs to development.
	if (!process.env.ENVIRONMENT) {
		process.env.ENVIRONMENT = app.isPackaged ? 'prod' : 'dev';
		logger.warn(`[electron] ENVIRONMENT not set — defaulting to "${process.env.ENVIRONMENT}"`);
	}

	initMonitoring();
	openSqliteDatabase(path.join(app.getPath('userData'), 'opendevbot.sqlite'));
	await startBackups();
	await initializeWebhookQueue();

	if (process.env.RESET_INJURIES === 'true') {
		logger.warn('RESET_INJURIES=true: removing all entries from injuries collection (legacy behavior)');
		await deleteAllInjuries();
	} else {
		await deleteExpiredInjuries();
		const cleanupInterval = process.env.INJURY_CLEANUP_INTERVAL_MS
			? Number(process.env.INJURY_CLEANUP_INTERVAL_MS)
			: 24 * 60 * 60 * 1000;
		if (process.env.ENVIRONMENT !== 'test' && cleanupInterval > 0) {
			setInterval(() => { void deleteExpiredInjuries(); }, cleanupInterval);
		}
	}

	try {
		await new ErrorHandler().initialize();
		logger.info('Error Handler initialized (electron)');
	} catch (error) {
		logger.error('Failed to start Error Handler in Electron', error as Error);
	}

	if (process.env.ENVIRONMENT !== 'test') {
		if (isIntegrationEnabled('ENABLE_EVENTSUB')) {
			try {
				logger.time('Event Sub Initializing (electron)');
				await initializeConstants();
				await initializeTwitchEventSub();
				void startRetryWorker();
				logger.timeEnd('Event Sub Initializing (electron)');
			} catch (err) {
				logger.error('Failed to initialize EventSub (electron)', err as Error);
			}
		}

		if (isIntegrationEnabled('ENABLE_CHAT')) {
			try {
				logger.time('Chat Initializing (electron)');
				await initializeConstants();
				await initializeChat();
				logger.timeEnd('Chat Initializing (electron)');
			} catch (err) {
				logger.error('Failed to initialize chat (electron)', err as Error);
			}
		}
	}

	createApp({ publicDir: path.join(__dirname, '..', '..', 'public'), localAdminToken }).listen(PORT, '127.0.0.1', () => {
		logger.info(`[electron] bot API listening on http://127.0.0.1:${PORT}`);
	});
}

function createMainWindow(): void {
	mainWindow = new BrowserWindow({
		width: 1180,
		height: 780,
		minWidth: 900,
		minHeight: 600,
		backgroundColor: '#14121B',
		title: 'OpenDevBot Control Room',
		icon: path.join(__dirname, '..', '..', 'public', 'assets', 'images', 'logo.png'),
		resizable: true,
		webPreferences: {
			preload: path.join(__dirname, 'preload.js'),
			contextIsolation: true,
			nodeIntegration: false
		}
	});

	mainWindow.loadFile(path.join(__dirname, '..', '..', 'public', 'admin', 'dashboard.html'));
	// mainWindow.webContents.openDevTools({ mode: 'detach' });
	mainWindow.on('closed', () => { mainWindow = null; });
}

// Only the primary process may open SQLite, connect to Twitch or bind the API.
if (primaryInstance) {
	app.on('second-instance', () => {
		if (!mainWindow || mainWindow.isDestroyed()) return;
		if (mainWindow.isMinimized()) mainWindow.restore();
		mainWindow.show();
		mainWindow.focus();
	});
	void app.whenReady().then(startControlRoom);
}

async function startControlRoom(): Promise<void> {
	if (shutdownStarted) return;
	const logsDirectory = path.join(app.getPath('userData'), 'logs');
	const applicationLogPath = path.join(logsDirectory, 'opendevbot.log');
	const errorLogPath = path.join(logsDirectory, 'opendevbot-errors.log');
	process.env.DEV_LOG_FILE = errorLogPath;
	process.env.PROD_LOG_FILE = errorLogPath;
	try {
		setApplicationLogFile(applicationLogPath);
		setErrorLogFile(errorLogPath);
		stopSessionMonitor = startSessionMonitor(logsDirectory, () => ({
			chatConnected: getExistingChatClient()?.isConnected ?? null,
			chatDisconnects: getChatDisconnectCount(),
			eventSubDisconnects: getEventSubDisconnectCount(),
			workingSetsKiB: app.getAppMetrics().map(metric => metric.memory.workingSetSize),
		}));
		registerLogsBridge();
		logger.info('Persistent Electron logs configured at', applicationLogPath);
	} catch (error) {
		logger.error('Failed to configure persistent Electron logging', error as Error);
	}

	try {
		await bootstrap();
	} catch (err) {
		logger.error('Failed to bootstrap bot API for Electron shell', err as Error);
	}
	registerAdminProxy(PORT, localAdminToken);
	registerTwitchSignupHandler(PORT);
	createMainWindow();

	// Wire monitor broadcaster to send events to any open renderer windows
	setBroadcaster((event, payload) => {
		try {
			const windows = BrowserWindow.getAllWindows();
			// determine normalized event type
			const eventType = (ev?: string) => {
				const s = String(ev || '');
				const parts = s.split(':');
				if (parts.length === 1) return parts[0] || 'unknown';
				if (parts[0] === 'chat') return 'chat';
				if (parts[0].startsWith('eventsub')) return parts[1] || parts[0];
				return parts[1] || parts[0];
			};

			const key = eventType(event);
			if (monitorVisibility && monitorVisibility[key] === false) return; // filtered

			for (const w of windows) {
				w.webContents.send('monitor:new', { event, payload, timestamp: new Date().toISOString() });
			}
		} catch (err) {
			logger.warn('Failed to broadcast monitor event to renderer', err as Error);
		}
	});

	app.on('activate', () => {
		if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
	});
}

app.on('window-all-closed', () => {
	if (process.platform !== 'darwin') app.quit();
});

let shutdownStarted = false;
let allowQuit = false;
app.on('before-quit', (event) => {
	if (allowQuit) return;
	event.preventDefault();
	if (shutdownStarted) return;
	shutdownStarted = true;

	void (async () => {
		// Stop background work and network clients in dependency order before Electron exits.
		const cleanupSteps: Array<[string, () => Promise<void>]> = [
			['EventSub retry worker', stopRetryWorker],
			['EventSub listener', shutdownTwitchEventSub],
			['chat client', shutdownChat],
			['automatic backups', stopBackups],
			['session monitor', async () => { await stopSessionMonitor?.(); }],
			['log files', flushLogs],
		];
		for (const [service, cleanup] of cleanupSteps) {
			try {
				await cleanup();
			} catch (error) {
				logger.error(
					`Failed to stop ${service} during Electron shutdown`,
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		}
		allowQuit = true;
		app.quit();
	})();
});
