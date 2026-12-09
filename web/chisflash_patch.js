/**
 * Prepares GBA ROMs for the ChisFlash 1.0G flash cart, so that their saves
 * work on it.
 *
 * This is a port of the ROM patchers in ChisFlash Tools
 * (https://github.com/ChisLightyear/ChisFlash-Tools-Exp), the cart's official
 * Windows tool, and gives the same results byte for byte:
 *   - detectSaveType: which save chip a game expects, read from the save
 *     library's name string in the ROM and from the library code itself.
 *   - sram: rewrites a game's EEPROM or Flash save routines so they read and
 *     write plain SRAM instead.
 *   - batteryless: adds a small program to the ROM that copies the save
 *     between SRAM and the ROM's own flash chip, for carts with no battery.
 *     It is the "Maniac" payload (it carries the marker "<3 from Maniac");
 *     ROMs carrying the older "Batteryless mod by Lesserkuma" marker count as
 *     already patched.
 *   - waitcnt: stops a game from changing the cartridge bus timing, by
 *     blanking the WAITCNT register address in its literal pools.
 *   - locateBatterylessSave: finds where a batteryless game on the cart keeps
 *     its save.
 *
 * Nothing here touches the page or loads files. ROMs are Uint8Arrays, and
 * the caller passes in the batteryless payload (web/chisflash/).
 */

"use strict";

