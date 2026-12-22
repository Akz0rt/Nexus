const cron = require('node-cron');
const { Events } = require('discord.js');
const RaidService = require('./RaidService');
const SpamGuard = require('./SpamGuard');

/** A join: count it toward a wave, then keep young accounts out while a raid is on */
async function handleJoin(member) {
    const guild = member.guild;
    const { raid, triggered } = await RaidService.onJoin(guild, member);
    if (!raid) return;
    // The raid just started: the young ones among those already in came before anyone knew
    const people = triggered
        ? raid.memberIds.map(id => (id === member.id ? member : guild.members.cache.get(id))).filter(Boolean)
        : [member];
    for (const person of people) {
        await RaidService.screenYoung(guild, person, raid, Date.now(), { requireWaiting: person !== member });
    }
}

async function tickAll(client) {
    for (const guild of client.guilds.cache.values()) {
        try {
            await RaidService.tick(guild);
        } catch (error) {
            console.error(`Antiraid: tick failed for ${guild.id}:`, error.message || error);
        }
    }
}

module.exports = {
    name: 'antiraid',
    handleJoin,

    register(client) {
        client.on(Events.GuildMemberAdd, member => {
            handleJoin(member).catch(error => console.error('Antiraid: join failed:', error.message || error));
        });
        client.on(Events.MessageCreate, message => {
            SpamGuard.handle(message).catch(error => console.error('Antispam: message failed:', error.message || error));
        });
        client.on(Events.MessageUpdate, (oldMessage, newMessage) => {
            SpamGuard.handleEdit(oldMessage, newMessage).catch(error => console.error('Antispam: edit failed:', error.message || error));
        });
    },

    onReady(client) {
        cron.schedule('* * * * *', () => tickAll(client));
    }
};
