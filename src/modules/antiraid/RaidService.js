const crypto = require('node:crypto');
const { CosmosClient } = require('@azure/cosmos');
const config = require('../../config');
const GuildSettingsService = require('../../services/GuildSettingsService');
const AuditLogService = require('../../services/AuditLogService');
const LockdownService = require('../lockdown/LockdownService');
const { PermissionFlagsBits } = require('discord.js');
const { targetProblem } = require('../moderation/ModerationService');
const VerificationService = require('../verification/VerificationService');
const QueueCardService = require('../verification/QueueCardService');
const BoosterPassService = require('../boosters/BoosterPassService');

/**
 * Antiraid: a wave of joins (N people in M seconds) is a raid. The bot closes the server with
 * the usual Lockdown, keeps collecting the wave while it lasts (so it can be removed in one go)
 * and calls the raid over after QUIET_MINUTES without joins. Lockdown stays until a person
 * lifts it, or — if the server asked for it — until autoUnlockMinutes after the end.
 * Raids live in `raids` (partition /guildId, 30 days); the open one is also kept in memory.
 */
const CONTAINER = 'raids';
const RAID_TTL_SECONDS = 30 * 24 * 60 * 60;
const QUIET_MINUTES = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const SYSTEM_ACTOR = { id: 'antiraid', tag: 'Антирейд' };

function plural(n, one, few, many) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
    return many;
}

class RaidService {
    constructor() {
        this.client = null;
        this.container = null;
        this.initialized = false;
        this.QUIET_MINUTES = QUIET_MINUTES;
        this.SYSTEM_ACTOR = SYSTEM_ACTOR;
        this.reset();
    }

    /** Forget everything in memory (a restart; tests) */
    reset() {
        this.windows = new Map(); // guildId -> [{ userId, at }]
        this.raids = new Map(); // guildId -> raids, newest first
        this.loading = new Map(); // guildId -> the load in flight
        this.queues = new Map();
    }

    // --- Storage (tests replace these) --------------------------------------------

    async initialize() {
        if (this.initialized) return;
        this.client = new CosmosClient({ endpoint: config.cosmosEndpoint, key: config.cosmosKey });
        const database = this.client.database(config.cosmosDbName);
        await database.containers.createIfNotExists({ id: CONTAINER, partitionKey: { paths: ['/guildId'] }, defaultTtl: RAID_TTL_SECONDS });
        this.container = database.container(CONTAINER);
        this.initialized = true;
    }

    async writeDoc(doc) {
        await this.initialize();
        const clean = { ...doc };
        for (const field of ['_rid', '_self', '_etag', '_attachments', '_ts']) delete clean[field];
        await this.container.items.upsert(clean);
        return doc;
    }

    /** Raids of this server still in storage (30 days), any order */
    async queryRecent(guildId) {
        await this.initialize();
        const { resources } = await this.container.items.query({
            query: 'SELECT * FROM c WHERE c.guildId = @guildId',
            parameters: [{ name: '@guildId', value: guildId }]
        }, { partitionKey: guildId }).fetchAll();
        return resources;
    }

    // --- Memory -----------------------------------------------------------------------

    serial(key, task) {
        const run = (this.queues.get(key) || Promise.resolve()).then(task, task);
        const tail = run.catch(() => {});
        this.queues.set(key, tail);
        tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
        return run;
    }

    async ensureLoaded(guildId) {
        if (this.raids.has(guildId)) return;
        if (!this.loading.has(guildId)) {
            const run = (async () => {
                const list = await this.queryRecent(guildId);
                list.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
                this.raids.set(guildId, list);
            })().finally(() => this.loading.delete(guildId));
            this.loading.set(guildId, run);
        }
        await this.loading.get(guildId);
    }

    raidsOf(guildId) {
        return this.raids.get(guildId) || [];
    }

    activeRaid(guildId) {
        return this.raidsOf(guildId).find(raid => !raid.endedAt) || null;
    }

    /** The raid wave this person came in with (if loaded), or null */
    raidOf(guildId, userId) {
        return this.raidsOf(guildId).find(raid => raid.memberIds.includes(userId)) || null;
    }

    /** Raids of a server, newest first (loads them) */
    async listRaids(guildId) {
        await this.ensureLoaded(guildId);
        return this.raidsOf(guildId);
    }

    /** Memory first, storage best effort: a database hiccup must not stop the reaction to a raid */
    async commit(raid) {
        const list = this.raidsOf(raid.guildId).filter(other => other.id !== raid.id);
        list.push(raid);
        list.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
        this.raids.set(raid.guildId, list);
        try {
            await this.writeDoc(raid);
        } catch (error) {
            console.error(`Antiraid: raid not stored in ${raid.guildId}:`, error.message || error);
        }
        return raid;
    }

