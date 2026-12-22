# Private Rooms Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Members create an evening-long private voice room from a card (or `/room`), let friends in by a 6-character code, and the bot deletes the room once it has been empty for 5 minutes.

**Architecture:** New module `src/modules/rooms/`:
- `RoomService` (storage, an in-memory cache of open rooms, create/join/owner controls/lifecycle, settings, the public card);
- `card.js` (every Discord message and modal);
- `index.js` (button/modal routing, voice and channel listeners, the minute sweep).

Command `src/commands/room.js`. The economy tick and `VoiceService.moveEach` ask `RoomService` through a sync cache lookup. The panel API `src/web/v2/routes/rooms.js` is mounted at `/rooms`, and the panel block `RoomsPanel.jsx` sits in «Голос».

**Tech Stack:** Node.js, discord.js 14.25 (Components V2, modals, StringSelect), Azure Cosmos, node-cron, standalone `node test/*.test.js` with fakes in `test/fake-voice-guild.js`, Electron + React panel in `desktop/`.

**Spec:** `docs/private-rooms/README.md`

## Global Constraints

- Container `private_rooms`, partition `/guildId`, created with `defaultTtl: -1`. Every doc has `guildId`, and every query filters by it.
- Doc kinds:
  - `room`: `id, guildId, channelId, name, code, createdBy, ownerId, memberIds[], userLimit, createdAt, emptySince, status:'open'|'closed', closedAt, closeReason`. A closed room gets `ttl: 604800`.
  - `settings` (id `settings`): `enabled` (default false), `categoryId` (default null).
  - `card` (id `card`): `channelId, messageId`.
- Code alphabet is `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`. A code is 6 characters, unique among the guild's open rooms. Input is uppercased with all whitespace stripped.
- Wrong codes: `ATTEMPT_LIMIT = 3` failures per `ATTEMPT_WINDOW_MS = 10 min` per `guildId:userId`. After that the answer is `too_many_attempts` with `retryMinutes`.
- `EMPTY_MS = 5 min`: a room with no non-bot members for that long is closed. A new room starts with `emptySince = createdAt`.
- Limits:
  - one open room per creator (`createdBy`) per guild;
  - name optional, ≤ 40 chars, no markdown, mentions or links (reuse `UNSAFE_RE` from `src/modules/games/SuggestionService.js` — export it);
  - limit optional, integer 2–99.
- Channel name is `🔒 {name}`, default `🔒 Комната {displayName}`, cut to 100 chars. It is created in `settings.categoryId` with `userLimit`.
- Overwrites:
  - `@everyone` deny ViewChannel and Connect;
  - bot allow ViewChannel, Connect, ManageChannels, MoveMembers, SendMessages;
  - every person with access allow ViewChannel, Connect, Speak.
- Before creating a room the bot needs ManageChannels and ManageRoles in the category, otherwise `bot_cannot_create`. Nothing is left half-made: if the record write or card post fails after the channel is created, the channel is deleted.
- Custom ids:
  - `room:create` → modal `room:created` (inputs `name`, `limit`);
  - `room:enter` → modal `room:entered` (input `code`);
  - `room:code:<roomId>`, `room:kick:<roomId>` → select `room:kicked:<roomId>`.
- Audit actions: `room.created`, `room.joined`, `room.code_changed`, `room.kicked`, `room.closed` (details.reason `empty`|`deleted`|`admin`), `room.settings_updated`, `room.card_published`.
- Member-facing text is Russian and ephemeral, except the public card and the in-room control card. Every send uses `allowedMentions: { parse: [] }`.
- Panel changes require Manage Channels (`forbidden` otherwise).
- In a private room, voice earnings and counted time need ≥ 2 earning members (non-bot, not self/server deafened) in that channel.
- Moves (`moveEach`, which covers move/split/gather/undo and `/move`) never put a member without access into an open private room. That member fails with `room_private`; the rest still move.
- No `git push`, no `desktop-v*` tag without the owner's OK. Local commits on `main` per task are fine.

## Review Focus

1. Two quick «Создать» presses (or a modal submitted twice) give one room, not two. Creation runs under `serial('create:'+guildId+':'+userId)`; test `doubleCreate` in Task 1.
2. The bot restarts while a room is empty, or the channel was deleted while the bot was down. After `onReady`, the stale record is closed and the empty room is deleted within 5 min of start. Test `restart` in Task 3.
3. A kicked member tries the old code and gets `bad_code`, because kicking re-codes the room. Test `kickRecodes` in Task 2.
4. A non-owner presses «Сменить код» or «Убрать участника» and gets `not_owner`, with nothing changed. Test `notOwner` in Task 2.
5. Channel creation succeeds but the control-card post throws. The channel is deleted and no open record remains. Test `halfMade` in Task 1.

