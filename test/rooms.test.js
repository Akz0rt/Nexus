// Standalone test (no test framework configured): run with `node test/rooms.test.js`
// Private rooms: a member creates a hidden voice room and lets friends in by a code; wrong
// codes are throttled; one open room per creator; nothing is left half-made.

const assert = require('assert');
const { ChannelType, PermissionFlagsBits } = require('discord.js');

const AuditLogService = require('../src/services/AuditLogService');
const logs = [];
AuditLogService.log = async entry => { logs.push(entry); return entry; };
const RoomService = require('../src/modules/rooms/RoomService');
const VoiceService = require('../src/modules/voice/VoiceService');
const { makeGuild, makeChannel, makeMember } = require('./fake-voice-guild');

// ---- in-memory storage ----
const docs = new Map();
const key = (guildId, id) => `${guildId}/${id}`;
RoomService.initialize = async () => {};
RoomService.readDoc = async (guildId, id) => (docs.has(key(guildId, id)) ? structuredClone(docs.get(key(guildId, id))) : null);
RoomService.writeDoc = async doc => { docs.set(key(doc.guildId, doc.id), structuredClone(doc)); return doc; };
RoomService.queryOpen = async guildId => [...docs.values()]
    .filter(doc => doc.guildId === guildId && doc.kind === 'room' && doc.status === 'open')
    .map(doc => structuredClone(doc));

const CATEGORY = '800000000000000001';
const OTHER_VOICE = '800000000000000002';
const CREATOR = '200000000000000001';
const FRIEND = '200000000000000002';
const STRANGER = '200000000000000003';
const SECOND = '200000000000000004';
const T0 = Date.parse('2026-12-22T18:00:00Z');

function setup({ guildId = '900000000000000009', botPerms = () => true } = {}) {
    const guild = makeGuild();
    guild.id = guildId;
    guild.roles.everyone.id = guildId;
    makeChannel(guild, { id: CATEGORY, name: 'Комнаты', type: ChannelType.GuildCategory, perms: (memberId, flag) => (memberId === 'bot' ? botPerms(flag) : true) });
    makeChannel(guild, { id: OTHER_VOICE, name: 'Общий' });
    const members = {
        creator: makeMember(guild, CREATOR),
        friend: makeMember(guild, FRIEND),
        stranger: makeMember(guild, STRANGER),
        second: makeMember(guild, SECOND)
    };
    return { guild, ...members };
}

async function enable(guild) {
    await RoomService.writeDoc({ id: 'settings', guildId: guild.id, kind: 'settings', enabled: true, categoryId: CATEGORY });
}

function reset() {
    docs.clear();
    logs.length = 0;
    RoomService.open.clear();
    RoomService.loaded.clear();
    RoomService.attempts.clear();
}

async function disabled() {
    reset();
    const { guild, creator } = setup();
    assert.strictEqual((await RoomService.create(guild, creator, {})).code, 'rooms_disabled');
    await RoomService.writeDoc({ id: 'settings', guildId: guild.id, kind: 'settings', enabled: true, categoryId: null });
    assert.strictEqual((await RoomService.create(guild, creator, {})).code, 'category_missing');
    assert.strictEqual(guild.channels.created.length, 0);
}

async function creates() {
    reset();
    const { guild, creator } = setup();
    await enable(guild);
    const result = await RoomService.create(guild, creator, { name: '', limit: '5' });
    assert.ok(result.ok, JSON.stringify(result));
    const { room } = result;
    const channel = guild.channels.cache.get(room.channelId);
    assert.strictEqual(channel.name, `🔒 Комната name-${CREATOR}`);
    assert.strictEqual(channel.parentId, CATEGORY);
    assert.strictEqual(channel.type, ChannelType.GuildVoice);
    assert.strictEqual(channel.userLimit, 5);
    const everyone = channel.permissionOverwrites.cache.get(guild.id);
    assert.ok(everyone.deny.has(PermissionFlagsBits.ViewChannel) && everyone.deny.has(PermissionFlagsBits.Connect), 'hidden from everyone');
    const own = channel.permissionOverwrites.cache.get(CREATOR);
    for (const flag of ['ViewChannel', 'Connect', 'Speak']) assert.ok(own.allow.has(PermissionFlagsBits[flag]), `creator may ${flag}`);
    const bot = channel.permissionOverwrites.cache.get('bot');
    for (const flag of ['ViewChannel', 'Connect', 'ManageChannels', 'MoveMembers', 'SendMessages', 'ReadMessageHistory']) assert.ok(bot.allow.has(PermissionFlagsBits[flag]), `bot may ${flag}`);
    assert.match(room.code, /^[A-HJ-NP-Z2-9]{6}$/);
    assert.deepStrictEqual(room.memberIds, [CREATOR]);
    assert.strictEqual(room.ownerId, CREATOR);
    assert.strictEqual(room.createdBy, CREATOR);
    assert.strictEqual(room.status, 'open');
    assert.strictEqual(room.emptySince, room.createdAt);
    assert.strictEqual(channel.sent.length, 1, 'control card in the room chat');
    assert.strictEqual(room.controlMessageId, channel.sent[0].id);
    assert.ok(docs.has(key(guild.id, room.id)), 'stored');
    assert.ok(logs.some(entry => entry.action === 'room.created' && entry.actorId === CREATOR));
}

