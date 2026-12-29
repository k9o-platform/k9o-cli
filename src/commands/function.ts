/**
 * `k9o function` subcommands.
 *
 * deploy / list / get / invoke / delete.
 *
 * `deploy` is two calls: it uploads the build artifact
 * (`client.functions.uploadArtifact`, which returns a content-addressed
 * `artifactKey`), then registers the function
 * (`client.functions.deploy({ name, runtime, tier, artifactKey, version })`).
 * Functions run in the sandbox tier, the only tier. `bun` ships as a bundle (one JavaScript file; the default) or as an
 * image (`.tar`); `rust`, `go` and `zig` ship as an image. The other WASI labels are accepted by the API but not
 * deployable yet, so the CLI refuses them before any request. `--packaging` is sent to the gateway for `bun` always
 * and for the other runtimes only when given.
 * Deploy returns the row at `status: "deploying"`; the function is invocable
 * once it flips to `active` (poll `k9o function get <name>`).
 */

import { KError, type DeployFunctionInput } from "@k9o/core";
import { readFileSync } from "node:fs";
import { BUNDLE_PREBUILT_EXTENSIONS, BUNDLE_SOURCE_EXTENSIONS, buildBundle, checkBundleBytes, extensionOf } from "../function-bundle.ts";
import type { ParsedArgs } from "../args.ts";
import { clientFromProfile } from "./auth.ts";
import { emitSuccess, emitError, resolveOutputFormat } from "../output.ts";
import { EXIT_SUCCESS, EXIT_USAGE, exitCodeForError } from "../exit-codes.ts";
import type { WireFunction } from "../wire.ts";
import { dispatchFunctionTrigger } from "./function-trigger.ts";
import { inspectImageTar } from "../oci-tar.ts";

type Runtime = DeployFunctionInput["runtime"];
type Tier = DeployFunctionInput["tier"];

// Firelock has two guests: Bun for `bun`, and one Wasmtime guest for everything that compiles to WASI. These eight
// labels are the only ones the deploy API accepts; the guest is derived from the label, never a request field. The
// Wasmtime guest lands in steps: `rust`, `go` and `zig` deploy to the sandbox today as a `.tar` image (the gateway's
// RUNTIME_TIERS); `tinygo`, `assemblyscript`, `c` and `cpp` have no tier yet, so the CLI refuses them before any request
// instead of taking the gateway's 400.
const WASI_PENDING_RUNTIMES: ReadonlySet<Runtime> = new Set<Runtime>(["tinygo", "assemblyscript", "c", "cpp"]);
const VALID_RUNTIMES: ReadonlySet<Runtime> = new Set<Runtime>(["bun", "rust", "go", "zig", ...WASI_PENDING_RUNTIMES]);
const VALID_PACKAGING: ReadonlySet<string> = new Set(["bundle", "image"]);
const VALID_TIERS: ReadonlySet<Tier> = new Set<Tier>(["sandbox"]);

function printFunctionHelp(): void {
  process.stdout.write(`
k9o function — deploy, invoke, and manage serverless functions

USAGE
  k9o function <subcommand> [args...] [flags...]

SUBCOMMANDS
  deploy [<manifest.json>]      Upload an artifact and deploy a function
                                 --name <name> --runtime <runtime> --tier sandbox
                                 --version <label> --artifact <file>   (uploads the file)
                                 or --artifact-key <key>               (already uploaded)
                                 [--packaging bundle|image]   (bun: default bundle; others: image)
                                 [--description <text>]
                                 Flags override the same fields in the manifest.
                                 --artifact <file> for bun: a .ts entry is built to one file with
                                 bun build, a .js file is uploaded as it is, a .tar is an image.
                                 An image archive is checked before upload: it needs an OCI layout
                                 (index.json) with exactly one manifest whose ref name is latest
  list                          List deployed functions
  get <name>                    Get a function by name
  invoke <name>                 Invoke a function (--payload JSON or --payload-file)
  delete <name>                 Retire a function
  trigger <list|create|update|delete> <function> ...
                                Event triggers: run a function when records change.
                                See \`k9o function trigger --help\`

DEPLOY NOTES
  Functions run in Firelock, the sandbox, with --tier sandbox and a .tar artifact (an OCI image archive, up to
  256 MiB). Firelock has two guests, chosen by --runtime:
    bun                                                 the Bun guest (JavaScript and TypeScript): deployable now
    rust | go | zig                                     the Wasmtime guest (anything that compiles to WASI): deployable now
    tinygo | assemblyscript | c | cpp                   accepted labels, not deployable yet; refused before any request
  Any other runtime is refused.
  The archive is converted after the deploy call. If the converter refuses it, the function ends at status error with
  the reason: see \`k9o function get <name>\`.
  --packaging bundle|image chooses how the code ships. For bun the default is bundle: ONE JavaScript file, UTF-8, not
  empty, at most 32 MiB, built with \`bun build --target=bun\` (Bun must be on PATH) or already built; assets and
  native modules cannot ride in it, use image for those. A bun image deploy sends packaging image. For rust, go and zig
  the code is always an image (bundle is refused). The built file lives in a temporary directory that is removed.
`.trim() + "\n");
}

