// Standalone test (no test framework configured): run with `node test/game-interactions.test.js`
// Discord side of game roles: «Выбрать игры» opens the picker, a select changes only its own
// games, «Я в деле» / «Закрыть» update the card, /play suggests games and explains refusals.

const assert = require('assert');
const { ChannelType, Collection, MessageFlags, PermissionFlagsBits } = require('discord.js');
const card = require('../src/modules/games/card');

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
const refreshes = [];
GameService.scheduleShowcaseRefresh = g => refreshes.push(g.id);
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
    messages: {
        fetch: async id => messages.get(id) || Promise.reject(new Error('Unknown Message')),
        delete: async id => { messages.delete(id); }
    }
};
guild.channels.cache.set(TEXT, channel);
guild.channels.cache.set(VOICE, { id: VOICE, name: 'Игровая-2', type: ChannelType.GuildVoice, members: new Collection() });
for (const id of [VAL, CS]) {
    guild.roles.cache.set(id, { id, name: '', position: 1, managed: false, editable: true, mentionable: true, color: 0, permissions: { has: () => false }, iconURL: ({ size } = {}) => `https://cdn/${id}.png?${size}` });
}
function member(id, roleIds) {
    const m = makeMember(guild, id, { roleIds });
    m.guild = guild;
    m.roles.cache = new Collection(roleIds.map(rid => [rid, guild.roles.cache.get(rid)]));
    m.roles.set = async ids => { m.roles.cache = new Collection(ids.map(rid => [rid, guild.roles.cache.get(rid) || { id: rid }])); };
    m.roles.add = async rid => { m.writes = (m.writes || []).concat(`+${rid}`); m.roles.cache.set(rid, guild.roles.cache.get(rid) || { id: rid }); };
    m.roles.remove = async rid => { m.writes = (m.writes || []).concat(`-${rid}`); m.roles.cache.delete(rid); };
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
        isButton: () => !extra.values && !extra.fields,
        isModalSubmit: () => Boolean(extra.fields),
        showModal: record('showModal'),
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

const plain = c => (typeof c?.toJSON === 'function' ? c.toJSON() : c);
function walk(node, out = []) {
    node = plain(node);
    if (!node || typeof node !== 'object') return out;
    if (node.type) out.push(node);
    for (const child of node.components || []) walk(child, out);
    if (node.accessory) walk(node.accessory, out);
    return out;
}
const flat = payload => (payload.components || []).flatMap(c => walk(c));
const sections = payload => flat(payload).filter(c => c.type === 9);
const buttonsIn = payload => flat(payload).filter(c => c.type === 2);
const cardText = payload => flat(payload).filter(c => c.type === 10).map(c => c.content).join('\n');
const toggles = payload => buttonsIn(payload).filter(b => String(b.custom_id).startsWith('game:toggle:'));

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
    assert.ok(i.log[0].payload.flags & MessageFlags.Ephemeral, 'ephemeral');
    assert.ok(i.last().flags & MessageFlags.IsComponentsV2, 'card picker');
    // A grid of game buttons: icon (as emoji), name; green with ✓ = the member's game
    assert.deepStrictEqual(toggles(i.last()).map(b => [b.custom_id, b.label, b.style, b.emoji?.name]), [
        [`game:toggle:${val.id}:0`, '✓ Valorant', 3, '🎯'], [`game:toggle:${cs.id}:0`, 'Counter-Strike 2', 2, undefined]
    ]);
    assert.match(flat(i.last()).find(c => c.type === 10).content, /Нажмите на игру — роль выдаётся или снимается сразу · ваших игр: 1/);
    assert.deepStrictEqual(sections(i.last()), [], 'no cards');
    assert.ok(!buttonsIn(i.last()).some(b => String(b.custom_id).startsWith('game:page')), 'one page → no navigation');

    // A toggle gives or takes that one role at once and re-renders the page — one role
    // at a time, never rewriting the whole list (a quick second click has a stale snapshot)
    const setBefore = vasya.roles.set;
    vasya.roles.set = async () => { throw new Error('a toggle must not rewrite the role list'); };
    i = interaction(vasya, { customId: `game:toggle:${cs.id}:0` });
    await gamesModule.handleInteraction(i);
    assert.deepStrictEqual(i.log.map(e => e.kind), ['deferUpdate', 'editReply']);
    assert.ok(vasya.roles.cache.has(CS) && vasya.roles.cache.has(VAL));
    assert.strictEqual(toggles(i.last())[1].label, '✓ Counter-Strike 2');
    i = interaction(vasya, { customId: `game:toggle:${cs.id}:0` });
    await gamesModule.handleInteraction(i);
    assert.ok(!vasya.roles.cache.has(CS));
    assert.strictEqual(toggles(i.last())[1].label, 'Counter-Strike 2');
    assert.deepStrictEqual(vasya.writes.slice(-2), [`+${CS}`, `-${CS}`]);
    vasya.roles.set = setBefore;

    // Clicks on two games faster than the member snapshot updates: both roles stay
    const stale = { ...vasya, roles: { ...vasya.roles, cache: new Collection(vasya.roles.cache) } };
    await gamesModule.handleInteraction(interaction(vasya, { customId: `game:toggle:${cs.id}:0` }));
    stale.roles.add = vasya.roles.add;
    stale.roles.remove = vasya.roles.remove;
    i = interaction(stale, { customId: `game:toggle:${val.id}:0` }); // snapshot without CS, already holds VAL
    await gamesModule.handleInteraction(i);
    assert.ok(vasya.roles.cache.has(CS), 'the first click is not undone');
    await gamesModule.handleInteraction(interaction(vasya, { customId: `game:toggle:${cs.id}:0` }));
    await gamesModule.handleInteraction(interaction(vasya, { customId: `game:toggle:${val.id}:0` }));

    // A game deleted meanwhile
    i = interaction(vasya, { customId: 'game:toggle:nope:0' });
    await gamesModule.handleInteraction(i);
    assert.deepStrictEqual(i.log.map(e => e.kind), ['deferUpdate', 'editReply', 'followUp']);
    assert.strictEqual(i.last().content, 'Этой игры больше нет.');

    // The bot lost the right to give the role
    const add = vasya.roles.add;
    vasya.roles.add = async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); };
    i = interaction(vasya, { customId: `game:toggle:${cs.id}:0` });
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'Бот не может выдавать эту роль — напишите модераторам.');
    vasya.roles.add = add;

    // Discord refuses the new format on the deferred reply → the picker comes as a follow-up
    i = interaction(vasya, { customId: 'game:pick' });
    i.editReply = async payload => { if (payload.flags & MessageFlags.IsComponentsV2) throw Object.assign(new Error('Invalid Form Body'), { code: 50035 }); };
    i.deleteReply = async () => { i.log.push({ kind: 'deleteReply' }); };
    await gamesModule.handleInteraction(i);
    const follow = i.log.find(e => e.kind === 'followUp');
    assert.ok(follow && follow.payload.flags & MessageFlags.IsComponentsV2 && follow.payload.flags & MessageFlags.Ephemeral, 'picker sent as an ephemeral follow-up');
    assert.ok(i.log.some(e => e.kind === 'deleteReply'), 'the empty deferred reply is removed');

    // Page out of range (catalog shrank) → last page
    i = interaction(vasya, { customId: 'game:page:5:n' });
    await gamesModule.handleInteraction(i);
    assert.deepStrictEqual(i.log.map(e => e.kind), ['deferUpdate', 'editReply']);
    assert.strictEqual(toggles(i.last()).length, 2);

    // 🔍 Найти → a form (answered by the form itself, no defer) → results in place
    i = interaction(vasya, { customId: 'game:search' });
    await gamesModule.handleInteraction(i);
    assert.deepStrictEqual(i.log.map(e => e.kind), ['showModal']);
    const form = plain(i.last());
    assert.strictEqual(form.custom_id, 'game:find');
    const input = walk(form).find(c => c.type === 4);
    assert.deepStrictEqual([input.custom_id, input.max_length], ['q', 40]);
    i = interaction(vasya, { customId: 'game:find', fields: { getTextInputValue: id => (id === 'q' ? 'cs' : '') } });
    await gamesModule.handleInteraction(i);
    assert.deepStrictEqual(i.log.map(e => e.kind), ['deferUpdate', 'editReply']);
    assert.deepStrictEqual(toggles(i.last()).map(b => b.label), ['Counter-Strike 2']);
    // A toggle from the results keeps the results
    i = interaction(vasya, { customId: `game:toggle:${cs.id}:0:cs` });
    await gamesModule.handleInteraction(i);
    assert.ok(vasya.roles.cache.has(CS));
    assert.deepStrictEqual(toggles(i.last()).length, 1);
    await gamesModule.handleInteraction(interaction(vasya, { customId: `game:toggle:${cs.id}:0:cs` }));
    // Сбросить → the whole list
    i = interaction(vasya, { customId: 'game:page:0:r' });
    await gamesModule.handleInteraction(i);
    assert.strictEqual(toggles(i.last()).length, 2);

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

