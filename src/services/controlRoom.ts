import type { Command } from '../interfaces/Command';
import gameTemplates from '../data/gameCommandTemplates.json';
export { gameTemplates };
import { getSqliteDatabase } from '../database/sqliteConnection';
import { createSqliteModel } from '../database/sqliteModel';
import { exceedsChatLimit } from '../twitch/chatLimits';

export interface Rule {
	id: string;
	name: string;
	aliases: string[];
	enabled: boolean;
	permission: 'everyone' | 'staff' | 'broadcaster';
	userSeconds: number;
	globalSeconds: number;
	liveOnly: boolean;
	response: string;
	category?: string;
	alternatives?: string[];
}
export interface Timer { message: string; minutes: number; liveOnly: boolean; enabled: boolean }
export const eventKeys = ['follow', 'subscription', 'resub', 'gift', 'raid', 'bits'] as const;
export type EventKey = typeof eventKeys[number];
function economyDefaults() {
	return {
		rewardSeconds: ['dev', 'debug'].includes(process.env.ENVIRONMENT ?? '') ? 30 : 60,
		checkInBonus: 0, checkInCapDays: 7,
		begHours: 12, begChance: 30, begMin: 1, begMax: 100,
		subscriberMultiplier: 1, vipMultiplier: 1, moderatorMultiplier: 1,
	};
}

export function defaults() {
	return {
		rules: [] as Rule[],
		timers: [] as Timer[],
		social: true,
		events: Object.fromEntries(eventKeys.map(key => [key, { enabled: true, message: '' }])),
		moderation: { blocked: [] as string[], repeatLimit: 0, exemptSubscribers: false, exemptVips: true, action: 'delete' },
		economy: { ...economyDefaults(), reward: 100, checkIn: 150, minBet: 1, maxBet: 0, winPercent: 30, multiplier: 2 }
	};
}
export type Config = ReturnType<typeof defaults>;
const Settings = createSqliteModel<{ _id?: string; revision: number; config: Config }>('ControlRoom');
export const catalog = new Map<string, Rule & { description: string; devOnly: boolean }>();
export function registerBuiltin(command: Command, category = 'General') {
	const id = command.name.toLowerCase();
	catalog.set(id, {
		id, name: id, aliases: [...new Set((command.aliases ?? []).map(a => a.toLowerCase()))].filter(a => a !== id),
		enabled: true, permission: command.moderator ? 'staff' : 'everyone',
		userSeconds: (command.cooldown || 0) / 1000, globalSeconds: 0, liveOnly: false,
		response: '', category, description: command.description, devOnly: !!command.devOnly,
	});
}

export function requireValid(ok: unknown, reason: string): asserts ok {
	if (!ok) throw new RangeError(reason);
}
const numberIn = (n: number, min: number, max: number) => Number.isSafeInteger(n) && n >= min && n <= max;
const line = (s: string) => typeof s === 'string' && !/[\r\n\0]/.test(s) && !exceedsChatLimit(s);
const flag = (v: unknown) => typeof v === 'boolean';
// Keep prior overrides editable without broadcasting channel-specific text automatically.
function migrateGameRule(rule: Rule): Rule {
	if (!['spaceengineers', 'warframe', 'gta'].includes(rule.id)) return rule;
	const template = gameTemplates.find(t => t.name === rule.id);
	return { ...rule, id: 'custom:legacy-' + rule.id, enabled: false, response: template?.response ?? '' };
}

