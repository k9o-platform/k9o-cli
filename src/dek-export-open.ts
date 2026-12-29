/**
 * The opener for a secure DEK export archive, on the tenant's machine.
 *
 * A port of Kibo's export-archive opener (`kibo-export-seal`). The check order is the same as Kibo's, and the refusal
 * reasons are its set in snake_case, plus `invalid_key` for a key file that is not a key of the manifest's suite.
 * One difference in order, stricter than the reference: every blob's binding is built before the first blob is
 * decrypted, so a bad `dek_kind` or binding component anywhere refuses the archive before any decryption.
 *
 * Primitives come from `node:crypto` only (Bun implements them; the tests open kibo's known-answer archives):
 *   - HPKE, RFC 9180 mode_base, DHKEM(X25519, HKDF-SHA256) or DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-256-GCM;
 *     single-shot open, `info` = the per-DEK binding, empty aad, sequence 0.
 *   - RSA-OAEP with SHA-256 and MGF1-SHA-256, label = the binding's bytes; modulus at least 3072 bits.
 *
 * Nothing here prints, logs or writes. The caller owns the opened DEK buffers and wipes them.
 */

import {
  createDecipheriv,
  createECDH,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  constants as cryptoConstants,
  diffieHellman,
  privateDecrypt,
  type KeyObject,
} from "node:crypto";

export const INFO_VERSION = "k9o-dek-export/v2";
/** v1 does not count protected values or message-bus seeds; v2 requires both counts. One name never means two layouts. */
export const MANIFEST_V1 = "k9o-dek-export-manifest/v1";
export const MANIFEST_V2 = "k9o-dek-export-manifest/v2";
/** Where the protected values that a key file leaves out are. Shown beside every count of them. */
export const PROTECTED_VALUES_ARE =
  "The project export covers protected values. It may hold them in plain form, so protect that file. On our cloud, this isn't available yet for a project that uses its own key (BYOK or HYOK).";
export const MIN_RSA_BITS = 3072;

export type Suite = "hpke-x25519" | "hpke-p256" | "rsa-oaep-3072";
const SUITES: readonly Suite[] = ["hpke-x25519", "hpke-p256", "rsa-oaep-3072"];

export const DEK_KINDS = ["subject_field", "blind_index", "backup", "vault_secret", "app_crypto"] as const;
export type DekKind = (typeof DEK_KINDS)[number];

/** RFC 8410 X25519 SPKI prefix; the 32-byte point follows. */
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
/** RFC 5480 P-256 SPKI prefix; the 65-byte uncompressed point follows. */
const P256_SPKI_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");
/** PKCS#8 wrapper for a raw X25519 scalar (RFC 8410). */
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
/** The order of the P-256 group. */
const P256_N = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");

// ---- Refusals -------------------------------------------------------------------------------------------------------

/** `ArchiveError` of the reference, in snake_case, plus `invalid_key`. */
export type RefusalReason =
  | "malformed"
  | "manifest_digest_mismatch"
  | "unsupported_format"
  | "wrong_recipient_key"
  | "missing_blob"
  | "extra_blob"
  | "entry_mismatch"
  | "digest_mismatch"
  | "open_failed"
  | "invalid_key";

export class ArchiveRefusal extends Error {
  readonly reason: RefusalReason;
  /** The blob's index (0-based, after the manifest line), for the blob reasons. */
  readonly blobIndex: number | null;
  /** For `malformed` and `invalid_key`: which rule. Never key material or plaintext. */
  readonly detail: string | null;
  constructor(reason: RefusalReason, blobIndex: number | null = null, detail: string | null = null) {
    super(`${reason}${blobIndex !== null ? ` (blob ${blobIndex})` : ""}${detail !== null ? `: ${detail}` : ""}`);
    this.name = "ArchiveRefusal";
    this.reason = reason;
    this.blobIndex = blobIndex;
    this.detail = detail;
  }
}

const malformed = (detail: string): ArchiveRefusal => new ArchiveRefusal("malformed", null, detail);
const invalidKey = (detail: string): ArchiveRefusal => new ArchiveRefusal("invalid_key", null, detail);

// ---- Small helpers --------------------------------------------------------------------------------------------------

function sha256Hex(...parts: Uint8Array[]): string {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest("hex");
}

/** Lowercase hex SHA-256 of the DER SubjectPublicKeyInfo. */
export function spkiFingerprint(spkiDer: Uint8Array): string {
  return sha256Hex(spkiDer);
}

