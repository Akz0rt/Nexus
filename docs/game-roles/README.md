# Game roles — self-service picker and `/play` call cards

Decided with the owner on 2026-12-21.

## Why

The server has one role per game. These roles deliberately have **no visible name** — only
a role icon with the game's logo. That looks right in the member list, but:

- when such a role is pinged, the chat shows just an icon, so nobody can tell which game it is;
- handing the roles out is awkward: the existing role menus label buttons with the role name,
  so for these roles the buttons would be blank.

The owner wants getting these roles and pinging them to be **pretty, clear and convenient**,
right inside Discord.

## Goals

- The bot keeps its own description of each game role: game name, emoji, short description.
  The role itself stays nameless in Discord.
- A member picks their games in a few clicks from a "showcase" message, seeing game names,
  emoji and which games they already have.
- `/play` calls a game: the role is pinged and a card under the ping says which game it is,
  who is calling, what for, where (voice channel), and who answered.
- Administrators manage the list of games in the desktop panel.

## Non-goals

- Renaming or restyling the Discord roles themselves (they stay nameless with an icon).
- Party slots / "need N players" / auto-close when full.
- Scheduling a game for later — that is what Events (`src/modules/events`) are for.
- DMs to people who answered, stats on calls, voice-channel creation.
- Changing the existing interest role menus (`src/modules/rolemenus`) — they stay as they are.

## Anti-goals (a failure even if it "works")

- `/play` turning into spam: the same game pinged every few minutes.
- A ping that still reads as just an icon with no game name — in the chat **and** in the
  push notification preview.
- Members being able to give themselves anything other than the configured game roles
  (dangerous-permission roles must stay impossible, as in role menus).
- Data of one server visible on or affecting another (see multi-server isolation: every
  document carries `guildId` and is queried by it).

## Approaches considered

- **A. New "Games" module (chosen by the owner).** A game catalog stored by the bot, a
  showcase message for picking games, `/play` cards; a new "Игры" tab in the panel.
  Everything about games lives in one place and we control the look. Cost: a new panel tab,
  so a desktop release.
- B. Extend the existing role menus with per-role name/emoji and feed `/play` from them.
  Less code, but mixes "interest" menus with game roles; 25-button cap; buttons can't show
  what a member already has.
- C. Discord's built-in "Channels & Roles" (Onboarding questions) for picking, the bot only
  does `/play`. No code for picking, but needs a Community server, the look is Discord's, and
  game names would be maintained in two places.

## Design

### Game catalog (storage)

Cosmos container `game_roles`, partition key `/guildId`. One document per game:

| field | meaning |
|---|---|
| `id` | uuid |
| `guildId` | server |
| `roleId` | the nameless game role |
| `name` | game name, required, ≤ 50 chars ("Valorant") |
| `emoji` | optional: unicode emoji or a server custom emoji (`<:name:id>`) |
| `description` | optional, ≤ 150 chars ("Ранкед и анрейтед, 5×5") |
| `order` | sort position in showcase / autocomplete |
| `cooldownMinutes` | per-game `/play` cooldown, default **20** |
| `createdBy`, `createdAt`, `updatedAt` | audit |

One role can belong to only one game. Validation reuses `roleProblem` from
`src/services/RoleService.js` and the `isDangerous` rule from `RoleMenuService` (export it
or move it to `RoleService`).

The card's picture and colour come from the role itself: thumbnail = `role.iconURL()`,
embed colour = role colour (fallback brand cyan `#2EC4FF`). No image upload in the panel.

