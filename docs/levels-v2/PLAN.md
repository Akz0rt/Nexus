# Levels v2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Slower start for newcomers (new curve, voice coin every 2nd minute, messages 1 exp) and a one-off recalculation of every account's level and level-reward coins.

**Architecture:** Curve constants change in `curve.js`; crediting changes in `EconomyService.credit` / `economy/index.js`. The recalculation maths is a pure module (`rebalance.js`), applied per account by `EconomyService.rebalanceAccount` (etag-safe `mutate`), driven by `scripts/rebalance-levels.js` (dry run by default, `--write` to apply).

**Tech Stack:** Node.js, discord.js 14 (REST only in the script), Azure Cosmos (`@azure/cosmos`), standalone `node test/*.test.js` tests (no framework), Electron/React panel in `desktop/`.

**Spec:** `docs/levels-v2/README.md`

## Global Constraints

- Level N → N+1 costs `10 000·N` exp; cap `MAX_LEVEL = 50`; prestige every `500 000` exp, `10 000` coins; reward for reaching N stays `100·(N−1)`.
- Voice: 60 exp per counted minute, 1 coin every 2nd counted minute. Message (≥5 chars, ≤ once a minute): 1 exp, 0 coins.
- Never a negative balance; only level/prestige reward coins are recalculated.
- Nothing is written to production without an owner-approved dry run. A re-run must be a no-op.
- `legacyImport.legacyTotal` stays on the **old** curve (`2500·L·(L−1) + exp`).
- No push without the owner's explicit OK (push = Azure deploy). Commit per task on `main` is fine locally.
- Tests: run `node test/<file>.test.js`; each file exits non-zero on failure.

## Review Focus

1. Account without `totalExp` (old docs) → total derived from the old curve, not the new one. Test in Task 3.
2. Account already migrated (`curveVersion: 2`) or created after deploy → `rebalanceAccount` changes nothing and journals nothing. Test in Task 4.
3. A concurrent `/pay` during `--write` → the other write's coins survive (delta applied to the fresh doc). Test in Task 4 with `raceOnce`.
4. Imported voiceSeconds not a multiple of 60 → still exactly one coin per two credited minutes. Test in Task 2.
5. Left/anonymised account (no `userId`, not on server) → balance recalculated, level roles skipped, no Discord call. Test in Task 3 (`roleChanges` with member absent) and covered by the script's skip.

---

### Task 1: New curve constants

**Files:**
- Modify: `src/modules/economy/curve.js` (header comment + `EXP_PER_LEVEL = 10000`; `expToReach` uses `EXP_PER_LEVEL`)
- Test: `test/economy.test.js` (`curveMatchesOldBot` → rename `curveV2`), `test/import-economy.test.js` (expected levels for imported rows now come from the new curve)

**Interfaces:**
- Produces: unchanged exports of `curve.js`, now with `EXP_PER_LEVEL = 10000`. Exported also: `OLD_EXP_PER_LEVEL = 5000` (used by Task 3 only).

- [ ] **Step 1: Rewrite the curve test**

```js
assert.strictEqual(curve.levelCost(1), 10000);
assert.strictEqual(curve.levelCost(49), 490000);
assert.strictEqual(curve.levelCost(50), curve.PRESTIGE_EXP);
assert.strictEqual(curve.expToReach(2), 10000);
assert.strictEqual(curve.expToReach(6), 150000);
assert.strictEqual(curve.expToReach(50), 12250000);
assert.strictEqual(curve.levelReward(26), 2500);
// The old-curve veteran of level 84 → 50 ★10
const total = 2500 * 84 * 83 + 308842;
assert.deepStrictEqual(curve.fromTotal(total), { level: 50, exp: (total - 12250000) % 500000, prestige: 10 });
const step = curve.addExp({ level: 49, exp: 489990, prestige: 0 }, 500020);
assert.deepStrictEqual([step.level, step.prestige, step.exp, step.reached, step.prestiges], [50, 1, 10, [50], 1]);
```
Update `credits()` numbers to the new curve (level 2 at 10 000 exp; e.g. first credit `exp: 9990`, second `exp: 60` → level 2, exp 50, totalExp 10050; the multi-level credit `exp: 50000` reaches `[3, 4]`: 20 000 + 30 000 = 50 000 → level 4 exp 50, check rewards 200/300). In `import-economy.test.js` replace the expected `[1, 2971, 0]`, `[26, 24427, 0]`, `[50, 23, 84]`, prestige `8` with `curve.fromTotal(legacyTotal(...))` results computed by the new curve (veteran: `[50, 10, 84]`).

