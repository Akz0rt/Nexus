const { CosmosClient } = require('@azure/cosmos');
const { cleanAliases } = require('./search');
const GameEmojiService = require('./GameEmojiService');
const crypto = require('node:crypto');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const config = require('../../config');
const AuditLogService = require('../../services/AuditLogService');
const { roleProblem } = require('../../services/RoleService');
const { isDangerous } = require('../rolemenus/RoleMenuService');
const { buildShowcaseMessage } = require('./card');

const CONTAINER = 'game_roles';
const DEFAULT_COOLDOWN = 20;
const MAX_COOLDOWN = 24 * 60;
const CUSTOM_EMOJI_RE = /^<a?:\w{2,32}:(\d{17,20})>$/;
const RGI_EMOJI_RE = /^\p{RGI_Emoji}$/v;
const SHOWCASE_ID = 'showcase';
const SHOWCASE_FORMAT = 'v2';
const SETTINGS_ID = 'settings';
const DEFAULT_CALL_OPEN = 120; // minutes a /play call stays open; then its card is deleted
const MIN_CALL_OPEN = 30;
const MAX_CALL_OPEN = 720;
const TEXT_TYPES = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);

/** '' | unicode emoji | custom emoji of this server; null = invalid */
function cleanEmoji(guild, value) {
    const emoji = String(value ?? '').trim();
    if (!emoji) return '';
    const custom = emoji.match(CUSTOM_EMOJI_RE);
    if (custom) return guild.emojis?.cache?.has(custom[1]) ? emoji : null;
    // Only a real emoji: Discord rejects the whole picker message for an option emoji like «•»
    return RGI_EMOJI_RE.test(emoji) || RGI_EMOJI_RE.test(`${emoji}\ufe0f`) ? emoji : null;
}

/**
 * Game roles: the server's game roles have no visible name (only an icon), so the bot keeps
 * what each one is — game name, emoji, description, /play cooldown.
 */
class GameService {
    constructor() {
        this.client = null;
        this.container = null;
        this.initialized = false;
        this.openCallsSource = null;
        this.refreshTimers = new Map();
        this.SHOWCASE_DEBOUNCE_MS = 5000;
    }

    async initialize() {
        if (this.initialized) return;
        this.client = new CosmosClient({ endpoint: config.cosmosEndpoint, key: config.cosmosKey });
        const database = this.client.database(config.cosmosDbName);
        await database.containers.createIfNotExists({ id: CONTAINER, partitionKey: { paths: ['/guildId'] } });
        this.container = database.container(CONTAINER);
        this.initialized = true;
    }

    async get(guildId, id) {
        await this.initialize();
        try {
            const { resource } = await this.container.item(String(id), guildId).read();
            return resource || null;
        } catch (error) {
            if (error.code === 404) return null;
            throw error;
        }
    }

    /** Games of a server in showcase order */
    async list(guildId) {
        await this.initialize();
        const { resources } = await this.container.items.query({
            query: "SELECT * FROM c WHERE c.guildId = @guildId AND c.kind = 'game'",
            parameters: [{ name: '@guildId', value: guildId }]
        }, { partitionKey: guildId }).fetchAll();
        return resources.sort((a, b) => a.order - b.order || String(a.createdAt).localeCompare(String(b.createdAt)));
    }

    async save(doc) {
        await this.initialize();
        doc.updatedAt = new Date().toISOString();
        await this.container.items.upsert(doc);
        return doc;
    }

    async remove(guildId, id) {
        await this.initialize();
        await this.container.item(String(id), guildId).delete().catch(error => { if (error.code !== 404) throw error; });
    }

    async fetchActor(guild, actor) {
        const member = guild.members.cache.get(actor.id) || await guild.members.fetch(actor.id).catch(() => null);
        return member?.permissions.has(PermissionFlagsBits.ManageRoles) ? member : null;
    }

