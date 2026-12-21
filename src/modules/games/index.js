const cron = require('node-cron');
const { MessageFlags } = require('discord.js');
const GameService = require('./GameService');
const GameCallService = require('./GameCallService');
const SuggestionService = require('./SuggestionService');
const GameEmojiService = require('./GameEmojiService');
const { buildPickerPage, buildSearchModal, buildSuggestModal, chunkGames, plural } = require('./card');

const MISSING_PERMISSIONS = 50013;
const INVALID_FORM_BODY = 50035;
const ephemeral = content => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

async function memberOf(interaction) {
    return interaction.member?.roles?.cache
        ? interaction.member
        : interaction.guild.members.fetch(interaction.user.id);
}

function listOf(names) {
    return names.join(', ');
}

/** One card's clicks run one after another, so the card that lands last shows the latest list */
const queues = new Map();
function serial(key, task) {
    const run = (queues.get(key) || Promise.resolve()).then(task, task);
    const tail = run.catch(() => {});
    queues.set(key, tail);
    tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
    return run;
}

async function usableOf(guild) {
    return GameService.usableGames(guild, await GameService.list(guild.id));
}

/** A picker page with the role icons on the buttons; missing icons are made in the background */
function pickerPage(guild, games, member, page, query = '') {
    if (games.some(game => guild.roles.cache.get(game.roleId)?.icon && !GameEmojiService.emojiFor(guild, game))) {
        GameEmojiService.sync(guild, games);
    }
    return buildPickerPage(games, member, page, { query, emojiOf: game => GameEmojiService.emojiFor(guild, game) });
}

async function openPicker(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const member = await memberOf(interaction);
    const games = await usableOf(interaction.guild);
    if (games.length === 0) return interaction.editReply({ content: 'Игр пока нет.', allowedMentions: { parse: [] } });
    const { payload } = pickerPage(interaction.guild, games, member, 0);
    try {
        await interaction.editReply(payload);
    } catch (error) {
        // Should Discord refuse the new format on a deferred reply: send it as a follow-up
        if (error.code !== INVALID_FORM_BODY) throw error;
        await interaction.followUp({ ...payload, flags: payload.flags | MessageFlags.Ephemeral });
        await interaction.deleteReply().catch(() => {});
    }
}

async function showPage(interaction, page, query) {
    await interaction.deferUpdate();
    const member = await memberOf(interaction);
    await interaction.editReply(pickerPage(interaction.guild, await usableOf(interaction.guild), member, page, query).payload);
}

/** «Взять» / «✓ Есть» on a picker card: that one game's role, then the page again */
async function toggleGame(interaction, gameId, page, query) {
    await interaction.deferUpdate();
    const guild = interaction.guild;
    const member = await memberOf(interaction);
    const games = await usableOf(guild);
    const game = games.find(g => g.id === gameId);
    let view = member;
    let notice = null;
    if (!game) {
        notice = 'Этой игры больше нет.';
    } else {
        try {
            // One role at a time: the member snapshot of a quick second click is stale, so
            // rewriting the whole role list would undo the first click
            const has = member.roles.cache.has(game.roleId);
            if (has) await member.roles.remove(game.roleId, 'Игровые роли');
            else await member.roles.add(game.roleId, 'Игровые роли');
            const held = new Set(member.roles.cache.keys());
            if (has) held.delete(game.roleId); else held.add(game.roleId);
            view = { guild, roles: { cache: held } };
        } catch (error) {
            if (error.code !== MISSING_PERMISSIONS) throw error;
            notice = 'Бот не может выдавать эту роль — напишите модераторам.';
        }
    }
    await interaction.editReply(pickerPage(guild, games, view, page, query).payload);
    if (notice) await interaction.followUp(ephemeral(notice));
}

async function submitPick(interaction, index) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const guild = interaction.guild;
    const reply = content => interaction.editReply({ content, allowedMentions: { parse: [] } });
    const member = await memberOf(interaction);
    // The scope is what this select showed the member, not today's catalog: a game added or
    // removed meanwhile must not take away a role the member never saw here
    const shown = interaction.component?.options?.map(option => option.value);
    const scope = shown || (chunkGames(GameService.usableGames(guild, await GameService.list(guild.id)))[index] || []).map(game => game.id);
    let result;
    try {
        result = await GameService.pick(guild, member, interaction.values, scope);
    } catch (error) {
        if (error.code !== MISSING_PERMISSIONS) throw error;
        return reply('Бот не может выдавать эту роль — напишите модераторам.');
    }
    const parts = [];
    if (result.added.length) parts.push(`Добавлены: ${listOf(result.added)}.`);
    if (result.removed.length) parts.push(`Сняты: ${listOf(result.removed)}.`);
    await reply(parts.length ? parts.join(' ') : 'Ничего не изменилось.');
}

