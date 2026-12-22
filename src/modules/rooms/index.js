const cron = require('node-cron');
const { Events, MessageFlags } = require('discord.js');
const RoomService = require('./RoomService');
const VoiceService = require('../voice/VoiceService');
const {
    buildCreateModal, buildEnterModal, buildCreatedReply, buildJoinedReply, buildKickPicker, buildMutePicker,
    buildUnmutePicker, buildRenameModal, buildErrorReply, reply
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

/** The room, when the one who pressed holds its crown; else the refusal */
function ownedRoom(interaction, roomId) {
    const room = RoomService.roomsOf(interaction.guild.id).get(roomId);
    if (!room) return { error: { code: 'room_not_found' } };
    if (room.ownerId !== interaction.user.id) return { error: { code: 'not_owner' } };
    return { room };
}

/** An owner's list (whom to kick / mute / unmute), answered only to them */
async function openPicker(interaction, roomId, build) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { room, error } = ownedRoom(interaction, roomId);
    return interaction.editReply(room ? build(interaction.guild, room) : buildErrorReply(interaction.guild, error));
}

/** Mute or give the voice back to whoever was picked */
async function setVoice(interaction, roomId, muted) {
    await interaction.deferUpdate();
    const targetId = interaction.values?.[0];
    const member = await memberOf(interaction);
    const result = muted
        ? await RoomService.mute(interaction.guild, roomId, member, targetId)
        : await RoomService.unmute(interaction.guild, roomId, member, targetId);
    const name = interaction.guild.members.cache.get(targetId)?.displayName || 'Участник';
    return interaction.editReply({
        content: result.ok
            ? (muted ? `${name} заглушён в этой комнате.` : `${name} снова может говорить.`)
            : buildErrorReply(interaction.guild, result).content,
        components: [],
        allowedMentions: { parse: [] }
    });
}

/** The rename form must be the first answer, so the owner check comes without a defer */
async function openRename(interaction, roomId) {
    const { room, error } = ownedRoom(interaction, roomId);
    if (!room) return interaction.reply(buildErrorReply(interaction.guild, error));
    return interaction.showModal(buildRenameModal(room));
}

async function rename(interaction, roomId) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await RoomService.rename(interaction.guild, roomId, await memberOf(interaction), interaction.fields.getTextInputValue('name'));
    return interaction.editReply(result.ok
        ? reply(`Комната теперь называется **${result.room.name}**.`)
        : buildErrorReply(interaction.guild, result));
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

// room:create → form room:created | room:enter → form room:entered | room:code:<id>
// room:kick|mute|unmute:<id> → select room:kicked|muted|unmuted:<id> | room:rename:<id> → form room:renamed:<id>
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
    if (action === 'kick' && roomId && interaction.isButton()) return openPicker(interaction, roomId, buildKickPicker);
    if (action === 'mute' && roomId && interaction.isButton()) return openPicker(interaction, roomId, buildMutePicker);
    if (action === 'unmute' && roomId && interaction.isButton()) return openPicker(interaction, roomId, buildUnmutePicker);
    if (action === 'muted' && roomId && interaction.isStringSelectMenu()) return setVoice(interaction, roomId, true);
    if (action === 'unmuted' && roomId && interaction.isStringSelectMenu()) return setVoice(interaction, roomId, false);
    if (action === 'rename' && roomId && interaction.isButton()) return openRename(interaction, roomId);
    if (action === 'renamed' && roomId && interaction.isModalSubmit()) return rename(interaction, roomId);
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
