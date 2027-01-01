import { useInMemorySqliteDatabase } from "./sqliteTestSetup";
import request from "supertest";
const mockSend = jest.fn().mockResolvedValue({ id: "test" });
jest.mock("discord.js", () => ({ ...jest.requireActual("discord.js"), WebhookClient: jest.fn(() => ({ send: mockSend, destroy: jest.fn() })) }));
useInMemorySqliteDatabase();
const testAdminToken = "queue-test-key";
beforeEach(() => {
	// The admin middleware prefers ADMIN_API_TOKEN over the desktop fallback.
	jest.replaceProperty(process, "env", {
		...process.env,
		ADMIN_API_TOKEN: testAdminToken,
		ENVIRONMENT: "dev",
		DISCORD_WEBHOOK_DRY_RUN: "false",
		DISCORD_WEBHOOK_RATE_MS: "1",
		DEV_DISCORD_TWITCH_ACTIVITY_ID: "example",
		DEV_DISCORD_TWITCH_ACTIVITY_TOKEN: "fake",
	});
	mockSend.mockClear();
});
afterEach(() => { jest.restoreAllMocks(); });
test("restores entire persistent queue after startup", async () => {
	const Queue = (await import("../src/database/models/webhookQueue")).default;
	for (let i = 0; i < 205; i++)
		await Queue.create({ webhookId: "example", token: "fake", status: "pending", payload: { content: "simulated" } });
	const q = await import("../src/Discord/webhookQueue");
	jest.useFakeTimers();
	try {
		await Promise.all([q.initializeWebhookQueue(), q.initializeWebhookQueue()]);
		await jest.advanceTimersByTimeAsync(300000);
		expect([mockSend.mock.calls.length, await Queue.countDocuments({ status: "pending" })]).toEqual([205, 0]);
	}
	finally {
		jest.useRealTimers();
		q.clearWebhookCache();
	}
});
test("runtime requeue dispatches the failed item", async () => {
	const Queue = (await import("../src/database/models/webhookQueue")).default;
	const q = await import("../src/Discord/webhookQueue");
	await q.initializeWebhookQueue();
	const row = await Queue.create({ webhookId: "example", token: "fake", status: "failed", payload: { content: "simulated" } });
	const app = (await import("../src/util/createApp")).default();
	const result = await request(app).post("/api/v1/admin/webhooks/requeue").set("x-admin-token", testAdminToken).send({ ids: [row._id] }).expect(200);
	expect(result.body.matched).toBe(1);
	await new Promise(resolve => setTimeout(resolve, 100));
	expect([mockSend.mock.calls.length, await Queue.countDocuments({ status: "pending" })]).toEqual([1, 0]);
});
test("fresh enqueue completes through the mock worker", async () => {
	const q = await import("../src/Discord/webhookQueue");
	await q.enqueueWebhook("example", "fake", { content: "simulated" });
	expect(q.activityWebhookHealth()).toMatchObject({ configured: true, paused: false, last: { success: true }, failures: 0 });
	expect(mockSend).toHaveBeenCalledTimes(1);
	q.clearWebhookCache();
});

test('a rejected restored send records one failure and leaves dry runs alone', async () => {
	const Queue = (await import('../src/database/models/webhookQueue')).default;
	const q = await import('../src/Discord/webhookQueue');
	for (const dryRun of [true, false]) {
		await Queue.create({ webhookId: 'example', token: 'fake', status: 'pending', payload: 'test', dryRun });
	}
	jest.useFakeTimers();
	try {
		mockSend.mockRejectedValueOnce(new Error('offline'));
		await q.initializeWebhookQueue();
		await jest.advanceTimersByTimeAsync(100);
		expect(mockSend).toHaveBeenCalledTimes(1);
		expect(q.activityWebhookHealth()).toMatchObject({ last: { success: false }, failures: 1 });
		expect(await Queue.findOne({ status: 'failed' })).toMatchObject({ attempts: 1 });
		expect(await Queue.countDocuments({ dryRun: true, status: 'pending' })).toBe(1);
	} finally {
		jest.useRealTimers();
		q.clearWebhookCache();
	}
});
