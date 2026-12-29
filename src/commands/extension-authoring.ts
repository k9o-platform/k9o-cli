/**
 * `k9o ext-dev init | validate | schema | build | run | sim` (long alias `extension-dev`): the extension authoring tree.
 *
 * These are thin entries. The verbs, the manifest validator and the manifest JSON Schema live in the optional
 * `@k9o/extension-cli` package; this file adds no validator and no scaffold of its own. It loads the package the same
 * way `ext-admin` loads its registered verbs (an optional runtime dependency, imported by a name joined at run time so
 * the bundler does not resolve it), finds the verb's function on the module, hands it the flags you typed, and returns
 * the exit code it reports. The package's own bin names are the verbs: `run` is its `devCommand`, `sim` its scenario
 * simulator. `simulate` is accepted as another spelling of `sim`, and `permissions` of its `perm` sub-verb; the
 * package is always handed `sim` and `perm`.
 *
 * Nothing here needs a sign-in or a project, so the tree never touches the stored session: it is not an authenticated
 * command, so no token exchange and no refresh run. The package needs no session either: `run` and `sim` use a
 * development token of their own. The one thing taken from the profile is the API base URL (see `resolveBaseUrl`).
 *
 * The entry passes only the flags you typed (plus `--json` for `validate` when you asked for `--output json`, and the
 * base URL described above). It never adds a manifest field, and the manifest has no `runtime_tier` to write or require.
 *
 * When the package is not installed, or the installed one has no function for a verb, the entry says so with a typed
 * error and exits 2 (usage), like `ext-admin` does for its toolchain verbs.
 */

import { KError } from "@k9o/core";
import type { ParsedArgs } from "../args.ts";
import { EXTENSION_CLI_PACKAGE } from "../bun-rerun.ts";
import { emitError, resolveOutputFormat } from "../output.ts";
import { readCredentials, resolveActiveProfile } from "../config-store.ts";
import { EXIT_SUCCESS, EXIT_USAGE, exitCodeForError } from "../exit-codes.ts";

export const AUTHORING_VERBS = ["init", "validate", "schema", "build", "run", "sim"] as const;
export type AuthoringVerb = (typeof AUTHORING_VERBS)[number];
/** Another spelling of a verb, mapped to the package's own name before anything is called. */
const VERB_ALIASES: Readonly<Record<string, AuthoringVerb>> = { simulate: "sim" };
/** The sub-verbs of `sim`, passed through to the package as typed (`permissions` is another spelling of `perm`). */
export const SIM_SUBVERBS = ["call", "hook", "webhook", "perm", "reauth", "route"] as const;
const SIM_SUBVERB_ALIASES: Readonly<Record<string, string>> = { permissions: "perm" };

/** The name of the package's function for each verb; the first one found on the module is used. */
const EXPORTS: Readonly<Record<AuthoringVerb, readonly string[]>> = {
  init: ["initCommand"],
  validate: ["validateCommand"],
  schema: ["schemaCommand"],
  build: ["buildCommand"],
  run: ["devCommand"],
  sim: ["simCommand", "simulateCommand"],
};

/** The flags as the package's verbs read them: `--flag value` is a string, a bare switch is `"true"`. */
export type AuthoringFlags = Map<string, string | boolean>;
/** What a package verb answers with. Verbs print their own output; only the exit code is read. */
export type AuthoringResult = { exitCode: number };
/** `sim` sub-verb words (`call`, `hook`, ...) follow the flags as further arguments. */
export type AuthoringFn = (flags: AuthoringFlags, ...rest: string[]) => AuthoringResult | Promise<AuthoringResult>;
/** The part of the package's module this entry reads: one function per verb. */
export type AuthoringModule = Partial<Record<"initCommand" | "validateCommand" | "schemaCommand" | "buildCommand" | "devCommand" | "simCommand" | "simulateCommand", AuthoringFn>>;
export type AuthoringLoader = () => Promise<AuthoringModule>;
/** Where the API base URL comes from when it was not typed. */
export type BaseUrlResolver = (args: ParsedArgs) => string | undefined;

const PACKAGE = EXTENSION_CLI_PACKAGE;

/** The verb a typed word names (`simulate` is `sim`), or undefined. */
export function authoringVerb(word: string | undefined): AuthoringVerb | undefined {
  if (word === undefined) return undefined;
  if ((AUTHORING_VERBS as ReadonlyArray<string>).includes(word)) return word as AuthoringVerb;
  return VERB_ALIASES[word];
}

/**
 * Builds the loader of the optional package. Absent → a typed "not installed" error; present but failing to load → a
 * different typed error carrying the reason, so a broken install is not reported as a missing one. `importer` is the
 * dynamic import, replaceable so the failure paths can be exercised.
 */
