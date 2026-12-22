// Standalone test (no test framework configured): run with `node test/economy.test.js`
// Levels and coins: the curve (old bot's up to 50, then prestige), credits with
// level-ups and rewards, concurrent writes, hand adjustments, who earns in voice,
// the message cooldown and the level-up announcement with level roles.

const assert = require('assert');
const { ChannelType, Collection } = require('discord.js');

const AuditLogService = require('../src/services/AuditLogService');
const GuildSettingsService = require('../src/services/GuildSettingsService');
const VoiceActivityService = require('../src/services/VoiceActivityService');
const EconomyService = require('../src/modules/economy/EconomyService');
const economy = require('../src/modules/economy');
const curve = require('../src/modules/economy/curve');
const { sanitizeSettings } = require('../src/web/v2/routes/economy');
const { makeGuild, makeMember } = require('./fake-voice-guild');

const G = '900000000000000001';
const A = '200000000000000001';
const B = '200000000000000002';
const C = '200000000000000003';

// ---- in-memory store with etags ----
const docs = new Map();
const txs = [];
let version = 0;
let raceOnce = null; // userId whose next write loses a race once
EconomyService.initialize = async () => {};
EconomyService.readRaw = async (guildId, userId) => {
    const saved = docs.get(`${guildId}:${userId}`);
    return saved ? { doc: { ...saved.doc }, etag: saved.etag } : null;
};
EconomyService.writeRaw = async (doc, etag) => {
    const key = `${doc.guildId}:${doc.id}`;
    const saved = docs.get(key);
    if (raceOnce === doc.id) {
        raceOnce = null;
        // Someone else credited 7 coins in between
        docs.set(key, { doc: { ...(saved?.doc || EconomyService.blankAccount(doc.guildId, doc.id)), money: (saved?.doc.money || 0) + 7 }, etag: `e${++version}` });
        throw Object.assign(new Error('precondition'), { code: saved ? 412 : 409 });
    }
    if (etag ? saved?.etag !== etag : saved) throw Object.assign(new Error('race'), { code: etag ? 412 : 409 });
    docs.set(key, { doc: { ...doc }, etag: `e${++version}` });
};
EconomyService.addTransactions = async entries => { txs.push(...entries); };
EconomyService.upsertRaw = async doc => { docs.set(`${doc.guildId}:${doc.id}`, { doc: { ...doc }, etag: `e${++version}` }); };
EconomyService.removeRaw = async (guildId, id) => { docs.delete(`${guildId}:${id}`); };
EconomyService.rekeyTransactions = async (guildId, fromId, toId) => {
    const moved = txs.filter(t => t.guildId === guildId && t.userId === fromId);
    for (const t of moved) t.userId = toId;
    return moved.length;
};
const audit = [];
AuditLogService.log = async entry => { audit.push(entry); return entry; };

function curveV2() {
    assert.strictEqual(curve.levelCost(1), 10000);
    assert.strictEqual(curve.levelCost(49), 490000);
    assert.strictEqual(curve.levelCost(50), curve.PRESTIGE_EXP, 'at the top level the next step is a prestige');
    assert.strictEqual(curve.expToReach(2), 10000);
    assert.strictEqual(curve.expToReach(6), 150000);
    assert.strictEqual(curve.expToReach(50), 12250000);
    assert.strictEqual(curve.levelReward(2), 100);
    assert.strictEqual(curve.levelReward(26), 2500);
    assert.deepStrictEqual(curve.fromTotal(2971), { level: 1, exp: 2971, prestige: 0 });
    // The old-curve veteran of level 84: 50 ★10 under the new curve
    const total = 2500 * 84 * 83 + 308842;
    assert.deepStrictEqual(curve.fromTotal(total), { level: 50, exp: (total - 12250000) % 500000, prestige: 10 });
    const step = curve.addExp({ level: 49, exp: 489990, prestige: 0 }, 500020);
    assert.deepStrictEqual([step.level, step.prestige, step.exp, step.reached, step.prestiges], [50, 1, 10, [50], 1]);
    assert.strictEqual(step.rewards, 4900 + curve.PRESTIGE_REWARD);
}