    async log(guildId, action, details, targetIds = []) {
        await AuditLogService.log({
            guildId, action, actorId: SYSTEM_ACTOR.id, actorTag: SYSTEM_ACTOR.tag, source: 'auto', targetIds, details
        });
    }

    // --- Joins --------------------------------------------------------------------------

    /**
     * Someone joined. Counts them in the window, starts a raid when the window is full,
     * adds them to the raid that is going on.
     * @returns {{ raid: object|null, triggered: boolean }}
     */
    async onJoin(guild, member, now = Date.now()) {
        if (member.user?.bot) return { raid: null, triggered: false };
        const { antiraid } = await GuildSettingsService.get(guild.id);
        if (!antiraid.enabled) return { raid: null, triggered: false };
        await this.ensureLoaded(guild.id);

        return this.serial(`guild:${guild.id}`, async () => {
            const at = new Date(now).toISOString();
            const windowMs = antiraid.windowSeconds * 1000;
            // One entry per person: someone re-joining over and over is not a wave
            const window = (this.windows.get(guild.id) || [])
                .filter(entry => now - entry.at < windowMs && entry.userId !== member.id);
            window.push({ userId: member.id, at: now });
            const full = window.length >= antiraid.joins;
            if (full) this.windows.delete(guild.id);
            else this.windows.set(guild.id, window);

            const active = this.activeRaid(guild.id);
            if (active) {
                // Only a wave belongs to the raid: with the server closed every join is suspect; with it
                // open, ordinary newcomers trickling in are not the raid (and don't keep it going)
                const { lockdownState } = await GuildSettingsService.get(guild.id);
                const surging = window.length >= Math.ceil(antiraid.joins / 2);
                // Not part of the wave, but the raid is on: still screened (a young account stays out)
                if (!lockdownState?.active && !surging) return { raid: active, triggered: false, added: [] };
                const incoming = surging ? window.map(entry => entry.userId) : [member.id];
                const added = incoming.filter(id => !active.memberIds.includes(id));
                const memberIds = [...active.memberIds, ...added];
                let raid = await this.commit({ ...active, memberIds, lastJoinAt: at });
                // Still pouring in and the server is open (Lockdown failed, or was lifted a while ago): close it again
                if (full) raid = await this.relock(guild, antiraid, raid, now);
                return { raid, triggered: false, added };
            }
            if (!full) return { raid: null, triggered: false };
            const raid = await this.start(guild, antiraid, window, at);
            return { raid, triggered: true, added: raid.memberIds };
        });
    }

    /** Turn Lockdown on for a raid; false if it was not (already on, failed) */
    async lock(guild) {
        try {
            const result = await LockdownService.enable(guild, SYSTEM_ACTOR, 'auto', { system: true });
            if (!result.ok) console.error(`Antiraid: Lockdown not turned on in ${guild.id}: ${result.code}`);
            return result.ok;
        } catch (error) {
            console.error(`Antiraid: Lockdown failed in ${guild.id}:`, error.message || error);
            return false;
        }
    }

    /**
     * A fresh full wave during a raid while the server is open. A person who lifted Lockdown
     * gets QUIET_MINUTES before we close it again (they may be letting people in on purpose).
     */
    async relock(guild, antiraid, raid, now) {
        if (!antiraid.autoLockdown) return raid;
        const { lockdownState: state } = await GuildSettingsService.get(guild.id);
        if (state?.active) return raid;
        const liftedByPerson = state?.endedAt && state.endedBy !== SYSTEM_ACTOR.id;
        if (liftedByPerson && now - Date.parse(state.endedAt) < QUIET_MINUTES * 60_000) return raid;
        if (!(await this.lock(guild))) return raid;
        return this.commit({ ...raid, lockdownByUs: true, unlockedAt: null });
    }

    async start(guild, antiraid, window, at) {
        const settings = await GuildSettingsService.get(guild.id);
        // A Lockdown somebody already turned on stays theirs: we neither take it over nor lift it.
        // One we turned on for an earlier raid is still ours (so its auto-unlock still happens)
        const state = settings.lockdownState;
        const lockdownByUs = state?.active
            ? state.actorId === SYSTEM_ACTOR.id
            : (antiraid.autoLockdown ? await this.lock(guild) : false);
        const raid = await this.commit({
            id: crypto.randomUUID(),
            guildId: guild.id,
            startedAt: new Date(window[0].at).toISOString(),
            detectedAt: at,
            lastJoinAt: at,
            endedAt: null,
            memberIds: window.map(entry => entry.userId),
            joins: antiraid.joins,
            windowSeconds: antiraid.windowSeconds,
            lockdownByUs,
            unlockedAt: null
        });
        await this.log(guild.id, 'antiraid.raid_detected', {
            raidId: raid.id, joins: window.length, windowSeconds: antiraid.windowSeconds, lockdown: lockdownByUs
        });
        await this.alert(guild, antiraid, raid, window.length, lockdownByUs);
        return raid;
    }

