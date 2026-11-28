// Standalone test (no test framework configured): run with `node test/rebalance-levels.test.js`
// Levels v2 recalculation: level from the exp already earned, level-reward coins
// replaced by what the new curve pays, never below zero; level roles follow.

const assert = require('assert');
const { oldTotalOf, legacyPaid, planRebalance, roleChanges } = require('../src/modules/economy/rebalance');
const curve = require('../src/modules/economy/curve');
const EconomyService = require('../src/modules/economy/EconomyService');

const G = '900000000000000001';
const docs = new Map();
const txs = [];
let version = 0;
let raceOnce = null;
EconomyService.initialize = async () => {};
EconomyService.readRaw = async (guildId, id) => {
    const saved = docs.get(`${guildId}:${id}`);
    return saved ? { doc: { ...saved.doc }, etag: saved.etag } : null;
};
EconomyService.writeRaw = async (doc, etag) => {
    const key = `${doc.guildId}:${doc.id}`;
    const saved = docs.get(key);
    if (raceOnce === doc.id) {
        raceOnce = null;
        docs.set(key, { doc: { ...saved.doc, money: saved.doc.money + 7 }, etag: `e${++version}` }); // a /pay in between
        throw Object.assign(new Error('precondition'), { code: 412 });
    }
    if (etag ? saved?.etag !== etag : saved) throw Object.assign(new Error('race'), { code: etag ? 412 : 409 });
    docs.set(key, { doc: { ...doc }, etag: `e${++version}` });
};
EconomyService.addTransactions = async entries => { txs.push(...entries); };
EconomyService.upsertRaw = async doc => { docs.set(`${doc.guildId}:${doc.id}`, { doc: { ...doc }, etag: `e${++version}` }); };
EconomyService.removeRaw = async (guildId, id) => { docs.delete(`${guildId}:${id}`); };
EconomyService.rekeyTransactions = async () => 0;
const put = doc => docs.set(`${G}:${doc.id}`, { doc: { guildId: G, voiceSeconds: 0, messages: 0, ...doc }, etag: `e${++version}` });
const stored = id => docs.get(`${G}:${id}`).doc;

function maths() {
    const veteranTotal = 2500 * 84 * 83 + 308842;
    const veteran = planRebalance({ level: 50, exp: 1, prestige: 23, totalExp: veteranTotal, legacy: { level: 84, exp: 308842 }, money: 400000 }, 0);
    assert.deepStrictEqual(
        [veteran.skip, veteran.level, veteran.prestige, veteran.paid, veteran.entitled, veteran.money, veteran.delta, veteran.clamped],
        [false, 50, 10, 348600, 222500, 273900, -126100, false]);
    assert.strictEqual(veteran.exp, (veteranTotal - 12250000) % 500000);

    const botOnly = planRebalance({ level: 7, exp: 0, prestige: 0, totalExp: 105000, money: 3000 }, 2100);
    assert.deepStrictEqual([botOnly.level, botOnly.paid, botOnly.entitled, botOnly.money], [5, 2100, 1000, 1900]);
    assert.deepStrictEqual([botOnly.level, botOnly.exp], [curve.fromTotal(105000).level, curve.fromTotal(105000).exp]);

    const spent = planRebalance({ level: 10, exp: 0, prestige: 0, totalExp: 225000, money: 100, legacy: { level: 10, exp: 0 } }, 0);
    assert.deepStrictEqual([spent.money, spent.clamped, spent.delta], [0, true, -100], 'never below zero');

    assert.strictEqual(oldTotalOf({ level: 26, exp: 24427, prestige: 0 }), 1649427, 'no totalExp: the old curve');
    assert.strictEqual(oldTotalOf({ level: 50, exp: 10, prestige: 2 }), 6125000 + 1000000 + 10);
    assert.strictEqual(legacyPaid({ legacy: { level: 84 } }), 348600);
    assert.strictEqual(legacyPaid({}), 0);

    assert.strictEqual(planRebalance({ curveVersion: 2, level: 3, exp: 0, totalExp: 30000, money: 5 }, 300).skip, true, 'already migrated');
    const untouched = planRebalance({ level: 1, exp: 500, prestige: 0, totalExp: 500, money: 42 }, 0);
    assert.deepStrictEqual([untouched.level, untouched.money, untouched.delta], [1, 42, 0]);
}

