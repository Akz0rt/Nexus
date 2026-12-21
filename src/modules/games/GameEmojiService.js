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
            return emoji ? { id: emoji.id, name: emoji.name } : null;
        }
        if (role?.unicodeEmoji) return { name: role.unicodeEmoji };
        return ownEmoji(game);
    }

    /** Make the missing emojis, replace those of changed icons. Never throws */
    async sync(guild, games) {
        const manager = this.manager(guild);
        if (!manager) return;
        try {
            if (!this.fetched) {
                await manager.fetch();
                this.fetched = true;
            }
            for (const game of games) {
                const role = guild.roles.cache.get(game.roleId);
                if (!role?.icon) continue;
                const name = nameFor(game, role);
                if (manager.cache.some(e => e.name === name)) continue;
                try {
                    await manager.create({ attachment: role.iconURL({ size: ICON_SIZE, extension: 'png' }), name });
                } catch (error) {
                    console.error(`Games: emoji for «${game.name}» not made:`, error.message || error);
                    continue;
                }
                await this.removeOld(manager, game, name);
            }
        } catch (error) {
            console.error('Games: emoji sync failed:', error.message || error);
        }
    }

    async removeOld(manager, game, keep = null) {
        const prefix = `${keyOf(game)}_`;
        for (const emoji of [...manager.cache.values()]) {
            if (emoji.name.startsWith(prefix) && emoji.name !== keep) await manager.delete(emoji).catch(() => {});
        }
    }

    /** The game was deleted */
    async forget(guild, game) {
        const manager = this.manager(guild);
        if (manager) await this.removeOld(manager, game).catch(() => {});
    }
}

module.exports = new GameEmojiService();
