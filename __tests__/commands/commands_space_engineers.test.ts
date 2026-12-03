import { jest } from '@jest/globals';
import type { ChatMessage } from '../../src/twitch/types';

describe('spaceengineers command', () => {
	beforeEach(() => {
		jest.resetModules();
	});

	test('responds in the normalized channel name', async () => {
		const say = jest.fn();
		jest.doMock('../../src/chat', () => ({
			getChatClient: async () => ({ say }),
		}));

		const command = (await import('../../src/Commands/Information/space-engineers')).default;
		const msg: ChatMessage = {
			id: 'message-id',
			channelId: '31124455',
			channelName: 'canadiendragon',
			text: '!spaceengineers',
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

		await command.execute('canadiendragon', 'tester', [], '!spaceengineers', msg);

		expect(say).toHaveBeenCalledWith(
			'canadiendragon',
			expect.stringContaining('Space Engineers is a sandbox game'),
		);
	});
});
