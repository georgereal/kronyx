import * as zlib from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { label } from "./label.js";

export class Archive extends EventEmitter {
  async pack(text) {
    const packed = await promisify(zlib.gzip)(Buffer.from(text));
    const dir = await mkdtemp(path.join(os.tmpdir(), "arc-"));
    const file = path.resolve(dir, `${label("a b")}.gz`);
    await writeFile(file, packed);
    this.emit("packed", file);
    return { id: randomUUID(), sum: createHash("sha256").update(text).digest("hex"), file, back: zlib.gunzipSync(packed).toString() };
  }
}
