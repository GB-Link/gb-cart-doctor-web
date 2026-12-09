/**
 * Tests ChisFlash 1.0G support without hardware. The page's real code
 * (web/chisflash.js, web/chisflash_build.js and the flash writer in
 * web/gba_flash.js) drives the dumper's real cart operations against a
 * simulated 128 MB multi-game cart from web/test/flashsim/flashsim.c.
 *
 * Run:  node web/test/chisflash_test.mjs [filter]
 * Needs a C compiler (cc).
 */

import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SimCart, removeSim } from "./flashsim/simcart.mjs";

const require = createRequire(import.meta.url);
const { ChisFlashCart } = require("../chisflash.js");
const { ChisBuild: B } = require("../chisflash_build.js");
const { FLASHCART_PROFILES } = require("../flashcart_profiles.js");
const { ChisPatch } = require("../chisflash_patch.js");

const here = dirname(fileURLToPath(import.meta.url));
const menuFile = (name) => new Uint8Array(readFileSync(join(here, "..", "chisflash", name)));
const MENU_NS = menuFile("menu_NS.gba");
const MENU_CLASSIC = menuFile("lk_multimenu.gba");

const MB = 0x100000, BUCKET = 4 * MB, S = 0x20000;
const CART = ["multi=1", "size=0x8000000", "sector=0x20000", "buf=512", "fill=ff",
    "mfr=0x01", "dev=0x227E", "dev2=0x2228", "dev3=0x2201"];

/** A stand-in game: a GBA header with a title and code, then noise. */
function makeGame(title, code, size, seed) {
    const rom = new Uint8Array(size);
    let x = (seed * 2654435761) >>> 0 || 1;
    for (let i = 0; i < size; i++) {
        x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
        rom[i] = x & 0xFF;
    }
    rom.fill(0, 0xA0, 0xC0);
    for (let i = 0; i < title.length; i++) rom[0xA0 + i] = title.charCodeAt(i);
    for (let i = 0; i < 4; i++) rom[0xAC + i] = code.charCodeAt(i);
    rom[0xB2] = 0x96;
    rom[0xBD] = B.headerChecksum(rom);
    rom[size - 1] = 0x5A;   // so the dump's trim keeps the full length
    return rom;
}

function makeCoverImage(seed) {
    const px = new Uint8ClampedArray(56 * 56 * 4);
    for (let y = 0; y < 56; y++) for (let x = 0; x < 56; x++) {
        const i = (y * 56 + x) * 4;
        px[i] = (x * 4 + seed * 40) & 0xFF;
        px[i + 1] = (y * 4) & 0xFF;
        px[i + 2] = (seed * 90) & 0xFF;
        px[i + 3] = 255;
    }
    return px;
}

async function open(extra = []) {
    const sim = new SimCart(CART.concat(extra));
    const cart = new ChisFlashCart(sim, { profiles: FLASHCART_PROFILES });
    await cart.detect();
    return { sim, cart };
}

const sameBytes = (a, b) => Buffer.from(a.buffer, a.byteOffset, a.length).equals(Buffer.from(b.buffer, b.byteOffset, b.length));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test("detects the cart, and tells a fragment-management one apart", async () => {
    const a = await open();
    const b = await open(["chm1=1"]);
    try {
        assert.equal(a.cart.cart.capacity, 0x8000000);
        assert.equal(a.cart.cart.chm1, false);
        assert.equal(b.cart.cart.chm1, true);
        assert.match(a.cart.cart.name, /ChisFlash 1\.0G \(128 MB\)/);
    } finally { a.sim.close(); b.sim.close(); }
});

test("an ordinary 16 MB flash cart is not taken for one", async () => {
    const sim = new SimCart(["size=0x1000000", "sector=0x20000", "buf=512", "fill=ff",
        "mfr=0x01", "dev=0x227E", "dev2=0x2221", "dev3=0x2201"]);
    try {
        const cart = new ChisFlashCart(sim, { profiles: FLASHCART_PROFILES });
        await assert.rejects(cart.detect(), (e) => e.code === "not-chisflash");
    } finally { sim.close(); }
});

