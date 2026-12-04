import { InjuryModel } from '../src/database/models/injury';
import { closeSqliteDatabase, openSqliteDatabase } from '../src/database/sqliteConnection';
import { deleteExpiredInjuries } from '../src/services/injuryCleanup';

describe('injury cleanup', () => {
	let originalTtl: string | undefined;
	let originalRemoveEmpty: string | undefined;

	beforeAll(() => {
		openSqliteDatabase(':memory:');
	});

	afterAll(() => {
		closeSqliteDatabase();
	});

	beforeEach(async () => {
		originalTtl = process.env.INJURY_TTL_MS;
		originalRemoveEmpty = process.env.INJURY_REMOVE_EMPTY;
		delete process.env.INJURY_TTL_MS;
		delete process.env.INJURY_REMOVE_EMPTY;
		await InjuryModel.deleteMany({});
	});

	afterEach(() => {
		if (originalTtl === undefined) delete process.env.INJURY_TTL_MS;
		else process.env.INJURY_TTL_MS = originalTtl;
		if (originalRemoveEmpty === undefined) delete process.env.INJURY_REMOVE_EMPTY;
		else process.env.INJURY_REMOVE_EMPTY = originalRemoveEmpty;
	});

	test('removes injuries older than TTL', async () => {
		// create one document with an old injury and a recent injury
		const now = Date.now();
		const oldTimestamp = now - 1000 * 60 * 60 * 24 * 10; // 10 days ago
		const recentTimestamp = now - 1000 * 60 * 60; // 1 hour ago

		await InjuryModel.create({
			participantName: 'tester', injuries: [
				{ severity: 'high', duration: 10, description: 'old', timestamp: oldTimestamp },
				{ severity: 'low', duration: 5, description: 'recent', timestamp: recentTimestamp }
			]
		});

		// set TTL to 7 days
		process.env.INJURY_TTL_MS = String(7 * 24 * 60 * 60 * 1000);

		await deleteExpiredInjuries();

		const docs = await InjuryModel.find({});
		expect(docs).toHaveLength(1);
		expect(docs[0].injuries).toHaveLength(1);
		expect(docs[0].injuries[0].description).toBe('recent');
	});

	test('removes documents left empty only when explicitly configured', async () => {
		const now = Date.now();
		await InjuryModel.create([
			{
				participantName: 'expired-only',
				injuries: [{ severity: 'high', duration: 10, description: 'expired', timestamp: now - 10 * 24 * 60 * 60 * 1000 }],
			},
			{
				participantName: 'still-injured',
				injuries: [{ severity: 'low', duration: 5, description: 'recent', timestamp: now - 60 * 60 * 1000 }],
			},
		]);
		process.env.INJURY_TTL_MS = String(7 * 24 * 60 * 60 * 1000);
		process.env.INJURY_REMOVE_EMPTY = 'true';

		await deleteExpiredInjuries();

		const docs = await InjuryModel.find({});
		expect(docs).toHaveLength(1);
		expect(docs[0]).toMatchObject({
			participantName: 'still-injured',
			injuries: [{ description: 'recent' }],
		});
	});
});
