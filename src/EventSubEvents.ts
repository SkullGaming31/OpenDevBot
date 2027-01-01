import { eventReply, EventKey, readSettings } from './services/controlRoom';
import { config } from 'dotenv';
import { EmbedBuilder } from 'discord.js';
import { enqueueWebhook } from './Discord/webhookQueue';
config({ path: '.env', encoding: 'utf8', quiet: true });

import type { ApiClient, UserIdResolvable, EventSubWsListener } from './twitch/types';
import { TwitchEventSubClient } from './twitch/eventSubClient';
import type { EventSubSubscriptionRemovalResult, TwitchEvent, TwitchEventSubListener } from './twitch/eventSubClient';
import logger from './util/logger';
import { lurkingUsers } from './Commands/Information/lurk';
import { getUserApi } from './api/userApiClient';
import { getExistingChatClient } from './chat';
import { LurkMessageModel } from './database/models/LurkModel';
import ChannelModel from './database/models/channel';
import { creditWallet } from './services/balanceAdapter';
import { grantChannelPointsWalletReward } from './services/economyService';
import { broadcasterInfo, moderatorIDs, initializeConstants, openDevBotID, PromoteWebhookID, PromoteWebhookToken, TwitchActivityWebhookID, TwitchActivityWebhookToken } from './util/constants';
import { sleep } from './util/util';
import { SubscriptionModel } from './database/models/eventSubscriptions';
import { RetryModel } from './EventSub/retryModel';
import retryManager from './EventSub/retryManager';
import subscriptionLimiter from './EventSub/subscriptionLimiter';
import FollowMessage from './database/models/followMessages';
import { broadcast } from './util/monitorBroadcaster';
import { isIntegrationEnabled } from './util/integrationFlags';

function subscriptionTier(tier: string): string {
	return ({ '1000': '1', '2000': '2', '3000': '3' } as Record<string, string>)[tier] ?? 'Unknown';
}

const CHECK_IN_REWARD_TITLE = 'check in';

async function sendEventSubChatMessage(channel: string, message: string, event?: EventKey, values: Record<string, string | number> = {}): Promise<void> {
	if (event) {
		const reply = eventReply(event, channel, message, values);
		if (reply === null) return;
		message = reply;
	}
	if (!isIntegrationEnabled('ENABLE_CHAT')) return;
	const client = getExistingChatClient();
	if (!client || !client.isConnected) {
		logger.warn('EventSub chat message skipped: chat is not connected');
		return;
	}
	try {
		await client.say(channel, message);
	} catch (error) {
		logger.warn('EventSub chat message failed', error);
	}
}

async function sendEventSubChatApi(action: () => Promise<unknown>): Promise<void> {
	if (!isIntegrationEnabled('ENABLE_CHAT')) return;
	try {
		await action();
	} catch (error) {
		logger.warn('EventSub chat API action failed', error);
	}
}

const initializedListeners = new WeakSet<EventSubWsListener>();
type StreamTransitionState = { version: number; pending: Promise<void> };
const streamTransitions = new Map<string, StreamTransitionState>();

function beginStreamTransition(broadcasterId: string) {
	let state = streamTransitions.get(broadcasterId);
	if (!state) {
		state = { version: 0, pending: Promise.resolve() };
		streamTransitions.set(broadcasterId, state);
	}
	const currentState = state;
	const version = ++currentState.version;
	const isCurrent = () => currentState.version === version;

	return {
		isCurrent,
		run: async (action: () => void | Promise<unknown>) => {
			// Only in-flight notifications block a newer transition, not lookups or delays.
			const result = currentState.pending.then(async () => {
				if (isCurrent()) await action();
			});
			currentState.pending = result.catch(error => {
				logger.error('Stream transition notification failed', error);
			});
			await result;
		},
	};
}

