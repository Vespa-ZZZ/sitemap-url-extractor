import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { MAX_BODY_BYTES } from '../src/fetch.js';
import { readInput } from '../src/input.js';
import { run } from '../src/run.js';

const ORIGIN = 'https://example.org';
const DNS = [{ address: '93.184.216.34', family: 4 }];
const readFixture = (name) => readFileSync(new URL('fixtures/' + name, import.meta.url), 'utf8');
const xml = readFixture('urlset.xml');
const index = readFixture('index.xml');
const plain = readFixture('urls.txt');
const absent = () => new Response(null, { status: 404 });
const redirect = (location) => new Response(null, { status: 302, headers: { location } });
const urlset = (...paths) => '<urlset>' + paths.map((path) => '<url><loc>' + ORIGIN + path + '</loc></url>').join('') + '</urlset>';
const sitemapIndex = (...urls) => '<sitemapindex>'
    + urls.map((url) => '<sitemap><loc>' + url + '</loc></sitemap>').join('') + '</sitemapindex>';

async function exercise({
    input = {}, routes = {}, budget = Infinity, history = new Map(), lookup = async () => DNS,
    resultLimit = Infinity, unmetered = false, stateWriteError, budgetError = false,
} = {}) {
    const calls = [];
    const pushes = [];
    const rows = [];
    const metadata = new Map();
    let time = 0;
    let fail;
    let exited = false;
    const actor = {
        async init() {},
        async getInput() { return { startUrls: [ORIGIN + '/main.xml'], ...input }; },
        getChargingManager() {
            return {
                getPricingInfo: () => ({ isPayPerEvent: !unmetered }),
                calculateMaxEventChargeCountWithinLimit(event) {
                    assert.equal(event, 'apify-default-dataset-item');
                    if (budgetError) throw new Error('Unavailable');
                    return budget;
                },
            };
        },
        async pushData(items, event) {
            assert.equal(event, undefined);
            assert.ok(items.length > 0 && items.length <= 1000 && items.length <= budget);
            pushes.push(items.length);
            const saved = Math.min(items.length, resultLimit);
            rows.push(...items.slice(0, saved));
            budget -= saved;
            return { chargedCount: unmetered ? 0 : saved, eventChargeLimitReached: budget === 0 || saved < items.length };
        },
        async openKeyValueStore(name) {
            assert.equal(name, 'sitemap-url-extractor-state');
            return {
                getValue: async (key) => history.get(key),
                setValue: async (key, value) => {
                    if (stateWriteError?.(key, value)) throw new Error('State write interrupted');
                    if (value === null) history.delete(key);
                    else history.set(key, structuredClone(value));
                },
            };
        },
        async setValue(key, value) { metadata.set(key, value); },
        async fail(message) { fail = message; },
        async exit() { exited = true; },
    };
    const fetchImpl = async (url, init) => {
        assert.equal(init.method, 'GET');
        assert.equal(init.redirect, 'manual');
        assert.equal(init.headers['User-Agent'], 'sitemap-url-extractor/1.0 (+https://apify.com)');
        assert.ok(init.signal instanceof AbortSignal);
        calls.push({ url, time });
        const action = routes[url];
        return typeof action === 'function' ? action() : action === undefined ? absent() : new Response(action);
    };
    const summary = await run({ actor, fetchImpl, lookup, now: () => time, sleep: async (wait) => { time += wait; } });
    assert.equal(summary, metadata.get('RUN_SUMMARY'));
    assert.equal(exited, !fail);
    return { summary, rows, pushes, history, requests: calls.map(({ url }) => url), calls, fail };
}

test('returns one row per valid URL from a prefixed urlset and normalizes lastmod', async () => {
    const { rows, summary } = await exercise({ routes: { [ORIGIN + '/main.xml']: xml } });
    assert.equal(rows.length, 4);
    assert.deepEqual(rows[0], {
        url: ORIGIN + '/docs/new?a=1&b=2',
        lastmod: '2026-11-28T00:30:00.000Z',
        changefreq: 'weekly', priority: 0.8, sitemap: ORIGIN + '/main.xml', site: 'example.org',
    });
    assert.equal(rows[1].lastmod, '2025-07-01T00:00:00.000Z');
    assert.match(rows[2].url, /no-date\?a=1&b=2$/);
    assert.equal(rows[2].lastmod, null);
    assert.equal(rows[3].lastmod, null);
    assert.equal(summary.sites[0].urlsFound, 5);
    assert.equal(summary.sites[0].urlsSaved, 4);
});

