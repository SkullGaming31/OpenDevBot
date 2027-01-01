import { randomInt } from 'node:crypto';
import type { Command } from '../interfaces/Command';
import type { ChatMessage, TwitchChatClient } from '../twitch/types';
import type { TwitchApiClient } from '../twitch/helixClient';
import { checkCommandPermission, getCooldownRemaining, parseCommandText } from '../util/commandHelpers';
import { countUse, effectiveRules, readSettings, renderMessage } from './controlRoom';
import logger from '../util/logger';

export function commandRunner(client: TwitchChatClient, api: TwitchApiClient, commands: Record<string, Command>,
	editors: (id: string) => Promise<Set<string>>) {
	const cooldowns = new Map<string, number>();
	let cleanup = 0;
	return async (channel: string, user: string, text: string, msg: ChatMessage) => {
		const { args, commandName } = parseCommandText(text);
		if (!commandName) return;
		const rule = effectiveRules().find(r => r.name === commandName || r.aliases.includes(commandName));
		if (!rule?.enabled) return;
		const builtin = commands[rule.id];
		if (!builtin && !rule.id.startsWith('custom:')) return;
		const { channelId, userInfo: who } = msg;
		const staff = rule.permission === 'staff' || builtin?.moderator;
		const editor = !!(staff && !who.isMod && !who.isBroadcaster && channelId && (await editors(channelId)).has(who.userId));
		const allowed = (!builtin || checkCommandPermission(builtin, who.isMod, who.isBroadcaster, editor, channelId).allowed)
			&& (rule.permission !== 'broadcaster' || who.isBroadcaster)
			&& (!staff || who.isMod || who.isBroadcaster || editor);
		if (!allowed) return client.say(channel, '@' + user + ', you do not have permission to use this command.');
		const key = (channelId || channel) + ':' + rule.id;
		const individual = key + ':' + (who.userId || user);
		const now = Date.now();
		if (now >= cleanup) {
			for (const [id, last] of cooldowns) if (last <= now - 86400000) cooldowns.delete(id);
			cleanup = now + 600000;
		}
		const remaining = Math.max(getCooldownRemaining(cooldowns.get(key), rule.globalSeconds * 1000, now),
			getCooldownRemaining(cooldowns.get(individual), rule.userSeconds * 1000, now));
		if (remaining) return client.say(channel, '@' + user + ', this command is on cooldown. Please wait ' + remaining + ' seconds.');
		// Reserve both slots before any asynchronous stream or viewer lookup.
		if (rule.globalSeconds) cooldowns.set(key, now);
		if (rule.userSeconds) cooldowns.set(individual, now);
		const replies = [rule.response, ...rule.alternatives ?? []];
		const response = replies.length === 1 ? rule.response : replies[randomInt(replies.length)];
		const stream = rule.liveOnly || /\{(game|uptime)\}/.test(response)
			? await api.streams.getStreamByUserId(channelId) : null;
		if (rule.liveOnly && !stream) {
			for (const slot of [key, individual]) if (cooldowns.get(slot) === now) cooldowns.delete(slot);
			return;
		}
		if (builtin) {
			await builtin.execute(channel, user, args, text, msg);
			countUse(rule.id);
			return;
		}
		let randomViewer = user;
		if (response.includes('{randomViewer}')) {
			const viewers = (await api.chat.getChatters(channelId, { limit: 100 })).data;
			if (viewers.length) randomViewer = viewers[randomInt(viewers.length)].userName;
		}
		const minutes = stream ? Math.max(0, Math.floor((now - new Date(stream.startDate).getTime()) / 60000)) : 0;
		await client.say(channel, renderMessage(response, {
			user, broadcaster: channel.replace(/^#/, ''), target: args.find(Boolean)?.replace(/^@/, '') || user,
			count: countUse(rule.id), randomViewer, game: stream?.gameName || 'Offline',
			uptime: stream ? Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm' : 'Offline',
		}));
	};
}

export function moderationFilter() {
	const recent = new Map<string, { text: string; time: number; count: number }>();
	return (msg: ChatMessage, text: string) => {
		const m = readSettings().config.moderation;
		const user = msg.userInfo;
		if (user.isMod || user.isBroadcaster || (user.isVip && m.exemptVips) || (user.isSubscriber && m.exemptSubscribers)) return;
		const normalized = text.trim().toLowerCase();
		if (m.blocked.some(term => normalized.includes(term.toLowerCase()))) return m.action;
		if (!m.repeatLimit) return;
		const id = msg.channelId + ':' + user.userId;
		const previous = recent.get(id);
		const time = Date.now();
		const count = previous && previous.text === normalized && time - previous.time <= 10000 ? previous.count + 1 : 1;
		recent.delete(id);
		if (recent.size >= 5000) recent.delete(recent.keys().next().value as string);
		recent.set(id, { time, text: normalized, count });
		if (count >= m.repeatLimit) return m.action;
	};
}

export function timerRunner(client: TwitchChatClient, api: TwitchApiClient, current: () => { id: string; name: string } | undefined) {
	let running = false;
	const due = new Map<string, number>();
	return async () => {
		const channel = current();
		if (running || !channel?.id || !client.isConnected) return;
		running = true;
		try {
			const { config } = readSettings();
			const now = Date.now();
			const keys = config.timers.map((timer, i) => JSON.stringify([channel.id, i, timer]));
			for (const key of due.keys()) if (!keys.includes(key)) due.delete(key);
			let live: boolean | undefined;
			for (const [i, timer] of config.timers.entries()) {
				if (!timer.enabled) continue;
				const key = keys[i];
				if (!due.has(key)) due.set(key, now + timer.minutes * 60000);
				if (now < Number(due.get(key))) continue;
				due.set(key, now + timer.minutes * 60000);
				if (timer.liveOnly) {
					live ??= !!await api.streams.getStreamByUserId(channel.id);
					if (!live) continue;
				}
				if (!client.isConnected || current()?.id !== channel.id || readSettings().config !== config) return;
				await client.say(channel.name, renderMessage(timer.message, { broadcaster: channel.name }));
			}
		} catch (error) { logger.warn('Scheduled chat message failed', error); }
		finally { running = false; }
	};
}
