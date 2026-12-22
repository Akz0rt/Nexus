// Standalone test (no test framework configured): run with `node test/game-calls.test.js`
// /play calls: only holders of the game role call; one call per game per cooldown (closing
// early does not reset it, Manage Roles skips it); the ping is in the content with the game
// name; «Я в деле» survives a concurrent click; overdue cards close after a restart.

const assert = require('assert');
const { ChannelType, Collection, MessageFlags, PermissionFlagsBits } = require('discord.js');

const GameService = require('../src/modules/games/GameService');
const AuditLogService = require('../src/services/AuditLogService');
AuditLogService.log = async entry => entry;
const GameCallService = require('../src/modules/games/GameCallService');
const { makeGuild, makeMember } = require('./fake-voice-guild');

const VASYA = '200000000000000001';
const PETYA = '200000000000000002';
const KOLYA = '200000000000000003';
const STRANGER = '200000000000000004';
const MANAGER = '200000000000000005';
const MANAGER_NO_ROLE = '200000000000000006';
const MOD = '200000000000000007';
const TEXT = '600000000000000001';
const VOICE = '600000000000000002';
const VAL = '500000000000000001';
// Near the real clock: toggleJoin checks the card against Date.now()
const T0 = Math.floor(Date.now() / 60_000) * 60_000;

// ---- in-memory calls with etags ----
const calls = new Map();
let version = 0;
let raceOnce = null; // (doc) => void — someone else writes between our read and our replace
GameCallService.initialize = async () => {};
// The showcase lists open calls: the call service feeds it and asks for a refresh on every change
assert.strictEqual(typeof GameService.openCallsSource, 'function', 'open calls reach the showcase');
const refreshes = [];
GameService.scheduleShowcaseRefresh = g => refreshes.push(g.id);
// Server settings (how long a call stays open) live in the game_roles container
const settingsDocs = new Map();
GameService.initialize = async () => {};
GameService.get = async (guildId, id) => (settingsDocs.has(`${guildId}/${id}`) ? { ...settingsDocs.get(`${guildId}/${id}`) } : null);
GameService.save = async doc => { settingsDocs.set(`${doc.guildId}/${doc.id}`, { ...doc }); return doc; };
GameCallService.readRaw = async (guildId, id) => {
    const saved = calls.get(id);
    return saved && saved.doc.guildId === guildId ? { doc: structuredClone(saved.doc), etag: saved.etag } : null;
};
GameCallService.writeRaw = async (doc, etag) => {
    const saved = calls.get(doc.id);
    if (raceOnce && saved) {
        const race = raceOnce;
        raceOnce = null;
        race(saved.doc);
        saved.etag = `e${++version}`;
        throw Object.assign(new Error('precondition'), { code: 412 });
    }
    if (etag ? saved?.etag !== etag : saved) throw Object.assign(new Error('race'), { code: etag ? 412 : 409 });
    calls.set(doc.id, { doc: structuredClone(doc), etag: `e${++version}` });
};
GameCallService.lastCall = async (guildId, gameId) => [...calls.values()].map(c => c.doc)
    .filter(c => c.guildId === guildId && c.gameId === gameId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] || null;
GameCallService.openDue = async (guildId, nowIso) => [...calls.values()].map(c => structuredClone(c.doc))
    .filter(c => c.guildId === guildId && c.status === 'open' && c.closesAt <= nowIso);

