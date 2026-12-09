/**
 * Reads and rewrites ChisFlash 1.0G multi-game carts: a 128 MB flash chip
 * (S29GL01G) behind a bank register, with a menu the GBA boots into.
 *
 * The GBA only sees 32 MB of a cartridge. The cart's register (two bytes in
 * the save area, 0x0E000002 and 0x0E000003) slides that view across the
 * chip in 4 MB steps. Like the cart's own tool, this file points the view
 * at one 4 MB piece at a time and only ever touches the first 4 MB of it.
 *
 * The register shares its address with bytes 2 and 3 of the cart's save
 * chip, and on these carts a write reaches both. A game played last keeps
 * its newest save in that chip until the menu next starts a game, so those two
 * bytes are read before the register is first touched and put back after
 * every operation.
 *
 * Everything on the GBA side is the dumper's ordinary machinery: cart op
 * programs (web/gba_flash.js) for the register, the flash commands and
 * small reads, and the dumper's ROM stream for large reads. The cart's data
 * formats, and the plan for a change, are in web/chisflash_build.js.
 */

"use strict";

const ChisFlashCart = (() => {

const inNode = typeof module !== "undefined" && module.exports;
const B = inNode ? require("./chisflash_build.js").ChisBuild : ChisBuild;
const F = inNode ? require("./gba_flash.js") : { GbaFlashcart, CartOpProgram, CARTOP, FlashcartError };
const { CHIS } = B;

function patcher() {
    if (!inNode) return typeof ChisPatch !== "undefined" ? ChisPatch : null;
    try { return require("./chisflash_patch.js").ChisPatch; } catch (e) { return null; }
}

const BUCKET = CHIS.BUCKET;
const SRAM_BANK = 0x10000;
const SRAM_BANK_REGISTER = 0x1000000;   // a ROM address: writing 0 or 1 picks the save chip's half
const CHM1_ID = [0x43, 0x48, 0x4D, 0x31, 1, 3, 63, 8];
const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const isBlank = (b) => { for (let i = 0; i < b.length; i++) if (b[i] !== 0xFF) return false; return true; };

class ChisFlashError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "ChisFlashError";
        this.code = code; // not-chisflash | unsupported | mapper | no-save | size-mismatch | verify |
                          // stale | no-logo | reinsert
    }
}

class ChisFlashCart {
    /**
     * @param client  a GbaCartClient: runOps(buf, timeoutMs) and
     *                dumpRange(start, length, onProgress)
     */
    constructor(client, { log = () => {}, profiles = null } = {}) {
        this.client = client;
        this.log = log;
        // The flash writer reports every chip ID it tries; only its problems matter here.
        this.fc = new F.GbaFlashcart(client, { log: (m, type) => { if (type === "error") log(m, type); }, profiles });
        this.cart = null;   // what detect() found
        this.state = null;  // what read() found
        this.shadow = null;     // save chip bytes 2 and 3 as they were before the register was touched
        this.clobbered = false; // register writes show up in the save chip
        this.parked = false;    // those bytes were put back, which moved the register
    }

    cancel() { this.fc.cancel(); }

    _exec(prog, timeoutMs) { return this.fc.exec(prog, timeoutMs); }
    _select(prog, bucket) { this.fc._selectBank(prog, this.cart.profile, bucket); }

    async _point(bucket) {
        const prog = new F.CartOpProgram();
        this._select(prog, bucket);
        await this._exec(prog);
    }

    /** True while the save chip holds something nothing else has a copy of. */
    _saveChipLive() {
        const st = this.state;
        if (!st || !st.layout) return true;
        return st.layout.battery && st.status.lastBootSaveType !== 0;
    }

    /**
     * Finish an operation: put the save chip's two bytes back if they
     * matter, otherwise point the cart at its start. Runs even after a
     * cancel, so it goes around the cancel checks.
     */
    async _park() {
        const prog = new F.CartOpProgram();
        const restore = this.cart && this.shadow && this.clobbered && this._saveChipLive();
        if (restore) {
            prog.w8s(2, this.shadow[0]);
            prog.w8s(3, this.shadow[1]);
        } else if (this.cart) {
            this._select(prog, 0);
        } else {
            return;
        }
        const client = this.client, was = client.cancelRequested;
        client.cancelRequested = false;
        try {
            await client.runOps(prog.build(), 10000);
            if (restore) this.parked = true;
        } catch (e) {
            this.log(`Couldn't leave the cart's bank register tidy: ${e.message}`, "error");
        } finally {
            client.cancelRequested = was;
        }
    }

