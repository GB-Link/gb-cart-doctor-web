/**
 * The ChisFlash 1.0G part of the GBA Flash Cart tab: what's on the cart, and
 * changes to it. Detect Flash Cart recognises the cart, and its game list
 * then takes the place of the single-ROM controls.
 *
 * Works like the other GBA actions: each one runs through runGbaOp() from
 * app.js. Changes (games to add or remove, a different menu) are collected
 * on the page first and written together with Write Changes; the cart
 * itself is handled by web/chisflash.js.
 */

"use strict";

const CHIS_MENUS = [
    { file: "menu_NS.gba", label: "Switch-style menu, with box art" },
    { file: "menu_NSLite.gba", label: "Switch-style menu, lighter version" },
    { file: "lk_multimenu.gba", label: "Classic list menu" },
];
const CHIS_PROFILE = "chisflash";   // the Cart type entry that isn't a single-ROM cart type
const CHIS_SAVE_LABELS = ["None", "32 KB", "64 KB", "128 KB"];
const CHIS_CARTRIDGE_ID = 7;   // the 1 Gbit chip, in the batteryless patch's list

let chisCart = null;        // ChisFlashCart, kept while the dumper runs
let chisState = null;       // what the last read found
let chisCovers = [];        // each game's cover as RGBA, or null
let chisPending = [];       // games waiting to be added
let chisRemoved = new Set();    // games (from chisState.games) marked for removal
let chisMenuCache = {};     // menu ROMs already fetched or picked, by select value
let chisCustomMenu = null;  // { name, data }
let chisImage = null;       // { name, data }: a whole-cart image to write
let chisPayload = null;     // the batteryless patch's code, added to games on carts without a battery
let chisPickFor = null;     // what the hidden save / cover file inputs are picking for

// ---------------------------------------------------------------- hooks used by app.js

/** A new dumper session or connection: forget the cart. */
function chisReset() {
    chisCart = null;
    chisForget();
}

/** Stop showing a ChisFlash cart: the tab goes back to writing a single ROM. */
function chisForget() {
    chisState = null;
    chisCovers = [];
    chisPending = [];
    chisRemoved = new Set();
    if (!document.getElementById("chisBody")) return;
    document.getElementById("chisNotice").hidden = true;
    chisRender();
}

/** True while the Flash Cart tab is showing a ChisFlash cart, or is set to. */
function chisActive() {
    return !!chisState || document.getElementById("gbaFlashProfile").value === CHIS_PROFILE;
}

function chisUpdateButtons(actionsOff, linkBusy) {
    const st = chisState;
    document.getElementById("chisAddBtn").disabled = actionsOff || !st;
    document.getElementById("chisBackupBtn").disabled = actionsOff || !st;
    document.getElementById("chisImageBtn").disabled = actionsOff || !st || !chisImage;
    document.getElementById("chisImageFile").closest(".drop").classList.toggle("disabled", linkBusy);
    document.getElementById("chisDrop").classList.toggle("disabled", actionsOff || !st);
    for (const id of ["chisMenu", "chisSaves", "chisFragments", "chisFresh"]) {
        document.getElementById(id).disabled = linkBusy;
    }
    const plan = st ? chisPlanned() : null;
    document.getElementById("chisApplyBtn").disabled = actionsOff || !plan || !plan.ready;
    document.getElementById("chisDiscardBtn").disabled = linkBusy || !plan || !plan.changed;
    document.querySelectorAll("#chisRows button, #chisRows input, #chisRows select").forEach((c) => {
        c.disabled = c.dataset.cart === "1" ? actionsOff : linkBusy;
    });
}

// ---------------------------------------------------------------- the planned change

/** The layout the cart will have: its own, or the one chosen for a cart being set up. */
function chisStartingOver() {
    return !chisState.layout || document.getElementById("chisFresh").checked;
}

function chisBattery() {
    if (!chisStartingOver()) return chisState.layout.battery;
    const v = document.getElementById("chisSaves").value;
    return v === "" ? null : v === "battery";
}

function chisMenuChoice() {
    return document.getElementById("chisMenu").value;
}

/** Whether the menu the cart will have shows box art. */
function chisWillShowCovers() {
    const choice = chisMenuChoice();
    if (choice === "keep") return chisState.covers;
    if (choice === "file") return !!(chisCustomMenu && ChisBuild.menuInfo(chisCustomMenu.data).covers);
    return choice !== "lk_multimenu.gba";
}

