// Standalone test (no test framework configured): run with `node test/antiraid-spam.test.js`
// Antispam: 5+ mentions, the same text in 3 channels within 30 s, or an invite link from a
// newcomer → messages deleted, a timeout; boosters, moderators and bots are never touched.

const assert = require('assert');
const { Collection, PermissionFlagsBits } = require('discord.js');

const GuildSettingsService = require('../src/services/GuildSettingsService');
const AuditLogService = require('../src/services/AuditLogService');
const SpamGuard = require('../src/modules/antiraid/SpamGuard');

let doc;
let logged;
GuildSettingsService.get = async guildId => GuildSettingsService.resolve(guildId, doc);
AuditLogService.log = async entry => { logged.push(entry); return entry; };

const GUILD = '900000000000000009';
const UNVERIFIED = '500000000000000001';
const T0 = Date.parse('2026-12-22T14:00:00Z');

function reset(antiraid = {}) {
    doc = { unverifiedRoleId: UNVERIFIED, antiraid: { enabled: true, ...antiraid } };
    logged = [];
    SpamGuard.reset();
}

function person(id, { booster = false, mod = false, bot = false, unverified = false, moderatable = true } = {}) {
    const member = {
        id,
        premiumSince: booster ? new Date(T0 - 1e9) : null,
        permissions: { has: flag => mod && flag === PermissionFlagsBits.ManageMessages },
        roles: { cache: new Collection(unverified ? [[UNVERIFIED, { id: UNVERIFIED }]] : []) },
        moderatable,
        timeouts: [],
        timeout: async (ms, reason) => { member.timeouts.push({ ms, reason }); }
    };
    member.user = { id, bot };
    return member;
}

const guild = { id: GUILD, name: 'Тестовый' };
let seq = 0;

function message(member, { content = 'привет', channelId = '600000000000000001', users = 0, roles = 0, everyone = false } = {}) {
    const msg = {
        id: `m${++seq}`,
        guild,
        guildId: GUILD,
        member,
        author: member.user,
        channelId,
        content,
        webhookId: null,
        mentions: {
            users: new Collection(Array.from({ length: users }, (_, i) => [`u${i}`, { id: `u${i}` }])),
            roles: new Collection(Array.from({ length: roles }, (_, i) => [`r${i}`, { id: `r${i}` }])),
            everyone
        },
        deleted: false,
        delete: async () => { msg.deleted = true; }
    };
    return msg;
}

async function mentions5() {
    reset();
    const spammer = person('1');
    const four = message(spammer, { users: 3, roles: 1 });
    assert.strictEqual(await SpamGuard.handle(four, T0), null);
    assert.strictEqual(four.deleted, false);
    const five = message(spammer, { users: 4, roles: 1 });
    const result = await SpamGuard.handle(five, T0);
    assert.strictEqual(result.rule, 'mentions');
    assert.strictEqual(five.deleted, true);
    assert.strictEqual(spammer.timeouts.length, 1);
    assert.strictEqual(spammer.timeouts[0].ms, 10 * 60_000);
    assert.match(spammer.timeouts[0].reason, /Антирейд/);
    const entry = logged.find(e => e.action === 'antiraid.spam');
    assert.deepStrictEqual(entry.targetIds, ['1']);
    assert.strictEqual(entry.actorId, 'antiraid');
    assert.deepStrictEqual(entry.details, { rule: 'mentions', channelId: five.channelId, deleted: 1 });
}

async function everyoneCounts() {
    reset();
    const msg = message(person('1'), { users: 4, everyone: true });
    assert.strictEqual((await SpamGuard.handle(msg, T0)).rule, 'mentions');
}

