const { InteractionContextType, MessageFlags, SlashCommandBuilder } = require('discord.js');
const rooms = require('../modules/rooms');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('room')
        .setDescription('Приватная голосовая комната: видят только те, у кого есть код')
        .setContexts(InteractionContextType.Guild)
        .addSubcommand(sub => sub
            .setName('create')
            .setDescription('Создать приватную комнату и получить код')
            .addStringOption(option => option.setName('название').setDescription('Например: Пятничный рейд').setMaxLength(40))
            .addIntegerOption(option => option.setName('лимит').setDescription('Сколько мест').setMinValue(2).setMaxValue(99)))
        .addSubcommand(sub => sub
            .setName('join')
            .setDescription('Войти в приватную комнату по коду')
            .addStringOption(option => option.setName('код').setDescription('Код от хозяина комнаты').setRequired(true).setMaxLength(12))),

    async execute(interaction) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (interaction.options.getSubcommand() === 'join') {
            return rooms.joinFor(interaction, interaction.options.getString('код'));
        }
        const limit = interaction.options.getInteger('лимит');
        return rooms.createFor(interaction, {
            name: interaction.options.getString('название') || '',
            limit: limit === null || limit === undefined ? '' : String(limit)
        });
    }
};