test('includes image, video, news, and hreflang extension data when requested', async () => {
    const { rows } = await exercise({
        input: { includeExtensions: true }, routes: { [ORIGIN + '/main.xml']: xml },
    });
    assert.deepEqual(rows[0].images, ['https://example.net/image.png']);
    assert.deepEqual(rows[0].videos, ['Sample &amp; title']);
    assert.deepEqual(rows[0].news, [{ title: 'Sample & news', publicationDate: '2026-11-21T00:00:00.000Z' }]);
    assert.deepEqual(rows[0].alternates, [{ href: ORIGIN + '/ja/docs/new?a=1&b=2', hreflang: 'ja' }]);
    assert.deepEqual(rows[1].images, []);
});

test('redacts raw and escaped emails from saved URLs and sitemap failures', async () => {
    const sitemap = ORIGIN + '/sitemap.xml?owner=desk%2540example.org';
    const failed = ORIGIN + '/failed.xml?owner=desk%40example.org';
    const item = ORIGIN + '/page%2Fdetails?owner=one@example.org';
    const image = ORIGIN + '/media/%C3%A9quipe%40example.org.png?contact=o%27hara%40example.net';
    const alternate = ORIGIN + '/other/%FF/desk%40example.org';
    const { rows, summary, requests } = await exercise({
        input: { includeExtensions: true, startUrls: [ORIGIN + '/main.xml', failed], includeGlobs: [item] },
        routes: {
            [ORIGIN + '/main.xml']: () => redirect(sitemap),
            [sitemap]: '<urlset xmlns:i="http://www.google.com/schemas/sitemap-image/1.1"'
                + ' xmlns:x="http://www.w3.org/1999/xhtml"><url><loc>' + item + '</loc>'
                + '<i:image><i:loc>' + image + '</i:loc></i:image>'
                + '<x:link rel="alternate" hreflang="ja" href="' + alternate + '"/></url></urlset>',
        },
    });
    assert.ok(requests.includes(sitemap));
    assert.equal(rows[0].url, ORIGIN + '/page%2Fdetails?owner=[email removed]');
    assert.equal(rows[0].sitemap, ORIGIN + '/sitemap.xml?owner=[email removed]');
    assert.deepEqual(rows[0].images, [ORIGIN + '/media/[email removed]?contact=[email removed]']);
    assert.deepEqual(rows[0].alternates, [{ hreflang: 'ja', href: ORIGIN + '/other/%FF/[email removed]' }]);
    assert.equal(summary.failures[0].sitemap, ORIGIN + '/failed.xml?owner=[email removed]');
    assert.doesNotMatch(JSON.stringify([rows, summary]), /@|%40|%2540/i);
});

test('follows index children, deduplicates requests and skips cross-domain and disallowed sitemaps', async () => {
    const compressed = gzipSync(urlset('/second', '/first'));
    const { rows, requests, summary } = await exercise({ routes: {
        [ORIGIN + '/robots.txt']: 'User-agent: sitemap-url-extractor\nDisallow: /blocked.xml',
        [ORIGIN + '/main.xml']: index,
        [ORIGIN + '/first.xml']: urlset('/first'),
        'https://www.example.org/second.xml.gz': () => new Response(compressed),
    } });
    assert.deepEqual(rows.map(({ url }) => url), [ORIGIN + '/first', ORIGIN + '/second']);
    assert.deepEqual(requests, [
        ORIGIN + '/robots.txt', ORIGIN + '/main.xml', ORIGIN + '/first.xml',
        'https://www.example.org/robots.txt', 'https://www.example.org/second.xml.gz',
    ]);
    assert.deepEqual(summary.sites[0], {
        site: 'example.org', sitemapsRead: 3, sitemapsSkipped: 3, sitemapsFailed: 0,
        urlsFound: 3, urlsSaved: 2, stopReason: null,
    });
});

test('rejects an indexed sitemap redirect outside the start domain before contacting it', async () => {
    const { requests, summary } = await exercise({ routes: {
        [ORIGIN + '/main.xml']: sitemapIndex(ORIGIN + '/first.xml'),
        [ORIGIN + '/first.xml']: () => redirect('https://example.net/outside.xml'),
    } });
    assert.deepEqual(requests, [ORIGIN + '/robots.txt', ORIGIN + '/main.xml', ORIGIN + '/first.xml']);
    assert.equal(summary.sites[0].sitemapsSkipped, 1);
    assert.match(summary.failures[0].error, /outside the start domain/);
});

