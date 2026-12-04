import { jest } from '@jest/globals';
import type { ChatMessage } from '../../src/twitch/types';

describe('warframe command', () => {
	beforeEach(() => {
		jest.resetModules();
	});

	test('responds to about in the normalized channel name', async () => {
		const say = jest.fn();
		jest.doMock('../../src/chat', () => ({
			getChatClient: async () => ({ say }),
		}));
		jest.doMock('../../src/api/userApiClient', () => ({
			getUserApi: async () => ({}),
		}));

		const command = (await import('../../src/Commands/Information/warframe')).default;
		const msg: ChatMessage = {
			id: 'message-id',
			channelId: '31124455',
			channelName: 'canadiendragon',
			text: '!warframe about',
			userInfo: {
				userId: 'user-id',
				userName: 'tester',
				displayName: 'Tester',
				isMod: false,
				isBroadcaster: false,
				isSubscriber: false,
				isVip: false,
				isFounder: false,
				isFirstMessage: false,
			},
		};

		await command.execute('canadiendragon', 'tester', ['about'], '!warframe about', msg);

		expect(say).toHaveBeenCalledWith(
			'canadiendragon',
			'Warframe is a free-to-play action role-playing third-person shooter multiplayer online game developed and published by Digital Extremes.',
		);
	});
});
