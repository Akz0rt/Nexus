const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, EmbedBuilder, MessageFlags, ModalBuilder,
    TextDisplayBuilder, TextInputBuilder, TextInputStyle
} = require('discord.js');
const { matchGames } = require('./search');

const BRAND = 0x2ec4ff;
const OPTIONS_PER_SELECT = 25;
const MAX_SELECTS = 5;
const ICON_SIZE = 256;

/** Every component of a payload, nested ones included (Discord allows 40 per message) */
function countComponents(payload) {
    const walk = node => {
        const json = typeof node?.toJSON === 'function' ? node.toJSON() : node;
        if (!json || typeof json !== 'object') return 0;
        return (json.type ? 1 : 0)
            + (json.components || []).reduce((sum, child) => sum + walk(child), 0)
            + (json.accessory ? walk(json.accessory) : 0);
    };
    return (payload.components || []).reduce((sum, c) => sum + walk(c), 0);
}

/** plural(2, ['игра', 'игры', 'игр']) → «игры» */
function plural(n, [one, few, many]) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    return mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? few : many;
}

/** 1 игра · 2 игры · 5 игр */
function gamesCount(n) {
    return `${n} ${plural(n, ['игра', 'игры', 'игр'])}`;
}

function iconOf(guild, game) {
    return guild.roles.cache.get(game.roleId)?.iconURL?.({ size: ICON_SIZE }) || null;
}

/** '🎯 Valorant' — plain text for selects and autocomplete */
function gameLabel(game) {
    return game.emoji ? `${game.emoji} ${game.name}` : game.name;
}

/** Games split the way the picker shows them: 25 per select, at most 5 selects */
function chunkGames(games) {
    const chunks = [];
    for (let i = 0; i < games.length && chunks.length < MAX_SELECTS; i += OPTIONS_PER_SELECT) {
        chunks.push(games.slice(i, i + OPTIONS_PER_SELECT));
    }
    return chunks;
}

const POPULAR_SHOWN = 5;
const CALLS_SHOWN = 5;

/** /play as a clickable command when the bot knows its id, else as code */
function playMention(guild) {
    const command = guild.commands?.cache?.find?.(c => c.name === 'play');
    return command ? `</play:${command.id}>` : '`/play`';
}

/**
 * The showcase: what this is and how to use it, the most popular games, the calls open
 * right now (calls: open call docs) and one button. Every game is in the picker, not here.
 */
