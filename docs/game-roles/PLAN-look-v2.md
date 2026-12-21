# Game Roles — Look v2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Re-skin the Discord side of game roles with Components V2: an icon-only showcase, a paged card picker with per-game toggle buttons, and the `/play` card in option А — behaviour unchanged.

**Architecture:** All message shapes stay in `src/modules/games/card.js` (new V2 builders; the classic call builder kept as `buildLegacyCallMessage` for cards sent before the deploy). `GameService` learns the showcase `format` and re-posts an old-format showcase. `index.js` gains `game:page:<n>` and `game:toggle:<gameId>:<page>`; `game:pick` opens page 0.

**Tech Stack:** Node.js, discord.js 14.25 (`ContainerBuilder`, `SectionBuilder`, `TextDisplayBuilder`, `ThumbnailBuilder`, `MediaGalleryBuilder`, `SeparatorBuilder`, `MessageFlags.IsComponentsV2`), standalone `node test/*.test.js`.

**Spec:** `docs/game-roles/README.md`, section «Look v2» (mockup `https://claude.ai/artifact/LguFuCXM4FAAoPwrG7bkBx#artboard-Chosen`)

## Global Constraints

- V2 payloads: `flags` include `MessageFlags.IsComponentsV2`; no `content`, no `embeds`. Ephemeral ones add `MessageFlags.Ephemeral`.
- ≤ 40 components per message (nested count). Picker: **6 games per page**. Gallery: ≤ 10 items each.
- Brand accent `0x2EC4FF`; card accent = role colour, fallback brand.
- Showcase and every edit: `allowedMentions: { parse: [] }`. Card first send: `{ roles: [roleId] }`.
- Ping line text unchanged: `<@&roleId> {emoji }**{name}** — зовёт <@callerId>` — first top-level text display of the card.
- Role icons: `role.iconURL({ size: 256 })`; a role without icon → text instead of thumbnail / gallery item.
- New docs: call `format: 'v2'`, showcase `format: 'v2'`. Missing `format` = old message.
- Picker toggles only the one game's role; uses `GameService.pick(guild, member, selected, [gameId])`.
- No push / desktop release without the owner's OK.

## Review Focus

1. Showcase published before the deploy (old format) → next publish or catalog change deletes it and posts a V2 one; the stored `messageId` follows. Test in Task 1.
2. A `/play` card sent before the deploy, still open → «Я в деле» / «Закрыть» / auto-close edit it in the **old** format. Test in Task 3.
3. Page index out of range (catalog shrank while the picker was open) → clamp to the last page, never throw. Test in Task 2.
4. Toggle for a game deleted / made unusable meanwhile → ephemeral «Этой игры больше нет.» and the page re-rendered. Test in Task 2.
5. 15+ games: every picker page and the showcase stay ≤ 40 components. Test in Tasks 1–2 via `countComponents`.

---

### Task 1: V2 showcase

**Files:**
- Modify: `src/modules/games/card.js`, `src/modules/games/GameService.js`
- Test: `test/game-roles.test.js` (`showcase()` section)

**Interfaces:**
- Produces: `card.countComponents(payload) → number` (counts every component object recursively in `payload.components` JSON); `card.buildShowcaseMessage(games, guild)` → V2 payload `{ components: [container], flags: IsComponentsV2, allowedMentions: { parse: [] } }`; showcase doc gains `format: 'v2'`.

- [ ] **Step 1: Rewrite the showcase assertions** in `test/game-roles.test.js`:

```js
const json = c => c.toJSON();
const payload = sent.at(-1);
assert.ok(payload.flags & MessageFlags.IsComponentsV2);
assert.strictEqual(payload.content, undefined);
const container = json(payload.components[0]);
assert.strictEqual(container.type, 17);
assert.strictEqual(container.accent_color, 0x2ec4ff);
const galleries = container.components.filter(c => c.type === 12);
assert.deepStrictEqual(galleries[0].items.map(i => [i.media.url, i.description]), [[`https://cdn/${VAL}.png?256`, 'Valorant'], [`https://cdn/${CS}.png?256`, 'Counter-Strike 2']]);
const button = container.components.flatMap(c => c.type === 1 ? c.components : []).find(b => b.custom_id === 'game:pick');
assert.strictEqual(button.label, 'Выбрать игры');
// 15 games → galleries of 10 + 5, ≤ 40 components; icon-less game listed as text
// old-format showcase (doc without format) → refresh deletes it and posts V2; messageId updated
```
  (fake `iconURL: ({ size } = {}) => \`https://cdn/${id}.png?${size}\``.)