// The page's scripts share one global scope, so everything but ChisPatch
// stays inside this function.
const ChisPatch = (() => {
    // ---------------------------------------------------------------- helpers

    function hexBytes(hex) {
        const out = new Uint8Array(hex.length / 2);
        for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
        return out;
    }

    function asciiBytes(text) {
        const out = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
        return out;
    }

    function asciiText(data, start, length) {
        let out = "";
        for (let i = 0; i < length; i++) out += String.fromCharCode(data[start + i]);
        return out;
    }

    function matchesAt(data, offset, pattern) {
        if (offset < 0 || offset + pattern.length > data.length) return false;
        for (let i = 0; i < pattern.length; i++) {
            if (data[offset + i] !== pattern[i]) return false;
        }
        return true;
    }

    /**
     * First position in data[from, end) where the pattern starts, or -1. Bytes
     * whose index is in `wildcards` match anything.
     */
    function indexOfBytes(data, pattern, from = 0, end = data.length, wildcards = null) {
        const n = pattern.length;
        const last = end - n;
        if (n === 0 || last < from) return -1;
        // Look for one byte of the pattern with the built-in search and compare
        // the rest only there. ROMs are full of 00 and FF padding, so prefer a
        // byte that is neither.
        let anchor = -1;
        for (let i = 0; i < n; i++) {
            if (wildcards && wildcards.includes(i)) continue;
            if (anchor < 0) anchor = i;
            if (pattern[i] !== 0x00 && pattern[i] !== 0xFF) { anchor = i; break; }
        }
        if (anchor < 0) return from;
        const view = end < data.length ? data.subarray(0, end) : data;
        const anchorByte = pattern[anchor];
        let at = from + anchor;
        for (;;) {
            at = view.indexOf(anchorByte, at);
            if (at < 0) return -1;
            const start = at - anchor;
            if (start > last) return -1;
            let i = 0;
            while (i < n && (view[start + i] === pattern[i] || (wildcards && wildcards.includes(i)))) i++;
            if (i === n) return start;
            at++;
        }
    }

    function readU32(data, offset) {
        return (data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16) | (data[offset + 3] << 24)) >>> 0;
    }

    function writeU32(data, offset, value) {
        data[offset] = value & 0xFF;
        data[offset + 1] = (value >>> 8) & 0xFF;
        data[offset + 2] = (value >>> 16) & 0xFF;
        data[offset + 3] = (value >>> 24) & 0xFF;
    }

    /** Hex dump of up to `length` bytes, in the form "0A 1B 2C". */
    function bytesHex(data, offset, length) {
        if (offset < 0 || offset >= data.length || length <= 0) return "";
        const count = Math.min(length, data.length - offset);
        const parts = new Array(count);
        for (let i = 0; i < count; i++) parts[i] = data[offset + i].toString(16).toUpperCase().padStart(2, "0");
        return parts.join(" ");
    }

    // ---------------------------------------------------------------- SRAM patch

    // Each set is the save library versions it applies to (matched by the name
    // string the library leaves in the ROM) and its patches: the original code to
    // find, the code to put there, and optionally the indexes of bytes in the
    // original that may differ. The sets are tried in this order, which
    // decides the answer for a ROM that fits more than one.
    const SRAM_PATCH_SETS = [
        [["FLASH512"], [
            ["F0B5A0B00D1C161C1F1C03041C0C0F4A10880F4908400321084310800D480068016880208002",
             "70B5A0B000034018E0210905091808781070013B01320131002BF8D1002020B070BC02BC0847"],
            ["FFF788FD0004030C",
             "1B231B0232200343"],
            ["70B590B0154D2988",
             "00B5002002BC0847"],
            ["70B5464640B490B0",
             "00B5002002BC0847"],
            ["F0B590B00F1C0004040C034800684089844205D3014841E0",
             "7CB590B000030A1CE0210905091801231B0310780870013B01320131002BF8D1002010B07CBC02BC0847"],
        ]],
        [["FLASH1M_V102"], [
            ["054BAA211970054A55211170B0211970E021090508707047",
             "054B80210902092212069F44902109050000000008707047"],
            ["5555000EAA2A000E30B591B0684600F0F3F86D460135",
             "FEFFFF010000000030B591B0684600F0F3F86D460135"],
            ["064AAA2010700549552008709020107010A9034A101C08E000005555000EAA2A000E204E000008880138088008880028F9D10C48",
             "064AAA2000000549552000009020000010A9034A101C08E000005555000EAA2A000E204E000008880138088008880028F9D10C48132013200006040CE0200005622062200006000E04430749AA200000074A55200000F02000000000"],
            ["1449AA240C70134B55221A70802008700C701A7010200870",
             "0E210906FF248022134B5202013A8C54FCD1000000000000"],
            ["1349AA250D70134B55221A70802008700D701A7030202070",
             "1349FF25082200005202013AA554FCD10000000000000000"],
            ["0A4CAA222270094B55221A70A022227002780A70",
             "0A4CAA220000094B55220000A022000002780A70"],
        ]],
        [["FLASH1M_V103"], [
            ["054BAA211970054A55211170B0211970E021090508707047",
             "054B80210902092212069F44902109050000000008707047"],
            ["5555000EAA2A000E30B591B0684600F0F3F86D460135",
             "FEFFFF010000000030B591B0684600F0F3F86D460135"],
            ["064AAA2010700549552008709020107010A9034A101C08E000005555000EAA2A000E204E000008880138088008880028F9D10C48",
             "064AAA2000000549552000009020000010A9034A101C08E000005555000EAA2A000E204E000008880138088008880028F9D10C48132013200006040CE0200005622062200006000E04430749AA200000074A55200000F02000000000"],
            ["1449AA240C70134B55221A70802008700C701A7010200870",
             "0E210906FF248022134B5202013A8C54FCD1000000000000"],
            ["1449AA250D70144B55221A70802008700D701A7030202070",
             "1449FF25082200005202013AA554FCD10000000000000000"],
            ["0C4AAA2010700B4955200870A020107027700948",
             "0C4AAA2000000B4955200000A020000027700948"],
            ["0A4CAA222270094B55221A70A022227002780A70",
             "0A4CAA220000094B55220000A022000002780A70"],
        ]],
        [["EEPROM_V120", "EEPROM_V121", "EEPROM_V122"], [
            ["A2B00D1C0004030C034800688088834205D3014800E0",
             "00040A1C400BE021090541180731002308781070013301320139072BF8D9002070BC02BC0847", [20]],
            ["30B5A9B00D1C0004040C034800688088844205D3014800E0",
             "70B500040A1C400BE021090541180731002310780870013301320139072BF8D9002070BC02BC0847", [22]],
        ]],
        [["EEPROM_V124"], [
            ["A2B00D1C0004030C034800688088834205D3014800E0",
             "00040A1C400BE021090541180731002308781070013301320139072BF8D9002070BC02BC0847", [20]],
            ["F0B5ACB00D1C0004010C1206170E034800688088814205D3",
             "70B500040A1C400BE021090541180731002310780870013301320139072BF8D9002070BC02BC0847"],
        ]],
        [["EEPROM_V126"], [
            ["A2B00D1C0004030C034800688088834205D301484AE0",
             "00040A1C400BE021090541180731002308781070013301320139072BF8D9002070BC02BC0847"],
            ["F0B5474680B4ACB00E1C0004050C1206120E904603480068",
             "70B500040A1C400BE021090541180731002310780870013301320139072BF8D9002070BC02BC0847"],
        ]],
        [["FLASH_V120", "FLASH_V121"], [
            ["90B593B06F46391D081C00F0",
             "00B53D2000021F21084302BC0847"],
            ["80B594B06F46391C0880381C01880F2904D9014856E00000FF800000234823490A8823",
             "7CB50007000CE0210905091801231B03FF200870013B0131002BFAD100207CBC02BC0847"],
            ["80B594B06F467960391C0880381C01880F2903D9004873E0FF800000381C0188",
             "7CB590B000030A1CE0210905091801231B0310780870013B01320131002BF8D1002010B07CBC08BC0847"],
        ]],
        [["FLASH_V123", "FLASH_V124"], [
            ["FFF7AAFF0004030C",
             "1B231B0232200343"],
            ["70B590B0154D",
             "00207047154D"],
            ["70B5464640B490B000",
             "0020704740B490B000"],
            ["F0B590B00F1C0004040C0F2C04D9014840E00000FF800000201CFFF7D7FE0004050C002D35D1",
             "70B500030A1CE0210905411801231B0310780870013B01320131002BF8D1002070BC02BC0847"],
        ]],
        [["FLASH_V125", "FLASH_V126"], [
            ["FFF7AAFF0004030C",
             "1B231B0232200343"],
            ["70B590B0154D",
             "00207047154D"],
            ["70B5464640B490B000",
             "0020704740B490B000"],
            ["F0B590B00F1C0004040C0F2C04D9014840E00000FF800000201CFFF7D7FE0004050C002D35D1",
             "70B500030A1CE0210905411801231B0310780870013B01320131002BF8D1002070BC02BC0847"],
        ]],
    ].map(([identifiers, patches]) => ({
        identifiers: identifiers.map((name) => ({ name, pattern: asciiBytes(name) })),
        patches: patches.map(([marker, replace, wildcards]) => ({
            marker: hexBytes(marker), replace: hexBytes(replace), wildcards: wildcards || null,
        })),
    }));

    function sramMatchIdentifier(set, rom) {
        for (const { name, pattern } of set.identifiers) {
            if (indexOfBytes(rom, pattern) >= 0) return name;
        }
        return null;
    }

    function sramFindPatchSet(rom) {
        for (const set of SRAM_PATCH_SETS) {
            const identifier = sramMatchIdentifier(set, rom);
            if (identifier !== null) return { set, identifier };
        }
        return null;
    }

    /**
     * Name of the save library an SRAM patch exists for (such as "EEPROM_V124"),
     * or null. Only the name string is checked, not the code.
     */
    function sramDetectPatchTarget(rom) {
        const found = sramFindPatchSet(rom);
        return found ? found.identifier : null;
    }

    /**
     * Name of the save library whose SRAM patch is already in the ROM, or null.
     * A set counts as applied when all of its patched code is present and at
     * least one piece of the original code is gone. Sets that share their patched
     * code are told apart only by the name string, so without one the answer is
     * the first name of the first such set.
     */
    function sramDetectAppliedPatchTarget(rom) {
        for (const set of SRAM_PATCH_SETS) {
            const identifier = sramMatchIdentifier(set, rom) || set.identifiers[0].name;
            let applied = true;
            let missingOriginal = false;
            for (const patch of set.patches) {
                if (indexOfBytes(rom, patch.replace) < 0) { applied = false; break; }
                if (!missingOriginal &&
                    indexOfBytes(rom, patch.marker, 0, rom.length, patch.wildcards) < 0) {
                    missingOriginal = true;
                }
            }
            if (applied && missingOriginal) return identifier;
        }
        return null;
    }

    /**
     * Applies the SRAM patch for the ROM's save library. Returns
     * { rom, patched, patchSetName }. When no set matches, `rom` is the input.
     * Throws if the library's name is in the ROM but its code is not.
     */
    function sramTryApply(rom) {
        const found = sramFindPatchSet(rom);
        if (!found) return { rom, patched: false, patchSetName: null };
        const out = rom.slice();
        // Each patch is searched for in the ROM as the earlier ones left it.
        for (const patch of found.set.patches) {
            const index = indexOfBytes(out, patch.marker, 0, out.length, patch.wildcards);
            if (index < 0 || out.length - index < patch.replace.length) {
                throw new Error("One of the patch patterns could not be applied.");
            }
            out.set(patch.replace, index);
        }
        return { rom: out, patched: true, patchSetName: found.identifier };
    }

    // ---------------------------------------------------------------- save type detection

    // Save library code is looked for within this distance of a first match, so
    // that unrelated look-alike bytes elsewhere in the ROM do not count.
    const LIBRARY_WINDOW = 0x20000;

    const CODE = {
        eepromSramRead: hexBytes("00040A1C400BE021090541180731002308781070013301320139072BF8D9002070BC02BC0847"),
        eepromSramWrite: hexBytes("70B500040A1C400BE021090541180731002310780870013301320139072BF8D9002070BC02BC0847"),
        flashSramRead: hexBytes("70B5A0B000034018E0210905091808781070013B01320131002BF8D1002020B070BC02BC0847"),
        flashSramWrite: hexBytes("7CB590B000030A1CE0210905091801231B0310780870013B01320131002BF8D1002010B07CBC02BC0847"),
        flashOldSramWrite: hexBytes("70B500030A1CE0210905091801231B0310780870013B01320131002BF8D1002070BC02BC0847"),
        flashOldSramErase: hexBytes("7CB50007000CE0210905091801231B03FF200870013B0131002BFAD100207CBC02BC0847"),
        reproBank: hexBytes("054B80210902092212069F44902109050000000008707047"),
        reproProgram: hexBytes("0A4CAA220000094B55220000A022000002780A70"),
        reproSector102: hexBytes("1349FF25082200005202013AA554FCD100000000000000000000"),
        reproSector103: hexBytes("1449FF25082200005202013AA554FCD100000000000000000000"),
        flashBank: hexBytes("054BAA211970054A55211170B0211970E021090508707047"),
        flashId: hexBytes("064AAA20107005495520087090201070"),
        nativeProgram1: hexBytes("0A4CAA222270094B55221A70A022227002780A70"),
        nativeProgram2: hexBytes("0C4AAA2010700B4955200870A020107027700948"),
        legacyBank: hexBytes("10B5FFB40C4C084B0C492380074B084A0B800B4B00041A80400B043B1880054B0B802380FFBC0DE04A5900004B4F000001000000000000000000FE090400FE092400FE0910BD"),
        legacyRead: hexBytes("F0B50C1C1E1C24043604171C24143614FFB40004050C2405000D0000FFF7B4FE2D03240DE02336042D191B05360CED18002E06D02B78013E3B7001350137002EF8D1FFBCF0BD"),
        legacyEntry: hexBytes("12E00000"),
    };

    /** True if the pattern is at an even address within LIBRARY_WINDOW of position. */
    function codeNear(rom, pattern, position) {
        let start = Math.max(0, position - LIBRARY_WINDOW);
        const end = Math.min(rom.length, position + LIBRARY_WINDOW);
        for (;;) {
            const found = indexOfBytes(rom, pattern, start, end);
            if (found < 0) return false;
            if ((found & 1) === 0) return true;
            start = found + 1;
            if (start >= end) return false;
        }
    }

    /** First even address of `first` that has `second` near it, or -1. */
    function codePaired(rom, first, second) {
        let start = 0;
        while (start <= rom.length - first.length) {
            const position = indexOfBytes(rom, first, start);
            if (position < 0) break;
            if ((position & 1) === 0 && codeNear(rom, second, position)) return position;
            start = position + 1;
        }
        return -1;
    }

    function saveInfo(kind, identifier, extra) {
        return Object.assign({ kind, identifier, sizeBytes: null, isSramPatched: false, codeEvidence: null }, extra);
    }

    /**
     * Recognises save code by its instructions rather than by the library's name
     * string, which stays in the ROM after an SRAM patch. Returns null when the
     * code says nothing.
     */
    function analyzeSaveCode(rom) {
        let legacy = indexOfBytes(rom, CODE.legacyBank);
        while (legacy >= 0) {
            const entry = legacy - 40;
            if (entry >= 0 && (entry & 1) === 0 && entry + 0x278 + CODE.legacyRead.length <= rom.length &&
                matchesAt(rom, entry, CODE.legacyEntry) && matchesAt(rom, entry + 0x278, CODE.legacyRead)) {
                return saveInfo("sram", null, { sizeBytes: 0x20000, isSramPatched: true, codeEvidence: "SRAM_LEGACY_BANKED_128K" });
            }
            legacy = indexOfBytes(rom, CODE.legacyBank, legacy + 1);
        }

        let converted = codePaired(rom, CODE.eepromSramRead, CODE.eepromSramWrite);
        let evidence = converted >= 0 ? "EEPROM_SRAM_READ_WRITE" : null;
        let size = converted >= 0 ? 0x2000 : null;
        if (converted < 0) {
            converted = codePaired(rom, CODE.flashSramRead, CODE.flashSramWrite);
            evidence = converted >= 0 ? "FLASH_SRAM_READ_WRITE" : null;
            size = converted >= 0 ? 0x10000 : null;
        }
        if (converted < 0) {
            converted = codePaired(rom, CODE.flashOldSramWrite, CODE.flashOldSramErase);
            evidence = converted >= 0 ? "FLASH_SRAM_WRITE_ERASE" : null;
            size = converted >= 0 ? 0x10000 : null;
        }
        const bank = codePaired(rom, CODE.reproBank, CODE.reproProgram);
        if (bank >= 0 && (codeNear(rom, CODE.reproSector102, bank) || codeNear(rom, CODE.reproSector103, bank))) {
            converted = bank;
            evidence = "FLASH1M_SRAM_BANK_PROGRAM_ERASE";
            size = 0x20000;
        }
        if (converted >= 0) {
            if (codeNear(rom, CODE.nativeProgram1, converted) || codeNear(rom, CODE.nativeProgram2, converted)) {
                return saveInfo("unknown", null, { codeEvidence: "MIXED_SRAM_FLASH_CODE" });
            }
            return saveInfo("sram", null, { sizeBytes: size, isSramPatched: true, codeEvidence: evidence });
        }

        // A 128 KB Flash library can lose its name string and still keep its
        // original bank switch and chip ID routines.
        return codePaired(rom, CODE.flashBank, CODE.flashId) >= 0
            ? saveInfo("flash", null, { codeEvidence: "FLASH_BANK_AND_ID" })
            : null;
    }

    // Library name strings, longest first so that "FLASH512_V" is not taken for
    // "FLASH512" or "FLASH_V". `digits` is how many version digits must follow.
    const SAVE_TYPE_RULES = [
        ["FLASH512_V", "flash512", 3],
        ["FLASH1M_V", "flash1m", 3],
        ["EEPROM_V", "eeprom", 3],
        ["SRAM_F_V", "sram", 3],
        ["FLASH512", "flash512", 0],
        ["FLASH_V", "flash", 3],
        ["SRAM_V", "sram", 3],
    ].map(([signature, kind, digits]) => ({ signature, pattern: asciiBytes(signature), kind, digits }));

    function findVersionedIdentifier(rom, prefix, digits) {
        const length = prefix.length + digits;
        for (let start = 0; start <= rom.length - length;) {
            const at = indexOfBytes(rom, prefix, start);
            if (at < 0 || at + length > rom.length) break;
            start = at + 1;
            let valid = true;
            for (let i = 0; i < digits; i++) {
                const value = rom[at + prefix.length + i];
                if (value < 0x30 || value > 0x39) { valid = false; break; }
            }
            if (valid) return asciiText(rom, at, length);
        }
        return null;
    }

    function detectFromRules(rom) {
        for (const rule of SAVE_TYPE_RULES) {
            const identifier = rule.digits > 0
                ? findVersionedIdentifier(rom, rule.pattern, rule.digits)
                : (indexOfBytes(rom, rule.pattern) >= 0 ? rule.signature : null);
            if (identifier !== null) return saveInfo(rule.kind, identifier);
        }
        return saveInfo("unknown", null);
    }

    /**
     * Works out a ROM's save type. Returns
     * { kind, identifier, sizeBytes, isSramPatched, codeEvidence }, where kind is
     * "unknown", "none", "sram", "eeprom", "flash", "flash512" or "flash1m",
     * identifier is the library name string found (or null), and sizeBytes is
     * known only for ROMs whose save code already uses SRAM.
     */
    function detectSaveType(rom) {
        const code = analyzeSaveCode(rom);
        if (code) {
            const declared = detectFromRules(rom);
            if (code.kind === "flash" &&
                (declared.kind === "flash" || declared.kind === "flash512" || declared.kind === "flash1m")) {
                return Object.assign(declared, { codeEvidence: code.codeEvidence });
            }
            return Object.assign(code, { identifier: declared.identifier });
        }
        const applied = sramDetectAppliedPatchTarget(rom);
        if (applied) {
            const original = detectFromRules(rom);
            return saveInfo("sram", original.identifier || applied, {
                isSramPatched: true,
                codeEvidence: "COMPLETE_SRAM_PATCH",
                sizeBytes: applied.startsWith("FLASH1M") ? 0x20000 : applied.startsWith("EEPROM") ? 0x2000 : 0x10000,
            });
        }
        return detectFromRules(rom);
    }

    // ---------------------------------------------------------------- batteryless patch

    const MINIMUM_PATCHED_ROM_SIZE = 0x400000;
    const EXPANSION_SIZE = 0x80000;
    // The payload sits at the end of one 256 KB block and the block after it
    // is kept for the save, so ROMs are padded to this size and need this much
    // blank space plus the payload.
    const ROM_ALIGNMENT_SIZE = 0x40000;
    const MAX_ROM_SIZE = 0x02000000;
    // Size of the payload in web/chisflash/batteryless_payload_flash4_compat.bin.
    // analyze() needs it to tell whether a ROM has room, and may be called
    // before the payload has been loaded.
    const DEFAULT_PAYLOAD_LENGTH = 2232;
    const PAYLOAD_FILE_NAME = "batteryless_payload_flash4_compat.bin";
    const PAYLOAD_VARIANT_NAME = "maniac-auto-detect";
    const PAYLOAD_HEADER_WORDS = 8;

    const PRIMARY_MARKER = asciiBytes("<3 from Maniac");
    const LEGACY_MARKER = asciiBytes("Batteryless mod by Lesserkuma");
    const THUMB_BRANCH_THUNK = hexBytes("004B1847");
    const ARM_BRANCH_THUNK = hexBytes("00309FE513FF2FE1");
    const THUMB_THUNK_LENGTH = 8;
    const ARM_THUNK_LENGTH = 12;
    const OLD_IRQ_ADDRESS = hexBytes("FC7F0003");
    const NEW_IRQ_ADDRESS = hexBytes("F47F0003");
    const EEPROM_V11_EPILOGUE_PATCH = hexBytes("07490847");
    const EEPROM_V111_SIGNATURE = hexBytes("0A88802109060A430260074800470000");

    // Save write routines to redirect into the payload, in the order they are
    // tried at each address: the payload routine that takes over, the save size
    // it implies, and how the routine is entered.
    const WRITE_HOOKS = [
        { name: "SRAM-Thumb", signature: hexBytes("30B5051C0C1C131C0B4A10880B490840"), target: "writeSram", saveSize: 0x8000, arm: false },
        { name: "SRAM-Thumb2", signature: hexBytes("80B583B06F4638607960BA6009480949"), target: "writeSram", saveSize: 0x8000, arm: false },
        { name: "SRAM-ARM", signature: hexBytes("04C090E401C0C1E42CC4A0E101C0C1E4"), target: "writeSram", saveSize: 0x8000, arm: true },
        { name: "EEPROM", signature: hexBytes("70B500040A1C400BE02109054118073100231078"), target: "writeEeprom", saveSize: 0x2000, arm: false },
        { name: "FLASH", signature: hexBytes("70B500030A1CE0210905411801231B03"), target: "writeFlash", saveSize: 0x10000, arm: false },
        { name: "FLASH2", signature: hexBytes("7CB590B000030A1CE021090509180123"), target: "writeFlash", saveSize: 0x10000, arm: false },
        { name: "FLASH3", signature: hexBytes("F0B590B00F1C0004040C034800684089"), target: "writeFlash", saveSize: 0x20000, arm: false },
    ];

    const HOOK_FIRST_BYTE = new Uint8Array(256);
    for (const hook of WRITE_HOOKS) HOOK_FIRST_BYTE[hook.signature[0]] = 1;
    HOOK_FIRST_BYTE[EEPROM_V111_SIGNATURE[0]] = 1;

    // Cartridge ids of ChisFlash Tools and the flash command set each one uses.
    // The 1.0G cart's S29GL01GS is id 7.
    const CARTRIDGE_NAMES = {
        1: "MSP55LV100S", 6: "S29GL512", 2: "6600M0U0BE", 3: "MSP54LV100", 7: "S29GL01GS",
        8: "Chimera WaterLink", 4: "F0095H0", 5: "S70GL02G", 101: "32MiB", 102: "128MiB", 103: "256MiB",
    };
    const CARTRIDGE_FLASH_PROFILE = { 2: 1, 4: 1, 1: 2, 6: 2, 3: 3, 7: 4, 8: 4, 5: 4 };

    function alignToNextBoundary(value, alignment) {
        if (value % alignment === 0) return value;
        // Wraps like the 32-bit integer it is in the original.
        return (value + (alignment - (value % alignment))) | 0;
    }

    function isAll(data, start, end, value) {
        for (let i = start; i < end; i++) {
            if (data[i] !== value) return false;
        }
        return true;
    }

    /** Highest spot with room for the payload and a blank save block after it, or -1. */
    function findPayloadBase(data, romSize, payloadLength) {
        for (let base = romSize - ROM_ALIGNMENT_SIZE - payloadLength; base >= 0; base -= ROM_ALIGNMENT_SIZE) {
            const end = base + ROM_ALIGNMENT_SIZE + payloadLength;
            if (isAll(data, base, end, 0x00) || isAll(data, base, end, 0xFF)) return base;
        }
        return -1;
    }

    function paddedCopy(rom) {
        const working = new Uint8Array(alignToNextBoundary(rom.length, ROM_ALIGNMENT_SIZE)).fill(0xFF);
        working.set(rom);
        return working;
    }

    function batterylessHasKnownMarker(rom) {
        return indexOfBytes(rom, PRIMARY_MARKER) >= 0 || indexOfBytes(rom, LEGACY_MARKER) >= 0;
    }

    function inspection(alreadyPatched, hasPayloadSpace, canExpand) {
        return {
            alreadyPatched, hasPayloadSpace, canExpand,
            canInstallPayload: hasPayloadSpace || canExpand,
            requiresExpansion: !hasPayloadSpace && canExpand,
        };
    }

    /**
     * Says whether a ROM already has a batteryless patch and whether one fits.
     * Returns { alreadyPatched, hasPayloadSpace, canExpand, canInstallPayload,
     * requiresExpansion }. ROMs over 32 MB get false for everything, patched or
     * not.
     */
    function batterylessAnalyze(rom, payloadLength = DEFAULT_PAYLOAD_LENGTH) {
        if (rom.length > MAX_ROM_SIZE) return inspection(false, false, false);
        const working = paddedCopy(rom);
        return inspection(
            batterylessHasKnownMarker(rom),
            findPayloadBase(working, working.length, payloadLength) >= 0,
            working.length + EXPANSION_SIZE <= MAX_ROM_SIZE);
    }

    /**
     * Size a ROM of `inputRomLength` bytes will have once patched, given the
     * result of analyze(). Never less than 4 MB.
     */
    function batterylessEstimatePreparedRomLength(inputRomLength, inspected) {
        const length = Math.max(1, inputRomLength);
        if (inspected.alreadyPatched) return Math.max(length, MINIMUM_PATCHED_ROM_SIZE);
        const aligned = alignToNextBoundary(length, ROM_ALIGNMENT_SIZE);
        let prepared = aligned;
        if (!inspected.hasPayloadSpace && inspected.canExpand) {
            prepared = aligned + EXPANSION_SIZE;
            if (prepared > 0x7FFFFFFF) throw new Error("Arithmetic operation resulted in an overflow.");
        }
        return Math.max(prepared, MINIMUM_PATCHED_ROM_SIZE);
    }

    function loadPayload(bytes) {
        if (!bytes) throw new Error(`${PAYLOAD_FILE_NAME} was not found.`);
        if (bytes.length < PAYLOAD_HEADER_WORDS * 4) throw new Error(`${PAYLOAD_FILE_NAME} is invalid.`);
        // The payload starts with a table: where to return to, a spare word, the
        // save size, then the offsets of its routines.
        return {
            bytes,
            entrypoint: readU32(bytes, 12),
            writeSram: readU32(bytes, 16),
            writeEeprom: readU32(bytes, 20),
            writeFlash: readU32(bytes, 24),
            eepromV111Posthook: readU32(bytes, 28),
        };
    }

    /**
     * Adds the batteryless save payload to a ROM and points the ROM's entry and
     * its save write routines at it. The routines it knows are those that write
     * SRAM (a game's own, or the ones the SRAM patch leaves) and the sector
     * write of the later Flash libraries.
     *
     * options: cartridgeId (the flash chip, see CARTRIDGE_NAMES) and
     * payloadFlash4Compat (the bytes of batteryless_payload_flash4_compat.bin).
     * ChisFlash Tools treats that payload as one that detects the flash chip
     * by itself and never tells it the chip, so the cartridge id only decides
     * whether patching is allowed at all. The other
     * payload ChisFlash Tools ships, batteryless_payload.bin, is one it never
     * loads, so it is not used here either.
     *
     * Returns { rom, patched, alreadyPatched, debugInfo }. A ROM that already
     * carries a batteryless marker comes back as is, with patched false.
     * Throws if the ROM is too big, has no interrupt handler reference, no room,
     * an unexpected entry instruction, or no known save write routine.
     */
    function batterylessTryApply(rom, options) {
        const { cartridgeId, payloadFlash4Compat } = options || {};
        const tooLarge = rom.length > MAX_ROM_SIZE;
        let payload = null;
        if (!tooLarge) payload = loadPayload(payloadFlash4Compat);

        const inspected = batterylessAnalyze(rom, payload ? payload.bytes.length : DEFAULT_PAYLOAD_LENGTH);
        if (inspected.alreadyPatched) return { rom, patched: false, alreadyPatched: true, debugInfo: null };
        if (tooLarge) throw new Error("ROM too large to patch for batteryless saving.");

        let working = paddedCopy(rom);
        let romSize = working.length;
        const flashProfile = CARTRIDGE_FLASH_PROFILE[cartridgeId];
        if (flashProfile === undefined) {
            throw new Error(`Unsupported flash profile for cartridge type: ${CARTRIDGE_NAMES[cartridgeId] || cartridgeId}`);
        }

        // The payload keeps its own interrupt vector, so the game's references
        // to the BIOS one move down by two words.
        const irqReferencePatches = [];
        for (let offset = 0; offset <= romSize - 4; offset += 4) {
            if (!matchesAt(working, offset, OLD_IRQ_ADDRESS)) continue;
            const beforeBytes = bytesHex(working, offset, 4);
            working.set(NEW_IRQ_ADDRESS, offset);
            irqReferencePatches.push({ offset, beforeBytes, afterBytes: bytesHex(working, offset, 4) });
        }
        if (irqReferencePatches.length === 0) {
            throw new Error("Could not find any reference to the IRQ handler address.");
        }

        const payloadLength = payload.bytes.length;
        let payloadBase = findPayloadBase(working, romSize, payloadLength);
        if (payloadBase < 0) {
            if (!inspected.canExpand) {
                throw new Error("No free space was found for the batteryless payload, and the ROM cannot be expanded further.");
            }
            const expanded = new Uint8Array(romSize + EXPANSION_SIZE).fill(0xFF);
            expanded.set(working);
            working = expanded;
            romSize = working.length;
            payloadBase = romSize - ROM_ALIGNMENT_SIZE - payloadLength;
        }

        working.set(payload.bytes, payloadBase);
        writeU32(working, payloadBase + 4, 0);

        if (working[3] !== 0xEA) throw new Error("Unexpected ROM entrypoint instruction.");
        const originalEntryOffset = working[0] | (working[1] << 8) | (working[2] << 16);
        writeU32(working, payloadBase, (0x08000000 + 8 + originalEntryOffset * 4) >>> 0);
        const payloadAddress = 0x08000000 + payloadBase;
        const newEntryAddress = (payloadAddress + payload.entrypoint) >>> 0;
        writeU32(working, 0, (0xEA000000 | (((newEntryAddress - 0x08000008) >>> 0) >>> 2)) >>> 0);

        let saveSize = 0;
        const hookPatches = [];
        // Every check runs on the ROM as the earlier hooks left it.
        for (let offset = 0; offset < romSize - 64; offset += 2) {
            if (!HOOK_FIRST_BYTE[working[offset]]) continue;

            for (const hook of WRITE_HOOKS) {
                if (!matchesAt(working, offset, hook.signature)) continue;
                const thunk = hook.arm ? ARM_BRANCH_THUNK : THUMB_BRANCH_THUNK;
                const length = hook.arm ? ARM_THUNK_LENGTH : THUMB_THUNK_LENGTH;
                const beforeBytes = bytesHex(working, offset, length);
                working.set(thunk, offset);
                writeU32(working, offset + thunk.length, (payloadAddress + payload[hook.target]) >>> 0);
                hookPatches.push({ hookName: hook.name, offset, beforeBytes, afterBytes: bytesHex(working, offset, length) });
                saveSize = hook.saveSize;
                writeU32(working, payloadBase + 8, saveSize);
            }

            // The oldest EEPROM library is hooked at the end of its write
            // routine instead: a new epilogue jumps through a pointer that sits
            // 44 bytes on.
            if (matchesAt(working, offset, EEPROM_V111_SIGNATURE)) {
                const epilogueBefore = bytesHex(working, offset + 12, 8);
                working.set(EEPROM_V11_EPILOGUE_PATCH, offset + 12);
                hookPatches.push({
                    hookName: "EEPROM-V111-Epilogue", offset: offset + 12,
                    beforeBytes: epilogueBefore, afterBytes: bytesHex(working, offset + 12, 8),
                });
                const posthookBefore = bytesHex(working, offset + 44, 4);
                writeU32(working, offset + 44, (payloadAddress + payload.eepromV111Posthook) >>> 0);
                hookPatches.push({
                    hookName: "EEPROM-V111-PosthookPtr", offset: offset + 44,
                    beforeBytes: posthookBefore, afterBytes: bytesHex(working, offset + 44, 4),
                });
                saveSize = 0x2000;
                writeU32(working, payloadBase + 8, saveSize);
            }
        }
        if (hookPatches.length === 0) {
            throw new Error("Could not find a save write function to hook. The ROM may not need the batteryless patch yet, or it still needs an SRAM patch first.");
        }

        let remainingOldIrqReferenceCount = 0;
        for (let offset = 0; offset <= romSize - 4; offset += 4) {
            if (matchesAt(working, offset, OLD_IRQ_ADDRESS)) remainingOldIrqReferenceCount++;
        }

        return {
            rom: working,
            patched: true,
            alreadyPatched: false,
            debugInfo: {
                payloadBase,
                payloadLength,
                irqReferencePatches,
                remainingOldIrqReferenceCount,
                saveSize,
                flashProfile,
                flashProfileName: "Flash" + flashProfile,
                payloadVariantName: PAYLOAD_VARIANT_NAME,
                hookPatches,
            },
        };
    }

    // ---------------------------------------------------------------- WAITCNT patch

    const WAITCNT_ADDRESS = 0x04000204;
    const THUMB_LDR_BACKOFF_WORDS = 256;
    const ARM_LDR_BACKOFF_WORDS = 1024;

    function hasThumbLdrPc(data, startHalfword, targetHalfword) {
        const end = Math.min(targetHalfword, data.length >>> 1);
        for (let index = startHalfword; index < end; index++) {
            const instruction = data[index * 2] | (data[index * 2 + 1] << 8);
            if (instruction >>> 11 !== 0x09) continue;
            if ((index & ~1) + (instruction & 0xFF) * 2 + 2 === targetHalfword) return true;
        }
        return false;
    }

    function hasArmLdrPc(data, startWord, targetWord) {
        for (let index = startWord; index < targetWord; index++) {
            const instruction = readU32(data, index * 4);
            if (((instruction >>> 20) & 0xFF) !== 0x59 || ((instruction >>> 16) & 0x0F) !== 15) continue;
            const imm12 = instruction & 0xFFF;
            if ((imm12 & 3) !== 0) continue;
            if (index + (imm12 >>> 2) + 2 === targetWord) return true;
        }
        return false;
    }

    /**
     * Replaces the WAITCNT register address with 0 wherever it is a literal that
     * code just before it loads (a Thumb or ARM "ldr rX, [pc, #n]"), so the
     * game's writes to the register go nowhere. Returns
     * { rom, patchedCount, offsets }. When nothing is found, `rom` is the input.
     */
    function waitcntApply(rom) {
        let out = rom;
        const offsets = [];
        const wordCount = rom.length >>> 2;
        for (let wordIndex = 0; wordIndex < wordCount; wordIndex++) {
            const byteOffset = wordIndex * 4;
            if (out[byteOffset] !== 0x04 || readU32(out, byteOffset) !== WAITCNT_ADDRESS) continue;
            const startThumbHalfword = Math.max(0, wordIndex - THUMB_LDR_BACKOFF_WORDS) * 2;
            const startArmWord = Math.max(0, wordIndex - ARM_LDR_BACKOFF_WORDS);
            if (!hasThumbLdrPc(out, startThumbHalfword, wordIndex * 2) &&
                !hasArmLdrPc(out, startArmWord, wordIndex)) {
                continue;
            }
            if (out === rom) out = rom.slice();
            writeU32(out, byteOffset, 0);
            offsets.push(byteOffset);
        }
        return { rom: out, patchedCount: offsets.length, offsets };
    }

    // ---------------------------------------------------------------- batteryless save on the cart

    // The cart maps a game in 4 MB pieces, and a game's save must lie within one.
    const BUCKET_SIZE = 4 * 1024 * 1024;

    /**
     * Finds the batteryless save of a game that is on the cart.
     *
     * readLogical(offset, length) resolves to that many bytes of the game,
     * counted from the game's start, and logicalSize is the game's size on the
     * cart (a multiple of 4 MB). Resolves to { offset, length }: where the save
     * is inside the game, and its size. Resolves to null if the game has no
     * payload, the payload's save size makes no sense, or readLogical gives no
     * data.
     */
    async function locateBatterylessSave(readLogical, logicalSize) {
        const read = async (offset, length) => {
            if (offset + length > logicalSize) return null;
            const data = await readLogical(offset, length);
            if (!data || data.length < length) return null;
            return data.length > length ? data.subarray(0, length) : data;
        };

        // The entry branch at the start of the ROM leads into the payload, and
        // the payload ends with the marker and its own size.
        const boot = await read(0, 4);
        if (!boot) return null;
        const searchAddress = ((readU32(boot, 0) & 0x00FFFFFF) + 2) * 4;
        if (searchAddress >= logicalSize) return null;
        const search = await read(searchAddress, Math.min(0x2000, logicalSize - searchAddress));
        if (!search) return null;

        for (let i = 0; i <= search.length - PRIMARY_MARKER.length - 2; i++) {
            if (!matchesAt(search, i, PRIMARY_MARKER)) continue;
            const payloadSize = (search[i + 0x0E] | (search[i + 0x0F] << 8)) || 0x414;
            const offset = searchAddress + i + 0x10;
            if (offset < payloadSize) continue;
            const header = await read(offset - payloadSize, 12);
            if (!header) return null;
            const saveSize = readU32(header, 8) | 0;
            if (saveSize <= 0 || offset + saveSize > logicalSize ||
                offset % BUCKET_SIZE + saveSize > BUCKET_SIZE) {
                return null;
            }
            return { offset, length: saveSize };
        }
        return null;
    }

    return {
        detectSaveType,
        sram: {
            detectPatchTarget: sramDetectPatchTarget,
            detectAppliedPatchTarget: sramDetectAppliedPatchTarget,
            tryApply: sramTryApply,
        },
        batteryless: {
            MINIMUM_PATCHED_ROM_SIZE,
            EXPANSION_SIZE,
            ROM_ALIGNMENT_SIZE,
            DEFAULT_PAYLOAD_LENGTH,
            CARTRIDGE_NAMES,
            hasKnownMarker: batterylessHasKnownMarker,
            analyze: batterylessAnalyze,
            estimatePreparedRomLength: batterylessEstimatePreparedRomLength,
            tryApply: batterylessTryApply,
        },
        waitcnt: { apply: waitcntApply },
        locateBatterylessSave,
    };
})();

if (typeof window !== "undefined") window.ChisPatch = ChisPatch;
if (typeof module !== "undefined" && module.exports) module.exports = { ChisPatch };