async function namedRoom() {
    reset();
    const { guild, creator } = setup();
    await enable(guild);
    const { room } = await RoomService.create(guild, creator, { name: '  Пятничный рейд  ' });
    assert.strictEqual(guild.channels.cache.get(room.channelId).name, '🔒 Пятничный рейд');
    assert.strictEqual(guild.channels.cache.get(room.channelId).userLimit, 0);
}

async function validation() {
    reset();
    const { guild, creator } = setup();
    await enable(guild);
    for (const limit of ['1', '100', 'x', '2.5']) {
        const result = await RoomService.create(guild, creator, { limit });
        assert.strictEqual(result.code, 'invalid_limit', `limit ${limit}`);
    }
    for (const name of ['заходи discord.gg/x', 'для <@1>', '@everyone', 'а'.repeat(41)]) {
        const result = await RoomService.create(guild, creator, { name });
        assert.strictEqual(result.code, 'invalid_name', `name ${name}`);
    }
    assert.strictEqual(guild.channels.created.length, 0);
}

async function oneRoom() {
    reset();
    const { guild, creator } = setup();
    await enable(guild);
    const first = await RoomService.create(guild, creator, {});
    const second = await RoomService.create(guild, creator, {});
    assert.strictEqual(second.code, 'already_has_room');
    assert.strictEqual(second.room.id, first.room.id);
    assert.strictEqual(guild.channels.created.length, 1);
}

async function doubleCreate() {
    reset();
    const { guild, creator } = setup();
    await enable(guild);
    const [a, b] = await Promise.all([RoomService.create(guild, creator, {}), RoomService.create(guild, creator, {})]);
    assert.strictEqual(guild.channels.created.length, 1, 'one room for two quick presses');
    assert.ok(a.ok !== b.ok, 'one created, one refused');
}

async function botCannot() {
    reset();
    const { guild, creator } = setup({ botPerms: flag => flag !== PermissionFlagsBits.ManageRoles });
    await enable(guild);
    assert.strictEqual((await RoomService.create(guild, creator, {})).code, 'bot_cannot_create');
    assert.strictEqual(guild.channels.created.length, 0);

    // Discord refuses anyway (missing access somewhere): same answer, nothing made
    reset();
    const other = setup();
    await enable(other.guild);
    other.guild.channels.failCreate = Object.assign(new Error('Missing Permissions'), { code: 50013 });
    assert.strictEqual((await RoomService.create(other.guild, other.creator, {})).code, 'bot_cannot_create');
}

async function halfMade() {
    reset();
    const { guild, creator } = setup();
    await enable(guild);
    const originalCreate = guild.channels.create;
    guild.channels.create = async options => {
        const channel = await originalCreate(options);
        channel.failSend = Object.assign(new Error('Missing Access'), { code: 50001 });
        return channel;
    };
    const result = await RoomService.create(guild, creator, {});
    assert.strictEqual(result.ok, false);
    assert.ok(guild.channels.created[0].channel.deleted, 'the channel is removed again');
    assert.strictEqual((await RoomService.queryOpen(guild.id)).length, 0, 'no open record');
    assert.strictEqual(RoomService.isPrivateRoom(guild.id, guild.channels.created[0].channel.id), false);
    // Not stuck: the next attempt works
    guild.channels.create = originalCreate;
    assert.ok((await RoomService.create(guild, creator, {})).ok);
}

async function join() {
    reset();
    const { guild, creator, friend } = setup();
    await enable(guild);
    const { room } = await RoomService.create(guild, creator, {});
    const typed = ` ${room.code.toLowerCase().slice(0, 3)} ${room.code.toLowerCase().slice(3)} `;
    const result = await RoomService.join(guild, friend, typed, T0);
    assert.ok(result.ok, JSON.stringify(result));
    assert.strictEqual(result.already, false);
    assert.strictEqual(result.room.id, room.id);
    const channel = guild.channels.cache.get(room.channelId);
    const access = channel.permissionOverwrites.cache.get(FRIEND);
    for (const flag of ['ViewChannel', 'Connect', 'Speak']) assert.ok(access.allow.has(PermissionFlagsBits[flag]), `friend may ${flag}`);
    assert.deepStrictEqual(docs.get(key(guild.id, room.id)).memberIds, [CREATOR, FRIEND]);
    assert.strictEqual(logs.filter(entry => entry.action === 'room.joined').length, 1);

    const again = await RoomService.join(guild, friend, room.code, T0);
    assert.ok(again.ok && again.already);
    assert.strictEqual(logs.filter(entry => entry.action === 'room.joined').length, 1, 'no second log');

    const own = await RoomService.join(guild, creator, room.code, T0);
    assert.ok(own.ok && own.already, 'the creator already has access');
}

async function attempts() {
    reset();
    const { guild, creator, stranger } = setup();
    await enable(guild);
    const { room } = await RoomService.create(guild, creator, {});
    const wrong = room.code === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA';
    for (let i = 0; i < 3; i++) {
        assert.strictEqual((await RoomService.join(guild, stranger, wrong, T0 + i * 1000)).code, 'bad_code');
    }
    const blocked = await RoomService.join(guild, stranger, room.code, T0 + 5000);
    assert.strictEqual(blocked.code, 'too_many_attempts', 'even the right code waits');
    assert.ok(blocked.retryMinutes >= 1 && blocked.retryMinutes <= 10);
    const later = await RoomService.join(guild, stranger, room.code, T0 + 10 * 60 * 1000 + 3000);
    assert.ok(later.ok, 'the pause ends');
}

