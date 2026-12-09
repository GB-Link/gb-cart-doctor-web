/**
 * The data formats of a ChisFlash 1.0G multi-game cart, and the planning for
 * changing what's on one. Nothing in this file talks to the cartridge:
 * web/chisflash.js does that and hands the bytes over.
 *
 * The cart is a 128 MB flash chip. The first 4 MB (the "head") holds:
 *   - the menu ROM, which the GBA boots;
 *   - for menus that show box art, a cover pack just below 0xB0000;
 *   - the game list, one flash sector of 0x70-byte entries;
 *   - a status sector ("KUMA"): whether the cart has a battery, and which
 *     game ran last, so the menu can file that game's save away;
 *   - save slots, one flash sector per game, on carts with a battery;
 *   - on fragment-management carts, a map ("WLMI") of which 4 MB pieces
 *     each game is stored in.
 * Games fill the rest in 4 MB pieces.
 *
 * The layout is the one written by ChisFlash Tools
 * (https://github.com/ChisLightyear/ChisFlash-Tools-Exp), whose menus and
 * game list format derive from Lesserkuma's GBA Multi Game Menu.
 */

"use strict";

// Everything is kept inside one function so its helper names can't clash
// with the page's other scripts, which share one global scope.
const ChisBuild = (() => {

const CHIS = {
    BUCKET: 0x400000,        // games are stored and mapped in 4 MB pieces
    SECTOR: 0x20000,         // the 1 Gbit chip's erase sector
    BLOCK: 0x80000,          // the unit the game list counts in
    HEAD: 0x400000,
    ITEM_SIZE: 0x70,
    MAX_ITEMS: 512,
    TITLE_CHARS: 0x30,
    STATUS_MAGIC: 0x414D554B,          // "KUMA"
    MANIFEST_OFFSET: 0xB0000,
    MANIFEST_MAGIC: 0x464D4D55,        // "UMMF"
    COVER_TRAILER: 0xAFFF0,
    COVER_W: 56,
    COVER_H: 56,
    MAX_COVERS: 63,
    MAPPING_OFFSET: 0x3E0000,
    MAPPING_MAGIC: 0x494D4C57,         // "WLMI"
    FRAGMENT_SAVE_AREA: 0x140000,
    MAX_GAME_BUCKETS: 8,               // a game is at most 32 MB
    SAVE_BYTES: [0, 0x8000, 0x10000, 0x20000],   // by the game list's save type
};

const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const hasAt = (bytes, at, sig) => {
    if (at < 0 || at + sig.length > bytes.length) return false;
    for (let i = 0; i < sig.length; i++) if (bytes[at + i] !== sig[i]) return false;
    return true;
};
const indexOfBytes = (bytes, sig) => {
    outer: for (let i = 0; i + sig.length <= bytes.length; i++) {
        for (let j = 0; j < sig.length; j++) if (bytes[i + j] !== sig[j]) continue outer;
        return i;
    }
    return -1;
};
const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const alignUp = (v, a) => Math.ceil(v / a) * a;
const blank = (n) => new Uint8Array(n).fill(0xFF);

class ChisBuildError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "ChisBuildError";
        this.code = code; // no-space | no-slot | too-many | bad-menu | bad-rom | layout
    }
}

// ---------------------------------------------------------------- checksums

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let j = 0; j < 8; j++) c = (c & 1) ? (c >>> 1) ^ 0xEDB88320 : c >>> 1;
        t[i] = c >>> 0;
    }
    return t;
})();

function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}

function sha1(bytes) {
    const rotl = (v, n) => ((v << n) | (v >>> (32 - n))) >>> 0;
    const len = bytes.length;
    const padded = new Uint8Array(alignUp(len + 9, 64));
    padded.set(bytes);
    padded[len] = 0x80;
    const dv = view(padded);
    dv.setUint32(padded.length - 8, Math.floor(len / 0x20000000));
    dv.setUint32(padded.length - 4, (len * 8) >>> 0);
    const h = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    const w = new Uint32Array(80);
    for (let off = 0; off < padded.length; off += 64) {
        for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
        for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
        let [a, b, c, d, e] = h;
        for (let i = 0; i < 80; i++) {
            let f, k;
            if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
            else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
            else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
            else { f = b ^ c ^ d; k = 0xCA62C1D6; }
            const t = (rotl(a, 5) + (f >>> 0) + e + k + w[i]) >>> 0;
            e = d; d = c; c = rotl(b, 30); b = a; a = t;
        }
        h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0;
        h[3] = (h[3] + d) >>> 0; h[4] = (h[4] + e) >>> 0;
    }
    const out = new Uint8Array(20);
    h.forEach((v, i) => view(out).setUint32(i * 4, v));
    return out;
}

// ---------------------------------------------------------------- GBA headers

const BOOT_LOGO_SHA1 = "17daa0fec02fc33c0f6abb549a8b80b6613b48ee";

/** True if `rom` starts with a header carrying the logo the GBA's BIOS checks. */
function hasValidBootLogo(rom) {
    if (!rom || rom.length < 0xA0) return false;
    const hash = sha1(rom.subarray(0x04, 0xA0));
    return Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("") === BOOT_LOGO_SHA1;
}

function headerChecksum(header) {
    let sum = 0;
    for (let i = 0xA0; i < 0xBD; i++) sum -= header[i];
    return (sum - 0x19) & 0xFF;
}

