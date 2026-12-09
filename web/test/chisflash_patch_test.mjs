/**
 * Tests the ChisFlash ROM patchers (web/chisflash_patch.js) against the
 * original C# code of ChisFlash Tools.
 *
 * No commercial ROM is needed. The test builds small ROMs that hold the save
 * library code and name strings the patchers look for. Every expected value
 * comes from running the original C# services on those same ROMs.
 *
 * Run:  node web/test/chisflash_patch_test.mjs [filter]
 *
 * To redo the comparison with the C# code:
 *   --dump <dir>        write the test ROMs to <dir>
 *   --report <rom>...   print one line of JSON per ROM file with the result
 *                       of every function ("global" in place of a file
 *                       prints the results that depend on no ROM)
 */

import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { ChisPatch } = require("../chisflash_patch.js");

const here = dirname(fileURLToPath(import.meta.url));
const PAYLOAD = new Uint8Array(readFileSync(join(here, "..", "chisflash", "batteryless_payload_flash4_compat.bin")));
const S29GL01GS = 7;

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

// ---------------------------------------------------------------- test ROMs

// The original save routines of each save library, by the library name the
// SRAM patcher looks for. FLASH_V125 and FLASH_V126 use the FLASH_V123 code.
const LIB = {
    FLASH512: [
        "F0B5A0B00D1C161C1F1C03041C0C0F4A10880F4908400321084310800D480068016880208002",
        "FFF788FD0004030C",
        "70B590B0154D2988",
        "70B5464640B490B0",
        "F0B590B00F1C0004040C034800684089844205D3014841E0",
    ],
    FLASH1M_V102: [
        "054BAA211970054A55211170B0211970E021090508707047",
        "5555000EAA2A000E30B591B0684600F0F3F86D460135",
        "064AAA2010700549552008709020107010A9034A101C08E000005555000EAA2A000E204E000008880138088008880028F9D10C48",
        "1449AA240C70134B55221A70802008700C701A7010200870",
        "1349AA250D70134B55221A70802008700D701A7030202070",
        "0A4CAA222270094B55221A70A022227002780A70",
    ],
    FLASH1M_V103: [
        "054BAA211970054A55211170B0211970E021090508707047",
        "5555000EAA2A000E30B591B0684600F0F3F86D460135",
        "064AAA2010700549552008709020107010A9034A101C08E000005555000EAA2A000E204E000008880138088008880028F9D10C48",
        "1449AA240C70134B55221A70802008700C701A7010200870",
        "1449AA250D70144B55221A70802008700D701A7030202070",
        "0C4AAA2010700B4955200870A020107027700948",
        "0A4CAA222270094B55221A70A022227002780A70",
    ],
    EEPROM_V120: [
        "A2B00D1C0004030C034800688088834205D3014800E0",
        "30B5A9B00D1C0004040C034800688088844205D3014800E0",
    ],
    EEPROM_V124: [
        "A2B00D1C0004030C034800688088834205D3014800E0",
        "F0B5ACB00D1C0004010C1206170E034800688088814205D3",
    ],
    EEPROM_V126: [
        "A2B00D1C0004030C034800688088834205D301484AE0",
        "F0B5474680B4ACB00E1C0004050C1206120E904603480068",
    ],
    FLASH_V120: [
        "90B593B06F46391D081C00F0",
        "80B594B06F46391C0880381C01880F2904D9014856E00000FF800000234823490A8823",
        "80B594B06F467960391C0880381C01880F2903D9004873E0FF800000381C0188",
    ],
    FLASH_V123: [
        "FFF7AAFF0004030C",
        "70B590B0154D",
        "70B5464640B490B000",
        "F0B590B00F1C0004040C0F2C04D9014840E00000FF800000201CFFF7D7FE0004050C002D35D1",
    ],
};

// Other code the patchers recognise: the SRAM write routines the batteryless
// patch hooks, the write routine of the oldest EEPROM library, the sector
// write routine of the later Flash libraries (the SRAM patch leaves it alone
// in 128 KB games), the routines the SRAM patch puts in place of the EEPROM
// ones, and an older 128 KB SRAM conversion.
const SIG = {
    writeSram: "30B5051C0C1C131C0B4A10880B490840",
    writeSram2: "80B583B06F4638607960BA6009480949",
    writeSramArm: "04C090E401C0C1E42CC4A0E101C0C1E4",
    writeEepromV111: "0A88802109060A430260074800470000",
    flashProgramSector: "F0B590B00F1C0004040C034800684089",
    eepromSramRead: "00040A1C400BE021090541180731002308781070013301320139072BF8D9002070BC02BC0847",
    eepromSramWrite: "70B500040A1C400BE021090541180731002310780870013301320139072BF8D9002070BC02BC0847",
    legacyBank: "10B5FFB40C4C084B0C492380074B084A0B800B4B00041A80400B043B1880054B0B802380FFBC0DE04A5900004B4F000001000000000000000000FE090400FE092400FE0910BD",
    legacyRead: "F0B50C1C1E1C24043604171C24143614FFB40004050C2405000D0000FFF7B4FE2D03240DE02336042D191B05360CED18002E06D02B78013E3B7001350137002EF8D1FFBCF0BD",
};

const ENTRY_BRANCH = "2E0000EA";        // b 0x080000C0
const IRQ_VECTOR = "FC7F0003";          // 0x03007FFC
const WAITCNT = "04020004";             // 0x04000204
const MB4 = 4 * 1024 * 1024;

const hex = (text) => Uint8Array.from(text.match(/../g), (b) => parseInt(b, 16));
const ascii = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));

function put(rom, offset, ...pieces) {
    for (const piece of pieces) {
        rom.set(piece, offset);
        offset += piece.length;
    }
}

function noise(rom, from, to, seed) {
    let x = (seed * 2654435761) >>> 0 || 1;
    for (let i = from; i < to; i++) {
        x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
        rom[i] = x & 0xFF;
    }
}

