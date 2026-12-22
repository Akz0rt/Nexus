const crypto = require('node:crypto');
const { escapeMarkdown } = require('discord.js');
const GameService = require('./GameService');
const { normalize } = require('./search');

/**
 * Games members suggest (kind 'suggestion' in the game_roles container, per server).
 * The same game written another way is one suggestion with more votes. A moderator
 * approves it in the panel — the bot creates a nameless role with the icon and adds the
 * game — or rejects it with a reason. Everyone who suggested it gets a DM either way.
 */
const MAX_NAME = 50;
const MAX_COMMENT = 150;
const MAX_REASON = 200;
const MAX_PENDING_PER_AUTHOR = 3;
const MAX_ICON_BYTES = 256 * 1024;
const ICON_RE = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/;
// Discord needs a role name: the game roles carry an invisible one
const NAMELESS = '\u3164';
// No links, invites or mentions in what members type
const UNSAFE_RE = /@(everyone|here)|discord\.(gg|com\/invite)|https?:\/\/|www\.|<[@#&:a]/i;

function cleanText(value, max) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (text.length > max || UNSAFE_RE.test(text)) return null;
    return text;
}

class SuggestionService {
    constructor() {
        this.locks = new Map();
        this.notices = Promise.resolve(); // DMs about decisions, sent after the panel got its answer
    }

    /** One decision per suggestion at a time (two moderators clicking at once) */
    serial(key, task) {
        const run = (this.locks.get(key) || Promise.resolve()).then(task, task);
        const tail = run.catch(() => {});
        this.locks.set(key, tail);
        tail.then(() => { if (this.locks.get(key) === tail) this.locks.delete(key); });
        return run;
    }

    /** Every suggestion of a server, any status */
    async listAll(guildId) {
        await GameService.initialize();
        const { resources } = await GameService.container.items.query({
            query: "SELECT * FROM c WHERE c.guildId = @guildId AND c.kind = 'suggestion'",
            parameters: [{ name: '@guildId', value: guildId }]
        }, { partitionKey: guildId }).fetchAll();
        return resources;
    }

    /** Waiting for a decision, oldest first */
    async pending(guildId) {
        return (await this.listAll(guildId))
            .filter(doc => doc.status === 'pending')
            .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    }

    /**
     * A member suggests a game.
     * @returns {Promise<{ ok: true, code: 'created'|'voted', votes, suggestion } | { ok: false, code, gameName?, reason? }>}
     */
    async suggest(guild, member, { name, comment = '' }) {
        const cleanName = cleanText(name, MAX_NAME);
        if (!cleanName) return { ok: false, code: 'invalid_name' };
        const cleanComment = cleanText(comment, MAX_COMMENT);
        if (cleanComment === null) return { ok: false, code: 'invalid_comment' };
        const key = normalize(cleanName);
        if (!key) return { ok: false, code: 'invalid_name' };

        const games = GameService.usableGames(guild, await GameService.list(guild.id));
        const existing = games.find(game => [game.name, ...(game.aliases || [])].some(n => normalize(n) === key));
        if (existing) return { ok: false, code: 'game_exists', gameName: existing.name };

        const all = await this.listAll(guild.id);
        const same = all.filter(doc => doc.key === key);
        const rejected = same.find(doc => doc.status === 'rejected');
        if (rejected) return { ok: false, code: 'rejected', reason: rejected.reason || '' };
        const open = same.find(doc => doc.status === 'pending');
        if (open) {
            if (open.voters.includes(member.id)) return { ok: false, code: 'already_voted', votes: open.voters.length };
            open.voters.push(member.id);
            await GameService.save(open);
            await this.logMember(guild, member, open, 'voted');
            return { ok: true, code: 'voted', votes: open.voters.length, suggestion: open };
        }
        const mine = all.filter(doc => doc.status === 'pending' && doc.authorId === member.id);
        if (mine.length >= MAX_PENDING_PER_AUTHOR) return { ok: false, code: 'too_many', limit: MAX_PENDING_PER_AUTHOR };

        const suggestion = {
            id: crypto.randomUUID(), guildId: guild.id, kind: 'suggestion', key,
            name: cleanName, comment: cleanComment, authorId: member.id, voters: [member.id],
            status: 'pending', createdAt: new Date().toISOString()
        };
        await GameService.save(suggestion);
        await this.logMember(guild, member, suggestion, 'created');
        return { ok: true, code: 'created', votes: 1, suggestion };
    }

    /** Journal entry; it also tells the open panels to refresh their counter */
    async logMember(guild, member, doc, kind) {
        const actor = { id: member.id, tag: member.user?.username || member.id };
        await GameService.log(guild.id, 'game.suggested', actor, 'discord', { suggestionId: doc.id, gameName: doc.name, votes: doc.voters.length, kind });
    }

    async open(guild, id) {
        const doc = await GameService.get(guild.id, id);
        if (!doc || doc.kind !== 'suggestion') return { ok: false, code: 'suggestion_not_found' };
        if (doc.status !== 'pending') return { ok: false, code: 'suggestion_decided' };
        return { ok: true, doc };
    }

    /** Where the new role goes: right above the highest game role, below the bot and the moderator */
    async rolePosition(guild, actorMember) {
        const games = await GameService.list(guild.id);
        const top = games.reduce((max, game) => Math.max(max, guild.roles.cache.get(game.roleId)?.position ?? 0), 0);
        let limit = (guild.members.me?.roles?.highest?.position ?? Infinity) - 1;
        if (actorMember.id !== guild.ownerId) limit = Math.min(limit, actorMember.roles.highest.position - 1);
        return Math.max(1, Math.min(top + 1, limit));
    }