    /**
     * Start an operation. Putting the save chip's bytes back can freeze the
     * register (bit 7 of byte 3 is its lock), so if that was done, make
     * sure the cart still switches before trusting anything read from it.
     */
    async _resume() {
        this.fc.cancelRequested = false;   // a Cancel belongs to the operation it stopped
        if (!this.parked) return;
        this.parked = false;
        const st = this.state;
        if (!st) return;
        const other = st.pieces.findIndex((p) => p.crc !== st.pieces[0].crc);
        const prog = new F.CartOpProgram();
        this._select(prog, 0);
        const h0 = prog.crc32(0, 0x400);
        let h1 = null;
        if (other > 0) {
            this._select(prog, other);
            h1 = prog.crc32(0, 0x400);
            this._select(prog, 0);
        }
        const r = await this._exec(prog);
        if (r.word(h0) !== st.pieces[0].crc || (h1 && r.word(h1) !== st.pieces[other].crc)) {
            // Checking set the register again; leave the save chip right.
            await this._park();
            this.parked = false;
            this.state = null;
            throw new ChisFlashError("reinsert",
                "The cart stopped switching between its parts, which happens after its save chip was written or put back as it was. " +
                "Take the cartridge out, put it back in, and read it again.");
        }
    }

    /**
     * After a write: note what each piece starts with now, so _resume()
     * compares against the cart as it is. The rest of the state is out of
     * date until the cart is read again.
     */
    async _afterWrite() {
        const st = this.state;
        if (!st) return;
        const prog = new F.CartOpProgram();
        const hs = st.pieces.map((_, b) => {
            this._select(prog, b);
            return prog.crc32(0, 0x400);
        });
        this._select(prog, 0);
        const r = await this._exec(prog);
        st.pieces.forEach((p, b) => { p.crc = r.word(hs[b]); });
        st.needsRead = true;
    }

    /** Run one whole operation with the start and finish above around it. */
    async _session(fn) {
        await this._resume();
        try {
            return await fn();
        } finally {
            await this._park();
        }
    }

    // ------------------------------------------------------------ detection

    /**
     * Check that the cart in the slot is a ChisFlash 1.0G. Returns
     * { name, capacity, sectorSize, flashId, chm1 } or throws not-chisflash.
     * chm1 is true for carts with fragment-management hardware, which can
     * run a game stored in scattered 4 MB pieces.
     */
    async detect() {
        this.cart = null;
        this.state = null;
        this.parked = false;
        // Before anything writes the bank register.
        const pre = new F.CartOpProgram();
        const hShadow = pre.rd8s(2, 2);
        this.shadow = (await this._exec(pre)).bytes(hShadow, 2).slice();
        this.clobbered = false;
        const det = await this.fc.detect();
        const p0 = det.profile, id = det.flashId;
        let prog = new F.CartOpProgram();
        let ext = null, ident = null;
        if (F.GbaFlashcart.commandSet(p0) === "AMD" && p0.commands.read_identifier && !p0.synthetic) {
            F.GbaFlashcart._writeCmds(prog, p0.commands.read_identifier);
            ext = prog.rd16(0x1C, 4);
            F.GbaFlashcart._writeCmds(prog, p0.commands.reset);
        }
        // Fragment-management carts answer three reads at the top of the
        // save area with a signature.
        prog.rd8s(0xFFF0, 1);
        prog.rd8s(0xFFE0, 1);
        prog.rd8s(0xFFD0, 1);
        ident = prog.rd8s(0xFFF0, 8);
        const r = await this._exec(prog);

        const dev1 = id[2] | (id[3] << 8);
        const dev2 = ext ? (r.bytes(ext, 4)[0] | (r.bytes(ext, 4)[1] << 8)) : 0;
        const cfi = det.cfi;
        let capacity = cfi && cfi.deviceSize;
        if (!capacity && dev2 === 0x2228) capacity = 0x8000000;
        // What the ordinary detection found goes along with a refusal, so
        // the page can carry on with the cart as a single-ROM flash cart.
        const refuse = (code, message) => Object.assign(new ChisFlashError(code, message), { detected: det });
        if (!ext || dev1 !== 0x227E || !capacity || capacity <= 0x2000000) {
            throw refuse("not-chisflash",
                "This isn't a ChisFlash 1.0G: its flash chip isn't the 1 Gbit one those carts use.");
        }
        if (dev2 === 0x2248 || capacity > 0x8000000) {
            throw refuse("unsupported",
                `This cart has a ${capacity >> 20} MB chip made of two stacked chips, which isn't supported as a multi-game cart yet.`);
        }
        const regions = cfi ? cfi.regions : [[CHIS.SECTOR, capacity / CHIS.SECTOR]];
        if (regions.length !== 1 || regions[0][0] !== CHIS.SECTOR) {
            throw refuse("unsupported", "This chip's sector layout isn't the one a ChisFlash 1.0G uses.");
        }

        const profile = Object.assign({}, p0, {
            id: "CHISFLASH_1G",
            names: [`ChisFlash 1.0G (${capacity >> 20} MB)`],
            flash_ids: [Array.from(id.subarray(0, 4))],
            flash_size: capacity,
            flash_bank_size: BUCKET,
            flash_bank_select_type: 3,
            sector_size: CHIS.SECTOR,
        });
        this.fc.detected = Object.assign({}, det, { profile, candidates: [profile] });
        this.cart = {
            name: profile.names[0], profile, capacity, sectorSize: CHIS.SECTOR,
            flashId: Uint8Array.from([...id.subarray(0, 4), ...r.bytes(ext, 4)]),
            chm1: sameBytes(Array.from(r.bytes(ident, 8)), CHM1_ID),
        };
        return this.cart;
    }

