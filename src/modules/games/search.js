/**
 * Game search for /play suggestions and the picker: case and ё/е don't matter, spaces and
 * punctuation are skipped («cs2» → «CS 2»), first letters of the words count («cs» →
 * Counter-Strike), and moderators can add other names («кс, контра»).
 */
const MAX_ALIASES = 10;
const MAX_ALIAS_LENGTH = 30;

function normalize(value) {
    return String(value ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, '');
}

/** «Counter-Strike 2» → «cs2» */
function initials(value) {
    return String(value ?? '').toLowerCase().replace(/ё/g, 'е')
        .split(/[^\p{L}\p{N}]+/u).filter(Boolean)
        .map(word => (/^\p{N}+$/u.test(word) ? word : word[0])).join('');
}

/** 0: a name starts with the query · 1: found inside a name or by initials · null: no match */
function rankOf(game, query) {
    const names = [game.name, ...(game.aliases || [])];
    if (names.some(name => normalize(name).startsWith(query))) return 0;
    if (names.some(name => normalize(name).includes(query) || initials(name).startsWith(query))) return 1;
    return null;
}

/** Matching games, best first; the catalog order within one rank. An empty query → all */
function matchGames(games, query) {
    const needle = normalize(query);
    if (!needle) return games.slice();
    return games
        .map((game, index) => ({ game, index, rank: rankOf(game, needle) }))
        .filter(entry => entry.rank !== null)
        .sort((a, b) => a.rank - b.rank || a.index - b.index)
        .map(entry => entry.game);
}

/** Other names from the panel: a list or a comma string → trimmed unique list, null if invalid */
function cleanAliases(value) {
    if (value === undefined || value === null || value === '') return [];
    const list = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : null;
    if (!list || list.some(item => typeof item !== 'string')) return null;
    const out = [];
    for (const raw of list) {
        const alias = raw.trim();
        if (!alias) continue;
        if (alias.length > MAX_ALIAS_LENGTH) return null;
        if (!out.some(other => other.toLowerCase() === alias.toLowerCase())) out.push(alias);
    }
    return out.length > MAX_ALIASES ? null : out;
}

module.exports = { normalize, initials, matchGames, cleanAliases, MAX_ALIASES, MAX_ALIAS_LENGTH };
