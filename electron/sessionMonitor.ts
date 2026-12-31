import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import logger, { logEvents } from '../src/util/logger';

interface Snapshot {
	chatConnected: boolean | null;
	chatDisconnects: number;
	eventSubDisconnects: number;
	workingSetsKiB: number[];
}

const mib = (bytes: number) => Math.round(bytes / 1048576 * 100) / 100;

/** Keep a separate, message-free history even when application info logs are disabled. */
export function startSessionMonitor(directory: string, snapshot: () => Snapshot) {
	const started = Date.now();
	const session = new Date(started).toISOString().replace(/:/g, '-') + '-' + randomUUID();
	const file = path.join(directory, 'sessions', session + '.jsonl');
	let warnings = 0, errors = 0, samples = 0, writeFailures = 0;
	let peakHeapMiB = 0, peakRssMiB = 0, peakDesktopMiB: number | null = null;
	let pending = Promise.resolve();
	let needsDirectory = true;
	let stopped = false;
	const count = ({ level }: { level: string }) => {
		if (level === 'warn') warnings++;
		if (level === 'error') errors++;
	};
	logEvents.on('log', count);

	function record(event: 'start' | 'sample' | 'shutdown') {
		const now = Date.now();
		const memory = process.memoryUsage();
		const heapMiB = mib(memory.heapUsed);
		const rssMiB = mib(memory.rss);
		peakHeapMiB = Math.max(peakHeapMiB, heapMiB);
		peakRssMiB = Math.max(peakRssMiB, rssMiB);
		let desktopMiB: number | null = null;
		let state: Omit<Snapshot, 'workingSetsKiB'> | null = null;
		try {
			const { workingSetsKiB, ...connections } = snapshot();
			state = connections;
			if (workingSetsKiB.length) {
				desktopMiB = mib(workingSetsKiB.reduce((sum, size) => sum + size, 0) * 1024);
				peakDesktopMiB = Math.max(peakDesktopMiB ?? 0, desktopMiB);
			}
		} catch (error) {
			logger.warn('Desktop metrics unavailable', error);
		}
		if (event === 'sample') samples++;
		const entry = {
			event, timestamp: new Date(now).toISOString(), elapsedSeconds: Math.floor((now - started) / 1000),
			samples, heapMiB, rssMiB, desktopMiB, peakHeapMiB, peakRssMiB, peakDesktopMiB,
			warnings, errors, writeFailures, state,
		};
		pending = pending.then(async () => {
			if (needsDirectory) {
				await fs.mkdir(path.dirname(file), { recursive: true });
				needsDirectory = false;
			}
			await fs.appendFile(file, JSON.stringify(entry) + '\n');
		}).catch(error => {
			needsDirectory = true;
			if (++writeFailures === 1) logger.error('Cannot persist session metrics', error);
		});
		if (event === 'shutdown') logger.info('Desktop session summary', session, entry);
	}

	record('start');
	const timer = setInterval(() => record('sample'), 60_000);
	timer.unref();
	return function stop() {
		if (!stopped) {
			stopped = true;
			clearInterval(timer);
			logEvents.off('log', count);
			record('shutdown');
		}
		return pending;
	};
}
