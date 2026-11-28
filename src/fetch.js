import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createGunzip } from 'node:zlib';
import { parse } from 'tldts';
import { Agent, fetch as undiciFetch } from 'undici';
import { isAllowed, parseRobots } from './robots.js';

const ROBOTS_AGENT = 'sitemap-url-extractor';
const USER_AGENT = 'sitemap-url-extractor/1.0 (+https://apify.com)';
const MAX_WAIT_MS = 120_000;
const DNS_OPTIONS = { all: true, order: 'verbatim' };
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const MAX_BODY_BYTES = 50 * 1024 * 1024;
const GZIP_OVERHEAD_BYTES = 1024 * 1024;

export class SitemapSkip extends Error {}

export function registrableDomain(host) {
    const parsed = parse(host, { allowPrivateDomains: true });
    return parsed.isIcann || parsed.isPrivate ? parsed.domain : null;
}

export function publicUrl(value) {
    if (typeof value !== 'string' || /[\u0000-\u0020\u007f\\]/.test(value)
        || !/^https?:\/\//i.test(value)) throw new Error('A full HTTP(S) URL is required');
    const url = URL.parse(value);
    if (!url) throw new Error('Invalid URL');
    if (url.username || url.password) throw new Error('URL credentials are not allowed');
    if (url.port && !['80', '443'].includes(url.port)) throw new Error('Only ports 80 and 443 are allowed');
    const host = url.hostname.toLowerCase().replace(/^\[|\]$|\.$/g, '');
    if (isIP(host) || host === 'localhost' || /\.(?:localhost|local|internal|home\.arpa)$/.test(host)) {
        throw new Error('IP literals and local addresses are not allowed');
    }
    if (host.length > 253 || !registrableDomain(host) || host.split('.')
        .some((label) => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))) {
        throw new Error('A registrable public domain is required');
    }
    url.hostname = host;
    url.hash = '';
    return url;
}

const v4ToInt = (ip) => ip.split('.').reduce((value, octet) => value * 256 + Number(octet), 0);
const V4_BLOCKED = [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
    ['203.0.113.0', 24], ['224.0.0.0', 3],
].map(([address, bits]) => [v4ToInt(address), 32 - bits]);

export function isPrivateIp(address) {
    const family = isIP(address);
    if (family === 4) {
        const value = v4ToInt(address);
        return V4_BLOCKED.some(([base, shift]) => (value >>> shift) === (base >>> shift));
    }
    if (family !== 6) return true;
    // Permit global unicast outside transition mechanisms and special-use allocations.
    const [first, second] = address.split(':', 2).map((word) => parseInt(word || '0', 16));
    return (first & 0xe000) !== 0x2000 || first === 0x2002
        || (first === 0x2001 && (second < 0x200 || second === 0xdb8))
        || (first === 0x3fff && second < 0x1000);
}

async function publicAddresses(lookup, hostname) {
    const addresses = await lookup(hostname, DNS_OPTIONS).catch(() => { throw new Error('DNS lookup failed'); });
    if (!addresses.length || addresses.some(({ address }) => isPrivateIp(address))) {
        throw new Error('DNS resolves to a private or local address');
    }
    return addresses;
}

// The agent checks the addresses used by the actual connection as well as the per-hop preflight.
function connectionLookup(lookup) {
    return (hostname, options, callback) => {
        publicAddresses(lookup, hostname).then((addresses) => {
            if (options?.all) callback(null, addresses);
            else callback(null, addresses[0].address, addresses[0].family);
        }, callback);
    };
}

function withinTimeout(promise, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
}

function retryAfterMs(headers, now) {
    const value = headers.get('retry-after')?.trim();
    if (!value) return 0;
    if (/^\d+$/.test(value)) return Number(value) * 1000;
    const deadline = Date.parse(value);
    return Number.isFinite(deadline) ? Math.max(0, deadline - now()) : 0;
}

