// Standalone test (no test framework configured): run with `node test/antiraid.test.js`
// Antiraid: a wave of joins starts a raid, closes the server with Lockdown, keeps adding the
// wave while it lasts, ends after quiet; young accounts are kept out during a raid.

const assert = require('assert');
const { ChannelType, GuildFeature } = require('discord.js');

const GuildSettingsService = require('../src/services/GuildSettingsService');
const AuditLogService = require('../src/services/AuditLogService');
const RaidService = require('../src/modules/antiraid/RaidService');
const { makeGuild, makeChannel, makeMember } = require('./fake-voice-guild');

const docsByGuild = new Map();
let logged = [];
GuildSettingsService.get = async guildId => GuildSettingsService.resolve(guildId, docsByGuild.get(guildId) || {});
GuildSettingsService.update = async (guildId, patch) => {
    const next = { ...(docsByGuild.get(guildId) || {}), ...patch };
    docsByGuild.set(guildId, next);
    return next;
};
AuditLogService.log = async entry => { logged.push(entry); return entry; };

const raids = new Map();
RaidService.initialize = async () => {};
RaidService.writeDoc = async doc => { raids.set(doc.id, structuredClone(doc)); return doc; };
RaidService.queryRecent = async guildId => [...raids.values()].filter(r => r.guildId === guildId).map(r => structuredClone(r));

