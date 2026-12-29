/**
 * `k9o vault-secret` subcommands — the vault-secrets family: list / get / create /
 * reveal / update / rotate / move / delete. Thin wrapper over `client.kibo.vault.secrets.*`
 * in the TypeScript SDK — its documentation covers the region parameter and the base64 wire encoding.
 *
 * `reveal` combines `revealChallenge` + `reveal` into one command — the two-step dance is an
 * implementation detail the CLI caller shouldn't have to manage by hand.
 */

import { KError } from "@k9o/core";
import { StepUpHandoffCancelled, withStepUpHandoff } from "../step-up-handoff.ts";
import { handoffCancelled } from "./keys.ts";
import type { ParsedArgs } from "../args.ts";
import { clientFromProfile } from "./auth.ts";
import { refusedSecretFlag, resolveSecret, type SecretSpec } from "../secret-input.ts";
import { emitSuccess, emitError, resolveOutputFormat } from "../output.ts";
import { EXIT_SUCCESS, EXIT_USAGE, exitCodeForError } from "../exit-codes.ts";

/** The secret value. From a file or stdin, K9O_VAULT_SECRET_VALUE or the prompt, never a command-line value. */
const VALUE_CREATE: SecretSpec = { flag: "value", env: "K9O_VAULT_SECRET_VALUE", prompt: "value: " };
const VALUE_UPDATE: SecretSpec = { flag: "value", env: "K9O_VAULT_SECRET_VALUE", prompt: "new value: " };

function printVaultSecretHelp(): void {
  process.stdout.write(`
k9o vault-secret — the vault-secrets family (list/get/create/reveal/update/rotate/move/delete)

USAGE
  k9o vault-secret <subcommand> [args...] [flags...]

SUBCOMMANDS
  list [--prefix] [--cursor] [--limit]        List secrets (metadata only)
  get <name> --region <region>                Read a secret's metadata
  create <name> --region <region>             Seal a new secret
  reveal <name> --region <region> [--no-browser]
                                              Mint a challenge + reveal the plaintext in one call. The reveal needs
                                              a step-up: a person approves it in the browser (the CLI prints the
                                              Console address and a code; --no-browser keeps it from opening one),
                                              then the same reveal is sent once more with that approval
  update <name> --region <region>             Set a new value (bumps version)
  rotate <name> --region <region>             Re-wrap under a fresh key (content unchanged)
  move <name> --new-path <path> --region <region>   Rename a secret's hierarchical path
  delete <name> --region <region>             Retire a secret

Every operation on a named secret (everything but \`list\`) requires --region; the gateway fail-closes
without it.

CREATE/UPDATE FLAGS
  --value-file <path|->  The plaintext to seal, from a file or from stdin (-). The file must be readable by you
                        only. One trailing line ending is dropped. Otherwise K9O_VAULT_SECRET_VALUE (an
                        environment variable is inherited by child processes) or the prompt.
                        Not accepted as a command-line value (--value is refused).
  --visibility <kind>   private | shared (create only, default: private)
  --metadata k=v,k2=v2  Comma-separated non-secret labels
`.trim() + "\n");
}

export async function dispatchVaultSecret(args: ParsedArgs): Promise<number> {
  const sub = args.positional[1];
  const format = resolveOutputFormat(args.flags);
  if (sub === undefined || args.flags["help"] === "true") {
    printVaultSecretHelp();
    return sub === undefined ? EXIT_USAGE : EXIT_SUCCESS;
  }
  try {
    if (sub === "list") return await cmdList(args);
    if (sub === "get") return await cmdGet(args);
    if (sub === "create") return await cmdCreate(args);
    if (sub === "reveal") return await cmdReveal(args);
    if (sub === "update") return await cmdUpdate(args);
    if (sub === "rotate") return await cmdRotate(args);
    if (sub === "move") return await cmdMove(args);
    if (sub === "delete") return await cmdDelete(args);
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: `unknown vault-secret subcommand "${sub}"`,
      context: { sub },
      recommendation: "Valid: list | get | create | reveal | update | rotate | move | delete",
    }));
    return EXIT_USAGE;
  } catch (e) {
    if (e instanceof StepUpHandoffCancelled) return handoffCancelled();
    emitError(format, e);
    return exitCodeForError(e);
  }
}