async function duplicateThreeChannels() {
    reset();
    const spammer = person('1');
    const text = 'Заходите на мой сервер, там раздача!';
    const a = message(spammer, { content: text, channelId: 'c1' });
    const b = message(spammer, { content: `  ${text.toUpperCase()} `, channelId: 'c2' });
    const c = message(spammer, { content: text, channelId: 'c3' });
    assert.strictEqual(await SpamGuard.handle(a, T0), null);
    assert.strictEqual(await SpamGuard.handle(b, T0 + 5000), null);
    const result = await SpamGuard.handle(c, T0 + 10_000);
    assert.strictEqual(result.rule, 'duplicate');
    assert.ok(a.deleted && b.deleted && c.deleted, 'every copy goes');
    assert.strictEqual(spammer.timeouts.length, 1, 'one timeout');
    assert.strictEqual(logged.find(e => e.action === 'antiraid.spam').details.deleted, 3);
}

async function duplicateSameChannelIgnored() {
    reset();
    const member = person('1');
    for (let i = 0; i < 5; i++) {
        assert.strictEqual(await SpamGuard.handle(message(member, { content: 'кто играет сегодня вечером?', channelId: 'c1' }), T0 + i * 1000), null);
    }
}

async function duplicateWindow() {
    reset();
    const member = person('1');
    const text = 'одно и то же сообщение';
    await SpamGuard.handle(message(member, { content: text, channelId: 'c1' }), T0);
    await SpamGuard.handle(message(member, { content: text, channelId: 'c2' }), T0 + 25_000);
    assert.strictEqual(await SpamGuard.handle(message(member, { content: text, channelId: 'c3' }), T0 + 31_000), null, 'the first is older than 30 s');
}

async function shortDuplicatesIgnored() {
    reset();
    const member = person('1');
    for (const channelId of ['c1', 'c2', 'c3']) {
        assert.strictEqual(await SpamGuard.handle(message(member, { content: '+', channelId }), T0), null);
    }
}

async function otherAuthorsSeparate() {
    reset();
    const text = 'всем привет, я новенький тут';
    for (const [id, channelId] of [['1', 'c1'], ['2', 'c2'], ['3', 'c3']]) {
        assert.strictEqual(await SpamGuard.handle(message(person(id), { content: text, channelId }), T0), null);
    }
}

async function inviteFromUnverified() {
    reset();
    for (const link of ['discord.gg/abc123', 'https://discord.com/invite/abc', 'discordapp.com/invite/x-y']) {
        const newbie = person('1', { unverified: true });
        const msg = message(newbie, { content: `го к нам ${link}` });
        assert.strictEqual((await SpamGuard.handle(msg, T0)).rule, 'invite', link);
        assert.ok(msg.deleted);
        assert.strictEqual(newbie.timeouts.length, 1);
    }
}

async function inviteFromVerified() {
    reset();
    const msg = message(person('1'), { content: 'вот наш второй сервер discord.gg/abc' });
    assert.strictEqual(await SpamGuard.handle(msg, T0), null);
    assert.strictEqual(msg.deleted, false);
}

async function exempt() {
    for (const options of [{ booster: true }, { mod: true }, { bot: true }]) {
        reset();
        const member = person('1', { ...options, unverified: true });
        const big = message(member, { users: 10, content: 'discord.gg/abc' });
        assert.strictEqual(await SpamGuard.handle(big, T0), null, JSON.stringify(options));
        assert.strictEqual(big.deleted, false);
        assert.strictEqual(member.timeouts.length, 0);
        for (const channelId of ['c1', 'c2', 'c3']) {
            assert.strictEqual(await SpamGuard.handle(message(member, { content: 'важное объявление для всех', channelId }), T0), null);
        }
    }
}

async function webhookAndDm() {
    reset();
    const msg = message(person('1'), { users: 10 });
    msg.webhookId = 'w1';
    assert.strictEqual(await SpamGuard.handle(msg, T0), null);
    const dm = message(person('1'), { users: 10 });
    dm.guild = null;
    assert.strictEqual(await SpamGuard.handle(dm, T0), null);
}

