import { XMLParser, XMLValidator } from 'fast-xml-parser';

const MAX_ENTRIES = 50_000;
const MAX_XML_DEPTH = 32;
const MAX_ENTRY_FIELDS = 100_000;
const SITEMAP_NS = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const IMAGE_NS = 'http://www.google.com/schemas/sitemap-image/1.1';
const VIDEO_NS = 'http://www.google.com/schemas/sitemap-video/1.1';
const NEWS_NS = 'http://www.google.com/schemas/sitemap-news/0.9';
const XHTML_NS = 'http://www.w3.org/1999/xhtml';
const CHANGEFREQS = new Set(['always', 'hourly', 'daily', 'weekly', 'monthly', 'yearly', 'never']);
const XML_ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]]);
const W3C_DATE = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2}))?)?)?$/;

export function isoDate(value) {
    const match = W3C_DATE.exec(value);
    if (!match) return null;
    const [, year, month = '01', day = '01', hour = '00', minute = '00', second = '00', fraction = '', zone = 'Z'] = match;
    if (+month < 1 || +month > 12 || +day < 1 || +hour > 23 || +minute > 59 || +second > 59) return null;
    const date = new Date(0);
    date.setUTCFullYear(+year, +month - 1, +day);
    if (date.getUTCMonth() !== +month - 1) return null;
    const offsetHours = Number(zone.slice(1, 3));
    const offsetMinutes = Number(zone.slice(4, 6));
    if (offsetHours > 23 || offsetMinutes > 59) return null;
    const offset = (zone[0] === '-' ? -1 : 1) * (60 * offsetHours + offsetMinutes);
    date.setUTCHours(+hour, +minute - offset, +second, Number(fraction.slice(0, 3).padEnd(3, '0')));
    return date.toISOString();
}

