const express = require('express');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const RoleService = require('../../../services/RoleService');
const GameService = require('../../../modules/games/GameService');
const SuggestionService = require('../../../modules/games/SuggestionService');
const { isDangerous } = require('../../../modules/rolemenus/RoleMenuService');
const { actorOf } = require('../result');

// Game roles («Роли → Игры»). Mounted under /roles/games, behind the Manage Roles gate.
const router = express.Router({ mergeParams: true });

const STATUS = {
    forbidden: 403,
    role_higher: 403,
    game_not_found: 404,
    channel_not_found: 404,
    role_not_found: 404,
    bot_cannot_role: 409,
    bot_cannot_channel: 409,
    suggestion_not_found: 404,
    suggestion_decided: 409,
    icons_unavailable: 409,
    bot_cannot_create_role: 409,
    too_many_roles: 409
};

function describeSuggestion(guild, doc) {
    const author = guild.members.cache.get(doc.authorId);
    return {
        id: doc.id,
        name: doc.name,
        comment: doc.comment || '',
        votes: doc.voters.length,
        createdAt: doc.createdAt,
        author: { id: doc.authorId, name: author?.displayName || author?.user?.username || null }
    };
}

// «Nameless» roles carry an invisible character (Discord requires a name): show them as nameless
const INVISIBLE_RE = /[\s\u3164\u115f\u1160\u200b-\u200d\u2800\uffa0]/g;
function visibleName(name) {
    return String(name || '').replace(INVISIBLE_RE, '') ? name : '';
}

function describeGame(guild, game) {
    const role = guild.roles.cache.get(game.roleId);
    return {
        id: game.id,
        name: game.name,
        emoji: game.emoji || '',
        description: game.description || '',
        aliases: game.aliases || [],
        cooldownMinutes: game.cooldownMinutes,
        order: game.order,
        role: role
            ? { id: role.id, iconURL: role.iconURL?.() || null, color: role.hexColor, position: role.position, memberCount: role.members?.size ?? 0, mentionable: Boolean(role.mentionable) }
            : null,
        problems: GameService.problemsOf(guild, game)
    };
}

const run = (action, shape) => async (req, res, next) => {
    try {
        const result = await action(req, actorOf(req));
        if (!result.ok) {
            return res.status(STATUS[result.code] || 400).json({ error: result.code, field: result.field || null, roleName: result.roleName || null });
        }
        res.json({ ok: true, ...(await shape(req, result)) });
    } catch (error) {
        next(error);
    }
};
const withGame = (req, result) => (result.game ? { game: describeGame(req.guild, result.game) } : {});

router.get('/', async (req, res, next) => {
    try {
        const guild = req.guild;
        const viewer = guild.members.cache.get(req.session.userId) || null;
        const games = await GameService.list(guild.id);
        const takenBy = new Map(games.map(game => [game.roleId, game.id]));
        res.json({
            items: games.map(game => describeGame(guild, game)),
            // Game roles have no names: the form shows icon, colour and position
            roles: RoleService.assignableRoles(guild, viewer)
                .map(option => guild.roles.cache.get(option.id))
                .filter(role => role && !isDangerous(role))
                .map(role => ({ id: role.id, name: visibleName(role.name), iconURL: role.iconURL?.() || null, color: role.hexColor, position: role.position, takenBy: takenBy.get(role.id) || null })),
            channels: [...guild.channels.cache.values()]
                .filter(c => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
                .sort((a, b) => (a.parent?.rawPosition ?? -1) - (b.parent?.rawPosition ?? -1) || a.rawPosition - b.rawPosition)
                .map(c => ({ id: c.id, name: c.name, category: c.parent?.name || null })),
            showcase: await GameService.describeShowcase(guild),
            settings: await GameService.getSettings(guild.id),
            botCanMentionAll: Boolean(guild.members.me?.permissions?.has(PermissionFlagsBits.MentionEveryone)),
            // Role icons need server boost level 2
            roleIcons: Boolean(guild.features?.includes('ROLE_ICONS')),
            suggestions: (await SuggestionService.pending(guild.id)).map(doc => describeSuggestion(guild, doc))
        });
    } catch (error) {
        next(error);
    }
});

router.post('/', run((req, actor) => GameService.create(req.guild, req.body || {}, actor, 'panel'), withGame));
router.put('/order', run((req, actor) => GameService.reorder(req.guild, (req.body || {}).ids, actor, 'panel'), () => ({})));
router.put('/settings', run((req, actor) => GameService.saveSettings(req.guild, req.body || {}, actor, 'panel'), (req, result) => ({ settings: result.settings })));
router.put('/showcase', run(
    (req, actor) => GameService.publishShowcase(req.guild, (req.body || {}).channelId, actor, 'panel'),
    async req => ({ showcase: await GameService.describeShowcase(req.guild) })
));
// The body carries the role icon (≤ 256 KB as base64): read here, after sign-in and the Manage Roles gate (v2/index.js skips it)
router.post('/suggestions/:suggestionId/approve', express.json({ limit: '400kb' }), run(
    (req, actor) => SuggestionService.approve(req.guild, req.params.suggestionId, req.body || {}, actor, 'panel'), withGame));
router.post('/suggestions/:suggestionId/reject', run(
    (req, actor) => SuggestionService.reject(req.guild, req.params.suggestionId, (req.body || {}).reason, actor, 'panel'), () => ({})));
router.put('/:gameId', run((req, actor) => GameService.update(req.guild, req.params.gameId, req.body || {}, actor, 'panel'), withGame));
router.delete('/:gameId', run((req, actor) => GameService.delete(req.guild, req.params.gameId, actor, 'panel'), () => ({})));

module.exports = router;