    /** Everything but the role: name, description, other names, emoji, cooldown */
    validateFields(guild, body) {
        const fail = (field, code) => ({ ok: false, field, code });
        const name = String(body.name ?? '').trim();
        if (!name || name.length > 50) return fail('name', 'invalid_name');
        const description = String(body.description ?? '').trim();
        if (description.length > 150) return fail('description', 'invalid_description');
        const aliases = cleanAliases(body.aliases);
        if (aliases === null) return fail('aliases', 'invalid_aliases');
        const emoji = cleanEmoji(guild, body.emoji);
        if (emoji === null) return fail('emoji', 'invalid_emoji');
        const cooldownMinutes = body.cooldownMinutes === undefined || body.cooldownMinutes === null || body.cooldownMinutes === ''
            ? DEFAULT_COOLDOWN
            : Number(body.cooldownMinutes);
        if (!Number.isInteger(cooldownMinutes) || cooldownMinutes < 1 || cooldownMinutes > MAX_COOLDOWN) return fail('cooldownMinutes', 'invalid_cooldown');
        return { ok: true, fields: { name, emoji, description, aliases, cooldownMinutes } };
    }

    /** @returns {Promise<{ ok: true, fields } | { ok: false, field, code, roleName? }>} */
    async validate(guild, actorMember, body, { exceptId = null } = {}) {
        const fail = (field, code, extra = {}) => ({ ok: false, field, code, ...extra });
        const checked = this.validateFields(guild, body);
        if (!checked.ok) return checked;

        const role = guild.roles.cache.get(String(body.roleId ?? ''));
        const problem = roleProblem(guild, actorMember, role);
        if (problem) return fail('roleId', problem, { roleName: role?.name || null });
        if (isDangerous(role)) return fail('roleId', 'role_dangerous', { roleName: role.name });
        const games = await this.list(guild.id);
        if (games.some(game => game.roleId === role.id && game.id !== exceptId)) return fail('roleId', 'role_taken');
        return { ok: true, fields: { roleId: role.id, ...checked.fields } };
    }

    /** What stops this game from working: role_not_found, bot_cannot_role, role_dangerous, ping_blocked */
    problemsOf(guild, game) {
        const role = guild.roles.cache.get(game.roleId);
        if (!role) return ['role_not_found'];
        const problems = [];
        if (!role.editable || role.managed) problems.push('bot_cannot_role');
        if (isDangerous(role)) problems.push('role_dangerous');
        if (!role.mentionable && !guild.members.me?.permissions?.has(PermissionFlagsBits.MentionEveryone)) problems.push('ping_blocked');
        return problems;
    }

    async log(guildId, action, actor, source, details) {
        await AuditLogService.log({ guildId, action, actorId: actor.id, actorTag: actor.tag, source, details });
    }

    async create(guild, body, actor, source) {
        const actorMember = await this.fetchActor(guild, actor);
        if (!actorMember) return { ok: false, code: 'forbidden' };
        const check = await this.validate(guild, actorMember, body);
        if (!check.ok) return check;
        const games = await this.list(guild.id);
        const game = {
            id: crypto.randomUUID(), guildId: guild.id, kind: 'game', ...check.fields,
            order: games.reduce((max, g) => Math.max(max, g.order ?? 0), -1) + 1,
            createdBy: actor.id, createdAt: new Date().toISOString()
        };
        await this.save(game);
        await this.log(guild.id, 'game.created', actor, source, { gameId: game.id, gameName: game.name, roleId: game.roleId });
        GameEmojiService.sync(guild, [game]); // the role icon for the picker button, in the background
        await this.refreshShowcase(guild);
        return { ok: true, game };
    }

    async update(guild, id, body, actor, source) {
        const actorMember = await this.fetchActor(guild, actor);
        if (!actorMember) return { ok: false, code: 'forbidden' };
        const game = await this.get(guild.id, id);
        if (!game || game.kind !== 'game') return { ok: false, code: 'game_not_found' };
        const check = await this.validate(guild, actorMember, body, { exceptId: game.id });
        if (!check.ok) return check;
        Object.assign(game, check.fields);
        await this.save(game);
        await this.log(guild.id, 'game.updated', actor, source, { gameId: game.id, gameName: game.name, roleId: game.roleId });
        GameEmojiService.sync(guild, [game]);
        await this.refreshShowcase(guild);
        return { ok: true, game };
    }

    async delete(guild, id, actor, source) {
        const actorMember = await this.fetchActor(guild, actor);
        if (!actorMember) return { ok: false, code: 'forbidden' };
        const game = await this.get(guild.id, id);
        if (!game || game.kind !== 'game') return { ok: false, code: 'game_not_found' };
        await this.remove(guild.id, game.id);
        await this.log(guild.id, 'game.deleted', actor, source, { gameId: game.id, gameName: game.name, roleId: game.roleId });
        GameEmojiService.forget(guild, game);
        await this.refreshShowcase(guild);
        return { ok: true };
    }

