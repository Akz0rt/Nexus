const { CosmosClient } = require('@azure/cosmos');
const crypto = require('node:crypto');
const config = require('../../config');
const AuditLogService = require('../../services/AuditLogService');
const curve = require('./curve');
const { CURVE_VERSION, oldTotalOf, planRebalance } = require('./rebalance');

const ACCOUNTS_CONTAINER = 'economy';
const TX_CONTAINER = 'economy_tx';
const MAX_RETRIES = 8;
const MAX_ADJUST = 10_000_000;
const RETURN_GRACE_DAYS = 3; // coming back within this keeps the account
const LEFT_RETENTION_DAYS = 90; // an account of someone who left is deleted after this
const DAY_MS = 24 * 60 * 60 * 1000;
// Accounts of people still on the server (someone who left has leftAt set)
const PRESENT = 'NOT IS_STRING(c.leftAt)';

const COSMOS_FIELDS = ['_rid', '_self', '_etag', '_attachments', '_ts'];

/**
 * An account not yet recalculated for levels v2 (docs/levels-v2): its level, exp and
 * prestige are put on the new curve from its all-time exp, so a write before the
 * recalculation never loses exp. Coins wait for the recalculation.
 */
function toNewCurve(doc) {
    const totalExp = oldTotalOf(doc);
    Object.assign(doc, curve.fromTotal(totalExp), { totalExp });
}

function blankAccount(guildId, userId) {
    const now = new Date().toISOString();
    return {
        id: userId, guildId, userId,
        username: null, displayName: null,
        level: 1, exp: 0, prestige: 0, totalExp: 0, money: 0,
        voiceSeconds: 0, messages: 0,
        curveVersion: CURVE_VERSION,
        leftAt: null,
        createdAt: now, updatedAt: now
    };
}

/**
 * The key an account is kept under for the first days after its owner left: an HMAC
 * of the server and user id. The record names no one, yet the same person coming back
 * maps to it.
 */
function returnKey(guildId, userId) {
    const secret = config.economyAnonSecret || config.cosmosKey || 'economy';
    return `anon-${crypto.createHmac('sha256', secret).update(`${guildId}:${userId}`).digest('hex').slice(0, 40)}`;
}

/** A random key: once the grace period is over nothing links the account back. */
function anonymousId() {
    return `anon-${crypto.randomUUID()}`;
}

/** A member's identity to keep on the account. */
function identityOf(member) {
    if (!member) return {};
    const user = member.user || member;
    return { username: user.username || null, displayName: member.displayName || user.globalName || user.username || null };
}

/**
 * Levels and coins. One document per member (container `economy`, partition
 * /guildId); every change of balance other than activity coins goes to the
 * `economy_tx` journal. Writes are read-modify-replace guarded by the etag, so
 * two credits at once never lose each other's coins.
 *
 * Someone who leaves the server is obfuscated at once: the account and its journal
 * move to an anonymous key (no user id, no name) and drop out of the tops. Coming back
 * within 3 days restores them; after that the key becomes random (coming back starts
 * from zero), and after 90 days they are deleted. Warnings, the moderation log and
 * activity stats are not touched.
 */
class EconomyService {
    constructor() {
        this.client = null;
        this.accounts = null;
        this.transactions = null;
        this.initialized = false;
    }

    async initialize() {
        if (this.initialized) return;
        this.client = new CosmosClient({ endpoint: config.cosmosEndpoint, key: config.cosmosKey });
        const database = this.client.database(config.cosmosDbName);
        await database.containers.createIfNotExists({ id: ACCOUNTS_CONTAINER, partitionKey: { paths: ['/guildId'] } });
        await database.containers.createIfNotExists({ id: TX_CONTAINER, partitionKey: { paths: ['/guildId'] } });
        this.accounts = database.container(ACCOUNTS_CONTAINER);
        this.transactions = database.container(TX_CONTAINER);
        this.initialized = true;
    }

    // ---- storage (replaced by fakes in tests) ----

    /** @returns {Promise<{ doc: object, etag: string } | null>} */
    async readRaw(guildId, userId) {
        await this.initialize();
        try {
            const { resource } = await this.accounts.item(userId, guildId).read();
            return resource ? { doc: resource, etag: resource._etag } : null;
        } catch (error) {
            if (error.code === 404) return null;
            throw error;
        }
    }