/**
 * A ROM shaped like a game: a quiet first 4 KB with the entry branch, three
 * references to the interrupt vector (the one at 0x302 is not word-aligned),
 * a WAITCNT literal that Thumb code loads, and the save library's name, then
 * noise up to `dataEnd` with the library code inside it, then `tail` bytes.
 */
function game({ size, seed, name = null, code = [], dataEnd = size, tail = 0xFF, entry = ENTRY_BRANCH, irq = true }) {
    const rom = new Uint8Array(size).fill(tail);
    rom.fill(0, 0, Math.min(0x1000, size));
    noise(rom, 0x1000, dataEnd, seed);
    if (entry) put(rom, 0, hex(entry));
    if (irq) {
        put(rom, 0x200, hex(IRQ_VECTOR));
        put(rom, 0x302, hex(IRQ_VECTOR));
        put(rom, 0x1800, hex(IRQ_VECTOR));
    }
    put(rom, 0x7F0, hex("0348"));       // ldr r0, [pc, #12]
    put(rom, 0x800, hex(WAITCNT));
    if (name) put(rom, 0x400, ascii(name));
    code.forEach((routine, i) => put(rom, 0x2000 + i * 0x100, hex(routine)));
    return rom;
}

/** The same routine with one byte changed. */
const withByte = (routine, index, value) =>
    routine.slice(0, index * 2) + value.toString(16).toUpperCase().padStart(2, "0") + routine.slice(index * 2 + 2);

/** A blank ROM whose entry branch leads to `target`. */
function installed(size, target) {
    const rom = new Uint8Array(size);
    const word = target / 4 - 2;
    put(rom, 0, Uint8Array.of(word & 0xFF, (word >> 8) & 0xFF, (word >> 16) & 0xFF, 0xEA));
    return rom;
}

/** The end of a payload at `at`: the marker, then the payload's size. */
const payloadTail = (rom, at, payloadSize) =>
    put(rom, at, ascii("<3 from Maniac"), Uint8Array.of(payloadSize & 0xFF, payloadSize >> 8));

const u32 = (value) => Uint8Array.of(value & 0xFF, (value >>> 8) & 0xFF, (value >>> 16) & 0xFF, value >>> 24);

