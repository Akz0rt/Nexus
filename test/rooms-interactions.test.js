// Standalone test (no test framework configured): run with `node test/rooms-interactions.test.js`
// Discord side of private rooms: the card's buttons open the forms, a form creates the room or
// lets a member in, the owner's buttons in the room work only for the owner, /room does the same.

const assert = require('assert');
const { ChannelType, MessageFlags, PermissionFlagsBits } = require('discord.js');

const AuditLogService = require('../src/services/AuditLogService');
AuditLogService.log = async entry => entry;
const RoomService = require('../src/modules/rooms/RoomService');
const card = require('../src/modules/rooms/card');
const roomsModule = require('../src/modules/rooms');
const room = require('../src/commands/room');
const { makeGuild, makeChannel, makeMember } = require('./fake-voice-guild');

const docs = new Map();
const key = (guildId, id) => `${guildId}/${id}`;
RoomService.initialize = async () => {};
RoomService.readDoc = async (guildId, id) => (docs.has(key(guildId, id)) ? structuredClone(docs.get(key(guildId, id))) : null);
RoomService.writeDoc = async doc => { docs.set(key(doc.guildId, doc.id), structuredClone(doc)); return doc; };
RoomService.queryOpen = async guildId => [...docs.values()].filter(d => d.guildId === guildId && d.kind === 'room' && d.status === 'open');
RoomService.pushVoiceStatus = async () => {};

const CATEGORY = '800000000000000001';
const TEXT = '800000000000000003';
const OWNER = '200000000000000001';
const FRIEND = '200000000000000002';
const OTHER = '200000000000000003';

const guild = makeGuild();
guild.roles.everyone.id = guild.id;
makeChannel(guild, { id: CATEGORY, name: 'Комнаты', type: ChannelType.GuildCategory, perms: () => true });
const text = makeChannel(guild, { id: TEXT, name: 'комнаты', type: ChannelType.GuildText, perms: () => true });
const owner = makeMember(guild, OWNER);
const friend = makeMember(guild, FRIEND);
const other = makeMember(guild, OTHER);
const manager = makeMember(guild, '200000000000000009', { perms: flag => flag === PermissionFlagsBits.ManageChannels });

function interaction(user, extra = {}) {
    const log = [];
    const record = kind => async payload => { log.push({ kind, payload: typeof payload === 'string' ? { content: payload } : payload }); };
    const fields = extra.fields || null;
    return {
        log,
        last: () => log.at(-1).payload,
        guild,
        guildId: guild.id,
        user: { id: user.id },
        member: user,
        isButton: () => !extra.values && !fields && !extra.commandName,
        isModalSubmit: () => Boolean(fields),
        isStringSelectMenu: () => Boolean(extra.values),
        fields: fields && { getTextInputValue: name => fields[name] ?? '' },
        showModal: record('showModal'),
        reply: record('reply'),
        deferReply: record('deferReply'),
        editReply: record('editReply'),
        deferUpdate: record('deferUpdate'),
        followUp: record('followUp'),
        ...extra,
        ...(fields ? { fields: { getTextInputValue: name => fields[name] ?? '' } } : {})
    };
}

const plain = c => (typeof c?.toJSON === 'function' ? c.toJSON() : c);
function walk(node, out = []) {
    node = plain(node);
    if (!node || typeof node !== 'object') return out;
    if (node.type) out.push(node);
    for (const child of node.components || []) walk(child, out);
    if (node.accessory) walk(node.accessory, out);
    return out;
}
const nodesOf = payload => (payload.components || []).flatMap(c => walk(c));
const buttonsOf = payload => nodesOf(payload).filter(n => n.type === 2);
const textOf = payload => [payload.content || '', ...nodesOf(payload).filter(n => n.type === 10).map(n => n.content)].join('\n');

async function setup() {
    docs.clear();
    RoomService.open.clear();
    RoomService.loaded.clear();
    RoomService.attempts.clear();
    await RoomService.writeDoc({ id: 'settings', guildId: guild.id, kind: 'settings', enabled: true, categoryId: CATEGORY });
}

async function publicCard() {
    const payload = card.buildRoomsCard();
    assert.ok(payload.flags & MessageFlags.IsComponentsV2);
    assert.deepStrictEqual(buttonsOf(payload).map(b => [b.custom_id, b.label]), [['room:create', 'Создать комнату'], ['room:enter', 'Войти по коду']]);
    assert.match(textOf(payload), /Приватные комнаты/);
    assert.ok(nodesOf(payload).length <= 40);
}