    /** ids = every game id of the server, in the new order */
    async reorder(guild, ids, actor, source) {
        const actorMember = await this.fetchActor(guild, actor);
        if (!actorMember) return { ok: false, code: 'forbidden' };
        const games = await this.list(guild.id);
        const wanted = Array.isArray(ids) ? ids.map(String) : [];
        if (wanted.length !== games.length || new Set(wanted).size !== wanted.length || !games.every(g => wanted.includes(g.id))) {
            return { ok: false, code: 'invalid_order' };
        }
        for (const game of games) {
            const order = wanted.indexOf(game.id);
            if (game.order !== order) await this.save({ ...game, order });
        }
        await this.log(guild.id, 'game.reordered', actor, source, { count: games.length });
        await this.refreshShowcase(guild);
        return { ok: true };
    }

    /** Games members may pick and call: the role exists, the bot can give it, it is safe */
    usableGames(guild, games) {
        return games.filter(game => !this.problemsOf(guild, game).some(p => p !== 'ping_blocked'));
    }

    /** Server settings of game roles: { callOpenMinutes } */
    async getSettings(guildId) {
        const doc = await this.get(guildId, SETTINGS_ID);
        return { callOpenMinutes: doc?.callOpenMinutes ?? DEFAULT_CALL_OPEN };
    }

    async saveSettings(guild, body, actor, source) {
        const actorMember = await this.fetchActor(guild, actor);
        if (!actorMember) return { ok: false, code: 'forbidden' };
        const minutes = typeof body.callOpenMinutes === 'number' ? body.callOpenMinutes : NaN;
        if (!Number.isInteger(minutes) || minutes < MIN_CALL_OPEN || minutes > MAX_CALL_OPEN) {
            return { ok: false, field: 'callOpenMinutes', code: 'invalid_call_open' };
        }
        await this.save({ id: SETTINGS_ID, guildId: guild.id, kind: 'settings', callOpenMinutes: minutes });
        await this.log(guild.id, 'game.settings_updated', actor, source, { callOpenMinutes: minutes });
        return { ok: true, settings: { callOpenMinutes: minutes } };
    }

    async getShowcase(guildId) {
        const doc = await this.get(guildId, SHOWCASE_ID);
        return doc?.kind === 'showcase' ? doc : null;
    }

    async saveShowcase(doc) {
        return this.save({ ...doc, id: SHOWCASE_ID, kind: 'showcase' });
    }

    async fetchShowcaseMessage(guild, showcase) {
        if (!showcase?.messageId) return null;
        const channel = guild.channels.cache.get(showcase.channelId);
        return channel?.messages.fetch(showcase.messageId).catch(() => null) || null;
    }

    async publishShowcase(guild, channelId, actor, source) {
        const actorMember = await this.fetchActor(guild, actor);
        if (!actorMember) return { ok: false, code: 'forbidden' };
        const channel = guild.channels.cache.get(String(channelId || ''));
        if (!channel || !TEXT_TYPES.has(channel.type)) return { ok: false, code: 'channel_not_found' };
        const perms = channel.permissionsFor(guild.members.me);
        if (![PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks].every(f => perms?.has(f))) {
            return { ok: false, code: 'bot_cannot_channel' };
        }
        const games = this.usableGames(guild, await this.list(guild.id));
        if (games.length === 0) return { ok: false, code: 'no_games' };

        const payload = await this.showcasePayload(guild, games);
        const old = await this.getShowcase(guild.id);
        // An old-format message can't become the new one: it is posted again
        const existing = old?.channelId === channel.id && old.format === SHOWCASE_FORMAT ? await this.fetchShowcaseMessage(guild, old) : null;
        let messageId;
        if (existing) {
            await existing.edit(payload);
            messageId = existing.id;
        } else {
            if (old?.messageId) await guild.channels.cache.get(old.channelId)?.messages.delete(old.messageId).catch(() => {});
            messageId = (await channel.send(payload)).id;
        }
        const showcase = await this.saveShowcase({ guildId: guild.id, channelId: channel.id, messageId, format: SHOWCASE_FORMAT, publishedBy: actor.id });
        await this.log(guild.id, 'game.showcase_published', actor, source, { channelId: channel.id, gameCount: games.length });
        return { ok: true, showcase };
    }

