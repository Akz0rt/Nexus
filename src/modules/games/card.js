const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, StringSelectMenuBuilder, StringSelectMenuOptionBuilder
} = require('discord.js');

const BRAND = 0x2ec4ff;
const OPTIONS_PER_SELECT = 25;
const MAX_SELECTS = 5;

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

/** The showcase: every usable game with its emoji, name and description; one button */
function buildShowcaseMessage(games) {
    const lines = games.map(game => {
        const head = `${game.emoji ? `${game.emoji} ` : ''}**${game.name}**`;
        return game.description ? `${head} — ${game.description}` : head;
    });
    const embed = new EmbedBuilder()
        .setColor(BRAND)
        .setTitle('Игровые роли')
        .setDescription(`Отметьте игры, в которые играете — вас будут звать через \`/play\`.\n\n${lines.join('\n')}`.slice(0, 4096));
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('game:pick').setLabel('Выбрать игры').setStyle(ButtonStyle.Primary)
    );
    return { embeds: [embed], components: [row], allowedMentions: { parse: [] } };
}

/** Ephemeral picker: one multi-select per 25 games, the member's games pre-selected */
function buildPickerReply(games, member) {
    const components = chunkGames(games).map((chunk, index) => new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
            .setCustomId(`game:select:${index}`)
            .setPlaceholder('Выберите игры')
            .setMinValues(0)
            .setMaxValues(chunk.length)
            .addOptions(chunk.map(game => {
                const option = new StringSelectMenuOptionBuilder()
                    .setLabel(game.name.slice(0, 100))
                    .setValue(game.id)
                    .setDefault(member.roles.cache.has(game.roleId));
                if (game.description) option.setDescription(game.description.slice(0, 100));
                if (game.emoji) option.setEmoji(game.emoji);
                return option;
            }))
    ));
    return {
        content: 'Отметьте свои игры. Галочки уже стоят у тех, что у вас есть.',
        components,
        allowedMentions: { parse: [] }
    };
}

const SHOWN_RESPONDERS = 30;

function stamp(iso, style) {
    return `<t:${Math.floor(Date.parse(iso) / 1000)}:${style}>`;
}

/**
 * A /play card. The ping is in the content, next to the game name (the role itself has no
 * name), so the chat line and the push notification say which game. Only the first send
 * pings; edits never do.
 */
function buildCallMessage(call, guild, { ping = false } = {}) {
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

module.exports = { BRAND, gameLabel, chunkGames, buildShowcaseMessage, buildPickerReply, buildCallMessage, stamp };