async function credits() {
    const member = { id: A, displayName: 'Аня', user: { username: 'anya' } };
    let result = await EconomyService.credit(G, member, { exp: 9990, money: 1, voiceSeconds: 60 });
    assert.deepStrictEqual([result.account.level, result.reached], [1, []]);
    result = await EconomyService.credit(G, member, { exp: 60, money: 1, voiceSeconds: 60 });
    assert.deepStrictEqual([result.account.level, result.account.exp, result.reached], [2, 50, [2]]);
    assert.strictEqual(result.account.money, 1 + 1 + 100, 'level 2 pays 100 in the same write');
    assert.strictEqual(result.account.displayName, 'Аня');
    assert.strictEqual(result.account.totalExp, 10050);
    assert.deepStrictEqual(txs.map(t => [t.amount, t.balance, t.kind]), [[100, 102, 'level']]);

    // A big gain crosses several levels: each reward is journaled with its own balance
    result = await EconomyService.credit(G, member, { exp: 50000 });
    assert.deepStrictEqual(result.reached, [3, 4]);
    assert.deepStrictEqual(txs.slice(-2).map(t => [t.amount, t.balance]), [[200, 302], [300, 602]]);

    // A concurrent write in between is not lost
    raceOnce = A;
    result = await EconomyService.credit(G, member, { exp: 0, money: 5 });
    assert.strictEqual(result.account.money, 602 + 7 + 5);
}

async function voiceCoinEveryOtherMinute() {
    const member = { id: '200000000000000055', displayName: 'Вика', user: { username: 'vika' } };
    docs.set(`${G}:${member.id}`, { doc: { ...EconomyService.blankAccount(G, member.id), voiceSeconds: 90 }, etag: `e${++version}` });
    const coins = [];
    for (let i = 0; i < 4; i++) {
        const result = await EconomyService.credit(G, member, { exp: 60, voiceSeconds: 60, coinEvery: 2 });
        coins.push(result.account.money);
    }
    assert.deepStrictEqual(coins, [1, 1, 2, 2], 'a coin on every 2nd counted minute (minutes 2 and 4), odd seconds included');
}

async function adjustments() {
    const guild = makeGuild();
    makeMember(guild, B, {});
    const mod = { id: '100000000000000001', tag: 'mod' };
    assert.strictEqual((await EconomyService.adjust(guild, B, 0, 'x', mod)).code, 'invalid_amount');
    assert.strictEqual((await EconomyService.adjust(guild, B, 50, '  ', mod)).code, 'invalid_reason');
    assert.strictEqual((await EconomyService.adjust(guild, B, -1, 'штраф', mod)).code, 'insufficient_funds', 'never below zero');
    let result = await EconomyService.adjust(guild, B, 500, 'Победа в ивенте', mod);
    assert.strictEqual(result.account.money, 500);
    result = await EconomyService.adjust(guild, B, -200, 'Штраф', mod);
    assert.strictEqual(result.account.money, 300);
    assert.deepStrictEqual(txs.slice(-2).map(t => [t.amount, t.balance, t.actorId]), [[500, 500, mod.id], [-200, 300, mod.id]]);
    assert.deepStrictEqual(audit.slice(-2).map(e => e.action), ['economy.given', 'economy.taken']);
    const stranger = '300000000000000009';
    guild.members.fetch = async () => null;
    assert.strictEqual((await EconomyService.adjust(guild, stranger, 5, 'x', mod)).code, 'member_not_found');
}

async function voiceStats() {
    // The counted minutes go to the stats even with the economy off, and only those
    const guild = makeGuild();
    guild.channels.cache.set('v', { id: 'v', type: ChannelType.GuildVoice, members: new Collection([
        ['1', { id: '1', user: { bot: false }, voice: {} }],
        ['2', { id: '2', user: { bot: false }, voice: { selfDeaf: true } }]
    ]) });
    const recorded = [];
    VoiceActivityService.addCountedTime = async (guildId, members) => { recorded.push(...members.map(m => m.id)); };
    GuildSettingsService.get = async () => ({ economy: { enabled: false, levelRoles: [] } });
    const before = docs.size;
    await economy.voiceTick({ guilds: { cache: new Map([[guild.id, guild]]) } });
    assert.deepStrictEqual(recorded, ['1']);
    assert.strictEqual(docs.size, before, 'economy off: no exp or coins');
}