function decodeBody(buffer) {
    const [first, second] = buffer;
    if ((first === 0xff && second === 0xfe) || (first === 0x3c && second === 0)) {
        return new TextDecoder('utf-16le').decode(buffer);
    }
    if ((first === 0xfe && second === 0xff) || (first === 0 && second === 0x3c)) {
        return new TextDecoder('utf-16be').decode(buffer);
    }
    const encoding = /^<\?xml\s[^?]*\bencoding\s*=\s*(['"])([a-z][\w.-]*)\1/i
        .exec(buffer.toString('latin1', 0, 256))?.[2];
    if (!encoding) return buffer.toString('utf8');
    try {
        return new TextDecoder(encoding).decode(buffer);
    } catch {
        throw new Error('Unsupported XML encoding');
    }
}

async function readBody(response, limit, label, signal) {
    const tooLarge = () => new Error(label + ' exceeds the size limit');
    const canGzip = label === 'Sitemap';
    const contentEncoding = response.headers.get('content-encoding')?.trim().toLowerCase();
    const declared = contentEncoding && contentEncoding !== 'identity' ? 0 : Number(response.headers.get('content-length'));
    if (declared > limit + (canGzip ? GZIP_OVERHEAD_BYTES : 0)) throw tooLarge();
    if (!response.body) return '';
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    function append(chunk) {
        length += chunk.byteLength;
        if (length > limit) throw tooLarge();
        chunks.push(chunk);
    }

    try {
        let first;
        do {
            first = await reader.read();
        } while (!first.done && !first.value.byteLength);
        if (first.done) return '';
        const prefix = [first.value];
        if (first.value.byteLength < 2) {
            let bytes = first.value.byteLength;
            while (bytes < 2) {
                const next = await reader.read();
                if (next.done) break;
                bytes += next.value.byteLength;
                if (next.value.byteLength) prefix.push(next.value);
            }
        }
        const gzip = canGzip && prefix[0][0] === 0x1f
            && (prefix[0][1] ?? prefix[1]?.[0]) === 0x8b;
        if (!gzip && declared > limit) throw tooLarge();
        async function* input() {
            let bytes = 0;
            const limitWithOverhead = limit + (gzip ? GZIP_OVERHEAD_BYTES : 0);
            for (const value of prefix) {
                bytes += value.byteLength;
                if (bytes > limitWithOverhead) throw tooLarge();
                yield value;
            }
            for (;;) {
                const { done, value } = await reader.read();
                if (done) return;
                bytes += value.byteLength;
                if (bytes > limitWithOverhead) throw tooLarge();
                yield value;
            }
        }

        if (gzip) {
            const cancel = () => { void reader.cancel().catch(() => {}); };
            const gunzip = createGunzip().once('error', cancel);
            await pipeline(Readable.from(input(), { objectMode: false }), gunzip, new Writable({
                write(chunk, _encoding, callback) {
                    try {
                        append(chunk);
                        callback();
                    } catch (error) {
                        cancel();
                        callback(error);
                    }
                },
            }), { signal });
        } else {
            for await (const chunk of input()) append(chunk);
        }
        const body = Buffer.concat(chunks, length);
        return label === 'robots.txt' ? body.toString('utf8') : decodeBody(body);
    } finally {
        reader.releaseLock();
    }
}

function redirectUrl(url, response, hop) {
    if (!REDIRECT_STATUSES.has(response.status)) return null;
    const location = response.headers.get('location');
    if (!location) throw new Error('Redirect without a location');
    if (hop >= 5) throw new Error('Too many redirects');
    const next = URL.parse(location, url);
    if (!next) throw new Error('Invalid redirect URL');
    return publicUrl(next.href);
}

export function makeClient({ fetchImpl, lookup = dnsLookup, sleep = delay, now = Date.now } = {}) {
    const dispatcher = fetchImpl ? null : new Agent({ connect: { lookup: connectionLookup(lookup) } });
    const fetch = fetchImpl ?? ((url, init) => undiciFetch(url, { ...init, dispatcher }));
    const hosts = new Map();
    const robots = new Map();

    function hostState(host) {
        if (!hosts.has(host)) {
            hosts.set(host, { queue: Promise.resolve(), lastStart: -Infinity, holdUntil: 0, interval: 2000 });
        }
        return hosts.get(host);
    }

    function exchange(url, robotsHost) {
        const state = hostState(url.hostname);
        const request = state.queue.then(async () => {
            if (state.blocked) throw new Error(state.blocked);
            const wait = Math.max(state.lastStart + state.interval, state.holdUntil) - now();
            if (wait > 0) await sleep(wait);
            const signal = AbortSignal.timeout(20_000);
            let response;
            try {
                await withinTimeout(publicAddresses(lookup, url.hostname), signal);
                state.lastStart = now();
                const accept = robotsHost ? 'text/plain' : 'application/xml, text/xml, text/plain, application/gzip, */*';
                response = await fetch(url.href, {
                    method: 'GET', redirect: 'manual', signal,
                    headers: { 'User-Agent': USER_AGENT, Accept: accept },
                }).catch(() => { throw new Error('Network request failed'); });
                const retryAfter = retryAfterMs(response.headers, now);
                if (retryAfter > MAX_WAIT_MS) {
                    state.blocked = 'Retry-After exceeds 120 seconds';
                    throw new Error(state.blocked);
                }
                state.holdUntil = Math.max(state.holdUntil, now() + retryAfter);
                if (robotsHost && response.status === 200) {
                    const text = await readBody(response, 512 * 1024, 'robots.txt', signal);
                    if (/\b(?:text\/html|application\/xhtml\+xml)\b/i.test(response.headers.get('content-type') ?? '')
                        || /^\s*</.test(text)) throw new Error('robots.txt returned HTML');
                    const { rules, crawlDelayMs, sitemaps } = parseRobots(text, ROBOTS_AGENT);
                    if (crawlDelayMs > MAX_WAIT_MS) throw new Error('robots.txt Crawl-delay exceeds 120 seconds');
                    state.interval = Math.max(state.interval, crawlDelayMs);
                    const original = hostState(robotsHost);
                    original.interval = Math.max(original.interval, crawlDelayMs);
                    return { response, robotsFile: { rules, sitemaps } };
                }
                if (!robotsHost && response.ok && ![204, 205, 206].includes(response.status)) {
                    const body = await readBody(response, MAX_BODY_BYTES, 'Sitemap', signal);
                    if (!body.trim()) throw new Error('Empty response');
                    return { response, body };
                }
                return { response };
            } catch (error) {
                if (signal.aborted) throw new Error('Request timeout');
                throw error;
            } finally {
                await response?.body?.cancel().catch(() => {});
            }
        });
        state.queue = request.then(() => {}, () => {});
        return request;
    }

    async function readRobots(url) {
        let current = new URL('/robots.txt', url);
        for (let hop = 0; ; hop++) {
            const { response, robotsFile } = await exchange(current, url.hostname);
            if (robotsFile) return robotsFile;
            if (response.status === 404 || response.status === 410) return { rules: [], sitemaps: [] };
            const next = redirectUrl(current, response, hop);
            if (!next) throw new Error('robots.txt unavailable (HTTP ' + response.status + ')');
            if (next.hostname !== url.hostname) throw new Error('robots.txt redirects outside its host');
            current = next;
        }
    }

    function robotsFor(url) {
        if (!robots.has(url.origin)) {
            robots.set(url.origin, readRobots(url).catch((error) => {
                hostState(url.hostname).blocked = error.message;
                throw new SitemapSkip(error.message);
            }));
        }
        return robots.get(url.origin);
    }

    return {
        async discover(start) {
            return (await robotsFor(publicUrl(start))).sitemaps;
        },
        async get(start, { domain, visit }) {
            let url = publicUrl(start);
            for (let hop = 0; ; hop++) {
                if (domain && registrableDomain(url.hostname) !== domain) {
                    throw new SitemapSkip('Indexed sitemap is outside the start domain');
                }
                if (!visit(url.href)) return null;
                const { rules } = await robotsFor(url);
                if (!isAllowed(rules, url.pathname + url.search)) throw new SitemapSkip('Blocked by robots.txt');
                const { response, body } = await exchange(url);
                if (body) return { url: url.href, body };
                const next = redirectUrl(url, response, hop);
                if (!next) throw new Error('Sitemap returned HTTP ' + response.status);
                url = next;
            }
        },
        async close() { await dispatcher?.destroy(); },
    };
}