function requireName(args: ParsedArgs, format: ReturnType<typeof resolveOutputFormat>): string | null {
  const name = args.flags["name"] ?? args.positional[2];
  if (name === undefined) {
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: "k9o vault-secret requires <name> (positional or --name)",
      context: {},
      recommendation: null,
    }));
    return null;
  }
  return name;
}

function requireRegion(args: ParsedArgs, format: ReturnType<typeof resolveOutputFormat>): string | null {
  const region = args.flags["region"];
  if (region === undefined || region.length === 0) {
    emitError(format, new KError({
      code: "K9O_INVALID_FIELD_VALUE",
      message: "this subcommand requires --region <region>",
      context: {},
      recommendation: null,
    }));
    return null;
  }
  return region;
}

function parseMetadataFlag(raw: string | undefined): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  const metadata: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    metadata[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return metadata;
}

async function cmdList(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const { client } = clientFromProfile(args, { requireProject: true });
  const prefixFlag = args.flags["prefix"];
  const cursorFlag = args.flags["cursor"];
  const limitFlag = args.flags["limit"];
  const envelope = await client.kibo.vault.secrets.list({
    ...(prefixFlag !== undefined ? { prefix: prefixFlag } : {}),
    ...(cursorFlag !== undefined ? { cursor: cursorFlag } : {}),
    ...(limitFlag !== undefined ? { limit: Number(limitFlag) } : {}),
  });
  emitSuccess(format, envelope, (d) => {
    if (d.secrets.length === 0) return "No secrets.";
    const rows = d.secrets.map((s) => `  ${s.name.padEnd(40)}  v${s.version}  ${s.id}`);
    return ["Secrets:", ...rows].join("\n");
  });
  return EXIT_SUCCESS;
}

async function cmdGet(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const name = requireName(args, format);
  if (name === null) return EXIT_USAGE;
  const region = requireRegion(args, format);
  if (region === null) return EXIT_USAGE;
  const { client } = clientFromProfile(args, { requireProject: true });
  const envelope = await client.kibo.vault.secrets.get(name, { region });
  emitSuccess(format, envelope, (s) =>
    `${s.name} (${s.id})\n  version: ${s.version}\n  kid: ${s.kid}\n  visibility: ${s.visibility.kind}\n  updated: ${s.updatedAt}`,
  );
  return EXIT_SUCCESS;
}

async function cmdCreate(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const name = requireName(args, format);
  if (name === null) return EXIT_USAGE;
  const region = requireRegion(args, format);
  if (region === null) return EXIT_USAGE;
  const refusedValue = refusedSecretFlag(args, "value", VALUE_CREATE);
  if (refusedValue !== undefined) { emitError(format, refusedValue); return EXIT_USAGE; }
  const value = (await resolveSecret(args, VALUE_CREATE)) as string;
  const visibilityFlag = args.flags["visibility"] ?? "private";
  if (visibilityFlag !== "private" && visibilityFlag !== "shared") {
    emitError(format, new KError({ code: "K9O_INVALID_FIELD_VALUE", message: "--visibility must be private or shared", context: {}, recommendation: null }));
    return EXIT_USAGE;
  }
  const metadata = parseMetadataFlag(args.flags["metadata"]);
  const { client } = clientFromProfile(args, { requireProject: true });
  const envelope = await client.kibo.vault.secrets.create({
    name, value, region,
    visibility: { kind: visibilityFlag },
    ...(metadata !== undefined ? { metadata } : {}),
  });
  emitSuccess(format, envelope, (s) => `Sealed ${s.name} (${s.id}), version ${s.version}`);
  return EXIT_SUCCESS;
}

