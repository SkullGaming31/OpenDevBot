import { useInMemorySqliteDatabase } from "./sqliteTestSetup";
const mockSay = jest.fn().mockResolvedValue(undefined);
const mockJoin = jest.fn();
jest.mock("../src/chat", () => ({ getChatClient: async () => ({ say: mockSay, onMessage: mockJoin }) }));
useInMemorySqliteDatabase();
beforeEach(() => { jest.useFakeTimers(); mockSay.mockClear(); mockJoin.mockClear(); });
afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); });
const user = (id = "42", name = "alice") => ({ channelId: "77", userInfo: { userName: name, userId: id } } as any);
async function account(wallet = 500, bank = 0) {
	const Bank = (await import("../src/database/models/bankAccount")).default;
	const { UserModel } = await import("../src/database/models/userModel");
	await Bank.create({ userId: "42", username: "alice", balance: { wallet, bank } });
	await UserModel.create({ id: "42", username: "alice", channelId: "77", roles: "viewer", watchTime: 400, inventory: [] });
	return { Bank, UserModel };
}
test("a successful purchase preserves viewer metadata", async () => {
	const { UserModel } = await account();
	const shop = (await import("../src/Commands/Fun/shop")).default;
	await shop.execute("stream", "alice", ["buy", "disguise"], "", user());
	expect(await UserModel.findOne({ id: "42" }).lean()).toMatchObject({ username: "alice", channelId: "77", roles: "viewer", watchTime: 400, inventory: ["disguise"] });
});
test("one purchase and two sell attempts cannot generate extra funds", async () => {
	const { Bank, UserModel } = await account();
	const shop = (await import("../src/Commands/Fun/shop")).default;
	await shop.execute("stream", "alice", ["buy", "disguise"], "", user());
	await Promise.all([1, 2].map(() => shop.execute("stream", "alice", ["sell", "disguise"], "", user())));
	expect([(await Bank.findOne({ userId: "42" }))?.balance.wallet, (await UserModel.findOne({ id: "42" }))?.inventory]).toEqual([500, []]);
});
test("inventory storage failure rolls back purchase debit", async () => {
	const { Bank } = await account();
	const { getSqliteDatabase } = await import("../src/database/sqliteConnection");
	getSqliteDatabase().exec("CREATE TEMP TRIGGER reject_change BEFORE INSERT ON application_documents WHEN NEW.collection='Users' BEGIN SELECT RAISE(ABORT,'test failure'); END");
	const shop = (await import("../src/Commands/Fun/shop")).default;
	try {
		await shop.execute("stream", "alice", ["buy", "disguise"], "", user());
	}
	catch { }
	expect((await Bank.findOne({ userId: "42" }))?.balance.wallet).toBe(500);
});
test("gamble all uses available wallet when bank is zero", async () => {
	const { Bank } = await account();
	const gamble = (await import("../src/Commands/Fun/gamble")).default;
	await gamble.execute("stream", "alice", ["all"], "", user());
	expect((await Bank.findOne({ userId: "42" }))?.balance.wallet).not.toBe(500);
});
test("unfunded start should not block a future heist", async () => {
	await account(0);
	const heist = (await import("../src/Commands/Fun/heist")).default;
	await heist.execute("stream", "alice", ["5000", "bank"], "", user());
	await heist.execute("stream", "alice", ["5000", "bank"], "", user());
	expect(mockSay.mock.calls.map(x => x[1])).toEqual(["Insufficient balance for the heist.", "Insufficient balance for the heist."]);
});
test("concurrent wallet debits prevent a negative balance", async () => {
	const { Bank } = await account(500);
	const adapter = await import("../src/services/balanceAdapter");
	const results = await Promise.all(Array.from({ length: 10 }, () => adapter.debitWallet("42", 100, "alice", "77")));
	expect(results.filter(Boolean)).toHaveLength(5);
	expect((await Bank.findOne({ userId: "42" }))?.balance.wallet).toBe(0);
});
test("an unavailable item leaves funds and inventory untouched", async () => {
	const { Bank, UserModel } = await account();
	const shop = (await import("../src/Commands/Fun/shop")).default;
	await shop.execute("stream", "alice", ["buy", "missing"], "", user());
	expect((await Bank.findOne({ userId: "42" }))?.balance.wallet).toBe(500);
	expect((await UserModel.findOne({ id: "42" }))?.inventory).toEqual([]);
});

test('percentage wagers use the wallet and leave the bank unchanged', async () => {
	const { Bank } = await account(500, 4000);
	const gamble = (await import('../src/Commands/Fun/gamble')).default;
	await gamble.execute('stream', 'alice', ['0%'], '', user());
	expect((await Bank.findOne({ userId: '42' }))?.balance.wallet).toBe(500);
	await gamble.execute('stream', 'alice', ['25%'], '', user());
	const accountAfter = await Bank.findOne({ userId: '42' });
	expect(accountAfter?.balance.bank).toBe(4000);
	expect([375, 625]).toContain(accountAfter?.balance.wallet);
});
