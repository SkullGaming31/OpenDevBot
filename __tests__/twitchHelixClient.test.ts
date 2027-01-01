import { TwitchApiClient } from '../src/twitch/helixClient';

jest.mock('../src/auth/authProvider', () => {
	const auth = { getAccessToken: jest.fn(async () => 'test-access-token') };
	return { getAuthProvider: async () => auth };
});
import { getAuthProvider } from '../src/auth/authProvider';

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

	test.each(['subscriber', 'vip', 'moderator'] as const)('batches %s rewards using only broadcaster credentials', async role => {
		const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: [{ user_id: '22' }] })));
		const api = await TwitchApiClient.create();
		expect(await api.getChatterRoleIds(role, '123', ['22', '33'])).toEqual(['22']);
		expect((await getAuthProvider()).getAccessToken).toHaveBeenLastCalledWith('123', true);
		const url = new URL(String(fetchMock.mock.calls[0][0]));
		expect(url.searchParams.getAll('user_id')).toEqual(['22', '33']);
		expect(url.searchParams.get('broadcaster_id')).toBe('123');
		expect(await api.getChatterRoleIds(role, '123', [])).toEqual([]);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test('uses the broadcaster token for moderator lookups', async () => {
		const moderatorResponse = () => new Response(JSON.stringify({
			data: [{ user_id: '659523613', user_login: 'opendevbot', user_name: 'OpenDevBot' }],
		}));
		const fetchMock = jest.spyOn(global, 'fetch')
			.mockResolvedValueOnce(moderatorResponse())
			.mockResolvedValueOnce(moderatorResponse());
		const auth = await getAuthProvider();
		jest.mocked(auth.getAccessToken).mockClear();
		const api = await TwitchApiClient.create();

		await expect(api.moderation.checkUserMod('31124455', '659523613')).resolves.toBe(true);
		await api.moderation.getModerators('31124455', { userId: '659523613' });

		expect(auth.getAccessToken).toHaveBeenNthCalledWith(1, '31124455', true);
		expect(auth.getAccessToken).toHaveBeenNthCalledWith(2, '31124455', true);
		for (const [request] of fetchMock.mock.calls) {
			const url = new URL(String(request));
			expect(url.searchParams.get('broadcaster_id')).toBe('31124455');
			expect(url.searchParams.has('moderator_id')).toBe(false);
		}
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
