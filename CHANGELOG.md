# Changelog — @k9o/cli

## 1.6.0

### Upgrading from 1.5

- The platform's address is now `api.k9o.dev`. The old address, `api.k9o.io`, has been switched off, so earlier versions cannot connect on their default address: upgrade, or set the base URL to `https://api.k9o.dev` (your organization's own address is `https://<org>.api.k9o.dev`). Change any `k9o.io` address in your configuration, network allow-lists and content security policies too.
- A sign-in made against the old address does not carry over: run `k9o auth login` again.
- Upgrade the gateway first or together: the wire JSON is snake_case, this CLI needs a gateway of the same generation, and the gateway refuses the old camelCase spellings (400 `K9O_RETIRED_WIRE_KEY`).
- A `--step-up-proof-cmd` command reads the challenge with snake_case keys (`scope_set_root`, `min_tier`, `max_age_sec`, `single_use`, `rp_id`) on stdin and prints `{"method":"dpop","proof":{"jws":"..."}}`: `proof` is an object, not a string.
- Functions deploy to the `sandbox` tier only, and a `bun` deploy of a `.tar` artifact is sent as `image`.
- The gateway answers 400 `unknown_descriptor_key` when a new migration, its `policy` or its `create_table` carries a key it does not know; it used to ignore such keys. A migration takes `version`, `slug`, `up`, `down` and `policy`; `policy` takes `collections` and `buckets`; `create_table` takes `name`, `columns` and `indexes`. If you keep your own notes in a migration file, take them out of new migrations.

### Breaking (names and ids in requests)

- Names and ids are always escaped in request addresses, and a name that is only dots is refused.

### Breaking (wire names)

- An event-trigger function's payload names the project, the commit time and the delivery id `project_id`, `triggered_at` and `event_id` (before: `projectId`, `triggeredAt`, `eventId`). A function that reads them reads the new names.
- `audit tail`, realtime and rollup streams read the gateway's snake_case frames. The output keeps its names.
- `k9o rollups subscribe` sends its start position as `?from_sequence=`.
- `k9o analytics upload --manifest` takes the same names as before (`displayName`, `partitionBy`, `residencyClass`, `storageTarget.bindingId`) and sends them in snake_case. A key it does not know is refused before sending.

### Changed (step-up challenge keys)

- The challenge printed on a missing step-up, and the JSON a `--step-up-proof-cmd` command reads on stdin, use `scope_set_root`, `max_age_sec`, `min_tier`, `single_use` and `rp_id`. A command that reads the old camelCase names needs the new ones.

### Breaking (secrets off the command line)

- A secret is never taken as a command-line value, which would show in shell history and the process list. The value of `--secret-access-key`, `--private-key-pem`, `--app-key` and `--api-token` (`byos-cred create`), `--value` (`vault-secret create` and `update`), `--mfa-code` (`login`) and `--client-secret` (`idp`) is refused, with no flag to allow it. The value is never in the error.
- Each secret has a file form (`-` is stdin): `--secret-access-key-file`, `--private-key-pem-file`, `--app-key-file`, `--api-token-file`, `--value-file`. A file must be readable by its owner only (not checked on Windows) and at most 64 KiB, and one trailing line ending is dropped. The environment variables stay (`K9O_BYOS_SECRET_ACCESS_KEY`, `K9O_BYOS_PRIVATE_KEY_PEM`, `K9O_BYOS_APP_KEY`, `K9O_BYOS_API_TOKEN`, `K9O_MFA_CODE`), and `K9O_VAULT_SECRET_VALUE` is new. Give a secret once: a file and its variable together are refused.
- `login --mfa-code -` reads the code from stdin; otherwise the prompt or `K9O_MFA_CODE`.
- `idp --client-secret-file` now takes `-` and applies the owner-only check.
- `byos-cred create` for `gcs` named a `--private-key-pem-file` flag that did not exist; it exists now, and the message names the real sources.

### Added