---

### Task 1: RoomService — storage, settings, create, join

**Files:**
- Create: `src/modules/rooms/RoomService.js`, `src/modules/rooms/card.js` (only `buildControlMessage` here, stays minimal until Task 4)
- Modify: `test/fake-voice-guild.js` (add `guild.channels.create`, `channel.delete`, `channel.send`, `permissionOverwrites.delete`; `permissionOverwrites.edit` keeps the raw options per id), `src/modules/games/SuggestionService.js` (export `UNSAFE_RE`)
- Test: `test/rooms.test.js`

**Interfaces:**
- Produces (singleton `module.exports = new RoomService()`):
  - Storage seams that tests stub: `initialize()`, `readDoc(guildId, id) → doc|null`, `writeDoc(doc) → doc`, `queryOpen(guildId) → doc[]`.
  - Cache: `load(guildId) → Promise<void>` (fills `this.open: Map<guildId, Map<roomId, doc>>`); `roomByChannel(guildId, channelId) → doc|null` (sync); `isPrivateRoom(guildId, channelId) → boolean` (sync); `hasAccess(guildId, channelId, userId) → true|false|null` (null = not a room; sync).
  - `getSettings(guildId) → {enabled, categoryId}`; `saveSettings(guild, body, actor, source) → {ok, settings}|{ok:false, code:'forbidden'|'category_not_found'}`.
  - `generateCode(taken: Set<string>, random = Math.random) → string`.
  - `create(guild, member, {name, limit}) → {ok:true, room}|{ok:false, code, room?, field?}`. Codes: `rooms_disabled`, `category_missing`, `already_has_room` (with `room`), `invalid_name`, `invalid_limit`, `bot_cannot_create`.
  - `join(guild, member, rawCode, now = Date.now()) → {ok:true, room, already:boolean}|{ok:false, code:'rooms_disabled'|'bad_code'|'too_many_attempts', retryMinutes?}`.
  - `log(guildId, action, actor, source, details)` through `AuditLogService.log`.
  - Helper `serial(key, task)` (same as games/index.js) on the service.
- `card.js`: `buildControlMessage(guild, room) → V2 payload` (code, owner mention as text, access count, buttons `room:code:<id>`, `room:kick:<id>`).

- [ ] **Step 1: Write failing tests in `test/rooms.test.js`.** Stub the storage seams with Maps (like `test/game-calls.test.js`), stub `AuditLogService.log`, and use `makeGuild`/`makeMember`. Cases:
  - `disabled`: create → `rooms_disabled`. With enabled but no category → `category_missing`.
  - `creates`: the channel is named `🔒 Комната name-<id>` in the category, with `userLimit` 5 for limit `'5'`. The `@everyone` overwrite denies ViewChannel and Connect; the creator's allows ViewChannel, Connect, Speak. The code matches `/^[A-HJ-NP-Z2-9]{6}$/`. `memberIds` is `[creator]`, `emptySince` equals `createdAt`, and the control card was sent into the channel. `room.created` is logged.
  - `validation`: limit `'1'`/`'100'`/`'x'` → `invalid_limit`; a name with `discord.gg/x` or `<@1>` → `invalid_name`; a 41-char name → `invalid_name`.
  - `oneRoom`: a second create → `already_has_room` carrying the first room.
  - `doubleCreate`: two `create` calls without await between them → exactly one channel created.
  - `botCannot`: the bot lacks ManageRoles in the category → `bot_cannot_create`, no channel.
  - `halfMade`: `channel.send` throws → the channel is deleted and `queryOpen` returns none.
  - `join`:
    - code ` k7m2qx ` resolves the room whose code is `K7M2QX`;
    - the joiner gets the allow overwrite and lands in `memberIds`; `room.joined` is logged;
    - joining again → `already:true`, with no second log.
  - `attempts`: 3 wrong codes → `bad_code` each; the 4th (even correct) → `too_many_attempts` with `retryMinutes` ≥ 1; after `now + 10 min` the correct code works.
  - `isolation`: a code from guild A does not open a room in guild B.
  - `cache`: `isPrivateRoom` and `hasAccess` give true/true for a member, false for a stranger, and null for an ordinary channel.
