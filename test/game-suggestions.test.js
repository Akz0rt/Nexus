// Standalone test (no test framework configured): run with `node test/game-suggestions.test.js`
// Members suggest games; duplicates become votes; moderators approve (the bot creates a
// nameless role with the icon and adds the game) or reject with a reason; authors get a DM.

const assert = require('assert');
const { ChannelType, Collection, PermissionFlagsBits } = require('discord.js');

const AuditLogService = require('../src/services/AuditLogService');
const GameService = require('../src/modules/games/GameService');
const SuggestionService = require('../src/modules/games/SuggestionService');
const { makeGuild, makeMember } = require('./fake-voice-guild');

const MOD = '100000000000000001';
const A = '200000000000000001';
const B = '200000000000000002';
const C = '200000000000000003';
const VAL = '500000000000000001';
const TEXT = '600000000000000001';

const docs = new Map();
GameService.initialize = async () => {};
GameService.get = async (guildId, id) => (docs.has(`${guildId}/${id}`) ? structuredClone(docs.get(`${guildId}/${id}`)) : null);
GameService.save = async doc => { docs.set(`${doc.guildId}/${doc.id}`, structuredClone(doc)); return doc; };
GameService.remove = async (guildId, id) => docs.delete(`${guildId}/${id}`);
GameService.list = async guildId => [...docs.values()].filter(d => d.guildId === guildId && d.kind === 'game')
    .sort((a, b) => a.order - b.order).map(d => structuredClone(d));
SuggestionService.listAll = async guildId => [...docs.values()].filter(d => d.guildId === guildId && d.kind === 'suggestion')
    .map(d => structuredClone(d));
const logged = [];
AuditLogService.log = async entry => { logged.push(entry.action); return entry; };

const guild = makeGuild();
guild.features = ['ROLE_ICONS'];
guild.channels.cache.set(TEXT, {
    id: TEXT, type: ChannelType.GuildText, permissionsFor: () => ({ has: () => true }),
    send: async () => ({ id: '800000000000000001' }), messages: { fetch: async () => null, delete: async () => {} }
});
guild.members.me.roles = { highest: { position: 30 } };
const role = (id, position, extra = {}) => {
    const r = { id, name: 'ㅤ', position, managed: false, editable: true, mentionable: true, color: 0, hexColor: '#000000', permissions: { has: () => false }, iconURL: () => null, ...extra };
    guild.roles.cache.set(id, r);
    return r;
};
role(VAL, 5);
const created = [];
let nextRole = 1;
let refuseCreate = false;
let refusePosition = false;
const removedRoles = [];
guild.roles.create = async options => {
    if (refuseCreate) throw Object.assign(new Error(refuseCreate.message || 'Missing Permissions'), { code: refuseCreate.code || 50013 });
    await new Promise(resolve => setTimeout(resolve, 5)); // Discord takes a moment
    created.push(options);
    const r = role(`55000000000000000${nextRole++}`, 1);
    r.delete = async () => { guild.roles.cache.delete(r.id); r.deleted = true; removedRoles.push(r.id); };
    r.setPosition = async position => {
        if (refusePosition) throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
        r.position = position;
        return r;
    };
    return r;
};
const modMember = makeMember(guild, MOD, { position: 20, perms: flag => flag === PermissionFlagsBits.ManageRoles });
const a = makeMember(guild, A, {});
const b = makeMember(guild, B, {});
const c = makeMember(guild, C, { dmClosed: true });
const mod = { id: MOD, tag: 'mod' };

const PNG = `data:image/png;base64,${Buffer.from('fake png').toString('base64')}`;

