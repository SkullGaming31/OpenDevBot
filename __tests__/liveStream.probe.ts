import { EventEmitter } from 'node:events';
import tls, { TLSSocket } from 'node:tls';
import { TwitchChatClient } from '../src/twitch/chatClient';

import type { TwitchTokenManager } from '../src/twitch/auth';
import { TwitchEventSubClient } from '../src/twitch/eventSubClient';
import type { TwitchApiClient } from '../src/twitch/helixClient';
import Bank from '../src/database/models/bankAccount';
import { useInMemorySqliteDatabase } from './sqliteTestSetup';
import { grantChannelPointsWalletReward, moveBankFunds, transfer } from '../src/services/economyService';
import { getSqliteDatabase } from '../src/database/sqliteConnection';
class FakeTlsSocket extends EventEmitter {
    destroyed = false;
    readonly writes: string[] = [];
    setEncoding(_encoding: string): this {
        return this;
    }
    write(data: string, callback?: (error?: Error | null) => void): boolean {
        this.writes.push(data);
        callback?.();
        return true;
    }
    end(): this {
        this.destroyed = true;
        this.emit('close');
        return this;
    }
    destroy(): this {
        this.destroyed = true;
        this.emit('close');
        return this;
    }
}
describe('Live stress', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });
    function open() {
        const socket = new FakeTlsSocket();
        const connect = jest.spyOn(tls, 'connect').mockReturnValue(socket as unknown as TLSSocket);
        const client = new TwitchChatClient({} as TwitchTokenManager, ['stream']);
        client.connect();
        socket.emit('data', ':tmi.twitch.tv 001 bot :Welcome\r\n');
        return { client, socket, connect };
    }
    test('10000 fragmented inbound messages with 100 PINGs', async () => {
        const { client, socket } = open();
        const ids = new Set<string>();
        client.onMessage((c, u, t, m) => { ids.add(m.id); });
        for (let n = 0; n < 10000; n++) {
            const line = '@id=' + n + ';user-id=9 :view!view@view PRIVMSG #stream :hello\r\n';
            const split = n % line.length;
            socket.emit('data', line.slice(0, split));
            socket.emit('data', line.slice(split));
            if (n % 100 === 0)
                socket.emit('data', 'PING :tmi.twitch.tv\r\n');
        }
        await client.disconnect();
        expect(ids.size).toBe(10000);
        expect(socket.writes.filter(x => x.startsWith('PONG'))).toHaveLength(100);
    });
    test('50 simultaneous replies remain paced with deferred callbacks', async () => {
        const { client, socket } = open();
        socket.write = (data, cb) => { socket.writes.push(data); setTimeout(() => cb?.(), 4); return true; };
        const work = Array.from({ length: 50 }, (_, i) => client.say('stream', 'reply' + i));
        await jest.advanceTimersByTimeAsync(1599);
        const firstTick = socket.writes.filter(x => x.startsWith('PRIVMSG')).length;
        await jest.advanceTimersByTimeAsync(90000);
        await Promise.all(work);
        await client.disconnect();
        expect(firstTick).toBe(1);
        expect(socket.writes.filter(x => x.startsWith('PRIVMSG'))).toEqual(
            Array.from({ length: 50 }, (_, i) => 'PRIVMSG #stream :reply' + i + '\r\n')
        );
    });
    test('partial line before network loss does not prevent rejoin', async () => {
        const { client, socket, connect } = open();
        socket.emit('data', '@id=33 :viewer!v@v PRIVMSG #stream :partial');
        const next = new FakeTlsSocket();
        connect.mockReturnValue(next as unknown as TLSSocket);
        socket.destroy();
        await jest.advanceTimersByTimeAsync(1100);
        next.emit('data', ':tmi.twitch.tv 001 bot :Welcome\r\n');
        const joined = client.isConnected;
        await client.disconnect();
        expect(joined).toBe(true);
    });
    test('100 reconnect cycles rejoin each time', async () => {
        let { client, socket, connect } = open();
        for (let n = 0; n < 100; n++) {
            const next = new FakeTlsSocket();
            connect.mockReturnValue(next as unknown as TLSSocket);
            socket.destroy();
            await jest.advanceTimersByTimeAsync(1100);
            next.emit('data', ':tmi.twitch.tv 001 bot :Welcome\r\n');
            expect(next.writes).toEqual(['JOIN #stream\r\n']);
            socket = next;
        }
        await client.disconnect();
        expect(jest.getTimerCount()).toBe(0);
    });
    test('oversized messages are rejected before writing to IRC', async () => {
        const { client } = open();
        try {
            await expect(client.say('stream', 'a'.repeat(500))).rejects.toThrow('450-byte');
        }
        finally {
            await client.disconnect();
        }
    });
    test('one failed write with two pending replies drains the queue', async () => {
        const { client, socket } = open();
        await client.say('stream', 'prime');
        socket.write = (line, cb) => { setTimeout(() => cb?.(line.includes('bad') ? new Error('write failed') : undefined), 5); return true; };
        const result: string[] = [];
        const tasks = ['bad', 'good', 'last'].map(x => client.say('stream', x).then(() => result.push(x), () => result.push('rejected')));
        await jest.advanceTimersByTimeAsync(60000);
        const settled = result.slice();
        await client.disconnect();
        await Promise.all(tasks);
        expect(settled).toEqual(['rejected', 'good', 'last']);
    });
    test('no IRC welcome for five minutes should trigger a retry', async () => {
        const socket = new FakeTlsSocket();
        const connect = jest.spyOn(tls, 'connect').mockReturnValue(socket as unknown as TLSSocket);
        const client = new TwitchChatClient({ getChatCredentials: async () => ({ login: 'bot', accessToken: 'fake' }) } as unknown as TwitchTokenManager, ['stream']);
        client.connect();
        socket.emit('secureConnect');
        await jest.advanceTimersByTimeAsync(300000);
        const attempts = connect.mock.calls.length;
        await client.disconnect();
        expect(attempts).toBeGreaterThan(1);
    });
    test('stalled write rejects pending sends and ignores its late callback', async () => {
        const { client, socket, connect } = open();
        let late: (() => void) | undefined;
        socket.write = (_, cb) => { late = cb; return true; };
        const next = new FakeTlsSocket();
        connect.mockReturnValue(next as unknown as TLSSocket);
        const sends = Promise.allSettled([client.say('stream', 'first'), client.say('stream', 'second')]);
        await jest.advanceTimersByTimeAsync(16001);
        expect((await sends).map(x => x.status)).toEqual(['rejected', 'rejected']);
        next.emit('data', ':tmi.twitch.tv 001 bot :Welcome\r\n');
        late?.();
        await client.say('stream', 'fresh');
        expect(next.writes).toEqual(['JOIN #stream\r\n', 'PRIVMSG #stream :fresh\r\n']);
        await client.disconnect();
    });
    test('disconnect settles all 200 pending replies', async () => {
        const { client } = open();
        await client.say('stream', 'prime');
        const tasks = Promise.allSettled(Array.from({ length: 200 }, () => client.say('stream', 'message')));
        await expect(client.say('stream', 'overflow')).rejects.toThrow('queue is full');
        await client.disconnect();
        expect((await tasks).filter(x => x.status === 'rejected')).toHaveLength(200);
    });
    test('450 byte ASCII and 448 byte emoji messages send', async () => {
        const { client } = open();
        await client.say('stream', 'a'.repeat(450));
        await jest.advanceTimersByTimeAsync(1700);
        await client.say('stream', String.fromCodePoint(128512).repeat(112));
        await client.disconnect();
    });
    test('queued messages settle after a write error', async () => {
        const { client, socket } = open();
        socket.write = (line, cb) => { setTimeout(() => cb?.(line.includes('bad') ? new Error('simulated write error') : undefined), 5); return true; };
        const settled: string[] = [];
        const work = ['start', 'bad', 'last'].map(x => client.say('stream', x).then(() => settled.push(x), () => settled.push('rejected')));
        await jest.advanceTimersByTimeAsync(15000);
        const count = settled.length;
        await client.disconnect();
        await Promise.all(work);
        expect(count).toBe(3);
    });
});
type MockSocketEvent = {
    data?: string;
    code?: number;
};
class FakeWebSocket {
    static instances: FakeWebSocket[] = [];
    readonly listeners = new Map<string, Array<(event: MockSocketEvent) => void>>();
    readonly url: string;
    constructor(url: string | URL) {
        this.url = String(url);
        FakeWebSocket.instances.push(this);
    }
    addEventListener(type: string, listener: (event: MockSocketEvent) => void): void {
        const listeners = this.listeners.get(type) ?? [];
        listeners.push(listener);
        this.listeners.set(type, listeners);
    }
    emit(type: string, event: MockSocketEvent = {}): void {
        for (const listener of this.listeners.get(type) ?? [])
            listener(event);
    }
    close(_code?: number, _reason?: string): void {
        this.emit('close', { code: 1000 });
    }
}
test('Live stress: 20 copies of one cheer should dispatch once', async () => {
    const old = globalThis.WebSocket;
    const original = process.env.ENVIRONMENT;
    Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: FakeWebSocket });
    const client = new TwitchEventSubClient({ listEventSubSubscriptions: async () => ({ data: [] }), createEventSubSubscription: async () => ({ id: 'sub', type: 'channel.cheer', condition: { broadcaster_user_id: '42' } }) } as unknown as TwitchApiClient);
    try {
        process.env.ENVIRONMENT = 'dev';
        const handler = jest.fn();
        await client.onChannelCheer('42', handler);
        client.start();
        const socket = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
        socket.emit('message', { data: JSON.stringify({ metadata: { message_type: 'session_welcome' }, payload: { session: { id: 'session-1', keepalive_timeout_seconds: 60 } } }) });
        await new Promise<void>(r => setImmediate(r));
        const data = JSON.stringify({ metadata: { message_type: 'notification', message_id: 'same-delivery' }, payload: { subscription: { type: 'channel.cheer', condition: { broadcaster_user_id: '42' } }, event: { user_id: '55', broadcaster_user_id: '42', bits: 100 } } });
        for (let i = 0; i < 20; i++)
            socket.emit('message', { data });
        await new Promise<void>(r => setImmediate(r));
        expect(handler).toHaveBeenCalledTimes(1);
        socket.emit('message', { data: data.replace('same-delivery', 'distinct-delivery') });
        await new Promise<void>(r => setImmediate(r));
        expect(handler).toHaveBeenCalledTimes(2);
        socket.emit('message', { data: JSON.stringify({ metadata: { message_type: 'session_reconnect' }, payload: { session: { reconnect_url: 'wss://eventsub.wss.twitch.tv/ws?reconnect=1' } } }) });
        const migrated = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
        expect(migrated).not.toBe(socket);
        migrated.emit('message', { data: JSON.stringify({ metadata: { message_type: 'session_welcome' }, payload: { session: { id: 'session-2' } } }) });
        migrated.emit('message', { data });
        await new Promise<void>(r => setImmediate(r));
        expect(handler).toHaveBeenCalledTimes(2);
    }
    finally {
        if (original === undefined)
            Reflect.deleteProperty(process.env, 'ENVIRONMENT');
        else
            process.env.ENVIRONMENT = original;
        client.stop();
        Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: old });
    }
});
useInMemorySqliteDatabase();
describe('Live stress', () => {
    test('500 duplicate reward deliveries for 25 redemptions', async () => {
        const results = await Promise.all(Array.from({ length: 500 }, (_, i) => grantChannelPointsWalletReward('r' + (i % 25), '42', 'viewer', 'Check In', 10)));
        expect(results.filter(Boolean)).toHaveLength(25);
        expect((await Bank.findOne({ userId: '42' }))?.balance.wallet).toBe(250);
    });
    test('200 withdrawals against 100 available and competing transfers', async () => {
        await Bank.create({ userId: '42', balance: { wallet: 0, bank: 100 } });
        const results = await Promise.allSettled(Array.from({ length: 200 }, async () => moveBankFunds('42', 1, 'withdraw')));
        expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(100);
        moveBankFunds('42', 100, 'deposit');
        const moves = await Promise.allSettled(Array.from({ length: 150 }, () => transfer('42', '43', 1)));
        expect(moves.filter(x => x.status === 'fulfilled')).toHaveLength(100);
        expect((await Bank.findOne({ userId: '43' }))?.balance.bank).toBe(100);
        expect((await Bank.findOne({ userId: '42' }))?.balance).toEqual({ bank: 0, wallet: 0 });
    }, 30000);
});
test('SQLite abort during logging rolls back the bank move and allows recovery', async () => {
    await Bank.create({ userId: '42', balance: { bank: 100, wallet: 0 } });
    const db = getSqliteDatabase();
    db.exec("CREATE TEMP TRIGGER deny_log BEFORE INSERT ON application_documents WHEN NEW.collection='TransactionLog' BEGIN SELECT RAISE(ABORT,'log unavailable'); END");
    expect(() => moveBankFunds('42', 50, 'withdraw')).toThrow('log unavailable');
    expect((await Bank.findOne({ userId: '42' }))?.balance).toEqual({ bank: 100, wallet: 0 });
    db.exec('DROP TRIGGER deny_log');
    expect(moveBankFunds('42', 50, 'withdraw').balance).toEqual({ bank: 50, wallet: 50 });
});
test('1000 competing transfers all succeed and conserve funds', async () => {
    for (const userId of ['1', '2'])
        await Bank.create({ userId, balance: { bank: 1000, wallet: 0 } });
    await Promise.all(Array.from({ length: 1000 }, (_, i) => i % 2 ? transfer('1', '2', 1) : transfer('2', '1', 1)));
    for (const userId of ['1', '2'])
        expect((await Bank.findOne({ userId }))?.balance.bank).toBe(1000);
}, 30000);