/** Title and game code of a GBA header, or null if it isn't one. */
function parseGbaHeader(header) {
    if (!header || header.length < 0xC0) return null;
    if (header[0xB2] !== 0x96 || header[0xBD] !== headerChecksum(header)) return null;
    const text = (from, len) => {
        let s = "";
        for (let i = from; i < from + len; i++) {
            const c = header[i];
            if (!c) break;
            s += (c >= 0x20 && c < 0x7F) ? String.fromCharCode(c) : "_";
        }
        return s.trim();
    };
    return { title: text(0xA0, 12), code: text(0xAC, 4), maker: text(0xB0, 2) };
}

// ---------------------------------------------------------------- status sector

/** Parse the first 16 bytes of a status sector, or return null. */
function parseStatus(b, statusAddress, sectorSize) {
    if (!b || b.length < 16 || view(b).getUint32(0, true) !== CHIS.STATUS_MAGIC) return null;
    return {
        statusAddress,
        sectorSize,
        itemListAddress: statusAddress - sectorSize,
        saveAreaAddress: statusAddress + sectorSize,
        version: b[4],
        battery: b[5] !== 0,
        lastBootMenuIndex: view(b).getUint16(6, true),
        lastBootSaveIndex: b[8],
        lastBootSaveType: b[9],
        sramBankType: b[10],
    };
}

function buildStatusSector(status) {
    const sector = blank(status.sectorSize);
    sector.fill(0, 0, 16);
    const dv = view(sector);
    dv.setUint32(0, CHIS.STATUS_MAGIC, true);
    sector[4] = status.version || 0;
    sector[5] = status.battery ? 1 : 0;
    dv.setUint16(6, status.lastBootMenuIndex, true);
    sector[8] = status.lastBootSaveIndex;
    sector[9] = status.lastBootSaveType;
    sector[10] = status.sramBankType || 0;
    return sector;
}

/** The status with no game waiting to have its save filed away. */
function clearLastBoot(status) {
    return Object.assign({}, status, { lastBootMenuIndex: 0xFFFF, lastBootSaveIndex: 0xFF, lastBootSaveType: 0 });
}

// ---------------------------------------------------------------- game list

function normalizeTitle(title) {
    let t = (title || "").trim() || "Untitled";
    if (t.length > CHIS.TITLE_CHARS) t = t.slice(0, CHIS.TITLE_CHARS - 1) + "…";
    return t;
}

/** Parse one game list entry, or return null where the list ends. */
function parseItem(b, off, index) {
    if (off + CHIS.ITEM_SIZE > b.length) return null;
    const dv = view(b);
    const titleLength = b[off + 1];
    const keys = dv.getUint16(off + 8, true);
    if (titleLength === 0 || titleLength === 0xFF || titleLength > CHIS.TITLE_CHARS) return null;
    if (keys & ~0x03FF) return null;
    let title = "";
    for (let i = 0; i < titleLength; i++) {
        const c = dv.getUint16(off + 0x10 + i * 2, true);
        if (c === 0 || c >= 0xFFFE) break;
        title += String.fromCharCode(c);
    }
    if (!title.trim()) return null;
    return {
        index,
        font: b[off],
        title,
        romOffsetBlocks: dv.getUint16(off + 2, true),
        romSizeBlocks: dv.getUint16(off + 4, true),
        saveType: b[off + 6],
        saveIndex: b[off + 7],
        keys,
        coverIndex: b[off + 10],
        coverFlags: b[off + 11],
    };
}

function parseItemList(bytes) {
    const items = [];
    for (let i = 0; i < CHIS.MAX_ITEMS; i++) {
        const item = parseItem(bytes, i * CHIS.ITEM_SIZE, i);
        if (!item) break;
        items.push(item);
    }
    return items;
}

function encodeItem(item) {
    const entry = blank(CHIS.ITEM_SIZE);
    const dv = view(entry);
    const title = normalizeTitle(item.title);
    entry[0] = item.font || 0;
    entry[1] = title.length;
    dv.setUint16(2, item.romOffsetBlocks, true);
    dv.setUint16(4, item.romSizeBlocks, true);
    entry[6] = item.saveType || 0;
    entry[7] = item.saveIndex || 0;
    dv.setUint16(8, item.keys || 0, true);
    const hasCover = (item.coverFlags || 0) !== 0;
    entry[10] = hasCover ? item.coverIndex : 0xFF;
    entry[11] = hasCover ? item.coverFlags : 0;
    entry.fill(0, 12, 16);
    entry.fill(0, 0x10, CHIS.ITEM_SIZE);
    for (let i = 0; i < title.length; i++) dv.setUint16(0x10 + i * 2, title.charCodeAt(i), true);
    return entry;
}

function buildItemList(items) {
    const out = new Uint8Array(items.length * CHIS.ITEM_SIZE);
    items.forEach((item, i) => out.set(encodeItem(item), i * CHIS.ITEM_SIZE));
    return out;
}

function buildItemListSector(items, sectorSize) {
    if (items.length > CHIS.MAX_ITEMS) {
        throw new ChisBuildError("too-many", `The menu lists at most ${CHIS.MAX_ITEMS} games.`);
    }
    const sector = blank(sectorSize);
    sector.set(buildItemList(items));
    return sector;
}

// ---------------------------------------------------------------- manifest

/**
 * Some images carry a 64-byte table at 0xB0000 saying where the game list,
 * status and save area are. Returns those addresses, or null.
 */
