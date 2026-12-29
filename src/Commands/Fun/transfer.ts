import type { ChatMessage } from '../../twitch/types';
import { getUserApi } from '../../api/userApiClient';
import { getChatClient } from '../../chat';
import balanceAdapter from '../../services/balanceAdapter';
import { getEconomyCurrencyName } from '../../services/economyCurrency';
import { Command } from '../../interfaces/Command';
import logger from '../../util/logger';

const transfer: Command = {
	name: 'transfer',
	description: 'Transfer money to another person',
	usage: '!transfer [@name] [amount]',
	/**
	 * Transfer gold from one user to another.
	 *
	 * @remarks
	 * This command will decrement the sender's balance and increment the recipient's balance.
	 * It will also perform some error checking to ensure that the sender has enough gold
	 * and that the recipient exists.
	 *
	 * @param channel - The channel where the command was issued.
	 * @param user - The user who issued the command.
	 * @param args - The command arguments, which should include the recipient and amount.
	 * @param text - The full text of the message.
	 * @param msg - The chat message object containing metadata and user information.
	 */
	execute: async (channel: string, user: string, args: string[], text: string, msg: ChatMessage) => {
		void text;
		try {
			const chatClient = await getChatClient();
			const recipient = args[0]?.replace(/^@/, '').toLowerCase();
			const parsedAmount = Number(args[1]);
			if (!recipient) return chatClient.say(channel, `Usage: ${transfer.usage}`);
			if (!Number.isSafeInteger(parsedAmount)) return chatClient.say(channel, `@${user}, please specify a valid amount.`);
			if (parsedAmount <= 0) return chatClient.say(channel, `@${user}, you can only transfer positive amounts.`);

			try {
				const target = await (await getUserApi()).users.getUserByName(recipient);
				if (!target?.id) return chatClient.say(channel, 'Recipient not found.');
				await balanceAdapter.transfer(msg.userInfo.userId || user, target.id, parsedAmount, user, recipient);
				const currencyName = await getEconomyCurrencyName();
				await chatClient.say(channel, `@${user}, you have transferred ${parsedAmount} ${currencyName} to ${recipient}.`);
			} catch (err: unknown) {
				const message = err instanceof Error ? err.message : String(err);
				await chatClient.say(channel, `@${user}, transfer failed: ${message}`);
			}

		} catch (error) {
			logger.error(error);
		}
	}
};
export default transfer;