- [ ] **Step 2: Run** `node test/rooms.test.js`. Expected: FAIL, `Cannot find module '../src/modules/rooms/RoomService'`.
- [ ] **Step 3: Implement** the Produces list in `RoomService.js` and `buildControlMessage` in `card.js`, and extend the fakes. `create` runs under `serial('create:'+guild.id+':'+member.id)`. `join` runs under `serial('room:'+roomId)` for the `memberIds` write.
- [ ] **Step 4: Run** `node test/rooms.test.js` → `rooms: all passed`. Then run the whole suite (`for f in test/*.test.js; do node "$f" || echo FAIL $f; done`) → no FAIL line. The fake changes must not break `voice.test.js`.
- [ ] **Step 5: Commit** `feat(rooms): private voice rooms — create and join by code`.

### Task 2: Owner controls — change code, kick, ownership hand-over

**Files:** Modify `src/modules/rooms/RoomService.js`; Test `test/rooms.test.js`.

**Interfaces:**
- Consumes: Task 1's cache, `serial`, `writeDoc`, and `buildControlMessage`.
- Produces:
  - `changeCode(guild, roomId, member) → {ok, room}|{ok:false, code:'room_not_found'|'not_owner'}`.
  - `kick(guild, roomId, member, targetId) → {ok, room}|{ok:false, code:'room_not_found'|'not_owner'|'not_in_room'|'cannot_kick_self'}`. It removes the target from `memberIds`, deletes the target's overwrite, disconnects them if they are in the channel, generates a new code and logs `room.kicked`.
  - `refreshControl(guild, room)`: edits the control message (store `controlMessageId` on the room at create).
  - `onVoiceState(guild, oldChannelId, newChannelId, userId, now = Date.now())`: for each affected open room it recomputes `emptySince` (null when any non-bot is inside, `now` when it turns empty). If the owner left and non-bots remain, ownership goes to `pickOwner`.
  - `pickOwner(guild, room) → userId|null`: the non-bot inside with the oldest `VoiceService.inChannelSince`; unknown times sort last; ties go by `memberIds` order.

- [ ] **Step 1: Failing tests.**
  - `changeCode`: the owner gets a new code different from the old one; the old code → `bad_code`; `room.code_changed` is logged; the control card is edited.
  - `notOwner`: a member with access calls `changeCode` and `kick` → `not_owner`, and the code and `memberIds` are unchanged.
  - `kickRecodes`: the kicked person is out of `memberIds`, their overwrite is gone, `voice.disconnect` was called (they were inside), and their old code → `bad_code`.
  - `kick` of the owner themselves → `cannot_kick_self`.
  - `handOver`: A (owner) and B are inside, and B has been inside longer than C. A leaves → `ownerId` is B. A comes back → the owner stays B.
  - `emptySince`: the last person leaves at t → `emptySince = t`; someone joins → `null`.
- [ ] **Step 2: Run** `node test/rooms.test.js`. Expected: FAIL with `changeCode is not a function`.
- [ ] **Step 3: Implement** the Produces list. Every mutation runs under `serial('room:'+roomId)`.
- [ ] **Step 4: Run** `node test/rooms.test.js`, then the whole suite. Expected: all pass.
- [ ] **Step 5: Commit** `feat(rooms): owner can change the code, remove people; ownership passes on`.

### Task 3: Lifecycle — sweep, manual deletion, restart

**Files:** Modify `src/modules/rooms/RoomService.js`; Test `test/rooms.test.js`.

**Interfaces:**
- Produces:
  - `close(guild, roomId, reason, actor = null, source = 'bot') → {ok}|{ok:false, code:'room_not_found'}`. Unless reason is `deleted`, it deletes the channel. It sets `status:'closed'`, `closedAt`, `closeReason`, `ttl: 604800`, drops the room from the cache, and logs `room.closed`.
  - `onChannelDeleted(guild, channelId)` → `close(..., 'deleted')` when that channel is a room.
  - `sweep(guild, now = Date.now())`:
    - a missing channel → `close` with reason `deleted`;
    - no non-bots and `emptySince` null → set `emptySince = now`;
    - `now - emptySince ≥ EMPTY_MS` → `close` with reason `empty`.
  - `adminClose(guild, roomId, actor, source)`: needs Manage Channels (else `forbidden`), then `close` with reason `admin`.
  - `listOpen(guild) → [{id, name, channelId, ownerId, ownerName, inside, accessCount, createdAt}]`.