/** Create the persistent EventSub listener and register app event handlers. */
export async function initializeTwitchEventSub(): Promise<void> {
	const userApiClient = await getUserApi();
	const eventSubListener = await getEventSubs();
	if (initializedListeners.has(eventSubListener)) return;

	//#region DiscordWebhooks
	const LIVE_ID = PromoteWebhookID;
	const LIVE_TOKEN = PromoteWebhookToken;
	const TWITCH_ACTIVITY_ID = TwitchActivityWebhookID;
	const TWITCH_ACTIVITY_TOKEN = TwitchActivityWebhookToken;
	//#endregion

	// eventSub Stuff
	if (broadcasterInfo === undefined || moderatorIDs === undefined) return;

	//#region EventSub
	for (const info of broadcasterInfo) {

		void eventSubListener.onStreamOnline(
			info.id as UserIdResolvable,
			async (o) => {
				const transition = beginStreamTransition(info.id);
				let streamDisplayName: string | undefined;
				let broadcasterDisplayName: string | undefined;
				try {
					streamDisplayName = (await o.getStream())?.userDisplayName;
				} catch (error) {
					logger.warn('Failed to look up online stream details', error);
				}
				if (!transition.isCurrent()) return;
				try {
					broadcasterDisplayName = (await o.getBroadcaster())?.displayName;
				} catch (error) {
					logger.warn('Failed to look up online stream broadcaster', error);
				}
				if (!transition.isCurrent()) return;
				const displayName = streamDisplayName || broadcasterDisplayName || info.name;

				try {
					await sleep(2000);
					if (!transition.isCurrent()) return;
					await transition.run(() => broadcast('eventsub:streamOnline', { broadcaster: info.name, displayName }));
					if (!transition.isCurrent()) return;
					await transition.run(() => sendEventSubChatApi(() => userApiClient.chat.sendAnnouncement(info.id as UserIdResolvable, {
						color: 'green',
						message: `${displayName} has Begun the stream — thank you for Hanging out`,
					})));
					if (!transition.isCurrent()) return;
					await sleep(2000);
					if (!transition.isCurrent()) return;
					if (info.id === broadcasterInfo[0]?.id) {
						// Only the configured primary broadcaster uses the shared promotion webhook.
						await transition.run(() => enqueueWebhook(LIVE_ID, LIVE_TOKEN, { content: `@everyone ${displayName} is now live https://twitch.tv/${info.name}` }));
						if (!transition.isCurrent()) return;
						await sleep(2000);
						if (!transition.isCurrent()) return;
						await transition.run(() => sendEventSubChatMessage(info.name, 'dont forget you can play some games aswell just use the !help command to see all the commands you can use in chat!'));
					}
				} catch (error) {
					logger.error(error);
				}
			},
		);
		void eventSubListener.onStreamOffline(
			info.id as UserIdResolvable,
			async (o) => {
				const transition = beginStreamTransition(info.id);
				// Clear at the transition, before a later online event can add new lurks.
				lurkingUsers.clear();
				try {
					await LurkMessageModel.deleteMany({});
				} catch (error) {
					logger.error('Failed to clear lurk messages after stream offline', error);
				}
				if (!transition.isCurrent()) return;
				let displayName = info.name;
				try {
					displayName = (await o.getBroadcaster())?.displayName || info.name;
				} catch (error) {
					logger.warn('Failed to look up offline stream broadcaster', error);
				}
				if (!transition.isCurrent()) return;

				try {
					await sleep(2000);
					if (!transition.isCurrent()) return;
					await transition.run(() => broadcast('eventsub:streamOffline', { broadcaster: info.name, displayName }));
					if (!transition.isCurrent()) return;
					await transition.run(() => sendEventSubChatApi(() => userApiClient.chat.sendAnnouncement(info.id as UserIdResolvable, {
						color: 'primary',
						message: `${displayName} has gone offline, thank you for stopping by!`,
					})));
					if (!transition.isCurrent()) return;
					await sleep(2000);
					if (!transition.isCurrent()) return;
					if (info.id === broadcasterInfo[0]?.id) {
						// send a simple offline notice to promote webhook when configured
						await transition.run(() => enqueueWebhook(LIVE_ID, LIVE_TOKEN, { content: `${displayName} has gone offline` }));
						if (!transition.isCurrent()) return;
						await sleep(2000);
						if (!transition.isCurrent()) return;
						await transition.run(() => sendEventSubChatMessage(info.name, 'dont forget you can join the Discord Server too, https://discord.com/invite/UhQuaASkKR'));
					}
				} catch (error) {
					logger.error(error);
				}
			},
		);
		// void eventSubListener.onChannelHypeTrainBeginV2(
		// 	info.id as UserIdResolvable,
		// 	async (hts) => {
		// 		const userInfo = await hts.getBroadcaster();
		// 		logger.info(
		// 			`Listening but no messages setup, ${hts.goal} to reach the next level of the Hype Train`,
		// 		);
		// 		chatClient.say(
		// 			userInfo.name,
		// 			`${hts.goal} to reach the next level of the Hype Train, top Contributors: ${hts.topContributors}`,
		// 		);
		// 	},
		// );
		// void eventSubListener.onChannelHypeTrainEndV2(
		// 	info.id as UserIdResolvable,
		// 	async (hte) => { // needs to be tested, progress and start to be done after end has been tested and it works!
		// 		const userInfo = await hte.getBroadcaster();
		// 		logger.info(
		// 			`HypeTrain End Event Ending, Total Contrubtion:${hte.total}, Total Level:${hte.level}`,
		// 		);
		// 		chatClient.say(
		// 			userInfo.name,
		// 			`${hte.topContributors} have contributed to the HypeTrain`,
		// 		);

		// 		const hypeeventendEmbed = new EmbedBuilder()
		// 			.setTitle('Twitch Event[HypeTrainEND]')
		// 			.setAuthor({
		// 				name: `${userInfo.displayName}`,
		// 				iconURL: `${userInfo.profilePictureUrl}`,
		// 			})
		// 			// .setColor('Random')
		// 			.addFields([
		// 				{
		// 					name: 'Broadcaster Name',
		// 					value: `${userInfo.displayName},\n Start Date: ${hte.startDate}`,
		// 					inline: true,
		// 				},
		// 				{
		// 					name: 'Hype Event Level',
		// 					value: `${hte.level}`,
		// 					inline: true,
		// 				},
		// 				{
		// 					name: 'Hype Train Event Top Contributers',
		// 					value: `${[
		// 						hte.topContributors,
		// 					]},\nTotal Contributers: ${hte.total}`,
		// 					inline: true,
		// 				},
		// 			])
		// 			.setThumbnail(`${userInfo.profilePictureUrl}`)
		// 			.setFooter({
		// 				text: 'DragonFire Lair',
		// 				iconURL: `${userInfo.profilePictureUrl}`,
		// 			})
		// 			.setTimestamp();
		// 		await enqueueWebhook(TWITCH_ACTIVITY_ID, TWITCH_ACTIVITY_TOKEN, { embeds: [hypeeventendEmbed] });
		// 	},
		// );
		// void eventSubListener.onChannelHypeTrainProgressV2(
		// 	info.id as UserIdResolvable,
		// 	async (htp) => {
		// 		const userInfo = await htp.getBroadcaster();
		// 		chatClient.say(
		// 			userInfo.name,
		// 			`HypeTrain Level:${htp.level}, top Contributors:${htp.topContributors}, HypeTrain Progress:${htp.progress}`,
		// 		);
		// 	},
		// );
		void eventSubListener.onChannelSubscriptionGift(
			info.id as UserIdResolvable,
			async (gift) => {
				const userInfo = await gift.getGifter();
				if (userInfo === null) return;
				const broadcasterInfoResult = await gift.getBroadcaster();
				if (broadcasterInfoResult.broadcasterType === '') return;
				await sendEventSubChatMessage(
					info.name,
					`${gift.gifterDisplayName} gifted ${gift.amount} Tier ${subscriptionTier(gift.tier)} ${gift.amount === 1 ? 'sub' : 'subs'} to ${gift.broadcasterName}!${gift.cumulativeAmount ? ' Total gifted: ' + gift.cumulativeAmount : ''}`, 'gift', { user: gift.gifterDisplayName || 'Anonymous', amount: gift.amount },
				);

				const giftedSubs = new EmbedBuilder()
					.setTitle('Twitch Event[GIFTED SUB]')
					.setDescription(`gifted to ${gift.broadcasterDisplayName}`)
					.setAuthor({
						name: `${gift.gifterDisplayName}`,
						iconURL: `${userInfo.profilePictureUrl}`,
					})
					.addFields([
						{
							name: 'Username: ',
							value: `${gift.gifterDisplayName}`,
							inline: true,
						},
						{
							name: 'Amount: ',
							value: `Gifted ${gift.amount}`,
							inline: true,
						},
						{
							name: 'Gifted Tier: ',
							value: `${subscriptionTier(gift.tier)}`,
							inline: true,
						},
					])
					.setThumbnail(`${userInfo.profilePictureUrl}`)
					// .setColor('Random')
					.setFooter({
						text: 'SkullGaming HQ',
						iconURL: `${userInfo.profilePictureUrl}`,
					})
					.setTimestamp();
				await enqueueWebhook(TWITCH_ACTIVITY_ID, TWITCH_ACTIVITY_TOKEN, { embeds: [giftedSubs] });
				try { broadcast('eventsub:gift', { broadcaster: info.name, gifter: gift.gifterDisplayName, amount: gift.amount }); } catch (e) { void e; }
			},
		);
		void eventSubListener.onChannelSubscriptionMessage(
			info.id as UserIdResolvable,
			async (s) => {
				const userInfo = await s.getUser();
				const broadcasterInfoResult = await s.getBroadcaster();
				if (broadcasterInfoResult.broadcasterType === '') return;
				const resubEmbed = new EmbedBuilder()
					.setTitle('Twitch Event[RESUB]')
					.setAuthor({
						name: `${s.userDisplayName}`,
						iconURL: `${userInfo.profilePictureUrl}`,
					})
					.addFields([
						{
							name: 'Twitch User: ',
							value: `${userInfo.displayName} just re-subscribed`,
							inline: true,
						},
						{
							name: 'Resub: ',
							value: `${s.cumulativeMonths} in a row`,
							inline: true,
						},
						{
							name: 'Message: ',
							value: `${s.messageText}`,
							inline: true,
						},
					])
					.setThumbnail(`${userInfo.profilePictureUrl}`)
					.setColor('Random')
					.setFooter({
						text: 'DragonFire Lair',
						iconURL: `${userInfo.profilePictureUrl}`,
					})
					.setTimestamp();
				void resubEmbed;
				try {
					try { broadcast('eventsub:resub', { broadcaster: info.name, user: s.userDisplayName, months: s.cumulativeMonths }); } catch (e) { void e; }
					// await enqueueWebhook(TWITCH_ACTIVITY_ID, TWITCH_ACTIVITY_TOKEN, { embeds: [resubEmbed] });
					await sendEventSubChatMessage(
						info.name,
						`${s.userDisplayName} has resubbed to the channel for ${s.cumulativeMonths} Months, currently on a ${s.streakMonths} streak, ${s.messageText}`, 'resub', { user: s.userDisplayName, months: s.cumulativeMonths },
					);
				} catch (error) {
					logger.error(error);
				}
			},
		);
		void eventSubListener.onChannelFollow(
			info.id as UserIdResolvable,
			info.id as UserIdResolvable,
			async (e) => {
				try {
					const defaultMessages: string[] = [
						'@${e.userDisplayName} has followed the channel',
						'@${e.userDisplayName} has joined the army and entered the barracks',
						'Brace yourself, @${e.userDisplayName} has followed',
						'HEY! LISTEN! @${e.userDisplayName} has followed',
						'We\'ve been expecting you @${e.userDisplayName}',
						'@${e.userDisplayName} just followed, quick everyone look busy',
						'Challenger Approaching - @${e.userDisplayName} has followed',
						'Welcome @${e.userDisplayName}, stay awhile and listen',
						'@${e.userDisplayName} has followed, it\'s super effective',
						'@${e.userDisplayName} has joined the party! Let\'s rock and roll!',
						'Looks like @${e.userDisplayName} is ready for an adventure! Welcome to…',
						'The hero we need has arrived! Welcome, @${e.userDisplayName}!',
						'@${e.userDisplayName} has leveled up! Welcome to the next stage of the…',
						'It\'s dangerous to go alone, @${e.userDisplayName}. Take this warm welc…',
						'Welcome to the battlefield, @${e.userDisplayName}. Let\'s conquer toget…',
					];
					const userInfo = await e.getUser();
					if (!broadcasterInfo) {
						logger.error('broadcasterInfo is undefined');
						return;
					}

					const stream = await userApiClient.channels.getChannelInfoById(
						info.id as UserIdResolvable,
					);
					const isDescriptionEmpty = userInfo.description === '';
					const gameId = stream?.gameId;
					let followMessage = gameId ? await FollowMessage.findOne({ gameId }) : null;

					if (!followMessage) {
						if (gameId) logger.warn(`No follow messages found for gameId: ${gameId}`);
						followMessage = await FollowMessage.findOne({ name: 'default' });
						if (!followMessage) logger.warn('No default follow messages found; using built-in follow messages.');
					}

					const messages = followMessage?.messages.length
						? followMessage.messages
						: defaultMessages;
					const randomIndex = Math.floor(Math.random() * messages.length);
					const randomMessage = messages[randomIndex].replace(
						'${e.userDisplayName}',
						e.userDisplayName,
					);

					const followEmbed = new EmbedBuilder()
						.setTitle('Twitch Event[Follow]')
						.setAuthor({
							name: `${e.userDisplayName}`,
							iconURL: `${userInfo.profilePictureUrl}`,
						})
						.setDescription(`${randomMessage}`)
						.addFields([
							{
								name: 'Twitch User: ',
								value:
									`${userInfo.displayName} just Followed ${info.name}'s channel`,
								inline: true,
							},
						])
						.setThumbnail(`${userInfo.profilePictureUrl}`)
						.setFooter({
							text: `Channel: ${info.name}`,
							iconURL: `${userInfo.profilePictureUrl}`,
						})
						.setTimestamp();

					if (!isDescriptionEmpty) {
						logger.info(`Users Channel Description: ${userInfo.description}`);
					}

					await sendEventSubChatMessage(info.name, randomMessage, 'follow', { user: userInfo.displayName });
					await enqueueWebhook(TWITCH_ACTIVITY_ID, TWITCH_ACTIVITY_TOKEN, { embeds: [followEmbed] });
					try { broadcast('eventsub:follow', { broadcaster: info.name, user: userInfo.displayName }); } catch (e) { void e; }
				} catch (error) {
					logger.error(
						'An error occurred in the follower event handler:',
						error,
					);
				}
			},
		);
		void eventSubListener.onChannelSubscription(
			info.id as UserIdResolvable,
			async (s) => {
				const userInfo = await s.getUser();
				const broadcasterInfoResult = await s.getBroadcaster();
				if (broadcasterInfoResult.broadcasterType === '') return;
				const subTier = subscriptionTier(s.tier);
				const subEmbed = new EmbedBuilder()
					.setTitle('Twitch Event[NEW SUB]')
					.setAuthor({
						name: userInfo.name,
						iconURL: userInfo.profilePictureUrl,
					})
					.addFields([
						{ name: 'Sub Tier ', value: subTier },
						{ name: 'Gifted ', value: `${s.isGift}` },
					])
					.setURL(`https://twitch.tv/${userInfo.name.toLowerCase()}`)
					.setTimestamp();
				void subEmbed;
				try {
					await sendEventSubChatMessage(
						info.name,
						`${s.userName} subscribed to the channel at Tier ${subTier}!`, 'subscription', { user: s.userName, tier: subTier },
					);
					// await twitchActivity.send({ embeds: [subEmbed] });
					try { broadcast('eventsub:subscription', { broadcaster: info.name, user: s.userName, tier: s.tier }); } catch (e) { void e; }
				} catch (error) {
					logger.error(error);
				}
			},
		);
		void eventSubListener.onChannelCheer(
			info.id as UserIdResolvable,
			async (cheer) => {
				const userInfo = await cheer.getUser();
				const broadcasterInfoResult = await cheer.getBroadcaster();
				if (broadcasterInfoResult.broadcasterType === '') return;
				if (cheer.bits >= 50) {
					const cheerEmbed = new EmbedBuilder()
						.setTitle('Twitch Event[CHEER]')
						.setAuthor({
							name: `${userInfo?.displayName}`,
							iconURL: `${userInfo?.profilePictureUrl}`,
						})
						.addFields([
							{
								name: 'Username: ',
								value: `${userInfo?.displayName}`,
								inline: true,
							},
							{
								name: 'Bits Amount: ',
								value: `${cheer.bits}`,
								inline: true,
							},
							{
								name: 'Message: ',
								value: `${cheer.message}`,
								inline: true,
							},
						])
						.setThumbnail(`${userInfo?.profilePictureUrl}`)
						.setColor('Random')
						.setFooter({
							text: `Channel ${info.name}`,
							iconURL: `${userInfo?.profilePictureUrl}`,
						})
						.setTimestamp();
					try {
						await sendEventSubChatMessage(
							info.name,
							`${cheer.userDisplayName} has cheered ${cheer.bits} bits in ${info.name}`, 'bits', { user: cheer.userDisplayName || 'Anonymous', bits: cheer.bits },
						);
						await enqueueWebhook(TWITCH_ACTIVITY_ID, TWITCH_ACTIVITY_TOKEN, { embeds: [cheerEmbed] });
						try { broadcast('eventsub:cheer', { broadcaster: info.name, user: cheer.userDisplayName, bits: cheer.bits, message: cheer.message }); } catch (e) { void e; }
					} catch (error) {
						logger.error(error);
					}
				}
			},
		);
		void eventSubListener.onChannelRaidTo(
			info.id as UserIdResolvable,
			async (raidToEvent) => { // raided by another streamer
				try {
					const raidedBroadcaster = await raidToEvent.getRaidedBroadcaster(); // You (the broadcaster)
					const raidingBroadcaster = await raidToEvent.getRaidingBroadcaster(); // User raiding you

					const raidEmbed = new EmbedBuilder()
						.setTitle('Twitch Event [RAID]')
						.setAuthor({
							name: `${raidedBroadcaster.displayName}`,
							iconURL: `${raidedBroadcaster.profilePictureUrl}`,
						})
						.addFields([
							{
								name: 'Raided By: ',
								value: `${raidingBroadcaster.displayName}`,
								inline: true,
							},
							{
								name: 'Viewer Count: ',
								value: `${raidToEvent.viewers} Viewers`,
								inline: true,
							},
						])
						.setURL(
							`https://twitch.tv/${raidingBroadcaster.displayName.toLowerCase()}`,
						)
						.setThumbnail(`${raidingBroadcaster.profilePictureUrl}`)
						.setFooter({
							text: `Channel ${info.name}`,
							iconURL: `${raidingBroadcaster.offlinePlaceholderUrl}`,
						})
						.setTimestamp();

					const raidMessage =
						`${raidingBroadcaster.displayName} has raided ${raidedBroadcaster.displayName}'s channel with ${raidToEvent.viewers} viewers!`;
					await sendEventSubChatMessage(info.name, raidMessage, 'raid', { user: raidingBroadcaster.displayName, viewers: raidToEvent.viewers });
					await enqueueWebhook(TWITCH_ACTIVITY_ID, TWITCH_ACTIVITY_TOKEN, { embeds: [raidEmbed] });
					try { broadcast('eventsub:raid', { broadcaster: info.name, raider: raidingBroadcaster.displayName, viewers: raidToEvent.viewers }); } catch (e) { void e; }

					await sleep(1000);

					await sendEventSubChatApi(() => userApiClient.chat.shoutoutUser(info.id, raidingBroadcaster.id));
				} catch (error) {
					logger.error('Error sending raid notification to Discord:', error);
				}
			},
		);
		void eventSubListener.onChannelRaidFrom(
			info.id as UserIdResolvable,
			async (raidEvent) => { // raiding another streamer
				try {
					logger.info('Raid To Event:', raidEvent);
					const raidedBroadcaster = await raidEvent.getRaidedBroadcaster();
					const raidingBroadcaster = await raidEvent.getRaidingBroadcaster();

					const raidEmbed = new EmbedBuilder()
						.setTitle('Raid Initiated!')
						.setColor('Purple') // Adjust color as needed
						.setAuthor({
							name: `You (as ${raidingBroadcaster.displayName})`,
							iconURL: raidingBroadcaster.profilePictureUrl,
						})
						.addFields([
							{
								name: 'Raided Channel:',
								value:
									`[${raidedBroadcaster.displayName}](https://twitch.tv/${raidedBroadcaster.displayName.toLowerCase()})`,
								inline: false,
							},
							{
								name: 'Viewers:',
								value: `${raidEvent.viewers} viewers`,
								inline: false,
							},
						])
						.setTimestamp();

					await enqueueWebhook(TWITCH_ACTIVITY_ID, TWITCH_ACTIVITY_TOKEN, { embeds: [raidEmbed] });
					try { broadcast('eventsub:raid_outgoing', { broadcaster: info.name, target: raidedBroadcaster.displayName, viewers: raidEvent.viewers }); } catch (e) { void e; }
				} catch (error) {
					logger.error(error);
				}
			},
		);
		void eventSubListener.onChannelGoalBegin(
			info.id as UserIdResolvable,
			async (gb) => {
				const userInfo = await gb.getBroadcaster();
				logger.info(
					`${userInfo.displayName}, current ${gb.type} goal: ${gb.currentAmount} - ${gb.targetAmount}`,
				);
				// if (moderatorID?.id === undefined) return;
				// if (info.id  as UserIdResolvable === undefined) return;
				switch (gb.type) {
					case 'follow':
						logger.info(
							`${gb.type} goal started: ${gb.currentAmount} - ${gb.targetAmount}`,
						);
						await sendEventSubChatMessage(
							userInfo.name,
							`${gb.type} goal started: ${gb.currentAmount} - ${gb.targetAmount}`,
						);
						await sendEventSubChatApi(() => userApiClient.chat.sendAnnouncement(
							info.id as UserIdResolvable as UserIdResolvable,
							{
								color: 'purple',
								message:
									`${gb.type} goal started: ${gb.currentAmount} - ${gb.targetAmount}`,
							},
						));
						try { broadcast('eventsub:goal_begin', { broadcaster: info.name, type: gb.type, current: gb.currentAmount, target: gb.targetAmount }); } catch (e) { void e; }
						break;
					case 'subscription':
						logger.info(
							`${gb.type} goal started: ${gb.currentAmount} - ${gb.targetAmount}`,
						);
						await sendEventSubChatMessage(
							userInfo.name,
							`${gb.type} goal started: ${gb.currentAmount} - ${gb.targetAmount}`,
						);
						await sendEventSubChatApi(() => userApiClient.chat.sendAnnouncement(
							info.id as UserIdResolvable as UserIdResolvable,
							{
								color: 'purple',
								message:
									`${gb.type} goal started: ${gb.currentAmount} - ${gb.targetAmount}`,
							},
						));
						break;
					// case 'subscription_count':
					// 	logger.debug(`${gb.type}`);
					// 	break;
					// case 'new_subscription_count':
					// 	logger.debug(`${gb.type}`);
					// 	break;
					// case 'new_subscription':
					// 	logger.debug(`${gb.type}`);
					// 	break;
					default:
						logger.info(`Default Case hit for: ${gb.type}`);
						break;
				}
			},
		);
		void eventSubListener.onChannelGoalProgress(
			info.id as UserIdResolvable,
			async (gp) => {
				const userInfo = await gp.getBroadcaster();
				setTimeout(() => {
					logger.info(
						`${userInfo.displayName} ${gp.type} Goal, ${gp.currentAmount} - ${gp.targetAmount}`,
					);
				}, 60000);
				await sendEventSubChatMessage(
					userInfo.name,
					`${userInfo.displayName} ${gp.type} Goal, ${gp.currentAmount} - ${gp.targetAmount}`,
				);
				try { broadcast('eventsub:goal_progress', { broadcaster: info.name, type: gp.type, current: gp.currentAmount, target: gp.targetAmount }); } catch (e) { void e; }
			},
		);
		void eventSubListener.onChannelGoalEnd(
			info.id as UserIdResolvable,
			async (ge) => {
				const userInfo = await ge.getBroadcaster();
				logger.info(
					`${userInfo.displayName}, ${ge.currentAmount} - ${ge.targetAmount} Goal Started:${ge.startDate} Goal Ended: ${ge.endDate}`,
				);
				if (broadcasterInfo) {
					await sendEventSubChatMessage(
						userInfo.name,
						`${userInfo.displayName}, ${ge.currentAmount} - ${ge.targetAmount} Goal Started:${ge.startDate} Goal Ended: ${ge.endDate}`,
					);
				}
				try { broadcast('eventsub:goal_end', { broadcaster: info.name, type: ge.type, current: ge.currentAmount, target: ge.targetAmount, start: ge.startDate, end: ge.endDate }); } catch (e) { void e; }
			},
		);
		void eventSubListener.onChannelWarningSend(info.id as UserIdResolvable, info.id as UserIdResolvable, async (warning) => {
			const userInfo = await warning.getBroadcaster();
			// Narrow the warning to a record so we can read fields without `any`.
			const warningRecord = warning as unknown as Record<string, unknown>;
			const userDisplayName = String(warningRecord['userDisplayName'] ?? warningRecord['userName'] ?? 'Unknown');
			const citedRaw = warningRecord['chatRulesCited'] as unknown | undefined;
			const reasonRaw = warningRecord['reason'] as unknown | undefined;
			// Prefer explicit reason; if missing, and a rule was cited, show the cited rule(s) instead.
			let reasonDisplay: string;
			if (typeof reasonRaw === 'string' && reasonRaw.trim() !== '') {
				reasonDisplay = reasonRaw;
			} else if (Array.isArray(citedRaw) && citedRaw.length > 0) {
				reasonDisplay = citedRaw.join(' – ');
			} else {
				reasonDisplay = String(reasonRaw ?? 'null');
			}

			try {
				if (Array.isArray(citedRaw)) {
					if (citedRaw.length === 0) {
						logger.info('chatRulesCited for %s: none or custom (empty array)', userDisplayName);
					} else {
						logger.info('chatRulesCited (array) for %s: %s', userDisplayName, citedRaw.join(', '));
					}
				} else if (citedRaw instanceof Map) {
					const keys = Array.from(citedRaw.keys());
					logger.info('chatRulesCited (map keys) for %s: %s', userDisplayName, keys.length ? keys.join(', ') : 'none');
				} else if (citedRaw && typeof citedRaw === 'object') {
					const keys = Object.keys(citedRaw as Record<string, unknown>);
					logger.info('chatRulesCited (object keys) for %s: %s', userDisplayName, keys.length ? keys.join(', ') : 'none');
				} else if (citedRaw === undefined || citedRaw === null) {
					logger.info('chatRulesCited for %s: none or custom (missing)', userDisplayName);
				} else {
					logger.info('chatRulesCited (value) for %s: %s', userDisplayName, String(citedRaw));
				}
			} catch (e) {
				logger.error('Failed to read chatRulesCited for warning', e);
			}

			logger.info('Warning Event for %s: Warning Reason: %s', userDisplayName, reasonDisplay);
			await sendEventSubChatMessage(userInfo.name, `Warning Event for ${userDisplayName}, Warning Reason: ${reasonDisplay}`);
		});
		void eventSubListener.onChannelWarningAcknowledge(info.id as UserIdResolvable, info.id as UserIdResolvable, async (ack) => {
			logger.info(`Warning Acknowledged Event for ${ack.userDisplayName}`);
			await userApiClient.whispers.sendWhisper(openDevBotID, info.id, `Your warning has been acknowledged by ${ack.userDisplayName}`);
		});


		try {
			const redemptionListener = eventSubListener as unknown as TwitchEventSubListener;
			const registerRedemption = redemptionListener.onChannelPointsCustomRewardRedemptionAdd;
			if (typeof registerRedemption === 'function') {
				await registerRedemption.call(eventSubListener, info.id as UserIdResolvable, async (redemptionEvent: TwitchEvent) => {
					try {
						const r = redemptionEvent as Record<string, unknown>;
						// Accept the raw EventSub reward fields and the app's normalized fields.
						const reward = (r['reward'] as Record<string, unknown> | undefined) || (r['customReward'] as Record<string, unknown> | undefined) || {};
						const costRaw = reward && ((reward['cost'] as unknown) ?? (r['rewardCost'] ?? (reward['cost'] as unknown)));
						const cost = typeof costRaw === 'number' ? costRaw : Number(costRaw ?? 0) || 0;
						const userDisplayName = String(r['userDisplayName'] ?? (r['user'] as Record<string, unknown>)?.['displayName'] ?? r['userName'] ?? (r['user'] as Record<string, unknown>)?.['userName'] ?? 'Unknown');
						const userId = String(r['userId'] ?? r['user_id'] ?? (r['user'] as Record<string, unknown>)?.['id'] ?? (r['user'] as Record<string, unknown>)?.['userId'] ?? (r['user'] as Record<string, unknown>)?.['user_id'] ?? '');
						const userMessage = String(r['userInput'] ?? r['message'] ?? r['input'] ?? '');
						const rewardTitle = String((reward['title'] as unknown) ?? (reward['rewardTitle'] as unknown) ?? (reward['name'] as unknown) ?? 'Channel Point Redemption');
						const embed = new EmbedBuilder()
							.setTitle('Twitch Event[Channel Points Redemption]')
							.setAuthor({ name: userDisplayName })
							.addFields([
								{ name: 'Reward', value: rewardTitle, inline: true },
								{ name: 'Cost', value: String(cost), inline: true },
								{ name: 'Message', value: userMessage || 'None', inline: false },
							])
							.setTimestamp();
						try {
							broadcast('eventsub:redemption', { broadcaster: info.name, user: userDisplayName, reward: rewardTitle, cost, message: userMessage });
						} catch (error) {
							logger.warn('Failed to broadcast channel points redemption to the monitor', error);
						}
						if (rewardTitle.trim().toLowerCase() === CHECK_IN_REWARD_TITLE) {
							const redemptionId = String(r['id'] ?? r['redemptionId'] ?? '');
							if (!userId) throw new Error('Check In redemption did not include a Twitch user ID');
							const { checkIn, checkInBonus, checkInCapDays } = readSettings().config.economy;
							await grantChannelPointsWalletReward(
								redemptionId,
								userId,
								userDisplayName,
								rewardTitle,
								checkIn,
								{ bonus: checkInBonus, capDays: checkInCapDays, redeemedAt: String(r['redeemed_at'] ?? r['redeemedAt'] ?? '') },
							);
						} else {
							// Preserve the optional legacy behavior for non-Check-In rewards.
							try {
								const channelDoc = await ChannelModel.findOne({ user_id: info.id });
								const cpEnabled = Boolean((channelDoc as unknown as { channelPointsEnabled?: unknown })?.channelPointsEnabled);
								if (channelDoc && cpEnabled) {
									const creditAmount = cost > 0 ? cost : 100;
									await creditWallet(userId || userDisplayName, creditAmount, userDisplayName, info.id);
								}
							} catch (e) {
								logger.warn('Failed to process channelPoints wallet credit', e);
							}
						}
						try {
							await enqueueWebhook(TWITCH_ACTIVITY_ID, TWITCH_ACTIVITY_TOKEN, { embeds: [embed] });
						} catch (error) {
							logger.warn('Failed to enqueue channel points redemption webhook', error);
						}
					} catch (e) {
						logger.error('Error in channel points redemption handler', e);
					}
				});
				logger.info('Registered EventSub redemption handler for ' + info.name);
			} else {
				logger.debug('No EventSub redemption handler found on listener for ' + info.name);
			}
		} catch (e) {
			logger.warn('Failed to register channel points redemption handler', e);
		}
	}

	//#endregion
	initializedListeners.add(eventSubListener);
}

