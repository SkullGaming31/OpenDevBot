/* eslint-disable @typescript-eslint/no-explicit-any */
jest.resetModules();
jest.setTimeout(20000);

import fs from 'fs';
import request from 'supertest';

describe('createApp admin extra branches', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ADMIN_API_TOKEN = '';
    process.env.ADMIN_SETUP_TOKEN = '';
  });

  it('POST /api/v1/admin/setup returns 403 when setup not enabled', async () => {
    const createApp = (await import('../src/util/createApp')).default as any;
    const app = createApp();
    const res = await request(app).post('/api/v1/admin/setup').send({ token: 'x' });
    expect(res.status).toBe(403);
  });

  it('POST /api/v1/admin/setup validates setup token and missing body token', async () => {
    process.env.ADMIN_SETUP_TOKEN = 'setup123';
    // wrong header
    let createApp = (await import('../src/util/createApp')).default as any;
    let app = createApp();
    let res = await request(app).post('/api/v1/admin/setup').set('x-setup-token', 'wrong').send({ token: 'x' });
    expect(res.status).toBe(401);

    // correct header but missing token
    createApp = (await import('../src/util/createApp')).default as any;
    app = createApp();
    res = await request(app).post('/api/v1/admin/setup').set('x-setup-token', 'setup123').send({});
    expect(res.status).toBe(400);
  });

  it('POST /api/v1/admin/setup returns 400 when ADMIN_API_TOKEN already set', async () => {
    process.env.ADMIN_SETUP_TOKEN = 's';
    process.env.ADMIN_API_TOKEN = 'already';
    const createApp = (await import('../src/util/createApp')).default as any;
    const app = createApp();
    const res = await request(app).post('/api/v1/admin/setup').set('x-setup-token', 's').send({ token: 'new' });
    expect(res.status).toBe(400);
  });

  it('POST /api/v1/admin/setup persists token to .env when not present', async () => {
    process.env.ADMIN_SETUP_TOKEN = 's2';
    process.env.ALLOW_PERSIST_ADMIN_TOKEN = 'true';
    // mock fs
    const existsSpy = jest.spyOn(fs, 'existsSync').mockReturnValue(false);
    const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined as any);

    const createApp = (await import('../src/util/createApp')).default as any;
    const app = createApp();
    const res = await request(app).post('/api/v1/admin/setup').set('x-setup-token', 's2').send({ token: 'persisted' });
    expect(res.status).toBe(200);
    expect(process.env.ADMIN_API_TOKEN).toBe('persisted');

    existsSpy.mockRestore();
    writeSpy.mockRestore();
  });

  it('POST /api/v1/admin/login and validation branches', async () => {
    const createApp = (await import('../src/util/createApp')).default as any;
    const app = createApp();

    // missing token
    let res = await request(app).post('/api/v1/admin/login').send({});
    expect(res.status).toBe(400);

    // admin not configured
    res = await request(app).post('/api/v1/admin/login').send({ token: 'x' });
    expect(res.status).toBe(503);

    // wrong token
    process.env.ADMIN_API_TOKEN = 'tok';
    res = await request(app).post('/api/v1/admin/login').send({ token: 'bad' });
    expect(res.status).toBe(401);

    // success
    res = await request(app).post('/api/v1/admin/login').send({ token: 'tok' });
    expect(res.status).toBe(200);
    expect(res.headers['set-cookie']).toBeDefined();
  });

  it('POST /api/v1/admin/reload success and failure paths', async () => {
    process.env.ENABLE_CHAT = 'true';
    process.env.ENABLE_EVENTSUB = 'true';
    process.env.ADMIN_API_TOKEN = 'adm';
    // mock chat and EventSubEvents success
    jest.doMock('../src/chat', () => ({ restartChat: jest.fn().mockResolvedValue(undefined) }));
    jest.doMock('../src/EventSubEvents', () => ({ recreateEventSubs: jest.fn().mockResolvedValue(undefined) }));
    let createApp = (await import('../src/util/createApp')).default as any;
    let app = createApp();
    let res = await request(app).post('/api/v1/admin/reload').set('x-admin-token', 'adm').send({});
    expect(res.status).toBe(200);

    // mock failure
    jest.resetModules();
    process.env.ADMIN_API_TOKEN = 'adm';
    jest.doMock('../src/chat', () => ({ restartChat: jest.fn().mockRejectedValue(new Error('boom')) }));
    jest.doMock('../src/EventSubEvents', () => ({ recreateEventSubs: jest.fn().mockResolvedValue(undefined) }));
    createApp = (await import('../src/util/createApp')).default as any;
    app = createApp();
    res = await request(app).post('/api/v1/admin/reload').set('x-admin-token', 'adm').send({});
    expect(res.status).toBe(500);
  });

  it('reports the existing connected chat client without initializing a new client', async () => {
    jest.resetModules();
    process.env.ADMIN_API_TOKEN = 'status-token';
    process.env.ENABLE_CHAT = 'false';
    const getExistingChatClient = jest.fn(() => ({ isConnected: true }));
    jest.doMock('../src/chat', () => ({ getExistingChatClient }));

    const createApp = (await import('../src/util/createApp')).default as any;
    const res = await request(createApp()).get('/api/v1/admin/status').set('x-admin-token', 'status-token');

    expect(res.status).toBe(200);
    expect(res.body.chatConnected).toBe(true);
    expect(getExistingChatClient).toHaveBeenCalledTimes(1);
  });

  it('POST /api/v1/chat/part validations and client part/quit', async () => {
    process.env.ENABLE_CHAT = 'true';
    process.env.ADMIN_API_TOKEN = 'adm2';
    // missing username
    let createApp = (await import('../src/util/createApp')).default as any;
    let app = createApp();
    let res = await request(app).post('/api/v1/chat/part').set('x-admin-token', 'adm2').send({});
    expect(res.status).toBe(400);

    // client.part path
    jest.resetModules();
    const joined = new Set<string>(['chan']);
    jest.doMock('../src/chat', () => ({ getChatClient: jest.fn().mockResolvedValue({ part: jest.fn().mockResolvedValue(undefined) }), joinedChannels: joined }));
    createApp = (await import('../src/util/createApp')).default as any;
    app = createApp();
    res = await request(app).post('/api/v1/chat/part').set('x-admin-token', 'adm2').send({ username: 'chan' });
    expect(res.status).toBe(200);

    // client.quit path
    jest.resetModules();
    const joined2 = new Set<string>(['chan2']);
    jest.doMock('../src/chat', () => ({ getChatClient: jest.fn().mockResolvedValue({ quit: jest.fn().mockResolvedValue(undefined) }), joinedChannels: joined2 }));
    createApp = (await import('../src/util/createApp')).default as any;
    app = createApp();
    res = await request(app).post('/api/v1/chat/part').set('x-admin-token', 'adm2').send({ username: 'chan2' });
    expect(res.status).toBe(200);
    expect(joined2.has('chan2')).toBe(false);
  });

  it('pauses broadcaster EventSub subscriptions on PART and resumes them on JOIN', async () => {
    jest.resetModules();
    process.env.ENABLE_CHAT = 'true';
    process.env.ENABLE_EVENTSUB = 'true';
    process.env.ADMIN_API_TOKEN = 'membership-token';
    const mockPause = jest.fn().mockResolvedValue({ deleted: 4, errors: [] });
    const mockResume = jest.fn().mockResolvedValue(undefined);
    const mockFind = jest.fn(() => ({
      lean: jest.fn().mockResolvedValue([{ user_id: '31124455', login: 'channel' }]),
    }));
    jest.doMock('../src/chat', () => ({
      joinChannel: jest.fn().mockResolvedValue(undefined),
      getChatClient: jest.fn().mockResolvedValue({ part: jest.fn().mockResolvedValue(undefined) }),
      joinedChannels: new Set(['channel']),
    }));
    jest.doMock('../src/database/models/tokenModel', () => ({
      TokenModel: { find: mockFind },
    }));
    jest.doMock('../src/EventSubEvents', () => ({
      pauseEventSubsForAuthUser: mockPause,
      resumeEventSubsForAuthUser: mockResume,
    }));

    const createApp = (await import('../src/util/createApp')).default as any;
    const app = createApp();
    const joined = await request(app).post('/api/v1/chat/join')
      .set('x-admin-token', 'membership-token').send({ username: 'channel' });
    expect(joined.status).toBe(200);
    expect(mockResume).toHaveBeenCalledWith('31124455');

    const parted = await request(app).post('/api/v1/chat/part')
      .set('x-admin-token', 'membership-token').send({ username: 'channel' });
    expect(parted.status).toBe(200);
    expect(mockPause).toHaveBeenCalledWith('31124455');
    expect(parted.body.eventSub).toEqual({ deleted: 4, errors: [] });
  });

  it('returns an empty channel list after the initialized chat client parts its last channel', async () => {
    jest.resetModules();
    process.env.ADMIN_API_TOKEN = 'channels-token';
    const joined = new Set<string>();
    const getUsernamesFromDatabase = jest.fn().mockResolvedValue(['canadiendragon']);
    jest.doMock('../src/chat', () => ({
      joinedChannels: joined,
      getExistingChatClient: jest.fn().mockReturnValue({}),
    }));
    jest.doMock('../src/database/tokenStore', () => ({ getUsernamesFromDatabase }));

    const createApp = (await import('../src/util/createApp')).default as any;
    const res = await request(createApp()).get('/api/v1/chat/channels').set('x-admin-token', 'channels-token');

    expect(res.status).toBe(200);
    expect(res.body.channels).toEqual([]);
    expect(getUsernamesFromDatabase).not.toHaveBeenCalled();
  });
});
