import { getAuthProvider } from '../auth/authProvider';
import type { TwitchTokenManager } from './auth';
import type {
	TwitchChannel,
	TwitchChannelEditor,
	TwitchClip,
	TwitchGame,
	TwitchFollow,
	TwitchEventSubSubscription,
	TwitchModerator,
	TwitchPaginatedResponse,
	TwitchStreamMarker,
	TwitchStream,
	TwitchUser,
} from './types';

type TwitchRecord = Record<string, unknown>;
type RequestOptions = {
	method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
	query?: Record<string, string | number | boolean | readonly string[] | undefined>;
	body?: unknown;
	authUserId?: string;
	requireAuthUser?: boolean;
};
type TwitchResponse<T> = { data?: T[]; total?: number; pagination?: { cursor?: string } };
const BOT_USER_ID = process.env.OPENDEVBOT_ID || process.env.OPEN_DEV_BOT_ID || '659523613';
const MAX_RETRY_DELAY_MS = 30_000;

function asString(value: unknown): string {
	return value === null || value === undefined ? '' : String(value);
}

function mapUser(row: TwitchRecord): TwitchUser {
	return {
		id: asString(row['id']),
		name: asString(row['login']),
		displayName: asString(row['display_name']),
		profilePictureUrl: asString(row['profile_image_url']),
		createdAt: asString(row['created_at']),
		creationDate: asString(row['created_at']),
		broadcasterType: asString(row['broadcaster_type']),
		description: asString(row['description']),
	};
}

function mapGame(row: TwitchRecord): TwitchGame {
	return { id: asString(row['id']), name: asString(row['name']), boxArtUrl: asString(row['box_art_url']) };
}

function mapStream(row: TwitchRecord): TwitchStream {
	return {
		id: asString(row['id']),
		userId: asString(row['user_id']),
		userName: asString(row['user_login']),
		userDisplayName: asString(row['user_name']),
		title: asString(row['title']),
		gameId: asString(row['game_id']),
		gameName: asString(row['game_name']),
		viewerCount: Number(row['viewer_count'] ?? 0),
		startDate: asString(row['started_at']),
	};
}

/**
 * Typed application-facing wrapper around Twitch Helix endpoints. It owns
 * request authentication, query serialization, bounded GET retries, and
 * conversion from Helix records to the app's Twitch types.
 */
export class TwitchApiClient {
	private constructor(private readonly auth: TwitchTokenManager) {}

	static async create(): Promise<TwitchApiClient> {
		return new TwitchApiClient(await getAuthProvider());
	}

	/** Send an authenticated Helix request and surface Twitch/API failures. */
	private async request<T>(endpoint: string, options: RequestOptions = {}): Promise<T> {
		const clientId = process.env.TWITCH_CLIENT_ID;
		if (!clientId) throw new Error('TWITCH_CLIENT_ID is not configured');
		const accessToken = await this.auth.getAccessToken(options.authUserId, options.requireAuthUser);
		const url = new URL(`https://api.twitch.tv/helix${endpoint}`);
		for (const [key, value] of Object.entries(options.query ?? {})) {
			if (Array.isArray(value)) {
				for (const entry of value) url.searchParams.append(key, entry);
			} else if (value !== undefined) {
				url.searchParams.set(key, String(value));
			}
		}
		const method = options.method ?? 'GET';
		for (let attempt = 0; ; attempt++) {
			const response = await fetch(url, {
				method,
				headers: {
					'Client-Id': clientId,
					Authorization: `Bearer ${accessToken}`,
					...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
				},
				...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
			});
			const text = await response.text();
			if (method === 'GET' && attempt < 2 && [429, 500, 502, 503, 504].includes(response.status)) {
				const retryAfter = Number(response.headers.get('retry-after'));
				const resetAt = Number(response.headers.get('ratelimit-reset'));
				const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
					? retryAfter * 1000
					: resetAt > 0 ? Math.max(0, resetAt * 1000 - Date.now()) : 1000 * (attempt + 1);
				if (waitMs <= MAX_RETRY_DELAY_MS) {
					await new Promise(resolve => setTimeout(resolve, waitMs));
					continue;
				}
			}
			let payload: TwitchRecord = {};
			if (text) {
				try {
					payload = JSON.parse(text) as TwitchRecord;
				} catch (error) {
					throw new Error(`Twitch Helix returned invalid JSON (${response.status}): ${String(error)}`);
				}
			}
			if (!response.ok) {
				const message = Array.isArray(payload['message']) ? payload['message'].join(', ') : asString(payload['message']);
				throw new Error(`Twitch Helix ${method} ${endpoint} failed (${response.status}): ${message || response.statusText}`);
			}
			return payload as T;
		}
	}

