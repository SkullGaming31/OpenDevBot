import { WebhookClient, RESTPostAPIWebhookWithTokenJSONBody, WebhookMessageCreateOptions } from 'discord.js';
import { webhookAttempts, webhookQueueLength, webhookFailureStreak, webhookFailureAlerts } from '../monitoring/metrics';
import logger from '../util/logger';
import WebhookQueueModel, { IWebhookQueue } from '../database/models/webhookQueue';
import type { SqliteRecord } from '../database/sqliteModel';

type QueueItem = {
	payload: string | WebhookMessageCreateOptions | RESTPostAPIWebhookWithTokenJSONBody;
	resolve: (value?: unknown) => void;
	reject: (err?: unknown) => void;
};

const queues: Map<string, QueueItem[]> = new Map();
const clients: Map<string, WebhookClient> = new Map();
const processing: Map<string, boolean> = new Map();
// Track consecutive failures per webhook id (do not key by token)
const failureStreaks: Map<string, number> = new Map();

const DEFAULT_RATE_MS = Number(process.env.DISCORD_WEBHOOK_RATE_MS) || 1000; // default 1 second per webhook

function keyFor(id: string, token: string) { return `${id}:${token}`; }

function isDevelopmentEnvironment(): boolean {
	return process.env.ENVIRONMENT === 'dev' || process.env.ENVIRONMENT === 'debug';
}

function isTestEnvironment(): boolean {
	return process.env.ENVIRONMENT === 'test';
}

function isDryRunConfigured(): boolean {
	return process.env.DISCORD_WEBHOOK_DRY_RUN === 'true';
}

export function isWebhookDryRunEnabled(): boolean {
	return isTestEnvironment() || (isDevelopmentEnvironment() && isDryRunConfigured());
}

function shouldPauseWebhookDelivery(): boolean {
	return isTestEnvironment() || isDryRunConfigured();
}

function describePayload(payload: unknown): string {
	if (typeof payload === 'string') return payload.slice(0, 120);
	if (!payload || typeof payload !== 'object') return 'Webhook message';

	const record = payload as Record<string, unknown>;
	if (typeof record.content === 'string') return record.content.slice(0, 120);
	if (Array.isArray(record.embeds)) {
		const firstEmbed = record.embeds[0];
		if (firstEmbed && typeof firstEmbed === 'object') {
			const title = (firstEmbed as Record<string, unknown>).title;
			if (typeof title === 'string') return title.slice(0, 120);
		}
	}
	return 'Webhook message';
}

function getClient(id: string, token: string) {
	const key = keyFor(id, token);
	let c = clients.get(key);
	if (!c) {
		c = new WebhookClient({ id, token });
		clients.set(key, c);
	}
	return c;
}

async function processQueue(id: string, token: string) {
	if (shouldPauseWebhookDelivery()) return;
	const key = keyFor(id, token);
	if (processing.get(key)) return;
	processing.set(key, true);

	const queue = queues.get(key);
	if (!queue) {
		processing.set(key, false);
		return;
	}

	while (queue.length > 0) {
		const item = queue.shift();
		if (!item) break;
		try {
			const client = getClient(id, token);
			// discord.js accepts string or message options. Narrow payload to avoid unsafe any.
			let res: unknown;
			if (typeof item.payload === 'string') {
				// text message
				// eslint-disable-next-line @typescript-eslint/no-unsafe-argument
				res = await client.send(item.payload);
			} else {
				// object payload
				// eslint-disable-next-line @typescript-eslint/no-unsafe-argument
				res = await client.send(item.payload as WebhookMessageCreateOptions);
			}
			item.resolve(res);
			// reset failure streak on success
			try { failureStreaks.set(id, 0); webhookFailureStreak.set({ webhookId: id }, 0); } catch (e) { /* ignore */ }
			try { webhookAttempts.inc({ provider: 'discord', status: 'success' }); } catch (e) { /* ignore metrics errors */ }
		} catch (err) {
			try { webhookAttempts.inc({ provider: 'discord', status: 'error' }); } catch (e) { /* ignore metrics errors */ }
			// increment failure streak for this webhook id
			try {
				const prev = failureStreaks.get(id) || 0;
				const now = prev + 1;
				failureStreaks.set(id, now);
				webhookFailureStreak.set({ webhookId: id }, now);
				// emit an alert after threshold
				const ALERT_THRESHOLD = Number(process.env.DISCORD_WEBHOOK_FAILURE_ALERT_THRESHOLD) || 5;
				if (now === ALERT_THRESHOLD) {
					logger.error(`Webhook ${id} has failed ${now} consecutive times`);
					try { webhookFailureAlerts.inc({ webhookId: id }); } catch (e) { /* ignore */ }
				}
			} catch (e) { /* ignore metric errors */ }
			item.reject(err);
		}
		// Respect per-webhook rate limit
		await new Promise((r) => setTimeout(r, DEFAULT_RATE_MS));
		// update queue length metric after popping
		try { webhookQueueLength.set({ webhookId: id }, queue.length); } catch (e) { /* ignore */ }
	}

	processing.set(key, false);
}