async function createFlow() {
    await setup();
    const press = interaction(owner, { customId: 'room:create' });
    await roomsModule.handleInteraction(press);
    assert.strictEqual(press.log[0].kind, 'showModal', 'the form is the first answer');
    assert.strictEqual(plain(press.log[0].payload).custom_id, 'room:created');

    const submit = interaction(owner, { customId: 'room:created', fields: { name: 'Рейд', limit: '5' } });
    await roomsModule.handleInteraction(submit);
    assert.strictEqual(submit.log[0].kind, 'deferReply');
    assert.ok(submit.log[0].payload.flags & MessageFlags.Ephemeral);
    const [created] = [...RoomService.roomsOf(guild.id).values()];
    assert.ok(created, 'room made');
    const reply = submit.last();
    assert.match(textOf(reply), new RegExp(created.code));
    assert.match(textOf(reply), /дайте его друзьям/);
    const link = buttonsOf(reply).find(b => b.url);
    assert.strictEqual(link.url, `https://discord.com/channels/${guild.id}/${created.channelId}`);
    assert.strictEqual(link.label, 'Перейти в комнату');
    assert.strictEqual(guild.channels.cache.get(created.channelId).userLimit, 5);

    // A second room: refused, with the way to the first
    const again = interaction(owner, { customId: 'room:created', fields: {} });
    await roomsModule.handleInteraction(again);
    assert.match(textOf(again.last()), /уже есть/);
    assert.ok(buttonsOf(again.last()).some(b => b.url?.endsWith(created.channelId)));

    const badLimit = interaction(friend, { customId: 'room:created', fields: { limit: '1' } });
    await roomsModule.handleInteraction(badLimit);
    assert.match(textOf(badLimit.last()), /от 2 до 99/);
    return created;
}

async function enterFlow(created) {
    const press = interaction(friend, { customId: 'room:enter' });
    await roomsModule.handleInteraction(press);
    assert.strictEqual(plain(press.log[0].payload).custom_id, 'room:entered');

    const wrong = interaction(friend, { customId: 'room:entered', fields: { code: 'ZZZZZZ' === created.code ? 'YYYYYY' : 'ZZZZZZ' } });
    await roomsModule.handleInteraction(wrong);
    assert.match(textOf(wrong.last()), /Неверный код/);

    const right = interaction(friend, { customId: 'room:entered', fields: { code: created.code.toLowerCase() } });
    await roomsModule.handleInteraction(right);
    assert.match(textOf(right.last()), /Доступ открыт/);
    assert.ok(buttonsOf(right.last()).some(b => b.url?.endsWith(created.channelId)));
    assert.strictEqual(RoomService.hasAccess(guild.id, created.channelId, FRIEND), true);
}

async function ownerButtons(created) {
    const stranger = interaction(friend, { customId: `room:code:${created.id}` });
    await roomsModule.handleInteraction(stranger);
    assert.match(textOf(stranger.last()), /главный/);

    const recode = interaction(owner, { customId: `room:code:${created.id}` });
    await roomsModule.handleInteraction(recode);
    const fresh = RoomService.roomsOf(guild.id).get(created.id);
    assert.notStrictEqual(fresh.code, created.code);
    assert.match(textOf(recode.last()), new RegExp(fresh.code));

    const control = guild.channels.cache.get(created.channelId).sent[0].payload;
    assert.deepStrictEqual(buttonsOf(control).map(b => b.label), ['Сменить код', 'Переименовать', 'Заглушить', 'Вернуть голос', 'Убрать']);

    const noneMuted = interaction(owner, { customId: `room:unmute:${created.id}` });
    await roomsModule.handleInteraction(noneMuted);
    assert.match(textOf(noneMuted.last()), /Никто не заглушён/);

    const muteOpen = interaction(owner, { customId: `room:mute:${created.id}` });
    await roomsModule.handleInteraction(muteOpen);
    const muteSelect = nodesOf(muteOpen.last()).find(n => n.type === 3);
    assert.strictEqual(muteSelect.custom_id, `room:muted:${created.id}`);
    assert.deepStrictEqual(muteSelect.options.map(o => o.value), [FRIEND]);
    const mute = interaction(owner, { customId: `room:muted:${created.id}`, values: [FRIEND] });
    await roomsModule.handleInteraction(mute);
    assert.match(textOf(mute.last()), /заглушён/);
    assert.deepStrictEqual(RoomService.roomsOf(guild.id).get(created.id).mutedIds, [FRIEND]);

    const muteNobody = interaction(owner, { customId: `room:mute:${created.id}` });
    await roomsModule.handleInteraction(muteNobody);
    assert.match(textOf(muteNobody.last()), /Глушить некого/);

    const unmuteOpen = interaction(owner, { customId: `room:unmute:${created.id}` });
    await roomsModule.handleInteraction(unmuteOpen);
    const unmuteSelect = nodesOf(unmuteOpen.last()).find(n => n.type === 3);
    assert.strictEqual(unmuteSelect.custom_id, `room:unmuted:${created.id}`);
    assert.deepStrictEqual(unmuteSelect.options.map(o => o.value), [FRIEND]);
    const unmute = interaction(owner, { customId: `room:unmuted:${created.id}`, values: [FRIEND] });
    await roomsModule.handleInteraction(unmute);
    assert.match(textOf(unmute.last()), /снова может говорить/);
    assert.deepStrictEqual(RoomService.roomsOf(guild.id).get(created.id).mutedIds, []);

    const strangerMute = interaction(friend, { customId: `room:mute:${created.id}` });
    await roomsModule.handleInteraction(strangerMute);
    assert.match(textOf(strangerMute.last()), /главный/);

    const renameOpen = interaction(owner, { customId: `room:rename:${created.id}` });
    await roomsModule.handleInteraction(renameOpen);
    assert.strictEqual(renameOpen.log[0].kind, 'showModal', 'the form is the first answer');
    assert.strictEqual(plain(renameOpen.log[0].payload).custom_id, `room:renamed:${created.id}`);
    const renamed = interaction(owner, { customId: `room:renamed:${created.id}`, fields: { name: 'Ночная' } });
    await roomsModule.handleInteraction(renamed);
    assert.strictEqual(guild.channels.cache.get(created.channelId).name, '🔒 Ночная');
    assert.match(textOf(renamed.last()), /Ночная/);
    const renameStranger = interaction(friend, { customId: `room:renamed:${created.id}`, fields: { name: 'Чужая' } });
    await roomsModule.handleInteraction(renameStranger);
    assert.match(textOf(renameStranger.last()), /главный/);
    assert.strictEqual(guild.channels.cache.get(created.channelId).name, '🔒 Ночная');

    const kickOpen = interaction(owner, { customId: `room:kick:${created.id}` });
    await roomsModule.handleInteraction(kickOpen);
    const select = nodesOf(kickOpen.last()).find(n => n.type === 3);
    assert.strictEqual(select.custom_id, `room:kicked:${created.id}`);
    assert.deepStrictEqual(select.options.map(o => o.value), [FRIEND], 'everyone but the owner');

    const kick = interaction(owner, { customId: `room:kicked:${created.id}`, values: [FRIEND] });
    await roomsModule.handleInteraction(kick);
    assert.strictEqual(RoomService.hasAccess(guild.id, created.channelId, FRIEND), false);
    assert.match(textOf(kick.last()), /убран/i);

    const nobody = interaction(owner, { customId: `room:kick:${created.id}` });
    await roomsModule.handleInteraction(nobody);
    assert.match(textOf(nobody.last()), /Убирать некого/);
}

