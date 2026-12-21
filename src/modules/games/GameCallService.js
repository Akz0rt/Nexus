const { CosmosClient } = require('@azure/cosmos');
const crypto = require('node:crypto');
const { PermissionFlagsBits } = require('discord.js');
const config = require('../../config');
const GameService = require('./GameService');
const { buildCallMessage, buildLegacyCallMessage } = require('./card');

const CONTAINER = 'game_calls';
const CALL_TTL_SECONDS = 7 * 24 * 3600;
const CALL_OPEN_MS = 2 * 60 * 60 * 1000;
const MAX_RETRIES = 5;
const CARD_FORMAT = 'v2';
const COMMENT_MAX = 200;
const SKIP = Symbol('skip');
const COSMOS_FIELDS = ['_rid', '_self', '_etag', '_attachments', '_ts'];

/**
 * /play calls: a card that pings a game role, collects «Я в деле» and closes after 2 hours.
 * State lives in Cosmos so the buttons survive a restart; the cooldown is counted from the
 * game's last call.
 */
class GameCallService {
    constructor() {
        this.CALL_OPEN_MS = CALL_OPEN_MS;
        this.client = null;
        this.container = null;
        this.initialized = false;
    }

    async initialize() {
        if (this.initialized) return;
        this.client = new CosmosClient({ endpoint: config.cosmosEndpoint, key: config.cosmosKey });
        const database = this.client.database(config.cosmosDbName);
        await database.containers.createIfNotExists({ id: CONTAINER, partitionKey: { paths: ['/guildId'] }, defaultTtl: CALL_TTL_SECONDS });
        this.container = database.container(CONTAINER);
        this.initialized = true;
    }

    async readRaw(guildId, id) {
        await this.initialize();
        try {
            const { resource } = await this.container.item(String(id), guildId).read();
            return resource ? { doc: resource, etag: resource._etag } : null;
        } catch (error) {
            if (error.code === 404) return null;
            throw error;
        }
    }

    /** Create (etag null) or replace if unchanged since read; throws { code: 409 | 412 } on a race. */
    async writeRaw(doc, etag) {
        await this.initialize();
        const clean = { ...doc };
        for (const field of COSMOS_FIELDS) delete clean[field];
        if (etag) {
            await this.container.item(clean.id, clean.guildId).replace(clean, { accessCondition: { type: 'IfMatch', condition: etag } });
        } else {
            await this.container.items.create(clean);
        }
    }

    async lastCall(guildId, gameId) {
        await this.initialize();
        const { resources } = await this.container.items.query({
            query: 'SELECT TOP 1 * FROM c WHERE c.guildId = @guildId AND c.gameId = @gameId ORDER BY c.createdAt DESC',
            parameters: [{ name: '@guildId', value: guildId }, { name: '@gameId', value: gameId }]
        }, { partitionKey: guildId }).fetchAll();
        return resources[0] || null;
    }

    /** Calls still open right now (for the showcase) */
    async openCalls(guildId, nowIso = new Date().toISOString()) {
        await this.initialize();
        const { resources } = await this.container.items.query({
            query: "SELECT * FROM c WHERE c.guildId = @guildId AND c.status = 'open' AND c.closesAt > @now",
            parameters: [{ name: '@guildId', value: guildId }, { name: '@now', value: nowIso }]
        }, { partitionKey: guildId }).fetchAll();
        return resources;
    }

    async openDue(guildId, nowIso) {
        await this.initialize();
        const { resources } = await this.container.items.query({
            query: "SELECT * FROM c WHERE c.guildId = @guildId AND c.status = 'open' AND c.closesAt <= @now",
            parameters: [{ name: '@guildId', value: guildId }, { name: '@now', value: nowIso }]
        }, { partitionKey: guildId }).fetchAll();
        return resources;
    }

