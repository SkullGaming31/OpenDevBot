import Bank, { IBankAccount } from '../database/models/bankAccount';
import logger from '../util/logger';
import * as economyService from './economyService';
import { resolveAccountId } from './accountIdentity';

function walletKey(key?: string | null, username?: string | null) {
	const id = key && /^\d+$/.test(key) ? key : undefined;
	return resolveAccountId(username || key || '', id);
}

export async function getOrCreate(userId: string, username?: string): Promise<IBankAccount> {
	return economyService.getOrCreateAccount(walletKey(userId, username));
}

export async function deposit(userId: string, amount: number) {
	return economyService.deposit(walletKey(userId), amount);
}

export async function withdraw(userId: string, amount: number) {
	return economyService.withdraw(walletKey(userId), amount);
}

export async function creditWallet(userKey: string | null | undefined, amount: number, username?: string | null, channelId?: string | null) {
	if (!Number.isFinite(amount) || amount <= 0) return null;
	try {
		const userId = walletKey(userKey, username);
		const account = await Bank.findOneAndUpdate(
			{ userId },
			{ $inc: { 'balance.wallet': amount }, $setOnInsert: { username: username || userId, 'balance.bank': 0 } },
			{ upsert: true, returnDocument: 'after' }
		);
		return account?.balance?.wallet ?? null;
	} catch (err) {
		logger.warn('Failed to credit wallet in BankAccount', err);
		return null;
	}
}

export async function getWallet(userKey: string | null | undefined, username?: string | null, channelId?: string | null) {
	try {
		return await Bank.findOne({ userId: walletKey(userKey, username) }).lean();
	} catch (err) {
		logger.warn('Failed to read wallet in BankAccount', err);
		return null;
	}
}

export async function getWalletBalance(userKey: string | null | undefined, username?: string | null, channelId?: string | null): Promise<number> {
	const doc = await getWallet(userKey, username, channelId);
	return (doc && (doc.balance.wallet ?? 0)) || 0;
}

/** Debit only when the selected wallet has enough funds, normalizing old rows first. */
export async function debitWallet(userKey: string | null | undefined, amount: number, username?: string | null, channelId?: string | null): Promise<boolean> {
	try {
		if (!Number.isFinite(amount) || amount <= 0) return false;
		const userId = walletKey(userKey, username);
		return !!(await Bank.findOneAndUpdate(
			{ userId, 'balance.wallet': { $gte: amount } },
			{ $inc: { 'balance.wallet': -amount } },
			{ returnDocument: 'after' }
		));
	} catch (err) {
		logger.warn('Failed to debit wallet in BankAccount', err);
		return false;
	}
}

export async function transfer(from: string, to: string, amount: number, fromLogin?: string, toLogin?: string) {
	return economyService.transfer(walletKey(from, fromLogin), walletKey(to, toLogin), amount);
}

export default {
	getOrCreate,
	deposit,
	withdraw,
	creditWallet,
	debitWallet,
	transfer,
};
