const cron = require('node-cron');
const { Events, MessageFlags } = require('discord.js');
const RoomService = require('./RoomService');
const VoiceService = require('../voice/VoiceService');
const {
    buildCreateModal, buildEnterModal, buildCreatedReply, buildJoinedReply, buildKickPicker, buildErrorReply, reply
} = require('./card');

async function memberOf(interaction) {
    return interaction.member?.voice
        ? interaction.member
        : interaction.guild.members.fetch(interaction.user.id);
}

/** Create a room for whoever asked (the form or /room create); the answer is already deferred */
async function createFor(interaction, { name, limit }) {
    const member = await memberOf(interaction);
    const result = await RoomService.create(interaction.guild, member, { name, limit });
    return interaction.editReply(result.ok ? buildCreatedReply(interaction.guild, result.room) : buildErrorReply(interaction.guild, result));
}

/** Let someone in by a code (the form or /room join); the answer is already deferred */
async function joinFor(interaction, code) {
    const member = await memberOf(interaction);
    const result = await RoomService.join(interaction.guild, member, code);
    return interaction.editReply(result.ok ? buildJoinedReply(interaction.guild, result.room, result.already) : buildErrorReply(interaction.guild, result));
}

async function changeCode(interaction, roomId) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await RoomService.changeCode(interaction.guild, roomId, await memberOf(interaction));
    return interaction.editReply(result.ok
        ? reply(`Новый код: **${result.room.code}** — старый больше не работает.`)
        : buildErrorReply(interaction.guild, result));
}

async function openKickPicker(interaction, roomId) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const room = RoomService.roomsOf(interaction.guild.id).get(roomId);
    if (!room) return interaction.editReply(buildErrorReply(interaction.guild, { code: 'room_not_found' }));
    if (room.ownerId !== interaction.user.id) return interaction.editReply(buildErrorReply(interaction.guild, { code: 'not_owner' }));
    return interaction.editReply(buildKickPicker(interaction.guild, room));
}

async function kick(interaction, roomId) {
    await interaction.deferUpdate();
    const targetId = interaction.values?.[0];
    const result = await RoomService.kick(interaction.guild, roomId, await memberOf(interaction), targetId);
    const name = interaction.guild.members.cache.get(targetId)?.displayName || 'Участник';
    return interaction.editReply({
        content: result.ok ? `${name} убран из комнаты. Новый код: **${result.room.code}**.` : buildErrorReply(interaction.guild, result).content,
        components: [],
        allowedMentions: { parse: [] }
    });
}

// room:create → form room:created | room:enter → form room:entered | room:code:<id> | room:kick:<id> → select room:kicked:<id>
async function handleInteraction(interaction) {
    if (!interaction.guild) return;
    const [, action, roomId] = String(interaction.customId).split(':');
    // The forms answer the click themselves: no defer before them
    if (action === 'create' && interaction.isButton()) return interaction.showModal(buildCreateModal());
    if (action === 'enter' && interaction.isButton()) return interaction.showModal(buildEnterModal());
    if (action === 'created' && interaction.isModalSubmit()) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        return createFor(interaction, {
            name: interaction.fields.getTextInputValue('name'),
            limit: interaction.fields.getTextInputValue('limit')
        });
    }
    if (action === 'entered' && interaction.isModalSubmit()) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        return joinFor(interaction, interaction.fields.getTextInputValue('code'));
    }
    if (action === 'code' && roomId && interaction.isButton()) return changeCode(interaction, roomId);
    if (action === 'kick' && roomId && interaction.isButton()) return openKickPicker(interaction, roomId);
    if (action === 'kicked' && roomId && interaction.isStringSelectMenu()) return kick(interaction, roomId);
}

async function sweepAll(client) {
    for (const guild of client.guilds.cache.values()) {
        try {
            await RoomService.sweep(guild);
        } catch (error) {
            console.error(`Rooms: sweep failed for ${guild.id}:`, error.message || error);
        }
    }
}

module.exports = {
    name: 'rooms',
    interactionPrefix: 'room',
    handleInteraction,
    createFor,
    joinFor,

    register(client) {
        // Moves can't put people without the code into a room
        VoiceService.roomAccess = (guildId, channelId, userId) => RoomService.hasAccess(guildId, channelId, userId);

        client.on(Events.VoiceStateUpdate, (oldState, newState) => {
            const guild = newState.guild || oldState.guild;
            if (!guild || oldState.channelId === newState.channelId) return;
            RoomService.onVoiceState(guild, oldState.channelId, newState.channelId, newState.id || oldState.id)
                .catch(error => console.error('Rooms: voice update failed:', error.message || error));
        });
        client.on(Events.ChannelDelete, channel => {
            if (!channel.guild) return;
            RoomService.onChannelDeleted(channel.guild, channel.id)
                .catch(error => console.error('Rooms: channel delete failed:', error.message || error));
        });
    },

    async onReady(client) {
        // Rooms from before the restart: gone channels are closed, empty ones counted from now
        await sweepAll(client);
        cron.schedule('* * * * *', () => sweepAll(client));
    }
};