async function suggesting() {
    await GameService.save({ id: 'g-val', guildId: guild.id, kind: 'game', roleId: VAL, name: 'Valorant', aliases: ['валик'], emoji: '', description: '', order: 0, cooldownMinutes: 20 });

    const s = (member, name, comment = '') => SuggestionService.suggest(guild, member, { name, comment });
    assert.strictEqual((await s(a, '  ')).code, 'invalid_name');
    assert.strictEqual((await s(a, 'x'.repeat(51))).code, 'invalid_name');
    for (const bad of ['@everyone', 'discord.gg/abc', 'https://x.y', '<@123>']) assert.strictEqual((await s(a, bad)).code, 'invalid_name', bad);
    assert.strictEqual((await s(a, 'Deadlock', 'см. https://spam')).code, 'invalid_comment');
    assert.strictEqual((await s(a, 'Deadlock', 'x'.repeat(151))).code, 'invalid_comment');
    const exists = await s(a, 'ВАЛИК');
    assert.deepStrictEqual([exists.code, exists.gameName], ['game_exists', 'Valorant'], 'an existing game, by its other name too');

    const first = await s(a, '  Dead   lock ', 'Новый шутер от Valve');
    assert.deepStrictEqual([first.ok, first.code, first.votes], [true, 'created', 1]);
    const doc = first.suggestion;
    assert.deepStrictEqual([doc.kind, doc.guildId, doc.name, doc.comment, doc.authorId, doc.voters, doc.status], ['suggestion', guild.id, 'Dead lock', 'Новый шутер от Valve', A, [A], 'pending']);
    assert.deepStrictEqual(logged, ['game.suggested'], 'the panel hears about it (live update + journal)');
    assert.strictEqual((await s(a, 'deadlock')).code, 'already_voted', 'the same game written another way');
    const vote = await s(b, 'DEADLOCK');
    assert.deepStrictEqual([vote.ok, vote.code, vote.votes], [true, 'voted', 2]);

    // At most 3 pending suggestions per author (votes don't count)
    await s(a, 'Dota 2 ||спойлер||');
    await s(a, 'Rust');
    assert.strictEqual((await s(a, 'Apex Legends')).code, 'too_many');
    assert.strictEqual((await s(b, 'Apex Legends')).code, 'created');

    const pending = await SuggestionService.pending(guild.id);
    assert.deepStrictEqual(pending.map(p => [p.name, p.voters.length]), [['Dead lock', 2], ['Dota 2 ||спойлер||', 1], ['Rust', 1], ['Apex Legends', 1]]);
    assert.deepStrictEqual(await SuggestionService.pending('other-guild'), [], 'isolation');
    return doc;
}

async function approving(doc) {
    const body = { name: 'Deadlock', emoji: '🔫', description: 'MOBA-шутер', aliases: 'дедлок', cooldownMinutes: 30, icon: PNG };
    assert.strictEqual((await SuggestionService.approve(guild, doc.id, body, { id: A }, 'panel')).code, 'forbidden');
    assert.strictEqual((await SuggestionService.approve(guild, 'nope', body, mod, 'panel')).code, 'suggestion_not_found');
    assert.strictEqual((await SuggestionService.approve(guild, doc.id, { ...body, name: '' }, mod, 'panel')).code, 'invalid_name');
    assert.strictEqual((await SuggestionService.approve(guild, doc.id, { ...body, icon: 'data:text/plain;base64,aGk=' }, mod, 'panel')).code, 'invalid_icon');
    assert.strictEqual((await SuggestionService.approve(guild, doc.id, { ...body, icon: `data:image/png;base64,${Buffer.alloc(256 * 1024 + 1).toString('base64')}` }, mod, 'panel')).code, 'invalid_icon');
    assert.strictEqual(created.length, 0, 'nothing created on a refusal');

    // The bot can't create roles: nothing saved
    refuseCreate = true;
    assert.strictEqual((await SuggestionService.approve(guild, doc.id, body, mod, 'panel')).code, 'bot_cannot_create_role');
    refuseCreate = { code: 50035, message: 'Invalid Form Body: image' };
    assert.strictEqual((await SuggestionService.approve(guild, doc.id, body, mod, 'panel')).code, 'invalid_icon', 'Discord refused the picture');
    refuseCreate = { code: 30005, message: 'Maximum number of guild roles reached (250)' };
    assert.strictEqual((await SuggestionService.approve(guild, doc.id, body, mod, 'panel')).code, 'too_many_roles');
    refuseCreate = false;
    // Made but couldn't be moved next to the game roles → removed again
    refusePosition = true;
    assert.strictEqual((await SuggestionService.approve(guild, doc.id, body, mod, 'panel')).code, 'bot_cannot_create_role');
    refusePosition = false;
    assert.strictEqual(removedRoles.length, 1, 'no orphan role');
    assert.strictEqual(guild.roles.cache.filter(r => r.id.startsWith('55')).size, 0);
    created.length = 0;
    assert.strictEqual((await GameService.get(guild.id, doc.id)).status, 'pending');

    // Two moderators press «Одобрить» at the same moment: one role, one game
    const [result, second] = await Promise.all([
        SuggestionService.approve(guild, doc.id, body, mod, 'panel'),
        SuggestionService.approve(guild, doc.id, body, mod, 'panel')
    ]);
    assert.ok(result.ok, JSON.stringify(result));
    assert.strictEqual(second.code, 'suggestion_decided');
    assert.strictEqual(created.length, 1, 'one role');
    assert.strictEqual((await GameService.list(guild.id)).filter(g => g.name === 'Deadlock').length, 1, 'one game');
    await SuggestionService.notices; // DMs go out after the answer
    const options = created.at(-1);
    assert.strictEqual(options.name, 'ㅤ', 'nameless, like the other game roles');
    assert.ok(Buffer.isBuffer(options.icon) && options.icon.toString() === 'fake png');
    assert.deepStrictEqual([options.mentionable, options.hoist, options.permissions], [true, false, []]);
    assert.strictEqual(guild.roles.cache.get(result.game.roleId).position, 6, 'right above the highest game role');
    const game = result.game;
    assert.deepStrictEqual([game.name, game.emoji, game.description, game.aliases, game.cooldownMinutes, game.roleId], ['Deadlock', '🔫', 'MOBA-шутер', ['дедлок'], 30, game.roleId]);
    const decided = await GameService.get(guild.id, doc.id);
    assert.deepStrictEqual([decided.status, decided.gameId, decided.decidedBy], ['approved', game.id, MOD]);
    assert.ok(logged.includes('game.suggestion_approved'));
    assert.match(a.dms.at(-1).content, /Deadlock.*добавили/s);
    assert.match(b.dms.at(-1).content, /Deadlock.*добавили/s, 'everyone who voted hears it');
    assert.strictEqual((await SuggestionService.approve(guild, doc.id, body, mod, 'panel')).code, 'suggestion_decided');
    assert.strictEqual((await SuggestionService.suggest(guild, c, { name: 'deadlock' })).code, 'game_exists');

    // Without boosts the role is created without an icon only when no icon is sent
    guild.features = [];
    const rust = (await SuggestionService.pending(guild.id)).find(p => p.name === 'Rust');
    assert.strictEqual((await SuggestionService.approve(guild, rust.id, { name: 'Rust', icon: PNG }, mod, 'panel')).code, 'icons_unavailable');
    const plain = await SuggestionService.approve(guild, rust.id, { name: 'Rust' }, mod, 'panel');
    assert.ok(plain.ok);
    await SuggestionService.notices;
    assert.strictEqual(created.at(-1).icon, undefined);
    assert.strictEqual(guild.roles.cache.get(plain.game.roleId).position, 7, 'above the new highest game role');
    guild.features = ['ROLE_ICONS'];

    // A game creation refused after the role was made → the role is removed again
    const before = guild.roles.cache.size;
    const dota = (await SuggestionService.pending(guild.id)).find(p => p.name === 'Dota 2 ||спойлер||');
    const realCreate = GameService.create;
    GameService.create = async () => ({ ok: false, code: 'role_higher', field: 'roleId' });
    const failed = await SuggestionService.approve(guild, dota.id, { name: 'Dota 2' }, mod, 'panel');
    GameService.create = realCreate;
    assert.strictEqual(failed.code, 'role_higher');
    assert.strictEqual((await GameService.get(guild.id, dota.id)).status, 'pending');
    assert.strictEqual(guild.roles.cache.size, before, 'role cleaned up');
}