function buildShowcaseMessage(games, guild, { calls = [] } = {}) {
    const play = playMention(guild);
    const members = game => guild.roles.cache.get(game.roleId)?.members?.size ?? 0;
    const popular = games
        .map((game, index) => ({ game, index, count: members(game) }))
        .sort((a, b) => b.count - a.count || a.index - b.index)
        .map(entry => entry.game.name);
    const rest = popular.length - POPULAR_SHOWN;
    const popularLine = `**Популярные:** ${popular.slice(0, POPULAR_SHOWN).join(' · ')}${rest > 0 ? ` и ещё ${rest}` : ''}`;

    const open = calls.slice().sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    let callsText;
    if (open.length === 0) {
        callsText = `Сейчас никто не собирается — позовите первым через ${play}`;
    } else {
        const lines = open.slice(0, CALLS_SHOWN).map(call => {
            const n = (call.responders || []).length;
            const url = `https://discord.com/channels/${guild.id}/${call.channelId}/${call.messageId}`;
            return `[${call.gameName}](${url}) · ${n ? `${n} в деле` : 'только позвали'}`;
        });
        const more = open.length - CALLS_SHOWN;
        if (more > 0) lines.push(`-# и ещё ${more} ${plural(more, ['сбор', 'сбора', 'сборов'])}`);
        callsText = `**Сейчас собираются:**\n${lines.join('\n')}`;
    }

    const container = new ContainerBuilder()
        .setAccentColor(BRAND)
        .addTextDisplayComponents(t => t.setContent([
            '## 🎮 Игровые роли',
            'Возьмите роли своих игр — и вас позовут, когда кто-то соберёт компанию. Роль можно снять в любой момент.',
            '',
            '**Как это работает**',
            '**1.** «Выбрать игры» → отметьте, во что играете',
            `**2.** Хотите поиграть → ${play} и название игры`,
            '**3.** Всех с ролью этой игры позовут, а на карточке видно, кто в деле'
        ].join('\n')))
        .addSeparatorComponents(sep => sep)
        .addTextDisplayComponents(t => t.setContent(`${callsText}\n${popularLine}\n`))
        .addSeparatorComponents(sep => sep)
        .addActionRowComponents(row => row.setComponents(
            new ButtonBuilder().setCustomId('game:pick').setLabel('Выбрать игры').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId('game:suggest').setLabel('Предложить игру').setStyle(ButtonStyle.Secondary)
        ))
        .addTextDisplayComponents(t => t.setContent(`-# ${gamesCount(games.length)} · поиск по названию внутри · нет вашей игры — предложите`));
    return { components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

const PICKER_PAGE_SIZE = 12; // 4 rows of 3; Discord allows 40 components per message

const MAX_QUERY = 40; // the query rides on button ids (100 chars max)

/** A query safe to show and to carry in a button id: no markdown, no colons */
function cleanQuery(value) {
    return String(value ?? '').replace(/[:*_`~|\\>#<@\[\]()]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY).trim();
}

const PICKER_COLUMNS = 3;

/**
 * The picker (ephemeral): a grid of game buttons, 3 in a row, 12 a page — the role icon
 * (as an emoji, emojiOf(game) → { id, name } | { name } | null) and the name; green with
 * ✓ for the member's games. A click gives or takes that role. «🔍 Найти» narrows the
 * list (query). page is clamped to the existing pages.
 */
function buildPickerPage(games, member, page = 0, { query = '', emojiOf = () => null } = {}) {
    const q = cleanQuery(query);
    const shown = q ? matchGames(games, q) : games;
    const tail = q ? `:${q}` : '';
    const pages = Math.max(1, Math.ceil(shown.length / PICKER_PAGE_SIZE));
    const current = Math.min(Math.max(0, Number(page) || 0), pages - 1);
    const mine = games.filter(game => member.roles.cache.has(game.roleId)).length;
    const hint = q
        ? `-# Поиск: «${q}» · найдено ${shown.length}`
        : `-# Нажмите на игру — роль выдаётся или снимается сразу · ваших игр: ${mine}`;
    const container = new ContainerBuilder()
        .setAccentColor(BRAND)
        .addTextDisplayComponents(t => t.setContent(`### Выбор игр\n${hint}`));
    if (shown.length === 0) {
        container.addTextDisplayComponents(t => t.setContent('Ничего не нашлось. Попробуйте часть названия или первые буквы — например, «cs». Игры нет на сервере — предложите её.'));
    }
    const onPage = shown.slice(current * PICKER_PAGE_SIZE, (current + 1) * PICKER_PAGE_SIZE);
    for (let i = 0; i < onPage.length; i += PICKER_COLUMNS) {
        container.addActionRowComponents(row => row.setComponents(onPage.slice(i, i + PICKER_COLUMNS).map(game => {
            const held = member.roles.cache.has(game.roleId);
            const button = new ButtonBuilder()
                .setCustomId(`game:toggle:${game.id}:${current}${tail}`)
                .setLabel(`${held ? '✓ ' : ''}${game.name}`.slice(0, 80))
                .setStyle(held ? ButtonStyle.Success : ButtonStyle.Secondary);
            const emoji = emojiOf(game);
            if (emoji) button.setEmoji(emoji);
            return button;
        })));
    }
    const buttons = [];
    if (pages > 1) {
        buttons.push(
            new ButtonBuilder().setCustomId(`game:page:${Math.max(0, current - 1)}:b${tail}`).setLabel('← Назад').setStyle(ButtonStyle.Secondary).setDisabled(current === 0),
            new ButtonBuilder().setCustomId('game:page:info').setLabel(`${current + 1} / ${pages}`).setStyle(ButtonStyle.Secondary).setDisabled(true),
            new ButtonBuilder().setCustomId(`game:page:${Math.min(pages - 1, current + 1)}:n${tail}`).setLabel('Далее →').setStyle(ButtonStyle.Secondary).setDisabled(current === pages - 1)
        );
    }
    buttons.push(new ButtonBuilder().setCustomId('game:search').setLabel('🔍 Найти').setStyle(ButtonStyle.Primary));
    if (q) buttons.push(new ButtonBuilder().setCustomId('game:page:0:r').setLabel('Сбросить').setStyle(ButtonStyle.Secondary));
    if (q && shown.length === 0) buttons.push(new ButtonBuilder().setCustomId('game:suggest').setLabel('Предложить игру').setStyle(ButtonStyle.Success));
    const components = [container, new ActionRowBuilder().addComponents(...buttons)];
    return { payload: { components, flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } }, page: current, pages };
}

/** «Предложить игру»: the name and why */
function buildSuggestModal() {
    return new ModalBuilder()
        .setCustomId('game:suggested')
        .setTitle('Предложить игру')
        .addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder()
                .setCustomId('name').setLabel('Название игры').setPlaceholder('Например: Deadlock')
                .setStyle(TextInputStyle.Short).setMaxLength(50).setRequired(true)),
            new ActionRowBuilder().addComponents(new TextInputBuilder()
                .setCustomId('comment').setLabel('Комментарий (необязательно)').setPlaceholder('Например: играем вчетвером по вечерам')
                .setStyle(TextInputStyle.Paragraph).setMaxLength(150).setRequired(false))
        );
}

/** The «🔍 Найти» form */
function buildSearchModal() {
    return new ModalBuilder()
        .setCustomId('game:find')
        .setTitle('Найти игру')
        .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder()
            .setCustomId('q')
            .setLabel('Название, часть или первые буквы')
            .setPlaceholder('Например: valorant, кс, cs2')
            .setStyle(TextInputStyle.Short)
            .setMaxLength(MAX_QUERY)
            .setRequired(true)));
}

