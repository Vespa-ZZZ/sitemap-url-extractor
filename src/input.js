import { publicUrl } from './fetch.js';
import { isoDate } from './sitemaps.js';

export class InputError extends Error {}

const escapeRegex = (literal) => literal.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');

function compileGlob(pattern) {
    const tokens = pattern.split(/(\*+)/);
    const fragment = (text, index) => {
        if (index % 2 === 0) return escapeRegex(text);
        return text.length === 1 ? '[^/]*' : '[\\s\\S]*';
    };
    if (tokens.length <= 3) {
        const regex = new RegExp('^' + tokens.map(fragment).join('') + '$');
        return (target) => regex.test(target);
    }

    // Evaluate each regex fragment at reachable offsets. Multiple wildcard
    // fragments cannot cause the regex engine to backtrack over each other.
    const literals = tokens.map((token, index) => index % 2 === 0 ? new RegExp(fragment(token, index), 'y') : null);
    return (target) => {
        const reachable = new Uint8Array(target.length + 1);
        reachable[0] = 1;
        for (let index = 0; index < tokens.length; index++) {
            const literal = literals[index];
            if (literal) {
                const width = tokens[index].length;
                if (!width) continue;
                for (let at = target.length; at >= 0; at--) {
                    if (at >= width && reachable[at - width]) {
                        literal.lastIndex = at - width;
                        reachable[at] = Number(literal.test(target));
                    } else {
                        reachable[at] = 0;
                    }
                }
            } else {
                const acrossSlashes = tokens[index].length > 1;
                for (let at = 1; at <= target.length; at++) {
                    if (acrossSlashes || target[at - 1] !== '/') reachable[at] |= reachable[at - 1];
                }
            }
        }
        return Boolean(reachable[target.length]);
    };
}

function readGlobs(input, key) {
    const value = input[key] === undefined ? [] : input[key];
    if (!Array.isArray(value) || value.length > 20 || value.some((glob) => typeof glob !== 'string' || !glob
        || glob.length > 200 || [...glob.matchAll(/\*+/g)].length > 10)) {
        throw new InputError(key + ' must contain at most 20 nonempty patterns, each up to 200 characters and 10 wildcards.');
    }
    return value.map((glob) => ({ path: glob.startsWith('/'), matches: compileGlob(glob) }));
}

export function readInput(input = {}) {
    input ??= {};
    const {
        startUrls, onlyNew = false, stateKey = 'default', maxUrls = 10_000, maxSitemaps = 200,
        includeExtensions = false, lastmodSince, requireLastmod = false,
    } = input;
    if (!Array.isArray(startUrls) || startUrls.length < 1 || startUrls.length > 100
        || startUrls.some((entry) => typeof entry !== 'string' || !entry.trim())) {
        throw new InputError('startUrls must contain between 1 and 100 nonempty strings.');
    }
    if ([onlyNew, includeExtensions, requireLastmod].some((value) => typeof value !== 'boolean')) {
        throw new InputError('onlyNew, includeExtensions and requireLastmod must be booleans.');
    }
    if (typeof stateKey !== 'string' || !/^[a-zA-Z0-9-]{1,63}$/.test(stateKey)) throw new InputError('Invalid stateKey.');
    if (!Number.isInteger(maxUrls) || maxUrls < 1 || maxUrls > 1_000_000) {
        throw new InputError('maxUrls must be an integer from 1 to 1,000,000.');
    }
    if (!Number.isInteger(maxSitemaps) || maxSitemaps < 1 || maxSitemaps > 1_000) {
        throw new InputError('maxSitemaps must be an integer from 1 to 1,000.');
    }
    const since = typeof lastmodSince === 'string' ? isoDate(lastmodSince.trim()) : null;
    if (lastmodSince !== undefined && !since) throw new InputError('lastmodSince must be a valid ISO date.');
    const timestamp = since ? Date.parse(since) : -Infinity;
    const include = readGlobs(input, 'includeGlobs');
    const exclude = readGlobs(input, 'excludeGlobs');

    function matches({ url, lastmod }) {
        if (url.length > 2048) return false;
        if (!lastmod ? requireLastmod : Date.parse(lastmod) < timestamp) return false;
        const match = (glob) => {
            if (!glob.path) return glob.matches(url);
            const parsed = new URL(url);
            return glob.matches(parsed.pathname + parsed.search);
        };
        return (!include.length || include.some(match)) && !exclude.some(match);
    }

    return { startUrls, onlyNew, stateKey, maxUrls, maxSitemaps, includeExtensions, matches };
}

export function startUrl(value) {
    const text = value.trim();
    return publicUrl(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : 'https://' + text);
}
