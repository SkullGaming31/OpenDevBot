export { };

const mockEventSub = jest.fn().mockResolvedValue(undefined);
const mockChat = jest.fn().mockResolvedValue(undefined);
const mockConstants = jest.fn().mockResolvedValue(undefined);
const mockRetryWorker = jest.fn().mockResolvedValue(undefined);
const mockStopRetryWorker = jest.fn().mockResolvedValue(undefined);
const mockShutdownEventSub = jest.fn().mockResolvedValue(undefined);
const mockShutdownChat = jest.fn().mockResolvedValue(undefined);
const mockListen = jest.fn();
const mockLock = jest.fn(() => true);
const mockWindow = {
	loadFile: jest.fn(), on: jest.fn(), isDestroyed: () => false,
	isMinimized: () => true, restore: jest.fn(), show: jest.fn(), focus: jest.fn(),
};
const appHandlers = new Map<string, (...args: unknown[]) => unknown>();
const mockAppOn = jest.fn((event: string, handler: (...args: unknown[]) => unknown) => {
	appHandlers.set(event, handler);
});
const mockAppQuit = jest.fn();
const mockStopMonitor = jest.fn().mockResolvedValue(undefined);
const mockStartMonitor = jest.fn(() => mockStopMonitor);
const mockFlushLogs = jest.fn().mockResolvedValue(undefined);
const mockLogger = {
	info: jest.fn(), warn: jest.fn(), error: jest.fn(), time: jest.fn(), timeEnd: jest.fn(),
};

