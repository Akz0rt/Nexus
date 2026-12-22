// Standalone test (no test framework configured): run with `node test/antiraid-routes.test.js`
// Panel API of Antiraid: settings (administrators only, every range checked), recent raids,
// and removing a whole wave — only those still waiting for the pass, with the right permission.
// Also the «рейд-волна» flag on the queue.

const assert = require('assert');
const { ChannelType, PermissionFlagsBits } = require('discord.js');

const config = require('../src/config');
Object.assign(config, { clientId: '111', discordClientSecret: 'shh', publicUrl: 'https://panel.example', guildId: '' });

const state = require('../src/state');
const PanelSessionService = require('../src/services/PanelSessionService');
const AuditLogService = require('../src/services/AuditLogService');
const GuildSettingsService = require('../src/services/GuildSettingsService');
const TaskService = require('../src/services/TaskService');
const RaidService = require('../src/modules/antiraid/RaidService');
const { describeMember, flagContext } = require('../src/web/v2/serialize');
const { bannedNames } = require('../src/modules/verification/riskFlags');
const { createApp } = require('../src/server');
const { makeGuild, makeChannel, makeMember } = require('./fake-voice-guild');

const ADMIN = '100000000000000001';
const KICKER = '100000000000000002';
const VIEWER = '100000000000000003';
const UNVERIFIED = '500000000000000001';
const TEXT = '800000000000000003';
const VOICE = '800000000000000004';

const logged = [];
AuditLogService.log = async entry => { logged.push(entry); return entry; };
let doc = { unverifiedRoleId: UNVERIFIED, timezone: 'Europe/Moscow', verifyQueueChannelId: TEXT, modules: { verification: true } };
// Queue cards in memory: a removed wave is recorded as kicked (the repeat-kick flag counts it)
const QueueCardService = require('../src/modules/verification/QueueCardService');
const VerificationService = require('../src/modules/verification/VerificationService');
const BoosterPassService = require('../src/modules/boosters/BoosterPassService');
const cards = new Map();
QueueCardService.get = async (guildId, userId) => structuredClone(cards.get(userId) || null);
QueueCardService.upsert = async card => { cards.set(card.userId, structuredClone(card)); return card; };
VerificationService.renderCard = async () => {};
GuildSettingsService.get = async guildId => GuildSettingsService.resolve(guildId, doc);
GuildSettingsService.update = async (guildId, patch) => { doc = { ...doc, ...patch }; return doc; };
const raids = new Map();
RaidService.initialize = async () => {};
RaidService.writeDoc = async raid => { raids.set(raid.id, structuredClone(raid)); return raid; };
RaidService.queryRecent = async guildId => [...raids.values()].filter(r => r.guildId === guildId).map(r => structuredClone(r));
bannedNames.get = async () => new Set();

const guild = makeGuild();
guild.iconURL = () => null;
guild.roles.everyone.id = guild.id;
makeChannel(guild, { id: TEXT, name: 'модераторы', type: ChannelType.GuildText, perms: () => true });
makeChannel(guild, { id: VOICE, name: 'Общий' });
const panelPerm = PermissionFlagsBits.KickMembers;
makeMember(guild, ADMIN, { position: 10, perms: flag => flag === PermissionFlagsBits.Administrator || flag === panelPerm || flag === PermissionFlagsBits.BanMembers });
makeMember(guild, KICKER, { position: 10, perms: flag => flag === PermissionFlagsBits.KickMembers });
makeMember(guild, VIEWER, { position: 10, perms: flag => flag === PermissionFlagsBits.MoveMembers });