test("a blank cart gets a menu and games, and reads back", async () => {
    const { sim, cart } = await open();
    try {
        let st = await cart.read();
        assert.equal(st.layout, null);
        assert.equal(st.headBlank, true);
        assert.equal(st.mapperConfirmed, false);

        const a = makeGame("ALPHA", "AAAE", 5 * MB + 0x1234, 1);
        const b = makeGame("BRAVO", "BBBE", 9 * MB, 2);
        const res = await cart.apply({
            menu: MENU_CLASSIC, battery: true, allowNoLogo: true,
            add: [{ title: "Alpha Quest", rom: a, saveType: 2 }, { title: "Bravo", rom: b, saveType: 0 }],
        });
        assert.equal(res.games, 2);

        st = await cart.read();
        assert.equal(st.mapperConfirmed, true);
        assert.equal(st.layout.itemListAddress, 0xC0000);
        assert.equal(st.layout.statusAddress, 0xE0000);
        assert.equal(st.layout.saveAreaAddress, 0x100000);
        assert.equal(st.layout.battery, true);
        assert.equal(st.layout.fragments, false);
        assert.deepEqual(st.games.map((g) => [g.title, g.buckets, g.saveType, g.code]), [
            ["Alpha Quest", [4, 5], 2, "AAAE"],   // the bigger game was placed first
            ["Bravo", [1, 2, 3], 0, "BBBE"],
        ]);
        assert.equal(st.games[0].saveIndex, 0);
        assert.equal(st.covers, false);
        assert.equal(st.free.freeBytes, (32 - 1 - 5) * BUCKET);

        // The menu is at the start, with a code of its own and a good header checksum.
        const head = new Uint8Array(await sim.dump(0, 0xC0000));
        assert.ok(sameBytes(head.subarray(0xC0, MENU_CLASSIC.length), MENU_CLASSIC.subarray(0xC0)));
        assert.equal(String.fromCharCode(head[0xAC]), "L");
        assert.equal(head[0xBD], B.headerChecksum(head));

        assert.ok(sameBytes(await cart.dumpGame(st.games[0]), a));
        assert.ok(sameBytes(await cart.dumpGame(st.games[1]), b));
        const stats = await sim.stats();
        assert.equal(stats.errors, 0);
        assert.equal(stats.overprog, 0);
        assert.equal(stats.erase, 0, "nothing needed erasing on a blank cart");

        // A cancel stops what's running, not what's started next.
        cart.cancel();
        assert.ok(sameBytes(await cart.dumpGame(st.games[1]), b));
    } finally { sim.close(); }
});

test("games are added and removed without touching the others", async () => {
    const { sim, cart } = await open();
    try {
        await cart.read();
        const a = makeGame("ALPHA", "AAAE", 4 * MB, 1);
        const b = makeGame("BRAVO", "BBBE", 8 * MB, 2);
        await cart.apply({
            menu: MENU_CLASSIC, battery: true, allowNoLogo: true,
            add: [{ title: "Alpha", rom: a, saveType: 2 }, { title: "Bravo", rom: b, saveType: 2 }],
        });
        let st = await cart.read();
        const bravo = st.games.find((g) => g.title === "Bravo");
        const alpha = st.games.find((g) => g.title === "Alpha");
        const slotBravo = bravo.saveIndex;
        const before = await sim.stats();
        const headBefore = new Uint8Array(await sim.dump(0, 0xC0000));

        const c = makeGame("CHARLIE", "CCCE", 4 * MB, 3);
        await cart.apply({ keep: [bravo], add: [{ title: "Charlie", rom: c, saveType: 1 }] });
        st = await cart.read();
        assert.deepEqual(st.games.map((g) => g.title), ["Bravo", "Charlie"]);
        assert.equal(st.games[0].saveIndex, slotBravo, "a kept game keeps its save slot");
        assert.deepEqual(st.games[0].buckets, bravo.buckets);
        assert.deepEqual(st.games[1].buckets, alpha.buckets, "the new game took the freed space");
        assert.equal(st.games[1].saveIndex, alpha.saveIndex);
        assert.ok(sameBytes(await cart.dumpGame(st.games[0]), b));
        assert.ok(sameBytes(await cart.dumpGame(st.games[1]), c));
        assert.ok(sameBytes(new Uint8Array(await sim.dump(0, 0xC0000)), headBefore), "the menu wasn't rewritten");
        const after = await sim.stats();
        // Charlie's 32 sectors replace Alpha's, plus the game list. The
        // status and Charlie's (blank) save slot already hold the right data.
        assert.equal(after.erase - before.erase, 32 + 1);

        await cart.apply({ keep: [st.games[1]] });
        st = await cart.read();
        assert.deepEqual(st.games.map((g) => g.title), ["Charlie"]);
        const mark = new Uint8Array(await sim.dump(bravo.buckets[0] * BUCKET, 8));
        assert.equal(Buffer.from(mark).toString("latin1"), "CHISCHIS");
        assert.equal(st.strays.length, 0);
    } finally { sim.close(); }
});