const START = '600000000000000001';
const ALERTS = '600000000000000002';
const T0 = Date.parse('2026-12-22T14:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
let seq = 0;

function reset() {
    docsByGuild.clear();
    raids.clear();
    logged = [];
    RaidService.reset();
}

function setup({ guildId = '900000000000000009', antiraid = {}, lockdownState = null } = {}) {
    const guild = makeGuild();
    guild.id = guildId;
    guild.features = ['COMMUNITY'];
    guild.edit = async ({ features }) => { guild.features = features; };
    const start = makeChannel(guild, { id: START, name: 'старт', type: ChannelType.GuildText });
    start.rateLimitPerUser = 0;
    start.setRateLimitPerUser = async seconds => { start.rateLimitPerUser = seconds; };
    makeChannel(guild, { id: ALERTS, name: 'модераторы', type: ChannelType.GuildText });
    docsByGuild.set(guildId, {
        lockdown: { channelIds: [START], slowmodeSeconds: 30 },
        lockdownState,
        antiraid: { enabled: true, ...antiraid }
    });
    return guild;
}

/** A fresh member joining at `at` (account `ageDays` old) */
function newcomer(guild, { ageDays = 365, bot = false } = {}) {
    const member = makeMember(guild, `30000000000${String(++seq).padStart(7, '0')}`, { bot });
    member.user.createdTimestamp = T0 - ageDays * DAY;
    member.kicked = null;
    member.kick = async reason => { member.kicked = reason; };
    return member;
}

async function joinMany(guild, count, start, stepMs = 1000) {
    let last;
    for (let i = 0; i < count; i++) last = await RaidService.onJoin(guild, newcomer(guild), start + i * stepMs);
    return last;
}

const settingsOf = guild => docsByGuild.get(guild.id);

async function detectsWave() {
    reset();
    const guild = setup();
    const ninth = await joinMany(guild, 9, T0);
    assert.strictEqual(ninth.triggered, false);
    assert.strictEqual(RaidService.activeRaid(guild.id), null);
    const tenth = await RaidService.onJoin(guild, newcomer(guild), T0 + 9000);
    assert.strictEqual(tenth.triggered, true);
    const raid = RaidService.activeRaid(guild.id);
    assert.strictEqual(raid.memberIds.length, 10, 'the whole wave so far');
    assert.strictEqual(raid.lockdownByUs, true);
    assert.ok(guild.features.includes(GuildFeature.InvitesDisabled), 'invites paused');
    assert.strictEqual(guild.channels.cache.get(START).rateLimitPerUser, 30, 'slowmode on');
    assert.strictEqual(settingsOf(guild).lockdownState.actorId, 'antiraid');
    assert.strictEqual(settingsOf(guild).lockdownState.actorTag, 'Антирейд');
    const detected = logged.find(e => e.action === 'antiraid.raid_detected');
    assert.ok(detected, 'logged');
    assert.strictEqual(detected.actorId, 'antiraid');
    assert.deepStrictEqual({ joins: detected.details.joins, windowSeconds: detected.details.windowSeconds, lockdown: detected.details.lockdown },
        { joins: 10, windowSeconds: 60, lockdown: true });
    assert.ok(raids.has(raid.id), 'stored');
    assert.strictEqual(raids.get(raid.id).guildId, guild.id);
}

async function sameUserOnce() {
    reset();
    const guild = setup();
    const member = newcomer(guild);
    for (let i = 0; i < 12; i++) await RaidService.onJoin(guild, member, T0 + i * 1000);
    assert.strictEqual(RaidService.activeRaid(guild.id), null, 'one person re-joining is not a wave');
}

async function slowJoinsNoRaid() {
    reset();
    const guild = setup();
    await joinMany(guild, 20, T0, 7000); // ~8 a minute
    assert.strictEqual(RaidService.activeRaid(guild.id), null);
}

async function botsNotCounted() {
    reset();
    const guild = setup();
    for (let i = 0; i < 12; i++) await RaidService.onJoin(guild, newcomer(guild, { bot: true }), T0 + i * 1000);
    assert.strictEqual(RaidService.activeRaid(guild.id), null);
}

async function disabledDoesNothing() {
    reset();
    const guild = setup({ antiraid: { enabled: false } });
    await joinMany(guild, 15, T0);
    assert.strictEqual(RaidService.activeRaid(guild.id), null);
    assert.ok(!guild.features.includes(GuildFeature.InvitesDisabled));
    assert.strictEqual(logged.length, 0);
}

async function customThreshold() {
    reset();
    const guild = setup({ antiraid: { joins: 3, windowSeconds: 10 } });
    await joinMany(guild, 3, T0, 4000); // 3 within 8 s
    assert.ok(RaidService.activeRaid(guild.id));
}

async function noAutoLockdown() {
    reset();
    const guild = setup({ antiraid: { autoLockdown: false } });
    await joinMany(guild, 10, T0);
    const raid = RaidService.activeRaid(guild.id);
    assert.ok(raid, 'still noticed');
    assert.strictEqual(raid.lockdownByUs, false);
    assert.ok(!guild.features.includes(GuildFeature.InvitesDisabled));
}

async function humanLockdownKept() {
    reset();
    const guild = setup({ antiraid: { autoUnlockMinutes: 30 }, lockdownState: { active: true, since: new Date(T0 - 60_000).toISOString(), actorId: 'admin', channels: [] } });
    await joinMany(guild, 10, T0);
    const raid = RaidService.activeRaid(guild.id);
    assert.strictEqual(raid.lockdownByUs, false, 'not ours');
    await RaidService.tick(guild, T0 + 60 * 60_000);
    await RaidService.tick(guild, T0 + 3 * 60 * 60_000);
    assert.strictEqual(settingsOf(guild).lockdownState.active, true, 'a human lockdown is never lifted by us');
    assert.strictEqual(settingsOf(guild).lockdownState.actorId, 'admin');
}

async function appendsDuringRaid() {
    reset();
    const guild = setup();
    await joinMany(guild, 10, T0);
    const late = newcomer(guild);
    const result = await RaidService.onJoin(guild, late, T0 + 5 * 60_000);
    assert.strictEqual(result.triggered, false);
    const raid = RaidService.activeRaid(guild.id);
    assert.strictEqual(raid.memberIds.length, 11);
    assert.ok(raid.memberIds.includes(late.id));
    assert.strictEqual(raid.lastJoinAt, new Date(T0 + 5 * 60_000).toISOString());
    assert.strictEqual(raids.get(raid.id).memberIds.length, 11, 'stored as it grows');
    assert.strictEqual(logged.filter(e => e.action === 'antiraid.raid_detected').length, 1, 'one raid, one alarm');
    assert.strictEqual(RaidService.raidOf(guild.id, late.id).id, raid.id);
}

async function endsAfterQuiet() {
    reset();
    const guild = setup();
    await joinMany(guild, 10, T0);
    const raid = RaidService.activeRaid(guild.id);
    const lastJoin = T0 + 9000;
    await RaidService.tick(guild, lastJoin + 9 * 60_000);
    assert.ok(RaidService.activeRaid(guild.id), 'still going at 9 quiet minutes');
    await RaidService.tick(guild, lastJoin + 10 * 60_000);
    assert.strictEqual(RaidService.activeRaid(guild.id), null);
    assert.ok(raids.get(raid.id).endedAt);
    assert.ok(logged.some(e => e.action === 'antiraid.raid_ended' && e.details.members === 10));
    assert.strictEqual(settingsOf(guild).lockdownState.active, true, 'Lockdown stays until someone lifts it');
    assert.strictEqual(RaidService.raidOf(guild.id, raid.memberIds[0]).id, raid.id, 'the wave is still known after the end');
}

async function autoUnlock() {
    reset();
    const guild = setup({ antiraid: { autoUnlockMinutes: 30 } });
    await joinMany(guild, 10, T0);
    const end = T0 + 9000 + 10 * 60_000;
    await RaidService.tick(guild, end);
    await RaidService.tick(guild, end + 29 * 60_000);
    assert.strictEqual(settingsOf(guild).lockdownState.active, true);
    await RaidService.tick(guild, end + 30 * 60_000);
    assert.strictEqual(settingsOf(guild).lockdownState.active, false, 'lifted 30 minutes after the end');
    assert.ok(!guild.features.includes(GuildFeature.InvitesDisabled));
    assert.strictEqual(guild.channels.cache.get(START).rateLimitPerUser, 0);
    assert.ok(logged.some(e => e.action === 'server.lockdown_off' && e.actorId === 'antiraid'));
    await RaidService.tick(guild, end + 31 * 60_000); // nothing more to do, no throw

    // Off by default: stays locked
    reset();
    const plain = setup();
    await joinMany(plain, 10, T0);
    await RaidService.tick(plain, end);
    await RaidService.tick(plain, end + 24 * 60 * 60_000);
    assert.strictEqual(settingsOf(plain).lockdownState.active, true);
}

async function noUnlockOfLaterHumanLockdown() {
    reset();
    const guild = setup({ antiraid: { autoUnlockMinutes: 30 } });
    await joinMany(guild, 10, T0);
    // A human lifts ours and later closes the server again: that one is theirs
    await GuildSettingsService.update(guild.id, { lockdownState: { active: true, since: new Date(T0 + 60_000).toISOString(), actorId: 'admin', channels: [] } });
    const end = T0 + 9000 + 10 * 60_000;
    await RaidService.tick(guild, end);
    await RaidService.tick(guild, end + 60 * 60_000);
    assert.strictEqual(settingsOf(guild).lockdownState.actorId, 'admin');
    assert.strictEqual(settingsOf(guild).lockdownState.active, true);
}

async function noRelockAfterManualOff() {
    reset();
    const guild = setup();
    await joinMany(guild, 10, T0);
    const offAt = T0 + 20_000;
    await GuildSettingsService.update(guild.id, { lockdownState: { active: false, endedAt: new Date(offAt).toISOString(), endedBy: 'admin' } });
    guild.features = ['COMMUNITY'];
    await joinMany(guild, 10, offAt + 60_000);
    assert.strictEqual(settingsOf(guild).lockdownState.active, false, 'the moderators chose to open it: no re-lock right away');
    assert.strictEqual(RaidService.activeRaid(guild.id).memberIds.length, 20, 'the wave is still collected');
    // A fresh full wave well after the manual unlock closes it again
    await joinMany(guild, 10, offAt + 11 * 60_000);
    assert.strictEqual(settingsOf(guild).lockdownState.active, true, 'a new wave later re-locks');
    assert.strictEqual(settingsOf(guild).lockdownState.actorId, 'antiraid');
    assert.strictEqual(RaidService.activeRaid(guild.id).lockdownByUs, true);
}

async function retryFailedLockdown() {
    reset();
    const guild = setup();
    guild.members.me.permissions = { has: () => false }; // no Manage Server yet
    await joinMany(guild, 10, T0);
    assert.strictEqual(RaidService.activeRaid(guild.id).lockdownByUs, false);
    guild.members.me.permissions = { has: () => true };
    await joinMany(guild, 10, T0 + 30_000);
    assert.strictEqual(settingsOf(guild).lockdownState?.active, true, 'the next full wave tries again');
}

async function storageDownStillActs() {
    reset();
    const guild = setup({ antiraid: { youngKick: { enabled: true, days: 7 } } });
    const write = RaidService.writeDoc;
    RaidService.writeDoc = async () => { throw new Error('Cosmos down'); };
    try {
        const members = [];
        for (let i = 0; i < 10; i++) members.push(newcomer(guild, { ageDays: i === 9 ? 1 : 365 }));
        let last;
        for (const [i, member] of members.entries()) last = await RaidService.onJoin(guild, member, T0 + i * 1000);
        assert.strictEqual(last.triggered, true);
        assert.ok(last.raid, 'the raid is known even if it could not be stored');
        assert.strictEqual(settingsOf(guild).lockdownState.active, true);
        assert.ok(RaidService.activeRaid(guild.id));
    } finally {
        RaidService.writeDoc = write;
    }
}

async function wholeWaveScreened() {
    reset();
    const antiraidModule = require('../src/modules/antiraid');
    const guild = setup({ antiraid: { joins: 3, youngKick: { enabled: true, days: 7 } } });
    const early = newcomer(guild, { ageDays: 1 }); // young, joined before anyone could tell it was a raid
    const others = [newcomer(guild), newcomer(guild)];
    for (const member of [early, ...others]) {
        member.guild = guild;
        await antiraidModule.handleJoin(member);
    }
    assert.ok(early.kicked, 'the young ones of the wave so far are screened when the raid starts');
    assert.ok(others.every(member => !member.kicked));
}

async function newRaidAfterEnd() {
    reset();
    const guild = setup();
    await joinMany(guild, 10, T0);
    const first = RaidService.activeRaid(guild.id);
    await RaidService.tick(guild, T0 + 60 * 60_000);
    await GuildSettingsService.update(guild.id, { lockdownState: { active: false } });
    guild.features = ['COMMUNITY'];
    await joinMany(guild, 10, T0 + 2 * 60 * 60_000);
    const second = RaidService.activeRaid(guild.id);
    assert.ok(second && second.id !== first.id);
    assert.strictEqual(second.memberIds.length, 10, 'the old window is not carried over');
    assert.strictEqual(settingsOf(guild).lockdownState.active, true, 'a new raid closes the server again');
}

async function alertChannel() {
    reset();
    const guild = setup({ antiraid: { alertChannelId: ALERTS } });
    await joinMany(guild, 10, T0);
    const sent = guild.channels.cache.get(ALERTS).sent;
    assert.strictEqual(sent.length, 1);
    assert.match(sent[0].payload.content, /рейд/i);
    assert.match(sent[0].payload.content, /10 входов за 60 с/);
    assert.deepStrictEqual(sent[0].payload.allowedMentions, { parse: [] });

    reset();
    const broken = setup({ antiraid: { alertChannelId: '600000000000000099' } });
    await joinMany(broken, 10, T0);
    assert.ok(RaidService.activeRaid(broken.id), 'a missing channel does not stop the raid');
    reset();
    const failing = setup({ antiraid: { alertChannelId: ALERTS } });
    failing.channels.cache.get(ALERTS).failSend = new Error('Missing Access');
    await joinMany(failing, 10, T0);
    assert.ok(RaidService.activeRaid(failing.id));
}

async function restartKeepsRaid() {
    reset();
    const guild = setup();
    await joinMany(guild, 10, T0);
    const raid = RaidService.activeRaid(guild.id);
    RaidService.reset(); // the bot restarted
    const late = newcomer(guild);
    await RaidService.onJoin(guild, late, T0 + 60_000);
    assert.strictEqual(RaidService.activeRaid(guild.id).id, raid.id, 'the open raid is picked up from storage');
    assert.strictEqual(RaidService.activeRaid(guild.id).memberIds.length, 11);
}

async function isolation() {
    reset();
    const a = setup({ guildId: '900000000000000001' });
    const b = setup({ guildId: '900000000000000002' });
    await joinMany(a, 6, T0);
    await joinMany(b, 6, T0);
    assert.strictEqual(RaidService.activeRaid(a.id), null, 'joins on another server do not add up');
    assert.strictEqual(RaidService.activeRaid(b.id), null);
}

async function settingsDefaults() {
    const resolved = GuildSettingsService.resolve('1', {});
    assert.deepStrictEqual(resolved.antiraid, {
        enabled: false, joins: 10, windowSeconds: 60, autoLockdown: true, autoUnlockMinutes: 0, alertChannelId: null,
        youngKick: { enabled: false, days: 7 }, spam: { enabled: true, timeoutMinutes: 10 }
    });
    const custom = GuildSettingsService.resolve('1', { antiraid: { enabled: true, joins: 5, youngKick: { enabled: true } } });
    assert.strictEqual(custom.antiraid.joins, 5);
    assert.deepStrictEqual(custom.antiraid.youngKick, { enabled: true, days: 7 });
    assert.strictEqual(custom.antiraid.windowSeconds, 60);
}

// ---- young accounts during a raid ----

async function youngKickedDuringRaid() {
    reset();
    const guild = setup({ antiraid: { youngKick: { enabled: true, days: 7 } } });
    await joinMany(guild, 10, T0);
    const raid = RaidService.activeRaid(guild.id);
    const young = newcomer(guild, { ageDays: 2 });
    const { raid: during } = await RaidService.onJoin(guild, young, T0 + 20_000);
    assert.strictEqual(await RaidService.screenYoung(guild, young, during, T0 + 20_000), 'kicked');
    assert.match(young.kicked, /Антирейд/);
    assert.strictEqual(young.dms.length, 1);
    assert.match(young.dms[0], /временно закрыт/);
    assert.ok(logged.some(e => e.action === 'antiraid.young_kicked' && e.targetIds?.includes(young.id) && e.details.raidId === raid.id));
}

async function youngNotKickedWithoutRaid() {
    reset();
    const guild = setup({ antiraid: { youngKick: { enabled: true, days: 7 } } });
    const young = newcomer(guild, { ageDays: 1 });
    const { raid } = await RaidService.onJoin(guild, young, T0);
    assert.strictEqual(await RaidService.screenYoung(guild, young, raid, T0), 'skipped');
    assert.strictEqual(young.kicked, null);
}

async function youngKickOff() {
    reset();
    const guild = setup();
    await joinMany(guild, 10, T0);
    const young = newcomer(guild, { ageDays: 1 });
    const { raid } = await RaidService.onJoin(guild, young, T0 + 20_000);
    assert.strictEqual(await RaidService.screenYoung(guild, young, raid, T0 + 20_000), 'skipped', 'off by default');
    assert.strictEqual(young.kicked, null);
}

async function oldAccountStays() {
    reset();
    const guild = setup({ antiraid: { youngKick: { enabled: true, days: 7 } } });
    await joinMany(guild, 10, T0);
    const old = newcomer(guild, { ageDays: 8 });
    const { raid } = await RaidService.onJoin(guild, old, T0 + 20_000);
    assert.strictEqual(await RaidService.screenYoung(guild, old, raid, T0 + 20_000), 'skipped');
    assert.strictEqual(old.kicked, null);
}

async function dmClosedStillKicks() {
    reset();
    const guild = setup({ antiraid: { youngKick: { enabled: true, days: 7 } } });
    await joinMany(guild, 10, T0);
    const young = newcomer(guild, { ageDays: 1 });
    young.send = async () => { throw Object.assign(new Error('Cannot send messages to this user'), { code: 50007 }); };
    const { raid } = await RaidService.onJoin(guild, young, T0 + 20_000);
    assert.strictEqual(await RaidService.screenYoung(guild, young, raid, T0 + 20_000), 'kicked');
    assert.ok(young.kicked);
}

async function kickFailsQuietly() {
    reset();
    const guild = setup({ antiraid: { youngKick: { enabled: true, days: 7 } } });
    await joinMany(guild, 10, T0);
    const young = newcomer(guild, { ageDays: 1 });
    young.kick = async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); };
    const { raid } = await RaidService.onJoin(guild, young, T0 + 20_000);
    assert.strictEqual(await RaidService.screenYoung(guild, young, raid, T0 + 20_000), 'failed');
}

