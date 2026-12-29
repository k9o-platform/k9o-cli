/**
 * Read a migration or policy document written as JSON or YAML.
 *
 * The content decides, not the file name: text that parses as JSON is JSON, read exactly as before. Otherwise text that
 * starts with `{` or `[` is broken JSON and is refused as such (YAML would accept some of it and mean something else),
 * unless the file is named `.yaml` or `.yml`. Everything else is YAML 1.2.
 *
 * What YAML allows and JSON cannot carry is refused, never converted: the document that is sent is the one that was
 * written. `no`, `off` and dates are plain strings, a key written twice is an error, and so is a second document.
 */

import { readFileSync } from "node:fs";
import { KError } from "@k9o/core";
import { isMap, isScalar, parseAllDocuments, visit } from "yaml";

type JsonObject = Record<string, unknown>;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Refuse what JSON cannot carry. `path` is where the value stands; `open` holds the objects around it. */
function assertJsonValue(value: unknown, path: string, open: ReadonlySet<object> = new Set()): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${path} is ${value}, which is not a JSON number`);
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Error(`${path} is a whole number too large to keep exactly; quote it to send it as a string`);
    return;
  }
  const isObject = typeof value === "object" && (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype);
  if (!isObject) throw new Error(`${path} is not a value JSON can carry`);
  if (open.has(value as object)) throw new Error(`${path} contains itself`);
  const inside = new Set(open).add(value as object);
  for (const [k, v] of Object.entries(value as object)) assertJsonValue(v, Array.isArray(value) ? `${path}[${k}]` : `${path}.${k}`, inside);
}

/** Parse one YAML 1.2 document into JSON values. Throws an `Error` that says what and where. */
export function parseYaml(text: string): unknown {
  const docs = parseAllDocuments(text, { version: "1.2", merge: true, uniqueKeys: true });
  if (!Array.isArray(docs) || docs.length === 0) throw new Error("the document is empty");
  if (docs.length > 1) throw new Error("the file holds more than one YAML document (`---`); give one per file");
  const doc = docs[0]!;
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem !== undefined) throw new Error(problem.message);
  visit(doc, {
    Map: (_key, map) => {
      for (const { key } of map.items) {
        if (!isScalar(key) || key.value === null) throw new Error("a key must be a plain name");
      }
    },
  });
  if (doc.contents !== null && !isMap(doc.contents) && isScalar(doc.contents) && doc.contents.value === null) throw new Error("the document is empty");
  const value: unknown = doc.toJS();
  assertJsonValue(value, "the document");
  return value;
}

/** Parse the text of `file` as JSON or YAML. Throws an `Error` that names the format it was read as. */
export function parseDocument(text: string, file: string): unknown {
  let jsonError: unknown;
  try {
    return JSON.parse(text);
  } catch (e) {
    jsonError = e;
  }
  if (/^[{[]/.test(text.trimStart()) && !/\.ya?ml$/i.test(file)) throw new Error(`not valid JSON: ${message(jsonError)}`);
  try {
    return parseYaml(text);
  } catch (e) {
    throw new Error(`not valid YAML: ${message(e)}`);
  }
}

/** Read a JSON or YAML file whose top level is an object. */
export function readDocumentFile(file: string, recommendation?: string): JsonObject {
  const refuse = (text: string): KError =>
    new KError({ code: "K9O_INVALID_FIELD_VALUE", message: text, context: { file }, ...(recommendation !== undefined ? { recommendation } : {}) });
  let value: unknown;
  try {
    value = parseDocument(readFileSync(file, "utf8"), file);
  } catch (e) {
    throw refuse(`Failed to read or parse ${file}: ${message(e)}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw refuse(`${file} must hold an object at the top level`);
  return value as JsonObject;
}