- [ ] **Step 2:** Run `node test/economy.test.js` and `node test/import-economy.test.js` — expect FAIL (old constants).
- [ ] **Step 3:** Change `curve.js` constants/comment; add `OLD_EXP_PER_LEVEL`.
- [ ] **Step 4:** Both tests PASS.
- [ ] **Step 5:** Commit `feat(levels-v2): new level curve, 10000·N exp per level`.

### Task 2: Crediting — voice coin every 2nd minute, message 1 exp

**Files:**
- Modify: `src/modules/economy/EconomyService.js` (`credit`), `src/modules/economy/index.js` (constants, `onMessage`, `voiceTick`, top comment)
- Test: `test/economy.test.js` (message section ~line 158–175 of the file, voice credit)

**Interfaces:**
- Produces: `EconomyService.credit(guildId, member, { exp = 0, money = 0, voiceSeconds = 0, messages = 0, coinEvery = 0 })` — when `coinEvery > 0`, adds 1 coin iff `Math.floor((doc.voiceSeconds + voiceSeconds) / 60) % coinEvery === 0`, computed inside `mutate` (atomic, restart-safe).
- `index.js` constants: `VOICE_EXP_PER_MINUTE = 60`, `VOICE_COIN_EVERY = 2`, `MESSAGE_EXP = 1`. Keep exporting `EXP_PER_MINUTE` as an alias of `VOICE_EXP_PER_MINUTE` if anything imports it (grep first).

- [ ] **Step 1: Tests**
  - message: first counted message → `[exp, money, messages] = [1, 0, 1]`; cooldown/length/bot rules unchanged; the level-up-by-message case sets `doc.exp = 9999` and one message reaches level 2.
  - voice: account with `voiceSeconds: 90` credited four times with `{ exp: 60, voiceSeconds: 60, coinEvery: 2 }` → money +2 total, exactly on the 1st and 3rd call (minutes 2 and 4: floor(150/60)=2, floor(270/60)=4).
- [ ] **Step 2:** FAIL.
- [ ] **Step 3:** Implement; `voiceTick` passes `{ exp: VOICE_EXP_PER_MINUTE, voiceSeconds: 60, coinEvery: VOICE_COIN_EVERY }`; `onMessage` passes `{ exp: MESSAGE_EXP, messages: 1 }`.
- [ ] **Step 4:** `node test/economy.test.js`, `node test/voice.test.js`, `node test/multiguild.test.js` PASS.
- [ ] **Step 5:** Commit `feat(levels-v2): voice pays a coin every 2nd minute, a message is 1 exp`.

### Task 3: Rebalance maths (pure)

**Files:**
- Create: `src/modules/economy/rebalance.js`
- Test: `test/rebalance-levels.test.js` (new, same standalone style)

**Interfaces:**
- Produces:
  - `oldTotalOf(account) -> number` — `account.totalExp` if finite, else old-curve total from level/exp/prestige (`2500·min(L,50)·(min(L,50)−1) + prestige·500000 + exp`).
  - `legacyPaid(account) -> number` — `account.legacy ? 50·L·(L−1)` with `L = account.legacy.level`, else 0.
  - `planRebalance(account, botPaid) -> { skip: boolean, level, exp, prestige, paid, entitled, money, delta, clamped }` — `skip` true when `account.curveVersion === 2`; `paid = legacyPaid + botPaid`; `entitled = Σ levelReward(2..level) + prestige·PRESTIGE_REWARD` (use `curve.addExp({level:1,exp:0}, total).rewards`); `money = max(0, account.money − paid + entitled)`; `delta = money − account.money`; `clamped = account.money − paid + entitled < 0`.
  - `roleChanges(levelRoles, level, memberRoleIds: Set<string>) -> { add: string[], remove: string[] }` — add configured roles with `entry.level <= level` the member lacks; remove configured roles with `entry.level > level` the member has.

- [ ] **Step 1: Tests**
  - imported `{ level: 50, prestige: 23, exp: X, totalExp: 2500·84·83+308842, legacy: { level: 84 }, money: 400000 }`, botPaid 0 → level 50, prestige 10, paid 348600, entitled 222500, money 273900.
  - bot-only `{ level: 7, totalExp: 105000, money: 3000 }`, botPaid 2100 → level 5 (`fromTotal(105000)`), entitled 1000, money 1900.
  - clamp: `{ level: 10, totalExp: 225000, money: 100, legacy: { level: 10 } }` → money 0, clamped true.
  - no `totalExp`: `{ level: 26, exp: 24427, prestige: 0 }` → total 1 649 427.
  - `curveVersion: 2` → `skip: true`.
  - `roleChanges([{level:5,roleId:'a'},{level:20,roleId:'b'}], 10, new Set(['b']))` → `{ add: ['a'], remove: ['b'] }`.
