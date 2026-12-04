import { TwitchApiClient } from '../twitch/helixClient';

export type ApiClient = TwitchApiClient;
export { TwitchApiClient };

/** Create the app-owned Helix client used by Twitch integrations. */
export async function getUserApi(): Promise<TwitchApiClient> {
	return TwitchApiClient.create();
}
