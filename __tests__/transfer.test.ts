import balanceAdapter from '../src/services/balanceAdapter';
import transferCommand from '../src/Commands/Fun/transfer';

jest.mock('../src/services/balanceAdapter');
jest.mock('../src/chat', () => ({ getChatClient: jest.fn().mockResolvedValue({ say: jest.fn() }) }));
jest.mock('../src/api/userApiClient', () => ({ getUserApi: jest.fn().mockResolvedValue({ users: { getUserByName: jest.fn().mockResolvedValue({ id: '456' }) } }) }));


describe('transfer command (unit)', () => {
	beforeEach(() => jest.clearAllMocks());

	test('calls balanceAdapter.transfer with parsed args', async () => {
		const mockTransfer = jest.spyOn(balanceAdapter, 'transfer').mockResolvedValue({} as any);

		const channel = '#test';
		const user = 'sender';
		const args = ['@recipient', '50'];
		const text = '!transfer @recipient 50';
		const msg: any = { userInfo: { userId: '123', userName: 'sender' }, channelId: '1' };

		await transferCommand.execute(channel, user, args, text, msg);

		expect(mockTransfer).toHaveBeenCalledWith('123', '456', 50, 'sender', 'recipient');
	});
});