- `k9o ext-admin publications create <slug> --file <publication.json>`, `publications list <slug>` and `publications unpublish <slug> <publication-id>` manage the public pages made from an extension's own rows. The file (JSON or YAML; `endpoint`, `source`, `snapshot_columns`, `collection`, `fields`) is sent as written. `create` leaves the publication `pending`: the page is not live until the approval it prints is granted, and everything in the snapshot columns then becomes public. `unpublish` takes effect at once.
- `k9o ext-admin script-fetch-hosts list <slug>` shows the hosts an extension's scripts call and each one's mode, and `script-fetch-hosts set <slug> <host> --mode proxied|direct|unavailable [--no-browser]` changes one. `direct` (calls from users' devices) is approved by a person in the Console with a security key, for that host of that install, and sent once with the approval; a strict project then waits for a second admin, and the command prints the approval id. The other modes need no approval. An approval the gateway answers for another action, project or host is not sent. If the hosts changed since they were read, the command exits 69 (`CLI_SCRIPT_FETCH_HOSTS_CHANGED`, or `K9O_STATE_CONFLICT`) and asks you to list them again. On a gateway without this hand-off the grant is made in the Console: the command says so and exits 66.
- `script-fetch-hosts` takes a host with a port (`api.example.com:8443`) and lists local addresses. Direct calls to a local address are allowed in the Console only.
- `k9o custody rotate-credential --file <path|-> [--gate-token-file <path>] [--yes] [--no-browser]` replaces the stored credential of the project's attached key, for example an expired HashiCorp Vault token. The file holds the key settings exactly as attached with the new credential in `auth`; it must be readable by its owner only (`chmod 600`; not checked on Windows), and `-` reads it from a pipe. The credential is never taken from a flag, a positional or the environment, and is never printed, logged or put in a URL. The command shows the project, the provider and the key settings, asks before sending (or takes `--yes`, required with stdin or `--output json`), then has a person approve the step-up in the browser; the approval binds the key settings, not the credential, and the credential is sent once, in the rotation's request body. A strict project's approved gate token comes from `--gate-token-file`. Only the TypeScript SDK and the CLI have this call.
- The publishing commands of `k9o ext-admin` (`publish`, `install`, `deprecate`, `metrics`, `status`, `logs`) work from the npm-installed `k9o`. Before, Node could not load `@k9o/extension-cli` and the command said it was not installed. For these and for `k9o ext-dev`, `k9o` starts itself again under Bun, so `bun` must be on your PATH; without it they exit 2 with `CLI_EXT_BUN_REQUIRED`. A package that is installed but does not load is now reported as `CLI_EXT_TOOLCHAIN_BROKEN`, with the reason.
- `k9o ext-dev init | validate | schema | build | run | sim` (long form `k9o extension-dev`): the extension authoring commands, as thin entries to the optional `@k9o/extension-cli` package, loaded the way `ext-admin` loads its registered verbs. The development loop that was called `dev` is `run`. They run locally with no sign-in or token exchange, pass the package the flags you typed, print what it prints and exit with its exit code; the CLI adds no validator. `simulate` is another spelling of `sim`; `sim` passes its sub-command words (`call`, `hook`, `webhook`, `perm`, `reauth`; `permissions` is another spelling of `perm`) on to the package. Without the package they exit 2 with `CLI_EXT_AUTHORING_TOOLCHAIN_MISSING` (install `@k9o/extension-cli`); a package that lacks a command exits 2 with `CLI_EXT_AUTHORING_VERB_MISSING`, or `CLI_EXT_AUTHORING_SUBVERB_MISSING` for a `sim` sub-command. For `run` and `sim`, `--base-url` is passed to the package from `K9O_BASE_URL` or the active profile when you do not type it (the package's own `K9O_API_BASE_URL` wins); `--console-url` is passed only as typed. `validate --output json` turns on the package's `--json`; `--stub` is a switch. `k9o ext <slug> <verb>` is unchanged: no authoring names are reserved on it. The manifest generator now also reads the switches a command file's sibling files declare, so `--no-browser` shows as a switch in `command-manifest.json` for `org ownership-transfer accept` and `vault wrapped-keys download`.
- `k9o export open --archive <file> --key <file> --manifest-sha256 <hex> --out <file>` decrypts a secure DEK export archive on the tenant's machine, offline, for `hpke-x25519`, `hpke-p256` and `rsa-oaep-3072`. `--manifest-sha256` (from the export receipt) is required. The manifest is checked against it, every sealed DEK against its manifest digest, and the key against the manifest's destination key before anything is decrypted. The DEKs go to a new 0600 file, one JSON line each, never overwriting a file; nothing secret is printed. A refusal exits 1 with its reason and writes nothing. The key is PKCS#8 (PEM or DER), or the raw 32-byte scalar (hex or base64) for the two HPKE key types. A key file that group or others can read is refused on POSIX (`chmod 600`; not checked on Windows), a symbolic link at `--out` is refused, and every sealed DEK must be of the manifest's destination key type. Both manifest formats open, v1 and v2; the summary shows the protected values that v2 counts as left out, and says when a v1 archive does not give the number.
- `k9o vault-secret reveal` answers the reveal's step-up. A person's session that is asked for one approves `vault.reveal` on the secret's `sec_` id in the browser (the CLI prints the Console address and a code; `--no-browser` keeps it from opening one), then the same reveal, with the same reveal challenge, is sent once more with that approval. The challenge is minted once per command, and the approval is never sent twice.
- `k9o migration apply`, `k9o policy validate` and `k9o policy apply` read YAML as well as JSON, whichever the file holds; files named together or through `include` can mix the two. YAML 1.2 rules apply: `true` and `false` are the only booleans (`no` and `off` are strings) and a date is a string. A key written twice, more than one document in a file, an unknown tag, and a number JSON cannot carry are refused before anything is sent.
- `k9o migration apply` sends the migration file exactly as written, in the gateway's wire format (`create_table`, `primary_key`, ...), with `@k9o/core`'s `migrations.applyWire`. Leave the migrations you have already applied as they are, old key names included: the gateway skips one that is sent again unchanged, and refuses one that was edited, so a file holding your whole history keeps working. A new migration uses `owner_column` and `cross_border_basis` in `residency`, and `depends_on` and `target_column` in `references`; the gateway refuses the camelCase forms and names the right one.
- A step-up approval prints the address and the code only; no parameters digest is shown, and the approve page shows none.
- Organization ownership transfer: `k9o org ownership-transfer create <userId> [--former-role ORG_ADMIN|ORG_BILLING_ADMIN|ORG_MEMBER]`, `list [--status a,b] [--cursor] [--limit]`, `get <id>`, `accept <id>`, `cancel <id>` and `decline <id>`, and `k9o me ownership-transfers [--direction incoming|outgoing] [--status a,b]`. `create` (the owner's offer) and `accept` (the recipient) need the person's own step-up and use the browser approval of `k9o keys rotate` (the approval covers the recipient for `create` and the offer for `accept`, on the organization, with no project), including `--no-browser`, and `--step-up-proof-cmd` for a workload (refused for a person before anything is sent); `get`, `cancel` and `decline` need none.
- `k9o data get <collection> <id> [--reveal <columns|*> --reveal-purpose <text>]` reads one record. With `--reveal` the protected columns named come back in the clear and the purpose is written to the audit log. The columns and the purpose go in the request body, never in a URL. It needs PROJECT_ADMIN or the `fields.<column>.reveal` grant for every column named; if one is missing, the whole read is refused. `*` reveals the columns you may reveal; the others print their stored protected form, not the value. A reveal with no purpose, or a purpose with no reveal, is refused before any request. On our cloud, encrypted and protected fields aren't available yet for a project that uses its own key (BYOK or HYOK).
- `k9o data get --reveal` approves a person's step-up in the browser: on 401 `K9O_STEP_UP_REQUIRED` it starts a `data.reveal` hand-off for that collection, columns, purpose and record, and sends the read once more with the approval (`--no-browser` supported).
- `k9o me sessions list` prints each session's device name, location and last-active time in place of the user agent.
- `k9o ledger verify --export <file> --jwks <file> [--anchors <file|dir>] [--issuer <url>]` checks a gateway audit-log export against its anchors, offline. `--export` is given once per chunk. `--jwks` is required and is never read from the export or fetched; the command makes no network call and opens none of the files, it passes the paths to `kibo-ledger-verify` and returns its verdict and exit code unchanged. Needs a `kibo-ledger-verify` that supports export mode.
- `k9o ledger verify --bundle <file> --key-set <file> [--ledger <file> [--ledger-signature <base64|@path>]]` checks a compliance export bundle offline against the ledger-signing keys in the key set (the same set as file mode). The command makes no network call and opens none of the files, it passes the paths to `kibo-ledger-verify` and returns its verdict and exit code unchanged. `--bundle` cannot be combined with `--file`, `--stdin`, `--export`, `--signature` or `--format`. Needs a `kibo-ledger-verify` that supports bundle mode.
- The browser opener runs no shell and opens only a plain http(s) address with no whitespace or shell metacharacter: on Windows it uses `rundll32.exe url.dll,FileProtocolHandler` instead of `cmd /c start`, so a `&` in an address from the gateway can no longer run a second command. A refused address is still printed.
- A person's step-up is approved in the browser: `k9o keys rotate`, `k9o auth-migration secrets` and `k9o auth-migration rollback`, when the gateway answers 401 `K9O_STEP_UP_REQUIRED` to a person's own sign-in, start a hand-off for that one action on that one key or run (on the session's own organization address), print the Console address and a short code, and poll until you approve there with your passkey. The call is then sent once more, with the approval in the `X-K9O-Step-Up-Handoff` header and never together with a dpop proof. The code is typed on the page and is never put in a link; only the plain address is opened, and not in CI, with no terminal, or with `--no-browser` / `K9O_NO_BROWSER=1`. The instructions go to stderr, so `--output json` keeps stdout for the result. It stops on a denial (exit 66), an expired or already collected request (exit 74) or Ctrl-C (exit 130, nothing changed), and slows down when the gateway says so (up to 60 seconds between polls). An approval is one try: whatever the call answers after it was sent, the CLI does not retry and says to run the command again. `rollback` takes two approvals, one for the call that requests it and one for the call that pushes it after another admin approved, and says so before the first. A service token or personal access token gets a message that this needs a person's own sign-in; a sign-in for another organization than the address used, and a platform with no Console configured, each get their own message. The hand-off code and the approval are never printed or stored.
- A hand-off that fails with 400 `K9O_STEP_UP_HANDOFF` `policy_changed` says the policy changed after the request was made and to run the command again. A 403 `K9O_MFA_METHOD_NOT_ALLOWED` says the organization's policy does not allow that second factor and lists the allowed ones (an authenticator app, a passkey) to approve with on the next run.
- `k9o function deploy` ships a `bun` function as a bundle by default and sends `packaging` to the gateway. `--artifact <file>.ts` (`.mts`, `.cts`, `.tsx`, `.jsx`) is built to ONE file with `bun build --target=bun` (Bun must be on PATH; under Bun the CLI uses that Bun) in a temporary directory that is removed before the command returns, and uploaded as `application/javascript`; a `.js`, `.mjs` or `.cjs` file is uploaded as it is. The bundle must be UTF-8 text, not empty and at most 32 MiB, checked before any request. A `.tar` is an image: with no `--packaging` it deploys with `packaging: "image"`, and the `index.json` `latest` check runs for image archives only. A bun deploy always sends its packaging; with `--artifact-key` and no `--packaging` it follows the key (`.tar` image, otherwise bundle). `rust`, `go` and `zig` send `packaging` only when you pass `--packaging image`. Refused before any request: `--packaging bundle` with a runtime other than `bun`, a `.tar` as a bundle, a script as an image, a file whose extension says neither (add `--packaging`), a key of the other kind, and the gateway tier with `--packaging`.
- `k9o audit query` and `k9o audit export` take `--target-kind <kind>` and `--target-id <id>`, exact-match filters on the event's target. Before 1.6.0 these flags were refused.
- `k9o audit changes <event-id> [--proof] [--key-file <path>] [--json]`: what one write changed, field by field. A project that holds its own key answers sealed; with `--key-file` the CLI opens each value on your machine and checks it against its commitment (and, with `--proof`, the transaction root). A value that does not check shows as `[failed]` with the reason in place of the value, and the command exits 1. The key is read from a file only: never from an argument or an environment variable (`--key`, `--private-key` and the like are refused by name), and a file that group or others can read is refused before anything is sent. There is no OS keystore support, so `--keystore` is refused. The key is not sent or printed, and its buffer is overwritten after use.
- `k9o audit changes <event-id> --record-id <id> [--collection <name>]`: one record of the event, and its collection when the event wrote the same id in two. A journal sealed in format 2 (AES-256-GCM-SIV) opens with `@k9o/kibo` 1.5.2 installed beside the CLI (an optional dependency at that exact version; its Kibo core must be 2.16.7 or later). It is looked up only for a format-2 answer with a key file, and nothing falls back to another cipher. Without it, or with another version, the values show as `[failed]` with `aead_siv_unavailable` and a note naming what is missing; format-1 rows open either way. The standalone binaries do not carry `@k9o/kibo`.
- `k9o audit changes --key-file` always asks for the path (`proof=1`) and requires it. Each side is tagged `[verified]`, `[vouched]` (the gateway checked it), `[sealed]`, `[erased]` or `[failed]` (an unreachable value is `[failed]` with `server_unavailable`, and the command exits 1), and a legend under the values explains the tags that appear, including that the root is not yet checked against the audit chain.
- `k9o audit journal settings`, `k9o audit journal set-retention <days|never>` and `k9o audit journal register-key (<public-key> | --key-file <path>)`. Lowering the retention and registering a key need a fresh step-up: without `--step-up-proof-cmd` the requirement is printed and the command exits 66, as for `k9o keys rotate`.
- `--proof` is a switch that takes no value.
- `k9o login` is a browser device login by default: it prints a short code and the Console address, opens the address when it can, and polls until the operator approves in the Console, then stores the session exactly as the password login does (same credentials file and mode, same refresh). It stops on a denial, an expired code or the code's lifetime, retries a failing connection a bounded number of times, and ends cleanly on Ctrl-C with nothing saved. The device code and tokens are never printed. `--no-browser` / `K9O_NO_BROWSER=1` (also CI and non-terminal runs) print without opening a browser.
- `k9o login --method password` (or `K9O_LOGIN_METHOD=password`) is the explicit email and password sign-in, unchanged. Without `--method`, `--email`, `--mfa-code` or `K9O_PASSWORD` select it, so existing scripts keep working; `--email` and `--mfa-code` are refused with `--method device`. There is still no `--password` flag.
- `k9o auth-migration create|get|users|hash-parameters|secrets|rollback|finalize|end`, over the new `client.authMigrations` calls. Hash parameters and the vendor export are read from `--file <path>` or `--file -` (stdin) only; a flag that would carry one (`--salt-separator`, `--signer-key-ref`, `--rounds`, `--mem-cost`, `--password`, `--secret`, `--hash` and the like) or a stray argument after the run id is refused before anything is read or sent, naming the flag but never the value. A JSON parse error does not quote the file. Nothing from the file is printed: `hash-parameters` prints the run, `secrets` prints counts. `secrets` takes the type from the file's `.csv` or `.json` extension, or `--type` for stdin. `secrets` and `rollback` take `--step-up-proof-cmd`, as `k9o keys rotate` does.
- `k9o ext-admin config <slug> <key>` shows one setting and `--value <json>` sets it; `--expected-revision <n>` sends that revision instead of reading it first (for `--set` too). `k9o ext-admin own-config <slug>` and `k9o ext-admin erasure-matches <slug> <delivery-id>` are the extension's own reads, with its plugin token.
- Key-bound workload sign-in: `--workload-key <path>` (or `K9O_WORKLOAD_KEY`) with `--workload-id swi_...` signs in with a DPoP proof of the workload's registered P-256 key (PEM or JWK file), sends no external token, and proves the same key on every request. The key file picks the branch: setting an OIDC token source with it, or giving an Ed25519 or RSA key, is refused before any request. `k9o whoami` reports `key-bound-workload`.
- Workload sign-in, key-bound or federated, refuses a plain `http` base URL unless the host is loopback (`localhost`, `127.0.0.1`, `[::1]`, `*.localhost`), before any token is read or request is sent: over plain http an external OIDC token would travel in clear. One stderr warning when the `--workload-key` file is readable by group or others; it does not refuse.
- `k9o query --limit <n>` and `--timeout <seconds>`. When a result is cut short by the row cap or the response size cap, one line on stderr follows the rows and says which; `--output json` carries `meta` unchanged.
- `k9o vault status`, `k9o vault signing-keys`, `k9o custody trust` and `k9o exit attestations list|get`: read-only views of the key vault, over the new SDK calls. `vault status` needs a person's sign-in: service, workload and `tok_` tokens, extensions, end users and delegated callers are refused. Its `byokRef` is `provider`, `region` and the key fingerprint (`null` unless the caller is an administrator or auditor), its `hyokRef` is `provider` and the cluster id, and its last completed job has `job_id`, `completed_at` and `to_mode`. Any field inside these objects can be null.
- `k9o function get` shows the gateway's `errorDetail` under `status: error` (the reason a converter refused the archive); `k9o function deploy` prints it when its own answer already has status `error`. Nothing is added for other statuses.
- `k9o function deploy --artifact <file>` reads the tar before uploading and refuses, with `K9O_INVALID_FIELD_VALUE` (`context.field` `artifact`, exit 2) and no request, a readable tar that has no root `index.json` (the converter reads only the OCI layout; a docker-save-only archive is one), and one whose `index.json` has no manifest, or more than one, with `org.opencontainers.image.ref.name` exactly `latest`. A file that is not a readable tar, or is cut short before its index, is sent as before. `--artifact-key` is not checked.

### Changed

- The CLI sends and reads the gateway's snake_case JSON. Command arguments, input files, the credentials file and the field names in `--output json` results are unchanged. One difference: in a `--output json` error, the keys inside `context` are the gateway's own, so `context.stepUp` is now `context.step_up` (the challenge's own fields keep their names).
- `k9o audit query` takes `--actor-kind` and `--outcome`; `k9o org audit query` reads `ts`.
- Behaviour change: `--step-up-proof-cmd` (`k9o keys rotate`, `k9o auth-migration secrets|rollback`) is now for workload sessions only, and accepts only `dpop`. A person's session (a `k9o login` profile, or a service token) that passes it is refused with exit 2 before any request is sent, saying a person's step-up is approved in the browser and to leave the flag off. A `webauthn` answer from the command is refused for everyone with `K9O_STEP_UP_PROOF_COMMAND_FAILED`. Without the flag a person goes through the browser approval (see Added); a workload still gets the step-up requirement and its challenge and exit 66, and never starts a browser approval.
- A request that the gateway refuses with a 401 in the middle of a command (an access token that expired while it ran) refreshes the session once and is sent again once, then the command goes on. Parallel requests share one refresh; the new credential is saved as at command start; a second 401 surfaces as before and a failed refresh gives the sign-in-again error. Only a request that is safe to send twice is resent: GET, HEAD, OPTIONS and DELETE, or a request with an `idempotency-key` header. A POST, PUT or PATCH without one gets its 401 unchanged.
- `--step-up-proof-cmd` (`k9o keys rotate`, `k9o auth-migration secrets|rollback`) runs the command with a minimal environment: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TMPDIR`, `TERM`, `TZ`, `SystemRoot`, `ComSpec`, `PATHEXT`, `K9O_STEPUP_METHOD` and `K9O_STEPUP_URL`. Tokens and other variables (`K9O_SERVICE_TOKEN`, `K9O_WORKLOAD_KEY`, `K9O_OIDC_*`) are no longer passed on; put what the command needs inline in the command string.
- `k9o auth-migration secrets --step-up-proof-cmd` sends the export once: the step-up challenge comes from a request with no body first.
- `k9o ai generate` help and README now say a model served by an outside provider answers 400 `K9O_INVALID_FIELD_VALUE` (reason `tenant_key_only`), not 501.
- `k9o ext-admin config` calls `client.extensions.installConfig` instead of the raw route; the requests it sends are unchanged.
- `k9o function deploy --runtime rust|go|zig` deploys to the sandbox as a `.tar` image, as the gateway now accepts them; the client-side refusal of every WASI label is narrowed to `tinygo`, `assemblyscript`, `c` and `cpp`, which have no tier yet and are refused before any request.
- `k9o function deploy` takes only `--tier sandbox`: any other value, `gateway` included, is refused before any request, as the gateway now refuses it with `K9O_INVALID_FIELD_VALUE`. A `.wasm` file passed to `--artifact` is refused before upload.
- `k9o login` refuses a plain `http://` base URL to a host that is not loopback before the email or password is asked for, with `K9O_INVALID_BASE_URL`. Every other command does the same through the SDK client. `K9O_ALLOW_INSECURE_HTTP=1` (or `true`) allows it for that run, with one warning naming the host; it is never written to or read from a profile, so a later run without it is refused. Workload sign-in, key-bound or federated, refuses plain http off loopback whatever `K9O_ALLOW_INSECURE_HTTP` says, through the same shared rule.
- The GitHub Actions OIDC token request refuses an `ACTIONS_ID_TOKEN_REQUEST_URL` that is plain `http://` to a host that is not loopback with `K9O_INVALID_FIELD_VALUE` and `context` of `{ field, host }`, before the request token is put in a header and before anything is sent. `K9O_ALLOW_INSECURE_HTTP` does not apply to it. Its redirects follow the shared policy: the request token never goes to another origin, and a hop to plain http is refused with `K9O_REDIRECT_REFUSED`.
- The workload token exchange follows redirects under the shared policy (a body never goes to another origin, never to plain http). A key-bound session's DPoP token and proofs go only to the session's own host or its regional host. The token for registered `ext-admin` verbs goes only to the client's own host or its regional host, and their redirects follow the same policy.
- `--step-up-proof-cmd` prints `{"method":"dpop|webauthn","proof":{...}}`: the proof is the method's own object (`{"jws":"..."}` for dpop, `{"response":{...}}` for webauthn), as the gateway reads it, not a string. A bare string is refused with `K9O_STEP_UP_PROOF_COMMAND_FAILED`.
- The DPoP `htu` follows the gateway's rule: no query or fragment, `https` and no default port for any host but loopback, which keeps its own scheme and port. A proof for a plain-http internal host now passes the gateway's `htu` check, in the federated and key-bound sign-in and on every call after it.
- `--step-up-proof-cmd` accepts the methods `dpop` and `webauthn`. `mtls` is no longer offered for a workload's key, so a command that prints it is refused.
- `k9o login` and `k9o init` keep their prompt label when you edit the line: a backspace used to redraw a bare `> ` over `email: ` and the label disappeared.
- `k9o login --base-url` takes the org from an org host (`https://<org>.api-<region>.<domain>`), so a user in several orgs no longer gets `K9O_MULTIPLE_ORGS_AVAILABLE` for an org the URL already names. A different `--org` is refused before any request.
- `k9o storage buckets delete <name>` no longer takes `--empty`: the gateway refuses a bucket that still holds objects (409 `bucket_not_empty`) and has no purge option. The success line reports the function triggers removed with the bucket.
- `k9o function deploy --runtime` accepts exactly eight labels: `bun`, `rust`, `go`, `tinygo`, `zig`, `assemblyscript`, `c` and `cpp`. `python`, `java`, `kotlin`, `dotnet`, `swift`, `php` and `ruby` are refused before any request, with `context.field` `runtime`. Only `bun` can be deployed: the other labels are refused before any request. A `.wasm` file under `bun` on the sandbox tier is refused before upload.
- `k9o function deploy --packaging bundle|image`. Checked, and sent for `bun` (see the 1.6.0 entry above).

### Fixed (regional address)

- When your organization or its project is in another region, the gateway answers `421 K9O_WRONG_REGION` with the regional address. A command that only reads, or that sends `PUT` or `DELETE`, is now sent there once and completes. Any other command is not repeated: it fails with `K9O_WRONG_REGION` and prints the address in `context.base_url`. Sign in there with `k9o login --base-url <address>`, then run it again. When the answer gives no address, the command fails with `K9O_WRONG_REGION` and nothing is sent again.

### Fixed (role grants filter)

- A step-up that can't be met from the CLI (`context.step_up.unsatisfiable`, or reason `session_required`) shows the gateway's message and exits non-zero. It starts no browser approval, runs no `--step-up-proof-cmd`, and looks nothing up.
- `end-user role-grant list` filtered by end user sends `end_user_id`, the name the gateway reads.

### Fixed

- Ending one of your own sessions (`k9o me sessions revoke`) now works; it was refused as not implemented.
- `k9o ext <slug> <verb>` calls the address the gateway serves, `/@<project>/extensions/<slug>/api<path>`. It repeated the extension's slug after `api`, an older form the gateway no longer serves, so an extension's commands failed.
- A 401 `K9O_STEP_UP_REQUIRED` no longer refreshes the session, and a request carrying a step-up approval is never resent after a 401.
- A person's session that still gets `K9O_STEP_UP_REQUIRED` is told the step-up is approved in the browser (the CLI prints the Console address and a code), not to use `--step-up-proof-cmd`; `k9o audit journal set-retention` and `register-key` say they do not start that approval from the CLI. A workload session keeps the `--step-up-proof-cmd` hint.

## 1.5.2

### Changed

- The `tierGating` option is removed from sign-in provider creation; the platform no longer gates features by plan.
- README: Architecture at a glance, illustrations, and the package table lists only the packages for that SDK.

## 1.5.0

### Added

- `command-manifest.json`, shipped in the package and generated from the CLI's own source with `bun run manifest`: every command with its usage line, a runnable sample, its flags and the SDK methods it calls (written as the OpenAPI `x-sdk-method` field writes them). A command that calls a gateway route directly, such as `k9o ext-admin list`, lists that route in `restRoutes` and in `restRouteIndex`. A test fails when the file is stale or names an SDK method the client does not have.
- Short forms for the three flags every command shares: `-O` for `--org`, `-P` for `--project` and `-p` for `--profile`. The long forms stay canonical.
- Keyless CI sign-in works with the default (key-bound) workload: the CLI keeps the exchange key in memory and sends a fresh DPoP proof with every request (method, URL and a hash of the token), so commands after the exchange are admitted. A workload registered in bearer mode keeps sending the plain Bearer token.
- `k9o idp list|create|update|test` for the identity providers your project's end users sign in with (project admin). The client secret is read from `--client-secret-env` or `--client-secret-file`, never from a flag.
- `k9o me api-tokens create --tier readonly|readwrite|admin` replaces `--operations`: a token has one tier, sent as `scopeManifest.tier`, and `list` shows it. A readonly token can still decrypt (decrypt counts as a read). Needs the gateway release that carries the tiers; the older `operations` form stops working at that release.
- `k9o crypto mode --crypt NAME` asks about that crypt (`GET /crypto/mode?crypt=NAME`), so a personal access token or workload policy scoped to named crypts can read the mode. Without it the call is unchanged.
- `k9o crypto federated-token --crypt K [--op encrypt|decrypt|rewrap] --out FILE|--out-fd N|--out - [--force]` writes the short-lived identity token for your own cloud's token exchange to a file (mode 0600, an existing file refused unless `--force`), an open file descriptor (3 or higher) or, only when asked, stdout. Without a destination it is a usage error. stdout otherwise shows `expiresAt`, `issuer`, `subject`, `audience` and `kid`, never the token.
- `k9o keys list [--all]|get <key-id>|rotate <key-id>` for the project's encryption keys (metadata only). `list` is not paged. `rotate` needs a fresh MFA step-up: when it is missing the CLI prints the requirement and the challenge, exits 66 and does not retry.
  `rotate --step-up-proof-cmd '<command>'` answers the challenge with your command: the challenge is JSON on its stdin, the method and URL are in `K9O_STEPUP_METHOD` and `K9O_STEPUP_URL`, and it prints `{"method":"dpop|mtls|webauthn","proof":"..."}`. The rotation is sent once more with the proof; the proof is never printed.
- `k9o crypto encrypt|decrypt|rewrap --crypt K [--context C] [--in FILE|-] [--out FILE|-] [--encoding utf8|base64]` for server-side encryption with the project's platform-managed key (encrypt checks the project's custody mode on every call; a project whose key is held in your own KMS or HSM, BYOK or HYOK, gets `K9O_ZK_CLIENT_CORE_UNAVAILABLE`, exit 73, with nothing sent, and should use client-side `kibo.encrypt` and `kibo.decrypt`; an unknown or missing custody mode answer fails with `K9O_CRYPTO_CUSTODY_UNKNOWN` and a failed mode call shows its own error, neither sending anything), `k9o crypto mode` to print the custody mode and epoch,, and `--items-file FILE` for a batch of up to 100. Nothing is retried; errors print with their code (for example `K9O_ENVELOPE_INTEGRITY_FAILURE`, exit 70).
- `k9o audit replay [--after-audit-event-id ID | --from-sequence N] [--limit N]` prints one page of audit events in order (`events`, `nextCursor`, `hasMore`).
- `k9o analytics` (aliases `dataset`, `datasets`): `list|get|create|delete|query|read|materialize|write|upload|download-original`, plus `rollups create|list|delete|reattest <dataset>` and `schedules create|list|delete|reattest <dataset>`.
  `upload` takes a file path (format from the extension, `--dry-run` to preview); `download-original --out <file>` saves the original upload. `reattest` is human-only: a service, workload or extension token is refused (`K9O_RBAC_DENY`, exit 67).
- `k9o rollups list|read|subscribe`; `subscribe` follows a rollup live, one cell (the payload) per line, until interrupted or `--count`. A suppressed cell shows its status and reason; a cell the stream re-sends prints once.
- `k9o audit tail [--type T ...] [--json]` now follows the audit log live, one event per line, until interrupted (Ctrl-C exits 0). `--type` may be repeated. `--json` is the same as `--output json`. Each event has `auditEventId`, `type`, `actorType`, `occurredAt`, `outcome` and `eventId` (the stream message's id), and prints once.
- `k9o audit recent [--since-minutes N] [--limit N]` is the previous one-off fetch of recent events (it was `audit tail`).
- `k9o metadata filter|set|search|nearest|index get|index declare` for declared metadata columns. `filter --surface <s> [--where <json>] [--limit N] [--cursor c]` prints `More: --cursor <c>` when another page exists;
  `set <collection> <id> --set <json>`; `search --surface S --field F --q Q`; `nearest --surface S --column C --embedding <json>|--embedding-file <path|-> [--k N] [--metric M]`;
  `index declare <collection> --columns <json>` replaces the declaration. Column names get the `metadata.` prefix when omitted.
- `k9o approvals list` takes `--cursor` and prints `More: --cursor <c>` when another page exists. `k9o approvals bulk` prints the rows that failed (`id  code  reason`) after the decided ids; the call itself still succeeds.
- `k9o approvals comment <id> --body <text> --visibility everyone|approvers_only` posts a comment on a pending change (`--visibility` is required, there is no default) and `k9o approvals comments <id> [--limit N] [--cursor c]` lists the comments you may see, oldest first, with `More: --cursor <c>` when another page exists.
- `k9o custody status` shows the project's key custody: mode, whether an external source is attached, provider, last job and, for an HSM, vendor, cluster and region (`--output json` prints the gateway answer). Read-only; needs the project-admin or project-auditor role.
- `k9o data insert|update|delete` write one record; `--require-approval` queues the write and prints the change id to decide with `k9o approvals`.
  `--data` takes JSON inline, `@file`, or `-` for stdin.
- `k9o function trigger list|create|update|delete` for a function's event triggers. `create` takes `--collection`, `--events insert,update`, `--filter`, `--disabled` and `--log-ok-invocations`;
  `update` also takes `--clear-filter`, `--enable` and `--disable`.
- `k9o schedule list|get|create|update|delete|runs|run-now` for scheduled triggers. `create` takes `--function`, `--cron`, `--timezone`, `--catchup`, `--collection`, `--disabled` and `--log-ok-invocations`.
  A schedule interval under 5 minutes is rejected with 400 `K9O_INVALID_FIELD_VALUE` (field `schedule_expression`), on every plan.
- `k9o end-user list|get` and `k9o end-user role-grant list|grant|revoke`. A role is any string; revoking an unknown grant prints `revoked: false`.
- `k9o vectors nearest <collection> --vector <json>|--vector-file <path|-> [--top-k N] [--min-score X] [--metric cosine|euclidean|dot] [--filters <json>]` finds the nearest stored embeddings, closest first.
- `k9o vectors upsert <collection> --rows <json>|--rows-file <path|->` stores 1 to 1000 rows. The collection name starts with `_`.
- README sections for the new commands.
- README: what an event-trigger function receives (the JSON payload, redaction, `triggeredAt`, and deduping on `eventId`).

### Fixed

- Every secret prompt (`k9o login`, `byos cred`, `vault secret create|update`) is read without echo on a terminal. `k9o login` no longer takes `--password`, since a password on the command line shows in shell history and the process list: type it at the prompt or set `K9O_PASSWORD` in a script. Passing the flag is a usage error and sends nothing.
- `k9o login` waited for the email and then exited without asking for the password, because the second prompt read from a stream the first had paused. The email, password and MFA prompts now share one reader, so lines typed or piped together are each used in turn, and the password is no longer echoed. `k9o init` uses the same reader.
- A gateway error whose `recommendation` is an object printed `[object Object]`, and during a workload token exchange it crashed with `acc.split is not a function`, hiding the real code and exit status. The action text is printed, and the exchange keeps the gateway's code, message and status.
  `--output json` errors add `retryAfterSec` when the gateway asks you to wait.

## 1.4.0 — 2026-10-26

### Added

- `k9o ai generate <prompt|-> [--model <id>] [--max-tokens N] [--temperature T]` prints generated text; usage goes to stderr.
- `k9o stream create|list|get|delete|publish|tail|replay` for a project's data streams.
- `k9o stream publish <slug> --data <json|@file|->` (stdin with `-`) and `--subject`.
- `k9o stream tail <slug> [--from <sequence>] [--count <n>]` follows a stream live, one event per line (JSON lines with `--output json`).
  It reopens the connection from the last sequence and runs until interrupted.
- `k9o stream replay <slug> [--from N] [--until N] [--limit N]` reads a bounded range.
- A lone `-` is accepted as a flag value, so `--data -` reads stdin.
- `k9o approvals list|get|approve|reject|bulk` for the pending-change queue. `approve` reports when more approvers are needed.
  `bulk --action approve|reject --criteria '<json>' [--reason <text>]` prints the ids it decided; rows that fail are skipped without a report.
- `k9o approval-policy list|create|delete`; `create` takes `--collection`, `--operation`, `--action` and `--predicate '<json>'`.
- `k9o schema collections [--limit N] [--cursor c]` lists the project's collections and prints the cursor of the next page.
- README sections for `k9o query`, `k9o search` and the new commands.
- Keyless sign-in from CI. `--workload-id swi_...` (or `K9O_WORKLOAD_ID`) exchanges an external OIDC token for a short-lived platform token, held in memory for the run.
- The OIDC token comes from `--oidc-token-file`, `K9O_OIDC_TOKEN`, or the GitHub Actions token endpoint (`--oidc-audience` / `K9O_OIDC_AUDIENCE`; the job needs `permissions: id-token: write`).
- `k9o whoami` reports `federated-workload` mode with the workload, org, project and token lifetime.
- Known limit: the exchanged token has no project grants yet, so commands after the exchange are refused. Use `K9O_SERVICE_TOKEN` to run commands in CI until then.

### Changed

- Function deploy examples use the sandbox tier.

## 1.3.0 — 2026-10-26

The CLI now matches the gateway routes exactly.

### Changed

- `k9o login` signs in as the operator. MFA comes from `--mfa-code`, `K9O_MFA_CODE` or a prompt. `--project` is optional.
- Operator sign-in is by password.
- `K9O_SERVICE_TOKEN` signs in CI runs with no login. `K9O_ORG` and `K9O_PROJECT` apply to every command.
- `k9o project create` takes `--region` and the custody modes `PLATFORM_MANAGED`, `SKR`, `BYOK` and `HYOK`.
- `k9o function deploy` uploads the artifact: `--artifact <file>`, or `--artifact-key` with `--version`. `--tier` is `gateway` or `sandbox`.
- `k9o audit tail` is a one-off fetch, not a stream.
- Signed URLs from `k9o storage objects sign` last at most 900 seconds, whatever `--expires-in` asks for.
- `k9o ext <slug> <verb>` works for a signed-in operator only.
- `stack`, `showroom`, `up` and `doctor` need a `k9o-core` checkout. `ledger verify` needs the `kibo-ledger-verify` binary.
- README: command reference, flags and examples rewritten from the source.

### Removed

- `project delete`, `function logs`, `ext-admin available`.
- `me notifications`, `me audit-log`, `me data-export`.
- `org groups create` and `delete`, `org members get`, `org smtp get`, `org audit tail`.
- `storage buckets` flags `--public`, `--versioning` and `--delete-after-days`.
- `audit` flags `--target-kind` and `--target-id`.
- `policy apply --name`.

### Added

- Nothing.

## 1.2.0 — 2026-10-25

- The README now introduces the Kilimanjaro building blocks (Keep, Pulse, Gate, Kibo). No change to the public API.

## 1.1.1 — 2026-10-25

- Documentation links corrected: the documentation hub is https://docs.kilimanjaro.dev, with the website, platform API and console listed in a Links section. Package metadata points at the same places.

## 1.1.0 — 2026-10-25

- Documentation rewritten with runnable examples and expected output; internal cross-references removed from the published sources. No change to the public API.


## 1.0.0 — 2026-10-23

First public release. See the README for the full API overview.
