import { setTimeout as delay } from 'node:timers/promises';
import { makeClient, publicUrl, registrableDomain, SitemapSkip } from './fetch.js';
import { InputError, readInput, startUrl } from './input.js';
import { MonitorError, openMonitor, urlHash } from './monitor.js';
import { redactUrl } from './redact.js';
import { parseSitemap } from './sitemaps.js';

const ITEM_EVENT = 'apify-default-dataset-item';
const BATCH_ITEMS = 1_000;
const BATCH_BYTES = 8 * 1024 * 1024;
const MAX_DEPTH = 4;
const SITEMAP_PATH = /\.(?:xml(?:\.gz)?|txt)$/i;

function chargesLeft(actor) {
    const manager = actor.getChargingManager?.();
    const isPayPerEvent = manager?.getPricingInfo?.()?.isPayPerEvent;
    if (!manager || isPayPerEvent === false) return Infinity;
    // Apify SDK 3.8.0 treats an explicit zero limit as Infinity.
    const maxTotalChargeUsd = process.env.ACTOR_MAX_TOTAL_CHARGE_USD?.trim();
    if (isPayPerEvent === true && maxTotalChargeUsd && Number(maxTotalChargeUsd) === 0) return 0;
    const count = manager.calculateMaxEventChargeCountWithinLimit(ITEM_EVENT);
    if (count === Infinity) return Infinity;
    if (!Number.isFinite(count)) throw new Error('Invalid dataset budget');
    return Math.max(0, Math.floor(count));
}

function savedCount(charge, attempted) {
    const count = charge?.chargedCount;
    if ((count === undefined || count === 0) && !charge?.eventChargeLimitReached) return attempted;
    if (!Number.isInteger(count) || count < 0 || count > attempted) throw new Error('Invalid dataset charge response');
    return count;
}

function noteFailure(summary, site, sitemap, error) {
    if (summary.failures.length >= 200) return;
    summary.failures.push({ site, sitemap: redactUrl(sitemap), error: error.message.slice(0, 240) });
}