function chisPlanned() {
    const st = chisState;
    const starting = chisStartingOver();
    const kept = starting ? [] : st.games.filter((g) => !chisRemoved.has(g));
    const removed = starting ? st.games.length : chisRemoved.size;
    const choice = chisMenuChoice();
    const menuChange = choice !== "keep";
    const changed = chisPending.length > 0 || removed > 0 || menuChange ||
        (st.layout && document.getElementById("chisFresh").checked);
    let problem = "";
    if (starting && choice === "keep") problem = "Pick a menu to install.";
    else if (choice === "file" && !chisCustomMenu) problem = "Pick the menu ROM file.";
    else if (starting && chisBattery() === null) problem = "Say how this cart keeps saves.";
    const parts = [];
    if (chisPending.length) {
        const bytes = chisPending.reduce((n, g) => n + Math.ceil(g.prep.rom.length / 0x400000) * 0x400000, 0);
        parts.push(`${chisPending.length} game${chisPending.length === 1 ? "" : "s"} to add (${formatSize(bytes)})`);
    }
    if (removed) parts.push(`${removed} to remove`);
    if (menuChange) parts.push("the menu will be replaced");
    return { starting, kept, changed, problem, ready: changed && !problem, text: parts.join(", ") };
}

// ---------------------------------------------------------------- preparing games

async function chisLoadPayload() {
    if (chisPayload) return chisPayload;
    const r = await fetch("chisflash/batteryless_payload_flash4_compat.bin");
    if (!r.ok) throw new Error("Couldn't load the batteryless save patch");
    chisPayload = new Uint8Array(await r.arrayBuffer());
    return chisPayload;
}

/**
 * Get a ROM ready for this cart. Games written for EEPROM or flash saves
 * are patched to use the cart's kind of save memory; on a batteryless cart
 * every game with a save is also patched to keep it inside the flash chip.
 * Returns { rom, saveType, note }.
 */
function chisPrepare(original, battery) {
    const kind = ChisPatch.detectSaveType(original).kind;
    let rom = original;
    // The size of save slot each kind of save needs. A game whose save
    // isn't recognised gets a 64 KB one, as ChisFlash Tools gives it.
    const sizes = { eeprom: 1, sram: 1, flash: 2, flash512: 2, flash1m: 3, unknown: 2 };
    let saveType = sizes[kind] !== undefined ? sizes[kind] : 2;
    let saves = true;   // on a batteryless cart: whether the game ends up able to save
    const notes = [];
    const marked = ChisPatch.batteryless.hasKnownMarker(rom);
    if (kind !== "sram" && kind !== "unknown" && !marked && !ChisPatch.sram.detectAppliedPatchTarget(rom)) {
        try {
            const r = ChisPatch.sram.tryApply(rom);
            if (r.patched) {
                rom = r.rom;
                notes.push("save patched to work on this cart");
            } else {
                notes.push("its save code wasn't recognised, so it may not save");
            }
        } catch (e) {
            notes.push("its save couldn't be patched, so it may not save");
        }
    }
    if (marked) notes.push("already patched to save without a battery");
    if (battery === false) {
        saveType = 0;
        if (!marked) {
            try {
                const r = ChisPatch.batteryless.tryApply(rom, { cartridgeId: CHIS_CARTRIDGE_ID, payloadFlash4Compat: chisPayload });
                if (r.patched) {
                    rom = r.rom;
                    notes.push("patched to save without a battery");
                } else if (!r.alreadyPatched) {
                    saves = false;
                }
            } catch (e) {
                saves = false;
            }
            // A game with no recognisable save probably has none; only say
            // so for games that were expected to save.
            if (!saves && kind !== "unknown") notes.push("couldn't be patched to save without a battery, so it won't save");
        }
    }
    return { rom, saveType, note: notes.join("; "), kind, saves };
}

function chisReprepare() {
    const battery = chisBattery();
    for (const g of chisPending) {
        const keepChoice = g.saveChosen;
        g.prep = chisPrepare(g.original, battery);
        if (keepChoice !== null && battery) g.prep.saveType = keepChoice;
    }
}

function chisCleanTitle(fileName) {
    return fileName.replace(/\.[^.]+$/, "").replace(/\s*[\[(][^\])]*[\])]/g, "").replace(/_/g, " ").trim().slice(0, 48) || "Untitled";
}

