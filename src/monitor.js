import { createHash, randomUUID } from 'node:crypto';

const STORE = 'sitemap-url-extractor-state';
const LOCK_TTL = 2 * 60 * 60 * 1000;
const LOCK_REFRESH = 10 * 60 * 1000;
const HASH_BYTES = 16;
const PAGE_SIZE = 10_000;
const MAX_PAGES = 100;

export class MonitorError extends Error {}

export function urlHash(value) {
    return createHash('sha256').update(value).digest().subarray(0, HASH_BYTES).toString('base64url');
}

export async function openMonitor({ actor, key, sleep, now }) {
    const store = await actor.openKeyValueStore(STORE);
    const lockName = 'lock-' + key;
    const owner = randomUUID();
    let lockedAt = now();
    const lock = await store.getValue(lockName);
    if (lock && lockedAt - lock.at < LOCK_TTL) {
        throw new MonitorError('Another run holds this stateKey. The lock expires after two hours.');
    }
    const claim = () => store.setValue(lockName, { owner, at: lockedAt });
    const checkLock = async () => {
        if ((await store.getValue(lockName))?.owner !== owner) {
            throw new MonitorError('Another run took over this stateKey.');
        }
    };
    const release = async () => {
        if ((await store.getValue(lockName))?.owner === owner) await store.setValue(lockName, null);
    };
    const assertOwner = async () => {
        await checkLock();
        if (now() - lockedAt >= LOCK_REFRESH) {
            lockedAt = now();
            await claim();
            await checkLock();
        }
    };

    try {
        await claim();
        await sleep(3000);
        await checkLock();
    } catch (error) {
        await release().catch(() => {});
        throw error;
    }

    async function site(host) {
        const prefix = 'site-' + key + '-' + urlHash(host);
        const headName = prefix + '-head';
        const pageName = (serial) => prefix + '-' + (serial % MAX_PAGES);
        let head = (await store.getValue(headName)) ?? -1;
        if (!Number.isSafeInteger(head) || head < -1) throw new MonitorError('Invalid monitoring state.');

        // The page is written before the head. Recover an interrupted head write.
        const next = await store.getValue(pageName(head + 1));
        if (next?.serial === head + 1) {
            await assertOwner();
            await store.setValue(headName, ++head);
        }
        const seen = new Set();
        const pages = new Map();
        function updateSeen(data, method) {
            for (let offset = 0; offset < data.length; offset += HASH_BYTES) {
                seen[method](data.toString('base64url', offset, offset + HASH_BYTES));
            }
        }
        async function readPage(serial) {
            const stored = await store.getValue(pageName(serial));
            if (stored?.serial !== serial || typeof stored.hashes !== 'string') throw new MonitorError('Invalid monitoring state.');
            const data = Buffer.from(stored.hashes, 'base64');
            if (!data.length || data.length % HASH_BYTES !== 0 || data.length > PAGE_SIZE * HASH_BYTES) {
                throw new MonitorError('Invalid monitoring state.');
            }
            pages.set(serial, data);
            updateSeen(data, 'add');
        }
        for (let serial = Math.max(0, head - MAX_PAGES + 1); serial <= head; serial += 10) {
            await Promise.all(Array.from({ length: Math.min(10, head - serial + 1) }, (_, index) => readPage(serial + index)));
        }

        async function remember(hashes) {
            let offset = 0;
            while (offset < hashes.length) {
                await assertOwner();
                const previous = pages.get(head);
                const full = !previous || previous.length === PAGE_SIZE * HASH_BYTES;
                const serial = full ? head + 1 : head;
                const page = full ? Buffer.alloc(0) : previous;
                const count = Math.min(hashes.length - offset, PAGE_SIZE - page.length / HASH_BYTES);
                const added = Buffer.concat(hashes.slice(offset, offset + count).map((hash) => Buffer.from(hash, 'base64url')));
                const data = Buffer.concat([page, added]);
                await store.setValue(pageName(serial), { serial, hashes: data.toString('base64') });
                if (serial !== head) {
                    const oldest = serial - MAX_PAGES;
                    if (pages.has(oldest)) {
                        updateSeen(pages.get(oldest), 'delete');
                        pages.delete(oldest);
                    }
                    await store.setValue(headName, serial);
                    head = serial;
                }
                pages.set(serial, data);
                updateSeen(added, 'add');
                offset += count;
            }
        }
        return { seen, remember };
    }

    return { assertOwner, release, site };
}
