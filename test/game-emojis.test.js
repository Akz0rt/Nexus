// Standalone test (no test framework configured): run with `node test/game-emojis.test.js`
// Buttons can't show pictures, only emoji: the bot keeps an application emoji per game made
// from its role icon, replaces it when the icon changes and removes it with the game.

const assert = require('assert');
const { Collection } = require('discord.js');
const GameEmojiService = require('../src/modules/games/GameEmojiService');

const GAME = { id: '0f8e2c1a-9b7d-4e6f-a5c3-112233445566', roleId: 'r1', name: 'Valorant' };
const OTHER = { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', roleId: 'r2', name: 'Rust' };
const PLAIN = { id: '12345678-1234-1234-1234-123456789012', roleId: 'r3', name: 'CS', emoji: '🔫' };

const emojis = new Collection();
let made = 0;
const created = [];
const deleted = [];
const application = {
    emojis: {
        cache: emojis,
        fetch: async () => emojis,
        create: async ({ attachment, name }) => {
            await new Promise(resolve => setTimeout(resolve, 5));
            created.push({ attachment, name });
            const emoji = { id: `90000000000000000${++made}`, name };
            emojis.set(emoji.id, emoji);
            return emoji;
        },
        // Like discord.js: the REST call only, the cache keeps the emoji
        delete: async emoji => { deleted.push(emoji.name || emoji); }
    }
};
const roles = new Collection([
    ['r1', { id: 'r1', icon: 'a1b2c3d4e5f60718', unicodeEmoji: null, iconURL: ({ size, extension } = {}) => `https://cdn/r1.${extension}?${size}` }],
    ['r2', { id: 'r2', icon: 'ffff0000ffff0000', unicodeEmoji: null, iconURL: ({ size, extension } = {}) => `https://cdn/r2.${extension}?${size}` }],
    ['r3', { id: 'r3', icon: null, unicodeEmoji: '🎮', iconURL: () => null }]
]);
const guild = { id: 'g1', roles: { cache: roles }, client: { application } };

(async () => {
    // Nothing yet: nothing to show, a sync makes them
    assert.strictEqual(GameEmojiService.emojiFor(guild, GAME), null);
    // Several pickers open at once → each emoji uploaded once
    await Promise.all([GameEmojiService.sync(guild, [GAME, OTHER, PLAIN]), GameEmojiService.sync(guild, [GAME, OTHER]), GameEmojiService.sync(guild, [OTHER])]);
    assert.deepStrictEqual(created.map(c => c.attachment), ['https://cdn/r1.png?128', 'https://cdn/r2.png?128']);
    for (const { name } of created) assert.match(name, /^g[0-9a-f]{20}_[0-9a-z]{8}$/, 'a valid emoji name (2–32, letters, digits, _)');
    const valorant = GameEmojiService.emojiFor(guild, GAME);
    assert.deepStrictEqual(valorant, { id: '900000000000000001', name: created[0].name });
    // A role with a unicode icon → that emoji; nothing uploaded
    assert.deepStrictEqual(GameEmojiService.emojiFor(guild, PLAIN), { name: '🎮' });
    assert.deepStrictEqual(GameEmojiService.emojiFor(guild, { ...PLAIN, roleId: 'gone' }), { name: '🔫' }, 'no role icon → the game emoji');
    assert.strictEqual(GameEmojiService.emojiFor(guild, { ...PLAIN, roleId: 'gone', emoji: '' }), null);
    assert.deepStrictEqual(GameEmojiService.emojiFor(guild, { ...PLAIN, roleId: 'gone', emoji: '<:val:123456789012345678>' }), { id: '123456789012345678', name: 'val' });

    // Synced again with nothing changed: no uploads
    await GameEmojiService.sync(guild, [GAME, OTHER, PLAIN]);
    assert.strictEqual(created.length, 2);

    // The role icon changed → a new emoji, the old one removed
    roles.get('r1').icon = '99998888777766665';
    await GameEmojiService.sync(guild, [GAME, OTHER, PLAIN]);
    assert.strictEqual(created.length, 3);
    assert.deepStrictEqual(deleted, [created[0].name]);
    assert.ok(!emojis.some(e => e.name === created[0].name), 'gone from the cache too');
    assert.notDeepStrictEqual(GameEmojiService.emojiFor(guild, GAME), valorant);

    // An upload refused (limit, bad image): no throw, the button just has no picture
    let attempts = 0;
    const create = application.emojis.create;
    application.emojis.create = async () => { attempts += 1; throw Object.assign(new Error('Maximum number of emojis reached'), { code: 30008 }); };
    roles.get('r2').icon = '1234123412341234';
    await GameEmojiService.sync(guild, [GAME, OTHER, PLAIN]);
    assert.strictEqual(GameEmojiService.emojiFor(guild, OTHER), null, 'the stale picture is not shown');
    assert.deepStrictEqual(GameEmojiService.emojiFor(guild, { ...OTHER, emoji: '🪓' }), { name: '🪓' }, 'falls back to the game emoji');
    await GameEmojiService.sync(guild, [OTHER]);
    await GameEmojiService.sync(guild, [OTHER]);
    assert.strictEqual(attempts, 1, 'a failed upload is not retried on every click');
    GameEmojiService.FAILURE_BACKOFF_MS = 0;
    await GameEmojiService.sync(guild, [OTHER]);
    assert.strictEqual(attempts, 2, 'retried after the pause');
    application.emojis.create = create;

    // The game deleted → its emoji goes too
    await GameEmojiService.forget(guild, GAME);
    assert.strictEqual(GameEmojiService.emojiFor(guild, GAME), null);
    assert.ok(!emojis.some(e => e.name.startsWith(GameEmojiService.keyOf(GAME))));

    // No application (bot not ready): quiet
    await GameEmojiService.sync({ ...guild, client: {} }, [GAME]);
    console.log('game-emojis: ok');
})().catch(error => {
    console.error(error);
    process.exit(1);
});