async function chisAddFiles(files) {
    if (!chisState) return;
    try {
        await chisLoadPayload();
    } catch (e) {
        log(e.message, "error");
        return;
    }
    const battery = chisBattery();
    for (const file of files) {
        const original = new Uint8Array(await file.arrayBuffer());
        const header = ChisBuild.parseGbaHeader(original.subarray(0, 0xC0));
        if (!header) {
            log(`${file.name} isn't a GBA ROM (no valid header) and was left out.`, "error");
            continue;
        }
        if (original.length > 0x2000000) {
            log(`${file.name} is larger than 32 MB and was left out.`, "error");
            continue;
        }
        const prep = chisPrepare(original, battery);
        chisPending.push({
            name: file.name, title: chisCleanTitle(file.name), original, prep,
            code: header.code, cover: null, save: null, saveName: "", saveChosen: null,
        });
        log(`Added to the list: ${file.name} (${formatSize(prep.rom.length)})${prep.note ? " — " + prep.note : ""}`);
    }
    chisRender();
    updateButtons();
}

/** Scale any picture to the menu's 56x56 cover, centred on white. */
async function chisCoverFromFile(file) {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 56;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, 56, 56);
    ctx.imageSmoothingQuality = "high";
    const scale = Math.min(56 / bitmap.width, 56 / bitmap.height);
    const w = Math.max(1, Math.round(bitmap.width * scale)), h = Math.max(1, Math.round(bitmap.height * scale));
    ctx.drawImage(bitmap, Math.floor((56 - w) / 2), Math.floor((56 - h) / 2), w, h);
    return ctx.getImageData(0, 0, 56, 56).data;
}

// ---------------------------------------------------------------- rendering

function chisCoverCanvas(rgba) {
    const canvas = el("canvas", "chis-cover");
    canvas.width = canvas.height = 56;
    if (rgba) {
        canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(rgba), 56, 56), 0, 0);
    } else {
        canvas.classList.add("chis-cover-none");
    }
    return canvas;
}

function chisButton(text, onClick, { cart = true, danger = false } = {}) {
    const b = el("button", `btn btn-sm ${danger ? "btn-danger-ghost" : "btn-ghost"}`, text);
    b.type = "button";
    if (cart) b.dataset.cart = "1";
    b.addEventListener("click", onClick);
    return b;
}

function chisGameRow(game, index, starting) {
    const gone = starting || chisRemoved.has(game);
    const row = el("tr", `sd-row${gone ? " chis-gone" : ""}`);
    const art = el("td", "chis-art");
    art.append(chisCoverCanvas(chisCovers[index]));
    const name = el("td", "chis-name");
    name.append(el("b", "", game.title));
    const sub = [];
    if (game.code) sub.push(game.code);
    if (game.missing) sub.push("nothing found where the list says it is");
    if (sub.length) name.append(el("small", "", sub.join(" · ")));

    let saveText = "—";
    if (chisState.layout.battery) {
        saveText = game.saveBytes ? CHIS_SAVE_LABELS[game.saveType] || "?" : "None";
        if (game.saveInChip) saveText += " · newest is in the save chip";
    } else {
        saveText = "In the flash chip";
    }
    const actions = el("td", "sd-actions");
    if (gone) {
        if (!starting) actions.append(chisButton("Keep", () => { chisRemoved.delete(game); chisRender(); updateButtons(); }, { cart: false }));
    } else {
        actions.append(chisButton("ROM", () => chisDumpGame(game)));
        if (!chisState.layout.battery || game.saveBytes) {
            actions.append(chisButton("Save", () => chisDumpSave(game)));
            actions.append(chisButton("Restore", () => {
                chisPickFor = { game };
                document.getElementById("chisSaveInput").click();
            }, { danger: true }));
        }
        actions.append(chisButton("Remove", () => { chisRemoved.add(game); chisRender(); updateButtons(); }, { cart: false, danger: true }));
    }
    row.append(art, name, el("td", "sd-size", formatSize(game.size)), el("td", "chis-save", saveText), actions);
    return row;
}

