import type { ChatMessage } from '../../twitch/types';
import { getChatClient } from '../../chat';
import balanceAdapter from '../../services/balanceAdapter';
import { getEconomyCurrencyName } from '../../services/economyCurrency';
import { Command } from '../../interfaces/Command';
import { sleep } from '../../util/util';

// In-memory map for pending duel challenges: challengedUser -> { challenger, amount, accepted }
const pendingDuels: Map<string, { challenger: string; amount: number; accepted: boolean }> = new Map();

export function acceptDuel(username: string) {
	const key = username.replace(/^@/, '').toLowerCase();
	const entry = pendingDuels.get(key);
	if (!entry) return false;
	entry.accepted = true;
	pendingDuels.set(key, entry);
	return true;
}

export function declineDuel(username: string) {
	const key = username.replace(/^@/, '').toLowerCase();
	return pendingDuels.delete(key);
}

const duel: Command = {
	name: 'duel',
	description: 'Challenge another user to a duel for x amount of skulls',
	usage: '!duel [user] [amount]',
	/**
	 * Executes a duel command where a user can challenge another user to a duel for a specified amount of gold.
	 * 
	 * @param {string} channel The channel where the command was triggered.
	 * @param {string} user The user who initiated the duel.
	 * @param {string[]} args The arguments passed to the command (challenged user and duel amount).
	 * @param {string} text The full text of the message that triggered the command.
	 * @param {ChatMessage} msg The message instance that triggered the command.
	 * 
	 * @returns {Promise<void>} The result of the duel execution.
	 */
	execute: async (channel: string, user: string, args: string[], text: string, msg: ChatMessage) => {
		void text;
		const chatClient = await getChatClient();

		const challengedUser = args[0]?.replace(/^@/, '').toLowerCase();
		if (!challengedUser) return chatClient.say(channel, duel.usage ?? '!duel [user] [amount]');
		if (challengedUser === user.toLowerCase()) return chatClient.say(channel, 'You cannot duel yourself.');
		if (pendingDuels.has(challengedUser)) return chatClient.say(channel, 'This user already has a pending duel.');
		const duelAmount = Number(args[1]);

		// Check if the duel amount is valid
		if (!Number.isSafeInteger(duelAmount) || duelAmount <= 0) return chatClient.say(channel, 'Invalid duel amount.');

		// Check if the challenged user exists
		const challengedUserDoc = await balanceAdapter.getOrCreate(challengedUser);
		if (!challengedUserDoc) return chatClient.say(channel, 'User not found.');

		// Disallow dueling yourself
		const challengerId = msg.userInfo.userId ?? msg.userInfo.userName;
		const challengedId = challengedUserDoc.userId ?? challengedUser;
		if (String(challengedId) === String(challengerId)) return chatClient.say(channel, 'You cannot duel yourself.');

		// The wager is settled from the loser's bank only after acceptance.
		const challenger = await balanceAdapter.getOrCreate(challengerId, user);
		if (challenger.balance.bank < duelAmount || challengedUserDoc.balance.bank < duelAmount) {
			return chatClient.say(channel, 'Both players need enough in their bank for the duel.');
		}
		const currencyName = await getEconomyCurrencyName();
		if (pendingDuels.has(challengedUser)) return chatClient.say(channel, 'This user already has a pending duel.');
		const challenge = { challenger: challengerId, amount: duelAmount, accepted: false };
		pendingDuels.set(challengedUser, challenge);
		try {
			await chatClient.say(channel, `${challengedUser}, you have been challenged to a duel for ${duelAmount} ${currencyName} by ${msg.userInfo.displayName}. Type "!accept" to accept the duel or "!decline" to decline it.`);

			// Wait for 1 minute for the challenged user to accept the duel
			await sleep(60 * 1000);
		} catch (error) {
			if (pendingDuels.get(challengedUser) === challenge) pendingDuels.delete(challengedUser);
			throw error;
		}

		// Check if the challenged user has accepted the duel
		const pending = pendingDuels.get(challengedUser);
		if (pending !== challenge) return;
		if (!pending.accepted) {
			pendingDuels.delete(challengedUser);
			return chatClient.say(channel, `${challengedUser} has declined the duel.`);
		}
		// remove pending entry
		pendingDuels.delete(challengedUser);

		// Choose a random winner and transfer amount atomically via adapter.transfer
		const winnerIndex = Math.floor(Math.random() * 2);
		const winner = winnerIndex === 0 ? challengerId : challengedId;
		const loser = winnerIndex === 0 ? challengedId : challengerId;
		try {
			await balanceAdapter.transfer(loser, winner, duelAmount);
		} catch {
			return chatClient.say(channel, 'Duel cancelled because the wager could not be transferred.');
		}
		const display = winnerIndex === 0 ? msg.userInfo.displayName : challengedUser;
		return chatClient.say(channel, `${display} won the duel and received ${duelAmount} ${currencyName}!`);
	}
};

export default duel;