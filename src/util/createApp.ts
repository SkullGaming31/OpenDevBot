import { botId } from './broadcaster';
import { exceedsChatLimit } from '../twitch/chatLimits';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { TokenModel } from '../database/models/tokenModel';
import { limiter, sleep } from './util';
import logger from './logger';
import { metricsHandler, healthHandler, readyHandler, getDbHealth } from '../monitoring/metrics';
import crypto from 'crypto';
import { isIntegrationEnabled } from './integrationFlags';
import { createEconomyAccountNameResolver } from '../services/economyAccountNames';
import { viewers, viewerDetail, adjustViewer, ViewerError } from '../services/viewers';

// Captured once when this module first loads (i.e. once per process
// lifetime), not per createApp() call — that's what "uptime"/"last restart"
// should be measured against.
const BOOT_TIME = new Date();

// Mirror of retry cap used by retry manager so the admin UI can show a
// human-friendly capped attempt count without changing DB state.
const EVENTSUB_MAX_ATTEMPTS = 6;

/**
 * Creates an Express.js app that handles the OAuth2 flow for getting an access token from Twitch.
 *
 * The app has two endpoints:
 * - `/api/v1/twitch`: Redirects to the Twitch authorization URL with the correct scopes and redirect URI.
 * - `/api/v1/auth/twitch/callback`: Handles the OAuth2 callback from Twitch and exchanges the authorization code for an access token and refresh token.
 *   It then uses the access token to get the user ID and saves the access token, refresh token, and user ID to the database.
 *
 * @returns {express.Application} The Express.js app.
 */
