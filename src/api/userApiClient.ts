import { TwitchApiClient } from '../twitch/helixClient';

export type ApiClient = TwitchApiClient;
export { TwitchApiClient };

export async function getUserApi(): Promise<TwitchApiClient> {
	return TwitchApiClient.create();
}