const ROMS = {
    // One per SRAM patch set. Sizes and tails vary to cover where the
    // batteryless payload goes: ROMs with no blank space grow by 512 KB.
    eeprom_v124: () => game({ size: 0x50000, seed: 1, name: "EEPROM_V124", code: LIB.EEPROM_V124 }),
    eeprom_v122: () => game({
        size: 0x100000, seed: 2, name: "EEPROM_V122", dataEnd: 0x30000,
        // These two bytes differ between games; the patcher ignores them.
        code: [withByte(LIB.EEPROM_V120[0], 20, 0x77), withByte(LIB.EEPROM_V120[1], 22, 0x33)],
    }),
    eeprom_v126: () => game({ size: 0xC0000, seed: 3, name: "EEPROM_V126", code: LIB.EEPROM_V126, dataEnd: 0x20000, tail: 0x00 }),
    flash512: () => game({ size: 0x80000, seed: 4, name: "FLASH512_V131", code: LIB.FLASH512 }),
    flash1m_v102: () => game({ size: 0x100000, seed: 5, name: "FLASH1M_V102", code: LIB.FLASH1M_V102, dataEnd: 0x90000 }),
    flash1m_v103: () => game({
        size: 0x60000, seed: 6, name: "FLASH1M_V103", code: [...LIB.FLASH1M_V103, SIG.flashProgramSector],
    }),
    flash_v121: () => game({ size: 0x40000, seed: 7, name: "FLASH_V121", code: LIB.FLASH_V120 }),
    flash_v124: () => game({ size: 0x44000, seed: 8, name: "FLASH_V124", code: LIB.FLASH_V123 }),
    flash_v126: () => game({ size: 0x80000, seed: 9, name: "FLASH_V126", code: LIB.FLASH_V123, dataEnd: 0x10000, tail: 0x00 }),

    // Games that save to SRAM as they are.
    sram_v113: () => {
        // Blank space in the middle only: the top 64 KB is in use.
        const rom = game({
            size: 0x100000, seed: 10, name: "SRAM_V113", dataEnd: 0x20000,
            code: [SIG.writeSram, SIG.writeSram2, SIG.writeSramArm],
        });
        noise(rom, 0xF0000, 0x100000, 11);
        return rom;
    },
    sram_f_v103: () => game({ size: 0x20000, seed: 12, name: "SRAM_F_V103", code: [SIG.writeSram] }),
    eeprom_v111: () => game({ size: 0x48000, seed: 13, name: "EEPROM_V111", code: [SIG.writeEepromV111] }),

    // ROMs the patchers must refuse.
    no_save: () => {
        const rom = new Uint8Array(0x8000);
        noise(rom, 0, rom.length, 14);
        return rom;
    },
    no_write_routine: () => game({ size: 0x10000, seed: 15 }),
    bad_entry: () => game({ size: 0x20000, seed: 16, name: "SRAM_V110", code: [SIG.writeSram], entry: "2E0000EB" }),
    name_without_code: () => game({ size: 0x10000, seed: 17, name: "EEPROM_V122" }),
    code_cut_off: () => {
        // The routine is found, but its longer replacement would run past
        // the end of the ROM.
        const rom = game({ size: 0x4000, seed: 18, name: "FLASH_V120" });
        put(rom, rom.length - LIB.FLASH_V120[0].length / 2, hex(LIB.FLASH_V120[0]));
        return rom;
    },
    full_32mb: () => {
        const rom = game({ size: 0x2000000, seed: 19, name: "SRAM_V113", code: [SIG.writeSram], dataEnd: 0x3000, tail: 0x00 });
        for (let at = 0x8000; at < rom.length; at += 0x40000) rom[at] = 1;
        return rom;
    },
    too_large: () => {
        const rom = game({ size: 0x2000004, seed: 20, name: "SRAM_V113", code: [SIG.writeSram], dataEnd: 0x3000, tail: 0x00 });
        put(rom, 0x600, ascii("<3 from Maniac"));
        return rom;
    },

    // Save code recognised by its instructions.
    sram_and_flash_code: () => game({
        size: 0x10000, seed: 21, name: "EEPROM_V124",
        code: [SIG.eepromSramRead, SIG.eepromSramWrite, LIB.FLASH1M_V102[5]],
    }),
    patched_code_at_odd_address: () => {
        const rom = game({ size: 0x10000, seed: 22 });
        put(rom, 0x2001, hex(SIG.eepromSramRead));
        put(rom, 0x2101, hex(SIG.eepromSramWrite));
        return rom;
    },
    flash1m_without_name: () => game({ size: 0x40000, seed: 23, code: LIB.FLASH1M_V103 }),
    banked_sram: () => {
        const rom = game({ size: 0x4000, seed: 24, dataEnd: 0x1000, tail: 0x00 });
        put(rom, 0x2000, hex("12E00000"));
        put(rom, 0x2000 + 40, hex(SIG.legacyBank));
        put(rom, 0x2000 + 0x278, hex(SIG.legacyRead));
        return rom;
    },
    banked_sram_at_odd_address: () => {
        const rom = game({ size: 0x4000, seed: 25, dataEnd: 0x1000, tail: 0x00 });
        put(rom, 0x2001, hex("12E00000"));
        put(rom, 0x2001 + 40, hex(SIG.legacyBank));
        put(rom, 0x2001 + 0x278, hex(SIG.legacyRead));
        return rom;
    },

    // Library name strings.
    name_needs_digits: () => {
        const rom = new Uint8Array(0x1000);
        put(rom, 0x400, ascii("FLASH_V12Z"));
        put(rom, 0x500, ascii("FLASH_V125"));
        put(rom, rom.length - 10, ascii("EEPROM_V12"));
        return rom;
    },
    name_flash512_plain: () => {
        const rom = new Uint8Array(0x1000);
        put(rom, 0x400, ascii("SRAM_V112"));
        put(rom, 0x500, ascii("FLASH512"));
        return rom;
    },

    // Batteryless markers.
    lesserkuma_marker: () => {
        const rom = game({ size: 0x20000, seed: 26, name: "SRAM_V113", code: [SIG.writeSram] });
        put(rom, 0x600, ascii("Batteryless mod by Lesserkuma"));
        return rom;
    },

    // WAITCNT literals, in a ROM whose size is not a multiple of four.
    waitcnt: () => {
        const rom = new Uint8Array(0x1403);
        put(rom, 0x7F0, hex("0348"));           // Thumb ldr -> 0x800
        put(rom, 0x800, hex(WAITCNT));
        put(rom, 0x8C0, hex("38009FE5"));       // ARM ldr -> 0x900
        put(rom, 0x900, hex(WAITCNT));
        put(rom, 0xA00, hex(WAITCNT));          // nothing loads it
        put(rom, 0xAC0, hex("39009FE5"));       // ARM ldr with an unaligned offset
        put(rom, 0xB00, hex(WAITCNT));
        put(rom, 0xBF2, hex("0349"));           // Thumb ldr at an address that is not a multiple of four -> 0xC00
        put(rom, 0xC00, hex(WAITCNT));
        put(rom, 0xD00, hex("FF48"));           // Thumb ldr with the longest reach -> 0x1100
        put(rom, 0xD02, hex(WAITCNT));          // not word-aligned
        put(rom, 0x1100, hex(WAITCNT));
        put(rom, 0x13EC, hex("0348"));          // Thumb ldr -> the last whole word
        put(rom, 0x13FC, hex(WAITCNT));
        return rom;
    },

    // Games as they sit on the cart with a payload, for locateBatterylessSave.
    locate_unsized_payload: () => {
        // A payload size of 0 stands for 0x414.
        const rom = installed(0x3000, 0x1000);
        payloadTail(rom, 0x1500, 0);
        put(rom, 0x1510 - 0x414 + 8, u32(0x8000));
        return rom;
    },
    locate_second_marker: () => {
        // The first marker is too close to the start to end a payload.
        const rom = installed(0x1000, 8);
        payloadTail(rom, 0x10, 0x100);
        payloadTail(rom, 0x300, 0x200);
        put(rom, 0x310 - 0x200 + 8, u32(0x10000));
        return rom;
    },
    locate_zero_save: () => {
        const rom = installed(0x3000, 0x1000);
        payloadTail(rom, 0x1500, 0x100);
        return rom;
    },
    locate_negative_save: () => {
        const rom = installed(0x3000, 0x1000);
        payloadTail(rom, 0x1500, 0x100);
        put(rom, 0x1510 - 0x100 + 8, u32(0x80000000));
        return rom;
    },
    locate_save_past_end: () => {
        const rom = installed(0x3000, 0x1000);
        payloadTail(rom, 0x1500, 0x100);
        put(rom, 0x1510 - 0x100 + 8, u32(MB4));
        return rom;
    },
    locate_entry_past_end: () => installed(0x1000, 0x4000004),
    locate_save_fills_piece: () => {
        const rom = installed(0x41000, 0x40000);
        payloadTail(rom, 0x40100, 0x100);
        put(rom, 0x40110 - 0x100 + 8, u32(MB4 - 0x40110));
        return rom;
    },
    locate_save_across_pieces: () => {
        const rom = installed(MB4 + 0x1000, 0x40000);
        payloadTail(rom, 0x40100, 0x100);
        put(rom, 0x40110 - 0x100 + 8, u32(MB4 - 0x40110 + 1));
        return rom;
    },
    locate_payload_start_past_end: () => {
        // The marker ends the game, and a 4-byte payload leaves no room for
        // the three-word table the save size is read from.
        const rom = installed(MB4, MB4 - 0x100);
        payloadTail(rom, MB4 - 0x10, 4);
        return rom;
    },
};

