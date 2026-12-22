// Fake guild with voice channels for the voice tests (not a test itself).

const { ChannelType, Collection, PermissionFlagsBits } = require('discord.js');

const ALL = () => true;

const FLAG_NAMES = Object.fromEntries(Object.entries(PermissionFlagsBits).map(([name, bit]) => [String(bit), name]));
let sequence = 0;

/** An overwrite as discord.js keeps it: allow / deny with has(flag). */
function overwrite(id, allowNames, denyNames) {
    const allow = new Set(allowNames);
    const deny = new Set(denyNames);
    return {
        id,
        allowed: allow,
        denied: deny,
        allow: { has: flag => allow.has(FLAG_NAMES[String(flag)]) },
        deny: { has: flag => deny.has(FLAG_NAMES[String(flag)]) }
    };
}

/**
 * @param {{ perms?: (memberId: string, flag: bigint) => boolean }} options perms, when given,
 *   decides every permissionsFor answer (connect is then ignored)
 */
function makeChannel(guild, { id, name, parentId = null, position = 0, type = ChannelType.GuildVoice, connect = ALL, perms = null, userLimit = 0 }) {
    const channel = {
        id,
        name,
        type,
        guild,
        parentId,
        parent: parentId ? guild.channels.cache.get(parentId) : null,
        rawPosition: position,
        userLimit,
        members: new Collection(),
        edits: [],
        overwriteEdits: [],
        sent: [],
        deleted: false,
        failSend: null,
        permissionOverwrites: {
            cache: new Collection(),
            edit: async (target, options) => {
                const targetId = typeof target === 'string' ? target : target.id;
                channel.overwriteEdits.push(options);
                // As Discord: the flags named change, the rest of the overwrite stays
                const before = channel.permissionOverwrites.cache.get(targetId);
                const allow = new Set(before?.allowed || []);
                const deny = new Set(before?.denied || []);
                for (const [name, value] of Object.entries(options)) {
                    allow.delete(name);
                    deny.delete(name);
                    if (value === true) allow.add(name);
                    if (value === false) deny.add(name);
                }
                channel.permissionOverwrites.cache.set(targetId, overwrite(targetId, [...allow], [...deny]));
            },
            delete: async target => {
                channel.permissionOverwrites.cache.delete(typeof target === 'string' ? target : target.id);
            }
        },
        // perms(memberId, flag) when given; else connect(memberId) decides Connect and everything else is allowed
        permissionsFor: member => ({
            has: flag => (perms ? perms(member.id, flag) : flag !== PermissionFlagsBits.Connect || connect(member.id))
        }),
        messages: {
            fetch: async messageId => {
                const message = channel.sent.find(m => m.id === messageId && !m.deleted);
                if (!message) throw Object.assign(new Error('Unknown Message'), { code: 10008 });
                return message;
            },
            delete: async messageId => {
                const message = channel.sent.find(m => m.id === messageId);
                if (message) message.deleted = true;
            }
        },
        send: async payload => {
            if (channel.failSend) throw channel.failSend;
            const message = {
                id: `msg-${++sequence}`,
                payload,
                edits: [],
                deleted: false,
                edit: async next => { message.edits.push(next); message.payload = next; return message; },
                delete: async () => { message.deleted = true; }
            };
            channel.sent.push(message);
            return message;
        },
        delete: async () => {
            channel.deleted = true;
            guild.channels.cache.delete(id);
        },
        edit: async patch => {
            channel.edits.push(patch);
            if (patch.name) channel.name = patch.name;
            if (patch.userLimit !== undefined) channel.userLimit = patch.userLimit;
        }
    };
    guild.channels.cache.set(id, channel);
    return channel;
}

/**
 * @param {{ position?: number, perms?: (flag: bigint) => boolean, channelId?: string|null,
 *           bot?: boolean, dmClosed?: boolean, roleIds?: string[] }} options
 */
function makeMember(guild, id, { position = 1, perms = () => false, channelId = null, bot = false, dmClosed = false, roleIds = [] } = {}) {
    const member = {
        id,
        displayName: `name-${id}`,
        joinedAt: new Date(),
        user: {
            id,
            bot,
            username: `user-${id}`,
            createdTimestamp: Date.now() - 1e10,
            displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png'
        },
        roles: {
            highest: { position },
            cache: new Collection(roleIds.map(roleId => [roleId, { id: roleId, name: roleId, position: 1, hexColor: '#000000' }])),
            add: async role => { member.roles.cache.set(role.id, role); },
            remove: async role => { member.roles.cache.delete(role.id); }
        },
        permissions: { has: perms },
        communicationDisabledUntilTimestamp: null,
        dms: [],
        send: async text => {
            if (dmClosed) throw Object.assign(new Error('Cannot send messages to this user'), { code: 50007 });
            member.dms.push(text);
        },
        voice: {
            channelId: null,
            serverMute: false,
            serverDeaf: false,
            setChannel: async targetId => {
                if (member.voice.failWith) throw Object.assign(new Error('fail'), { code: member.voice.failWith });
                if (!member.voice.channelId) throw Object.assign(new Error('Not connected'), { code: 40032 });
                guild.channels.cache.get(member.voice.channelId).members.delete(id);
                member.voice.channelId = targetId;
                guild.channels.cache.get(targetId).members.set(id, member);
            },
            setMute: async on => {
                if (member.voice.failWith) throw Object.assign(new Error('fail'), { code: member.voice.failWith });
                member.voice.serverMute = on;
            },
            setDeaf: async on => { member.voice.serverDeaf = on; },
            disconnect: async () => {
                guild.channels.cache.get(member.voice.channelId).members.delete(id);
                member.voice.channelId = null;
            }
        }
    };
    guild.members.cache.set(id, member);
    if (channelId) {
        member.voice.channelId = channelId;
        guild.channels.cache.get(channelId).members.set(id, member);
    }
    return member;
}

function makeGuild({ ownerId = 'owner' } = {}) {
    const guild = {
        id: '900000000000000009',
        name: 'Тестовый',
        ownerId,
        memberCount: 0,
        channels: {
            cache: new Collection(),
            created: [],
            failCreate: null,
            // As discord.js: { name, type, parent, userLimit, permissionOverwrites: [{ id, allow: [flag], deny: [flag] }] }
            create: async options => {
                if (guild.channels.failCreate) throw guild.channels.failCreate;
                const channel = makeChannel(guild, {
                    id: `700000000000${String(++sequence).padStart(6, '0')}`,
                    name: options.name,
                    type: options.type,
                    parentId: options.parent || null,
                    userLimit: options.userLimit || 0
                });
                for (const entry of options.permissionOverwrites || []) {
                    const names = list => (list || []).map(flag => FLAG_NAMES[String(flag)]);
                    channel.permissionOverwrites.cache.set(entry.id, overwrite(entry.id, names(entry.allow), names(entry.deny)));
                }
                guild.channels.created.push({ options, channel });
                return channel;
            }
        },
        roles: { cache: new Collection(), everyone: { id: '900000000000000009' } },
        members: {
            cache: new Collection(),
            me: null,
            fetch: async arg => {
                const id = typeof arg === 'string' ? arg : arg?.user;
                const member = guild.members.cache.get(id);
                if (!member) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
                return member;
            }
        }
    };
    guild.members.me = { id: 'bot', permissions: { has: ALL } };
    return guild;
}

module.exports = { makeGuild, makeChannel, makeMember, ALL };
