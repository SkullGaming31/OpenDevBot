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
test("failed announcements refund the stake and release the channel", async () => {
	const { Bank } = await account(10000);
	const heist = (await import("../src/Commands/Fun/heist")).default;
	for (let i = 0; i < 2; i++) {
		mockSay.mockRejectedValueOnce(new Error("offline"));
		await expect(heist.execute("stream", "alice", ["5000", "bank"], "", user())).rejects.toThrow("offline");
		expect((await Bank.findOne({ userId: "42" }))?.balance.wallet).toBe(10000);
	}
});
test("rejected second heist should not change current join price", async () => {
	const { Bank } = await account(10000);
	await Bank.create({ userId: "43", username: "bob", balance: { bank: 0, wallet: 10000 } });
	const heist = (await import("../src/Commands/Fun/heist")).default;
	const execution = heist.execute("stream", "alice", ["5000", "bank"], "", user());
	await jest.advanceTimersByTimeAsync(20);
	await heist.execute("stream", "other", ["7000", "bank"], "", user("44", "other"));
	expect(mockSay.mock.calls[mockSay.mock.calls.length - 1][1]).toContain("already in progress");
	const join = mockJoin.mock.calls[0][0];
	await join("elsewhere", "bob", "!join", { ...user("43", "bob"), channelId: "88" });
	expect((await Bank.findOne({ userId: "43" }))?.balance.wallet).toBe(10000);
	await Promise.all([1, 2].map(() => join("stream", "bob", "!join", user("43", "bob"))));
	await jest.advanceTimersByTimeAsync(62000);
	await execution;
	expect((await Bank.findOne({ userId: "43" }))?.balance.wallet).toBe(5000);
});
