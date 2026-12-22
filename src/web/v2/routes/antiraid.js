const express = require('express');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const GuildSettingsService = require('../../../services/GuildSettingsService');
const AuditLogService = require('../../../services/AuditLogService');
const TaskService = require('../../../services/TaskService');
const RaidService = require('../../../modules/antiraid/RaidService');
const { actorOf } = require('../result');

// Settings → «Антирейд». Anyone with panel access sees it; settings need Administrator,
// removing a wave needs Kick Members (kick) or Ban Members (ban).
const router = express.Router({ mergeParams: true });

const TEXT_TYPES = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);
const RANGES = {
    joins: [3, 100],
    windowSeconds: [10, 600],
    autoUnlockMinutes: [0, 1440],
    'youngKick.days': [1, 90],
    'spam.timeoutMinutes': [1, 1440]
};

async function viewerOf(req) {
    const { guild } = req;
    return guild.members.cache.get(req.session.userId) || guild.members.fetch(req.session.userId).catch(() => null);
}

const can = (member, flag) => Boolean(member?.permissions.has(flag));

function serializeRaid(raid, waiting) {
    return {
        id: raid.id,
        startedAt: raid.startedAt,
        endedAt: raid.endedAt,
        active: !raid.endedAt,
        members: raid.memberIds.length,
        waiting,
        joins: raid.joins,
        windowSeconds: raid.windowSeconds,
        lockdownByUs: raid.lockdownByUs
    };
}

router.get('/', async (req, res, next) => {
    try {
        const { guild } = req;
        const viewer = await viewerOf(req);
        const { antiraid } = await GuildSettingsService.get(guild.id);
        const raids = (await RaidService.listRaids(guild.id)).slice(0, 5);
        const rows = [];
        for (const raid of raids) rows.push(serializeRaid(raid, ((await RaidService.waveWaiting(guild, raid.id)) || []).length));
        // A deleted alert channel reads as none, so the form can still be saved
        const settings = { ...antiraid, alertChannelId: TEXT_TYPES.has(guild.channels.cache.get(antiraid.alertChannelId)?.type) ? antiraid.alertChannelId : null };
        res.json({
            settings,
            channels: [...guild.channels.cache.values()]
                .filter(channel => TEXT_TYPES.has(channel.type))
                .sort((a, b) => (a.rawPosition || 0) - (b.rawPosition || 0))
                .map(channel => ({ id: channel.id, name: channel.name })),
            raids: rows,
            canManage: can(viewer, PermissionFlagsBits.Administrator),
            canKick: can(viewer, PermissionFlagsBits.KickMembers),
            canBan: can(viewer, PermissionFlagsBits.BanMembers)
        });
    } catch (error) {
        next(error);
    }
});

/** The next settings from a partial body, or { field } of the first wrong value */
function nextSettings(current, body, guild) {
    const next = structuredClone(current);
    for (const group of ['youngKick', 'spam']) {
        if (group in body && (typeof body[group] !== 'object' || body[group] === null || Array.isArray(body[group]))) return { field: group };
    }
    for (const key of ['enabled', 'autoLockdown']) if (key in body) next[key] = body[key] === true;
    if (body.youngKick && 'enabled' in body.youngKick) next.youngKick.enabled = body.youngKick.enabled === true;
    if (body.spam && 'enabled' in body.spam) next.spam.enabled = body.spam.enabled === true;
    for (const [path, [min, max]] of Object.entries(RANGES)) {
        const [group, key] = path.includes('.') ? path.split('.') : [null, path];
        const source = group ? body[group] : body;
        if (!source || !(key in source)) continue;
        const value = source[key];
        if (!Number.isInteger(value) || value < min || value > max) return { field: path };
        if (group) next[group][key] = value;
        else next[key] = value;
    }
    if ('alertChannelId' in body) {
        const id = body.alertChannelId ? String(body.alertChannelId) : null;
        if (id && !TEXT_TYPES.has(guild.channels.cache.get(id)?.type)) return { field: 'alertChannelId' };
        next.alertChannelId = id;
    }
    return { next };
}

router.put('/settings', async (req, res, next) => {
    try {
        const { guild } = req;
        if (!can(await viewerOf(req), PermissionFlagsBits.Administrator)) return res.status(403).json({ error: 'forbidden' });
        const { antiraid } = await GuildSettingsService.get(guild.id);
        const { next: settings, field } = nextSettings(antiraid, req.body || {}, guild);
        if (field) return res.status(400).json({ error: 'invalid_value', field });
        await GuildSettingsService.update(guild.id, { antiraid: settings });
        const actor = actorOf(req);
        await AuditLogService.log({
            guildId: guild.id, action: 'antiraid.settings_updated', actorId: actor.id, actorTag: actor.tag || null,
            source: 'panel', details: { enabled: settings.enabled, fields: Object.keys(req.body || {}).filter(key => key in antiraid) }
        });
        res.json({ ok: true, settings });
    } catch (error) {
        next(error);
    }
});

router.get('/raids/:raidId/preview', async (req, res, next) => {
    try {
        const waiting = await RaidService.waveWaiting(req.guild, req.params.raidId);
        if (!waiting) return res.status(404).json({ error: 'raid_not_found' });
        res.json({ count: waiting.length });
    } catch (error) {
        next(error);
    }
});

// POST /raids/:raidId/purge { action: 'kick'|'ban' } — a background task with progress
router.post('/raids/:raidId/purge', async (req, res, next) => {
    try {
        const { guild } = req;
        const action = req.body?.action;
        if (action !== 'kick' && action !== 'ban') return res.status(400).json({ error: 'invalid_action' });
        const needed = action === 'ban' ? PermissionFlagsBits.BanMembers : PermissionFlagsBits.KickMembers;
        if (!can(await viewerOf(req), needed)) return res.status(403).json({ error: 'forbidden' });
        if (!(await RaidService.waveWaiting(guild, req.params.raidId))) return res.status(404).json({ error: 'raid_not_found' });
        const started = await TaskService.start(RaidService.purgeSpec(guild, req.params.raidId, action, actorOf(req)));
        if (!started.ok) return res.status(409).json({ error: started.code });
        res.json({ ok: true, task: started.task });
    } catch (error) {
        next(error);
    }
});

module.exports = router;