test('fetches convergent redirects only once and aggregates multiple starts on the same host', async () => {
    const { rows, requests, summary } = await exercise({
        input: { startUrls: [ORIGIN + '/one.xml', ORIGIN + '/two.xml', ORIGIN + '/main.xml'] },
        routes: {
            [ORIGIN + '/one.xml']: () => redirect('/main.xml'),
            [ORIGIN + '/two.xml']: () => redirect('/main.xml'),
            [ORIGIN + '/main.xml']: urlset('/only'),
        },
    });
    assert.deepEqual(requests, [ORIGIN + '/robots.txt', ORIGIN + '/one.xml', ORIGIN + '/main.xml', ORIGIN + '/two.xml']);
    assert.deepEqual(rows.map(({ sitemap }) => sitemap), [ORIGIN + '/main.xml']);
    assert.equal(summary.sites.length, 1);
    assert.equal(summary.sites[0].sitemapsSkipped, 2);
});

test('traverses indexes breadth-first and stops past depth four', async () => {
    const routes = { [ORIGIN + '/main.xml']: sitemapIndex(ORIGIN + '/1.xml') };
    for (let depth = 1; depth <= 4; depth++) {
        routes[ORIGIN + '/' + depth + '.xml'] = sitemapIndex(ORIGIN + '/' + (depth + 1) + '.xml');
    }
    const { requests, summary } = await exercise({ routes });
    assert.equal(requests.length, 6);
    assert.equal(requests.includes(ORIGIN + '/5.xml'), false);
    assert.equal(summary.sites[0].sitemapsRead, 5);
    assert.equal(summary.sites[0].sitemapsSkipped, 1);
});

test('reads a gzip file whose signature is split across stream chunks', async () => {
    const gz = gzipSync(urlset('/compressed'));
    const { rows } = await exercise({
        input: { startUrls: [ORIGIN + '/main.xml.gz'] },
        routes: { [ORIGIN + '/main.xml.gz']: () => new Response(new ReadableStream({
            start(controller) {
                controller.enqueue(gz.subarray(0, 1));
                controller.enqueue(gz.subarray(1));
                controller.close();
            },
        })) },
    });
    assert.deepEqual(rows.map(({ url }) => url), [ORIGIN + '/compressed']);
});

test('aborts gzip expansion at the uncompressed size limit', async () => {
    const gz = gzipSync(Buffer.alloc(MAX_BODY_BYTES + 1, 32));
    const { rows, summary } = await exercise({ routes: { [ORIGIN + '/main.xml']: () => new Response(gz) } });
    assert.ok(gz.length < 100_000);
    assert.deepEqual(rows, []);
    assert.equal(summary.sites[0].sitemapsFailed, 1);
    assert.match(summary.failures[0].error, /exceeds the size limit/);
});

test('caps plain sitemap bodies and honours the declared limit before reading a large body', async () => {
    for (const response of [
        () => new Response(new Uint8Array(MAX_BODY_BYTES + 1)),
        () => new Response('<urlset/>', { headers: { 'Content-Length': String(MAX_BODY_BYTES + 1) } }),
    ]) {
        const { rows, summary } = await exercise({ routes: { [ORIGIN + '/main.xml']: response } });
        assert.deepEqual(rows, []);
        assert.match(summary.failures[0].error, /exceeds the size limit/);
    }
});

test('reads text sitemaps and preserves literal query ampersands', async () => {
    const { rows } = await exercise({
        input: { startUrls: [ORIGIN + '/plain.txt'] }, routes: { [ORIGIN + '/plain.txt']: plain },
    });
    assert.deepEqual(rows.map(({ url }) => url), [ORIGIN + '/alpha', ORIGIN + '/beta?x=1&y=2', ORIGIN + '/gamma']);
    assert.ok(rows.every(({ lastmod, priority }) => lastmod === null && priority === null));
});

