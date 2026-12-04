import client from 'prom-client';
import { Request, Response, NextFunction } from 'express';
import { getSqliteDatabase } from '../database/sqliteConnection';

// Create a registry so we can register custom metrics without polluting global
const register = new client.Registry();

// Default process metrics
client.collectDefaultMetrics({ register });

// Custom metrics
export const webhookAttempts = new client.Counter({
	name: 'opendevbot_webhook_attempts_total',
	help: 'Total webhook send attempts',
	labelNames: ['provider', 'status'] as const,
});

export const webhookQueueLength = new client.Gauge({
	name: 'opendevbot_webhook_queue_length',
	help: 'Current length of the webhook in-memory queue',
	labelNames: ['webhookId'] as const,
});

export const webhookFailureStreak = new client.Gauge({
	name: 'opendevbot_webhook_failure_streak',
	help: 'Consecutive failures observed for a specific webhook',
	labelNames: ['webhookId'] as const,
});

export const webhookFailureAlerts = new client.Counter({
	name: 'opendevbot_webhook_failure_alerts_total',
	help: 'Total number of webhook failure alerts emitted after repeated failures',
	labelNames: ['webhookId'] as const,
});

export const eventSubRetries = new client.Counter({
	name: 'opendevbot_eventsub_retries_total',
	help: 'Total EventSub resubscribe retry attempts',
	labelNames: ['authUserId'] as const,
});

export const tokenRefreshes = new client.Counter({
	name: 'opendevbot_token_refreshes_total',
	help: 'Total token refresh operations',
	labelNames: ['userId', 'result'] as const,
});

export const dbUp = new client.Gauge({
	name: 'opendevbot_db_up',
	help: 'SQLite connectivity (1 = up, 0 = down)',
});

// Register metrics individually (avoid TS label-name incompatibilities)
// `prom-client` typing for registerMetric can be picky about generics; cast via `unknown` to avoid `any`.
register.registerMetric(webhookAttempts as unknown as client.Counter<string>);
register.registerMetric(eventSubRetries as unknown as client.Counter<string>);
register.registerMetric(tokenRefreshes as unknown as client.Counter<string>);
register.registerMetric(dbUp as unknown as client.Gauge<string>);
register.registerMetric(webhookQueueLength as unknown as client.Gauge<string>);
register.registerMetric(webhookFailureStreak as unknown as client.Gauge<string>);
register.registerMetric(webhookFailureAlerts as unknown as client.Counter<string>);

// Health check helpers
/** Report whether the process can access its already-open SQLite connection. */
export async function getDbHealth(): Promise<boolean> {
	try {
		getSqliteDatabase();
		return true;
	} catch {
		return false;
	}
}

export function metricsHandler(): (req: Request, res: Response, next?: NextFunction) => Promise<void> {
	return async (_req: Request, res: Response, _next?: NextFunction) => {
		try {
			// update db gauge
			const healthy = await getDbHealth();
			dbUp.set(healthy ? 1 : 0);

			res.set('Content-Type', register.contentType);
			const body = await register.metrics();
			res.send(body);
		} catch (err) {
			res.status(500).send('Error collecting metrics');
		}
	};
}

export function healthHandler() {
	return async (_req: Request, res: Response, _next?: NextFunction) => {
		const healthy = await getDbHealth();
		if (!healthy) return res.status(500).json({ status: 'unhealthy', db: false });
		return res.json({ status: 'ok', db: true });
	};
}

export function readyHandler() {
	return async (_req: Request, res: Response, _next?: NextFunction) => {
		const healthy = await getDbHealth();
		if (!healthy) return res.status(503).json({ ready: false });
		return res.json({ ready: true });
	};
}

export default register;