    async upsertRaw(doc) {
        await this.initialize();
        const clean = { ...doc };
        for (const field of COSMOS_FIELDS) delete clean[field];
        await this.accounts.items.upsert(clean);
    }

    async removeRaw(guildId, id) {
        await this.initialize();
        await this.accounts.item(id, guildId).delete().catch(error => { if (error.code !== 404) throw error; });
    }

    async transactionsOf(guildId, ownerId) {
        await this.initialize();
        const { resources } = await this.transactions.items.query({
            query: 'SELECT * FROM c WHERE c.guildId = @guildId AND c.userId = @userId',
            parameters: [{ name: '@guildId', value: guildId }, { name: '@userId', value: ownerId }]
        }, { partitionKey: guildId }).fetchAll();
        return resources;
    }

    /** Move a journal from one owner key to another. */
    async rekeyTransactions(guildId, fromId, toId) {
        const entries = await this.transactionsOf(guildId, fromId);
        for (const entry of entries) {
            const clean = { ...entry, userId: toId };
            for (const field of COSMOS_FIELDS) delete clean[field];
            await this.transactions.items.upsert(clean);
        }
        return entries.length;
    }

    async deleteTransactions(guildId, ownerId) {
        const entries = await this.transactionsOf(guildId, ownerId);
        for (const { id } of entries) {
            await this.transactions.item(id, guildId).delete().catch(error => { if (error.code !== 404) throw error; });
        }
        return entries.length;
    }

    /** An account and its journal, by the key it is stored under. */
    async deleteAccount(guildId, id) {
        await this.removeRaw(guildId, id);
        return this.deleteTransactions(guildId, id);
    }

    /** Create (etag null) or replace if unchanged since read; throws { code: 409 | 412 } on a race. */
    async writeRaw(doc, etag) {
        await this.initialize();
        const clean = { ...doc };
        for (const field of COSMOS_FIELDS) delete clean[field];
        if (etag) {
            await this.accounts.item(clean.id, clean.guildId).replace(clean, { accessCondition: { type: 'IfMatch', condition: etag } });
        } else {
            await this.accounts.items.create(clean);
        }
    }

    async addTransactions(entries) {
        if (entries.length === 0) return;
        await this.initialize();
        for (const entry of entries) await this.transactions.items.upsert(entry);
    }

    // ---- reads ----

    async get(guildId, userId) {
        const raw = await this.readRaw(guildId, userId);
        return raw ? raw.doc : null;
    }

    /** Top accounts by level (all-time exp) or by balance. */
    async top(guildId, by = 'level', limit = 10) {
        await this.initialize();
        const field = by === 'money' ? 'money' : 'totalExp';
        const { resources } = await this.accounts.items.query({
            query: `SELECT TOP @limit * FROM c WHERE c.guildId = @guildId AND ${PRESENT} ORDER BY c.${field} DESC`,
            parameters: [{ name: '@guildId', value: guildId }, { name: '@limit', value: limit }]
        }, { partitionKey: guildId }).fetchAll();
        return resources;
    }

    /** 1-based place in the top by level or by balance. */
    async rank(guildId, account, by = 'level') {
        await this.initialize();
        const field = by === 'money' ? 'money' : 'totalExp';
        const { resources } = await this.accounts.items.query({
            query: `SELECT VALUE COUNT(1) FROM c WHERE c.guildId = @guildId AND ${PRESENT} AND c.${field} > @value`,
            parameters: [{ name: '@guildId', value: guildId }, { name: '@value', value: account[field] || 0 }]
        }, { partitionKey: guildId }).fetchAll();
        return (resources[0] || 0) + 1;
    }

    async totals(guildId) {
        await this.initialize();
        const { resources } = await this.accounts.items.query({
            query: `SELECT COUNT(1) AS accounts, SUM(c.money) AS money FROM c WHERE c.guildId = @guildId AND ${PRESENT}`,
            parameters: [{ name: '@guildId', value: guildId }]
        }, { partitionKey: guildId }).fetchAll();
        return { accounts: resources[0]?.accounts || 0, money: resources[0]?.money || 0 };
    }

    /** Every account of a guild, those of people who left included (levels v2 recalculation). */
    async allAccounts(guildId) {
        await this.initialize();
        const { resources } = await this.accounts.items.query({
            query: 'SELECT * FROM c WHERE c.guildId = @guildId',
            parameters: [{ name: '@guildId', value: guildId }]
        }, { partitionKey: guildId }).fetchAll();
        return resources;
    }