const guild = makeGuild();
const sent = [];
const messages = new Map();
const channel = {
    id: TEXT, name: 'поиск', type: ChannelType.GuildText, guild,
    permissionsFor: target => ({ has: flag => flag !== PermissionFlagsBits.ManageMessages || target?.id === MOD || target?.id === 'bot' }),
    send: async payload => {
        sent.push(payload);
        const message = { id: `80000000000000000${sent.length}`, payload, edits: [] };
        message.edit = async next => { message.payload = next; message.edits.push(next); };
        messages.set(message.id, message);
        return message;
    },
    messages: {
        fetch: async id => messages.get(id) || Promise.reject(Object.assign(new Error('Unknown Message'), { code: 10008 })),
        delete: async id => {
            if (!messages.has(id)) throw Object.assign(new Error('Unknown Message'), { code: 10008 });
            messages.delete(id);
        }
    }
};
guild.channels.cache.set(TEXT, channel);
guild.channels.cache.set(VOICE, { id: VOICE, name: 'Игровая-2', type: ChannelType.GuildVoice });
const VAL_ROLE = {
    id: VAL, name: '', position: 1, managed: false, editable: true, mentionable: true, color: 0xff4655,
    hexColor: '#ff4655', permissions: { has: () => false }, iconURL: () => 'https://cdn/val.png'
};
guild.roles.cache.set(VAL, VAL_ROLE);
const manageRoles = flag => flag === PermissionFlagsBits.ManageRoles;
const vasya = makeMember(guild, VASYA, { roleIds: [VAL] });
makeMember(guild, PETYA, { roleIds: [VAL] });
const stranger = makeMember(guild, STRANGER, {});
const manager = makeMember(guild, MANAGER, { roleIds: [VAL], perms: manageRoles });
const managerNoRole = makeMember(guild, MANAGER_NO_ROLE, { perms: manageRoles });
const mod = makeMember(guild, MOD, {});
const client = { guilds: { cache: new Collection([[guild.id, guild]]) } };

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
const buttons = payload => flat(payload).filter(c => c.type === 2);
const textOf = payload => flat(payload).filter(c => c.type === 10).map(c => c.content).join('\n');

const game = { id: 'g-val', guildId: guild.id, kind: 'game', roleId: VAL, name: 'Valorant', emoji: '🎯', description: '', order: 0, cooldownMinutes: 20 };

