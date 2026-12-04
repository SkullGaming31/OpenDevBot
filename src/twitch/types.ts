export type UserIdResolvable = string;
export type UserNameResolvable = string;

export interface TwitchUser {
	id: string;
	name: string;
	displayName: string;
	profilePictureUrl: string;
	createdAt?: Date | string;
	creationDate: Date | string;
	broadcasterType?: string;
	description?: string;
	offlinePlaceholderUrl?: string;
}

export interface TwitchEventSubSubscription {
	id: string;
	authUserId?: string;
	type: string;
	version: string;
	status: string;
	condition: Record<string, string>;
	transport: Record<string, string>;
	cost?: number;
}

export interface TwitchGame {
	id: string;
	name: string;
	boxArtUrl?: string;
}

export interface TwitchChannel {
	id: string;
	name: string;
	displayName: string;
	delay: number;
	gameId: string;
	gameName: string;
	language: string;
	tags: string[];
	title: string;
	getBroadcaster(): Promise<TwitchUser>;
	getGame(): Promise<TwitchGame | null>;
}

export interface TwitchStream {
	id: string;
	userId: string;
	userName: string;
	userDisplayName: string;
	title: string;
	gameId: string;
	gameName: string;
	viewerCount: number;
	startDate: Date | string;
}

export interface TwitchChannelEditor {
	userId: string;
	userName: string;
	displayName: string;
}

export interface TwitchFollow {
	userId: string;
	userName: string;
	displayName: string;
	followDate: Date;
}

export interface TwitchModerator {
	userId: string;
	userName: string;
	displayName: string;
}

export interface TwitchChatUserInfo {
	userId: string;
	userName: string;
	displayName: string;
	isMod: boolean;
	isBroadcaster: boolean;
	isSubscriber: boolean;
	isVip: boolean;
	isFounder: boolean;
	isFirstMessage: boolean;
}

export interface TwitchChatMessage {
	id: string;
	channelId: string;
	channelName: string;
	text: string;
	userInfo: TwitchChatUserInfo;
}

export type ChatMessage = TwitchChatMessage;

export interface TwitchChatClient {
	readonly isConnected: boolean;
	onMessage(handler: (channel: string, user: string, text: string, message: ChatMessage) => void | Promise<void>): void;
	onJoin(handler: (channel: string, user: string) => void | Promise<void>): void;
	onPart(handler: (channel: string, user: string) => void | Promise<void>): void;
	onAuthenticationFailure(handler: (message: string, retryCount: number) => void): void;
	connect(): void;
	disconnect(): Promise<void>;
	quit(channel?: string): Promise<void>;
	reconnect(): void;
	join(channel: string): Promise<void>;
	part(channel: string): Promise<void>;
	say(channel: string, message: string, options?: Record<string, unknown>, sendOptions?: Record<string, unknown>): Promise<void>;
	action(channel: string, message: string): Promise<void>;
}

export interface TwitchPaginatedResponse<T> {
	data: T[];
	total?: number;
	pagination?: { cursor?: string };
}

export interface TwitchClip {
	id: string;
	url?: string;
}

export interface TwitchStreamMarker {
	id: string;
	url: string;
	createdAt: Date | string;
	positionInSeconds: number;
}

export type HelixUser = TwitchUser;
export type HelixChannel = TwitchChannel;
export type HelixGame = TwitchGame;
export type HelixChannelEditor = TwitchChannelEditor;
export type HelixFollow = TwitchFollow;
export type ApiClient = import('./helixClient').TwitchApiClient;
export type EventSubWsListener = import('./eventSubClient').TwitchEventSubListener;
export type ChatClient = TwitchChatClient;