test('discovers robots Sitemap directives and honours exact UA, longest rules and crawl delay', async () => {
    const robots = [
        'User-agent: *', 'Disallow: /',
        'User-agent: sitemap-url', 'Disallow: /',
        'User-agent: sitemap-url-extractor', 'Disallow: /maps', 'Allow: /maps/open.xml$', 'Crawl-delay: 3',
        'Sitemap: ' + ORIGIN + '/maps/closed.xml', 'sItEmAp: ' + ORIGIN + '/maps/open.xml',
    ].join('\n');
    const { rows, summary, calls } = await exercise({
        input: { startUrls: ['example.org'] },
        routes: { [ORIGIN + '/robots.txt']: robots, [ORIGIN + '/maps/open.xml']: urlset('/open') },
    });
    assert.deepEqual(calls, [
        { url: ORIGIN + '/robots.txt', time: 0 }, { url: ORIGIN + '/maps/open.xml', time: 3000 },
    ]);
    assert.equal(rows.length, 1);
    assert.equal(summary.sites[0].sitemapsSkipped, 1);
});

test('falls back from a malformed default to sitemap_index.xml and enforces host delay', async () => {
    const { rows, summary, calls } = await exercise({
        input: { startUrls: [ORIGIN + '/'] },
        routes: {
            [ORIGIN + '/robots.txt']: () => new Response(null, { status: 410 }),
            [ORIGIN + '/sitemap.xml']: '<urlset><url></urlset>',
            [ORIGIN + '/sitemap_index.xml']: sitemapIndex(ORIGIN + '/main.xml'),
            [ORIGIN + '/main.xml']: urlset('/through-index'),
        },
    });
    assert.equal(summary.sites[0].sitemapsFailed, 1);
    assert.equal(rows[0].url, ORIGIN + '/through-index');
    assert.deepEqual(calls.map(({ time }) => time), [0, 2000, 4000, 6000]);
});

test('does not probe the fallback index after the first default sitemap parses', async () => {
    const { requests } = await exercise({
        input: { startUrls: ['example.org'] }, routes: { [ORIGIN + '/sitemap.xml']: '<urlset/>' },
    });
    assert.deepEqual(requests, [ORIGIN + '/robots.txt', ORIGIN + '/sitemap.xml']);
});

test('skips sites with a robots error and continues with other sites', async () => {
    const { requests, summary } = await exercise({
        input: { startUrls: [ORIGIN, 'https://example.net/'] }, routes: {
            [ORIGIN + '/robots.txt']: () => new Response(null, { status: 403 }),
            'https://example.net/sitemap.xml': urlset('/allowed'),
        },
    });
    assert.deepEqual(requests, [ORIGIN + '/robots.txt', 'https://example.net/robots.txt', 'https://example.net/sitemap.xml']);
    assert.equal(summary.sites[0].stopReason, 'robotsUnavailable');
    assert.equal(summary.sites[1].urlsSaved, 1);
});

test('refuses DTD and ENTITY declarations', async () => {
    for (const declaration of ['<!DOCTYPE urlset>', '<!ENTITY sample "ignored">']) {
        const { rows, summary } = await exercise({ routes: { [ORIGIN + '/main.xml']: declaration + urlset('/never') } });
        assert.equal(rows.length, 0);
        assert.match(summary.failures[0].error, /DTDs and entities/);
    }
});

test('recognizes XML record boundaries around comments, CDATA, and quoted markup', async () => {
    const body = '<!-- <urlset/> -->'
        + '<s.v:urlset xmlns:s.v="http://www.sitemaps.org/schemas/sitemap/0.9">'
        + '<s.v:url/><s.v:url sample=">"><s.v:loc><![CDATA[https://example.org/sample?a=1&b=2]]>'
        + '</s.v:loc></s.v:url></s.v:urlset>';
    const valid = await exercise({ routes: { [ORIGIN + '/main.xml']: body } });
    assert.deepEqual(valid.rows.map(({ url }) => url), [ORIGIN + '/sample?a=1&b=2']);
    for (const invalid of ['<urlset/><other/>', '<urlset/>trailing', '<urlset><!-- unfinished']) {
        const { summary } = await exercise({ routes: { [ORIGIN + '/main.xml']: invalid } });
        assert.equal(summary.sites[0].sitemapsFailed, 1);
    }
});

