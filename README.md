# @k9o/cli

The official command line for [Kilimanjaro](#106-about-kilimanjaro).
The `k9o` command line: sign in, manage projects, apply migrations, deploy functions, read and follow the audit log, work with datasets, and publish to and tail streams.

## Contents

**A. Get started**

1. [Links](#1-links)
2. [Install](#2-install)
3. [Choose the right package](#3-choose-the-right-package)
4. [Quick start](#4-quick-start)

**B. Sign in and choose a project**

5. [Sign in](#5-sign-in)
6. [Keyless sign-in from CI](#6-keyless-sign-in-from-ci)
7. [Choose a project](#7-choose-a-project)

**C. Use the CLI**

8. [Run a command](#8-run-a-command)
9. [Read output and exit codes](#9-read-output-and-exit-codes)

**D. Reference**

10. [Appendix](#10-appendix)
    - 10.1 [Command reference](#101-command-reference)
    - 10.2 [Global flags](#102-global-flags)
    - 10.3 [Environment variables](#103-environment-variables)
    - 10.4 [Exit codes](#104-exit-codes)
    - 10.5 [Command manifest](#105-command-manifest)
    - 10.6 [About Kilimanjaro](#106-about-kilimanjaro)
11. [License](#11-license)

## A. Get started

### 1. Links

- Website: <https://kilimanjaro.dev>
- Documentation / Developer Hub: <https://docs.kilimanjaro.dev>
- Open source
  - Platform: <https://github.com/k9o-platform>
  - Community: <https://github.com/k9o-community>

[↑ Back to Contents](#contents)

### 2. Install

```bash
npm install -g @k9o/cli
```

Bun works too: `bun add -g @k9o/cli`.

- Requires Node.js or Bun.
- The [local stack commands](#local-development-stack-k9o-stack) also need Docker and a `k9o-core` checkout.
- Signing in with `k9o login` needs a person: to approve in the Console, or at the terminal for a password. In CI, use an API token or the [keyless workload exchange](#6-keyless-sign-in-from-ci), and know that the exchanged token has no project grants yet, so project commands are refused.
- `k9o rollups reattest` needs a signed-in person: an API token is refused with exit 67.

Check the install:

```bash
k9o --version
```

```text
k9o/1.6.0 api/v2
```

[↑ Back to Contents](#contents)

### 3. Choose the right package

| Package | Use it when you are… | Registry | Source |
| --- | --- | --- | --- |
| `@k9o/core` | Building a backend service that uses the platform's data, compute, governance and control features. | [npm](https://www.npmjs.com/package/@k9o/core) | [sdk-typescript](https://github.com/k9o-platform/sdk-typescript) |
| `@k9o/gate` | Implementing sign-up, sign-in, sessions, federation and end-user identity, or verifying a Gate token. | [npm](https://www.npmjs.com/package/@k9o/gate) | [sdk-gate-typescript](https://github.com/k9o-platform/sdk-gate-typescript) |
| `@k9o/kibo` | Keeping secrets in the vault, or encrypting and decrypting with a key you hold. | [npm](https://www.npmjs.com/package/@k9o/kibo) | [sdk-kibo-typescript](https://github.com/k9o-platform/sdk-kibo-typescript) |
| `@k9o/barbican` | Checking model input and redacting model output on your own machine, with no account. | [npm](https://www.npmjs.com/package/@k9o/barbican) | [sdk-barbican-typescript](https://github.com/k9o-platform/sdk-barbican-typescript) |
| `@k9o/cli` | Operating projects from a terminal or CI: migrations, functions, sign-in providers and secrets. | [npm](https://www.npmjs.com/package/@k9o/cli) | [k9o-cli](https://github.com/k9o-platform/k9o-cli) |

`@k9o/core` also exposes Gate as `k9o.gate` and the vault as `k9o.kibo.vault`.

[↑ Back to Contents](#contents)

### 4. Quick start

The examples use an organization `acme` with a project `member-portal`.

```bash
k9o login --org acme --project member-portal
k9o whoami
```

```text
Signed in as me@acme.com (usr_...) on org=acme project=member-portal (profile=default)
me@acme.com (usr_...) on org=acme project=member-portal (profile=default)
```

See the [command reference](#101-command-reference) for everything else you can run. To try the platform on your own machine, see the [local development stack](#local-development-stack-k9o-stack).

[↑ Back to Contents](#contents)

## B. Sign in and choose a project

### 5. Sign in

`k9o login` signs you in as an operator, not as a project end user. It saves the session in `~/.k9o/credentials` (mode `0600`).
Every other command uses it.

**Browser sign-in**

- By default `k9o login` signs you in through the browser.
- It prints a short code and the Console address and opens the address when it can (not in CI, with no terminal, or with `--no-browser` / `K9O_NO_BROWSER=1`).
- Type the code in the Console and approve; the CLI collects the session.
- Your Console sign-in and its MFA step do the approval, so the CLI asks for no password and no authenticator code.
- The code expires after a few minutes, and Ctrl-C cancels without saving anything.

**Password sign-in**

- `k9o login --method password` signs in with your email and password instead.
- They are prompted for when you leave them out.
- The password is never echoed, and there is no `--password` flag: set `K9O_PASSWORD` in a script.
- With `--method password`, if your organization requires MFA you are asked for an authenticator code. Enroll an authenticator in the Console first.

**Choosing the method**

- Without `--method` (or `K9O_LOGIN_METHOD`), `--email`, `--mfa-code` or `K9O_PASSWORD` select password sign-in, so a script that sets them keeps working.
- `--email` and `--mfa-code` are refused with `--method device`.

**Organization, project and sign-out**

- `--org` picks your organization. `--project` is optional and sets the active project.
- `k9o logout` clears the saved session.

```bash
k9o login --org acme
```

```text
To sign in, open https://console.example.com/device
and enter this code:

    BCDF-GHJK

Waiting for approval (the code expires in 10 minutes). Press Ctrl-C to cancel.
Signed in as me@acme.com (usr_...) on org=acme (no active project; run `k9o project set-active <slug>`) (profile=default)
```

For a custom host, add `--base-url` with the apex or the full organization host. With the full organization host (`https://<org>.<api host>`) you do not need `--org`: the CLI takes the org from the host, and refuses an `--org` that names a different one.

```bash
k9o login --base-url https://platform.example.com --org acme
```

Each setting also has an environment variable. See [environment variables](#103-environment-variables).

#### Scripts and CI

Give the MFA code at the prompt, on stdin with `--mfa-code -`, or in `K9O_MFA_CODE`. A code given as the flag's value (`--mfa-code 123456`) is refused: it would show in shell history and the process list.
For CI, skip the login and use a service token. It takes precedence over a saved login.

```bash
K9O_SERVICE_TOKEN=... K9O_ORG=acme K9O_PROJECT=member-portal k9o migration apply migrations.json
```

#### Several identities

Log in under different profiles to keep them side by side, for example one per environment.

```bash
k9o login --profile staging --org acme --project member-portal
k9o project set-active member-portal --profile staging
k9o whoami --profile staging
```

#### Where credentials live

- `k9o login` writes the session to `~/.k9o/credentials` (mode `0600`), one entry per profile. Anyone who can read your home directory can use it, so do not log in on a shared machine.
- `k9o logout` removes the profile from that file on this machine. It does not revoke the session at the gateway.
- On a CI runner, a container or any build agent that is thrown away, do not log in. Use a service token from the environment, or [keyless sign-in](#6-keyless-sign-in-from-ci), which keeps its token in memory only and writes nothing to disk.

#### Session limits

Your organization sets one operator session policy, and a `k9o login` session follows it:

| Setting | Default | Range |
| --- | --- | --- |
| Inactivity before the session ends | 30 minutes | 5 minutes to 24 hours |
| Maximum session length | 12 hours | 15 minutes to 30 days |
| Live sessions per person | 10 | 1 to 50 |

- Inactivity is measured when the CLI refreshes its access token, not at each command, so it holds to within 15 minutes, the access-token lifetime.
- A new sign-in past the session limit ends your oldest live sessions. It does not refuse the new one, so signing in on another machine or in the Console can end the session on this one.
- When a session has ended, the next command exits with code 74. Run `k9o login` again.
- A personal access token and a service token are not sessions. None of these limits apply to them.

[↑ Back to Contents](#contents)

### 6. Keyless sign-in from CI

A CI job can sign in with no stored secret. The CLI takes the OIDC token your CI provider issues to the job, exchanges it at the
gateway for a short-lived platform token, and uses that token for the rest of the run. The token lives in memory only.
Nothing is written to disk.

1. Register a federated workload (`swi_...`) in the project and set its trust config to your CI provider's issuer, audience and claims.
2. Give the CLI the workload id, the org, the project, and a token source.

| Setting | Flag | Environment variable |
|---|---|---|
| Workload id (`swi_...`) | `--workload-id` | `K9O_WORKLOAD_ID` |
| Label for the run (optional) | `--workload-tag` | `K9O_WORKLOAD_TAG` |
| OIDC token from a file | `--oidc-token-file` | |
| OIDC token | | `K9O_OIDC_TOKEN` |
| Audience to request on GitHub Actions | `--oidc-audience` | `K9O_OIDC_AUDIENCE` |

The token comes from `--oidc-token-file`, then `K9O_OIDC_TOKEN`, then the GitHub Actions token endpoint. The last needs an audience
and `permissions: id-token: write` on the job.

`ACTIONS_ID_TOKEN_REQUEST_URL` must be `https://` unless its host is loopback. A plain `http://` URL to any other host is
refused with `K9O_INVALID_FIELD_VALUE` before the request is sent, and `K9O_ALLOW_INSECURE_HTTP` does not change that: the
request carries the runner's request token, and the answer is a token that anyone who reads it can exchange. A redirect
to another origin, or to plain http, is refused with `K9O_REDIRECT_REFUSED`; so is a redirect to another origin on the
workload token exchange.

```yaml
permissions:
  id-token: write
steps:
  - run: k9o whoami
    env:
      K9O_WORKLOAD_ID: swi_abc123
      K9O_ORG: acme
      K9O_PROJECT: member-portal
      K9O_OIDC_AUDIENCE: https://acme.example
```

```text
federated workload swi_abc123 on org=acme project=member-portal, token valid for 900s
```

#### A key-bound workload

A workload registered with its own P-256 key (and no federation trust) signs in with that key instead of an external token. The CLI
proves the key with a DPoP proof at the token route, sends no external token, and proves the same key again on every request. Give
it the path of the private key (a PEM or JWK file); the key is read from the file and never printed. It must be the key the
workload was registered with, and it must be P-256.

| Setting | Flag | Environment variable |
|---|---|---|
| Workload id (`swi_...`) | `--workload-id` | `K9O_WORKLOAD_ID` |
| Private key file (PEM or JWK, P-256) | `--workload-key` | `K9O_WORKLOAD_KEY` |

```bash
K9O_WORKLOAD_ID=swi_abc123 K9O_ORG=acme K9O_PROJECT=member-portal K9O_WORKLOAD_KEY=./workload-key.pem k9o whoami
```

```text
key-bound workload swi_abc123 on org=acme project=member-portal, token valid for 900s
```

The key file picks the branch. Do not set an OIDC token source (`--oidc-token-file`, `--oidc-audience`, `K9O_OIDC_TOKEN`,
`K9O_OIDC_AUDIENCE`) with it: the CLI refuses both together before any request, and refuses an Ed25519 or RSA key.

Workload sign-in, with a key or with an OIDC token, needs an `https` base URL. Plain `http` is allowed only for `localhost`, `127.0.0.1`, `[::1]` and `*.localhost`; any other `http` host is refused before a token is read or a request is sent, because over plain http an external OIDC token would travel in clear. If the key file is readable by group or others the CLI prints one warning on stderr and carries on; restrict it with `chmod 600` where you can (Kubernetes mounts secrets as `0644` by default).

The exchanged token acts as the workload, not as a person. It can deploy and manage functions, run migrations and read or
write storage objects, as far as the IAM policy bound to the workload allows. An admin binds a policy to the workload
(`POST /@<project>/iam-policies/<policyId>/bindings` with `principalType: "workload"`), and a binding that widens what the
workload may do waits for a second admin's approval. Until a policy is bound, every command is refused. `k9o whoami` shows
the exchange worked. Other commands refuse a workload token; use `K9O_SERVICE_TOKEN` for those.

[↑ Back to Contents](#contents)

### 7. Choose a project

Project-scoped commands need a project. The first one found is used:

- The `--project` flag.
- The `K9O_PROJECT` environment variable.
- The active project saved on the profile.

Save an active project once:

```bash
k9o project set-active member-portal
```

If none is set, the command exits with code 65. See [exit codes](#104-exit-codes).

[↑ Back to Contents](#contents)

## C. Use the CLI

### 8. Run a command

Commands are grouped: `k9o <group> <subcommand>`. List the groups, or the subcommands of one group:

```bash
k9o --help
k9o migration --help
```

Apply a migration from a JSON or YAML file shaped like `{ "migrations": [{ "version", "slug", "up", "down" }] }`. The file uses the gateway's wire keys (`create_table`, `primary_key`, `not_null`, `gate_scope`), not the camelCase names of the `@k9o/core` types, and is sent as written:

```bash
k9o migration apply migrations.json
```

```text
Applied 1 migration(s):
  1  create-tasks
```

The same kind of file as YAML, `k9o migration apply migrations.yaml`:

```yaml
migrations:
  - version: 1
    slug: create-tasks
    up:
      - create_table:
          name: tasks
          columns:
            - { name: id, type: text, primary_key: true }
            - { name: title, type: text, not_null: true }
    down:
      - drop_table: tasks
```

`k9o migration` and `k9o policy` decide by what the file holds, not by its name:

- YAML is read by the YAML 1.2 rules. Write `true` or `false` for a boolean: `yes`, `no`, `on` and `off` are strings, and so is a date.
- Comments, anchors and `<<` merges work. The gateway receives the resulting JSON.
- A key written twice, more than one document in a file (`---`), an unknown tag, and a number JSON cannot carry are refused before anything is sent.

List the projects you can access:

```bash
k9o project list
```

```text
Projects:
  member-portal                   Member Portal                             PLATFORM_MANAGED   de01    prj_01j9x2k4m7
```

`k9o function invoke add-numbers --payload '{"x": 1, "y": 2}'` runs a deployed function and prints its result as JSON.

Publish an event to a stream, then follow the stream:

```bash
k9o stream publish orders --data '{"id":1,"total":42}' --subject eu.new
k9o stream tail orders --from 0
```

```text
Accepted 19 bytes on k9o.de01.acme.prj_01j9x2k4m7.user.pstr_01j9x2k5q1.eu.new
1  2026-10-26T10:00:01.000Z  eu.new  {"id":1,"total":42}
```

`tail` keeps running until you press Ctrl-C.

Read your data with SQL or full-text search. Rows print one JSON object per line:

```bash
k9o query "SELECT id, title FROM tasks WHERE done = :done" --params '{"done":false}'
k9o search articles --column body --q "climate resilience" --limit 5
```

```text
{"id":"tsk_01j9x6","title":"Write the README"}
{"id":"art_01j9x7","title":"Planning for flood risk","body":"..."}
```

Review changes waiting for approval, and list the project's collections:

```bash
k9o approvals list --status pending_approval
k9o schema collections --limit 2
```

```text
Pending changes:
  apr_01j9x3                pending_approval  update  orders                    usr_01j9x1  2026-10-26T10:00:00.000Z
Collections:
  orders                              120 rows    8 cols    3 idx  add_orders
  tasks                                14 rows    4 cols    1 idx  create-tasks
More: --cursor dGFza3M
```

Reject a change (a reason is required):

```bash
k9o approvals reject apr_01j9x3 --reason "duplicate"
```

```text
Rejected. Change apr_01j9x3
  status: rejected
  update on orders (rec_01j9x2)
  proposed by: usr_01j9x1
  created: 2026-10-26T10:00:00.000Z
  decided by: usr_01j9x8 at 2026-10-26T10:05:00.000Z
  reason: duplicate
```

Queue a write for approval instead of applying it, then see it in the queue:

```bash
k9o data insert orders --data '{"id":"o-1","total":42}' --require-approval
```

```text
Queued for approval: apr_5oLshD2MVT27 (insert on orders).
Nothing was written yet. Decide it with: k9o approvals approve apr_5oLshD2MVT27 | k9o approvals reject apr_5oLshD2MVT27 --reason <text>
```

Give an end user a role, and take it away again:

```bash
k9o end-user role-grant grant --end-user eu_YmGE3Z6nkv5i --role billing-manager
k9o end-user role-grant revoke eurg_AbCdEf123456
```

```text
Granted. eurg_AbCdEf123456  eu_YmGE3Z6nkv5i  billing-manager  granted 2026-10-26T17:59:56.815Z by usr_01j9x1
Revoked eurg_AbCdEf123456 at 2026-10-26T18:00:00.000Z.
```

Full list: [command reference](#101-command-reference). Flags that work everywhere: [global flags](#102-global-flags).

[↑ Back to Contents](#contents)

### 9. Read output and exit codes

Human output is for people. Use `--output json` in scripts and CI.

```bash
k9o whoami --output json
```

```json
{
  "data": {
    "profile": "default",
    "userId": "usr_...",
    "email": "me@acme.com",
    "orgSlug": "acme",
    "activeProjectSlug": "member-portal",
    "baseUrl": "https://acme.api.k9o.dev"
  },
  "meta": {}
}
```

Failures go to stderr and set the exit code. With `--output json` stderr holds `{ code, message, context, recommendation }`, plus `retryAfterSec` when the gateway asks you to wait. Keys inside `context` are the gateway's own (`context.step_up`, `context.retry_after_sec`). `recommendation` is always text or `null`; when the gateway sends it as an object, the CLI prints its action text.

```bash
k9o whoami --profile missing
```

```text
[UNAUTHENTICATED] No credentials for profile "missing". Run `k9o login` first.
→ k9o login --org <slug>   (or set K9O_SERVICE_TOKEN for CI)
```

The most useful codes:

| Exit code | Meaning |
|---|---|
| 0 | Success |
| 2 | Usage error |
| 65 | Missing project or organization |
| 66 | Not signed in |

All of them are in [exit codes](#104-exit-codes).

[↑ Back to Contents](#contents)

## D. Reference

### 10. Appendix

#### 10.1 Command reference

Run `k9o <group> --help` for the same list in your terminal.

##### Session

| Command | What it does |
|---|---|
| `k9o login` | Sign in as an operator and save the session |
| `k9o logout` | Clear the saved session |
| `k9o whoami` | Print the active identity |
| `k9o init` | Guided setup: sign in and pick an active project |

| `login` flag | Meaning |
|---|---|
| `--org`, `--project`, `--base-url` | Organization, optional active project, custom host |
| `--method device\|password` | How to sign in: `device` (browser, the default) or `password` (env `K9O_LOGIN_METHOD`) |
| `--no-browser` | Print the code and address without opening a browser (env `K9O_NO_BROWSER=1`) |
| `--email` | Password sign-in: skip the email prompt |
| `--mfa-code -` | Password sign-in: read the authenticator code from stdin. A code as the flag's value is refused |

##### Projects: `k9o project`

| Command | What it does |
|---|---|
| `list` | List projects you can access |
| `create <slug>` | Create a project |
| `get <slug>` | Show one project |
| `set-active <slug>` | Make it the active project for this profile |

| `create` flag | Meaning |
|---|---|
| `--name <text>` | Display name; defaults to the slug |
| `--region <code>` | Platform region, such as `de01` |
| `--custody-mode` | `PLATFORM_MANAGED`, `SKR`, `BYOK` or `HYOK` |

##### Migrations: `k9o migration`

| Command | What it does |
|---|---|
| `list` | List applied migrations (alias `status`) |
| `apply <file>` | Apply migrations from a JSON or YAML file |
| `pending` | List queued migrations |
| `apply-pending <pendingId>` | Apply a queued migration |

##### Auth migrations: `k9o auth-migration`

Move end users from Auth0, Clerk, Firebase, Supabase or Stytch onto the project.

| Command | What it does |
|---|---|
| `create --credential-role <role> --password-handling <mode>` | Register a run (`hash_import` or `reset`; optional `--hash-expires-in-days`, `--rollback-retention-days`). Needs the migration extension's plugin token |
| `get <run-id>` | Show a run |
| `users <run-id> --file <path\|->` | Create the run's end users from `{"users":[{"sourceId","email"}]}`. Needs the migration extension's plugin token |
| `hash-parameters <run-id> --file <path\|->` | Enter Firebase's hash parameters from JSON (the signer key by its `kibo://` reference) |
| `secrets <run-id> --file <path\|->` | Upload the vendor's export (`--type csv\|json` for stdin, `--no-browser`); prints counts only |
| `rollback <run-id>` | Roll back to the source; the first call asks for approval (`--no-browser`; two browser approvals, see below) |
| `finalize <run-id>` | Delete the rollback snapshot |
| `end <run-id>` | End the migration: unused hashes, the snapshot and the signer key are deleted |

**Inputs**

- Hash parameters and exports are read from a file or stdin, never from a flag or an argument, so they stay out of shell history; a flag that would carry one is refused before anything is sent.

**Step-up**

- `secrets` and `rollback` need a fresh step-up.
- For a person it is approved in the browser, as for `k9o keys rotate` (see [Keys](#keys-k9o-keys)): the CLI prints the Console address and a code, you type the code there and approve with your passkey, and the CLI sends the call once with that approval.
- An approval covers one run and one call and is used up by it, whatever the answer; if the call is then refused or fails, run the command again for a new approval.

**Rollback**

- `rollback` takes two approvals by design: the first call requests the rollback and then waits for another admin's approval, and the call that pushes it (run again after that, possibly hours later) needs a browser approval of its own.

**Flags**

- `--no-browser` prints the address and code without opening a browser.
- `--step-up-proof-cmd` is for workload sessions only, as for `k9o keys rotate`.

##### Functions: `k9o function`

Sandbox functions run in a [Firelock](https://firelock-sandbox.github.io/) microVM sandbox.

| Command | What it does |
|---|---|
| `deploy [<manifest.json>]` | Upload an artifact and deploy a function |
| `list` | List deployed functions |
| `get <name>` | Show one function |
| `invoke <name>` | Run it (`--payload <json>` or `--payload-file <path>`) |
| `delete <name>` | Retire a function; the name is reusable after 24 hours |

| `deploy` flag | Meaning |
|---|---|
| `--name`, `--version` | Function name and version label |
| `--runtime` | `bun` (the Bun guest), `rust`, `go` and `zig` (the Wasmtime guest, for anything that compiles to WASI): deployable now, as a `.tar` image. `tinygo`, `assemblyscript`, `c` and `cpp` are accepted labels but not deployable yet, and the CLI refuses them before any request. Any other value is refused |
| `--tier` | `sandbox`, the only tier (a `.tar` artifact, up to 256 MiB). Functions run in Firelock, the sandbox. Any other value, `gateway` included, is refused |
| `--packaging` | `bundle` or `image`: how the code ships. `bun` defaults to `bundle` (ONE JavaScript file, UTF-8, not empty, up to 32 MiB; assets and native modules cannot ride in it) and always sends the value, so a bun image deploy sends `image`. `rust`, `go` and `zig` are always images: `bundle` is refused before any request, and `image` is sent only when you pass it. The gateway tier takes no packaging |
| `--artifact <file>` | Upload this file as the artifact. For `bun`: a `.ts` entry is built to one file with `bun build --target=bun` (Bun on PATH) in a temporary directory that is removed afterwards, and uploaded as a bundle; a `.js` file is uploaded as it is; a `.tar` is an image. A `.wasm` file is refused before upload. For an image the converter reads only the OCI layout, so the archive needs a root `index.json` with exactly one manifest whose `org.opencontainers.image.ref.name` is `latest` (`docker save` from Docker 25 or later writes one for an image tagged `latest`, as does `docker buildx build --output type=oci,dest=fn.tar`). A readable tar with no `index.json` (an older `docker save`, which writes only `manifest.json`), or with none or more than one `latest`, is refused before any request. Any other file under `--packaging image` is sent as it is and the gateway decides |
| `--artifact-key <key>` | Use an artifact you already uploaded; not with `--artifact` |
| `--description <text>` | Optional description |

Flags override the same fields in the manifest file.

```bash
k9o function deploy --name my-fn --runtime bun --tier sandbox --version 1 --artifact ./src/main.ts
```

```text
Function my-fn (fn_...) — runtime=bun tier=sandbox status=active
```

The archive is converted after the deploy call. If the converter refuses it, the function ends at status `error`, and `k9o function get <name>` shows the reason (the gateway's `errorDetail`) beside the status, in text and in `--output json`. A deploy answer that already has status `error` prints the reason too.

##### Function triggers: `k9o function trigger`

An event trigger runs a function when a record is inserted, updated, deleted or upserted in a collection. Needs the project admin role.

| Command | What it does |
|---|---|
| `list <function>` | List the function's triggers, newest first |
| `create <function>` | Create a trigger |
| `update <function> <trigger-id>` | Change a trigger |
| `delete <function> <trigger-id>` | Delete a trigger |

| Flag | Used by | Meaning |
|---|---|---|
| `--collection <name>` | create | An existing collection (letters, digits, underscores) |
| `--events <list>` | create, update | 1 to 4 of `insert`, `update`, `delete`, `upsert`, comma-separated. On update it replaces the list |
| `--filter <json\|@file\|->` | create, update | A predicate object, for example `'{"eq":["resource.status","paid"]}'`. Without it the trigger fires on every event |
| `--clear-filter` | update | Remove the filter |
| `--disabled` | create | Create the trigger switched off |
| `--enable`, `--disable` | update | Switch the trigger on or off |
| `--log-ok-invocations` | create, update | Record successful runs too (`--no-log-ok-invocations` turns it off on update) |

```bash
k9o function trigger create notify --collection orders --events insert,update
k9o function trigger delete notify 0b8f6a52-3f0e-4c8e-9a47-5d2b0f1c7e11
```

```text
Created trigger on notify:
  0b8f6a52-3f0e-4c8e-9a47-5d2b0f1c7e11  enabled   orders                    insert,update
Deleted trigger 0b8f6a52-3f0e-4c8e-9a47-5d2b0f1c7e11 from notify.
```

- `update` needs at least one flag. The collection cannot be changed. Deleting a trigger twice is an error.
- For triggers on a timetable use [`k9o schedule`](#schedules-k9o-schedule).

###### What the function receives

The function is called with this JSON payload:

```json
{
  "event": "update",
  "collection": "orders",
  "record": { "id": "ord_1", "status": "paid" },
  "record_old": { "id": "ord_1", "status": "open" },
  "project_id": "proj_a1b2c3",
  "triggered_at": "2026-10-27T09:14:03.512Z",
  "event_id": "evt_7f3c9d2e"
}
```

- `event` is the operation name: `insert`, `update`, `delete` or `upsert` (an upsert is reported as the insert or update as applied).
- On `insert`, `record` is the new row and `record_old` is `null`. On `update`, both rows are set. On `delete`, `record` is `null` and `record_old` is the deleted row.
- `record` and `record_old` are redacted as for a read with no reveal: columns flagged for reveal are redacted, and encrypted columns appear as the redacted marker.
- `triggered_at` is the time the change was committed, not the time of the delivery attempt.
- `event_id` is unique per delivery. Delivery is at-least-once, so the function must dedupe on `event_id`.

##### Streams: `k9o stream`

| Command | What it does |
|---|---|
| `create --name <text> --max-bytes <size>` | Create a stream (project admin) |
| `list` | List the project's streams |
| `get <slug>` | Show one stream |
| `delete <slug>` | Retire a stream (project admin) |
| `publish <slug> --data <json\|@file\|->` | Append an event (project admin); `-` reads stdin |
| `tail <slug>` | Follow a stream live until interrupted (project admin or auditor) |
| `replay <slug>` | Read a bounded range once (project admin or auditor) |

| Flag | Used by | Meaning |
|---|---|---|
| `--max-bytes <size>` | create | At least 10 MiB (10485760 bytes) and at most 64 GiB: bytes, or a size like `10MiB` or `4GiB` |
| `--retention <time>` | create | Whole hours, at least 1 hour: seconds, or `24h`, `7d`; default 24 hours |
| `--subject <suffix>` | publish | Up to 8 dot-separated tokens of `[a-z0-9_-]` |
| `--from <sequence>` | tail, replay | Start after this sequence |
| `--until <sequence>` | replay | Stop at this sequence |
| `--limit <n>` | replay | 1 to 10000; default 100 |
| `--count <n>` | tail | Stop after this many events |

- With `--output json`, `tail` prints one JSON event per line.
- `tail` reopens its connection by itself from the last sequence it printed.
- A `K9O_STREAM_UNAVAILABLE` error means streams are not available in that deployment yet.

##### Query and search: `k9o query` and `k9o search`

| Command | What it does |
|---|---|
| `query <sql\|->` | Run one read-only SQL statement; `-` reads it from stdin |
| `query --file <path\|->` | Read the statement from a file |
| `search <collection> --column <name> --q <text>` | Full-text search one text column, best match first |

| Flag | Used by | Meaning |
|---|---|---|
| `--params <json>` | query | A JSON array (positional `$1`, `$2`) or object (named `:name`); values are strings, numbers, booleans or null |
| `--limit <n>` | query | The most rows to return, 1 to 10000 (default 1000) |
| `--timeout <seconds>` | query | The statement timeout in seconds (default 60; the gateway sets the maximum) |
| `--language <name>` | search | Text-search configuration; default `english` |
| `--type plain\|phrase\|websearch` | search | Query syntax; default `plain` |
| `--limit <n>`, `--cursor <c>` | search | Page size and the cursor of the next page |

- Raw SQL is read-only and takes one statement per call. It needs the project-editor role.
- Rows print one JSON object per line; with `--output json` you get the whole result, `meta` included and unchanged.
- When the result was cut short, one line follows the rows on stderr. If the row cap was reached it reads `Truncated at <limit> rows. Add LIMIT or a narrower WHERE, or raise --limit (max 10000).`
  If the response size cap was reached it reads `Truncated: the response size cap was reached after <n> rows. Select fewer columns or add a narrower WHERE.` With `--output json` nothing extra is printed; read `meta.truncated` and `meta.truncatedBy`.
- A query that runs past its timeout prints the message and hint (`K9O_QUERY_TIMEOUT`) and exits non-zero.

##### Vector search: `k9o vectors`

Stores embeddings you computed yourself and finds the nearest ones. The vector travels in the request body, so real embeddings of any common size work. A vector collection's name starts with `_`.

| Command | What it does |
|---|---|
| `nearest <collection>` | The rows nearest to a vector, closest first |
| `upsert <collection>` | Insert or overwrite 1 to 1000 rows; the first upsert creates the collection and fixes its dimension |

| Flag | Used by | Meaning |
|---|---|---|
| `--vector <json>` | nearest | The query vector as a JSON array of numbers (1 to 16000) |
| `--vector-file <path\|->` | nearest | The same, read from a file or from stdin |
| `--top-k <n>` | nearest | 1 to 1000 results (default 10) |
| `--min-score <x>` | nearest | Drop results scoring below this |
| `--metric <m>` | nearest | `cosine` (default), `euclidean` or `dot` |
| `--filters <json>` | nearest | Equality filters on `id`, `content_hash`, `source.<key>` and `metadata.<key>` |
| `--rows <json>` | upsert | A JSON array of rows: `vector` and `_source` (`handle`, `chunkIndex`) required; `id`, `text`, `metadata`, `subjectIds` optional |
| `--rows-file <path\|->` | upsert | The same, read from a file or from stdin |

```bash
k9o vectors upsert _notes --rows '[{"id":"n1","vector":[1,0,0],"_source":{"handle":"intro","chunkIndex":0},"text":"x axis","subjectIds":["eu_abc123"]}]'
k9o vectors nearest _notes --vector '[1,0,0]' --top-k 2
```

```text
Upserted 1 row in _notes.
Nearest in _notes:
  1.0000  n1  intro#0  x axis
```

- Each row needs `subjectIds` (one end-user id, `["eu_..."]`) unless the collection was declared shared.
- Searching a collection that was never upserted exits non-zero with `K9O_COLLECTION_NOT_FOUND`. With `--output json` you get the whole result, including `results[].score`, `text`, `metadata`, `contentHash`, `model` and `chunk`.

##### Metadata: `k9o metadata`

Filters, searches and finds the nearest rows over columns you declare on a collection. Declare the columns first; `set` writes declared columns only, and the other commands read declared columns only. The columns must already exist on the collection. Column names are sent as `metadata.<name>`; the prefix is added when you leave it out.

| Command | What it does |
|---|---|
| `index declare <collection>` | Declare the columns, replacing the previous declaration (`[]` clears it) |
| `index get <collection>` | Show the declared columns |
| `set <collection> <id>` | Write declared columns of one record |
| `filter` | Rows whose declared columns meet a condition |
| `search` | Full-text search of a declared text column |
| `nearest` | The rows nearest to an embedding, closest first |

| Flag | Used by | Meaning |
|---|---|---|
| `--columns <json>` | index declare | A JSON array of `{ column, indexed? }`: at most 64, no `id`, no repeats. The gateway refuses a key it does not declare in these objects (400, reason `unknown_field`). |
| `--set <json>` | set | A JSON object of declared columns (inline, `@file`, or `-` for stdin) |
| `--surface <s>` | filter, search, nearest | `collection:<name>`, `telemetry:<event-prefix>` or `storage:<bucket>`; `filter` takes a comma-separated list; `search` and `nearest` take a collection only |
| `--where <json>` | filter, nearest | A JSON array of `{ field, op, value }`; `op` is `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `startsWith`, `endsWith`, `in` or `notIn`. The gateway refuses a key it does not declare in these objects (400, reason `unknown_field`). |
| `--limit <n>` | filter, search | 1 to 1000 (default 100 for `filter`, 50 for `search`) |
| `--cursor <c>` | filter | The cursor printed by the previous page; needs exactly one surface |
| `--field <column>`, `--q <text>` | search | The text column and the words to look for |
| `--column <column>` | nearest | The declared vector column |
| `--embedding <json>` | nearest | The query embedding as a JSON array of numbers |
| `--embedding-file <path\|->` | nearest | The same, read from a file or from stdin |
| `--k <n>`, `--metric <m>` | nearest | 1 to 1000 results (default 10); `cosine` (default), `euclidean` or `dot` |

```bash
k9o metadata index declare posts --columns '[{"column":"title"},{"column":"body"},{"column":"priority"},{"column":"embedding"}]'
k9o metadata set posts p1 --set '{"title":"Quarterly report","body":"Finance review","priority":3,"embedding":"[1,0,0]"}'
k9o metadata filter --surface collection:posts --where '[{"field":"priority","op":"gte","value":2}]'
k9o metadata search --surface collection:posts --field body --q finance
k9o metadata nearest --surface collection:posts --column embedding --embedding '[1,0,0]' --k 3
```

```text
Declared columns on posts:
  title
  body
  priority
  embedding
Updated posts/p1: {"id":"p1","title":"Quarterly report","body":"Finance review","priority":3,"embedding":"[1,0,0]","_k9o_deleted_at":null,"_k9o_purge_after":null}
  collection:posts  p1  {"body":"Finance review","embedding":"[1,0,0]","priority":3,"title":"Quarterly report"}
  collection:posts  p1  {"body":"Finance review","embedding":"[1,0,0]","priority":3,"title":"Quarterly report"}
  collection:posts  p1  {"body":"Finance review","embedding":"[1,0,0]","priority":3,"title":"Quarterly report"}
```

The collection must already have the four columns (`embedding` is a `vector(3)` column) and a record `p1`. The declared columns print in the order you gave them; a row's `metadata` lists them alphabetically.

- `filter` ends with `More: --cursor <c>` when another page exists. `search` returns the first page only, and `nearest` at most 50 rows with no score. With `--output json` you get the whole `{data, meta}`.
- A `storage:` surface exits non-zero with `K9O_NOT_IMPLEMENTED`; more than 10000 rows exit with `K9O_QUERY_RESULT_TOO_LARGE`; an undeclared column exits with `K9O_METADATA_FIELD_NOT_INDEXED`.
- Following changes live is an SDK feature (`client.metadata.subscribe` in `@k9o/core`).

##### Records: `k9o data`

| Command | What it does |
|---|---|
| `insert <collection> --data <json>` | Insert one record |
| `update <collection> <id> --data <json>` | Change one record; `--data` is the patch |
| `delete <collection> <id>` | Delete one record |

| Flag | Used by | Meaning |
|---|---|---|
| `--data <json\|@file\|->` | insert, update | A JSON object: inline, from a file, or `-` for stdin |
| `--require-approval` | insert, update, delete | Queue the write for approval instead of applying it |

- With `--require-approval` the command prints the change id (`apr_...`). Nothing is written until it is approved with `k9o approvals approve <id>`.
- What a write does depends on the matching approval policy:

| Matching policy | Without `--require-approval` | With `--require-approval` |
|---|---|---|
| none | applied | queued |
| `queue` | queued | queued |
| `auto_approve` | applied | applied (not queued) |
| cannot be evaluated | queued | queued |

- With `--output json` the result is the `{data, meta}` answer, with camelCase names: a queued change has `data.status` `pending_approval` and `meta.approval.status`.
- Bulk writes and upserts do not take the flag. An end user cannot queue a write.

##### Approvals: `k9o approvals`

| Command | What it does |
|---|---|
| `list` | List pending changes, newest first, one page at a time |
| `get <id>` | Show one change |
| `approve <id>` | Approve a change |
| `reject <id> --reason <text>` | Reject a change (reason required) |
| `bulk --action approve\|reject --criteria '<json>'` | Decide every pending change matching a predicate |
| `comment <id> --body <text> --visibility everyone\|approvers_only` | Post a comment on a change |
| `comments <id>` | List the comments you may see on a change, oldest first |

| Flag | Used by | Meaning |
|---|---|---|
| `--status <s>` | list | `pending_approval`, `approved`, `rejected`, `expired` or `redeemed` |
| `--limit <n>` | list, comments | 1 to 200; default 50 |
| `--cursor <c>` | list, comments | The cursor printed after the previous page (`More: --cursor <c>`); for `list`, use the same `--status` |
| `--reason <text>` | approve, reject, bulk | Note stored with the decision; required for reject |
| `--body <text>` | comment | Plain text, 1 to 4000 characters |
| `--visibility everyone\|approvers_only` | comment | Required, no default; fixed once posted. `everyone`: everyone who can read the change. `approvers_only`: the people who can decide it |
| `--action approve\|reject` | bulk | What to do with the matches |
| `--criteria '<json>'` | bulk | A predicate object, for example `'{"eq":["change.table","orders"]}'` |

**Who sees and decides**

- Admins and auditors see every change; other members see only their own. Deciding needs the admin or auditor role.

**Status and paging**

- When more approvers are needed, `approve` says so and the change stays `pending_approval`.
- When more changes exist, `list` ends with `More: --cursor <c>`; the last page prints no cursor. A malformed cursor, or one used with another `--status`, fails with `K9O_INVALID_CURSOR`.

**Bulk and JSON output**

- `bulk` succeeds even when rows fail. It prints the ids it decided, then the rows that failed (`id  code  reason`): compare them with what you intended.
- With `--output json` the whole `{data, meta}` is printed: the next cursor is `meta.cursor.next` and failed rows are `data.failed`.

**Comments**

- `comment` posts one comment and prints it.
- A comment is never a decision, and there is no edit or delete.
- It needs a signed-in session: a personal access token alone is refused with `K9O_RBAC_DENY`.
- `K9O_APPROVAL_COMMENT_NOT_ELIGIBLE` (exit 67) means you may not comment on that change.
- `K9O_APPROVAL_COMMENT_CLOSED` means the change is no longer open for comments.
- A missing or invalid `--body` or `--visibility` is a usage error (exit 2) and nothing is sent.

**Reading comments**

- `comments` prints one comment per entry (`id  created  author  visibility`, then the body), oldest first, and shows only the comments you may see. When more exist it ends with `More: --cursor <c>`. With `--output json` the page is printed as `{data, nextCursor, meta}`.

```bash
k9o approvals comment apr_01j9x3 --body "Does this match the invoice?" --visibility approvers_only
```

##### Custody: `k9o custody`

| Command | What it does |
|---|---|
| `status` | Show how the active project's keys are held |
| `trust` | Show what your key service's trust must name before you attach your own key |
| `rotate-credential` | Replace the stored credential of the project's attached key |

```text
k9o custody status
```

```text
Custody mode: PLATFORM_MANAGED
Attached: no
Provider: platform
Last job: -
```

This project's keys are held by the platform. For an HSM project the output continues with `HSM vendor`, `HSM cluster`, `HSM region` and `HSM attestation` lines.

- `status` and `trust` are read-only; `status` needs the project-admin or project-auditor role.
- The `HSM` lines appear only when the provider is `hsm`. With `--output json` the whole `{data, meta}` is printed; `data.hsm` may be absent.
- `trust` prints `External id`, `Tenant subject` and, when the deployment has one, `AWS principal` or `Tenant issuer`. The first read creates the project's external id. It needs the project-admin role and a person's sign-in.

`rotate-credential` replaces the stored credential of the project's attached key, for example an expired HashiCorp Vault token. Put the key settings exactly as attached, with the new credential in `auth`, in a file only you can read:

```bash
chmod 600 vault-settings.json
k9o custody rotate-credential --file vault-settings.json
```

```text
Replacing the stored credential of an attached key of project portal:
  provider: hashicorp-vault
  vault_url: https://vault.example.com:8200
  transit_mount_path: transit
  key_name: project-key
The new credential, from vault-settings.json, is sent once in the request body after you approve in the browser. It is not shown.
Type yes to go on: yes
```

After the yes, the CLI prints the Console address and a code; approve there with a fresh second factor. The approval binds the key settings shown, never the credential. The output then ends:

```text
The new credential is stored and in use.
Older stored versions disabled: yes
Revoke the old credential at your provider.
```

- The file is a JSON object, for HashiCorp Vault `{"provider": "hashicorp-vault", "vault_url": ..., "transit_mount_path": ..., "key_name": ..., "auth": {...}}`, plus `namespace` and `audience` if the attachment has them. Every field but `auth` must equal the attachment's, `audience` included, or the answer is `no_matching_attachment`. A Vault token is `"auth": {"method": "token", "token": "<token>"}`.
- `--file -` reads it from a pipe (not from the terminal) and needs `--yes`. `--yes` is also needed with `--output json` or when stdin is not a terminal.
- A file that group or others can read is refused (`chmod 600`); on Windows this check is skipped. The credential is never taken from a flag, a positional or the environment, and it is never printed, logged or put in a URL. A value of it that an error repeats is shown as `[redacted]`.
- It needs a person's own sign-in and the project-admin role; a workload is refused before anything is read or sent. `--no-browser` prints the address without opening a browser.
- A project in strict governance also needs an approved `CUSTODY_CREDENTIAL_ROTATE` gate: `--gate-token-file <path>`, with the same file rules.
- The approval is used by the one rotation call, whatever it answers; on a refusal, run the command again.

```text
k9o vault status
k9o vault signing-keys
k9o exit attestations list
k9o exit attestations get <id>
```

- `vault status` prints the custody mode, the active key, when it last rotated and the number of events in the signed audit ledger, then, when there are any, your own key's reference and the last completed custody job. `vault status` needs a person's sign-in: service, workload and `tok_` tokens, extensions, end users and delegated callers are refused. The key fingerprint shows as `-` unless you are an administrator or auditor. `vault signing-keys` lists the public keys that verify that ledger, marking the active one.
- `exit attestations` lists or shows the project's signed deletion receipts. It needs the project-auditor role or higher.
- All of these are read-only; with `--output json` the whole `{data, meta}` is printed.

##### Open a DEK export: `k9o export open`

A tenant that exits a project with its keys receives an archive of the project's DEKs, each sealed to the tenant's export public key. `k9o export open` decrypts it on your machine with the matching private key. It needs no sign-in and makes no network call.

```text
k9o export open --archive <file> --key <file> --manifest-sha256 <hex> --out <file>
```

- `--manifest-sha256` is required: the `manifest_sha256` from the export receipt, 64 lowercase hex characters. The archive is checked against this value only, so take it from the receipt, not from the archive.
- `--key` is the export private key: PKCS#8 PEM (`-----BEGIN PRIVATE KEY-----`) or DER for all three key types, and for `hpke-x25519` and `hpke-p256` also the raw 32-byte private scalar as hex or base64. The key type comes from the manifest; an RSA key must be at least 3072 bits.
- The key file must be a regular file readable by you only. A key file that group or others can read is refused (`CLI_EXPORT_KEY_FILE_PERMISSIONS`; fix: `chmod 600 <file>`), and there is no flag to override it. On Windows this permission check is skipped.
- Before anything is decrypted, the command checks that the archive's first line (the manifest) hashes to `--manifest-sha256`, that the manifest is of a known format (`k9o-dek-export-manifest/v1` or `/v2`), has exactly that format's fields and is in canonical form, that every sealed DEK line matches its manifest entry and its `sealed_blob_digest`, that no line is missing or extra, that every sealed DEK is of the manifest's destination key type, and that the key's fingerprint and type are the manifest's destination key. Then each DEK is opened under its own binding (`export_id`, key fingerprint, `dek_kind`, `region`, `dek_id`): HPKE (RFC 9180, base mode, DHKEM X25519 or P-256 with HKDF-SHA256, AES-256-GCM) or RSA-OAEP with SHA-256.
- `--out` is created new with mode 0600 and is never overwritten. A symbolic link at that path, even one pointing nowhere, is refused (`CLI_EXPORT_OUT_IS_SYMLINK`). It holds one JSON line per DEK, in manifest order: `{"dek_kind":...,"region":...,"dek_id":...,"dek":"<base64>"}`. The DEKs and the key are never printed.
- The summary gives the export, the number of DEKs opened by kind, and the manifest's `dek_gone`, `excluded_for_erasure` and `excluded_telemetry_day_keys` counts (DEKs that are not in the archive).
- Protected values are not in the archive. The summary also gives `excluded_protected_values` and `excluded_bus_seeds` (credentials of the platform's own message bus). The project export covers protected values. It may hold them **in plain form**, so protect that file. On our cloud, this isn't available yet for a project that uses its own key (BYOK or HYOK). An archive in the older v1 format does not say how many were left out: the summary says so, and `--output json` gives `null`, not 0.
- Exit 0 when every DEK opened and the file was written. Exit 1 on any refusal, with nothing written; `--output json` prints `{"code":"CLI_EXPORT_ARCHIVE_REFUSED","context":{"reason":...}}`, where the reason is one of `malformed`, `manifest_digest_mismatch`, `unsupported_format`, `wrong_recipient_key`, `missing_blob`, `extra_blob`, `entry_mismatch`, `digest_mismatch`, `open_failed` or `invalid_key`. Exit 2 on a usage error.
- The key file's bytes, the private scalars and the DEKs are overwritten with zeros after use. Some copies cannot be wiped: the runtime's crypto key objects and the JavaScript strings the output is built from stay in memory until the process ends. Run it on a machine you trust.

##### Approval policies: `k9o approval-policy`

| Command | What it does |
|---|---|
| `list` | List the project's policies, oldest first |
| `create` | Create a policy |
| `delete <id>` | Delete a policy |

| Flag | Used by | Meaning |
|---|---|---|
| `--collection <name>` | create | Letters, digits and underscores, starting with a letter or underscore (up to 63) |
| `--operation <op>` | create | `insert`, `update` or `delete` |
| `--action <a>` | create | `queue` or `auto_approve` |
| `--predicate '<json>'` | create | A predicate object, for example `'{"gt":["change.row.amount",1000]}'` |

##### Schema: `k9o schema`

| Command | What it does |
|---|---|
| `collections` | List collections by name with row, column and index counts and the last migration |

`--limit <1-200>` sets the page size (default 50). Pass the printed cursor to `--cursor` for the next page.

##### Schedules: `k9o schedule`

A schedule runs a function on a cron timetable.

| Command | What it does |
|---|---|
| `list` | List schedules, newest first |
| `get <id>` | Show one schedule |
| `create` | Create a schedule |
| `update <id>` | Change a schedule |
| `delete <id>` | Delete a schedule |
| `runs <id>` | List the schedule's runs, newest first |
| `run-now <id>` | Start one run now, outside the timetable |

| Flag | Used by | Meaning |
|---|---|---|
| `--function <name>` | create, list | The function to run (on list: only this function's schedules) |
| `--cron <expr>` | create, update | Five fields (minute hour day month weekday), or `@yearly`, `@annually`, `@monthly`, `@weekly`, `@daily`, `@midnight`, `@hourly` |
| `--timezone <tz>` | create, update | `UTC` (default) or `Region/City` |
| `--catchup <policy>` | create, update | `skip` (default), `run_once` or `run_all` |
| `--collection <name>` | create | An existing collection to pass with each run |
| `--status <s>` | list, update | `active` or `paused` |
| `--disabled` | create | Create the schedule switched off |
| `--log-ok-invocations` | create, update | Record successful runs too (`--no-log-ok-invocations` turns it off on update) |
| `--limit <n>`, `--cursor <c>` | list, runs | 1 to 200 (default 50); the printed cursor fetches the next page |

```bash
k9o schedule create --function nightly-report --cron "@daily" --timezone Europe/Berlin
```

```text
Created. Schedule 5a2c0a39-6b1e-4f40-9a58-0c7f1d9d2b01
  function: nightly-report
  cron: 0 0 * * * Europe/Berlin
  status: active  catchup: skip
  last run: -  next run: -
  created: 2026-10-26T17:59:56.815Z
```

- An alias is stored and shown expanded.
- A schedule interval under 5 minutes is rejected with 400 `K9O_INVALID_FIELD_VALUE` (field `schedule_expression`), on every plan.
- `update` needs at least one flag; the function cannot be changed.

##### End users: `k9o end-user`

| Command | What it does |
|---|---|
| `list` | List end users, newest first (project admin) |
| `get <id>` | Show one end user (project admin) |
| `role-grant list` | List active role grants, oldest first |
| `role-grant grant --end-user <id> --role <role>` | Give an end user a role (project admin) |
| `role-grant revoke <grant-id>` | Revoke a grant (project admin) |

| Flag | Used by | Meaning |
|---|---|---|
| `--status <s>` | list | `active`, `locked`, `deleted` or `all` (default: active and locked) |
| `--q <prefix>` | list | Email prefix, case-sensitive |
| `--limit <n>`, `--cursor <c>` | list | 1 to 200 (default 50); the printed cursor fetches the next page |
| `--end-user <id>` | role-grant list, grant | The end user (`eu_...`) |
| `--role <role>` | role-grant grant | Any string of 1 to 128 characters; there is no fixed list |

- Granting a role the user already holds is an error. A revoked role can be granted again.
- Revoking an unknown or already revoked grant is not an error: it prints `revoked: false`.

##### Sign-in providers: `k9o idp`

The identity providers your project's end users sign in with: Google, GitHub, Microsoft, Apple, Facebook, X, OIDC, SAML, SCIM, LDAP and Active Directory.

| Command | What it does |
|---|---|
| `list` | List the project's providers (project admin) |
| `create` | Register a provider; it is created disabled unless you pass `--enable` (project admin) |
| `update <id>` | Change a provider (project admin) |
| `test <id>` | Check that the provider's endpoints are reachable and a secret is stored |

| Flag | Used by | Meaning |
|---|---|---|
| `--provider <kind>` | create | `google`, `github`, `microsoft`, `apple`, `facebook`, `twitter`, `oidc`, `saml`, `scim`, `ldap` or `active_directory` |
| `--display-name <name>`, `--client-id <id>` | create, update | Name shown to the operator, and the OAuth client id |
| `--client-secret-env <VAR>`, `--client-secret-file <path\|->` | create, update | Where the client secret is read from (`-` is stdin; the file must be readable by you only). It is never taken from a flag |
| `--redirect-origin <origins>` | create, update | Origins of your web app that may receive the sign-in result, comma separated. On update it replaces the list |
| `--metadata-url <url>`, `--attribute-map <json>` | create, update | Discovery metadata and the claim mapping. The gateway refuses a key it does not declare in these objects (400, reason `unknown_field`). |
| `--enable`, `--disable` | create (`--enable`), update | Turn the provider on or off |

- The secret is write-only: the gateway encrypts it and reads show only that one is stored.
- If the origin of the redirect address passed to `signInWithProvider` is not in `--redirect-origin`, sign-in is refused with `K9O_IDP_REDIRECT_URI_NOT_ALLOWED`.
- `create` prints the callback URL to add at the provider.

##### Policies: `k9o policy`

Policy files are JSON or YAML ([how YAML is read](#8-run-a-command)). A file with a top-level `include` array pulls in other files' rules. Several files are composed into one document, and JSON and YAML files can be mixed.

```yaml
policy:
  collections:
    tasks:
      actions:
        select:
          rule: { eq: [row.owner_id, subject.id] }
```

| Command | What it does |
|---|---|
| `list` | List bundles (`--status draft\|published\|superseded`) |
| `current` | Show the published policy |
| `get <id>` | Show one bundle |
| `validate <file>...` | Lint policy files without saving |
| `apply <file>...` | Create a draft bundle |
| `publish <id>` | Activate a draft bundle; a second approver may be needed |

##### Audit: `k9o audit`

| Command | What it does |
|---|---|
| `tail` | Follow the audit log live, one event per line, until interrupted |
| `replay` | Read one page of events in order, after a known event or from a position |
| `recent` | Fetch the last few minutes of events once |
| `query` | Search history |
| `export <file>` | Write all matching events to an NDJSON file |
| `changes <event-id>` | What one write changed, field by field (the change journal) |
| `journal settings` | Show the journal's retention, custody and registered key |
| `journal set-retention <days\|never>` | Keep journal values for 1 to 36500 days, or until deleted |
| `journal register-key` | Register the tenant journal key of a BYOK or HYOK project |

| Flag | Meaning |
|---|---|
| `--type <t>` | `tail` only; repeat it (or comma-separate) to keep only those event types |
| `--json` | `tail` only; the same as `--output json` |
| `--after-audit-event-id <evt_...>`, `--from-sequence <n>` | `replay` only; give one. The event id wins over a position |
| `--limit <n>` | `replay`: events in the page (1 to 10000) |
| `--since-minutes`, `--limit` | `recent` only; defaults 5 and 100 |
| `--event-type` | Event type |
| `--actor` | Actor id |
| `--target-kind <kind>`, `--target-id <id>` | Events on one target, matched exactly (up to 64 and 128 characters); together they give one record's history |
| `--after`, `--before` | ISO time range |
| `--limit`, `--cursor` | Page size (1 to 200) and position |
| `--proof` | `changes` only; also ask for each side's audit path to the transaction root |
| `--key-file <path>` | `changes`: open sealed values with your private key file. `journal register-key`: derive the public key from it |
| `--step-up-proof-cmd '<command>'` | `journal set-retention`, `journal register-key`; workload sessions only, as for `k9o keys rotate` |

```bash
k9o audit tail --type data.write.access.insert --json
```

```text
{"auditEventId":"evt_01HZX3","type":"data.write.access.insert","actorType":"user","occurredAt":"2026-10-27T10:00:00.000Z","outcome":"success","eventId":"evt_01HZX3F"}
{"auditEventId":"evt_01HZX4","type":"data.write.access.insert","actorType":"user","occurredAt":"2026-10-27T10:00:03.000Z","outcome":"success","eventId":"evt_01HZX4F"}
```

- `tail` runs until you press Ctrl-C and exits 0. It reconnects by itself and prints each event once. An event has five fields (`auditEventId`, `type`, `actorType`, `occurredAt`, `outcome`) plus `eventId`, the id of the stream message that carried it; read the full row with `k9o audit query`.
- It needs the org-owner, org-admin, project-admin or project-auditor role; an extension cannot tail. `warden.checkpoint` events are not in the live tail; `replay` and `query` carry them.
- `replay` prints one page: the events (each with its `sequence`), `nextCursor` and `hasMore`. Page on by giving `--after-audit-event-id` the last event of the page while `hasMore` is true. An unknown event id is refused with `K9O_INVALID_CURSOR`.

```bash
k9o audit replay --from-sequence 0 --limit 2 --output json
```

```text
{
  "data": {
    "events": [
      {
        "auditEventId": "evt_UGgF77wit3Xx",
        "type": "data.write.pulse_stream.created",
        "actorType": "user",
        "occurredAt": "2026-09-03T08:10:16.927Z",
        "outcome": null,
        "sequence": "1"
      },
      {
        "auditEventId": "evt_BydN0m0dto2Q",
        "type": "data.write.pulse_stream.deleted",
        "actorType": "user",
        "occurredAt": "2026-09-03T15:07:33.960Z",
        "outcome": null,
        "sequence": "2"
      }
    ],
    "nextCursor": "2",
    "hasMore": true
  },
  "meta": {
    "cost": {
      "egress": {
        "gb": 8.91e-7,
        "zone": "intra-region"
      }
    },
    "timing": {
      "gatewayMs": 171.105,
      "totalMs": 171.105
    },
    "context": {
      "requestId": "req_XXXX",
      "traceId": "req_XXXX",
      "projectId": "proj_XXXX"
    }
  }
}
```

`req_XXXX` stands for the request id. `outcome` is `null` for an event that has none.

- `recent` prints the events once and returns:

```bash
k9o audit recent --since-minutes 10
```

```text
2 event(s) in the last 10 minute(s):
  2026-01-15T09:31:02.000Z  migration.applied                         actor=usr_...  target=migration:1
  2026-01-15T09:30:41.000Z  auth.signin                               actor=usr_...  target=-:-
```

The change journal records what each write changed. `changes` reads one event's record; take the event id from `query` (a `data.write.access.*` event).

```bash
k9o audit changes evt_01HZX3 --proof
```

```text
evt_01HZX3: update on orders/rec_77  (custody: platform)
Root: evt_01HZX9, 4 leaf(s)
status (cleartext)
  [vouched]   old  "pending"
  [vouched]   new  "paid"
email (hash)  subject: cus_91
  [vouched]   old  hashed
  [erased]    new
Tags:
  vouched: the gateway checked it; this command did not
```

**Access**

- It needs a person's operator session with the `audit:read` permission (org-owner, org-admin, project-admin or project-auditor) and read access to the collection.
- Extension, agent and service tokens are refused with 403 `K9O_AUDIT_CHANGES_OPERATORS_ONLY`.
- Every call is itself audited, so run it for the event you are looking at, not for a whole list.

**Value tags**

- Each old/new line starts with a tag.
- A value is shown only under `[verified]` (this command checked it) or `[vouched]` (the gateway checked it, as for a platform-custody project).
- One that did not check, or could not be read, shows as `[failed]` with the reason in place of the value, and the command exits 1.
- A hashed column shows `hashed`; an erased one is tagged `[erased]`.
- One the gateway could not reach is `[failed]` with `server_unavailable`; try again later.
- A legend under the values explains the tags that appear.

**Sealed values**

- A project that holds its own key (cloud BYOK or HYOK) answers with sealed values.
- Without a key they show as `[sealed]`.
- With `--key-file <path>` the CLI opens them on your machine with your X25519 private key and checks each against its commitment and its path to the root named in the answer; with a key the CLI always asks for the path (`proof=1`) and requires it, with or without `--proof`.
- A value shows `[verified]`, and the legend says the proof ends at the root named in the answer, which is not yet checked against the audit chain.
- The key never leaves your machine and is never printed.

**Record and format options**

- `--record-id <id>` asks for one record of the event, and `--collection <name>` (with it) names its collection, for an event that wrote the same id in two collections.
- A journal sealed in format 2 (AES-256-GCM-SIV) opens when `@k9o/kibo` 1.6.0 is installed beside the CLI (`npm install -g @k9o/kibo@1.6.0`; exactly that version, and its bundled Kibo core must be 2.16.7 or later).
- Without it, or with another version, those values show as `[failed]` with `aead_siv_unavailable` and a note says which of the two is missing; format-1 rows open either way.
- The standalone binaries do not carry `@k9o/kibo`: open format 2 from the npm install.

**Key file**

- The key is never taken from an argument or an environment variable: `--key`, `--private-key` and the like are refused by name, and there is no OS keystore support.
- The file holds 32 raw bytes, 64 hex characters, base64 or base64url of the key, or an unencrypted PKCS#8 PEM, and must be readable by you only (`chmod 600`).
- A file that group or others can read is refused before anything is sent.

```bash
k9o audit journal settings
k9o audit journal set-retention 365
k9o audit journal register-key --key-file ./journal.key
```

- `set-retention` takes 1 to 36500 days, or `never`. Lowering it, and `register-key` always, need a fresh MFA step-up: without `--step-up-proof-cmd` the requirement is printed and the command exits 66, as for `k9o keys rotate`. Both need project-admin; `register-key` is for cloud BYOK and HYOK projects, and anywhere else answers 409 `K9O_AUDIT_JOURNAL_KEY_NOT_APPLICABLE`.
- `register-key` sends the public key only. Give it as an argument, or pass `--key-file` to derive it from your private key file. Never put a private key in the argument. A key that starts with `--` (1 in 4096) would be read as a flag: give it as `--public-key=<key>` (the `=` keeps the dashes), after a `--`, or on stdin (`-` as the key, or `--public-key -`).

##### Keys: `k9o keys`

The project's encryption keys, as metadata only. No key material is ever shown.

| Command | What it does |
|---|---|
| `list [--all]` | List the keys (not paged); `--all` adds the rotating and revoked versions |
| `get <key-id>` | Show one key |
| `rotate <key-id> [--no-browser] [--step-up-proof-cmd '<command>']` | Rotate the active key |

```bash
k9o keys list
```

```text
Keys:
  vkey_0b9e5c1a-3f6d-4c11-9a52-7d1f2c3e4a90  v3     active     PLATFORM_MANAGED      2026-10-01T10:00:00.000Z
```

**Reading**

- Reading needs the project-admin or project-auditor role, and a person's sign-in (service and workload tokens are refused).

**Rotation and the browser step-up**

- `rotate` needs project-admin and a fresh MFA step-up.
- As a person, the step-up is approved in the browser.
- When the gateway asks for it, the CLI starts a hand-off for this one key on your own organization's address, prints the Console address and a short code, and waits.
- Type the code on that page (never in a link) and approve with your passkey.
- The CLI then sends the rotation once, with that approval, and nothing else is sent.
- The code expires after 5 minutes, Ctrl-C cancels with nothing changed, and the instructions go to stderr, so `--output json` keeps stdout for the result.
- The CLI opens the plain address in your browser when it can (not in CI, with no terminal, or with `--no-browser` / `K9O_NO_BROWSER=1`); it never opens a link that carries the code.

**One-try approval**

- The approval is one try.
- It covers this key, in this project, from this sign-in, and the rotation uses it up whatever the answer.
- If the rotation is refused (a rotation already running, the 3-in-24-hours cap) or fails, the CLI says "That approval is used; run the command again to request a new one" and does not retry.

**Hand-off refusals**

- The hand-off needs your own sign-in (`k9o login`, or a password sign-in).
- A service token or personal access token is refused (403, `person_session_required`), with the message that a workload answers with `--step-up-proof-cmd` instead.
- A sign-in for another organization than the address used is refused (`org_address_required`).
- A platform with no Console configured answers `K9O_STEP_UP_HANDOFF_UNAVAILABLE`.
- A denial in the Console, or an expired or already collected request, ends the command with a non-zero exit (66 and 74) and nothing changed.

**Workloads**

- A workload has no browser: without `--step-up-proof-cmd`, its missing step-up is printed with its challenge (JSON with `--output json`), the CLI exits 66 and does not retry, and no hand-off is started.
- `--step-up-proof-cmd` is accepted only when the CLI is signed in as a workload (`--workload-id`, key-bound or federated). For a person's session, or a service token, it is refused with exit 2 before anything is sent, with the pointer to the browser approval above.

**Proof command**

- With `--step-up-proof-cmd` (workloads only), your command answers the challenge.
- It receives the challenge as JSON on stdin (`scope_set_root`, `nonce`, `methods`, `max_age_sec`, and `min_tier`, `single_use`, `rp_id` when the gateway names them) and the HTTP method and URL in `K9O_STEPUP_METHOD` and `K9O_STEPUP_URL`, and prints `{"method":"dpop","proof":{"jws":"..."}}` as JSON on stdout.
- `proof` is an object, never a string: a compact DPoP proof whose `nonce` is the challenge nonce and whose `htm` and `htu` name the method and URL you are given.
- A `webauthn` answer is refused with `K9O_STEP_UP_PROOF_COMMAND_FAILED`.
- The CLI sends the rotation once more with that proof, and only once; a second refusal is printed as it is.
- The proof is never printed, and the command is stopped when the challenge expires (120 seconds).
- The command runs with a minimal environment: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, any `LC_*`, `TMPDIR`, `TERM`, `TZ` (and `SystemRoot`, `ComSpec`, `PATHEXT` on Windows), plus `K9O_STEPUP_METHOD` and `K9O_STEPUP_URL`.
- Your CLI tokens and other variables are not passed on; put any variable the command needs inline in the command string, for example `--step-up-proof-cmd 'SIGNER_PROFILE=ops ./sign-stepup.sh'`.

```bash
k9o keys rotate vkey_0b9e5c1a-3f6d-4c11-9a52-7d1f2c3e4a90 --step-up-proof-cmd './sign-stepup.sh'
```

```text
Rotated vkey_0b9e5c1a-3f6d-4c11-9a52-7d1f2c3e4a90: version 3 -> 4 (rotated).
```

- A rotation is refused, before any step-up, with `K9O_STATE_CONFLICT` (a rotation is running, or the key is not active; exit 69) or `K9O_RATE_LIMITED` (at most 3 rotations in 24 hours; exit 72).
  A rotation is limited to 3 in 24 hours (exit 72) and one at a time (exit 69).

##### Datasets: `k9o analytics`

A dataset is a typed, partitioned table you append to and query with SQL. `dataset` and `datasets` are aliases of `analytics`.

| Command | What it does |
|---|---|
| `list` | List the datasets |
| `get <slug>` | Show one dataset |
| `create <slug>` | Create a dataset |
| `delete <slug>` | Retire a dataset; its slug is never reissued |
| `query` | Run a read-only `SELECT` |
| `read <slug>` | Page through the rows |
| `materialize <slug>` | Copy rows in from a collection or a saved query |
| `write <slug>` | Append rows |
| `upload <slug> <file>` | Load a CSV or JSON file (up to 25 MiB) |
| `download-original <slug>` | Save the original uploaded file |
| `rollups create\|list\|delete\|reattest <dataset>` | Rollups of a stream into the dataset |
| `schedules create\|list\|delete\|reattest <dataset>` | Recurring materializations from a collection |

| Flag | Used by | Meaning |
|---|---|---|
| `--name <text>`, `--residency per-subject\|shared`, `--columns <json\|@file\|->`, `--partition-by a,b` | create | Display name, residency class, `[{"name","type"}]`, partition keys. The gateway refuses a key it does not declare in these objects (400, reason `unknown_field`). |
| `--sql <sql\|@file\|->`, `--datasets a,b` | query | The statement (refer to each dataset as `dataset.<slug>`) and the datasets it reads |
| `--partition-filter <json>`, `--limit <n>`, `--cursor <c>` | read | Constrain partitions; the printed cursor fetches the next page |
| `--from-collection <name>` or `--from-query <id>` | materialize | Exactly one source |
| `--rows <json>` or `--rows-file <path\|->` | write | A JSON array, or newline-delimited JSON from a file |
| `--on-error skip\|reject` | write, upload | Skip bad rows and report them (default), or refuse the whole write |
| `--format csv\|json`, `--dry-run`, `--delimiter`, `--encoding`, `--no-header`, `--manifest <json\|@file>` | upload | Format (from the extension when absent), preview only, CSV options, create the dataset in the same call |
| `--out <file>` | download-original | Where to save the file |

```bash
k9o analytics create orders --name "Orders" --residency shared --columns '[{"name":"city","type":"string"},{"name":"amount","type":"float64"}]'
k9o analytics write orders --rows '[{"city":"Berlin","amount":42.5},{"city":"San Francisco","amount":17}]'
k9o analytics query --sql 'SELECT city, sum(amount) AS total FROM dataset.orders GROUP BY city' --datasets orders --output json
```

```text
Created. Dataset orders (Orders)
  residency: shared  storage: managed
  partitions: region
  columns: city:string, amount:float64
  created: 2026-11-12T15:47:26.791Z
Wrote to orders: ingested 2, skipped 0
{
  "data": [
    {
      "city": "Berlin",
      "total": 42.5
    },
    {
      "city": "San Francisco",
      "total": 17
    }
  ],
  "meta": {
    "cost": {
      "egress": {
        "gb": 2.47e-7,
        "zone": "intra-region"
      }
    },
    "timing": {
      "gatewayMs": 178.25,
      "totalMs": 178.25
    },
    "context": {
      "requestId": "req_XXXX",
      "traceId": "req_XXXX",
      "projectId": "proj_XXXX"
    }
  }
}
```

The query returns `data` as a list of rows, each an object keyed by column name.

Rollups and schedules:

| Command | Flags |
|---|---|
| `rollups create <dataset>` | `--slug`, `--source <stream>`, `--measures <json\|@file>`, `--window-seconds <n>` (at least 60), `--subject-field <f>` or `--non-personal`, `--dimensions a,b`, `--reattest-days 7\|30\|90\|365`. The gateway refuses a key it does not declare in these objects (400, reason `unknown_field`). |
| `schedules create <dataset>` | `--from-collection <name>`, `--interval-seconds <n>` (at least 60), `--reattest-days` |
| `rollups reattest <dataset> <id>`, `schedules reattest <dataset> <id>` | `--reattest-days` |

- A rollup or schedule pauses once its attestation interval (default 90 days) passes. `reattest` confirms it is still wanted and resumes it.
  `reattest` is for people only and needs a signed-in session. A service, workload or extension token is refused with `K9O_RBAC_DENY` and reason `human_only` (exit 67); a personal access token is refused with `K9O_RBAC_DENY` and reason `session_required`.
- Project service tokens and extension tokens cannot call these routes at all.

##### Rollups: `k9o rollups`

Read the rollups across the project. Create and re-attest them on a dataset with `k9o analytics rollups`.

| Command | What it does |
|---|---|
| `list` | List the rollups you can read |
| `read <slug>` | Read the cells for a time range (`--from`, `--to`, `--dims a,b`; default the last 24 hours) |
| `subscribe <slug>` | Follow a rollup live, one cell per line (`--from-sequence <n>`, `--count <n>`) |

A rollup folds a stream, and its `--source` is the stream's slug (the one `stream create` prints, or `logs`, `metrics` or `traces` for the project's own streams). A cell exists once its window has closed, so with one-minute windows the first lines arrive about two minutes after the events:

```bash
k9o stream create --name orders-stream --max-bytes 10MiB
k9o analytics rollups create orders --slug orders-per-minute --source orders-stream --measures '[{"name":"orders","agg":"count"},{"name":"revenue","agg":"sum","column":"amount"}]' --window-seconds 60 --non-personal --dimensions city
k9o stream publish orders-stream --data '{"city":"Berlin","amount":19.9}'
k9o rollups subscribe orders-per-minute --output json --count 2
```

```text
{"cellKey":"2026-11-12T15:49:00.000Z|Berlin","bucket":"2026-11-12T15:49:00.000Z","dims":{"city":"Berlin"},"final":true,"measures":{"orders":3,"revenue":59.699999999999996}}
{"cellKey":"2026-11-12T15:49:00.000Z|San Francisco","bucket":"2026-11-12T15:49:00.000Z","dims":{"city":"San Francisco"},"final":true,"measures":{"orders":1,"revenue":19.9}}
```

The output is from publishing four events (three for Berlin, one for San Francisco) with the `publish` line repeated.

**Cell lines**

- Each line is the cell.
- A cell below the cohort threshold has `status` `suppressed` and `reason` `cohort_below_k` instead of values; without `--output json` the line starts with `status=suppressed  reason=cohort_below_k`.
- A cell the stream re-sends prints once.

**Subscribe**

- `subscribe` runs until Ctrl-C or `--count` cells, reconnects by itself, and says on stderr when cells in between were lost (re-read them with `read`).

##### Server-side encryption: `k9o crypto`

Encrypt and decrypt data with the platform's key for your project, or, under BYOK or HYOK, with the key you set in the client core. You never name a key in a call.

| Command | What it does |
|---|---|
| `encrypt` | Encrypt plaintext; prints the ciphertext as base64 text |
| `decrypt` | Decrypt a ciphertext; writes the plaintext |
| `rewrap` | Open a ciphertext and seal it again under the current key version, in one call |
| `mode` | Print the project's custody mode and epoch (`--output json` for JSON). Pass `--crypt <name>` to ask about that crypt: a personal access token or workload policy scoped to named crypts is refused without one |
| `federated-token` | Write a short-lived identity token to a file or file descriptor, for your own cloud's token exchange (BYOK, HYOK) |

| Flag | Meaning |
|---|---|
| `--crypt <name>` | Required; `a-z`, `0-9` and `-`, 1 to 64 characters, not `actions`. Give the same one on decrypt |
| `--context <text>` | Binds the ciphertext to a value (at most 256 bytes); give the same one on decrypt and rewrap |
| `--in <file\|->`, `--out <file\|->` | Input and output: a file, or `-` for stdin and stdout (the defaults) |
| `--encoding utf8\|base64` | The plaintext as raw bytes (default) or as base64 text, for the input of `encrypt` and the output of `decrypt` |
| `--items-file <file>` | A batch of 1 to 100 items as a JSON array instead of `--in`: `[{"plaintext","context"}]` or `[{"ciphertext","context"}]` |

```bash
printf 'call back on Tuesday' | k9o crypto encrypt --crypt customer-notes --context customer:1042 --out note.enc
k9o crypto decrypt --crypt customer-notes --context customer:1042 --in note.enc
```

```text
call back on Tuesday
```

The first command prints nothing because `--out` writes the ciphertext to `note.enc`. Both commands ran with a personal access token scoped to the `crypto` resource class and the `customer-notes` crypt: an unconstrained personal access token can encrypt, but `decrypt` exits 67 with `K9O_ACCESS_DENIED` ("A personal access token can decrypt or rewrap only when it is scoped to resource class crypto and named crypts").

**Batches**

- A batch prints a JSON array in the order of the items, each entry `{"ok":true,"ciphertext":"..."}` (or `"plaintext"` for decrypt) or `{"ok":false,"code":"...","message":"..."}`. A failed entry is also printed on stderr and the exit code is non-zero; the others are still written.
- Limits: 64 KiB of plaintext per item and 1 MiB per call. The ciphertext is base64 of one opaque container: store it and hand it back unchanged.

**Errors**

- Nothing is retried, a 5xx or a 429 included.
- The error is printed with its code and the exit code follows the usual map.

**Exit codes**

- `K9O_ENVELOPE_INTEGRITY_FAILURE` (a ciphertext that cannot be opened: wrong crypt or context, damaged, another project's) exits 70.
- `K9O_SEALED_UNDER_RETIRED_KEY` exits 69 (`rewrap` is the fix while the re-seal window is open).
- `K9O_ZK_STORE_FLOW_REQUIRED` exits 69 too.
- `K9O_RATE_LIMITED` exits 72.
- `K9O_KEY_SERVICE_UNAVAILABLE` exits 73.

**How it routes**

- `encrypt` checks the project's custody mode on every call and never sends plaintext to the platform when the key is in your own KMS or HSM (BYOK or HYOK).
- That path needs the Kibo client core; the CLI has none registered, so a BYOK or HYOK project gets `K9O_ZK_CLIENT_CORE_UNAVAILABLE` (exit 73) with the requirement printed, and nothing is sent.
- If the custody mode answer is unknown, missing or malformed, `encrypt` fails closed with `K9O_CRYPTO_CUSTODY_UNKNOWN` and sends nothing; if the mode call itself fails, its own error is shown unchanged.
- `decrypt` and `rewrap` try the platform first; for ciphertext that belongs to your own key they end in the same `K9O_ZK_CLIENT_CORE_UNAVAILABLE`.
- Use `kibo.encrypt` and `kibo.decrypt` directly for those projects.

**Who may call**

- Encrypt needs only a grant on the crypt.
- Decrypt and rewrap are for machine identities provisioned for that crypt: a service token created with the crypt, or a workload with a policy that names it.
- A personal access token can decrypt or rewrap only when its scope names the `crypto` resource class and the crypt and it was created with step-up; an unconstrained token is refused (`crypto_requires_scoped_pat`).
- A browser session needs a fresh step-up for each decrypt or rewrap.
- Extensions, end users and mobile cannot call it (extensions keep `k9o.kibo.encrypt`).
- IAM on the crypt decides who may encrypt, decrypt or rewrap; the default floor is `PROJECT_EDITOR`.

**Federated token**

- `federated-token`: `k9o crypto federated-token --crypt <name> [--op encrypt|decrypt|rewrap] --out <file>|--out-fd <n>|--out - [--force]`.

**Token output**

- The token is a credential and lasts at most 15 minutes, so it is never printed unless you ask.
- `--out <file>` creates the file with mode 0600 and refuses an existing file unless `--force` (which replaces it).
- `--out-fd <n>` (3 or higher) writes to an open descriptor, for a pipe or process substitution.
- `--out -` writes it to stdout with a newline.
- Files and descriptors hold the token exactly, with no trailing newline.
- stdout otherwise shows where it went and `expiresAt`, `issuer`, `subject`, `audience` and `kid`, never the token.
- Delete the file when you are done.
- `K9O_CUSTODY_SERVER_ROUTE` means no token is issued: the route is `server` when the platform holds the key or the install is self-hosted, and `client-idp` when the platform has no identity token for your key's provider.

```bash
k9o crypto federated-token --crypt customer-notes --out /run/user/1000/k9o-token
AWS_WEB_IDENTITY_TOKEN_FILE=/run/user/1000/k9o-token aws sts get-caller-identity
```

- Erasure: the ciphertext is covered by the project KEK's lifecycle only. With a platform-managed key, a zeroize of the key or a project purge makes the ciphertext unreadable everywhere. Under BYOK or HYOK, only you can do that, by destroying the key in your own key service. It is not covered by per-subject erasure: the platform does not know whose data you encrypted.

##### Vault secrets: `k9o vault-secret`

Every command except `list` needs `--region`.

| Command | What it does |
|---|---|
| `list` | List secret metadata (`--prefix`, `--cursor`, `--limit`) |
| `get <name>` | Show one secret's metadata |
| `create <name>` | Seal a new secret |
| `reveal <name>` | Mint a challenge and show the plaintext value |
| `update <name>` | Set a new value |
| `rotate <name>` | Re-wrap under a fresh key |
| `move <name> --new-path <path>` | Rename the path |
| `delete <name>` | Retire a secret |

`create` and `update` take the value from `--value-file <path|->` (a file readable by you only, or stdin), from `K9O_VAULT_SECRET_VALUE`, or at the prompt, and `--metadata k=v,k2=v2`. `--value` with a value is refused: it would show in shell history and the process list. `create` also takes `--visibility private|shared`.

##### Storage: `k9o storage`

| Command | What it does |
|---|---|
| `buckets list` | List buckets |
| `buckets get <name>` | Show one bucket |
| `buckets create <name>` | Create a bucket |
| `buckets update <name>` | Change a bucket |
| `buckets delete <name>` | Delete a bucket. A bucket that still holds objects is refused (409 `bucket_not_empty`): delete its objects first |
| `objects upload <bucket> <path>` | Upload (`--file <path>` or `--stdin`) |
| `objects list <bucket>` | List objects (`--prefix`) |
| `objects sign <bucket> <path>` | Make a signed download URL |
| `objects delete <bucket> <path>` | Delete an object |
| `locations list\|get\|create\|update\|retire\|test` | Manage your own object stores |

| Flag | Used by | Meaning |
|---|---|---|
| `--file-size-limit <bytes>` | buckets create, update | Largest object size |
| `--allowed-mime-types <a,b>` | buckets create, update | Allowed content types |
| `--location <locationId>` | buckets create, update | Link the bucket to a storage location |
| `--content-type`, `--upsert`, `--metadata k=v` | objects upload | Content type, overwrite, labels |
| `--expires-in <seconds>` | objects sign | Required, in seconds; the gateway clamps it to 900 |
| `--download` | objects sign | Make the URL download the file |

- On `buckets update`, `--clear-file-size-limit`, `--any-mime-type` and `--unlink-location` remove a setting.
- The gateway caps a signed URL at 900 seconds, whatever you ask for. The CLI prints a note when it does.
- `locations create` needs `--provider`, `--bucket-name`, `--region`, `--provider-region` and `--credential-ref`.
- Optional `locations` flags: `--endpoint-override` and `--custody-mode PLATFORM_MANAGED|BYOK|HYOK`.
- Providers are `s3`, `s3_compatible`, `gcs`, `azure_blob`, `minio`, `r2` and `b2`.
- `r2` also needs `--account-id` and `--parent-access-key-id`. `b2` needs `--bucket-id`.

##### Own-store credentials: `k9o byos-cred`

| Command | What it does |
|---|---|
| `create <name>` | Store a cloud credential in the vault and print a `kibo://byos-creds/<id>` reference |

- `--provider` is `s3`, `s3_compatible`, `minio`, `gcs`, `b2` or `r2`.
- `--region` is required (or `K9O_BYOS_REGION`). `--provider-region` is also required for `s3`, `s3_compatible` and `minio`.
- The secret comes from a file, stdin, its environment variable or the prompt, never from a flag value (a flag value is refused):

  | Provider | File or stdin (`-`) | Environment variable |
  |---|---|---|
  | `s3`, `s3_compatible`, `minio` | `--secret-access-key-file` | `K9O_BYOS_SECRET_ACCESS_KEY` |
  | `gcs` | `--private-key-pem-file` | `K9O_BYOS_PRIVATE_KEY_PEM` |
  | `b2` | `--app-key-file` | `K9O_BYOS_APP_KEY` |
  | `r2` | `--api-token-file` | `K9O_BYOS_API_TOKEN` |

  A file must be readable by you only and at most 64 KiB. One trailing line ending is dropped. An environment variable is inherited by child processes.
- Pass that reference to `k9o storage locations create --credential-ref`.

##### AI: `k9o ai`

| Command | What it does |
|---|---|
| `embed <text>...` | Turn each text into a vector (`--model <id>`) |
| `embed --file <path\|->` | Embed a whole file or stdin as one input |
| `generate <prompt\|->` | Print generated text (`--model <id>`, `--max-tokens N`, `--temperature T`); usage goes to stderr |

Run it as a project member. An end user's token is refused.
Without `--model`, `generate` uses the org's default model and answers 400 when there is none.
A model served by an outside provider answers 400 `K9O_INVALID_FIELD_VALUE` (reason `tenant_key_only`).

##### Extensions: `k9o ext-admin` and `k9o ext`

`k9o extension-admin` and `k9o extension` are aliases.

| Command | What it does |
|---|---|
| `ext-admin list` | List extensions installed on the project |
| `ext-admin enable <slug>` | Enable an extension |
| `ext-admin disable <slug>` | Disable an extension |
| `ext-admin config <slug>` | Show the config, or merge a JSON object with `--set <json>` |
| `ext-admin config <slug> <key>` | Show one setting, or set it with `--value <json>` |
| `ext-admin own-config <slug>` | The extension's own effective settings, with its plugin token |
| `ext-admin erasure-matches <slug> <delivery-id>` | What an open erasure delivery matches in the extension's declared data, with the delivery's plugin token |
| `ext-admin script-fetch-hosts list <slug>` | The hosts the extension's scripts call, what each supports and its mode |
| `ext-admin script-fetch-hosts set <slug> <host> --mode <mode>` | Set one host to `proxied` (through Kilimanjaro), `direct` (from users' devices) or `unavailable` |
| `ext-admin publications create <slug> --file <publication.json>` | Ask to make one of the extension's rows a public page; it is not live until the approval is granted |
| `ext-admin publications list <slug>` | The extension's publications and their status (`pending`, `live` or `unpublished`) |
| `ext-admin publications unpublish <slug> <publication-id>` | Withdraw a pending or live publication at once |
| `ext <slug> <verb>` | Run a command the extension declares |

`ext` works for a signed-in operator only. A service token or personal access token is refused.

A settings write sends the revision it read; `--expected-revision <n>` sends the one you name. If the settings changed in between, the gateway answers 409 `K9O_STATE_CONFLICT` and nothing is written.

**Public pages of an extension**

A publication serves one row of the extension's own table as a public page, and lets anonymous visitors create records in one collection. `publications create` reads a JSON or YAML file and sends it as written:

```json
{
  "endpoint": "/forms/contact",
  "source": { "table": "forms", "key_column": "id", "key": "frm_contact" },
  "snapshot_columns": ["title", "fields"],
  "collection": "contact_requests",
  "fields": ["name", "email", "message"]
}
```

- `endpoint` is an anonymous, create-only endpoint the extension declares. `snapshot_columns` are the columns of the row that become public, as they are when you run the command. `fields` are the only fields a visitor may set.
- Everything in the snapshot columns becomes public, so check those values first.
- `create` does not put the page online. It prints the publication id and the approval id; a project admin grants the approval (`k9o approvals approve <approval-id>`), another admin than you where the project requires a second person. The approval expires after 72 hours.
- `list` can show `pending` for a publication whose approval has expired or been rejected. `k9o approvals get <approval-id>` shows the approval's own status.
- `unpublish` needs no approval and takes effect at once.
- `--output json` uses the CLI's names (`approvalId`, `source.keyColumn`); the columns inside `snapshot` keep their own.
- These need a project admin.

**Direct calls from an extension's scripts**

- `script-fetch-hosts set ... --mode direct` lets users' devices call the host themselves, so a person approves it. The CLI prints the Console address and a short code, you approve there with a security key, and the change is sent once with that approval (`--no-browser` keeps it from opening a browser). The Console shows the extension, the install, the host and the mode as the gateway looked them up; the CLI sends no text for that page, and stops before asking you if the gateway would approve anything else.
- It needs your own sign-in (`k9o login`). A token or a workload is refused.
- The approval covers this host of this install only and works once. The CLI never sends it a second time: after any refusal, run the command again to ask for a new one.
- If the extension's hosts or installed version changed in between (`CLI_SCRIPT_FETCH_HOSTS_CHANGED`, or 409 with reason `manifest_changed`), the command exits 69 and nothing is changed. Run `script-fetch-hosts list` again before you decide.
- In a strict project a second admin must approve as well. The CLI prints the approval id and its summary and exits 0. Your own approval is used up by then, and the host stays as it was until the second admin decides.
- On a gateway without this hand-off, allow direct calls in the Console: the command says so and exits 66 (`CLI_STEP_UP_CONSOLE_ONLY`).
- `--mode proxied` and `--mode unavailable` stop direct calls at once and need no approval.
- Give the host as the extension declares it: `api.example.com`, or `api.example.com:8443` for a port other than the default. A scheme, a path, a wildcard, an IPv6 address or a written default port is refused; capitals, a trailing dot and international names are converted to the form the gateway uses.
- A local address (`localhost`, a private IPv4 address, or a private name such as `printer.local`) is reached on the network of whoever opens the page. `list` marks it, and `--mode unavailable` stops it, but direct calls to it are allowed in the Console only, where a notice is shown first: `--mode direct` says so, asks for no approval and exits 66 (`CLI_STEP_UP_CONSOLE_ONLY`, reason `local_target`). Only your organization's own private extensions can be allowed to call one.

##### Extension authoring: `k9o ext-dev`

Write an extension on your machine. `k9o ext-dev` (long form `k9o extension-dev`) runs locally: it needs no sign-in and no project. Its commands are entries to the `@k9o/extension-cli` package, which holds the scaffold, the manifest validator, the build, the development loop and the simulator; the CLI has no validator of its own, so install the package beside it (`npm install --global @k9o/extension-cli`). The package runs under [Bun](https://bun.sh), so these commands, and the publishing commands of `k9o ext-admin`, also need `bun` on your PATH: the npm-installed `k9o` starts itself again under Bun for them, without reading a `.env` or `bunfig.toml` from the current folder. Without Bun they exit 2 with `CLI_EXT_BUN_REQUIRED`. No other command needs Bun for this. Without the package each command exits 2 with `CLI_EXT_AUTHORING_TOOLCHAIN_MISSING`, and an installed package that lacks a command exits 2 with `CLI_EXT_AUTHORING_VERB_MISSING` naming it.

| Command | What it does |
|---|---|
| `ext-dev init --slug <slug> --name <text> --description <text> --publisher <text> --publisher-url <url> [--out <dir>]` | Scaffold a project in `<dir>/<slug>`. All five fields are required, and the slug is checked before anything is written |
| `ext-dev validate [--manifest <path>] [--json]` | Check `manifest.ts`. A refusal prints its code, the field and the reason, and exits 1. `--json` (or `--output json`) prints one JSON object |
| `ext-dev schema` | Print the manifest JSON Schema the validator checks |
| `ext-dev build [--out <dir>]` | Type-check, then bundle `src/main.ts` for the browser to `<dir>/console.js` (default `dist`) |
| `ext-dev run [--manifest <path>] [--base-url <url>] [--project-id <id>] [--stub] [--port <port>]` | The local development loop |
| `ext-dev sim [call \| hook \| webhook \| perm \| reauth] [--manifest <path>] [--scenario <path>]` | Run a local simulation with mock platform responses. `simulate` is another spelling of `sim`, and `permissions` of `perm` |

```text
k9o ext-dev init --slug demo-ext --name "Demo" --description "A demo." --publisher "Example" --publisher-url https://example.org
k9o ext-dev validate --manifest demo-ext/manifest.ts
```

The commands pass the package the flags you typed and print what the package prints. `init`, `validate`, `schema`, `build` and `run` take flags only; a stray argument is refused. `sim` passes its sub-command words and the arguments after them on to the package as typed (with `perm` for `permissions`); a package whose `sim` has no sub-commands is reported with `CLI_EXT_AUTHORING_SUBVERB_MISSING` and exit 2.

`run` and `sim` can talk to a platform API. Type `--base-url <url>` (or set the package's `K9O_API_BASE_URL`) to name it; when you type neither, the CLI passes `--base-url` from `K9O_BASE_URL` or your active profile's base URL, if there is one. The package's marketplace commands read `--console-url` / `K9O_CONSOLE_URL`; the CLI passes that flag if you type it and never fills it in. `run` and `sim` need no stored session: the package uses a development token of its own.

`k9o ext` and `k9o extension` keep one job: `k9o ext <slug> <verb>` runs an installed extension's own commands. They have no authoring commands and no reserved authoring names, so an extension may have any slug, including `run`, `sim` or `init`; `k9o ext-dev` owns `init`, `validate`, `schema`, `build`, `run` and `sim`.

##### Organization: `k9o org`

| Group | Verbs |
|---|---|
| `get` | Read the organization |
| `members` | `list`, `invite`, `remove` |
| `groups` | `list`, `get` (read-only) |
| `roles` | `list`, `grant`, `revoke` |
| `audit` | `query` |
| `idp` | `list`, `create`, `configure`, `delete` |

##### Your account: `k9o me`

| Group | Verbs |
|---|---|
| `profile` | `get`, `update` |
| `sessions` | `list`, `revoke`, `revoke-all` |
| `api-tokens` | `list`, `create`, `delete` |

`k9o me api-tokens create <label> --tier readonly|readwrite|admin [--projects <slug>] [--resource-classes <a,b>] [--cidrs <cidr,...>] [--ttl-days <n>]` creates a token at one tier: `readonly` can read, `readwrite` can also change content, and `admin` can also manage access, keys and credentials. A higher tier includes the ones below it. `--tier` is required. A token works in its own project, named with `--projects`. `list` shows each token's tier; a token that holds no access shows `no access (re-create)`.

A `readonly` token can still decrypt, because decrypt counts as a read. Its crypt grant limits which crypts it reaches, and it cannot encrypt or rewrap. Do not hand a `readonly` token to anything that must not see plaintext.

##### Local settings: `k9o config`

Defaults for the active profile are kept in `~/.k9o/config.json`.

| Command | What it does |
|---|---|
| `set <key> <value>` | Set a key |
| `get <key>` | Read a key |
| `unset <key>` | Clear a key |
| `list` | List all keys |

| Key | Values |
|---|---|
| `outputFormat` | `human`, `json` |
| `color` | `true`, `false` |

##### Local development stack: `k9o stack`

These commands need `run.sh` from a `k9o-core` checkout. The npm package does not ship it.
Run them inside a checkout, or set `K9O_RUNSH_PATH`. `k9o up` is an alias for `k9o stack up`.

| Command | What it does |
|---|---|
| `up` | Start the stack |
| `down` | Stop it and keep data |
| `nuke [--yes]` | Stop it and wipe data |
| `status` | Print health and endpoints |
| `logs [service]` | Tail logs |
| `showroom list` | List demo verticals (run as `k9o showroom list`) |
| `showroom <slug>` | Provision a demo project (run as `k9o showroom <slug>`) |
| `doctor` | Check Docker, ports and disk (run as `k9o doctor`) |

| Tier flag | Adds |
|---|---|
| `--minimal` | Gateway and Postgres only |
| `--ai` | Local model inference |
| `--full` | Real vault custody |

##### Utilities

| Command | What it does |
|---|---|
| `k9o ledger verify` | Verify an exported audit ledger offline |
| `k9o completion <shell>` | Print a completion script for `bash`, `zsh` or `fish` |

- `ledger verify` takes `--file <path>` or `--stdin`, and optionally `--key-set` with `--signature`, and `--format json|ndjson`.

**Offline export check**

- To check a gateway audit-log export against its anchors, offline, use `ledger verify --export <file> --jwks <file>`.
- To check a compliance export bundle offline, use `ledger verify --bundle <file> --key-set <file>`; add `--ledger <file>` (and `--ledger-signature <base64|@path>`) to check it against a ledger you saved. `--bundle` cannot be combined with `--file`, `--stdin`, `--export`, `--signature` or `--format`.
- Give one `--export` per chunk of a large ledger.
- `--anchors <file|dir>` is optional, because the export carries its anchors; `--issuer <url>` pins the expected issuer.

**Keys and behavior**

- `--jwks` is required: save the platform's ledger keys yourself ahead of time (`GET https://<region API host>/.well-known/ledger-jwks`, which needs no credential).
- Keys taken from the export, or fetched by the tool, prove nothing, so the command never does either.
- It sends nothing over the network and reads no file itself: it hands the paths to `kibo-ledger-verify`, whose verdict and exit code (0 verified, 1 a check failed, 2 an error before a verdict) come back unchanged.
- `--export` cannot be combined with `--file`, `--stdin`, `--key-set` or `--signature`.

**Binary**

- It needs the `kibo-ledger-verify` binary on `PATH`, or `K9O_LEDGER_VERIFY_BIN`. The npm package does not ship it.

```bash
source <(k9o completion bash)
```

#### 10.2 Global flags

These work on every command.

| Flag | What it does |
|---|---|
| `--project <slug>`, `-P` | Override the project |
| `--org <slug>`, `-O` | Override the organization |
| `--base-url <url>` | Gateway host; used by `login`, `init` and service-token runs. Plain `http://` to a host that is not loopback is refused before anything is asked or sent, unless `K9O_ALLOW_INSECURE_HTTP` is set |
| `--output human\|json` | Choose the output format |
| `--profile <name>`, `-p` | Choose the profile |
| `--no-color` | Turn off colors (also honors `NO_COLOR`) |
| `--quiet`, `-q` | Hide non-essential output |
| `--verbose`, `-v` | Print debug diagnostics |
| `--help`, `-h` | Show help |

#### 10.3 Environment variables

The flag wins when both are set.

| Variable | Same as | Notes |
|---|---|---|
| `K9O_SERVICE_TOKEN` | | Bearer token for CI. No login needed; set the org and project too |
| `K9O_WORKLOAD_ID` | `--workload-id` | Keyless sign-in from CI. Set the org and project too |
| `K9O_WORKLOAD_TAG` | `--workload-tag` | Optional label |
| `K9O_WORKLOAD_KEY` | `--workload-key` | Private key file of a key-bound workload (PEM or JWK, P-256) |
| `K9O_OIDC_TOKEN` | | External OIDC token to exchange |
| `K9O_OIDC_AUDIENCE` | `--oidc-audience` | Audience to request on GitHub Actions |
| `K9O_ORG` | `--org` | |
| `K9O_PROJECT` | `--project` | |
| `K9O_PROFILE` | `--profile` | Default `default` |
| `K9O_OUTPUT` | `--output` | `human` or `json` |
| `K9O_BASE_URL` | `--base-url` | `login`, `init` and service-token runs. Must be `https://` unless the host is loopback (`localhost`, `127.0.0.1`, `[::1]`, `*.localhost`) |
| `K9O_ALLOW_INSECURE_HTTP` | | `1` or `true` allows a plain `http://` base URL to a host that is not loopback, for an internal or air-gapped install. No other value turns it on, and there is no domain allow-list. Each run prints one warning naming the host; your password and tokens then travel unencrypted. It is never saved to a profile, so set it on every run. Workload sign-in refuses plain http whatever it says |
| `K9O_LOGIN_METHOD` | `--method` | Login only: `device` (default) or `password` |
| `K9O_NO_BROWSER` | `--no-browser` | `login` and the browser step-up approval (`keys rotate`, `auth-migration secrets\|rollback`): `1` prints the code without opening a browser |
| `K9O_EMAIL` | `--email` | Password login only |
| `K9O_PASSWORD` | | Password login only (there is no flag); setting it selects password sign-in when `--method` is not given |
| `K9O_MFA_CODE` | `--mfa-code -` (stdin) | Password login only |
| `K9O_RUNSH_PATH` | | Path to `run.sh` for the local stack commands |
| `K9O_LEDGER_VERIFY_BIN` | | Path to the `kibo-ledger-verify` binary |

#### 10.4 Exit codes

| Exit code | Meaning |
|---|---|
| 0 | Success |
| 1 | Generic or unclassified error |
| 2 | Usage error (missing argument, unknown command) |
| 64 | Local config file is malformed |
| 65 | Missing project or organization |
| 66 | Not signed in or sign-in failed (HTTP 401) |
| 67 | Not permitted (HTTP 403) |
| 68 | Not found (HTTP 404) |
| 69 | Conflict or already exists (HTTP 409) |
| 70 | Invalid request (HTTP 400) |
| 71 | Request rejected as invalid (HTTP 422) |
| 72 | Plan limit reached (`K9O_TIER_CAP_HIT`, HTTP 409) or rate limited (HTTP 429) |
| 73 | Service unavailable (HTTP 5xx) |
| 74 | Token or session expired (HTTP 410) |
| 75 | Lifecycle conflict, such as a soft-deleted project |


#### 10.5 Command manifest

The package ships `command-manifest.json`: one entry for every `k9o` command, generated from the CLI's own source with `bun run manifest`. A test fails when the committed file differs from what the generator produces.

Each entry holds:

| Field | Holds |
|---|---|
| `path` | The words after `k9o`, for example `["rollups", "read"]`. |
| `aliases` | Other first words that run the same command, for example `dataset` for `analytics`. |
| `usage` | The full usage line, optional parts in brackets. |
| `sample` | The shortest call that works: the required arguments and flags, each with a placeholder. |
| `description` | The help text for the command. |
| `positionals`, `flags` | The arguments and flags, each marked optional or required. A flag with a `null` value is a switch. |
| `sdkMethods` | The SDK methods the command calls, written the way the OpenAPI `x-sdk-method` field writes them, for example `k9o.rollups.read()`. Empty for a command that makes no API call, or that calls the gateway directly. |
| `restRoutes` | For a command with no SDK method that calls a gateway route directly: each route as `METHOD /path/{template}`, written as the gateway's OpenAPI document writes it, for example `GET /@{project_slug}/extensions-admin`. |

`sdkMethodIndex` maps each SDK method to the commands that call it, and `restRouteIndex` maps each `METHOD /path/{template}` to the commands that call that route directly. When several commands share a key, the first is the one to show.

A sample reads `k9o <command> [<subcommand>] <argument>... --flag <value>...`. A name in angle brackets is for you to replace. A flag that takes no value stands alone, for example `--non-personal`. When a command accepts one of several flags, the sample shows the first. Run the sample after `k9o login --org <slug> --project <slug>`, or with `K9O_SERVICE_TOKEN`, `K9O_ORG` and `K9O_PROJECT` set.

```json
{
  "path": ["rollups", "read"],
  "usage": "k9o rollups read <slug> [--from <ISO time>] [--to <ISO time>] [--dims a,b]",
  "sample": "k9o rollups read <slug>",
  "sdkMethods": ["k9o.rollups.read()"]
}
```

#### 10.6 About Kilimanjaro

Kilimanjaro is a developer platform with a built-in governance runtime for building and operating critical applications — the ones that carry real data, real money, and real consequences. It implements the [Sovereign Application Platform architecture](https://docs.kilimanjaro.dev/architecture/sovereign-application-platform).

Developers and AI coding agents use its APIs, SDKs, and `k9o` CLI to manage application data and identity, deploy and invoke functions and AI agents, and publish and consume real-time streams. One policy language, expressed in JSON or YAML, governs platform operations; every consequential call is identified, evaluated, and recorded in a tamper-evident audit trail.

**Core Platform Components**

- **Keep (AI Security & Governance):** Guardrails, policy enforcement, and runtime controls for AI agents.
- **Pulse (Data Intelligence & Stream Processing):** Real-time event streams, live SSE feeds, and streaming analytics.
- **Gate (Identity & Data Scoping):** Authentication, session management, and automatic user- and tenant-scoped data access.
- **Kibo (Cryptographic Keys & Secrets Management):** Secrets vault and client-side encryption, with BYOK and HYOK support for externally managed cryptographic keys.
- **Governed Database (Operational Data Engine):** Policy-governed PostgreSQL access to application data, with region-pinned data residency and cross-border access controls.

[↑ Back to Contents](#contents)

### 11. License

Apache-2.0 © Formelo Inc. See `LICENSE` and `NOTICE`.

[↑ Back to Contents](#contents)