// ---------------------------------------------------------------- report

const attempt = (fn) => {
    try { return fn(); } catch (e) { return { error: e.message }; }
};

function detectReport(rom) {
    const info = ChisPatch.detectSaveType(rom);
    return {
        kind: info.kind, identifier: info.identifier, sizeBytes: info.sizeBytes,
        isSramPatched: info.isSramPatched, codeEvidence: info.codeEvidence,
    };
}

function inspectionReport(i) {
    return {
        alreadyPatched: i.alreadyPatched, hasPayloadSpace: i.hasPayloadSpace, canExpand: i.canExpand,
        canInstallPayload: i.canInstallPayload, requiresExpansion: i.requiresExpansion,
    };
}

const estimateReport = (length, inspection) =>
    attempt(() => ChisPatch.batteryless.estimatePreparedRomLength(length, inspection));

/** A game placed at the start of the cart, padded to whole 4 MB pieces. */
async function locateReport(rom) {
    const logicalSize = Math.max(1, Math.ceil(rom.length / MB4)) * MB4;
    const read = async (offset, length) => {
        const out = new Uint8Array(length).fill(0xFF);
        out.set(rom.subarray(Math.min(offset, rom.length), Math.min(offset + length, rom.length)));
        return out;
    };
    const found = await ChisPatch.locateBatterylessSave(read, logicalSize);
    return found ? { offset: found.offset, length: found.length } : null;
}

function sramReport(rom) {
    let output = rom;
    const json = attempt(() => {
        const result = ChisPatch.sram.tryApply(rom);
        output = result.rom;
        const out = {
            patched: result.patched, patchSetName: result.patchSetName,
            sameRom: result.rom === rom, sha256: sha256(result.rom),
        };
        if (result.patched) {
            out.after = {
                detect: detectReport(result.rom),
                sramTarget: ChisPatch.sram.detectPatchTarget(result.rom),
                sramApplied: ChisPatch.sram.detectAppliedPatchTarget(result.rom),
                analyze: inspectionReport(ChisPatch.batteryless.analyze(result.rom)),
            };
        }
        return out;
    });
    return { json, output };
}

async function batterylessReport(rom, cartridgeId) {
    let result;
    try {
        result = ChisPatch.batteryless.tryApply(rom, { cartridgeId, payloadFlash4Compat: PAYLOAD });
    } catch (e) {
        return { error: e.message };
    }
    const out = {
        patched: result.patched, alreadyPatched: result.alreadyPatched,
        sameRom: result.rom === rom, size: result.rom.length, sha256: sha256(result.rom),
        debugInfo: result.debugInfo,
    };
    if (result.patched) {
        const patched = result.rom;
        const inspection = ChisPatch.batteryless.analyze(patched);
        const again = ChisPatch.batteryless.tryApply(patched, { cartridgeId, payloadFlash4Compat: PAYLOAD });
        out.after = {
            marker: ChisPatch.batteryless.hasKnownMarker(patched),
            analyze: inspectionReport(inspection),
            estimate: estimateReport(patched.length, inspection),
            detect: detectReport(patched),
            locate: await locateReport(patched),
            again: {
                patched: again.patched, alreadyPatched: again.alreadyPatched,
                sameRom: again.rom === patched, debugInfo: again.debugInfo === null ? null : "present",
            },
        };
    }
    return out;
}

/** The result of every function for one ROM, laid out like the C# side's. */
async function report(rom) {
    const inputSha = sha256(rom);
    const out = {
        size: rom.length,
        sha256: inputSha,
        detect: detectReport(rom),
        sramTarget: ChisPatch.sram.detectPatchTarget(rom),
        sramApplied: ChisPatch.sram.detectAppliedPatchTarget(rom),
        sram: sramReport(rom).json,
        marker: ChisPatch.batteryless.hasKnownMarker(rom),
    };
    const inspection = ChisPatch.batteryless.analyze(rom);
    out.analyze = inspectionReport(inspection);
    out.estimate = estimateReport(rom.length, inspection);

    out.batteryless = {};
    // The 1.0G cart's chip, another supported one, one of a different flash
    // family, and one with no batteryless support.
    for (const id of [S29GL01GS, 5, 2, 101]) out.batteryless["id" + id] = await batterylessReport(rom, id);

    const waitcnt = ChisPatch.waitcnt.apply(rom);
    out.waitcnt = { patchedCount: waitcnt.patchedCount, offsets: waitcnt.offsets, sha256: sha256(waitcnt.rom) };
    out.locate = await locateReport(rom);

    // The order the official tool prepares a game in.
    const sram = sramReport(waitcnt.rom);
    out.pipeline = { sram: sram.json, batteryless: await batterylessReport(sram.output, S29GL01GS) };

    if (sha256(rom) !== inputSha) out.inputMutated = true;
    return out;
}

function globalReport() {
    const lengths = [-5, 0, 1, 0x3FFFF, 0x40000, 0x40001, 0x3C0001, 0x400000, 0x400001, 0x1F80000, 0x1F80001,
        0x2000000, 0x2000001, 0x7FF40000, 0x7FF80000, 0x7FF80001, 0x7FFC0000, 0x7FFC0001, 0x7FFFFFFF];
    const estimates = [];
    for (const length of lengths) {
        for (let bits = 0; bits < 8; bits++) {
            const inspection = {
                alreadyPatched: (bits & 4) !== 0, hasPayloadSpace: (bits & 2) !== 0, canExpand: (bits & 1) !== 0,
            };
            inspection.canInstallPayload = inspection.hasPayloadSpace || inspection.canExpand;
            inspection.requiresExpansion = !inspection.hasPayloadSpace && inspection.canExpand;
            const row = { length, inspection };
            const estimate = estimateReport(length, inspection);
            if (typeof estimate === "number") row.estimate = estimate; else row.error = estimate.error;
            estimates.push(row);
        }
    }
    return {
        minimumPatchedRomSize: ChisPatch.batteryless.MINIMUM_PATCHED_ROM_SIZE,
        expansionSize: ChisPatch.batteryless.EXPANSION_SIZE,
        estimates,
    };
}