test("a game that doesn't fit is refused before anything is written", async () => {
    const { sim, cart } = await open();
    try {
        await cart.read();
        const big = Array.from({ length: 4 }, (_, i) => ({ title: `Big ${i}`, rom: makeGame("BIG", "BIGE", 32 * MB, 10 + i) }));
        await assert.rejects(cart.apply({ menu: MENU_CLASSIC, allowNoLogo: true, add: big }), (e) => e.code === "no-space");
        assert.ok(new Uint8Array(await sim.dump(0, 0x1000)).every((v) => v === 0xFF));
    } finally { sim.close(); }
});

test("a menu without the boot logo is refused unless a game can lend it one, or it's allowed", async () => {
    const { sim, cart } = await open();
    try {
        await cart.read();
        assert.ok(B.hasValidBootLogo(MENU_CLASSIC) && B.hasValidBootLogo(MENU_NS), "the bundled menus carry the logo");
        const bare = makeGame("MENU", "MENU", 0x9000, 77);
        const add = [{ title: "Alpha", rom: makeGame("ALPHA", "AAAE", MB, 1) }];
        await assert.rejects(cart.apply({ menu: bare, add }), (e) => e.code === "no-logo");
        assert.ok(new Uint8Array(await sim.dump(BUCKET, 0x1000)).every((v) => v === 0xFF));
        await cart.apply({ menu: bare, add, allowNoLogo: true });
        const st = await cart.read();
        assert.equal(st.layout.itemListAddress, 0x40000, "a small menu keeps its game list closer");
        assert.deepEqual(st.games.map((g) => g.title), ["Alpha"]);
    } finally { sim.close(); }
});

