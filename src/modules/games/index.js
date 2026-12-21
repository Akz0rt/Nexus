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

async function openPicker(interaction) {
    const member = await memberOf(interaction);
    const games = GameService.usableGames(interaction.guild, await GameService.list(interaction.guild.id));
    if (games.length === 0) return interaction.reply(ephemeral('Игр пока нет.'));
    await interaction.reply({ ...buildPickerReply(games, member), flags: MessageFlags.Ephemeral });
}

async function submitPick(interaction, index) {
    const guild = interaction.guild;
    const member = await memberOf(interaction);
    const games = GameService.usableGames(guild, await GameService.list(guild.id));
    const scope = chunkGames(games)[index] || [];
    let result;
    try {
        result = await GameService.pick(guild, member, interaction.values, scope.map(game => game.id));
    } catch (error) {
        if (error.code !== MISSING_PERMISSIONS) throw error;
        return interaction.reply(ephemeral('Бот не может выдавать эту роль — напишите модераторам.'));
    }
    const parts = [];
    if (result.added.length) parts.push(`Добавлены: ${listOf(result.added)}.`);
    if (result.removed.length) parts.push(`Сняты: ${listOf(result.removed)}.`);
    await interaction.reply(ephemeral(parts.length ? parts.join(' ') : 'Ничего не изменилось.'));
}

async function join(interaction, callId) {
    const result = await GameCallService.toggleJoin(interaction.guild.id, callId, interaction.user.id);
    if (!result.ok) {
        if (result.call) await interaction.update(GameCallService.buildCard(interaction.guild, result.call)).catch(() => {});
        const text = result.code === 'call_closed' ? 'Сбор уже закрыт.' : 'Этой карточки больше нет.';
        if (interaction.replied || interaction.deferred || result.call) await interaction.followUp(ephemeral(text));
        else await interaction.reply(ephemeral(text));
        return;
    }
    await interaction.update(GameCallService.buildCard(interaction.guild, result.call));
    await interaction.followUp(ephemeral(result.joined
        ? 'Вы в деле — вы в списке откликнувшихся. Нажмите ещё раз, чтобы выйти.'
        : 'Вы вышли из списка.'));
}

async function close(interaction, callId) {
    const member = await memberOf(interaction);
    const result = await GameCallService.close(interaction.guild, callId, member);
    if (!result.ok) {
        const text = result.code === 'forbidden' ? 'Закрыть может тот, кто звал, или модератор.' : 'Этой карточки больше нет.';
        return interaction.reply(ephemeral(text));
    }
    await interaction.update(GameCallService.buildCard(interaction.guild, result.call));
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
