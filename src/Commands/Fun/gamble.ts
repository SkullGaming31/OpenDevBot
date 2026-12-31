import { readSettings } from '../../services/controlRoom';
import type { ChatMessage } from '../../twitch/types';
import { randomInt } from 'node:crypto';
import { getChatClient } from '../../chat';
import balanceAdapter from '../../services/balanceAdapter';
import { getEconomyCurrencyName } from '../../services/economyCurrency';
import { Command } from '../../interfaces/Command';
import logger from '../../util/logger';


const gamble: Command = {
	name: 'gamble',
	description: 'Gamble your balance and have a chance to win more',
	usage: '!gamble <amount>',
	/**
	 * Executes the gamble command.
	 * 
	 * @param channel - The channel where the command was issued.
	 * @param user - The user who issued the command.
	 * @param args - The command arguments, which may include an amount to gamble.
	 * @param text - The full text of the chat message.
	 * @param msg - The chat message object containing metadata and user information.
	 * 
	 * The function retrieves the user from the database, checks if the user has enough coins to gamble,
	 * performs the gambling logic, and updates the user's balance accordingly. If the user wins, the function
	 * sends a message to the chat with the winnings. If the user loses, the function sends a message with the
	 * amount lost. The function also saves the updated user information back to the database.
	 */
	execute: async (channel: string, user: string, args: string[], text: string, msg: ChatMessage) => {
		void text;
		const chatClient = await getChatClient();

		const username = user.toLowerCase();
		void username;
		const channelId = msg.channelId;
		void channelId;
		const userKey = msg.userInfo.userId ?? msg.userInfo.userName;
		try {
			// Retrieve or create the bank account for this user via the balance adapter
			let acct;
			try {
				acct = await balanceAdapter.getOrCreate(userKey, msg.userInfo.userName);
			} catch (error) {
				logger.error('Error retrieving account via balanceAdapter:', error);
				await chatClient.say(channel, 'An error occurred while retrieving your account.');
				return;
			}

			if (!acct || acct.balance === undefined) {
				await chatClient.say(channel, 'Could not find your account or balance. Try again later.');
				return;
			}

			// Ensure an amount argument was provided
			if (!args || !args[0]) {
				return chatClient.say(channel, `Please provide an amount to gamble. Usage: ${gamble.usage}`);
			}

			// Extract the amount from the command arguments
			let amount: number;

			if (args[0] === 'all') {
				// Gamble all wallet funds
				amount = Math.max(0, acct?.balance?.wallet ?? 0); // Ensure amount is positive
			} else if (args[0].endsWith('%')) {
				// Gamble a percentage of the balance
				const percentage = Number(args[0].slice(0, -1));
				if (!Number.isInteger(percentage) || percentage < 0 || percentage > 100) {
					return chatClient.say(channel, `Please provide a valid percentage for gambling. Usage: ${gamble.usage}`);
				}
				amount = Math.floor((acct?.balance?.wallet ?? 0) * (percentage / 100));
			} else {
				// Gamble a specific amount
				amount = Number(args[0]);
			}
			if (!Number.isSafeInteger(amount) || amount <= 0) {
				return chatClient.say(channel, `Please provide a valid amount greater than 0 for gambling. Usage: ${gamble.usage}`);
			}

			const { minBet, maxBet, multiplier, winPercent } = readSettings().config.economy;
			if (amount < minBet || (maxBet && amount > maxBet) || !Number.isSafeInteger(amount * multiplier)) {
				return chatClient.say(channel, 'Wager outside the allowed range. Minimum ' + minBet + (maxBet ? ', maximum ' + maxBet : '') + '.');
			}
			// Attempt to debit the wager from the user's wallet first
			const debited = await balanceAdapter.debitWallet(userKey, amount, msg.userInfo.userName, msg.channelId);
			if (!debited) {
				const currencyName = await getEconomyCurrencyName();
				return chatClient.say(channel, `You do not have enough ${currencyName} to gamble.`);
			}

			// Perform the gambling logic
			const isWin = randomInt(1, 101) <= winPercent;
			const currencyName = await getEconomyCurrencyName();
			if (isWin) {
				const winnings = amount * multiplier;
				await balanceAdapter.creditWallet(userKey, winnings, msg.userInfo.userName, msg.channelId);
				await chatClient.say(channel, `Congratulations ${user}! You won ${winnings} ${currencyName}.`);
			} else {
				await chatClient.say(channel, `${user}, better luck next time! You lost ${amount} ${currencyName}.`);
				// losing path: stake was already debited, nothing more to do
			}
		} catch (error) {
			logger.error('Error saving user information:', error);
			await chatClient.say(channel, 'An error occurred while updating user information.');
		}
	},
};

export default gamble;