async function calling() {
    assert.strictEqual((await GameCallService.check(guild, stranger, game, T0)).code, 'no_role');
    assert.strictEqual((await GameCallService.check(guild, managerNoRole, game, T0)).code, 'no_role', 'managers still need the role');

    let r = await GameCallService.start(guild, channel, vasya, game, { comment: 'Нужно двое', voiceChannelId: VOICE }, T0);
    assert.ok(r.ok);
    assert.deepStrictEqual(refreshes, [guild.id], 'a new call → showcase refresh');
    const payload = sent.at(-1);
    assert.strictEqual(r.call.format, 'v2');
    assert.ok(payload.flags & MessageFlags.IsComponentsV2);
    assert.strictEqual(payload.content, undefined);
    // The ping line: first, outside the frame, with the game name
    assert.deepStrictEqual(plain(payload.components[0]), { type: 10, content: `<@&${VAL}> 🎯 **Valorant** — зовёт <@${VASYA}>` });
    assert.deepStrictEqual(payload.allowedMentions, { roles: [VAL] });
    const frame = plain(payload.components[1]);
    assert.strictEqual(frame.type, 17);
    assert.strictEqual(frame.accent_color, 0xff4655);
    const head = frame.components[0];
    assert.strictEqual(head.type, 9);
    assert.strictEqual(head.accessory.media.url, 'https://cdn/val.png');
    const headText = head.components.map(c => c.content).join('\n');
    assert.match(headText, /^## 🎯 Valorant\n/);
    assert.match(headText, new RegExp(`<@${VASYA}> собирает игру`));
    assert.match(headText, /\*«Нужно двое»\*/);
    assert.match(headText, new RegExp(`-# 🔊 <#${VOICE}> · закроется <t:\\d+:R>`));
    assert.match(textOf(payload), /\*\*В деле · 0\*\* — пока никого/);
    const btns = buttons(payload);
    assert.deepStrictEqual(btns.map(b => b.label), ['Я в деле', 'Зайти в голос', 'Закрыть']);
    assert.strictEqual(btns[0].custom_id, `game:join:${r.call.id}`);
    assert.strictEqual(btns[1].url, `https://discord.com/channels/${guild.id}/${VOICE}`);
    assert.strictEqual(btns[2].custom_id, `game:close:${r.call.id}`);
    assert.strictEqual(r.call.closesAt, new Date(T0 + 2 * 3600_000).toISOString(), 'open 2 hours by default');

    // Cooldown: 20 min from the call, closing early does not reset it, Manage Roles skips it
    assert.ok((await GameCallService.close(guild, r.call.id, vasya)).ok);
    const cd = await GameCallService.check(guild, vasya, game, T0 + 12 * 60_000);
    assert.deepStrictEqual([cd.code, cd.availableAt, cd.lastCall.id], ['cooldown', new Date(T0 + 20 * 60_000).toISOString(), r.call.id]);
    assert.strictEqual((await GameCallService.start(guild, channel, vasya, game, {}, T0 + 60_000)).code, 'cooldown');
    assert.ok((await GameCallService.check(guild, manager, game, T0 + 60_000)).ok);
    assert.ok((await GameCallService.check(guild, vasya, game, T0 + 20 * 60_000)).ok);

    // No voice → no link button
    r = await GameCallService.start(guild, channel, vasya, game, {}, T0 + 21 * 60_000);
    assert.deepStrictEqual(buttons(sent.at(-1)).map(b => b.label), ['Я в деле', 'Закрыть']);
    assert.doesNotMatch(textOf(sent.at(-1)), /🔊/);
    return r.call;
}

async function responders(call) {
    // Kolya answers at the same moment as Petya: both stay in the list
    raceOnce = doc => doc.responders.push(KOLYA);
    let res = await GameCallService.toggleJoin(guild.id, call.id, PETYA);
    assert.ok(res.ok && res.joined);
    assert.deepStrictEqual([...calls.get(call.id).doc.responders].sort(), [KOLYA, PETYA].sort());
    res = await GameCallService.toggleJoin(guild.id, call.id, PETYA);
    assert.strictEqual(res.joined, false);
    assert.deepStrictEqual(calls.get(call.id).doc.responders, [KOLYA]);
    assert.strictEqual((await GameCallService.toggleJoin(guild.id, 'nope', PETYA)).code, 'call_not_found');

    // The card shows them; edits never ping
    const view = GameCallService.buildCard(guild, res.call);
    assert.deepStrictEqual(view.allowedMentions, { parse: [] });
    assert.match(textOf(view), new RegExp(`\\*\\*В деле · 1\\*\\* <@${KOLYA}>`));
}

async function closing(call) {
    assert.strictEqual((await GameCallService.close(guild, call.id, stranger)).code, 'forbidden');
    // Moderator (Manage Messages in the channel) may close
    const before = refreshes.length;
    const res = await GameCallService.close(guild, call.id, mod);
    assert.ok(res.ok);
    assert.strictEqual(refreshes.length, before + 1, 'closing → showcase refresh');
    assert.ok(!messages.has(call.messageId), 'a closed card is deleted at once');
    assert.strictEqual((await GameCallService.toggleJoin(guild.id, call.id, PETYA)).code, 'call_closed');
}

async function afterRestart() {
    const r = await GameCallService.start(guild, channel, manager, game, {}, T0 + 60 * 60_000);
    assert.strictEqual(await GameCallService.closeDue(client, T0 + 60 * 60_000 + 60_000), 0, 'not due yet');
    // A click after 2 h but before the tick is refused
    assert.strictEqual((await GameCallService.toggleJoin(guild.id, r.call.id, PETYA, T0 + 4 * 3600_000)).code, 'call_closed');
    const beforeTick = refreshes.length;
    assert.strictEqual(await GameCallService.closeDue(client, T0 + 4 * 3600_000), 1);
    assert.strictEqual(refreshes.length, beforeTick + 1, 'auto-close → showcase refresh');
    assert.strictEqual(calls.get(r.call.id).doc.status, 'closed');
    assert.ok(!messages.has(r.call.messageId), 'deleted when its time is over');
    // The card message was deleted by hand: still closed, no throw
    const r2 = await GameCallService.start(guild, channel, manager, game, {}, T0 + 5 * 3600_000);
    messages.delete(r2.call.messageId);
    assert.strictEqual(await GameCallService.closeDue(client, T0 + 8 * 3600_000), 1);
}

async function legacyCards() {
    // A card sent before look v2 (no format) keeps its old look on every edit
    const id = 'legacy-1';
    const message = await channel.send({ content: 'old' });
    calls.set(id, { doc: {
        id, guildId: guild.id, kind: 'call', gameId: game.id, gameName: 'Valorant', gameEmoji: '🎯', roleId: VAL, channelId: TEXT,
        messageId: message.id, callerId: VASYA, comment: '', voiceChannelId: null, responders: [], status: 'open',
        createdAt: new Date(T0 - 10 * 3600_000).toISOString(), closesAt: new Date(T0 - 8 * 3600_000).toISOString()
    }, etag: 'legacy' });
    const joined = await GameCallService.toggleJoin(guild.id, id, PETYA, T0 - 9 * 3600_000);
    const legacy = GameCallService.buildCard(guild, joined.call);
    assert.ok(legacy.embeds?.length, 'old format: embed');
    assert.ok(!(legacy.flags & MessageFlags.IsComponentsV2));
    await GameCallService.closeDue(client, T0 + 13 * 3600_000);
    assert.ok(!messages.has(message.id), 'old cards are deleted too');
}

async function lifetime() {
    // refusals() broke the role and the channel on purpose: put them back
    guild.roles.cache.set(VAL, VAL_ROLE);
    channel.permissionsFor = () => ({ has: () => true });
    // How long a call stays open is a server setting: 30 min – 12 h, whole minutes
    assert.deepStrictEqual(await GameService.getSettings(guild.id), { callOpenMinutes: 120 });
    for (const bad of [29, 721, 45.5, 'x', null]) {
        assert.strictEqual((await GameService.saveSettings(guild, { callOpenMinutes: bad }, manager, 'panel')).code, 'invalid_call_open', String(bad));
    }
    assert.strictEqual((await GameService.saveSettings(guild, { callOpenMinutes: 45 }, { id: STRANGER }, 'panel')).code, 'forbidden');
    const saved = await GameService.saveSettings(guild, { callOpenMinutes: 45 }, manager, 'panel');
    assert.deepStrictEqual(saved, { ok: true, settings: { callOpenMinutes: 45 } });
    assert.deepStrictEqual(await GameService.getSettings('other-guild'), { callOpenMinutes: 120 }, 'per server');
    const r = await GameCallService.start(guild, channel, manager, game, {}, T0 + 30 * 3600_000);
    assert.strictEqual(r.call.closesAt, new Date(T0 + 30 * 3600_000 + 45 * 60_000).toISOString());
    assert.match(textOf(sent.at(-1)), /закроется <t:\d+:R>/);
    assert.strictEqual(await GameCallService.closeDue(client, T0 + 30 * 3600_000 + 46 * 60_000), 1);
    assert.ok(!messages.has(r.call.messageId));
    await GameService.saveSettings(guild, { callOpenMinutes: 120 }, manager, 'panel');
}

async function refusals() {
    VAL_ROLE.mentionable = false;
    guild.members.me.permissions = { has: flag => flag !== PermissionFlagsBits.MentionEveryone };
    assert.strictEqual((await GameCallService.check(guild, vasya, game, T0 + 9 * 3600_000)).code, 'ping_blocked');
    guild.members.me.permissions = { has: () => true };
    VAL_ROLE.mentionable = true;
    const before = sent.length;
    // Threads have their own send rules: /play is for ordinary channels only
    const thread = { ...channel, isThread: () => true };
    assert.strictEqual((await GameCallService.start(guild, thread, vasya, game, {}, T0 + 9 * 3600_000)).code, 'thread_not_supported');
    assert.strictEqual(sent.length, before);
    // A member may not make the bot post where they cannot write themselves
    channel.permissionsFor = target => ({ has: flag => target?.id === 'bot' || flag !== PermissionFlagsBits.SendMessages });
    assert.strictEqual((await GameCallService.start(guild, channel, vasya, game, {}, T0 + 9 * 3600_000)).code, 'member_cannot_channel');
    assert.strictEqual(sent.length, before);
    channel.permissionsFor = target => ({ has: flag => target?.id !== 'bot' || flag !== PermissionFlagsBits.SendMessages });
    assert.strictEqual((await GameCallService.start(guild, channel, vasya, game, {}, T0 + 9 * 3600_000)).code, 'bot_cannot_channel');
    assert.strictEqual(sent.length, before);
    guild.roles.cache.delete(VAL);
    assert.strictEqual((await GameCallService.check(guild, vasya, game, T0 + 9 * 3600_000)).code, 'role_gone');
}

(async () => {
    const call = await calling();
    await responders(call);
    await closing(call);
    await afterRestart();
    await legacyCards();
    await refusals();
    assert.ok(GameService, 'loads with the catalog');
    await lifetime();
    console.log('game-calls: ok');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
