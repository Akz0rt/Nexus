// Standalone test (no test framework configured): run with `node test/rooms.test.js`
// Private rooms: a member creates a hidden voice room and lets friends in by a code; wrong
// codes are throttled; one open room per creator; nothing is left half-made.

const assert = require('assert');
const { ChannelType, PermissionFlagsBits } = require('discord.js');

const AuditLogService = require('../src/services/AuditLogService');
const logs = [];
AuditLogService.log = async entry => { logs.push(entry); return entry; };
const RoomService = require('../src/modules/rooms/RoomService');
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
    for (const flag of ['ViewChannel', 'Connect', 'ManageChannels', 'MoveMembers', 'SendMessages']) assert.ok(bot.allow.has(PermissionFlagsBits[flag]), `bot may ${flag}`);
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
    const code = RoomService.generateCode(taken, () => (calls++ < 6 ? 0 : 0.5));
    assert.notStrictEqual(code, 'AAAAAA', 'a taken code is not reused');
    assert.match(code, /^[A-HJ-NP-Z2-9]{6}$/);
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

const tests = { disabled, creates, namedRoom, validation, oneRoom, doubleCreate, botCannot, halfMade, join, attempts, isolation, cache, codes, settings };

if (require.main === module) {
    (async () => {
        for (const [name, test] of Object.entries(tests)) {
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