test('anchors globs, escapes regex punctuation, distinguishes wildcard types, and lets exclusions win', async () => {
    const { rows } = await exercise({
        input: { includeGlobs: ['/docs/*', ORIGIN + '/other/**/a[1]*.html'], excludeGlobs: ['/docs/drafts/**'] },
        routes: { [ORIGIN + '/main.xml']: urlset('/docs/item', '/prefix/docs/item', '/docs/deep/item',
            '/other/nested/inner/a[1]x.html', '/other/nested/inner/a1x.html', '/other/nested/inner/a[1]x.html.old') },
    });
    assert.deepEqual(rows.map(({ url }) => url), [ORIGIN + '/docs/item', ORIGIN + '/other/nested/inner/a[1]x.html']);
    const { rows: excluded } = await exercise({
        input: { includeGlobs: ['/docs/**'], excludeGlobs: ['/docs/drafts/**'] },
        routes: { [ORIGIN + '/main.xml']: xml },
    });
    assert.equal(excluded.some(({ url }) => url.includes('/drafts/')), false);
});

test('bounds patterns and the URL matched by either glob list', async () => {
    const boundary = '/a' + '**a'.repeat(10) + 'b'.repeat(168);
    for (const key of ['includeGlobs', 'excludeGlobs']) {
        const input = (glob) => readInput({ startUrls: [ORIGIN], [key]: [glob] });
        assert.doesNotThrow(() => input(boundary));
        assert.throws(() => input(boundary + 'a'), /200 characters/);
        assert.throws(() => input('/*a' + '**a'.repeat(10)), /10 wildcards/);
    }
    const path = '/' + 'a'.repeat(2048 - ORIGIN.length - 1);
    const { rows } = await exercise({
        input: { includeGlobs: ['/a**'] },
        routes: { [ORIGIN + '/main.xml']: urlset(path, path + 'a') },
    });
    assert.deepEqual(rows.map(({ url }) => url), [ORIGIN + path]);
});

test('filters lastmod inclusively and keeps missing or invalid dates unless required', async () => {
    const routes = { [ORIGIN + '/main.xml']: xml };
    const filter = { lastmodSince: '2026-11-28T00:30:00Z' };
    const { rows } = await exercise({ input: filter, routes });
    assert.equal(rows.length, 3);
    const { rows: required } = await exercise({ input: { ...filter, requireLastmod: true }, routes });
    assert.deepEqual(required.map(({ url }) => url), [ORIGIN + '/docs/new?a=1&b=2']);
});

test('monitoring remembers only the budget-limited saved URLs across runs', async () => {
    const input = { onlyNew: true, stateKey: 'watch', startUrls: [ORIGIN + '/text.txt'] };
    const routes = { [ORIGIN + '/text.txt']: plain };
    const first = await exercise({ input, routes, budget: 1 });
    const second = await exercise({ input, routes, history: first.history, unmetered: true });
    assert.deepEqual(first.pushes, [1]);
    assert.equal(first.summary.stopReason, 'spendingLimit');
    assert.deepEqual(second.rows.map(({ url, isNew }) => [url, isNew]), [[ORIGIN + '/beta?x=1&y=2', true], [ORIGIN + '/gamma', true]]);
    assert.equal(second.summary.stopReason, null);
    assert.equal((await exercise({ input, routes, history: second.history })).rows.length, 0);
});

test('monitoring writes the SDK-confirmed prefix when a dataset push is partially saved', async () => {
    const input = { onlyNew: true };
    const routes = { [ORIGIN + '/main.xml']: urlset('/one', '/two', '/three') };
    const first = await exercise({ input, routes, resultLimit: 1 });
    assert.deepEqual(first.pushes, [3]);
    assert.equal(first.summary.stopReason, 'spendingLimit');
    const second = await exercise({ input, routes, history: first.history });
    assert.deepEqual(second.rows.map(({ url }) => url), [ORIGIN + '/two', ORIGIN + '/three']);
});

test('monitoring recovers a page committed before its head write was interrupted', async () => {
    const input = { onlyNew: true };
    const routes = { [ORIGIN + '/main.xml']: urlset('/one') };
    const first = await exercise({ input, routes, stateWriteError: (key) => key.endsWith('-head') });
    assert.equal(first.rows.length, 1);
    assert.equal(first.summary.stopReason, 'runError');
    const second = await exercise({ input, routes, history: first.history });
    assert.equal(second.rows.length, 0);
});

test('refuses private IP answers, local and IP literals, and public suffix starts', async () => {
    const { requests, summary } = await exercise({
        input: { startUrls: ['127.0.0.1', 'http://[::1]/sitemap.xml', 'localhost', 'co.uk', 'https://example.org:8443/'] },
    });
    assert.deepEqual(requests, []);
    assert.equal(summary.failures.length, 5);
    assert.match(summary.failures[3].error, /registrable public domain/);
    const rebound = await exercise({ lookup: async () => [...DNS, { address: '192.168.1.1', family: 4 }] });
    assert.deepEqual(rebound.requests, []);
    assert.match(rebound.summary.failures[0].error, /private or local/);
});

