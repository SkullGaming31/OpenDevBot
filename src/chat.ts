import { TwitchChatClient } from './twitch/chatClient';
import type { ChatMessage, TwitchChatClient as ChatClient } from './twitch/types';
import fs from 'fs';
import path from 'path';
import { getUserApi } from './api/userApiClient';
import { getChatAuthProvider } from './auth/authProvider';
import { LurkMessageModel } from './database/models/LurkModel';
import knownBotsModel, { Bots } from './database/models/knownBotsModel';
import { Command } from './interfaces/Command';
import { TwitchActivityWebhookID, TwitchActivityWebhookToken, broadcasterInfo, openDevBotID } from './util/constants';
import { sleep } from './util/util';
import logger from './util/logger';
import { EmbedBuilder } from 'discord.js';
import { enqueueWebhook } from './Discord/webhookQueue';
import { UserModel } from './database/models/userModel';
import { creditWallet } from './services/balanceAdapter';
import { commandRunner, moderationFilter, timerRunner } from './services/chatAutomation';
import { catalog, readSettings, registerBuiltin } from './services/controlRoom';
import { broadcast } from './util/monitorBroadcaster';
import { getUsernamesFromDatabase } from './database/tokenStore';
import { randomInt } from 'crypto';
import { lurkingUsers } from './Commands/Information/lurk';

/**
 * Handles auto-removal of a lurking user when they send a non-command message.
 * Exported for testability.
 */
export async function handleAutoRemoveLurk(channel: string, user: string, text: string, msg: ChatMessage, chatClient: { say: (c: string, m: string) => Promise<unknown> }): Promise<void> {
	if (!text.startsWith('!') && lurkingUsers.has(user)) {
		// remove user from the set (prevents duplicates by design)
		lurkingUsers.delete(user);
		try {
			await LurkMessageModel.deleteOne({ id: msg.userInfo.userId });
		} catch (delErr) {
			logger.warn('Failed to delete saved lurk message for user', { user: msg.userInfo.userId, err: delErr });
		}

		try {
			await chatClient.say(channel, `${msg.userInfo.displayName} is no longer lurking`);
		} catch (e) {
			logger.warn('Failed to announce lurk removal', e);
		}
	}
}

interface Viewer {
	channelId: string;
	login: string;
	id?: string;
	since: number;
	live: boolean;
}

