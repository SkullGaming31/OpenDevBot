import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startSessionMonitor } from '../../electron/sessionMonitor';
import logger, { logEvents } from '../../src/util/logger';

jest.unmock('../../src/util/logger');

describe('desktop session history', () => {
	let directory: string;
	const state = { chatConnected: true, chatDisconnects: 1, eventSubDisconnects: 2 };
	beforeEach(() => {
		jest.spyOn(logger, 'error').mockImplementation(() => undefined);
		jest.spyOn(logger, 'info').mockImplementation(() => undefined);
		directory = mkdtempSync(path.join(tmpdir(), 'bot-session-'));
		jest.useFakeTimers();
	});
	afterEach(() => {
		jest.restoreAllMocks();
		jest.useRealTimers();
		rmSync(directory, { recursive: true, force: true });
	});

	it('keeps 270 minute samples, peaks and a single summary across restarts', async () => {
		let workingSetsKiB = [1024, 2048];
		const snapshot = () => ({ ...state, workingSetsKiB });
		const stop = startSessionMonitor(directory, snapshot);
		logEvents.emit('log', { level: 'warn', message: 'private-text' });
		logEvents.emit('log', { level: 'error', message: 'private-text' });
		workingSetsKiB = [8192, 2048];
		jest.advanceTimersByTime(60_000);
		workingSetsKiB = [2048];
		jest.advanceTimersByTime(269 * 60_000);
		await Promise.all([stop(), stop()]);
		expect(logEvents.listenerCount('log')).toBe(0);
		expect(jest.getTimerCount()).toBe(0);
		const restart = startSessionMonitor(directory, snapshot);
		await restart();
		const folder = path.join(directory, 'sessions');
		const files = readdirSync(folder).sort();
		expect(files).toHaveLength(2);
		const history = readFileSync(path.join(folder, files[0]), 'utf8');
		expect(history).not.toContain('private-text');
		const rows = history.trim().split('\n').map(line => JSON.parse(line));
		expect(rows).toHaveLength(272);
		expect(rows[0]).toMatchObject({ event: 'start', desktopMiB: 3 });
		expect(rows[1]).toMatchObject({ event: 'sample', elapsedSeconds: 60, state });
		expect(rows[271]).toMatchObject({
			event: 'shutdown', samples: 270, elapsedSeconds: 16200, desktopMiB: 2, peakDesktopMiB: 10,
			warnings: 1, errors: 1, writeFailures: 0, peakHeapMiB: expect.any(Number), peakRssMiB: expect.any(Number),
		});
		expect(JSON.parse(readFileSync(path.join(folder, files[1]), 'utf8').split('\n')[0]))
			.toMatchObject({ samples: 0, warnings: 0, errors: 0, peakDesktopMiB: 2 });
	});

	it('reports an unavailable directory once and still shuts down', async () => {
		writeFileSync(path.join(directory, 'sessions'), 'occupied');
		const stop = startSessionMonitor(directory, () => ({ ...state, workingSetsKiB: [] }));
		jest.advanceTimersByTime(120000);
		await stop();
		expect(logger.error).toHaveBeenCalledTimes(1);
		expect(logEvents.listenerCount('log')).toBe(0);
	});
});