async function isolation() {
    reset();
    const a = setup({ guildId: '900000000000000001' });
    const b = setup({ guildId: '900000000000000002' });
    await enable(a.guild);
    await enable(b.guild);
    const { room } = await RoomService.create(a.guild, a.creator, {});
    assert.strictEqual((await RoomService.join(b.guild, b.friend, room.code, T0)).code, 'bad_code');
    assert.strictEqual(RoomService.isPrivateRoom(b.guild.id, room.channelId), false);
}

async function cache() {
    reset();
    const { guild, creator, friend, stranger } = setup();
    await enable(guild);
    const { room } = await RoomService.create(guild, creator, {});
    await RoomService.join(guild, friend, room.code, T0);
    assert.strictEqual(RoomService.isPrivateRoom(guild.id, room.channelId), true);
    assert.strictEqual(RoomService.isPrivateRoom(guild.id, OTHER_VOICE), false);
    assert.strictEqual(RoomService.hasAccess(guild.id, room.channelId, FRIEND), true);
    assert.strictEqual(RoomService.hasAccess(guild.id, room.channelId, STRANGER), false);
    assert.strictEqual(RoomService.hasAccess(guild.id, OTHER_VOICE, STRANGER), null);
    assert.strictEqual(RoomService.roomByChannel(guild.id, room.channelId).id, room.id);
    assert.strictEqual(stranger.id, STRANGER);

    // A fresh start reads open rooms back from storage
    RoomService.open.clear();
    RoomService.loaded.clear();
    await RoomService.load(guild.id);
    assert.strictEqual(RoomService.hasAccess(guild.id, room.channelId, FRIEND), true);
}

async function codes() {
    const taken = new Set(['AAAAAA']);
    let calls = 0;
    const code = RoomService.generateCode(taken, n => (calls++ < 6 ? 0 : Math.floor(n / 2)));
    assert.notStrictEqual(code, 'AAAAAA', 'a taken code is not reused');
    assert.match(code, /^[A-HJ-NP-Z2-9]{6}$/);

    // Codes come from the crypto generator, not Math.random (whose output can be predicted)
    const original = Math.random;
    Math.random = () => 0;
    try {
        const seen = new Set(Array.from({ length: 20 }, () => RoomService.generateCode(new Set())));
        assert.ok(seen.size > 1, 'Math.random does not decide the code');
    } finally {
        Math.random = original;
    }
}

async function settings() {
    reset();
    const { guild, creator } = setup();
    assert.deepStrictEqual(await RoomService.getSettings(guild.id), { enabled: false, categoryId: null });
    const manager = makeMember(guild, '200000000000000009', { perms: flag => flag === PermissionFlagsBits.ManageChannels });
    assert.strictEqual((await RoomService.saveSettings(guild, { enabled: true, categoryId: CATEGORY }, creator, 'panel')).code, 'forbidden');
    assert.strictEqual((await RoomService.saveSettings(guild, { enabled: true, categoryId: OTHER_VOICE }, manager, 'panel')).code, 'category_not_found');
    const saved = await RoomService.saveSettings(guild, { enabled: true, categoryId: CATEGORY }, manager, 'panel');
    assert.ok(saved.ok);
    assert.deepStrictEqual(saved.settings, { enabled: true, categoryId: CATEGORY });
    assert.deepStrictEqual(await RoomService.getSettings(guild.id), { enabled: true, categoryId: CATEGORY });
    assert.ok(logs.some(entry => entry.action === 'room.settings_updated'));
}

// ---- people walking in and out of a room (as Discord + the voice module see it) ----
function enter(guild, member, channelId, at) {
    if (member.voice.channelId) guild.channels.cache.get(member.voice.channelId)?.members.delete(member.id);
    member.voice.channelId = channelId;
    guild.channels.cache.get(channelId).members.set(member.id, member);
    VoiceService.noteChannel(guild.id, member.id, channelId, at);
}

function leave(guild, member) {
    guild.channels.cache.get(member.voice.channelId)?.members.delete(member.id);
    member.voice.channelId = null;
    VoiceService.noteChannel(guild.id, member.id, null);
}

async function roomWithFriends() {
    reset();
    const ctx = setup();
    await enable(ctx.guild);
    const { room } = await RoomService.create(ctx.guild, ctx.creator, {});
    await RoomService.join(ctx.guild, ctx.friend, room.code, T0);
    await RoomService.join(ctx.guild, ctx.second, room.code, T0);
    return { ...ctx, room, channel: ctx.guild.channels.cache.get(room.channelId) };
}

const current = (guild, room) => RoomService.roomsOf(guild.id).get(room.id);