    /** The showcase with the open calls (set by GameCallService: it depends on this service) */
    async showcasePayload(guild, games) {
        const all = this.openCallsSource ? await this.openCallsSource(guild.id).catch(() => []) : [];
        // Only calls everyone could see anyway: a call in a private channel stays private
        const calls = all.filter(call => guild.channels.cache.get(call.channelId)
            ?.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel));
        return buildShowcaseMessage(games, guild, { calls });
    }

    /**
     * A call opened, closed or got a responder: refresh the showcase a moment later, once
     * for a burst of clicks (Discord limits message edits)
     */
    scheduleShowcaseRefresh(guild) {
        if (this.refreshTimers.has(guild.id)) return;
        const timer = setTimeout(() => {
            this.refreshTimers.delete(guild.id);
            this.refreshShowcase(guild).catch(error => console.error('Games: showcase refresh failed:', error.message || error));
        }, this.SHOWCASE_DEBOUNCE_MS);
        timer.unref?.();
        this.refreshTimers.set(guild.id, timer);
    }

    /** After a catalog change: edit the showcase in place. @returns {'none'|'updated'|'missing'} */
    async refreshShowcase(guild) {
        const showcase = await this.getShowcase(guild.id);
        if (!showcase) return 'none';
        const message = await this.fetchShowcaseMessage(guild, showcase);
        if (!message) return 'missing';
        const payload = await this.showcasePayload(guild, this.usableGames(guild, await this.list(guild.id)));
        if (showcase.format === SHOWCASE_FORMAT) {
            await message.edit(payload);
        } else {
            const channel = guild.channels.cache.get(showcase.channelId);
            const posted = await channel.send(payload);
            await channel.messages.delete(showcase.messageId).catch(() => {});
            await this.saveShowcase({ ...showcase, messageId: posted.id, format: SHOWCASE_FORMAT });
        }
        return 'updated';
    }

    async describeShowcase(guild) {
        const showcase = await this.getShowcase(guild.id);
        if (!showcase) return { channelId: null, channelName: null, messageUrl: null, state: 'none' };
        const message = await this.fetchShowcaseMessage(guild, showcase);
        return {
            channelId: showcase.channelId,
            channelName: guild.channels.cache.get(showcase.channelId)?.name || null,
            messageUrl: message ? `https://discord.com/channels/${guild.id}/${showcase.channelId}/${showcase.messageId}` : null,
            state: message ? 'published' : 'missing'
        };
    }

    /**
     * A member submitted one picker select: selectedIds = ticked games, scopeIds = every game
     * of that select. Only roles of usable games in scope change; one role write at most.
     * @returns {Promise<{ ok: true, added: string[], removed: string[] }>}
     */
    async pick(guild, member, selectedIds, scopeIds) {
        const scope = new Set(scopeIds.map(String));
        const selected = new Set(selectedIds.map(String));
        const games = this.usableGames(guild, await this.list(guild.id)).filter(game => scope.has(game.id));
        const add = games.filter(game => selected.has(game.id) && !member.roles.cache.has(game.roleId));
        const drop = games.filter(game => !selected.has(game.id) && member.roles.cache.has(game.roleId));
        if (add.length || drop.length) {
            const dropIds = new Set(drop.map(game => game.roleId));
            const next = [...member.roles.cache.keys()].filter(id => !dropIds.has(id) && id !== guild.id);
            await member.roles.set([...next, ...add.map(game => game.roleId)], 'Игровые роли');
        }
        // held: the member's roles after this change (the cached member may update later)
        const dropIds = new Set(drop.map(game => game.roleId));
        const held = [...member.roles.cache.keys()].filter(id => !dropIds.has(id));
        for (const game of add) if (!held.includes(game.roleId)) held.push(game.roleId);
        return { ok: true, added: add.map(game => game.name), removed: drop.map(game => game.name), held };
    }
}

module.exports = new GameService();
module.exports.DEFAULT_COOLDOWN = DEFAULT_COOLDOWN;
module.exports.cleanEmoji = cleanEmoji;