	async getChatterRoleIds(role: 'subscriber' | 'vip' | 'moderator', broadcasterId: string, ids: string[]) {
		if (!ids.length) return [];
		if (ids.length > 100) throw new RangeError('Role lookup supports up to 100 chatters');
		const endpoint = { subscriber: '/subscriptions', vip: '/channels/vips', moderator: '/moderation/moderators' }[role];
		const result = await this.request<TwitchResponse<TwitchRecord>>(endpoint, {
			authUserId: broadcasterId, requireAuthUser: true,
			query: { broadcaster_id: broadcasterId, user_id: ids, first: 100 },
		});
		return (result.data ?? []).map(row => asString(row['user_id']));
	}

	private async paginated<T>(
		endpoint: string,
		query: Record<string, string | number | undefined>,
		authUserId?: string,
		requireAuthUser?: boolean,
	): Promise<TwitchPaginatedResponse<T>> {
		const result = await this.request<TwitchResponse<T>>(endpoint, { query, authUserId, requireAuthUser });
		return {
			data: result.data ?? [],
			total: result.total,
			pagination: result.pagination,
		};
	}

	readonly users = {
		getUserById: async (id: string): Promise<TwitchUser | null> => {
			const response = await this.request<TwitchResponse<TwitchRecord>>('/users', { query: { id }, authUserId: id });
			return response.data?.[0] ? mapUser(response.data[0]) : null;
		},
		getUserByName: async (name: string): Promise<TwitchUser | null> => {
			const response = await this.request<TwitchResponse<TwitchRecord>>('/users', { query: { login: name.toLowerCase() } });
			return response.data?.[0] ? mapUser(response.data[0]) : null;
		},
		getUsersByIds: async (ids: string[]): Promise<TwitchUser[]> => {
			if (!ids.length) return [];
			const response = await this.request<TwitchResponse<TwitchRecord>>('/users', { query: { id: ids } });
			return (response.data ?? []).map(mapUser);
		},
	};

	readonly games = {
		getGameByName: async (name: string): Promise<TwitchGame | null> => {
			const response = await this.request<TwitchResponse<TwitchRecord>>('/games', { query: { name } });
			return response.data?.[0] ? mapGame(response.data[0]) : null;
		},
	};

	readonly streams = {
		getStreamByUserId: async (userId: string): Promise<TwitchStream | null> => {
			const response = await this.request<TwitchResponse<TwitchRecord>>('/streams', { query: { user_id: userId }, authUserId: userId });
			return response.data?.[0] ? mapStream(response.data[0]) : null;
		},
		createStreamMarker: async (userId: string, description?: string): Promise<TwitchStreamMarker> => {
			const response = await this.request<TwitchResponse<TwitchRecord>>('/streams/markers', {
				method: 'POST',
				query: { user_id: userId },
				body: description ? { description } : {},
				authUserId: userId,
			});
			const marker = response.data?.[0];
			if (!marker) throw new Error('Twitch did not return a stream marker');
			return {
				id: asString(marker['id']),
				url: asString(marker['url']),
				createdAt: asString(marker['created_at']),
				positionInSeconds: Number(marker['position_seconds'] ?? 0),
			};
		},
	};