    // ------------------------------------------------------------ reading

    /**
     * Read `length` bytes at cart address `addr` through the dumper's ROM
     * stream, one 4 MB piece at a time. Runs of blank flash cost nothing.
     */
    async readRange(addr, length, onProgress) {
        const out = new Uint8Array(length);
        let done = 0;
        while (done < length) {
            this.fc._checkCancel();
            const a = addr + done, bucket = Math.floor(a / BUCKET), off = a % BUCKET;
            const n = Math.min(length - done, BUCKET - off);
            const start = off & ~0xFF, end = (off + n + 0xFF) & ~0xFF;
            await this._point(bucket);
            const base = done;
            const data = await this.client.dumpRange(start, end - start, onProgress
                ? (d) => onProgress(base + Math.min(n, Math.max(0, d - (off - start))), length) : undefined);
            out.set(data.subarray(off - start, off - start + n), done);
            done += n;
        }
        return out;
    }

    /** Read a few bytes with a cart op program: quicker than a stream for small reads. */
    async _readSmall(addr, length) {
        const out = new Uint8Array(length);
        for (let done = 0; done < length;) {
            const a = addr + done, bucket = Math.floor(a / BUCKET), off = a % BUCKET;
            const n = Math.min(length - done, BUCKET - off, 0x3000);
            const start = off & ~1, len = (off + n + 1 & ~1) - start;
            const prog = new F.CartOpProgram();
            this._select(prog, bucket);
            const h = prog.rd16(start, len);
            const r = await this._exec(prog);
            out.set(r.bytes(h, len).subarray(off - start, off - start + n), done);
            done += n;
        }
        return out;
    }

    /**
     * Read what's on the cart: the menu's layout, the game list, and what
     * each 4 MB piece starts with. Returns the state object the page shows
     * and that apply() works from.
     */
    async read({ confirmFile } = {}) {
        await this._resume();
        await this.detect();
        try {
            const st = await this._read();
            // Putting the save chip's bytes back would freeze the register
            // here, leaving the cart unusable until it's reinserted - every
            // time. Filing the waiting save, as the menu itself does, gets
            // around that; it writes to the cart, so the caller is asked.
            const waiting = st.games.find((g) => g.saveInChip);
            if (waiting && this.clobbered && (this.shadow[1] & 0x80)) {
                st.freezes = true;
                if (confirmFile && await confirmFile(waiting)) {
                    await this._fileSave();
                    st.freezes = false;
                    st.filed = waiting;
                }
            }
            return st;
        } finally {
            await this._park();
        }
    }