/** Lowercase hex SHA-256 of `enc ‖ sealed_blob` (`enc` empty for RSA-OAEP). */
export function sealedBlobDigest(enc: Uint8Array | null, sealedBlob: Uint8Array): string {
  return sha256Hex(enc ?? new Uint8Array(0), sealedBlob);
}

export function wipe(b: Uint8Array | null | undefined): void {
  if (b) b.fill(0);
}

const B64_CANONICAL = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Standard base64 with canonical padding and no stray trailing bits, as the reference's `STANDARD` engine decodes
 * (base64 0.22 `GeneralPurposeConfig::new()`): anything else is `null`.
 */
export function strictBase64(s: string): Buffer | null {
  if (!B64_CANONICAL.test(s)) return null;
  const b = Buffer.from(s, "base64");
  if (b.toString("base64") !== s) {
    b.fill(0);
    return null;
  }
  return b;
}

// ---- The per-DEK binding --------------------------------------------------------------------------------------------

export class InfoError extends Error {
  readonly component: string;
  readonly rule: "empty" | "delimiter";
  constructor(component: string, rule: "empty" | "delimiter") {
    super(`info component ${component} is ${rule === "empty" ? "empty" : "holding the | delimiter"}`);
    this.component = component;
    this.rule = rule;
  }
}

/** `k9o-dek-export/v2|export_id|fingerprint|dek_kind|region|dek_id`; every component non-empty and `|`-free. */
export function buildInfoV2(exportId: string, fingerprint: string, kind: DekKind, region: string, dekId: string): string {
  const parts: [string, string][] = [
    ["export_id", exportId],
    ["fingerprint", fingerprint],
    ["dek_kind", kind],
    ["region", region],
    ["dek_id", dekId],
  ];
  for (const [name, value] of parts) {
    if (value.length === 0) throw new InfoError(name, "empty");
    if (value.includes("|")) throw new InfoError(name, "delimiter");
  }
  return `${INFO_VERSION}|${exportId}|${fingerprint}|${kind}|${region}|${dekId}`;
}

function dekKindFromWire(s: string): DekKind | null {
  return (DEK_KINDS as readonly string[]).includes(s) ? (s as DekKind) : null;
}

// ---- Canonical JSON (RFC 8785 as the reference writes it) ------------------------------------------------------------

/**
 * The reference's `jcs_push_escaped`: `"` and `\` escaped, `\b \t \n \f \r` in their two-character forms, other C0
 * controls as `\u00xx` (lowercase hex), every other character verbatim.
 */
export function jcsString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (c === 0x08) out += "\\b";
    else if (c === 0x09) out += "\\t";
    else if (c === 0x0a) out += "\\n";
    else if (c === 0x0c) out += "\\f";
    else if (c === 0x0d) out += "\\r";
    else if (c < 0x20) out += "\\u00" + c.toString(16).padStart(2, "0");
    else out += ch;
  }
  return out + '"';
}

const jStrOrNull = (v: string | null): string => (v === null ? "null" : jcsString(v));

export interface ManifestEntry {
  dek_id: string;
  dek_kind: string;
  enc: string | null;
  region: string;
  sealed_blob_digest: string;
  suite: string;
}

export interface Manifest {
  dek_count: number;
  dek_gone: number;
  dek_scope: string[];
  deks: ManifestEntry[];
  destination_key_fingerprint: string;
  destination_key_type: string;
  /** v2 only. In a v1 manifest the number is not known; it is never 0. */
  excluded_bus_seeds?: number;
  excluded_for_erasure: number;
  /** v2 only, as above. */
  excluded_protected_values?: number;
  excluded_telemetry_day_keys: number;
  export_id: string;
  format: string;
  info_version: string;
  project_id: string;
}

export interface ArchiveEntry {
  dek_id: string;
  dek_kind: string;
  enc: string | null;
  region: string;
  sealed_blob: string;
  suite: string;
}

function entryJson(e: ManifestEntry): string {
  return (
    `{"dek_id":${jcsString(e.dek_id)},"dek_kind":${jcsString(e.dek_kind)},"enc":${jStrOrNull(e.enc)},` +
    `"region":${jcsString(e.region)},"sealed_blob_digest":${jcsString(e.sealed_blob_digest)},"suite":${jcsString(e.suite)}}`
  );
}