- [ ] **Step 2:** `node test/game-roles.test.js` — FAIL.
- [ ] **Step 3:** Implement. In `publishShowcase`/`refreshShowcase`: if the stored showcase has no `format: 'v2'`, delete the old message and send a new one (save the new id and `format: 'v2'`).
- [ ] **Step 4:** `node test/game-roles.test.js` — PASS.
- [ ] **Step 5:** Commit `feat(game-roles): icon showcase (Components V2)`.

### Task 2: Paged card picker

**Files:**
- Modify: `src/modules/games/card.js`, `src/modules/games/index.js`
- Test: `test/game-interactions.test.js` (`picker()` section rewritten)

**Interfaces:**
- Consumes: Task 1 `countComponents`.
- Produces: `card.PICKER_PAGE_SIZE = 6`; `card.buildPickerPage(games, member, page) → { payload, page, pages }` (page clamped to `[0, pages-1]`); custom ids `game:page:<n>`, `game:toggle:<gameId>:<page>`.

- [ ] **Step 1: Rewrite the picker tests:**
  - `game:pick` → `deferReply` ephemeral, then `editReply` whose `flags` include `IsComponentsV2`; container has one section per game on page 0 (≤ 6) with text `**Valorant**\nРанкед`, thumbnail url = role icon, and a following action row with `game:toggle:<id>:0` labelled «✓ Есть» (success) when held, «Взять» (secondary) otherwise.
  - nav row: `game:page:-1`-style never emitted; «← Назад» disabled on page 0, «Далее →» disabled on the last page, middle label `1 / 3` (disabled button).
  - 15 games: 3 pages (6+6+3); every page `countComponents ≤ 40`.
  - `game:toggle:<cs>:0` → `deferUpdate`, role added, `editReply` re-renders page 0 with «✓ Есть» for CS, followUp none; pressing again removes it.
  - toggle for a deleted game → page re-rendered + ephemeral followUp «Этой игры больше нет.»
  - `game:page:5` with 2 pages → renders page index 1 (`2 / 2`).
  - Missing Permissions on the role write → followUp «Бот не может выдавать эту роль — напишите модераторам.»
- [ ] **Step 2:** `node test/game-interactions.test.js` — FAIL.
- [ ] **Step 3:** Implement builder + handlers (`game:select:*` handler stays for pickers opened before the deploy).
- [ ] **Step 4:** `node test/game-interactions.test.js` — PASS.
- [ ] **Step 5:** Commit `feat(game-roles): paged card picker`.

### Task 3: `/play` card option А

**Files:**
- Modify: `src/modules/games/card.js` (`buildCallMessage` → V2, old one renamed `buildLegacyCallMessage`), `src/modules/games/GameCallService.js` (`start` writes `format: 'v2'`; `buildCard` picks the builder by `call.format`)
- Test: `test/game-calls.test.js`, `test/game-interactions.test.js` (card assertions)

**Interfaces:**
- Produces: `card.buildCallMessage(call, guild, { ping })` V2: `components[0]` = text display with the ping line; `components[1]` = container (accent role colour) with a section (`## 🎯 Valorant\n<@caller> собирает игру\n*«comment»*\n-# 🔊 <#voice> · закроется <t:…:R>` + thumbnail role icon), separator, text `**В деле · N** <@…>` (or `**В деле · 0** — пока никого`), action row (same three buttons) while open; closed: no action row, subtext `-# Сбор закрыт`.

- [ ] **Step 1: Update tests:** ping line text = `components[0].content` (exact string above); `allowedMentions` unchanged; buttons found inside the container's action row (labels, link url, custom ids as before); no voice → no link button and no 🔊 in subtext; closed card → no type-1 row in the container and `Сбор закрыт`; **legacy:** a call doc without `format` edited by `toggleJoin`/`close`/`closeDue` renders with `embeds` (old builder) and no V2 flag.
- [ ] **Step 2:** `node test/game-calls.test.js` and `node test/game-interactions.test.js` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Both tests PASS.
- [ ] **Step 5:** Commit `feat(game-roles): /play card in the new look`.

### Task 4: Verify and ship

- [ ] **Step 1:** Full suite: `for f in test/*.test.js; do node "$f" >/dev/null 2>&1 || echo "FAIL $f"; done` — no FAIL; `cd desktop && npm run build` — ✓ built.
- [ ] **Step 2:** Update README member section if wording changed («Взять» / «✓ Есть», pages). Commit.
- [ ] **Step 3:** **Ask the owner** before push (Azure) and desktop release (panel fix `ccc9014`). After deploy, owner checks: showcase re-post, picker pages, `/play` card and its push notification text.