- [ ] **Step 2:** FAIL (module missing).
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(levels-v2): rebalance maths`.

### Task 4: Apply one account — `EconomyService.rebalanceAccount`

**Files:**
- Modify: `src/modules/economy/EconomyService.js` (`blankAccount` gets `curveVersion: 2`; new methods)
- Test: `test/rebalance-levels.test.js` (in-memory store copied from `economy.test.js`, incl. `raceOnce`)

**Interfaces:**
- Consumes: `planRebalance` (Task 3).
- Produces:
  - `EconomyService.allAccounts(guildId) -> Promise<object[]>` (query by partition).
  - `EconomyService.levelRewardsPaid(guildId) -> Promise<Map<ownerId, number>>` — sum of `amount` of tx with `kind IN ('level','prestige')` and `source != 'import'`.
  - `EconomyService.rebalanceAccount(guildId, id, botPaid) -> Promise<{ ok, skipped?, plan }>` — inside `mutate`: `planRebalance(doc, botPaid)`; if `skip` return `{ ok: false, code: 'already' }`; set level/exp/prestige/money, `curveVersion: 2`, `rebalancedAt`; then journal one tx `{ amount: delta, balance: money, kind: 'rebalance', cause: 'Пересчёт наград за уровни' }` only when `delta !== 0`. Delta is recomputed on each retry from the fresh doc.
  - `mutate` keys by doc id: note anonymised accounts have `id` ≠ `userId`; `rebalanceAccount` takes the doc `id`.

- [ ] **Step 1: Tests** — apply to the imported veteran → doc as in Task 3, one `rebalance` tx; second call → `skipped`, no new tx; `raceOnce` on the account → final money = expected + 7; a `blankAccount` doc → skipped.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** `node test/rebalance-levels.test.js` and `node test/economy.test.js` PASS.
- [ ] **Step 5:** Commit `feat(levels-v2): apply the rebalance to one account`.

### Task 5: `scripts/rebalance-levels.js`

**Files:**
- Create: `scripts/rebalance-levels.js` (header usage comment like `scripts/import-economy.js`)

**Interfaces:**
- Consumes: Tasks 3–4, `GuildSettingsService.get(guildId).economy.levelRoles`, discord.js `REST` (`Routes.guildMembers`, `Routes.guildMemberRole` PUT/DELETE).

Behaviour:
- `--guild <id>` (default `config.guildId`), `--write`.
- Loads accounts + `levelRewardsPaid`, members via REST (paged like `fetchNames`).
- Dry run: `console.table` sorted by delta (name, left, old L★P, new L★P, paid, entitled, money → new, clamped, roles +/−), then totals: accounts, changed, clamped, coins removed/added, flagged (imported «Повысил уровень» sum > `legacyPaid`), role adds/removes. Writes `data/rebalance-levels-<guild>.csv` (check `git check-ignore data/x.csv`; if not ignored, add `data/*.csv` to `.gitignore`).
- `--write`: `rebalanceAccount` for each account; then for present members, role changes via REST, 1 call at a time; prints counts of done / skipped / failed. Bot does not log in.

- [ ] **Step 1:** Run dry run against prod (read-only): `node scripts/rebalance-levels.js` → table matches the earlier estimate (257 accounts, 77 changed, 0 clamped, ±small drift).
- [ ] **Step 2:** Commit `feat(levels-v2): rebalance script (dry run by default)`. **Do not run `--write`** — that is the owner's step after deploy.

### Task 6: Panel and profile follow the numbers

**Files:**
- Modify: `src/web/v2/routes/economy.js:109` (`curve` gets `expPerLevel: curve.EXP_PER_LEVEL`)
- Modify: `desktop/renderer/EconomyView.jsx:433-434` (text: «переход с уровня N стоит {number(data.curve.expPerLevel)}·N опыта»; add «В голосе 60 опыта в минуту и монета каждые 2 минуты, сообщение — 1 опыт.»)
- Check: `src/commands/profile.js` reads right (uses `curve.levelCost`).
- Test: existing route tests that assert the `curve` object (`grep -rn "prestigeExp" test`) updated.

- [ ] **Step 1:** Update test expectation, FAIL, implement, PASS (`node test/<route test>.test.js`).
- [ ] **Step 2:** `cd desktop && npm run build` (or the project's renderer build script) succeeds.
- [ ] **Step 3:** Commit `feat(levels-v2): panel shows the new curve`.

### Task 7: Full test pass and handoff

- [ ] Run every `test/*.test.js`; all PASS (`for f in test/*.test.js; do node "$f" || echo "FAIL $f"; done`).
- [ ] Ask the owner for the push. Rollout (spec): accrual off → push/deploy → dry run → owner OK → `--write` → accrual on → desktop release.