const viewerWatchTimes = new Map<string, Viewer>();
const joinTimers = new Set<NodeJS.Timeout>();
const channelKey = (channel: string) => channel.replace(/^#/, '').toLowerCase();
const viewerKey = (channel: string, user: string) => channelKey(channel) + ':' + user.toLowerCase();

async function saveViewer(viewer: Viewer, now: number) {
	if (!viewer.id || !viewer.live || now <= viewer.since) return;
	const elapsed = now - viewer.since;
	viewer.since = now;
	await UserModel.findOneAndUpdate(
		{ id: viewer.id, channelId: viewer.channelId },
		{ $inc: { watchTime: elapsed }, $set: { username: viewer.login }, $setOnInsert: { roles: 'User' } },
		{ upsert: true }
	);
}

// Ensure we only start the periodic social message once per process
let periodicSocialTimerStarted = false;
let periodicChatterCreditTimerStarted = false;
let periodicChatterCreditIntervalId: NodeJS.Timeout | null = null;
// Define your constants
let PERIODIC_SAVE_INTERVAL: number;

if (process.env.ENVIRONMENT === 'prod') {
	PERIODIC_SAVE_INTERVAL = 60000; // 1 minute in production
} else {
	PERIODIC_SAVE_INTERVAL = 30000; // 30 seconds in development or debug mode
}

export const commands: Set<string> = new Set<string>();
// Tracks channels the bot has joined in this process (best-effort cache)
export const joinedChannels: Set<string> = new Set<string>();
/**
 * Recursively loads all commands in a given directory and its subdirectories.
 * @param commandsDir The directory to load commands from
 * @param commands The object to store the loaded commands in
 */
async function loadCommands(commandsDir: string, commands: Record<string, Command>, client?: ChatClient): Promise<void> {
	const commandModules = fs.readdirSync(commandsDir);

	for (const module of commandModules) {
		const modulePath = path.join(commandsDir, module);

		// Skip archived command directories (case-insensitive) to avoid loading unused/archived commands
		if (fs.statSync(modulePath).isDirectory()) {
			const base = path.basename(modulePath).toLowerCase();
			if (base === 'archive') {
				continue;
			}
			await loadCommands(modulePath, commands, client); // Recursively load commands in subdirectories
			continue;
		}

		if (!isAllowedFileExtension(module) || isIndexFile(module)) { continue; }

		const { name } = path.parse(module);
		const loaded = await import(modulePath);
		if (client) loaded.registerChatHandlers?.(client);
		const command = loaded.default;
		// Set the name property within the command object if it's not already set
		command.name = command.name || name;
		registerBuiltin(command, path.basename(commandsDir));
		commands[command.name.toLowerCase()] = command; // Register the command with its name
		registerCommand(command, name);
	}
}
export async function ensureCommandCatalog() {
	if (initialization) await initialization;
	else if (!catalog.size) await loadCommands(path.join(__dirname, 'Commands'), Object.create(null));
	return [...catalog.values()];
}

function isAllowedFileExtension(module: string): boolean {
	// Accept both TypeScript and JavaScript files so commands load correctly
	// in both development (source .ts) and built (dist .js) environments.
	return module.endsWith('.ts') || module.endsWith('.js');
}

// Helper removed: environment checks use `process.env.ENVIRONMENT` directly.

function isIndexFile(module: string): boolean { return module === 'index.ts' || module === 'index.js'; }

// ViewerWatchTime interface intentionally removed; inline type is used above

async function startPeriodicChatterCreditTimer(userApiClient: Awaited<ReturnType<typeof getUserApi>>): Promise<void> {
	if (periodicChatterCreditTimerStarted) {
		return;
	}

	periodicChatterCreditTimerStarted = true;

	let elapsed = 0;
	let running = false;
	const creditCycle = async () => {
		if (running) return;
		running = true;
		try {
			const economy = readSettings().config.economy;
			elapsed += 30;
			if (elapsed < economy.rewardSeconds) return;
			elapsed = 0;
			const { reward } = economy;
			const broadcasterUserId = broadcasterInfo[0]?.id;
			if (!reward || !broadcasterUserId) return;
			// Check live status first
			let isLive = false;
			try {
				const stream = await userApiClient.streams.getStreamByUserId(broadcasterUserId);
				isLive = stream !== null;
			} catch (err) {
				logger.warn('Could not determine stream status; skipping credit cycle', String(err));
				return;
			}

			if (!isLive) return;

			// Fetch chatters in pages of 100 and credit them
			let after: string | undefined;
			const seen = new Set<string>();
			const cursors = new Set<string>();
			const unavailable = new Set<string>();
			/* eslint-disable no-constant-condition */
			while (true) {
				const resp = await userApiClient.chat.getChatters(broadcasterUserId, { after, limit: 100 });
				if (broadcasterInfo[0]?.id !== broadcasterUserId) return;
				const chatters = resp?.data || [];
				const ids = [...new Set(chatters.map(c => c.userId).filter(id => id && !seen.has(id)))];
				const amounts = new Map<string, number>();
				if (ids.length) {
					await Promise.all((['subscriber', 'vip', 'moderator'] as const).map(async role => {
						const factor = economy[`${role}Multiplier`];
						if (factor === 1 || unavailable.has(role)) return;
						try {
							const members = await userApiClient.getChatterRoleIds(role, broadcasterUserId, ids);
							const amount = Math.floor(reward * Math.round(factor * 10) / 10);
							for (const id of members) amounts.set(id, Math.max(amounts.get(id) ?? reward, amount));
						} catch (error) {
							unavailable.add(role);
							logger.warn(`Skipping ${role} bonus this cycle after Twitch lookup failure`, error);
						}
					}));
				}
				if (broadcasterInfo[0]?.id !== broadcasterUserId || periodicChatterCreditIntervalId !== timer) return;
				for (const chatter of chatters) {
					if (!chatter.userId || seen.has(chatter.userId)) continue;
					seen.add(chatter.userId);
					const amount = amounts.get(chatter.userId) ?? reward;
					try {
						const knownBots = await knownBotsModel.findOne<Bots>({ username: chatter.userName });
						const isBot = knownBots && chatter.userName.toLowerCase() === knownBots.username.toLowerCase();
						const isIgnoredUser = ['opendevbot', 'streamelements', 'streamlabs'].includes(chatter.userName.toLowerCase());
						if (!isBot && !isIgnoredUser) {
							const channelId = broadcasterUserId;
							const existingUser = await UserModel.findOne({ id: chatter.userId, channelId });
							if (existingUser) {
								await creditWallet(chatter.userId, amount, existingUser.username, channelId);
							} else {
								try {
									await UserModel.create({ id: chatter.userId, username: chatter.userName, channelId, roles: 'User' });
									await creditWallet(chatter.userId, amount, chatter.userName, channelId);
								} catch (e) {
									if (e instanceof Error && e.message.includes('E11000')) {
										logger.warn(`Duplicate user insert race for ${chatter.userName}`);
									} else {
										logger.error('Error creating new user during credit cycle', e as Error);
									}
								}
							}
						}
					} catch (e) {
						logger.error('Error during crediting chatter', e as Error);
					}
				}
				after = resp?.pagination?.cursor;
				if (!after || cursors.has(after)) break;
				cursors.add(after);
			}
			/* eslint-enable no-constant-condition */
		} catch (error: unknown) {
			logger.error('Periodic chatter credit timer failed', error as Error);
		} finally {
			running = false;
		}
	};

	// Read settings on each half-minute boundary without restarting chat or replaying missed cycles.
	const timer = setInterval(() => void creditCycle(), 30000);
	periodicChatterCreditIntervalId = timer;
}

/**
 * Initializes the Twitch chat client and sets up event listeners for commands.
 *
 * The function loads commands from the Commands directory and sets up an event
 * listener for the onMessage event. The event listener checks if the message
 * starts with a valid command and executes the corresponding command if it does.
 * The function also checks if the user is a moderator or broadcaster and
 * restricts access to moderator-only commands.
 * Additionally, the function handles specific chat messages for lurk messages,
 */
export async function initializeChat(): Promise<void> {
	if (!initialization) {
		initialization = initializeClient().catch(error => {
			initialization = undefined;
			throw error;
		});
	}
	return initialization;
}

let initialization: Promise<void> | undefined;

async function initializeClient(): Promise<void> {
	// Load commands
	const chatClient = await getChatClient();
	const commandsDir = path.join(__dirname, 'Commands');
	const commands: Record<string, Command> = {};
	await loadCommands(commandsDir, commands, chatClient);
	const userApiClient = await getUserApi();
	const TWITCH_ACTIVITY_ID = TwitchActivityWebhookID;
	const TWITCH_ACTIVITY_TOKEN = TwitchActivityWebhookToken;
	const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const getSavedLurkMessage = async (displayName: string) => {
		// prefer indexed lowercase field for exact case-insensitive match
		try {
			const lower = String(displayName).toLowerCase();
			const byLower = await LurkMessageModel.findOne({ displayNameLower: lower }).exec();
			if (byLower) return byLower;

			// fallback to regex if the indexed field isn't populated
			const re = new RegExp(`^${escapeRegExp(displayName)}$`, 'i');
			return await LurkMessageModel.findOne({ displayName: re }).exec();
		} catch (e) {
			logger.warn(`Failed to lookup saved lurk message for ${displayName}: ${e}`);
			return null;
		}
	};

	// Handle commands
	const editorCache = new Map<string, { expires: number; ids: Promise<Set<string>> }>();
	async function getEditors(channelId: string) {
		const cached = editorCache.get(channelId);
		if (cached && cached.expires > Date.now()) return cached.ids;
		const ids = userApiClient.channels.getChannelEditors(channelId)
			.then(rows => new Set(rows.map(editor => editor.userId)))
			.catch(error => {
				editorCache.delete(channelId);
				logger.warn('Could not load Twitch editors', error);
				return new Set<string>();
			});
		editorCache.set(channelId, { expires: Date.now() + 60_000, ids });
		return ids;
	}

	const run = commandRunner(chatClient, userApiClient, commands, getEditors);
	const filter = moderationFilter();
	const tick = timerRunner(chatClient, userApiClient, () => chatClient === chatClientInstance ? broadcasterInfo[0] : undefined);
	void tick();
	customTimer = setInterval(() => void tick(), 10000);
	const commandHandler = async (channel: string, user: string, text: string, msg: ChatMessage) => {

		// Emit a monitor event for the dashboard UI (if connected)
		try { broadcast('chat:message', { channel, user, text, id: msg.id, displayName: msg.userInfo?.displayName }); } catch (e) { logger.debug('broadcast failed', e); }

		const action = filter(msg, text);
		if (action) {
			if (action === 'delete' && msg.channelId && msg.id) {
				try { await userApiClient.moderation.deleteChatMessages(msg.channelId, msg.id); }
				catch (error) { logger.warn('Unable to remove filtered chat message', error); }
			}
			return;
		}
		const lowerText = text.toLowerCase();

		// Auto-remove lurk when a lurking user sends any non-command chat message
		await handleAutoRemoveLurk(channel, user, text, msg, chatClient);

		// extract mentioned usernames (only used when message contains @)
		const mentionedUsers = lowerText
			.split(/\s+/)
			.filter(w => w.startsWith('@'))
			.map(w => w.slice(1).replace(/[^a-z0-9_]/g, ''));

		// Only process saved lurk messages if the message contains a mention
		if (mentionedUsers.length) {
			const mentioned = mentionedUsers[0];
			const savedLurkMessage = await getSavedLurkMessage(mentioned);
			if (savedLurkMessage && lowerText.includes(`@${String(savedLurkMessage.displayName).toLowerCase()}`)) {
				await chatClient.say(channel, `${msg.userInfo.displayName}, ${savedLurkMessage.displayName}'s lurk message: ${savedLurkMessage.message}`);
			}
		}
		if (text.includes('overlay expert') && channel === '#canadiendragon') {
			await chatClient.say(channel, `Hey ${msg.userInfo.displayName}, are you tired of spending hours configuring your stream's overlays and alerts? Check out Overlay Expert! With our platform, you can create stunning visuals for your streams without any OBS or streaming software knowledge. Don't waste time on technical details - focus on creating amazing content. Visit https://overlay.expert/support for support and start creating today! 🎨🎥, For support, see https://overlay.expert/support`);
		}
		if (text.includes('overlay designer') && channel === '#canadiendragon') {
			await chatClient.say(channel, `Hey ${msg.userInfo.displayName}, do you have an eye for design and a passion for creating unique overlays? Check out https://overlay.expert/designers to learn how you can start selling your designs and making money on Overlay Expert. Don't miss this opportunity to turn your creativity into cash!`);
		}
		if (text.includes('wl') && channel === '#canadiendragon') {
			const amazon = 'https://www.amazon.ca/hz/wishlist/ls/354MPD0EKWXZN?ref_=wl_share';
			setTimeout(async () => { await chatClient.say(channel, `check out the Wish List here if you would like to help out the stream ${amazon}`); }, 1800000);
		}
		if (text.includes('Want to become famous?') && msg.channelId) {

			// Check if user is staff (moderator, broadcaster, or editor)
			const isStaff = msg.userInfo.isMod || msg.userInfo.isBroadcaster ||
				(await userApiClient.channels.getChannelEditors(msg.channelId)).some(editor => editor.userId === msg.userInfo.userId);

			// Don't ban staff members
			if (isStaff) return;

			// Create embed for ban message
			const displayName = msg.userInfo.displayName;

			const banEmbed: EmbedBuilder = new EmbedBuilder()
				.setTitle('TwitchBan[Automated Ban]')
				.setAuthor({ name: displayName })
				.setColor('Red')
				.addFields([
					{ name: 'User:', value: displayName, inline: true },
					{ name: 'Reason:', value: 'Promoting/Selling followers (violates Twitch TOS)', inline: true },
				])
				.setFooter({ text: `Someone just got BANNED from ${channel}'s channel` })
				.setTimestamp();

			try {
				// Perform moderation actions:
				// - Delete user's message
				await userApiClient.moderation.deleteChatMessages(msg.channelId, msg.id);
				// - Sleep for 1 second (optional delay)
				await sleep(1000);
				// - Ban user
				await userApiClient.moderation.banUser(msg.channelId, {
					user: msg.userInfo.userId,
					reason: 'Promoting selling followers (violates Twitch TOS)',
				});
				// - Sleep for 1 second (optional delay)
				await sleep(1000);
				// - Send chat message notifying ban
				await chatClient.say(channel, `${msg.userInfo.displayName} bugger off with your scams and frauds, you have been removed from this channel, have a good day`);
				// - Send embed to activity feed
				await enqueueWebhook(TWITCH_ACTIVITY_ID, TWITCH_ACTIVITY_TOKEN, { embeds: [banEmbed] });
			} catch (error: unknown) {
				if (error instanceof Error) {
					logger.error(error);
				}
			}
		}
		if (text.startsWith('!')) {
			try { await run(channel, user, text, msg); }
			catch (error) { logger.error('Command failed', error); }
		} else {
			if (text.includes('!join') || text.includes('!pokecatch') || text.includes('!pokestart')) return;
			if (process.env.ENVIRONMENT === 'dev' || process.env.ENVIRONMENT === 'debug') {
				await chatClient.say(channel, 'Command not recognized, please try again');
			}
		}

		const timerMessages = [
			'Commands available with !help',
			'Check out all my social media by using the !social command, or check out the commands by executing !help',
			'are you enjoying the stream? Be sure to follow to stay up to date with all my latest content!',
			'Check out Overlay Expert to create stunning overlays for your stream without OBS needed! Visit https://overlay.expert to begin or visit https://overlay.expert/support for support! 🎨🎥',
			'Are you an overlay designer? Start selling your designs on Overlay Expert today! Visit https://overlay.expert/designers to learn more.',
			'Lurkers are appreciated! twitch has changed lurking to needing 1 message to be sent every 30 minutes to count as a viewer, so be sure to say hi every once in a while!',
		];
		// Periodic social message runner: runs once after the initial delay,
		// then repeats every `SOCIAL_INTERVAL_MS` (10 minutes). Guarded so it
		// cannot be started multiple times in the same process.
		if (!periodicSocialTimerStarted) {
			periodicSocialTimerStarted = true;
			const SOCIAL_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes in milliseconds
			const sendSocial = async () => {
				try {
					const broadcaster = broadcasterInfo[0];
					if (!readSettings().config.social || !broadcaster?.id || !broadcaster.name) return;
					const streamer = await userApiClient.streams.getStreamByUserId(broadcaster.id);
					if (streamer !== null) {
						const message = timerMessages[randomInt(timerMessages.length)];
						await chatClient.say(broadcaster.name, message);
					}
				} catch (err) {
					logger.error('Periodic social message failed', err as Error);
				}
			};

			// Start after an initial delay to avoid spamming on startup. We send
			// once after the delay, then schedule a repeating interval with the
			// same 10-minute period. This avoids an immediate send at startup.
			socialTimeoutId = setTimeout(() => {
				// send once after delay, then every interval
				sendSocial().catch((e) => { logger.error('Error sending periodic social message', e); });
				socialIntervalId = setInterval(() => sendSocial().catch((e) => { logger.error('Error sending periodic social message', e); }), SOCIAL_INTERVAL_MS);
			}, SOCIAL_INTERVAL_MS);
		}
	};
	chatClient.onMessage(commandHandler);
	chatClient.onAuthenticationFailure((text: string, retryCount: number) => { logger.warn('Attempted to connect to a channel ', text, retryCount); });
	void startPeriodicChatterCreditTimer(userApiClient);
}

/**
 * Registers a command with the given name and optional aliases.
 * The command will be available to be executed by users in the chat.
 * @param newCommand The command to be registered.
 * @param name The name of the command.
 */
function registerCommand(newCommand: Command, name: string) {
	// Register the command with the provided name
	commands.add(name);
	if (process.env.ENVIRONMENT === 'debug') {
		logger.debug(`Registered command: ${name}`);
	}
	if (newCommand.aliases) {
		newCommand.aliases.forEach((alias) => {
			commands.add(alias);
			if (process.env.ENVIRONMENT === 'debug') {
				logger.debug(`Registered alias for ${name}: ${alias}`);
			}
		});
	}
}

// command helpers have been moved to `src/util/commandHelpers.ts`

// holds the ChatClient
let chatClientInstance: ChatClient | undefined;
let disconnectCount = 0;
export function getChatDisconnectCount(): number { return disconnectCount; }

/** Return the current client without creating or reconnecting it. */
export function getExistingChatClient(): ChatClient | undefined {
	return chatClientInstance;
}
// IDs for timers started by this module so they can be cleared on shutdown
let periodicSaveIntervalId: NodeJS.Timeout | null = null;
let customTimer: NodeJS.Timeout | undefined;
let socialTimeoutId: NodeJS.Timeout | null = null;
let socialIntervalId: NodeJS.Timeout | null = null;
/**
 * Returns the ChatClient instance which is used to interact with the Twitch chat.
 * If the instance does not exist, it is created and connected to the channels
 * specified in the database.
 * @returns {Promise<ChatClient>} The ChatClient instance.
 */
let opening: Promise<ChatClient> | undefined;

export async function getChatClient(): Promise<ChatClient> {
	if (chatClientInstance) return chatClientInstance;
	if (!opening) opening = openChatClient().finally(() => { opening = undefined; });
	return opening;
}

async function openChatClient(): Promise<ChatClient> {
	const api = await getUserApi();
	const auth = await getChatAuthProvider();
	const usernames = await getUsernamesFromDatabase();
	const client = new TwitchChatClient(auth, []);
	const moderatorChecks = new Set<string>();
	const streams = new Map<string, Promise<boolean>>();
	function isLive(id: string) {
		const cached = streams.get(id);
		if (cached) return cached;
		const status = api.streams.getStreamByUserId(id).then(stream => !!stream).catch(error => {
			logger.warn('Watch time paused after stream lookup failure', error);
			return false;
		});
		streams.set(id, status);
		return status;
	}

	client.onJoin(async (channel, user) => {
		const broadcaster = broadcasterInfo.find(info => channelKey(info.name) === channelKey(channel));
		if (!broadcaster || client !== chatClientInstance) return;
		const channelId = broadcaster.id;
		if (user.toLowerCase() === 'opendevbot') {
			if (moderatorChecks.has(channelId)) return;
			moderatorChecks.add(channelId);
			let isMod: boolean;
			try {
				isMod = await api.moderation.checkUserMod(channelId, openDevBotID);
			} catch (error) {
				moderatorChecks.delete(channelId);
				logger.warn('Could not verify bot moderator status for channel ' + channelId, error);
				return;
			}
			if (!isMod && client === chatClientInstance && client.isConnected) {
				await client.say(channel, 'OpenDevBot is connected. Please make me a moderator to enable moderation commands.');
			}
			return;
		}
		const key = viewerKey(channel, user);
		if (viewerWatchTimes.has(key)) return;
		const viewer: Viewer = { channelId, login: user, since: Date.now(), live: false };
		viewerWatchTimes.set(key, viewer);
		try {
			const [live, account] = await Promise.all([isLive(channelId), api.users.getUserByName(user)]);
			if (viewerWatchTimes.get(key) !== viewer) return;
			if (!account) { viewerWatchTimes.delete(key); return; }
			viewer.id = account.id;
			viewer.live = live;
		} catch (error) {
			if (viewerWatchTimes.get(key) === viewer) viewerWatchTimes.delete(key);
			logger.warn('Unable to track Twitch viewer', error);
		}
	});

	client.onPart(async (channel, user) => {
		if (client !== chatClientInstance) return;
		const key = viewerKey(channel, user);
		const viewer = viewerWatchTimes.get(key);
		if (!viewer) return;
		viewerWatchTimes.delete(key);
		await saveViewer(viewer, Date.now());
	});

	client.onDisconnect?.(() => {
		if (client !== chatClientInstance) return;
		disconnectCount++;
		viewerWatchTimes.clear();
		streams.clear();
		moderatorChecks.clear();
	});

	let saving = false;
	async function saveWatchTimes() {
		if (saving || client !== chatClientInstance) return;
		saving = true;
		streams.clear();
		const now = Date.now();
		try {
			for (const [key, viewer] of [...viewerWatchTimes]) {
				const live = await isLive(viewer.channelId);
				if (viewerWatchTimes.get(key) !== viewer) continue;
				if (live && viewer.live) await saveViewer(viewer, now);
				viewer.live = live;
				viewer.since = now;
			}
		} finally { saving = false; }
	}

	chatClientInstance = client;
	client.connect();
	periodicSaveIntervalId = setInterval(() => {
		void saveWatchTimes().catch(error => logger.error('Watch time update failed', error));
	}, PERIODIC_SAVE_INTERVAL);
	for (const username of usernames) {
		const normalized = channelKey(username.trim());
		if (!normalized || normalized === 'opendevbot' || normalized === String(openDevBotID)) continue;
		joinedChannels.add(normalized);
		const timer = setTimeout(() => {
			joinTimers.delete(timer);
			if (client !== chatClientInstance || !joinedChannels.has(normalized)) return;
			void client.join(normalized).catch(error => {
				joinedChannels.delete(normalized);
				logger.warn('Twitch channel join failed', error);
			});
		}, 2000);
		joinTimers.add(timer);
	}
	return client;
}


/**
 * Restart the chat subsystem: shutdown the existing client (if any), clear
 * module-level state, and recreate a fresh client. Useful for picking up
 * new tokens or updated channel list without restarting the process.
 */
let restarting: Promise<void> | undefined;
export function restartChat(): Promise<void> {
	restarting ??= restartClient().finally(() => { restarting = undefined; });
	return restarting;
}

async function restartClient(): Promise<void> {
	try {
		await shutdownChat();
		await initializeChat();
		logger.info('Chat subsystem restarted');
	} catch (e) {
		logger.error('Failed to restart chat subsystem', e as Error);
		throw e;
	}
}

export async function stopChat(): Promise<void> {
	await shutdownChat();
	chatClientInstance = undefined;
	logger.info('Chat subsystem stopped');
}

/**
 * Gracefully shutdown the chat client and clear timers started by this module.
 * Useful for tests and for clean process exit.
 */
export async function shutdownChat(): Promise<void> {
	try {
		if (initialization || opening) await Promise.allSettled([initialization, opening]);
		initialization = undefined;
		clearInterval(customTimer);
		customTimer = undefined;
		if (socialTimeoutId) {
			clearTimeout(socialTimeoutId);
			socialTimeoutId = null;
		}
		if (socialIntervalId) {
			clearInterval(socialIntervalId);
			socialIntervalId = null;
		}
		if (periodicSaveIntervalId) {
			clearInterval(periodicSaveIntervalId);
			periodicSaveIntervalId = null;
		}
		if (periodicChatterCreditIntervalId) {
			clearInterval(periodicChatterCreditIntervalId);
			periodicChatterCreditIntervalId = null;
			periodicChatterCreditTimerStarted = false;
		}

		for (const timer of joinTimers) clearTimeout(timer);
		joinTimers.clear();
		joinedChannels.clear();
		periodicSocialTimerStarted = false;
		const viewers = [...viewerWatchTimes.values()];
		viewerWatchTimes.clear();
		const client = chatClientInstance;
		chatClientInstance = undefined;
		await Promise.allSettled(viewers.map(viewer => saveViewer(viewer, Date.now())));
		if (client) {
			try {
				await client.disconnect();
			} catch (e) {
				logger.error('Error disconnecting chat client during shutdown', e as Error);
			}
		}
	} catch (err) {
		logger.error('Error during shutdownChat', err as Error);
	}
}
/**
 * Leave a single channel at runtime. Mirrors `joinChannel`.
 * @param username Twitch login name (without #)
 */
export async function partChannel(username: string): Promise<void> {
	try {
		if (!username) return;
		const client = await getChatClient();
		if (!client) {
			logger.warn('partChannel: chat client not available');
			return;
		}
		const normalized = username.startsWith('#') ? username.slice(1) : username;
		const partFn = (client as unknown as { part?: (ch: string) => Promise<void> }).part;
		if (typeof partFn === 'function') {
			await partFn.call(client, normalized);
		}
		joinedChannels.delete(normalized);
		if (process.env.ENVIRONMENT === 'dev') logger.info(`Dynamically parted channel: ${normalized}`);
	} catch (err) {
		logger.error('partChannel failed for', username, err as Error);
	}
}
/**
 * Join a single channel at runtime. Useful for onboarding a new user/token
 * so the bot starts listening to their chat without a restart.
 * @param username Twitch login name (without #)
 */
export async function joinChannel(username: string): Promise<void> {
	try {
		if (!username) return;
		const client = await getChatClient();
		if (!client) {
			logger.warn('joinChannel: chat client not available');
			return;
		}
		const normalized = username.startsWith('#') ? username.slice(1) : username;
		if (normalized.toLowerCase() === 'opendevbot') return;
		await client.join(normalized);
		// track joined channel locally
		try { joinedChannels.add(normalized); } catch (e) { logger.debug('joinedChannels.add failed (dynamic)', e); }
		if (process.env.ENVIRONMENT === 'dev') logger.info(`Dynamically joined channel: ${normalized}`);
	} catch (err: unknown) {
		if (err instanceof Error) {
			if (err.message.includes('Already joined')) {
				logger.info('joinChannel: already joined', username);
				return;
			}
			// logger.error('joinChannel failed for', username, err as Error);
		}
	}
}

// username/token DB access lives in src/database/tokenStore.ts

// Re-export token store helper to preserve backwards compatibility for tests
export { getUsernamesFromDatabase } from './database/tokenStore';
