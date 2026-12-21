// Standalone test (no test framework configured): run with `node test/game-interactions.test.js`
// Discord side of game roles: «Выбрать игры» opens the picker, a select changes only its own
// games, «Я в деле» / «Закрыть» update the card, /play suggests games and explains refusals.

const assert = require('assert');
const { ChannelType, Collection, PermissionFlagsBits } = require('discord.js');

const AuditLogService = require('../src/services/AuditLogService');
const GameService = require('../src/modules/games/GameService');
const GameCallService = require('../src/modules/games/GameCallService');
const gamesModule = require('../src/modules/games');
const play = require('../src/commands/play');
const { makeGuild, makeMember } = require('./fake-voice-guild');

const VASYA = '200000000000000001';
const PETYA = '200000000000000002';
const STRANGER = '200000000000000003';
const TEXT = '600000000000000001';
const VOICE = '600000000000000002';
const VAL = '500000000000000001';
const CS = '500000000000000002';

// ---- in-memory stores ----
const docs = new Map();
GameService.initialize = async () => {};
GameService.get = async (guildId, id) => (docs.has(`${guildId}/${id}`) ? { ...docs.get(`${guildId}/${id}`) } : null);
GameService.save = async doc => { docs.set(`${doc.guildId}/${doc.id}`, { ...doc }); return doc; };
GameService.remove = async (guildId, id) => docs.delete(`${guildId}/${id}`);
GameService.list = async guildId => [...docs.values()].filter(d => d.guildId === guildId && d.kind === 'game').sort((a, b) => a.order - b.order);
AuditLogService.log = async entry => entry;

const calls = new Map();
let version = 0;
GameCallService.initialize = async () => {};
GameCallService.readRaw = async (guildId, id) => (calls.has(id) ? { doc: structuredClone(calls.get(id).doc), etag: calls.get(id).etag } : null);
GameCallService.writeRaw = async (doc, etag) => {
    if (etag && calls.get(doc.id)?.etag !== etag) throw Object.assign(new Error('race'), { code: 412 });
    calls.set(doc.id, { doc: structuredClone(doc), etag: `e${++version}` });
};
GameCallService.lastCall = async (guildId, gameId) => [...calls.values()].map(c => c.doc)
    .filter(c => c.gameId === gameId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] || null;

// ---- fake guild ----
const guild = makeGuild();
guild.emojis = { cache: new Collection() };
const sent = [];
const messages = new Map();
const channel = {
    id: TEXT, name: 'поиск', type: ChannelType.GuildText, guild,
    permissionsFor: () => ({ has: flag => flag !== PermissionFlagsBits.ManageMessages }),
    send: async payload => {
        sent.push(payload);
        const message = { id: `80000000000000000${sent.length}`, payload, edit: async next => { message.payload = next; } };
        messages.set(message.id, message);
        return message;
    },
    messages: { fetch: async id => messages.get(id) || Promise.reject(new Error('Unknown Message')) }
};
guild.channels.cache.set(TEXT, channel);
guild.channels.cache.set(VOICE, { id: VOICE, name: 'Игровая-2', type: ChannelType.GuildVoice, members: new Collection() });
for (const id of [VAL, CS]) {
    guild.roles.cache.set(id, { id, name: '', position: 1, managed: false, editable: true, mentionable: true, color: 0, permissions: { has: () => false }, iconURL: () => null });
}
function member(id, roleIds) {
    const m = makeMember(guild, id, { roleIds });
    m.roles.cache = new Collection(roleIds.map(rid => [rid, guild.roles.cache.get(rid)]));
    m.roles.set = async ids => { m.roles.cache = new Collection(ids.map(rid => [rid, guild.roles.cache.get(rid) || { id: rid }])); };
    return m;
}
const vasya = member(VASYA, [VAL]);
const petya = member(PETYA, [VAL]);
const stranger = member(STRANGER, []);

