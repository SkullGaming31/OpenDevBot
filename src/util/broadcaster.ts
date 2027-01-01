/** The bot identity is never a broadcaster, even with a custom bot ID. */
export function botId(): string {
	return process.env.OPENDEVBOT_ID || process.env.OPEN_DEV_BOT_ID || '659523613';
}

export function singleBroadcaster<T extends { user_id?: string }>(tokens: T[]): T | undefined {
	const candidates = tokens.filter(t => typeof t?.user_id === 'string' && t.user_id.trim() && t.user_id !== botId());
	if (candidates.length > 1) throw new RangeError('Multiple broadcaster accounts saved. Sign out extra accounts in Settings > Twitch Accounts.');
	return candidates[0];
}