    /** Read → change → replace with the etag; retried when someone else wrote in between. change returns SKIP to leave the doc as it is */
    async mutate(guildId, id, change) {
        for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
            const raw = await this.readRaw(guildId, id);
            if (!raw) return null;
            const doc = { ...raw.doc, responders: [...(raw.doc.responders || [])] };
            const outcome = change(doc);
            if (outcome === SKIP) return { doc, changed: false };
            try {
                await this.writeRaw(doc, raw.etag);
                return { doc, changed: true, outcome };
            } catch (error) {
                if (error.code !== 412 && error.code !== 409) throw error;
            }
        }
        throw new Error(`Games: too many concurrent writes for call ${guildId}/${id}`);
    }

    /** Cards keep the format they were sent in: a message can't switch to the new one by editing */
    buildCard(guild, call, options = {}) {
        return call.format === CARD_FORMAT ? buildCallMessage(call, guild, options) : buildLegacyCallMessage(call, guild, options);
    }

    /** @returns {Promise<{ ok: true } | { ok: false, code, lastCall?, availableAt? }>} */
    async check(guild, member, game, now = Date.now()) {
        const problems = GameService.problemsOf(guild, game);
        if (problems.includes('role_not_found')) return { ok: false, code: 'role_gone' };
        if (!member.roles.cache.has(game.roleId)) return { ok: false, code: 'no_role' };
        if (problems.includes('ping_blocked')) return { ok: false, code: 'ping_blocked' };
        if (member.permissions?.has(PermissionFlagsBits.ManageRoles)) return { ok: true };
        const last = await this.lastCall(guild.id, game.id);
        if (last) {
            const availableAt = Date.parse(last.createdAt) + (game.cooldownMinutes || GameService.DEFAULT_COOLDOWN) * 60_000;
            if (now < availableAt) return { ok: false, code: 'cooldown', lastCall: last, availableAt: new Date(availableAt).toISOString() };
        }
        return { ok: true };
    }

    async start(guild, channel, member, game, { comment = '', voiceChannelId = null } = {}, now = Date.now()) {
        const check = await this.check(guild, member, game, now);
        if (!check.ok) return check;
        // Threads have their own send rules (archived, locked, private): ordinary channels only
        if (channel.isThread?.()) return { ok: false, code: 'thread_not_supported' };
        // The bot posts the ping for the member: only where they could write themselves
        const own = channel.permissionsFor(member);
        if (![PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages].every(f => own?.has(f))) {
            return { ok: false, code: 'member_cannot_channel' };
        }
        const perms = channel.permissionsFor(guild.members.me);
        if (![PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks].every(f => perms?.has(f))) {
            return { ok: false, code: 'bot_cannot_channel' };
        }
        const call = {
            id: crypto.randomUUID(),
            guildId: guild.id,
            kind: 'call',
            format: CARD_FORMAT,
            gameId: game.id,
            gameName: game.name,
            gameEmoji: game.emoji || '',
            roleId: game.roleId,
            channelId: channel.id,
            messageId: null,
            callerId: member.id,
            comment: String(comment || '').trim().slice(0, COMMENT_MAX),
            voiceChannelId: voiceChannelId || null,
            responders: [],
            status: 'open',
            createdAt: new Date(now).toISOString(),
            closesAt: new Date(now + CALL_OPEN_MS).toISOString()
        };
        const message = await channel.send(this.buildCard(guild, call, { ping: true }));
        call.messageId = message.id;
        await this.writeRaw(call, null);
        GameService.scheduleShowcaseRefresh(guild);
        return { ok: true, call, messageUrl: `https://discord.com/channels/${guild.id}/${channel.id}/${message.id}` };
    }

    /** «Я в деле»: add the user, or take them off if already there */
    async toggleJoin(guildId, callId, userId, now = Date.now()) {
        const result = await this.mutate(guildId, callId, call => {
            if (call.status !== 'open' || Date.parse(call.closesAt) <= now) return SKIP;
            const at = call.responders.indexOf(userId);
            if (at >= 0) call.responders.splice(at, 1);
            else call.responders.push(userId);
            return at < 0;
        });
        if (!result) return { ok: false, code: 'call_not_found' };
        if (!result.changed) return { ok: false, code: 'call_closed', call: result.doc };
        return { ok: true, call: result.doc, joined: result.outcome };
    }

    async editCard(guild, call) {
        const channel = guild.channels.cache.get(call.channelId);
        const message = await channel?.messages.fetch(call.messageId).catch(() => null);
        if (message) await message.edit(this.buildCard(guild, call)).catch(() => {});
    }

    /** «Закрыть»: the caller, or someone who may manage messages in that channel. editCard: false when the caller re-renders the card itself */
    async close(guild, callId, member, { editCard = true } = {}) {
        const current = await this.readRaw(guild.id, callId);
        if (!current) return { ok: false, code: 'call_not_found' };
        const channel = guild.channels.cache.get(current.doc.channelId);
        const mayClose = member.id === current.doc.callerId
            || channel?.permissionsFor(member)?.has(PermissionFlagsBits.ManageMessages);
        if (!mayClose) return { ok: false, code: 'forbidden' };
        const result = await this.mutate(guild.id, callId, call => {
            if (call.status === 'closed') return SKIP;
            call.status = 'closed';
            return true;
        });
        if (!result) return { ok: false, code: 'call_not_found' };
        if (result.changed && editCard) await this.editCard(guild, result.doc);
        if (result.changed) GameService.scheduleShowcaseRefresh(guild);
        return { ok: true, call: result.doc };
    }

    /** Minute tick: close cards whose 2 hours are over (also those overdue after a restart) */
    async closeDue(client, now = Date.now()) {
        const nowIso = new Date(now).toISOString();
        let closed = 0;
        for (const guild of client.guilds.cache.values()) {
            const closedBefore = closed;
            for (const due of await this.openDue(guild.id, nowIso)) {
                const result = await this.mutate(guild.id, due.id, call => {
                    if (call.status === 'closed') return SKIP;
                    call.status = 'closed';
                    return true;
                });
                if (!result?.changed) continue;
                closed += 1;
                await this.editCard(guild, result.doc);
            }
            if (closed > closedBefore) GameService.scheduleShowcaseRefresh(guild);
        }
        return closed;
    }
}

module.exports = new GameCallService();
// The showcase shows open calls; GameService can't require this file (it is required here)
GameService.openCallsSource = guildId => module.exports.openCalls(guildId);