const SHOWN_RESPONDERS = 30;

function stamp(iso, style) {
    return `<t:${Math.floor(Date.parse(iso) / 1000)}:${style}>`;
}

/** A /play card sent before look v2 (embed format); kept so open old cards still edit cleanly */
/**
 * Legacy /play card. The ping is in the content, next to the game name (the role itself has no
 * name), so the chat line and the push notification say which game. Only the first send
 * pings; edits never do.
 */
function buildLegacyCallMessage(call, guild, { ping = false } = {}) {
    const role = guild.roles.cache.get(call.roleId);
    const emoji = call.gameEmoji ? `${call.gameEmoji} ` : '';
    const open = call.status === 'open';
    const lines = [`<@${call.callerId}> собирает игру`];
    if (call.comment) lines.push(`> ${call.comment.replace(/\n/g, ' ')}`);
    if (open) lines.push('', `Сбор закроется ${stamp(call.closesAt, 'R')}`);

    const responders = call.responders || [];
    const shown = responders.slice(0, SHOWN_RESPONDERS).map(id => `<@${id}>`).join(', ');
    const embed = new EmbedBuilder()
        .setColor(role?.color || BRAND)
        .setTitle(call.gameName)
        .setDescription(lines.join('\n'));
    if (call.voiceChannelId) embed.addFields({ name: 'Голос', value: `<#${call.voiceChannelId}>` });
    embed.addFields({
        name: `Откликнулись · ${responders.length}`,
        value: responders.length ? shown + (responders.length > SHOWN_RESPONDERS ? ` и ещё ${responders.length - SHOWN_RESPONDERS}` : '') : 'пока никого'
    });
    const icon = role?.iconURL?.();
    if (icon) embed.setThumbnail(icon);
    if (!open) embed.setFooter({ text: 'Сбор закрыт' });

    const buttons = [new ButtonBuilder().setCustomId(`game:join:${call.id}`).setLabel('Я в деле').setStyle(ButtonStyle.Success)];
    if (call.voiceChannelId) {
        buttons.push(new ButtonBuilder()
            .setLabel('Зайти в голос')
            .setEmoji('🔊')
            .setStyle(ButtonStyle.Link)
            .setURL(`https://discord.com/channels/${guild.id}/${call.voiceChannelId}`));
    }
    buttons.push(new ButtonBuilder().setCustomId(`game:close:${call.id}`).setLabel('Закрыть').setStyle(ButtonStyle.Secondary));

    return {
        content: `<@&${call.roleId}> ${emoji}**${call.gameName}** — зовёт <@${call.callerId}>`,
        embeds: [embed],
        components: open ? [new ActionRowBuilder().addComponents(buttons)] : [],
        allowedMentions: ping ? { roles: [call.roleId] } : { parse: [] }
    };
}

