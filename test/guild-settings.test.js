// Standalone test (no test framework configured): run with `node test/guild-settings.test.js`
// Verifies per-guild settings resolution: guild doc → env (default guild only) → undefined.

const assert = require('assert');

const config = require('../src/config');
const GuildSettingsService = require('../src/services/GuildSettingsService');

async function run() {
    // --- Arrange: env defaults for the default guild, no real Cosmos ---
    Object.assign(config, {
        guildId: 'g-default',
        unverifiedRoleId: 'env-unv',
        maleRoleId: 'env-male',
        femaleRoleId: 'env-female',
        verifyQueueChannelId: 'env-queue',
        moduleVerificationEnabled: undefined
    });

    const docs = {
        'g-default': { guildId: 'g-default', verifyQueueChannelId: 'db-queue' },
        'g-other': { guildId: 'g-other', unverifiedRoleId: 'other-unv', modules: { verification: false } }
    };
    GuildSettingsService.readDoc = async guildId => docs[guildId] || null;

    // Default guild: DB value wins, env fills the gaps
    const def = await GuildSettingsService.get('g-default');
    assert.strictEqual(def.verifyQueueChannelId, 'db-queue');
    assert.strictEqual(def.unverifiedRoleId, 'env-unv');
    assert.strictEqual(def.maleRoleId, 'env-male');
    assert.strictEqual(def.modules.verification, true, 'enabled by default when unverified role is set');

    // Other guild: env never leaks into it
    const other = await GuildSettingsService.get('g-other');
    assert.strictEqual(other.unverifiedRoleId, 'other-unv');
    assert.strictEqual(other.maleRoleId, undefined);
    assert.strictEqual(other.verifyQueueChannelId, undefined);
    assert.strictEqual(other.modules.verification, false);

    // Unknown guild: nothing configured, module off
    const unknown = await GuildSettingsService.get('g-unknown');
    assert.strictEqual(unknown.unverifiedRoleId, undefined);
    assert.strictEqual(unknown.modules.verification, false);

    // Assigning @unverified on join is on by default; ASSIGN_UNVERIFIED_ON_JOIN=false turns it off
    assert.strictEqual(def.assignUnverifiedOnJoin, true);
    config.assignUnverifiedOnJoin = 'false';
    GuildSettingsService.cache.clear();
    assert.strictEqual((await GuildSettingsService.get('g-default')).assignUnverifiedOnJoin, false);
    assert.strictEqual((await GuildSettingsService.get('g-other')).assignUnverifiedOnJoin, true, 'env does not leak');

    // MODULE_VERIFICATION_ENABLED=false turns the module off for the default guild
    config.moduleVerificationEnabled = 'false';
    GuildSettingsService.cache.clear();
    assert.strictEqual((await GuildSettingsService.get('g-default')).modules.verification, false);

    // A failed read (not «no such doc») keeps the last known settings and never wipes them on write
    GuildSettingsService.cache.clear();
    docs['g-safe'] = { guildId: 'g-safe', antiraid: { enabled: true } };
    assert.strictEqual((await GuildSettingsService.get('g-safe')).antiraid.enabled, true);
    GuildSettingsService.cache.get('g-safe').at = 0; // expired
    const readDoc = GuildSettingsService.readDoc;
    GuildSettingsService.readDoc = async () => { throw Object.assign(new Error('Service Unavailable'), { code: 503 }); };
    assert.strictEqual((await GuildSettingsService.get('g-safe')).antiraid.enabled, true, 'stale settings beat defaults');
    assert.strictEqual((await GuildSettingsService.get('g-never')).antiraid.enabled, false, 'nothing known: defaults');
    assert.ok(!GuildSettingsService.cache.has('g-never'), 'the fallback is not cached');
    let wrote = false;
    GuildSettingsService.initialize = async () => {};
    GuildSettingsService.container = { items: { upsert: async () => { wrote = true; } } };
    await assert.rejects(() => GuildSettingsService.update('g-safe', { lockdownState: { active: true } }));
    assert.strictEqual(wrote, false, 'no write over settings we could not read');
    GuildSettingsService.readDoc = readDoc;

    console.log('PASS: guild settings resolution');
}

run().catch(err => {
    console.error('FAIL:', err.message);
    process.exit(1);
});
