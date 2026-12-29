/**
 * Client-side look at a function image archive before it is uploaded.
 *
 * The converter reads only the OCI layout's root `index.json` and needs exactly one manifest whose
 * `org.opencontainers.image.ref.name` annotation is exactly `latest`; it never reads a docker-save `manifest.json`.
 * This reads just enough of the tar, in memory and with no dependency, to say the same before any request is sent.
 * A readable tar with no root `index.json` is reported as such. Gzip, an empty file, a corrupt tar, a tar truncated
 * before its index, and an `index.json` that is not the expected JSON are "not judged": the gateway decides.
 */

const BLOCK = 512;
/** A root JSON file larger than this is not read (not judged). */
const MAX_JSON_BYTES = 16 * 1024 * 1024;
/** A long-name or pax record larger than this is ignored. */
const MAX_META_BYTES = 1024 * 1024;
const REF_NAME = "org.opencontainers.image.ref.name";

export type ImageTarVerdict =
  | { judged: false }
  | { judged: true; kind: "no-index" }
  | { judged: true; kind: "index"; latest: number };

const NOT_JUDGED: ImageTarVerdict = { judged: false };

function cString(b: Uint8Array, start: number, len: number): string {
  let end = start;
  const max = start + len;
  while (end < max && b[end] !== 0) end++;
  return new TextDecoder().decode(b.subarray(start, end));
}

/** Octal field; undefined when it is not plain octal (GNU base-256 and junk are treated as corrupt). */
function octal(b: Uint8Array, start: number, len: number): number | undefined {
  const s = cString(b, start, len).trim();
  if (s.length === 0) return 0;
  if (!/^[0-7]+$/.test(s)) return undefined;
  const n = parseInt(s, 8);
  return Number.isSafeInteger(n) ? n : undefined;
}

function checksumOk(b: Uint8Array, off: number): boolean {
  const stored = octal(b, off + 148, 8);
  if (stored === undefined) return false;
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : b[off + i]!;
  return sum === stored;
}

function isZeroBlock(b: Uint8Array, off: number): boolean {
  for (let i = 0; i < BLOCK; i++) if (b[off + i] !== 0) return false;
  return true;
}

/** The `path` record of a pax extended header, or undefined. */
function paxPath(data: Uint8Array): string | undefined {
  let pos = 0;
  let found: string | undefined;
  while (pos < data.length) {
    let sp = pos;
    while (sp < data.length && data[sp] !== 0x20) sp++;
    const len = Number(new TextDecoder().decode(data.subarray(pos, sp)));
    if (!Number.isInteger(len) || len <= sp - pos + 1 || pos + len > data.length) return found;
    const rec = new TextDecoder().decode(data.subarray(sp + 1, pos + len - 1));
    const eq = rec.indexOf("=");
    if (eq > 0 && rec.slice(0, eq) === "path") found = rec.slice(eq + 1);
    pos += len;
  }
  return found;
}

function normalise(name: string): string {
  let n = name;
  while (n.startsWith("./")) n = n.slice(2);
  return n;
}

function parseJson(data: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(data));
  } catch {
    return undefined;
  }
}

function ociLatest(doc: unknown): number | undefined {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return undefined;
  const manifests = (doc as { manifests?: unknown }).manifests;
  if (!Array.isArray(manifests)) return undefined;
  let n = 0;
  for (const m of manifests) {
    const ann = typeof m === "object" && m !== null ? (m as { annotations?: unknown }).annotations : undefined;
    const ref = typeof ann === "object" && ann !== null ? (ann as Record<string, unknown>)[REF_NAME] : undefined;
    if (ref === "latest") n++;
  }
  return n;
}

/**
 * Count the manifests of an image archive's root `index.json` whose ref name is exactly `latest`. Never throws.
 */
export function inspectImageTar(bytes: Uint8Array): ImageTarVerdict {
  try {
    return inspect(bytes);
  } catch {
    return NOT_JUDGED;
  }
}

function inspect(bytes: Uint8Array): ImageTarVerdict {
  let off = 0;
  let longName: string | undefined;
  let first = true;
  let clean = false; // the scan reached the end of the archive without a corrupt or truncated entry
  while (off + BLOCK <= bytes.length) {
    if (isZeroBlock(bytes, off)) {
      clean = !first;
      break;
    }
    if (!checksumOk(bytes, off)) {
      if (first) return NOT_JUDGED;
      break;
    }
    first = false;
    const size = octal(bytes, off + 124, 12);
    if (size === undefined) break;
    const type = String.fromCharCode(bytes[off + 156] ?? 0);
    const dataStart = off + BLOCK;
    if (dataStart + size > bytes.length) break; // truncated
    const next = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    const data = bytes.subarray(dataStart, dataStart + size);

    if (type === "x") {
      if (size <= MAX_META_BYTES) longName = paxPath(data) ?? longName;
    } else if (type === "L") {
      if (size <= MAX_META_BYTES) longName = cString(data, 0, data.length);
    } else if (type === "g") {
      // global pax header: applies to nothing we look at
    } else {
      let name = longName;
      longName = undefined;
      if (name === undefined) {
        name = cString(bytes, off, 100);
        const prefix = cString(bytes, off + 345, 155);
        if (prefix.length > 0 && cString(bytes, off + 257, 5) === "ustar") name = `${prefix}/${name}`;
      }
      if ((type === "0" || type === "\0" || type === "7") && normalise(name) === "index.json") {
        if (size > MAX_JSON_BYTES) return NOT_JUDGED;
        const c = ociLatest(parseJson(data));
        return c === undefined ? NOT_JUDGED : { judged: true, kind: "index", latest: c };
      }
    }
    off = next;
    if (off === bytes.length) clean = true;
  }
  return clean ? { judged: true, kind: "no-index" } : NOT_JUDGED;
}
