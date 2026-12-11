# @offckb/cli

## 0.5.1

### Patch Changes

- e8bf66e: Adopt flat v0.4.x `ckb-debugger` installations under `tools.rootFolder` during plugin migration without removing the shared tools directory.
- 089744a: Use the selected CKB executable (from `--binary-path` or a non-default CKB version) when deriving Fiber chain hashes during `offckb node --fiber` startup instead of falling back to the default CKB binary.
- 6a949e2: Honor the configured `offckb` proxy on every permitted redirect hop during binary tool catalog downloads, while bounding proxy connection setup by the download deadline and redacting sensitive URL query parameters from transport errors.
- 277c9b3: Bundle the mainnet-deployed SPHINCS+ quantum-resistant lock (Pure C all-in-one) into the local pure-devnet genesis and record published mainnet/testnet parameters in system scripts.
- 604b93e: Upgrade `tar` to v8 (`^8.0.2`), migrate tar extraction/parsing calls to the v8 API, and patch transitive `cross-spawn`, `ws`, and `node-forge` security advisories. Minimum supported Node.js version is now `>=22.0.0` (Node 20 support removed as required by `tar` v8).

## 0.5.0

### Upgrade notes

- Existing v0.4 devnets can restart with their original options and data. Fresh devnets include Fiber contracts in genesis. To use Fiber on an older chain without those contracts, back up and rebuild the devnet, then regenerate cached system script references and redeploy local contracts.
- `offckb accounts` includes built-in test private keys by default, including in JSON. Add `--hide-private-keys` to preserve the previous default. Mainnet forks still hide keys unless explicitly requested.
- The native debugger is now managed as a binary tool plugin. `offckb install ckb-debugger` remains available, and new downloads follow the catalog pin. Qualifying legacy installs can be adopted offline. Replace hard-coded legacy paths with `offckb plugin which ckb-debugger`.
- Settings mutations now fail when the settings file is invalid, unreadable or unwritable. `offckb clean --data` also removes managed Fiber stores when present, and `offckb node stop` can refuse while separately managed Fiber nodes are running.

