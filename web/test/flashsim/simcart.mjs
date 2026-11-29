/**
 * Builds flashsim.c together with the dumper's real cart operations and runs
 * it as a simulated cartridge for the tests.
 */

import { strict as assert } from "node:assert";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "flashsim-"));
const simBin = join(workDir, "flashsim");
execFileSync("cc", ["-O2", "-Wall", "-DCARTOPS_SIM", `-I${here}`, "-o", simBin,
    join(here, "flashsim.c"),
    join(here, "..", "..", "..", "source", "gba_cart_dumper", "source", "cartops.c")], { stdio: "inherit" });

export function removeSim() {
    rmSync(workDir, { recursive: true, force: true });
}

/**
 * Runs one flashsim process. Offers runOps() and dumpRange() like the page's
 * GBA client, plus calls to look at and set up the chip behind its back.
 */
export class SimCart {
    constructor(args) {
        this.proc = spawn(simBin, args, { stdio: ["pipe", "pipe", "inherit"] });
        this.buf = Buffer.alloc(0);
        this.waiter = null;
        this.runs = 0;
        this.uploaded = 0;
        this.proc.stdout.on("data", (d) => {
            this.buf = Buffer.concat([this.buf, d]);
            if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
        });
    }
    async _read(n) {
        while (this.buf.length < n) await new Promise((r) => (this.waiter = r));
        const out = this.buf.subarray(0, n);
        this.buf = this.buf.subarray(n);
        return Buffer.from(out);
    }
    _send(op, ...ints) {
        const head = Buffer.alloc(1 + ints.length * 4);
        head[0] = op.charCodeAt(0);
        ints.forEach((v, i) => head.writeUInt32LE(v >>> 0, 1 + i * 4));
        this.proc.stdin.write(head);
    }
    async runOps(buf) {
        assert.equal(buf.length % 256, 0, "op buffer not section-aligned");
        assert.ok(buf.length <= 0x20000, "op buffer too large");
        this.runs++;
        this.uploaded += buf.length;
        this._send("R", buf.length);
        this.proc.stdin.write(Buffer.from(buf));
        const n = (await this._read(4)).readUInt32LE(0);
        const words = await this._read(n * 4);
        return new Uint32Array(words.buffer.slice(words.byteOffset, words.byteOffset + n * 4));
    }
    /** Like the dumper's range dump: what the GBA sees right now. */
    async dumpRange(start, length, onProgress) {
        assert.equal((start | length) % 256, 0, "range not section-aligned");
        assert.ok(length > 0 && start + length <= 0x2000000, "range outside the 32 MB the GBA sees");
        this._send("G", start, length);
        const data = new Uint8Array(await this._read(length));
        if (onProgress) onProgress(length, length);
        return data;
    }
    /** The chip's contents, whatever bank or window is selected. */
    async dump(off, len) {
        this._send("D", off, len);
        return this._read(len);
    }
    /** Put data straight into the chip. */
    load(off, data) {
        this._send("W", off, data.length);
        this.proc.stdin.write(Buffer.from(data.buffer, data.byteOffset, data.length));
    }
    async sram() {
        this._send("P");
        return this._read(0x20000);
    }
    loadSram(off, data) {
        this._send("Q", off, data.length);
        this.proc.stdin.write(Buffer.from(data.buffer, data.byteOffset, data.length));
    }
    /** Take the cart out and put it back: its registers reset. */
    reinsert() {
        this._send("X");
    }
    async stats() {
        this._send("S");
        const n = (await this._read(4)).readUInt32LE(0);
        const b = await this._read(n * 4);
        const v = (i) => b.readUInt32LE(i * 4);
        return { prog: v(0), buf: v(1), erase: v(2), chip: v(3), errors: v(4), overprog: v(5) };
    }
    close() { this.proc.stdin.end(); }
}