test("saves: filed in a flash slot, and in the save chip for the game played last", async () => {
    const { sim, cart } = await open();
    try {
        await cart.read();
        const save0 = Uint8Array.from({ length: 0x10000 }, (_, i) => (i * 7 + 1) & 0xFF);
        await cart.apply({
            menu: MENU_CLASSIC, battery: true, allowNoLogo: true,
            add: [{ title: "Alpha", rom: makeGame("ALPHA", "AAAE", MB, 1), saveType: 2, save: save0 },
                { title: "Bravo", rom: makeGame("BRAVO", "BBBE", MB, 2), saveType: 2 }],
        });
        let st = await cart.read();
        const [alpha, bravo] = st.games;
        let got = await cart.dumpSave(alpha);
        assert.equal(got.kind, "slot");
        assert.ok(sameBytes(got.data, save0));

        const save1 = Uint8Array.from({ length: 0x10000 }, (_, i) => (i * 13 + 5) & 0xFF);
        const res = await cart.restoreSave(bravo, save1);
        assert.deepEqual(res, { kind: "slot", bytes: 0x10000, cut: 0 });
        assert.ok(sameBytes((await cart.dumpSave(bravo)).data, save1));
        assert.ok(sameBytes((await cart.dumpSave(alpha)).data, save0), "the neighbouring slot is untouched");

        // Another tool may have given the game more or less save memory:
        // a longer file is cut to fit, a shorter one goes at the start.
        const long = Uint8Array.from({ length: 0x20000 }, (_, i) => (i * 17 + 4) & 0xFF);
        assert.deepEqual(await cart.restoreSave(bravo, long), { kind: "slot", bytes: 0x10000, cut: 0x10000 });
        assert.ok(sameBytes((await cart.dumpSave(bravo)).data, long.subarray(0, 0x10000)));
        const short = Uint8Array.from({ length: 0x2000 }, (_, i) => (i * 19 + 6) & 0xFF);
        assert.deepEqual(await cart.restoreSave(bravo, short), { kind: "slot", bytes: 0x2000, cut: 0 });
        assert.ok(sameBytes((await cart.dumpSave(bravo)).data.subarray(0, 0x2000), short));
        await assert.rejects(cart.restoreSave(bravo, new Uint8Array(0)), (e) => e.code === "size-mismatch");
        await cart.restoreSave(bravo, save1);

        // Play Bravo: the menu notes it in the status, and the game's
        // newest save is in the save chip until the menu next starts a game.
        const status = Object.assign({}, st.status, { lastBootMenuIndex: 1, lastBootSaveIndex: bravo.saveIndex, lastBootSaveType: 2 });
        sim.load(st.layout.statusAddress, B.buildStatusSector(status));
        const live = Uint8Array.from({ length: 0x10000 }, (_, i) => (i * 3 + 9) & 0xFF);
        sim.loadSram(0, live);
        st = await cart.read();
        assert.equal(st.games[1].saveInChip, true);
        assert.equal(st.games[0].saveInChip, false);
        got = await cart.dumpSave(st.games[1]);
        assert.equal(got.kind, "chip");
        assert.ok(sameBytes(got.data, live));
        // Reading the cart set the bank register, which sits on bytes 2 and
        // 3 of the save chip. They are back as they were.
        assert.ok(sameBytes(new Uint8Array(await sim.sram()).subarray(0, 0x10000), live), "the save chip is as it was");
        await cart.dumpGame(st.games[0]);
        assert.ok(sameBytes(new Uint8Array(await sim.sram()).subarray(0, 0x10000), live));

        // Writing a save to the chip runs over the bank register. This one
        // has the lock bit set in byte 3, so the cart has to come out.
        const live2 = Uint8Array.from({ length: 0x10000 }, (_, i) => (i * 11 + 2) & 0xFF);
        live2[2] = 0x10;
        live2[3] = 0xC8;
        const r2 = await cart.restoreSave(st.games[1], live2);
        assert.equal(r2.kind, "chip");
        assert.ok(sameBytes(new Uint8Array(await sim.sram()).subarray(0, 0x10000), live2));
        await assert.rejects(cart.dumpGame(st.games[0]), (e) => e.code === "reinsert");

        // With this save, putting the chip's bytes back freezes the
        // register every time. Reading says so; the save itself can still
        // be dumped; and reading can file the save the way the menu would
        // before starting the next game, which ends the problem.
        sim.reinsert();
        st = await cart.read();
        assert.deepEqual(st.games.map((g) => g.title), ["Alpha", "Bravo"]);
        assert.equal(st.freezes, true);
        assert.ok(sameBytes((await cart.dumpSave(st.games[1])).data, live2));
        assert.ok(sameBytes(new Uint8Array(await sim.sram()).subarray(0, 0x10000), live2));
        await assert.rejects(cart.dumpGame(st.games[0]), (e) => e.code === "reinsert");
        sim.reinsert();
        st = await cart.read({ confirmFile: async (g) => g.title === "Bravo" });
        assert.equal(st.freezes, false);
        assert.equal(st.filed.title, "Bravo");
        assert.equal(st.status.lastBootSaveType, 0);
        await cart.dumpGame(st.games[0]);
        st = await cart.read();
        got = await cart.dumpSave(st.games[1]);
        assert.equal(got.kind, "slot");
        assert.ok(sameBytes(got.data, live2));
        sim.load(st.layout.statusAddress, B.buildStatusSector(status));
        st = await cart.read();

        // Removing the game whose save is still in the chip stops the menu
        // from filing that save into a slot that may get a new owner.
        await cart.apply({ keep: [st.games[0]] });
        st = await cart.read();
        assert.equal(st.status.lastBootSaveType, 0);
        assert.equal(st.status.lastBootSaveIndex, 0xFF);
    } finally { sim.close(); }
});