async function higherRoleSkipped() {
    reset();
    const boss = person('1', { moderatable: false });
    const msg = message(boss, { users: 6 });
    const result = await SpamGuard.handle(msg, T0);
    assert.strictEqual(result.rule, 'mentions');
    assert.ok(msg.deleted, 'the message still goes');
    assert.strictEqual(boss.timeouts.length, 0, 'no timeout the bot cannot give');

    reset();
    const failing = person('2');
    failing.timeout = async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); };
    const other = message(failing, { users: 6 });
    other.delete = async () => { throw Object.assign(new Error('Unknown Message'), { code: 10008 }); };
    assert.strictEqual((await SpamGuard.handle(other, T0)).rule, 'mentions', 'errors do not throw');
}

async function switchedOff() {
    reset({ enabled: false });
    assert.strictEqual(await SpamGuard.handle(message(person('1'), { users: 10 }), T0), null);
    reset({ spam: { enabled: false } });
    assert.strictEqual(await SpamGuard.handle(message(person('1'), { users: 10 }), T0), null);
    reset({ spam: { timeoutMinutes: 60 } });
    const member = person('1');
    await SpamGuard.handle(message(member, { users: 10 }), T0);
    assert.strictEqual(member.timeouts[0].ms, 60 * 60_000);
}

async function editedIntoSpam() {
    reset();
    const newbie = person('1', { unverified: true });
    const msg = message(newbie, { content: 'привет всем' });
    assert.strictEqual(await SpamGuard.handle(msg, T0), null);
    const edited = { ...msg, content: 'а теперь discord.gg/abc', delete: msg.delete };
    assert.strictEqual((await SpamGuard.handleEdit(msg, edited, T0 + 1000)).rule, 'invite', 'an edit gets the same check');
    assert.ok(msg.deleted);
    const same = { ...msg, content: 'а теперь discord.gg/abc' };
    assert.strictEqual(await SpamGuard.handleEdit(same, same, T0 + 2000), null, 'no content change (embeds loaded): nothing');
    const mentionsEdit = { ...message(person('2'), { users: 6 }), content: 'новый текст' };
    assert.strictEqual((await SpamGuard.handleEdit({ content: 'старый текст' }, mentionsEdit, T0)).rule, 'mentions');
}

async function copiesAfterTrigger() {
    reset();
    const spammer = person('1', { moderatable: false }); // the timeout did not stop them
    const text = 'рекламная рассылка по всем каналам';
    for (const channelId of ['c1', 'c2', 'c3']) await SpamGuard.handle(message(spammer, { content: text, channelId }), T0);
    const fourth = message(spammer, { content: text, channelId: 'c4' });
    assert.strictEqual((await SpamGuard.handle(fourth, T0 + 2000)).rule, 'duplicate', 'later copies in the window go at once');
    assert.ok(fourth.deleted);
}

async function disguisedInvites() {
    for (const link of ['https://discord.com//invite/abc', 'discord%2Egg/abc', 'discord.gg\u200b/abc'.replace('\\u200b', '\u200b'), 'DISCORD.GG/abc', 'discord\uFF0Egg/abc', 'ｄｉｓｃｏｒｄ.gg/abc', 'discord.com/invite/%61bc']) {
        reset();
        const newbie = person('1', { unverified: true });
        const msg = message(newbie, { content: `заходи ${link}` });
        assert.strictEqual((await SpamGuard.handle(msg, T0))?.rule, 'invite', link);
    }
}

const tests = {
    editedIntoSpam, copiesAfterTrigger, disguisedInvites,
    mentions5, everyoneCounts, duplicateThreeChannels, duplicateSameChannelIgnored, duplicateWindow, shortDuplicatesIgnored,
    otherAuthorsSeparate, inviteFromUnverified, inviteFromVerified, exempt, webhookAndDm, higherRoleSkipped, switchedOff
};

(async () => {
    for (const [name, test] of Object.entries(tests).filter(([name]) => !process.env.ONLY || process.env.ONLY.split(',').includes(name))) {
        try {
            await test();
        } catch (error) {
            console.error(`FAIL ${name}:`, error);
            process.exit(1);
        }
    }
    console.log('antiraid-spam: all passed');
})();