function parseManifest(b) {
    if (!b || b.length < 64) return null;
    const dv = view(b);
    if (dv.getUint32(0, true) !== CHIS.MANIFEST_MAGIC || dv.getUint16(4, true) !== 1 ||
        dv.getUint16(6, true) !== 64 || dv.getUint32(8, true) !== 3) return null;
    let hash = 2166136261;
    for (let i = 0; i < 64; i++) {
        hash ^= i >= 60 ? 0 : b[i];
        hash = Math.imul(hash, 16777619) >>> 0;
    }
    if (hash !== dv.getUint32(60, true)) return null;
    const m = {
        itemListAddress: dv.getUint32(12, true),
        itemListSize: dv.getUint32(16, true),
        statusAddress: dv.getUint32(20, true),
        statusSize: dv.getUint32(24, true),
        saveAreaAddress: dv.getUint32(28, true),
        entryCount: dv.getUint16(48, true),
    };
    if (dv.getUint16(38, true) !== CHIS.ITEM_SIZE || m.entryCount > CHIS.MAX_ITEMS ||
        m.itemListSize !== m.entryCount * CHIS.ITEM_SIZE || m.itemListAddress < CHIS.MANIFEST_OFFSET ||
        m.statusAddress <= m.itemListAddress || m.statusSize < 0x1000 || m.statusSize > 0x40000) return null;
    return m;
}

// ---------------------------------------------------------------- fragment map

/**
 * Parse the fragment map sector: which 4 MB pieces each game list entry is
 * stored in. Returns { flags, bucketCount, records: Map(entry -> [bucket]) }
 * or null if the sector isn't a valid map.
 */
function parseMapping(sector) {
    if (!sector || sector.length < CHIS.SECTOR) return null;
    const dv = view(sector);
    if (dv.getUint32(0, true) !== CHIS.MAPPING_MAGIC || dv.getUint16(4, true) !== 2) return null;
    const headerSize = dv.getUint16(6, true), flags = dv.getUint32(8, true);
    const ownerOffset = dv.getUint32(12, true), ownerSize = dv.getUint16(16, true);
    const bucketCount = dv.getUint16(18, true);
    const recordOffset = dv.getUint32(20, true), recordSize = dv.getUint16(24, true);
    const recordCount = dv.getUint16(26, true);
    if (headerSize < 32 || ownerSize !== 2 || bucketCount < 32 || bucketCount > 160 ||
        recordSize !== 32 || recordCount < 512) return null;
    if (ownerOffset < headerSize || ownerOffset + bucketCount * 2 > CHIS.SECTOR ||
        recordOffset < ownerOffset || recordOffset + recordCount * 32 > CHIS.SECTOR) return null;
    const copy = sector.slice(0, CHIS.SECTOR);
    copy.fill(0, 28, 32);
    if (crc32(copy) !== dv.getUint32(28, true)) return null;
    const records = new Map();
    for (let slot = 0; slot < recordCount; slot++) {
        const at = recordOffset + slot * 32;
        const n = sector[at];
        if (n <= 0 || n > 31) continue;
        const buckets = Array.from(sector.subarray(at + 1, at + 1 + n));
        if (buckets.some((b) => b <= 0 || b >= bucketCount)) continue;
        records.set(slot, buckets);
    }
    return { flags, bucketCount, records };
}

/** Build the fragment map sector. maps[i] lists the 4 MB pieces of game list entry i. */
function buildMappingSector(maps, capacity) {
    const total = capacity / CHIS.BUCKET;
    if (!Number.isInteger(total) || total <= 1 || capacity > 0x10000000 || maps.length > CHIS.MAX_ITEMS) {
        throw new ChisBuildError("layout", "This cart's size can't hold a fragment map.");
    }
    const buckets = Math.max(32, total);
    const recordOffset = 32 + buckets * 2;
    const data = blank(CHIS.SECTOR);
    const dv = view(data);
    dv.setUint32(0, CHIS.MAPPING_MAGIC, true);
    dv.setUint16(4, 2, true);
    dv.setUint16(6, 32, true);
    dv.setUint32(8, 1 | 2, true);       // saves are kept in the head's save slots
    dv.setUint32(12, 32, true);
    dv.setUint16(16, 2, true);
    dv.setUint16(18, buckets, true);
    dv.setUint32(20, recordOffset, true);
    dv.setUint16(24, 32, true);
    dv.setUint16(26, 512, true);
    dv.setUint16(32, 0xFFFE, true);     // piece 0 is the head
    maps.forEach((map, slot) => {
        if (map.length < 1 || map.length > CHIS.MAX_GAME_BUCKETS) {
            throw new ChisBuildError("layout", "A game must take between one and eight 4 MB pieces.");
        }
        const at = recordOffset + slot * 32;
        data[at] = map.length;
        map.forEach((bucket, i) => {
            if (bucket <= 0 || bucket >= total) throw new ChisBuildError("layout", `Piece ${bucket} is outside the cart.`);
            if (dv.getUint16(32 + bucket * 2, true) !== 0xFFFF) {
                throw new ChisBuildError("layout", `Piece ${bucket} belongs to more than one game.`);
            }
            dv.setUint16(32 + bucket * 2, slot, true);
            data[at + 1 + i] = bucket;
        });
    });
    data.fill(0, 28, 32);
    dv.setUint32(28, crc32(data), true);
    return data;
}

// ---------------------------------------------------------------- covers

const COVER_PALETTE_BASE = 32;
const COVER_LEVELS = [6, 6, 5];   // red, green, blue