async function changeCode() {
    const { guild, creator, stranger, room, channel } = await roomWithFriends();
    const editsBefore = channel.sent[0].edits.length;
    const result = await RoomService.changeCode(guild, room.id, creator);
    assert.ok(result.ok, JSON.stringify(result));
    assert.notStrictEqual(result.room.code, room.code);
    assert.strictEqual((await RoomService.join(guild, stranger, room.code, T0)).code, 'bad_code', 'the old code no longer works');
    assert.ok((await RoomService.join(guild, stranger, result.room.code, T0)).ok, 'the new one does');
    assert.ok(logs.some(entry => entry.action === 'room.code_changed'));
    assert.ok(channel.sent[0].edits.length > editsBefore, 'the control card shows the new code');
    assert.match(JSON.stringify(channel.sent[0].payload.components[0].toJSON()), new RegExp(current(guild, room).code));
    assert.strictEqual((await RoomService.changeCode(guild, 'nope', creator)).code, 'room_not_found');
}

async function notOwner() {
    const { guild, friend, room } = await roomWithFriends();
    const before = structuredClone(current(guild, room));
    assert.strictEqual((await RoomService.changeCode(guild, room.id, friend)).code, 'not_owner');
    assert.strictEqual((await RoomService.kick(guild, room.id, friend, SECOND)).code, 'not_owner');
    assert.deepStrictEqual(current(guild, room), before, 'nothing changed');
}

async function kickRecodes() {
    const { guild, creator, friend, room, channel } = await roomWithFriends();
    enter(guild, friend, channel.id, T0);
    const result = await RoomService.kick(guild, room.id, creator, FRIEND);
    assert.ok(result.ok, JSON.stringify(result));
    assert.ok(!result.room.memberIds.includes(FRIEND));
    assert.ok(!channel.permissionOverwrites.cache.has(FRIEND), 'access taken away');
    assert.strictEqual(friend.voice.channelId, null, 'disconnected');
    assert.notStrictEqual(result.room.code, room.code, 're-coded');
    assert.strictEqual((await RoomService.join(guild, friend, room.code, T0)).code, 'bad_code', 'the old code does not bring them back');
    assert.ok(logs.some(entry => entry.action === 'room.kicked' && entry.details.targetId === FRIEND));
    assert.strictEqual((await RoomService.kick(guild, room.id, creator, STRANGER)).code, 'not_in_room');
    assert.strictEqual((await RoomService.kick(guild, room.id, creator, CREATOR)).code, 'cannot_kick_self');
}

async function handOver() {
    const { guild, creator, friend, second, room, channel } = await roomWithFriends();
    enter(guild, creator, channel.id, T0);
    await RoomService.onVoiceState(guild, null, channel.id, CREATOR, T0);
    enter(guild, second, channel.id, T0 + 60_000); // Second has been inside longer than Friend
    await RoomService.onVoiceState(guild, null, channel.id, SECOND, T0 + 60_000);
    enter(guild, friend, channel.id, T0 + 120_000);
    await RoomService.onVoiceState(guild, null, channel.id, FRIEND, T0 + 120_000);
    const editsBefore = channel.sent[0].edits.length;

    leave(guild, creator);
    await RoomService.onVoiceState(guild, channel.id, null, CREATOR, T0 + 180_000);
    assert.strictEqual(current(guild, room).ownerId, SECOND, 'the one inside the longest');
    assert.ok(channel.sent[0].edits.length > editsBefore, 'card shows the new owner');
    assert.ok((await RoomService.changeCode(guild, room.id, second)).ok, 'the new owner can act');

    enter(guild, creator, channel.id, T0 + 240_000);
    await RoomService.onVoiceState(guild, null, channel.id, CREATOR, T0 + 240_000);
    assert.strictEqual(current(guild, room).ownerId, SECOND, 'stays with the new owner');
    assert.strictEqual(current(guild, room).createdBy, CREATOR);
}

async function emptySince() {
    const { guild, friend, room, channel } = await roomWithFriends();
    enter(guild, friend, channel.id, T0);
    await RoomService.onVoiceState(guild, null, channel.id, FRIEND, T0);
    assert.strictEqual(current(guild, room).emptySince, null);
    leave(guild, friend);
    await RoomService.onVoiceState(guild, channel.id, null, FRIEND, T0 + 30_000);
    assert.strictEqual(current(guild, room).emptySince, new Date(T0 + 30_000).toISOString());
    assert.strictEqual(docs.get(key(guild.id, room.id)).emptySince, new Date(T0 + 30_000).toISOString(), 'stored for a restart');
    // A bot alone does not count as someone inside
    const music = makeMember(guild, '200000000000000077', { bot: true });
    enter(guild, music, channel.id, T0 + 40_000);
    await RoomService.onVoiceState(guild, null, channel.id, music.id, T0 + 40_000);
    assert.strictEqual(current(guild, room).emptySince, new Date(T0 + 30_000).toISOString());
}

async function emptyCloses() {
    reset();
    const { guild, creator } = setup();
    await enable(guild);
    const { room } = await RoomService.create(guild, creator, {});
    const created = Date.parse(room.createdAt);
    await RoomService.sweep(guild, created + 4 * 60_000);
    assert.ok(RoomService.isPrivateRoom(guild.id, room.channelId), 'still there after 4 min');
    await RoomService.sweep(guild, created + 5 * 60_000);
    assert.strictEqual(RoomService.isPrivateRoom(guild.id, room.channelId), false, 'gone after 5 min');
    assert.ok(guild.channels.created[0].channel.deleted, 'channel deleted');
    const stored = docs.get(key(guild.id, room.id));
    assert.strictEqual(stored.status, 'closed');
    assert.strictEqual(stored.closeReason, 'empty');
    assert.strictEqual(stored.ttl, 604800);
    assert.ok(logs.some(entry => entry.action === 'room.closed' && entry.details.reason === 'empty'));
}