async function slashCommands(created) {
    assert.doesNotThrow(() => room.data.toJSON());
    const json = room.data.toJSON();
    assert.deepStrictEqual(json.options.map(o => o.name), ['create', 'join']);
    const fresh = RoomService.roomsOf(guild.id).get(created.id);
    const join = interaction(other, {
        commandName: 'room',
        options: { getSubcommand: () => 'join', getString: name => (name === 'код' ? fresh.code : null), getInteger: () => null }
    });
    await room.execute(join);
    assert.match(textOf(join.last()), /Доступ открыт/);

    const create = interaction(other, {
        commandName: 'room',
        options: { getSubcommand: () => 'create', getString: name => (name === 'название' ? 'Своя' : null), getInteger: () => 3 }
    });
    await room.execute(create);
    const mine = [...RoomService.roomsOf(guild.id).values()].find(r => r.createdBy === OTHER);
    assert.ok(mine, '/room create made a room');
    assert.strictEqual(guild.channels.cache.get(mine.channelId).userLimit, 3);
    assert.match(textOf(create.last()), new RegExp(mine.code));
}

async function publish() {
    assert.strictEqual((await RoomService.publishCard(guild, TEXT, owner, 'panel')).code, 'forbidden');
    assert.strictEqual((await RoomService.publishCard(guild, CATEGORY, manager, 'panel')).code, 'channel_not_found');
    assert.ok((await RoomService.publishCard(guild, TEXT, manager, 'panel')).ok);
    assert.strictEqual(text.sent.length, 1);
    assert.ok((await RoomService.publishCard(guild, TEXT, manager, 'panel')).ok);
    assert.strictEqual(text.sent.length, 1, 'edited in place, not sent again');
    assert.strictEqual(text.sent[0].edits.length, 1);
    const described = await RoomService.describeCard(guild);
    assert.strictEqual(described.state, 'published');
    assert.strictEqual(described.messageUrl, `https://discord.com/channels/${guild.id}/${TEXT}/${text.sent[0].id}`);
    text.sent[0].deleted = true;
    assert.strictEqual((await RoomService.describeCard(guild)).state, 'missing');
}

async function neutralFailure() {
    assert.doesNotMatch(card.roomErrorText({ code: 'failed' }), /создать/, 'failed is used by rename, mute and kick too');
}

(async () => {
    try {
        await neutralFailure();
        await publicCard();
        const created = await createFlow();
        await enterFlow(created);
        await ownerButtons(created);
        await slashCommands(created);
        await publish();
        console.log('rooms-interactions: all passed');
    } catch (error) {
        console.error('FAIL:', error);
        process.exit(1);
    }
})();