function coverPalette() {
    const [rl, gl, bl] = COVER_LEVELS;
    const scale = (v, levels) => Math.floor((v * 31 + Math.floor((levels - 1) / 2)) / (levels - 1));
    const out = new Uint8Array(rl * gl * bl * 2);
    let i = 0;
    for (let r = 0; r < rl; r++) for (let g = 0; g < gl; g++) for (let b = 0; b < bl; b++) {
        view(out).setUint16(i++ * 2, scale(r, rl) | (scale(g, gl) << 5) | (scale(b, bl) << 10), true);
    }
    return out;
}

/**
 * Turn a 56x56 RGBA image into the menu's palette indexes. Pixels that are
 * all but white use the menu's own white (index 1).
 */
function quantizeCover(rgba) {
    const n = CHIS.COVER_W * CHIS.COVER_H;
    if (rgba.length !== n * 4) throw new ChisBuildError("bad-rom", "A cover must be 56 by 56 pixels.");
    const [rl, gl, bl] = COVER_LEVELS;
    const level = (v, levels) => Math.min(levels - 1, Math.floor((v * levels) / 256));
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
        const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
        out[i] = (r >= 250 && g >= 250 && b >= 250) ? 1
            : COVER_PALETTE_BASE + ((level(r, rl) * gl + level(g, gl)) * bl + level(b, bl));
    }
    return out;
}

/** GBA BIOS LZ77 (type 0x10), the way the menu unpacks covers. */
function lz77Compress(data) {
    const out = [0x10, data.length & 0xFF, (data.length >> 8) & 0xFF, (data.length >> 16) & 0xFF];
    let cursor = 0;
    while (cursor < data.length) {
        const flagAt = out.length;
        out.push(0);
        let flags = 0;
        for (let token = 0; token < 8 && cursor < data.length; token++) {
            let bestLen = 0, bestDisp = 0;
            const start = Math.max(0, cursor - 0x1000);
            for (let cand = cursor - 1; cand >= start; cand--) {
                let len = 0;
                while (len < 18 && cursor + len < data.length && data[cand + len] === data[cursor + len]) len++;
                if (len >= 3 && len > bestLen) {
                    bestLen = len;
                    bestDisp = cursor - cand - 1;
                    if (len === 18) break;
                }
            }
            if (bestLen >= 3) {
                flags |= 1 << (7 - token);
                out.push(((bestLen - 3) << 4) | (bestDisp >> 8), bestDisp & 0xFF);
                cursor += bestLen;
            } else {
                out.push(data[cursor++]);
            }
        }
        out[flagAt] = flags;
    }
    return Uint8Array.from(out);
}

function lz77Decompress(data) {
    if (data.length < 4 || data[0] !== 0x10) return null;
    const size = data[1] | (data[2] << 8) | (data[3] << 16);
    const out = new Uint8Array(size);
    let src = 4, dst = 0;
    while (dst < size && src < data.length) {
        const flags = data[src++];
        for (let bit = 7; bit >= 0 && dst < size; bit--) {
            if (flags & (1 << bit)) {
                if (src + 1 >= data.length) return null;
                const len = (data[src] >> 4) + 3;
                const disp = (((data[src] & 0xF) << 8) | data[src + 1]) + 1;
                src += 2;
                if (disp > dst) return null;
                for (let i = 0; i < len && dst < size; i++, dst++) out[dst] = out[dst - disp];
            } else {
                if (src >= data.length) return null;
                out[dst++] = data[src++];
            }
        }
    }
    return dst === size ? out : null;
}

/** A cover as stored in a pack: its game code and (usually compressed) pixels. */
function makeCover(code, pixels) {
    const packed = lz77Compress(pixels);
    return packed.length < pixels.length
        ? { code, payload: packed, flags: 1, rawSize: pixels.length }
        : { code, payload: pixels.slice(), flags: 0, rawSize: pixels.length };
}

function coverPixels(cover) {
    if (!cover || !cover.rawSize) return null;
    const px = cover.flags & 1 ? lz77Decompress(cover.payload) : cover.payload;
    return px && px.length === CHIS.COVER_W * CHIS.COVER_H ? px : null;
}

/** A cover as RGBA, for showing on the page. */
function coverToRgba(cover) {
    const px = coverPixels(cover);
    if (!px) return null;
    const pal = view(coverPalette());
    const out = new Uint8ClampedArray(px.length * 4).fill(255);
    for (let i = 0; i < px.length; i++) {
        const k = px[i] - COVER_PALETTE_BASE;
        if (k < 0 || k * 2 >= pal.byteLength) continue;
        const c = pal.getUint16(k * 2, true);
        out[i * 4] = ((c & 31) * 255 / 31) | 0;
        out[i * 4 + 1] = (((c >> 5) & 31) * 255 / 31) | 0;
        out[i * 4 + 2] = (((c >> 10) & 31) * 255 / 31) | 0;
    }
    return out;
}

function normalizeCoverCode(code) {
    const c = (code || "").replace(/[^0-9A-Za-z]/g, "").slice(0, 4);
    return c.length === 4 ? c.toUpperCase() : "UNKN";
}

