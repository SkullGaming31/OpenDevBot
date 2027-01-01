import BankAccount, { IBankAccount } from '../database/models/bankAccount';
import ChannelPointsRedemptionGrant from '../database/models/channelPointsRedemption';
import TransactionLog from '../database/models/transactionLog';
import MarketplaceItem from '../database/models/marketplaceItem';
import { withSqliteTransaction } from '../database/sqliteConnection';

export class EconomyError extends Error { }

/** Find an account by Twitch user ID, creating an empty bank and wallet if absent. */
export async function getOrCreateAccount(userId: string): Promise<IBankAccount> {
	let acct = await BankAccount.findOne({ userId });
	if (!acct) {
		acct = new BankAccount({ userId, balance: { bank: 0, wallet: 0 } });
		await acct.save();
	}
	return acct;
}

function assertPositiveAmount(amount: number): void {
	if (!Number.isFinite(amount) || amount <= 0) throw new EconomyError('Amount must be positive');
}

function ensureBalanceObject(acct: { balance?: unknown }): void {
	if (acct.balance === undefined || acct.balance === null) {
		acct.balance = { bank: 0, wallet: 0 };
	} else if (typeof acct.balance === 'number') {
		acct.balance = { bank: acct.balance, wallet: 0 };
	} else if (typeof acct.balance === 'object' && !Array.isArray(acct.balance)) {
		const balance = acct.balance as { bank?: unknown; wallet?: unknown };
		acct.balance = {
			bank: typeof balance.bank === 'number' ? balance.bank : 0,
			wallet: typeof balance.wallet === 'number' ? balance.wallet : 0,
		};
	}
}

/** Commit both sides of a wallet/bank move and its audit entry together. */
export function moveBankFunds(userId: string, amount: number, direction: 'deposit' | 'withdraw') {
	assertPositiveAmount(amount);
	const source = direction === 'deposit' ? 'wallet' : 'bank';
	const delta = direction === 'deposit' ? amount : -amount;
	return withSqliteTransaction(() => {
		const account = BankAccount.findOneAndUpdate(
			{ userId, ['balance.' + source]: { $gte: amount } },
			{ $inc: { 'balance.bank': delta, 'balance.wallet': -delta } },
			{ returnDocument: 'after' }
		).execSync();
		if (!account) throw new EconomyError('Insufficient ' + source + ' funds');
		TransactionLog.createSync({
			type: direction, amount, ...(direction === 'deposit' ? { to: userId } : { from: userId }),
			meta: { source },
		});
		return account;
	});
}

function depositSync(userId: string, amount: number, meta?: Record<string, unknown>) {
	const acct = BankAccount.findOneAndUpdate(
		{ userId },
		{ $inc: { 'balance.bank': amount }, $setOnInsert: { userId }, $set: { updatedAt: new Date() } },
		{ upsert: true, returnDocument: 'after' }
	).execSync();
	if (!acct) throw new EconomyError('Failed to deposit funds');
	ensureBalanceObject(acct);
	TransactionLog.createSync({ type: 'deposit', to: userId, amount, meta: meta ?? {} });
	return acct;
}

function withdrawSync(userId: string, amount: number, meta?: Record<string, unknown>) {
	const acct = BankAccount.findOneAndUpdate(
		{ userId, 'balance.bank': { $gte: amount } },
		{ $inc: { 'balance.bank': -amount }, $set: { updatedAt: new Date() } },
		{ returnDocument: 'after' }
	).execSync();
	if (!acct) throw new EconomyError('Insufficient funds');
	ensureBalanceObject(acct);
	TransactionLog.createSync({ type: 'withdraw', from: userId, amount, meta: meta ?? {} });
	return acct;
}

export async function deposit(userId: string, amount: number, meta?: Record<string, unknown>) {
	assertPositiveAmount(amount);
	return withSqliteTransaction(() => depositSync(userId, amount, meta));
}

export async function withdraw(userId: string, amount: number, meta?: Record<string, unknown>) {
	assertPositiveAmount(amount);
	return withSqliteTransaction(() => withdrawSync(userId, amount, meta));
}

/**
 * Award a wallet reward once per Twitch redemption. The redemption record,
 * wallet change, and transaction log share one SQLite transaction so retries
 * cannot pay twice or leave a claim recorded without its currency grant.
 */