function chisPendingRow(g) {
    const row = el("tr", "sd-row chis-new");
    const art = el("td", "chis-art");
    const canvas = chisCoverCanvas(g.cover);
    if (chisWillShowCovers()) {
        canvas.title = "Click to choose box art";
        canvas.classList.add("chis-cover-pick");
        canvas.addEventListener("click", () => {
            chisPickFor = { pending: g };
            document.getElementById("chisCoverInput").click();
        });
    }
    art.append(canvas);

    const name = el("td", "chis-name");
    const title = el("input", "sd-input chis-title");
    title.type = "text";
    title.maxLength = 48;
    title.value = g.title;
    title.addEventListener("change", () => { g.title = title.value.trim() || chisCleanTitle(g.name); title.value = g.title; });
    name.append(title);
    const sub = [`New · ${g.name}`];
    if (g.prep.note) sub.push(g.prep.note);
    name.append(el("small", "", sub.join(" · ")));

    const save = el("td", "chis-save");
    const battery = chisBattery();
    if (battery) {
        const pick = el("select", "select chis-save-pick");
        CHIS_SAVE_LABELS.forEach((label, i) => {
            const o = el("option", "", label);
            o.value = String(i);
            pick.append(o);
        });
        pick.value = String(g.prep.saveType);
        pick.addEventListener("change", () => {
            g.saveChosen = g.prep.saveType = Number(pick.value);
            if (!g.prep.saveType) g.save = null;
            chisRender();
        });
        save.append(pick);
    } else {
        save.textContent = battery === false ? (g.prep.saves ? "In the flash chip" : "None") : "—";
    }

    const actions = el("td", "sd-actions");
    if (battery && g.prep.saveType) {
        const b = chisButton(g.save ? "Save: " + g.saveName : "Add a Save…", () => {
            chisPickFor = { pending: g };
            document.getElementById("chisSaveInput").click();
        }, { cart: false });
        b.title = "Start this game with a save file of your own";
        actions.append(b);
    }
    actions.append(chisButton("Don't Add", () => {
        chisPending = chisPending.filter((x) => x !== g);
        chisRender();
        updateButtons();
    }, { cart: false }));
    row.append(art, name, el("td", "sd-size", formatSize(Math.ceil(g.prep.rom.length / 0x400000) * 0x400000)), save, actions);
    return row;
}

function chisFillMenuList() {
    const select = document.getElementById("chisMenu");
    const was = select.value;
    select.replaceChildren();
    const add = (value, label) => {
        const o = el("option", "", label);
        o.value = value;
        select.append(o);
    };
    const st = chisState;
    if (st && st.layout) add("keep", st.covers ? "Keep the cart's menu (it shows box art)" : "Keep the cart's menu");
    else add("keep", "Choose…");
    for (const m of CHIS_MENUS) add(m.file, m.label);
    add("file", chisCustomMenu ? `Menu ROM from a file: ${chisCustomMenu.name}` : "A menu ROM from a file…");
    select.value = Array.from(select.options).some((o) => o.value === was) ? was : "keep";
}

function chisRender() {
    const st = chisState;
    document.getElementById("chisBody").hidden = !st;
    document.getElementById("gbaFlashSingle").hidden = chisActive();
    document.getElementById("chisHint").hidden = !!st || !chisActive();
    if (!st) return;

    chisFillMenuList();
    const starting = chisStartingOver();
    document.getElementById("chisFreshRow").hidden = !st.layout;
    document.getElementById("chisNewLayout").hidden = !starting;
    document.getElementById("chisFragmentsRow").hidden = !st.cart.chm1;

    const rows = document.getElementById("chisRows");
    rows.replaceChildren();
    st.games.forEach((g, i) => rows.append(chisGameRow(g, i, starting && !!st.layout)));
    for (const g of chisPending) rows.append(chisPendingRow(g));
    const empty = document.getElementById("chisEmpty");
    empty.hidden = rows.children.length > 0;

    const plan = chisPlanned();
    const freed = (plan.starting ? st.games : Array.from(chisRemoved)).reduce((n, g) => n + g.size, 0);
    const wanted = chisPending.reduce((n, g) => n + Math.ceil(g.prep.rom.length / 0x400000) * 0x400000, 0);
    const free = st.free.freeBytes + freed - wanted;
    document.getElementById("chisSpace").textContent = free >= 0
        ? `${formatSize(free)} free after these changes`
        : `${formatSize(-free)} too much for this cart`;
    const summary = document.getElementById("chisSummary");
    summary.textContent = plan.problem || plan.text;
    summary.classList.toggle("bad", !!plan.problem && plan.changed);
}

