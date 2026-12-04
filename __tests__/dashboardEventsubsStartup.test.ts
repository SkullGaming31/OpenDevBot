import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

describe('dashboard EventSub startup loading', () => {
	afterEach(() => {
		jest.useRealTimers();
	});

	it('retries an empty first load and displays subscriptions when they are created', async () => {
		jest.useFakeTimers();
		const html = fs.readFileSync(path.join(process.cwd(), 'public', 'admin', 'dashboard.html'), 'utf8');
		const start = html.indexOf('        // ---- EventSub subscriptions panel state + loader');
		const end = html.indexOf('        async function resetEventSubs()', start);
		if (start < 0 || end < 0) throw new Error('Dashboard EventSub loader not found');
		const fetch = jest.fn()
			.mockResolvedValueOnce({ total: 0, items: [] })
			.mockResolvedValueOnce({
				total: 1,
				items: [{ subscriptionId: 'sub-1', authUserId: 'user-1', present: true }],
			});
		const state = vm.runInNewContext(`(function () {
			${html.slice(start, end)}
			return { esItems, eventSubWaitingForStartup, loadEventSubs };
		})()`, {
			ref: (value: unknown) => ({ value }),
			computed: (getter: () => unknown) => ({ get value() { return getter(); } }),
			hasBridge: true,
			window: { adminApi: { fetch } },
			setTimeout,
			clearTimeout,
			console: { debug: jest.fn() },
		}) as {
			esItems: { value: Array<{ subscriptionId: string }> };
			eventSubWaitingForStartup: { value: boolean };
			loadEventSubs: () => Promise<void>;
		};

		await state.loadEventSubs();

		expect(fetch).toHaveBeenCalledTimes(1);
		expect(state.eventSubWaitingForStartup.value).toBe(true);

		await jest.advanceTimersByTimeAsync(10_000);

		expect(fetch).toHaveBeenCalledTimes(2);
		expect(state.esItems.value).toEqual([
			expect.objectContaining({ subscriptionId: 'sub-1' }),
		]);
		expect(state.eventSubWaitingForStartup.value).toBe(false);
	});
});