let eventSubListenerPromise: Promise<EventSubWsListener> | null = null;
let recreationPromise: Promise<void> | null = null;
let eventSubShuttingDown = false;
let disconnectCount = 0;
let currentListener: TwitchEventSubClient | undefined;
export function getEventSubSocketHealth() {
	return currentListener?.socketHealth ?? { total: 0, connected: 0 };
}
export function getEventSubDisconnectCount(): number { return disconnectCount; }

export async function shutdownTwitchEventSub(): Promise<void> {
	eventSubShuttingDown = true;

	const pendingRecreation = recreationPromise;
	if (pendingRecreation) {
		try {
			await pendingRecreation;
		} catch (error) {
			logger.warn('EventSub listener recreation failed during shutdown', error);
		}
	}

	const current = eventSubListenerPromise;
	eventSubListenerPromise = null;
	if (!current) return;

	const listener = await current;
	listener.stop();
	initializedListeners.delete(listener);
}

/**
 * Creates a new EventSub listener and sets up the necessary event listeners
 * The listener is started immediately and will reconnect if the socket is disconnected
 * @returns {Promise<EventSubWsListener>} A promise that resolves with the created EventSub listener
 */
async function createEventSubListener(): Promise<EventSubWsListener> {
	const userApiClient: ApiClient = await getUserApi();
	const eventSubListener = new TwitchEventSubClient(userApiClient);
	currentListener = eventSubListener;

	// Start the listener
	eventSubListener.start();

	eventSubListener.onUserSocketDisconnect((userId: string, error?: Error) => {
		if (!eventSubShuttingDown) disconnectCount++;
		if (error) {
			logger.error(`Socket disconnected for user ${userId}`, error);
		} else {
			logger.warn(`Socket disconnected for user ${userId}; the native listener will reconnect`);
		}
	});
	eventSubListener.onUserSocketConnect(async (userId: string) => {
		logger.info(`Socket connected for user ${userId}`);
		const { data: remoteSubscriptions } = await userApiClient.listEventSubSubscriptions(userId);
		const remoteSubscriptionIds = new Set(remoteSubscriptions.map(subscription => subscription.id));
		const localSubscriptions = await SubscriptionModel.find({ authUserId: userId }).lean();
		const staleSubscriptions = localSubscriptions.filter(subscription =>
			!remoteSubscriptionIds.has(subscription.subscriptionId),
		);
		for (const subscription of staleSubscriptions) {
			await SubscriptionModel.findOneAndDelete({
				subscriptionId: subscription.subscriptionId,
				authUserId: userId,
			});
		}
		if (staleSubscriptions.length > 0) {
			logger.info(`Removed ${staleSubscriptions.length} stale local EventSub records for user ${userId}`);
		}
	});
	eventSubListener.onSubscriptionCreateSuccess(async (subscription) => {
		const ENVIRONMENT = process.env.ENVIRONMENT as string;

		try {
			if (ENVIRONMENT === 'debug') {
				logger.debug(`(SCS) SubscriptionID: ${subscription.id}, SubscriptionAuthUserId: ${subscription.authUserId}`);
				await SubscriptionModel.deleteMany({});
				logger.info('All existing subscriptions deleted in dev environment.');
			}
			// Check if the subscription already exists in SQLite.
			const existingSubscription = await SubscriptionModel.findOne({
				subscriptionId: subscription.id,
				authUserId: subscription.authUserId,
			});

			if (existingSubscription) {
				if (process.env.ENVIRONMENT === 'debug') {
					logger.debug(
						`Subscription already exists in database: SubscriptionID: ${subscription.id}, SubscriptionAuthUserId: ${subscription.authUserId}`,
					);
				}
				return; // Exit early if subscription already exists
			}

			// Save subscription details to SQLite using upsert to avoid races.
			try {
				const subRec = subscription as unknown as Record<string, unknown>;
				const toSet = {
					subscriptionId: subscription.id,
					authUserId: subscription.authUserId,
					type: String(subRec['type'] ?? ''),
					version: String(subRec['version'] ?? ''),
					condition: subRec['condition'] ?? {},
					status: String(subRec['status'] ?? ''),
					transport: subRec['transport'] ?? {},
				};
				await SubscriptionModel.updateOne(
					{ subscriptionId: subscription.id, authUserId: subscription.authUserId },
					{ $set: toSet },
					{ upsert: true }
				).exec();
				logger.debug(`New subscription upserted to database: SubscriptionID: ${subscription.id}, SubscriptionAuthUserId: ${subscription.authUserId}`);
			} catch (e) {
				// If another process inserted at the same time, ignore duplicate key errors
				const err = e as unknown as { code?: number };
				if (err && err.code === 11000) {
					logger.debug('Subscription already present (race) - ignoring duplicate key');
				} else {
					throw e;
				}
			}
			await sleep(7000);
			// mark any retry record as succeeded
			try {
				await retryManager.markSucceeded(subscription.id, String(subscription.authUserId ?? ''));
			} catch (e) {
				logger.warn('Failed to clear retry record on subscription success', e);
			}
		} catch (error) {
			logger.error('Error saving subscription to database:', error);
		}
	});
	eventSubListener.onSubscriptionCreateFailure(async (subscription, error) => {
		const ENVIRONMENT = process.env.ENVIRONMENT as string;
		if (ENVIRONMENT === 'debug') {
			logger.error(
				`(SCF){SubscriptionID: ${subscription.id}, SubscriptionAuthUserId: ${subscription.authUserId}`,
				error,
			);
			// process.exit(1);
		}
		if (error instanceof Error && error.message.includes('409')) {
			const retry = 3;
			void retry;
			logger.info('Handling duplicate subscription conflict.');
			await SubscriptionModel.findOneAndDelete({
				subscriptionId: subscription.id,
				authUserId: subscription.authUserId,
			});
		}

		// Record failure in retry manager so it can be retried later
		try {
			await retryManager.markFailed(subscription.id, String(subscription.authUserId ?? ''), error?.toString?.() ?? String(error));
			logger.debug('Recorded subscription create failure for retry:', subscription.id);
		} catch (e) {
			logger.warn('Failed to record subscription retry state', e);
		}
	});
	eventSubListener.onSubscriptionDeleteSuccess(async (subscription) => {
		try {
			const ENVIRONMENT = process.env.ENVIRONMENT as string;
			if (ENVIRONMENT === 'debug') {
				logger.debug(
					`(SDS){SubscriptionID: ${subscription.id}, SubscriptionAuthUserId: ${subscription.authUserId}`,
				);
			}
			// Check if the subscription exists in SQLite.
			const existingSubscription = await SubscriptionModel.findOne({
				subscriptionId: subscription.id,
				authUserId: subscription.authUserId,
			});

			if (!existingSubscription) {
				logger.debug(
					`(DS) Subscription not found in database: SubscriptionID: ${subscription.id}, SubscriptionAuthUserId: ${subscription.authUserId}`,
				);
				return; // Exit early if subscription not found
			}

			// Delete subscription from SQLite.
			const deletedSubscription = await SubscriptionModel.findOneAndDelete({
				subscriptionId: subscription.id,
				authUserId: subscription.authUserId,
			});

			if (deletedSubscription) {
				logger.debug(
					`(DS) Deleted Subscription: SubscriptionID: ${deletedSubscription.subscriptionId}, SubscriptionAuthUserId: ${deletedSubscription.authUserId}`,
				);
			} else {
				logger.debug(
					`(DS) Subscription not found in database during delete operation: SubscriptionID: ${subscription.id}, SubscriptionAuthUserId: ${subscription.authUserId}`,
				);
			}
		} catch (error) {
			logger.error('Error deleting subscription from database:', error);
		}
	});
	eventSubListener.onSubscriptionDeleteFailure((subscription, error) => {
		try {
			const ENVIRONMENT = process.env.ENVIRONMENT as string;
			if (ENVIRONMENT === 'dev') {
				logger.error(
					`(SDF){SubscriptionID: ${subscription.id}, SubscriptionAuthUserId: ${subscription.authUserId}`,
					error,
				);
			}
		} catch (error) {
			logger.error(error);
		}
	});

	return eventSubListener;
}