if (process.argv[2] === "--dump") {
    const dir = process.argv[3];
    mkdirSync(dir, { recursive: true });
    for (const [name, build] of Object.entries(ROMS)) writeFileSync(join(dir, name + ".gba"), build());
    process.exit(0);
}
if (process.argv[2] === "--report") {
    for (const file of process.argv.slice(3)) {
        const line = file === "global" ? globalReport() : await report(new Uint8Array(readFileSync(file)));
        console.log(JSON.stringify(line));
    }
    process.exit(0);
}

// ---------------------------------------------------------------- tests

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// SHA-256 of the C# side's report line for each test ROM.
const EXPECTED = {
    eeprom_v124: "41b7929a7a60ad89a46e725ba2ab9fee8713ebd43d99ce60656c08ecbf38639a",
    eeprom_v122: "acac9bff653fded1a623bd78c0d0ea85aa293e6b1c8315d47889710b689f1577",
    eeprom_v126: "c047e3f4b9f450b54ff7c59a8ca4a15634095a2fb291aefc30812063d578a391",
    flash512: "f407791bf485147b624580ebf537c9a3cb6b3cd45d05192363292f694c9b9a51",
    flash1m_v102: "4cc5ecc2d711deb68cebacc96ffbcbf8d2865accf8b46da86e072e3775f761fa",
    flash1m_v103: "4f7e23b7362d75c27e31d3c9d22d486217b2bd91d9d14fd69002f9d3a11288ce",
    flash_v121: "50b51c49897447704b8e5707796c73af3ae1f531153918836ec7ef77700d07d0",
    flash_v124: "e75536e4bf8d108bbb4583faa391dffdea14334e060be196b325e2dae2289aac",
    flash_v126: "72e91b64b387aaea11f453ffd35b9b1b62695fdfe83fb35ab9c8eeca26b1e149",
    sram_v113: "ac49c867481a4cde95b82022533e5bf8923b2b49bb4d31e3458c82f2ce1edd75",
    sram_f_v103: "80818c547224732076a491e173c89505b6406a4f65a50260894d1a50015374d8",
    eeprom_v111: "f5ab94b26ee6eae17337f3290d230741824070c586b9a87277a3bd2f3fdf4f55",
    no_save: "69e03e36ba96d529ca672b2f2ab8e79c1e7a70eb7ca87ce348cba6ff08ae908e",
    no_write_routine: "0a523f4b2a8712ba3bf2c06cde5da25c9d276fbb152b1428f4823dc105074bee",
    bad_entry: "b72f4fa8e0d040ef762fbbf54d26613863ed4a9e75b95d9df469bd735d48f01f",
    name_without_code: "df856ee4661a46261fdf9ac61f1151fab77f3e7e5ad0731febf5b652eb8b07bb",
    code_cut_off: "73e0d45e6567045693481ade68d549e5d60bc2799f5f247823cfb8785146b4c0",
    full_32mb: "fbb7bbcc5cdf32cdfa0bf6e934d6706a5eb80969f573c8dcb4cc46655cf01580",
    too_large: "32d07223c6625b7f20856028d5ef1a29d0072c417467a09663f5dac6b7422e89",
    sram_and_flash_code: "75bb2cd78cb1faf7a90b5f29fd9f7715cfc121fbba14fe5dbf00d8d8660a5f21",
    patched_code_at_odd_address: "01b5f5cd52c67918b97859987072ddd2f2a8b46bbc69a856346a1ce175eb9337",
    flash1m_without_name: "24916d1aaba85d3fc661e9a43c298f98aa4486ded9c36a31bc0c5cfdbcf2d5f8",
    banked_sram: "cdb3caf057f20f518ddfee6bdc625f554cd22c377aa56eec49a171d586f76de7",
    banked_sram_at_odd_address: "64b3371030b38cf0a362029e0e852f61b5ca8ebee00f02626235df915193031c",
    name_needs_digits: "5c8b31c06ea1af4542cbe9222e340e76282c874a09dd8c9069fcccb9f536f204",
    name_flash512_plain: "3a1dffb9b0fc4a7bb4d0ff919c6b529231676f233f251dc0e915110a45dad6dc",
    lesserkuma_marker: "b38159c1295d79649b9ea8f162b3be061a9d5e13da1a8f70f343873ee3175941",
    waitcnt: "151417c5ea07dad373ed61b731af1b3d474a6a59c90ddfb3bc046d4e07d473d4",
    locate_unsized_payload: "e7bf4214d4f742255fdccc18ec005a1fb50c75985d60c362395f880d05447597",
    locate_second_marker: "5c9845964ad00aad8a131442f01f87d75b8af6004f7fb1857b403128443bea20",
    locate_zero_save: "f07ead3bdd4df6dbf453a5b67479724b5ca559bcf8f8c75017c9bcf878ec261b",
    locate_negative_save: "1be17520f6f975b2110d52471ab24bd34d8f5a41d7cd9dfb856eed5f56a24217",
    locate_save_past_end: "60c9010e1557ca5fe3ac9f6d2c9b5a398235ec9758884858a0d206069d80ad6a",
    locate_entry_past_end: "7644b8137fd7cb474bec0f592a4d63e29d423b713c8970a2735c346940761366",
    locate_save_fills_piece: "b0a3c56bca929db525147b163590d376b12f891fb51fb36fa8a2892034ab597f",
    locate_save_across_pieces: "c8b2ca30234782b170ac74345808433ac5703a795620e2e69b3f45f602a63b08",
    locate_payload_start_past_end: "1e94e4f24275a3554c3d690e13f6017a2e0d0a71856f9f3d3aab8b78fa899b92",
};
const EXPECTED_GLOBAL = "4de54458d21fa41753438039352975a75437259ded3cd8b0ce680b132f4c3126";