async function occupiedStays() {
    const { guild, friend, room, channel } = await roomWithFriends();
    enter(guild, friend, channel.id, T0);
    await RoomService.onVoiceState(guild, null, channel.id, FRIEND, T0);
    await RoomService.sweep(guild, Date.parse(room.createdAt) + 60 * 60_000);
    assert.ok(RoomService.isPrivateRoom(guild.id, room.channelId));
    assert.strictEqual(channel.deleted, false);
}

async function manualDelete() {
    const { guild, room, channel } = await roomWithFriends();
    let deletes = 0;
    channel.delete = async () => { deletes++; };
    guild.channels.cache.delete(channel.id);
    await RoomService.onChannelDeleted(guild, channel.id);
    assert.strictEqual(RoomService.isPrivateRoom(guild.id, room.channelId), false);
    assert.strictEqual(deletes, 0, 'already gone: not deleted again');
    assert.strictEqual(docs.get(key(guild.id, room.id)).closeReason, 'deleted');
    await RoomService.onChannelDeleted(guild, OTHER_VOICE); // an ordinary channel: nothing happens
}

async function restart() {
    reset();
    const { guild } = setup();
    await enable(guild);
    const gone = makeChannel(guild, { id: '700000000000999001', name: '🔒 Пропал' });
    const quiet = makeChannel(guild, { id: '700000000000999002', name: '🔒 Тихая' });
    guild.channels.cache.delete(gone.id); // deleted while the bot was down
    const base = { guildId: guild.id, kind: 'room', createdBy: CREATOR, ownerId: CREATOR, memberIds: [CREATOR], userLimit: 0, createdAt: new Date(T0 - 3600_000).toISOString(), status: 'open', controlMessageId: null };
    await RoomService.writeDoc({ ...base, id: 'r-gone', channelId: gone.id, name: gone.name, code: 'AAAAAA', emptySince: null });
    await RoomService.writeDoc({ ...base, id: 'r-quiet', channelId: quiet.id, name: quiet.name, code: 'BBBBBB', emptySince: null, createdBy: FRIEND, ownerId: FRIEND, memberIds: [FRIEND] });

    await RoomService.load(guild.id);
    await RoomService.sweep(guild, T0);
    assert.strictEqual(docs.get(key(guild.id, 'r-gone')).status, 'closed');
    assert.strictEqual(docs.get(key(guild.id, 'r-gone')).closeReason, 'deleted');
    assert.strictEqual(docs.get(key(guild.id, 'r-quiet')).emptySince, new Date(T0).toISOString(), 'counting starts at the restart');
    await RoomService.sweep(guild, T0 + 4 * 60_000);
    assert.ok(RoomService.isPrivateRoom(guild.id, quiet.id));
    await RoomService.sweep(guild, T0 + 5 * 60_000);
    assert.strictEqual(RoomService.isPrivateRoom(guild.id, quiet.id), false);
    assert.ok(quiet.deleted);
}

async function adminClose() {
    const { guild, creator, room } = await roomWithFriends();
    assert.strictEqual((await RoomService.adminClose(guild, room.id, creator, 'panel')).code, 'forbidden');
    const manager = makeMember(guild, '200000000000000009', { perms: flag => flag === PermissionFlagsBits.ManageChannels });
    assert.strictEqual((await RoomService.adminClose(guild, 'nope', manager, 'panel')).code, 'room_not_found');
    assert.ok((await RoomService.adminClose(guild, room.id, manager, 'panel')).ok);
    assert.strictEqual(docs.get(key(guild.id, room.id)).closeReason, 'admin');
    assert.ok(logs.some(entry => entry.action === 'room.closed' && entry.actorId === manager.id && entry.source === 'panel'));
    // The creator may make a new one now: only open rooms count
    assert.ok((await RoomService.create(guild, creator, {})).ok);
}

async function listOpen() {
    const { guild, friend, room, channel } = await roomWithFriends();
    enter(guild, friend, channel.id, T0);
    const list = RoomService.listOpen(guild);
    assert.deepStrictEqual(list, [{
        id: room.id, name: channel.name, channelId: channel.id, ownerId: CREATOR, ownerName: `name-${CREATOR}`,
        inside: 1, accessCount: 3, createdAt: room.createdAt
    }]);
}

// ---- review fixes ----
async function closeDeleteFails() {
    const { guild, creator, room, channel } = await roomWithFriends();
    const manager = makeMember(guild, '200000000000000009', { perms: flag => flag === PermissionFlagsBits.ManageChannels });
    channel.delete = async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); };
    const result = await RoomService.adminClose(guild, room.id, manager, 'panel');
    assert.strictEqual(result.code, 'failed', 'the panel hears it did not work');
    assert.ok(RoomService.isPrivateRoom(guild.id, room.channelId), 'still managed: retried by the next sweep');
    assert.strictEqual(docs.get(key(guild.id, room.id)).status, 'open');
    await RoomService.sweep(guild, Date.parse(room.createdAt) + 10 * 60_000);
    assert.ok(RoomService.isPrivateRoom(guild.id, room.channelId), 'a failing sweep keeps it too');
    // The channel turns out to be gone already: that counts as closed
    channel.delete = async () => { throw Object.assign(new Error('Unknown Channel'), { code: 10003 }); };
    assert.ok((await RoomService.adminClose(guild, room.id, manager, 'panel')).ok);
    assert.strictEqual(RoomService.isPrivateRoom(guild.id, room.channelId), false);
    assert.strictEqual(creator.id, CREATOR);
}

