// Standalone test (no test framework configured): run with `node test/game-roles.test.js`
// Game roles catalog: fields are checked, dangerous/foreign/higher roles refused, one role
// belongs to one game, problems of a game's role are reported; the showcase lists games and
// picking games changes only game roles of the submitted select.

const assert = require('assert');
const { ChannelType, Collection, MessageFlags, PermissionFlagsBits } = require('discord.js');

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
        hexColor: '#ff4655', permissions: { has: () => false }, iconURL: ({ size } = {}) => `https://cdn/${id}.png?${size}`, ...extra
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
    for (const bad of ['•', '!!', '→', '~', '()', '$', '—']) assert.strictEqual(await code({ ...base, emoji: bad }), 'invalid_emoji', `not an emoji: ${bad}`);
    for (const good of ['❤', '1️⃣', '🇷🇺', '👍🏽']) {
        const made = await GameService.create(guild, { ...base, emoji: good }, mod, 'panel');
        assert.ok(made.ok, `real emoji: ${good}`);
        await GameService.remove(guild.id, made.game.id);
    }
    assert.strictEqual(await code({ ...base, aliases: 'x'.repeat(31) }), 'invalid_aliases');
    assert.strictEqual(await code({ ...base, cooldownMinutes: 0 }), 'invalid_cooldown');
    assert.strictEqual(await code({ ...base, cooldownMinutes: 1441 }), 'invalid_cooldown');
    assert.strictEqual(await code({ ...base, roleId: HELPER }), 'role_dangerous');
    assert.strictEqual(await code({ ...base, roleId: ADMIN }), 'role_higher');
    assert.strictEqual(await code({ ...base, roleId: '599999999999999999' }), 'role_not_found');
    assert.strictEqual((await GameService.create(guild, base, { id: A }, 'panel')).code, 'forbidden');

    const { game } = await GameService.create(guild, base, mod, 'panel');
    assert.strictEqual(game.cooldownMinutes, 20, 'default cooldown');
    assert.deepStrictEqual(game.aliases, [], 'no other names by default');
    assert.strictEqual(game.kind, 'game');
    assert.strictEqual(game.guildId, guild.id);
    assert.strictEqual(await code({ ...base, name: 'Другое' }), 'role_taken');
    const updated = await GameService.update(guild, game.id, { ...base, name: 'Valorant 5×5', emoji: `<:val:${EMOJI}>` }, mod, 'panel');
    assert.ok(updated.ok, 'own role is not "taken"; own-server emoji is fine');
    assert.strictEqual(updated.game.name, 'Valorant 5×5');
    assert.deepStrictEqual((await GameService.update(guild, game.id, { ...base, name: 'Valorant 5×5', aliases: 'валик, вал' }, mod, 'panel')).game.aliases, ['валик', 'вал']);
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

const card = require('../src/modules/games/card');

// V2 payload helpers
const plain = c => (typeof c?.toJSON === 'function' ? c.toJSON() : c);
const view = payload => plain(payload.components.find(c => plain(c).type === 17));
function walk(node, out = []) {
    node = plain(node);
    if (!node || typeof node !== 'object') return out;
    if (node.type) out.push(node);
    for (const child of node.components || []) walk(child, out);
    if (node.accessory) walk(node.accessory, out);
    return out;
}
const all = payload => payload.components.flatMap(c => walk(c));
const galleryItems = payload => all(payload).filter(c => c.type === 12).flatMap(g => g.items.map(i => [i.media.url, i.description]));
const buttonsOf = payload => all(payload).filter(c => c.type === 2);
const texts = payload => all(payload).filter(c => c.type === 10).map(c => c.content);