	readonly channels = {
		getChannelInfoById: async (id: string): Promise<TwitchChannel | null> => {
			const response = await this.request<TwitchResponse<TwitchRecord>>('/channels', { query: { broadcaster_id: id }, authUserId: id });
			const row = response.data?.[0];
			if (!row) return null;
			const broadcasterId = asString(row['broadcaster_id']);
			return {
				id: broadcasterId,
				name: asString(row['broadcaster_login']) || asString(row['broadcaster_name']),
				displayName: asString(row['broadcaster_name']),
				delay: Number(row['delay'] ?? 0),
				gameId: asString(row['game_id']),
				gameName: asString(row['game_name']),
				language: asString(row['broadcaster_language']),
				tags: Array.isArray(row['tags']) ? row['tags'].map(asString) : [],
				title: asString(row['title']),
				getBroadcaster: async () => {
					const user = await this.users.getUserById(broadcasterId);
					if (!user) throw new Error(`Twitch broadcaster ${broadcasterId} was not found`);
					return user;
				},
				getGame: async () => {
					if (!asString(row['game_id'])) return null;
					const game = await this.request<TwitchResponse<TwitchRecord>>('/games', {
						query: { id: asString(row['game_id']) },
					});
					return game.data?.[0] ? mapGame(game.data[0]) : null;
				},
			};
		},
		getChannelEditors: async (broadcasterId: string): Promise<TwitchChannelEditor[]> => {
			const response = await this.request<TwitchResponse<TwitchRecord>>('/channels/editors', {
				query: { broadcaster_id: broadcasterId },
				authUserId: broadcasterId,
			});
			return (response.data ?? []).map(row => ({
				userId: asString(row['user_id']),
				userName: asString(row['user_name']),
				displayName: asString(row['user_name']),
			}));
		},
		getChannelFollowers: async (broadcasterId: string, userId?: string): Promise<TwitchPaginatedResponse<TwitchFollow>> => {
			const response = await this.paginated<TwitchRecord>('/channels/followers', { broadcaster_id: broadcasterId, user_id: userId, first: 100 }, broadcasterId);
			return {
				...response,
				data: response.data.map(row => ({
					userId: asString(row['user_id']),
					userName: asString(row['user_login']),
					displayName: asString(row['user_name']),
					followDate: new Date(asString(row['followed_at'])),
				})),
			};
		},
		getVips: async (broadcasterId: string, options: { limit?: number; after?: string } = {}): Promise<TwitchPaginatedResponse<TwitchRecord>> =>
			this.paginated('/channels/vips', { broadcaster_id: broadcasterId, first: options.limit ?? 20, after: options.after }, broadcasterId),
		addVip: async (broadcasterId: string, userId: string): Promise<void> => {
			await this.request('/channels/vips', { method: 'POST', query: { broadcaster_id: broadcasterId, user_id: userId }, authUserId: broadcasterId });
		},
		removeVip: async (broadcasterId: string, userId: string): Promise<void> => {
			await this.request('/channels/vips', { method: 'DELETE', query: { broadcaster_id: broadcasterId, user_id: userId }, authUserId: broadcasterId });
		},
		updateChannelInfo: async (broadcasterId: string, update: { title?: string; gameId?: string; language?: string }): Promise<void> => {
			const body: TwitchRecord = {};
			if (update.title !== undefined) body['title'] = update.title;
			if (update.gameId !== undefined) body['game_id'] = update.gameId;
			if (update.language !== undefined) body['broadcaster_language'] = update.language;
			await this.request('/channels', { method: 'PATCH', query: { broadcaster_id: broadcasterId }, body, authUserId: broadcasterId });
		},
	};

	readonly moderation = {
		getModerators: async (broadcasterId: string, options: { userId?: string } = {}): Promise<TwitchPaginatedResponse<TwitchModerator>> => {
			const response = await this.paginated<TwitchRecord>('/moderation/moderators', {
				broadcaster_id: broadcasterId,
				user_id: options.userId,
				first: 100,
			}, broadcasterId, true);
			return {
				...response,
				data: response.data.map(row => ({
					userId: asString(row['user_id']),
					userName: asString(row['user_login']),
					displayName: asString(row['user_name']),
				})),
			};
		},
		checkUserMod: async (broadcasterId: string, userId: string): Promise<boolean> => {
			const response = await this.request<TwitchResponse<TwitchRecord>>('/moderation/moderators', {
				query: {
					broadcaster_id: broadcasterId,
					user_id: userId,
				},
				authUserId: broadcasterId,
				requireAuthUser: true,
			});
			return Boolean(response.data?.some(row => asString(row['user_id']) === userId));
		},
		addModerator: async (broadcasterId: string, userId: string): Promise<void> => {
			await this.request('/moderation/moderators', { method: 'POST', query: { broadcaster_id: broadcasterId, user_id: userId }, authUserId: broadcasterId });
		},
		removeModerator: async (broadcasterId: string, userId: string): Promise<void> => {
			await this.request('/moderation/moderators', { method: 'DELETE', query: { broadcaster_id: broadcasterId, user_id: userId }, authUserId: broadcasterId });
		},
		banUser: async (broadcasterId: string, input: { user: string; reason?: string; duration?: number }): Promise<void> => {
			await this.request('/moderation/bans', {
				method: 'POST',
				query: { broadcaster_id: broadcasterId, moderator_id: BOT_USER_ID },
				body: { data: { user_id: input.user, reason: input.reason, duration: input.duration } },
				authUserId: BOT_USER_ID,
			});
		},
		deleteChatMessages: async (broadcasterId: string, messageId: string): Promise<void> => {
			await this.request('/moderation/chat', {
				method: 'DELETE',
				query: {
					broadcaster_id: broadcasterId,
					moderator_id: BOT_USER_ID,
					message_id: messageId,
				},
				authUserId: BOT_USER_ID,
			});
		},
	};

	readonly clips = {
		createClip: async (options: { channel: string; createAfterDelay?: boolean }): Promise<string> => {
			const response = await this.request<TwitchResponse<TwitchClip>>('/clips', {
				method: 'POST',
				query: { broadcaster_id: options.channel, has_delay: options.createAfterDelay },
				authUserId: options.channel,
			});
			const clip = response.data?.[0];
			if (!clip?.id) throw new Error('Twitch did not return a clip ID');
			return clip.id;
		},
	};