async function unavailableGuild() {
    const { guild, room } = await roomWithFriends();
    guild.available = false;
    const saved = guild.channels.cache;
    guild.channels.cache = new (saved.constructor)(); // an outage: Discord sent no channels
    await RoomService.sweep(guild, Date.now() + 60 * 60_000);
    guild.channels.cache = saved;
    guild.available = true;
    assert.ok(RoomService.isPrivateRoom(guild.id, room.channelId), 'not closed as deleted during an outage');
    assert.strictEqual(docs.get(key(guild.id, room.id)).status, 'open');
}

async function kickOverwriteFails() {
    const { guild, creator, room, channel } = await roomWithFriends();
    channel.permissionOverwrites.delete = async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); };
    const result = await RoomService.kick(guild, room.id, creator, FRIEND);
    assert.strictEqual(result.code, 'failed');
    assert.ok(current(guild, room).memberIds.includes(FRIEND), 'still listed, so the owner can retry');
    assert.strictEqual(current(guild, room).code, room.code);
    // Already without an overwrite: the kick goes through
    channel.permissionOverwrites.delete = async () => { throw Object.assign(new Error('Unknown Overwrite'), { code: 10009 }); };
    assert.ok((await RoomService.kick(guild, room.id, creator, FRIEND)).ok);
}

async function botNeedsManageRolesOnServer() {
    reset();
    const { guild, creator } = setup();
    await enable(guild);
    // The category lets the bot do everything, but Manage Roles comes only from the category
    guild.members.me.permissions = { has: flag => flag !== PermissionFlagsBits.ManageRoles };
    try {
        assert.strictEqual((await RoomService.create(guild, creator, {})).code, 'bot_cannot_create');
        assert.strictEqual(guild.channels.created.length, 0);
    } finally {
        guild.members.me.permissions = { has: () => true };
    }
}

async function joinWriteFails() {
    reset();
    const { guild, creator, friend } = setup();
    await enable(guild);
    const { room } = await RoomService.create(guild, creator, {});
    const channel = guild.channels.cache.get(room.channelId);
    const write = RoomService.writeDoc;
    RoomService.writeDoc = async () => { throw new Error('Cosmos down'); };
    await assert.rejects(RoomService.join(guild, friend, room.code, T0));
    RoomService.writeDoc = write;
    assert.ok(!channel.permissionOverwrites.cache.has(FRIEND), 'no Discord access without the record');
    assert.ok(!current(guild, room).memberIds.includes(FRIEND));

    // Listed but the overwrite went missing (removed by hand): joining again restores it
    assert.ok((await RoomService.join(guild, friend, room.code, T0)).ok);
    channel.permissionOverwrites.cache.delete(FRIEND);
    const again = await RoomService.join(guild, friend, room.code, T0);
    assert.ok(again.ok && again.already);
    assert.ok(channel.permissionOverwrites.cache.get(FRIEND).allow.has(PermissionFlagsBits.Connect), 'access applied again');
}

async function concurrentLoad() {
    reset();
    const { guild } = setup();
    const query = RoomService.queryOpen;
    let queries = 0;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    RoomService.queryOpen = async guildId => { queries++; await gate; return query(guildId); };
    try {
        const both = Promise.all([RoomService.ensureLoaded(guild.id), RoomService.ensureLoaded(guild.id), RoomService.load(guild.id)]);
        release();
        await both;
        assert.strictEqual(queries, 1, 'one query for loads that overlap');
    } finally {
        RoomService.queryOpen = query;
    }
}

// ---- owner tools: mute, unmute, rename; the crown in the voice status ----
const statuses = [];
RoomService.pushVoiceStatus = async (guild, channelId, status) => { statuses.push({ channelId, status }); };

const speaks = (channel, id) => !channel.permissionOverwrites.cache.get(id).deny.has(PermissionFlagsBits.Speak);