/**
 * Gets the EventSubWsListener instance, creating it if it doesn't already exist.
 * @returns A Promise resolving to the EventSubWsListener instance.
 */
export async function getEventSubs(): Promise<EventSubWsListener> {
	if (eventSubShuttingDown) {
		throw new Error('Cannot create an EventSub listener after shutdown has started');
	}
	if (!eventSubListenerPromise) {
		eventSubListenerPromise = createEventSubListener();
	}
	const current = eventSubListenerPromise;
	try {
		return await current;
	} catch (error) {
		if (eventSubListenerPromise === current) eventSubListenerPromise = null;
		throw error;
	}
}

export async function pauseEventSubsForAuthUser(authUserId: string): Promise<EventSubSubscriptionRemovalResult> {
	if (!authUserId.trim()) throw new Error('Twitch auth user ID is required to pause EventSub subscriptions');

	let result: EventSubSubscriptionRemovalResult;
	if (eventSubListenerPromise) {
		result = await (await eventSubListenerPromise).pauseSubscriptionsForAuthUser(authUserId);
	} else {
		const api = await getUserApi();
		const errors: EventSubSubscriptionRemovalResult['errors'] = [];
		let deleted = 0;
		try {
			const { data } = await api.listEventSubSubscriptions(authUserId);
			for (const subscription of data) {
				try {
					await api.deleteEventSubSubscription(subscription.id, authUserId);
					deleted++;
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					errors.push({ subscriptionId: subscription.id, error: message });
				}
				await sleep(100);
			}
		} catch (error) {
			errors.push({ error: error instanceof Error ? error.message : String(error) });
		}
		result = { deleted, errors };
	}

	const errors = [...result.errors];
	try {
		await RetryModel.deleteMany({ authUserId });
	} catch (error) {
		errors.push({ error: `Failed to clear retry records: ${error instanceof Error ? error.message : String(error)}` });
	}
	if (result.errors.length === 0) {
		try {
			await SubscriptionModel.deleteMany({ authUserId });
		} catch (error) {
			errors.push({ error: `Failed to clear local subscriptions: ${error instanceof Error ? error.message : String(error)}` });
		}
	}
	return { deleted: result.deleted, errors };
}