test("a cart without a battery: the save inside a patched game is found, dumped and restored", async () => {
    const { sim, cart } = await open();
    try {
        await cart.read();
        // A game with the library routine that writes an SRAM save, which
        // is what the batteryless patch hooks.
        const plain = makeGame("SAVER", "SAVE", 3 * MB, 5);
        plain.fill(0, 0, 0xA0);
        plain.set([0x2E, 0x00, 0x00, 0xEA], 0);                 // b 0x080000C0
        plain.set([0xFC, 0x7F, 0x00, 0x03], 0x200);             // the interrupt vector's address
        plain.set([0x30, 0xB5, 0x05, 0x1C, 0x0C, 0x1C, 0x13, 0x1C, 0x0B, 0x4A, 0x10, 0x88, 0x0B, 0x49, 0x08, 0x40], 0x2000);
        plain.fill(0xFF, 2 * MB);                                // room for the patch's code and the save
        const payload = new Uint8Array(readFileSync(join(here, "..", "chisflash", "batteryless_payload_flash4_compat.bin")));
        const patched = ChisPatch.batteryless.tryApply(plain, { cartridgeId: 7, payloadFlash4Compat: payload });
        assert.equal(patched.patched, true);

        await cart.apply({
            menu: MENU_CLASSIC, battery: false, allowNoLogo: true,
            add: [{ title: "Other", rom: makeGame("OTHER", "OTHR", MB, 6) }, { title: "Saver", rom: patched.rom }],
        });
        let st = await cart.read();
        assert.equal(st.layout.battery, false);
        const saver = st.games.find((g) => g.title === "Saver"), other = st.games.find((g) => g.title === "Other");
        const loc = await cart.saveLocation(saver);
        assert.equal(loc.kind, "rom");
        assert.equal(loc.bytes, patched.debugInfo.saveSize);
        assert.equal((await cart.saveLocation(other)).kind, "none");
        await assert.rejects(cart.dumpSave(other), (e) => e.code === "no-save");

        const before = new Uint8Array(await sim.dump(saver.buckets[0] * BUCKET, BUCKET));
        const save = Uint8Array.from({ length: loc.bytes }, (_, i) => (i * 5 + 3) & 0xFF);
        await cart.restoreSave(saver, save);
        assert.ok(sameBytes((await cart.dumpSave(saver)).data, save));
        // Only the save changed inside the game's space.
        const after = new Uint8Array(await sim.dump(saver.buckets[0] * BUCKET, BUCKET));
        const at = loc.address - saver.buckets[0] * BUCKET;
        assert.ok(sameBytes(after.subarray(0, at), before.subarray(0, at)));
        assert.ok(sameBytes(after.subarray(at + loc.bytes), before.subarray(at + loc.bytes)));
    } finally { sim.close(); }
});

