const EMAIL = /(?<![\p{L}\p{N}\p{M}.!$%'*+^_`{|}~-])[\p{L}\p{N}\p{M}.!$%'*+^_`{|}~-]{1,64}@[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}\p{M}])?(?:[.\u3002\uFF0E\uFF61][\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}\p{M}])?)*/gu;
const ESCAPED_CHARACTER = /%(?:[cd][\da-f]%[89ab][\da-f]|e[\da-f](?:%[89ab][\da-f]){2}|f[0-4](?:%[89ab][\da-f]){3}|[\da-f]{2})/gi;

function decodeCharacter(escape) {
    try { return decodeURIComponent(escape); } catch { return escape; }
}

function decodeLayer(text) {
    const decoded = text.replace(ESCAPED_CHARACTER, decodeCharacter);
    const escapes = text.matchAll(ESCAPED_CHARACTER);
    let next = escapes.next();
    let shift = 0;
    // Walk the escapes as match boundaries arrive, without retaining an offset table.
    const sourceOffset = (offset) => {
        while (!next.done && next.value.index - shift < offset) {
            const [escape] = next.value;
            shift += escape.length - decodeCharacter(escape).length;
            next = escapes.next();
        }
        return offset + shift;
    };
    return { decoded, sourceOffset };
}

export function redactUrl(url) {
    if (url === null || (!url.includes('@') && !/%(?:25|40)/i.test(url))) return url;
    let decoded = url;
    const layers = [];
    // Inspect nested escapes and decode each character independently of malformed escapes.
    for (let depth = 0; depth < 3; depth++) {
        const layer = decodeLayer(decoded);
        if (layer.decoded === decoded) break;
        layers.unshift(layer.sourceOffset);
        decoded = layer.decoded;
    }
    const originalOffset = (index) => layers.reduce((offset, sourceOffset) => sourceOffset(offset), index);
    let cursor = 0;
    let masked = '';
    for (const match of decoded.matchAll(EMAIL)) {
        masked += url.slice(cursor, originalOffset(match.index)) + '[email removed]';
        cursor = originalOffset(match.index + match[0].length);
    }
    return masked + url.slice(cursor);
}
