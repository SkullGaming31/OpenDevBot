import type { ChatMessage } from '../../twitch/types';
import { getChatClient } from '../../chat';
import { UserModel } from '../../database/models/userModel';
import BankAccount from '../../database/models/bankAccount';
import { withSqliteTransaction } from '../../database/sqliteConnection';
import { resolveAccountId } from '../../services/accountIdentity';
import { getEconomyCurrencyName } from '../../services/economyCurrency';
import { Command } from '../../interfaces/Command';

interface ItemPrices {
	[itemName: string]: {
		name: string;
		price: number;
	};
}

const itemSellPrices: ItemPrices = {
	item1: { name: 'disguise', price: 100 },
	item2: { name: 'Lockpick', price: 250 },
	item3: { name: 'Flashlight', price: 500 },
	item4: { name: 'Getaway Car', price: 20000 },
	item5: { name: 'HackingDevice', price: 1500 }
};

const shop: Command = {
	name: 'shop',
	description: 'Buy items from a shop',
	usage: '!shop <buy|sell|list> [itemname]',
	/**
	 * Executes the shop command.
	 * 
	 * @param channel The channel where the command was invoked.
	 * @param user The user who invoked the command.
	 * @param args The arguments passed to the command, which can be 'buy', 'sell', or 'list'.
	 * @param text The full text of the message.
	 * @param msg The chat message object containing metadata and user information.
	 * 
	 * The function performs the following actions based on the command:
	 * - 'buy': Buys an item from the shop and removes the cost from the user's balance.
	 * - 'sell': Sells an item from the user's inventory and adds the sell price to the user's balance.
	 * - 'list': Lists the available items in the shop.
	 */
	execute: async (channel: string, user: string, args: string[], text: string, msg: ChatMessage) => {
		void text;
		const chatClient = await getChatClient();

		const action = args[0];
		const itemName = args.slice(1).join(' ');
		const userId = msg.userInfo.userId;

		if (!action) {
			return chatClient.say(channel, `Please provide a valid action. Usage: ${shop.usage}`);
		}

		switch (action) {
			case 'buy':
			case 'sell': {
				if (!itemName) return chatClient.say(channel, shop.usage || '!shop <buy|sell> <item>');
				const item = Object.values(itemSellPrices).find(entry => entry.name.toLowerCase() === itemName.toLowerCase());
				if (!item) return chatClient.say(channel, 'That item is not available in the shop.');
				if (!userId || !msg.channelId) return chatClient.say(channel, 'Unable to identify your channel account.');
				const buying = action === 'buy';
				const result = withSqliteTransaction(() => {
					const filter = { id: userId, channelId: msg.channelId };
					const profile = UserModel.findOne(filter).execSync();
					if (!profile) return 'User not found in this channel.';
					const inventory = [...(profile.inventory ?? [])];
					if (buying) inventory.push(item.name);
					else {
						const index = inventory.findIndex(name => name.toLowerCase() === item.name.toLowerCase());
						if (index < 0) return 'That item is not in your inventory.';
						inventory.splice(index, 1);
					}

					const account = resolveAccountId(user, userId);
					const wallet = BankAccount.findOneAndUpdate(
						buying ? { userId: account, 'balance.wallet': { $gte: item.price } } : { userId: account },
						{ $inc: { 'balance.wallet': buying ? -item.price : item.price }, $setOnInsert: { username: user, 'balance.bank': 0 } },
						{ upsert: !buying, returnDocument: 'after' }
					).execSync();
					if (!wallet) {
						if (buying) return 'Insufficient balance to purchase this item.';
						throw new Error('Unable to credit shop sale');
					}
					const saved = UserModel.findOneAndUpdate({ ...filter, _id: profile._id }, { $set: { inventory } }).execSync();
					if (!saved) throw new Error('Unable to update inventory');
					return 'Item "' + item.name + '" ' + (buying ? 'purchased' : 'sold') + ' successfully.';
				});
				return chatClient.say(channel, result);
			}
			case 'list':
				// Get the list of available items
				const availableItems = getAvailableItems();
				const currencyName = await getEconomyCurrencyName();

				if (availableItems.length === 0) {
					return chatClient.say(channel, 'The shop is currently empty.');
				}

				const itemList = availableItems.map(itemName => {
					const item = itemSellPrices[itemName];
					return `${item.name} (${item.price} ${currencyName})`;
				});

				const maxCharacters = 450;
				let message = `Available items in the shop: ${itemList[0]}`;
				for (let i = 1; i < itemList.length; i++) {
					const newItem = `, ${itemList[i]}`;
					if (message.length + newItem.length <= maxCharacters) {
						message += newItem;
					} else {
						await chatClient.say(channel, message);
						message = newItem;
					}
				}

				if (message.length > 0) {
					await chatClient.say(channel, message);
				}
				break;
		}
	},
};

/**
 * Retrieves the available items in the shop.
 *
 * @returns {string[]} An array of available item names
 */
function getAvailableItems(): string[] {
	return Object.keys(itemSellPrices);
}

export default shop;