async function pages() {
    const many = [];
    for (let i = 0; i < 15; i++) {
        const roleId = `53000000000000${String(i).padStart(4, '0')}`;
        guild.roles.cache.set(roleId, { ...guild.roles.cache.get(VAL), id: roleId, iconURL: i === 7 ? () => null : guild.roles.cache.get(VAL).iconURL });
        many.push({ id: `p${i}`, guildId: guild.id, kind: 'game', roleId, name: `Игра ${i}`, emoji: '', description: i === 0 ? 'Описание' : '', order: i });
    }
    const emojiOf = game => (game.id === 'p7' ? null : { id: `9${game.id.slice(1).padStart(17, '0')}`, name: `g_${game.id}` });
    const first = card.buildPickerPage(many, vasya, 0, { emojiOf });
    assert.deepStrictEqual([first.page, first.pages], [0, 2]);
    assert.strictEqual(card.PICKER_PAGE_SIZE, 12);
    // 4 rows of 3 inside the frame
    const frame = plain(first.payload.components[0]);
    assert.deepStrictEqual(frame.components.filter(c => c.type === 1).map(row => row.components.length), [3, 3, 3, 3]);
    assert.deepStrictEqual(toggles(first.payload)[0].emoji, { id: '900000000000000000', name: 'g_p0' });
    assert.strictEqual(toggles(first.payload)[7].emoji, undefined, 'no icon → no picture, still a button');
    const nav = buttonsIn(first.payload).filter(b => String(b.custom_id).startsWith('game:page'));
    assert.deepStrictEqual(nav.map(b => [b.label, Boolean(b.disabled)]), [['← Назад', true], ['1 / 2', true], ['Далее →', false]]);
    const last = card.buildPickerPage(many, vasya, 9, { emojiOf });
    assert.deepStrictEqual([last.page, toggles(last.payload).length], [1, 3]);
    assert.deepStrictEqual(plain(last.payload.components[0]).components.filter(c => c.type === 1).map(row => row.components.length), [3]);
    assert.deepStrictEqual(buttonsIn(last.payload).filter(b => String(b.custom_id).startsWith('game:page')).map(b => Boolean(b.disabled)), [false, true, true]);
    for (const p of [0, 1]) assert.ok(card.countComponents(card.buildPickerPage(many, vasya, p, { emojiOf }).payload) <= 40);

    // Search: the button opens a form; the answer narrows the cards, the query rides on every button
    for (const p of [0, 1]) assert.ok(buttonsIn(card.buildPickerPage(many, vasya, p).payload).some(b => b.custom_id === 'game:search' && b.label === '🔍 Найти'));
    const found = card.buildPickerPage(many, vasya, 0, { query: 'игра 1' });
    assert.deepStrictEqual(toggles(found.payload).map(b => b.custom_id), ['p1', 'p10', 'p11', 'p12', 'p13', 'p14'].map(id => `game:toggle:${id}:0:игра 1`));
    assert.match(flat(found.payload).find(c => c.type === 10).content, /Поиск: «игра 1» · найдено 6/);
    assert.deepStrictEqual(buttonsIn(found.payload).filter(b => !String(b.custom_id).startsWith('game:toggle')).map(b => [b.custom_id, b.label]),
        [['game:search', '🔍 Найти'], ['game:page:0:r', 'Сбросить']], 'one page of results: no arrows, a reset');
    const odd = card.buildPickerPage(many, vasya, 0, { query: '**a:b**' });
    assert.match(flat(odd.payload).find(c => c.type === 10).content, /Поиск: «a b»/, 'no markdown, no colons in the query');
    const none = card.buildPickerPage(many, vasya, 3, { query: 'zzz' });
    assert.deepStrictEqual([toggles(none.payload).length, none.page, none.pages], [0, 0, 1]);
    assert.match(flat(none.payload).filter(c => c.type === 10).map(c => c.content).join('\n'), /Ничего не нашлось/);
    assert.ok(buttonsIn(none.payload).some(b => b.custom_id === 'game:suggest' && b.label === 'Предложить игру'), 'nothing found → suggest it');
    assert.ok(!buttonsIn(found.payload).some(b => b.custom_id === 'game:suggest'));
    const longQuery = card.buildPickerPage(many, vasya, 0, { query: 'и'.repeat(80) });
    assert.ok(buttonsIn(longQuery.payload).every(b => !b.custom_id || b.custom_id.length <= 100));
    for (const g of many) guild.roles.cache.delete(g.roleId);
}

