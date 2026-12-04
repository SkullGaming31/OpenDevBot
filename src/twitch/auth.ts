import { ITwitchToken, TokenModel } from '../database/models/tokenModel';
import logger from '../util/logger';

const BOT_USER_ID = process.env.OPENDEVBOT_ID || process.env.OPEN_DEV_BOT_ID || '659523613';

type StoredToken = ITwitchToken & { user_id: string };
type TokenResponse = {
	access_token?: string;
	refresh_token?: string;
	expires_in?: number;
	scope?: string[] | string;
};

function normalizeScopes(scope: string[] | string | undefined): string[] {
	if (Array.isArray(scope)) return scope;
	if (typeof scope === 'string') return scope.split(/\s+/).filter(Boolean);
	return [];
}

/**
 * Loads Twitch credentials from SQLite, selects the account needed by each
 * request, and refreshes expired access tokens while persisting token rotation.
 */
export class TwitchTokenManager {
	private readonly tokens = new Map<string, StoredToken>();
	private readonly refreshes = new Map<string, Promise<string>>();

	private constructor(tokens: StoredToken[]) {
		for (const token of tokens) {
			if (token?.user_id && token.access_token) this.tokens.set(String(token.user_id), token);
		}
	}

	static async create(): Promise<TwitchTokenManager> {
		const tokens = await TokenModel.find() as StoredToken[];
		return new TwitchTokenManager(tokens);
	}

	/** Return a valid token, sharing concurrent refreshes for the same account. */
	async getAccessToken(preferredUserId?: string, requirePreferredUser = false): Promise<string> {
		const token = await this.selectToken(preferredUserId, !requirePreferredUser);
		if (!token) throw new Error('No Twitch access token is available in the database');

		if (!this.isExpired(token)) return token.access_token;
		if (!token.refresh_token) {
			throw new Error(`Twitch access token for user ${token.user_id} expired and has no refresh token`);
		}

		const inFlight = this.refreshes.get(token.user_id);
		if (inFlight) return inFlight;

		const refresh = this.refreshToken(token);
		this.refreshes.set(token.user_id, refresh);
		try {
			return await refresh;
		} finally {
			if (this.refreshes.get(token.user_id) === refresh) this.refreshes.delete(token.user_id);
		}
	}

	/** Resolve the bot account's IRC login and current OAuth access token. */
	async getChatCredentials(): Promise<{ accessToken: string; login: string }> {
		const token = await this.selectToken(BOT_USER_ID, false);
		if (!token) throw new Error(`No Twitch chat token is available for bot user ${BOT_USER_ID}`);
		const accessToken = await this.getAccessToken(BOT_USER_ID, true);
		const login = token.login || process.env.OPENDEVBOT_NAME || 'opendevbot';
		return { accessToken, login: login.toLowerCase() };
	}

	async reloadUserToken(userId: string): Promise<void> {
		const token = await TokenModel.findOne({ user_id: userId }) as StoredToken | null;
		if (!token?.access_token) {
			this.tokens.delete(userId);
			return;
		}
		this.tokens.set(userId, token);
	}

	private async selectToken(preferredUserId?: string, allowFallback = true): Promise<StoredToken | undefined> {
		if (preferredUserId) {
			const id = String(preferredUserId);
			let preferred = this.tokens.get(id);
			if (!preferred) {
				const stored = await TokenModel.findOne({ user_id: id }) as StoredToken | null;
				preferred = stored ?? undefined;
				if (preferred?.access_token) this.tokens.set(id, preferred);
			}
			if (preferred) return preferred;
		}
		if (!allowFallback) return undefined;
		return this.tokens.get(BOT_USER_ID) ?? this.tokens.values().next().value;
	}

	private isExpired(token: StoredToken): boolean {
		const timestamp = Number(token.obtainmentTimestamp ?? 0);
		const obtained = timestamp > 1_000_000_000_000 ? timestamp / 1000 : timestamp;
		const expiresIn = Number(token.expires_in ?? 0);
		if (!obtained || !expiresIn) return false;
		return Date.now() / 1000 >= obtained + expiresIn - 60;
	}

	private async refreshToken(token: StoredToken): Promise<string> {
		const clientId = process.env.TWITCH_CLIENT_ID;
		const clientSecret = process.env.TWITCH_CLIENT_SECRET;
		if (!clientId || !clientSecret) {
			throw new Error('TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET are required to refresh Twitch tokens');
		}

		const body = new URLSearchParams({
			grant_type: 'refresh_token',
			refresh_token: token.refresh_token,
			client_id: clientId,
			client_secret: clientSecret,
		});
		const response = await fetch('https://id.twitch.tv/oauth2/token', {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body,
		});
		const payload = await response.json() as TokenResponse & { message?: string };
		if (!response.ok || !payload.access_token) {
			throw new Error(`Twitch token refresh failed (${response.status}): ${payload.message ?? 'invalid token response'}`);
		}

		const refreshed: StoredToken = {
			...token,
			access_token: payload.access_token,
			refresh_token: payload.refresh_token ?? token.refresh_token,
			scope: normalizeScopes(payload.scope ?? token.scope),
			expires_in: Number(payload.expires_in ?? token.expires_in),
			obtainmentTimestamp: Math.floor(Date.now() / 1000),
		};
		await TokenModel.findOneAndUpdate(
			{ user_id: token.user_id },
			{
				$set: {
					access_token: refreshed.access_token,
					refresh_token: refreshed.refresh_token,
					scope: refreshed.scope,
					expires_in: refreshed.expires_in,
					obtainmentTimestamp: refreshed.obtainmentTimestamp,
				},
			},
			{ upsert: true, returnDocument: 'after' },
		);
		this.tokens.set(token.user_id, refreshed);
		try {
			(await import('../monitoring/metrics')).tokenRefreshes.inc({ userId: token.user_id, result: 'success' });
		} catch (error) {
			logger.debug('Unable to record Twitch token refresh metric', error);
		}
		return refreshed.access_token;
	}
}