export default function createApp(options: { publicDir?: string; localAdminToken?: string } = {}): express.Application {
	const app = express();
	const pendingTwitchOAuthStates = new Map<string, { type: 'user' | 'bot'; expiresAt: number }>();
	const publicDir = options.publicDir || path.join(process.cwd(), 'public');
	const resolveEconomyAccountNames = createEconomyAccountNameResolver();

	const clientId = process.env.TWITCH_CLIENT_ID as string;
	const clientSecret = process.env.TWITCH_CLIENT_SECRET as string;
	const redirectUri = process.env.TWITCH_REDIRECT_URL as string;

	app.use('/api/v1/admin/control-room', express.json({ limit: '1mb' }));
	app.use(express.json());
	app.use(limiter);

	// Serve static admin assets (JS/CSS) from the `public/assets` folder
	app.use('/assets', express.static(path.join(publicDir, 'assets')));

	// Normalize username inputs from req.body or req.query which may be
	// `string | string[] | undefined` depending on how Express parses the
	// incoming request. Return a trimmed single string or `undefined`.
	function normalizeUsername(input: unknown): string | undefined {
		if (input === undefined || input === null) return undefined;
		let val: unknown = input;
		if (Array.isArray(val)) {
			val = val.length > 0 ? val[0] : undefined;
		}
		if (typeof val !== 'string') return undefined;
		const s = val.trim();
		if (s.length === 0) return undefined;
		// Basic sanitization: disallow suspicious control characters and limit length
		if (s.length > 100) return undefined;
		return s;
	}

	async function findTwitchAccountForChannel(channel: string) {
		const login = channel.trim().replace(/^#/, '').toLowerCase();
		const tokens = await TokenModel.find({}).lean();
		return tokens.find((token) => String(token.login ?? '').toLowerCase() === login);
	}

	// A minimal chat client interface used to avoid `any` casts when calling
	// chat client methods that may or may not be present depending on the
	// chat client implementation/version.
	type ChatClientLike = { part?: (ch: string) => Promise<void>; quit?: (ch: string) => Promise<void> };

	// Simple admin auth middleware. Set `ADMIN_API_TOKEN` in env and supply it
	// in the `x-admin-token` header for protected endpoints.
	function parseCookie(header: string | undefined, name: string): string | undefined {
		if (!header) return undefined;
		const parts = header.split(';').map(p => p.trim());
		for (const p of parts) {
			const [k, ...rest] = p.split('=');
			if (k === name) return decodeURIComponent(rest.join('='));
		}
		return undefined;
	}

	function getProvidedAdminToken(req: express.Request): string | undefined {
		const header = req.header('x-admin-token') || undefined;
		if (header) return header;
		const cookieHeader = req.headers?.cookie as string | undefined;
		const cookieToken = parseCookie(cookieHeader, 'admin_token');
		if (cookieToken) return cookieToken;
		return undefined;
	}

	function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
		const token = process.env.ADMIN_API_TOKEN || options.localAdminToken;
		if (!token) {
			logger.warn('Admin API token not configured; rejecting admin request');
			return res.status(503).json({ error: 'Admin API token is not configured' });
		}
		const provided = getProvidedAdminToken(req);
		if (!provided) return res.status(401).json({ error: 'Unauthorized' });
		try {
			const p = Buffer.from(String(provided), 'utf8');
			const e = Buffer.from(String(token), 'utf8');
			if (p.length !== e.length || !crypto.timingSafeEqual(p, e)) return res.status(401).json({ error: 'Unauthorized' });
		} catch (_e) {
			return res.status(401).json({ error: 'Unauthorized' });
		}
		next();
	}

	app.get('/api/v1/admin/control-room', requireAdmin, async (_req, res) => {
		try {
			const builtins = await (await import('../chat')).ensureCommandCatalog();
			const room = await import('../services/controlRoom');
			res.json({ ...room.readSettings(), builtins, templates: room.gameTemplates, usage: room.usage(), defaults: room.defaults() });
		} catch (error) {
			logger.error('Cannot load Control Room', error);
			res.status(500).json({ error: 'Cannot load Control Room settings.' });
		}
	});
	app.put('/api/v1/admin/control-room', requireAdmin, async (req, res) => {
		try {
			await (await import('../chat')).ensureCommandCatalog();
			const room = await import('../services/controlRoom');
			if (req.body?.revision !== room.readSettings().revision) {
				return res.status(409).json({ error: 'Settings changed. Reload before saving.' });
			}
			return res.json(room.saveSettings(req.body.config, req.body.revision));
		} catch (error) {
			if (error instanceof RangeError) return res.status(400).json({ error: error.message });
			if (error instanceof TypeError) return res.status(400).json({ error: 'Malformed settings.' });
			logger.error('Cannot save Control Room', error);
			return res.status(500).json({ error: 'Unable to save settings.' });
		}
	});

	// Admin endpoints: list / join / part channels dynamically
	app.get('/api/v1/chat/channels', requireAdmin, async (_req, res) => {
		try {
			const { joinedChannels } = await import('../chat');
			// A saved token does not mean the chat client joined the channel.
			return res.json({ channels: Array.from(joinedChannels ?? []) });
		} catch (e) {
			logger.error('Failed to list joined channels', e as Error);
			return res.status(500).json({ error: 'failed' });
		}
	});

	app.get('/api/v1/admin/twitch/accounts', requireAdmin, async (_req, res) => {
		try {
			const botUserId = botId();
			const tokens = await TokenModel.find({}).sort({ obtainmentTimestamp: -1 }).lean();
			const accounts = tokens
				.filter((token): token is typeof token & { user_id: string } =>
					!!token && typeof token.user_id === 'string' && token.user_id.trim().length > 0
				)
				.map(token => ({ userId: token.user_id, username: token.login }))
				.filter(account => typeof account.username === 'string' && account.username.length > 0);

			const broadcasters = accounts.filter(account => account.userId !== botUserId);
			return res.json({
				...(broadcasters.length > 1 ? { conflicts: broadcasters } : {}),
				bot: accounts.find(account => account.userId === botUserId) || null,
				streamer: broadcasters.length === 1 ? broadcasters[0] : null,
			});
		} catch (error) {
			logger.error('Failed to load Twitch signup accounts', error as Error);
			return res.status(500).json({ error: 'failed to load Twitch signup accounts' });
		}
	});

	async function refreshServicesAfterTokenChange(userId: string): Promise<void> {
		const botUserId = botId();
		const reloads: Promise<unknown>[] = [];
		if (isIntegrationEnabled('ENABLE_CHAT')) {
			reloads.push(import('../chat').then(chat =>
				userId === botUserId ? chat.stopChat() : chat.restartChat()
			));
		}
		if (isIntegrationEnabled('ENABLE_EVENTSUB')) {
			reloads.push(import('../EventSubEvents').then(eventSub => eventSub.recreateEventSubs()));
		}

		const results = await Promise.allSettled(reloads);
		if (results.some(result => result.status === 'rejected')) {
			logger.error('One or more Twitch services failed to reload after an account token change');
			throw new Error('Account credentials were removed, but one or more services could not be refreshed');
		}
	}

	async function removeTwitchAccount(req: express.Request, res: express.Response, revoke: boolean) {
		const userId = String(req.params.userId || '');
		if (!/^\d{1,20}$/.test(userId)) return res.status(400).json({ error: 'invalid Twitch user ID' });

		try {
			const token = await TokenModel.findOne({ user_id: userId }).lean();
			if (!token) return res.status(404).json({ error: 'Twitch account not found' });

			if (revoke) {
				if (!clientId) return res.status(500).json({ error: 'TWITCH_CLIENT_ID is not configured' });
				const credentials = [...new Set([token.access_token, token.refresh_token]
					.filter((value): value is string => typeof value === 'string' && value.length > 0))];
				if (credentials.length === 0) {
					return res.status(400).json({ error: 'No Twitch credentials are available to revoke; local token was kept' });
				}

				for (const credential of credentials) {
					const body = new URLSearchParams({ client_id: clientId, token: credential });
					try {
						const response = await fetch('https://id.twitch.tv/oauth2/revoke', {
							method: 'POST',
							headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
							body,
						});
						if (!response.ok) throw new Error(`Twitch OAuth revoke failed (${response.status})`);
					} catch (error) {
						logger.warn('Twitch token revocation failed for user', userId, error);
						return res.status(502).json({ error: 'Twitch did not revoke all credentials; the local token was kept' });
					}
				}
			}

			const removed = await TokenModel.findOneAndDelete({ user_id: userId }).exec();
			if (!removed) return res.status(404).json({ error: 'Twitch account not found' });
			await (await import('../auth/authProvider')).reloadUserToken(userId);

			try {
				if (userId !== botId()) {
					const { broadcasterInfo, moderatorIDs, initializeConstants } = await import('./constants');
					broadcasterInfo.length = moderatorIDs.length = 0;
					if (isIntegrationEnabled('ENABLE_CHAT') && !isIntegrationEnabled('ENABLE_EVENTSUB')) await initializeConstants();
				}
				await refreshServicesAfterTokenChange(userId);
			} catch (error) {
				logger.error('Twitch account was removed but runtime services did not fully refresh', error);
				return res.status(500).json({
					error: 'Account credentials were removed, but one or more services could not be refreshed',
					removed: true,
				});
			}

			return res.json({ ok: true, userId, username: token.login });
		} catch (error) {
			logger.error('Failed to remove Twitch account token for user', userId, error);
			return res.status(500).json({ error: 'failed to remove Twitch account token' });
		}
	}

	app.delete('/api/v1/admin/twitch/accounts/:userId', requireAdmin, async (req, res) => {
		return removeTwitchAccount(req, res, false);
	});

	app.post('/api/v1/admin/twitch/accounts/:userId/revoke', requireAdmin, async (req, res) => {
		return removeTwitchAccount(req, res, true);
	});

	// Admin: bot status for the dashboard's status panel (pid, uptime, connectivity)
	app.get('/api/v1/admin/status', requireAdmin, async (_req, res) => {
		try {
			let chatConnected = false;
			try {
				const { getExistingChatClient } = await import('../chat');
				chatConnected = !!getExistingChatClient()?.isConnected;
			} catch {
				logger.debug('Chat client not initialized for admin status');
			}

			return res.json({
				pid: process.pid,
				startedAt: BOOT_TIME.toISOString(),
				uptimeSeconds: Math.floor(process.uptime()),
				dbConnected: await getDbHealth(),
				chatConnected
			});
		} catch (e) {
			logger.error('Admin status failed', e as Error);
			return res.status(500).json({ error: 'failed to get status' });
		}
	});

	// Admin: list webhook queue items (pending/failed)
	app.get('/api/v1/admin/webhooks', requireAdmin, async (req, res) => {
		try {
			const WebhookQueueModel = (await import('../database/models/webhookQueue')).default;
			// Validate and sanitize query params coming from the client to avoid
			// building queries directly from user-controlled input.
			const allowedStatuses = new Set(['pending', 'processing', 'sent', 'failed']);
			const statusRaw = req.query.status as string | undefined;
			const status = statusRaw && typeof statusRaw === 'string' && allowedStatuses.has(statusRaw) ? statusRaw : 'pending';
			const page = Math.max(1, Number.isFinite(Number(req.query.page)) ? Math.max(1, parseInt(String(req.query.page), 10) || 1) : 1);
			let limit = Number.isFinite(Number(req.query.limit)) ? parseInt(String(req.query.limit), 10) || 50 : 50;
			if (limit < 1) limit = 1;
			if (limit > 200) limit = 200;
			const filter: Record<string, unknown> = {};
			// Only include status in the filter when it is one of the allowed values
			if (allowedStatuses.has(status)) filter.status = status;
			const total = await WebhookQueueModel.countDocuments(filter);
			const items = await WebhookQueueModel.find(filter, { token: 0, __v: 0 }).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean();
			return res.json({ total, page, limit, items });
		} catch (e) {
			logger.error('Failed to list webhook queue items', e as Error);
			return res.status(500).json({ error: 'failed' });
		}
	});

	// Admin: requeue webhook items by id (set status back to 'pending')
	app.post('/api/v1/admin/webhooks/requeue', requireAdmin, async (req, res) => {
		try {
			const WebhookQueueModel = (await import('../database/models/webhookQueue')).default;
			const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids : req.body?.id ? [req.body.id] : (req.query.id ? [req.query.id as string] : []);
			if (ids.length === 0) return res.status(400).json({ error: 'id or ids required' });
			const validIds = ids.filter(i => typeof i === 'string' && i.trim().length > 0);
			if (validIds.length === 0) return res.status(400).json({ error: 'no valid ids provided' });
			const result = await WebhookQueueModel.updateMany({ _id: { $in: validIds } }, { $set: { status: 'pending', updatedAt: new Date() }, $unset: { lastError: '' } });
			if (result.matchedCount) await (await import('../Discord/webhookQueue')).initializeWebhookQueue();
			return res.json({ ok: true, matched: result.matchedCount, modified: result.modifiedCount });
		} catch (e) {
			logger.error('Failed to requeue webhook items', e as Error);
			return res.status(500).json({ error: 'failed' });
		}
	});

	// Admin: delete webhook items by id (single or multiple)
	app.delete('/api/v1/admin/webhooks', requireAdmin, async (req, res) => {
		try {
			const WebhookQueueModel = (await import('../database/models/webhookQueue')).default;
			const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids : req.body?.id ? [req.body.id] : (req.query.id ? [req.query.id as string] : []);
			if (ids.length === 0) return res.status(400).json({ error: 'id or ids required' });
			const validIds = ids.filter(i => typeof i === 'string' && i.trim().length > 0);
			if (validIds.length === 0) return res.status(400).json({ error: 'no valid ids provided' });
			const result = await WebhookQueueModel.deleteMany({ _id: { $in: validIds } });
			return res.json({ ok: true, deleted: result.deletedCount ?? 0 });
		} catch (e) {
			logger.error('Failed to delete webhook items', e as Error);
			return res.status(500).json({ error: 'failed' });
		}
	});

	app.post('/api/v1/admin/webhooks/test-queue', requireAdmin, async (_req, res) => {
		const isDevelopment = process.env.ENVIRONMENT === 'dev' || process.env.ENVIRONMENT === 'debug';
		if (!isDevelopment || process.env.DISCORD_WEBHOOK_DRY_RUN !== 'true') {
			return res.status(403).json({ error: 'Webhook queue samples require dev/debug dry-run mode' });
		}

		try {
			const { enqueueWebhook } = await import('../Discord/webhookQueue');
			const sampleEvents = [
				'Follow notification',
				'Subscription notification',
				'Gift subscription notification',
				'Cheer notification',
				'Raid notification',
				'Stream online notification',
			];

			await Promise.all(sampleEvents.map((event) => enqueueWebhook('dry-run', '', {
				embeds: [{
					title: `[DRY RUN] ${event}`,
					description: 'Queued in SQLite for testing. This item was not sent to Discord.',
				}],
			})));

			return res.status(202).json({ ok: true, queued: sampleEvents.length, dryRun: true });
		} catch (error) {
			logger.error('Failed to create webhook queue dry-run samples', error as Error);
			return res.status(500).json({ error: 'failed to create queue samples' });
		}
	});

	app.post('/api/v1/chat/join', requireAdmin, async (req, res) => {
		const raw = req.body?.username ?? req.query.username;
		const username = normalizeUsername(raw);
		if (!username) return res.status(400).json({ error: 'username required' });
		if (!isIntegrationEnabled('ENABLE_CHAT')) return res.status(409).json({ error: 'chat is disabled' });
		try {
			const { joinChannel } = await import('../chat');
			await joinChannel(username);
			let eventSubError: string | undefined;
			if (isIntegrationEnabled('ENABLE_EVENTSUB')) {
				try {
					const account = await findTwitchAccountForChannel(username);
					if (account) {
						const { resumeEventSubsForAuthUser } = await import('../EventSubEvents');
						await resumeEventSubsForAuthUser(String(account.user_id));
					}
				} catch (error) {
					eventSubError = error instanceof Error ? error.message : String(error);
					logger.error(`Failed to resume EventSub subscriptions for ${username}`, error as Error);
				}
			}
			return res.json({ ok: true, joined: username, ...(eventSubError ? { eventSubError } : {}) });
		} catch (e) {
			if (e instanceof RangeError) return res.status(409).json({ error: e.message });
			logger.error('Admin join failed', e as Error);
			return res.status(500).json({ error: 'failed to join' });
		}
	});

	// Simple admin UI for webhook queue management. Requires `x-admin-token` header
	// or the token provided via the UI (stored in localStorage). This serves the
	// static HTML file from the repository `public` folder.
	app.get('/admin/webhooks', requireAdmin, (_req: express.Request, res: express.Response) => {
		try {
			return res.sendFile('webhooks.html', { root: path.join(publicDir, 'admin') });
		} catch (e) {
			logger.error('Failed to serve admin webhooks UI', e as Error);
			return res.status(500).send('failed to load admin UI');
		}
	});

	// Admin: list EventSub subscriptions and retry status
	app.get('/api/v1/admin/eventsubs', requireAdmin, async (req, res) => {
		try {
			const { SubscriptionModel } = await import('../database/models/eventSubscriptions');
			const { RetryModel } = await import('../EventSub/retryModel');
			// Fetch subscriptions and retry records
			const subs = await SubscriptionModel.find({}).lean();
			const retries = await RetryModel.find({}).lean();
			// Build a map for quick lookup
			type RetryRecord = { attempts?: number; status?: string; lastError?: string | null; nextRetryAt?: Date | null };
			const retryMap = new Map<string, RetryRecord | null>();
			for (const r of retries) retryMap.set(`${r.subscriptionId}:${r.authUserId}`, r);
			// Collect unique keys from both sets
			const keys = new Map<string, { subscriptionId: string; authUserId: string; type?: string }>();
			for (const s of subs) {
				keys.set(`${s.subscriptionId}:${s.authUserId}`, {
					subscriptionId: s.subscriptionId,
					authUserId: s.authUserId,
					type: s.type,
				});
			}
			for (const r of retries) {
				const key = `${r.subscriptionId}:${r.authUserId}`;
				if (!keys.has(key) && r.status !== 'succeeded') {
					keys.set(key, { subscriptionId: r.subscriptionId, authUserId: r.authUserId });
				}
			}
			const items: Array<Record<string, unknown>> = [];
			for (const [k, v] of keys) {
				const present = subs.some(s => s.subscriptionId === v.subscriptionId && s.authUserId === v.authUserId);
				const retry = retryMap.get(k) || null;
				const r = retry as RetryRecord | null;
				const rawAttempts = r && typeof r.attempts === 'number' ? r.attempts : 0;
				const attempts = Math.min(rawAttempts, EVENTSUB_MAX_ATTEMPTS);
				items.push({ subscriptionId: v.subscriptionId, authUserId: v.authUserId, type: v.type ?? null, present, retryStatus: r ? r.status : 'none', attempts, rawAttempts, lastError: r ? r.lastError : null, nextRetryAt: r ? r.nextRetryAt : null });
			}
			return res.json({ total: items.length, items });
		} catch (e) {
			logger.error('Failed to list EventSub subscriptions', e as Error);
			return res.status(500).json({ error: 'failed' });
		}
	});

	app.post('/api/v1/admin/eventsubs/reset', requireAdmin, async (_req, res) => {
		type ResetFailure = { authUserId: string; subscriptionId?: string; operation?: string; error: string };
		let deleted = 0;
		const errors: ResetFailure[] = [];

		try {
			const { SubscriptionModel } = await import('../database/models/eventSubscriptions');
			const { RetryModel } = await import('../EventSub/retryModel');
			const { getUserApi } = await import('../api/userApiClient');
			const [tokens, subscriptions, retries] = await Promise.all([
				TokenModel.find({}).lean(),
				SubscriptionModel.find({}).lean(),
				RetryModel.find({}).lean(),
			]);
			const authUserIds = new Set<string>();
			for (const token of tokens) if (token.user_id) authUserIds.add(String(token.user_id));
			for (const subscription of subscriptions) if (subscription.authUserId) authUserIds.add(subscription.authUserId);
			for (const retry of retries) if (retry.authUserId) authUserIds.add(retry.authUserId);

			const api = await getUserApi();
			for (const authUserId of authUserIds) {
				try {
					const { data } = await api.listEventSubSubscriptions(authUserId);
					let accountFailed = false;
					for (const subscription of data) {
						try {
							await api.deleteEventSubSubscription(subscription.id, authUserId);
							await SubscriptionModel.findOneAndDelete({
								subscriptionId: subscription.id,
								authUserId,
							});
							await RetryModel.findOneAndDelete({
								subscriptionId: subscription.id,
								authUserId,
							});
							deleted++;
							await sleep(100);
						} catch (error) {
							accountFailed = true;
							const message = error instanceof Error ? error.message : String(error);
							errors.push({ authUserId, subscriptionId: subscription.id, error: message });
							logger.error(`Failed to delete Twitch EventSub subscription ${subscription.id} for user ${authUserId}`, error as Error);
						}
					}
					if (!accountFailed) {
						await SubscriptionModel.deleteMany({ authUserId });
						await RetryModel.deleteMany({ authUserId });
					}
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					errors.push({ authUserId, operation: 'list', error: message });
					logger.error(`Failed to list Twitch EventSub subscriptions for user ${authUserId}`, error as Error);
				}
			}

			let restarted = false;
			if (isIntegrationEnabled('ENABLE_EVENTSUB')) {
				try {
					const { recreateEventSubs } = await import('../EventSubEvents');
					await recreateEventSubs();
					restarted = true;
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					errors.push({ authUserId: '', operation: 'restart', error: message });
					logger.error('Failed to restart EventSub after subscription reset', error as Error);
				}
			}

			return res.status(errors.length ? 207 : 200).json({
				deleted,
				failed: errors.length,
				accounts: authUserIds.size,
				restarted,
				errors,
			});
		} catch (error) {
			logger.error('Failed to reset EventSub subscriptions', error as Error);
			return res.status(500).json({
				error: 'Failed to reset EventSub subscriptions',
				details: error instanceof Error ? error.message : String(error),
				deleted,
				failed: errors.length,
			});
		}
	});

	// Admin: list economy bank accounts (paginated)
	app.get('/api/v1/admin/economy/accounts', requireAdmin, async (req, res) => {
		try {
			const BankAccount = (await import('../database/models/bankAccount')).default;
			const page = Number.isFinite(Number(req.query.page)) ? Math.max(1, parseInt(String(req.query.page), 10) || 1) : 1;
			let limit = Number.isFinite(Number(req.query.limit)) ? parseInt(String(req.query.limit), 10) || 20 : 20;
			if (limit < 1) limit = 1;
			if (limit > 500) limit = 500;
			const total = await BankAccount.countDocuments({}).exec();
			const items = await BankAccount.find({}).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean();
			return res.json({ total, page, limit, items: await resolveEconomyAccountNames(items) });
		} catch (e) {
			logger.error('Failed to list economy accounts', e as Error);
			return res.status(500).json({ error: 'failed' });
		}
	});

	app.get('/api/v1/admin/settings/monitor', requireAdmin, async (_req, res) => {
		try {
			const DashboardSettings = (await import('../database/models/dashboardSettings')).default;
			const settings = await DashboardSettings.findById('dashboard-monitor').lean();
			return res.json({ settings: settings?.monitor ?? null });
		} catch (e) {
			logger.error('Failed to load dashboard monitor settings', e as Error);
			return res.status(500).json({ error: 'failed' });
		}
	});

	app.put('/api/v1/admin/settings/monitor', requireAdmin, async (req, res) => {
		try {
			const { bitsThreshold, totalMax, perEventMax, perEventVisible } = req.body || {};
			const validLimit = (value: unknown) => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 10000;
			const validNumberMap = (value: unknown): value is Record<string, number> =>
				!!value && typeof value === 'object' && !Array.isArray(value) &&
				Object.entries(value).every(([key, item]) => /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key) && validLimit(item));
			const validVisibilityMap = (value: unknown): value is Record<string, boolean> =>
				!!value && typeof value === 'object' && !Array.isArray(value) &&
				Object.entries(value).every(([key, item]) => /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key) && typeof item === 'boolean');
			if (!validLimit(bitsThreshold) || !validLimit(totalMax) ||
				!validNumberMap(perEventMax) || !validVisibilityMap(perEventVisible)) {
				return res.status(400).json({ error: 'invalid monitor settings' });
			}

			const DashboardSettings = (await import('../database/models/dashboardSettings')).default;
			const settings = { bitsThreshold, totalMax, perEventMax, perEventVisible };
			const document = new DashboardSettings({ _id: 'dashboard-monitor', monitor: settings });
			await document.save();
			return res.json({ settings });
		} catch (e) {
			logger.error('Failed to save dashboard monitor settings', e as Error);
			return res.status(500).json({ error: 'failed' });
		}
	});


	// Admin: manage configurable Twitch chat quick buttons.
	app.get('/api/v1/admin/quick-buttons', requireAdmin, async (_req, res) => {
		try {
			const DashboardSettings = (await import('../database/models/dashboardSettings')).default;
			const settings = await DashboardSettings.findById('quick-buttons').lean();
			const { broadcasterInfo } = await import('./constants');
			return res.json({
				buttons: settings?.quickButtons ?? [],
				revision: settings?.revision ?? 0,
				channel: broadcasterInfo[0]?.name?.trim() || null,
			});
		} catch (e) {
			logger.error('Failed to load quick buttons', e as Error);
			return res.status(500).json({ error: 'failed to load quick buttons' });
		}
	});

	app.put('/api/v1/admin/quick-buttons', requireAdmin, async (req, res) => {
		try {
			const rawButtons = req.body?.buttons;
			if (!Array.isArray(rawButtons) || rawButtons.length > 50) {
				return res.status(400).json({ error: 'buttons must be an array containing no more than 50 items' });
			}

			const ids = new Set<string>();
			const buttons: Array<{ id: string; name: string; message: string }> = [];
			for (const item of rawButtons) {
				const id = typeof item?.id === 'string' ? item.id.trim() : '';
				const name = typeof item?.name === 'string' ? item.name.trim() : '';
				const message = typeof item?.message === 'string' ? item.message.trim() : '';
				if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || ids.has(id)) {
					return res.status(400).json({ error: 'each button must have a unique valid ID' });
				}
				if (!name || name.length > 40 || !message || /[\r\n\0]/.test(message)) {
					return res.status(400).json({ error: 'button names must be 1–40 characters and messages 1–450 UTF-8 bytes on one line' });
				}
				ids.add(id);
				buttons.push({ id, name, message });
			}

			const DashboardSettings = (await import('../database/models/dashboardSettings')).default;
			const { withSqliteTransaction } = await import('../database/sqliteConnection');
			const revision = withSqliteTransaction(() => {
				const current = DashboardSettings.findById('quick-buttons').execSync();
				if (req.body.revision !== (current?.revision ?? 0)) return null;
				// The dashboard replaces the list. Allow unchanged legacy entries
				// so operators can shorten multiple oversized messages one at a time.
				for (const button of buttons) {
					if (!exceedsChatLimit(button.message)) continue;
					const prior = current?.quickButtons?.find(item => item.id === button.id);
					if (prior?.message !== button.message || prior.name !== button.name) return 'oversized';
				}
				const next = (current?.revision ?? 0) + 1;
				if (current) {
					DashboardSettings.findByIdAndUpdate('quick-buttons', { $set: { quickButtons: buttons, revision: next } }).execSync();
				} else {
					DashboardSettings.createSync({ _id: 'quick-buttons', quickButtons: buttons, revision: next });
				}
				return next;
			});
			if (revision === 'oversized') return res.status(400).json({ error: 'Quick Button messages can use up to 450 UTF-8 bytes.' });
			if (revision === null) return res.status(409).json({ conflict: true, error: 'Quick Buttons changed. Refresh before saving.' });
			return res.json({ ok: true, buttons, revision });
		} catch (e) {
			logger.error('Failed to save quick buttons', e as Error);
			return res.status(500).json({ error: 'failed to save quick buttons' });
		}
	});

	app.post('/api/v1/admin/quick-buttons/:buttonId/send', requireAdmin, async (req, res) => {
		if (!isIntegrationEnabled('ENABLE_CHAT')) return res.status(409).json({ error: 'chat is disabled' });
		try {
			const buttonId = String(req.params.buttonId || '');
			const DashboardSettings = (await import('../database/models/dashboardSettings')).default;
			const settings = await DashboardSettings.findById('quick-buttons').lean();
			if (req.body?.revision !== (settings?.revision ?? 0)) {
				return res.status(409).json({ conflict: true, error: 'Quick Buttons changed. Refresh before sending.' });
			}
			const button = settings?.quickButtons?.find(item => item.id === buttonId);
			if (!button) return res.status(404).json({ error: 'quick button not found' });
			if (exceedsChatLimit(button.message)) {
				return res.status(400).json({ error: 'Edit this Quick Button before sending. Messages can use up to 450 UTF-8 bytes.' });
			}

			const { broadcasterInfo } = await import('./constants');
			const channel = broadcasterInfo[0]?.name?.trim().replace(/^#/, '').toLowerCase();
			if (!channel) return res.status(409).json({ error: 'No streamer channel is configured' });

			const { getChatClient } = await import('../chat');
			const client = await getChatClient();
			if (!client.isConnected) return res.status(409).json({ error: 'Twitch chat is not connected' });
			await client.say(channel, button.message, {}, { limitReachedBehavior: 'enqueue' });
			return res.json({ ok: true, channel, buttonName: button.name });
		} catch (e) {
			logger.error('Failed to send quick button message', e as Error);
			return res.status(500).json({ error: 'failed to send Twitch chat message' });
		}
	});

	app.get('/api/v1/admin/settings/economy', requireAdmin, async (_req, res) => {
		try {
			const { getEconomyCurrencyName } = await import('../services/economyCurrency');
			return res.json({ currencyName: await getEconomyCurrencyName() });
		} catch (e) {
			logger.error('Failed to load economy settings', e as Error);
			return res.status(500).json({ error: 'failed' });
		}
	});

	app.put('/api/v1/admin/settings/economy', requireAdmin, async (req, res) => {
		try {
			const currencyName = typeof req.body?.currencyName === 'string' ? req.body.currencyName.trim() : '';
			if (!currencyName || currencyName.length > 32) {
				return res.status(400).json({ error: 'currency name must be between 1 and 32 characters' });
			}

			const { saveEconomyCurrencyName } = await import('../services/economyCurrency');
			return res.json({ currencyName: await saveEconomyCurrencyName(currencyName) });
		} catch (e) {
			logger.error('Failed to save economy settings', e as Error);
			return res.status(500).json({ error: 'failed' });
		}
	});

	// Admin: get single account details (bank + legacy wallet when available)
	app.get('/api/v1/admin/economy/account/:userId', requireAdmin, async (req, res) => {
		try {
			const BankAccount = (await import('../database/models/bankAccount')).default;
			const { UserModel } = await import('../database/models/userModel');
			const userId = String(req.params.userId || '').trim();
			if (!userId) return res.status(400).json({ error: 'userId required' });
			const bank = await BankAccount.findOne({ userId }).lean();
			const legacy = await UserModel.findOne({ $or: [{ id: userId }, { username: userId }] }).lean();
			return res.json({ bank, legacy });
		} catch (e) {
			logger.error('Failed to get economy account', e as Error);
			return res.status(500).json({ error: 'failed' });
		}
	});

	function updateEconomyAccount(byDocumentId: boolean): express.RequestHandler {
		return async (req, res) => {
			try {
				const BankAccount = (await import('../database/models/bankAccount')).default;
				const value = String((byDocumentId ? req.params.accountId : req.params.userId) || '');
				const identifier = byDocumentId ? value : value.trim();
				if (!identifier.trim()) return res.status(400).json({ error: byDocumentId ? 'accountId required' : 'userId required' });
				const body = req.body || {};
				const bank = typeof body.bank === 'number' ? body.bank : Number(body.bank || 0);
				const wallet = typeof body.wallet === 'number' ? body.wallet : Number(body.wallet || 0);
				if (Number.isNaN(bank) || Number.isNaN(wallet)) return res.status(400).json({ error: 'invalid amounts' });
				let updated;
				if (byDocumentId) {
					updated = await BankAccount.findByIdAndUpdate(identifier, { $set: { balance: { bank, wallet } } }, { returnDocument: 'after' }).lean();
					if (!updated) return res.status(404).json({ error: 'account not found' });
				} else {
					await BankAccount.updateOne({ userId: identifier }, { $set: { balance: { bank, wallet } } }, { upsert: true });
					updated = await BankAccount.findOne({ userId: identifier }).lean();
				}
				// record transaction log for admin change
				try {
					const TransactionLog = (await import('../database/models/transactionLog')).default;
					const adminId = ((req as unknown) as { admin?: { id?: string } }).admin?.id || 'admin';
					const target = byDocumentId ? updated?.userId || updated?.username || identifier : identifier;
					await TransactionLog.create({ type: 'deposit', from: 'admin', to: target, amount: bank + wallet, meta: { action: 'admin_update', admin: adminId, ...(byDocumentId ? { accountId: identifier } : {}) } });
				} catch (e) { logger.warn('Failed to log economy account update', e as Error); }
				return res.json({ ok: true, bank: updated });
			} catch (e) {
				logger.error('Failed to update economy account', e as Error);
				return res.status(500).json({ error: 'failed' });
			}
		};
	}
	app.put('/api/v1/admin/economy/account/:userId', requireAdmin, updateEconomyAccount(false));
	app.put('/api/v1/admin/economy/accounts/:accountId', requireAdmin, updateEconomyAccount(true));

	function deleteEconomyAccount(byDocumentId: boolean): express.RequestHandler {
		return async (req, res) => {
			try {
				const BankAccount = (await import('../database/models/bankAccount')).default;
				const value = String((byDocumentId ? req.params.accountId : req.params.userId) || '');
				const identifier = byDocumentId ? value : value.trim();
				if (!identifier.trim()) return res.status(400).json({ error: byDocumentId ? 'accountId required' : 'userId required' });
				let target = identifier;
				if (byDocumentId) {
					const account = await BankAccount.findByIdAndDelete(identifier).lean();
					if (!account) return res.status(404).json({ error: 'account not found' });
					target = account.userId || account.username || identifier;
				} else {
					await BankAccount.deleteOne({ userId: identifier });
				}
				try {
					const TransactionLog = (await import('../database/models/transactionLog')).default;
					const adminId = ((req as unknown) as { admin?: { id?: string } }).admin?.id || 'admin';
					await TransactionLog.create({ type: 'withdraw', from: target, to: 'admin', amount: 0, meta: { action: 'admin_delete', admin: adminId, ...(byDocumentId ? { accountId: identifier } : {}) } });
				} catch (e) { logger.warn('Failed to log economy account deletion', e as Error); }
				return res.json({ ok: true });
			} catch (e) {
				logger.error('Failed to delete economy account', e as Error);
				return res.status(500).json({ error: 'failed' });
			}
		};
	}
	app.delete('/api/v1/admin/economy/account/:userId', requireAdmin, deleteEconomyAccount(false));
	app.delete('/api/v1/admin/economy/accounts/:accountId', requireAdmin, deleteEconomyAccount(true));

	const viewerRoute = (handler: (req: express.Request) => unknown): express.RequestHandler => (req, res) => {
		try { res.json(handler(req)); }
		catch (error) {
			if (error instanceof ViewerError) {
				res.status(error.status).json({ error: error.message });
				return;
			}
			logger.error('Viewer operation failed', error as Error);
			res.status(500).json({ error: 'Viewer operation failed' });
		}
	};
	app.get('/api/v1/admin/viewers', requireAdmin, viewerRoute(req => {
		const page = Number(req.query.page ?? 1);
		return viewers(String(req.query.q ?? ''), Number.isSafeInteger(page) && page > 0 ? page : 1);
	}));
	app.get('/api/v1/admin/viewers/:key', requireAdmin, viewerRoute(req => viewerDetail(String(req.params.key))));
	app.post('/api/v1/admin/viewers/:key/adjust', requireAdmin, viewerRoute(req => adjustViewer(String(req.params.key), req.body ?? {})));

	// Admin: list transactions (optionally filter by userId)
	app.get('/api/v1/admin/economy/transactions', requireAdmin, async (req, res) => {
		try {
			const TransactionLog = (await import('../database/models/transactionLog')).default;
			const page = Math.max(1, Number.isFinite(Number(req.query.page)) ? Math.max(1, parseInt(String(req.query.page), 10) || 1) : 1);
			let limit = Number.isFinite(Number(req.query.limit)) ? parseInt(String(req.query.limit), 10) || 50 : 50;
			if (limit < 1) limit = 1;
			if (limit > 1000) limit = 1000;
			const userId = typeof req.query.userId === 'string' ? req.query.userId.trim() : undefined;
			const filter: Record<string, unknown> = {};
			if (userId) filter.$or = [{ from: userId }, { to: userId }];
			const total = await TransactionLog.countDocuments(filter);
			const items = await TransactionLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean();
			return res.json({ total, page, limit, items });
		} catch (e) {
			logger.error('Failed to list transactions', e as Error);
			return res.status(500).json({ error: 'failed' });
		}
	});

	// Admin: adjust account balance (deposit if amount>0, withdraw if amount<0). If `force` is true, perform blind $inc (no insufficient funds check).
	app.post('/api/v1/admin/economy/account/:userId/adjust', requireAdmin, async (req, res) => {
		try {
			const userId = String(req.params.userId || '').trim();
			if (!userId) return res.status(400).json({ error: 'userId required' });
			const amountRaw = req.body?.amount ?? req.query.amount;
			const amount = Number(amountRaw);
			if (!Number.isFinite(amount) || amount === 0) return res.status(400).json({ error: 'amount must be non-zero number' });
			const force = !!req.body?.force || req.query.force === '1' || req.query.force === 'true';
			const reason = req.body?.reason || req.query.reason || 'admin_adjust';
			const economyService = await import('../services/economyService');
			const BankAccount = (await import('../database/models/bankAccount')).default;
			if (amount > 0) {
				// deposit via service so TransactionLog is written and mirroring happens
				await economyService.deposit(userId, amount, { admin: true, reason });
				const bank = await BankAccount.findOne({ userId }).lean();
				return res.json({ ok: true, bank });
			} else {
				// negative amount -> withdraw
				if (force) {
					// blind decrement (force)
					const acct = await BankAccount.findOneAndUpdate({ userId }, { $inc: { 'balance.bank': amount } }, { upsert: true, returnDocument: 'after' }).lean();
					// create a transaction log entry to record the admin action
					const TransactionLog = (await import('../database/models/transactionLog')).default;
					await TransactionLog.create([{ type: 'withdraw', from: userId, amount: Math.abs(amount), meta: { admin: true, reason } }]);
					return res.json({ ok: true, bank: acct });
				} else {
					try {
						await economyService.withdraw(userId, Math.abs(amount));
						const bank = await BankAccount.findOne({ userId }).lean();
						return res.json({ ok: true, bank });
					} catch (err) {
						return res.status(400).json({ error: (err instanceof Error) ? err.message : String(err) });
					}
				}
			}
		} catch (e) {
			logger.error('Failed to adjust account', e as Error);
			return res.status(500).json({ error: 'failed' });
		}
	});

	// Serve admin EventSub UI
	app.get('/admin/eventsubs', requireAdmin, (_req: express.Request, res: express.Response) => {
		try {
			return res.sendFile('eventsubs.html', { root: path.join(publicDir, 'admin') });
		} catch (e) {
			logger.error('Failed to serve admin eventsubs UI', e as Error);
			return res.status(500).send('failed to load admin UI');
		}
	});

	// Setup endpoint: allow setting ADMIN_API_TOKEN at runtime when the server
	// was started with a one-time `ADMIN_SETUP_TOKEN`. This is intended for
	// initial bootstrap in local/dev environments only. The endpoint will also
	// persist the token to a local `.env` file in the repository root so the
	// token survives restarts. WARNING: treat the setup token and resulting
	// ADMIN_API_TOKEN as secrets — avoid enabling this on public-facing servers.

	// Serve a small HTML form for browser-based bootstrapping of the admin token.
	// This is a convenience UI that POSTs to the same `/api/v1/admin/setup` endpoint
	// using the `x-setup-token` header so you can perform the one-time bootstrap
	// from a browser without needing curl/PowerShell.
	app.get('/api/v1/admin/setup', (_req: express.Request, res: express.Response) => {
		try {
			return res.type('html').send(`<!doctype html>
			<html>
			<head><meta charset="utf-8"><title>OpenDevBot — Admin Setup</title></head>
			<body style="font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;margin:20px">
				<h1>OpenDevBot — Admin Setup</h1>
				<p>This form lets you set the <code>ADMIN_API_TOKEN</code> when the server
				is started with a one-time <code>ADMIN_SETUP_TOKEN</code>. Enter both values below
				and submit.</p>
				<form id="setupForm">
					<div style="margin:8px 0"><label>Setup Token<br><input id="setup" name="setup" style="width:360px" /></label></div>
					<div style="margin:8px 0"><label>Admin Token to set<br><input id="token" name="token" style="width:360px" /></label></div>
					<div style="margin:8px 0"><button type="submit">Set Admin Token</button></div>
				</form>
				<pre id="result" style="white-space:pre-wrap;background:#f7f7f7;padding:8px;border-radius:4px;max-width:760px"></pre>
				<script>
				const form = document.getElementById('setupForm');
				const result = document.getElementById('result');
				form.addEventListener('submit', async (e) => {
					e.preventDefault();
					const setup = document.getElementById('setup').value.trim();
					const token = document.getElementById('token').value.trim();
					if (!setup || !token) { result.textContent = 'Both fields are required.'; return; }
					result.textContent = 'Sending...';
					try {
						const resp = await fetch('/api/v1/admin/setup', {
							method: 'POST',
							headers: { 'Content-Type': 'application/json', 'x-setup-token': setup },
							body: JSON.stringify({ token })
						});
						let body = '';
						try { body = await resp.text(); } catch (_) { body = '' }
						if (resp.ok) {
							result.textContent = 'Success: ' + (body || JSON.stringify({ ok: true }));
						} else {
							result.textContent = 'Error ' + resp.status + ': ' + body;
						}
					} catch (err) {
						result.textContent = 'Network error: ' + String(err);
					}
				});
				</script>
			</body>
			</html>`);
		} catch (e) {
			logger.error('Failed to serve admin setup UI', e as Error);
			return res.status(500).send('failed to load setup UI');
		}
	});

	app.post('/api/v1/admin/setup', async (req: express.Request, res: express.Response) => {
		const setupToken = process.env.ADMIN_SETUP_TOKEN;
		if (!setupToken) return res.status(403).json({ error: 'Setup not enabled' });
		const provided = (req.header('x-setup-token') || '') as string;
		if (!provided) return res.status(401).json({ error: 'Unauthorized' });
		try {
			const p = Buffer.from(String(provided), 'utf8');
			const e = Buffer.from(String(setupToken), 'utf8');
			if (p.length !== e.length || !crypto.timingSafeEqual(p, e)) return res.status(401).json({ error: 'Unauthorized' });
		} catch (_e) {
			return res.status(401).json({ error: 'Unauthorized' });
		}
		const token = (req.body?.token) as string | undefined;
		if (!token || typeof token !== 'string') return res.status(400).json({ error: 'token required' });
		if (process.env.ADMIN_API_TOKEN) return res.status(400).json({ error: 'Admin API token already set' });
		// Set in-process only
		process.env.ADMIN_API_TOKEN = token;

		// Persist to .env is disabled by default to avoid accidental secret leakage
		// in logs or reverse proxies. To enable persistence (local/dev only), set
		// `ALLOW_PERSIST_ADMIN_TOKEN=true` in the server environment. Persistence
		// is explicitly disallowed in `prod` even when the flag is set.
		const allowPersist = String(process.env.ALLOW_PERSIST_ADMIN_TOKEN).toLowerCase() === 'true';
		if (!allowPersist) {
			logger.info('Admin API token set in-process; persistence to disk is disabled by default');
			return res.json({ ok: true, persisted: false });
		}

		if (process.env.ENVIRONMENT === 'prod') {
			logger.warn('Persistence of ADMIN_API_TOKEN to disk is disabled in prod');
			return res.json({ ok: true, persisted: false });
		}

		try {
			const envPath = path.join(process.cwd(), '.env');
			let content = '';
			if (fs.existsSync(envPath)) {
				content = fs.readFileSync(envPath, 'utf8');
				if (/^ADMIN_API_TOKEN=/m.test(content)) {
					content = content.replace(/^ADMIN_API_TOKEN=.*$/m, `ADMIN_API_TOKEN=${token}`);
				} else {
					if (content.length && !content.endsWith('\n')) content += '\n';
					content += `ADMIN_API_TOKEN=${token}\n`;
				}
				fs.writeFileSync(envPath, content, 'utf8');
			} else {
				fs.writeFileSync(envPath, `ADMIN_API_TOKEN=${token}\n`, 'utf8');
			}
			logger.info('Persisted ADMIN_API_TOKEN to .env');
			return res.json({ ok: true, persisted: true });
		} catch (e) {
			logger.error('Failed to persist admin token', e as Error);
			return res.status(500).json({ error: 'failed to persist' });
		}
	});

	// Admin login (sets a HttpOnly cookie). Accepts JSON { token } and if it
	// matches `ADMIN_API_TOKEN` sets a cookie so the dashboard can authenticate
	// without storing tokens in localStorage. Cookie name: `admin_token`.
	app.post('/api/v1/admin/login', async (req: express.Request, res: express.Response) => {
		const token = (req.body?.token) as string | undefined;
		if (!token || typeof token !== 'string') return res.status(400).json({ error: 'token required' });
		const expected = process.env.ADMIN_API_TOKEN;
		if (!expected) return res.status(503).json({ error: 'Admin API not configured' });
		try {
			const p = Buffer.from(String(token), 'utf8');
			const e = Buffer.from(String(expected), 'utf8');
			if (p.length !== e.length || !crypto.timingSafeEqual(p, e)) return res.status(401).json({ error: 'Unauthorized' });
		} catch (_e) {
			return res.status(401).json({ error: 'Unauthorized' });
		}
		// Set cookie; for production set Secure as appropriate
		const cookieOpts: Record<string, unknown> = { httpOnly: true, sameSite: 'lax' };
		if (process.env.ENVIRONMENT === 'prod') (cookieOpts).secure = true;
		res.cookie('admin_token', token, cookieOpts);
		return res.json({ ok: true });
	});

	app.post('/api/v1/admin/logout', requireAdmin, async (_req: express.Request, res: express.Response) => {
		res.cookie('admin_token', '', { httpOnly: true, expires: new Date(0) });
		return res.json({ ok: true });
	});

	// Admin: reload chat and eventsub listeners at runtime
	app.post('/api/v1/admin/reload', requireAdmin, async (_req: express.Request, res: express.Response) => {
		try {
			const reloads: Promise<unknown>[] = [];
			if (isIntegrationEnabled('ENABLE_CHAT')) {
				const { restartChat } = await import('../chat');
				reloads.push(restartChat());
			}
			if (isIntegrationEnabled('ENABLE_EVENTSUB')) {
				const { recreateEventSubs } = await import('../EventSubEvents');
				reloads.push(recreateEventSubs());
			}
			const results = await Promise.allSettled(reloads);
			if (results.some(result => result.status === 'rejected')) {
				throw new Error('One or more integrations failed to reload');
			}
			return res.json({ ok: true });
		} catch (e) {
			logger.error('Admin reload failed', e as Error);
			return res.status(500).json({ error: 'failed to reload' });
		}
	});

	app.post('/api/v1/chat/part', requireAdmin, async (req, res) => {
		const raw = req.body?.username ?? req.query.username;
		const username = normalizeUsername(raw);
		if (!username) return res.status(400).json({ error: 'username required' });
		if (!isIntegrationEnabled('ENABLE_CHAT')) return res.status(409).json({ error: 'chat is disabled' });
		try {
			const { getChatClient, joinedChannels } = await import('../chat');
			const normalized = username.replace(/^#/, '').toLowerCase();
			if (!joinedChannels.has(normalized)) return res.status(409).json({ error: 'Channel is not joined' });
			const client = await getChatClient();
			// Ensure we only call functions — some ChatClient variants expose
			// `part` or `quit` as non-callable values in different versions.
			// Use a small typed interface to avoid `any` and silence ESLint warnings.
			if (typeof ((client as unknown as ChatClientLike).part) === 'function') {
				const fn = (client as unknown as ChatClientLike).part as ((channel: string) => Promise<unknown> | void) | undefined;
				if (fn) await fn.call(client, normalized);
			} else if (typeof ((client as unknown as ChatClientLike).quit) === 'function') {
				const fn = (client as unknown as ChatClientLike).quit as ((channel: string) => Promise<unknown> | void) | undefined;
				if (fn) await fn.call(client, normalized);
			} else {
				throw new Error('Chat client does not support leaving channels');
			}
			joinedChannels.delete(normalized.toLowerCase());
			let eventSub: { deleted: number; errors: Array<{ subscriptionId?: string; error: string }> } | undefined;
			try {
				const account = isIntegrationEnabled('ENABLE_EVENTSUB') && await findTwitchAccountForChannel(normalized);
				if (account) {
					const { pauseEventSubsForAuthUser } = await import('../EventSubEvents');
					eventSub = await pauseEventSubsForAuthUser(String(account.user_id));
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logger.error(`Failed to pause EventSub subscriptions for ${normalized}`, error as Error);
				eventSub = { deleted: 0, errors: [{ error: message }] };
			}
			return res.json({ ok: true, parted: normalized, ...(eventSub ? { eventSub } : {}) });
		} catch (e) {
			logger.error('Admin part failed', e as Error);
			return res.status(500).json({ error: 'failed to part' });
		}
	});

	// Monitoring endpoints (Prometheus scrape and simple health checks)
	app.get('/metrics', metricsHandler());
	app.get('/health', healthHandler());
	app.get('/ready', readyHandler());

	// Root UI: small index with links to admin pages and API endpoints
	app.get('/', (_req: express.Request, res: express.Response) => {
		res.type('html').send(`
			<!doctype html>
			<html>
			<head><meta charset="utf-8"><title>OpenDevBot — Admin</title></head>
			<body style="font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;margin:20px">
				<h1>OpenDevBot</h1>
				<p>Admin links and API endpoints. Admin endpoints require the <code>x-admin-token</code> header or <code>admin_token</code> cookie.</p>
				<ul>
					<li><a href="/admin/webhooks">Admin UI — Webhook Queue</a></li>
					<li><a href="/api/v1/admin/webhooks?status=pending&page=1&limit=50">API: List webhooks (GET)</a></li>
					<li>API: Requeue (POST) — <code>/api/v1/admin/webhooks/requeue</code> (JSON body: <code>{"ids":["id1"]}</code>)</li>
					<li><a href="/api/v1/admin/economy/accounts?page=1&limit=20">API: List economy accounts (GET)</a></li>
					<li>API: Delete (DELETE) — <code>/api/v1/admin/webhooks</code> (JSON body: <code>{"ids":["id1"]}</code>)</li>
				</ul>
				<p class="small">Note: the UI will store the token in your browser's localStorage and send it as <code>x-admin-token</code>.</p>
			</body>
			</html>
		`);
	});

	// List of scopes
	const userScopes = [
		'bits:read',
		'channel:edit:commercial',
		'channel:manage:broadcast',
		'channel:manage:moderators',
		'channel:manage:polls',
		'channel:manage:predictions',
		'channel:manage:raids',
		'channel:manage:redemptions',
		'channel:manage:schedule',
		'channel:manage:vips',
		'channel:read:editors',
		'channel:read:goals',
		'channel:read:hype_train',
		'channel:read:polls',
		'channel:read:predictions',
		'channel:read:redemptions',
		'channel:read:subscriptions',
		'channel:read:vips',
		'channel_subscriptions',
		'clips:edit',
		'moderation:read',
		'moderator:manage:announcements',
		'moderator:manage:automod',
		'moderator:manage:automod_settings',
		'moderator:manage:banned_users',
		'moderator:manage:blocked_terms',
		'moderator:manage:chat_messages',
		'moderator:manage:chat_settings',
		'moderator:manage:guest_star',
		'moderator:manage:shield_mode',
		'moderator:manage:shoutouts',
		'moderator:read:automod_settings',
		'moderator:read:blocked_terms',
		'moderator:read:chat_settings',
		'moderator:read:chatters',
		'moderator:read:followers',
		'moderator:read:guest_star',
		'moderator:read:shield_mode',
		'moderator:read:shoutouts',
		'moderator:read:warnings',
		'moderator:manage:warnings',
		'user:edit',
		'user:edit:broadcast',
		'user:edit:follows',
		'user:manage:blocked_users',
		'user:manage:whispers',
		'user:read:blocked_users',
		'user:read:broadcast',
		'user:read:email',
		'user:read:follows',
		'user:read:subscriptions',
		'chat:edit',
		'chat:read'
	].join(' '); // Join scopes with space
	const botScopes = ['bits:read',
		'channel:edit:commercial',
		'channel:manage:broadcast',
		'channel:manage:extensions',
		'channel:manage:guest_star',
		'channel:manage:moderators',
		'channel:manage:polls',
		'channel:manage:predictions',
		'channel:manage:raids',
		'channel:manage:redemptions',
		'channel:manage:schedule',
		'channel:manage:videos',
		'channel:manage:vips',
		'channel:read:charity',
		'channel:read:editors',
		'channel:read:goals',
		'channel:read:guest_star',
		'channel:read:hype_train',
		'channel:read:polls',
		'channel:read:predictions',
		'channel:read:redemptions',
		'channel:read:subscriptions',
		'channel:read:vips',
		'channel:bot',
		'chat:edit',
		'chat:read',
		'clips:edit',
		'moderation:read',
		'moderator:manage:announcements',
		'moderator:manage:automod',
		'moderator:manage:automod_settings',
		'moderator:manage:banned_users',
		'moderator:manage:blocked_terms',
		'moderator:manage:chat_messages',
		'moderator:manage:chat_settings',
		'moderator:manage:guest_star',
		'moderator:manage:shield_mode',
		'moderator:manage:shoutouts',
		'moderator:read:automod_settings',
		'moderator:read:blocked_terms',
		'moderator:read:chat_settings',
		'moderator:read:chatters',
		'moderator:read:followers',
		'moderator:read:guest_star',
		'moderator:read:shield_mode',
		'moderator:read:shoutouts',
		'user:edit',
		'user:manage:blocked_users',
		'user:manage:chat_color',
		'user:manage:whispers',
		'user:read:blocked_users',
		'user:read:email',
		'user:read:follows',
		'user:read:subscriptions',
		'whispers:edit',
		'whispers:read'].join(' ');

	// https://id.twitch.tv/oauth2/authorize?client_id=4qhq6yv4vbpy6yp4jagdlx7olozrnx&redirect_uri=http://localhost:3001/api/v1/auth/twitch/callback&response_type=code&scope=bits:read+channel:edit:commercial+channel:manage:broadcast+channel:manage:extensions+channel:manage:guest_star+channel:manage:moderators+channel:manage:polls+channel:manage:predictions+channel:manage:raids+channel:manage:redemptions+channel:manage:schedule+channel:manage:videos+channel:manage:vips+channel:read:charity+channel:read:editors+channel:read:goals+channel:read:guest_star+channel:read:hype_train+channel:read:polls+channel:read:predictions+channel:read:redemptions+channel:read:subscriptions+channel:read:vips+chat:edit+chat:read+clips:edit+moderation:read+moderator:manage:announcements+moderator:manage:automod+moderator:manage:automod_settings+moderator:manage:banned_users+moderator:manage:blocked_terms+moderator:manage:chat_messages+moderator:manage:chat_settings+moderator:manage:guest_star+moderator:manage:shield_mode+moderator:manage:shoutouts+moderator:read:automod_settings+moderator:read:blocked_terms+moderator:read:chat_settings+moderator:read:chatters+moderator:read:followers+moderator:read:guest_star+moderator:read:shield_mode+moderator:read:shoutouts+user:edit+user:manage:blocked_users+user:manage:chat_color+user:manage:whispers+user:read:blocked_users+user:read:email+user:read:follows+user:read:subscriptions+whispers:edit+whispers:read

	// Step 1: Redirect to Twitch for authorization. Optional `type` query param selects the scope set.
	app.get('/api/v1/twitch', (req: express.Request, res: express.Response) => {
		const requestedType = req.query.type;
		if (requestedType !== undefined && requestedType !== 'user' && requestedType !== 'bot') {
			return res.status(400).json({ error: 'Invalid Twitch signup type' });
		}
		const type = requestedType === 'bot' ? 'bot' : 'user';
		const now = Date.now();
		for (const [state, pending] of pendingTwitchOAuthStates) {
			if (pending.expiresAt <= now) pendingTwitchOAuthStates.delete(state);
		}
		const state = crypto.randomBytes(32).toString('hex');
		pendingTwitchOAuthStates.set(state, { type, expiresAt: now + 10 * 60 * 1000 });
		logger.debug('Redirect URI:', redirectUri, 'type:', type);
		const scopes = type === 'bot' ? botScopes : userScopes;
		const authorizeUrl = `https://id.twitch.tv/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent(scopes)}&state=${encodeURIComponent(state)}&type=${encodeURIComponent(type)}&force_verify=true`;
		res.redirect(authorizeUrl);
	});

	// Alias: historically some users hit /api/v1/auth/twitch — redirect those requests to the proper start endpoint
	app.get('/api/v1/auth/twitch', (req: express.Request, res: express.Response) => {
		const type = (req.query.type as string) || 'user';
		res.redirect(`/api/v1/twitch${type ? `?type=${encodeURIComponent(type)}` : ''}`);
	});

	// Step 2: Handle the OAuth2 callback from Twitch
	app.get('/api/v1/auth/twitch/callback', async (req: express.Request, res: express.Response) => {
		const { code, state } = req.query;

		logger.debug('OAuth callback invoked. code present?', !!code, 'redirectUri=', redirectUri);

		if (typeof code === 'string' && code) {
			try {
				if (typeof state !== 'string') {
					return res.status(400).json({ error: 'Missing or invalid Twitch sign-in state. Please start signup again.' });
				}
				const oauthRequest = pendingTwitchOAuthStates.get(state);
				pendingTwitchOAuthStates.delete(state);
				if (!oauthRequest || oauthRequest.expiresAt <= Date.now()) {
					return res.status(400).json({ error: 'This Twitch sign-in request expired or was already used. Please try again.' });
				}
				// Exchange authorization code for access token and refresh token
				if (!clientId || !clientSecret || !redirectUri) {
					throw new Error('Twitch OAuth client ID, secret, and redirect URL must be configured');
				}
				const tokenBody = new URLSearchParams({
					client_id: clientId,
					client_secret: clientSecret,
					code,
					grant_type: 'authorization_code',
					redirect_uri: redirectUri,
				});
				const tokenResponse = await fetch('https://id.twitch.tv/oauth2/token', {
					method: 'POST',
					headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
					body: tokenBody,
				});
				const tokenResponseData = await tokenResponse.json() as {
					access_token?: string;
					refresh_token?: string;
					expires_in?: number;
					scope?: string[] | string;
					scopes?: string[] | string;
					message?: string;
				};
				if (!tokenResponse.ok) {
					throw new Error(`Twitch OAuth token exchange failed (${tokenResponse.status}): ${tokenResponseData.message ?? tokenResponse.statusText}`);
				}
				const { access_token, refresh_token, expires_in } = tokenResponseData;

				// Normalize scopes returned by Twitch: could be array or space-separated string
				const returnedScopesRaw = tokenResponseData.scope || tokenResponseData.scopes;
				const returnedScopes: string[] = Array.isArray(returnedScopesRaw)
					? returnedScopesRaw
					: (typeof returnedScopesRaw === 'string' ? returnedScopesRaw.split(/\s+/).filter(Boolean) : []);

				logger.debug('Token Response: ', {
					has_access_token: !!access_token,
					expires_in,
					scopes: returnedScopes
				});

				// Get user ID using the access token
				const userResponse = await fetch('https://api.twitch.tv/helix/users', {
					headers: {
						'Authorization': `Bearer ${access_token}`,
						'Client-Id': clientId
					}
				});
				const userResponseData = await userResponse.json() as { data?: Array<Record<string, unknown>> };
				if (!userResponse.ok) {
					throw new Error(`Twitch user lookup failed (${userResponse.status}): ${userResponse.statusText}`);
				}
				logger.debug('Twitch user lookup completed');

				const twitchUser = userResponseData.data?.[0];
				const userId = twitchUser?.id;
				const username = twitchUser?.login;
				if (!twitchUser || typeof userId !== 'string' || !userId.trim() || typeof username !== 'string' || !username.trim()) {
					throw new Error('Twitch user response did not include a valid user identity');
				}
				const botUserId = botId();
				const actualType = userId === botUserId ? 'bot' : 'user';
				if (actualType !== oauthRequest.type) {
					return res.status(409).json({
						error: `Wrong Twitch account: this was a ${oauthRequest.type} signup, but Twitch authorized the ${actualType} account (${username}). Switch Twitch accounts and try again. No token was saved.`,
					});
				}
				if (actualType === 'user' && TokenModel.find({}, 'user_id').execSync()
					.some(t => t.user_id?.trim() && t.user_id !== botUserId && t.user_id !== userId)) {
					return res.status(409).json({ error: 'Sign out the existing broadcaster before connecting another. No token was saved.' });
				}
				const broadcaster_type = typeof twitchUser.broadcaster_type === 'string' && twitchUser.broadcaster_type
					? twitchUser.broadcaster_type : 'streamer';
				// store seconds
				const obtainmentTimestamp = Math.floor(Date.now() / 1000);

				const tokenDoc = await TokenModel.findOneAndUpdate(
					{ user_id: userId },
					{
						$set: {
							login: username,
							access_token: access_token ?? '',
							refresh_token: refresh_token ?? '',
							scope: returnedScopes.length > 0 ? returnedScopes : userScopes.split(/\s+/).filter(Boolean),
							expires_in: expires_in ?? 0,
							obtainmentTimestamp,
							broadcaster_type
						}
					},
					{ upsert: true, returnDocument: 'after' }
				);
				if (!tokenDoc) {
					throw new Error(`Failed to save Twitch token for user ${userId}`);
				}
				await (await import('../auth/authProvider')).reloadUserToken(userId);
				logger.info('Token Updated for user:', userId, 'login:', username, 'scopes:', tokenDoc.scope);

				// Only the broadcaster is a chat target. A bot sign-in supplies credentials.
				if (actualType === 'user' && isIntegrationEnabled('ENABLE_CHAT')) {
					await import('../chat').then(chat => chat.joinChannel(username)).catch(e => logger.warn('Could not join broadcaster after signup', e));
				}

				return res.json({
					userId,
					username,
					expires_in,
					broadcaster_type: broadcaster_type === '' ? 'streamer' : broadcaster_type,
					scopes: tokenDoc.scope
				});
			} catch (error: unknown) {
				if (error instanceof Error) logger.error('Error during OAuth2 process:', error.message);
				else logger.error('Error during OAuth2 process:', String(error));
				const details = error instanceof Error ? error.message : String(error);
				return res.status(500).json({ error: 'Error during OAuth2 process', details });
			}
		} else {
			res.status(400).send('No authorization code provided');
		}
	});

	return app;
}