/** Build a cover pack from covers made by makeCover (or read by parseCoverPack). */
function buildCoverPack(covers) {
    if (covers.length < 1 || covers.length > CHIS.MAX_COVERS) {
        throw new ChisBuildError("layout", `A cover pack holds between 1 and ${CHIS.MAX_COVERS} covers.`);
    }
    const palette = coverPalette();
    const align4 = (v) => (v + 3) & ~3;
    const entriesOffset = align4(32 + palette.length);
    const dataOffset = align4(entriesOffset + covers.length * 24);
    const offsets = new Array(covers.length);
    let cursor = dataOffset;
    for (let i = covers.length - 1; i >= 0; i--) {
        offsets[i] = cursor;
        cursor = align4(cursor + covers[i].payload.length);
    }
    const pack = new Uint8Array(cursor);
    const dv = view(pack);
    pack.set(ascii("GCOV"));
    dv.setUint16(4, 1, true);
    dv.setUint16(6, 32, true);
    dv.setUint16(8, CHIS.COVER_W, true);
    dv.setUint16(10, CHIS.COVER_H, true);
    dv.setUint16(12, COVER_PALETTE_BASE, true);
    dv.setUint16(14, palette.length / 2, true);
    dv.setUint16(16, covers.length, true);
    dv.setUint16(18, 24, true);
    dv.setUint32(20, 32, true);
    dv.setUint32(24, entriesOffset, true);
    dv.setUint32(28, dataOffset, true);
    pack.set(palette, 32);
    covers.forEach((cover, i) => {
        const at = entriesOffset + i * 24;
        pack.set(ascii(normalizeCoverCode(cover.code)), at);
        dv.setUint32(at + 8, offsets[i], true);
        dv.setUint32(at + 12, cover.payload.length, true);
        dv.setUint32(at + 16, cover.rawSize, true);
        dv.setUint32(at + 20, cover.flags, true);
        pack.set(cover.payload, offsets[i]);
    });
    return pack;
}

/** Read a cover pack. Returns { version, covers } or null. */
function parseCoverPack(pack) {
    if (!pack || pack.length < 32 || !hasAt(pack, 0, ascii("GCOV"))) return null;
    const dv = view(pack);
    const version = dv.getUint16(4, true), count = dv.getUint16(16, true), entrySize = dv.getUint16(18, true);
    const entriesOffset = dv.getUint32(24, true);
    if (dv.getUint16(8, true) !== CHIS.COVER_W || dv.getUint16(10, true) !== CHIS.COVER_H ||
        entrySize < 24 || count > CHIS.MAX_COVERS || entriesOffset + count * entrySize > pack.length) return null;
    const covers = [];
    for (let i = 0; i < count; i++) {
        const at = entriesOffset + i * entrySize;
        const offset = dv.getUint32(at + 8, true), length = dv.getUint32(at + 12, true);
        if (offset + length > pack.length) return null;
        covers.push({
            code: String.fromCharCode(...pack.subarray(at, at + 4)),
            payload: pack.slice(offset, offset + length),
            rawSize: dv.getUint32(at + 16, true),
            flags: dv.getUint32(at + 20, true),
        });
    }
    return { version, covers };
}

/** The 16 bytes at 0xAFFF0 that tell the menu where its cover pack is. */
function parseCoverTrailer(b) {
    if (!b || b.length < 16 || !hasAt(b, 0, ascii("GCVT"))) return null;
    const dv = view(b);
    const offset = dv.getUint32(8, true), length = dv.getUint32(12, true);
    if (dv.getUint16(4, true) !== 1 || length === 0 || offset + length > CHIS.COVER_TRAILER) return null;
    return { offset, length };
}

function buildCoverTrailer(offset, length) {
    const t = new Uint8Array(16);
    t.set(ascii("GCVT"));
    view(t).setUint16(4, 1, true);
    view(t).setUint16(6, 16, true);
    view(t).setUint32(8, offset, true);
    view(t).setUint32(12, length, true);
    return t;
}

// ---------------------------------------------------------------- menu ROMs

/**
 * What a menu ROM can do. Menus that show box art carry "UMMF" (the
 * Switch-style menu) or "SNSF" (its lighter version); menus that can run
 * games stored in scattered pieces carry "WLMI".
 */
function menuInfo(menu) {
    const header = menu && menu.length >= 0xC0 && menu[0xB2] === 0x96;
    const lite = header && indexOfBytes(menu, ascii("SNSF")) >= 0;
    const full = header && indexOfBytes(menu, ascii("UMMF")) >= 0;
    return {
        valid: !!header,
        covers: !!(lite || full),
        fragments: !!header && indexOfBytes(menu, ascii("WLMI")) >= 0,
        kind: lite ? "nslite" : full ? "ns" : "classic",
    };
}

/** The menu ROM padded to 16 bytes with the build time after it, as the menu expects. */
function prepareMenuRom(menu, date = new Date()) {
    const aligned = alignUp(menu.length, 16);
    const out = blank(aligned + 0x20);
    out.set(menu);
    const p = (n, w = 2) => String(Math.abs(n)).padStart(w, "0");
    const tz = -date.getTimezoneOffset();
    const stamp = `${p(date.getFullYear(), 4)}-${p(date.getMonth() + 1)}-${p(date.getDate())}T` +
        `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}` +
        `${tz < 0 ? "-" : "+"}${p(Math.floor(Math.abs(tz) / 60))}:${p(Math.abs(tz) % 60)}`;
    out.set(ascii(stamp).subarray(0, 0x20), aligned);
    return out;
}

/** Where a menu ROM of this prepared length looks for its game list. */
function itemListAddressFor(preparedMenuLength) {
    return preparedMenuLength + (0x40000 - (preparedMenuLength % 0x40000));
}

/** The 4-character code the builder gives each compilation: "L" and three hex digits. */
function computeRomCode(statusHead, itemList) {
    const data = new Uint8Array(statusHead.length + itemList.length);
    data.set(statusHead);
    data.set(itemList, statusHead.length);
    const h = sha1(data);
    return "L" + Array.from(h.subarray(0, 2), (b) => b.toString(16).toUpperCase().padStart(2, "0")).join("").slice(0, 3);
}

