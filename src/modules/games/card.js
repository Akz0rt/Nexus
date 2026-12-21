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

module.exports = { BRAND, gameLabel, chunkGames, buildShowcaseMessage, buildPickerReply };
