const { ChannelType, InteractionContextType, MessageFlags, SlashCommandBuilder } = require('discord.js');
const GameService = require('../modules/games/GameService');
const GameCallService = require('../modules/games/GameCallService');
const { gameLabel, stamp } = require('../modules/games/card');

const REFUSALS = {
    role_gone: 'Роли этой игры больше нет — напишите модераторам.',
    ping_blocked: 'Бот не может упомянуть эту роль — напишите модераторам.',
    bot_cannot_channel: 'Бот не может писать в этот канал.',
    thread_not_supported: 'В ветках звать нельзя — используйте /play в обычном канале.',
    member_cannot_channel: 'Звать можно только в канале, где вы сами можете писать.'
};

async function usableGames(guild) {
    return GameService.usableGames(guild, await GameService.list(guild.id));
}

/** The option value is a game id from the suggestions; a typed name works too */
function findGame(games, value) {
    const needle = String(value || '').trim();
    return games.find(game => game.id === needle)
        || games.find(game => game.name.toLowerCase() === needle.toLowerCase())
        || null;
}

async function showcaseUrl(guild) {
    const showcase = await GameService.getShowcase(guild.id);
    return showcase?.messageId ? `https://discord.com/channels/${guild.id}/${showcase.channelId}/${showcase.messageId}` : null;
}

async function refusal(guild, game, result) {
    if (result.code === 'no_role') {
        const url = await showcaseUrl(guild);
        return url ? `Сначала возьмите роль этой игры — ${url}` : 'Сначала возьмите роль этой игры.';
    }
    if (result.code === 'cooldown') {
        const last = result.lastCall;
        const link = last?.messageId ? ` — [к карточке](https://discord.com/channels/${guild.id}/${last.channelId}/${last.messageId})` : '';
        return `${game.name} звали ${stamp(last.createdAt, 'R')}. Снова можно ${stamp(result.availableAt, 'R')}${link}.`;
    }
    return REFUSALS[result.code] || 'Не получилось.';
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('play')
        .setDescription('Позвать играть: пинг роли игры с карточкой')
        .setContexts(InteractionContextType.Guild)
        .addStringOption(option => option.setName('игра').setDescription('Во что зовёте').setRequired(true).setAutocomplete(true))
        .addStringOption(option => option.setName('комментарий').setDescription('Например: нужно двое в ранкед').setMaxLength(200))
        .addChannelOption(option => option.setName('голос').setDescription('Голосовой канал (по умолчанию — ваш)')
            .addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice)),

    async autocomplete(interaction) {
        const needle = String(interaction.options.getFocused() || '').trim().toLowerCase();
        const games = await usableGames(interaction.guild);
        await interaction.respond(games
            .filter(game => !needle || game.name.toLowerCase().includes(needle))
            .slice(0, 25)
            .map(game => ({ name: gameLabel(game).slice(0, 100), value: game.id })));
    },

    async execute(interaction) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const guild = interaction.guild;
        const reply = content => interaction.editReply({ content, allowedMentions: { parse: [] } });
        const game = findGame(await usableGames(guild), interaction.options.getString('игра'));
        if (!game) return reply('Такой игры нет — выберите из подсказок.');

        const member = interaction.member?.roles?.cache ? interaction.member : await guild.members.fetch(interaction.user.id);
        const voiceChannelId = interaction.options.getChannel('голос')?.id || member.voice?.channelId || null;
        const result = await GameCallService.start(guild, interaction.channel, member, game, {
            comment: interaction.options.getString('комментарий') || '',
            voiceChannelId
        });
        if (!result.ok) return reply(await refusal(guild, game, result));
        await reply(`Позвал(а)! Карточка: ${result.messageUrl}`);
    }
};
