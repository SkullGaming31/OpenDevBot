/** Keep the IRC payload within the bot's UTF-8 safety margin. */
export const CHAT_MESSAGE_BYTES = 450;

export function exceedsChatLimit(message: string): boolean {
	return Buffer.byteLength(message, 'utf8') > CHAT_MESSAGE_BYTES;
}