async function wiring() {
    reset();
    const antiraidModule = require('../src/modules/antiraid');
    const { EventEmitter } = require('node:events');
    const { Events } = require('discord.js');
    const client = new EventEmitter();
    antiraidModule.register(client);
    const guild = setup({ antiraid: { joins: 3, youngKick: { enabled: true, days: 7 } } });
    const members = [newcomer(guild), newcomer(guild), newcomer(guild, { ageDays: 1 })];
    for (const member of members) {
        member.guild = guild;
        await antiraidModule.handleJoin(member);
    }
    assert.ok(RaidService.activeRaid(guild.id), 'joins reach the detector');
    assert.ok(members[2].kicked, 'the young one that filled the wave is screened too');
    assert.ok(client.listenerCount(Events.GuildMemberAdd) >= 1);
    assert.ok(client.listenerCount(Events.MessageCreate) >= 1, 'messages reach the antispam');
}

async function boostersAndModsNeverKicked() {
    reset();
    const { PermissionFlagsBits } = require('discord.js');
    const guild = setup({ antiraid: { youngKick: { enabled: true, days: 7 } } });
    await joinMany(guild, 10, T0);
    const booster = newcomer(guild, { ageDays: 1 });
    booster.premiumSince = new Date(T0);
    const passHolder = newcomer(guild, { ageDays: 1 });
    require('../src/modules/boosters/BoosterPassService').index.add(`${guild.id}:${passHolder.id}`);
    const markerHolder = newcomer(guild, { ageDays: 1 });
    settingsOf(guild).boosterRoleId = '500000000000000099';
    markerHolder.roles.cache.set('500000000000000099', { id: '500000000000000099' });
    const mod = newcomer(guild, { ageDays: 1 });
    mod.permissions = { has: flag => flag === PermissionFlagsBits.ManageMessages };
    for (const member of [booster, passHolder, markerHolder, mod]) {
        const { raid } = await RaidService.onJoin(guild, member, T0 + 20_000);
        assert.strictEqual(await RaidService.screenYoung(guild, member, raid, T0 + 20_000), 'skipped', member.id);
        assert.strictEqual(member.kicked, null);
    }
}