function voiceRules() {
    const guild = makeGuild();
    guild.afkChannelId = 'afk';
    const channel = (id, members) => {
        guild.channels.cache.set(id, { id, type: ChannelType.GuildVoice, members: new Collection(members.map(m => [m.id, m])) });
    };
    const person = (id, voice = {}, bot = false) => ({ id, user: { bot }, voice });
    channel('duo', [person('1'), person('2')]);
    channel('alone', [person('3'), person('bot', {}, true)]);
    channel('afk', [person('4'), person('5')]);
    channel('deaf', [person('6'), person('7', { selfDeaf: true })]);
    channel('trio', [person('8'), person('9'), person('10', { serverDeaf: true })]);
    guild.channels.cache.set('text', { id: 'text', type: ChannelType.GuildText, members: new Collection() });
    assert.deepStrictEqual(economy.earningVoiceMembers(guild).map(m => m.id).sort(), ['1', '2', '3', '6', '8', '9'], 'alone counts too; AFK channel, deafened and bots do not');
}

// In a private room you earn only in company: two or more who earn themselves
function privateRoomRules() {
    const RoomService = require('../src/modules/rooms/RoomService');
    const original = RoomService.isPrivateRoom;
    RoomService.isPrivateRoom = (guildId, channelId) => channelId.startsWith('room-');
    try {
        const guild = makeGuild();
        const channel = (id, members) => {
            guild.channels.cache.set(id, { id, type: ChannelType.GuildVoice, members: new Collection(members.map(m => [m.id, m])) });
        };
        const person = (id, voice = {}, bot = false) => ({ id, user: { bot }, voice });
        channel('room-solo', [person('1'), person('bot', {}, true)]);
        channel('room-deaf', [person('2'), person('3', { selfDeaf: true })]);
        channel('room-duo', [person('4'), person('5')]);
        channel('plain', [person('6')]);
        assert.deepStrictEqual(economy.earningVoiceMembers(guild).map(m => m.id).sort(), ['4', '5', '6'],
            'alone (or with a deafened second) in a private room earns nothing; alone in an ordinary channel still does');
    } finally {
        RoomService.isPrivateRoom = original;
    }
}

async function messagesAndLevelUps() {
    const guild = makeGuild();
    const member = makeMember(guild, C, {});
    const sent = [];
    guild.channels.cache.set('levels', { id: 'levels', isTextBased: () => true, send: async payload => { sent.push(payload); } });
    guild.roles.cache.set('r2', { id: 'r2', name: 'Новичок', editable: true, managed: false });
    guild.roles.cache.set('r9', { id: 'r9', name: 'Ветеран', editable: true, managed: false });
    let settings = { enabled: false, channelId: 'levels', levelRoles: [{ level: 2, roleId: 'r2' }, { level: 9, roleId: 'r9' }] };
    GuildSettingsService.get = async () => ({ economy: settings });
    const message = (content, bot = false) => ({ guild, author: { id: C, bot }, member, content });

    assert.strictEqual(await economy.onMessage(message('привет всем'), 101000), null, 'off until enabled');
    settings = { ...settings, enabled: true };
    assert.strictEqual(await economy.onMessage(message('ок'), 101000), null, 'too short');
    assert.strictEqual(await economy.onMessage(message('привет всем', true), 101000), null, 'bots earn nothing');
    let result = await economy.onMessage(message('привет всем'), 101000);
    assert.deepStrictEqual([result.account.exp, result.account.money, result.account.messages], [1, 0, 1], 'a message is 1 exp, no coins');
    assert.strictEqual(await economy.onMessage(message('ещё сообщение'), 130000), null, 'once a minute');
    result = await economy.onMessage(message('ещё сообщение'), 162000);
    assert.strictEqual(result.account.messages, 2);

    // Push the member to the edge of level 2: the next message levels up
    const key = `${guild.id}:${C}`;
    docs.get(key).doc.exp = 9999;
    result = await economy.onMessage(message('и ещё одно'), 230000);
    assert.deepStrictEqual(result.reached, [2]);
    assert.ok(member.roles.cache.has('r2') && !member.roles.cache.has('r9'), 'only the roles reached');
    assert.strictEqual(sent.length, 1);
    assert.match(sent[0].embeds[0].data.description, /2 уровня/);
    assert.match(sent[0].embeds[0].data.description, /100/);
    assert.deepStrictEqual(sent[0].allowedMentions, { parse: [] }, 'the announcement pings no one');
    assert.strictEqual(economy.levelLabel({ level: 50, prestige: 3 }), '50 ★3');
}

