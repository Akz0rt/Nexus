// Standalone test (no test framework configured): run with `node test/rooms-routes.test.js`
// Panel API of private rooms: settings, the card and open rooms; changes need Manage Channels.

const assert = require('assert');
const { ChannelType, PermissionFlagsBits } = require('discord.js');

const config = require('../src/config');
Object.assign(config, { clientId: '111', discordClientSecret: 'shh', publicUrl: 'https://panel.example', guildId: '' });

const state = require('../src/state');
const PanelSessionService = require('../src/services/PanelSessionService');
const AuditLogService = require('../src/services/AuditLogService');
const RoomService = require('../src/modules/rooms/RoomService');
const { createApp } = require('../src/server');
const { makeGuild, makeChannel, makeMember } = require('./fake-voice-guild');

const MOVER = '100000000000000001';
const CHANNELS = '100000000000000002';
const OWNER = '200000000000000001';
const CATEGORY = '800000000000000001';
const TEXT = '800000000000000003';
const VOICE = '800000000000000004';

const docs = new Map();
const key = (guildId, id) => `${guildId}/${id}`;
RoomService.initialize = async () => {};
RoomService.readDoc = async (guildId, id) => (docs.has(key(guildId, id)) ? structuredClone(docs.get(key(guildId, id))) : null);
RoomService.writeDoc = async doc => { docs.set(key(doc.guildId, doc.id), structuredClone(doc)); return doc; };
RoomService.queryOpen = async guildId => [...docs.values()].filter(d => d.guildId === guildId && d.kind === 'room' && d.status === 'open');
AuditLogService.log = async entry => entry;

const guild = makeGuild();
guild.iconURL = () => null;
guild.roles.everyone.id = guild.id;
makeChannel(guild, { id: CATEGORY, name: 'Комнаты', type: ChannelType.GuildCategory, perms: () => true });
makeChannel(guild, { id: TEXT, name: 'комнаты', type: ChannelType.GuildText, perms: () => true });
makeChannel(guild, { id: VOICE, name: 'Общий' });
// Both may use the panel (MoveMembers); only one may manage channels
makeMember(guild, MOVER, { position: 10, perms: flag => flag === PermissionFlagsBits.MoveMembers });
makeMember(guild, CHANNELS, { position: 10, perms: flag => flag === PermissionFlagsBits.ManageChannels || flag === PermissionFlagsBits.MoveMembers });
const owner = makeMember(guild, OWNER);
guild.memberCount = guild.members.cache.size;

(async () => {
    let session = { userId: MOVER, username: 'mover' };
    PanelSessionService.get = async token => (token === 'tok' ? session : null);
    state.client = { isReady: () => true, guilds: { cache: new Map([[guild.id, guild]]) } };
    const server = createApp().listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v2/guilds/${guild.id}/rooms`;
    const call = async (method, path, body) => {
        const res = await fetch(base + path, {
            method,
            headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined
        });
        return { status: res.status, body: await res.json() };
    };

    try {
        let res = await call('GET', '');
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.deepStrictEqual(res.body.settings, { enabled: false, categoryId: null });
        assert.deepStrictEqual(res.body.categories, [{ id: CATEGORY, name: 'Комнаты' }]);
        assert.deepStrictEqual(res.body.channels, [{ id: TEXT, name: 'комнаты', category: null }]);
        assert.strictEqual(res.body.card.state, 'none');
        assert.deepStrictEqual(res.body.rooms, []);
        assert.strictEqual(res.body.canManage, false);

        res = await call('PUT', '/settings', { enabled: true, categoryId: CATEGORY });
        assert.strictEqual(res.status, 403, 'Manage Channels needed');

        session = { userId: CHANNELS, username: 'channels' };
        assert.strictEqual((await call('GET', '')).body.canManage, true);
        res = await call('PUT', '/settings', { enabled: true, categoryId: VOICE });
        assert.strictEqual(res.status, 404);
        assert.strictEqual(res.body.error, 'category_not_found');
        res = await call('PUT', '/settings', { enabled: true, categoryId: CATEGORY });
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(res.body.settings, { enabled: true, categoryId: CATEGORY });

        res = await call('PUT', '/card', { channelId: TEXT });
        assert.strictEqual(res.status, 200);
        assert.strictEqual((await call('GET', '')).body.card.state, 'published');
        assert.strictEqual((await call('PUT', '/card', { channelId: VOICE })).status, 404);

        const { room } = await RoomService.create(guild, owner, { name: 'Рейд' });
        res = await call('GET', '');
        assert.deepStrictEqual(res.body.rooms.map(r => [r.id, r.name, r.ownerName, r.inside, r.accessCount]), [[room.id, '🔒 Рейд', `name-${OWNER}`, 0, 1]]);

        session = { userId: MOVER, username: 'mover' };
        assert.strictEqual((await call('POST', `/${room.id}/close`)).status, 403);
        session = { userId: CHANNELS, username: 'channels' };
        assert.strictEqual((await call('POST', '/nope/close')).status, 404);
        res = await call('POST', `/${room.id}/close`);
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual((await call('GET', '')).body.rooms, []);
        assert.ok(!guild.channels.cache.has(room.channelId), 'channel deleted');
        console.log('rooms-routes: all passed');
    } catch (error) {
        console.error('FAIL:', error);
        process.exitCode = 1;
    } finally {
        server.close();
        server.closeAllConnections?.();
    }
})();