async function suggesting() {
    const SuggestionService = require('../src/modules/games/SuggestionService');
    SuggestionService.listAll = async guildId => [...docs.values()].filter(d => d.guildId === guildId && d.kind === 'suggestion');

    let i = interaction(vasya, { customId: 'game:suggest' });
    await gamesModule.handleInteraction(i);
    assert.deepStrictEqual(i.log.map(e => e.kind), ['showModal']);
    const form = plain(i.last());
    assert.strictEqual(form.custom_id, 'game:suggested');
    assert.deepStrictEqual(walk(form).filter(c => c.type === 4).map(c => [c.custom_id, c.max_length, Boolean(c.required)]), [['name', 50, true], ['comment', 150, false]]);

    const submit = (who, name, comment = '') => interaction(who, { customId: 'game:suggested', fields: { getTextInputValue: id => (id === 'name' ? name : comment) } });
    i = submit(vasya, 'Deadlock', 'От Valve');
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.log[0].kind, 'deferReply');
    assert.ok(i.log[0].payload.flags & MessageFlags.Ephemeral);
    assert.strictEqual(i.last().content, 'Спасибо! Модераторы посмотрят предложение «Deadlock». Когда решат, бот напишет вам в личные сообщения.');
    i = submit(petya, 'deadlock');
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'Эту игру уже предложили — ваш голос учтён (предложили 2 человека).');
    i = submit(petya, 'Dead Lock');
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'Вы уже предлагали эту игру — она ждёт решения модераторов.');
    i = submit(vasya, 'valorant');
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'Такая игра уже есть — «Valorant». Найдите её в «Выбрать игры».');
    i = submit(vasya, 'https://spam');
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'Напишите название игры — до 50 символов, без ссылок и упоминаний.');
    await GameService.save({ id: 's-dota', guildId: guild.id, kind: 'suggestion', key: 'dota2', name: 'Dota 2', voters: ['x'], status: 'rejected', reason: 'Не подходит' });
    i = submit(vasya, 'Dota 2');
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'Эту игру уже предлагали, и модераторы её не добавили. Причина: Не подходит');
    await gamesModule.handleInteraction(submit(vasya, 'Rust'));
    await gamesModule.handleInteraction(submit(vasya, 'Apex'));
    i = submit(vasya, 'Tarkov');
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'У вас уже 3 предложения на рассмотрении — дождитесь решения модераторов.');
    for (const [key, doc] of docs) if (doc.kind === 'suggestion') docs.delete(key);
}

