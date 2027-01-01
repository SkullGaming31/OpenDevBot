import { randomUUID } from 'node:crypto';
import { defaults, renderMessage, requireValid, Rule, validateConfig } from './controlRoom';

const format = 'OpenDevBot/command/1';

// Only copy public command fields. Never reuse a source installation's ID or usage data.
function portable(rule: Rule) {
	const { name, aliases, enabled, permission, liveOnly, userSeconds, globalSeconds, category, response, alternatives } = rule;
	return { name, aliases, enabled, permission, liveOnly, userSeconds, globalSeconds, category, response, alternatives };
}

export function exportCommand(rule: Rule) {
	requireValid(rule?.id.startsWith('custom:'), 'Only custom commands can be exported');
	return JSON.stringify({ format, command: portable(rule) }, null, 2);
}

export function importCommand(text: string) {
	const data = JSON.parse(text);
	requireValid(data?.format === format && data.command && typeof data.command === 'object', 'Choose an OpenDevBot command file');
	const rule = { ...portable(data.command), id: 'custom:' + randomUUID() };
	return validateConfig({ ...defaults(), rules: [rule] }).rules[0];
}

export function previewCommand(replies: string[]) {
	requireValid(Array.isArray(replies) && replies.length <= 5 && replies.every(r => typeof r === 'string' && r.length <= 1000), 'Invalid preview');
	return replies.map(reply => renderMessage(reply, {
		user: 'Alex', target: 'Sam', broadcaster: 'Streamer', game: 'Chess', uptime: '1h 15m', count: 7, randomViewer: 'Pat',
	}));
}
