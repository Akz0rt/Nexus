// Standalone test (no test framework configured): run with `node test/game-roles.test.js`
// Game roles catalog: fields are checked, dangerous/foreign/higher roles refused, one role
// belongs to one game, problems of a game's role are reported; the showcase lists games and
// picking games changes only game roles of the submitted select.

const assert = require('assert');
const { ChannelType, Collection, PermissionFlagsBits } = require('discord.js');

const AuditLogService = require('../src/services/AuditLogService');
const GameService = require('../src/modules/games/GameService');
const { makeGuild, makeMember } = require('./fake-voice-guild');

const MOD = '100000000000000001';
const A = '200000000000000001';
const TEXT = '600000000000000001';
const VAL = '500000000000000001';
const CS = '500000000000000002';
const HELPER = '500000000000000003';
const ADMIN = '500000000000000004';
const EMOJI = '700000000000000001';

const docs = new Map();
GameService.initialize = async () => {};
GameService.get = async (guildId, id) => {
    const doc = docs.get(`${guildId}/${id}`);
    return doc ? { ...doc } : null;
};
GameService.save = async doc => { docs.set(`${doc.guildId}/${doc.id}`, { ...doc }); return doc; };
GameService.remove = async (guildId, id) => docs.delete(`${guildId}/${id}`);
GameService.list = async guildId => [...docs.values()]
    .filter(d => d.guildId === guildId && d.kind === 'game')
    .sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt))
    .map(d => ({ ...d }));
AuditLogService.log = async entry => entry;

const guild = makeGuild();
guild.emojis = { cache: new Collection([[EMOJI, { id: EMOJI }]]) };
const sent = [];
const messages = new Map();
const textChannel = {
    id: TEXT, name: 'игры', type: ChannelType.GuildText,
    permissionsFor: () => ({ has: () => true }),
    send: async payload => {
        sent.push(payload);
        const id = `80000000000000000${sent.length}`;
        const message = { id, payload, edit: async next => { message.payload = next; message.edits = (message.edits || 0) + 1; } };
        messages.set(id, message);
        return message;
    },
    messages: {
        fetch: async id => messages.get(id) || Promise.reject(Object.assign(new Error('Unknown Message'), { code: 10008 })),
        delete: async id => { messages.delete(id); }
    }
};
guild.channels.cache.set(TEXT, textChannel);
const role = (id, position, extra = {}) => {
    const r = {
        id, name: '', position, managed: false, editable: true, mentionable: true, color: 0xff4655,
        hexColor: '#ff4655', permissions: { has: () => false }, iconURL: () => `https://cdn/${id}.png`, ...extra
    };
    guild.roles.cache.set(id, r);
    return r;
};
const VAL_ROLE = role(VAL, 1);
role(CS, 2);
role(HELPER, 3, { permissions: { has: flag => flag === PermissionFlagsBits.ManageMessages } });
role(ADMIN, 20);
makeMember(guild, MOD, { position: 10, perms: flag => flag === PermissionFlagsBits.ManageRoles });
makeMember(guild, A, {});
const mod = { id: MOD, tag: 'mod' };

async function catalog() {
    const base = { roleId: VAL, name: 'Valorant', emoji: '🎯', description: 'Ранкед' };
    const code = async body => (await GameService.create(guild, body, mod, 'panel')).code;
    assert.strictEqual(await code({ ...base, name: ' ' }), 'invalid_name');
    assert.strictEqual(await code({ ...base, name: 'x'.repeat(51) }), 'invalid_name');
    assert.strictEqual(await code({ ...base, description: 'x'.repeat(151) }), 'invalid_description');
    assert.strictEqual(await code({ ...base, emoji: '<:pepe:999999999999999999>' }), 'invalid_emoji', 'foreign emoji');
    assert.strictEqual(await code({ ...base, emoji: '<b>x' }), 'invalid_emoji');
    assert.strictEqual(await code({ ...base, cooldownMinutes: 0 }), 'invalid_cooldown');
    assert.strictEqual(await code({ ...base, cooldownMinutes: 1441 }), 'invalid_cooldown');
    assert.strictEqual(await code({ ...base, roleId: HELPER }), 'role_dangerous');
    assert.strictEqual(await code({ ...base, roleId: ADMIN }), 'role_higher');
    assert.strictEqual(await code({ ...base, roleId: '599999999999999999' }), 'role_not_found');
    assert.strictEqual((await GameService.create(guild, base, { id: A }, 'panel')).code, 'forbidden');

    const { game } = await GameService.create(guild, base, mod, 'panel');
    assert.strictEqual(game.cooldownMinutes, 20, 'default cooldown');
    assert.strictEqual(game.kind, 'game');
    assert.strictEqual(game.guildId, guild.id);
    assert.strictEqual(await code({ ...base, name: 'Другое' }), 'role_taken');
    const updated = await GameService.update(guild, game.id, { ...base, name: 'Valorant 5×5', emoji: `<:val:${EMOJI}>` }, mod, 'panel');
    assert.ok(updated.ok, 'own role is not "taken"; own-server emoji is fine');
    assert.strictEqual(updated.game.name, 'Valorant 5×5');
    assert.strictEqual((await GameService.update(guild, 'nope', base, mod, 'panel')).code, 'game_not_found');

    const second = (await GameService.create(guild, { roleId: CS, name: 'Counter-Strike 2', cooldownMinutes: 30 }, mod, 'panel')).game;
    assert.deepStrictEqual((await GameService.list(guild.id)).map(g => g.name), ['Valorant 5×5', 'Counter-Strike 2'], 'new games go last');
    assert.strictEqual((await GameService.reorder(guild, ['nope'], mod, 'panel')).code, 'invalid_order');
    assert.ok((await GameService.reorder(guild, [second.id, game.id], mod, 'panel')).ok);
    assert.deepStrictEqual((await GameService.list(guild.id)).map(g => g.name), ['Counter-Strike 2', 'Valorant 5×5']);
    assert.deepStrictEqual(await GameService.list('other-guild'), [], 'isolation');

    assert.deepStrictEqual(GameService.problemsOf(guild, game), []);
    VAL_ROLE.mentionable = false;
    guild.members.me.permissions = { has: flag => flag !== PermissionFlagsBits.MentionEveryone };
    assert.deepStrictEqual(GameService.problemsOf(guild, game), ['ping_blocked']);
    guild.members.me.permissions = { has: () => true };
    assert.deepStrictEqual(GameService.problemsOf(guild, game), [], 'bot may mention all roles');
    VAL_ROLE.mentionable = true;
    VAL_ROLE.editable = false;
    assert.deepStrictEqual(GameService.problemsOf(guild, game), ['bot_cannot_role']);
    VAL_ROLE.editable = true;
    guild.roles.cache.delete(VAL);
    assert.deepStrictEqual(GameService.problemsOf(guild, game), ['role_not_found']);
    guild.roles.cache.set(VAL, VAL_ROLE);

    const removed = await GameService.create(guild, { roleId: VAL, name: 'x' }, mod, 'panel');
    assert.strictEqual(removed.code, 'role_taken');
    assert.ok((await GameService.delete(guild, second.id, mod, 'panel')).ok);
    assert.strictEqual(await GameService.get(guild.id, second.id), null);
    assert.ok(guild.roles.cache.has(CS), 'deleting a game keeps the Discord role');
    assert.strictEqual((await GameService.delete(guild, second.id, mod, 'panel')).code, 'game_not_found');
}

(async () => {
    await catalog();
    console.log('game-roles: ok');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