/** What the member hears back after «Предложить игру» */
function suggestionReply(result, name) {
    switch (result.code) {
        case 'created': return `Спасибо! Модераторы посмотрят предложение «${name}». Когда решат, бот напишет вам в личные сообщения.`;
        case 'voted': return `Эту игру уже предложили — ваш голос учтён (предложили ${result.votes} ${plural(result.votes, ['человек', 'человека', 'человек'])}).`;
        case 'already_voted': return 'Вы уже предлагали эту игру — она ждёт решения модераторов.';
        case 'game_exists': return `Такая игра уже есть — «${result.gameName}». Найдите её в «Выбрать игры».`;
        case 'rejected': return `Эту игру уже предлагали, и модераторы её не добавили.${result.reason ? ` Причина: ${result.reason}` : ''}`;
        case 'too_many': return `У вас уже ${result.limit} предложения на рассмотрении — дождитесь решения модераторов.`;
        case 'invalid_comment': return 'Комментарий — до 150 символов, без ссылок и упоминаний.';
        default: return 'Напишите название игры — до 50 символов, без ссылок и упоминаний.';
    }
}

async function submitSuggestion(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const member = await memberOf(interaction);
    const result = await SuggestionService.suggest(interaction.guild, member, {
        name: interaction.fields.getTextInputValue('name'),
        comment: interaction.fields.getTextInputValue('comment')
    });
    await interaction.editReply({ content: suggestionReply(result, result.suggestion?.name), allowedMentions: { parse: [] } });
}

async function join(interaction, callId) {
    await interaction.deferUpdate();
    await serial(callId, async () => {
        const result = await GameCallService.toggleJoin(interaction.guild.id, callId, interaction.user.id);
        if (!result.ok) {
            if (result.call) await interaction.editReply(GameCallService.buildCard(interaction.guild, result.call)).catch(() => {});
            await interaction.followUp(ephemeral(result.code === 'call_closed' ? 'Сбор уже закрыт.' : 'Этой карточки больше нет.'));
            return;
        }
        GameService.scheduleShowcaseRefresh(interaction.guild);
        await interaction.editReply(GameCallService.buildCard(interaction.guild, result.call));
        await interaction.followUp(ephemeral(result.joined
            ? 'Вы в деле — вы в списке откликнувшихся. Нажмите ещё раз, чтобы выйти.'
            : 'Вы вышли из списка.'));
    });
}

async function close(interaction, callId) {
    await interaction.deferUpdate();
    const member = await memberOf(interaction);
    await serial(callId, async () => {
        const result = await GameCallService.close(interaction.guild, callId, member, { editCard: false });
        if (!result.ok) {
            const text = result.code === 'forbidden' ? 'Закрыть может тот, кто звал, или модератор.' : 'Этой карточки больше нет.';
            return interaction.followUp(ephemeral(text));
        }
        await interaction.editReply(GameCallService.buildCard(interaction.guild, result.call));
    });
}

// game:pick | game:page:<n>:<b|n|r>[:<query>] | game:toggle:<gameId>:<page>[:<query>] | game:search → form game:find | game:suggest → form game:suggested | game:select:<n> (pickers opened before look v2) | game:join:<callId> | game:close:<callId>
async function handleInteraction(interaction) {
    if (!interaction.guild) return;
    const [, action, arg] = String(interaction.customId).split(':');
    if (action === 'pick' && interaction.isButton()) return openPicker(interaction);
    if (action === 'select' && interaction.isStringSelectMenu()) return submitPick(interaction, Number(arg) || 0);
    const parts = String(interaction.customId).split(':');
    if (action === 'page' && interaction.isButton()) return showPage(interaction, Number(arg) || 0, parts.slice(4).join(':'));
    if (action === 'toggle' && arg && interaction.isButton()) return toggleGame(interaction, arg, Number(parts[3]) || 0, parts.slice(4).join(':'));
    // The form answers the click itself: no defer before it
    if (action === 'search' && interaction.isButton()) return interaction.showModal(buildSearchModal());
    if (action === 'suggest' && interaction.isButton()) return interaction.showModal(buildSuggestModal());
    if (action === 'suggested' && interaction.isModalSubmit?.()) return submitSuggestion(interaction);
    if (action === 'find' && interaction.isModalSubmit?.()) return showPage(interaction, 0, interaction.fields.getTextInputValue('q'));
    if (action === 'join' && arg && interaction.isButton()) return join(interaction, arg);
    if (action === 'close' && arg && interaction.isButton()) return close(interaction, arg);
}

module.exports = {
    name: 'games',
    interactionPrefix: 'game',
    handleInteraction,

    register() {},

    async onReady(client) {
        const tick = async () => {
            try {
                await GameCallService.closeDue(client);
            } catch (error) {
                console.error('Games: closing due calls failed:', error.message || error);
            }
        };
        await tick();
        cron.schedule('* * * * *', tick);

        // Role icons on the picker buttons: made at start, re-checked hourly (an icon may change)
        const syncEmojis = async () => {
            for (const guild of client.guilds.cache.values()) {
                const games = await GameService.list(guild.id).catch(() => []);
                await GameEmojiService.sync(guild, GameService.usableGames(guild, games));
            }
        };
        syncEmojis().catch(error => console.error('Games: emoji sync failed:', error.message || error));
        cron.schedule('17 * * * *', () => syncEmojis().catch(error => console.error('Games: emoji sync failed:', error.message || error)));
    }
};
