import type { HelixChannel, HelixGame, HelixUser, UserIdResolvable } from '../twitch/types';
import { getUserApi } from '../api/userApiClient';
import { TokenModel, ITwitchToken } from '../database/models/tokenModel';
import logger from './logger';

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
	const userApiClient = await getUserApi();

	try {
		// Exclude the entry with user_id '659523613'
		const userTokens = await TokenModel.find<ITwitchToken>({ user_id: { $ne: '659523613' } }).lean();
		const nextBroadcasters: ChannelInfo[] = [];
		const nextModerators: ChannelInfo[] = [];

		// if (userTokens.length === 0) {
		// 	throw new Error('No Twitch tokens found in the database');
		// }

		for (const userToken of userTokens) {
			if (!userToken || typeof userToken.user_id !== 'string' || !userToken.user_id.trim()) {
				logger.warn('Skipping Twitch token record without a valid user ID during constants initialization');
				continue;
			}

			const helixBroadcaster: HelixChannel | null = await userApiClient.channels.getChannelInfoById(userToken.user_id);
			// if (process.env.ENVIRONMENT === 'dev' || process.env.ENVIRONMENT === 'debug') {
			// 	logger.debug(`Username:${helixBroadcaster?.displayName} : ID:${helixBroadcaster?.id}`);
			// }
			const helixModerator: HelixChannel | null = await userApiClient.channels.getChannelInfoById(userToken.user_id);

			if (helixBroadcaster === null || helixModerator === null) {
				throw new Error(`Failed to retrieve info for user ${userToken.user_id}`);
			}

			nextBroadcasters.push({
				delay: helixBroadcaster.delay,
				displayName: helixBroadcaster.displayName,
				id: helixBroadcaster.id,
				name: helixBroadcaster.name || userToken.login || helixBroadcaster.displayName,
				gameId: helixBroadcaster.gameId,
				gameName: helixBroadcaster.gameName,
				language: helixBroadcaster.language,
				getBroadcaster: helixBroadcaster.getBroadcaster,
				getGame: helixBroadcaster.getGame,
				tags: helixBroadcaster.tags,
				title: helixBroadcaster.title
			});

			nextModerators.push({
				delay: helixModerator.delay,
				displayName: helixModerator.displayName,
				id: helixModerator.id,
				name: helixModerator.displayName,
				gameId: helixModerator.gameId,
				gameName: helixModerator.gameName,
				language: helixModerator.language,
				getBroadcaster: helixModerator.getBroadcaster,
				getGame: helixModerator.getGame,
				tags: helixModerator.tags,
				title: helixModerator.title
			});
		}
		broadcasterInfo.splice(0, broadcasterInfo.length, ...nextBroadcasters);
		moderatorIDs.splice(0, moderatorIDs.length, ...nextModerators);
	} catch (error) {
		logger.error('Error initializing constants:', error);
		throw error; // Re-throw the error to propagate it further if needed
	}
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
export const openDevBotID: UserIdResolvable = '659523613';