const cron = require('node-cron');
const { MessageFlags } = require('discord.js');
const GameService = require('./GameService');
const GameCallService = require('./GameCallService');
const { buildPickerReply, chunkGames } = require('./card');

const MISSING_PERMISSIONS = 50013;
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

async function openPicker(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const member = await memberOf(interaction);
    const games = GameService.usableGames(interaction.guild, await GameService.list(interaction.guild.id));
    if (games.length === 0) return interaction.editReply({ content: 'Игр пока нет.', allowedMentions: { parse: [] } });
    await interaction.editReply(buildPickerReply(games, member));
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

async function join(interaction, callId) {
    await interaction.deferUpdate();
    await serial(callId, async () => {
        const result = await GameCallService.toggleJoin(interaction.guild.id, callId, interaction.user.id);
        if (!result.ok) {
            if (result.call) await interaction.editReply(GameCallService.buildCard(interaction.guild, result.call)).catch(() => {});
            await interaction.followUp(ephemeral(result.code === 'call_closed' ? 'Сбор уже закрыт.' : 'Этой карточки больше нет.'));
            return;
        }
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

// game:pick | game:select:<n> | game:join:<callId> | game:close:<callId>
async function handleInteraction(interaction) {
    if (!interaction.guild) return;
    const [, action, arg] = String(interaction.customId).split(':');
    if (action === 'pick' && interaction.isButton()) return openPicker(interaction);
    if (action === 'select' && interaction.isStringSelectMenu()) return submitPick(interaction, Number(arg) || 0);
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
    }
};