export function validateConfig(c: Config): Config {
	requireValid(c && Array.isArray(c.rules) && c.rules.length <= 300 && Array.isArray(c.timers) && c.timers.length <= 50 && flag(c.social), 'Invalid command or timer list');
	const names = new Set(['join', 'brjoin']);
	const ids = new Set<string>();
	const rules = c.rules.map(migrateGameRule).map(r => {
		const base = catalog.get(r.id);
		requireValid(typeof r.id === 'string' && (base || /^custom:[a-z0-9_-]{1,64}$/.test(r.id)), 'Unknown command ID');
		requireValid(!ids.has(r.id) && Array.isArray(r.aliases) && r.aliases.length <= 20, 'Duplicate command or too many aliases');
		ids.add(r.id);
		for (const name of [r.name, ...r.aliases]) {
			requireValid(typeof name === 'string' && /^[a-z0-9_-]{1,40}$/.test(name) && !names.has(name), 'Invalid, reserved or duplicate command: ' + name);
			names.add(name);
		}
		requireValid(flag(r.enabled) && flag(r.liveOnly) && ['everyone','staff','broadcaster'].includes(r.permission), 'Invalid access settings');
		requireValid(base?.permission !== 'staff' || r.permission !== 'everyone', 'Built-in staff restrictions cannot be removed');
		requireValid([r.userSeconds, r.globalSeconds].every(n => Number.isFinite(n) && n >= 0 && n <= 86400), 'Cooldown must be 0–86400 seconds');
		requireValid(line(r.response) && (base ? !r.response : r.response.trim()), 'Custom replies must be one line of 1–450 bytes');
		const { id, name, aliases, enabled, permission, userSeconds, globalSeconds, liveOnly, response } = r;
		const rule: Rule = { id, name, aliases, enabled, permission, userSeconds, globalSeconds, liveOnly, response };
		if (r.alternatives !== undefined) {
			requireValid(!base && Array.isArray(r.alternatives) && r.alternatives.length <= 4 &&
				r.alternatives.every(reply => line(reply) && reply.trim()), 'Use up to four additional one-line replies of 1–450 bytes each');
			if (r.alternatives.length) rule.alternatives = [...r.alternatives];
		}
		if (!base && r.category !== undefined) {
			requireValid(line(r.category) && r.category.length <= 32, 'Use a category of up to 32 characters');
			if (r.category.trim()) rule.category = r.category.trim();
		}
		return rule;
	});
	for (const base of catalog.values()) {
		if (ids.has(base.id)) continue;
		for (const name of [base.name, ...base.aliases]) requireValid(!names.has(name), 'Name already in use: ' + name);
	}
	const timers = c.timers.map(({ message, minutes, liveOnly, enabled }) => {
		requireValid(line(message) && message.trim() && numberIn(minutes, 1, 1440) && flag(enabled) && flag(liveOnly), 'Provide a one-line message and an interval of 1–1440 minutes');
		return { message, minutes, liveOnly, enabled };
	});
	const events = Object.fromEntries(eventKeys.map(key => {
		const { enabled, message } = c.events[key];
		requireValid(flag(enabled) && line(message), 'Invalid event message');
		return [key, { enabled, message }];
	}));
	const { blocked, repeatLimit, exemptSubscribers, exemptVips, action } = c.moderation;
	requireValid(Array.isArray(blocked) && blocked.length <= 100 && blocked.every(s => line(s) && s.trim()) &&
		(repeatLimit === 0 || numberIn(repeatLimit, 2, 20)) && [exemptSubscribers, exemptVips].every(flag) &&
		['delete', 'ignore'].includes(action), 'Invalid moderation rules');
	const { reward, checkIn, minBet, maxBet, winPercent, multiplier } = c.economy;
	const { rewardSeconds, subscriberMultiplier, vipMultiplier, moderatorMultiplier, begHours, begChance, begMin, begMax, checkInBonus, checkInCapDays } = { ...economyDefaults(), ...c.economy };
	requireValid(numberIn(checkInBonus, 0, 1000000) && numberIn(checkInCapDays, 2, 365), 'Use a Check In bonus of 0–1,000,000 and a cap of 2–365 days');
	requireValid(numberIn(begHours, 1, 168) && numberIn(begChance, 0, 100), 'Use 1–168 hours and a 0–100% chance for !beg');
	requireValid(numberIn(begMin, 1, 1000000) && numberIn(begMax, begMin, 1000000), 'Use an ordered !beg payout range from 1 to 1,000,000');
	requireValid(numberIn(rewardSeconds, 30, 3600) && rewardSeconds % 30 === 0, 'Use a reward interval of 30–3600 seconds in 30-second steps');
	requireValid([subscriberMultiplier, vipMultiplier, moderatorMultiplier].every(value =>
		typeof value === 'number' && numberIn(value * 10, 10, 100)), 'Role multipliers must be 1–10 in steps of 0.1');
	requireValid(numberIn(reward, 0, 1000000) && numberIn(checkIn, 1, 1000000) && numberIn(minBet, 1, Number.MAX_SAFE_INTEGER) &&
		(maxBet === 0 || numberIn(maxBet, minBet, Number.MAX_SAFE_INTEGER)) &&
		numberIn(winPercent, 0, 100) && numberIn(multiplier, 1, 100), 'Invalid reward, wager range or payout');
	return { rules, timers, social: c.social, events, moderation: { blocked, repeatLimit, exemptSubscribers, exemptVips, action },
		economy: { reward, checkIn, minBet, maxBet, winPercent, multiplier, rewardSeconds, subscriberMultiplier, vipMultiplier, moderatorMultiplier, begHours, begChance, begMin, begMax, checkInBonus, checkInCapDays } };
}

