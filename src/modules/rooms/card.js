const { ButtonBuilder, ButtonStyle, ContainerBuilder, MessageFlags } = require('discord.js');

/**
 * Every Discord message of the private rooms: the public card, the forms, the replies and
 * the control card the bot keeps in the room's own chat.
 */
const BRAND = 0x2EC4FF;

function plural(n, one, few, many) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
    return many;
}

function roomUrl(guildId, room) {
    return `https://discord.com/channels/${guildId}/${room.channelId}`;
}

/** The card in the room's chat: code, owner, who has access; buttons for the owner */
function buildControlMessage(guild, room) {
    const count = room.memberIds.length;
    const container = new ContainerBuilder()
        .setAccentColor(BRAND)
        .addTextDisplayComponents(t => t.setContent([
            '### 🔒 Приватная комната',
            `Код входа: **${room.code}** — дайте его друзьям, вход через карточку «Приватные комнаты».`,
            `Хозяин: <@${room.ownerId}> · доступ у ${count} ${plural(count, 'человека', 'человек', 'человек')}`,
            '-# Пустая комната удаляется сама через 5 минут.'
        ].join('\n')))
        .addActionRowComponents(row => row.setComponents(
            new ButtonBuilder().setCustomId(`room:code:${room.id}`).setLabel('Сменить код').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`room:kick:${room.id}`).setLabel('Убрать участника').setStyle(ButtonStyle.Secondary)
        ));
    return { flags: MessageFlags.IsComponentsV2, components: [container], allowedMentions: { parse: [] } };
}

module.exports = { BRAND, plural, roomUrl, buildControlMessage };