- [ ] **Step 1: Failing tests.**
  - `emptyCloses`: a room nobody entered is still there at `createdAt + 4 min` and gone at `+5 min`. The channel was deleted and `room.closed` was logged with reason `empty`.
  - `occupiedStays`: a room with someone inside at `+60 min` stays.
  - `manualDelete`: `onChannelDeleted` closes the room without calling `channel.delete`.
  - `restart`:
    - a fresh `load` + `sweep` with stored open rooms: the one whose channel is missing gets closed as `deleted`;
    - the one that is empty with `emptySince: null` gets `emptySince = now` and is closed at `now + 5 min`.
  - `adminClose` by a member without Manage Channels → `forbidden`.
  - `create` after a close works again: the one-room limit counts only open rooms.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement** the Produces list.
- [ ] **Step 4: Run** the tests and the whole suite. Expected: all pass.
- [ ] **Step 5: Commit** `feat(rooms): empty rooms close themselves, survive restarts`.

### Task 4: Discord side — public card, modals, controls, `/room`

**Files:**
- Modify: `src/modules/rooms/card.js`, `src/modules/index.js` (add `require('./rooms')` after `./voice`)
- Create: `src/modules/rooms/index.js`, `src/commands/room.js`
- Modify: `src/modules/rooms/RoomService.js` (card publishing)
- Test: `test/rooms-interactions.test.js`

**Interfaces:**
- Consumes: everything from Tasks 1–3.
- Produces in `card.js`:
  - `buildRoomsCard() → V2 payload`. Accent `0x2EC4FF`, heading «## 🔒 Приватные комнаты», 3 short steps, buttons `room:create` «Создать комнату» (Primary) and `room:enter` «Войти по коду» (Secondary).
  - `buildCreateModal()` (`room:created`; `name` Short ≤ 40 optional, `limit` Short ≤ 2 optional).
  - `buildEnterModal()` (`room:entered`; `code` Short 6–12 required).
  - `buildCreatedReply(guild, room)` and `buildJoinedReply(guild, room)`. Both are ephemeral and carry a Link button «Перейти в комнату» to `https://discord.com/channels/<guildId>/<channelId>`. The created reply shows the code in `**` and «дайте его друзьям».
  - `buildKickPicker(guild, room)`: an ephemeral StringSelect `room:kicked:<id>` of `memberIds` without the owner, at most 25. With nobody to remove the reply is «Убирать некого».
  - `roomErrorText(result) → string` covers every code from Tasks 1–3. `too_many_attempts` says «подождите N мин.». `already_has_room` comes with the link to the existing room.
- Produces in `RoomService`: `publishCard(guild, channelId, actor, source)` mirrors `GameService.publishShowcase`: edit in place in the same channel, else delete the old message and send. It logs `room.card_published`. Codes: `forbidden`, `channel_not_found`, `bot_cannot_channel`. Also `describeCard(guild) → {channelId, channelName, messageUrl, state:'none'|'published'|'missing'}`.
- `index.js`:
  - `{ name:'rooms', interactionPrefix:'room', handleInteraction, register(client), onReady(client) }`.
  - `register` listens to `VoiceStateUpdate` → `onVoiceState` and `ChannelDelete` → `onChannelDeleted`.
  - `onReady` runs `load` + `sweep` for every guild, then `cron.schedule('* * * * *', sweep all)`, and sets `VoiceService.roomAccess = (g, c, u) => RoomService.hasAccess(g, c, u)`.
  - Modals: `showModal` is the first response, with no defer before it. Modal submits and the code/kick buttons defer ephemeral first.
- `room.js`: `/room create [название: string ≤40] [лимит: integer 2–99]` and `/room join код: string`, guild only. Same service calls and same replies as the buttons.

- [ ] **Step 1: Failing tests** in `test/rooms-interactions.test.js`, with fake interactions as in `test/game-interactions.test.js`:
  - pressing `room:create` calls `showModal` with customId `room:created`;
  - a `room:created` submit with limit `5` → `editReply` carries the code and a link button to the new channel;
  - a `room:entered` submit with the wrong code → reply text contains «Неверный код»;
  - `room:code:<id>` from a non-owner → text contains «хозяин»;
  - `room:kick:<id>` → a select listing the other members; then `room:kicked:<id>` with values `[B]` → B lost access;
  - `/room join` with the code → the same joined reply;
  - `buildRoomsCard()` has flag `IsComponentsV2` and both buttons;
  - `publishCard` a second time in the same channel edits rather than sends;
  - every payload has ≤ 40 components.