test("covers: packed with the Switch-style menu, kept when a game is added", async () => {
    const { sim, cart } = await open();
    try {
        await cart.read();
        const img1 = makeCoverImage(1), img2 = makeCoverImage(2);
        await cart.apply({
            menu: MENU_NS, allowNoLogo: true,
            add: [{ title: "Alpha", rom: makeGame("ALPHA", "AAAE", MB, 1), cover: img1, code: "AAAE" },
                { title: "Bravo", rom: makeGame("BRAVO", "BBBE", MB, 2) }],
        });
        let st = await cart.read();
        assert.equal(st.covers, true);
        assert.equal(st.layout.itemListAddress, 0xC0000);
        assert.deepEqual(st.games.map((g) => g.coverFlags), [1, 0]);
        let covers = await cart.readCovers();
        const want1 = B.coverToRgba(B.makeCover("AAAE", B.quantizeCover(img1)));
        assert.deepEqual(covers[0], want1);
        assert.equal(covers[1], null);
        const menuBefore = new Uint8Array(await sim.dump(0, 0xA0000));

        await cart.apply({ add: [{ title: "Charlie", rom: makeGame("CHARLIE", "CCCE", MB, 3), cover: img2, code: "CCCE" }] });
        st = await cart.read();
        assert.deepEqual(st.games.map((g) => [g.title, g.coverFlags]), [["Alpha", 1], ["Bravo", 0], ["Charlie", 1]]);
        covers = await cart.readCovers();
        assert.deepEqual(covers[0], want1, "the first game's cover survived");
        assert.deepEqual(covers[2], B.coverToRgba(B.makeCover("CCCE", B.quantizeCover(img2))));
        assert.ok(sameBytes(new Uint8Array(await sim.dump(0, 0xA0000)), menuBefore), "the menu itself wasn't rewritten");
        // The end of the menu ROM shares a sector with the covers and must survive.
        const tail = new Uint8Array(await sim.dump(0xA0000, MENU_NS.length - 0xA0000));
        assert.ok(sameBytes(tail, MENU_NS.subarray(0xA0000)));
    } finally { sim.close(); }
});

test("fragment-management carts store a game in scattered pieces", async () => {
    const { sim, cart } = await open(["chm1=1"]);
    try {
        await cart.read();
        const roms = [1, 2, 3].map((n) => makeGame(`GAME${n}`, `G${n}GE`, 4 * MB, n));
        await cart.apply({
            menu: MENU_NS, battery: true, fragments: true, allowNoLogo: true,
            add: roms.map((rom, i) => ({ title: `Game ${i + 1}`, rom, saveType: 3 })),
        });
        let st = await cart.read();
        assert.equal(st.layout.fragments, true);
        assert.equal(st.layout.saveAreaAddress, 0x140000);
        assert.equal(st.status.sramBankType, 1);
        assert.deepEqual(st.games.map((g) => g.buckets), [[1], [2], [3]]);

        const d = makeGame("DELTA", "DDDE", 8 * MB, 9);
        await cart.apply({ keep: [st.games[0], st.games[2]], add: [{ title: "Delta", rom: d, saveType: 3 }] });
        st = await cart.read();
        assert.deepEqual(st.games.map((g) => [g.title, g.buckets]), [["Game 1", [1]], ["Game 3", [3]], ["Delta", [2, 4]]]);
        assert.ok(sameBytes(await cart.dumpGame(st.games[2]), d));
        assert.ok(sameBytes(await cart.dumpGame(st.games[1]), roms[2]));
        assert.equal(st.mapping.records.size, 3);
        assert.equal(st.games[2].saveBytes, 0x20000);
    } finally { sim.close(); }
});

test("only a fragment-management cart is given the scattered layout", async () => {
    const { sim, cart } = await open();
    try {
        await cart.read();
        await assert.rejects(cart.apply({
            menu: MENU_NS, fragments: true, allowNoLogo: true,
            add: [{ title: "Alpha", rom: makeGame("ALPHA", "AAAE", MB, 1) }],
        }), (e) => e.code === "unsupported");
    } finally { sim.close(); }
});