/** The manifest's canonical line, without its newline. A v2 manifest has its two counts, in alphabetical order; a v1 has none. */
export function manifestCanonical(m: Manifest): string {
  const v2 = m.format === MANIFEST_V2;
  return (
    `{"dek_count":${m.dek_count},"dek_gone":${m.dek_gone},` +
    `"dek_scope":[${m.dek_scope.map(jcsString).join(",")}],` +
    `"deks":[${m.deks.map(entryJson).join(",")}],` +
    `"destination_key_fingerprint":${jcsString(m.destination_key_fingerprint)},` +
    `"destination_key_type":${jcsString(m.destination_key_type)},` +
    (v2 ? `"excluded_bus_seeds":${m.excluded_bus_seeds},` : "") +
    `"excluded_for_erasure":${m.excluded_for_erasure},` +
    (v2 ? `"excluded_protected_values":${m.excluded_protected_values},` : "") +
    `"excluded_telemetry_day_keys":${m.excluded_telemetry_day_keys},` +
    `"export_id":${jcsString(m.export_id)},"format":${jcsString(m.format)},` +
    `"info_version":${jcsString(m.info_version)},"project_id":${jcsString(m.project_id)}}`
  );
}

/** A blob line's canonical form, without its newline. */
export function archiveEntryCanonical(e: ArchiveEntry): string {
  return (
    `{"dek_id":${jcsString(e.dek_id)},"dek_kind":${jcsString(e.dek_kind)},"enc":${jStrOrNull(e.enc)},` +
    `"region":${jcsString(e.region)},"sealed_blob":${jcsString(e.sealed_blob)},"suite":${jcsString(e.suite)}}`
  );
}

// ---- Strict parsing (serde `deny_unknown_fields`, exact types) -------------------------------------------------------

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const ENC = new TextEncoder();

function parseJsonLine(line: Uint8Array): unknown {
  return JSON.parse(UTF8.decode(line));
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function exactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const have = Object.keys(o);
  return have.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
}

/** A JSON number that is a whole number in [0, 2^53 - 1]. (The reference takes any u64; see the report.) */
function isCount(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

const isStr = (v: unknown): v is string => typeof v === "string";
const isStrOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";

const MANIFEST_KEYS = [
  "dek_count", "dek_gone", "dek_scope", "deks", "destination_key_fingerprint", "destination_key_type",
  "excluded_for_erasure", "excluded_telemetry_day_keys", "export_id", "format", "info_version", "project_id",
] as const;
/** The fields of each manifest format. The format is read first; a manifest must then have exactly its fields. */
const MANIFEST_FIELDS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  [MANIFEST_V1, MANIFEST_KEYS],
  [MANIFEST_V2, [...MANIFEST_KEYS, "excluded_bus_seeds", "excluded_protected_values"]],
]);
const ENTRY_KEYS = ["dek_id", "dek_kind", "enc", "region", "sealed_blob_digest", "suite"] as const;
const LINE_KEYS = ["dek_id", "dek_kind", "enc", "region", "sealed_blob", "suite"] as const;

function asManifest(v: unknown): Manifest | null {
  if (!isObj(v) || !isStr(v["format"])) return null;
  const fields = MANIFEST_FIELDS.get(v["format"]);
  if (fields === undefined) throw new ArchiveRefusal("unsupported_format");
  if (!exactKeys(v, fields)) return null;
  if (v["format"] === MANIFEST_V2 && (!isCount(v["excluded_bus_seeds"]) || !isCount(v["excluded_protected_values"]))) return null;
  if (!isCount(v["dek_count"]) || !isCount(v["dek_gone"]) || !isCount(v["excluded_for_erasure"]) || !isCount(v["excluded_telemetry_day_keys"])) return null;
  if (!Array.isArray(v["dek_scope"]) || !v["dek_scope"].every(isStr)) return null;
  for (const k of ["destination_key_fingerprint", "destination_key_type", "export_id", "format", "info_version", "project_id"]) {
    if (!isStr(v[k])) return null;
  }
  if (!Array.isArray(v["deks"])) return null;
  for (const e of v["deks"]) {
    if (!isObj(e) || !exactKeys(e, ENTRY_KEYS)) return null;
    if (!isStr(e["dek_id"]) || !isStr(e["dek_kind"]) || !isStrOrNull(e["enc"]) || !isStr(e["region"]) || !isStr(e["sealed_blob_digest"]) || !isStr(e["suite"])) return null;
  }
  return v as unknown as Manifest;
}