async function autocomplete() {
    const i = slash(vasya, { focused: 'va' });
    await play.autocomplete(i);
    assert.deepStrictEqual(i.last(), [{ name: '🎯 Valorant', value: val.id }]);
    const all = slash(vasya, { focused: '' });
    await play.autocomplete(all);
    assert.deepStrictEqual(all.last().map(o => o.name), ['🎯 Valorant', 'Counter-Strike 2']);
    const short = slash(vasya, { focused: 'CS2' });
    await play.autocomplete(short);
    assert.deepStrictEqual(short.last().map(o => o.value), [cs.id], 'first letters and the number');
    // A typed name the member did not pick from the suggestions
    const games = [val, cs, { ...cs, id: 'g-cs1', name: 'Counter-Strike 1.6' }];
    assert.strictEqual(play.findGame(games, val.id), val);
    assert.strictEqual(play.findGame(games, 'valorant'), val);
    assert.strictEqual(play.findGame(games, 'вал'), null, 'no alias, no match');
    assert.strictEqual(play.findGame([{ ...val, aliases: ['валик'] }], 'валик').id, val.id, 'one match is taken');
    assert.strictEqual(play.findGame(games, 'counter-strike 2').id, cs.id, 'the exact name wins over a near one');
    assert.strictEqual(play.findGame(games, 'counter'), null, 'two matches → ask to pick');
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
    assert.match(cardText(i.log[1].payload), /\*\*В деле · 1\*\*/);
    assert.strictEqual(i.last().content, 'Вы в деле — вы в списке откликнувшихся. Нажмите ещё раз, чтобы выйти.');
    assert.ok(refreshes.length > 0 && refreshes.at(-1) === guild.id, 'a responder → showcase refresh');

    i = interaction(petya, { customId: `game:join:${call.id}` });
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'Вы вышли из списка.');

    i = interaction(stranger, { customId: `game:close:${call.id}` });
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'Закрыть может тот, кто звал, или модератор.');

    i = interaction(vasya, { customId: `game:close:${call.id}` });
    await gamesModule.handleInteraction(i);
    assert.deepStrictEqual(i.log.map(e => e.kind), ['deferUpdate'], 'the card is deleted, nothing to redraw');
    assert.ok(!messages.has(call.messageId), 'closed → card deleted');

    // A click on a card being deleted at that moment
    i = interaction(petya, { customId: `game:join:${call.id}` });
    await gamesModule.handleInteraction(i);
    assert.strictEqual(i.last().content, 'Сбор уже закрыт.');

    // Cooldown after the card is gone: no link to a deleted message
    i = slash(vasya, { game: val.id });
    await play.execute(i);
    assert.match(i.last().content, /^Valorant звали <t:\d+:R>\. Снова можно <t:\d+:R>\.$/);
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
    assert.match(cardText(order.at(-1)), /\*\*В деле · 2\*\*/, 'the card that lands last shows both');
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

