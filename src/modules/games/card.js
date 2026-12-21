const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, EmbedBuilder, MediaGalleryBuilder, MessageFlags,
    SeparatorBuilder, TextDisplayBuilder
} = require('discord.js');

const BRAND = 0x2ec4ff;
const OPTIONS_PER_SELECT = 25;
const MAX_SELECTS = 5;
const GALLERY_SIZE = 9; // Discord lays 9 (and 6, 3) out as even grids; 10 becomes one big tile + 9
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

/** 1 игра · 2 игры · 5 игр */
function gamesCount(n) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    const word = mod10 === 1 && mod100 !== 11 ? 'игра' : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? 'игры' : 'игр';
    return `${n} ${word}`;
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

/** The showcase: only the game role icons, in galleries of 9, and one button */
function buildShowcaseMessage(games, guild) {
    const withIcon = games.map(game => ({ game, icon: iconOf(guild, game) })).filter(g => g.icon);
    const without = games.filter(game => !iconOf(guild, game));
    const container = new ContainerBuilder()
        .setAccentColor(BRAND)
        .addTextDisplayComponents(t => t.setContent('## Игровые роли\n-# Отметьте свои игры — вас будут звать через `/play`'));
    for (let i = 0; i < withIcon.length; i += GALLERY_SIZE) {
        container.addMediaGalleryComponents(gallery => gallery.addItems(...withIcon.slice(i, i + GALLERY_SIZE)
            .map(({ game, icon }) => item => item.setURL(icon).setDescription(game.name.slice(0, 256)))));
    }
    if (without.length) container.addTextDisplayComponents(t => t.setContent(without.map(g => `**${g.name}**`).join(' · ')));
    container
        .addSeparatorComponents(sep => sep)
        .addTextDisplayComponents(t => t.setContent(`-# ${gamesCount(games.length)} · роль выдаётся сразу`))
        .addActionRowComponents(row => row.setComponents(
            new ButtonBuilder().setCustomId('game:pick').setLabel('Выбрать игры').setStyle(ButtonStyle.Primary)
        ));
    return { components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

const PICKER_PAGE_SIZE = 6; // a game is ~5 components, Discord allows 40 per message

/**
 * The picker (ephemeral): a card per game — name, description, role icon — with a
 * «Взять» / «✓ Есть» toggle; 6 games a page. page is clamped to the existing pages.
 */
function buildPickerPage(games, member, page = 0) {
    const pages = Math.max(1, Math.ceil(games.length / PICKER_PAGE_SIZE));
    const current = Math.min(Math.max(0, Number(page) || 0), pages - 1);
    const container = new ContainerBuilder()
        .setAccentColor(BRAND)
        .addTextDisplayComponents(t => t.setContent('### Выбор игр\n-# «Взять» — роль выдаётся сразу, «✓ Есть» — снять'));
    for (const game of games.slice(current * PICKER_PAGE_SIZE, (current + 1) * PICKER_PAGE_SIZE)) {
        const text = `**${game.name}**${game.description ? `\n${game.description}` : ''}`;
        const icon = iconOf(member.guild, game);
        if (icon) {
            container.addSectionComponents(section => section
                .addTextDisplayComponents(t => t.setContent(text))
                .setThumbnailAccessory(thumb => thumb.setURL(icon).setDescription(game.name.slice(0, 256))));
        } else {
            container.addTextDisplayComponents(t => t.setContent(text));
        }
        const held = member.roles.cache.has(game.roleId);
        container.addActionRowComponents(row => row.setComponents(new ButtonBuilder()
            .setCustomId(`game:toggle:${game.id}:${current}`)
            .setLabel(held ? '✓ Есть' : 'Взять')
            .setStyle(held ? ButtonStyle.Success : ButtonStyle.Secondary)));
    }
    const components = [container];
    if (pages > 1) {
        components.push(new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`game:page:${Math.max(0, current - 1)}:b`).setLabel('← Назад').setStyle(ButtonStyle.Secondary).setDisabled(current === 0),
            new ButtonBuilder().setCustomId('game:page:info').setLabel(`${current + 1} / ${pages}`).setStyle(ButtonStyle.Secondary).setDisabled(true),
            new ButtonBuilder().setCustomId(`game:page:${Math.min(pages - 1, current + 1)}:n`).setLabel('Далее →').setStyle(ButtonStyle.Secondary).setDisabled(current === pages - 1)
        ));
    }
    return { payload: { components, flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } }, page: current, pages };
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

module.exports = { BRAND, ICON_SIZE, PICKER_PAGE_SIZE, buildPickerPage, countComponents, gamesCount, iconOf, gameLabel, chunkGames, buildShowcaseMessage, buildCallMessage, buildLegacyCallMessage, stamp };