async function approvedInWaveNotKicked() {
    reset();
    const antiraidModule = require('../src/modules/antiraid');
    const UNV = '500000000000000001';
    const guild = setup({ antiraid: { joins: 3, youngKick: { enabled: true, days: 7 } } });
    settingsOf(guild).unverifiedRoleId = UNV;
    settingsOf(guild).femaleRoleId = '500000000000000003';
    const early = newcomer(guild, { ageDays: 1 }); // young, but a moderator already let them in
    early.roles.cache.set('500000000000000003', { id: '500000000000000003' });
    const others = [newcomer(guild), newcomer(guild)];
    others.forEach(m => m.roles.cache.set(UNV, { id: UNV }));
    for (const member of [early, ...others]) {
        member.guild = guild;
        await antiraidModule.handleJoin(member);
    }
    assert.ok(RaidService.activeRaid(guild.id));
    assert.strictEqual(early.kicked, null, 'already let in: not kicked when the raid is noticed later');
}

async function openServerTrickleEnds() {
    reset();
    const guild = setup({ antiraid: { autoLockdown: false } });
    await joinMany(guild, 10, T0);
    const raid = RaidService.activeRaid(guild.id);
    // The server stays open: ordinary people keep coming, one every 5 minutes
    const ordinary = [];
    for (let i = 1; i <= 6; i++) {
        const member = newcomer(guild);
        ordinary.push(member);
        await RaidService.onJoin(guild, member, T0 + i * 5 * 60_000);
        await RaidService.tick(guild, T0 + i * 5 * 60_000 + 1000);
    }
    assert.strictEqual(RaidService.activeRaid(guild.id), null, 'the raid ends: a trickle is not a wave');
    assert.ok(ordinary.every(member => !raids.get(raid.id).memberIds.includes(member.id)), 'ordinary joiners are not in the wave');
}