test('rechecks DNS per hop and checks a redirected host robots rules', async () => {
    const routes = {
        [ORIGIN + '/main.xml']: () => redirect('https://example.net/public.xml'),
        'https://example.net/robots.txt': 'User-agent: *\nDisallow: /public.xml',
    };
    const denied = await exercise({ routes });
    assert.deepEqual(denied.requests, [ORIGIN + '/robots.txt', ORIGIN + '/main.xml', 'https://example.net/robots.txt']);
    assert.equal(denied.summary.sites[0].sitemapsSkipped, 1);
    const rebound = await exercise({
        routes, lookup: async (host) => host === 'example.net' ? [{ address: '::1', family: 6 }] : DNS,
    });
    assert.deepEqual(rebound.requests, [ORIGIN + '/robots.txt', ORIGIN + '/main.xml']);
    assert.match(rebound.summary.failures[0].error, /private or local/);
});

test('enforces sitemap traversal and result caps separately', async () => {
    const routes = {
        [ORIGIN + '/main.xml']: sitemapIndex(ORIGIN + '/1.xml', ORIGIN + '/2.xml'),
        [ORIGIN + '/1.xml']: urlset('/one', '/two'),
    };
    const sitemapCap = await exercise({ routes, input: { maxSitemaps: 2 } });
    assert.equal(sitemapCap.summary.stopReason, 'maxSitemaps');
    assert.deepEqual(sitemapCap.requests, [ORIGIN + '/robots.txt', ORIGIN + '/main.xml', ORIGIN + '/1.xml']);
    const urlCap = await exercise({ routes, input: { maxUrls: 1 } });
    assert.equal(urlCap.summary.stopReason, 'maxUrls');
    assert.equal(urlCap.rows.length, 1);
});

test('rejects a sitemap beyond 50,000 XML or text entries', async () => {
    const xml = '<urlset>' + '<url/>'.repeat(50_001) + '</urlset>';
    const text = (ORIGIN + '/row\n').repeat(50_001);
    for (const body of [xml, text]) {
        const { summary, rows } = await exercise({ routes: { [ORIGIN + '/main.xml']: body } });
        assert.deepEqual(rows, []);
        assert.match(summary.failures[0].error, /50,000 entry limit/);
    }
});

test('prechecks charging with 1,000-row batches and cuts the last push to the remaining budget', async () => {
    const paths = Array.from({ length: 1251 }, (_, index) => '/row-' + index);
    const { rows, pushes, summary } = await exercise({
        budget: 1003, routes: { [ORIGIN + '/main.xml']: urlset(...paths) },
    });
    assert.equal(rows.length, 1003);
    assert.deepEqual(pushes, [1000, 3]);
    assert.equal(summary.stopReason, 'spendingLimit');
    assert.equal(summary.sites[0].stopReason, 'spendingLimit');
    const zero = await exercise({ budget: 0 });
    assert.deepEqual(zero.requests, []);
    assert.deepEqual(zero.pushes, []);
    assert.equal(zero.summary.stopReason, 'spendingLimit');
    const unknown = await exercise({ budgetError: true });
    assert.deepEqual(unknown.pushes, []);
    assert.equal(unknown.summary.stopReason, 'runError');
});

test('an explicit zero PPE limit prevents requests and saves when the SDK reports Infinity', async (t) => {
    const key = 'ACTOR_MAX_TOTAL_CHARGE_USD';
    const previous = process.env[key];
    t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
    });
    process.env[key] = '0';
    const { requests, pushes, summary } = await exercise({ routes: { [ORIGIN + '/main.xml']: urlset('/one') } });
    assert.deepEqual(requests, []);
    assert.deepEqual(pushes, []);
    assert.equal(summary.stopReason, 'spendingLimit');
});

test('caps failure details at 200 while retaining complete counts', async () => {
    const invalid = Array.from({ length: 210 }, () => 'file:///synthetic.xml');
    const { summary } = await exercise({ routes: { [ORIGIN + '/main.xml']: sitemapIndex(...invalid) } });
    assert.equal(summary.failures.length, 200);
    assert.equal(summary.sites[0].sitemapsFailed, 210);
});