/** Re-enable a user's registrations on the current listener or rebuild it if needed. */
export async function resumeEventSubsForAuthUser(authUserId: string): Promise<void> {
	if (!authUserId.trim()) throw new Error('Twitch auth user ID is required to resume EventSub subscriptions');
	if (eventSubListenerPromise) {
		const listener = await eventSubListenerPromise;
		if (await listener.resumeSubscriptionsForAuthUser(authUserId)) return;
	}
	await recreateEventSubs();
}

/**
 * Refresh broadcaster data and replace the listener, registering event handlers again.
 */
export async function recreateEventSubs(): Promise<void> {
	if (eventSubShuttingDown) {
		throw new Error('Cannot recreate the EventSub listener after shutdown has started');
	}
	if (recreationPromise) return recreationPromise;
	recreationPromise = (async () => {
		await initializeConstants();
		if (eventSubShuttingDown) return;
		const previous = eventSubListenerPromise;
		if (previous) {
			const listener = await previous;
			listener.stop();
			if (eventSubListenerPromise === previous) eventSubListenerPromise = null;
		}
		try {
			await initializeTwitchEventSub();
		} catch (error) {
			const failed = eventSubListenerPromise;
			if (failed) {
				try {
					(await failed).stop();
				} catch (cleanupError) {
					logger.warn('Failed to stop EventSub listener after reload failure', cleanupError);
				}
				if (eventSubListenerPromise === failed) eventSubListenerPromise = null;
			}
			throw error;
		}
	})();
	try {
		await recreationPromise;
	} finally {
		recreationPromise = null;
	}
}