export async function dispatchFunction(args: ParsedArgs): Promise<number> {
  const sub = args.positional[1];
  const format = resolveOutputFormat(args.flags);
  if (sub === "trigger") return await dispatchFunctionTrigger(args);
  if (sub === undefined || args.flags["help"] === "true") {
    printFunctionHelp();
    return sub === undefined ? EXIT_USAGE : EXIT_SUCCESS;
  }
  try {
    if (sub === "deploy") return await cmdFunctionDeploy(args);
    if (sub === "list") return await cmdFunctionList(args);
    if (sub === "get") return await cmdFunctionGet(args);
    if (sub === "invoke") return await cmdFunctionInvoke(args);
    if (sub === "delete") return await cmdFunctionDelete(args);
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: `unknown function subcommand "${sub}"`,
      context: { sub },
      recommendation: "Valid: deploy | list | get | invoke | delete | trigger",
    }));
    return EXIT_USAGE;
  } catch (e) {
    emitError(format, e);
    return exitCodeForError(e);
  }
}

/**
 * Shape of the optional deploy manifest JSON. Every field is optional at the
 * file level so individual fields can come from flags (flags win); the
 * assembled input is validated before any request is made.
 */
type DeployManifest = {
  name?: unknown;
  runtime?: unknown;
  tier?: unknown;
  version?: unknown;
  description?: unknown;
  artifactKey?: unknown;
  artifact?: unknown;
  packaging?: unknown;
};

function usage(
  format: ReturnType<typeof resolveOutputFormat>,
  message: string,
  recommendation?: string,
  context: Record<string, unknown> = {},
): number {
  emitError(format, new KError({
    code: "K9O_INVALID_FIELD_VALUE",
    message,
    context,
    ...(recommendation !== undefined ? { recommendation } : {}),
  }));
  return EXIT_USAGE;
}

/** The gateway's `errorDetail` for a function in status `error`, as an indented line; nothing when it has none. */
function errorLine(w: WireFunction): string {
  return typeof w.errorDetail === "string" && w.errorDetail.length > 0 ? `\n  error: ${w.errorDetail}` : "";
}

