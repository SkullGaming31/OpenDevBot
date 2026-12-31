import { effectiveRules } from '../../services/controlRoom';
import type { ChatMessage } from '../../twitch/types';
import { commands, getChatClient } from '../../chat';
import { Command } from '../../interfaces/Command';

const command: Command = {
	name: 'help',
	description: 'displays a list of commands in the chat',
	usage: '!help',
	execute: async (channel: string, user: string, args: string[], text: string, msg: ChatMessage) => {
		void user; void args; void text; void msg;
		const chatClient = await getChatClient();
		const rules = effectiveRules();
		if (rules.length && !rules.some(r => r.enabled)) return;
		const commandsList = (rules.length ? rules.filter(r => r.enabled).flatMap(r => [r.name, ...r.aliases]) : Array.from(commands.values())).join(', ');

		// Command names are ASCII. Reserve space for the introductory text.
		if (commandsList.length > 410) {
			const messages = splitIntoMessages(commandsList, 450);
			for (const message of messages) {
				await chatClient.say(channel, message);
			}
		} else {
			await chatClient.say(channel, `The available commands are: ${commandsList}`);
		}
	}
};
export default command;

function splitIntoMessages(text: string, maxLength: number): string[] {
	const messages: string[] = [];
	let currentMessage = '';
	const words = text.split(' ');

	for (const word of words) {
		if (currentMessage.length + word.length + 1 <= maxLength) {
			currentMessage += word + ' ';
		} else {
			messages.push(currentMessage.trim());
			currentMessage = word + ' ';
		}
	}

	if (currentMessage.trim() !== '') {
		messages.push(currentMessage.trim());
	}

	return messages;
}