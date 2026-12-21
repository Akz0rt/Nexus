// Standalone test (no test framework configured): run with `node test/game-roles-routes.test.js`
// Panel API of game roles: Manage Roles only; the list explains broken games; errors name
// the field; reorder and showcase publishing work; role member lists keep working.

const assert = require('assert');
const { ChannelType, Collection, PermissionFlagsBits } = require('discord.js');

const config = require('../src/config');
Object.assign(config, { clientId: '111', discordClientSecret: 'shh', publicUrl: 'https://panel.example', guildId: '' });

const state = require('../src/state');
const PanelSessionService = require('../src/services/PanelSessionService');
const AuditLogService = require('../src/services/AuditLogService');
const RoleJobService = require('../src/modules/roles/RoleJobService');
const GameService = require('../src/modules/games/GameService');
const { createApp } = require('../src/server');
const { makeGuild, makeMember } = require('./fake-voice-guild');

const KICKER = '100000000000000001';
const ROLES = '100000000000000002';
const TEXT = '600000000000000001';
const VAL = '500000000000000001';
const CS = '500000000000000002';

const docs = new Map();
GameService.initialize = async () => {};
GameService.get = async (guildId, id) => (docs.has(`${guildId}/${id}`) ? { ...docs.get(`${guildId}/${id}`) } : null);
GameService.save = async doc => { docs.set(`${doc.guildId}/${doc.id}`, { ...doc }); return doc; };
GameService.remove = async (guildId, id) => docs.delete(`${guildId}/${id}`);
GameService.list = async guildId => [...docs.values()].filter(d => d.guildId === guildId && d.kind === 'game').sort((a, b) => a.order - b.order);
AuditLogService.log = async entry => entry;
RoleJobService.ensureMembers = async () => {};

const guild = makeGuild();
guild.iconURL = () => null;
guild.emojis = { cache: new Collection() };
const sent = [];
guild.channels.cache.set(TEXT, {
    id: TEXT, name: 'игры', type: ChannelType.GuildText, rawPosition: 0, parent: null,
    permissionsFor: () => ({ has: () => true }),
    send: async payload => { sent.push(payload); return { id: '800000000000000001' }; },
    messages: { fetch: async id => (id === '800000000000000001' ? { id, edit: async () => {} } : null), delete: async () => {} }
});
for (const [id, position] of [[VAL, 1], [CS, 2]]) {
    guild.roles.cache.set(id, {
        id, name: '', position, managed: false, editable: true, mentionable: id === VAL, color: 0xff4655, hexColor: '#ff4655',
        permissions: { has: () => false }, iconURL: () => `https://cdn/${id}.png`, members: new Collection()
    });
}
makeMember(guild, KICKER, { position: 10, perms: flag => flag === PermissionFlagsBits.KickMembers });
makeMember(guild, ROLES, { position: 10, perms: flag => flag === PermissionFlagsBits.ManageRoles });
guild.memberCount = guild.members.cache.size;
guild.members.me.permissions = { has: flag => flag !== PermissionFlagsBits.MentionEveryone };