// The wave: two still waiting, one already let in, one gone
const waiting = ['300000000000000001', '300000000000000002'].map(id => makeMember(guild, id, { roleIds: [UNVERIFIED] }));
const approved = makeMember(guild, '300000000000000003');
// Waiting too, but above the moderators: the panel must not kick past the role ladder
const high = makeMember(guild, '300000000000000005', { roleIds: [UNVERIFIED], position: 20 });
// Waiting when the purge starts, let in by a moderator while it runs
const letIn = makeMember(guild, '300000000000000006', { roleIds: [UNVERIFIED] });
// A booster account on a term whose marker role went missing: still not part of any purge
const passBooster = makeMember(guild, '300000000000000007', { roleIds: [UNVERIFIED] });
BoosterPassService.index.add(`${guild.id}:${passBooster.id}`);
const kicks = [];
const bans = [];
for (const member of [...waiting, approved, high, letIn, passBooster]) Object.assign(member, { kickable: true, bannable: true });
for (const member of [...waiting, approved, high, letIn, passBooster]) member.kick = async reason => { kicks.push({ id: member.id, reason }); guild.members.cache.delete(member.id); };
guild.members.ban = async (id, options) => { bans.push({ id, ...options }); guild.members.cache.delete(id); };
guild.memberCount = guild.members.cache.size;

const RAID = {
    id: 'raid-1', guildId: guild.id, startedAt: '2026-12-22T11:05:00.000Z', detectedAt: '2026-12-22T11:05:30.000Z',
    lastJoinAt: '2026-12-22T11:06:00.000Z', endedAt: null, joins: 10, windowSeconds: 60, lockdownByUs: true, unlockedAt: null,
    memberIds: [...waiting.map(m => m.id), approved.id, '300000000000000009', high.id, letIn.id, passBooster.id]
};