function roles() {
    const levelRoles = [{ level: 5, roleId: 'a' }, { level: 20, roleId: 'b' }];
    assert.deepStrictEqual(roleChanges(levelRoles, 10, new Set(['b'])), { add: ['a'], remove: ['b'] });
    assert.deepStrictEqual(roleChanges(levelRoles, 20, new Set(['a', 'b'])), { add: [], remove: [] });
    assert.deepStrictEqual(roleChanges(levelRoles, 1, new Set(['x'])), { add: [], remove: [] }, 'unrelated roles untouched');
}

async function applying() {
    const veteranTotal = 2500 * 84 * 83 + 308842;
    put({ id: 'v', userId: 'v', level: 50, exp: 1, prestige: 23, totalExp: veteranTotal, legacy: { level: 84, exp: 308842 }, money: 400000 });
    let result = await EconomyService.rebalanceAccount(G, 'v', 0);
    assert.ok(result.ok);
    assert.deepStrictEqual(['level', 'prestige', 'money', 'totalExp', 'curveVersion'].map(k => stored('v')[k]), [50, 10, 273900, veteranTotal, 2]);
    assert.deepStrictEqual(txs.map(t => [t.amount, t.balance, t.kind, t.cause]), [[-126100, 273900, 'rebalance', 'Пересчёт наград за уровни']]);

    result = await EconomyService.rebalanceAccount(G, 'v', 0);
    assert.deepStrictEqual([result.ok, result.code, txs.length], [false, 'already', 1], 'a re-run changes nothing');

    // A /pay lands between the read and the write: its coins survive
    put({ id: 'p', userId: 'p', level: 7, exp: 0, prestige: 0, totalExp: 105000, money: 3000 });
    raceOnce = 'p';
    await EconomyService.rebalanceAccount(G, 'p', 2100);
    assert.strictEqual(stored('p').money, 1900 + 7);
    assert.strictEqual(txs.at(-1).amount, -1100);

    // Accounts made after the deploy are already on the new curve
    put({ ...EconomyService.blankAccount(G, 'n'), money: 50 });
    assert.strictEqual((await EconomyService.rebalanceAccount(G, 'n', 0)).code, 'already');

    // Nothing to change: migrated, no journal entry
    put({ id: 'z', userId: 'z', level: 1, exp: 500, prestige: 0, totalExp: 500, money: 42 });
    const before = txs.length;
    await EconomyService.rebalanceAccount(G, 'z', 0);
    assert.deepStrictEqual([stored('z').curveVersion, txs.length], [2, before]);

    // A write on a not-yet-migrated account keeps its all-time exp
    put({ id: 'o', userId: 'o', level: 7, exp: 100, prestige: 0, totalExp: 105100, money: 10 });
    await EconomyService.move(G, { id: 'o' }, 5, { kind: 'transfer', cause: 'x' });
    assert.deepStrictEqual(['totalExp', 'level', 'money', 'curveVersion'].map(k => stored('o')[k]), [105100, 5, 15, undefined]);

    // Left shortly before the deploy and back before the recalculation: still the same exp
    const anon = EconomyService.returnKey(G, 'r');
    put({ id: anon, userId: null, level: 26, exp: 24427, prestige: 0, totalExp: 1649427, money: 900, leftAt: new Date().toISOString() });
    const back = await EconomyService.markReturned(G, { id: 'r', displayName: 'R', user: { username: 'r' } });
    assert.deepStrictEqual([back.totalExp, back.level, back.curveVersion], [1649427, curve.fromTotal(1649427).level, undefined], 'not doubled, still to be recalculated');
}

(async () => {
    maths();
    roles();
    await applying();
    console.log('rebalance-levels tests passed');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