function asArchiveEntry(v: unknown): ArchiveEntry | null {
  if (!isObj(v) || !exactKeys(v, LINE_KEYS)) return null;
  if (!isStr(v["dek_id"]) || !isStr(v["dek_kind"]) || !isStrOrNull(v["enc"]) || !isStr(v["region"]) || !isStr(v["sealed_blob"]) || !isStr(v["suite"])) return null;
  return v as unknown as ArchiveEntry;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.from(a.buffer, a.byteOffset, a.length).equals(Buffer.from(b.buffer, b.byteOffset, b.length));
}

// ---- The recipient key ----------------------------------------------------------------------------------------------

/**
 * The key file as given, before the manifest says which suite it must fit: a PKCS#8 key (PEM `PRIVATE KEY` or DER),
 * or a raw 32-byte scalar (hex or base64) for the two HPKE suites.
 */
export type KeyInput = { kind: "pkcs8"; der: Buffer } | { kind: "raw"; scalar: Buffer };

/**
 * Read a key file's bytes. Refuses (as `invalid_key`) anything that is not one of the accepted forms; the bytes are
 * not interpreted further until the suite is known. The input buffer is not modified.
 */
export function parseKeyInput(bytes: Uint8Array): KeyInput {
  const buf = Buffer.from(bytes);
  try {
    // The text forms first: a hex or base64 scalar can start with "0" (byte 0x30, the same as a DER SEQUENCE tag).
    let text: string | null;
    try {
      text = UTF8.decode(buf).trim();
    } catch {
      text = null;
    }
    if (text !== null) {
      if (text.startsWith("-----BEGIN ")) {
        const m = /^-----BEGIN PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\r\n]+?)\r?\n?-----END PRIVATE KEY-----$/.exec(text);
        if (m === null) throw invalidKey("a PEM key must be an unencrypted PKCS#8 \"PRIVATE KEY\" block");
        const der = strictBase64(m[1]!.replace(/\r?\n/g, ""));
        if (der === null) throw invalidKey("the PEM body is not base64");
        return { kind: "pkcs8", der };
      }
      if (/^[0-9a-fA-F]{64}$/.test(text)) return { kind: "raw", scalar: Buffer.from(text, "hex") };
      const b = strictBase64(text);
      if (b !== null && b.length === 32) return { kind: "raw", scalar: b };
      wipe(b);
    }
    // Otherwise only DER: a PKCS#8 PrivateKeyInfo is a SEQUENCE (0x30) and holds bytes no text form above matches.
    if (buf.length > 0 && buf[0] === 0x30) return { kind: "pkcs8", der: Buffer.from(buf) };
    throw invalidKey("the key file is not a PKCS#8 key (PEM or DER) or a raw 32-byte scalar (hex or base64)");
  } finally {
    buf.fill(0);
  }
}

/** A recipient key fitted to its suite. */
export type RecipientKey =
  | { suite: "hpke-x25519"; scalar: Buffer; privateKey: KeyObject; spki: Buffer }
  | { suite: "hpke-p256"; scalar: Buffer; spki: Buffer }
  | { suite: "rsa-oaep-3072"; privateKey: KeyObject; spki: Buffer };

function pkcs8Object(der: Buffer): KeyObject {
  try {
    return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  } catch {
    throw invalidKey("not a PKCS#8 private key");
  }
}

function suiteOfKeyObject(k: KeyObject): Suite | null {
  if (k.asymmetricKeyType === "x25519") return "hpke-x25519";
  if (k.asymmetricKeyType === "ec" && k.asymmetricKeyDetails?.namedCurve === "prime256v1") return "hpke-p256";
  if (k.asymmetricKeyType === "rsa") return "rsa-oaep-3072";
  return null;
}

function jwkD(k: KeyObject): Buffer {
  const d = (k.export({ format: "jwk" }) as { d?: string }).d;
  if (typeof d !== "string") throw invalidKey("the key has no private scalar");
  return Buffer.from(d, "base64url");
}

function x25519FromScalar(scalar: Buffer): RecipientKey {
  const p8 = Buffer.concat([X25519_PKCS8_PREFIX, scalar]);
  try {
    const privateKey = createPrivateKey({ key: p8, format: "der", type: "pkcs8" });
    const x = (createPublicKey(privateKey).export({ format: "jwk" }) as { x?: string }).x;
    const point = typeof x === "string" ? Buffer.from(x, "base64url") : Buffer.alloc(0);
    if (point.length !== 32) throw invalidKey("not a valid hpke-x25519 private key");
    return { suite: "hpke-x25519", scalar, privateKey, spki: Buffer.concat([X25519_SPKI_PREFIX, point]) };
  } catch (e) {
    if (e instanceof ArchiveRefusal) throw e;
    throw invalidKey("not a valid hpke-x25519 private key");
  } finally {
    p8.fill(0);
  }
}