const empty = { revision: 0, config: defaults() };
let cached: { db: ReturnType<typeof getSqliteDatabase>; data: typeof empty } | undefined;
export function readSettings() {
	try {
		const db = getSqliteDatabase();
		if (cached?.db === db) return cached.data;
		const saved = Settings.findById('settings').execSync();
		const data = saved ? { revision: saved.revision, config: { ...saved.config, economy: { ...economyDefaults(), ...saved.config.economy },
			rules: saved.config.rules.map(migrateGameRule) } } : empty;
		cached = { db, data };
		return data;
	} catch (error) {
		if (error instanceof Error && error.message === 'SQLite database is not connected') return empty;
		throw error;
	}
}
export function saveSettings(input: Config, revision: number) {
	const config = validateConfig(input);
	requireValid(revision === readSettings().revision, 'Settings changed. Reload before saving.');
	if (revision === 0) Settings.createSync({ _id: 'settings', config, revision: 1 });
	else Settings.findByIdAndUpdate('settings', { $set: { config, revision: revision + 1 } }).execSync();
	cached = undefined;
	return readSettings();
}

export function effectiveRules(config = readSettings().config) {
	const changes = new Map(config.rules.map(r => [r.id, r]));
	return [...Array.from(catalog.values(), base => changes.get(base.id) ?? base),
		...config.rules.filter(r => r.id.startsWith('custom:'))];
}

function statsDb() {
	const db = getSqliteDatabase();
	db.exec('CREATE TABLE IF NOT EXISTS command_usage (id TEXT PRIMARY KEY, uses INTEGER NOT NULL, last_used INTEGER NOT NULL)');
	return db;
}
export function countUse(id: string) {
	try {
		const row = statsDb().prepare('INSERT INTO command_usage VALUES (?,1,?) ON CONFLICT(id) DO UPDATE SET uses=uses+1,last_used=excluded.last_used RETURNING uses').get(id, Date.now());
		return Number(row?.uses);
	} catch (error) {
		if (error instanceof Error && error.message === 'SQLite database is not connected') return 1;
		throw error;
	}
}
export function usage() {
	return statsDb().prepare('SELECT id, uses, last_used FROM command_usage ORDER BY uses DESC').all();
}

export function renderMessage(template: string, values: Record<string, string | number>) {
	const text = template.replace(/\{(\w+)\}/g, (token, key) =>
		Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : token).replace(/[\r\n\0]/g, ' ');
	let result = '';
	for (const character of text) {
		if (exceedsChatLimit(result + character)) break;
		result += character;
	}
	return result;
}

export function eventReply(event: EventKey, broadcaster: string, original: string, values: Record<string, string | number>) {
	const rule = readSettings().config.events[event];
	if (!rule.enabled) return null;
	return rule.message.trim() ? renderMessage(rule.message, { ...values, broadcaster }) : original;
}
