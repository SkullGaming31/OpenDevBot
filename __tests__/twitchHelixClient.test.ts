import { TwitchApiClient } from '../src/twitch/helixClient';

jest.mock('../src/auth/authProvider', () => ({
	getAuthProvider: async () => ({ getAccessToken: async () => 'test-access-token' }),
}));

describe('native Twitch Helix client', () => {
	const environment = process.env as Record<string, string | undefined>;
	const previousClientId = environment.TWITCH_CLIENT_ID;

	beforeEach(() => {
		environment.TWITCH_CLIENT_ID = 'test-client-id';
	});

	afterEach(() => {
		jest.restoreAllMocks();
		jest.useRealTimers();
		if (previousClientId === undefined) delete environment.TWITCH_CLIENT_ID;
		else environment.TWITCH_CLIENT_ID = previousClientId;
	});

	test('sends authenticated Helix requests and normalizes user DTOs', async () => {
		const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
			data: [{
				id: '123',
				login: 'sample',
				display_name: 'Sample',
				profile_image_url: 'https://example.test/avatar.png',
				created_at: '2020-01-01T00:00:00Z',
			}],
		})));
		const api = await TwitchApiClient.create();

		await expect(api.users.getUserById('123')).resolves.toMatchObject({
			id: '123',
			name: 'sample',
			displayName: 'Sample',
			profilePictureUrl: 'https://example.test/avatar.png',
		});
		const [request, options] = fetchMock.mock.calls[0];
		expect(String(request)).toBe('https://api.twitch.tv/helix/users?id=123');
		expect((options?.headers as Record<string, string>)['Client-Id']).toBe('test-client-id');
		expect((options?.headers as Record<string, string>).Authorization).toBe('Bearer test-access-token');
	});

	test('surfaces Helix API failures with status and response details', async () => {
		jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({ message: 'missing scope' }), { status: 403 }));
		const api = await TwitchApiClient.create();

		await expect(api.users.getUserByName('sample')).rejects.toThrow('Twitch Helix GET /users failed (403): missing scope');
	});

	test.each(['retry-after', 'ratelimit-reset'])('does not retry a 429 before a long %s window', async headerName => {
		jest.useFakeTimers();
		const headers: Record<string, string> = headerName === 'retry-after'
			? { 'retry-after': '60' }
			: { 'ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 60) };
		const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(
			JSON.stringify({ message: 'rate limited' }),
			{ status: 429, headers },
		));
		const api = await TwitchApiClient.create();
		const request = api.users.getUserByName('sample');
		const rejection = expect(request).rejects.toThrow('Twitch Helix GET /users failed (429): rate limited');

		await jest.advanceTimersByTimeAsync(0);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(jest.getTimerCount()).toBe(0);
		await rejection;
	});

	test('deletes EventSub subscriptions by ID with the authenticated user', async () => {
		const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
		const api = await TwitchApiClient.create();

		await api.deleteEventSubSubscription('subscription-123', '31124455');

		const [request, options] = fetchMock.mock.calls[0];
		expect(String(request)).toBe('https://api.twitch.tv/helix/eventsub/subscriptions?id=subscription-123');
		expect(options?.method).toBe('DELETE');
		expect((options?.headers as Record<string, string>).Authorization).toBe('Bearer test-access-token');
	});
});
