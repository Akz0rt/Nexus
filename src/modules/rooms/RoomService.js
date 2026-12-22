const crypto = require('node:crypto');
const { CosmosClient } = require('@azure/cosmos');
const { ChannelType, OverwriteType, PermissionFlagsBits } = require('discord.js');
const config = require('../../config');
const AuditLogService = require('../../services/AuditLogService');
const { UNSAFE_RE } = require('../games/SuggestionService');
const VoiceService = require('../voice/VoiceService');
const { buildControlMessage, buildRoomsCard } = require('./card');

/**
 * Private voice rooms «на вечер»: a member creates a voice channel hidden from everyone,
 * friends get in by a code, the room disappears once it has been empty for a while.
 * One container per bot (`private_rooms`, partition /guildId): rooms, the server settings
 * (id 'settings') and the public card (id 'card'). Open rooms are also kept in memory so
 * the voice tick and moves can ask about a channel without a database call.
 */
const CONTAINER = 'private_rooms';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const ATTEMPT_LIMIT = 3;
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const EMPTY_MS = 5 * 60 * 1000;
const CLOSED_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_NAME = 40;
const MIN_LIMIT = 2;
const MAX_LIMIT = 99;
const MAX_CHANNEL_NAME = 100;
const MISSING_PERMISSIONS = 50013;
const MISSING_ACCESS = 50001;
const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_OVERWRITE = 10009;
const TEXT_TYPES = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);
const MARKDOWN_RE = /[*_~`|\\>#]/g;
// Discord lets a channel be renamed twice in ten minutes; past that its own queue would hang the answer
const RENAME_LIMIT = 2;
const RENAME_WINDOW_MS = 10 * 60 * 1000;
const MAX_STATUS = 500;
// Set Voice Channel Status: not in this discord.js yet
const SET_VOICE_STATUS = 1n << 48n;

const ACCESS = { ViewChannel: true, Connect: true, Speak: true };
/** Room access for this person: muted ones keep their seat but not their voice */
const accessFor = (room, userId) => ({ ...ACCESS, Speak: !(room.mutedIds || []).includes(userId) });
const BOT_ALLOW = [
    PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.ManageChannels,
    PermissionFlagsBits.MoveMembers, PermissionFlagsBits.SendMessages,
    // To find its control card again and redraw it with a new code
    PermissionFlagsBits.ReadMessageHistory
];
const BOT_NEEDS = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageRoles, ...BOT_ALLOW];

/** '' for no name, the cleaned name, or null when it is not allowed */
function cleanName(value) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    if (text.length > MAX_NAME || UNSAFE_RE.test(text)) return null;
    const plain = text.replace(MARKDOWN_RE, '').trim();
    return plain || null;
}

/** 0 for no limit, the limit, or null when it is not a whole number 2–99 */
function cleanLimit(value) {
    const text = String(value ?? '').trim();
    if (!text) return 0;
    if (!/^\d+$/.test(text)) return null;
    const limit = Number(text);
    return limit >= MIN_LIMIT && limit <= MAX_LIMIT ? limit : null;
}

function normalizeCode(value) {
    return String(value ?? '').replace(/\s+/g, '').toUpperCase();
}

function humansIn(channel) {
    return channel ? [...channel.members.values()].filter(member => !member.user?.bot) : [];
}

class RoomService {
    constructor() {
        this.client = null;
        this.container = null;
        this.initialized = false;
        this.open = new Map(); // guildId -> Map(roomId -> room)
        this.loaded = new Set();
        this.loading = new Map(); // guildId -> the load in flight
        this.attempts = new Map(); // guildId:userId -> [failure ms]
        this.queues = new Map();
        this.EMPTY_MS = EMPTY_MS;
    }

    // --- Storage (tests replace these) --------------------------------------------

    async initialize() {
        if (this.initialized) return;
        this.client = new CosmosClient({ endpoint: config.cosmosEndpoint, key: config.cosmosKey });
        const database = this.client.database(config.cosmosDbName);
        // defaultTtl -1: nothing expires unless the document says so (closed rooms do)
        await database.containers.createIfNotExists({ id: CONTAINER, partitionKey: { paths: ['/guildId'] }, defaultTtl: -1 });
        this.container = database.container(CONTAINER);
        this.initialized = true;
    }

    async readDoc(guildId, id) {
        await this.initialize();
        try {
            const { resource } = await this.container.item(String(id), guildId).read();
            return resource || null;
        } catch (error) {
            if (error.code === 404) return null;
            throw error;
        }
    }

    async writeDoc(doc) {
        await this.initialize();
        const clean = { ...doc };
        for (const field of ['_rid', '_self', '_etag', '_attachments', '_ts']) delete clean[field];
        await this.container.items.upsert(clean);
        return doc;
    }

    async queryOpen(guildId) {
        await this.initialize();
        const { resources } = await this.container.items.query({
            query: "SELECT * FROM c WHERE c.guildId = @guildId AND c.kind = 'room' AND c.status = 'open'",
            parameters: [{ name: '@guildId', value: guildId }]
        }, { partitionKey: guildId }).fetchAll();
        return resources;
    }

    // --- Open rooms in memory -------------------------------------------------------

    /** Read open rooms into memory; overlapping loads share one query (a late one can't overwrite newer state) */
    load(guildId) {
        if (this.loading.has(guildId)) return this.loading.get(guildId);
        const run = (async () => {
            const rooms = await this.queryOpen(guildId);
            this.open.set(guildId, new Map(rooms.map(room => [room.id, room])));
            this.loaded.add(guildId);
        })().finally(() => this.loading.delete(guildId));
        this.loading.set(guildId, run);
        return run;
    }

    async ensureLoaded(guildId) {
        if (!this.loaded.has(guildId)) await this.load(guildId);
    }

    roomsOf(guildId) {
        return this.open.get(guildId) || new Map();
    }

    remember(room) {
        if (!this.open.has(room.guildId)) this.open.set(room.guildId, new Map());
        this.open.get(room.guildId).set(room.id, room);
    }

    forget(room) {
        this.open.get(room.guildId)?.delete(room.id);
    }

    roomByChannel(guildId, channelId) {
        for (const room of this.roomsOf(guildId).values()) {
            if (room.channelId === channelId) return room;
        }
        return null;
    }

    isPrivateRoom(guildId, channelId) {
        return Boolean(this.roomByChannel(guildId, channelId));
    }

    /** true / false for a private room, null when the channel is not one */
    hasAccess(guildId, channelId, userId) {
        const room = this.roomByChannel(guildId, channelId);
        return room ? room.memberIds.includes(userId) : null;
    }

    /** One room's changes (and one member's creation) run one after another */
    serial(key, task) {
        const run = (this.queues.get(key) || Promise.resolve()).then(task, task);
        const tail = run.catch(() => {});
        this.queues.set(key, tail);
        tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
        return run;
    }

    async log(guildId, action, actor, source, details) {
        await AuditLogService.log({
            guildId, action, actorId: actor?.id || null, actorTag: actor?.user?.tag || actor?.tag || null, source, details
        });
    }

    // --- Settings -----------------------------------------------------------------

    async getSettings(guildId) {
        const doc = await this.readDoc(guildId, 'settings');
        return { enabled: Boolean(doc?.enabled), categoryId: doc?.categoryId || null };
    }

    /** The panel user, if they may manage channels */
    async fetchActor(guild, actor) {
        const member = guild.members.cache.get(actor.id) || await guild.members.fetch(actor.id).catch(() => null);
        return member?.permissions.has(PermissionFlagsBits.ManageChannels) ? member : null;
    }

    async saveSettings(guild, body, actor, source) {
        if (!await this.fetchActor(guild, actor)) return { ok: false, code: 'forbidden' };
        const categoryId = body.categoryId ? String(body.categoryId) : null;
        if (categoryId && guild.channels.cache.get(categoryId)?.type !== ChannelType.GuildCategory) {
            return { ok: false, code: 'category_not_found' };
        }
        const settings = { enabled: Boolean(body.enabled), categoryId };
        await this.writeDoc({ id: 'settings', guildId: guild.id, kind: 'settings', ...settings, updatedBy: actor.id, updatedAt: new Date().toISOString() });
        await this.log(guild.id, 'room.settings_updated', actor, source, settings);
        return { ok: true, settings };
    }

    // --- Codes ----------------------------------------------------------------------

    /** A code nobody else's open room has; pick(n) → 0..n-1 from the crypto generator (Math.random is predictable) */
    generateCode(taken, pick = n => crypto.randomInt(n)) {
        for (;;) {
            let code = '';
            for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[pick(ALPHABET.length)];
            if (!taken.has(code)) return code;
        }
    }

    takenCodes(guildId) {
        return new Set([...this.roomsOf(guildId).values()].map(room => room.code));
    }

    // --- Create -----------------------------------------------------------------------

    /** @returns {{ ok: true, room } | { ok: false, code, room? }} */
    create(guild, member, options = {}) {
        return this.serial(`create:${guild.id}:${member.id}`, () => this.createNow(guild, member, options));
    }

    async createNow(guild, member, { name, limit } = {}) {
        const settings = await this.getSettings(guild.id);
        if (!settings.enabled) return { ok: false, code: 'rooms_disabled' };
        const category = settings.categoryId ? guild.channels.cache.get(settings.categoryId) : null;
        if (category?.type !== ChannelType.GuildCategory) return { ok: false, code: 'category_missing' };
        await this.ensureLoaded(guild.id);
        const existing = [...this.roomsOf(guild.id).values()].find(room => room.createdBy === member.id);
        if (existing) return { ok: false, code: 'already_has_room', room: existing };

        const cleanedName = cleanName(name);
        if (cleanedName === null) return { ok: false, code: 'invalid_name', field: 'name' };
        const userLimit = cleanLimit(limit);
        if (userLimit === null) return { ok: false, code: 'invalid_limit', field: 'limit' };
        const me = guild.members.me;
        const perms = me && category.permissionsFor(me);
        // The room does not sync with the category, so Manage Roles must come from the server roles
        // (or every join and kick would fail later)
        if (!perms || !BOT_NEEDS.every(flag => perms.has(flag)) || !me.permissions.has(PermissionFlagsBits.ManageRoles)) {
            return { ok: false, code: 'bot_cannot_create' };
        }

        const channelName = `🔒 ${cleanedName || `Комната ${member.displayName}`}`.slice(0, MAX_CHANNEL_NAME);
        let channel;
        try {
            channel = await guild.channels.create({
                name: channelName,
                type: ChannelType.GuildVoice,
                parent: category.id,
                userLimit: userLimit || undefined,
                reason: `Приватная комната · ${member.user?.tag || member.id}`,
                permissionOverwrites: [
                    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect] },
                    // The crown in the status needs this; granted only when the bot has it (Discord refuses more)
                    { id: me.id, allow: me.permissions.has(SET_VOICE_STATUS) ? [...BOT_ALLOW, SET_VOICE_STATUS] : BOT_ALLOW },
                    { id: member.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak] }
                ]
            });
        } catch (error) {
            if (error.code === MISSING_PERMISSIONS || error.code === MISSING_ACCESS) return { ok: false, code: 'bot_cannot_create' };
            throw error;
        }

        const now = new Date().toISOString();
        const room = {
            id: crypto.randomUUID(),
            guildId: guild.id,
            kind: 'room',
            channelId: channel.id,
            name: channel.name,
            code: this.generateCode(this.takenCodes(guild.id)),
            createdBy: member.id,
            ownerId: member.id,
            memberIds: [member.id],
            mutedIds: [],
            userLimit,
            createdAt: now,
            emptySince: now,
            status: 'open',
            controlMessageId: null
        };
        // Nothing half-made: without the control card or the record the channel goes again
        try {
            const message = await channel.send(buildControlMessage(guild, room));
            room.controlMessageId = message.id;
            await this.writeDoc(room);
        } catch (error) {
            console.error('Rooms: creating a room failed, removing the channel:', error.message || error);
            await channel.delete('Приватная комната не создалась').catch(() => {});
            return { ok: false, code: 'failed' };
        }
        this.remember(room);
        await this.crown(guild, room);
        await this.log(guild.id, 'room.created', member, 'discord', { roomId: room.id, channelId: channel.id, name: channel.name, userLimit });
        return { ok: true, room };
    }

    // --- Join by code -----------------------------------------------------------------

    failuresOf(key, now) {
        const recent = (this.attempts.get(key) || []).filter(at => now - at < ATTEMPT_WINDOW_MS);
        if (recent.length) this.attempts.set(key, recent);
        else this.attempts.delete(key);
        return recent;
    }

    findByCode(guildId, code) {
        for (const room of this.roomsOf(guildId).values()) {
            if (room.code === code) return room;
        }
        return null;
    }

    /** @returns {{ ok: true, room, already } | { ok: false, code, retryMinutes? }} */
    async join(guild, member, rawCode, now = Date.now()) {
        const settings = await this.getSettings(guild.id);
        if (!settings.enabled) return { ok: false, code: 'rooms_disabled' };
        await this.ensureLoaded(guild.id);
        const key = `${guild.id}:${member.id}`;
        const failures = this.failuresOf(key, now);
        if (failures.length >= ATTEMPT_LIMIT) {
            const retryMinutes = Math.max(1, Math.ceil((failures[0] + ATTEMPT_WINDOW_MS - now) / 60000));
            return { ok: false, code: 'too_many_attempts', retryMinutes };
        }
        const code = normalizeCode(rawCode);
        const found = this.findByCode(guild.id, code);
        const fail = () => {
            this.attempts.set(key, [...failures, now]);
            return { ok: false, code: 'bad_code' };
        };
        if (!found) return fail();

        return this.serial(`room:${found.id}`, async () => {
            const room = this.roomsOf(guild.id).get(found.id);
            // The code may have changed (or the room closed) while we waited
            if (!room || room.code !== code) return fail();
            const channel = guild.channels.cache.get(room.channelId);
            if (!channel) return fail();
            const reason = 'Вход в приватную комнату по коду';
            if (room.memberIds.includes(member.id)) {
                // Cheap and idempotent: brings access back if the overwrite went missing
                await channel.permissionOverwrites.edit(member.id, accessFor(room, member.id), { reason });
                return { ok: true, room, already: true };
            }
            await channel.permissionOverwrites.edit(member.id, ACCESS, { reason });
            const next = { ...room, memberIds: [...room.memberIds, member.id] };
            try {
                await this.writeDoc(next);
            } catch (error) {
                // No access the record doesn't know about (the owner couldn't see or remove it)
                await channel.permissionOverwrites.delete(member.id, 'Вход не сохранился').catch(() => {});
                throw error;
            }
            this.remember(next);
            await this.log(guild.id, 'room.joined', member, 'discord', { roomId: room.id, channelId: room.channelId });
            await this.refreshControl(guild, next);
            return { ok: true, room: next, already: false };
        });
    }

    // --- Owner controls -------------------------------------------------------------

    /** Store a changed room and keep the cache in step */
    async commit(room) {
        await this.writeDoc(room);
        this.remember(room);
        return room;
    }

    /** Change fields of a room that is still open (under its lock) */
    patch(guild, roomId, fields) {
        return this.serial(`room:${roomId}`, async () => {
            const room = this.roomsOf(guild.id).get(roomId);
            return room ? this.commit({ ...room, ...fields }) : null;
        });
    }

    /** Redraw the card in the room's chat (code, owner, count); a lost card is not an error */
    async refreshControl(guild, room) {
        if (!room.controlMessageId) return;
        const channel = guild.channels.cache.get(room.channelId);
        const message = await channel?.messages.fetch(room.controlMessageId).catch(() => null);
        await message?.edit(buildControlMessage(guild, room)).catch(error =>
            console.error('Rooms: control card refresh failed:', error.message || error));
    }

    /** Run change(room) under the room's lock for its owner; null from change = no write */
    ownerAction(guild, roomId, member, change) {
        return this.serial(`room:${roomId}`, async () => {
            const room = this.roomsOf(guild.id).get(roomId);
            if (!room) return { ok: false, code: 'room_not_found' };
            if (room.ownerId !== member.id) return { ok: false, code: 'not_owner' };
            return change(room);
        });
    }

    changeCode(guild, roomId, member) {
        return this.ownerAction(guild, roomId, member, async room => {
            const next = await this.commit({ ...room, code: this.generateCode(this.takenCodes(guild.id)) });
            await this.log(guild.id, 'room.code_changed', member, 'discord', { roomId: room.id, channelId: room.channelId });
            await this.refreshControl(guild, next);
            return { ok: true, room: next };
        });
    }

    /** Take a person's access away, drop them from the call and re-code so they can't come back */
    kick(guild, roomId, member, targetId) {
        return this.ownerAction(guild, roomId, member, async room => {
            if (targetId === member.id) return { ok: false, code: 'cannot_kick_self' };
            if (!room.memberIds.includes(targetId)) return { ok: false, code: 'not_in_room' };
            const channel = guild.channels.cache.get(room.channelId);
            try {
                await channel?.permissionOverwrites.delete(targetId, 'Убран из приватной комнаты');
            } catch (error) {
                // Access not taken away: say so and keep them listed, so the owner can try again
                if (error.code !== UNKNOWN_OVERWRITE) {
                    console.error('Rooms: removing access failed:', error.message || error);
                    return { ok: false, code: 'failed' };
                }
            }
            const target = guild.members.cache.get(targetId);
            if (target?.voice?.channelId === room.channelId) {
                await target.voice.disconnect('Убран из приватной комнаты').catch(() => {});
            }
            const next = await this.commit({
                ...room,
                memberIds: room.memberIds.filter(id => id !== targetId),
                mutedIds: (room.mutedIds || []).filter(id => id !== targetId),
                code: this.generateCode(this.takenCodes(guild.id))
            });
            await this.log(guild.id, 'room.kicked', member, 'discord', { roomId: room.id, channelId: room.channelId, targetId });
            await this.refreshControl(guild, next);
            return { ok: true, room: next };
        });
    }

    /** Take (or give back) someone's voice in this room only: a Speak overwrite, no server mute */
    setVoice(guild, roomId, member, targetId, muted) {
        return this.ownerAction(guild, roomId, member, async room => {
            const mutedIds = room.mutedIds || [];
            if (targetId === member.id) return { ok: false, code: muted ? 'cannot_mute_self' : 'cannot_unmute_self' };
            if (!room.memberIds.includes(targetId)) return { ok: false, code: 'not_in_room' };
            if (muted && mutedIds.includes(targetId)) return { ok: false, code: 'already_muted' };
            if (!muted && !mutedIds.includes(targetId)) return { ok: false, code: 'not_muted' };
            const channel = guild.channels.cache.get(room.channelId);
            if (!channel) return { ok: false, code: 'room_not_found' };
            try {
                await channel.permissionOverwrites.edit(targetId, { Speak: !muted }, {
                    type: OverwriteType.Member,
                    reason: muted ? 'Заглушён в приватной комнате' : 'Голос возвращён в приватной комнате'
                });
            } catch (error) {
                console.error('Rooms: changing the voice failed:', error.message || error);
                return { ok: false, code: error.code === MISSING_PERMISSIONS || error.code === MISSING_ACCESS ? 'bot_cannot_mute' : 'failed' };
            }
            const next = await this.commit({
                ...room,
                mutedIds: muted ? [...mutedIds, targetId] : mutedIds.filter(id => id !== targetId)
            });
            await this.log(guild.id, muted ? 'room.muted' : 'room.unmuted', member, 'discord', { roomId: room.id, channelId: room.channelId, targetId });
            await this.refreshControl(guild, next);
            return { ok: true, room: next };
        });
    }

    mute(guild, roomId, member, targetId) {
        return this.setVoice(guild, roomId, member, targetId, true);
    }

    unmute(guild, roomId, member, targetId) {
        return this.setVoice(guild, roomId, member, targetId, false);
    }

    /** A new name, checked as at creation; the bot keeps to Discord's two renames in ten minutes */
    rename(guild, roomId, member, rawName, now = Date.now()) {
        return this.ownerAction(guild, roomId, member, async room => {
            const cleaned = cleanName(rawName);
            if (!cleaned) return { ok: false, code: 'invalid_name', field: 'name' };
            // Kept in the record: after a restart the limit still holds (else Discord's queue holds the lock)
            const recent = (room.renamedAt || []).filter(at => now - at < RENAME_WINDOW_MS);
            if (recent.length >= RENAME_LIMIT) {
                const retryMinutes = Math.max(1, Math.ceil((recent[0] + RENAME_WINDOW_MS - now) / 60000));
                return { ok: false, code: 'rename_cooldown', retryMinutes };
            }
            const channel = guild.channels.cache.get(room.channelId);
            if (!channel) return { ok: false, code: 'room_not_found' };
            const name = `🔒 ${cleaned}`.slice(0, MAX_CHANNEL_NAME);
            try {
                await channel.edit({ name, reason: `Приватная комната переименована · ${member.user?.tag || member.id}` });
            } catch (error) {
                console.error('Rooms: renaming failed:', error.message || error);
                return { ok: false, code: 'failed' };
            }
            const next = await this.commit({ ...room, name, renamedAt: [...recent, now] });
            await this.log(guild.id, 'room.renamed', member, 'discord', { roomId: room.id, channelId: room.channelId, name, previousName: room.name });
            await this.refreshControl(guild, next);
            return { ok: true, room: next };
        });
    }

    /** The voice channel status (a line under its name): not in discord.js, so a raw call */
    async pushVoiceStatus(guild, channelId, status) {
        await guild.client.rest.put(`/channels/${channelId}/voice-status`, { body: { status } });
    }

    /** Show who holds the crown under the channel name; only a nicety, so a refusal is logged and dropped */
    async crown(guild, room) {
        const owner = guild.members.cache.get(room.ownerId);
        const name = owner?.displayName || owner?.user?.username || 'главный';
        try {
            await this.pushVoiceStatus(guild, room.channelId, `👑 ${name}`.slice(0, MAX_STATUS));
        } catch (error) {
            console.error('Rooms: voice status failed:', error.message || error);
        }
    }

    // --- Who is inside ------------------------------------------------------------------

    /** The person inside the longest takes over; those with access come before anyone else */
    pickOwner(guild, room) {
        const inside = humansIn(guild.channels.cache.get(room.channelId));
        const muted = new Set(room.mutedIds || []);
        const withAccess = inside.filter(member => room.memberIds.includes(member.id));
        const pool = withAccess.length ? withAccess : inside;
        // A muted person with the crown could just give their own voice back
        const speaking = pool.filter(member => !muted.has(member.id));
        const candidates = speaking.length ? speaking : pool;
        if (!candidates.length) return null;
        const since = member => {
            const at = VoiceService.inChannelSince(guild.id, member.id);
            return at ? Date.parse(at) : Infinity;
        };
        const order = member => {
            const index = room.memberIds.indexOf(member.id);
            return index === -1 ? Infinity : index;
        };
        return [...candidates].sort((a, b) => since(a) - since(b) || order(a) - order(b))[0].id;
    }

    /** Someone entered or left a voice channel: update the rooms it touched */
    async onVoiceState(guild, oldChannelId, newChannelId, userId, now = Date.now()) {
        if (!this.loaded.has(guild.id)) return;
        const touched = [oldChannelId, newChannelId]
            .filter((id, index, all) => id && all.indexOf(id) === index)
            .map(id => this.roomByChannel(guild.id, id))
            .filter(Boolean);
        for (const found of touched) {
            await this.serial(`room:${found.id}`, async () => {
                const room = this.roomsOf(guild.id).get(found.id);
                if (!room) return;
                const inside = humansIn(guild.channels.cache.get(room.channelId));
                let { emptySince, ownerId } = room;
                if (inside.length) emptySince = null;
                else if (!emptySince) emptySince = new Date(now).toISOString();
                const ownerLeft = room.ownerId === userId && room.channelId === oldChannelId && !inside.some(m => m.id === userId);
                if (ownerLeft && inside.length) ownerId = this.pickOwner(guild, room) || ownerId;
                if (emptySince === room.emptySince && ownerId === room.ownerId) return;
                const next = await this.commit({ ...room, emptySince, ownerId });
                if (ownerId !== room.ownerId) await this.refreshControl(guild, next);
                // Discord drops the status of an empty voice channel: set it again when people come back
                if (ownerId !== room.ownerId || (room.emptySince && !emptySince)) await this.crown(guild, next);
            });
        }
    }

    // --- Closing ------------------------------------------------------------------------

    /**
     * Close a room: the channel goes (unless it is already gone), the record stays a week.
     * @param {'empty'|'deleted'|'admin'} reason
     */
    close(guild, roomId, reason, actor = null, source = 'bot') {
        return this.serial(`room:${roomId}`, async () => {
            const room = this.roomsOf(guild.id).get(roomId);
            if (!room) return { ok: false, code: 'room_not_found' };
            if (reason !== 'deleted') {
                const channel = guild.channels.cache.get(room.channelId);
                try {
                    await channel?.delete(reason === 'empty' ? 'Приватная комната пустая' : 'Приватная комната закрыта');
                } catch (error) {
                    // Still there: keep managing it (the next sweep tries again) — no hidden orphan channel
                    if (error.code !== UNKNOWN_CHANNEL) {
                        console.error('Rooms: deleting the channel failed:', error.message || error);
                        return { ok: false, code: 'failed' };
                    }
                }
            }
            const closed = { ...room, status: 'closed', closedAt: new Date().toISOString(), closeReason: reason, ttl: CLOSED_TTL_SECONDS };
            await this.writeDoc(closed);
            this.forget(room);
            await this.log(guild.id, 'room.closed', actor, source, { roomId: room.id, channelId: room.channelId, name: room.name, reason });
            return { ok: true };
        });
    }

    /** Someone deleted the channel by hand */
    async onChannelDeleted(guild, channelId) {
        const room = this.roomByChannel(guild.id, channelId);
        if (room) await this.close(guild, room.id, 'deleted');
    }

    /** The minute check: missing channels, rooms empty for EMPTY_MS (also after a restart) */
    async sweep(guild, now = Date.now()) {
        // During a Discord outage the guild comes without channels: that is not «all deleted»
        if (guild.available === false) return;
        await this.ensureLoaded(guild.id);
        for (const room of [...this.roomsOf(guild.id).values()]) {
            const channel = guild.channels.cache.get(room.channelId);
            if (!channel) {
                await this.close(guild, room.id, 'deleted');
                continue;
            }
            if (humansIn(channel).length) {
                if (room.emptySince) await this.patch(guild, room.id, { emptySince: null });
                continue;
            }
            if (!room.emptySince) {
                // Empty and nobody knows since when (bot was down): count from now
                await this.patch(guild, room.id, { emptySince: new Date(now).toISOString() });
                continue;
            }
            if (now - Date.parse(room.emptySince) >= this.EMPTY_MS) await this.close(guild, room.id, 'empty');
        }
    }

    async adminClose(guild, roomId, actor, source) {
        if (!await this.fetchActor(guild, actor)) return { ok: false, code: 'forbidden' };
        return this.close(guild, roomId, 'admin', actor, source);
    }

    /** Open rooms for the panel */
    listOpen(guild) {
        return [...this.roomsOf(guild.id).values()]
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
            .map(room => {
                const channel = guild.channels.cache.get(room.channelId);
                const owner = guild.members.cache.get(room.ownerId);
                return {
                    id: room.id,
                    name: channel?.name || room.name,
                    channelId: room.channelId,
                    ownerId: room.ownerId,
                    ownerName: owner?.displayName || owner?.user?.username || null,
                    inside: humansIn(channel).length,
                    accessCount: room.memberIds.length,
                    createdAt: room.createdAt
                };
            });
    }

    // --- The public card ------------------------------------------------------------------

    async fetchCardMessage(guild, doc) {
        if (!doc?.messageId) return null;
        const channel = guild.channels.cache.get(doc.channelId);
        return channel?.messages.fetch(doc.messageId).catch(() => null) || null;
    }

    /** Post the card «Приватные комнаты» (in the same channel: edit it in place) */
    async publishCard(guild, channelId, actor, source) {
        if (!await this.fetchActor(guild, actor)) return { ok: false, code: 'forbidden' };
        const channel = guild.channels.cache.get(String(channelId || ''));
        if (!channel || !TEXT_TYPES.has(channel.type)) return { ok: false, code: 'channel_not_found' };
        const perms = guild.members.me && channel.permissionsFor(guild.members.me);
        if (![PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages].every(flag => perms?.has(flag))) {
            return { ok: false, code: 'bot_cannot_channel' };
        }
        const old = await this.readDoc(guild.id, 'card');
        const existing = old?.channelId === channel.id ? await this.fetchCardMessage(guild, old) : null;
        let messageId;
        if (existing) {
            await existing.edit(buildRoomsCard());
            messageId = existing.id;
        } else {
            if (old?.messageId) await guild.channels.cache.get(old.channelId)?.messages.delete(old.messageId).catch(() => {});
            messageId = (await channel.send(buildRoomsCard())).id;
        }
        const doc = { id: 'card', guildId: guild.id, kind: 'card', channelId: channel.id, messageId, publishedBy: actor.id, publishedAt: new Date().toISOString() };
        await this.writeDoc(doc);
        await this.log(guild.id, 'room.card_published', actor, source, { channelId: channel.id });
        return { ok: true, card: doc };
    }

    async describeCard(guild) {
        const doc = await this.readDoc(guild.id, 'card');
        if (!doc) return { channelId: null, channelName: null, messageUrl: null, state: 'none' };
        const message = await this.fetchCardMessage(guild, doc);
        return {
            channelId: doc.channelId,
            channelName: guild.channels.cache.get(doc.channelId)?.name || null,
            messageUrl: message ? `https://discord.com/channels/${guild.id}/${doc.channelId}/${doc.messageId}` : null,
            state: message ? 'published' : 'missing'
        };
    }
}

module.exports = new RoomService();
module.exports.helpers = { cleanName, cleanLimit, normalizeCode, humansIn, ALPHABET, ATTEMPT_LIMIT, ATTEMPT_WINDOW_MS };