async function muteUnmute() {
    const { guild, creator, friend, room, channel } = await roomWithFriends();
    const result = await RoomService.mute(guild, room.id, creator, FRIEND);
    assert.ok(result.ok, JSON.stringify(result));
    const own = channel.permissionOverwrites.cache.get(FRIEND);
    assert.ok(own.deny.has(PermissionFlagsBits.Speak), 'cannot speak in the room');
    assert.ok(own.allow.has(PermissionFlagsBits.ViewChannel) && own.allow.has(PermissionFlagsBits.Connect), 'still has access');
    assert.strictEqual(friend.voice.serverMute, false, 'no server-wide mute');
    assert.deepStrictEqual(current(guild, room).mutedIds, [FRIEND]);
    assert.ok(logs.some(entry => entry.action === 'room.muted' && entry.details.targetId === FRIEND));
    assert.match(JSON.stringify(channel.sent[0].payload.components[0].toJSON()), /заглушён 1/);
    assert.strictEqual((await RoomService.mute(guild, room.id, creator, FRIEND)).code, 'already_muted');
    assert.strictEqual((await RoomService.mute(guild, room.id, creator, CREATOR)).code, 'cannot_mute_self');
    assert.strictEqual((await RoomService.mute(guild, room.id, creator, STRANGER)).code, 'not_in_room');
    assert.strictEqual((await RoomService.mute(guild, room.id, friend, SECOND)).code, 'not_owner');

    const back = await RoomService.unmute(guild, room.id, creator, FRIEND);
    assert.ok(back.ok, JSON.stringify(back));
    assert.ok(speaks(channel, FRIEND), 'can speak again');
    assert.ok(channel.permissionOverwrites.cache.get(FRIEND).allow.has(PermissionFlagsBits.Speak));
    assert.deepStrictEqual(current(guild, room).mutedIds, []);
    assert.ok(logs.some(entry => entry.action === 'room.unmuted' && entry.details.targetId === FRIEND));
    assert.strictEqual((await RoomService.unmute(guild, room.id, creator, FRIEND)).code, 'not_muted');
    assert.strictEqual((await RoomService.unmute(guild, room.id, friend, FRIEND)).code, 'not_owner');
}

async function mutedStaysMutedOnCode() {
    const { guild, creator, friend, room, channel } = await roomWithFriends();
    await RoomService.mute(guild, room.id, creator, FRIEND);
    const again = await RoomService.join(guild, friend, current(guild, room).code, T0);
    assert.ok(again.ok && again.already);
    assert.ok(!speaks(channel, FRIEND), 'entering the code again does not give the voice back');
}

async function kickClearsMute() {
    const { guild, creator, room } = await roomWithFriends();
    await RoomService.mute(guild, room.id, creator, FRIEND);
    await RoomService.kick(guild, room.id, creator, FRIEND);
    assert.deepStrictEqual(current(guild, room).mutedIds, []);
}

async function muteFails() {
    const { guild, creator, room, channel } = await roomWithFriends();
    const edit = channel.permissionOverwrites.edit;
    channel.permissionOverwrites.edit = async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); };
    try {
        assert.strictEqual((await RoomService.mute(guild, room.id, creator, FRIEND)).code, 'bot_cannot_mute');
        assert.deepStrictEqual(current(guild, room).mutedIds || [], [], 'not marked muted');
    } finally {
        channel.permissionOverwrites.edit = edit;
    }
}

async function crownSkipsMuted() {
    const { guild, creator, friend, second, room, channel } = await roomWithFriends();
    enter(guild, creator, channel.id, T0);
    await RoomService.onVoiceState(guild, null, channel.id, CREATOR, T0);
    enter(guild, second, channel.id, T0 + 60_000); // inside the longest, but muted
    await RoomService.onVoiceState(guild, null, channel.id, SECOND, T0 + 60_000);
    enter(guild, friend, channel.id, T0 + 120_000);
    await RoomService.onVoiceState(guild, null, channel.id, FRIEND, T0 + 120_000);
    await RoomService.mute(guild, room.id, creator, SECOND);
    leave(guild, creator);
    await RoomService.onVoiceState(guild, channel.id, null, CREATOR, T0 + 180_000);
    assert.strictEqual(current(guild, room).ownerId, FRIEND, 'the muted one does not take the crown');
}

async function crownStatus() {
    statuses.length = 0;
    const { guild, creator, friend, second, room, channel } = await roomWithFriends();
    assert.deepStrictEqual(statuses[0], { channelId: channel.id, status: `👑 name-${CREATOR}` }, 'set when the room is made');
    enter(guild, creator, channel.id, T0);
    await RoomService.onVoiceState(guild, null, channel.id, CREATOR, T0);
    enter(guild, second, channel.id, T0 + 60_000);
    await RoomService.onVoiceState(guild, null, channel.id, SECOND, T0 + 60_000);
    leave(guild, creator);
    await RoomService.onVoiceState(guild, channel.id, null, CREATOR, T0 + 120_000);
    assert.deepStrictEqual(statuses.at(-1), { channelId: channel.id, status: `👑 name-${SECOND}` }, 'follows the crown');
    assert.match(JSON.stringify(channel.sent[0].payload.components[0].toJSON()), new RegExp(`👑 Главный: <@${SECOND}>`));
    void friend;

    // The status is a nicety: a refusal does not stop a room from being made
    reset();
    const ctx = setup();
    await enable(ctx.guild);
    const push = RoomService.pushVoiceStatus;
    RoomService.pushVoiceStatus = async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); };
    try {
        assert.ok((await RoomService.create(ctx.guild, ctx.creator, {})).ok);
    } finally {
        RoomService.pushVoiceStatus = push;
    }
}