const reports = {};
for (const [name, build] of Object.entries(ROMS)) {
    test(`${name}: every result matches the C# code`, async () => {
        reports[name] = await report(build());
        assert.equal(sha256(JSON.stringify(reports[name])), EXPECTED[name], JSON.stringify(reports[name], null, 1));
    });
}

test("prepared ROM size estimates match the C# code", () => {
    assert.equal(sha256(JSON.stringify(globalReport())), EXPECTED_GLOBAL);
});

// The tests below spell out what the reports above contain, on the cases
// that matter most.

const reportOf = async (name) => (reports[name] ??= await report(ROMS[name]()));
const bytesAt = (rom, offset, length) => Buffer.from(rom.subarray(offset, offset + length)).toString("hex").toUpperCase();
const isBlank = (rom, from, to) => rom.subarray(from, to).every((b) => b === 0xFF);

test("save type of every kind of ROM", async () => {
    const expected = {
        eeprom_v124: ["eeprom", "EEPROM_V124", null, null],
        eeprom_v111: ["eeprom", "EEPROM_V111", null, null],
        flash512: ["flash512", "FLASH512_V131", null, null],
        flash1m_v103: ["flash1m", "FLASH1M_V103", null, "FLASH_BANK_AND_ID"],
        flash1m_without_name: ["flash", null, null, "FLASH_BANK_AND_ID"],
        flash_v126: ["flash", "FLASH_V126", null, null],
        sram_v113: ["sram", "SRAM_V113", null, null],
        sram_f_v103: ["sram", "SRAM_F_V103", null, null],
        no_save: ["unknown", null, null, null],
        banked_sram: ["sram", null, 0x20000, "SRAM_LEGACY_BANKED_128K"],
        banked_sram_at_odd_address: ["unknown", null, null, null],
        sram_and_flash_code: ["unknown", "EEPROM_V124", null, "MIXED_SRAM_FLASH_CODE"],
        patched_code_at_odd_address: ["sram", "EEPROM_V120", 0x2000, "COMPLETE_SRAM_PATCH"],
        name_needs_digits: ["flash", "FLASH_V125", null, null],
        name_flash512_plain: ["flash512", "FLASH512", null, null],
    };
    for (const [name, [kind, identifier, sizeBytes, codeEvidence]] of Object.entries(expected)) {
        const { detect } = await reportOf(name);
        assert.deepEqual(detect, {
            kind, identifier, sizeBytes, isSramPatched: kind === "sram" && sizeBytes !== null, codeEvidence,
        }, name);
    }
});

test("save type after the SRAM patch", async () => {
    const expected = {
        eeprom_v122: ["EEPROM_V122", 0x2000, "EEPROM_SRAM_READ_WRITE", "EEPROM_V122"],
        eeprom_v124: ["EEPROM_V124", 0x2000, "EEPROM_SRAM_READ_WRITE", "EEPROM_V120"],
        eeprom_v126: ["EEPROM_V126", 0x2000, "EEPROM_SRAM_READ_WRITE", "EEPROM_V120"],
        flash512: ["FLASH512_V131", 0x10000, "FLASH_SRAM_READ_WRITE", "FLASH512"],
        flash1m_v102: ["FLASH1M_V102", 0x20000, "COMPLETE_SRAM_PATCH", "FLASH1M_V102"],
        flash1m_v103: ["FLASH1M_V103", 0x20000, "COMPLETE_SRAM_PATCH", "FLASH1M_V103"],
        flash_v121: ["FLASH_V121", 0x10000, "COMPLETE_SRAM_PATCH", "FLASH_V121"],
        flash_v124: ["FLASH_V124", 0x10000, "COMPLETE_SRAM_PATCH", "FLASH_V124"],
        // Several sets leave the same patched code, and the first of them
        // gives its name.
        flash_v126: ["FLASH_V126", 0x10000, "COMPLETE_SRAM_PATCH", "FLASH_V123"],
    };
    for (const [name, [identifier, sizeBytes, codeEvidence, applied]] of Object.entries(expected)) {
        const { sram } = await reportOf(name);
        assert.equal(sram.patched, true, name);
        assert.deepEqual(sram.after.detect, { kind: "sram", identifier, sizeBytes, isSramPatched: true, codeEvidence }, name);
        assert.equal(sram.after.sramApplied, applied, name);
    }
});

test("SRAM patch writes the new routines over the old ones and nothing else", () => {
    const rom = ROMS.eeprom_v124();
    const before = sha256(rom);
    const result = ChisPatch.sram.tryApply(rom);
    assert.equal(result.patched, true);
    assert.equal(result.patchSetName, "EEPROM_V124");
    assert.equal(sha256(rom), before, "input was changed");
    assert.equal(result.rom.length, rom.length);
    assert.equal(bytesAt(result.rom, 0x2000, 38), SIG.eepromSramRead);
    assert.equal(bytesAt(result.rom, 0x2100, 40), SIG.eepromSramWrite);
    for (let i = 0; i < rom.length; i++) {
        const patched = (i >= 0x2000 && i < 0x2000 + 38) || (i >= 0x2100 && i < 0x2100 + 40);
        if (!patched && result.rom[i] !== rom[i]) assert.fail(`byte ${i.toString(16)} changed`);
    }
    assert.equal(sha256(result.rom), "7dcd45a3bf47816dd0d9210c88f8bab4a5c48c45c8f67bb749405501c72d9ef6");

    const untouched = ChisPatch.sram.tryApply(ROMS.sram_v113());
    assert.equal(untouched.patched, false);
    assert.equal(untouched.patchSetName, null);
});

test("SRAM patch refuses a ROM that has the library's name but not its code", () => {
    for (const name of ["name_without_code", "code_cut_off", "name_flash512_plain"]) {
        assert.throws(() => ChisPatch.sram.tryApply(ROMS[name]()),
            { message: "One of the patch patterns could not be applied." }, name);
    }
});

