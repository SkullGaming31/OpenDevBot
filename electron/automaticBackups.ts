import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { exportRoom, validateBackup } from '../src/services/roomBackup';

export const backupDefaults = { enabled: true, startup: true, shutdown: true, hours: 6, keep: 10 };
type Options = typeof backupDefaults;
type Trigger = 'startup' | 'interval' | 'shutdown';
const pattern = /^auto-(\d{13})-(startup|interval|shutdown)-([a-f0-9]{64})\.json$/;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function options(value: Options) {
	if (!value || [value.enabled, value.startup, value.shutdown].some(v => typeof v !== 'boolean') ||
		!Number.isInteger(value.hours) || value.hours < 1 || value.hours > 168 ||
		!Number.isInteger(value.keep) || value.keep < 1 || value.keep > 100) {
		throw new Error('Use whole hours from 1 to 168 and keep between 1 and 100 backups.');
	}
	const { enabled, startup, shutdown, hours, keep } = value;
	return { enabled, startup, shutdown, hours, keep };
}

async function atomicWrite(file: string, text: string) {
	const temp = file + '.' + randomUUID() + '.tmp';
	try {
		await fs.writeFile(temp, text, { flag: 'wx', mode: 0o600, flush: true });
		if (await fs.readFile(temp, 'utf8') !== text) throw new Error('Backup write verification failed');
		await fs.rename(temp, file);
	} finally {
		await fs.rm(temp, { force: true });
	}
}

export class AutomaticBackups {
	readonly folder: string;
	private readonly settings: string;
	private config = { ...backupDefaults };
	private timer?: NodeJS.Timeout;
	private next: number | null = null;
	private active?: Promise<unknown>;
	private closing = false;
	private warning = '';

	constructor(root: string, private prepare: () => Promise<unknown>, private report: (message: string) => void) {
		this.folder = path.join(root, 'automatic-backups');
		this.settings = path.join(root, 'backup-settings.json');
	}

	async exclusive<T>(action: () => Promise<T>) {
		if (this.active || this.closing) throw new Error('Another backup operation is running');
		this.active = Promise.resolve().then(action);
		try { return await this.active as T; }
		finally { this.active = undefined; }
	}

	private fail(error: unknown) {
		this.warning = error instanceof Error ? error.message : 'Backup failed';
		this.report(this.warning);
	}

	async start() {
		try {
			this.config = options(JSON.parse(await fs.readFile(this.settings, 'utf8')));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				this.config.enabled = false;
				this.fail(new Error('Cannot read backup settings. Review and save them to resume backups.'));
			}
		}
		if (this.config.enabled && this.config.startup) await this.run('startup');
		this.schedule();
	}

	private schedule(delay = this.config.hours * 3600000) {
		clearTimeout(this.timer);
		this.next = null;
		if (!this.config.enabled || this.closing) return;
		this.next = Date.now() + delay;
		this.timer = setTimeout(() => {
			if (this.active) return this.schedule(60000);
			this.next = null;
			void this.run('interval').finally(() => this.schedule());
		}, delay);
		this.timer.unref();
	}

	async stop() {
		if (this.closing) return;
		this.closing = true;
		clearTimeout(this.timer);
		this.next = null;
		await this.active?.catch(() => undefined);
		if (this.config.enabled && this.config.shutdown) await this.snapshot('shutdown').catch(e => this.fail(e));
	}

	async configure(value: Options) {
		const checked = options(value);
		await atomicWrite(this.settings, JSON.stringify(checked));
		this.config = checked;
		this.warning = '';
		this.schedule();
	}

	private async run(trigger: Trigger) {
		try { await this.exclusive(() => this.snapshot(trigger)); }
		catch (error) { this.fail(error); }
	}

	private async snapshot(trigger: Trigger) {
		await this.prepare();
		const text = JSON.stringify(exportRoom());
		validateBackup(JSON.parse(text));
		await fs.mkdir(this.folder, { recursive: true });
		const name = 'auto-' + Date.now() + '-' + trigger + '-' + digest(text) + '.json';
		await atomicWrite(path.join(this.folder, name), text);
		this.warning = '';
		// Never rotate manual exports, recovery files or damaged snapshots.
		const valid = (await this.list()).filter(row => row.valid && row.name !== name);
		for (const row of valid.slice(this.config.keep - 1)) await this.remove(row.name);
	}

	private async file(name: string) {
		if (typeof name !== 'string' || !pattern.test(name)) throw new Error('Invalid automatic backup name');
		const file = path.join(this.folder, name);
		if (!(await fs.lstat(file)).isFile()) throw new Error('Expected a regular backup file');
		return file;
	}

	async remove(name: string) {
		await fs.unlink(await this.file(name));
	}

	async read(name: string) {
		const text = await fs.readFile(await this.file(name), 'utf8');
		if (digest(text) !== pattern.exec(name)?.[3]) throw new Error('Backup checksum mismatch');
		return validateBackup(JSON.parse(text));
	}

	private async list() {
		await fs.mkdir(this.folder, { recursive: true });
		const names = (await fs.readdir(this.folder)).filter(name => pattern.test(name)).sort().reverse();
		const rows = [];
		for (const name of names) {
			const [, timestamp, trigger] = pattern.exec(name)!;
			const info = { name, created: Number(timestamp), trigger };
			try {
				const data = await this.read(name);
				const { size } = await fs.stat(path.join(this.folder, name));
				rows.push({ ...info, valid: true, size, viewers: data.records.Users.length, rules: data.config.rules.length });
			} catch { rows.push({ ...info, valid: false }); }
		}
		return rows;
	}

	async status() {
		const rows = await this.list().catch(error => {
			this.fail(error);
			return [];
		});
		return { settings: { ...this.config }, next: this.next, warning: this.warning, rows };
	}
}