function p256FromScalar(scalar: Buffer): RecipientKey {
  // As the reference's `SecretKey::from_bytes`: 32 bytes, in [1, n).
  const v = BigInt("0x" + scalar.toString("hex"));
  if (scalar.length !== 32 || v === 0n || v >= P256_N) throw invalidKey("not a valid hpke-p256 private key");
  const ecdh = createECDH("prime256v1");
  try {
    ecdh.setPrivateKey(scalar);
  } catch {
    throw invalidKey("not a valid hpke-p256 private key");
  }
  const point = ecdh.getPublicKey(null, "uncompressed");
  if (point.length !== 65 || point[0] !== 0x04) throw invalidKey("not a valid hpke-p256 private key");
  return { suite: "hpke-p256", scalar, spki: Buffer.concat([P256_SPKI_PREFIX, point]) };
}

/**
 * Fit the key input to `destinationKeyType`. A key of another suite is `wrong_recipient_key` (it cannot be the
 * destination key); input that is no key of the suite is `invalid_key`.
 */
export function fitRecipientKey(input: KeyInput, destinationKeyType: string): RecipientKey {
  const suite = SUITES.find((s) => s === destinationKeyType);
  if (suite === undefined) throw new ArchiveRefusal("wrong_recipient_key");
  if (input.kind === "raw") {
    if (input.scalar.length !== 32) throw invalidKey("a raw scalar is 32 bytes");
    if (suite === "rsa-oaep-3072") throw invalidKey("an rsa-oaep-3072 key must be PKCS#8 (PEM or DER)");
    const scalar = Buffer.from(input.scalar);
    return suite === "hpke-x25519" ? x25519FromScalar(scalar) : p256FromScalar(scalar);
  }
  const k = pkcs8Object(input.der);
  const keySuite = suiteOfKeyObject(k);
  if (keySuite === null) throw invalidKey("the PKCS#8 key is not X25519, P-256 or RSA");
  if (keySuite !== suite) throw new ArchiveRefusal("wrong_recipient_key");
  if (suite === "hpke-x25519") return x25519FromScalar(jwkD(k));
  if (suite === "hpke-p256") {
    const d = jwkD(k);
    if (d.length !== 32) {
      d.fill(0);
      throw invalidKey("not a valid hpke-p256 private key");
    }
    return p256FromScalar(d);
  }
  const bits = k.asymmetricKeyDetails?.modulusLength ?? 0;
  if (bits < MIN_RSA_BITS) throw invalidKey(`the RSA modulus is under ${MIN_RSA_BITS} bits`);
  const spki = createPublicKey(k).export({ type: "spki", format: "der" }) as Buffer;
  return { suite: "rsa-oaep-3072", privateKey: k, spki };
}

export function wipeRecipientKey(k: RecipientKey): void {
  if (k.suite !== "rsa-oaep-3072") k.scalar.fill(0);
}

// ---- HPKE (RFC 9180), base mode, single-shot open ---------------------------------------------------------------------

const HPKE_V1 = Buffer.from("HPKE-v1");
const KDF_ID_HKDF_SHA256 = 0x0001;
const AEAD_ID_AES_256_GCM = 0x0002;
const KEM_ID: Record<"hpke-x25519" | "hpke-p256", number> = { "hpke-x25519": 0x0020, "hpke-p256": 0x0010 };
const NSECRET = 32;
const NK = 32;
const NN = 12;
const NT = 16;

function i2osp2(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}

function hkdfExtract(salt: Buffer, ikm: Buffer): Buffer {
  return createHmac("sha256", salt).update(ikm).digest();
}

function hkdfExpand(prk: Buffer, info: Buffer, length: number): Buffer {
  const out = Buffer.alloc(length);
  let t = Buffer.alloc(0);
  let filled = 0;
  for (let i = 1; filled < length; i++) {
    const next = createHmac("sha256", prk).update(Buffer.concat([t, info, Buffer.from([i])])).digest();
    t.fill(0);
    t = next;
    t.copy(out, filled, 0, Math.min(t.length, length - filled));
    filled += t.length;
  }
  t.fill(0);
  return out;
}