(async () => {
    let session = { userId: KICKER, username: 'kicker' };
    PanelSessionService.get = async token => (token === 'tok' ? session : null);
    state.client = { isReady: () => true, guilds: { cache: new Map([[guild.id, guild]]) } };
    const server = createApp().listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v2/guilds/${guild.id}/roles`;
    const call = async (method, path, body) => {
        const res = await fetch(base + path, {
            method,
            headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined
        });
        return { status: res.status, body: await res.json() };
    };
    try {
        assert.strictEqual((await call('GET', '/games')).status, 403, 'needs Manage Roles');
        session = { userId: ROLES, username: 'roles' };

        // «Nameless» roles really carry an invisible character; the panel gets an empty name
        guild.roles.cache.get(CS).name = '\u3164';
        let list = await call('GET', '/games');
        assert.strictEqual(list.status, 200);
        assert.deepStrictEqual(list.body.items, []);
        assert.deepStrictEqual(list.body.showcase.state, 'none');
        assert.strictEqual(list.body.botCanMentionAll, false);
        assert.deepStrictEqual(list.body.roles.map(r => [r.id, r.iconURL, r.takenBy]), [[CS, `https://cdn/${CS}.png`, null], [VAL, `https://cdn/${VAL}.png`, null]]);
        assert.deepStrictEqual(list.body.channels.map(c => c.id), [TEXT]);
        assert.deepStrictEqual(list.body.roles.map(r => r.name), ['', '']);

        const bad = await call('POST', '/games', { roleId: VAL, name: '' });
        assert.deepStrictEqual([bad.status, bad.body.error, bad.body.field], [400, 'invalid_name', 'name']);

        const val = await call('POST', '/games', { roleId: VAL, name: 'Valorant', emoji: '🎯', aliases: ['валик'] });
        assert.strictEqual(val.status, 200, JSON.stringify(val.body));
        assert.strictEqual(val.body.game.name, 'Valorant');
        const cs = await call('POST', '/games', { roleId: CS, name: 'Counter-Strike 2', cooldownMinutes: 30 });
        assert.strictEqual((await call('POST', '/games', { roleId: CS, name: 'x' })).body.error, 'role_taken');

        list = await call('GET', '/games');
        assert.deepStrictEqual(list.body.items.map(g => [g.name, g.problems]), [['Valorant', []], ['Counter-Strike 2', ['ping_blocked']]]);
        assert.deepStrictEqual(list.body.items[0].role, { id: VAL, iconURL: `https://cdn/${VAL}.png`, color: '#ff4655', position: 1, memberCount: 0, mentionable: true });
        assert.strictEqual(list.body.roles.find(r => r.id === VAL).takenBy, val.body.game.id);
        assert.deepStrictEqual(list.body.items.map(g => g.aliases), [['валик'], []]);

        const order = await call('PUT', '/games/order', { ids: [cs.body.game.id, val.body.game.id] });
        assert.strictEqual(order.status, 200);
        assert.deepStrictEqual((await call('GET', '/games')).body.items.map(g => g.name), ['Counter-Strike 2', 'Valorant']);
        assert.strictEqual((await call('PUT', '/games/order', { ids: ['x'] })).status, 400);

        const edited = await call('PUT', `/games/${val.body.game.id}`, { roleId: VAL, name: 'Valorant 5×5' });
        assert.strictEqual(edited.body.game.name, 'Valorant 5×5');
        assert.strictEqual((await call('PUT', '/games/nope', { roleId: VAL, name: 'x' })).status, 404);

        const published = await call('PUT', '/games/showcase', { channelId: TEXT });
        assert.strictEqual(published.status, 200, JSON.stringify(published.body));
        assert.strictEqual(published.body.showcase.state, 'published');
        assert.strictEqual(sent.length, 1);
        assert.strictEqual((await call('PUT', '/games/showcase', { channelId: '699999999999999999' })).status, 404);

        // Role deleted in Discord → shown with role: null and a problem
        guild.roles.cache.delete(CS);
        list = await call('GET', '/games');
        const broken = list.body.items.find(g => g.name === 'Counter-Strike 2');
        assert.deepStrictEqual([broken.role, broken.problems], [null, ['role_not_found']]);

        assert.strictEqual((await call('DELETE', `/games/${cs.body.game.id}`)).status, 200);
        assert.strictEqual((await call('DELETE', `/games/${cs.body.game.id}`)).status, 404);

        // The role routes below still work
        assert.strictEqual((await call('GET', `/${VAL}/members`)).status, 200);
        console.log('game-roles routes: ok');
    } finally {
        server.close();
        server.closeAllConnections?.();
    }
})().catch(error => {
    console.error(error);
    process.exit(1);
});