    /** Level and prestige rewards this bot journaled (not the imported history), by owner key. */
    async levelRewardsPaid(guildId) {
        await this.initialize();
        const { resources } = await this.transactions.items.query({
            query: "SELECT c.userId, c.amount FROM c WHERE c.guildId = @guildId AND (c.kind = 'level' OR c.kind = 'prestige') AND c.source != 'import'",
            parameters: [{ name: '@guildId', value: guildId }]
        }, { partitionKey: guildId }).fetchAll();
        const paid = new Map();
        for (const { userId, amount } of resources) paid.set(userId, (paid.get(userId) || 0) + (amount || 0));
        return paid;
    }

    async listTransactions(guildId, userId, limit = 50) {
        await this.initialize();
        const { resources } = await this.transactions.items.query({
            query: 'SELECT TOP @limit * FROM c WHERE c.guildId = @guildId AND c.userId = @userId ORDER BY c.createdAt DESC',
            parameters: [{ name: '@guildId', value: guildId }, { name: '@userId', value: userId }, { name: '@limit', value: limit }]
        }, { partitionKey: guildId }).fetchAll();
        return resources;
    }

    // ---- writes ----

    /**
     * Change an account with a retry on concurrent writes. `change(doc)` edits the
     * doc in place, or returns { ok: false, code } to give up without writing.
     */
    async mutate(guildId, userId, change) {
        for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
            const raw = await this.readRaw(guildId, userId);
            const doc = raw ? { ...raw.doc } : blankAccount(guildId, userId);
            if (doc.curveVersion !== CURVE_VERSION) toNewCurve(doc);
            const verdict = change(doc);
            if (verdict && verdict.ok === false) return verdict;
            doc.totalExp = curve.totalOf(doc.level, doc.exp, doc.prestige || 0);
            doc.updatedAt = new Date().toISOString();
            try {
                await this.writeRaw(doc, raw ? raw.etag : null);
                return { ok: true, account: doc, ...(verdict || {}) };
            } catch (error) {
                if (error.code !== 412 && error.code !== 409) throw error;
            }
        }
        throw new Error(`Economy: too many concurrent writes for ${guildId}/${userId}`);
    }

    transaction(guildId, userId, { amount, balance, kind, cause, actorId = null, source = 'bot', createdAt }) {
        return {
            id: crypto.randomUUID(), guildId, userId, amount, balance, kind, cause, actorId, source,
            createdAt: createdAt || new Date().toISOString()
        };
    }

    /**
     * Activity: exp and coins (and the counters). Reaching a level or a prestige adds
     * its reward in the same write. `coinEvery` > 0: one more coin when the counted voice
     * minutes reach a multiple of it (decided in the same write, so restarts never lose
     * or double one). @returns {{ account, reached: number[], prestiges: number, rewards: number }}
     */
    async credit(guildId, member, { exp = 0, money = 0, voiceSeconds = 0, messages = 0, coinEvery = 0 }) {
        const userId = member.id;
        const identity = identityOf(member);
        const result = await this.mutate(guildId, userId, doc => {
            const next = curve.addExp({ level: doc.level, exp: doc.exp, prestige: doc.prestige || 0 }, exp);
            const voiceTotal = doc.voiceSeconds + voiceSeconds;
            const voiceCoin = coinEvery > 0 && voiceSeconds > 0 && Math.floor(voiceTotal / 60) % coinEvery === 0 ? 1 : 0;
            Object.assign(doc, identity, {
                leftAt: null, // earning, so on the server
                level: next.level,
                exp: next.exp,
                prestige: next.prestige,
                money: doc.money + money + voiceCoin + next.rewards,
                voiceSeconds: voiceTotal,
                messages: doc.messages + messages
            });
            return { reached: next.reached, prestiges: next.prestiges, rewards: next.rewards };
        });
        // Journal the rewards with the balance right after each one
        let balance = result.account.money - result.rewards;
        const rewards = [
            ...result.reached.map(level => ({ amount: curve.levelReward(level), kind: 'level', cause: `Уровень ${level}` })),
            ...Array.from({ length: result.prestiges }, (_, k) => ({
                amount: curve.PRESTIGE_REWARD, kind: 'prestige', cause: `Престиж ★${result.account.prestige - result.prestiges + k + 1}`
            }))
        ];
        const entries = rewards.filter(reward => reward.amount > 0).map(reward => {
            balance += reward.amount;
            return this.transaction(guildId, userId, { ...reward, balance });
        });
        await this.addTransactions(entries);
        return result;
    }

    /**
     * Levels v2: recalculate one account (by the key it is stored under). The change
     * is worked out from the freshly read doc on every retry, so a concurrent write is
     * kept. A second run finds it migrated and does nothing.
     * @returns {{ ok: true, account, plan } | { ok: false, code: 'already' }}
     */
    async rebalanceAccount(guildId, id, botPaid = 0) {
        const result = await this.mutate(guildId, id, doc => {
            // toNewCurve has already run, but it keeps totalExp, which is all the plan reads
            const plan = planRebalance(doc, botPaid);
            if (plan.skip) return { ok: false, code: 'already' };
            Object.assign(doc, {
                level: plan.level, exp: plan.exp, prestige: plan.prestige, money: plan.money,
                curveVersion: CURVE_VERSION, rebalancedAt: new Date().toISOString()
            });
            return { plan };
        });
        if (!result.ok) return result;
        if (result.plan.delta !== 0) {
            await this.addTransactions([this.transaction(guildId, id, {
                amount: result.plan.delta, balance: result.account.money, kind: 'rebalance', cause: 'Пересчёт наград за уровни'
            })]);
        }
        return result;
    }

    /**
     * Add (amount > 0) or take (amount < 0) coins, journaled; never below zero.
     * `member` is a guild member (its name is kept on the account) or just { id }.
     */
    async move(guildId, member, amount, { kind, cause, actorId = null, source = 'bot' }) {
        if (!Number.isInteger(amount) || amount === 0) return { ok: false, code: 'invalid_amount' };
        const result = await this.mutate(guildId, member.id, doc => {
            if (doc.money + amount < 0) return { ok: false, code: 'insufficient_funds', balance: doc.money };
            Object.assign(doc, member.user ? identityOf(member) : {}, { money: doc.money + amount });
            return null;
        });
        if (!result.ok) return result;
        await this.addTransactions([this.transaction(guildId, member.id, {
            amount, balance: result.account.money, kind, cause: String(cause).slice(0, 200), actorId, source
        })]);
        return result;
    }

    /**
     * Take `amount` from one member and give `amount - fee` to another. If the second
     * write fails the first is undone. @returns {{ ok, from?, to?, code? }}
     */
    async transfer(guildId, from, to, amount, { fee = 0, outCause, inCause, kind = 'transfer' }) {
        const debit = await this.move(guildId, from, -amount, { kind, cause: outCause });
        if (!debit.ok) return debit;
        try {
            const credit = await this.move(guildId, to, amount - fee, { kind, cause: inCause });
            return { ok: true, from: debit.account, to: credit.account };
        } catch (error) {
            await this.move(guildId, from, amount, { kind: 'refund', cause: `Возврат: ${outCause}` })
                .catch(refundError => console.error('Economy: refund failed:', refundError.message || refundError));
            throw error;
        }
    }

    /**
     * Left the server: the account and its journal move to the anonymous key at once,
     * without the user id and name. Nothing to do without an account.
     */
    async markLeft(guildId, userId) {
        const raw = await this.readRaw(guildId, userId);
        if (!raw) return null;
        const anonId = returnKey(guildId, userId);
        const doc = {
            ...raw.doc, id: anonId, userId: null, username: null, displayName: null, linkable: true,
            leftAt: new Date().toISOString(), updatedAt: new Date().toISOString()
        };
        await this.upsertRaw(doc);
        await this.rekeyTransactions(guildId, userId, anonId);
        await this.removeRaw(guildId, userId);
        return doc;
    }

    /** Ids of the accounts of people counted as on the server. */
    async presentIds(guildId) {
        await this.initialize();
        const { resources } = await this.accounts.items.query({
            query: `SELECT VALUE c.userId FROM c WHERE c.guildId = @guildId AND ${PRESENT}`,
            parameters: [{ name: '@guildId', value: guildId }]
        }, { partitionKey: guildId }).fetchAll();
        return resources;
    }

    /**
     * Came back within the grace period: the account and journal return as they were
     * (plus anything earned since coming back). Later than that: a new account from zero.
     */
    async markReturned(guildId, member, now = Date.now()) {
        const anonId = returnKey(guildId, member.id);
        const raw = await this.readRaw(guildId, anonId);
        if (!raw || now - Date.parse(raw.doc.leftAt) > RETURN_GRACE_DAYS * DAY_MS) return null;
        const fresh = (await this.readRaw(guildId, member.id))?.doc;
        // Either side may still be on the old curve (levels v2): put it on the new one first
        if (raw.doc.curveVersion !== CURVE_VERSION) toNewCurve(raw.doc);
        if (fresh && fresh.curveVersion !== CURVE_VERSION) toNewCurve(fresh);
        const next = curve.addExp({ level: raw.doc.level, exp: raw.doc.exp, prestige: raw.doc.prestige || 0 }, fresh?.totalExp || 0);
        const doc = {
            ...raw.doc, ...identityOf(member), id: member.id, userId: member.id, leftAt: null, linkable: false,
            level: next.level, exp: next.exp, prestige: next.prestige,
            money: raw.doc.money + (fresh?.money || 0),
            voiceSeconds: (raw.doc.voiceSeconds || 0) + (fresh?.voiceSeconds || 0),
            messages: (raw.doc.messages || 0) + (fresh?.messages || 0),
            updatedAt: new Date().toISOString()
        };
        doc.totalExp = curve.totalOf(doc.level, doc.exp, doc.prestige);
        await this.upsertRaw(doc);
        await this.rekeyTransactions(guildId, anonId, member.id);
        await this.removeRaw(guildId, anonId);
        return doc;
    }

    /** After the grace period: move the accounts of people who left to random keys. */
    async unlinkExpired(now = Date.now()) {
        await this.initialize();
        const cutoff = new Date(now - RETURN_GRACE_DAYS * DAY_MS).toISOString();
        const { resources } = await this.accounts.items.query({
            query: 'SELECT * FROM c WHERE c.linkable = true AND c.leftAt < @cutoff',
            parameters: [{ name: '@cutoff', value: cutoff }]
        }).fetchAll();
        for (const old of resources) {
            const id = anonymousId();
            await this.upsertRaw({ ...old, id, linkable: false });
            await this.rekeyTransactions(old.guildId, old.id, id);
            await this.removeRaw(old.guildId, old.id);
        }
        return resources.length;
    }

    /** Delete the accounts (and journals) of people away for longer than the retention. */
    async purgeLeft(now = Date.now()) {
        await this.initialize();
        const cutoff = new Date(now - LEFT_RETENTION_DAYS * DAY_MS).toISOString();
        const { resources } = await this.accounts.items.query({
            query: 'SELECT c.guildId, c.id FROM c WHERE IS_STRING(c.leftAt) AND c.leftAt < @cutoff',
            parameters: [{ name: '@cutoff', value: cutoff }]
        }).fetchAll();
        for (const { guildId, id } of resources) await this.deleteAccount(guildId, id);
        return resources.length;
    }

    /**
     * Give (amount > 0) or take (amount < 0) coins by hand from the app; the
     * balance never goes below zero.
     */
    async adjust(guild, userId, amount, reason, actor, source = 'panel') {
        if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > MAX_ADJUST) return { ok: false, code: 'invalid_amount' };
        const cause = String(reason || '').trim().slice(0, 200);
        if (!cause) return { ok: false, code: 'invalid_reason' };
        const member = guild.members.cache.get(userId) || await guild.members.fetch(userId).catch(() => null);
        const existing = await this.get(guild.id, userId);
        if (!member && !existing) return { ok: false, code: 'member_not_found' };

        const result = await this.mutate(guild.id, userId, doc => {
            if (doc.money + amount < 0) return { ok: false, code: 'insufficient_funds' };
            Object.assign(doc, identityOf(member), { money: doc.money + amount });
            return null;
        });
        if (!result.ok) return result;
        await this.addTransactions([this.transaction(guild.id, userId, {
            amount, balance: result.account.money, kind: 'adjust', cause, actorId: actor.id, source
        })]);
        await AuditLogService.log({
            guildId: guild.id, action: amount > 0 ? 'economy.given' : 'economy.taken',
            actorId: actor.id, actorTag: actor.tag, targetIds: [userId], source,
            details: { amount: Math.abs(amount), balance: result.account.money, reason: cause }
        });
        return result;
    }
}

module.exports = new EconomyService();
module.exports.identityOf = identityOf;
module.exports.blankAccount = blankAccount;
module.exports.LEFT_RETENTION_DAYS = LEFT_RETENTION_DAYS;
module.exports.RETURN_GRACE_DAYS = RETURN_GRACE_DAYS;
module.exports.anonymousId = anonymousId;
module.exports.returnKey = returnKey;