async function showcase() {
    docs.clear();
    assert.strictEqual((await GameService.publishShowcase(guild, TEXT, mod, 'panel')).code, 'no_games');
    const val = (await GameService.create(guild, { roleId: VAL, name: 'Valorant', emoji: '🎯', description: 'Ранкед' }, mod, 'panel')).game;
    await GameService.create(guild, { roleId: CS, name: 'Counter-Strike 2' }, mod, 'panel');
    assert.strictEqual((await GameService.publishShowcase(guild, TEXT, { id: A }, 'panel')).code, 'forbidden');
    assert.strictEqual((await GameService.publishShowcase(guild, '699999999999999999', mod, 'panel')).code, 'channel_not_found');
    assert.deepStrictEqual((await GameService.describeShowcase(guild)).state, 'none');

    // Who has which role: Counter-Strike is the more popular one
    const members = n => new Collection(Array.from({ length: n }, (_, i) => [`m${i}`, {}]));
    guild.roles.cache.get(VAL).members = members(2);
    guild.roles.cache.get(CS).members = members(5);
    guild.commands = { cache: new Collection([['777000000000000001', { id: '777000000000000001', name: 'play' }]]) };
    let open = [];
    GameService.openCallsSource = async guildId => (guildId === guild.id ? open : []);

    const published = await GameService.publishShowcase(guild, TEXT, mod, 'panel');
    assert.ok(published.ok);
    assert.strictEqual(published.showcase.format, 'v2');
    const payload = sent.at(-1);
    assert.ok(payload.flags & MessageFlags.IsComponentsV2, 'new message format');
    assert.strictEqual(payload.content, undefined);
    assert.strictEqual(payload.embeds, undefined);
    assert.deepStrictEqual(payload.allowedMentions, { parse: [] });
    const container = view(payload);
    assert.strictEqual(container.type, 17);
    assert.strictEqual(container.accent_color, 0x2ec4ff);
    const text = texts(payload).join('\n');
    assert.match(text, /^## 🎮 Игровые роли\n/);
    assert.match(text, /\*\*Как это работает\*\*/);
    assert.match(text, /<\/play:777000000000000001>/, 'a clickable /play');
    assert.match(text, /\*\*Популярные:\*\* Counter-Strike 2 · Valorant\n/, 'most members first');
    assert.doesNotMatch(text, /и ещё/);
    assert.match(text, /Сейчас никто не собирается/);
    assert.match(text, /-# 2 игры · поиск по названию внутри/);
    assert.strictEqual(galleryItems(payload).length, 0, 'no icon tiles');
    const button = buttonsOf(payload).find(b => b.custom_id === 'game:pick');
    assert.strictEqual(button.label, 'Выбрать игры');
    assert.deepStrictEqual(buttonsOf(payload).map(b => [b.custom_id, b.label]), [['game:pick', 'Выбрать игры'], ['game:suggest', 'Предложить игру']]);
    const described = await GameService.describeShowcase(guild);
    assert.strictEqual(described.state, 'published');
    assert.strictEqual(described.messageUrl, `https://discord.com/channels/${guild.id}/${TEXT}/${published.showcase.messageId}`);

    // A catalog change edits the showcase in place
    const message = messages.get(published.showcase.messageId);
    await GameService.update(guild, val.id, { roleId: VAL, name: 'Valorant 5×5', emoji: '🎯', description: 'Ранкед и анрейтед' }, mod, 'panel');
    assert.strictEqual(message.edits, 1);
    assert.match(texts(message.payload).join('\n'), /Counter-Strike 2 · Valorant 5×5/);
    assert.strictEqual(sent.length, 1, 'no second message');

    // Re-publishing into the same channel edits too
    await GameService.publishShowcase(guild, TEXT, mod, 'panel');
    assert.strictEqual(sent.length, 1);

    // Open calls: newest first, a link to each card, how many are in
    open = [
        { id: 'c1', gameId: val.id, gameName: 'Valorant 5×5', channelId: TEXT, messageId: '880000000000000001', responders: [], createdAt: '2026-12-21T10:00:00.000Z' },
        { id: 'c2', gameId: 'x', gameName: 'Counter-Strike 2', channelId: TEXT, messageId: '880000000000000002', responders: ['a', 'b'], createdAt: '2026-12-21T10:05:00.000Z' }
    ];
    await GameService.refreshShowcase(guild);
    const link = id => `https://discord.com/channels/${guild.id}/${TEXT}/${id}`;
    assert.match(texts(message.payload).join('\n'),
        new RegExp(`\\*\\*Сейчас собираются:\\*\\*\\n\\[Counter-Strike 2\\]\\(${link('880000000000000002')}\\) · 2 в деле\\n\\[Valorant 5×5\\]\\(${link('880000000000000001')}\\) · только позвали`));
    // A call in a channel not everyone can see stays off the showcase
    const SECRET = '600000000000000009';
    guild.channels.cache.set(SECRET, { id: SECRET, type: ChannelType.GuildText, permissionsFor: target => ({ has: () => target !== guild.roles.everyone }) });
    open = [{ ...open[0], channelId: SECRET }, { ...open[0], id: 'c3', channelId: '600000000000000404' }];
    await GameService.refreshShowcase(guild);
    assert.match(texts(message.payload).join('\n'), /Сейчас никто не собирается/, 'private or deleted channel → not listed');
    open = [{ id: 'c1', gameId: val.id, gameName: 'Valorant 5×5', channelId: TEXT, messageId: '880000000000000001', responders: [], createdAt: '2026-12-21T10:00:00.000Z' }];
    open = Array.from({ length: 7 }, (_, i) => ({ ...open[0], id: `c${i}`, createdAt: `2026-12-21T10:0${i}:00.000Z` }));
    await GameService.refreshShowcase(guild);
    assert.match(texts(message.payload).join('\n'), /и ещё 2 сбора/);
    open = [];

    // Many refresh requests at once → one edit
    GameService.SHOWCASE_DEBOUNCE_MS = 5;
    const before = message.edits;
    GameService.scheduleShowcaseRefresh(guild);
    GameService.scheduleShowcaseRefresh(guild);
    GameService.scheduleShowcaseRefresh(guild);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.strictEqual(message.edits, before + 1);

    // Without the command id (not registered yet) /play is plain text
    guild.commands = { cache: new Collection() };
    await GameService.refreshShowcase(guild);
    assert.match(texts(message.payload).join('\n'), /`\/play`/);

    // A game whose role was deleted is left out
    guild.roles.cache.delete(CS);
    assert.strictEqual(await GameService.refreshShowcase(guild), 'updated');
    assert.match(texts(message.payload).join('\n'), /\*\*Популярные:\*\* Valorant 5×5\n/);
    role(CS, 2);

    // Message deleted by hand → missing, no auto-repost
    messages.delete(published.showcase.messageId);
    assert.strictEqual(await GameService.refreshShowcase(guild), 'missing');
    assert.strictEqual((await GameService.describeShowcase(guild)).state, 'missing');
    assert.strictEqual(sent.length, 1);
    await GameService.publishShowcase(guild, TEXT, mod, 'panel');
    assert.strictEqual(sent.length, 2, 'publish again posts a new message');

    // A showcase posted in the old format is deleted and posted again in the new one
    const current = await GameService.getShowcase(guild.id);
    await GameService.saveShowcase({ ...current, format: undefined });
    const oldId = current.messageId;
    assert.strictEqual(await GameService.refreshShowcase(guild), 'updated');
    assert.ok(!messages.has(oldId), 'old message removed');
    assert.strictEqual(sent.length, 3);
    const reposted = await GameService.getShowcase(guild.id);
    assert.notStrictEqual(reposted.messageId, oldId);
    assert.strictEqual(reposted.format, 'v2');

    // 15 games: the five most popular by name, the rest counted
    docs.clear();
    for (let i = 0; i < 15; i++) {
        const roleId = `52000000000000${String(i).padStart(4, '0')}`;
        role(roleId, 1, { members: members(i) });
        await GameService.save({ id: `s${i}`, guildId: guild.id, kind: 'game', roleId, name: `Игра ${i}`, emoji: '', description: '', order: i, cooldownMinutes: 20, createdAt: '2026-12-21' });
    }
    const big = card.buildShowcaseMessage(GameService.usableGames(guild, await GameService.list(guild.id)), guild);
    assert.match(texts(big).join('\n'), /\*\*Популярные:\*\* Игра 14 · Игра 13 · Игра 12 · Игра 11 · Игра 10 и ещё 10\n/);
    assert.ok(card.countComponents(big) <= 40, `components: ${card.countComponents(big)}`);
    GameService.openCallsSource = null;
}

function pickMember(id, roleIds) {
    const member = makeMember(guild, id, {});
    member.roles.cache = new Collection(roleIds.map(rid => [rid, guild.roles.cache.get(rid) || { id: rid }]));
    member.calls = 0;
    member.roles.set = async (ids, reason) => {
        member.calls += 1;
        member.reason = reason;
        member.roles.cache = new Collection(ids.map(rid => [rid, guild.roles.cache.get(rid) || { id: rid }]));
    };
    return member;
}

async function picking() {
    docs.clear();
    const val = (await GameService.create(guild, { roleId: VAL, name: 'Valorant', emoji: '🎯', description: 'Ранкед' }, mod, 'panel')).game;
    const cs = (await GameService.create(guild, { roleId: CS, name: 'Counter-Strike 2' }, mod, 'panel')).game;
    const BOOST = '500000000000000009';
    const ANIME = '500000000000000010';
    role(BOOST, 1, { managed: true });
    role(ANIME, 1);
    const member = pickMember('200000000000000002', [VAL, BOOST, ANIME]);

    // Swap Valorant for CS: other roles (managed booster role too) stay, one write
    let result = await GameService.pick(guild, member, [cs.id], [val.id, cs.id]);
    assert.deepStrictEqual([result.added, result.removed], [['Counter-Strike 2'], ['Valorant']]);
    assert.deepStrictEqual(new Set(result.held), new Set([BOOST, ANIME, CS]), 'roles after the change');
    assert.ok(member.roles.cache.has(BOOST) && member.roles.cache.has(ANIME) && member.roles.cache.has(CS) && !member.roles.cache.has(VAL));
    assert.strictEqual(member.calls, 1);

    // Nothing changed → no write
    result = await GameService.pick(guild, member, [cs.id], [val.id, cs.id]);
    assert.deepStrictEqual([result.added, result.removed, member.calls], [[], [], 1]);

    // Ids outside the submitted select are ignored; unusable games are skipped
    guild.roles.cache.get(VAL).editable = false;
    result = await GameService.pick(guild, member, [val.id, 'nope'], [val.id, cs.id]);
    assert.deepStrictEqual([result.added, result.removed], [[], ['Counter-Strike 2']]);
    assert.ok(!member.roles.cache.has(VAL));
    guild.roles.cache.get(VAL).editable = true;

    // Old dropdown pickers (opened before look v2): picking in select #1 never touches select #2
    docs.clear();
    const ids = [];
    for (let i = 0; i < 30; i++) {
        const roleId = `51000000000000${String(i).padStart(4, '0')}`;
        role(roleId, 1);
        await GameService.save({ id: `g${i}`, guildId: guild.id, kind: 'game', roleId, name: `Игра ${i}`, emoji: '', description: '', order: i, cooldownMinutes: 20, createdAt: new Date().toISOString() });
        ids.push({ id: `g${i}`, roleId });
    }
    const many = await GameService.list(guild.id);
    assert.deepStrictEqual(card.chunkGames(many).map(chunk => chunk.length), [25, 5]);
    const second = pickMember('200000000000000003', [ids[27].roleId]);
    await GameService.pick(guild, second, [ids[0].id], card.chunkGames(many)[0].map(g => g.id));
    assert.ok(second.roles.cache.has(ids[27].roleId), 'game of select #2 kept');
    assert.ok(second.roles.cache.has(ids[0].roleId));
}

(async () => {
    await catalog();
    await showcase();
    await picking();
    console.log('game-roles: ok');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