function chisRenderCartInfo() {
    const st = chisState;
    const panel = document.getElementById("gbaFlashPanel");
    panel.hidden = false;
    panel.classList.remove("bad");
    panel.replaceChildren();
    const facts = [];
    if (st.layout) {
        facts.push(`${st.games.length} game${st.games.length === 1 ? "" : "s"}`);
        facts.push(`${formatSize(st.free.freeBytes)} free`);
        facts.push(st.layout.battery ? "saves on the save chip" : "saves in the flash chip");
        if (st.covers) facts.push("menu with box art");
        if (st.layout.fragments) facts.push("fragment management");
    } else if (st.single) {
        facts.push(`holds a single game${st.head && st.head.title ? ` (${st.head.title})` : ""}, no menu`);
    } else {
        facts.push(st.headBlank ? "blank" : "no menu found");
    }
    if (st.cart.chm1 && !(st.layout && st.layout.fragments)) facts.push("fragment-management cart");
    const text = el("div");
    text.append(el("b", "", st.cart.name), el("small", "", facts.join(" · ")));
    panel.append(svgIcon("i-chip", "ic"), text);

    const notes = [];
    if (st.freezes) {
        const g = st.games.find((x) => x.saveInChip);
        notes.push(`${g.title}'s newest save is still in the cart's save chip, and this page can't work with the cart ` +
            "without disturbing it. You can still dump that save. To do anything else, take the cartridge out, put it " +
            "back in, read it again and agree to file the save — or start any game from the cart's menu on a GBA, which files it too.");
    }
    if (st.single) {
        notes.push("Setting this cart up with a menu replaces the game that's on it. Dump it first with Dump ROM on the Back Up tab if you want to keep it.");
    }
    if (st.strays.length) {
        notes.push(`${st.strays.length} leftover game${st.strays.length === 1 ? "" : "s"} not in the menu's list ` +
            `(${st.strays.map((s) => (s.header && s.header.title) || "untitled").join(", ")}). Their space counts as free.`);
    }
    const missing = st.games.filter((g) => g.missing);
    if (missing.length) notes.push(`The list names ${missing.map((g) => g.title).join(", ")}, but nothing was found where it should be.`);
    document.getElementById("chisNotice").hidden = !notes.length;
    document.getElementById("chisNoticeText").textContent = notes.join(" ");
}

// ---------------------------------------------------------------- actions on the cart

/** Runs fn(cart) as a GBA operation, with Cancel wired to the cart. */
async function chisOp(label, fn) {
    await runGbaOp(label, async () => {
        if (!chisCart) chisCart = new ChisFlashCart(gbaClient, { log });
        gbaFlasher = chisCart;
        try {
            await fn(chisCart);
        } catch (e) {
            e.message += olderPayloadHint(e);
            if (e.code === "reinsert" || e.code === "stale") chisForget();
            throw e;
        } finally {
            gbaFlasher = null;
        }
    });
}

async function chisReadInner(cart) {
    setStatus("Reading the ChisFlash cart...", "busy");
    const st = await cart.read({
        confirmFile: (game) => confirmAction(`File ${game.title}'s save?`,
            `${game.title} was played last, and its newest save is still in the cart's save chip. ` +
            "The cart's menu copies it into the game's save slot the next time a game is started from it; this page can do the same now. " +
            "Without that, the page can't work with this cart.", "File Save"),
    });
    chisState = st;
    chisRemoved = new Set();
    chisCovers = [];
    if (st.filed) log(`Filed ${st.filed.title}'s save from the save chip into its slot.`, "success");
    if (st.covers && st.games.length && !st.freezes) {
        setStatus("Reading the box art...", "busy");
        chisCovers = await cart.readCovers();
    }
    chisReprepare();
    chisRenderCartInfo();
    chisRender();
    const what = st.layout ? `${st.games.length} game${st.games.length === 1 ? "" : "s"}, ${formatSize(st.free.freeBytes)} free`
        : st.single ? "a single game, no menu" : "no menu yet";
    log(`${st.cart.name}: ${what}.`, "success");
    setStatus("ChisFlash cart read", "ok");
    setProgress(100, `${st.cart.name}: ${what}`);
}

/**
 * Detect Flash Cart: a ChisFlash 1.0G is read and gets its game list in
 * place of the single-ROM controls; any other flash cart is shown as
 * before. With ChisFlash chosen under Cart type, anything else is an error.
 */