function labeledExtract(suiteId: Buffer, salt: Buffer, label: string, ikm: Buffer): Buffer {
  const labeled = Buffer.concat([HPKE_V1, suiteId, Buffer.from(label), ikm]);
  try {
    return hkdfExtract(salt, labeled);
  } finally {
    labeled.fill(0);
  }
}

function labeledExpand(suiteId: Buffer, prk: Buffer, label: string, info: Buffer, length: number): Buffer {
  return hkdfExpand(prk, Buffer.concat([i2osp2(length), HPKE_V1, suiteId, Buffer.from(label), info]), length);
}

/**
 * The encoding the reference's KEM accepts for `enc` (rust-hpke `PublicKey::from_bytes`): X25519, exactly 32 bytes;
 * P-256, exactly 65 bytes, uncompressed (0x04). Checked here, not left to the runtime: Bun and Node both accept a
 * compressed P-256 point, and Node (OpenSSL) also accepts the hybrid form 0x06/0x07, which Bun refuses.
 */
export function encShapeOk(suite: "hpke-x25519" | "hpke-p256", enc: Uint8Array): boolean {
  if (suite === "hpke-x25519") return enc.length === 32;
  return enc.length === 65 && enc[0] === 0x04;
}

/** DHKEM Decap: the shared secret, or null when `enc` is not a valid point or the DH output is all zero. */
export function hpkeDecap(key: Extract<RecipientKey, { suite: "hpke-x25519" | "hpke-p256" }>, enc: Buffer): Buffer | null {
  const kemSuiteId = Buffer.concat([Buffer.from("KEM"), i2osp2(KEM_ID[key.suite])]);
  let dh: Buffer;
  let pkRm: Buffer;
  try {
    if (key.suite === "hpke-x25519") {
      if (!encShapeOk(key.suite, enc)) return null;
      const pkE = createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, enc]), format: "der", type: "spki" });
      dh = diffieHellman({ privateKey: key.privateKey, publicKey: pkE });
      pkRm = key.spki.subarray(X25519_SPKI_PREFIX.length);
    } else {
      if (!encShapeOk(key.suite, enc)) return null;
      const ecdh = createECDH("prime256v1");
      ecdh.setPrivateKey(key.scalar);
      dh = ecdh.computeSecret(enc);
      pkRm = key.spki.subarray(P256_SPKI_PREFIX.length);
    }
  } catch {
    return null;
  }
  // RFC 9180 §7.1.4: an all-zero DH output aborts (the runtime refuses it as well; this is checked regardless).
  if (dh.length !== 32 || dh.every((b) => b === 0)) {
    dh.fill(0);
    return null;
  }
  const kemContext = Buffer.concat([enc, pkRm]);
  const eaePrk = labeledExtract(kemSuiteId, Buffer.alloc(0), "eae_prk", dh);
  dh.fill(0);
  const shared = labeledExpand(kemSuiteId, eaePrk, "shared_secret", kemContext, NSECRET);
  eaePrk.fill(0);
  return shared;
}

/** An HPKE AEAD: its id, key length Nk and cipher. Production uses AES-256-GCM only; AES-128-GCM is here so the
 *  key schedule can be checked against the RFC 9180 Appendix A vectors with Nk as a parameter. */
export interface HpkeAead {
  id: number;
  nk: number;
  cipher: "aes-128-gcm" | "aes-256-gcm";
}
export const HPKE_AES_256_GCM: HpkeAead = { id: AEAD_ID_AES_256_GCM, nk: NK, cipher: "aes-256-gcm" };
export const HPKE_AES_128_GCM: HpkeAead = { id: 0x0001, nk: 16, cipher: "aes-128-gcm" };

export interface HpkeKeySchedule {
  keyScheduleContext: Buffer;
  secret: Buffer;
  key: Buffer;
  baseNonce: Buffer;
}

/** RFC 9180 §5.1 KeySchedule for mode_base (psk and psk_id empty). The caller wipes the result. */
export function hpkeKeySchedule(suite: "hpke-x25519" | "hpke-p256", aead: HpkeAead, sharedSecret: Buffer, info: Buffer): HpkeKeySchedule {
  const suiteId = Buffer.concat([Buffer.from("HPKE"), i2osp2(KEM_ID[suite]), i2osp2(KDF_ID_HKDF_SHA256), i2osp2(aead.id)]);
  const empty = Buffer.alloc(0);
  const pskIdHash = labeledExtract(suiteId, empty, "psk_id_hash", empty);
  const infoHash = labeledExtract(suiteId, empty, "info_hash", info);
  const keyScheduleContext = Buffer.concat([Buffer.from([0x00]), pskIdHash, infoHash]); // mode_base
  const secret = labeledExtract(suiteId, sharedSecret, "secret", empty);
  const key = labeledExpand(suiteId, secret, "key", keyScheduleContext, aead.nk);
  const baseNonce = labeledExpand(suiteId, secret, "base_nonce", keyScheduleContext, NN);
  return { keyScheduleContext, secret, key, baseNonce };
}