    async _read() {
        const S = this.cart.sectorSize, buckets = this.cart.capacity / BUCKET;

        let prog = new F.CartOpProgram();
        this._select(prog, 0);
        const hTrailer = prog.rd16(CHIS.COVER_TRAILER, 16);
        const hManifest = prog.rd16(CHIS.MANIFEST_OFFSET, 64);
        const hMap = prog.rd16(CHIS.MAPPING_OFFSET, 4);
        const probes = [];
        for (let a = S; a < CHIS.HEAD; a += S) probes.push({ a, h: prog.rd16(a, 16) });
        let r = await this._exec(prog);
        const trailer = B.parseCoverTrailer(r.bytes(hTrailer, 16));
        const manifest = B.parseManifest(r.bytes(hManifest, 64));
        const hasMap = new DataView(r.bytes(hMap, 4).slice().buffer).getUint32(0, true) === CHIS.MAPPING_MAGIC;
        const candidates = probes.map((p) => B.parseStatus(r.bytes(p.h, 16), p.a, S)).filter(Boolean);

        prog = new F.CartOpProgram();
        const starts = [];
        for (let b = 0; b < buckets; b++) {
            this._select(prog, b);
            starts.push({ crc: prog.crc32(0, 0x400), h: prog.rd16(0, 0xC0) });
        }
        this._select(prog, 0);
        const hRegs = prog.rd8s(2, 2);
        r = await this._exec(prog);
        this.clobbered = !sameBytes(r.bytes(hRegs, 2), this.shadow);
        const pieces = starts.map((s) => {
            const raw = r.bytes(s.h, 0xC0).slice();
            return { crc: r.word(s.crc), raw, blank: isBlank(raw), logo: B.hasValidBootLogo(raw), header: B.parseGbaHeader(raw) };
        });
        // If the register didn't work, every piece would read the same.
        const mapperConfirmed = pieces.some((p) => p.crc !== pieces[0].crc);

        let status = null, items = [];
        if (manifest) {
            const s = candidates.find((c) => c.statusAddress === manifest.statusAddress);
            if (s) {
                status = Object.assign(s, { itemListAddress: manifest.itemListAddress, saveAreaAddress: manifest.saveAreaAddress });
                items = B.parseItemList(await this.readRange(status.itemListAddress, CHIS.ITEM_SIZE * CHIS.MAX_ITEMS));
            }
        }
        if (!status) {
            // More than one sector could start with the status marker (a
            // leftover from another layout); the real one sits right after
            // a game list whose games are where the list says.
            let best = -1;
            for (const c of candidates.slice(0, 4)) {
                const list = B.parseItemList(await this.readRange(c.itemListAddress, CHIS.ITEM_SIZE * CHIS.MAX_ITEMS));
                const found = list.filter((it) => {
                    const p = pieces[Math.floor(it.romOffsetBlocks * CHIS.BLOCK / BUCKET)];
                    return p && p.header;
                }).length;
                const score = 10 + list.length + found * 200 + (c.battery ? 50 : 0);
                if (score > best) { best = score; status = c; items = list; }
            }
        }

        let mapping = null;
        if (status && hasMap) mapping = B.parseMapping(await this.readRange(CHIS.MAPPING_OFFSET, CHIS.SECTOR));

        const layout = status ? B.makeLayout({
            capacity: this.cart.capacity, sectorSize: S,
            itemListAddress: status.itemListAddress, statusAddress: status.statusAddress,
            saveAreaAddress: manifest ? status.saveAreaAddress : (mapping ? CHIS.FRAGMENT_SAVE_AREA : status.saveAreaAddress),
            fragments: !!mapping, battery: status.battery, sramBankType: status.sramBankType,
        }) : null;

        const owned = new Set([0]);
        const games = items.map((item) => {
            const list = B.gameBuckets(item, mapping).filter((b) => b > 0 && b < buckets);
            list.forEach((b) => owned.add(b));
            const first = pieces[list[0]];
            const saveBytes = status.battery ? (CHIS.SAVE_BYTES[item.saveType] || 0) : 0;
            return {
                index: item.index, title: item.title, buckets: list, size: list.length * BUCKET,
                saveType: item.saveType, saveIndex: item.saveIndex, saveBytes,
                keys: item.keys, font: item.font, coverIndex: item.coverIndex, coverFlags: item.coverFlags,
                header: first ? first.header : null, code: first && first.header ? first.header.code : "",
                // The menu only files a game's save away when it next starts
                // a game, so until then the newest save is in the save chip.
                saveInChip: !!(saveBytes && status.lastBootSaveType !== 0 && status.lastBootSaveIndex === item.saveIndex),
                missing: !list.length || !first || !first.header,
            };
        });
        const strays = [];
        for (let b = 1; b < buckets; b++) if (!owned.has(b) && pieces[b].header) strays.push({ bucket: b, header: pieces[b].header });

        this.state = {
            cart: this.cart, layout, status, items, mapping, games, strays, pieces,
            mapperConfirmed,
            covers: !!trailer, coverTrailer: trailer, coverPack: null,
            head: pieces[0].header, headBlank: pieces[0].blank,
            // A cart with a game at the start and no game list was written
            // as a single-game cart.
            single: !status && !!pieces[0].header,
            free: layout ? B.freeSpace(layout, games) : { freeBytes: this.cart.capacity - BUCKET, largestBytes: CHIS.MAX_GAME_BUCKETS * BUCKET },
        };
        return this.state;
    }