See the [v0.4.x to v0.5.0 migration guide](docs/migration.md#migration-from-v04x-to-v050) for commands and early canary migration.

### Minor Changes

- 2054548: Add Fiber (FNN) support to plain local devnets with the bundled FNN v0.9.0 integration. `offckb node --fiber` starts CKB, miner, RPC proxy and FNN nodes together. Use `offckb fiber start` to add Fiber to a running devnet, or `offckb fiber init` to prepare and customize per-node configuration before starting. Restarts reuse the saved FNN path, configs, keys and stores. See the [Fiber devnet guide](docs/fiber-devnet.md) for status, logs and cleanup.

- d9b88c1: Add binary tool plugins (`kind: "binary"`): offckb manages native binaries (starting with ckb-debugger and ckb-cli) in the plugin registry with one lifecycle — install/update/remove/list — a stable path per tool, PATH shims with ownership markers (including a real `.exe` on Windows), and `OFFCKB_TOOL_<COMMAND>` env export via `offckb plugin which` / `offckb plugin env`. Binary tools come from the official catalog (pinned per-platform descriptors in `tools/`, reviewed with each release) or from a local directory via `offckb plugin install ./dir`; they always run natively with the user permissions. `offckb plugin list` shows the catalog with check marks. Existing ckb-debugger installs are adopted without re-downloading, `offckb install ckb-debugger` stays as an alias, and `offckb debugger` argument passthrough is fixed.
- 96094c8: Prepare Fiber devnets with optional `fiber init`, persistent full node configs, explicit funding-account bindings and per-node RPC management tokens. Direct starts still initialize new environments automatically; subsequent starts preserve configs and data and reuse the saved program. Add nodes with `fiber init --add`, including unfunded random accounts. Status reports custom configs and distinguishes authentication failures from stopped nodes.

  Clarify that stop/start preserves data while clean commands reset it; devnet config editing no longer recommends deleting chain and Fiber stores for normal runtime changes. The unreleased legacy Fiber configuration format is not migrated.

- 86592d5: The official binary tool catalog now uses pinned per-platform descriptors (`tools/*.json`): every catalog entry declares exact asset URLs, SHA-256 digests, archive members and argument/environment bindings as data, reviewed with each offckb release. Binary tools install from the catalog by name or from a local directory (`offckb plugin install ./dir`, a managed copy of the declared executable), always run natively with the user permissions. Downloaded binaries are verified against their pinned SHA-256 and are never executed during installation; the one-shot legacy adoption of a pre-plugin install probes the existing binary's own version report. `offckb plugin list` shows the catalog with check marks for installed tools.
- 7c6c9f0: Let interactive plugin installs display the resolved source, execution mode and requested capabilities for a single confirmation instead of requiring repeated --allow flags. Keep explicit grants for CI, pipes, JSON output and local links; preserve separate trust and install-script consent. Declining or interrupting leaves the previous installation unchanged.

  Reuse capability grants for same-package, same-command managed updates from the same GitHub repository or recorded npm download location. Highlight newly requested capabilities and require fresh consent; do not inherit trust, installation scripts or extra read paths. Reject stale authorization if another registration change occurs during review.

- 63d663c: Add experimental local tool plugins with one-command npm/GitHub install, managed replacement/removal and local link/list/unlink commands, static manifest validation, versioned devnet context, opaque argument forwarding and foreground process cleanup. Default to OS sandboxing on macOS/Linux; allow explicitly trusted packages to run natively on Windows/macOS/Linux without WSL or sandbox setup. Show the execution mode and retain environment filtering and host-provided read-RPC/HTTP capabilities in both modes, without claiming OS isolation for trusted execution. Include a generic context probe and protocol/security tests; install scripts are disabled by default, with explicit trusted build consent. Ship a fixed npm CLI for consistent preparation behavior on Node 20 and Windows. Key persistent storage by stable package name rather than command; preserve committed installations when post-commit cleanup fails. Bound RPC concurrency, connections and request lifetime, diagnose unavailable sandbox modes in listings and test the minimum supported Node 22 sandbox. Background services and automatic upgrades remain deferred.

### Patch Changes

- e2806a8: - accounts: print the built-in dev private keys by default on a local devnet; add `--hide-private-keys` to omit them. Mainnet forks still hide keys unless `--show-private-keys` is passed (#520)
- e8c2968: Fix two CI failures on the macOS/Windows test matrix:

  - The broken-pipe regression test no longer crashes the jest worker ("jest worker process crashed for an unknown reason: exitCode=0"). It captures the EPIPE handlers installed by `installBrokenPipeHandlers` through a spy on `stream.on` instead of binding them to the live process stdout/stderr streams, so a real stream error can no longer reach a handler with the real (unmocked) `process.exit` and terminate the worker. The covered policy is unchanged: EPIPE exits 0 during normal operation, is swallowed during a graceful shutdown, and non-EPIPE errors are rethrown.
  - The Windows daemon-identity probe no longer times out during the `verifyDaemonIdentity` test. The PowerShell + CIM query needs a cold start of a second or two, which routinely exceeded the old 5s probe bound on a loaded runner, making the identity check fail closed against a live process it should have accepted. The probe timeout is now 15s — generous enough for a slow machine, still bounded so a genuinely hung probe fails closed.

- 209e8d2: Make `offckb plugin list` easier to scan by grouping JavaScript plugins and binary tools and showing clear installed and available statuses. Catalog tools stay visible when a JavaScript plugin uses the same command name, with a message explaining why installation is blocked. Full source details remain available with `offckb --json plugin list`.
- cbe0b0a: Fix the DEP0040 punycode deprecation warning when starting the CLI on recent Node.js versions, including `offckb fiber status`. Patch the legacy node-fetch URL dependencies to use the userland punycode module while preserving HTTP proxy support.
- 34a92c4: - daemon: identify a running offckb daemon by anchoring the node executable and CLI script path in the process command line, so `offckb node stop` works when the CLI path contains spaces (e.g. macOS `~/Library/Application Support/...`)
- 801eb8f: Fix #518: Propagate settings read/write failures and prevent overwriting corrupted config files.

  - Configuration mutation commands (`offckb config set` and `offckb config rm`) now perform strict reading (`readSettingsStrict`). If `settings.json` cannot be read, parsed, or validated, the modification aborts immediately, throwing an Error with the file path and reason while leaving the existing file contents intact.
  - Missing configuration files (ENOENT) continue to fall back to default settings, allowing initial creation.
  - Non-mutating `readSettings()` continues to fall back to default settings on exceptions, preserving existing read-only behavior across the project.
  - `writeSettings` now writes atomically to a unique temporary file in the same directory and replaces the target via `renameSync`, cleaning up temporary files on error.
  - `writeSettings` throws an Error containing the config file path and underlying error instead of swallowing it, allowing the CLI error handling to exit with a non-zero exit code and emit structured `ok: false` in JSON mode.

- d1318f6: Restore foreground contract output for JSON-encoded TCP log notifications (#513), and emit startup settings diagnostics as NDJSON when `--json` is enabled (#518).
- 5ff3854: - node: stop the CKB node and miner when offckb exits through SIGTERM, SIGHUP, a crash or `process.exit`, and stop stale `ckb miner -C <devnet>` processes orphaned by an earlier run before starting the devnet (#512)
- d510dae: - devnet logs: accept real CKB contract debug logs with `ckb_script::verify` target containing `DEBUG OUTPUT:` (#513)
- f94b0d8: - devnet config: include field name, rejected value, and original validation reason when `--set` validation fails (#516)
  - daemon: run posix `ps` process probes with `LC_ALL=C` so daemon start time parsing succeeds under non-English locales (#519)
- ab8caba: Avoid misleading CPU detection warnings and shell errors on first-run binary installation.
- b03577c: Upgrade the bundled Fiber (FNN) integration from the `0.9.0-rc` pre-release to the final FNN `v0.9.0` release.

  - The default and only downloadable FNN version is now `0.9.0` (was `0.9.0-rc7`); the pinned download SHA-256 digests were re-derived from the `v0.9.0` release tarballs.
  - The `ckb/fiber` submodule is re-pinned to the `v0.9.0` tag commit `e6cb7ac` (was `bc361aa`).
  - The bundled Fiber contracts (`auth`, `funding_lock`, `commitment_lock`) and the `testnet-config.yml` template are byte-identical between `0.9.0-rc7` and `v0.9.0`, and the `node_info` / `connect_peer` / `list_peers` RPC surface plus the `-c` / `-d` / `-s` / `--rpc-enabled-modules` CLI flags offckb uses are unchanged, so no devnet-format or config-generation change was required.

- 76af407: Make `offckb install <source>` a full alias of `offckb plugin install <source>`: the top-level command now accepts every plugin install source (npm package, `github:owner/repo[#ref]`, catalog tool name, local binary directory) and the same options (`--trust`, `--allow`, `--read`, `--allow-scripts`), going through the shared installer, permission consent, logging and JSON result. The lenient `tools.ckbDebugger.minVersion` short-circuit stays only in the `offckb create` flow, so creating a project never force-upgrades an existing debugger. Docs updated to match: uninstall via `offckb plugin remove`, and the catalog `@latest` pin semantics.
- a34a550: - plugins: stop isolated plugin homes (`OFFCKB_PLUGIN_HOME`) from writing PATH shims into the real global bin directory — their shims now live under `<home>/bin`, so temporary homes can no longer plant dangling shims that shadow user binaries. Shims whose owning home provably no longer exists are reclaimed by any live home's install/remove (including `plugin remove` for an unregistered command), and shim scripts now report an actionable error and exit 127 when their managed binary is missing instead of a bare shell "no such file"
- d4a5fc1: Remove dead debugger helpers left over from the pre-plugin install path: `buildContract` in `src/cmd/debug.ts` (no callers anywhere; generated projects ship their own `scripts/build-contract.js` that spawns `ckb-debugger` from PATH) and `CKBDebugger.runTxCellScript` with its `DebugOption` type (superseded by `runRaw`/`runWithArgs`). No behavioral change.
- e9f65de: Preserve large plugin RPC responses through the sandbox proxy by length-delimiting successful responses and allowing a short drain grace before closing the connection. Raise the default read-RPC concurrency allowance from four to eight for normal development-tool page bursts while retaining bounded connections, request lifetime and payload sizes.
- cb48c08: Type the CKB installer's CPU feature flags to resolve a lint warning while preserving binary selection and fallback behavior.
- 3c4aa19: - sdk: allow destroying the full UDT balance while keeping a zero-balance UDT cell (#517)
- 3a2d44a: On Windows, also place a real `ckb-debugger.exe` next to the `ckb-debugger.cmd` shim. ckb-testtool spawns `ckb-debugger` without a shell, which cannot run a `.cmd` file, so mock tests in a generated project failed with "ckb-debugger not found" even after `offckb install ckb-debugger`.

## 0.4.13

### Patch Changes

- 0923956: Fix two CLI UX bugs reported in #498:

  - `offckb balance` without an address no longer leaks the SDK's `Unknown address format undefined`. The address argument is now required, so commander prints a clear `error: missing required argument 'toAddress'`.
  - Commander parameter/option errors (unknown option, invalid option value, missing argument) are printed exactly once on stderr instead of twice.

## 0.4.12

### Patch Changes

- a591136: Update the ckb-tui download URL to the new `nervosnetwork/ckb-tui` org repository after ckb-tui was transferred out of the original personal repo. Release assets moved with the transfer, so the pinned SHA-256 digests still match byte-for-byte and verified installs are unaffected.
- e156a5a: Fix `offckb debug` failing with `ENOENT` on the tx-file path. The debugger now splits its command line quote-aware, so the quotes `encodeBinPathForTerminal` adds around space-containing paths are stripped instead of becoming part of the file name (a regression from the native ckb-debugger switch, which passes array argv to `execFileSync` instead of a shell string).
- 4f27ae9: Add `offckb install ckb-debugger` to install the native `ckb-debugger` binary. Instead of compiling from source with `cargo install` (which needs a Rust toolchain), offckb now downloads the prebuilt release asset for the current platform from the official ckb-standalone-debugger GitHub releases, verifies its SHA-256 digest, publishes it under the offckb data directory, and puts a `ckb-debugger` shim next to the offckb binary so generated projects can find it on PATH. `offckb create` installs the native debugger automatically when it is missing. The bundled WASM debugger and its fallback logic have been removed — `offckb debug` now requires the native binary. Version checks against the configured minimum now compare numerically, so an installed binary that satisfies `tools.ckbDebugger.minVersion` is correctly recognized.
- 852b68b: Fix review findings from the v0.4.11 release merge. `offckb logs script` now scans a wider window before filtering so sparse script entries are not missed, and an unknown `offckb logs` target is rejected instead of silently reading the node log. `offckb logs -f` detects log rotation by inode change, so a rotated-in file that is already larger than the old one is re-read from the start. `offckb logs --tail` rejects zero and negative values instead of printing the entire filtered log. CKB 0.205.0 prerelease binaries (rc builds), including prereleases of newer versions, are now correctly treated as Terminal-RPC capable during chain init. A ckb-tui binary that lost its execute bit is reinstalled instead of failing at spawn time. The RPC proxy keeps appending events when a proxy.log rollover fails (previously all further events were dropped) and preserves the previous archive when the rollover's rename fails, records batched JSON-RPC requests including batched `send_transaction`, skips malformed batch members without aborting the rest of the batch, and warns instead of misreporting a parse error when `send_transaction` has no usable params. `--verbose` on `offckb node` now also enables the proxy's per-request debug lines.

## 0.4.11

### Patch Changes

- e232028: Fix upgraded installs staying on an old bundled ckb-tui. Releases up to 0.4.10 wrote the entire merged settings object on any `offckb config set` (proxy or ckb-version), freezing the then-current bundled ckb-tui version (v0.1.3) into `settings.json`. After upgrading offckb, that frozen value overrode the new shipped default, so affected users never moved to v0.1.4 — and the stale-binary digest check compares against the configured version, so it never triggered a reinstall for them either. `readSettings` now upgrades a persisted ckb-tui version that is older than the shipped default (a newer hand-set version is still respected), and `writeSettings` no longer persists the version when it merely equals the default.
- 40e2317: Bump the bundled ckb-tui from v0.1.3 to v0.1.4 for `offckb status`. The new release fixes a divide-by-zero panic in ckb-tui's data-sync thread when the connected node has no peers (Officeyutong/ckb-tui#13) — the normal state of a single-node devnet — which permanently froze the Overview, Mempool, Peers, and Blockchain panels within seconds of opening the TUI. SHA-256 digests for the v0.1.4 release assets are pinned in offckb, so the download stays verifiable.
- 178379f: Unify devnet logging around the node's log files and add `offckb logs`. A foreground `offckb node` no longer relays the raw node/miner stdout: the console now shows lifecycle events, live contract script debug output (`debug!` in scripts, streamed over the node's TCP log subscription), submitted transaction hashes, and RPC errors — the full node log stays in `data/logs/run.log` as always, and `--verbose` restores the old firehose. The new `offckb logs [node|script|miner|rpc] [-f] [--grep] [--tail]` command reads those log files (`docker logs` style), so logs are reachable in every run mode — foreground, daemon, or while `offckb status` is attached — and pipe/agent friendly. The RPC proxy is quieter too: per-request lines moved from info to debug, JSON-RPC errors in responses now surface as warnings, and everything the proxy sees is appended to `data/logs/proxy.log` (viewable via `offckb logs rpc`).
- 966926b: Bump default CKB version to 0.208.0
- 01fd059: Fix devnet startup crashing for CKB binaries older than v0.205.0. The devnet ckb.toml template enables the `Terminal` RPC module, which only exists since CKB v0.205.0; older binaries abort at startup with an opaque serde "unknown variant" error, and the legacy-config migration re-added the module on every `offckb node` start even after users removed it by hand. offckb now adapts the devnet config to the CKB version: fresh chains for an old binary are initialized without `Terminal` (the migration also stops re-adding it, while still enabling `tcp_listen_address`), a config that already has `Terminal` paired with an old binary fails fast with an actionable error instead of the serde dump, and an unprobeable custom `--binary-path` that crashes with the tell-tale "unknown variant `Terminal`" message now gets a hint pointing at the cause. The `offckb status` system-metric panels require CKB >= 0.205.0; the README's `status` section says so.

## 0.4.10

### Patch Changes

- 406415e: Change the default devnet log filter from `warn,ckb-script=debug` to `info,ckb-script=debug` in the `ckb.toml` / `ckb-miner.toml` templates (and the config editor's embedded reference templates). A healthy devnet produces almost no `warn`-level output, which left the `offckb status` Logs panel permanently empty and looked broken; `info` keeps the per-block log stream visible while `ckb-script=debug` still surfaces script execution details. Applies to newly initialized chains — edit `[logger] filter` in your existing devnet `ckb.toml` to opt in.

- 699a850: Fix the `status` command showing missing data on devnet: enable the Terminal RPC module and the TCP listen address in the devnet `ckb.toml` template (and the config editor's embedded reference template), and pass the node's TCP listen address to ckb-tui so the system metrics, mempool, and log panels populate correctly. The devnet RPC now binds to `127.0.0.1` instead of `0.0.0.0` so the unauthenticated RPC (including the new host metrics) is no longer reachable from other machines on the network; edit `rpc.listen_address` in the devnet `ckb.toml` if you rely on remote access.
- 45b0e98: Rename `--allow-mainnet-replay-risk` to `--allow-external-key-on-mainnet-fork` (#460) — the old flag remains as a hidden deprecated alias so existing scripts keep working — and apply the fixes left over from the 0.4.9 review (#462):

  - Enforce the Mainnet-fork replay guard (instead of warn-only) in `transfer-all`, `udt issue`, `udt destroy`, and `deploy`, and reject inputs created at or before the fork boundary in those transactions, mirroring `transfer`/`deposit`.
  - Validate `--tx-hash` as a 0x-prefixed 32-byte hex string before it is used in debug cache paths.
  - Read the fork boundary only from the spawned CKB process once it is the RPC listener, so a stale node sharing the port cannot clear the first-run flags.
  - Refuse symlinked entries when copying source chain data for a fork.
  - Accept xUDT type args longer than 32 bytes (owner lock hash plus flags/extension) while keeping SUDT at exactly 32 bytes.
  - Give SUDT and xUDT balance scans independent `maxCells` budgets, return deep clones of the default settings from `readSettings` fallbacks, keep `config set` error messages accurate, preserve the original error in `devnet config`, use `execFile` for process lookups, align the ckb-tui download timeouts, handle cross-device installs, and add the missing Fork Mainnet/Testnet entry to the README table of contents.

- 00bfe6c: Fix the devnet config editor and `status` for existing installs. The config editor's "Edit RPC Modules" dialog now offers the `Terminal` (and `RichIndexer`) modules — its option list was still the pre-ckb-tui hardcoded set, so there was no way to enable `Terminal` from the TUI even though the bundled `ckb.toml` enables it. In addition, starting the node now upgrades a legacy devnet `ckb.toml` in place: configs initialized before the ckb-tui fix never received the `Terminal` RPC module or the enabled `tcp_listen_address` (the template is only copied into fresh config folders, and clearing chain `data/` does not touch config files), which left `offckb status` dashboards empty. The migration adds `"Terminal"` to `rpc.modules` and enables `tcp_listen_address = "127.0.0.1:18114"` while preserving existing comments and custom settings; restart the node to apply.

## 0.4.9

### Patch Changes

- 6f54296: Add daemon mode and structured JSON output for agent-friendly usage, plus a `node stop` command to terminate the daemon.

  - `offckb node --daemon` starts the CKB devnet as a detached background process and writes the PID and logs to the devnet data folder.
  - `offckb --json <command>` emits structured JSON log output for programmatic consumption.
  - `offckb node stop` reads the daemon PID file and gracefully shuts down the daemon, falling back to force-kill if necessary. It now verifies the target process identity, handles stale PID files, and cleans up on error paths.
  - Hardened daemon lifecycle: duplicate daemon starts are rejected, CLI entry resolution supports packaged/npx environments via `OFFCKB_CLI_PATH`, and log/PID directory creation failures are handled gracefully.

- 8f8d0a4: Fix canary DevRel findings across daemon lifecycle, SUDT type args, fork isolation and migration, Indexer readiness, account safety, verified ckb-tui downloads, private-key input, and stable JSON command results.
- b3fe233: Add `offckb devnet fork` to fork an existing mainnet/testnet data directory into the local devnet ([Devnet From Existing Data](https://docs.nervos.org/docs/node/devnet-from-existing-data) flow), plus fork-aware system scripts and local-first debugging.

  - `offckb devnet fork --from <dir> [--source mainnet|testnet] [--spec-file <path>] [--force]` copies the source chain data, imports the matching chain spec, patches it for local mining (Dummy PoW, `cellbase_maturity = 0`, correct `genesis_epoch_length` per chain), verifies the genesis hash, and records the fork state. The first `offckb node` run boots with `--skip-spec-check --overwrite-spec` automatically; `offckb clean` resets back to a pure devnet.
  - Devnet system scripts now self-identify the chain via the genesis hash in `ckb list-hashes`: on a mainnet/testnet fork, genesis scripts come from the chain's own spec and post-genesis deployments (sudt/xudt/omnilock/spore/…) are filled from the well-known static records, so `system-scripts`, transfers, deploys and fee estimation keep working on a fork.
  - The devnet ccc client follows the forked chain too: a mainnet fork uses the `ckb` address prefix.
  - `offckb debug` falls back to fetching the transaction from the node when it is not in the local proxy cache, and the tx dumper now embeds full header objects in `mock_info.header_deps` (previously bare hashes, which broke debugging for transactions with header deps).

- 303f54e: Resolve Dependabot security alerts via pnpm overrides for transitive dependencies:

  - `qs` 6.15.0 → 6.15.2
  - `ip-address` 10.1.0 → 10.1.1
  - `js-yaml` 3.14.2 → 3.15.0 / 4.1.1 → 4.2.0
  - `@babel/core` 7.28.6 → 7.29.7
  - `@eslint/plugin-kit` 0.2.8 → 0.3.4
  - `brace-expansion` 5.0.5 → 5.0.6

  `elliptic` remains unfixed because a patched version (>=6.6.2) is not yet published on npm.

- 43ce3a3: Add `status` command to launch ckb-tui for monitoring CKB network from your node
- 463b2ff: Refactor UDT CLI support: reuse `balance` and `transfer` commands for CKB and UDT queries, and add `offckb udt issue` / `offckb udt destroy` subcommands.

## 0.4.8

### Patch Changes

- Override `form-data@>=4.0.0 <4.0.6` to `4.0.6` to fix CRLF injection (GHSA).
- Override `hono@<4.12.25` to `4.12.25` to fix CORS origin reflection with credentials.

## 0.4.7

### Patch Changes

- 1c17600: Bump @ckb-ccc/core to 1.14.0 to fix the ws vulnerability (ws >= 8.21.0).
- a687c6f: Bump default CKB version to 0.207.0
- 3da9777: Replace ckb-transaction-dumper with ccc-based implementation

  - Rewrite transaction dumper to use ccc Client and molecule codecs
  - Implement dep_group unpacking using ccc.mol
  - Remove ckb-transaction-dumper npm dependency

## 0.4.6

### Patch Changes

- a5592dc: Upgrade default CKB version from 0.201.0 to 0.205.0

  CKB v0.205.0 includes:

  - Terminal module for CKB-TUI
  - Proxy protocol support
  - RPC logs subscription
  - Rust toolchain upgrade to 1.92.0

- 8da140d: fix(cli): standardize private key inputs and fix 0x prefix parsing error (#422)
- fb506f4: fix(create): ensure CKB binary and devnet config before generating scripts

  Fix issue #396 where `offckb create` failed if user hasn't run `offckb node` first.

  **Changes:**

  - Add imports for `installCKBBinary`, `initChainIfNeeded`, and `readSettings`
  - Call `installCKBBinary` to download CKB binary if not exists
  - Call `initChainIfNeeded` to initialize devnet config if not exists
  - Both calls happen before `genSystemScriptsJsonFile` to ensure dependencies are ready

  This makes `offckb create` self-sufficient and doesn't require prior `offckb node` execution.

## 0.4.5

### Patch Changes

- 37189f7: fix(devnet): only show init hint for InitializationError

  The `offckb devnet config` command was showing the "run `offckb node` once to initialize devnet config files first" hint for ALL errors, including user input errors like invalid `--set` syntax or validation failures.

  Now the hint is only shown for actual initialization errors (missing config path, ckb.toml, or miner.toml), making error messages clearer and less misleading.

  - Added `InitializationError` class to distinguish initialization errors from user input errors
  - Updated `createDevnetConfigEditor()` to throw `InitializationError` for missing files/paths
  - Modified `devnetConfig()` catch block to only show hint for `InitializationError`
  - Added type safety guard for error handling

  Fixes #406

- e90cfe5: fix(ckb-debugger): lazy-load WASI module to suppress ExperimentalWarning

  Convert static import of node:wasi to dynamic import with caching.
  This prevents the ExperimentalWarning from being emitted when running
  non-debugger commands like 'offckb accounts' or 'offckb config list'.

  The WASI module is now only loaded when debugger functionality is
  actually executed.

  Fixes #405

- 4a88eb6: fix(install): force x86_64 architecture on Windows

  CKB only provides x86_64 binaries for Windows, not aarch64.
  When Windows ARM devices reported 'arm64' via os.arch(), the code
  tried to download a non-existent 'aarch64-pc-windows-msvc' binary,
  resulting in a 404 error.

  This fix forces all Windows systems to use x86_64, which:

  - Works correctly on Windows x64
  - Works via emulation on Windows ARM devices
  - Matches the only Windows binary CKB provides

## Changelog

All notable changes to this project will be documented in this file.
This file is automatically updated by [changesets](https://github.com/changesets/changesets).
