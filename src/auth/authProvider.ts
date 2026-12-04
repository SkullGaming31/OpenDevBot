import { config } from 'dotenv';
import { TwitchTokenManager } from '../twitch/auth';

config({ path: '.env', encoding: 'utf8', quiet: true });

let tokenManager: Promise<TwitchTokenManager> | undefined;

/** Share one token manager so API and chat clients use the same refreshed tokens. */
export function getAuthProvider(): Promise<TwitchTokenManager> {
	tokenManager ??= TwitchTokenManager.create();
	return tokenManager;
}

export function getChatAuthProvider(): Promise<TwitchTokenManager> {
	return getAuthProvider();
}

export async function reloadUserToken(userId: string): Promise<void> {
	if (!tokenManager) return;
	const manager = await tokenManager;
	await manager.reloadUserToken(userId);
}