function decodeXml(text) {
    return text.replace(/&(amp|lt|gt|quot|apos|#x[0-9a-fA-F]+|#\d+);/g, (reference, value) => {
        if (!value.startsWith('#')) return XML_ENTITIES.get(value);
        const hex = value.startsWith('#x');
        const code = Number.parseInt(value.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (code === 9 || code === 10 || code === 13
            || (code >= 32 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd)
            || (code >= 0x10000 && code <= 0x10ffff)) return String.fromCodePoint(code);
        return reference;
    });
}

function element(raw, parent) {
    const qualified = Object.keys(raw)[0];
    const separator = qualified.indexOf(':');
    const prefix = separator === -1 ? '' : qualified.slice(0, separator);
    const name = qualified.slice(separator + 1);
    const attrs = raw[':@'];
    let namespaces = parent?.namespaces ?? null;
    for (const [key, value] of Object.entries(attrs ?? {})) {
        if (key === '@_xmlns' || key.startsWith('@_xmlns:')) {
            if (namespaces === (parent?.namespaces ?? null)) namespaces = Object.create(namespaces);
            namespaces[key.slice(8)] = decodeXml(value);
        }
    }
    return { name, ns: namespaces?.[prefix] ?? (prefix ? null : ''), nodes: raw[qualified], attrs, namespaces };
}

function* children(node, name, ns = node.ns) {
    for (const raw of node.nodes) {
        const qualified = Object.keys(raw)[0];
        if (qualified.startsWith('#') || qualified.slice(qualified.indexOf(':') + 1) !== name) continue;
        const child = element(raw, node);
        if (child.ns === ns) yield child;
    }
}

function childText(node, key) {
    const child = children(node, key).next().value;
    let text = '';
    for (const raw of child?.nodes ?? []) {
        if (Object.hasOwn(raw, '#text')) text += decodeXml(raw['#text']);
        else if (Object.hasOwn(raw, '#cdata')) text += raw['#cdata'][0]['#text'];
        else return '';
    }
    return text.trim();
}

function httpUrl(value) {
    if (!/^https?:\/\//i.test(value) || /[\u0000-\u0020\u007f\\]/.test(value)) return null;
    const url = URL.parse(value);
    return url && !url.username && !url.password ? url.href : null;
}

function extensions(node) {
    const images = Array.from(children(node, 'image', IMAGE_NS), (image) => httpUrl(childText(image, 'loc'))).filter(Boolean);
    const videos = Array.from(children(node, 'video', VIDEO_NS), (video) => childText(video, 'title')).filter(Boolean);
    const news = Array.from(children(node, 'news', NEWS_NS), (entry) => ({
        title: childText(entry, 'title') || null,
        publicationDate: isoDate(childText(entry, 'publication_date')),
    })).filter(({ title, publicationDate }) => title || publicationDate);
    const alternates = [];
    for (const link of children(node, 'link', XHTML_NS)) {
        const href = httpUrl(decodeXml(link.attrs?.['@_href'] ?? '').trim());
        const hreflang = decodeXml(link.attrs?.['@_hreflang'] ?? '').trim();
        if (link.attrs?.['@_rel'] === 'alternate' && href && hreflang) alternates.push({ hreflang, href });
    }
    return { images, videos, news, alternates };
}

function urlRow(url, node, includeExtensions) {
    const frequency = node ? childText(node, 'changefreq') : '';
    const value = node ? childText(node, 'priority') : '';
    const priority = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) ? Number(value) : NaN;
    const item = {
        url,
        lastmod: node ? isoDate(childText(node, 'lastmod')) : null,
        changefreq: CHANGEFREQS.has(frequency) ? frequency : null,
        priority: priority >= 0 && priority <= 1 ? (priority || 0) : null,
    };
    return includeExtensions ? Object.assign(item, node ? extensions(node) : {
        images: [], videos: [], news: [], alternates: [],
    }) : item;
}

function tooManyEntries() {
    return new Error('Sitemap exceeds the 50,000 entry limit');
}

function textSitemap(body, includeExtensions) {
    const entries = [];
    let lines = 0;
    for (const [line] of body.matchAll(/[^\r\n]+/g)) {
        const text = line.trim();
        if (!text) continue;
        if (++lines > MAX_ENTRIES) throw tooManyEntries();
        const url = httpUrl(text);
        if (url) entries.push(urlRow(url, null, includeExtensions));
    }
    if (!entries.length) throw new Error('Text sitemap contains no HTTP(S) URLs');
    return { type: 'urls', entries };
}

function invalidXml() {
    return new Error('Invalid sitemap XML');
}

// Find the root header and bounded entry spans without building a document-wide
// object tree. The validator checks XML syntax before any entry is extracted.
function xmlSpans(body) {
    const spans = [];
    const markup = /[<>"']/g;
    let header;
    let entryName;
    let entryStart = -1;
    let depth = 0;
    let position = 0;

    function remember(start, end) {
        if (spans.length === MAX_ENTRIES) throw tooManyEntries();
        spans.push([start, end]);
    }

    for (;;) {
        const next = body.indexOf('<', position);
        if (!depth && body.slice(position, next < 0 ? undefined : next).trim()) throw invalidXml();
        if (next < 0) break;
        position = next;

        const terminator = body.startsWith('<!--', position) ? '-->'
            : body.startsWith('<![CDATA[', position) ? ']]>'
                : body.startsWith('<?', position) ? '?>' : null;
        if (terminator) {
            if (!depth && terminator === ']]>') throw invalidXml();
            const start = position + (terminator === '-->' ? 4 : terminator === ']]>' ? 9 : 2);
            const end = body.indexOf(terminator, start);
            if (end < 0) throw invalidXml();
            position = end + terminator.length;
            continue;
        }
        if (body[position + 1] === '!') throw invalidXml();
        markup.lastIndex = position + 1;
        let delimiter = markup.exec(body);
        while (delimiter && (delimiter[0] === '"' || delimiter[0] === "'")) {
            const end = body.indexOf(delimiter[0], delimiter.index + 1);
            if (end < 0) throw invalidXml();
            markup.lastIndex = end + 1;
            delimiter = markup.exec(body);
        }
        if (delimiter?.[0] !== '>') throw invalidXml();
        const end = delimiter.index + 1;

        if (body[position + 1] === '/') {
            if (--depth < 0) throw invalidXml();
            if (depth === 1 && entryStart >= 0) {
                remember(entryStart, end);
                entryStart = -1;
            }
        } else {
            const standalone = body[end - 2] === '/';
            if (depth <= 1) {
                const tag = /^[^ \t\r\n/>]+/.exec(body.slice(position + 1, end))?.[0] ?? '';
                const localName = tag.slice(tag.indexOf(':') + 1);
                if (depth === 0) {
                    if (header) throw invalidXml();
                    if (localName === 'sitemapindex') entryName = 'sitemap';
                    else if (localName === 'urlset') entryName = 'url';
                    else throw new Error('Expected a urlset or sitemapindex root');
                    header = standalone ? body.slice(position, end) : body.slice(position, end - 1) + '/>';
                } else if (localName === entryName) {
                    if (standalone) remember(position, end);
                    else entryStart = position;
                }
            }
            if (!standalone && ++depth > MAX_XML_DEPTH) throw invalidXml();
        }
        position = end;
    }
    if (!header || depth || XMLValidator.validate(body) !== true) throw invalidXml();
    return { header, spans, entryName };
}

export function parseSitemap(body, includeExtensions = false) {
    body = body.trim();
    if (!body.startsWith('<')) return textSitemap(body, includeExtensions);
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(body)) throw new Error('XML declarations for DTDs and entities are forbidden');
    const { header, spans, entryName } = xmlSpans(body);
    const retained = new Set(['urlset', 'sitemapindex', 'url', 'sitemap', 'loc', 'lastmod', 'changefreq', 'priority']);
    if (includeExtensions) {
        for (const name of ['image', 'video', 'news', 'link', 'title', 'publication_date']) retained.add(name);
    }
    let fields;
    const parser = new XMLParser({
        preserveOrder: true,
        ignoreAttributes: false,
        ignoreDeclaration: true,
        ignorePiTags: true,
        trimValues: false,
        parseTagValue: false,
        processEntities: false,
        cdataPropName: '#cdata',
        maxNestedTags: MAX_XML_DEPTH,
        updateTag(tag, path) {
            const name = tag.slice(tag.indexOf(':') + 1);
            // Keep child elements in scalar fields so malformed mixed content
            // cannot be concatenated into a URL or date.
            const scalarParent = /(?:\.|:)(?:loc|lastmod|changefreq|priority|title|publication_date)\.[^.]+$/.test(path);
            if (!retained.has(name) && !scalarParent) return false;
            if (++fields > MAX_ENTRY_FIELDS) throw new Error('Sitemap entry contains too many XML fields');
            return true;
        },
    });
    function parseElement(xml, parent) {
        fields = 0;
        let raw;
        try {
            [raw] = parser.parse(xml);
        } catch {
            if (fields > MAX_ENTRY_FIELDS) throw new Error('Sitemap entry contains too many XML fields');
            throw invalidXml();
        }
        if (!raw) throw invalidXml();
        return element(raw, parent);
    }

    const root = parseElement(header);
    if (!['', SITEMAP_NS].includes(root.ns)) {
        throw new Error('Expected a urlset or sitemapindex root');
    }
    const entries = [];
    for (const [start, end] of spans) {
        const node = parseElement(body.slice(start, end), root);
        if (node.ns !== root.ns) continue;
        const loc = childText(node, 'loc');
        if (entryName === 'sitemap') entries.push(loc);
        else {
            const url = httpUrl(loc);
            if (url) entries.push(urlRow(url, node, includeExtensions));
        }
    }
    return { type: entryName === 'sitemap' ? 'index' : 'urls', entries };
}