export function makeAuthoringLoader(importer: (specifier: string) => Promise<unknown> = (specifier) => import(specifier)): AuthoringLoader {
  return async () => {
    try {
      return (await importer(PACKAGE)) as AuthoringModule;
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      const code = (e as { code?: unknown } | null)?.code;
      const notFound = code === "ERR_MODULE_NOT_FOUND" || /cannot find (module|package)/i.test(reason);
      if (notFound && reason.includes(`'${PACKAGE}'`)) throw toolchainMissing();
      throw new KError({
        code: "CLI_EXT_AUTHORING_TOOLCHAIN_BROKEN",
        message: `${PACKAGE} is installed but did not load: ${reason}`,
        context: { package: PACKAGE },
        recommendation: `Reinstall ${PACKAGE}.`,
      });
    }
  };
}

export const loadAuthoringModule: AuthoringLoader = makeAuthoringLoader();

function toolchainMissing(): KError {
  return new KError({
    code: "CLI_EXT_AUTHORING_TOOLCHAIN_MISSING",
    message: `\`k9o ext-dev\` needs the ${PACKAGE} package, which is not installed.`,
    context: { package: PACKAGE },
    recommendation: `Install ${PACKAGE} alongside the CLI (for example \`npm install --global ${PACKAGE}\`).`,
  });
}

function verbMissing(verb: AuthoringVerb): KError {
  return new KError({
    code: "CLI_EXT_AUTHORING_VERB_MISSING",
    message: `The installed ${PACKAGE} does not provide \`k9o ext-dev ${verb}\`.`,
    context: { package: PACKAGE, verb, export: EXPORTS[verb][0] ?? "" },
    recommendation: `Update ${PACKAGE} to a version that provides it.`,
  });
}

function subverbMissing(sub: string): KError {
  return new KError({
    code: "CLI_EXT_AUTHORING_SUBVERB_MISSING",
    message: `The installed ${PACKAGE} does not provide \`k9o ext-dev sim ${sub}\`: its sim takes no sub-command.`,
    context: { package: PACKAGE, verb: "sim", subverb: sub },
    recommendation: `Update ${PACKAGE} to a version that provides it.`,
  });
}

/**
 * The API base URL for `run` and `sim` when you did not type `--base-url` and the package's own `K9O_API_BASE_URL` is
 * unset: the CLI's `K9O_BASE_URL`, else the active profile's base URL (what `ext-admin` hands the package as
 * `context.baseUrl`). No profile is not an error here; the verbs are local and the package says what it lacks.
 */
export const profileBaseUrl: BaseUrlResolver = (args) => {
  const env = process.env["K9O_BASE_URL"];
  if (env !== undefined && env.length > 0) return env;
  try {
    const creds = readCredentials(args.flags["credentials-file"]);
    const profile = creds.profiles[resolveActiveProfile(args.flags, creds)];
    return profile !== undefined && profile.baseUrl.length > 0 ? profile.baseUrl : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The flags handed to the package: exactly the ones typed. A switch (`--json`, `--stub`) is on or absent, so
 * `--stub=false` sends nothing; `validate --output json` also turns the package's `--json` on. For `run` and `sim`,
 * `--base-url` is added from the profile when it was not typed and `K9O_API_BASE_URL` is unset.
 */
export function authoringFlags(verb: AuthoringVerb, args: ParsedArgs, baseUrl: BaseUrlResolver = () => undefined): AuthoringFlags {
  const flags: AuthoringFlags = new Map(Object.entries(args.flags));
  flags.delete("json");
  flags.delete("stub");
  if (args.flags["json"] === "true" || (verb === "validate" && resolveOutputFormat(args.flags) === "json")) flags.set("json", "true");
  if (args.flags["stub"] === "true") flags.set("stub", "true");
  if ((verb === "run" || verb === "sim") && !flags.has("base-url") && !(process.env["K9O_API_BASE_URL"] ?? "")) {
    const url = baseUrl(args);
    if (url !== undefined) flags.set("base-url", url);
  }
  return flags;
}

export async function dispatchExtensionAuthoring(args: ParsedArgs, load: AuthoringLoader = loadAuthoringModule, baseUrl: BaseUrlResolver = profileBaseUrl): Promise<number> {
  const typed = args.positional[1];
  const verb = authoringVerb(typed);
  const format = resolveOutputFormat(args.flags);
  if (typed === undefined && args.flags["help"] !== "true") {
    printTreeHelp();
    return EXIT_USAGE;
  }
  if (typed === undefined) {
    printTreeHelp();
    return EXIT_SUCCESS;
  }
  if (verb === undefined) {
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: `unknown ext-dev verb "${typed}"`,
      context: { verb: typed, known: [...AUTHORING_VERBS] },
      recommendation: `Valid verbs: ${AUTHORING_VERBS.join(" | ")}`,
    }));
    return EXIT_USAGE;
  }
  if (args.flags["help"] === "true") {
    printAuthoringHelp(verb);
    return EXIT_SUCCESS;
  }
  let rest: string[] = [];
  if (verb === "sim") {
    rest = args.positional.slice(2);
    if (rest.length > 0) rest[0] = SIM_SUBVERB_ALIASES[rest[0]!] ?? rest[0]!;
    if (rest.length > 0 && !(SIM_SUBVERBS as ReadonlyArray<string>).includes(rest[0]!)) {
      emitError(format, new KError({
        code: "K9O_INVALID_FIELD_VALUE",
        message: `unknown sim sub-command "${rest[0]}"`,
        context: { verb, subcommand: rest[0], known: [...SIM_SUBVERBS] },
        recommendation: `Valid sub-commands: ${SIM_SUBVERBS.join(" | ")} (permissions is another spelling of perm)`,
      }));
      return EXIT_USAGE;
    }
  } else if (args.positional.length > 2) {
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: `k9o ext-dev ${verb} takes flags only, not "${args.positional[2]}"`,
      context: { verb, extra: args.positional.slice(2) },
      recommendation: `k9o ext-dev ${verb} --help`,
    }));
    return EXIT_USAGE;
  }
  try {
    const mod = await load();
    const fn = EXPORTS[verb].map((name) => (mod as Record<string, AuthoringFn | undefined>)[name]).find((f) => typeof f === "function");
    if (fn === undefined) throw verbMissing(verb);
    // A package whose sim declares only its flags has no sub-commands to give the words to.
    if (rest.length > 0 && fn.length < 2) throw subverbMissing(rest[0]!);
    const result = await fn(authoringFlags(verb, args, baseUrl), ...rest);
    return typeof result?.exitCode === "number" ? result.exitCode : 1;
  } catch (e) {
    emitError(format, e);
    return e instanceof KError && e.code.startsWith("CLI_EXT_AUTHORING_") ? EXIT_USAGE : exitCodeForError(e);
  }
}