export async function grantChannelPointsWalletReward(
	redemptionId: string,
	userId: string,
	username: string,
	rewardTitle: string,
	amount: number,
	checkIn?: { bonus: number; capDays: number; redeemedAt: string },
): Promise<boolean> {
	assertPositiveAmount(amount);
	if (!redemptionId.trim() || !userId.trim()) {
		throw new EconomyError('A Twitch redemption ID and user ID are required to grant a reward');
	}

	return withSqliteTransaction(() => {
		if (ChannelPointsRedemptionGrant.findOne({ redemptionId }).execSync()) return false;

		const existing = BankAccount.findOne({ userId }).execSync();
		if (existing) ensureBalanceObject(existing);
		// Only the first redemption of a newer UTC day advances the streak.
		let progress: { checkInDay: number; checkInStreak: number } | undefined;
		if (checkIn && checkIn.bonus > 0) {
			const timestamp = Date.parse(checkIn.redeemedAt);
			const now = Date.now();
			const day = Math.floor((Number.isFinite(timestamp) && timestamp >= 0 ? Math.min(timestamp, now) : now) / 86400000);
			if (existing?.checkInDay === undefined || day > existing.checkInDay) {
				const streak = existing?.checkInDay === day - 1 ? (existing.checkInStreak ?? 0) + 1 : 1;
				progress = { checkInDay: day, checkInStreak: streak };
				amount += (Math.min(streak, checkIn.capDays) - 1) * checkIn.bonus;
			}
		}
		const balance = existing?.balance ?? { bank: 0, wallet: 0 };
		const wallet = balance.wallet + amount;
		if (!Number.isSafeInteger(wallet)) throw new EconomyError('Invalid reward balance');

		const account = BankAccount.findOneAndUpdate(
			{ userId },
			{
				$setOnInsert: { userId, username },
				$set: { balance: { ...balance, wallet }, ...progress, updatedAt: new Date() },
			},
			{ upsert: true, returnDocument: 'after' },
		).execSync();
		if (!account) throw new EconomyError('Failed to credit channel points reward');

		ChannelPointsRedemptionGrant.createSync({ redemptionId, userId, rewardTitle, amount });
		TransactionLog.createSync({
			type: 'reward',
			to: userId,
			amount,
			meta: { source: 'twitch_channel_points', redemptionId, rewardTitle, ...progress },
		});
		return true;
	});
}

export async function transfer(from: string, to: string, amount: number, meta?: Record<string, unknown>) {
	assertPositiveAmount(amount);
	withSqliteTransaction(() => {
		withdrawSync(from, amount, meta);
		depositSync(to, amount, meta);
		TransactionLog.createSync({ type: 'transfer', from, to, amount, meta: meta ?? {} });
	});
}

export async function listMarketplace() {
	return MarketplaceItem.find({}).lean();
}

export async function buyItem(buyerId: string, itemId: string) {
	// Debit the buyer, remove the listing, credit the seller, and log the
	// purchase together so a failure rolls the entire exchange back.
	return withSqliteTransaction(() => {
		const item = MarketplaceItem.findOne({ itemId }).execSync();
		if (!item) throw new EconomyError('Item not found');

		const buyer = BankAccount.findOneAndUpdate(
			{ userId: buyerId, 'balance.bank': { $gte: item.price } },
			{ $inc: { 'balance.bank': -item.price }, $set: { updatedAt: new Date() } },
			{ returnDocument: 'after' }
		).execSync();
		if (!buyer) throw new EconomyError('Insufficient funds');

		const removed = MarketplaceItem.findOneAndDeleteSync({ itemId });
		if (!removed) throw new EconomyError('Item no longer available');

		const seller = BankAccount.findOneAndUpdate(
			{ userId: item.sellerId },
			{ $inc: { 'balance.bank': item.price }, $setOnInsert: { userId: item.sellerId }, $set: { updatedAt: new Date() } },
			{ upsert: true, returnDocument: 'after' }
		).execSync();
		if (!seller) throw new EconomyError('Failed to credit seller');

		TransactionLog.createSync({ type: 'purchase', from: buyerId, to: item.sellerId, amount: item.price, meta: { itemId } });
		return { success: true };
	});
}