describe('Electron startup integration flags', () => {
	const keys = ['ENVIRONMENT', 'ENABLE_CHAT', 'ENABLE_EVENTSUB', 'INJURY_CLEANUP_INTERVAL_MS', 'DEV_LOG_FILE', 'PROD_LOG_FILE', 'ADMIN_API_TOKEN'];
	const original = new Map(keys.map(key => [key, process.env[key]]));

	beforeEach(() => {
		jest.resetModules();
		jest.clearAllMocks();
		mockEventSub.mockReset().mockResolvedValue(undefined);
		mockChat.mockReset().mockResolvedValue(undefined);
		mockConstants.mockReset().mockResolvedValue(undefined);
		mockStopRetryWorker.mockReset().mockResolvedValue(undefined);
		mockShutdownEventSub.mockReset().mockResolvedValue(undefined);
		mockShutdownChat.mockReset().mockResolvedValue(undefined);
		mockAppQuit.mockReset();
		mockAppOn.mockClear();
		appHandlers.clear();
		process.env.ENVIRONMENT = 'dev';
		process.env.INJURY_CLEANUP_INTERVAL_MS = '0';
		jest.doMock('dotenv', () => ({ config: jest.fn() }));
		jest.doMock('electron', () => ({
			app: {
				isPackaged: false,
				requestSingleInstanceLock: mockLock,
				commandLine: { appendSwitch: jest.fn() },
				exit: mockAppQuit,
				getPath: jest.fn(() => 'test-user-data'),
				whenReady: () => Promise.resolve(),
				on: mockAppOn,
				quit: mockAppQuit,
			},
			BrowserWindow: jest.fn(() => mockWindow),
			ipcMain: { on: jest.fn() },
		}));
		jest.doMock('../../src/util/createApp', () => ({ __esModule: true, default: jest.fn(() => ({ listen: mockListen })) }));
		jest.doMock('../../src/database/sqliteConnection', () => ({ openSqliteDatabase: jest.fn() }));
		jest.doMock('../../src/Discord/webhookQueue', () => ({ initializeWebhookQueue: jest.fn() }));
		jest.doMock('../../src/util/logger', () => ({
			flushLogs: mockFlushLogs,
			__esModule: true, default: mockLogger, setApplicationLogFile: jest.fn(), setErrorLogFile: jest.fn(),
		}));
		jest.doMock('../../electron/sessionMonitor', () => ({ startSessionMonitor: mockStartMonitor }));
		jest.doMock('../../electron/adminProxy', () => ({ registerAdminProxy: jest.fn() }));
		jest.doMock('../../electron/roomFiles', () => ({ startBackups: jest.fn(), stopBackups: jest.fn() }));
		jest.doMock('../../electron/twitchSignup', () => ({ registerTwitchSignupHandler: jest.fn() }));
		jest.doMock('../../electron/logsBridge', () => ({ registerLogsBridge: jest.fn() }));
		jest.doMock('../../src/util/constants', () => ({ initializeConstants: mockConstants }));
		jest.doMock('../../src/EventSubEvents', () => ({
			initializeTwitchEventSub: mockEventSub,
			shutdownTwitchEventSub: mockShutdownEventSub,
		}));
		jest.doMock('../../src/EventSub/retryWorker', () => ({
			startRetryWorker: mockRetryWorker,
			stopRetryWorker: mockStopRetryWorker,
		}));
		jest.doMock('../../src/chat', () => ({ initializeChat: mockChat, shutdownChat: mockShutdownChat }));
		jest.doMock('../../src/util/monitorBroadcaster', () => ({ setBroadcaster: jest.fn() }));
		jest.doMock('../../src/Handlers/errorHandler', () => ({
			__esModule: true, default: jest.fn(() => ({ initialize: jest.fn() })),
		}));
		jest.doMock('../../src/services/injuryCleanup', () => ({
			deleteAllInjuries: jest.fn(), deleteExpiredInjuries: jest.fn(),
		}));
		jest.doMock('../../src/monitoring', () => ({ initMonitoring: jest.fn() }));
	});

	afterEach(() => {
		for (const key of keys) {
			const value = original.get(key);
			if (value === undefined) Reflect.deleteProperty(process.env, key);
			else Reflect.set(process.env, key, value);
		}
	});

	it('quits a duplicate before initializing any integrations or API', async () => {
		mockLock.mockReturnValueOnce(false);
		process.env.ENABLE_CHAT = process.env.ENABLE_EVENTSUB = 'true';
		await import('../../electron/main');
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(mockAppQuit).toHaveBeenCalledTimes(1);
		expect(mockWindow.loadFile).not.toHaveBeenCalled();
		expect(mockListen).not.toHaveBeenCalled();
		expect(mockChat).not.toHaveBeenCalled();
		expect(mockEventSub).not.toHaveBeenCalled();
		expect(mockStartMonitor).not.toHaveBeenCalled();
	});

	it('restores the primary window when launched again', async () => {
		process.env.ENABLE_CHAT = process.env.ENABLE_EVENTSUB = 'false';
		await import('../../electron/main');
		await new Promise<void>(resolve => setImmediate(resolve));
		appHandlers.get('second-instance')?.();
		expect(mockWindow.restore).toHaveBeenCalledTimes(1);
		expect(mockWindow.show).toHaveBeenCalledTimes(1);
		expect(mockWindow.focus).toHaveBeenCalledTimes(1);
		expect(mockListen).toHaveBeenCalledTimes(1);
	});

	it.each([
		['false', 0],
		['true', 1],
	])('starts each integration only when its flag is %s', async (value, calls) => {
		process.env.ENABLE_CHAT = value;
		process.env.ENABLE_EVENTSUB = value;
		let resolveListen: () => void = () => undefined;
		const listening = new Promise<void>(resolve => { resolveListen = resolve; });
		mockListen.mockImplementation(() => resolveListen());

		await import('../../electron/main');
		await listening;

		expect(mockEventSub).toHaveBeenCalledTimes(calls);
		expect(mockRetryWorker).toHaveBeenCalledTimes(calls);
		expect(mockChat).toHaveBeenCalledTimes(calls);
		expect(mockConstants).toHaveBeenCalledTimes(calls * 2);
		expect(mockListen).toHaveBeenCalledWith(expect.any(Number), '127.0.0.1', expect.any(Function));
	});

	it.each([
		['true', 'false', 1, 0],
		['false', 'true', 0, 1],
	])('treats chat=%s and EventSub=%s independently', async (chat, eventSub, chatCalls, eventSubCalls) => {
		process.env.ENABLE_CHAT = chat;
		process.env.ENABLE_EVENTSUB = eventSub;
		let resolveListen: () => void = () => undefined;
		const listening = new Promise<void>(resolve => { resolveListen = resolve; });
		mockListen.mockImplementation(() => resolveListen());

		await import('../../electron/main');
		await listening;

		expect(mockChat).toHaveBeenCalledTimes(chatCalls);
		expect(mockEventSub).toHaveBeenCalledTimes(eventSubCalls);
		expect(mockRetryWorker).toHaveBeenCalledTimes(eventSubCalls);
		expect(mockConstants).toHaveBeenCalledTimes(1);
		expect(mockListen).toHaveBeenCalledTimes(1);
	});

	it('starts chat and the API when EventSub initialization fails', async () => {
		process.env.ENABLE_CHAT = 'true';
		process.env.ENABLE_EVENTSUB = 'true';
		const failure = new Error('EventSub failed');
		mockEventSub.mockRejectedValueOnce(failure);
		let resolveListen: () => void = () => undefined;
		const listening = new Promise<void>(resolve => { resolveListen = resolve; });
		mockListen.mockImplementation(() => resolveListen());

		await import('../../electron/main');
		await listening;

		expect(mockLogger.error).toHaveBeenCalledWith('Failed to initialize EventSub (electron)', failure);
		expect(mockChat).toHaveBeenCalledTimes(1);
		expect(mockRetryWorker).not.toHaveBeenCalled();
		expect(mockListen).toHaveBeenCalledTimes(1);
	});

	it('retries shared constants initialization for chat after EventSub initialization fails', async () => {
		process.env.ENABLE_CHAT = 'true';
		process.env.ENABLE_EVENTSUB = 'true';
		const failure = new Error('constants failed');
		mockConstants.mockRejectedValueOnce(failure);
		let resolveListen: () => void = () => undefined;
		const listening = new Promise<void>(resolve => { resolveListen = resolve; });
		mockListen.mockImplementation(() => resolveListen());

		await import('../../electron/main');
		await listening;

		expect(mockLogger.error).toHaveBeenCalledWith('Failed to initialize EventSub (electron)', failure);
		expect(mockConstants).toHaveBeenCalledTimes(2);
		expect(mockChat).toHaveBeenCalledTimes(1);
		expect(mockListen).toHaveBeenCalledTimes(1);
	});

	it('starts the API when chat initialization fails', async () => {
		process.env.ENABLE_CHAT = 'true';
		process.env.ENABLE_EVENTSUB = 'true';
		const failure = new Error('chat failed');
		mockChat.mockRejectedValueOnce(failure);
		let resolveListen: () => void = () => undefined;
		const listening = new Promise<void>(resolve => { resolveListen = resolve; });
		mockListen.mockImplementation(() => resolveListen());

		await import('../../electron/main');
		await listening;

		expect(mockEventSub).toHaveBeenCalledTimes(1);
		expect(mockLogger.error).toHaveBeenCalledWith('Failed to initialize chat (electron)', failure);
		expect(mockListen).toHaveBeenCalledTimes(1);
	});

	it('shares a private per-process token between the API and Electron proxy', async () => {
		delete process.env.ADMIN_API_TOKEN;
		process.env.ENABLE_CHAT = 'false';
		process.env.ENABLE_EVENTSUB = 'false';
		let resolveListen: () => void = () => undefined;
		const listening = new Promise<void>(resolve => { resolveListen = resolve; });
		mockListen.mockImplementation(() => resolveListen());

		await import('../../electron/main');
		await listening;
		await new Promise<void>(resolve => setImmediate(resolve));
		const createApp = (await import('../../src/util/createApp')).default;
		const { registerAdminProxy } = await import('../../electron/adminProxy');
		const options = jest.mocked(createApp).mock.calls[0][0];
		expect(options?.localAdminToken).toMatch(/^[a-f0-9]{64}$/);
		expect(registerAdminProxy).toHaveBeenCalledWith(expect.any(Number), options?.localAdminToken);
		expect(mockListen).toHaveBeenCalledWith(expect.any(Number), '127.0.0.1', expect.any(Function));
	});

	it('waits for retry worker, EventSub, and chat cleanup before allowing Electron to quit', async () => {
		process.env.ENABLE_CHAT = 'true';
		process.env.ENABLE_EVENTSUB = 'true';
		let resolveRetryStop!: () => void;
		let resolveEventSubStop!: () => void;
		let resolveChatStop!: () => void;
		mockStopRetryWorker.mockReturnValue(new Promise<void>(resolve => { resolveRetryStop = resolve; }));
		mockShutdownEventSub.mockReturnValue(new Promise<void>(resolve => { resolveEventSubStop = resolve; }));
		mockShutdownChat.mockReturnValue(new Promise<void>(resolve => { resolveChatStop = resolve; }));
		let resolveListen: () => void = () => undefined;
		const listening = new Promise<void>(resolve => { resolveListen = resolve; });
		mockListen.mockImplementation(() => resolveListen());

		await import('../../electron/main');
		await listening;
		const beforeQuit = appHandlers.get('before-quit');
		expect(beforeQuit).toEqual(expect.any(Function));
		const firstQuitEvent = { preventDefault: jest.fn() };
		beforeQuit?.(firstQuitEvent);

		expect(firstQuitEvent.preventDefault).toHaveBeenCalledTimes(1);
		expect(mockStopRetryWorker).toHaveBeenCalledTimes(1);
		expect(mockShutdownEventSub).not.toHaveBeenCalled();
		expect(mockShutdownChat).not.toHaveBeenCalled();
		expect(mockAppQuit).not.toHaveBeenCalled();

		const duplicateQuitEvent = { preventDefault: jest.fn() };
		beforeQuit?.(duplicateQuitEvent);
		expect(duplicateQuitEvent.preventDefault).toHaveBeenCalledTimes(1);
		expect(mockStopRetryWorker).toHaveBeenCalledTimes(1);

		resolveRetryStop();
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(mockShutdownEventSub).toHaveBeenCalledTimes(1);
		expect(mockShutdownChat).not.toHaveBeenCalled();

		resolveEventSubStop();
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(mockShutdownChat).toHaveBeenCalledTimes(1);
		expect(mockAppQuit).not.toHaveBeenCalled();

		resolveChatStop();
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(mockStartMonitor).toHaveBeenCalledTimes(1);
		expect(mockStopMonitor).toHaveBeenCalledTimes(1);
		expect(mockFlushLogs.mock.invocationCallOrder[0]).toBeGreaterThan(mockStopMonitor.mock.invocationCallOrder[0]);
		expect(mockAppQuit.mock.invocationCallOrder[0]).toBeGreaterThan(mockFlushLogs.mock.invocationCallOrder[0]);
		expect(mockAppQuit).toHaveBeenCalledTimes(1);

		const finalQuitEvent = { preventDefault: jest.fn() };
		beforeQuit?.(finalQuitEvent);
		expect(finalQuitEvent.preventDefault).not.toHaveBeenCalled();
	});
});