async function cmdFunctionDeploy(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);

  const manifestPath = args.flags["manifest"] ?? args.positional[2];
  let manifest: DeployManifest = {};
  if (typeof manifestPath === "string") {
    let raw: string;
    try {
      raw = readFileSync(manifestPath, "utf8");
    } catch (e) {
      throw new KError({
        code: "K9O_INVALID_FIELD_VALUE",
        message: `Failed to read manifest: ${e instanceof Error ? e.message : String(e)}`,
        context: { manifest: manifestPath },
        recommendation: "Pass a readable JSON manifest, e.g. k9o function deploy ./fn.json",
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new KError({
        code: "K9O_INVALID_FIELD_VALUE",
        message: `manifest is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
        context: { manifest: manifestPath },
      });
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new KError({
        code: "K9O_INVALID_FIELD_VALUE",
        message: "manifest must be a JSON object with name, runtime, tier, version and artifact or artifactKey.",
        context: { manifest: manifestPath },
      });
    }
    manifest = parsed as DeployManifest;
  }

  const str = (flag: string, field: unknown): string | undefined =>
    args.flags[flag] ?? (typeof field === "string" ? field : undefined);
  const name = str("name", manifest.name);
  const runtime = str("runtime", manifest.runtime);
  const tier = str("tier", manifest.tier);
  const version = str("version", manifest.version);
  const description = str("description", manifest.description);
  const packaging = str("packaging", manifest.packaging);
  const artifactFile = str("artifact", manifest.artifact);
  let artifactKey = str("artifact-key", manifest.artifactKey);

  const example = "k9o function deploy --name my-fn --runtime bun --tier sandbox --version 1 --artifact ./fn.tar";
  if (name === undefined || name.length === 0) return usage(format, "k9o function deploy requires a name (manifest `name` or --name)", example);
  if (runtime === undefined) return usage(format, "k9o function deploy requires a runtime (manifest `runtime` or --runtime)", `Valid runtimes: ${[...VALID_RUNTIMES].join(" | ")}`);
  if (!VALID_RUNTIMES.has(runtime as Runtime)) return usage(format, `invalid runtime "${runtime}"`, `Valid runtimes: ${[...VALID_RUNTIMES].join(" | ")}`, { field: "runtime" });
  if (WASI_PENDING_RUNTIMES.has(runtime as Runtime)) {
    return usage(format, `runtime "${runtime}" is not deployable yet: it is coming with the WebAssembly sandbox`,
      "Use --runtime bun, rust, go or zig for now", { field: "runtime" });
  }
  if (packaging !== undefined && !VALID_PACKAGING.has(packaging)) {
    return usage(format, `invalid packaging "${packaging}"`, "Valid packaging: bundle | image", { field: "packaging" });
  }
  if (tier === undefined) return usage(format, "k9o function deploy requires a tier (manifest `tier` or --tier)", `Valid tiers: ${[...VALID_TIERS].join(" | ")}`);
  if (!VALID_TIERS.has(tier as Tier)) {
    // The gateway tier (.wasm) takes no packaging at all: the gateway answers 400 for the field there.
    return usage(format, `invalid tier "${tier}"${tier === "gateway" && packaging !== undefined ? "; the gateway tier takes no --packaging and is not deployable from the CLI" : ""}`,
      `Valid tiers: ${[...VALID_TIERS].join(" | ")}`, tier === "gateway" && packaging !== undefined ? { field: "packaging" } : {});
  }
  if (version === undefined || version.length === 0) return usage(format, "k9o function deploy requires a version label (manifest `version` or --version)", example);
  if (artifactFile === undefined && artifactKey === undefined) {
    return usage(format, "k9o function deploy requires an artifact: --artifact <file> to upload one, or --artifact-key <key> for one already uploaded", example);
  }
  if (artifactFile !== undefined && artifactKey !== undefined) {
    return usage(format, "pass either --artifact <file> or --artifact-key <key>, not both");
  }
  // A .wasm file is not a function artifact: functions ship as a bundle or a tar. The CLI can tell from the file name
  // when it uploads the file; with an already-uploaded --artifact-key the gateway decides.
  if (artifactFile !== undefined && artifactFile.toLowerCase().endsWith(".wasm")) {
    return usage(format, `a .wasm module is not a function artifact ("${artifactFile}")`, "Pass a .tar archive, or for bun a .ts or .js entry", { field: "artifact" });
  }

  // The table the gateway applies, resolved here so a wrong combination fails before any request.
  //   bun         absent or bundle -> bundle (.bundle key)      image -> image (.tar key)
  //   other label bundle -> refused; absent or image -> image
  const isBun = runtime === "bun";
  if (!isBun && packaging === "bundle") {
    return usage(format, `--packaging bundle is for the bun runtime only; "${runtime}" ships as an image (.tar)`,
      "Drop --packaging, or pass --packaging image", { field: "packaging", runtime });
  }
  const ext = artifactFile !== undefined ? extensionOf(artifactFile) : "";
  const isSource = BUNDLE_SOURCE_EXTENSIONS.has(ext);
  const isPrebuilt = BUNDLE_PREBUILT_EXTENSIONS.has(ext);
  let effective: "bundle" | "image" | undefined = packaging as "bundle" | "image" | undefined;
  if (isBun) {
    if (effective === undefined) {
      if (artifactFile !== undefined) {
        if (ext === ".tar") effective = "image";
        else if (isSource || isPrebuilt) effective = "bundle";
        else {
          return usage(format, `cannot tell how "${artifactFile}" ships: bundle needs a .ts or .js file, image a .tar`,
            "Pass --packaging bundle or --packaging image", { field: "artifact", artifact: artifactFile });
        }
      } else {
        effective = artifactKey!.endsWith(".tar") ? "image" : "bundle";
      }
    }
    if (artifactKey !== undefined && ((effective === "bundle" && artifactKey.endsWith(".tar")) || (effective === "image" && artifactKey.endsWith(".bundle")))) {
      return usage(format, `--packaging ${effective} does not match the artifact key "${artifactKey}"`,
        effective === "bundle" ? "A bundle key ends in .bundle: upload the built file as a bundle" : "An image key ends in .tar", { field: "artifactKey", packaging: effective });
    }
  }
  if (artifactFile !== undefined) {
    if (effective === "bundle" && !isSource && !isPrebuilt) {
      return usage(format, `--packaging bundle takes a .ts or .js file; "${artifactFile}" is not one`,
        ext === ".tar" ? "A .tar is an image: pass --packaging image" : undefined, { field: "artifact", artifact: artifactFile });
    }
    if (effective !== "bundle" && (isSource || isPrebuilt)) {
      return usage(format, `"${artifactFile}" is a script, not an image archive; ${isBun ? "an image deploy needs a .tar" : `${runtime} ships as a .tar image`}`,
        isBun ? "Drop --packaging image to ship it as a bundle" : undefined, { field: "artifact", artifact: artifactFile });
    }
  }

  const { client } = clientFromProfile(args);

  if (artifactFile !== undefined) {
    let bytes: Uint8Array;
    if (effective === "bundle" && isSource) {
      // One file from `bun build`, held in a temp directory that is removed before this returns.
      const built = buildBundle(artifactFile);
      if (!built.ok) return usage(format, `could not build "${artifactFile}": ${built.reason}`, "Fix the build, or build the file yourself and pass the .js", { field: "artifact", artifact: artifactFile });
      bytes = built.bytes;
    } else {
      try {
        bytes = readFileSync(artifactFile);
      } catch (e) {
        throw new KError({
          code: "K9O_INVALID_FIELD_VALUE",
          message: `Failed to read --artifact: ${e instanceof Error ? e.message : String(e)}`,
          context: { artifact: artifactFile },
        });
      }
    }
    if (effective === "bundle") {
      const bad = checkBundleBytes(bytes);
      if (bad !== null) return usage(format, `${bad}`, "A bundle is one UTF-8 JavaScript file, not empty, at most 32 MiB", { field: "artifact", artifact: artifactFile });
    } else {
      // The converter reads only the OCI layout's index.json and needs exactly one manifest whose ref name is
      // `latest`. Say so now, before the upload. An archive that is not a readable tar, or is cut short before its
      // index, is not judged here; the gateway decides. This is for image archives only: a bundle has no layout.
      const verdict = inspectImageTar(bytes);
      if (verdict.judged && (verdict.kind === "no-index" || verdict.latest !== 1)) {
        return usage(
          format,
          verdict.kind === "no-index"
            ? "this archive has no OCI index.json (the converter reads only the OCI layout); save it with Docker 25 or later (`docker save`) or `docker buildx build --output type=oci,dest=fn.tar`, and tag the image latest"
            : verdict.latest === 0
              ? "this archive has no manifest tagged latest; tag the image (docker tag <image> <name>:latest) and save it again"
              : "this archive has more than one manifest tagged latest; exactly one is required",
          undefined,
          { field: "artifact", artifact: artifactFile },
        );
      }
    }
    const uploaded = await client.functions.uploadArtifact(bytes, effective === "bundle" ? "bundle" : "tar");
    artifactKey = uploaded.data.artifactKey;
  }

  // bun always names its packaging (a .tar key without it is refused by the gateway); the other runtimes send it only
  // when given, and gateway-tier deploys do not exist here.
  const sentPackaging = isBun ? effective : packaging === undefined ? undefined : (packaging as "image");
  const input: DeployFunctionInput = {
    name,
    runtime: runtime as Runtime,
    tier: tier as Tier,
    artifactKey: artifactKey!,
    version,
    ...(sentPackaging !== undefined ? { packaging: sentPackaging } : {}),
    ...(description !== undefined ? { description } : {}),
  };
  const envelope = await client.functions.deploy(input);
  emitSuccess(format, envelope, (f) => {
    const w = f as unknown as WireFunction;
    const head = `Function ${w.name} (${w.id}) — runtime=${w.runtime} tier=${w.tier} status=${w.status}`;
    if (w.status === "active") return head;
    if (w.status === "error") {
      return `${head}${errorLine(w)}\n  Check the state with: k9o function get ${w.name}`;
    }
    return `${head}\n  Deployment in progress. Poll with: k9o function get ${w.name}`;
  });
  return EXIT_SUCCESS;
}

async function cmdFunctionList(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const { client } = clientFromProfile(args);
  const envelope = await client.functions.list();
  emitSuccess(format, envelope, (fns) => {
    if (fns.length === 0) return "No functions deployed.";
    const rows = (fns as unknown as ReadonlyArray<WireFunction>).map((f) =>
      `  ${f.name.padEnd(30)}  ${String(f.runtime ?? "-").padEnd(14)}  ${String(f.tier ?? "-").padEnd(8)}  ${String(f.status ?? "-").padEnd(10)}  ${f.id}`,
    );
    return ["Functions:", ...rows].join("\n");
  });
  return EXIT_SUCCESS;
}

async function cmdFunctionGet(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const name = args.positional[2];
  if (name === undefined) {
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: "k9o function get requires <name> (positional)",
      context: {},
      recommendation: "k9o function get my-fn",
    }));
    return EXIT_USAGE;
  }
  const { client } = clientFromProfile(args);
  const envelope = await client.functions.get(name);
  emitSuccess(format, envelope, (rec) => {
    const f = rec as unknown as WireFunction;
    return `Function ${f.name} (${f.id})\n  runtime: ${f.runtime}\n  status: ${f.status}${f.status === "error" ? errorLine(f) : ""}\n  tier: ${f.tier}\n  created: ${f.createdAt}`;
  });
  return EXIT_SUCCESS;
}

async function cmdFunctionInvoke(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const name = args.positional[2];
  if (name === undefined) {
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: "k9o function invoke requires <name> (positional)",
      context: {},
      recommendation: "k9o function invoke my-fn --payload '{\"x\":1}' OR --payload-file payload.json",
    }));
    return EXIT_USAGE;
  }
  let payload: unknown = {};
  if (typeof args.flags["payload"] === "string") {
    try {
      payload = JSON.parse(args.flags["payload"]);
    } catch (e) {
      throw new KError({
        code: "K9O_INVALID_FIELD_VALUE",
        message: `--payload value is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
        context: { payload: args.flags["payload"] },
      });
    }
  } else if (typeof args.flags["payload-file"] === "string") {
    try {
      payload = JSON.parse(readFileSync(args.flags["payload-file"], "utf8"));
    } catch (e) {
      throw new KError({
        code: "K9O_INVALID_FIELD_VALUE",
        message: `Failed to read --payload-file: ${e instanceof Error ? e.message : String(e)}`,
        context: { file: args.flags["payload-file"] },
      });
    }
  }
  const { client } = clientFromProfile(args);
  const envelope = await client.functions.invoke(name, payload);
  emitSuccess(format, envelope);
  return EXIT_SUCCESS;
}

async function cmdFunctionDelete(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const name = args.positional[2];
  if (name === undefined) {
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: "k9o function delete requires <name> (positional)",
      context: {},
      recommendation: "k9o function delete my-fn",
    }));
    return EXIT_USAGE;
  }
  const { client } = clientFromProfile(args);
  const envelope = await client.functions.delete(name);
  emitSuccess(format, envelope, (rec) => {
    const retiredAt = (rec as unknown as { retiredAt?: string | null }).retiredAt;
    return retiredAt
      ? `Function "${name}" retired at ${retiredAt}. The name can be reused 24 hours after that.`
      : `Function "${name}" retired. The name can be reused after a 24 hour cooldown.`;
  });
  return EXIT_SUCCESS;
}
