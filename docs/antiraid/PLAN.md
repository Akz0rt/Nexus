# Antiraid Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use `- [ ]`.

**Goal:** The bot notices a wave of joins, closes the server with the existing Lockdown, marks the wave in the queue, lets moderators remove the whole wave, optionally kicks young accounts during a raid, and stops mention/duplicate/invite spam — never touching boosters.

**Architecture:** New module `src/modules/antiraid/`:
- `RaidService.js` — settings, the join window, raid lifecycle, storage (`raids`), wave purge;
- `SpamGuard.js` — pure rule checks plus the action (delete + timeout);
- `index.js` — GuildMemberAdd / MessageCreate listeners, minute cron (raid end, auto-unlock).

LockdownService gains `enableAsSystem`/`disableAsSystem` (no admin check, actor «Антирейд»). Queue serialization adds the `raid_wave` flag. Panel route is `src/web/v2/routes/antiraid.js`. The panel gets a section «Антирейд» in Settings and «Убрать всю волну» in the queue.

**Tech Stack:** Node.js, discord.js 14.25, Azure Cosmos, node-cron, standalone `node test/*.test.js`, Electron + React panel.

**Spec:** `docs/antiraid/README.md`

## Global Constraints

- Settings `antiraid` sit in the guild settings doc and resolve through `GuildSettingsService.resolve`:
  `{ enabled:false, joins:10, windowSeconds:60, autoLockdown:true, autoUnlockMinutes:0, alertChannelId:null, youngKick:{ enabled:false, days:7 }, spam:{ enabled:true, timeoutMinutes:10 } }`.
  `spam.enabled` matters only while `enabled`.
- Validation:
  - `joins` 3–100;
  - `windowSeconds` 10–600;
  - `autoUnlockMinutes` 0–1440;
  - `youngKick.days` 1–90;
  - `spam.timeoutMinutes` 1–1440;
  - `alertChannelId` must be a text channel of this guild, or null.
- `QUIET_MINUTES = 10` ends a raid. Spam limits: `MENTION_LIMIT = 5`, `DUPLICATE_CHANNELS = 3`, `DUPLICATE_WINDOW_MS = 30_000`.
- Container `raids`, partition `/guildId`, defaultTtl 2592000 (30 d). Every query filters by guildId.
- Exempt from automatic action: bots, `member.premiumSince`, `ManageMessages` holders. A member whose top role ≥ the bot's is skipped silently: a log line, no failure.
- Audit actions:
  - `antiraid.raid_detected` {raidId, joins, windowSeconds, lockdown:bool};
  - `antiraid.raid_ended` {raidId, members};
  - `antiraid.young_kicked` {raidId, ageDays};
  - `antiraid.spam` {rule:'mentions'|'duplicate'|'invite', channelId, deleted};
  - `antiraid.wave_purged` {raidId, action, done, failed};
  - `antiraid.settings_updated`.
  - Lockdown by us logs the usual `server.lockdown_on/off` with actorId `antiraid`, actorTag `Антирейд`.
- All user-facing text is Russian. Settings writes require Administrator.

## Review Focus

1. Joins during bot startup / a member re-joining twice: counted once per user per window.
2. Lockdown already on (by a human) when a raid starts: we do not take it over, and we do not auto-unlock it.
3. A human turns Lockdown off mid-raid: no instant re-lock. The raid stays recorded, and re-lock happens only after a fresh threshold crossing.
4. A booster or moderator posting 5 mentions or the same announcement in 3 channels: untouched.
5. Wave purge touches only members whose queue card is still `pending` and who are still on the server.

---

### Task 1: Settings + RaidService detector

**Files:**
- Modify: `src/services/GuildSettingsService.js` (resolve `antiraid`).
- Modify: `src/modules/lockdown/LockdownService.js` (`enableAsSystem(guild, reasonText)`, `disableAsSystem(guild)`, sharing the body with enable/disable).
- Create: `src/modules/antiraid/RaidService.js`.
- Test: `test/antiraid.test.js`.

**Interfaces:**
- `RaidService.onJoin(guild, member, now=Date.now())` → `{ raid|null, triggered:bool }`. It keeps a per-guild window of `{userId, at}`. Crossing the threshold with no active raid starts one: store doc, enable Lockdown if `autoLockdown` and not already active (`lockdownByUs`), audit, alert channel. During an active raid it appends the member and bumps `lastJoinAt`.
- `RaidService.activeRaid(guildId)` → raid|null (memory, loaded from storage on first use).
- `RaidService.tick(guild, now)`: ends the raid after QUIET_MINUTES (audit `raid_ended`). It also auto-unlocks when `autoUnlockMinutes > 0`, `lockdownByUs`, Lockdown is still active and still ours, and `now - endedAt ≥ autoUnlockMinutes`.
- `RaidService.raidOf(guildId, userId)` → raid|null (for the queue flag). Seams: `readDoc / writeDoc / queryRecent`.

- [ ] Tests first:
  - `detectsWave`: 9 joins within 60 s → none; the 10th → triggered, Lockdown on with actor antiraid, audit `raid_detected`.
  - `sameUserOnce`
  - `slowJoinsNoRaid`
  - `disabledDoesNothing`
  - `humanLockdownKept`: Lockdown already on → `lockdownByUs` false, and `tick` never unlocks.
  - `appendsDuringRaid`
  - `endsAfterQuiet`
  - `autoUnlock`: 0 → stays locked; 30 → unlocked 30 min after the end.
  - `noRelockAfterManualOff`
  - `alertChannel`: message sent; a missing channel → no throw.
  - `isolation`: two guilds.
