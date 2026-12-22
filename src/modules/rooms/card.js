const {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, MessageFlags, ModalBuilder,
    StringSelectMenuBuilder, TextInputBuilder, TextInputStyle
} = require('discord.js');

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

/** The public card: what a private room is, and the two buttons */
function buildRoomsCard() {
    const container = new ContainerBuilder()
        .setAccentColor(BRAND)
        .addTextDisplayComponents(t => t.setContent([
            '## 🔒 Приватные комнаты',
            'Своя голосовая комната для компании: её видят и в неё заходят только те, кому вы дали код.',
            '',
            '**Как это работает**',
            '1. «Создать комнату» — бот сделает канал и пришлёт вам код.',
            '2. Отправьте код друзьям — они нажмут «Войти по коду».',
            '3. Пустая комната удаляется сама через 5 минут.'
        ].join('\n')))
        .addActionRowComponents(row => row.setComponents(
            new ButtonBuilder().setCustomId('room:create').setLabel('Создать комнату').setEmoji('🔒').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId('room:enter').setLabel('Войти по коду').setEmoji('🔑').setStyle(ButtonStyle.Secondary)
        ))
        .addTextDisplayComponents(t => t.setContent('-# Хозяин комнаты может сменить код или убрать участника · то же командами /room create и /room join'));
    return { flags: MessageFlags.IsComponentsV2, components: [container], allowedMentions: { parse: [] } };
}

function buildCreateModal() {
    return new ModalBuilder()
        .setCustomId('room:created')
        .setTitle('Приватная комната')
        .addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder()
                .setCustomId('name').setLabel('Название (необязательно)').setPlaceholder('Например: Пятничный рейд')
                .setStyle(TextInputStyle.Short).setMaxLength(40).setRequired(false)),
            new ActionRowBuilder().addComponents(new TextInputBuilder()
                .setCustomId('limit').setLabel('Сколько мест (необязательно, 2–99)').setPlaceholder('Пусто — без лимита')
                .setStyle(TextInputStyle.Short).setMaxLength(2).setRequired(false))
        );
}

function buildEnterModal() {
    return new ModalBuilder()
        .setCustomId('room:entered')
        .setTitle('Войти по коду')
        .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder()
            .setCustomId('code').setLabel('Код комнаты').setPlaceholder('Например: K7M2QX')
            .setStyle(TextInputStyle.Short).setMinLength(6).setMaxLength(12).setRequired(true)));
}

function linkRow(guildId, room) {
    return new ActionRowBuilder().addComponents(new ButtonBuilder()
        .setLabel('Перейти в комнату').setStyle(ButtonStyle.Link).setURL(roomUrl(guildId, room)));
}

/** An ephemeral answer: text, and the way into the room when there is one */
function reply(content, guildId = null, room = null) {
    return {
        content,
        components: room && guildId ? [linkRow(guildId, room)] : [],
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] }
    };
}

function buildCreatedReply(guild, room) {
    return reply([
        `Комната готова. Код: **${room.code}** — дайте его друзьям.`,
        'Они нажмут «Войти по коду» на карточке «Приватные комнаты» (или /room join).',
        '-# Пустая комната удалится сама через 5 минут.'
    ].join('\n'), guild.id, room);
}

function buildJoinedReply(guild, room, already = false) {
    return reply(already ? 'Доступ открыт — он у вас уже был.' : 'Доступ открыт — заходите.', guild.id, room);
}

/** For the owner: whom to remove (everyone with access but the owner) */
function buildKickPicker(guild, room) {
    const others = room.memberIds.filter(id => id !== room.ownerId).slice(0, 25);
    if (others.length === 0) return reply('Убирать некого — доступ только у вас.');
    const select = new StringSelectMenuBuilder()
        .setCustomId(`room:kicked:${room.id}`)
        .setPlaceholder('Кого убрать из комнаты')
        .addOptions(others.map(id => {
            const member = guild.members.cache.get(id);
            return { label: (member?.displayName || member?.user?.username || id).slice(0, 100), value: id };
        }));
    return {
        content: 'Выберите, кого убрать. Он потеряет доступ и вылетит из канала, код сменится.',
        components: [new ActionRowBuilder().addComponents(select)],
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] }
    };
}

const ERRORS = {
    rooms_disabled: () => 'Приватные комнаты на сервере сейчас выключены.',
    category_missing: () => 'Приватные комнаты ещё не настроены — администратору нужно выбрать категорию в приложении.',
    already_has_room: () => 'У вас уже есть открытая комната. Новую можно будет создать, когда эта опустеет и удалится.',
    invalid_name: () => 'Название — до 40 символов, без ссылок и упоминаний.',
    invalid_limit: () => 'Мест — целое число от 2 до 99 (или оставьте пустым).',
    bot_cannot_create: () => 'Боту не хватает прав в категории приватных комнат (управление каналами и правами). Сообщите администратору.',
    failed: () => 'Не получилось создать комнату — попробуйте ещё раз.',
    bad_code: () => 'Неверный код — проверьте его у того, кто вас позвал.',
    too_many_attempts: result => `Слишком много неверных кодов — подождите ${result.retryMinutes || 1} мин.`,
    room_not_found: () => 'Этой комнаты больше нет.',
    not_owner: () => 'Это может только хозяин комнаты.',
    not_in_room: () => 'У этого человека уже нет доступа.',
    cannot_kick_self: () => 'Себя убрать нельзя — просто выйдите из комнаты.'
};

function roomErrorText(result) {
    return (ERRORS[result.code] || (() => 'Что-то пошло не так — попробуйте ещё раз.'))(result);
}

/** The refusal as an ephemeral answer (with the way into your own room when you already have one) */
function buildErrorReply(guild, result) {
    return reply(roomErrorText(result), guild.id, result.code === 'already_has_room' ? result.room : null);
}

module.exports = {
    BRAND, plural, roomUrl, reply, buildControlMessage, buildRoomsCard, buildCreateModal, buildEnterModal,
    buildCreatedReply, buildJoinedReply, buildKickPicker, buildErrorReply, roomErrorText
};