async function chisDetect() {
    const forced = document.getElementById("gbaFlashProfile").value === CHIS_PROFILE;
    await chisOp("Detecting the flash cart", async (cart) => {
        try {
            await chisReadInner(cart);
        } catch (e) {
            if (["not-chisflash", "unsupported", "no-flash"].includes(e.code)) chisForget();
            gbaFlashDetected = (!forced && e.detected) || null;
            if (gbaFlashDetected) {
                renderFlashResult("gbaFlashPanel", gbaFlashDetected);
                log(`Flash cart: ${gbaFlashDetected.profile.names[0]}, ${flashSizeText(gbaFlashDetected)} (${gbaFlashDetected.method}).`, "success");
                if (e.code === "unsupported") log(e.message, "error");
                setStatus("Flash cart found", "ok");
                setProgress(100, gbaFlashDetected.profile.names[0]);
                return;
            }
            if (["not-chisflash", "unsupported", "no-flash"].includes(e.code)) {
                renderFlashResult("gbaFlashPanel", { error: e.message });
            }
            throw e;
        }
    });
}

function chisFileName(game, ext) {
    const raw = game.code ? `${game.title} [${game.code}]` : game.title;
    return raw.replace(/[\\/:*?"<>|]/g, "_").replace(/[\x00-\x1F\x7F]/g, "_") + ext;
}

async function chisDumpGame(game) {
    await chisOp(`Dumping ${game.title}`, async (cart) => {
        const t0 = Date.now();
        const data = await cart.dumpGame(game, gbaProgress("Received", t0));
        log(`${game.title} dumped: ${formatSize(data.length)} in ${formatTime(Math.floor((Date.now() - t0) / 1000))}.`, "success");
        setStatus("Game dumped", "ok");
        setProgress(100, `${formatSize(data.length)} — it's in Files, ready to save.`);
        offerDownload(data, "GBA_ROM", chisFileName(game, ".gba"));
    });
}

async function chisDumpSave(game) {
    await chisOp(`Dumping ${game.title}'s save`, async (cart) => {
        const { data, kind } = await cart.dumpSave(game, gbaProgress("Received", Date.now()));
        const where = { chip: "the save chip", slot: "its save slot", rom: "the flash chip" }[kind];
        log(`${game.title}'s save read from ${where}: ${formatSize(data.length)}.`, "success");
        setStatus("Save dumped", "ok");
        setProgress(100, `${formatSize(data.length)} — it's in Files, ready to save.`);
        offerDownload(data, "GBA_SAVE", chisFileName(game, ".sav"));
    });
}

async function chisRestoreSave(game, file) {
    const data = new Uint8Array(await file.arrayBuffer());
    // How much save memory a game has on the cart is up to whoever put it
    // there, so files of another size are common: say what will happen.
    let sizeNote = "";
    if (chisState.layout.battery && data.length !== game.saveBytes) {
        const [has, room] = formatSizes(data.length, game.saveBytes);
        sizeNote = data.length > game.saveBytes
            ? ` The file is ${has}, but this game has ${room} of save memory on the cart, so only the first ${room} will be written. ` +
              "That's right for a save from a cart that gave the game more room than it uses."
            : ` The file is ${has} and this game has ${room} of save memory on the cart; the file goes at the start of it.`;
    }
    if (!await confirmAction(`Replace ${game.title}'s save?`,
        `${game.title}'s save on the cart will be replaced with ${file.name} (${formatSize(data.length)}).${sizeNote}`, "Restore Save")) {
        return;
    }
    await chisOp(`Restoring ${game.title}'s save`, async (cart) => {
        const res = await cart.restoreSave(game, data, gbaProgress("Written", Date.now()));
        log(`${game.title}'s save restored from ${file.name}` +
            (res.cut ? `: the first ${formatSize(res.bytes)} of it, which is all the save memory the game has here.` : "."), "success");
        setStatus("Save restored", "ok");
        setProgress(100, res.kind === "chip"
            ? "Written to the save chip. The page may ask you to take the cartridge out and put it back before its next job."
            : `${file.name} is now ${game.title}'s save.`);
    });
}

async function chisMenuRom() {
    const choice = chisMenuChoice();
    if (choice === "keep") return null;
    if (choice === "file") return chisCustomMenu.data;
    if (!chisMenuCache[choice]) {
        const r = await fetch(`chisflash/${choice}`);
        if (!r.ok) throw new Error(`Couldn't load the menu (${choice})`);
        chisMenuCache[choice] = new Uint8Array(await r.arrayBuffer());
    }
    return chisMenuCache[choice];
}

async function chisApply() {
    const st = chisState;
    const plan = chisPlanned();
    if (!plan.ready) return;
    const lines = [];
    if (plan.starting && st.layout) lines.push("Every game and save on the cart will be removed.");
    else if (plan.starting && st.single) lines.push("The game on the cart will be replaced.");
    if (plan.text) lines.push(plan.text.charAt(0).toUpperCase() + plan.text.slice(1) + ".");
    if (!plan.starting && chisRemoved.size && !st.layout.battery) lines.push("A removed game's save goes with it.");
    if (!await confirmAction("Write these changes to the cart?", lines.join(" "), "Write Changes")) return;

    let allowNoLogo = false;
    for (;;) {
        let noLogo = false;
        await chisOp("Writing the ChisFlash cart", async (cart) => {
            const menu = await chisMenuRom();
            const t0 = Date.now();
            setStatus("Writing the ChisFlash cart...", "busy");
            try {
                const res = await cart.apply({
                    keep: plan.kept, menu, fresh: plan.starting && !!st.layout, allowNoLogo,
                    battery: chisBattery() === true,
                    fragments: plan.starting && st.cart.chm1 && document.getElementById("chisFragments").checked,
                    add: chisPending.map((g) => ({
                        title: g.title, rom: g.prep.rom, saveType: g.prep.saveType, save: g.save,
                        cover: g.cover, code: g.code,
                    })),
                    onProgress: flashProgress(),
                });
                const took = formatTime(Math.floor((Date.now() - t0) / 1000));
                log(`ChisFlash cart written and checked in ${took}: ${res.games} game${res.games === 1 ? "" : "s"} on it now ` +
                    `(${res.written} sector${res.written === 1 ? "" : "s"} written, ${res.skipped} already right).`, "success");
                chisPending = [];
                document.getElementById("chisFresh").checked = false;
                document.getElementById("chisMenu").value = "keep";
                await chisReadInner(cart);
                setStatus("Cart written and checked", "ok");
                setProgress(100, `Done in ${took}. Turn the GBA off and on to start the cart's menu.`);
            } catch (e) {
                if (e.code === "no-logo") { noLogo = true; return; }
                if (e.code === "cancelled") {
                    log("The game list is written last, so the cart still shows what it did before. Write the changes again to finish — what's already written is skipped.", "error");
                }
                throw e;
            }
        });
        if (!noLogo) return;
        if (!await confirmAction("Install the menu without the logo?",
            "A GBA only starts a cartridge that carries Nintendo's logo. The menu file doesn't have it, and it's normally " +
            "copied from a game — but none of the games here has it either. Without it the cart only starts in emulators.",
            "Write Anyway")) {
            return;
        }
        allowNoLogo = true;
    }
}

async function chisBackup() {
    await chisOp("Backing up the whole cart", async (cart) => {
        const t0 = Date.now();
        const data = await cart.dumpCart(gbaProgress("Received", t0));
        log(`Whole-cart backup complete: ${formatSize(data.length)} in ${formatTime(Math.floor((Date.now() - t0) / 1000))}.`, "success");
        setStatus("Cart backed up", "ok");
        setProgress(100, `${formatSize(data.length)} — it's in Files, ready to save.`);
        const stamp = new Date().toISOString().slice(0, 10);
        offerDownload(data, "GBA_ROM", `ChisFlash 1.0G backup ${stamp}.gba`);
    });
}

async function chisWriteImage() {
    if (!chisImage) return;
    if (!await confirmAction("Replace everything on the cart?",
        `The menu, games and filed saves on the cart will be replaced with ${chisImage.name} (${formatSize(chisImage.data.length)}).`,
        "Write Image")) {
        return;
    }
    await chisOp("Writing the cart image", async (cart) => {
        const t0 = Date.now();
        try {
            const res = await cart.writeImage(chisImage.data, flashProgress());
            const took = formatTime(Math.floor((Date.now() - t0) / 1000));
            log(`Cart image written and checked: ${chisImage.name} in ${took} (${res.skipped} sectors already right).`, "success");
            await chisReadInner(cart);
            setStatus("Image written and checked", "ok");
            setProgress(100, `${chisImage.name} in ${took}. Turn the GBA off and on to start the cart's menu.`);
        } catch (e) {
            if (e.code === "cancelled") {
                log("The cart now holds part of the image. Write it again to finish — what's already written is skipped.", "error");
            }
            throw e;
        }
    });
}

// ---------------------------------------------------------------- wiring

document.addEventListener("DOMContentLoaded", () => {
    // Picking an ordinary cart type means the cart is to be written as a
    // single-ROM cart, whatever was detected.
    document.getElementById("gbaFlashProfile").addEventListener("change", (e) => {
        if (e.target.value && e.target.value !== CHIS_PROFILE) chisForget();
        chisRender();
        updateButtons();
    });
    document.getElementById("chisApplyBtn").addEventListener("click", chisApply);
    document.getElementById("chisBackupBtn").addEventListener("click", chisBackup);
    document.getElementById("chisImageBtn").addEventListener("click", chisWriteImage);
    document.getElementById("chisDiscardBtn").addEventListener("click", () => {
        chisPending = [];
        chisRemoved = new Set();
        document.getElementById("chisFresh").checked = false;
        document.getElementById("chisMenu").value = "keep";
        chisRender();
        updateButtons();
    });

    const addInput = document.getElementById("chisAddInput");
    document.getElementById("chisAddBtn").addEventListener("click", () => addInput.click());
    addInput.addEventListener("change", async () => {
        const files = Array.from(addInput.files);
        addInput.value = "";
        await chisAddFiles(files);
    });
    const drop = document.getElementById("chisDrop");
    drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("dragging"); });
    drop.addEventListener("dragleave", () => drop.classList.remove("dragging"));
    drop.addEventListener("drop", async (e) => {
        e.preventDefault();
        drop.classList.remove("dragging");
        if (drop.classList.contains("disabled")) return;
        await chisAddFiles(Array.from(e.dataTransfer.files));
    });

    const saveInput = document.getElementById("chisSaveInput");
    saveInput.addEventListener("change", async () => {
        const file = saveInput.files[0], pick = chisPickFor;
        saveInput.value = "";
        chisPickFor = null;
        if (!file || !pick) return;
        if (pick.game) return chisRestoreSave(pick.game, file);
        const data = new Uint8Array(await file.arrayBuffer());
        // The game gets enough save memory to hold the whole file.
        const sizes = ChisBuild.CHIS.SAVE_BYTES;
        const fits = sizes.findIndex((n) => n >= data.length);
        if (!data.length || fits < 0) {
            log(`${file.name} is ${formatSize(data.length)}, which isn't a GBA save this cart can hold. It was left out.`, "error");
            return;
        }
        if (fits > pick.pending.prep.saveType) {
            log(`${pick.pending.title} gets ${CHIS_SAVE_LABELS[fits]} of save memory to hold ${file.name}.`);
            pick.pending.saveChosen = pick.pending.prep.saveType = fits;
        }
        pick.pending.save = data;
        pick.pending.saveName = file.name.length > 18 ? file.name.slice(0, 16) + "…" : file.name;
        chisRender();
        updateButtons();
    });
    const coverInput = document.getElementById("chisCoverInput");
    coverInput.addEventListener("change", async () => {
        const file = coverInput.files[0], pick = chisPickFor;
        coverInput.value = "";
        chisPickFor = null;
        if (!file || !pick || !pick.pending) return;
        try {
            pick.pending.cover = await chisCoverFromFile(file);
        } catch (e) {
            log(`${file.name} couldn't be read as a picture.`, "error");
        }
        chisRender();
    });

    const menuInput = document.getElementById("chisMenuInput");
    document.getElementById("chisMenu").addEventListener("change", () => {
        if (chisMenuChoice() === "file") menuInput.click();
        chisRender();
        updateButtons();
    });
    menuInput.addEventListener("change", async () => {
        const file = menuInput.files[0];
        menuInput.value = "";
        if (!file) return;
        const data = new Uint8Array(await file.arrayBuffer());
        if (!ChisBuild.menuInfo(data).valid || data.length > 0xC0000) {
            log(`${file.name} isn't a menu ROM for this cart.`, "error");
            return;
        }
        chisCustomMenu = { name: file.name, data };
        chisRender();
        document.getElementById("chisMenu").value = "file";
        chisRender();
        updateButtons();
    });
    for (const id of ["chisSaves", "chisFresh", "chisFragments"]) {
        document.getElementById(id).addEventListener("change", () => {
            chisReprepare();
            chisRender();
            updateButtons();
        });
    }
    document.getElementById("chisImageFile").addEventListener("change", async (e) => {
        const file = e.target.files[0];
        chisImage = file ? { name: file.name, data: new Uint8Array(await file.arrayBuffer()) } : null;
        if (file) log(`Cart image loaded: ${file.name} (${formatSize(chisImage.data.length)})`);
        updateButtons();
    });
});
