// Compare RFC 9309 paths using decoded unreserved bytes and normalized percent escapes.
function normalizePath(path) {
    return path.replace(/[^\x21-\x7e]/gu, encodeURIComponent)
        .replace(/%([a-f\d]{2})/gi, (_, hex) => {
            const char = String.fromCharCode(parseInt(hex, 16));
            return /[a-z\d._~-]/i.test(char) ? char : '%' + hex.toUpperCase();
        });
}

export function parseRobots(text, agent) {
    const groups = [];
    const sitemaps = [];
    let group;
    let previousWasAgent = false;
    for (const raw of text.split(/\r\n?|\n/)) {
        const match = /^([a-z-]+)\s*:\s*(.*)$/i.exec(raw.split('#', 1)[0].trim());
        if (!match) continue;
        const key = match[1].toLowerCase();
        const value = match[2].trim();
        if (key === 'sitemap' && value) {
            sitemaps.push(value);
        } else if (key === 'user-agent') {
            if (!previousWasAgent) {
                group = { agents: [], rules: [], crawlDelayMs: 0 };
                groups.push(group);
            }
            if (!/^(?:[a-z_-]+|\*)$/i.test(value)) continue;
            group.agents.push(value.toLowerCase());
            previousWasAgent = true;
        } else if (group && (key === 'allow' || key === 'disallow')) {
            previousWasAgent = false;
            if (value.startsWith('/')) {
                const path = normalizePath(value);
                const anchored = path.endsWith('$');
                group.rules.push({
                    allow: key === 'allow',
                    parts: (anchored ? path.slice(0, -1) : path).split(/\*+/),
                    anchored,
                    length: path.replace(/\*/g, '').length,
                });
            }
        } else if (group && key === 'crawl-delay') {
            previousWasAgent = false;
            if (/^\d+(?:\.\d+)?$/.test(value)) {
                group.crawlDelayMs = Math.max(group.crawlDelayMs, Math.ceil(Number(value) * 1000));
            }
        }
    }
    const specific = groups.filter((entry) => entry.agents.includes(agent.toLowerCase()));
    const chosen = specific.length ? specific : groups.filter((entry) => entry.agents.includes('*'));
    return {
        rules: chosen.flatMap((entry) => entry.rules),
        crawlDelayMs: chosen.reduce((max, entry) => Math.max(max, entry.crawlDelayMs), 0),
        sitemaps,
    };
}

// Match wildcard segments without compiling robots.txt text to a regular expression.
function matches(target, { parts, anchored }) {
    if (!target.startsWith(parts[0])) return false;
    if (parts.length === 1) return !anchored || target.length === parts[0].length;
    let index = parts[0].length;
    const end = anchored ? target.length - parts.at(-1).length : target.length;
    if (anchored && !target.endsWith(parts.at(-1))) return false;
    for (let part = 1; part < parts.length - Number(anchored); part++) {
        const found = target.indexOf(parts[part], index);
        if (found < 0) return false;
        index = found + parts[part].length;
        if (index > end) return false;
    }
    return index <= end;
}

export function isAllowed(rules, pathAndQuery) {
    const target = normalizePath(pathAndQuery);
    let best;
    for (const rule of rules) {
        if ((!best || rule.length > best.length || (rule.length === best.length && rule.allow))
            && matches(target, rule)) best = rule;
    }
    return best?.allow ?? true;
}