test("batteryless patch on an SRAM-patched EEPROM game", async () => {
    const source = ChisPatch.sram.tryApply(ROMS.eeprom_v124()).rom;
    const before = sha256(source);
    const result = ChisPatch.batteryless.tryApply(source, { cartridgeId: S29GL01GS, payloadFlash4Compat: PAYLOAD });
    const rom = result.rom;
    assert.equal(result.patched, true);
    assert.equal(result.alreadyPatched, false);
    assert.equal(sha256(source), before, "input was changed");

    // 0x50000 bytes round up to 0x80000, there is no blank 256 KB block, so
    // the ROM grows by 512 KB. The payload ends where the last block starts.
    const base = 0x100000 - 0x40000 - PAYLOAD.length;
    assert.equal(rom.length, 0x100000);
    assert.equal(result.debugInfo.payloadBase, base);
    assert.equal(base, 0xBF748);
    assert.ok(isBlank(rom, 0x50000, base));
    assert.ok(isBlank(rom, 0xC0000, 0x100000));

    // The payload's first three words: the game's own entry, 0, the save size.
    assert.equal(bytesAt(rom, base, 12), "C0000008" + "00000000" + "00200000");
    assert.equal(bytesAt(rom, base + 12, PAYLOAD.length - 12), bytesAt(PAYLOAD, 12, PAYLOAD.length - 12));
    // The entry branch now goes to the payload (offset 0x54 in it).
    assert.equal(bytesAt(rom, 0, 4), "E5FD02EA");
    // Word-aligned references to the interrupt vector move to 0x03007FF4.
    assert.equal(bytesAt(rom, 0x200, 4), "F47F0003");
    assert.equal(bytesAt(rom, 0x1800, 4), "F47F0003");
    assert.equal(bytesAt(rom, 0x302, 4), "FC7F0003");
    // The SRAM write routine jumps to the payload's EEPROM writer (0x11D, Thumb).
    assert.equal(bytesAt(rom, 0x2100, 8), "004B1847" + "65F80B08");
    assert.deepEqual(result.debugInfo.hookPatches, [{
        hookName: "EEPROM", offset: 0x2100,
        beforeBytes: "70 B5 00 04 0A 1C 40 0B", afterBytes: "00 4B 18 47 65 F8 0B 08",
    }]);
    assert.equal(result.debugInfo.saveSize, 0x2000);
    assert.equal(result.debugInfo.flashProfileName, "Flash4");
    assert.equal(result.debugInfo.payloadVariantName, "maniac-auto-detect");
    assert.equal(sha256(rom), "0a7bcb37dff437a20699681e83be17e9788581aebdf71ac3495a8bb6e4a7a14b");

    // The save is the block after the payload.
    const save = await ChisPatch.locateBatterylessSave(async (offset, length) => rom.subarray(offset, offset + length), MB4);
    assert.deepEqual(save, { offset: 0xC0000, length: 0x2000 });

    // Patching again does nothing.
    const again = ChisPatch.batteryless.tryApply(rom, { cartridgeId: S29GL01GS, payloadFlash4Compat: PAYLOAD });
    assert.deepEqual([again.patched, again.alreadyPatched, again.rom === rom, again.debugInfo], [false, true, true, null]);
    assert.equal(ChisPatch.batteryless.analyze(rom).alreadyPatched, true);
    assert.equal(ChisPatch.batteryless.estimatePreparedRomLength(rom.length, ChisPatch.batteryless.analyze(rom)), 0x400000);
});

test("batteryless patch: where the payload goes and what gets hooked", async () => {
    // [payload start, ROM size, save size, hooks], after the WAITCNT and SRAM patches.
    const expected = {
        eeprom_v122: [0xBF748, 0x100000, 0x2000, ["EEPROM@2100"]],            // blank space at the top
        eeprom_v126: [0x7F748, 0xC0000, 0x2000, ["EEPROM@2100"]],             // zero-filled space counts
        flash512: [0xBF748, 0x100000, 0x10000, ["FLASH2@2400"]],
        flash_v121: [0x7F748, 0xC0000, 0x10000, ["FLASH2@2200"]],
        flash_v124: [0xBF748, 0x100000, 0x10000, ["FLASH@2300"]],
        flash_v126: [0x3F748, 0x80000, 0x10000, ["FLASH@2300"]],
        // A 128 KB Flash game keeps its sector write routine after the SRAM
        // patch, and that is what gets hooked.
        flash1m_v103: [0xBF748, 0x100000, 0x20000, ["FLASH3@2700"]],
        sram_v113: [0x7F748, 0x100000, 0x8000, ["SRAM-Thumb@2000", "SRAM-Thumb2@2100", "SRAM-ARM@2200"]],   // space in the middle
        sram_f_v103: [0x7F748, 0xC0000, 0x8000, ["SRAM-Thumb@2000"]],
        eeprom_v111: [0xBF748, 0x100000, 0x2000, ["EEPROM-V111-Epilogue@200c", "EEPROM-V111-PosthookPtr@202c"]],
    };
    for (const [name, [base, size, saveSize, hooks]] of Object.entries(expected)) {
        const result = (await reportOf(name)).pipeline.batteryless;
        assert.equal(result.patched, true, name);
        assert.equal(result.size, size, name);
        assert.equal(result.debugInfo.payloadBase, base, name);
        assert.equal(result.debugInfo.saveSize, saveSize, name);
        assert.deepEqual(result.debugInfo.hookPatches.map((h) => `${h.hookName}@${h.offset.toString(16)}`), hooks, name);
        assert.deepEqual(result.after.locate, { offset: base + PAYLOAD.length, length: saveSize }, name);
    }

    // Unpatched Flash games with that sector write routine are hooked the
    // same way, 64 KB ones included.
    for (const name of ["flash512", "flash1m_v103"]) {
        const raw = (await reportOf(name)).batteryless.id7;
        assert.deepEqual(raw.debugInfo.hookPatches.map((h) => h.hookName), ["FLASH3"], name);
        assert.equal(raw.debugInfo.saveSize, 0x20000, name);
    }
});