async function rejecting() {
    const dota = (await SuggestionService.pending(guild.id)).find(p => p.name === 'Dota 2 ||спойлер||');
    assert.strictEqual((await SuggestionService.reject(guild, dota.id, 'x'.repeat(201), mod, 'panel')).code, 'invalid_reason');
    assert.strictEqual((await SuggestionService.reject(guild, dota.id, '', { id: A }, 'panel')).code, 'forbidden');
    const res = await SuggestionService.reject(guild, dota.id, 'Почти никто не играет', mod, 'panel');
    assert.ok(res.ok);
    await SuggestionService.notices;
    assert.strictEqual((await GameService.get(guild.id, dota.id)).status, 'rejected');
    assert.match(a.dms.at(-1).content, /Dota 2 \\\|\\\|спойлер\\\|\\\|.*не добавили.*Почти никто не играет/s, 'markdown of a member is escaped');
    assert.ok(logged.includes('game.suggestion_rejected'));
    const again = await SuggestionService.suggest(guild, b, { name: 'dota2 спойлер' });
    assert.deepStrictEqual([again.code, again.reason], ['rejected', 'Почти никто не играет']);
    assert.strictEqual((await SuggestionService.reject(guild, dota.id, '', mod, 'panel')).code, 'suggestion_decided');

    // Closed DMs: no throw
    const apex = (await SuggestionService.pending(guild.id)).find(p => p.name === 'Apex Legends');
    await SuggestionService.suggest(guild, c, { name: 'Apex Legends' });
    assert.ok((await SuggestionService.reject(guild, apex.id, '', mod, 'panel')).ok);
    await SuggestionService.notices;
    assert.match(b.dms.at(-1).content, /Apex Legends.*не добавили/s);
    assert.doesNotMatch(b.dms.at(-1).content, /Причина/, 'no reason → no reason line');
    assert.deepStrictEqual(await SuggestionService.pending(guild.id), []);
}

(async () => {
    const doc = await suggesting();
    await approving(doc);
    await rejecting();
    console.log('game-suggestions: ok');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
