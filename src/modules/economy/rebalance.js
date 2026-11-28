/**
 * Levels v2 recalculation (docs/levels-v2). An account keeps the exp it has earned;
 * level and prestige are recomputed with the new curve, and the coins it got for
 * levels and prestiges are replaced by what the new curve pays for the same exp.
 * No other coins change, and the balance never goes below zero.
 */

const curve = require('./curve');

const CURVE_VERSION = 2;

/** All-time exp. Without a stored total, it is derived with the OLD curve (5000·N). */
function oldTotalOf(account) {
    if (Number.isFinite(account.totalExp)) return account.totalExp;
    const level = Math.min(account.level || 1, curve.MAX_LEVEL);
    return (curve.OLD_EXP_PER_LEVEL * level * (level - 1)) / 2 + (account.prestige || 0) * curve.PRESTIGE_EXP + (account.exp || 0);
}

/** What the old bot paid for reaching the imported level: Σ 100·(l−1), l = 2…L. */
function legacyPaid(account) {
    const level = account.legacy?.level;
    return level > 1 ? 50 * level * (level - 1) : 0;
}

/**
 * `botPaid` — level and prestige rewards this bot has journaled for the account.
 * @returns {{ skip, level, exp, prestige, paid, entitled, money, delta, clamped }}
 */
function planRebalance(account, botPaid = 0) {
    const next = curve.addExp({ level: 1, exp: 0, prestige: 0 }, Math.max(0, Math.floor(oldTotalOf(account))));
    const paid = legacyPaid(account) + botPaid;
    const entitled = next.rewards;
    const raw = (account.money || 0) - paid + entitled;
    const money = Math.max(0, raw);
    return {
        skip: account.curveVersion === CURVE_VERSION,
        level: next.level, exp: next.exp, prestige: next.prestige,
        paid, entitled, money, delta: money - (account.money || 0), clamped: raw < 0
    };
}

/** Configured level roles to give (reached, missing) and to take (not reached, worn). */
function roleChanges(levelRoles, level, memberRoleIds) {
    return {
        add: levelRoles.filter(entry => entry.level <= level && !memberRoleIds.has(entry.roleId)).map(entry => entry.roleId),
        remove: levelRoles.filter(entry => entry.level > level && memberRoleIds.has(entry.roleId)).map(entry => entry.roleId)
    };
}

module.exports = { CURVE_VERSION, oldTotalOf, legacyPaid, planRebalance, roleChanges };