- [ ] Run `node test/antiraid.test.js` → FAIL. Implement. → PASS. Full suite green. Commit `feat(antiraid): notice a wave of joins and close the server`.

### Task 2: Young accounts + module wiring

**Files:**
- Create: `src/modules/antiraid/index.js`. GuildMemberAdd → `RaidService.onJoin`, then `youngKick`. Cron each minute → `tick`.
- Modify: `src/modules/index.js` (register).
- Test: `test/antiraid.test.js`.

**Interfaces:** `RaidService.screenYoung(guild, member, raid, now)` → `'kicked'|'skipped'`. It DMs first (a closed DM is ignored), then kicks with the reason «Антирейд: новый аккаунт во время рейда». The member that triggered the raid is screened too.

- [ ] Tests:
  - `youngKickedDuringRaid`
  - `youngNotKickedWithoutRaid`
  - `youngKickOff`
  - `oldAccountStays`
  - `dmClosedStillKicks`
- [ ] FAIL → implement → PASS → suite. Commit `feat(antiraid): keep young accounts out during a raid`.

### Task 3: SpamGuard

**Files:**
- Create: `src/modules/antiraid/SpamGuard.js`.
- Modify: `src/modules/antiraid/index.js` (MessageCreate).
- Test: `test/antiraid-spam.test.js`.

**Interfaces:**
- `SpamGuard.check(message, settings, now)` → `{ rule, messages[] } | null`. It is pure, apart from a per-guild recent-messages buffer keyed by author + normalized text.
- `SpamGuard.handle(message, now)`: exits when the guild is disabled or the author is exempt; otherwise deletes the messages, times out the author, and writes the audit entry.
- The invite regex covers `discord.gg/`, `discord.com/invite/`, and `discordapp.com/invite/`. The unverified role is `settings.unverifiedRoleId`.

- [ ] Tests:
  - `mentions5`: 4 pass, 5 act; mentions are unique.
  - `everyoneCounts`
  - `duplicateThreeChannels`: all 3 deleted, timeout once.
  - `duplicateSameChannelIgnored`
  - `duplicateWindow`: older than 30 s doesn't count.
  - `inviteFromUnverified` acts.
  - `inviteFromVerified` passes.
  - `boosterExempt`
  - `moderatorExempt`
  - `botExempt`
  - `higherRoleSkipped`: deleted, but no timeout and no throw.
  - `spamOffOrAntiraidOff`
- [ ] FAIL → implement → PASS → suite. Commit `feat(antiraid): stop mention, copy and invite spam`.

### Task 4: Wave in the queue + purge

**Files:**
- Modify: `src/web/v2/serialize.js` / `src/web/v2/routes/queue.js`. Add the flag `{code:'raid_wave', label:'рейд-волна DD.MM HH:MM', tone:'danger'}` in the guild timezone, and `raidId`.
- Modify: `src/modules/antiraid/RaidService.js`: `wavePreview(guild, raidId)` → `{count}`; `purgeWave(guild, raidId, action:'kick'|'ban', actor)` → a TaskService task over pending members via `VerificationService.kick` (kick) or `guild.members.ban` (ban, reason «Антирейд: волна»).
- Create: `src/web/v2/routes/antiraid.js`:
  - GET `/` → settings, the active or last raids (up to 5), and canManage;
  - PUT `/settings`;
  - GET `/raids/:id/preview`;
  - POST `/raids/:id/purge`.
  Permissions: kick needs KickMembers, ban needs BanMembers, settings need Administrator.
- Modify: `src/web/v2/index.js` (mount).
- Test: `test/antiraid-routes.test.js`.

- [ ] Tests:
  - `previewCountsPendingOnly`
  - `purgeKicksPending`: approved and departed members are untouched, audit `wave_purged`.
  - `purgeBanNeedsBan`: 403.
  - `settingsValidation` for every range, plus a foreign or voice channel → 400.
  - `settingsAdminOnly`
  - `queueFlag`
- [ ] FAIL → implement → PASS → suite. Commit `feat(antiraid): wave in the queue and remove it in one go`.

### Task 5: Panel + diagnostics + docs

**Files:**
- Create: `desktop/renderer/AntiraidSection.jsx`, the Settings section:
  - toggle, threshold and window, auto-Lockdown, auto-unlock, alert channel;
  - young accounts;
  - antispam;
  - a list of recent raids with «Убрать всю волну» (kick/ban, a Dialog with the count).
- Modify: `desktop/renderer/SettingsView.jsx` (section `antiraid` «Антирейд»).
- Modify: `desktop/renderer/LockdownButton.jsx` / `App.jsx` banner: «включён Антирейдом» when `actorId === 'antiraid'`.
- Modify: `desktop/renderer/QueueView.jsx`: the flag shows through the existing flag chips. If the queue has a raid wave, add a link «Убрать всю волну» → Settings › Антирейд.
- Modify: `desktop/renderer/format.js` (labels for the 6 actions).
- Modify: `src/services/DiagnosticsService.js` (group `antiraid` when enabled: ManageGuild, KickMembers, BanMembers, ModerateMembers, ManageMessages; the alert channel is writable).
- Modify: `README.md` (section «Антирейд» for moderators and the data-retention line).
- Test: extend `test/diagnostics*.test.js` if it exists, else `test/antiraid-routes.test.js`; `npm run build` in desktop.

- [ ] Diagnostics test FAIL → implement → PASS. Desktop build OK. Full suite. Commit `feat(antiraid): panel settings, wave removal, diagnostics`.

### Final

Whole-branch review by a fresh reviewer, then a fix pass (RED→GREEN). Ask before the push to main and before `desktop-v0.30.0`.
