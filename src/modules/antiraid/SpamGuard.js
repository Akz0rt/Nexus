const { PermissionFlagsBits } = require('discord.js');
const GuildSettingsService = require('../../services/GuildSettingsService');
const AuditLogService = require('../../services/AuditLogService');

/**
 * Antispam (part of Antiraid): a message with 5+ mentions, the same text in 3 channels within
 * 30 seconds, or an invite link from a newcomer still waiting for the pass — the messages go,
 * the author gets a timeout. Boosters, moderators (Manage Messages) and bots are never touched.
 */
const MENTION_LIMIT = 5;
const DUPLICATE_CHANNELS = 3;
const DUPLICATE_WINDOW_MS = 30_000;
const MIN_DUPLICATE_LENGTH = 10; // «+» or «ку» in three channels is not spam
const INVITE_RE = /(?:discord\.gg|discord(?:app)?\.com\/invite)\/[\w-]+/i;
const SYSTEM_ACTOR = { id: 'antiraid', tag: 'Антирейд' };

const RULE_TEXT = {
    mentions: 'много упоминаний',
    duplicate: 'одно сообщение в нескольких каналах',
    invite: 'ссылка-приглашение от новичка'
};

const INVISIBLE_RE = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;

/** What a link really says: invisible characters out, %xx decoded, «//» collapsed, lower case */
function unmask(text) {
    // NFKC: full-width letters and dots («ｄｉｓｃｏｒｄ．gg») become plain ones
    return String(text || '')
        .normalize('NFKC')
        .replace(INVISIBLE_RE, '')
        .replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/\\/g, '/')
        .replace(/\/{2,}/g, '/')
        .toLowerCase();
}

function normalize(text) {
    return String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

class SpamGuard {
    constructor() {
        this.reset();
    }

    reset() {
        this.recent = new Map(); // guildId:userId:text -> [{ channelId, message, at }]
        this.flagged = new Map(); // the same key -> until (ms): later copies go at once
    }

    isExempt(message) {
        const member = message.member;
        if (!member || message.author?.bot || message.webhookId) return true;
        if (member.premiumSince) return true;
        return Boolean(member.permissions?.has(PermissionFlagsBits.ManageMessages));
    }

    /** Forget copies older than the window (all of them, now and then) */
    prune(now) {
        for (const [key, list] of this.recent) {
            const fresh = list.filter(entry => now - entry.at < DUPLICATE_WINDOW_MS);
            if (fresh.length) this.recent.set(key, fresh);
            else this.recent.delete(key);
        }
        for (const [key, until] of this.flagged) if (now >= until) this.flagged.delete(key);
    }

    /** @returns {{ rule: string, messages: object[] } | null} */
    check(message, settings, now, { duplicates = true } = {}) {
        const { mentions } = message;
        const mentionCount = (mentions?.users?.size || 0) + (mentions?.roles?.size || 0) + (mentions?.everyone ? 1 : 0);
        if (mentionCount >= MENTION_LIMIT) return { rule: 'mentions', messages: [message] };

        if (settings.unverifiedRoleId && message.member.roles?.cache?.has(settings.unverifiedRoleId) && INVITE_RE.test(unmask(message.content))) {
            return { rule: 'invite', messages: [message] };
        }

        const text = normalize(message.content);
        if (!duplicates || text.length < MIN_DUPLICATE_LENGTH) return null;
        if (this.recent.size + this.flagged.size > 1000) this.prune(now);
        const key = `${message.guild.id}:${message.author.id}:${text}`;
        if (now < (this.flagged.get(key) || 0)) return { rule: 'duplicate', messages: [message] };
        const list = (this.recent.get(key) || []).filter(entry => now - entry.at < DUPLICATE_WINDOW_MS);
        list.push({ channelId: message.channelId, message, at: now });
        this.recent.set(key, list);
        const channels = new Set(list.map(entry => entry.channelId));
        if (channels.size >= DUPLICATE_CHANNELS) {
            this.recent.delete(key);
            this.flagged.set(key, now + DUPLICATE_WINDOW_MS);
            return { rule: 'duplicate', messages: list.map(entry => entry.message) };
        }
        return null;
    }

    /** A new message: check it and act; never throws */
    async handle(message, now = Date.now()) {
        return this.run(message, now, {});
    }

    /** An edited message: an invite or a pile of mentions added later is the same thing */
    async handleEdit(oldMessage, newMessage, now = Date.now()) {
        let message = newMessage;
        if (message.partial) message = await message.fetch().catch(() => null);
        if (!message || message.content === oldMessage?.content) return null; // embeds loading, pins: not a new text
        return this.run(message, now, { duplicates: false });
    }

    async run(message, now, options) {
        if (!message.guild || this.isExempt(message)) return null;
        const settings = await GuildSettingsService.get(message.guild.id);
        const { antiraid } = settings;
        if (!antiraid.enabled || !antiraid.spam.enabled) return null;
        const found = this.check(message, settings, now, options);
        if (!found) return null;
        await this.act(message, antiraid, found);
        return found;
    }

    async act(message, antiraid, found) {
        const member = message.member;
        // Timeout first: no more copies while we delete. A member above the bot can't be timed out
        if (member.moderatable !== false) {
            try {
                await member.timeout(antiraid.spam.timeoutMinutes * 60_000, `Антирейд: ${RULE_TEXT[found.rule]}`);
            } catch (error) {
                console.error('Antispam: timeout failed:', error.message || error);
            }
        }
        let deleted = 0;
        for (const copy of found.messages) {
            try {
                await copy.delete();
                deleted++;
            } catch (error) {
                if (error.code !== 10008) console.error('Antispam: delete failed:', error.message || error); // 10008: already gone
            }
        }
        await AuditLogService.log({
            guildId: message.guild.id,
            action: 'antiraid.spam',
            actorId: SYSTEM_ACTOR.id,
            actorTag: SYSTEM_ACTOR.tag,
            targetIds: [message.author.id],
            source: 'auto',
            details: { rule: found.rule, channelId: message.channelId, deleted }
        });
    }
}

module.exports = new SpamGuard();