function writeHeaderMetadata(head, romCode) {
    head.set(ascii(romCode), 0xAC);
    head[0xBD] = headerChecksum(head);
}

// ---------------------------------------------------------------- layouts

/**
 * Where things live in the head. `fragments` is true for carts that keep a
 * fragment map; their save slots start higher and stop below the map.
 */
function makeLayout({ capacity, sectorSize = CHIS.SECTOR, itemListAddress = 0xC0000, statusAddress,
    saveAreaAddress, fragments = false, battery = false, sramBankType }) {
    const status = statusAddress !== undefined ? statusAddress : itemListAddress + sectorSize;
    const saveArea = saveAreaAddress !== undefined ? saveAreaAddress
        : fragments ? CHIS.FRAGMENT_SAVE_AREA : status + sectorSize;
    const saveEnd = fragments ? CHIS.MAPPING_OFFSET : CHIS.HEAD;
    return {
        capacity, sectorSize, itemListAddress, statusAddress: status, saveAreaAddress: saveArea,
        saveSlots: Math.max(0, Math.floor((saveEnd - saveArea) / sectorSize)),
        fragments, battery,
        sramBankType: sramBankType !== undefined ? sramBankType : (fragments ? 1 : 0),
        buckets: Math.floor(capacity / CHIS.BUCKET),
    };
}

/** The 4 MB pieces a game list entry is stored in. */
function gameBuckets(item, mapping) {
    if (mapping && mapping.records.has(item.index)) return mapping.records.get(item.index).slice();
    const first = Math.floor((item.romOffsetBlocks * CHIS.BLOCK) / CHIS.BUCKET);
    const count = Math.max(1, Math.ceil((item.romSizeBlocks * CHIS.BLOCK) / CHIS.BUCKET));
    return Array.from({ length: count }, (_, i) => first + i);
}

/** The largest game that could still be added, and the free space in all. */
function freeSpace(layout, games) {
    const used = new Array(layout.buckets).fill(false);
    used[0] = true;
    for (const g of games) for (const b of g.buckets) if (b < used.length) used[b] = true;
    let free = 0, run = 0, best = 0;
    for (let b = 1; b < used.length; b++) {
        if (used[b]) { run = 0; continue; }
        free++;
        run++;
        best = Math.max(best, run);
    }
    const largest = layout.fragments ? Math.min(free, CHIS.MAX_GAME_BUCKETS) : Math.min(best, CHIS.MAX_GAME_BUCKETS);
    return { freeBytes: free * CHIS.BUCKET, largestBytes: largest * CHIS.BUCKET };
}

/**
 * Work out everything to write for a change to the cart.
 *
 * @param layout   from makeLayout
 * @param kept     games staying on the cart, in menu order:
 *                 { title, buckets, saveType, saveIndex, keys, font, cover, header }
 *                 (cover is a pack cover or null)
 * @param added    games to add, placed after the kept ones:
 *                 { title, rom, saveType, save, cover, code }
 * @param removed  games being removed: { buckets }
 * @param menu     null to leave the cart's menu alone, or
 *                 { rom, logoFrom } to install one; logoFrom is a ROM header
 *                 carrying the boot logo, used if no added game has one
 * @param status   the cart's current status, or null to start a new one
 * @param covers   true if the menu shows covers
 * @param coverSector  when the menu stays and it shows covers:
 *                 { address, data, pack } - the sectors holding the cover
 *                 pack as read from the cart, and where the pack is in
 *                 them ({ offset, length }, cart addresses)
 * @param fresh    true to rebuild the head from nothing
 *
 * Returns { jobs, items, games, status, summary }. Each job is one flash
 * sector: { addr, data, label }, in the order to write them: games first,
 * the game list and status last, so a write that stops early leaves the
 * old list in place.
 */