    /** A line in the moderators' channel, if one is chosen; never fails the raid */
    async alert(guild, antiraid, raid, count, lockdown) {
        if (!antiraid.alertChannelId) return;
        const channel = guild.channels.cache.get(antiraid.alertChannelId);
        if (!channel?.send) return;
        const content = [
            `🚨 **Похоже на рейд:** ${count} ${plural(count, 'вход', 'входа', 'входов')} за ${antiraid.windowSeconds} с.`,
            lockdown
                ? 'Сервер закрыт (Lockdown): инвайты на паузе, в стартовых каналах slowmode. Снять — кнопкой «Lockdown» в приложении.'
                : 'Lockdown не включён — закройте сервер кнопкой «Lockdown» в приложении, если нужно.',
            'Убрать всю волну — в приложении: Настройки → Антирейд.'
        ].join('\n');
        try {
            await channel.send({ content, allowedMentions: { parse: [] } });
        } catch (error) {
            console.error(`Antiraid: alert not sent in ${guild.id}:`, error.message || error);
        }
    }

    /** Never restricted by Antiraid: bots, boosters and their accounts, moderators */
    isProtected(guild, member, settings) {
        if (member.user?.bot || member.premiumSince) return true;
        if (settings.boosterRoleId && member.roles?.cache?.has(settings.boosterRoleId)) return true;
        if (BoosterPassService.has(guild.id, member.id)) return true;
        return Boolean(member.permissions?.has(PermissionFlagsBits.ManageMessages));
    }

    /**
     * During a raid, an account younger than youngKick.days is asked to come later and kicked.
     * @param {{ requireWaiting?: boolean }} options requireWaiting — someone who joined earlier:
     *   skipped once a moderator let them in (they hold a gender role). A missing @unverified
     *   proves nothing: it comes a moment after the join, or not at all on some servers
     */
    async screenYoung(guild, member, raid, now = Date.now(), { requireWaiting = false } = {}) {
        if (!raid) return 'skipped';
        const settings = await GuildSettingsService.get(guild.id);
        const { antiraid } = settings;
        if (!antiraid.enabled || !antiraid.youngKick.enabled) return 'skipped';
        if (this.isProtected(guild, member, settings)) return 'skipped';
        const letIn = [settings.maleRoleId, settings.femaleRoleId].filter(Boolean).some(id => member.roles?.cache?.has(id));
        if (requireWaiting && letIn) return 'skipped';
        const ageMs = now - member.user.createdTimestamp;
        if (!(ageMs < antiraid.youngKick.days * DAY_MS)) return 'skipped';
        await member.send(`Сервер «${guild.name}» временно закрыт для новых участников. Попробуйте зайти позже.`).catch(() => {});
        try {
            await member.kick('Антирейд: новый аккаунт во время рейда');
        } catch (error) {
            console.error(`Antiraid: young account not kicked in ${guild.id}:`, error.message || error);
            return 'failed';
        }
        await this.log(guild.id, 'antiraid.young_kicked', { raidId: raid.id, ageDays: Math.floor(ageMs / DAY_MS) }, [member.id]);
        return 'kicked';
    }

    // --- The wave ---------------------------------------------------------------------

    /** Those of a wave still on the server and still waiting for the pass (never boosters' accounts) */
    async waveWaiting(guild, raidId) {
        await this.ensureLoaded(guild.id);
        const raid = this.raidsOf(guild.id).find(r => r.id === raidId);
        if (!raid) return null;
        const settings = await GuildSettingsService.get(guild.id);
        return raid.memberIds
            .map(id => guild.members.cache.get(id))
            .filter(member => this.stillWaiting(member, settings));
    }

    /** On the server, waiting for the pass, not a booster or their account */
    stillWaiting(member, settings) {
        return Boolean(member
            && settings.unverifiedRoleId
            && !member.user?.bot
            && !member.premiumSince
            && member.roles.cache.has(settings.unverifiedRoleId)
            && !(settings.boosterRoleId && member.roles.cache.has(settings.boosterRoleId))
            && !BoosterPassService.has(member.guild?.id || settings.guildId, member.id));
    }