    async _coverPack() {
        const st = this.state;
        if (!st.coverTrailer) return null;
        if (!st.coverPack) {
            st.coverPack = B.parseCoverPack(await this.readRange(st.coverTrailer.offset, st.coverTrailer.length));
        }
        return st.coverPack;
    }

    /** The cover of each game on the cart, as RGBA for the page (null where there is none). */
    async readCovers() {
        const pack = await this._session(() => this._coverPack());
        return this.state.games.map((g) =>
            pack && (g.coverFlags & 1) && pack.covers[g.coverIndex] ? B.coverToRgba(pack.covers[g.coverIndex]) : null);
    }

    /** Dump one game. The empty flash after it is left off. */
    async dumpGame(game, onProgress) {
        const total = game.buckets.length * BUCKET;
        const out = new Uint8Array(total);
        await this._session(async () => {
            for (let i = 0; i < game.buckets.length; i++) {
                const part = await this.readRange(game.buckets[i] * BUCKET, BUCKET,
                    onProgress ? (d) => onProgress(i * BUCKET + d, total) : undefined);
                out.set(part, i * BUCKET);
            }
        });
        let end = out.length;
        while (end > 0 && out[end - 1] === 0xFF) end--;
        return out.subarray(0, Math.max(0xC0, (end + 3) & ~3));
    }

    /** Dump the whole chip, up to the last sector that holds anything. */
    async dumpCart(onProgress) {
        const total = this.cart.capacity;
        const out = new Uint8Array(total);
        await this._session(async () => {
            for (let a = 0; a < total; a += BUCKET) {
                out.set(await this.readRange(a, BUCKET, onProgress ? (d) => onProgress(a + d, total) : undefined), a);
            }
        });
        let end = total;
        while (end > 0 && out[end - 1] === 0xFF) end--;
        return out.subarray(0, Math.max(CHIS.SECTOR, Math.ceil(end / CHIS.SECTOR) * CHIS.SECTOR));
    }

    // ------------------------------------------------------------ saves

    /**
     * Where a game's save is: { kind, bytes, address? }.
     *   "chip": in the battery-backed save chip (the game played last)
     *   "slot": filed in the game's flash save slot
     *   "rom":  inside the game's own flash space (carts without a battery,
     *           games patched to save there)
     *   "none"
     */
    async saveLocation(game) {
        const st = this.state;
        if (st.layout.battery) {
            if (!game.saveBytes) return { kind: "none", bytes: 0 };
            if (game.saveInChip) return { kind: "chip", bytes: Math.min(game.saveBytes, st.status.sramBankType === 1 ? 0x20000 : 0x10000) };
            return { kind: "slot", bytes: game.saveBytes, address: st.layout.saveAreaAddress + game.saveIndex * st.layout.sectorSize };
        }
        const P = patcher();
        if (!P) return { kind: "none", bytes: 0 };
        const size = game.buckets.length * BUCKET;
        const physical = (off) => game.buckets[Math.floor(off / BUCKET)] * BUCKET + (off % BUCKET);
        const readLogical = async (off, len) => {
            const out = new Uint8Array(len);
            for (let done = 0; done < len;) {
                const n = Math.min(len - done, BUCKET - ((off + done) % BUCKET));
                out.set(await this._readSmall(physical(off + done), n), done);
                done += n;
            }
            return out;
        };
        const found = await P.locateBatterylessSave(readLogical, size);
        if (!found) return { kind: "none", bytes: 0 };
        return { kind: "rom", bytes: found.length, address: physical(found.offset) };
    }