    /**
     * Approve: body = the game fields (name, emoji, description, aliases, cooldownMinutes)
     * and icon — a data URL (png/jpeg/webp, ≤ 256 KB). Creates the role, then the game.
     */
    async approve(guild, id, body, actor, source) {
        return this.serial(`${guild.id}/${id}`, () => this.approveNow(guild, id, body, actor, source));
    }

    async approveNow(guild, id, body, actor, source) {
        const actorMember = await GameService.fetchActor(guild, actor);
        if (!actorMember) return { ok: false, code: 'forbidden' };
        const found = await this.open(guild, id);
        if (!found.ok) return found;
        const checked = GameService.validateFields(guild, body);
        if (!checked.ok) return checked;
        let icon;
        if (body.icon) {
            if (!guild.features?.includes('ROLE_ICONS')) return { ok: false, field: 'icon', code: 'icons_unavailable' };
            const match = ICON_RE.exec(String(body.icon));
            icon = match ? Buffer.from(match[2], 'base64') : null;
            if (!icon || icon.length === 0 || icon.length > MAX_ICON_BYTES) return { ok: false, field: 'icon', code: 'invalid_icon' };
        }

        let role;
        try {
            role = await guild.roles.create({
                name: NAMELESS,
                icon,
                permissions: [],
                mentionable: true,
                hoist: false,
                reason: `Игра «${checked.fields.name}» по предложению участников`
            });
        } catch (error) {
            if (error.code === 50013) return { ok: false, code: 'bot_cannot_create_role' };
            if (error.code === 50035) return { ok: false, field: 'icon', code: 'invalid_icon' };
            if (error.code === 30005) return { ok: false, code: 'too_many_roles' };
            throw error;
        }
        // Moved next to the game roles separately: a failed move must not leave an orphan role
        try {
            await role.setPosition(await this.rolePosition(guild, actorMember), { reason: 'Рядом с ролями игр' });
        } catch (error) {
            await role.delete('Не удалось поставить роль игры на место').catch(() => {});
            if (error.code === 50013) return { ok: false, code: 'bot_cannot_create_role' };
            throw error;
        }
        const made = await GameService.create(guild, { ...body, roleId: role.id }, actor, source).catch(error => ({ ok: false, error }));
        if (!made.ok) {
            await role.delete('Игру не удалось добавить').catch(() => {});
            if (made.error) throw made.error;
            return made;
        }

        const doc = found.doc;
        Object.assign(doc, { status: 'approved', gameId: made.game.id, decidedBy: actor.id, decidedAt: new Date().toISOString() });
        await GameService.save(doc);
        await GameService.log(guild.id, 'game.suggestion_approved', actor, source, { suggestionId: doc.id, gameId: made.game.id, gameName: made.game.name, votes: doc.voters.length });
        const showcase = await GameService.getShowcase(guild.id).catch(() => null);
        const link = showcase?.messageId ? ` Возьмите роль в «Игровые роли»: https://discord.com/channels/${guild.id}/${showcase.channelId}/${showcase.messageId}` : '';
        this.notifyLater(guild, doc, `Игру «${escapeMarkdown(made.game.name)}», которую вы предлагали на сервере «${escapeMarkdown(guild.name)}», добавили!${link}`);
        return { ok: true, game: made.game, suggestion: doc };
    }

    async reject(guild, id, reason, actor, source) {
        return this.serial(`${guild.id}/${id}`, () => this.rejectNow(guild, id, reason, actor, source));
    }

    async rejectNow(guild, id, reason, actor, source) {
        const actorMember = await GameService.fetchActor(guild, actor);
        if (!actorMember) return { ok: false, code: 'forbidden' };
        const text = String(reason ?? '').trim();
        if (text.length > MAX_REASON) return { ok: false, field: 'reason', code: 'invalid_reason' };
        const found = await this.open(guild, id);
        if (!found.ok) return found;
        const doc = found.doc;
        Object.assign(doc, { status: 'rejected', reason: text, decidedBy: actor.id, decidedAt: new Date().toISOString() });
        await GameService.save(doc);
        await GameService.log(guild.id, 'game.suggestion_rejected', actor, source, { suggestionId: doc.id, gameName: doc.name, reason: text });
        this.notifyLater(guild, doc, `Игру «${escapeMarkdown(doc.name)}», которую вы предлагали на сервере «${escapeMarkdown(guild.name)}», не добавили.${text ? `\nПричина: ${escapeMarkdown(text)}` : ''}`);
        return { ok: true, suggestion: doc };
    }

    notifyLater(guild, doc, content) {
        this.notices = this.notices.then(() => this.notify(guild, doc, content)).catch(error =>
            console.error('Games: suggestion DMs failed:', error.message || error));
    }

    /** DM everyone who suggested it; closed DMs or members who left are skipped */
    async notify(guild, doc, content) {
        for (const userId of doc.voters) {
            const member = guild.members.cache.get(userId) || await guild.members.fetch(userId).catch(() => null);
            await member?.send({ content, allowedMentions: { parse: [] } }).catch(() => {});
        }
    }
}

module.exports = new SuggestionService();
module.exports.MAX_ICON_BYTES = MAX_ICON_BYTES;
module.exports.UNSAFE_RE = UNSAFE_RE;
