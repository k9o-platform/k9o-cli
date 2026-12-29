/**
 * Runs `k9o` again under Bun, for the commands whose code is in `@k9o/extension-cli`.
 *
 * The npm-installed `k9o` runs under Node. `@k9o/extension-cli` is TypeScript source for Bun, and Node refuses to load
 * TypeScript from `node_modules`, so `ext-dev` and the publisher verbs of `ext-admin` cannot load it there. The same
 * bundle runs under both, so the whole command is started again with the arguments as typed: the session, the profile and
 * the exit code work the same way. Every other command stays on Node and needs no Bun.
 *
 * Bun reads `.env` and `bunfig.toml` from the current directory by itself. Both are turned off here: a file in the folder
 * you happen to stand in must not set `K9O_BASE_URL` for a signed-in command, or run code in it.
 */

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { constants, devNull } from "node:os";
import { KError } from "@k9o/core";

export const EXTENSION_CLI_PACKAGE = ["@k9o", "extension-cli"].join("/");

/** True when the package can be found from this module, whether or not this runtime can load it. */
export function extensionCliInstalled(resolve: (specifier: string) => unknown = createRequire(import.meta.url).resolve): boolean {
  try {
    resolve(EXTENSION_CLI_PACKAGE);
    return true;
  } catch {
    return false;
  }
}

/** A rerun is needed under any runtime but Bun, and only when there is a package to run. */
export function needsBun(isBun: boolean = process.versions["bun"] !== undefined, installed: () => boolean = extensionCliInstalled): boolean {
  return !isBun && installed();
}

/** The arguments given to `bun`: no `.env`, no `bunfig.toml`, then this same script and what was typed. */
export function bunArguments(script: string, argv: readonly string[]): string[] {
  return [`--env-file=${devNull}`, `--config=${devNull}`, script, ...argv];
}

/** Starts this command again under `bun` from PATH and answers with its exit code. */
export function rerunUnderBun(argv: readonly string[], script: string = process.argv[1]!, bun = "bun"): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(bun, bunArguments(script, argv), { stdio: "inherit" });
    // The child does its own cleanup, so this process stays until the child is gone. At a terminal, Ctrl-C reaches the child
    // directly, and a second copy could cut its cleanup short. Without one, a signal comes to this process only: pass it on.
    const atTerminal = process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY;
    const pass = (signal: NodeJS.Signals): void => { child.kill(signal); };
    const interrupt = (signal: NodeJS.Signals): void => { if (!atTerminal) pass(signal); };
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", pass);
    process.on("SIGHUP", pass);
    const done = (): void => {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", pass);
      process.off("SIGHUP", pass);
    };
    child.once("error", (e: NodeJS.ErrnoException) => {
      done();
      reject(new KError({
        code: "CLI_EXT_BUN_REQUIRED",
        message: e.code === "ENOENT"
          ? `This command runs ${EXTENSION_CLI_PACKAGE}, which needs Bun, and Bun is not installed or not on PATH.`
          : `This command runs ${EXTENSION_CLI_PACKAGE} under Bun, and Bun could not be started: ${e.message}`,
        context: { package: EXTENSION_CLI_PACKAGE },
        recommendation: "Install Bun (https://bun.sh) and run the command again. The other k9o commands do not need it.",
      }));
    });
    child.once("exit", (code, signal) => {
      done();
      resolve(code ?? 128 + (signal === null ? 1 : constants.signals[signal]));
    });
  });
}
