// Levels v2 (docs/levels-v2): one-time recalculation of every account's level and
// level-reward coins after the new curve is deployed.
//
//   node scripts/rebalance-levels.js                 dry run: the table and a CSV, nothing is written
//   node scripts/rebalance-levels.js --write         apply it (accrual must be off)
//   node scripts/rebalance-levels.js --write --force apply even with accrual on
//
// Options: --guild <id> (default GUILD_ID). Uses DISCORD_TOKEN only for REST (names and
// level roles); the bot does not log in, so nothing is announced.
// Safe to re-run: accounts already recalculated are skipped.

const fs = require('fs');
const path = require('path');
const { REST, Routes } = require('discord.js');
const config = require('../src/config');
const EconomyService = require('../src/modules/economy/EconomyService');
const GuildSettingsService = require('../src/services/GuildSettingsService');
const { legacyPaid, planRebalance, roleChanges } = require('../src/modules/economy/rebalance');

function option(name, fallback) {
    const index = process.argv.indexOf(name);
    return index > -1 ? process.argv[index + 1] : fallback;
}

const write = process.argv.includes('--write');
const force = process.argv.includes('--force');
const guildId = option('--guild', config.guildId);
const number = n => Number(n).toLocaleString('ru-RU');
const label = (level, prestige) => (prestige ? `${level} ★${prestige}` : String(level));
const csvCell = value => `"${String(value ?? '').replace(/"/g, '""')}"`;

/** Everyone on the server: name and role ids. */
async function fetchMembers(rest) {
    const members = new Map();
    let after = '0';
    for (;;) {
        const page = await rest.get(Routes.guildMembers(guildId), { query: new URLSearchParams({ limit: '1000', after }) });
        for (const m of page) {
            members.set(m.user.id, { name: m.nick || m.user.global_name || m.user.username, roles: new Set(m.roles) });
        }
        if (page.length < 1000) break;
        after = page[page.length - 1].user.id;
    }
    return members;
}

/** The imported «Повысил уровень» history, by owner key (only to cross-check the formula). */
async function importedLevelRewards() {
    const { resources } = await EconomyService.transactions.items.query({
        query: "SELECT c.userId, c.amount FROM c WHERE c.guildId = @guildId AND c.kind = 'level' AND c.source = 'import'",
        parameters: [{ name: '@guildId', value: guildId }]
    }, { partitionKey: guildId }).fetchAll();
    const sums = new Map();
    for (const { userId, amount } of resources) sums.set(userId, (sums.get(userId) || 0) + (amount || 0));
    return sums;
}

