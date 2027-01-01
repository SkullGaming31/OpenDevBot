import { ITwitchToken, TokenModel } from './models/tokenModel';
import logger from '../util/logger';
import { botId, singleBroadcaster } from '../util/broadcaster';

export async function getUsernamesFromDatabase(): Promise<string[]> {
	try {
		const tokens: ITwitchToken[] = await TokenModel.find({ user_id: { $ne: botId() } }, 'user_id login');
		const account = singleBroadcaster(tokens);
		return account?.login ? [account.login] : [];
	} catch (error) {
		logger.error('Error fetching usernames from SQLite:', error);
		throw error;
	}
}
