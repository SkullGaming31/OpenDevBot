import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

describe('EventSub subscriptions page startup refresh', () => {
	afterEach(() => {
		jest.useRealTimers();
	});

	it('retries an empty startup response and renders subscriptions when they appear', async () => {
		jest.useFakeTimers();
		const script = fs.readFileSync(path.join(process.cwd(), 'public', 'assets', 'js', 'admin-eventsubs.js'), 'utf8');
		const elements = new Map<string, { value: string; textContent: string; handlers: Record<string, () => void>; addEventListener(event: string, handler: () => void): void }>();
		const getElement = (id: string) => {
			let element = elements.get(id);
			if (!element) {
				element = {
					value: '',
					textContent: '',
					handlers: {},
					addEventListener(event, handler) { this.handlers[event] = handler; },
				};
				elements.set(id, element);
			}
			return element;
		};
		const bodyRows: unknown[] = [];
		const tbody = {
			set innerHTML(_value: string) { bodyRows.length = 0; },
			appendChild(row: unknown) { bodyRows.push(row); },
		};
		const readyHandlers: Array<() => void> = [];
		const document = {
			addEventListener: (_event: string, handler: () => void) => readyHandlers.push(handler),
			getElementById: getElement,
			querySelector: () => tbody,
			createElement: () => ({ textContent: '', className: '', appendChild() {} }),
		};
		const fetch = jest.fn()
			.mockResolvedValueOnce({ ok: true, json: async () => ({ total: 0, items: [] }) })
			.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					total: 1,
					items: [{ subscriptionId: 'sub-1', authUserId: 'user-1', present: true }],
				}),
			});

		vm.runInNewContext(script, {
			document,
			localStorage: { getItem: () => 'test-token', setItem: jest.fn() },
			fetch,
			setTimeout,
			clearTimeout,
		});
		readyHandlers[0]();
		await jest.advanceTimersByTimeAsync(0);

		expect(fetch).toHaveBeenCalledTimes(1);
		expect(getElement('summary').textContent).toContain('checking again');

		await jest.advanceTimersByTimeAsync(10_000);

		expect(fetch).toHaveBeenCalledTimes(2);
		expect(getElement('summary').textContent).toBe('Total: 1');
		expect(bodyRows).toHaveLength(1);
	});
});