    async _sramBank(bank) {
        const prog = new F.CartOpProgram();
        prog.w16(SRAM_BANK_REGISTER, bank ? 1 : 0);
        prog.delay(100000);
        await this._exec(prog);
    }

    async _readSram(bytes, onProgress) {
        const out = new Uint8Array(bytes);
        const banks = Math.ceil(bytes / SRAM_BANK);
        try {
            for (let bank = 0; bank < banks; bank++) {
                if (banks > 1) await this._sramBank(bank);
                const n = Math.min(SRAM_BANK, bytes - bank * SRAM_BANK);
                for (let off = 0; off < n; off += 0x2000) {
                    const len = Math.min(0x2000, n - off);
                    const prog = new F.CartOpProgram();
                    const h = prog.rd8s(off, len);
                    const r = await this._exec(prog);
                    out.set(r.bytes(h, len), bank * SRAM_BANK + off);
                    if (onProgress) onProgress(bank * SRAM_BANK + off + len, bytes);
                }
            }
        } finally {
            if (banks > 1) await this._sramBank(0).catch(() => {});
        }
        // Bytes 2 and 3 were overwritten when the register was set to read
        // the cart; the originals were kept.
        if (this.clobbered && bytes > 3) out.set(this.shadow, 2);
        return out;
    }

    async _writeSram(data, onProgress) {
        const banks = Math.ceil(data.length / SRAM_BANK);
        try {
            for (let bank = 0; bank < banks; bank++) {
                if (banks > 1) await this._sramBank(bank);
                const part = data.subarray(bank * SRAM_BANK, Math.min(data.length, (bank + 1) * SRAM_BANK));
                for (let off = 0; off < part.length; off += 0x4000) {
                    const chunk = part.subarray(off, Math.min(part.length, off + 0x4000));
                    const prog = new F.CartOpProgram();
                    prog.wr8s(prog.attach(chunk), off, chunk.length);
                    await this._exec(prog);
                    if (onProgress) onProgress(bank * SRAM_BANK + off + chunk.length, data.length);
                }
                const prog = new F.CartOpProgram();
                const h = prog.crc8s(0, part.length);
                const r = await this._exec(prog);
                if (r.word(h) !== B.crc32(part)) {
                    throw new ChisFlashError("verify", "The save chip didn't keep what was written to it. Clean the cart's contacts and try again.");
                }
            }
        } finally {
            if (banks > 1) await this._sramBank(0).catch(() => {});
        }
    }

    /** Read a game's save. Returns { data, kind }. */
    async dumpSave(game, onProgress) {
        if (this.state.layout.battery && game.saveInChip) {
            // Only the save chip is read, so this works even while the
            // bank register is frozen.
            const loc = await this.saveLocation(game);
            return { data: await this._readSram(loc.bytes, onProgress), kind: loc.kind };
        }
        return this._session(async () => {
            const loc = await this.saveLocation(game);
            if (loc.kind === "none") throw new ChisFlashError("no-save", `${game.title} has no save on this cart.`);
            if (loc.kind === "chip") return { data: await this._readSram(loc.bytes, onProgress), kind: loc.kind };
            return { data: await this.readRange(loc.address, loc.bytes, onProgress), kind: loc.kind };
        });
    }

    /**
     * Do what the menu does before it starts a game: copy the save chip,
     * which holds the save of the game played last, into that game's flash
     * slot, and note in the status that nothing is waiting any more.
     */
    fileSave() {
        return this._session(() => this._fileSave());
    }

    async _fileSave() {
        const st = this.state;
        const game = st.games.find((g) => g.saveInChip);
        if (!game) throw new ChisFlashError("no-save", "No save is waiting in the save chip.");
        const S = this.cart.sectorSize;
        const slot = new Uint8Array(S);
        // The menu files the whole chip, whatever the game's save size.
        slot.set(await this._readSram(st.status.sramBankType === 1 ? 0x20000 : 0x10000));
        const status = Object.assign({}, st.status, { lastBootSaveIndex: 0xFF, lastBootSaveType: 0 });
        await this.fc.writeSectors([
            { addr: st.layout.saveAreaAddress + game.saveIndex * S, data: slot },
            { addr: st.layout.statusAddress, data: B.buildStatusSector(status) },
        ]);
        st.status = status;
        game.saveInChip = false;
        return game;
    }