	readonly chat = {
		getChatters: async (broadcasterId: string, options: { after?: string; limit?: number } = {}): Promise<TwitchPaginatedResponse<{ userId: string; userName: string }>> => {
			const response = await this.request<TwitchResponse<TwitchRecord>>('/chat/chatters', {
				query: {
					broadcaster_id: broadcasterId,
					moderator_id: BOT_USER_ID,
					first: options.limit ?? 100,
					after: options.after,
				},
				authUserId: BOT_USER_ID,
			});
			return {
				data: (response.data ?? []).map(row => ({ userId: asString(row['user_id']), userName: asString(row['user_login']) })),
				total: response.total,
				pagination: response.pagination,
			};
		},
		sendAnnouncement: async (broadcasterId: string, input: { message: string; color?: string }): Promise<void> => {
			await this.request('/chat/announcements', {
				method: 'POST',
				query: {
					broadcaster_id: broadcasterId,
					moderator_id: BOT_USER_ID,
				},
				body: { message: input.message, color: input.color },
				authUserId: BOT_USER_ID,
			});
		},
		shoutoutUser: async (fromBroadcasterId: string, toBroadcasterId: string): Promise<void> => {
			await this.request('/chat/shoutouts', {
				method: 'POST',
				query: {
					from_broadcaster_id: fromBroadcasterId,
					to_broadcaster_id: toBroadcasterId,
					moderator_id: BOT_USER_ID,
				},
				authUserId: BOT_USER_ID,
			});
		},
	};

	readonly whispers = {
		sendWhisper: async (fromUserId: string, toUserId: string, message: string): Promise<void> => {
			await this.request('/whispers', {
				method: 'POST',
				query: { from_user_id: fromUserId, to_user_id: toUserId },
				body: { message },
				authUserId: fromUserId,
			});
		},
	};

	async listEventSubSubscriptions(userId: string): Promise<{ data: TwitchEventSubSubscription[]; totalCost: number; total: number }> {
		const rows: TwitchRecord[] = [];
		let cursor: string | undefined;
		let totalCost = 0;
		let total = 0;
		const seenCursors = new Set<string>();
		do {
			const response = await this.request<TwitchRecord>('/eventsub/subscriptions', {
				query: { user_id: userId, first: 100, after: cursor },
				authUserId: userId,
				requireAuthUser: true,
			});
			if (Array.isArray(response['data'])) rows.push(...response['data'] as TwitchRecord[]);
			totalCost = Number(response['total_cost'] ?? totalCost);
			total = Number(response['total'] ?? total);
			const nextCursor = (response['pagination'] as Record<string, unknown> | undefined)?.['cursor'];
			cursor = typeof nextCursor === 'string' && nextCursor ? nextCursor : undefined;
			if (cursor && seenCursors.has(cursor)) throw new Error('Twitch EventSub pagination cursor repeated');
			if (cursor) seenCursors.add(cursor);
		} while (cursor);
		return {
			data: rows.map(row => ({
				id: asString(row['id']),
				type: asString(row['type']),
				version: asString(row['version']),
				status: asString(row['status']),
				condition: (row['condition'] ?? {}) as Record<string, string>,
				transport: (row['transport'] ?? {}) as Record<string, string>,
				cost: Number(row['cost'] ?? 0),
			})),
			totalCost,
			total: total || rows.length,
		};
	}

	async deleteEventSubSubscription(subscriptionId: string, authUserId: string): Promise<void> {
		await this.request('/eventsub/subscriptions', {
			method: 'DELETE',
			query: { id: subscriptionId },
			authUserId,
			requireAuthUser: true,
		});
	}

	async createEventSubSubscription(subscription: {
		type: string;
		version: string;
		condition: Record<string, string>;
		sessionId: string;
		authUserId: string;
	}): Promise<TwitchEventSubSubscription> {
		const response = await this.request<TwitchRecord>('/eventsub/subscriptions', {
			method: 'POST',
			body: {
				type: subscription.type,
				version: subscription.version,
				condition: subscription.condition,
				transport: { method: 'websocket', session_id: subscription.sessionId },
			},
			authUserId: subscription.authUserId,
			requireAuthUser: true,
		});
		const row = Array.isArray(response['data']) ? response['data'][0] as TwitchRecord | undefined : undefined;
		if (!row) throw new Error(`Twitch did not return the ${subscription.type} EventSub subscription`);
		return {
			id: asString(row['id']),
			type: asString(row['type']),
			version: asString(row['version']),
			status: asString(row['status']),
			condition: (row['condition'] ?? {}) as Record<string, string>,
			transport: (row['transport'] ?? {}) as Record<string, string>,
			cost: Number(row['cost'] ?? 0),
		};
	}
}
