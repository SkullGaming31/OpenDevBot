import type { UserIdResolvable } from '../../twitch/types';
import type { ChatMessage } from '../../twitch/types';
import logger from '../../util/logger';
import { getUserApi } from '../../api/userApiClient';
import { getChatClient } from '../../chat';
import { Command } from '../../interfaces/Command';
import { CommandUsageWebhookTOKEN, broadcasterInfo, commandUsageWebhookID } from '../../util/constants';
import { EmbedBuilder, WebhookClient } from 'discord.js';

const clipCommand: Command = {
	name: 'clip',
	description: 'Create a clip in the stream',
	usage: '!clip',
	/**
	 * Creates a clip in the stream.
	 *
	 * Checks if the stream is live, and if the user is the broadcaster, mod, sub, or a VIP.
	 * If the stream is live and the user has the required permissions, creates a new clip
	 * and sends a message to the chat with a link to the clip.
	 *
	 * @param channel - The channel where the command was issued.
	 * @param user - The user who issued the command.
	 * @param args - The command arguments, which is empty for this command.
	 * @param text - The full text of the chat message.
	 * @param msg - The chat message object containing metadata and user information.
	 */
	execute: async (channel: string, user: string, args: string[], text: string, msg: ChatMessage) => {
		logger.info('Clip command executed.');
		void user; void args; void text;
		const chatClient = await getChatClient();
		const userApiClient = await getUserApi();
		const commandUsage = new WebhookClient({ id: commandUsageWebhookID, token: CommandUsageWebhookTOKEN });
		logger.info('Initialized chat client, user API client, and command usage webhook.');
		const channelEditor = await userApiClient.channels.getChannelEditors(broadcasterInfo[0].id as UserIdResolvable);
		const isEditor = channelEditor.some(editor => editor.userId === msg.userInfo.userId);
		const isStaff = msg.userInfo.isBroadcaster || isEditor || msg.userInfo.isMod || msg.userInfo.isSubscriber || msg.userInfo.isVip;

		const clipEmbed = new EmbedBuilder()
			.setTitle('Twitch Event[Twitch Clip Created]')
			.setColor('Red')
			.addFields([
				{
					name: 'Executer',
					value: `${msg.userInfo.displayName}`,
					inline: true
				},
				...(msg.userInfo.isMod
					? [{ name: 'Mod', value: 'Yes', inline: true }]
					: msg.userInfo.isBroadcaster
						? [{ name: 'Broadcaster', value: 'Yes', inline: true }]
						: []
				)
			])
			.setFooter({ text: `${msg.userInfo.displayName} just created a clip in ${channel}'s twitch channel` })
			.setTimestamp();
		// logger.debug('Clip embed created:', clipEmbed);

		if (broadcasterInfo) {
			const stream = await userApiClient.streams.getStreamByUserId(broadcasterInfo[0].id as UserIdResolvable);
			// logger.debug('Stream info:', stream);

			if (stream !== null) {
				if (isStaff) {
					const clipId = await userApiClient.clips.createClip({ channel: broadcasterInfo[0].id as UserIdResolvable, createAfterDelay: true });
					// logger.debug('Clip ID:', clipId);

					const clipUrl = `https://clips.twitch.tv/${clipId}`;
					await chatClient.say(channel, `Clip Created: ${clipUrl}`);
					// logger.info('Clip URL sent to chat.', clipUrl);

					await commandUsage.send({ embeds: [clipEmbed] });
					// logger.info('Command usage webhook sent.');
				} else {
					await chatClient.say(channel, 'You must be the broadcaster, mod, sub, or a VIP to use this command.');
					// logger.info('User does not have required permissions.');
				}
			} else {
				await chatClient.say(channel, 'The stream must be live to use this command.');
				// logger.info('Stream is not live.');
			}
		} else {
			logger.error('broadcasterInfo is undefined.');
		}
	}
};
export default clipCommand;