const HELP: Record<AuthoringVerb, string> = {
  init: `k9o ext-dev init --slug <slug> --name <text> --description <text> --publisher <text> --publisher-url <url> [--out <dir>]
  Scaffold a new extension project in <dir>/<slug>. The slug is checked before anything is written.`,
  validate: `k9o ext-dev validate [--manifest <path>] [--json]
  Check manifest.ts against the manifest schema. A refusal prints its code, the field and the reason.
  --json (or --output json) prints one JSON object.`,
  schema: `k9o ext-dev schema
  Print the manifest JSON Schema, the one the validator checks.`,
  build: `k9o ext-dev build [--out <dir>]
  Type-check the project, then bundle src/main.ts for the browser to <dir>/console.js (default dist).`,
  run: `k9o ext-dev run [--manifest <path>] [--base-url <url>] [--project-id <id>] [--stub] [--port <port>]
  Run the local development loop: build, then rebuild when the sources change.
  --base-url is passed from your profile (or K9O_BASE_URL) when you do not type it; K9O_API_BASE_URL wins.`,
  sim: `k9o ext-dev sim [call | hook | webhook | perm | reauth] [--manifest <path>] [--scenario <path>] [--base-url <url>]
  Run a local simulation with mock platform responses. Sub-commands are passed to ${PACKAGE} as typed
  (permissions is another spelling of perm); a package without them says so and exits 2.`,
};

function printAuthoringHelp(verb: AuthoringVerb): void {
  process.stdout.write(HELP[verb] + "\n");
}

function printTreeHelp(): void {
  process.stdout.write(`
k9o ext-dev — write an extension on your machine (alias: extension-dev)

USAGE
  k9o ext-dev <verb> [flags...]

  These commands run locally: no sign-in, no project. They are entries to ${PACKAGE}.

${AUTHORING_HELP_LINES}
`.trim() + "\n");
}

/** The lines `k9o ext-dev --help` shows for the verbs. */
export const AUTHORING_HELP_LINES = `
VERBS
  init --slug <slug> --name <text> --description <text> --publisher <text> --publisher-url <url> [--out <dir>]
                                        Scaffold a new extension project
  validate [--manifest <path>] [--json]
                                        Check manifest.ts against the manifest schema
  schema                                Print the manifest JSON Schema
  build [--out <dir>]                   Type-check, then bundle the Console surface to dist/console.js
  run [--manifest <path>] [--base-url <url>] [--project-id <id>] [--stub] [--port <port>]
                                        Run the local development loop
  sim [call | hook | webhook | perm | reauth] [--manifest <path>] [--scenario <path>]
                                        Run a local simulation with mock platform responses
`.trim();
