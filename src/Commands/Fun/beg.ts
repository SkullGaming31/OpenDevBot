import type { ChatMessage } from '../../twitch/types';
import { randomInt } from 'crypto';
import { getChatClient } from '../../chat';
import { readSettings } from '../../services/controlRoom';
import balanceAdapter from '../../services/balanceAdapter';
import { getEconomyCurrencyName } from '../../services/economyCurrency';
import { Command } from '../../interfaces/Command';
import { withSqliteTransaction } from '../../database/sqliteConnection';
import { UserModel } from '../../database/models/userModel';

const beg: Command = {
	name: 'beg',
	description: 'Try for a random wallet reward. Every attempt starts your cooldown.',
	usage: '!beg',
	execute: async (channel: string, user: string, args: string[], text: string, msg: ChatMessage) => {
		void args; void text; void msg;
		const chatClient = await getChatClient();
		const username = user.toLowerCase();
		const channelId = msg.channelId;
		const id = msg.userInfo?.userId;
		const { begHours, begChance, begMin, begMax } = readSettings().config.economy;
		const begCooldownSeconds = begHours * 3600;

		// Reserve the attempt before rolling so overlapping messages cannot both play.
		const remainingCooldown = withSqliteTransaction(() => {
			const now = new Date();
			const viewer = (id && UserModel.findOne({ id }).execSync()) || UserModel.findOne({ username }).execSync();
			const sameViewer = !viewer?.id || !id || viewer.id === id;
			if (sameViewer && viewer?.lastBegTime) {
				const elapsed = Math.floor((now.getTime() - viewer.lastBegTime.getTime()) / 1000);
				if (elapsed < begCooldownSeconds) return begCooldownSeconds - elapsed;
			}
			const filter = viewer && sameViewer ? { _id: viewer._id } : id ? { id } : { username };
			UserModel.updateOne(filter, { $set: { ...(id ? { id } : {}), username, channelId, lastBegTime: now } }, { upsert: true }).execSync();
			return 0;
		});
		if (remainingCooldown) {
			const remainingHours = Math.floor(remainingCooldown / 3600);
			const remainingMinutes = Math.floor((remainingCooldown % 3600) / 60);
			const remainingSeconds = remainingCooldown % 60;
			return chatClient.say(channel, `@${user}, you must wait ${remainingHours}h ${remainingMinutes}m ${remainingSeconds}s before begging again.`);
		}

		if (randomInt(1, 101) <= begChance) {
			const currencyName = await getEconomyCurrencyName();
			// Successful beg
			const amount = randomInt(begMin, begMax + 1);
			// Put winnings into the wallet (legacy UserModel.balance) via adapter
			const userKey = typeof msg.userInfo?.userId === 'string' ? msg.userInfo.userId : undefined;
			const usernameArg = (typeof msg.userInfo?.userName === 'string' ? msg.userInfo.userName : undefined) as string | undefined;
			await balanceAdapter.creditWallet(userKey ?? usernameArg, amount, usernameArg, channelId);
			const successResponses = [
				`@${user}, your pitiful pleas tug at my heartstrings. Here's ${amount} ${currencyName}!`,
				`@${user}, seems like you're down on your luck. Here's ${amount} ${currencyName} to get by.`,
				`@${user}, not bad for a beggar! Here's ${amount} ${currencyName}.`,
				`@${user}, your persistence is admirable. Here's ${amount} ${currencyName}.`,
				`@${user}, even beggars deserve some luck. Here's ${amount} ${currencyName}!`,
				`@${user}, your begging skills are improving! Here's ${amount} ${currencyName} to keep practicing.`,
				`@${user}, I'm feeling generous today. Consider this ${amount} ${currencyName} an investment in your future endeavors (not begging).`,
				`@${user}, maybe consider putting these begging skills to work somewhere else. But for now, here's ${amount} ${currencyName}.`,
				`@${user}, alright, alright, you win. Here's ${amount} ${currencyName}, but don't make a habit of it!`
			];

			const randomSuccessResponse = successResponses[randomInt(0, successResponses.length)];
			await chatClient.say(channel, randomSuccessResponse);
		} else {
			// Failed beg
			const failedResponses = [
				`@${user}, I'm not feeling generous today.`,
				`@${user}, it seems your begging skills need some work. Perhaps practice in the mirror?`,
				`@${user}, maybe consider getting a job instead of begging? Just a thought.`,
				`@${user}, I'm not made of money! Try your luck elsewhere.`,
				`@${user}, begging is a tough profession.Perhaps consider a different career path ?`,
				`@${user}, your begging skills need some work.Maybe practice in the mirror before trying again ?`,
				`@${user}, seems like you've used up all your good begging luck today.`,
				`@${user}, I appreciate the effort, but I'm going to have to say no this time. Maybe try offering a service instead of begging?`
			];
			const randomFailedResponse = failedResponses[randomInt(0, failedResponses.length)];
			await chatClient.say(channel, `${randomFailedResponse} Try again in ${begHours}h.`);
		}
	}
};

export default beg;