function planChanges({ layout, kept = [], added = [], removed = [], menu = null, status = null,
    covers = false, coverSector = null, fresh = false, date }) {
    const S = layout.sectorSize;
    const jobs = [];
    const sectorJobs = (addr, data, label) => {
        for (let off = 0; off < data.length; off += S) {
            const chunk = blank(S);
            chunk.set(data.subarray(off, Math.min(data.length, off + S)));
            jobs.push({ addr: addr + off, data: chunk, label });
        }
    };

    if (fresh && !menu) throw new ChisBuildError("bad-menu", "Starting the cart over needs a menu to install.");
    if (kept.length + added.length > CHIS.MAX_ITEMS) {
        throw new ChisBuildError("too-many", `The menu lists at most ${CHIS.MAX_ITEMS} games.`);
    }

    // Place the new games in free 4 MB pieces: anywhere on a fragment
    // cart, in one unbroken run otherwise. Biggest first, so large games
    // aren't left without a run that fits.
    const used = new Array(layout.buckets).fill(false);
    used[0] = true;
    for (const g of kept) for (const b of g.buckets) used[b] = true;
    const placed = added.map((g, order) => {
        const size = alignUp(Math.max(g.rom.length, 1), CHIS.BUCKET);
        if (size > CHIS.MAX_GAME_BUCKETS * CHIS.BUCKET) {
            throw new ChisBuildError("bad-rom", `${g.title} is larger than 32 MB.`);
        }
        return { g, order, count: size / CHIS.BUCKET, buckets: null };
    });
    for (const p of placed.slice().sort((a, b) => b.count - a.count || a.order - b.order)) {
        let found = null;
        if (layout.fragments) {
            const free = [];
            for (let b = 1; b < used.length && free.length < p.count; b++) if (!used[b]) free.push(b);
            if (free.length === p.count) found = free;
        } else {
            for (let b = 1; b + p.count <= used.length && !found; b++) {
                let ok = true;
                for (let i = 0; i < p.count; i++) if (used[b + i]) { ok = false; b += i; break; }
                if (ok) found = Array.from({ length: p.count }, (_, i) => b + i);
            }
        }
        if (!found) {
            throw new ChisBuildError("no-space",
                `There isn't room for ${p.g.title} (${p.count * 4} MB). ` +
                (layout.fragments ? "" : "On this cart a game needs its space in one piece. ") +
                "Remove a game first.");
        }
        for (const b of found) used[b] = true;
        p.buckets = found;
    }

    // Save slots: kept games keep theirs, new games take the lowest free ones.
    const slotUsed = new Set();
    if (layout.battery) for (const g of kept) if (g.saveType) slotUsed.add(g.saveIndex);
    const takeSlot = (title) => {
        for (let s = 0; s < layout.saveSlots && s < 256; s++) {
            if (!slotUsed.has(s)) { slotUsed.add(s); return s; }
        }
        throw new ChisBuildError("no-slot",
            `All ${layout.saveSlots} save slots are taken, so ${title} can't keep a save. ` +
            "Remove a game with a save, or add it without one.");
    };

    const games = [];
    for (const g of kept) {
        games.push({
            title: g.title, buckets: g.buckets.slice(), keys: g.keys || 0, font: g.font || 0,
            saveType: layout.battery ? (g.saveType || 0) : 0,
            saveIndex: layout.battery && g.saveType ? g.saveIndex : 0,
            cover: g.cover || null, isNew: false,
        });
    }
    for (const p of placed) {
        const wantsSlot = layout.battery && p.g.saveType > 0;
        const g = {
            title: p.g.title, buckets: p.buckets, keys: 0, font: 0,
            saveType: wantsSlot ? p.g.saveType : 0,
            saveIndex: wantsSlot ? takeSlot(p.g.title) : 0,
            cover: p.g.cover || null, isNew: true,
        };
        games.push(g);

        // The game itself, one 4 MB piece at a time, blank after its end.
        p.buckets.forEach((bucket, i) => {
            const part = blank(CHIS.BUCKET);
            part.set(p.g.rom.subarray(i * CHIS.BUCKET, Math.min(p.g.rom.length, (i + 1) * CHIS.BUCKET)));
            sectorJobs(bucket * CHIS.BUCKET, part, p.g.title);
        });
        if (wantsSlot) {
            const slot = blank(S);
            if (p.g.save) slot.set(p.g.save.subarray(0, S));
            jobs.push({ addr: layout.saveAreaAddress + g.saveIndex * S, data: slot, label: `${p.g.title} save slot` });
        }
    }

    // A removed game's first sector is overwritten so nothing mistakes the
    // leftovers for a game. Pieces a new game took over are already covered.
    const mark = blank(S);
    for (let i = 0; i < S; i++) mark[i] = "CHIS".charCodeAt(i & 3);
    for (const g of removed) {
        if (!g.buckets.length || used[g.buckets[0]]) continue;
        jobs.push({ addr: g.buckets[0] * CHIS.BUCKET, data: mark, label: "removed game" });
    }

    // Covers: every different cover goes into the pack once.
    let pack = null;
    if (covers) {
        const list = [];
        for (const g of games) {
            if (!g.cover) { g.coverIndex = 0xFF; g.coverFlags = 0; continue; }
            let k = list.findIndex((c) => c === g.cover ||
                (c.code === g.cover.code && c.payload.length === g.cover.payload.length &&
                    c.payload.every((v, i) => v === g.cover.payload[i])));
            if (k < 0 && list.length < CHIS.MAX_COVERS) k = list.push(g.cover) - 1;
            g.coverIndex = k < 0 ? 0xFF : k;
            g.coverFlags = k < 0 ? 0 : 1;
        }
        if (!list.length) list.push(makeCover("UNKN", new Uint8Array(CHIS.COVER_W * CHIS.COVER_H).fill(1)));
        pack = buildCoverPack(list);
    } else {
        for (const g of games) { g.coverIndex = 0xFF; g.coverFlags = 0; }
    }

    const items = games.map((g, index) => ({
        index, title: g.title, font: g.font, keys: g.keys,
        romOffsetBlocks: g.buckets[0] * (CHIS.BUCKET / CHIS.BLOCK),
        romSizeBlocks: g.buckets.length * (CHIS.BUCKET / CHIS.BLOCK),
        saveType: g.saveType, saveIndex: g.saveIndex,
        coverIndex: g.coverIndex, coverFlags: g.coverFlags,
    }));
    if (!layout.fragments) {
        for (const g of games) {
            if (g.buckets.some((b, i) => b !== g.buckets[0] + i)) {
                throw new ChisBuildError("layout", `${g.title} is stored in scattered pieces, which this cart's layout can't list.`);
            }
        }
    }

    // The status carries on unless a removed game is the one whose save is
    // still waiting in the save chip: its slot may now belong to another game.
    let newStatus;
    if (status && !fresh) {
        newStatus = Object.assign({}, status);
        const pending = status.battery && status.lastBootSaveType !== 0;
        const stillThere = kept.some((g) => g.saveType && g.saveIndex === status.lastBootSaveIndex);
        if (!layout.battery || (pending && !stillThere)) newStatus = clearLastBoot(newStatus);
        else if (kept.length !== games.length || removed.length) newStatus.lastBootMenuIndex = 0xFFFF;
    } else {
        newStatus = clearLastBoot({ version: 0 });
    }
    Object.assign(newStatus, {
        statusAddress: layout.statusAddress, sectorSize: S,
        battery: layout.battery, sramBankType: layout.sramBankType,
    });
    const statusSector = buildStatusSector(newStatus);
    const itemList = buildItemList(items);

    if (menu) {
        const info = menuInfo(menu.rom);
        if (!info.valid) throw new ChisBuildError("bad-menu", "That file isn't a GBA menu ROM.");
        if (layout.fragments && !info.fragments) {
            throw new ChisBuildError("bad-menu", "This cart stores games in scattered pieces, which this menu can't run. Pick the Switch-style menu.");
        }
        const prepared = prepareMenuRom(menu.rom, date);
        if (itemListAddressFor(prepared.length) !== layout.itemListAddress) {
            throw new ChisBuildError("bad-menu", "This menu ROM's size puts its game list somewhere else than this cart's layout does.");
        }
        const area = blank(layout.itemListAddress);
        area.set(prepared);
        if (pack) {
            const at = CHIS.COVER_TRAILER - pack.length;
            if (at < prepared.length) {
                throw new ChisBuildError("layout", "The covers don't fit next to this menu. Use fewer or simpler covers.");
            }
            area.set(pack, at);
            area.set(buildCoverTrailer(at, pack.length), CHIS.COVER_TRAILER);
        }
        // The menu ROM ships without the logo the GBA checks before it
        // starts a cartridge, so borrow it from a game.
        if (!hasValidBootLogo(area)) {
            const donor = added.map((g) => g.rom).concat(menu.logoFrom || []).find(hasValidBootLogo);
            if (donor) area.set(donor.subarray(0x04, 0xA0), 0x04);
        }
        writeHeaderMetadata(area, computeRomCode(statusSector.subarray(0, 16), itemList));
        sectorJobs(0, area, "menu");
    } else if (pack) {
        if (!coverSector) throw new ChisBuildError("layout", "The cart's cover pack wasn't read.");
        const at = CHIS.COVER_TRAILER - pack.length;
        const data = coverSector.data.slice();
        const base = coverSector.address;
        if (coverSector.pack) {
            data.fill(0xFF, coverSector.pack.offset - base, coverSector.pack.offset + coverSector.pack.length - base);
        }
        // The pack grows downwards towards the end of the menu ROM, so the
        // space it needs must be empty.
        if (at < base || data.subarray(at - base, CHIS.COVER_TRAILER - base).some((v) => v !== 0xFF)) {
            throw new ChisBuildError("layout", "The covers don't fit next to the cart's menu. Use fewer or simpler covers.");
        }
        data.set(pack, at - base);
        data.set(buildCoverTrailer(at, pack.length), CHIS.COVER_TRAILER - coverSector.address);
        sectorJobs(coverSector.address, data, "covers");
    }

    if (fresh) {
        // Nothing of an earlier layout may survive in the head, and no
        // leftover game elsewhere may look like one that's on the cart.
        const touched = new Set(jobs.map((j) => j.addr));
        for (let a = layout.itemListAddress + S; a < CHIS.HEAD; a += S) {
            if (a === layout.statusAddress || (layout.fragments && a === CHIS.MAPPING_OFFSET)) continue;
            if (!touched.has(a)) jobs.push({ addr: a, data: blank(S), label: "head" });
        }
        for (let b = 1; b < layout.buckets; b++) {
            if (!used[b]) jobs.push({ addr: b * CHIS.BUCKET, data: blank(S), label: "unused space" });
        }
    }

    if (layout.fragments) {
        jobs.push({ addr: CHIS.MAPPING_OFFSET, data: buildMappingSector(games.map((g) => g.buckets), layout.capacity), label: "fragment map" });
    }
    const listSector = blank(S);
    listSector.set(itemList);
    jobs.push({ addr: layout.itemListAddress, data: listSector, label: "game list" });
    jobs.push({ addr: layout.statusAddress, data: statusSector, label: "status" });

    return {
        jobs, items, games, status: newStatus,
        summary: {
            addedBytes: placed.reduce((n, p) => n + p.count * CHIS.BUCKET, 0),
            sectors: jobs.length,
            hasLogo: menu ? hasValidBootLogo(jobs.find((j) => j.addr === 0).data) : null,
        },
    };
}

return {
    CHIS, ChisBuildError, crc32, sha1,
    hasValidBootLogo, parseGbaHeader, headerChecksum,
    parseStatus, buildStatusSector, clearLastBoot,
    normalizeTitle, parseItem, parseItemList, encodeItem, buildItemList, buildItemListSector,
    parseManifest, parseMapping, buildMappingSector,
    coverPalette, quantizeCover, lz77Compress, lz77Decompress, makeCover, coverPixels, coverToRgba,
    buildCoverPack, parseCoverPack, parseCoverTrailer, buildCoverTrailer,
    menuInfo, prepareMenuRom, itemListAddressFor, computeRomCode, writeHeaderMetadata,
    makeLayout, gameBuckets, freeSpace, planChanges,
};

})();

if (typeof window !== "undefined") window.ChisBuild = ChisBuild;
if (typeof module !== "undefined" && module.exports) module.exports = { ChisBuild };
