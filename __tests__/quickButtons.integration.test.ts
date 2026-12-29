import request from 'supertest';
import createApp from '../src/util/createApp';
import DashboardSettings from '../src/database/models/dashboardSettings';
import { useInMemorySqliteDatabase } from './sqliteTestSetup';

useInMemorySqliteDatabase();
const path = '/api/v1/admin/quick-buttons';
const button = { id: 'a', name: 'Hello', message: 'Welcome' };

test('only one dashboard can save a given revision, including legacy settings', async () => {
	const token = process.env.ADMIN_API_TOKEN || 'test-token';
	const api = request(createApp({ localAdminToken: token }));
	const headers = { 'x-admin-token': token };
	await DashboardSettings.create({ _id: 'quick-buttons', quickButtons: [button] });
	const first = await api.get(path).set(headers).expect(200);
	expect(first.body.revision).toBe(0);
	const save = (message: string) => api.put(path).set(headers).send({
		revision: first.body.revision, buttons: [{ ...button, message }],
	});
	const responses = await Promise.all([save('one'), save('two')]);
	expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
	const latest = await api.get(path).set(headers).expect(200);
	expect(latest.body.revision).toBe(1);
	expect(latest.body.buttons).toEqual(responses.find(r => r.status === 200)?.body.buttons);
});

test('new settings require a revision and validate the entire list', async () => {
	const token = process.env.ADMIN_API_TOKEN || 'test-token';
	const api = request(createApp({ localAdminToken: token }));
	const put = (body: object) => api.put(path).set('x-admin-token', token).send(body);
	await put({ buttons: [] }).expect(409);
	await put({ revision: 0, buttons: [button, button] }).expect(400);
	await put({ revision: 0, buttons: [button] }).expect(200);
	await put({ revision: 0, buttons: [] }).expect(409);
	await put({ revision: 1, buttons: [] }).expect(200);
});

test('a stale send fails before reaching Twitch', async () => {
	const original = process.env.ENABLE_CHAT;
	process.env.ENABLE_CHAT = 'true';
	try {
		const token = process.env.ADMIN_API_TOKEN || 'test-token';
		const api = request(createApp({ localAdminToken: token }));
		await DashboardSettings.create({ _id: 'quick-buttons', revision: 2, quickButtons: [button] });
		const response = await api.post(path + '/a/send').set('x-admin-token', token).send({ revision: 1 }).expect(409);
		expect(response.body.conflict).toBe(true);
	} finally {
		if (original === undefined) delete process.env.ENABLE_CHAT;
		else process.env.ENABLE_CHAT = original;
	}
});

test('Quick Buttons enforce the IRC byte limit on save and on legacy sends', async () => {
	const token = process.env.ADMIN_API_TOKEN || 'test-token';
	const api = request(createApp({ localAdminToken: token }));
	const headers = { 'x-admin-token': token };
	const save = (message: string) => api.put(path).set(headers).send({ revision: 0, buttons: [{ ...button, message }] });
	await save('a'.repeat(500)).expect(400);
	await save('😀'.repeat(113)).expect(400);
	await save('😀'.repeat(112) + 'ab').expect(200);
	await DashboardSettings.findByIdAndUpdate('quick-buttons', { $set: { quickButtons: [{ ...button, message: 'a'.repeat(500) }] } });
	const original = process.env.ENABLE_CHAT;
	process.env.ENABLE_CHAT = 'true';
	try {
		await api.post(path + '/a/send').set(headers).send({ revision: 1 }).expect(400);
	} finally {
		if (original === undefined) delete process.env.ENABLE_CHAT;
		else process.env.ENABLE_CHAT = original;
	}
});

test('multiple oversized legacy buttons can be repaired one at a time', async () => {
	const token = process.env.ADMIN_API_TOKEN || 'test-token';
	const api = request(createApp({ localAdminToken: token }));
	const legacy = { ...button, message: 'x'.repeat(500) };
	const other = { ...legacy, id: 'b' };
	await DashboardSettings.create({ _id: 'quick-buttons', quickButtons: [legacy, other] });
	const save = (buttons: typeof button[], revision: number) => api.put(path).set('x-admin-token', token).send({ revision, buttons });
	await save([button, other], 0).expect(200);
	await save([button, { ...other, message: 'x'.repeat(480) }], 1).expect(400);
	await save([button, { ...other, message: 'short' }], 1).expect(200);
});