async function cmdReveal(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const name = requireName(args, format);
  if (name === null) return EXIT_USAGE;
  const region = requireRegion(args, format);
  if (region === null) return EXIT_USAGE;
  const { client } = clientFromProfile(args, { requireProject: true });
  const secrets = client.kibo.vault.secrets;
  // One challenge for the whole command. A step-up refusal leaves it unspent, so the reveal with the approval reuses
  // it; it is never minted again, and the approval is sent once (withStepUpHandoff).
  const chal = await secrets.revealChallenge(name, { region });
  const challenge = chal.data.challenge;
  const envelope = await withStepUpHandoff({
    noBrowser: args.flags["no-browser"] === "true",
    client,
    action: "vault.reveal",
    // The approval names the secret by its immutable id, looked up only once a step-up is asked for.
    target: async () => (await secrets.get(name)).data.id,
    params: secrets.revealHandoffParams(name),
    what: `Revealing secret ${name}`,
    call: (proof) => secrets.reveal(name, { region, challenge, ...(proof !== undefined ? { stepUpHandoff: proof } : {}) }),
  });
  emitSuccess(format, envelope, (r) => r.value);
  return EXIT_SUCCESS;
}

async function cmdUpdate(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const name = requireName(args, format);
  if (name === null) return EXIT_USAGE;
  const region = requireRegion(args, format);
  if (region === null) return EXIT_USAGE;
  const refusedValue = refusedSecretFlag(args, "value", VALUE_UPDATE);
  if (refusedValue !== undefined) { emitError(format, refusedValue); return EXIT_USAGE; }
  const value = (await resolveSecret(args, VALUE_UPDATE)) as string;
  const metadata = parseMetadataFlag(args.flags["metadata"]);
  const { client } = clientFromProfile(args, { requireProject: true });
  const envelope = await client.kibo.vault.secrets.update(name, { region, value, ...(metadata !== undefined ? { metadata } : {}) });
  emitSuccess(format, envelope, (s) => `Updated ${s.name} (${s.id}) to version ${s.version}`);
  return EXIT_SUCCESS;
}

async function cmdRotate(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const name = requireName(args, format);
  if (name === null) return EXIT_USAGE;
  const region = requireRegion(args, format);
  if (region === null) return EXIT_USAGE;
  const { client } = clientFromProfile(args, { requireProject: true });
  const envelope = await client.kibo.vault.secrets.rotate(name, { region });
  emitSuccess(format, envelope, (s) => `Rotated ${s.name} (${s.id}) to version ${s.version} at ${s.rotatedAt}`);
  return EXIT_SUCCESS;
}

async function cmdMove(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const name = requireName(args, format);
  if (name === null) return EXIT_USAGE;
  const region = requireRegion(args, format);
  if (region === null) return EXIT_USAGE;
  const newPath = args.flags["new-path"];
  if (newPath === undefined) {
    emitError(format, new KError({ code: "K9O_INVALID_FIELD_VALUE", message: "move requires --new-path <path>", context: {}, recommendation: null }));
    return EXIT_USAGE;
  }
  const { client } = clientFromProfile(args, { requireProject: true });
  const envelope = await client.kibo.vault.secrets.move(name, { region, newPath });
  emitSuccess(format, envelope, (s) => `Moved to ${s.name} (${s.id})`);
  return EXIT_SUCCESS;
}

async function cmdDelete(args: ParsedArgs): Promise<number> {
  const format = resolveOutputFormat(args.flags);
  const name = requireName(args, format);
  if (name === null) return EXIT_USAGE;
  const region = requireRegion(args, format);
  if (region === null) return EXIT_USAGE;
  const { client } = clientFromProfile(args, { requireProject: true });
  await client.kibo.vault.secrets.delete(name, { region });
  emitSuccess(format, { data: { name, deleted: true }, meta: {} }, (d) => `Retired ${d.name}`);
  return EXIT_SUCCESS;
}
