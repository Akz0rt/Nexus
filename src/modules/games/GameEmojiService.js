/**
 * Picker buttons can show an emoji but not a picture, so the bot keeps one application
 * emoji per game made from its role icon (application emojis belong to the bot: they take
 * no server emoji slots). The name carries the game and the icon version:
 * g<20 hex of the game id>_<8 chars of the icon hash>; a new icon → a new emoji.
 */
const ICON_SIZE = 128;

function keyOf(game) {
    return `g${String(game.id).replace(/[^0-9a-f]/gi, '').toLowerCase().slice(0, 20)}`;
}

function versionOf(role) {
    return String(role.icon).toLowerCase().replace(/[^0-9a-z]/g, '').slice(-8);
}

function nameFor(game, role) {
    return `${keyOf(game)}_${versionOf(role)}`;
}

/** The game's own emoji field: unicode or a custom <:name:id> */
function ownEmoji(game) {
    const custom = /^<a?:(\w+):(\d+)>$/.exec(game.emoji || '');
    if (custom) return { id: custom[2], name: custom[1] };
    return game.emoji ? { name: game.emoji } : null;
}

class GameEmojiService {
    constructor() {
        this.chain = Promise.resolve(); // uploads go one after another: no double upload
        this.queued = new Set(); // emoji names waiting in the chain
        this.failedAt = new Map(); // name → when its upload failed
        this.FAILURE_BACKOFF_MS = 60 * 60 * 1000;
        this.fetched = false;
    }

    keyOf(game) {
        return keyOf(game);
    }

    manager(guild) {
        return guild.client?.application?.emojis || null;
    }

    /** What a picker button shows: the role icon as an emoji, the role's unicode icon, the game emoji, or nothing */
    emojiFor(guild, game) {
        const role = guild.roles.cache.get(game.roleId);
        if (role?.icon) {
            const name = nameFor(game, role);
            const emoji = this.manager(guild)?.cache.find(e => e.name === name);
            if (emoji) return { id: emoji.id, name: emoji.name };
        } else if (role?.unicodeEmoji) {
            return { name: role.unicodeEmoji };
        }
        return ownEmoji(game);
    }

    recentlyFailed(name, now = Date.now()) {
        const at = this.failedAt.get(name);
        return at !== undefined && now - at < this.FAILURE_BACKOFF_MS;
    }

    /** Make the missing emojis, replace those of changed icons. Never throws */
    sync(guild, games) {
        const manager = this.manager(guild);
        if (!manager) return Promise.resolve();
        const work = [];
        for (const game of games) {
            const role = guild.roles.cache.get(game.roleId);
            if (!role?.icon) continue;
            const name = nameFor(game, role);
            if (manager.cache.some(e => e.name === name) || this.queued.has(name) || this.recentlyFailed(name)) continue;
            this.queued.add(name);
            work.push({ game, role, name });
        }
        if (work.length === 0) return this.chain;
        this.chain = this.chain.then(() => this.upload(manager, work)).catch(error =>
            console.error('Games: emoji sync failed:', error.message || error));
        return this.chain;
    }

    async upload(manager, work) {
        try {
            if (!this.fetched) {
                await manager.fetch();
                this.fetched = true;
            }
            for (const { game, role, name } of work) {
                if (manager.cache.some(e => e.name === name)) continue;
                try {
                    await manager.create({ attachment: role.iconURL({ size: ICON_SIZE, extension: 'png' }), name });
                    this.failedAt.delete(name);
                } catch (error) {
                    this.failedAt.set(name, Date.now());
                    console.error(`Games: emoji for «${game.name}» not made:`, error.message || error);
                    continue;
                }
                await this.removeOld(manager, game, name);
            }
        } finally {
            for (const { name } of work) this.queued.delete(name);
        }
    }

    async removeOld(manager, game, keep = null) {
        const prefix = `${keyOf(game)}_`;
        for (const emoji of [...manager.cache.values()]) {
            if (!emoji.name.startsWith(prefix) || emoji.name === keep) continue;
            // discord.js deletes over REST only: drop it from the cache too
            if (await manager.delete(emoji).then(() => true, () => false)) manager.cache.delete(emoji.id);
        }
    }

    /** The game was deleted */
    async forget(guild, game) {
        const manager = this.manager(guild);
        if (manager) await this.removeOld(manager, game).catch(() => {});
    }
}

module.exports = new GameEmojiService();
