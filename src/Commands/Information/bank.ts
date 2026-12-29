import type { ChatMessage } from '../../twitch/types';
import { getChatClient } from '../../chat';
import { Command } from '../../interfaces/Command';
import * as economyService from '../../services/economyService';
import { resolveAccountId } from '../../services/accountIdentity';

const bank: Command = {
	name: 'bank',
	description: 'Bank operations: balance, deposit, withdraw, transfer',
	usage: '!bank <balance|deposit|withdraw|transfer> [args] ',
	cooldown: 2,
	execute: async (channel: string, user: string, args: string[], text: string, msg: ChatMessage) => {
		void text;
		const chatClient = await getChatClient();
		const username = user.toLowerCase();
		const sub = args[0]?.toLowerCase() || 'balance';

		try {
			const resolveKey = (name: string) => resolveAccountId(name, name === username ? msg.userInfo?.userId : undefined);
			if (sub === 'balance') {
				const target = args[1]?.replace(/^@/, '').toLowerCase() || username;
				const acct = await economyService.getOrCreateAccount(resolveKey(target));
				return chatClient.say(channel, `@${user}, bank: ${acct.balance.bank} | wallet: ${acct.balance.wallet}`);
			}

			if (sub === 'deposit') {
				// usage: !bank deposit 100 [target]
				const amount = Number(args[1]);
				if (!amount || amount <= 0) return chatClient.say(channel, `@${user}, invalid amount.`);
				const target = args[2] ? args[2].replace(/^@/, '').toLowerCase() : username;

				// If depositing to someone else, require moderator
				if (target !== username && !msg.userInfo?.isMod && !msg.userInfo?.isBroadcaster) {
					return chatClient.say(channel, `@${user}, you don't have permission to deposit into other accounts.`);
				}

				const key = resolveKey(target);

				// If user is depositing from their wallet into their bank
				if (target === username) {
					try {
						economyService.moveBankFunds(key, amount, 'deposit');
						return chatClient.say(channel, `@${user}, deposited ${amount} to your bank.`);
					} catch (err: unknown) {
						const message = err instanceof Error ? err.message : String(err);
						return chatClient.say(channel, `@${user}, deposit failed: ${message}`);
					}
				} else {
					// Moderator depositing into another user's bank (no wallet deduction)
					await economyService.deposit(key, amount);
					return chatClient.say(channel, `@${user}, deposited ${amount} to ${target}.`);
				}
			}

			if (sub === 'withdraw') {
				// usage: !bank withdraw 50 [target]
				const amount = Number(args[1]);
				if (!amount || amount <= 0) return chatClient.say(channel, `@${user}, invalid amount.`);
				const target = args[2] ? args[2].replace(/^@/, '').toLowerCase() : username;

				// If withdrawing from someone else, require moderator
				if (target !== username && !msg.userInfo?.isMod && !msg.userInfo?.isBroadcaster) {
					return chatClient.say(channel, `@${user}, you don't have permission to withdraw from other accounts.`);
				}

				try {
					const key = resolveKey(target);
					economyService.moveBankFunds(key, amount, 'withdraw');
					return chatClient.say(channel, `@${user}, withdrew ${amount} from bank and added to wallet.`);
				} catch (err: unknown) {
					const message = err instanceof Error ? err.message : String(err);
					return chatClient.say(channel, `@${user}, failed to withdraw: ${message}`);
				}
			}

			if (sub === 'transfer') {
				// usage: !bank transfer @target 25
				const rawTarget = args[1];
				const amount = Number(args[2]);
				if (!rawTarget || !amount || amount <= 0) return chatClient.say(channel, `@${user}, usage: !bank transfer @user amount`);
				const target = rawTarget.replace(/^@/, '').toLowerCase();
				try {
					const fromKey = resolveKey(username);
					const toKey = resolveKey(target);
					await economyService.transfer(fromKey, toKey, amount);
					return chatClient.say(channel, `@${user}, transferred ${amount} to ${target}.`);
				} catch (err: unknown) {
					const message = err instanceof Error ? err.message : String(err);
					return chatClient.say(channel, `@${user}, transfer failed: ${message}`);
				}
			}

			return chatClient.say(channel, `@${user}, unknown subcommand. ${bank.usage}`);
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			return chatClient.say(channel, `@${user}, error: ${message}`);
		}
	}
};

export default bank;