// Restore persisted pending sends into the per-webhook in-memory queues after
// startup; completion callbacks keep each database record in sync with delivery.
async function processPendingFromDB() {
	try {
		if (shouldPauseWebhookDelivery()) {
			logger.info(isTestEnvironment()
				? 'Webhook delivery is disabled in test environment'
				: 'Webhook dry-run enabled; pending webhook delivery is paused');
			return;
		}

		// Find pending items ordered by creation time
		const pending = await WebhookQueueModel.find({ status: 'pending' }).sort({ createdAt: 1 }).limit(200).lean();
		for (const doc of pending) {
			if (doc.dryRun) continue;
			// push into in-memory queue so callers waiting on promises in this process can be resolved
			const key = `${doc.webhookId}:${doc.token}`;
			if (!queues.has(key)) queues.set(key, []);
			// convert payload to the shape discord.js expects (it's already plain JSON)
			let q = queues.get(key);
			if (!q) {
				q = [];
				queues.set(key, q);
			}
			// create a placeholder promise resolver that will update the DB entry when processed
			new Promise((resolve, reject) => {
				q.push({
					payload: doc.payload as unknown as WebhookMessageCreateOptions | string,
					resolve: async (res?: unknown) => {
						try {
							// remove the DB record after successful send to avoid clutter
							await WebhookQueueModel.findByIdAndDelete(doc._id);
						} catch (e) {
							logger.debug('Failed to remove webhook DB record after send', String(e));
						}
						resolve(res);
					},
					reject: async (err?: unknown) => {
						try {
							await WebhookQueueModel.findByIdAndUpdate(doc._id, { $set: { status: 'failed', lastError: String(err), updatedAt: new Date() }, $inc: { attempts: 1 } });
						} catch (e) {
							logger.debug('Failed to mark webhook as failed in DB', String(e));
						}
						reject(err);
					}
				});
			});
			// immediately kick the queue processor for this webhook
			void processQueue(doc.webhookId, doc.token);
			// don't await promiseWrapper here; we just hydrate the in-memory queue
		}
	} catch (err) {
		logger.debug('Error processing pending webhook DB items:', String(err));
	}
}

export async function initializeWebhookQueue(): Promise<void> {
	await processPendingFromDB();
}

/** Persist the send request and serialize delivery through that webhook's queue. */
export function enqueueWebhook(id: string, token: string, payload: string | WebhookMessageCreateOptions | RESTPostAPIWebhookWithTokenJSONBody) {
	const key = keyFor(id, token);
	// Serialize payload to plain JSON for persistence when possible
	function serialize(p: unknown) {
		if (typeof p === 'string') return p;
		try {
			return JSON.parse(JSON.stringify(p));
		} catch (e) {
			// fallback: store as-is
			return p;
		}
	}

	return new Promise((resolve, reject) => {
		(async () => {
			if (isDryRunConfigured() && !isDevelopmentEnvironment() && !isTestEnvironment()) {
				throw new Error('Discord webhook dry-run is only allowed in dev/debug environments');
			}

			if (isWebhookDryRunEnabled()) {
				await WebhookQueueModel.create({
					webhookId: 'dry-run',
					token: '',
					payload: serialize(payload),
					event: describePayload(payload),
					status: 'pending',
					attempts: 0,
					dryRun: true,
				});
				resolve({ dryRun: true });
				return;
			}

			if (!queues.has(key)) queues.set(key, []);
			let q = queues.get(key);
			if (!q) {
				q = [];
				queues.set(key, q);
			}
			// Persist the queued webhook to DB (best-effort)
			let dbDoc: SqliteRecord<IWebhookQueue> | null = null;
			try {
				if (WebhookQueueModel) {
					const payloadToStore = serialize(payload);
					dbDoc = await WebhookQueueModel.create({
						webhookId: id,
						token,
						payload: payloadToStore,
						event: describePayload(payload),
						status: 'pending',
						attempts: 0,
						dryRun: false,
					});
				}
			} catch (e) {
				logger.debug('Failed to persist webhook queue item to DB:', String(e));
				dbDoc = null;
			}

			q.push({
				payload,
				resolve: async (res?: unknown) => {
					// mark DB doc as sent when we succeed
					if (dbDoc && dbDoc._id) {
						try {
							// delete DB record after successful send
							await WebhookQueueModel.findByIdAndDelete(dbDoc._id);
						} catch (e) { logger.debug('Failed to remove webhook DB record after send', String(e)); }
					}
					resolve(res);
				},
				reject: async (err?: unknown) => {
					// update db doc as failed
					if (dbDoc && dbDoc._id) {
						try {
							await WebhookQueueModel.findByIdAndUpdate(dbDoc._id, { $set: { status: 'failed', lastError: String(err), updatedAt: new Date() }, $inc: { attempts: 1 } });
						} catch (e) { logger.debug('Failed to mark webhook failed', String(e)); }
					}
					reject(err);
				}
			});
			// update queue length metric after enqueue
			try { webhookQueueLength.set({ webhookId: id }, q.length); } catch (e) { /* ignore */ }
			// kick off processor
			void processQueue(id, token);
		})().catch(reject);
	});
}

export function clearWebhookCache() {
	// Destroys clients and queues (useful for tests)
	for (const client of clients.values()) {
		try {
			client.destroy();
		} catch (e: unknown) {
			// log at debug level so we don't swallow unexpected errors silently
			if (e instanceof Error) {
				logger.debug('Failed to destroy webhook client ', e.message + e.stack);
			}
		}
	}
	clients.clear();
	queues.clear();
	processing.clear();
}

export default { enqueueWebhook, clearWebhookCache };