function callButtons(call, guild) {
    const buttons = [new ButtonBuilder().setCustomId(`game:join:${call.id}`).setLabel('Я в деле').setStyle(ButtonStyle.Success)];
    if (call.voiceChannelId) {
        buttons.push(new ButtonBuilder()
            .setLabel('Зайти в голос')
            .setEmoji('🔊')
            .setStyle(ButtonStyle.Link)
            .setURL(`https://discord.com/channels/${guild.id}/${call.voiceChannelId}`));
    }
    buttons.push(new ButtonBuilder().setCustomId(`game:close:${call.id}`).setLabel('Закрыть').setStyle(ButtonStyle.Secondary));
    return buttons;
}

/**
 * A /play card (look v2). The ping line comes first, outside the frame, with the game name
 * (the role itself has no name), so the chat and the push notification say which game.
 * Only the first send pings; edits never do.
 */
function buildCallMessage(call, guild, { ping = false } = {}) {
    const role = guild.roles.cache.get(call.roleId);
    const emoji = call.gameEmoji ? `${call.gameEmoji} ` : '';
    const open = call.status === 'open';
    const lines = [`## ${emoji}${call.gameName}`, `<@${call.callerId}> собирает игру`];
    if (call.comment) lines.push(`*«${call.comment.replace(/\n/g, ' ').replace(/\*/g, '')}»*`);
    const meta = [];
    if (call.voiceChannelId) meta.push(`🔊 <#${call.voiceChannelId}>`);
    meta.push(open ? `закроется ${stamp(call.closesAt, 'R')}` : 'Сбор закрыт');
    lines.push(`-# ${meta.join(' · ')}`);

    const responders = call.responders || [];
    const shown = responders.slice(0, SHOWN_RESPONDERS).map(id => `<@${id}>`).join(', ');
    const more = responders.length > SHOWN_RESPONDERS ? ` и ещё ${responders.length - SHOWN_RESPONDERS}` : '';
    const who = responders.length ? `**В деле · ${responders.length}** ${shown}${more}` : '**В деле · 0** — пока никого';

    const icon = iconOf(guild, call);
    const container = new ContainerBuilder().setAccentColor(role?.color || BRAND);
    if (icon) {
        container.addSectionComponents(section => section
            .addTextDisplayComponents(t => t.setContent(lines.join('\n')))
            .setThumbnailAccessory(thumb => thumb.setURL(icon).setDescription(call.gameName.slice(0, 256))));
    } else {
        container.addTextDisplayComponents(t => t.setContent(lines.join('\n')));
    }
    container
        .addSeparatorComponents(sep => sep)
        .addTextDisplayComponents(t => t.setContent(who));
    if (open) container.addActionRowComponents(row => row.setComponents(callButtons(call, guild)));

    return {
        components: [
            new TextDisplayBuilder().setContent(`<@&${call.roleId}> ${emoji}**${call.gameName}** — зовёт <@${call.callerId}>`),
            container
        ],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: ping ? { roles: [call.roleId] } : { parse: [] }
    };
}

module.exports = { BRAND, ICON_SIZE, PICKER_PAGE_SIZE, buildPickerPage, buildSearchModal, buildSuggestModal, cleanQuery, countComponents, gamesCount, plural, iconOf, gameLabel, chunkGames, buildShowcaseMessage, buildCallMessage, buildLegacyCallMessage, stamp };