test("batteryless patch refuses what it cannot patch", async () => {
    const NO_ROUTINE = "Could not find a save write function to hook. The ROM may not need the batteryless patch yet, or it still needs an SRAM patch first.";
    const expected = {
        no_save: "Could not find any reference to the IRQ handler address.",
        no_write_routine: NO_ROUTINE,
        bad_entry: "Unexpected ROM entrypoint instruction.",
        full_32mb: "No free space was found for the batteryless payload, and the ROM cannot be expanded further.",
        too_large: "ROM too large to patch for batteryless saving.",
        // EEPROM games and older Flash games need the SRAM patch first.
        eeprom_v124: NO_ROUTINE,
        flash_v126: NO_ROUTINE,
    };
    for (const [name, message] of Object.entries(expected)) {
        assert.deepEqual((await reportOf(name)).batteryless.id7, { error: message }, name);
    }
    // The SRAM patch for 128 KB Flash games leaves nothing to hook by itself.
    assert.deepEqual((await reportOf("flash1m_v102")).pipeline.batteryless, { error: NO_ROUTINE });
    assert.deepEqual((await reportOf("sram_v113")).batteryless.id101,
        { error: "Unsupported flash profile for cartridge type: 32MiB" });

    const rom = ROMS.sram_f_v103();
    assert.throws(() => ChisPatch.batteryless.tryApply(rom, { cartridgeId: S29GL01GS }),
        { message: "batteryless_payload_flash4_compat.bin was not found." });
    assert.throws(() => ChisPatch.batteryless.tryApply(rom, { cartridgeId: S29GL01GS, payloadFlash4Compat: PAYLOAD.subarray(0, 31) }),
        { message: "batteryless_payload_flash4_compat.bin is invalid." });
});

test("batteryless markers and room for the payload", async () => {
    const analyze = async (name) => {
        const { analyze: a } = await reportOf(name);
        return [a.alreadyPatched, a.hasPayloadSpace, a.canExpand];
    };
    assert.deepEqual(await analyze("sram_v113"), [false, true, true]);
    assert.deepEqual(await analyze("sram_f_v103"), [false, false, true]);
    assert.deepEqual(await analyze("lesserkuma_marker"), [true, false, true]);
    assert.deepEqual(await analyze("full_32mb"), [false, false, false]);
    // Over 32 MB nothing is reported, not even the marker that is there.
    assert.deepEqual(await analyze("too_large"), [false, false, false]);
    assert.equal((await reportOf("too_large")).marker, true);

    const kuma = (await reportOf("lesserkuma_marker")).batteryless.id7;
    assert.deepEqual([kuma.patched, kuma.alreadyPatched, kuma.sameRom], [false, true, true]);
});

test("prepared ROM size", () => {
    const estimate = (length, alreadyPatched, hasPayloadSpace, canExpand) =>
        ChisPatch.batteryless.estimatePreparedRomLength(length, { alreadyPatched, hasPayloadSpace, canExpand });
    assert.equal(ChisPatch.batteryless.MINIMUM_PATCHED_ROM_SIZE, 0x400000);
    assert.equal(ChisPatch.batteryless.EXPANSION_SIZE, 0x80000);
    assert.equal(estimate(0x100000, false, true, true), 0x400000);
    assert.equal(estimate(0x800001, false, true, true), 0x840000);
    assert.equal(estimate(0x800001, false, false, true), 0x8C0000);
    assert.equal(estimate(0x800001, false, false, false), 0x840000);
    assert.equal(estimate(0x800001, true, false, true), 0x800001);
});

test("WAITCNT patch blanks only literals that code loads", () => {
    const rom = ROMS.waitcnt();
    const before = sha256(rom);
    const result = ChisPatch.waitcnt.apply(rom);
    assert.equal(sha256(rom), before, "input was changed");
    assert.deepEqual(result.offsets, [0x800, 0x900, 0xC00, 0x1100, 0x13FC]);
    assert.equal(result.patchedCount, 5);
    for (let i = 0; i < rom.length; i++) {
        const blanked = result.offsets.some((offset) => i >= offset && i < offset + 4);
        assert.equal(result.rom[i], blanked ? 0 : rom[i], `byte ${i.toString(16)}`);
    }
    for (const kept of [0xA00, 0xB00, 0xD02]) assert.equal(bytesAt(result.rom, kept, 4), WAITCNT);

    const clean = ROMS.no_save();
    const untouched = ChisPatch.waitcnt.apply(clean);
    assert.deepEqual([untouched.patchedCount, untouched.offsets, untouched.rom === clean], [0, [], true]);
});

test("locating the save of a game on the cart", async () => {
    const expected = {
        locate_unsized_payload: { offset: 0x1510, length: 0x8000 },
        locate_second_marker: { offset: 0x310, length: 0x10000 },
        locate_save_fills_piece: { offset: 0x40110, length: MB4 - 0x40110 },
        locate_save_across_pieces: null,
        locate_zero_save: null,
        locate_negative_save: null,
        locate_save_past_end: null,
        locate_entry_past_end: null,
        locate_payload_start_past_end: null,
        sram_v113: null,
    };
    for (const [name, save] of Object.entries(expected)) {
        assert.deepEqual((await reportOf(name)).locate, save, name);
    }

    // Nothing is read outside the game, and a read that gives no data ends
    // the search.
    const rom = ROMS.locate_unsized_payload();
    const reads = [];
    const read = async (offset, length) => {
        reads.push([offset, length]);
        return rom.subarray(offset, offset + length);
    };
    assert.deepEqual(await ChisPatch.locateBatterylessSave(read, MB4), { offset: 0x1510, length: 0x8000 });
    assert.deepEqual(reads, [[0, 4], [0x1000, 0x2000], [0x10FC, 12]]);
    assert.equal(await ChisPatch.locateBatterylessSave(async () => null, MB4), null);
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
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