    /**
     * Write a game's save. Carts and tools give the same game different
     * amounts of save memory (the list on the cart says how much), so the
     * file needn't match: a longer one is cut to fit and a shorter one goes
     * at the start. Returns { kind, bytes, cut }: how much was written, and
     * how much of the file was left out.
     */
    restoreSave(game, data, onProgress) {
        return this._session(() => this._restoreSave(game, data, onProgress));
    }

    async _restoreSave(game, data, onProgress) {
        const loc = await this.saveLocation(game);
        if (loc.kind === "none") throw new ChisFlashError("no-save", `${game.title} has no save on this cart.`);
        if (!data.length) throw new ChisFlashError("size-mismatch", "The save file is empty.");
        const cut = Math.max(0, data.length - loc.bytes);
        if (cut) data = data.subarray(0, loc.bytes);
        const done = { kind: loc.kind, bytes: data.length, cut };
        if (loc.kind === "chip") {
            await this._writeSram(data, onProgress);
            // The new save's bytes 2 and 3 went through the bank register
            // too. They are now what must be left in the chip.
            if (data.length > 3) {
                this.shadow = data.slice(2, 4);
                this.clobbered = true;
            }
            return done;
        }
        const S = this.cart.sectorSize;
        const first = Math.floor(loc.address / S) * S, last = Math.ceil((loc.address + data.length) / S) * S;
        let area;
        if (loc.kind === "slot") {
            area = new Uint8Array(last - first);   // a filed save is padded with zeros
        } else {
            area = await this.readRange(first, last - first);
        }
        area.set(data, loc.address - first);
        const jobs = [];
        for (let a = first; a < last; a += S) jobs.push({ addr: a, data: area.subarray(a - first, a - first + S) });
        await this.fc.writeSectors(jobs, { onProgress: onProgress ? (d, t, phase) => phase === "write" && onProgress(d, t) : undefined });
        return done;
    }

    // ------------------------------------------------------------ writing

    /**
     * On a cart where every piece reads the same (usually a blank one)
     * there's no telling whether the bank register works. Write one sector
     * of a game and make sure it didn't turn up at the start of the chip.
     */
    async _proveMapper(jobs, onProgress) {
        const probe = jobs.find((j) => j.addr >= BUCKET && !isBlank(j.data));
        if (!probe) return;
        const inHead = probe.addr % BUCKET;
        const crcAt = async (bucket) => {
            const prog = new F.CartOpProgram();
            this._select(prog, bucket);
            const h = prog.crc32(inHead, probe.data.length);
            this._select(prog, 0);
            return (await this._exec(prog)).word(h);
        };
        const before = await crcAt(0);
        await this.fc.writeSectors([probe], { onProgress });
        if (await crcAt(0) !== before) {
            throw new ChisFlashError("mapper",
                "This cart doesn't switch between its 4 MB pieces the way a ChisFlash 1.0G does, so nothing more was written. " +
                "The start of the cart now holds part of a game: write the cart again with its own tool.");
        }
        this.state.mapperConfirmed = true;
    }

    /**
     * Change what's on the cart.
     *
     * @param keep    games (from read()) that stay, in the order the menu
     *                should list them
     * @param add     games to add after them:
     *                { title, rom, saveType, save, cover, code }
     *                saveType is 0 (none), 1 (32 KB), 2 (64 KB) or 3 (128 KB)
     *                and only matters on carts with a battery; cover is 56x56
     *                RGBA pixels or null
     * @param menu    a menu ROM to install, or null to leave the cart's menu
     * @param fresh   true to start the cart over: needs a menu
     * @param battery for a cart with no layout yet (or fresh): whether its
     *                saves are battery-backed
     * @param fragments  for the same: store games in scattered pieces
     *                (fragment-management carts only)
     * @param allowNoLogo  install a menu even when no game can lend it the
     *                logo a GBA checks before starting a cartridge
     */
    apply(changes = {}) {
        return this._session(() => this._apply(changes));
    }