async function main() {
    if (!guildId) throw new Error('No guild: set GUILD_ID or pass --guild');
    await EconomyService.initialize();
    const rest = new REST({ version: '10' }).setToken(config.token);
    const [accounts, botPaid, imported, members, settings] = await Promise.all([
        EconomyService.allAccounts(guildId),
        EconomyService.levelRewardsPaid(guildId),
        importedLevelRewards(),
        fetchMembers(rest),
        GuildSettingsService.get(guildId)
    ]);
    const levelRoles = settings.economy.levelRoles || [];

    const rows = accounts.map(account => {
        const plan = planRebalance(account, botPaid.get(account.id) || 0);
        const member = account.userId ? members.get(account.userId) : null;
        const roles = member && !plan.skip ? roleChanges(levelRoles, plan.level, member.roles) : { add: [], remove: [] };
        return {
            account, plan, member, roles,
            name: member?.name || account.displayName || (account.userId || '(left, anonymous)'),
            flagged: Boolean(account.legacy) && (imported.get(account.id) || 0) > legacyPaid(account)
        };
    });
    const todo = rows.filter(row => !row.plan.skip);
    // Other servers with accounts still on the old curve: each needs its own run (--guild)
    const { resources: elsewhere } = await EconomyService.accounts.items.query(
        'SELECT c.guildId FROM c WHERE NOT IS_DEFINED(c.curveVersion) OR c.curveVersion != 2').fetchAll();
    const others = [...new Set(elsewhere.map(doc => doc.guildId).filter(id => id !== guildId))];
    if (others.length) console.log(`WARNING: other servers with accounts to recalculate (run with --guild): ${others.join(', ')}`);
    const changed = todo.filter(row => row.plan.delta !== 0);

    console.log(`Server: ${guildId}`);
    console.log(`Accounts: ${accounts.length}, to recalculate: ${todo.length}, already done: ${rows.length - todo.length}`);
    console.table([...changed].sort((a, b) => a.plan.delta - b.plan.delta).map(row => ({
        name: row.name.slice(0, 24),
        left: Boolean(row.account.leftAt),
        was: label(row.account.level, row.account.prestige),
        now: label(row.plan.level, row.plan.prestige),
        paid: row.plan.paid,
        entitled: row.plan.entitled,
        money: row.account.money,
        after: row.plan.money,
        clamped: row.plan.clamped,
        roles: [...row.roles.add.map(id => `+${id}`), ...row.roles.remove.map(id => `-${id}`)].join(' ')
    })));
    const removed = changed.filter(row => row.plan.delta < 0).reduce((sum, row) => sum - row.plan.delta, 0);
    const added = changed.filter(row => row.plan.delta > 0).reduce((sum, row) => sum + row.plan.delta, 0);
    console.log(`Balances changed: ${changed.length}; coins taken: ${number(removed)}, given: ${number(added)}`);
    console.log(`Clamped to 0: ${todo.filter(row => row.plan.clamped).length}`);
    console.log(`Flagged (imported level history above the formula): ${rows.filter(row => row.flagged).map(row => row.name).join(', ') || 'none'}`);
    console.log(`Level roles configured: ${levelRoles.length}; changes: +${todo.reduce((n, row) => n + row.roles.add.length, 0)} / −${todo.reduce((n, row) => n + row.roles.remove.length, 0)}`);

    const csv = path.join(__dirname, '..', 'data', `rebalance-levels-${guildId}.csv`);
    fs.mkdirSync(path.dirname(csv), { recursive: true });
    fs.writeFileSync(csv, '﻿' + [
        ['name', 'id', 'left', 'was', 'now', 'paid', 'entitled', 'money', 'after', 'delta', 'clamped', 'flagged', 'roles_add', 'roles_remove'].join(','),
        ...todo.map(row => [
            row.name, row.account.id, Boolean(row.account.leftAt),
            label(row.account.level, row.account.prestige), label(row.plan.level, row.plan.prestige),
            row.plan.paid, row.plan.entitled, row.account.money, row.plan.money, row.plan.delta,
            row.plan.clamped, row.flagged, row.roles.add.join(' '), row.roles.remove.join(' ')
        ].map(csvCell).join(','))
    ].join('\n'));
    console.log(`CSV: ${csv}`);

    if (!write) {
        console.log('\nDry run: nothing written. Add --write to apply.');
        return;
    }
    if (settings.economy.enabled && !force) {
        console.error('\nRefusing to write: accrual is on. Turn it off in Экономика → Настройки (or pass --force).');
        process.exitCode = 1;
        return;
    }
    let done = 0;
    let skipped = 0;
    for (const row of todo) {
        const result = await EconomyService.rebalanceAccount(guildId, row.account.id, botPaid.get(row.account.id) || 0);
        if (!result.ok) { skipped++; row.roles = { add: [], remove: [] }; continue; }
        done++;
        // The level as written (a concurrent write may have moved it since the table)
        if (row.member) row.roles = roleChanges(levelRoles, result.account.level, row.member.roles);
    }
    console.log(`Accounts recalculated: ${done}, skipped: ${skipped}`);
    let given = 0;
    let taken = 0;
    let failed = 0;
    for (const row of todo) {
        if (!row.member) continue;
        const userId = row.account.userId;
        for (const roleId of row.roles.add) {
            try { await rest.put(Routes.guildMemberRole(guildId, userId, roleId), { reason: 'Пересчёт уровней' }); given++; } catch { failed++; }
        }
        for (const roleId of row.roles.remove) {
            try { await rest.delete(Routes.guildMemberRole(guildId, userId, roleId), { reason: 'Пересчёт уровней' }); taken++; } catch { failed++; }
        }
    }
    console.log(`Level roles given: ${given}, taken: ${taken}, failed: ${failed}. Done.`);
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