/**
 * Create subscriptions for a single broadcaster using their access token.
 * This creates a short-lived EventSubWsListener using a StaticAuthProvider
 * built from the broadcaster's token and registers minimal handlers so the
 * listener will create EventSub subscriptions for that broadcaster.
 */
export async function createSubscriptionsForAuthUser(authUserId: string, accessToken: string): Promise<void> {
	if (String(authUserId) === String(openDevBotID)) {
		logger.info('Skipping EventSub subscription creation for the bot account');
		return;
	}
	if (!accessToken) throw new Error('No access token provided for resubscribe');
	const clientId = process.env.TWITCH_CLIENT_ID as string;
	if (!clientId) throw new Error('TWITCH_CLIENT_ID not set');

	// Note: we do not create a temporary ApiClient here; the persistent
	// EventSub listener will be used to register handlers below.

	// Prefer reusing the persistent EventSub websocket listener to avoid creating
	// many short-lived transports (which can hit Twitch limits). Register the
	// minimal handlers on the existing listener so it will create the needed
	// subscriptions for the broadcaster.
	try {
		const persistentListener = await getEventSubs();
		const userApiClient = await getUserApi();

		// Check DB for already-recorded subscriptions for this authUserId and
		// skip registering handlers for types that already exist. This avoids
		// redundant POSTs to Twitch which respond with 409 when the subscription
		// already exists.
		const existing = await SubscriptionModel.find({ authUserId: authUserId }).lean();
		const existingTypes = new Set<string>();
		for (const ex of existing) {
			if (!ex) continue;
			if (ex.type && typeof ex.type === 'string') {
				existingTypes.add(ex.type);
				continue;
			}
			if (ex.subscriptionId) {
				const parts = String(ex.subscriptionId).split('.');
				if (parts.length >= 2) {
					const typePart = parts.length > 2 ? parts.slice(0, -1).join('.') : parts.join('.');
					existingTypes.add(typePart);
				} else {
					existingTypes.add(String(ex.subscriptionId));
				}
			}
		}

		// Also query Twitch directly for any subscriptions that exist for this
		// broadcaster but may not yet be recorded in our DB (for example after
		// a previous run). Use the provided accessToken to list subscriptions
		// scoped to that user and merge types into existingTypes.
		// Counters for enabled websocket subscriptions and their total cost.
		let enabledCount = 0;
		let currentCost = 0;

		try {
			const resp = await userApiClient.listEventSubSubscriptions(authUserId);
			const rows = resp.data;
			currentCost = resp.totalCost;
			// Compute existing types and enforce websocket limits/costs
			for (const row of rows) {
				try {
					const cond = row.condition;
					if (cond && String(cond['broadcaster_user_id'] ?? '') === String(authUserId)) {
						const t = row.type;
						if (t) existingTypes.add(t);
					}
					const transport = row.transport;
					const status = row.status.toLowerCase();
					if (transport && String(transport['method'] ?? '').toLowerCase() === 'websocket' && status === 'enabled') {
						enabledCount++;
					}
				} catch (_e) {
					// ignore malformed rows
				}
			}

			// Keep counts in variables for use by registration logic below
			// (avoids using `any` on `existingTypes`).
			// `enabledCount` and `currentCost` are captured by `safeRegister`.
		} catch (e) {
			logger.debug('Failed to fetch existing Twitch subscriptions for user, continuing', e);
		}

		const safeRegister = (type: string, registerFn: (id: string, handler: (event: TwitchEvent) => void | Promise<void>) => unknown, noOpHandler: (event: TwitchEvent) => void | Promise<void>) => {
			if (existingTypes.has(type)) {
				logger.debug(`Skipping registration for ${type} - already present for ${authUserId}`);
				return;
			}

			// Read the counts we computed earlier; default to zero when missing
			const usedEnabledCount = Number(enabledCount ?? 0);
			const usedCurrentCost = Number(currentCost ?? 0);

			const MAX_ENABLED = process.env.EVENTSUB_MAX_ENABLED ? Number(process.env.EVENTSUB_MAX_ENABLED) : 300;
			const MAX_TOTAL_COST = process.env.EVENTSUB_MAX_TOTAL_COST ? Number(process.env.EVENTSUB_MAX_TOTAL_COST) : 10;

			// If we've already reached the enabled websocket subscription count, skip
			if (usedEnabledCount >= MAX_ENABLED) {
				logger.warn(`Skipping registration for ${type} for authUser ${authUserId}: enabled websocket subscriptions limit reached (${usedEnabledCount} >= ${MAX_ENABLED})`);
				return;
			}

			// Conservatively assume each new subscription has cost 1. If adding one
			// would exceed the max_total_cost, skip and log for operator review.
			if ((usedCurrentCost + 1) > MAX_TOTAL_COST) {
				logger.warn(`Skipping registration for ${type} for authUser ${authUserId}: would exceed max_total_cost (${usedCurrentCost} + 1 > ${MAX_TOTAL_COST})`);
				return;
			}

			try {
				// Schedule registration through limiter to avoid bursting subscription POSTs
				void subscriptionLimiter.schedule(async () => {
					try {
						registerFn(authUserId as string, noOpHandler);
						// update in-memory counters to account for this scheduled create
						enabledCount = Number(enabledCount ?? 0) + 1;
						currentCost = Number(currentCost ?? 0) + 1;
					} catch (e) {
						logger.debug(`Failed to register handler for ${type} on persistent listener`, e);
					}
				});
			} catch (e) {
				logger.debug(`Failed to schedule handler registration for ${type} on persistent listener`, e);
			}
		};

		// Register minimal no-op handlers so the persistent listener creates subscriptions
		safeRegister('stream.online', (id, h) => persistentListener.onStreamOnline(id as UserIdResolvable, h), async () => undefined);
		safeRegister('stream.offline', (id, h) => persistentListener.onStreamOffline(id as UserIdResolvable, h), async () => undefined);
		safeRegister('channel.follow', (id, h) => persistentListener.onChannelFollow(id as UserIdResolvable, id as UserIdResolvable, h), async () => undefined);
		safeRegister('channel.subscribe', (id, h) => persistentListener.onChannelSubscription(id as UserIdResolvable, h), async () => undefined);
		safeRegister('channel.subscription.message', (id, h) => persistentListener.onChannelSubscriptionMessage(id as UserIdResolvable, h), async () => undefined);
		safeRegister('channel.cheer', (id, h) => persistentListener.onChannelCheer(id as UserIdResolvable, h), async () => undefined);
		safeRegister('channel.raid.from', (id, h) => persistentListener.onChannelRaidFrom(id as UserIdResolvable, h), async () => undefined);
		safeRegister('channel.raid.to', (id, h) => persistentListener.onChannelRaidTo(id as UserIdResolvable, h), async () => undefined);
		safeRegister('channel.goal.begin', (id, h) => persistentListener.onChannelGoalBegin(id as UserIdResolvable, h), async () => undefined);
		safeRegister('channel.goal.progress', (id, h) => persistentListener.onChannelGoalProgress(id as UserIdResolvable, h), async () => undefined);
		safeRegister('channel.goal.end', (id, h) => persistentListener.onChannelGoalEnd(id as UserIdResolvable, h), async () => undefined);
		safeRegister('channel.warning.send', (id, h) => persistentListener.onChannelWarningSend(id as UserIdResolvable, id as UserIdResolvable, h), async () => undefined);
		safeRegister('channel.warning.acknowledge', (id, h) => persistentListener.onChannelWarningAcknowledge(id as UserIdResolvable, id as UserIdResolvable, h), async () => undefined);
		safeRegister('channel.vip.add', (id, h) => persistentListener.onChannelVipAdd(id as UserIdResolvable, h), async () => undefined);
		safeRegister('channel.vip.remove', (id, h) => persistentListener.onChannelVipRemove(id as UserIdResolvable, h), async () => undefined);
		safeRegister('channel.moderator.add', (id, h) => persistentListener.onChannelModeratorAdd(id as UserIdResolvable, h), async () => undefined);
		safeRegister('channel.moderator.remove', (id, h) => persistentListener.onChannelModeratorRemove(id as UserIdResolvable, h), async () => undefined);

		// Attempt to register a redemption handler dynamically if the listener exposes one
		try {
			const listenerProto = Object.getPrototypeOf(persistentListener) || persistentListener;
			const candidateMethodNames = Object.getOwnPropertyNames(listenerProto).concat(Object.keys(persistentListener as unknown as Record<string, unknown>));
			const redemptionMethodName = candidateMethodNames.find((n) => /reward|redemption|customreward/i.test(n));
			if (redemptionMethodName) {
				const fn = (persistentListener as unknown as Record<string, unknown>)[redemptionMethodName] as unknown;
				if (typeof fn === 'function') {
					(fn as (...args: unknown[]) => unknown).call(persistentListener, authUserId as UserIdResolvable, async (_ev: unknown) => undefined);
					logger.debug('Registered ephemeral redemption handler on persistent EventSub listener for ' + authUserId);
				}
			}
		} catch (e) {
			logger.debug('Failed to register redemption handler on persistent listener', e);
		}

		// Give Twitch some time to create the subscriptions
		await sleep(2000);
	} catch (e) {
		// Removed temporary listener fallback to prevent creating many short-lived
		// websocket transports which can hit Twitch limits. Log the error so an
		// operator can investigate why handler registration on the persistent
		// listener failed.
		logger.warn('Failed to register handlers on persistent EventSub listener; temporary listener fallback is disabled. Investigate and restart the listener if necessary.', e as Error);
	}
}