async function processRun({ actor, client, monitor, opts, summary }) {
    const requested = new Map();
    const starts = new Set();
    const sites = new Map();
    const seen = new Set();
    let attempts = 0;
    let totalSaved = 0;

    function stopReason() {
        if (chargesLeft(actor) <= 0) return 'spendingLimit';
        return totalSaved >= opts.maxUrls ? 'maxUrls' : null;
    }

    for (const value of opts.startUrls) {
        let start;
        try {
            start = startUrl(value);
        } catch (error) {
            noteFailure(summary, null, null, error);
            continue;
        }
        if (starts.has(start.href)) continue;
        starts.add(start.href);
        const site = start.hostname;
        const domain = registrableDomain(site);
        if (!sites.has(site)) {
            const entry = {
                site, sitemapsRead: 0, sitemapsSkipped: 0, sitemapsFailed: 0,
                urlsFound: 0, urlsSaved: 0, stopReason: null,
            };
            sites.set(site, entry);
            summary.sites.push(entry);
        }
        const stats = sites.get(site);
        let stopped = stopReason();
        if (stopped) {
            stats.stopReason = stopped;
            return stopped;
        }

        let history;
        let sitemapLimit = false;
        const queue = [];
        const queued = new Set();

        function enqueue(value, depth) {
            let url;
            try {
                url = publicUrl(value);
            } catch (error) {
                stats.sitemapsFailed++;
                noteFailure(summary, site, null, error);
                return null;
            }
            if (depth > MAX_DEPTH || (depth && registrableDomain(url.hostname) !== domain)
                || requested.has(url.href) || queued.has(url.href)) {
                stats.sitemapsSkipped++;
                return null;
            }
            if (attempts >= opts.maxSitemaps) {
                stats.sitemapsSkipped++;
                sitemapLimit = true;
                return null;
            }
            const entry = { url: url.href, depth };
            queue.push(entry);
            queued.add(entry.url);
            attempts++;
            return entry;
        }

        async function save(entries, sitemap) {
            stats.urlsFound += entries.length;
            let rows = [];
            let hashes = [];
            let bytes = 2;

            async function flush() {
                await monitor?.assertOwner();
                const budget = chargesLeft(actor);
                const resultSpace = opts.maxUrls - totalSaved;
                const count = Math.min(rows.length, resultSpace, budget);
                if (!count) return budget ? 'maxUrls' : 'spendingLimit';
                const cut = count < rows.length ? (budget <= resultSpace ? 'spendingLimit' : 'maxUrls') : null;
                // Apify adds the synthetic dataset event automatically.
                const charge = await actor.pushData(rows.slice(0, count));
                const saved = savedCount(charge, count);
                totalSaved += saved;
                stats.urlsSaved += saved;
                await history?.remember(hashes.slice(0, saved));
                rows = [];
                hashes = [];
                bytes = 2;
                return saved < count || charge?.eventChargeLimitReached ? 'spendingLimit' : (cut ?? stopReason());
            }

            for (const entry of entries) {
                if (!opts.matches(entry)) continue;
                const hash = urlHash(entry.url);
                if (seen.has(hash)) continue;
                if (monitor) history ??= await monitor.site(site);
                if (history?.seen.has(hash)) continue;
                const row = { ...entry, url: redactUrl(entry.url), sitemap: redactUrl(sitemap), site };
                if (opts.includeExtensions) {
                    row.images = entry.images.map(redactUrl);
                    row.alternates = entry.alternates.map(({ hreflang, href }) => ({ hreflang, href: redactUrl(href) }));
                }
                if (opts.onlyNew) row.isNew = true;
                const size = Buffer.byteLength(JSON.stringify(row)) + 1;
                if (size + 2 > BATCH_BYTES) {
                    noteFailure(summary, site, sitemap, new Error('A URL item exceeds the dataset size limit'));
                    continue;
                }
                if (bytes + size > BATCH_BYTES) {
                    const reason = await flush();
                    if (reason) return reason;
                }
                seen.add(hash);
                rows.push(row);
                hashes.push(hash);
                bytes += size;
                if (rows.length === Math.min(BATCH_ITEMS, opts.maxUrls - totalSaved)) {
                    const reason = await flush();
                    if (reason) return reason;
                }
            }
            return rows.length ? flush() : stopReason();
        }

        async function read({ url, depth }) {
            const attempt = { parsed: false };
            let prior;
            let response;
            let parsed;
            try {
                response = await client.get(url, {
                    domain: depth ? domain : null,
                    visit(href) {
                        prior = requested.get(href);
                        if (prior === attempt) throw new Error('Sitemap redirect loop');
                        if (prior) return false;
                        requested.set(href, attempt);
                        return true;
                    },
                });
                if (!response) {
                    stats.sitemapsSkipped++;
                    attempt.parsed = prior.parsed;
                    return;
                }
                parsed = parseSitemap(response.body, opts.includeExtensions);
            } catch (error) {
                if (error instanceof SitemapSkip) stats.sitemapsSkipped++;
                else stats.sitemapsFailed++;
                noteFailure(summary, site, response?.url ?? url, error);
                return;
            }
            attempt.parsed = true;
            stats.sitemapsRead++;
            if (parsed.type === 'index') {
                for (const child of parsed.entries) enqueue(child, depth + 1);
            } else {
                stopped = await save(parsed.entries, response.url);
            }
        }

        if (SITEMAP_PATH.test(start.pathname)) {
            enqueue(start.href, 0);
        } else {
            let declared;
            try {
                declared = await client.discover(start.href);
            } catch (error) {
                stats.sitemapsSkipped++;
                stats.stopReason = 'robotsUnavailable';
                noteFailure(summary, site, null, error);
                continue;
            }
            if (declared.length) {
                for (const sitemap of declared) enqueue(sitemap, 0);
            } else {
                // Probe only until a candidate parses. Its descendants remain queued.
                for (const path of ['/sitemap.xml', '/sitemap_index.xml']) {
                    const url = new URL(path, start).href;
                    if (enqueue(url, 0)) await read(queue.pop());
                    if (requested.get(url)?.parsed || stopped || sitemapLimit) break;
                }
            }
        }

        for (let index = 0; index < queue.length && !stopped; index++) {
            await read(queue[index]);
        }
        stopped ??= sitemapLimit ? 'maxSitemaps' : null;
        if (stopped) {
            stats.stopReason = stopped;
            return stopped;
        }
    }
    return null;
}

export async function run({ actor, log, fetchImpl, lookup, sleep = delay, now = Date.now }) {
    await actor.init();
    const summary = { requested: 0, sites: [], failures: [], stopReason: null };
    let client;
    let monitor;
    let failure;
    try {
        const opts = readInput(await actor.getInput());
        summary.requested = opts.startUrls.length;
        if (chargesLeft(actor) <= 0) summary.stopReason = 'spendingLimit';
        else {
            if (opts.onlyNew) monitor = await openMonitor({ actor, key: opts.stateKey, sleep, now });
            client = makeClient({ fetchImpl, lookup, sleep, now });
            summary.stopReason = await processRun({ actor, client, monitor, opts, summary });
        }
    } catch (error) {
        summary.stopReason = error instanceof InputError ? 'invalidInput' : 'runError';
        failure = error instanceof InputError || error instanceof MonitorError
            ? error.message : 'The run could not complete due to a processing or storage error.';
    } finally {
        await client?.close();
        await monitor?.release().catch(() => log?.warning('Could not release the monitoring lock.'));
    }
    await actor.setValue('RUN_SUMMARY', summary);
    if (failure) await actor.fail(failure);
    else {
        const saved = summary.sites.reduce((sum, site) => sum + site.urlsSaved, 0);
        log?.info('Saved ' + saved + ' sitemap URLs.');
        await actor.exit();
    }
    return summary;
}
