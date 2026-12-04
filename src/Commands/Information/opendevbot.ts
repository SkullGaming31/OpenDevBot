import type { ChatMessage } from '../../twitch/types';
import { getChatClient } from '../../chat';
import { Command } from '../../interfaces/Command';

const opendevbot: Command = {
	name: 'opendevbot',
	aliases: ['odb'],
	description: 'Information about OpenDevBot',
	usage: '!opendevbot',
	execute: async (channel: string, user: string, args: string[], text: string, msg: ChatMessage) => {
		void user; void args; void text; void msg;
		const chatClient = await getChatClient();
		const msgToSend = 'I have developed Open Dev Bot, a personalized Twitch chatbot using its own Twitch integration and discord.js. OpenDevBot is an open-source project, and you can explore its source code by executing the "!socials github" command.';
		await chatClient.say(channel, msgToSend);
	}
};
export default opendevbot;