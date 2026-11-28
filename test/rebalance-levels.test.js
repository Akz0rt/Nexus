// Standalone test (no test framework configured): run with `node test/rebalance-levels.test.js`
// Levels v2 recalculation: level from the exp already earned, level-reward coins
// replaced by what the new curve pays, never below zero; level roles follow.

const assert = require('assert');
const { oldTotalOf, legacyPaid, planRebalance, roleChanges } = require('../src/modules/economy/rebalance');
const curve = require('../src/modules/economy/curve');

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

(async () => {
    maths();
    roles();
    console.log('rebalance-levels tests passed');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
