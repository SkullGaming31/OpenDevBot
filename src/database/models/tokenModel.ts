import { createSqliteModel } from '../sqliteModel';

export interface ITwitchToken {
	user_id: string;
	login: string;
	access_token: string;
	refresh_token: string;
	scope: string[];
	expires_in: number;
	obtainmentTimestamp: number;
	broadcaster_type: string;
}

// The native token manager saves obtainmentTimestamp in seconds; legacy Twurple refreshes used milliseconds.

export const TokenModel = createSqliteModel<ITwitchToken>('usertokens', {
	unique: [['user_id']],
});