function interaction(user, extra = {}) {
    const log = [];
    const record = kind => async payload => { log.push({ kind, payload: typeof payload === 'string' ? { content: payload } : payload }); };
    return {
        log,
        last: () => log.at(-1).payload,
        guild,
        guildId: guild.id,
        channel,
        channelId: TEXT,
        user: { id: user.id },
        member: user,
        isButton: () => !extra.values,
        isStringSelectMenu: () => Boolean(extra.values),
        reply: record('reply'),
        deferReply: record('deferReply'),
        editReply: record('editReply'),
        update: record('update'),
        deferUpdate: record('deferUpdate'),
        followUp: record('followUp'),
        respond: record('respond'),
        ...extra
    };
}
const slash = (user, { game, comment = null, voice = null, focused = null }) => interaction(user, {
    commandName: 'play',
    options: {
        getString: name => (name === 'игра' ? game : name === 'комментарий' ? comment : null),
        getChannel: () => voice,
        getFocused: () => focused
    }
});

const select = (user, values, shownIds, index = 0) => interaction(user, {
    customId: `game:select:${index}`,
    values,
    component: { options: shownIds.map(value => ({ value })) }
});

let val;
let cs;

async function picker() {
    let i = interaction(vasya, { customId: 'game:pick' });
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'Игр пока нет.');

    val = { id: 'g-val', guildId: guild.id, kind: 'game', roleId: VAL, name: 'Valorant', emoji: '🎯', description: '', order: 0, cooldownMinutes: 20, createdAt: '2026-12-21' };
    cs = { id: 'g-cs', guildId: guild.id, kind: 'game', roleId: CS, name: 'Counter-Strike 2', emoji: '', description: '', order: 1, cooldownMinutes: 20, createdAt: '2026-12-21' };
    await GameService.save(val);
    await GameService.save(cs);

    i = interaction(vasya, { customId: 'game:pick' });
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.log[0].kind, 'deferReply', 'answers within 3 s');
    assert.ok(i.log[0].payload.flags, 'ephemeral');
    assert.strictEqual(i.last().components[0].components[0].data.custom_id, 'game:select:0');

    i = select(vasya, [cs.id], [val.id, cs.id]);
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'Добавлены: Counter-Strike 2. Сняты: Valorant.');
    assert.ok(vasya.roles.cache.has(CS) && !vasya.roles.cache.has(VAL));

    i = select(vasya, [cs.id], [val.id, cs.id]);
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'Ничего не изменилось.');

    i = select(vasya, [val.id, cs.id], [val.id, cs.id]);
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'Добавлены: Valorant.');
    assert.strictEqual(i.log[0].kind, 'deferReply');

    // A game added while the picker was open is not in that select: its role stays
    const DL = '500000000000000003';
    guild.roles.cache.set(DL, { ...guild.roles.cache.get(VAL), id: DL });
    vasya.roles.cache.set(DL, guild.roles.cache.get(DL));
    await GameService.save({ id: 'g-dl', guildId: guild.id, kind: 'game', roleId: DL, name: 'Deadlock', emoji: '', description: '', order: -1, cooldownMinutes: 20, createdAt: '2026-12-21' });
    i = select(vasya, [val.id, cs.id], [val.id, cs.id]);
    await gamesModule.handleInteraction(i);
    assert.ok(vasya.roles.cache.has(DL), 'a game the member was not shown is never taken away');
    await GameService.remove(guild.id, 'g-dl');
    guild.roles.cache.delete(DL);
    vasya.roles.cache.delete(DL);
}

async function autocomplete() {
    const i = slash(vasya, { focused: 'va' });
    await play.autocomplete(i);
    assert.deepStrictEqual(i.last(), [{ name: '🎯 Valorant', value: val.id }]);
    const all = slash(vasya, { focused: '' });
    await play.autocomplete(all);
    assert.deepStrictEqual(all.last().map(o => o.name), ['🎯 Valorant', 'Counter-Strike 2']);
}