test("the whole cart is backed up and written back", async () => {
    const a = await open();
    const b = await open();
    try {
        await a.cart.read();
        await a.cart.apply({
            menu: MENU_CLASSIC, battery: true, allowNoLogo: true,
            add: [{ title: "Alpha", rom: makeGame("ALPHA", "AAAE", 5 * MB, 1), saveType: 2 },
                { title: "Bravo", rom: makeGame("BRAVO", "BBBE", 3 * MB, 2) }],
        });
        const image = await a.cart.dumpCart();
        assert.equal(image.length, 15 * MB, "trimmed after the last game");
        await b.cart.read();
        await b.cart.writeImage(image);
        assert.ok(Buffer.from(await a.sim.dump(0, image.length)).equals(await b.sim.dump(0, image.length)));
        const st = await b.cart.read();
        assert.deepEqual(st.games.map((g) => g.title), ["Alpha", "Bravo"]);
    } finally { a.sim.close(); b.sim.close(); }
});

test("starting over drops every game and clears leftovers", async () => {
    const { sim, cart } = await open();
    try {
        await cart.read();
        await cart.apply({
            menu: MENU_CLASSIC, battery: true, allowNoLogo: true,
            add: [{ title: "Alpha", rom: makeGame("ALPHA", "AAAE", MB, 1), saveType: 2,
                save: new Uint8Array(0x10000).fill(0x33) },
                { title: "Bravo", rom: makeGame("BRAVO", "BBBE", MB, 2) }],
        });
        await cart.read();
        await cart.apply({
            fresh: true, menu: MENU_NS, battery: false, allowNoLogo: true,
            add: [{ title: "Charlie", rom: makeGame("CHARLIE", "CCCE", MB, 3) }],
        });
        const st = await cart.read();
        assert.deepEqual(st.games.map((g) => g.title), ["Charlie"]);
        assert.equal(st.layout.battery, false);
        assert.equal(st.strays.length, 0);
        assert.ok(new Uint8Array(await sim.dump(0x100000, S)).every((v) => v === 0xFF), "the old save slot is blank");
    } finally { sim.close(); }
});

test("a cart whose bank register doesn't work is caught on the first write", async () => {
    // A 32 MB chip that claims 128 MB and ignores the register.
    const sim = new SimCart(["size=0x2000000", "cfisize=0x8000000", "mirror=1", "sector=0x20000", "buf=512",
        "fill=ff", "mfr=0x01", "dev=0x227E", "dev2=0x2228", "dev3=0x2201"]);
    try {
        const cart = new ChisFlashCart(sim, { profiles: FLASHCART_PROFILES });
        await cart.read();
        await assert.rejects(cart.apply({
            menu: MENU_CLASSIC, allowNoLogo: true,
            add: [{ title: "Alpha", rom: makeGame("ALPHA", "AAAE", MB, 1) }],
        }), (e) => e.code === "mapper");
    } finally { sim.close(); }
});

test("layout planning: the game list and status are written last", async () => {
    const layout = B.makeLayout({ capacity: 0x8000000, battery: true });
    const plan = B.planChanges({
        layout, menu: { rom: MENU_CLASSIC }, fresh: true,
        added: [{ title: "Alpha", rom: makeGame("ALPHA", "AAAE", MB, 1), saveType: 2 }],
    });
    const order = plan.jobs.map((j) => j.label);
    assert.equal(order[order.length - 1], "status");
    assert.equal(order[order.length - 2], "game list");
    assert.ok(order.indexOf("menu") > order.lastIndexOf("Alpha"));
    assert.equal(layout.saveSlots, 24);
    assert.equal(B.makeLayout({ capacity: 0x8000000, fragments: true }).saveSlots, 21);
});

// ---------------------------------------------------------------- runner

const filter = process.argv[2];
let pass = 0, fail = 0;
for (const t of tests) {
    if (filter && !t.name.includes(filter)) continue;
    const t0 = Date.now();
    try {
        await t.fn();
        pass++;
        console.log(`  ok   ${t.name} (${Date.now() - t0} ms)`);
    } catch (e) {
        fail++;
        console.log(`  FAIL ${t.name}\n       ${e.stack || e}`);
    }
}
removeSim();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
