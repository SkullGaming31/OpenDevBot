import type { HelixChannel, HelixGame, HelixUser, UserIdResolvable } from '../twitch/types';
import { getUserApi } from '../api/userApiClient';
import { TokenModel, ITwitchToken } from '../database/models/tokenModel';
import { botId, singleBroadcaster } from './broadcaster';

interface ChannelInfo {
	delay: number;
	displayName: string;
	gameId: string;
	gameName: string;
	id: string;
	language: string;
	name: string;
	tags: string[];
	title: string;
	getBroadcaster(): Promise<HelixUser>;
	getGame(): Promise<HelixGame | null>;
}

export const broadcasterInfo: ChannelInfo[] = [];
export const moderatorIDs: ChannelInfo[] = [];

/**
 * Initializes the `broadcasterInfo` and `moderatorIDs` arrays.
 * This function is called during the startup process and is responsible for populating the `broadcasterInfo` and `moderatorIDs` arrays with data from the database.
 * If there is an error during the initialization process, the error is caught and logged, then re-thrown to propagate the error further if needed.
 */
export async function initializeConstants() {
	const tokens = await TokenModel.find<ITwitchToken>({ user_id: { $ne: botId() } }).lean();
	const account = singleBroadcaster(tokens);
	if (!account) {
		broadcasterInfo.length = moderatorIDs.length = 0;
		return;
	}
	const api = await getUserApi();
	const channel: HelixChannel | null = await api.channels.getChannelInfoById(account.user_id);
	if (!channel || channel.id !== account.user_id) throw new Error('Could not identify the configured broadcaster');
	const info = { ...channel, name: channel.name || account.login || channel.displayName };
	broadcasterInfo.splice(0, broadcasterInfo.length, info);
	moderatorIDs.splice(0, moderatorIDs.length, { ...info, name: channel.displayName });
}

// Note: initialization is performed explicitly during startup by calling
// `initializeConstants()` to avoid performing DB/network work at module import time.

// Export other constants
export const TwitchActivityWebhookID = process.env.DEV_DISCORD_TWITCH_ACTIVITY_ID as string;
export const TwitchActivityWebhookToken = process.env.DEV_DISCORD_TWITCH_ACTIVITY_TOKEN as string;
export const PromoteWebhookID = process.env.DEV_DISCORD_PROMOTE_WEBHOOK_ID as string;
export const PromoteWebhookToken = process.env.DEV_DISCORD_PROMOTE_WEBHOOK_TOKEN as string;
export const commandUsageWebhookID = process.env.DISCORD_COMMAND_USAGE_ID as string;
export const CommandUsageWebhookTOKEN = process.env.DISCORD_COMMAND_USAGE_TOKEN as string;
export const openDevBotID: UserIdResolvable = botId();