    async _apply({ keep = null, add = [], menu = null, fresh = false, battery = false, fragments = false,
        allowNoLogo = false, onProgress } = {}) {
        const st = this.state;
        if (!st || st.needsRead) throw new ChisFlashError("stale", "Read the cart first.");
        const starting = fresh || !st.layout;
        if (starting && !menu) throw new ChisFlashError("stale", "This cart has no menu yet: pick one to install.");
        const kept = starting ? [] : (keep || st.games);
        const removed = starting ? [] : st.games.filter((g) => !kept.includes(g));

        const info = menu ? B.menuInfo(menu) : null;
        let layout = st.layout;
        if (starting) {
            if (fragments && !this.cart.chm1) {
                throw new ChisFlashError("unsupported", "Only fragment-management carts can store a game in scattered pieces.");
            }
            layout = B.makeLayout({
                capacity: this.cart.capacity, sectorSize: this.cart.sectorSize,
                itemListAddress: B.itemListAddressFor(B.prepareMenuRom(menu).length),
                fragments, battery,
            });
        }
        const covers = menu ? info.covers : st.covers;

        let pack = null, coverSector = null;
        if (!starting && st.covers) {
            pack = await this._coverPack();
            if (!menu && covers) {
                const address = Math.floor((CHIS.COVER_TRAILER - 1) / layout.sectorSize) * layout.sectorSize;
                coverSector = {
                    address, pack: st.coverTrailer,
                    data: await this.readRange(address, layout.itemListAddress - address),
                };
            }
        }

        const plan = B.planChanges({
            layout, status: starting ? null : st.status, fresh: starting, covers, coverSector,
            kept: kept.map((g) => ({
                title: g.title, buckets: g.buckets, saveType: g.saveType, saveIndex: g.saveIndex,
                keys: g.keys, font: g.font,
                cover: pack && (g.coverFlags & 1) ? pack.covers[g.coverIndex] || null : null,
            })),
            added: add.map((g) => ({
                title: g.title, rom: g.rom, saveType: g.saveType || 0, save: g.save || null,
                cover: covers && g.cover ? B.makeCover(g.code || "", B.quantizeCover(g.cover)) : null,
            })),
            removed,
            menu: menu ? { rom: menu, logoFrom: st.pieces.filter((p) => p.logo).map((p) => p.raw) } : null,
        });
        if (menu && !plan.summary.hasLogo && !allowNoLogo) {
            throw new ChisFlashError("no-logo",
                "The menu needs the logo every GBA cartridge starts with, which is copied from a game, " +
                "and none of these games has it. Without it a GBA won't start the cart.");
        }

        if (!st.mapperConfirmed) await this._proveMapper(plan.jobs, onProgress);
        const res = await this.fc.writeSectors(plan.jobs, { onProgress });
        // What the save chip holds only matters if the new status still
        // points at it.
        st.status = plan.status;
        st.layout = layout;
        await this._afterWrite();
        return Object.assign(res, { games: plan.games.length });
    }

    /**
     * Write a whole cart image, such as a backup made with dumpCart() or a
     * multicart built on a computer. Sectors past the image are left alone.
     */
    writeImage(image, onProgress) {
        return this._session(() => this._writeImage(image, onProgress));
    }

    async _writeImage(image, onProgress) {
        if (image.length > this.cart.capacity) {
            throw new ChisFlashError("size-mismatch",
                `The image is ${image.length} bytes but the cart holds ${this.cart.capacity}.`);
        }
        const S = this.cart.sectorSize;
        const jobs = [];
        const push = (from, to) => {
            for (let a = from; a < to; a += S) {
                let data = image.subarray(a, Math.min(image.length, a + S));
                if (data.length < S) { const full = new Uint8Array(S).fill(0xFF); full.set(data); data = full; }
                jobs.push({ addr: a, data });
            }
        };
        // Games first, the head last: the menu only shows up once
        // everything it lists is in place.
        push(Math.min(BUCKET, image.length), image.length);
        push(0, Math.min(BUCKET, image.length));
        if (this.state && !this.state.mapperConfirmed) await this._proveMapper(jobs, onProgress);
        const res = await this.fc.writeSectors(jobs, { onProgress });
        if (this.state) this.state.layout = null;   // whatever the image says: not known until read
        await this._afterWrite();
        return res;
    }
}

ChisFlashCart.Error = ChisFlashError;
return ChisFlashCart;

})();

if (typeof window !== "undefined") window.ChisFlashCart = ChisFlashCart;
if (typeof module !== "undefined" && module.exports) module.exports = { ChisFlashCart };