async function rename() {
    const { guild, creator, friend, room, channel } = await roomWithFriends();
    const result = await RoomService.rename(guild, room.id, creator, '  Ночной рейд ', T0);
    assert.ok(result.ok, JSON.stringify(result));
    assert.strictEqual(channel.name, '🔒 Ночной рейд');
    assert.strictEqual(current(guild, room).name, '🔒 Ночной рейд');
    assert.ok(logs.some(entry => entry.action === 'room.renamed' && entry.details.name === '🔒 Ночной рейд'));
    for (const name of ['', '   ', 'discord.gg/x', 'а'.repeat(41)]) {
        assert.strictEqual((await RoomService.rename(guild, room.id, creator, name, T0)).code, 'invalid_name', `name ${name}`);
    }
    assert.strictEqual((await RoomService.rename(guild, room.id, friend, 'Моё', T0)).code, 'not_owner');
    assert.ok((await RoomService.rename(guild, room.id, creator, 'Второе', T0 + 60_000)).ok);
    const third = await RoomService.rename(guild, room.id, creator, 'Третье', T0 + 2 * 60_000);
    assert.strictEqual(third.code, 'rename_cooldown', 'Discord allows two renames in ten minutes');
    assert.strictEqual(third.retryMinutes, 8);
    assert.strictEqual(channel.name, '🔒 Второе', 'nothing sent to Discord');
    assert.ok((await RoomService.rename(guild, room.id, creator, 'Третье', T0 + 10 * 60_000)).ok, 'free again after ten minutes');
}

const STATUS_BIT = 1n << 48n;

async function statusPermission() {
    reset();
    const ctx = setup();
    await enable(ctx.guild);
    ctx.guild.members.me.permissions = { has: () => true };
    await RoomService.create(ctx.guild, ctx.creator, {});
    const botEntry = ctx.guild.channels.created[0].options.permissionOverwrites.find(entry => entry.id === 'bot');
    assert.ok(botEntry.allow.includes(STATUS_BIT), 'the bot may set the status in its room');

    reset();
    const bare = setup();
    await enable(bare.guild);
    bare.guild.members.me.permissions = { has: flag => flag !== STATUS_BIT };
    assert.ok((await RoomService.create(bare.guild, bare.creator, {})).ok, 'made without that permission too');
    const plainEntry = bare.guild.channels.created[0].options.permissionOverwrites.find(entry => entry.id === 'bot');
    assert.ok(!plainEntry.allow.includes(STATUS_BIT), 'no grant of a permission the bot lacks');
}

async function crownAfterEmpty() {
    const { guild, creator, room, channel } = await roomWithFriends();
    statuses.length = 0;
    enter(guild, creator, channel.id, T0);
    await RoomService.onVoiceState(guild, null, channel.id, CREATOR, T0);
    assert.deepStrictEqual(statuses.at(-1), { channelId: channel.id, status: `👑 name-${CREATOR}` }, 'set again once someone is inside');
    void room;
}

async function noSelfUnmute() {
    const { guild, creator, friend, second, room, channel } = await roomWithFriends();
    await RoomService.mute(guild, room.id, creator, FRIEND);
    await RoomService.mute(guild, room.id, creator, SECOND);
    enter(guild, friend, channel.id, T0);
    await RoomService.onVoiceState(guild, null, channel.id, FRIEND, T0);
    assert.strictEqual(current(guild, room).ownerId, CREATOR);
    // Only muted people are left: one gets the crown, but it does not give the voice back
    await RoomService.patch(guild, room.id, { ownerId: FRIEND });
    assert.strictEqual((await RoomService.unmute(guild, room.id, friend, FRIEND)).code, 'cannot_unmute_self');
    assert.ok(!speaks(channel, FRIEND));
    void second;
}

async function muteUncached() {
    const { guild, creator, room, channel } = await roomWithFriends();
    const options = [];
    const edit = channel.permissionOverwrites.edit;
    channel.permissionOverwrites.edit = async (target, perms, opts) => { options.push(opts); return edit(target, perms, opts); };
    try {
        await RoomService.mute(guild, room.id, creator, FRIEND);
        assert.strictEqual(options[0].type, 1, 'member overwrite named, so an uncached user works');
    } finally {
        channel.permissionOverwrites.edit = edit;
    }
}

async function renameSurvivesRestart() {
    const { guild, creator, room } = await roomWithFriends();
    await RoomService.rename(guild, room.id, creator, 'Раз', T0);
    await RoomService.rename(guild, room.id, creator, 'Два', T0 + 60_000);
    RoomService.open.clear();
    RoomService.loaded.clear();
    RoomService.renames?.clear?.();
    await RoomService.load(guild.id);
    assert.strictEqual((await RoomService.rename(guild, room.id, creator, 'Три', T0 + 120_000)).code, 'rename_cooldown', 'the limit is kept across a restart');
}

const tests = { disabled, creates, namedRoom, validation, oneRoom, doubleCreate, botCannot, halfMade, join, attempts, isolation, cache, codes, settings, changeCode, notOwner, kickRecodes, handOver, emptySince, emptyCloses, occupiedStays, manualDelete, restart, adminClose, listOpen, closeDeleteFails, unavailableGuild, kickOverwriteFails, botNeedsManageRolesOnServer, joinWriteFails, concurrentLoad, muteUnmute, mutedStaysMutedOnCode, kickClearsMute, muteFails, crownSkipsMuted, crownStatus, rename, statusPermission, crownAfterEmpty, noSelfUnmute, muteUncached, renameSurvivesRestart };

if (require.main === module) {
    (async () => {
        for (const [name, test] of Object.entries(tests).filter(([name]) => !process.env.ONLY || process.env.ONLY.split(",").includes(name))) {
            try {
                await test();
            } catch (error) {
                console.error(`FAIL ${name}:`, error);
                process.exit(1);
            }
        }
        console.log('rooms: all passed');
    })();
}