async function secondRaidUnderOurLockdown() {
    reset();
    const guild = setup({ antiraid: { autoUnlockMinutes: 30 } });
    await joinMany(guild, 10, T0);
    await RaidService.tick(guild, T0 + 20 * 60_000); // first raid over, our Lockdown still on
    await joinMany(guild, 10, T0 + 25 * 60_000); // somehow another wave (vanity link)
    const second = RaidService.activeRaid(guild.id);
    assert.strictEqual(second.lockdownByUs, true, 'our Lockdown is still ours');
    await RaidService.tick(guild, T0 + 25 * 60_000 + 9000 + 10 * 60_000);
    await RaidService.tick(guild, T0 + 25 * 60_000 + 9000 + 40 * 60_000);
    assert.strictEqual(settingsOf(guild).lockdownState.active, false, 'auto-unlock still happens');
}

async function youngScreenedOnOpenServer() {
    reset();
    const antiraidModule = require('../src/modules/antiraid');
    const guild = setup({ antiraid: { autoLockdown: false, youngKick: { enabled: true, days: 7 } } });
    await joinMany(guild, 10, T0);
    const young = newcomer(guild, { ageDays: 1 });
    young.guild = guild;
    await antiraidModule.handleJoin(young); // a single join while the raid is on: not the wave, still screened
    assert.ok(young.kicked, 'a young account during a raid is kept out even if the server is open');
}