// Called from inside a private room: the public card must not point outsiders at it
async function fromPrivateRoom() {
    const RoomService = require('../src/modules/rooms/RoomService');
    const ROOM = '600000000000000009';
    guild.channels.cache.set(ROOM, { id: ROOM, name: '🔒 Рейд', type: ChannelType.GuildVoice, members: new Collection() });
    const original = RoomService.isPrivateRoom;
    RoomService.isPrivateRoom = (guildId, channelId) => channelId === ROOM;
    try {
        const kolya = member('200000000000000008', [CS]);
        kolya.voice.channelId = ROOM;
        const i = slash(kolya, { game: 'g-cs' });
        await play.execute(i);
        const call = [...calls.values()].at(-1).doc;
        assert.strictEqual(call.gameId, 'g-cs');
        assert.strictEqual(call.voiceChannelId, null, 'no link to a private room');
    } finally {
        RoomService.isPrivateRoom = original;
    }
}

(async () => {
    assert.strictEqual(gamesModule.interactionPrefix, 'game');
    assert.ok(play.data.toJSON().options.find(o => o.name === 'игра').autocomplete);
    await picker();
    await pages();
    await suggesting();
    await autocomplete();
    const call = await calling();
    await buttons(call);
    await concurrentJoins();
    await refusals();
    await fromPrivateRoom();
    console.log('game-interactions: ok');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
