# Game Roles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Nameless game roles get a bot-kept catalog (name, emoji, description, cooldown), a showcase message where members pick their games, and `/play` call cards that ping the role with the game named.

**Architecture:** New module `src/modules/games/` — `GameService` (catalog + showcase + picking), `GameCallService` (calls, cooldown, responders, auto-close), `card.js` (all Discord message builders), `index.js` (button/select routing + minute tick). New command `src/commands/play.js`. Panel API as a sub-router `src/web/v2/routes/games.js` mounted at `/roles/games`; desktop tab `GamesTab.jsx` in «Роли».

**Tech Stack:** Node.js, discord.js 14, Azure Cosmos (`@azure/cosmos`), node-cron, standalone `node test/*.test.js` tests (no framework, fakes in `test/fake-voice-guild.js`), Electron + React (Vite) panel in `desktop/`.

**Spec:** `docs/game-roles/README.md` (mockup: https://claude.ai/artifact/LguFuCXM4FAAoPwrG7bkBx)

## Global Constraints

- Discord roles are never renamed or restyled by this feature; game roles stay nameless.
- Every stored document carries `guildId` (partition key `/guildId`) and every query filters by it.
- Containers: `game_roles` (games + one `id: 'showcase'` doc per guild, `kind: 'game' | 'showcase'`), `game_calls` (`defaultTtl` 7 days).
- Game fields: `name` required ≤ 50; `description` ≤ 150; `emoji` empty, unicode (≤ 16 chars, no `<`), or `<:n:id>` / `<a:n:id>` of **this** guild; `cooldownMinutes` integer 1–1440, default **20**; `order` integer.
- A role belongs to at most one game. Dangerous roles (`RoleMenuService.isDangerous`) and `roleProblem` failures are refused.
- `/play`: only holders of the game role; cooldown per game per guild from the last call's `createdAt` (closing early does not reset it); Manage Roles skips only the cooldown. Card closes **2 h** after posting.
- The ping is in message **content** with the game name: `<@&roleId> {emoji} **{name}** — зовёт <@callerId>`; `allowedMentions: { roles: [roleId] }` on send, `{ parse: [] }` on every edit.
- Buttons on an open card: `Я в деле` (Success), `Зайти в голос` (Link to `https://discord.com/channels/<guildId>/<voiceChannelId>`, only when a voice channel is known), `Закрыть` (Secondary). Closed card: no components, footer «Сбор закрыт».
- Custom ids: `game:pick`, `game:select:<n>`, `game:join:<callId>`, `game:close:<callId>`.
- Audit log actions: `game.created`, `game.updated`, `game.deleted`, `game.reordered`, `game.showcase_published`.
- All member-facing text in Russian; ephemeral replies for everything but the card and the showcase.
- No push / desktop release without the owner's explicit OK (push = Azure deploy). Local commits per task on `main` are fine.

## Review Focus

1. Two members press «Я в деле» at the same moment → both end up in the list (etag-checked replace with retry). Test in Task 3 (`raceOnce`).
2. More than 25 games → submitting select #1 never touches roles of games in select #2. Test in Task 2.
3. A game's role deleted in Discord → showcase and picker skip it, `/play` refuses with «роли этой игры больше нет», panel lists `role_not_found`. Tests in Tasks 2, 3, 5.
4. Bot restarted while a card is open → join/close still work from Cosmos, and an overdue card is closed by the first tick. Test in Task 3 (`closeDue`).
5. Picking keeps every non-game role, managed ones included (booster role), and makes one role write at most. Test in Task 2.

---

### Task 1: Game catalog — storage, validation, CRUD

**Files:**
- Create: `src/modules/games/GameService.js`
- Test: `test/game-roles.test.js`

**Interfaces:**
- Consumes: `roleProblem`, `fetchActor` from `src/services/RoleService.js`; `isDangerous` from `src/modules/rolemenus/RoleMenuService.js`; `AuditLogService.log`.
- Produces (singleton `module.exports = new GameService()`, overridable storage methods for tests like `RoleMenuService`):
  - `initialize()`, `list(guildId) → Game[]` (sorted by `order`, then `createdAt`), `get(guildId, id) → Game|null`, `save(doc) → doc`, `remove(guildId, id)`
  - `validate(guild, actorMember, body, { exceptId }) → { ok: true, fields } | { ok: false, field, code, roleName? }`; codes `invalid_name`, `invalid_description`, `invalid_emoji`, `invalid_cooldown`, `role_taken`, `role_dangerous`, plus `roleProblem` codes
  - `create(guild, body, actor, source)`, `update(guild, id, body, actor, source)`, `delete(guild, id, actor, source)`, `reorder(guild, ids, actor, source)` → `{ ok, game? } | { ok: false, code }` (`forbidden`, `game_not_found`, `invalid_order`); each calls `this.refreshShowcase(guild)` (Task 2; stub returning `'none'` until then)
  - `problemsOf(guild, game) → string[]` from `role_not_found`, `bot_cannot_role`, `role_dangerous`, `ping_blocked` (role not `mentionable` and `guild.members.me` lacks `MentionEveryone`)
  - `Game = { id, guildId, kind: 'game', roleId, name, emoji, description, order, cooldownMinutes, createdBy, createdAt, updatedAt }`

- [ ] **Step 1: Write the failing test** `test/game-roles.test.js` (same fake setup as `test/rolemenus.test.js`: in-memory `save/get/list/remove`, `AuditLogService.log` stubbed, `makeGuild`/`makeMember`). Assertions:

```js
const base = { roleId: VAL, name: 'Valorant', emoji: '🎯', description: 'Ранкед' };
assert.strictEqual((await GameService.create(guild, { ...base, name: ' ' }, mod, 'panel')).code, 'invalid_name');
assert.strictEqual((await GameService.create(guild, { ...base, name: 'x'.repeat(51) }, mod, 'panel')).code, 'invalid_name');
assert.strictEqual((await GameService.create(guild, { ...base, emoji: '<:pepe:999999999999999999>' }, mod, 'panel')).code, 'invalid_emoji', 'foreign emoji');
assert.strictEqual((await GameService.create(guild, { ...base, cooldownMinutes: 0 }, mod, 'panel')).code, 'invalid_cooldown');
assert.strictEqual((await GameService.create(guild, { ...base, roleId: HELPER }, mod, 'panel')).code, 'role_dangerous');
assert.strictEqual((await GameService.create(guild, { ...base, roleId: ADMIN }, mod, 'panel')).code, 'role_higher');
assert.strictEqual((await GameService.create(guild, base, { id: A }, 'panel')).code, 'forbidden');
const { game } = await GameService.create(guild, base, mod, 'panel');
assert.strictEqual(game.cooldownMinutes, 20);
assert.strictEqual((await GameService.create(guild, { ...base, name: 'Другое' }, mod, 'panel')).code, 'role_taken');
assert.ok((await GameService.update(guild, game.id, { ...base, name: 'Valorant 5×5' }, mod, 'panel')).ok, 'own role is not "taken"');
// problemsOf
VAL_ROLE.mentionable = false;
assert.deepStrictEqual(GameService.problemsOf(guild, game), ['ping_blocked']);
guild.roles.cache.delete(VAL);
assert.deepStrictEqual(GameService.problemsOf(guild, game), ['role_not_found']);
// reorder
assert.strictEqual((await GameService.reorder(guild, ['nope'], mod, 'panel')).code, 'invalid_order');
// isolation: list(otherGuildId) is empty
```

- [ ] **Step 2:** Run `node test/game-roles.test.js` — expect FAIL (module missing).
- [ ] **Step 3:** Implement `GameService.js` per Interfaces. Container created with `createIfNotExists({ id: 'game_roles', partitionKey: { paths: ['/guildId'] } })`; `list` queries `c.guildId = @g AND c.kind = 'game'`. Custom emoji check: regex `^<a?:\w{2,32}:(\d{17,20})>$` and `guild.emojis.cache.has(id)`.
- [ ] **Step 4:** Run `node test/game-roles.test.js` — expect PASS; also `node test/rolemenus.test.js` still passes.
- [ ] **Step 5:** Commit `feat(game-roles): game catalog`.

### Task 2: Showcase and picking

**Files:**
- Create: `src/modules/games/card.js`
- Modify: `src/modules/games/GameService.js`
- Test: `test/game-roles.test.js` (new sections)

**Interfaces:**
- Consumes: Task 1.
- Produces:
  - `card.gameLabel(game) → string` (`'🎯 Valorant'`, name alone without emoji)
  - `card.buildShowcaseMessage(games, guild) → payload`: embed «Игровые роли», intro line, one line per usable game `{emoji} **{name}** — {description}`, colour `0x2ec4ff`; one Primary button `game:pick` «Выбрать игры»; `allowedMentions: { parse: [] }`
  - `card.buildPickerReply(games, member) → payload`: content «Отметьте свои игры. Галочки уже стоят у тех, что у вас есть.»; games chunked by 25 into `StringSelectMenuBuilder` `game:select:<n>`, `minValues 0`, `maxValues chunk.length`, option `{ label: name, value: game.id, description?, emoji? (parseEmoji), default: member has role }`
  - `GameService.getShowcase(guildId)`, `saveShowcase(doc)`; `publishShowcase(guild, channelId, actor, source) → { ok, showcase } | { ok: false, code }` (`forbidden`, `channel_not_found`, `bot_cannot_channel`, `no_games`) — deletes the old message if the channel changed
  - `refreshShowcase(guild) → 'none' | 'updated' | 'missing'` (edit in place; `'missing'` when the message is gone — no auto-repost)
  - `describeShowcase(guild) → { channelId, channelName, messageUrl, state: 'none' | 'published' | 'missing' }`
  - `usableGames(guild, games) → Game[]` (no `role_not_found` / `bot_cannot_role` / `role_dangerous`)
  - `pick(guild, member, selectedIds, scopeIds) → { ok: true, added: string[], removed: string[] }` (game names; scope = the game ids of the submitted select)

- [ ] **Step 1: Write the failing tests:**

```js
// showcase
assert.strictEqual((await GameService.publishShowcase(guild, TEXT, mod, 'panel')).ok, true);
assert.match(sent.at(-1).embeds[0].data.description, /\*\*Valorant\*\* — Ранкед/);
assert.strictEqual(sent.at(-1).components[0].components[0].data.custom_id, 'game:pick');
// a game with a deleted role is not offered
assert.ok(!card.buildPickerReply(GameService.usableGames(guild, games), member).components
    .flatMap(r => r.components[0].options).some(o => o.data.value === goneGame.id));
// pre-selected
const opts = card.buildPickerReply(usable, member).components[0].components[0].options;
assert.strictEqual(opts.find(o => o.data.value === val.id).data.default, true);
// 30 games → 2 selects of 25 + 5
assert.deepStrictEqual(card.buildPickerReply(thirty, member).components.map(r => r.components[0].options.length), [25, 5]);
// pick: adds/removes only within scope, keeps other roles, one write
member.roles.cache = new Map([[VAL, r(VAL)], [BOOST, r(BOOST, { managed: true })], [ANIME, r(ANIME)]]);
member.calls = 0;
let res = await GameService.pick(guild, member, [cs.id], [val.id, cs.id]);
assert.deepStrictEqual([res.added, res.removed], [['Counter-Strike 2'], ['Valorant']]);
assert.ok(member.roles.cache.has(BOOST) && member.roles.cache.has(ANIME));
assert.strictEqual(member.calls, 1);
// select #1 does not touch games of select #2
res = await GameService.pick(guild, member, [], firstChunkIds);
assert.ok(member.roles.cache.has(roleOfSecondChunkGame));
// nothing changed → no write
member.calls = 0; await GameService.pick(guild, member, [cs.id], [cs.id]); assert.strictEqual(member.calls, 0);
// showcase message deleted → refresh says 'missing'
```

- [ ] **Step 2:** Run `node test/game-roles.test.js` — expect FAIL.
- [ ] **Step 3:** Implement. `pick` ignores ids outside scope and unusable games; writes with one `member.roles.set(nextIds, 'Игровые роли')` only when the set changes. `create/update/delete/reorder` now call the real `refreshShowcase`.
- [ ] **Step 4:** Run `node test/game-roles.test.js` — expect PASS.
- [ ] **Step 5:** Commit `feat(game-roles): showcase and picking`.

### Task 3: Calls — cooldown, card, responders, auto-close

**Files:**
- Create: `src/modules/games/GameCallService.js`
- Modify: `src/modules/games/card.js`
- Test: `test/game-calls.test.js`

**Interfaces:**
- Consumes: `GameService.get/list/problemsOf`, `card.gameLabel`.
- Produces:
  - `CALL_OPEN_MS = 2 * 60 * 60 * 1000`
  - `Call = { id, guildId, kind: 'call', gameId, roleId, channelId, messageId, callerId, comment, voiceChannelId, responders: string[], status: 'open' | 'closed', createdAt, closesAt }`
  - `card.buildCallMessage(call, game, guild, { ping }) → payload` (content/embed/buttons per Global Constraints; embed: title game name, «<@caller> собирает игру», comment as quote, field «Голос» `<#voice>`, field «Откликнулись · N» (first 30 mentions + «и ещё N»), footer «Сбор закроется <t:closesAt:R>» or «Сбор закрыт»; thumbnail `role.iconURL()`; colour `role.color || 0x2ec4ff`)
  - `GameCallService.lastCall(guildId, gameId) → Call|null`
  - `GameCallService.check(guild, member, game, now) → { ok: true } | { ok: false, code: 'no_role' | 'role_gone' | 'ping_blocked' | 'cooldown', lastCall?, availableAt? }`
  - `GameCallService.start(guild, channel, member, game, { comment, voiceChannelId }, now) → { ok, call } | { ok: false, code }` (adds `bot_cannot_channel`)
  - `GameCallService.toggleJoin(guildId, callId, userId) → { ok: true, call, joined } | { ok: false, code: 'call_not_found' | 'call_closed', call? }`
  - `GameCallService.close(guild, callId, member) → { ok, call } | { ok: false, code: 'forbidden' | 'call_not_found' }` (caller, or Manage Messages in the card's channel)
  - `GameCallService.closeDue(client, now) → number` (closes open calls with `closesAt <= now` on every guild the client is in, edits each card)

- [ ] **Step 1: Write the failing test** `test/game-calls.test.js`:

```js
assert.strictEqual((await GameCallService.check(guild, stranger, game, T0)).code, 'no_role');
let r = await GameCallService.start(guild, channel, vasya, game, { comment: 'Нужно двое', voiceChannelId: VOICE }, T0);
const payload = sent.at(-1);
assert.match(payload.content, new RegExp(`^<@&${VAL}> 🎯 \\*\\*Valorant\\*\\* — зовёт <@${VASYA}>`));
assert.deepStrictEqual(payload.allowedMentions, { roles: [VAL] });
const buttons = payload.components[0].components.map(b => b.data);
assert.deepStrictEqual(buttons.map(b => b.label), ['Я в деле', 'Зайти в голос', 'Закрыть']);
assert.strictEqual(buttons[1].url, `https://discord.com/channels/${guild.id}/${VOICE}`);
// no voice → no link button
// cooldown 20 min, closing does not reset it, manager bypasses
await GameCallService.close(guild, r.call.id, vasya);
const cd = await GameCallService.check(guild, vasya, game, T0 + 12 * 60_000);
assert.deepStrictEqual([cd.code, cd.availableAt], ['cooldown', new Date(T0 + 20 * 60_000).toISOString()]);
assert.ok((await GameCallService.check(guild, managerWithRole, game, T0 + 60_000)).ok);
assert.strictEqual((await GameCallService.check(guild, managerWithoutRole, game, T0 + 60_000)).code, 'no_role');
// responders toggle + race
r = await GameCallService.start(guild, channel, vasya, game, {}, T0 + 21 * 60_000);
raceOnce = () => store.patch(r.call.id, c => c.responders.push(KOLYA)); // concurrent write before our replace
await GameCallService.toggleJoin(guild.id, r.call.id, PETYA);
assert.deepStrictEqual(store.get(r.call.id).responders.sort(), [KOLYA, PETYA].sort());
assert.strictEqual((await GameCallService.toggleJoin(guild.id, r.call.id, PETYA)).joined, false);
// edits never ping
assert.deepStrictEqual(edits.at(-1).allowedMentions, { parse: [] });
// close: stranger refused, closed card has no components and «Сбор закрыт»
assert.strictEqual((await GameCallService.close(guild, r.call.id, stranger)).code, 'forbidden');
// closeDue after restart: overdue open call closed, message edited
assert.strictEqual(await GameCallService.closeDue(client, T0 + 3 * 3600_000), 1);
assert.strictEqual((await GameCallService.toggleJoin(guild.id, r.call.id, PETYA)).code, 'call_closed');
// role deleted → 'role_gone'; ping_blocked → 'ping_blocked'
```

- [ ] **Step 2:** Run `node test/game-calls.test.js` — expect FAIL.
- [ ] **Step 3:** Implement. Container `game_calls` with `defaultTtl: 7 * 24 * 3600`. `toggleJoin` / `close` use read → modify → `replace` with `accessCondition: { type: 'IfMatch', condition: _etag }`, retry up to 3 times on 412 (expose a `raceOnce` hook like `EconomyService` for the test). `lastCall` = `SELECT TOP 1 … WHERE c.guildId=@g AND c.gameId=@id ORDER BY c.createdAt DESC`.
- [ ] **Step 4:** Run `node test/game-calls.test.js` — expect PASS.
- [ ] **Step 5:** Commit `feat(game-roles): /play calls, cooldown and responders`.

### Task 4: Discord wiring — `/play`, buttons, selects, tick

**Files:**
- Create: `src/modules/games/index.js`, `src/commands/play.js`
- Modify: `src/modules/index.js` (register `require('./games')`)
- Test: `test/game-interactions.test.js`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces: module `{ name: 'games', interactionPrefix: 'game', handleInteraction, register() {}, onReady(client) }` (`onReady` schedules `GameCallService.closeDue` every minute via `node-cron`, errors logged like events). Command `/play` with options `игра` (string, required, autocomplete), `комментарий` (string ≤ 200), `голос` (channel, `GuildVoice`/`GuildStageVoice`).

- [ ] **Step 1: Write the failing test** with fake interactions (`reply/deferReply/editReply/update/followUp` recorders):
  - `game:pick` → ephemeral reply equals `buildPickerReply(usable, member)`; with no usable games → «Игр пока нет.»
  - `game:select:0` with `values: [cs.id]` → `pick` called with scope = ids of chunk 0 (recompute chunks from current `list`), reply «Добавлены: Counter-Strike 2. Сняты: Valorant.»; nothing changed → «Ничего не изменилось.»
  - `game:join:<id>` → `interaction.update(card)` then ephemeral «Вы в деле — вы в списке откликнувшихся. Нажмите ещё раз, чтобы выйти.» / «Вы вышли из списка.»; closed → card refreshed, ephemeral «Сбор уже закрыт.»
  - `game:close:<id>` by stranger → ephemeral «Закрыть может тот, кто звал, или модератор.»
  - `/play` autocomplete: `focused 'va'` → `[{ name: '🎯 Valorant', value: val.id }]` (case-insensitive substring, ≤ 25, usable games only)
  - `/play` refusals (ephemeral): `no_role` «Сначала возьмите роль этой игры — <showcase link>» (link omitted when no showcase), `cooldown` «Valorant звали <t:…:R>. Снова можно <t:…:R> — [к карточке](url).», `role_gone` «Роли этой игры больше нет — напишите модераторам.», `ping_blocked` «Бот не может упомянуть эту роль — напишите модераторам.», `bot_cannot_channel` «Бот не может писать в этот канал.»
  - `/play` without `голос` while caller is in voice → `voiceChannelId` = caller's channel; success → ephemeral «Позвал(а)! Карточка: <url>» (`deferReply` ephemeral first).
- [ ] **Step 2:** Run `node test/game-interactions.test.js` — expect FAIL.
- [ ] **Step 3:** Implement `index.js` and `play.js` (follow `src/modules/rolemenus/index.js` and `src/commands/myrole.js` shape; Missing Permissions `50013` on role writes → «Бот не может выдавать эту роль — напишите модераторам.»).
- [ ] **Step 4:** Run `node test/game-interactions.test.js` — PASS; run `node test/command-parser.test.js` and `node -e "require('./src/commands/play.js').data.toJSON()"` — no throw.
- [ ] **Step 5:** Commit `feat(game-roles): /play command and Discord interactions`.

### Task 5: Panel API

**Files:**
- Create: `src/web/v2/routes/games.js`
- Modify: `src/web/v2/routes/roles.js` (`router.use('/games', require('./games'))` **before** `/:roleId/members`; Manage Roles gate same as `/menus`)
- Test: `test/game-roles-routes.test.js` (pattern of `test/stage5-routes.test.js`)

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces (all under `/api/v2/guilds/:guildId/roles/games`):
  - `GET /` → `{ items: GameView[], roles: RoleOption[], channels: [{id,name,category}], showcase: describeShowcase() , botCanMentionAll: boolean }`
    - `GameView = { id, name, emoji, description, cooldownMinutes, order, role: { id, iconURL, color, position, memberCount, mentionable } | null, problems: string[] }`
    - `RoleOption = { id, name, iconURL, color, position, takenBy: gameId|null }` — assignable, non-dangerous roles (names may be empty: the UI shows icon + position)
  - `POST /`, `PUT /:id`, `DELETE /:id`, `PUT /order` (`{ ids }`), `PUT /showcase` (`{ channelId }`) → `{ ok, game? , showcase? }` or `{ error, field, roleName }` with statuses: `forbidden` 403, `game_not_found` 404, others 400.

- [ ] **Step 1: Write the failing test:** viewer without Manage Roles → 403 on `GET /roles/games`; with it → 200 and a game whose role was deleted shows `problems: ['role_not_found']` and `role: null`; `POST` invalid → 400 `{ error: 'invalid_name', field: 'name' }`; `PUT /order` reorders; another guild's id → 404/403 per existing guild guard (isolation); `GET /roles/<roleId>/members` still works.
- [ ] **Step 2:** Run `node test/game-roles-routes.test.js` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `node test/game-roles-routes.test.js` and `node test/stage5-routes.test.js` — PASS.
- [ ] **Step 5:** Commit `feat(game-roles): panel API`.

### Task 6: Desktop tab «Игры»

**Files:**
- Create: `desktop/renderer/GamesTab.jsx`
- Modify: `desktop/renderer/RolesView.jsx` (tab `{ id: 'games', label: 'Игры' }` after «Меню ролей»), `desktop/renderer/format.js` (audit labels: «Игра добавлена / изменена / удалена», «Порядок игр изменён», «Витрина игр опубликована»; problem texts `ping_blocked`: «Бот не сможет пинговать: включите «Разрешить всем упоминать эту роль» или дайте боту право «Упоминание @everyone, @here и всех ролей»»), `desktop/renderer/styles.css` only if needed

**Interfaces:**
- Consumes: Task 5 endpoints via `apiGet/apiPost/apiPut/apiDelete`.

- [ ] **Step 1:** Build the tab following `RoleMenusTab.jsx`: list rows (role icon 24 px, emoji + name, description, «пауза N мин», member count, problem chips), ↑/↓ buttons → `PUT /order`, «Добавить игру» / row «Изменить» → dialog (role picker shows **icon + colour + position**, taken roles disabled with the game name; fields name, emoji, description, cooldown), «Удалить» with confirmation text «Роль и участники с ней останутся». Showcase block: channel select, «Опубликовать» / «Обновить», state line («Опубликована в #канал — открыть» / «Сообщение удалено — опубликуйте заново» / «Ещё не опубликована»).
- [ ] **Step 2:** Run `cd desktop && npm run build` — expect a successful Vite build.
- [ ] **Step 3:** Manual check with `npm run start` against the deployed/local API: add a game, reorder, publish showcase; compare with the mockup's look. (Owner checks live after release.)
- [ ] **Step 4:** Commit `feat(game-roles): panel tab «Игры»`.

### Task 7: README, full test run, ship

**Files:**
- Modify: `README.md` (member-facing: «Игровые роли» — витрина and `/play`, cooldown, «Зайти в голос»)

- [ ] **Step 1:** Add the README section (member/moderator language, no dev details).
- [ ] **Step 2:** Run every test: `for f in test/*.test.js; do node "$f" || echo "FAIL $f"; done` — expect no `FAIL`.
- [ ] **Step 3:** Commit `docs: game roles in README`.
- [ ] **Step 4:** **Ask the owner** before `git push` (Azure deploy) and before tagging `desktop-vX.Y.Z` (public release). After deploy: owner fills the catalog, publishes the showcase, tries `/play`.
