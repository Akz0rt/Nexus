# Levels v2 — slower start, recalculated levels and level rewards

Decided with the owner on 2026-11-28. Visual comparison of the curves:
https://claude.ai/artifact/WYAAPKwaq1ZauMDyckGAzz (private to the owner; it shows a level
cap of 100 that was later dropped — the cap stays 50).

## Why

A newcomer saves 3000 coins for a personal role in about 25 hours of voice — two or
three evenings. The owner wants a member to prove themselves first: someone who is
active about 4 hours every evening should need about **two weeks** (≈50 hours) to afford
a personal role. Veterans must keep being able to progress.

## Goals

- 3000 coins from zero takes ≈50 active voice hours (≈12–13 evenings of 4 h).
- Chat messages weigh far less than voice.
- Every existing account is recalculated: level/prestige from the exp it already has,
  and the coins it got for levels replaced by what the new model would have paid.

## Non-goals

- Activity streaks / streak bonuses — explicitly postponed by the owner.
- Raising the level cap — stays **50**, prestige after it.
- Changing personal-role prices, duels, coinflip, /pay.
- Taking back exp already earned by messages under the old rule.

## Anti-goals (a failure even if it "works")

- Touching coins that did not come from level/prestige rewards (per-minute coins,
  transfers, games, roles, admin adjustments, legacy non-level history).
- Anyone ending with a negative balance.
- Writing to the production database without a dry run the owner has approved.
- Re-running the migration double-applying anything.

## The new model (owner-approved)

| | Now | New |
|---|---|---|
| Voice, per counted minute | 60 exp + 1 coin | 60 exp + **1 coin every 2 minutes** |
| Chat message (≥5 chars, ≤ once a minute — unchanged filters) | 60 exp + 1 coin | **1 exp, no coins** |
| Level N → N+1 | 5000·N exp | **10 000·N exp** |
| Reward for reaching level N | 100·(N−1) | unchanged |
| Level cap | 50 | unchanged |
| Prestige after 50 | every 500 000 exp, 10 000 coins | unchanged *(builder's call: kept as is; level 49→50 now costs 490 000, so 500 000 still fits)* |

Result: level 6 at ≈42 h, 3000 coins at ≈50 h. Under the new curve level 50 needs
12 250 000 exp; a veteran at 50 ★23 today (~17.6 M exp) becomes 50 ★10.

"1 coin every 2 minutes" is per person: every second counted voice minute pays a coin
(e.g. by the parity of the account's counted voice minutes). How exactly is left to the
builder; it must not lose or double a coin across restarts.

## Recalculation of existing accounts

For **every** account in the `economy` container (including accounts of people who
left / anonymised ones):

1. **Exp is kept.** `totalExp` (all-time) stays; level, exp-within-level and prestige
   are recomputed from it with the new curve. If `totalExp` is missing, derive it with
   the **old** curve (5000·N) from the stored level/exp/prestige.
2. **Coins received for levels** (`paid`):
   - for imported accounts (`legacy` present): what the old bot paid for reaching
     `legacy.level` by its formula, `Σ 100·(l−1)` for l = 2…legacy.level. Imported journal
     entries are **not** summed (the old history may be truncated). The dry run should
     also print the imported «Повысил уровень» sum next to it, as a sanity check;
   - plus every journal entry in `economy_tx` for that account with kind `level` or
     `prestige` written by the new bot (source ≠ `import`).
3. **Coins the new model pays** (`entitled`): `Σ levelReward(l)` for l = 2…newLevel +
   newPrestige · 10 000.
4. **New balance** = `max(0, money − paid + entitled)`. Nothing else in the balance
   changes.
5. Journal one entry per changed account: kind `rebalance` (new kind), cause
   «Пересчёт наград за уровни», amount = actual change, balance after.
6. Mark the account as migrated (e.g. `curveVersion: 2`) so a re-run skips it.
7. **Level roles** (from guild settings `economy.levelRoles`): after the new level is
   known, remove configured level roles the member no longer qualifies for and give
   the ones they do. Only roles listed in `levelRoles`; skip people not on the server.

Expected effect on imported accounts (pure level-reward part, old level → new):

| Old level | New | Paid | Entitled | Change |
|---|---|---|---|---|
| 10 | 7 | 4 500 | 2 100 | −2 400 |
| 20 | 14 | 19 000 | 9 100 | −9 900 |
| 30 | 21 | 43 500 | 21 000 | −22 500 |
| 50 | 35 | 122 500 | 59 500 | −63 000 |
| 70 | 49 | 241 500 | 117 600 | −123 900 |
| 84 | 50 ★10 | 348 600 | 222 500 | −126 100 |

Nobody gains: at every tier the new model pays less than the old one did. Imported
veterans get prestige coins for their new prestiges (they were never paid any at
import) — intended, it is what the new model pays for that exp.

**Builder's call — formula vs imported history:** the formula is used for every
imported account. The dry run flags accounts whose imported «Повысил уровень» sum is
*higher* than the formula (that would mean the old bot paid by another rule); the
owner sees them in the table before `--write`. No per-account override path unless
the dry run actually shows such accounts.

No "highest rewarded level" bookkeeping is needed: the recalculation already takes
back the old level rewards, so reaching those levels again pays normally. People
clamped at 0 get a small advantage on re-earning — accepted.

### The script

`scripts/rebalance-levels.js`, same shape as `scripts/import-economy.js`:

- default **dry run**: writes nothing, prints a table per account — name/id, old level
  (★), new level (★), `paid`, `entitled`, old → new balance, clamped yes/no, level
  roles to remove/add — plus totals (coins removed/added overall, how many clamped).
  Also saves the table as a CSV for the owner to look through.
- `--write`: applies it. Each account change goes through `EconomyService.mutate`
  (etag retries) and computes the delta from the freshly read doc, so concurrent
  /pay, duels or role purchases are not lost.
- `--guild <id>` like the import script. Discord REST via the bot token for names and
  role changes; the bot does not log in.

### Rollout order

1. Owner turns accrual **off** (Экономика → Настройки) so no exp/coins are credited
   while the data and the code disagree. Other money actions keep working.
2. Push → deploy the new code (needs the owner's OK — push deploys to Azure).
3. Dry run → owner reviews the table → owner says yes → `--write`.
4. Owner turns accrual back on.
5. New desktop build for the panel text change (see below).

## Other places that must follow the new numbers

- `src/modules/economy/curve.js` — constants; `levelCost`, `expToReach`, `addExp`
  follow from `EXP_PER_LEVEL`.
- `src/modules/economy/index.js` — message credit (1 exp, 0 coins), voice coin every
  2nd minute; the comment "an active minute (in voice, or chatting) is worth the same"
  is no longer true.
- `src/modules/economy/legacyImport.js` — `legacyTotal` describes the **old** bot's
  curve and must stay at 5000·N (do not wire it to the new constant).
- `src/web/v2/routes/economy.js` — expose `expPerLevel` in `curve`.
- `desktop/renderer/EconomyView.jsx` ~433 — the hard-coded «5000·N» text → from
  `data.curve.expPerLevel`.
- `/profile` uses `curve.levelCost` — follows automatically; check it reads right.
- `test/economy.test.js` — update curve expectations; add tests for the rebalance
  maths (imported account, bot-only account, clamped to 0, re-run is a no-op) and for
  the message/voice crediting.

## Left to the builder

How the every-second-minute coin is tracked; the CSV location (gitignored);
the `rebalance` kind's label in the panel journal if the panel maps kinds to text.