async function leaving() {
    const guild = makeGuild();
    const member = makeMember(guild, '200000000000000077', {});
    await EconomyService.credit(guild.id, member, { exp: 10100, money: 40 }); // level 2: one journal entry
    const key = `${guild.id}:${member.id}`;

    const left = await EconomyService.markLeft(guild.id, member.id);
    assert.strictEqual(left.id, EconomyService.returnKey(guild.id, member.id));
    assert.ok(!left.id.includes(member.id));
    assert.ok(!docs.has(key), 'nothing left under the user id');
    const doc = docs.get(`${guild.id}:${left.id}`).doc;
    assert.ok(doc.leftAt && doc.userId === null && doc.displayName === null && doc.username === null, 'obfuscated at once');
    assert.ok(txs.filter(t => t.userId === left.id).length === 1 && !txs.some(t => t.userId === member.id), 'journal moved too');
    assert.strictEqual(await EconomyService.markLeft(guild.id, '200000000000000078'), null, 'no account, nothing created');
    assert.ok(!docs.has(`${guild.id}:200000000000000078`));

    // Back within 3 days: everything returns
    let back = await EconomyService.markReturned(guild.id, member, Date.parse(left.leftAt) + 2 * 86400000);
    assert.deepStrictEqual([back.userId, back.displayName, back.money, back.level, back.leftAt], [member.id, member.displayName, 140, 2, null]);
    assert.ok(!docs.has(`${guild.id}:${left.id}`) && txs.some(t => t.userId === member.id), 'account and journal back');

    // Back after 3 days: a new account from zero (the old one is unlinked by the daily job)
    const again = await EconomyService.markLeft(guild.id, member.id);
    back = await EconomyService.markReturned(guild.id, member, Date.parse(again.leftAt) + 4 * 86400000);
    assert.strictEqual(back, null);
    const result = await EconomyService.credit(guild.id, member, { exp: 60, money: 1 });
    assert.deepStrictEqual([result.account.money, result.account.level, result.account.exp], [1, 1, 60]);

    // Left while the bot was offline: the daily check notices
    EconomyService.presentIds = async () => [member.id, '200000000000000079'];
    docs.set(`${guild.id}:200000000000000079`, { doc: { ...EconomyService.blankAccount(guild.id, '200000000000000079'), displayName: 'Ушедший' }, etag: 'x' });
    guild.members.fetch = async () => guild.members.cache;
    assert.strictEqual(await economy.reconcileLeft(guild), 1);
    assert.ok(!docs.has(`${guild.id}:200000000000000079`));
    assert.strictEqual(docs.get(key).doc.leftAt, null, 'still here, untouched');
}

function settingsChecks() {
    const guild = makeGuild();
    const actor = makeMember(guild, '100000000000000001', { position: 10 });
    guild.ownerId = 'someone-else';
    const role = (id, position, perms = () => false) => guild.roles.cache.set(id, { id, name: id, position, editable: true, managed: false, permissions: { has: perms } });
    role('low', 1);
    role('high', 20);
    role('mod', 2, () => true);
    const current = { enabled: false, channelId: null, levelRoles: [] };
    assert.strictEqual(sanitizeSettings(guild, actor, { levelRoles: [{ level: 5, roleId: 'high' }] }, current).code, 'role_higher');
    assert.strictEqual(sanitizeSettings(guild, actor, { levelRoles: [{ level: 5, roleId: 'mod' }] }, current).code, 'role_dangerous');
    assert.strictEqual(sanitizeSettings(guild, actor, { levelRoles: [{ level: 51, roleId: 'low' }] }, current).code, 'invalid_level');
    const ok = sanitizeSettings(guild, actor, { enabled: true, levelRoles: [{ level: 10, roleId: 'low' }] }, current);
    assert.deepStrictEqual(ok.value, { enabled: true, channelId: null, levelRoles: [{ level: 10, roleId: 'low' }] });
}

(async () => {
    curveV2();
    await voiceCoinEveryOtherMinute();
    await credits();
    await adjustments();
    voiceRules();
    privateRoomRules();
    await voiceStats();
    await messagesAndLevelUps();
    await leaving();
    settingsChecks();
    console.log('economy tests passed');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