Per-guild settings (same container, a `kind: 'settings'` document, or the existing per-guild
settings store — builder's call): showcase `channelId`, `messageId`.

### Showcase (picking games)

One showcase message per server, published from the panel into a chosen channel.

```
┃ 🎮 Игровые роли
┃ Отметьте игры, в которые играете — вас будут звать через /play.
┃
┃ 🎯 Valorant — ранкед и анрейтед
┃ 🔫 CS2
┃ 🛡 Dota 2 — турбо по вечерам
┃ ⛏ Minecraft
[ Выбрать игры ]
```

- The embed lists every game: emoji, **name**, description.
- The button `Выбрать игры` answers **ephemerally** with a multi-select (string select)
  whose options are the games, with the member's current games **pre-selected**. Submitting
  gives the selected roles and takes away the unselected *game* roles (never any other role).
  Reply: "Добавлены: …  Сняты: …".
- A select holds 25 options; with more games, use several selects (up to 5 rows → 125).
- When the catalog changes in the panel, the bot edits the showcase message in place;
  if the message is gone, the panel shows that and offers to publish again.

### `/play` (calling a game)

`/play игра:<autocomplete> [комментарий] [голос]`

- `игра` — autocomplete from the catalog by name (emoji + name shown).
- `комментарий` — optional, ≤ 200 chars.
- `голос` — optional voice channel; default = the caller's current voice channel, if any.
- Who may call: **any member who has that game's role**. Others get an ephemeral refusal
  ("Сначала возьмите роль этой игры: …" with a link to the showcase).
- Cooldown: per game per server, `cooldownMinutes` (default 20). On cooldown the caller gets
  an ephemeral "Valorant звали <t:…:R>, снова можно <t:…:R>" with a link to the live card.
  Members with Manage Roles bypass the cooldown.
- Posted in the channel where `/play` was used. The bot checks it can send there.

The message:

```
@<icon> 🎯 **Valorant** — зовёт @Вася            ← content: real ping + game name
┃ 🎯 Valorant                         [role icon]
┃ @Вася собирает игру
┃ «Нужно двое в ранкед»
┃ Голос: 🔊 Игровая-2
┃ Откликнулись · 2: @Петя, @Коля
[ Я в деле ]  [ 🔊 Зайти в голос ↗ ]  [ Закрыть ]
```

- `Зайти в голос` (added by the owner 2026-12-21) — a **link button** to
  `https://discord.com/channels/<guildId>/<voiceChannelId>`, shown only when the call has a
  voice channel. Discord does not let a bot pull a member into voice who is not connected,
  so the link is the way: clicking it opens/joins that channel in the client. It stays while
  the card is open and goes away with the other buttons when the card closes.

- **The ping is in the message content** (embeds never ping), and the content includes the
  game name in plain text, so the push notification and the chat line both say which game.
  `allowedMentions: { roles: [roleId], users: [] }` — only the game role is pinged.
- `Я в деле` toggles the clicker in the "Откликнулись" list (card is edited); ephemeral
  confirmation. Anyone may answer, with or without the role.
- `Закрыть` — caller or a member with Manage Messages; removes the buttons and marks the card
  "Сбор закрыт".
- Cards close by themselves **2 hours** after posting (buttons removed). Call state is kept
  in Cosmos (`game_calls`, `/guildId`, TTL a few days) so buttons survive a bot restart; the
  cooldown is computed from the last call of that game in that container.
- **Pinging a role that is not "mentionable" needs the bot to have *Mention @everyone,
  @here and All Roles*.** The panel must warn per game when the role is not mentionable and
  the bot lacks that permission (otherwise the ping silently does nothing).

### Panel: Роли → new tab «Игры»

Next to «Меню ролей» in `desktop/renderer/RolesView.jsx`, same look (brand style from
`admin-panel-stages`: dark, cyan/orange, hard outlines).

- List of games: role icon, emoji + name, description, cooldown, member count, warnings
  (role deleted / bot can't give it / ping won't work).
- Add / edit dialog: pick a role (role icon shown, since names are empty — the picker must
  show icon + id/position, not a blank name), name, emoji, description, cooldown.
- Reorder (up/down is enough).
- Showcase block: channel picker, Publish / Update, status ("опубликована в #…" / "сообщение
  удалено").
- Who: panel users with Manage Roles (as role menus).

API: `/api/v2/guilds/:guildId/roles/games` (GET list, POST, PUT `/:id`, DELETE `/:id`,
PUT order) and `/roles/games/showcase` (PUT publish/update) in `src/web/v2/routes/roles.js`
or a new `games.js` route file — builder's call. Every change writes to the audit log
(`game.created|updated|deleted`, `game.showcase_published`), like role menus.

### Discord side wiring

- New module `src/modules/games/` (`GameService.js`, `card.js`, `index.js`) with
  `interactionPrefix: 'game'` — custom ids like `game:pick`, `game:select:<n>`,
  `game:join:<callId>`, `game:close:<callId>`.
- New command `src/commands/play.js` with `autocomplete`, registered automatically on start
  like the others.
- README (member-facing) gets a short section on picking games and `/play`.

## Decided by the owner

- Approach A.
- Game roles stay nameless; the game is named by the bot (card, ping text, showcase).

## My calls (owner can override)

- Who may `/play`: anyone holding that game's role; cooldown 20 min per game, adjustable per
  game; Manage Roles bypasses.
- Picking via ephemeral pre-filled select behind one button (not a public select, which
  can't show what a member already has).
- No «Не смогу» button — only «Я в деле» and «Закрыть».
- Card picture/colour taken from the role icon/colour; no uploads.
- Card closes after 2 hours.
- `/play` posts in the current channel (no dedicated LFG channel setting).
- Deleting a game in the panel removes only the catalog entry; the Discord role and its
  members stay.
- Closing a card early does not reset the cooldown (it runs from when the call was posted).
- Manage Roles skips only the cooldown, not the "must hold the game role" rule.
- With more than 25 games (several selects), each select changes only its own games.

## Left to the builder

- Exact Russian wording of replies and embeds.
- Where per-guild showcase settings live.
- Route file layout; how `isDangerous` is shared.
- Tests in `test/` for validation, pick/unpick diff and cooldown logic.