async function calling() {
    let i = slash(stranger, { game: val.id });
    await play.execute(i);
    assert.strictEqual(i.last().content, 'Сначала возьмите роль этой игры.', 'no showcase yet → no link');

    await GameService.saveShowcase({ guildId: guild.id, channelId: TEXT, messageId: '890000000000000001' });
    i = slash(stranger, { game: val.id });
    await play.execute(i);
    assert.strictEqual(i.last().content, `Сначала возьмите роль этой игры — https://discord.com/channels/${guild.id}/${TEXT}/890000000000000001`);

    i = slash(vasya, { game: 'нет такой' });
    await play.execute(i);
    assert.strictEqual(i.last().content, 'Такой игры нет — выберите из подсказок.');

    // Typed name instead of a suggestion still works; caller's voice channel is used
    vasya.voice.channelId = VOICE;
    i = slash(vasya, { game: 'valorant', comment: 'Нужно двое' });
    await play.execute(i);
    assert.strictEqual(i.log[0].kind, 'deferReply');
    const call = [...calls.values()].at(-1).doc;
    assert.strictEqual(call.voiceChannelId, VOICE);
    assert.strictEqual(call.comment, 'Нужно двое');
    assert.strictEqual(i.last().content, `Позвал(а)! Карточка: https://discord.com/channels/${guild.id}/${TEXT}/${call.messageId}`);

    i = slash(petya, { game: val.id });
    await play.execute(i);
    assert.match(i.last().content, /^Valorant звали <t:\d+:R>\. Снова можно <t:\d+:R> — \[к карточке\]\(https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+\)\.$/);
    return call;
}

async function buttons(call) {
    let i = interaction(petya, { customId: `game:join:${call.id}` });
    await gamesModule.handleInteraction(i);
    assert.deepStrictEqual(i.log.map(e => e.kind), ['deferUpdate', 'editReply', 'followUp']);
    assert.strictEqual(i.log[1].payload.embeds[0].data.fields.at(-1).name, 'Откликнулись · 1');
    assert.strictEqual(i.last().content, 'Вы в деле — вы в списке откликнувшихся. Нажмите ещё раз, чтобы выйти.');

    i = interaction(petya, { customId: `game:join:${call.id}` });
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'Вы вышли из списка.');

    i = interaction(stranger, { customId: `game:close:${call.id}` });
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'Закрыть может тот, кто звал, или модератор.');

    i = interaction(vasya, { customId: `game:close:${call.id}` });
    await gamesModule.handleInteraction(i);
    assert.deepStrictEqual(i.log.map(e => e.kind), ['deferUpdate', 'editReply']);
    assert.deepStrictEqual(i.log[1].payload.components, []);

    i = interaction(petya, { customId: `game:join:${call.id}` });
    await gamesModule.handleInteraction(i);
    assert.deepStrictEqual(i.log.map(e => e.kind), ['deferUpdate', 'editReply', 'followUp'], 'closed card is refreshed');
    assert.strictEqual(i.last().content, 'Сбор уже закрыт.');
}

async function concurrentJoins() {
    const r = await GameCallService.start(guild, channel, member('200000000000000009', [VAL]), val, {}, Date.now() + 3600_000);
    const order = [];
    const slow = interaction(petya, { customId: `game:join:${r.call.id}` });
    const fast = interaction(member('200000000000000008', []), { customId: `game:join:${r.call.id}` });
    // Petya's card edit is slow to reach Discord; Masha clicks meanwhile
    slow.editReply = async payload => { await new Promise(res => setTimeout(res, 30)); order.push(payload); };
    fast.editReply = async payload => { order.push(payload); };
    await Promise.all([gamesModule.handleInteraction(slow), new Promise(res => setTimeout(res, 5)).then(() => gamesModule.handleInteraction(fast))]);
    assert.strictEqual(order.at(-1).embeds[0].data.fields.at(-1).name, 'Откликнулись · 2', 'the card that lands last shows both');
}

async function refusals() {
    guild.roles.cache.get(VAL).mentionable = false;
    guild.members.me.permissions = { has: flag => flag !== PermissionFlagsBits.MentionEveryone };
    let i = slash(vasya, { game: val.id });
    await play.execute(i);
    assert.strictEqual(i.last().content, 'Бот не может упомянуть эту роль — напишите модераторам.');
    guild.members.me.permissions = { has: () => true };

    guild.roles.cache.delete(VAL);
    i = slash(vasya, { game: val.id });
    await play.execute(i);
    assert.strictEqual(i.last().content, 'Такой игры нет — выберите из подсказок.', 'a game whose role is gone is not offered');
}

(async () => {
    assert.strictEqual(gamesModule.interactionPrefix, 'game');
    assert.ok(play.data.toJSON().options.find(o => o.name === 'игра').autocomplete);
    await picker();
    await autocomplete();
    const call = await calling();
    await buttons(call);
    await concurrentJoins();
    await refusals();
    console.log('game-interactions: ok');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