(async () => {
    let session = { userId: VIEWER, username: 'viewer' };
    PanelSessionService.get = async token => (token === 'tok' ? session : null);
    state.client = { isReady: () => true, guilds: { cache: new Map([[guild.id, guild]]) } };
    const server = createApp().listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v2/guilds/${guild.id}/antiraid`;
    const call = async (method, path, body) => {
        const res = await fetch(base + path, {
            method,
            headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined
        });
        return { status: res.status, body: await res.json() };
    };

    try {
        await RaidService.writeDoc(RAID);

        // ---- the queue flag ----
        RaidService.reset();
        const context = await flagContext(guild);
        const flags = describeMember(waiting[0], context).flags;
        const wave = flags.find(f => f.code === 'raid_wave');
        assert.deepStrictEqual(wave, { code: 'raid_wave', label: 'рейд-волна 22.12 14:05', tone: 'danger' }, 'in the server timezone');
        assert.ok(!flags.some(f => f.code === 'raid'), 'the guess is not needed next to the real wave');
        assert.ok(!describeMember(makeMember(guild, '300000000000000100'), context).flags.some(f => f.code === 'raid_wave'));
        guild.members.cache.delete('300000000000000100');

        // ---- reading ----
        let res = await call('GET', '');
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.strictEqual(res.body.settings.enabled, false);
        assert.strictEqual(res.body.settings.joins, 10);
        assert.deepStrictEqual(res.body.channels, [{ id: TEXT, name: 'модераторы' }]);
        assert.deepStrictEqual(res.body.raids.map(r => [r.id, r.members, r.waiting, r.active, r.lockdownByUs]), [['raid-1', 7, 4, true, true]]);
        assert.deepStrictEqual([res.body.canManage, res.body.canKick, res.body.canBan], [false, false, false]);

        // ---- settings: administrators only, every range checked ----
        assert.strictEqual((await call('PUT', '/settings', { enabled: true })).status, 403);
        session = { userId: KICKER, username: 'kicker' };
        assert.strictEqual((await call('PUT', '/settings', { enabled: true })).status, 403, 'Kick Members is not enough');
        session = { userId: ADMIN, username: 'admin' };
        const bad = [
            [{ joins: 2 }, 'joins'], [{ joins: 101 }, 'joins'], [{ joins: 'x' }, 'joins'],
            [{ windowSeconds: 9 }, 'windowSeconds'], [{ windowSeconds: 601 }, 'windowSeconds'],
            [{ autoUnlockMinutes: -1 }, 'autoUnlockMinutes'], [{ autoUnlockMinutes: 1441 }, 'autoUnlockMinutes'],
            [{ youngKick: { days: 0 } }, 'youngKick.days'], [{ youngKick: { days: 91 } }, 'youngKick.days'],
            [{ spam: { timeoutMinutes: 0 } }, 'spam.timeoutMinutes'], [{ spam: { timeoutMinutes: 1441 } }, 'spam.timeoutMinutes'],
            [{ alertChannelId: VOICE }, 'alertChannelId'], [{ alertChannelId: '999' }, 'alertChannelId']
        ];
        for (const [body, field] of bad) {
            res = await call('PUT', '/settings', body);
            assert.strictEqual(res.status, 400, JSON.stringify(body));
            assert.strictEqual(res.body.field, field, JSON.stringify(body));
        }
        res = await call('PUT', '/settings', {
            enabled: true, joins: 8, windowSeconds: 30, autoLockdown: false, autoUnlockMinutes: 60, alertChannelId: TEXT,
            youngKick: { enabled: true, days: 3 }, spam: { enabled: false, timeoutMinutes: 30 }, extra: 'ignored'
        });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.deepStrictEqual(doc.antiraid, {
            enabled: true, joins: 8, windowSeconds: 30, autoLockdown: false, autoUnlockMinutes: 60, alertChannelId: TEXT,
            youngKick: { enabled: true, days: 3 }, spam: { enabled: false, timeoutMinutes: 30 }
        });
        assert.ok(logged.some(e => e.action === 'antiraid.settings_updated' && e.actorId === ADMIN));
        res = await call('PUT', '/settings', { joins: 12 });
        assert.strictEqual(doc.antiraid.joins, 12, 'a partial change keeps the rest');
        assert.strictEqual(doc.antiraid.youngKick.days, 3);
        res = await call('PUT', '/settings', { alertChannelId: null });
        assert.strictEqual(doc.antiraid.alertChannelId, null, 'the alert channel can be cleared');

        // ---- the wave ----
        session = { userId: VIEWER, username: 'viewer' };
        assert.strictEqual((await call('POST', '/raids/raid-1/purge', { action: 'kick' })).status, 403);
        session = { userId: KICKER, username: 'kicker' };
        res = await call('GET', '/raids/raid-1/preview');
        assert.deepStrictEqual(res.body, { count: 4 }, 'only those still waiting and still here');
        assert.strictEqual((await call('GET', '/raids/nope/preview')).status, 404);
        assert.strictEqual((await call('POST', '/raids/raid-1/purge', { action: 'ban' })).status, 403, 'banning needs Ban Members');
        assert.strictEqual((await call('POST', '/raids/raid-1/purge', { action: 'nuke' })).status, 400);
        // The moderator lets one in after the count but before the kick reaches them
        const kickOf = waiting[1].kick;
        waiting[1].kick = async reason => { letIn.roles.cache.delete(UNVERIFIED); return kickOf(reason); };
        res = await call('POST', '/raids/raid-1/purge', { action: 'kick' });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.ok(res.body.task?.id);
        await TaskService.get(res.body.task.id).promise;
        assert.deepStrictEqual(kicks.map(k => k.id).sort(), waiting.map(m => m.id).sort());
        assert.ok(kicks.every(k => /Антирейд/.test(k.reason)));
        assert.ok(guild.members.cache.has(approved.id), 'the one let in stays');
        assert.ok(guild.members.cache.has(letIn.id), 'let in meanwhile: left alone');
        assert.ok(guild.members.cache.has(passBooster.id), 'a booster account on a term: left alone');
        for (const member of waiting) {
            assert.strictEqual(cards.get(member.id)?.status, 'kicked', 'the queue card says kicked, not «left»');
            assert.strictEqual(cards.get(member.id)?.kickCount, 1);
        }
        assert.ok(guild.members.cache.has(high.id), 'above the moderator: left alone');
        const purged = logged.find(e => e.action === 'antiraid.wave_purged');
        assert.deepStrictEqual({ ...purged.details }, { raidId: 'raid-1', action: 'kick', done: 2, failed: 1 });
        assert.strictEqual(purged.actorId, KICKER);
        assert.deepStrictEqual((await call('GET', '/raids/raid-1/preview')).body, { count: 1 }, 'the higher one still waits');

        // Ban: the admin, nobody left waiting → a task with nothing in it, fine
        session = { userId: ADMIN, username: 'admin' };
        const late = Object.assign(makeMember(guild, '300000000000000004', { roleIds: [UNVERIFIED] }), { bannable: true });
        RaidService.raidsOf(guild.id)[0].memberIds.push(late.id);
        res = await call('POST', '/raids/raid-1/purge', { action: 'ban' });
        assert.strictEqual(res.status, 200);
        await TaskService.get(res.body.task.id).promise;
        assert.deepStrictEqual(bans.map(b => b.id), [late.id]);
        assert.match(bans[0].reason, /Антирейд/);

        // The one who started it loses Kick Members halfway: the rest is left alone
        const second = ['300000000000000011', '300000000000000012'].map(id => Object.assign(makeMember(guild, id, { roleIds: [UNVERIFIED] }), { kickable: true }));
        let kicker = guild.members.cache.get(KICKER);
        second[0].kick = async () => { guild.members.cache.delete(second[0].id); kicker.permissions = { has: () => false }; };
        second[1].kick = async () => { guild.members.cache.delete(second[1].id); };
        await RaidService.writeDoc({ ...RAID, id: 'raid-2', memberIds: second.map(m => m.id), startedAt: '2026-12-22T12:00:00.000Z' });
        RaidService.reset();
        session = { userId: KICKER, username: 'kicker' };
        res = await call('POST', '/raids/raid-2/purge', { action: 'kick' });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        await TaskService.get(res.body.task.id).promise;
        assert.ok(guild.members.cache.has(second[1].id), 'no kicks after the permission is gone');

        // The card could not be written: the kick still happened and counts as done
        const third = Object.assign(makeMember(guild, '300000000000000021', { roleIds: [UNVERIFIED] }), { kickable: true });
        third.kick = async () => { guild.members.cache.delete(third.id); };
        await RaidService.writeDoc({ ...RAID, id: 'raid-3', memberIds: [third.id], startedAt: '2026-12-22T13:00:00.000Z' });
        RaidService.reset();
        kicker.permissions = { has: flag => flag === PermissionFlagsBits.KickMembers };
        const upsert = QueueCardService.upsert;
        QueueCardService.upsert = async () => { throw new Error('Cosmos down'); };
        logged.length = 0;
        res = await call('POST', '/raids/raid-3/purge', { action: 'kick' });
        await TaskService.get(res.body.task.id).promise;
        QueueCardService.upsert = upsert;
        assert.deepStrictEqual({ ...logged.find(e => e.action === 'antiraid.wave_purged').details }, { raidId: 'raid-3', action: 'kick', done: 1, failed: 0 });

        // A malformed body is a 400, not a crash
        session = { userId: ADMIN, username: 'admin' };
        assert.strictEqual((await call('PUT', '/settings', { youngKick: 'yes' })).status, 400);
        assert.strictEqual((await call('PUT', '/settings', { spam: 5 })).status, 400);
        // A deleted alert channel does not block saving: it reads as none
        doc = { ...doc, antiraid: { ...doc.antiraid, alertChannelId: '600000000000000077' } };
        assert.strictEqual((await call('GET', '')).body.settings.alertChannelId, null);
        assert.strictEqual((await call('PUT', '/settings', { ...(await call('GET', '')).body.settings, enabled: false })).status, 200);

        console.log('antiraid-routes: all passed');
    } catch (error) {
        console.error('FAIL:', error);
        process.exitCode = 1;
    } finally {
        server.close();
        server.closeAllConnections?.();
    }
})();
