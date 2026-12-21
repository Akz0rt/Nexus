const assert = require('assert');
const { normalize, matchGames, cleanAliases } = require('../src/modules/games/search');

const games = [
    { id: 'cs', name: 'Counter-Strike 2', aliases: ['кс', 'контра'] },
    { id: 'val', name: 'Valorant', aliases: ['валик'] },
    { id: 'dl', name: 'Deadlock' },
    { id: 'poe', name: 'Path of Exile 2' },
    { id: 'tarkov', name: 'Escape from Tarkov', aliases: ['тарков'] },
    { id: 'ee', name: 'Ёлки-палки' }
];
const ids = q => matchGames(games, q).map(g => g.id);

assert.strictEqual(normalize(' Counter-Strike 2. '), 'counterstrike2');
assert.strictEqual(normalize('Ёлка'), 'елка');

assert.deepStrictEqual(ids(''), games.map(g => g.id), 'empty query → everything, in order');
assert.deepStrictEqual(ids('VAL'), ['val'], 'case');
assert.deepStrictEqual(ids('cs2'), ['cs'], 'initials with the number');
assert.deepStrictEqual(ids('cs'), ['cs'], 'initials');
assert.deepStrictEqual(ids('counterstrike'), ['cs'], 'dashes and spaces ignored');
assert.deepStrictEqual(ids('strike 2'), ['cs'], 'middle of the name');
assert.deepStrictEqual(ids('кс'), ['cs'], 'alias');
assert.deepStrictEqual(ids('Тарк'), ['tarkov'], 'alias prefix');
assert.deepStrictEqual(ids('елки'), ['ee'], 'ё = е');
assert.deepStrictEqual(ids('2'), ['cs', 'poe'], 'several matches keep the catalog order');
assert.deepStrictEqual(ids('e'), ['tarkov', 'cs', 'dl', 'poe'], 'name starts first, then the rest');
assert.deepStrictEqual(ids('zzz'), []);
assert.deepStrictEqual(ids('---'), games.map(g => g.id), 'nothing searchable → everything');

// Aliases from the panel: a list or one comma string; trimmed, deduped, capped
assert.deepStrictEqual(cleanAliases(' кс, контра ,,КС, cs2 '), ['кс', 'контра', 'cs2']);
assert.deepStrictEqual(cleanAliases(['a', ' b ']), ['a', 'b']);
assert.deepStrictEqual(cleanAliases(undefined), []);
assert.strictEqual(cleanAliases('x'.repeat(31)), null, 'an alias over 30 chars');
assert.strictEqual(cleanAliases(Array.from({ length: 11 }, (_, i) => `a${i}`)), null, 'over 10 aliases');
assert.strictEqual(cleanAliases(42), null);

console.log('game-search: ok');
