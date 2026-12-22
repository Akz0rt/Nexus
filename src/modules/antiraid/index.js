const cron = require('node-cron');
const { Events } = require('discord.js');
const RaidService = require('./RaidService');
const SpamGuard = require('./SpamGuard');

/** A join: count it toward a wave, then keep young accounts out while a raid is on */
async function handleJoin(member) {
    const guild = member.guild;
    const { raid } = await RaidService.onJoin(guild, member);
    if (raid) await RaidService.screenYoung(guild, member, raid);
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
    },

    onReady(client) {
        cron.schedule('* * * * *', () => tickAll(client));
    }
};
