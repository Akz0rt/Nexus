const express = require('express');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const RoomService = require('../../../modules/rooms/RoomService');
const { actorOf } = require('../result');

// Private rooms («Голос → Приватные комнаты»). Any panel user sees them; changes need
// Manage Channels (checked by RoomService).
const router = express.Router({ mergeParams: true });

const STATUS = {
    forbidden: 403,
    room_not_found: 404,
    category_not_found: 404,
    channel_not_found: 404,
    bot_cannot_channel: 409
};

const run = action => async (req, res, next) => {
    try {
        const result = await action(req, actorOf(req));
        if (!result.ok) return res.status(STATUS[result.code] || 400).json({ error: result.code });
        res.json({ ok: true, ...(result.settings ? { settings: result.settings } : {}) });
    } catch (error) {
        next(error);
    }
};

router.get('/', async (req, res, next) => {
    try {
        const { guild } = req;
        await RoomService.ensureLoaded(guild.id);
        const byPosition = (a, b) => a.rawPosition - b.rawPosition;
        const viewer = guild.members.cache.get(req.session.userId);
        res.json({
            settings: await RoomService.getSettings(guild.id),
            categories: [...guild.channels.cache.values()]
                .filter(c => c.type === ChannelType.GuildCategory)
                .sort(byPosition)
                .map(c => ({ id: c.id, name: c.name })),
            channels: [...guild.channels.cache.values()]
                .filter(c => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
                .sort(byPosition)
                .map(c => ({ id: c.id, name: c.name, category: c.parent?.name || null })),
            card: await RoomService.describeCard(guild),
            rooms: RoomService.listOpen(guild),
            canManage: Boolean(viewer?.permissions.has(PermissionFlagsBits.ManageChannels))
        });
    } catch (error) {
        next(error);
    }
});

router.put('/settings', run((req, actor) => RoomService.saveSettings(req.guild, req.body || {}, actor, 'panel')));
router.put('/card', run((req, actor) => RoomService.publishCard(req.guild, (req.body || {}).channelId, actor, 'panel')));
router.post('/:roomId/close', run((req, actor) => RoomService.adminClose(req.guild, req.params.roomId, actor, 'panel')));

module.exports = router;