    /**
     * A TaskService spec that kicks or bans everyone of the wave still waiting.
     * @param {'kick'|'ban'} action
     */
    purgeSpec(guild, raidId, action, actor) {
        const reason = `Антирейд: волна рейда · ${actor.tag || actor.id}`;
        return {
            guildId: guild.id,
            kind: 'antiraid_purge',
            title: action === 'ban' ? 'Бан волны рейда' : 'Кик волны рейда',
            actorId: actor.id,
            exec: async hooks => {
                const members = (await this.waveWaiting(guild, raidId)) || [];
                const needed = action === 'ban' ? PermissionFlagsBits.BanMembers : PermissionFlagsBits.KickMembers;
                const queue = await VerificationService.getQueueSettings(guild.id);
                hooks.onStart(members.length);
                const done = [];
                const failed = [];
                const fail = (userId, name, code) => {
                    failed.push({ userId, name, code });
                    hooks.onItem({ userId, name, code });
                };
                for (const listed of members) {
                    if (hooks.isCancelled()) break;
                    const name = listed.displayName || listed.user?.username || null;
                    // The one who pressed: still allowed, every time (rights can be taken away mid-way)
                    const actorMember = guild.members.cache.get(actor.id) || await guild.members.fetch(actor.id).catch(() => null);
                    if (!actorMember?.permissions.has(needed)) {
                        fail(listed.id, name, 'forbidden');
                        break;
                    }
                    // Checked again right before: a moderator may have let them in meanwhile
                    const member = guild.members.cache.get(listed.id);
                    const settings = await GuildSettingsService.get(guild.id);
                    if (!this.stillWaiting(member, settings)) continue;
                    // The same ladder as a kick or ban by hand: not above the one who pressed
                    const problem = targetProblem(guild, actorMember, member, action === 'ban' ? 'bannable' : 'kickable');
                    if (problem) { fail(member.id, name, problem); continue; }
                    try {
                        const act = () => (action === 'ban'
                            ? guild.members.ban(member.id, { reason, deleteMessageSeconds: 60 * 60 })
                            : member.kick(reason));
                        if (queue) {
                            // Under the queue's own lock, and the card says kicked (the repeat-kick flag counts it)
                            const result = await VerificationService.withQueuedMember(guild, member.id, queue, async card => {
                                await act();
                                // Done is done: a card that could not be written is only a log line
                                try {
                                    const updated = await QueueCardService.upsert({
                                        ...card, status: 'kicked', reason: 'Антирейд: волна рейда',
                                        kickCount: (card.kickCount || 0) + 1, handledBy: actor.id, handledAt: new Date().toISOString()
                                    });
                                    await VerificationService.safeRender(guild, updated, null);
                                } catch (error) {
                                    console.error(`Antiraid: queue card not updated for ${member.id}:`, error.message || error);
                                }
                                return { ok: true };
                            });
                            if (!result.ok) {
                                if (result.code !== 'already_handled' && result.code !== 'member_left') fail(member.id, name, result.code);
                                continue;
                            }
                        } else {
                            await act();
                        }
                        done.push(member.id);
                        hooks.onItem({ userId: member.id, name });
                    } catch (error) {
                        fail(member.id, name, error.code === 50013 ? 'bot_cannot' : 'failed');
                    }
                }
                await AuditLogService.log({
                    guildId: guild.id, action: 'antiraid.wave_purged', actorId: actor.id, actorTag: actor.tag || null,
                    source: 'panel', targetIds: done, details: { raidId, action, done: done.length, failed: failed.length }
                });
                return { ok: true, done, failed };
            }
        };
    }

    // --- Every minute -------------------------------------------------------------------

    /** Ends a raid after the quiet minutes; lifts our own Lockdown when the server asked for it */
    async tick(guild, now = Date.now()) {
        if (guild.available === false) return;
        const { antiraid } = await GuildSettingsService.get(guild.id);
        await this.ensureLoaded(guild.id);
        await this.serial(`guild:${guild.id}`, async () => {
            const active = this.activeRaid(guild.id);
            if (active && now - Date.parse(active.lastJoinAt) >= QUIET_MINUTES * 60_000) {
                await this.commit({ ...active, endedAt: new Date(now).toISOString() });
                await this.log(guild.id, 'antiraid.raid_ended', { raidId: active.id, members: active.memberIds.length });
            }
            if (!antiraid.enabled || antiraid.autoUnlockMinutes <= 0) return;
            const last = this.raidsOf(guild.id)[0];
            if (!last?.endedAt || !last.lockdownByUs || last.unlockedAt) return;
            if (now - Date.parse(last.endedAt) < antiraid.autoUnlockMinutes * 60_000) return;
            const settings = await GuildSettingsService.get(guild.id);
            const state = settings.lockdownState;
            // Only the Lockdown this raid turned on: one a person turned on later is theirs
            const ours = state?.active && state.actorId === SYSTEM_ACTOR.id;
            if (ours) {
                const result = await LockdownService.disable(guild, SYSTEM_ACTOR, 'auto', { system: true });
                if (!result.ok) {
                    console.error(`Antiraid: Lockdown not lifted in ${guild.id}: ${result.code}`);
                    return;
                }
            }
            await this.commit({ ...last, unlockedAt: new Date(now).toISOString() });
        });
    }
}

module.exports = new RaidService();
module.exports.SYSTEM_ACTOR = SYSTEM_ACTOR;