async function noUnverifiedRoleStillScreened() {
    reset();
    const antiraidModule = require('../src/modules/antiraid');
    const guild = setup({ antiraid: { joins: 3, youngKick: { enabled: true, days: 7 } } });
    settingsOf(guild).unverifiedRoleId = '500000000000000001';
    settingsOf(guild).maleRoleId = '500000000000000002';
    // The queue role came late (or is not handed out here): no role yet is not «let in»
    const early = newcomer(guild, { ageDays: 1 });
    const approved = newcomer(guild, { ageDays: 1 });
    approved.roles.cache.set('500000000000000002', { id: '500000000000000002' });
    const last = newcomer(guild);
    for (const member of [early, approved, last]) {
        member.guild = guild;
        await antiraidModule.handleJoin(member);
    }
    assert.ok(early.kicked, 'no @unverified yet: still screened');
    assert.strictEqual(approved.kicked, null, 'given the gender role: let in, left alone');
}

const tests = {
    youngScreenedOnOpenServer, noUnverifiedRoleStillScreened,
    boostersAndModsNeverKicked, approvedInWaveNotKicked, openServerTrickleEnds, secondRaidUnderOurLockdown,
    wiring, settingsDefaults, detectsWave, sameUserOnce, slowJoinsNoRaid, botsNotCounted, disabledDoesNothing, customThreshold,
    noAutoLockdown, humanLockdownKept, appendsDuringRaid, endsAfterQuiet, autoUnlock, noUnlockOfLaterHumanLockdown,
    noRelockAfterManualOff, retryFailedLockdown, storageDownStillActs, wholeWaveScreened, newRaidAfterEnd, alertChannel, restartKeepsRaid, isolation,
    youngKickedDuringRaid, youngNotKickedWithoutRaid, youngKickOff, oldAccountStays, dmClosedStillKicks, kickFailsQuietly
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
    console.log('antiraid: all passed');
})();