- [ ] **Step 2: Run** `node test/rooms-interactions.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the Produces list.
- [ ] **Step 4: Run** the new test and the whole suite. Expected: all pass. Also `node -e "require('./src/commands/room.js').data.toJSON()"` → no throw.
- [ ] **Step 5: Commit** `feat(rooms): card with buttons, code forms, in-room controls, /room`.

### Task 5: Voice integration — earnings, moves, the board

**Files:**
- Modify: `src/modules/economy/index.js` (`earningVoiceMembers`), `src/modules/voice/VoiceService.js` (`moveEach`, `roomAccess` hook), `src/modules/voice/commandText.js` (`room_private` text), `src/web/v2/routes/voice.js` (`describeBoard`/`describeChannel`)
- Test: `test/economy.test.js`, `test/voice.test.js`, `test/voice-routes.test.js` (add cases)

**Interfaces:**
- Consumes: `RoomService.isPrivateRoom(guildId, channelId)`, `RoomService.hasAccess(guildId, channelId, userId)`.
- Produces:
  - `VoiceService.roomAccess`: a `(guildId, channelId, userId) → true|false|null` hook, default `null` = no rooms;
  - move failure code `room_private`;
  - the board channel gains a field `privateRoom: boolean`.

- [ ] **Step 1: Failing tests.**
  - economy: in a private room, a member alone is not in `earningVoiceMembers`; alone + one deafened → not counted; two earning → both counted. The same lone member in an ordinary channel is counted.
  - voice: `move` of [insider, outsider] into a private room → outsider fails with `room_private`, insider moves. Moving someone out of the room to an ordinary channel works.
  - voice-routes: a moderator whose `permissionsFor` lacks ViewChannel on the room still sees it on the board with `privateRoom: true`.
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Economy: group earners per channel and drop a private room's group when it has fewer than 2.
  - `moveEach`: check per member inside the loop, before `setChannel`: `roomAccess?.(guild.id, channelId, userId) === false` → `{code:'room_private'}`.
  - `describeBoard` includes a channel when the viewer can view it **or** `RoomService.isPrivateRoom`.
  - `commandText`: `room_private` → «приватная комната — без кода туда нельзя».
- [ ] **Step 4: Run** the three files and the whole suite. Expected: all pass.
- [ ] **Step 5: Commit** `feat(rooms): no solo earning in private rooms, no pulling outsiders in`.

### Task 6: Panel — API, «Приватные комнаты» block, docs

**Files:**
- Create: `src/web/v2/routes/rooms.js`, `desktop/renderer/RoomsPanel.jsx`
- Modify: `src/web/v2/index.js` (`guildRouter.use('/rooms', require('./routes/rooms'))`), `desktop/renderer/VoiceView.jsx` (render `RoomsPanel` under `SquadsPanel`; 🔒 `Lock` with label «Приватная комната» on `privateRoom` channels), `desktop/renderer/format.js` (audit labels for the 7 `room.*` actions; error label `room_private`), `desktop/renderer/styles.css`, `README.md`
- Test: `test/rooms-routes.test.js` (follow `test/game-roles-routes.test.js`)

**Interfaces:**
- Consumes: `getSettings`, `saveSettings`, `publishCard`, `describeCard`, `listOpen`, `adminClose`.
- Produces routes:
  - `GET /guilds/:id/rooms` → `{settings, categories:[{id,name}], channels:[{id,name}] (text channels for the card), card, rooms}`;
  - `PUT /rooms/settings {enabled, categoryId}`;
  - `PUT /rooms/card {channelId}`;
  - `POST /rooms/:roomId/close`;
  - STATUS: `forbidden` 403, `room_not_found` 404, `category_not_found` 404, `channel_not_found` 404, `bot_cannot_channel` 409.
- `RoomsPanel.jsx`:
  - enabled toggle, category select, card channel select + «Опубликовать/Обновить»;
  - the card state line, as in `GamesTab` ShowcaseBlock;
  - the open rooms list: name, owner, «внутри N · доступ M», created time, and a «Закрыть» button (with confirmation via `Dialog`);
  - it reloads on the panel `revision`.

- [ ] **Step 1: Failing tests:**
  - GET shape;
  - PUT settings by an actor without Manage Channels → 403;
  - PUT settings with an unknown category → 404;
  - POST close → 200 and the room is gone from the next GET.
- [ ] **Step 2: Run** `node test/rooms-routes.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the routes, the panel block and the README section «Приватные комнаты» (what it is, the card, codes, the 5-minute cleanup, the panel settings, the earnings rule).
- [ ] **Step 4: Run** the whole suite → no FAIL. Then `cd desktop && npm run build` → success.
- [ ] **Step 5: Commit** `feat(rooms): panel block — settings, card, open rooms`.