/** RFC 9180 §5.2 ComputeNonce: base_nonce XOR I2OSP(seq, Nn). The opener only ever uses sequence 0. */
export function hpkeNonce(baseNonce: Buffer, seq: number): Buffer {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("bad sequence number");
  const out = Buffer.from(baseNonce);
  let v = BigInt(seq);
  for (let i = out.length - 1; i >= 0 && v > 0n; i--) {
    out[i]! ^= Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

/** AES-GCM open of `ct` (ciphertext followed by its 16-byte tag); null on any failure. */
function aeadOpen(aead: HpkeAead, key: Buffer, nonce: Buffer, aad: Buffer, ct: Buffer): Buffer | null {
  if (ct.length < NT || key.length !== aead.nk) return null;
  try {
    const d = createDecipheriv(aead.cipher, key, nonce, { authTagLength: NT });
    if (aad.length > 0) d.setAAD(aad);
    d.setAuthTag(ct.subarray(ct.length - NT));
    const head = d.update(ct.subarray(0, ct.length - NT));
    let tail: Buffer;
    try {
      tail = d.final();
    } catch {
      head.fill(0);
      return null;
    }
    const pt = Buffer.concat([head, tail]);
    head.fill(0);
    tail.fill(0);
    return pt;
  } catch {
    return null;
  }
}

/**
 * HPKE mode_base open: Decap, KeySchedule, then the AEAD open at sequence `seq`. The opener calls it with
 * AES-256-GCM, empty aad and sequence 0 (single-shot); the RFC vector tests call it with AES-128-GCM and the RFC's aad
 * and sequence numbers.
 */
export function hpkeOpenBase(
  key: Extract<RecipientKey, { suite: "hpke-x25519" | "hpke-p256" }>,
  aead: HpkeAead,
  enc: Buffer,
  ct: Buffer,
  info: Buffer,
  aad: Buffer,
  seq: number,
): Buffer | null {
  if (ct.length < NT) return null;
  const shared = hpkeDecap(key, enc);
  if (shared === null) return null;
  const ks = hpkeKeySchedule(key.suite, aead, shared, info);
  shared.fill(0);
  const nonce = hpkeNonce(ks.baseNonce, seq);
  try {
    return aeadOpen(aead, ks.key, nonce, aad, ct);
  } finally {
    for (const b of [ks.secret, ks.key, ks.baseNonce, nonce]) b.fill(0);
  }
}

/** Open one sealed DEK; `null` on any failure, never why. */
export function openSealed(key: RecipientKey, enc: Buffer | null, sealedBlob: Buffer, info: string): Buffer | null {
  const infoBytes = Buffer.from(info, "utf8");
  if (key.suite === "rsa-oaep-3072") {
    if (enc !== null) return null;
    try {
      return privateDecrypt(
        { key: key.privateKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256", oaepLabel: infoBytes },
        sealedBlob,
      );
    } catch {
      return null;
    }
  }
  if (enc === null) return null;
  return hpkeOpenBase(key, HPKE_AES_256_GCM, enc, sealedBlob, infoBytes, Buffer.alloc(0), 0);
}

// ---- The archive ----------------------------------------------------------------------------------------------------

export interface OpenedDek {
  dek_kind: DekKind;
  region: string;
  dek_id: string;
  dek: Buffer;
}

export interface OpenedArchive {
  manifest: Manifest;
  deks: OpenedDek[];
}

/**
 * Check and open an archive, in the reference's order:
 *   1. a final newline; 2. the manifest line's SHA-256 equals `receiptManifestSha256`; 3. the manifest names
 *   a known format, has exactly that format's fields and re-serialises to the same bytes; 4. the info version; 5. `dek_count` = entries; 6. the
 *   recipient key's SPKI fingerprint and suite equal the manifest's; 7. each blob line: not extra, parses, canonical,
 *   matches its entry, its suite is the manifest's destination_key_type (not checked by the reference), decodes,
 *   matches its digest; 8. no blob missing; 9. every binding is built (stricter than the
 *   reference, which builds each just before its decrypt); 10. every blob is opened under its own binding.
 * Nothing is decrypted before step 10. On any refusal every buffer opened so far is wiped.
 */
export function openArchive(archive: Uint8Array, receiptManifestSha256: string, keyInput: KeyInput): OpenedArchive {
  if (archive.length === 0 || archive[archive.length - 1] !== 0x0a) throw malformed("no final newline");
  const body = archive.subarray(0, archive.length - 1);
  const lines: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i <= body.length; i++) {
    if (i === body.length || body[i] === 0x0a) {
      lines.push(body.subarray(start, i));
      start = i + 1;
    }
  }
  const head = lines[0]!;
  if (sha256Hex(head) !== receiptManifestSha256) throw new ArchiveRefusal("manifest_digest_mismatch");

  let manifest: Manifest | null;
  try {
    manifest = asManifest(parseJsonLine(head));
  } catch (e) {
    if (e instanceof ArchiveRefusal) throw e;
    manifest = null;
  }
  if (manifest === null) throw malformed("manifest");
  if (!bytesEqual(ENC.encode(manifestCanonical(manifest)), head)) throw malformed("manifest is not canonical");
  if (manifest.info_version !== INFO_VERSION) throw new ArchiveRefusal("unsupported_format");
  if (manifest.dek_count !== manifest.deks.length) throw malformed("dek_count");

  const key = fitRecipientKey(keyInput, manifest.destination_key_type);
  const opened: OpenedDek[] = [];
  const blobs: { enc: Buffer | null; sealed: Buffer }[] = [];
  try {
    if (spkiFingerprint(key.spki) !== manifest.destination_key_fingerprint || key.suite !== manifest.destination_key_type) {
      throw new ArchiveRefusal("wrong_recipient_key");
    }

    const blobLines = lines.slice(1);
    for (let i = 0; i < blobLines.length; i++) {
      const m = manifest.deks[i];
      if (m === undefined) throw new ArchiveRefusal("extra_blob", i);
      const line = blobLines[i]!;
      let e: ArchiveEntry | null;
      try {
        e = asArchiveEntry(parseJsonLine(line));
      } catch {
        e = null;
      }
      if (e === null) throw malformed("blob line");
      if (!bytesEqual(ENC.encode(archiveEntryCanonical(e)), line)) throw malformed("blob line is not canonical");
      if (e.dek_id !== m.dek_id || e.dek_kind !== m.dek_kind || e.enc !== m.enc || e.region !== m.region || e.suite !== m.suite) {
        throw new ArchiveRefusal("entry_mismatch", i);
      }
      // The check is stricter than the Rust opener's: every blob is sealed to the manifest's destination key type.
      if (m.suite !== manifest.destination_key_type) throw new ArchiveRefusal("entry_mismatch", i);
      let enc: Buffer | null = null;
      if (e.enc !== null) {
        enc = strictBase64(e.enc);
        if (enc === null) throw malformed("enc");
      }
      const sealed = strictBase64(e.sealed_blob);
      if (sealed === null) throw malformed("sealed_blob");
      if (sealedBlobDigest(enc, sealed) !== m.sealed_blob_digest) throw new ArchiveRefusal("digest_mismatch", i);
      blobs.push({ enc, sealed });
    }
    if (blobs.length < manifest.deks.length) throw new ArchiveRefusal("missing_blob", blobs.length);

    const infos: { kind: DekKind; info: string }[] = [];
    for (let i = 0; i < manifest.deks.length; i++) {
      const m = manifest.deks[i]!;
      const kind = dekKindFromWire(m.dek_kind);
      if (kind === null) throw new ArchiveRefusal("entry_mismatch", i);
      try {
        infos.push({ kind, info: buildInfoV2(manifest.export_id, manifest.destination_key_fingerprint, kind, m.region, m.dek_id) });
      } catch {
        throw new ArchiveRefusal("entry_mismatch", i);
      }
    }

    for (let i = 0; i < blobs.length; i++) {
      const { enc, sealed } = blobs[i]!;
      const m = manifest.deks[i]!;
      const dek = openSealed(key, enc, sealed, infos[i]!.info);
      if (dek === null) throw new ArchiveRefusal("open_failed", i);
      opened.push({ dek_kind: infos[i]!.kind, region: m.region, dek_id: m.dek_id, dek });
    }
    return { manifest, deks: opened };
  } catch (e) {
    for (const d of opened) wipe(d.dek);
    throw e;
  } finally {
    wipeRecipientKey(key);
  }
}
