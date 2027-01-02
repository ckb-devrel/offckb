## OffCKB

[![npm](https://img.shields.io/npm/v/@offckb/cli.svg?maxAge=1000)](https://www.npmjs.com/package/@offckb/cli)
[![CI](https://github.com/retricsu/offckb/actions/workflows/node.js.yml/badge.svg)](https://github.com/retricsu/offckb/actions/workflows/node.js.yml)
[![npm](https://img.shields.io/npm/dt/@offckb/cli.svg?maxAge=1000)](https://www.npmjs.com/package/@offckb/cli)
[![npm](https://img.shields.io/npm/l/@offckb/cli.svg?maxAge=1000)](https://github.com/jeffijoe/@offckb/cli/blob/master/LICENSE.md)
[![node](https://img.shields.io/node/v/@offckb/cli.svg?maxAge=1000)](https://www.npmjs.com/package/@offckb/cli)

CKB local development network for your first try.

- One-line command to start a devnet, no docker required
- Pre-funded test accounts
- Built-in scripts like [CKB-JS-VM](https://github.com/nervosnetwork/ckb-js-vm) and [Spore-contract](https://github.com/sporeprotocol/spore-contract)
- Create boilerplate to build CKB Smart Contract in Typescript
- Proxy RPC that automatically dumps failed transactions for easier debugging

**Upgrading from v0.4.x to v0.5.0?** Restart with your existing devnet data. Rebuild only if you want Fiber on a chain whose genesis lacks the Fiber contracts. If you capture `offckb accounts` output, add `--hide-private-keys` to keep the previous default. See the [upgrade guide](docs/migration.md#migration-from-v04x-to-v050) for debugger, settings and reset changes, or the [v0.3.x to v0.4.x instructions](docs/migration.md#migration-from-v03x-to-v04x) if you are upgrading from v0.3.x.

---

- [OffCKB](#offckb)
- [Install](#install)
- [Usage](#usage)
- [Get started](#get-started)
  - [1. Run a Local CKB Devnet {#running-ckb}](#1-run-a-local-ckb-devnet-running-ckb)
  - [2. Create a New Contract Project {#create-project}](#2-create-a-new-contract-project-create-project)
  - [3. Deploy Your Contract {#deploy-contract}](#3-deploy-your-contract-deploy-contract)
  - [4. Debug Your Contract {#debug-contract}](#4-debug-your-contract-debug-contract)
  - [5. Explore Built-in Scripts {#explore-scripts}](#5-explore-built-in-scripts-explore-scripts)
  - [6. Tweak Devnet Config {#tweak-devnet-config}](#6-tweak-devnet-config-tweak-devnet-config)
  - [7. Fork Mainnet/Testnet Into Your Devnet {#fork-devnet}](#7-fork-mainnettestnet-into-your-devnet-fork-devnet)
  - [8. Run a Fiber Devnet {#fiber-devnet}](#8-run-a-fiber-devnet-fiber-devnet)
- [Config Setting](#config-setting)
  - [List All Settings](#list-all-settings)
  - [Set CKB version](#set-ckb-version)
  - [Set Network Proxy](#set-network-proxy)
- [Log-Level](#log-level)
- [Built-in scripts](#built-in-scripts)
- [Accounts](#accounts)
- [About CCC](#about-ccc)
- [FAQ](#faq)
- [Contributing](#contributing)

## Install

```sh
npm install -g @offckb/cli
```

or use `pnpm` to install:

```sh
pnpm install -g @offckb/cli
```

_Require Node version `>= v22.0.0`. We recommend using latest [LTS](https://nodejs.org/en/download/package-manager) version of Node to run `offckb`_

**Note for Windows users:** If installation fails due to native module compilation issues, the CLI will still work but may use portable binaries instead of optimized ones. For better performance, consider installing Visual Studio Build Tools.

## Usage

```sh
Usage: offckb [options] [command]

ckb development network for your first try

Options:
  -V, --version                                 output the version number
  --json                                        Output one command result as JSON on stdout and logs as NDJSON on stderr
  -h, --help                                    display help for command

Commands:
  node [CKB-Version]                            Use the CKB to start devnet
  node stop                                     Stop the running CKB devnet daemon
  fiber init [FNN-Version]                      Prepare Fiber configs and keys without starting FNN (optional)
  fiber start [FNN-Version]                     Start Fiber (FNN) nodes on the running devnet CKB
  fiber stop                                    Stop the daemon-managed fiber nodes
  fiber status                                  Show the status of the local CKB and all fiber nodes
  fiber logs --node <id>                        Show the log of a fiber node
  fiber clean                                   Clean the fiber environment
  create [options] [project-name]               Create a new CKB Smart Contract project in JavaScript.
  deploy [options]                              Deploy a file or directory on Devnet or Testnet
  contract [command]                            Deploy, review and recover contracts with managed ckb-cli
  debug [options]                               Quickly debug transaction with tx-hash
  system-scripts [options]                      Print/Output system scripts of the CKB blockchain
  clean                                         Clean the devnet data, need to stop running the chain first
  accounts [options]                            Print account list info
  deposit [options] [toAddress] [amountInCKB]   Deposit CKB (devnet/testnet) or testnet faucet cWBTC to address
  transfer [options] [toAddress] [amountInCKB]  Transfer CKB tokens to address, only devnet and testnet
  transfer-all [options] [toAddress]            Transfer All CKB tokens to address, only devnet and testnet
  balance [options] [toAddress]                 Check account balance, only devnet and testnet
  install [options] <source>                    Alias for `offckb plugin install <source>` (plugins and binary tools)
  debugger                                      Port of the raw CKB Standalone Debugger
  status [options]                              Show ckb-tui status interface
  logs [options] [target]                       Show devnet logs: node (default), contract script debug output, miner, or RPC proxy events
  config <action> [item] [value]                do a configuration action
  devnet config                                 Edit devnet configuration
  devnet info                                   Show fork metadata and node/indexer readiness
  devnet fork [options]                         Fork Mainnet/Testnet state into the local devnet
  help [command]                                display help for command
```

_Use `offckb [command] -h` to learn more about a specific command._

## Get started

### 1. Run a Local CKB Devnet {#running-ckb}

Start a local blockchain with one command:

```sh
offckb node
```

Specify a CKB version:

```sh
offckb node 0.201.0
```

Or set a default version globally:

```sh
offckb config set ckb-version 0.201.0
offckb node
```

Or specify the path to your locally compiled CKB binary:

```sh
offckb node --binary-path /path/to/your/ckb/binary
```

When using `--binary-path`, it will ignore the specified version and network, and only work for devnet.

**Run in Daemon Mode**

Start the devnet in the background so your terminal stays free:

```sh
offckb node --daemon
```

The daemon writes its logs and PID to the devnet data folder, for example:

- Logs: `~/Library/Application Support/offckb-nodejs/devnet/data/logs/daemon.log`
- PID file: `~/Library/Application Support/offckb-nodejs/devnet/data/logs/daemon.pid`

Stop the daemon later with:

```sh
offckb node stop
```

If a fiber environment is running in a foreground terminal, `node stop` refuses rather than orphaning its FNNs on a stopped chain — stop them there first, or pass `offckb node stop --force` to stop CKB anyway (the FNNs keep running).

**View Logs**

A foreground `offckb node` stays quiet by default: it prints lifecycle events, contract script debug output (`debug!` in your scripts), submitted transaction hashes, and RPC errors. The node, miner, and RPC proxy always write full logs to files under the devnet data folder, and `offckb logs` reads them in any run mode (foreground, daemon, or while `offckb status` is attached):

```sh
offckb logs                # node log (default)
offckb logs script         # contract script debug output only
offckb logs miner          # miner log
offckb logs rpc            # RPC requests, transaction hashes, RPC errors
offckb logs -f             # stream new lines, tail -f style
offckb logs --tail 200 --grep ERROR
```

Use `offckb node --verbose` to restore the old behavior of printing the full raw node/miner output to the terminal.

**Agent-Friendly JSON Output**

For programmatic consumption or agent integration, add `--json` before or after the command:

```sh
offckb --json balance ckt1...
offckb devnet info --json
```

In JSON mode, stdout is reserved for one stable command result. Progress logs are newline-delimited JSON on stderr, and failures use `{ "ok": false, "code", "message" }` with a non-zero exit code. This lets scripts parse stdout without scraping log messages or stack traces:

```json
{ "ok": true, "command": "balance", "network": "devnet", "address": "ckt1...", "ckb": "4200", "udt": [] }
```

**RPC & Proxy RPC**

When the Devnet starts:

- The RPC server runs at [http://127.0.0.1:8114](http://127.0.0.1:8114/)
- The proxy RPC server runs at [http://127.0.0.1:28114](http://127.0.0.1:28114/)

The proxy RPC server forwards all requests to the RPC server and record every requests while automatically dumping failed transactions for easier debugging.

You can also start a proxy RPC server for public networks:

```sh
offckb node --network <testnet or mainnet>
```

Using a proxy RPC server for Testnet/Mainnet is especially helpful for debugging transactions, since failed transactions are dumped automatically.

**Watch Network with TUI**

Once you start the CKB Node, launch the interactive CKB-TUI for one network:

```sh
offckb status --network devnet
offckb status --network testnet
offckb status --network mainnet
```

`status` performs a JSON-RPC health check through the proxy before opening the TUI and requires an interactive terminal.

The TUI's system-metric panels are powered by CKB's `Terminal` RPC module, which requires CKB >= 0.205.0. If you run the devnet with an older CKB (e.g. `offckb node 0.120.0` or `--binary-path` pointing at an old build), offckb starts the node without that module and those panels will be unavailable; upgrade CKB to get them.

### 2. Create a New Contract Project {#create-project}

Generate a ready-to-use smart-contract project in JS/TS using templates:

```sh
offckb create <your-project-name> -c <your-contract-name>
```

- The `-c` option is optional, if not provided, the contract name defaults to `hello-world`.

**Note for Windows Users:**

The generated project uses `ckb-testtool` with the WASM debugger by default, which works on all platforms. To run mock tests with the _native_ debugger instead (for example, while debugging upstream WASM issues), install `ckb-debugger` once with offckb:

```sh
offckb install ckb-debugger
```

(`offckb install <source>` is an alias of `offckb plugin install <source>`; both share one install lifecycle.)

This installs the catalog-pinned native debugger or adopts a qualifying v0.4 installation. With the default plugin home, installation puts a `ckb-debugger` shim next to `offckb` when possible. Check [debugger migration and PATH setup](docs/binary-tools.md#upgrading-ckb-debugger) if your project still resolves an older debugger.

Then disable the WASM debugger in your mock test file:

1. Open the mock test file (e.g., `<your-contract-name>.mock.test.ts`)
2. Comment out or delete the `verifier.setWasmDebuggerEnabled(true)` line:
   ```typescript
   // When using native ckb-debugger, comment out or delete the following line:
   // verifier.setWasmDebuggerEnabled(true);
   ```

After completing these steps, `npm run test` should pass without mock test failures.

`offckb create` installs `ckb-debugger` for you automatically when it is missing.

### 3. Deploy Your Contract {#deploy-contract}

Run commands from the project root. Plain Devnet, Testnet and Mainnet share the [managed ckb-cli 2.0.0 plugin](docs/binary-tools.md#ckb-cli) for transaction generation and signing. OffCKB verifies the transaction, submits it and maintains the deployment records. Interactive runs can offer installation. Install once before CI or JSON runs, and reinstall once if an older installation lacks an executable checksum.

```sh
offckb plugin install ckb-cli --allow devnet-read

# With offckb node running, use the pre-funded Devnet account.
offckb contract deploy dist/counter.bc --id counter --type-id
# Rebuild the file, then upgrade the same Type ID.
offckb contract upgrade counter
offckb --json contract status counter
```

The default network is Devnet. The default record directory is `./deployment`. Use the same `--output` directory for subsequent commands. Supply one ELF or `.bc` file up to 500 KiB. Omit `--type-id` for a plain data-hash deployment. Upgrades retain the live code Cell's Type ID and control lock. An unchanged upgrade returns `unchanged` without signing or sending. Use `--id counter` with a new file path after a rename.

For a Testnet shortcut, supply a funded dedicated key with `--privkey-file` or `OFFCKB_PRIVATE_KEY` and confirm the prompt. CI requires `--yes`. Both quick commands reject built-in public Testnet keys and Mainnet. To review the exact fee and inputs before signing, use the [reviewed workflow](#review-and-submit-a-deployment).

```sh
offckb contract deploy dist/counter.bc --network testnet --id counter --type-id --privkey-file "${TESTNET_KEY_FILE:?Set TESTNET_KEY_FILE to a dedicated Testnet key file}"
offckb contract upgrade counter --network testnet --privkey-file "${TESTNET_KEY_FILE:?Set TESTNET_KEY_FILE to a dedicated Testnet key file}"
```

#### Switching a project from Devnet to Testnet

Run `offckb balance "$TESTNET_ADDRESS" --network testnet --no-udt` for the address corresponding to your dedicated key. If needed, [request test CKB](#testnet-faucet-deposit---network-testnet) before deploying. Choose a tier that covers the code size, Cell overhead and fees. A 10 KiB binary alone occupies 10,240 CKB.

Keep the same output directory and deploy once on Testnet before upgrading there. Each network has its own history and Type IDs. The CLI, v4 deploy script and template tests read `OFFCKB_DEPLOYMENT_DIR`. An explicit `--output` overrides it for one command.

The v4 template uses `--bytecode-only` to keep even broad `--only` patterns restricted to `.bc` files.

The first interactive deployment of an entirely new selection offers Type ID upgrades. A Type ID occupies an additional 65 CKB and keeps the same identity when code changes. Plain deployments use the code data hash. Pass `--type-id` for directory upgrades and automated Type ID deployments. With `--yes`, CI, JSON or a noninteractive terminal, the mode prompt is skipped.

Directory deployments can update managed contracts at their exact recorded project paths, including contracts with custom IDs. Use a dedicated Testnet key. Select plain and Type ID builds separately with `--only` or `--exclude` (also supported by the v4 script). Missing or unbound managed builds block new directory Type IDs to avoid accidental replacements. Use `contract deploy` for a new ID or `contract upgrade <file> --id <id>` for a renamed build. Check pending or unavailable records with `contract status` first.

```sh
# Rust ELF files in an existing project. Use --type-id from the first deployment.
offckb deploy --target build/release --network testnet --type-id --privkey-file "${TESTNET_KEY_FILE:?Set TESTNET_KEY_FILE to a dedicated Testnet key file}"
# After rebuilding only beta
offckb deploy --target build/release --only beta --network testnet --type-id --privkey-file "${TESTNET_KEY_FILE:?Set TESTNET_KEY_FILE to a dedicated Testnet key file}"
offckb contract list --network testnet
offckb contract status --network testnet
offckb contract status beta --network testnet
offckb contract history beta --network testnet
```

`list` shows the last local snapshot. `status` checks the network and refreshes the exports. Both overviews show the ID, export key when different, availability and transaction hash. Pass an ID or transaction hash to `status` for details. For scripts, use `offckb --json contract status --network testnet` and read `records`.

For a stable CCC lookup by ID, run `offckb --json contract status counter --network testnet` and select `records.find(r => r.id === 'counter' && r.usable && r.script)?.script`. A hash-shaped ID can also match transaction history. The existing export keys in `scripts.json` stay compatible.

After status reports `usable`, use the **export key** printed by the CLI. It can differ from the contract ID. For example, `--id counter` on `dist/counter.bc` normally exports `counter.bc`. CKB identifies the script by code hash, hash type and application-specific args.

```js
import { readFileSync } from 'node:fs';
import { ccc } from '@ckb-ccc/core';

// For a one-off --output, use that same directory here.
const recordsDir = process.env.OFFCKB_DEPLOYMENT_DIR || 'deployment';
const scripts = JSON.parse(readFileSync(`${recordsDir}/scripts.json`, 'utf8'));
const beta = scripts.testnet['beta'];
if (!beta) throw new Error('Check offckb contract status beta --network testnet');
const deps = beta.cellDeps.map(({ cellDep }) => ccc.CellDep.from(cellDep));
```

#### Existing projects and directory deployments

The original command keeps its flags, including directory selection and the v4 template's one-step deployment. It uses the same plugin and records on plain Devnet and Testnet. Local forks retain the SDK path and existing input safety checks. Use a separate output directory for forks. The `contract` commands reject local forks.

```sh
offckb deploy --network <devnet/testnet> --target <path-to-your-contract-binary-file-or-folder> --output <output-folder-path>
```

- Deployment info is written to the `output-folder-path` you specify.
- `deployment.toml` stores each artifact `location.file` as a path **relative to the project root directory** (the current working directory where `offckb deploy` runs), using forward slashes, so records can be shared across team machines and CI. Project-internal symlink aliases (e.g. `build/current` pointing to a build/cache target) are preserved as relative aliases when they resolve to the selected file. When reading an existing `deployment.toml`, relative paths are resolved against that project root, while legacy absolute `file` paths are preserved with their exact stored spelling so their filesystem identity is unchanged (including foreign Windows drive/UNC absolute paths).

For CI, use `offckb --json deploy --target dist --yes --fail-on-empty`. An empty selection otherwise succeeds with `outcome: "empty"`. The result includes `releases` and `counts` for deployed, unchanged, pending, uncertain, failed, skipped and unattempted items. An `unsent` release counts as failed. Its signed intent was saved but broadcasting never started. On plain Devnet and Testnet, run `contract status` to reconcile local exports before reviewing a retry. An uncertain result means the node did not acknowledge the expected transaction hash. On plain Devnet and Testnet, run `contract status` before retrying. A confirmed transaction with an unavailable export counts as a failure and exits nonzero. If a batch stops during execution on plain Devnet or Testnet, read `details` on stderr for completed releases, the stopped ID and counts. If output lock cleanup fails, `details.cleanupErrors` accompanies the original batch counts and transaction references. Check status before attempting another deployment. Preflight errors happen before sending.

Local forks save each confirmed receipt before moving to the next item. For a `pending` or `uncertain` result, check the reported hash with `get_transaction` on the same fork before retrying. Forks do not support `contract status` or signed retries. An upgrade withdraws its old export before broadcast because that Cell may be spent. If the upgrade confirmed and the newest migration records that transaction but its export is missing, rerun `offckb deploy --target <file> --type-id` with the same build, key and output directory. OffCKB checks the committed transaction and live Type ID Cell and restores the matching export without broadcasting. If the migration is missing or mismatched, preserve the records and reconcile them against the fork before deploying again.

**Artifact selection and `--only` / `--exclude` options**

- **Single file `--target`** (e.g. `--target build/release/my-contract`): the explicitly specified file is selected directly without applying the directory-scan type filter.
- **Directory `--target`** (e.g. `--target build/release`): directory scans are **top-level only (non-recursive)** — entries directly inside the target folder are considered, and subdirectories (including `.dSYM` bundles) are skipped before pattern matching. By default only **ELF binaries** (detected by ELF magic bytes, not just file size or byte > 127) and **`.bc` bytecode** files (used by the built-in JavaScript templates) are selected. Debug and non-contract entries such as `*.debug` (both small and 21 MB+ ones), `*.dSYM`, `*.pdb` and non-ELF/non-`.bc` files are skipped and **logged with their skip reasons**.
- **500 KiB size limit**: selected binaries larger than 500 KiB (`512000` bytes) are skipped with a prominent warning instead of being silently deployed or silently dropped.
- `--only <patterns>` and `--exclude <patterns>` fine-tune selection (repeatable or comma-separated, e.g. `--only 'my-*' --exclude '*.bc'`):
  - Patterns are matched against the **file name** (both its basename and its path relative to the scanned directory, which are identical for top-level files; using `/` separators). To deploy a contract in a subdirectory, point `--target` at that directory instead of using a nested pattern.
  - Plain patterns without wildcards match exactly (e.g. `my-contract` or `my-contract.bc`); `*`, `?` and `[...]` globs are supported (e.g. `--only '*.bc'`, `--only 'my-?.bc'`, or `--only 'my-[a,b].bc'` where commas inside `[...]` belong to the bracket class). Patterns are not recursive — subdirectory entries themselves are skipped before pattern matching.
  - `--only` **replaces** the default include filter, so an explicit `--only` pattern can opt back in files skipped by default filtering; the 500 KiB size limit and `--exclude` still apply. Passing `--only` with only empty or whitespace-only patterns (e.g. `--only ''`) is rejected with an error rather than falling back to selecting all default artifacts.
  - `--exclude` filters out matching files from the selected set (including explicit `--only` matches).
  - On an explicit single-file `--target`, default type/debug filters are bypassed, while explicitly passed `--only` / `--exclude` patterns still apply.

**Built-in dev key warning on Testnet**

- OffCKB checks whether the **resolved private key itself** (from default, `--privkey`, `--privkey-file` or `OFFCKB_PRIVATE_KEY`) belongs to the built-in public development key set — not just how the flag was passed.
- On `--network testnet`, deploying with a built-in public key prints a prominent security warning: anyone can spend cells or upgrade the Type ID contract controlled by that key. In a **non-interactive environment** (non-TTY, `--json`, or `CI` set), this requires passing `--yes` to explicitly confirm the risk; interactive runs prompt for confirmation unless `--yes` is given. Use a dedicated testnet key via `--privkey` or `--privkey-file` for testnet deployments you intend to keep. Batches containing managed contracts reject built-in Testnet keys even with `--yes`. The original command continues to reject Mainnet.

**Migration capacity fields and `scripts.json`**

- `migrations/*.json` `cell_recipes` keep the legacy `occupied_capacity` field (data bytes only, in shannons, **excluding** cell structure overhead). New deployments also record:
  - `min_cell_capacity`: minimum full Cell capacity in shannons as a decimal string, including the capacity field (8 bytes), lock script, optional type script and data (e.g. a secp256k1 lock needs 61 CKB overhead, and adding a Type ID script brings overhead to **126 CKB** before contract data bytes).
  - `cell_capacity`: actual capacity assigned to the deployed output Cell (shannons, decimal string).
  - Pre-deployment preview shows the estimated minimum full Cell capacity per contract and in total (assuming standard secp256k1 lock + optional Type ID). Use `contract prepare` for the exact minimum, output capacity, change and fee before signing.
- `scripts.json` entries include `codeHash` and `hashType` as before, plus an optional `dataHash` (the underlying code Cell's data hash, useful when combining `--type-id` deployments with `data2` verification). Partial/selective deployments merge into the target network's existing entries in `scripts.json` instead of wiping other previously deployed contracts on that network.

**Upgradable Scripts with `--type-id`**
Pass the `--type-id` option if you want your Scripts to be upgradable:

```sh
offckb deploy --type-id --network <devnet/testnet>
```

For unmanaged contracts the original command matches upgrades by artifact basename, including the extension. Preserve that name and the deployment directory. A new basename in an unmanaged project can create a new Type ID. A conflicting name, ambiguous history or missing live Cell stops an upgrade. Directory deployment checks all names and rejects aliases of the same artifact before sending and saves each confirmed result independently. A runtime failure can leave part of a batch deployed.

#### Import existing deployments

```sh
offckb contract import counter --network testnet --migration "$RECEIPT" --artifact dist/counter.bc
offckb contract list --network testnet
offckb contract history counter --network testnet
```

Use a single legacy `migrations/*.json` receipt or replace `--migration` with `--out-point <tx-hash>:<output-index>`. OffCKB checks the confirmed transaction and live Cell. For a spent plain code Cell, an explicit matching migration can also be imported as unavailable before preparing a reviewed replacement. This exception requires a confirmed canonical receipt and excludes Type ID deployments. A receipt keeps its original export key. A first outpoint import uses the supplied ID for the key. IDs and export keys must fit a single path component (up to 200 UTF-16 code units and 255 UTF-8 bytes). A receipt-only refresh preserves the current artifact binding and TOML. If you omitted `--artifact` on import, use `offckb contract upgrade dist/counter.bc --id counter --network testnet` with the artifact recorded in the legacy TOML. To change that path, reimport with `--artifact` before upgrading. This updates the binding without duplicating history. A directory command cannot change a managed artifact binding. If the old history mixes deployment modes or Type IDs, import the intended live receipt into a fresh output directory and use that directory consistently.

#### Review and submit a deployment

Mainnet requires explicit steps. Rehearse them on Testnet first by changing the network and using a Testnet address and key. Use a trusted, synchronized HTTPS RPC in the selected network's settings. Review and signing require live RPC access. Only a standard secp256k1 single signature with one account controlling both funding and code is supported. Mainnet refuses built-in public accounts.

```sh
# On the build or review host. Use a new plan file for each transaction.
offckb contract prepare deploy dist/counter.bc --network mainnet --id counter --type-id \
  --from "$OWNER_ADDRESS" --plan release.json
offckb contract review --network mainnet --plan release.json

# On a trusted signing host, review again. Set APPROVED_DIGEST to the checked digest.
offckb contract review --network mainnet --plan release.json
offckb contract sign --network mainnet --plan release.json --approve "$APPROVED_DIGEST" \
  --privkey-file "$SIGNING_KEY_FILE" --signed signature.json

# Only submit broadcasts. Use the project's deployment directory on this host.
offckb contract submit --network mainnet --plan release.json --approve "$APPROVED_DIGEST" \
  --signed signature.json
offckb --json contract status counter --network mainnet
```

- For upgrades, first register the existing deployment on the submitting host. Use `offckb contract prepare upgrade counter --network mainnet --plan upgrade.json` after rebuilding. An explicit `--migration` can identify the previous Cell during preparation.
- Check the network, genesis hash, previous Cell, code data hash against the intended build, Type ID, owner, inputs, change, capacity and fee. Obtain the digest from your reviewed output through a trusted channel. The digest covers the unsigned transaction including witnesses and plan metadata. It does not authenticate an approver. The signing and submission commands each verify the plan again. Neither accepts `--yes`.
- Use a restricted ckb-cli key file containing 64 hex digits without a `0x` prefix. Keep it outside the project and on the signing host. The native tool runs with your OS user permissions. Pass only the plan and detached signature between hosts. Protect both files and pending deployment records from disclosure or modification.
- `prepare` leaves deployment records and funds untouched. `--json` returns the plan under `plan`, and `--plan` writes it to a new file including the code bytes. Amounts outside the RPC transaction are decimal strings in shannons. A plan reserves no inputs and may become stale.

#### Confirmations and recovery

OffCKB records the signed intent in `deployments.json` and removes the previous export for that key before broadcasting. It exports the new `scripts.json` entry only after verifying the canonical transaction and live Cell. Confirmation counts include the containing block.

| Network | Confirmations | What to do after submission                                                                           |
| ------- | ------------: | ----------------------------------------------------------------------------------------------------- |
| Devnet  |             1 | The quick command waits for confirmation.                                                             |
| Testnet |             2 | The command waits up to two minutes, then reports a pending transaction.                              |
| Mainnet |            24 | A matching node response returns `pending` immediately. Run `contract status` until `usable` is true. |

Run `offckb contract status [id-or-tx-hash] --network <network>` after an interruption, timeout or chain reorganization. It checks all records for the network and repairs exports. `list` and `history` read local state only. Check `deployments-status.json` for availability and the `scripts.json` checksum. A pending or spent Cell, a chain change or a split export must not be used as a dependency. If the export checksum or generation is inconsistent, OffCKB withholds unchecked dependencies until a full pass succeeds for that network. Run status for each network listed in `deployments-status.json` under `unverifiedNetworks`. OffCKB checks both the recorded migration and the file the legacy reader would select. A migration must include a nonnegative integer `occupied_capacity`. The additional minimum and actual capacity fields are optional. Ordinary status checks rebuild missing migrations and bound TOML files. If an existing file conflicts with the verified record, OffCKB leaves it in place for inspection and withholds the export (`export_conflict`). Status still checks other deployments and reports local file conflicts together. Back up the conflicting file, restore the expected version or move it outside the deployment directory, then run status again. The journal records the TOML digest or its absence before submission, so a file edited while a transaction is pending stays intact. Legacy code dependencies use the same confirmation thresholds. OffCKB keeps temporarily unavailable entries for future status checks and restores only matching live Cells with no competing owner.

After resetting Devnet, use a fresh output directory.

- In new v4 projects, set `OFFCKB_DEPLOYMENT_DIR=deployment-devnet-2` in the environment for both deployment and tests. The template's `--output` option overrides the directory for deployment only.
- For older templates with a hardcoded output path, run `offckb deploy --target dist --network devnet --output deployment-devnet-2 --yes` directly. Add `--type-id` for upgradable scripts. Update the tests to load `../deployment-devnet-2/scripts.json` and exclude the new directory from version control.
- Refresh `deployment/system-scripts.json` with `offckb system-scripts --output deployment/system-scripts.json` if the chain spec changed.

**Recover a release**

- If the transaction remains unknown or a reorganization removed it, run `offckb contract retry <id> --network <network> --approve <digest>`. This first checks the selected transaction. It can resubmit only the original approved transaction after rechecking inputs, signatures and chain identity. Back up `deployments.json` and its sibling `.offckb-recovery/` together. They contain signed transactions for recovery. Restrict access to both and keep them out of version control. The journal checks the content hash of a stored package before loading it.
- If status reports `journal_behind`, the status file has newer evidence than the journal. `journal_diverged` indicates different journal contents at the same generation. OffCKB preserves that evidence and withholds dependencies. Restore the matching journal and its private recovery files, then rerun `status`. Use `journalSha256` in the preserved status file to identify the journal. Deleting the newer status file can lose evidence of an outstanding transaction.
- If a pending release depends on a missing predecessor, or both previously confirmed versions were detached together, run `retry` with the predecessor's ID and approval digest first. OffCKB reserves the inputs of the dependent release and its directly referenced managed parent, including across IDs. A historical parent can be replayed without replacing a newer, independently funded release. Any dependency pointing at the replayed transaction stays withdrawn until status verifies its confirmation and liveness, even when a different ID owns the export. `outstandingReplays` lists unresolved historical transactions, even after the dependent release is retired. Use each replay's own approval digest to retry or recover it. Query `contract status <tx-hash>` to see historical inclusion separately from the current deployment, including a retired first attempt. A hash can return multiple records when the transaction created several code outputs. Retired versions remain in history and cannot become active automatically after a later rollback. Resolving a historical conflict preserves an independent pending submission. History marks the old block inclusion as `superseded` until rechecked. Run `status`, then retry the successor with its own digest if needed.
- If another transaction spent one of the approved inputs, use `offckb contract recover <id> --network <network> --approve <digest> --conflicting-tx <hash>`. OffCKB requires a distinct canonical transaction with enough confirmations and a matching input. It records the conflict in history, releases the blocked attempt and rechecks any previous version. A timeout or missing transaction alone cannot release the attempt.
- If a pending or detached release spends an output of a managed parent transaction and another transaction invalidated that parent, add `--ancestor-approve <parent-digest>` to the child's `recover` command. Use the child's digest for `--approve` and the transaction spending the parent's input for `--conflicting-tx`. Both transactions must be absent or rejected. This retires the child only. Recheck the parent with `status` and recover it separately with its own approval if necessary. If the parent is recorded under another ID, recovery works in either order, including a parent that never reached local confirmation. This option covers one direct dependency.
- For a rolled-back external Type ID upgrade imported into an existing history, use `recover` with the orphaned transaction hash as `--approve` and an independently confirmed conflicting spend. OffCKB checks the imported transaction, the conflict and the predecessor's Type ID and lock. If a competing upgrade spent the predecessor, supply that upgrade as the conflict. After OffCKB verifies its matching live Type ID and lock, the spent predecessor stays unavailable. Use `contract import` with the new outpoint to adopt the replacement explicitly. Orphaned metadata moves out of the active migrations into `orphaned/<tx-hash>/`. A second rollback of the same transaction uses `orphaned/<tx-hash>-2/` to preserve the original archive. A predecessor already owned by another ID stays unavailable. For an `artifact_conflict`, reimport the same receipt under its original ID with a free `--artifact` path. A path conflict does not transfer the on-chain Cell to another ID. You can still retry an approved detached release or predecessor. The conflicting artifact stays unavailable until its binding is valid again.
- If the transaction was confirmed and the code Cell was subsequently spent, history retains the confirmation and the dependency stays unavailable. Plain code can be deployed again under the same ID. For an external Type ID upgrade, import the live successor under the same ID. OffCKB checks that the old Cell was spent and the Type ID and owner are unchanged.

### 4. Debug Your Contract {#debug-contract}

When you interact with the CKB Devnet through the Proxy RPC server (localhost:28114), any failed transactions are automatically dumped and recorded for debugging.

**Debug a Transaction:**

```sh
offckb debug --tx-hash <transaction-hash> --network <devnet/testnet>
```

output example:

```sh
offckb debug --tx-hash 0x64c936ee78107450d49e57b7453dce9031ce68b056b2f1cdad5c2218ab7232ad
Dump transaction successfully

******************************
****** Input[0].Lock ******

hello, this is new add!
Hashed 1148 bytes in sighash_all
sighash_all = 5d9b2340738ee28729fc74eba35e6ef969878354fe556bd89d5b6f62642f6e50
event = {"pubkey":"45c41f21e1cf715fa6d9ca20b8e002a574db7bb49e96ee89834c66dac5446b7a","tags":[["ckb_sighash_all","5d9b2340738ee28729fc74eba35e6ef969878354fe556bd89d5b6f62642f6e50"]],"created_at":1725339769,"kind":23334,"content":"Signing a CKB transaction\n\nIMPORTANT: Please verify the integrity and authenticity of connected Nostr client before signing this message\n","id":"90af298075ac878901282e23ce35b24e584b7727bc545e149fc259875a23a7aa","sig":"b505e7d5b643d2e6b1f0e5581221bbfe3c37f17534715e51eecf5ff97a2e1b828a3d767eb712555c78a8736e9085b4960458014fa171d5d169a1b267b186d2f3"}
verify_signature costs 3654 k cycles
Run result: 0
Total cycles consumed: 4013717(3.8M)
Transfer cycles: 44947(43.9K), running cycles: 3968770(3.8M)

******************************
****** Output[0].Type ******

verify_signature costs 3654 k cycles
Run result: 0
Total cycles consumed: 3916670(3.7M)
Transfer cycles: 43162(42.2K), running cycles: 3873508(3.7M)
```

Debug a Single Cell Script:

```sh
offckb debug <transaction-hash> --single-script <single-cell-script-option>
```

The `single-cell-script-option` format is `<cell-type>[<cell-index>].<script-type>`

- `cell-type` → `input` or `output`
- `cell-index` → index of the Cell in the transaction
- `script-type` → `lock` or `type`

Example:

```sh
offckb debug --tx-hash <tx-hash> --single-script input[0].lock
```

All debug utilities are powered by [ckb-debugger](https://github.com/nervosnetwork/ckb-standalone-debugger/tree/develop/ckb-debugger).

**Install the Native ckb-debugger**

`offckb debug` requires the native `ckb-debugger` binary. Install it once with:

```sh
offckb install ckb-debugger
```

This is an alias of `offckb plugin install ckb-debugger`. It adopts an eligible legacy install or downloads and verifies the prebuilt version pinned in the OffCKB catalog. To locate the managed executable, run `offckb plugin which ckb-debugger`. See [upgrading ckb-debugger](docs/binary-tools.md#upgrading-ckb-debugger) for path and version details.

To uninstall, run `offckb plugin remove ckb-debugger`; it removes the managed binary and the offckb-owned shim while keeping data and cache.

### 5. Explore Built-in Scripts {#explore-scripts}

Print all the predefined Scripts for the local blockchain:

```sh
offckb system-scripts
```

Add `--network testnet` or `--network mainnet` to print the Scripts of a public network instead.

Export options (`lumos` and `ccc` print plain JSON, so the output can be piped or redirected):

- Lumos format:

```sh
offckb system-scripts --export-style lumos
```

- CCC format:

```sh
offckb system-scripts --export-style ccc
```

- Save to a JSON file:

```sh
# Scripts of all networks, keyed by devnet, testnet and mainnet
offckb system-scripts --output <output-file-path>

# Scripts of a single network
offckb system-scripts --network testnet --output <output-file-path>

# A single network in CCC or Lumos format (devnet unless --network is given)
offckb system-scripts --network devnet --export-style ccc --output <output-file-path>
```

### 6. Tweak Devnet Config {#tweak-devnet-config}

By default, OffCKB use a fixed Devnet config. You can customize it, for example by modifying the default log level (`info,ckb-script=debug`).

1. Open the interactive Devnet config editor:

```sh
offckb devnet config
```

The editor uses a three-column layout: first-column file switcher (`ckb.toml` / `ckb-miner.toml`), a middle primary editing pane, and a smaller right read-only reference pane that shows the full built-in template for the currently selected file.

The left editing pane supports full key browsing/editing, including primitive value edits, object key add, array append/insert/move, search filter, and path delete.

Common shortcuts: `Enter` edit primitive, `a` add key/item, `i` insert array item, `m` move array item, `d` delete path, `/` search filter, `n`/`N` next/previous search match, `c` add custom value in fixed-array dialog (when allowed), `s` save, `q` quit.

Note: saving rewrites `ckb.toml` / `ckb-miner.toml` into canonical TOML format; upstream comments and original formatting are not preserved after save.

You can also update the same fields non-interactively (useful for scripts/CI):

```sh
offckb devnet config --set ckb.logger.filter=info
offckb devnet config --set ckb.rpc.enable_deprecated_rpc=true --set miner.client.poll_interval=1500
```

If your terminal is non-interactive (no TTY, e.g. CI/remote pipeline), use `--set` mode directly instead of the full-screen editor.

1. Save changes and restart devnet. Stop a foreground node with Ctrl+C, or stop a daemon with:

```sh
offckb node stop
offckb node # reuse the original options, e.g. --fiber --daemon
```

Restart with the same options used originally, including `--fiber` when applicable, so Fiber starts with CKB again. If Fiber was started separately with `fiber start`, stop it before CKB and restart it separately afterward.

Ordinary runtime config changes do not require deleting data. If you edited the genesis/spec yourself in your devnet config folder, reset the chain with `offckb clean -d`: this deletes chain history and Fiber channel/payment stores, while preserving your edited configs and keys. If the new genesis script comes from a newer OffCKB package instead, `offckb clean -d` keeps the old specs, so use full `offckb clean` and then start the node to re-initialize and pick up the bundled genesis cell. If system-cell hashes changed, update the retained Fiber contract references before starting Fiber; see [recovery after genesis or contract changes](docs/fiber-devnet.md#修改创世或系统合约后的恢复). `offckb clean` removes the environment under the devnet directory, including Fiber keys; externally referenced files remain.

1. (Advanced) Locate your Devnet config folder for manual edits:

```sh
offckb config list
```

Example result:

```json
{
  "devnet": {
    "rpcUrl": "http://127.0.0.1:8114",
    "configPath": "~/Library/Application Support/offckb-nodejs/devnet",
    "dataPath": "~/Library/Application Support/offckb-nodejs/devnet/data"
  }
}
```

Pay attention to the `devnet.configPath` and `devnet.dataPath`.

1. `cd` into the `devnet.configPath` . Modify the config files as needed. See [Custom Devnet Setup](https://docs.nervos.org/docs/node/run-devnet-node#custom-devnet-setup) and [Configure CKB](https://github.com/nervosnetwork/ckb/blob/develop/docs/configure.md) for details.
2. Stop and restart the local blockchain with `offckb node` and the original options (including `--fiber` if used) to apply runtime changes.
3. Only when rebuilding the genesis/spec, explicitly reset the chain. If you edited the genesis/spec in your devnet config folder, use `offckb clean -d`; it deletes chain history and Fiber channel/payment stores while keeping your updated configs and keys. If the new genesis script comes from a newer OffCKB package, `offckb clean -d` keeps the old specs; use full `offckb clean` and then start the node to re-initialize with the bundled specs.

### 7. Fork Mainnet/Testnet Into Your Devnet {#fork-devnet}

You can fork an existing Mainnet/Testnet data directory into your local devnet, so it keeps the real on-chain state (deployed contracts, cells) while mining locally with Dummy PoW. This implements the same flow as [Devnet From Existing Data](https://docs.nervos.org/docs/node/devnet-from-existing-data).

```sh
# Point at the directory used by the source node's `ckb -C`:
offckb devnet fork --from /path/to/ckb-data --dry-run
offckb devnet fork --from /path/to/ckb-data
offckb node --daemon
offckb devnet info
```

- Database fork mode requires `--from`; it points at the directory the source node runs with (`ckb -C`), which must contain `data/db`. Keeping the source explicit makes large database copies predictable in local scripts and CI.
- Stop the source node first. Use `--dry-run` to validate the source chain, CKB/DB compatibility, migration requirement, and target without replacing the current devnet.
- The source chain is auto-detected from the source `ckb.toml`; pass `--source mainnet|testnet` when it cannot be detected, and `--spec-file <path>` to use a local chain spec (e.g. offline).
- The command copies the chain state (your original data is never modified), deliberately excludes peer store/log/tmp data, imports the matching chain spec, patches it for local mining, verifies the genesis hash, and writes a fork receipt.
- Fork networking is outbound-isolated: no bootnodes, persisted peers, peer discovery, or outbound peer slots. `offckb devnet info` checks `whitelist_only`, `whitelist_peers`, `bootnodes` and `max_outbound_peers` in `ckb.toml` and, separately, shows how many peers are connected now. It does not check the other network settings or the stored peers.
- If `ckb migrate --check` says the database is old, the preflight stops before changing the devnet. Re-run with `--migrate`; only the copied database is migrated.
- The first `offckb node` run automatically boots with `--skip-spec-check --overwrite-spec`; later runs are normal. Daemon startup waits for healthy CKB RPC, miner spawn, and proxy health before reporting success.
- Forking replaces the current devnet; use `--force` to replace an existing devnet/fork, or `offckb clean` to reset back to a pure devnet.

`offckb devnet info` reports RPC readiness, node tip, Indexer tip/lag, peer count, the fork's network config, and fork metadata. The network config comes from `ckb.toml`, so an edit shows up before the restart that applies it, and the peer count is a snapshot: neither proves that the node never had a public peer. Balance and signing commands warn while the Indexer is unavailable or behind instead of silently presenting incomplete state.

On a forked devnet, `offckb system-scripts`, transfers, deploys and `offckb debug --tx-hash <hash>` work against the real source-chain state, e.g. debugging a failed mainnet transaction fully locally.

> [!CAUTION]
> CKB transactions carry no chain id, so a transaction built on a mainnet fork that spends copied mainnet cells may also be valid on mainnet (CKB provides no replay protection). Never use real private keys on a mainnet fork; use the built-in dev keys and fork-mined cells only. offckb only checks where the inputs of the transactions it signs itself come from; it cannot check what a wallet, script or other tool signs against the fork's RPC.

`offckb transfer`, `transfer-all`, `deploy`, `udt issue` and `udt destroy` fail closed on a Mainnet fork: non-built-in keys require `--allow-external-key-on-mainnet-fork`, and inputs copied from Mainnet are rejected even with that override, including cells created on the fork only from copied ones. `offckb deposit` checks its inputs the same way. Before each transaction, all of them also check that the node they send it to is a Mainnet fork, and refuse to sign if it is not, for example when the Mainnet node the fork was copied from is running there instead. The check requires both the Mainnet genesis hash and `permanent_difficulty_in_dummy`, which offckb enables on every fork and Mainnet does not; it cannot tell one Mainnet fork from another. (`--allow-mainnet-replay-risk` from 0.4.9 remains as a deprecated alias.)

### 8. Run a Fiber Devnet {#fiber-devnet}

OffCKB can start and manage a local [Fiber](https://github.com/nervosnetwork/fiber) development environment on top of the devnet: the Fiber contracts (`auth`, `funding_lock`, `commitment_lock`) live in the local chain's genesis block, and each FNN node gets its own CKB account, network identity, ports, data and log file.

```sh
# Start CKB, miner, RPC proxy and 2 FNN nodes in one command
offckb node --fiber

# Or start only the FNN nodes on an already-running devnet (auto-initializes on first use)
offckb node
offckb fiber start

# Background mode
offckb node --fiber --daemon      # one manager for CKB + FNNs, stopped by `offckb node stop`
offckb fiber start --daemon       # separate fiber manager, stopped by `offckb fiber stop`

# Inspect
offckb fiber status [--json]
offckb fiber logs --node 1 [-f]

# Clean up
offckb fiber clean --data         # delete only the FNN stores (channels/payments)
offckb fiber clean                # delete the whole fiber environment
```

- Only the plain local devnet is supported: no mainnet/testnet, and no forked devnet (a `fork.json` present in the devnet directory rejects Fiber startup).
- OffCKB manages FNN processes, configuration, accounts and management RPC. It does not depend on LSP or `lsp-cli`; extension features are optional and must be supported by the selected FNN executable.
- A plain `offckb node` continues to use the existing v0.4 chain. To enable Fiber on a chain whose genesis lacks the contracts, follow the [Fiber migration steps](docs/migration.md#rebuild-only-if-you-want-fiber-on-an-existing-v04-devnet). Rebuilding deletes local chain state and changes the genesis hash.
- New node `N` defaults to built-in CKB account `N+2`, RPC port `21713+N` and P2P port `8343+N`. The account binding is saved, not recalculated on restart. Up to 16 nodes: first start with `offckb fiber start --nodes 4`, or prepare them without starting with `offckb fiber init --nodes 4`. Append a node with `offckb fiber init --add`; optionally choose `--account-index 12` or `--random-account` (unfunded).
- First initialization downloads a tested FNN release (currently `0.9.0`), unless a version or `--binary-path <fnn>` is supplied (`--fnn-binary-path` with `node --fiber`). Downloads are verified against pinned SHA-256 digests. The absolute program and template paths are saved in `fiber/nodes.yml`; subsequent starts reuse that program without downloading or upgrading. Startup selection flags must agree with an existing environment. Use `fiber init --add` or `fiber init --nodes N` to prepare additional nodes.
- Every FNN writes stdout/stderr to `devnet/fiber/nodes/<id>/fnn.log`. Each node has a persistent full `config.yml`, generated once by initialization and never overwritten by startup. `nodes.yml` records its `config_file`, funding `account`, and `rpc_token_file`; relative paths resolve from `nodes.yml`. Keep the local chain/scripts, fixed ports, node store location and required `fiber`/`rpc`/`ckb` services and `info`/`peer` RPC modules. Other services and modules may be added. The old `nodes[].config` format is unsupported; there is no legacy environment migration.
- Startup checks every registered config and key before creating FNN processes, then verifies chain, network identity and funding lock. Zero-balance accounts can start and wait for external funding; initialization does not pre-fund random accounts. Shared funding locks are permitted with a warning about Cell contention. Missing files or changed account bindings fail explicitly instead of generating replacement keys.
- One fiber environment per machine: the RPC/P2P ports are fixed per node id, so a second concurrent fiber environment fails its port check. Note the CKB side of the check is the chain's genesis hash, and every plain offckb devnet shares the same genesis — if you run several offckb environments on one machine (e.g. separate `XDG_DATA_HOME`), make sure `fiber start` attaches to the CKB you actually started for it; when in doubt, check `offckb fiber status` against the environment you mean to use.
- Initialization also prepares independent Biscuit keys (`nodes/<id>/biscuit/private.key`, `public.key`) and a management `rpc-token` for each node. Authentication is off by default; to enable it, put the generated public key in `rpc.biscuit_public_key`. OffCKB automatically sends the node's token on internal RPC calls and reports authentication errors separately from stopped nodes. If you or an external tool replace the RPC public key, also supply a matching management token with node/peer permissions. These credentials do not grant channel/payment access.
- `fiber status` includes `CUSTOM_CONFIG` (`yes`, `no`, `unknown`) compared with the node's initialization baseline `config.default.yml`. Running nodes use their startup snapshot until restarted; stopped/new nodes report pending config. Missing baselines do not overwrite user files. Runtime records contain public account information and credential paths, never private keys or token contents.
- Stop/restart preserves chain and Fiber data. `fiber clean --data` resets only FNN stores and keeps configs, accounts, passwords, Biscuit keys and tokens. Both data-only clean commands refuse before deleting anything if a registered config/token file is inside a deletion target; relocate the file and update `nodes.yml` first. `fiber clean` deletes the Fiber directory; `clean --data` resets the chain and dependent FNN stores; `clean` deletes the devnet directory. Referenced files outside the directory being removed remain. None of the clean commands is a normal restart.

To customize a node before its first launch, after CKB is running:

```sh
offckb fiber init --nodes 3 --binary-path /absolute/path/to/fnn
# Edit the printed node config for features supported by your FNN executable.
offckb fiber start --daemon
# After editing config: stop and start Fiber to apply changes.
offckb fiber stop
offckb fiber start --daemon
```

The complete lifecycle and configuration contract is in [Fiber devnet design](docs/fiber-devnet.md).

- UDT channels: the FNN config whitelists the devnet sUDT and xUDT issued by built-in account 19, so issue test UDTs from that account (`offckb udt issue ... --privkey-file` with account 19's key) to the node accounts before opening UDT channels. A few things that differ from plain CKB channels:
  - `offckb udt issue <amount>` takes the amount in the token's base unit (no 10^8 conversion): `3000` issues 0.00003 sUDT at 8 decimals, so issue generously before funding a channel.
  - Both sides of a UDT channel must hold the UDT. The accepting node needs its own UDT cells — otherwise `accept_channel` fails with "can not find enough UDT owner cells" — so issue the UDT to both node accounts first.
  - UDT channels are not auto-accepted (CKB channels are). After `open_channel` the peer stays in `NegotiatingFunding` until you call `accept_channel` on the peer node, and its `funding_amount` must be `0x0` — a nonzero amount fails with "invalid funding tx".

## Testnet faucet (`deposit --network testnet`)

`offckb deposit` claims directly to your target testnet address through the unified Pudge dual-asset faucet (default `https://faucet-new.nervos.org`) — the same public HTTP API and web queue as the browser claim page, with **no special API key or quota bypass**. Unlike the old relay flow, it never creates a throwaway relay address, prints private keys, or sweeps funds with `transferAll`.

```sh
# CKB (default 10,000 CKB claim tier)
offckb deposit <ckt1-address> --network testnet
offckb deposit <ckt1-address> 100000 --network testnet   # tiers: 10000, 100000, 300000

# cWBTC (fixed 100 cWBTC per claim, xUDT with 8 decimals)
offckb deposit <ckt1-address> --network testnet --asset cwbtc

# Check balance and transfer cWBTC afterwards (amounts below are raw base units: 100 cWBTC = 10000000000)
# Sender prerequisite: transfer requires a signing key for the funded address; deposit does not configure one.
offckb --json balance <ckt1-address> --network testnet
offckb transfer <to-address> 10000000000 --network testnet --udt-kind xudt \
  --udt-type-args 0x9a1086531ed6dc69e0bd44cef5278e03faf3015b31aff60b08fb87663ce8507100000000 \
  --privkey-file <path-to-private-key-of-ckt1-address>
```

`offckb deposit` only funds `toAddress` — it does not set up sender credentials for subsequent commands. For the `offckb transfer` example above to run on a fresh install, supply the private key of `<ckt1-address>` via `--privkey-file` (or `OFFCKB_PRIVATE_KEY`), consistent with the sender key guidance in the [Accounts](#accounts) section (prefer `--privkey-file` or `OFFCKB_PRIVATE_KEY` over `--privkey`, which is visible in shell history and process listings).

`offckb deposit --help` options:

- `--network <network>`: `devnet` (default, local miner transfer; unchanged) or `testnet` (new faucet). `mainnet` is rejected.
- `--asset <asset>`: `ckb` (default) or `cwbtc`. `--asset cwbtc` on `devnet` fails locally and points you to `offckb udt issue`.
- `[amountInCKB]` positional amount: on testnet `ckb` it defaults to `10000` and must be `10000`, `100000`, or `300000` (whole CKB, not shannons). On `cwbtc` it defaults to `100` and must equal `100` (whole cWBTC). Invalid values fail locally before any HTTP request.
- `--faucet-url <url>`: faucet base URL override. Precedence: `--faucet-url` → `OFFCKB_FAUCET_URL` environment variable (empty/whitespace env is treated as unset) → default `https://faucet-new.nervos.org`. Trailing slashes are stripped; non-HTTP(S) URLs and URLs containing a query string or fragment are rejected. Useful for pointing at a local faucet such as `http://127.0.0.1:3000`.
- `--timeout <seconds>`: overall hard deadline for preflight, submission (including retries and backoff), and confirmation polling. Default `300` seconds.

How testnet confirmation works:

1. Local checks validate `toAddress` (must be a valid `ckt1...` testnet address — mainnet `ckb1...` is rejected; the key does not need to belong to offckb), asset, amount tier, timeout, and base URL.
2. Preflight `GET /api/config` checks faucet reachability and, when the response includes an `assets` array, verifies the requested asset is listed. If an instance omits `assets` from its config response, preflight proceeds and `POST /api/claims` server-side validation still applies.
3. `POST /api/claims` submits `{ asset, address: toAddress, amount, request_id }` (UUIDv4 generated once per run) with `X-Faucet-Client: offckb` and `User-Agent: offckb/<version>` headers. These attribution headers are sent for diagnostics/badges only — quotas are identical to web users. Ambiguous failures (network/timeout or transient `5xx`) may retry up to 2 times with backoff using the **exact same `request_id` and body**; `400`, `409`, `429`, and JSON `503 asset_unavailable` are never retried.
4. offckb polls `GET /api/claims/{id}` every 2s and only succeeds once the faucet reports `status: "confirmed"` (and `batch_status !== "rejected"`). A `tx_hash` seen during `batched`/`broadcast` is the queued batch transaction and is not yet paid out. On timeout, the claim is **not** re-submitted — the CLI reports `claimId`, `requestId`, and last status so you can check manually.

Quotas and cooldowns (identical to the web claim page):

| Asset   | Claim amounts                        | Per-address limit                               | Per-IP limit                            | Global limit                                |
| ------- | ------------------------------------ | ----------------------------------------------- | --------------------------------------- | ------------------------------------------- |
| `ckb`   | `10,000` / `100,000` / `300,000` CKB | `300,000` CKB per natural month (Asia/Shanghai) | `600,000` CKB per rolling 24h           | None in app config (edge rate limits apply) |
| `cwbtc` | Fixed `100` cWBTC                    | 10-minute cooldown; 3 claims per rolling 24h    | 60s cooldown; 30 claims per rolling 24h | 200 claims per rolling 24h                  |

- Address identity is the lock script (legacy and full address encodings of the same lock share quota), and IP quotas are shared with browser claims from your network. On `429 quota_exceeded`, offckb surfaces the faucet's reason and web page link instead of retrying or rotating addresses.
- Claims normally confirm in ~30–45s once batched, but can stay `queued` longer if the faucet's hot wallet needs replenishment. Quota is occupied at intake (`queued`) and is not refunded if a later batch fails.
- Web claim pages: current `https://faucet-new.nervos.org/?asset=ckb` and `https://faucet-new.nervos.org/?asset=cwbtc` (planned main domain after cutover: `https://faucet.nervos.org/?asset=cwbtc`).

cWBTC details (Pudge testnet xUDT, 8 decimals):

- `type.code_hash`: `0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb` (`hash_type: "type"`)
- `type.args` (`--udt-type-args`): `0x9a1086531ed6dc69e0bd44cef5278e03faf3015b31aff60b08fb87663ce8507100000000`
- `offckb balance` reports `udt[].balance` in **raw base units** (e.g. `"10000000000"` = `100` cWBTC). `offckb transfer` and `offckb udt` also take raw base units (no `10^8` conversion). cWBTC claims currently require a standard sighash lock address (secp256k1 accounts from `offckb accounts` all satisfy this). Spending UDT requires spare CKB for fees and cell capacity, so claim CKB too on fresh addresses.

**`--json` result fields & migration notes**

On testnet, `logger.result` (emitted as `{ "ok": true, ... }` on stdout with `--json`) is now:

```json
{
  "ok": true,
  "command": "deposit",
  "network": "testnet",
  "source": "pudge-faucet",
  "asset": "ckb",
  "toAddress": "ckt1...",
  "amount": "10000",
  "amountBase": "10000",
  "claimId": 123,
  "requestId": "...",
  "txHash": "0x...",
  "status": "confirmed",
  "mode": "pudge-real"
}
```

- `asset` is `ckb` or `cwbtc`. `amount` is display units as a string (`"10000"` CKB or `"100"` cWBTC). **`amountBase` depends on `asset`**, following the faucet convention: for `ckb` it is CKB units (`"10000"`, not shannons); for `cwbtc` it is 8-decimal base units (`"10000000000"`).
- For `cwbtc`, the result also includes `udtKind: "xudt"`, `udtTypeArgs`, and `decimals: 8`.
- `txHash` is now the faucet's direct payout transaction hash (previously it was the relay sweep transaction hash). `source` changed from `'fixed-testnet-faucet-claim'` to `'pudge-faucet'`, and the old `requestedAmount`/`faucetClaimAmount` fields were replaced by `amount`/`amountBase`/`asset` (a minor release change). `claimId`, `requestId`, `status`, and `mode` are new.
- When a local faucet runs in mock mode (`config.mode !== "pudge-real"` or `explorer` is null), `mode` in the result is `"mock"`, logs label the result as simulated, and no live explorer transaction link is printed. Confirmed `tx_hash` values in real mode must be a standard `0x`-prefixed 32-byte hex hash (`validateTxHash`). Mock mode accepts that format plus a bare 64-character hex digest (reference mock engine format) or an explicit synthetic identifier matching `^0xmock[0-9a-zA-Z_-]+$`. Timeouts in mock mode point to the configured local faucet's status/logs rather than a live explorer or on-chain payout.

Manual real-network smoke test (consumes real shared testnet faucet quota on your IP — run deliberately, never in CI):

```sh
pnpm build
node build/index.js --json deposit <ckt1-address> --network testnet
node build/index.js --json deposit <ckt1-address> --network testnet --asset cwbtc
node build/index.js --json balance <ckt1-address> --network testnet
# Verify udt[] contains args "0x9a1086531ed6dc69e0bd44cef5278e03faf3015b31aff60b08fb87663ce8507100000000"
# with balance "10000000000" (or more). Verify txHash at https://pudge.explorer.nervos.org/transaction/<txHash>.
```

## Config Setting

Starting with v0.5.0, `config set` and `config rm proxy` return an error if the settings file
cannot be read, parsed, or saved. Use the path in the error to repair the file or permissions,
then retry the command.

### List All Settings

```sh
offckb config list
```

### Set CKB version

```sh
offckb config get ckb-version
> 0.113.0
offckb config set ckb-version 0.117.0
offckb config get ckb-version
> 0.117.0
```

### Set Network Proxy

```sh
offckb config set proxy http://127.0.0.1:1086
> save new settings
offckb config get proxy
> http://127.0.0.1:1086
offckb config rm proxy
> save new settings
offckb config get proxy
> No Proxy.
```

## Log-Level

You can tweak env `LOG_LEVEL` to control the `offckb` log level.

For example, set `LOG_LEVEL=debug` gives you more outputs of offckb proxy RPC.

```sh
LOG_LEVEL=debug offckb node
```

## Built-in scripts

- [x] xUDT https://github.com/nervosnetwork/rfcs/pull/428
  - commit id: 410b16c
- [x] Omnilock https://github.com/cryptape/omnilock
  - commit id: cd764d7
- [x] AnyoneCanPay https://github.com/cryptape/anyone-can-pay
  - commit id: b845b3b
- [x] AlwaysSuccess https://github.com/nervosnetwork/ckb-production-scripts/blob/master/c/always_success.c
  - commit id: 410b16c
- [x] Spore https://github.com/sporeprotocol/spore-contract
  - version: 0.2.2-beta.1
- [x] CKB-JS-VM https://github.com/nervosnetwork/ckb-js-vm
  - version: 1.0.0
- [x] Nostr-Lock https://github.com/cryptape/nostr-binding/tree/main/contracts/nostr-lock
  - version: 25dd59d
- [x] Fiber (auth / funding-lock / commitment-lock) https://github.com/nervosnetwork/fiber
  - commit id: e6cb7ac (FNN v0.9.0)
- [x] Quantum-resistant lock (SPHINCS+ / FIPS 205, Pure C all-in-one) https://github.com/nervosnetwork/quantum-resistant-lock-script
  - commit id: df4f3a96cb (mainnet deployment); sha256 `59a4c25e6185f906ba379db530fc08c1e1f8aa23db2bcb265a6ab321a0d5b527`; MIT notice in `ckb/devnet/specs/quantum_resistant_lock.LICENSE`
  - Local pure-devnet genesis uses `create_type_id = true` (same as mainnet `enable_type_id`); the local type id / code_hash differs from mainnet and testnet. Existing initialized devnets must `offckb clean` / re-init to pick up the new genesis cell.
  - Keygen, funding and spending for this lock are not in offckb core. They are in the separate local-devnet-only [offckb-qr-devnet-plugin](https://github.com/humble-little-bear/offckb-qr-devnet-plugin): `offckb plugin install github:humble-little-bear/offckb-qr-devnet-plugin#f73327b --trust --allow devnet-read`. The `#f73327b` pins the reviewed revision instead of the moving default branch. `fund` and `spend` need `--trust` because the sandbox `devnet-read` gateway cannot send transactions; trusted mode runs the plugin with your OS and network permissions. The prebuilt `bin/qr-helper` is Linux x86_64 only; other platforms need to build it from `helper-src/`.
- [x] Type ID built-in

## Accounts

On a pure OffCKB devnet, OffCKB comes with 20 pre-funded accounts, each initialized with `42_000_000_00000000` capacity in the genesis block. A fork keeps the source chain genesis and therefore has no OffCKB genesis allocation; built-in dev accounts are funded by locally mined cellbase cells instead.

```sh
offckb accounts                      # prints address, private key, pubkey and lock script
offckb accounts --hide-private-keys  # omit private keys, e.g. when output goes to logs

# print the addresses of another network and query each account's balance there
offckb accounts --network testnet --with-balance
```

`--network` accepts `devnet` (default) and `testnet`. Mainnet is not supported, because anyone can spend funds sent to these accounts. `--with-balance` reads each account's spendable balance from that network's RPC: plain CKB only, without cells that hold data or a type script. In `--json` output the balance is `spendableCkb`; an account whose query failed has `balanceError` instead. The command fails if no balance can be read.

Starting with v0.5.0, `accounts` prints the built-in public test private keys by default, including in `--json` output. Use `offckb --json accounts --hide-private-keys` to preserve the v0.4 output for automation.

On a Mainnet fork, `accounts` re-encodes the same dev lock scripts with the `ckb` address prefix, so private keys are hidden by default there; pass `--show-private-keys` (trusted local terminals only) to print them.

On a fork, `accounts` also reports the balances without `--with-balance` once the Indexer is caught up; until then the field is omitted with a warning, and `--with-balance` fails.

- All private keys are stored in the `account/keys` file.
- Detailed information for each account is recorded in `account/account.json`.
- When deploying contracts, the deployment cost are automatically deducted from these pre-funded accounts. This allows you to test deployments without faucets or manual funding.

For commands that accept a private key, prefer `--privkey-file <path>` or `OFFCKB_PRIVATE_KEY` over `--privkey`, which is visible in shell history and process listings.

:warning: **DO NOT SEND REAL ASSETS TO THESE ACCOUNTS. THE KEYS ARE PUBLIC, AND YOU MAY LOSE YOUR MONEY** :warning:

## About CCC

`offckb` uses [CCC](https://github.com/ckb-devrel/ccc) as the development framework to build the CKB dApp template projects.

## FAQ

Sometimes you might encounter sudo permission problems. Granting the current user write access to the node_modules directory can resolve the problem.

```sh
sudo chown -R $(whoami) /usr/local/lib/node_modules
npm install -g @offckb/cli
```

## Experimental local plugins

Interactive npm/GitHub installs show the requested permissions for one confirmation; no repeated `--allow` flags are needed. Same-source managed updates reuse approved capabilities and ask again for additions. CI, pipes and `--json` mode require explicit grants for first installs or expanded permissions. Trusting native execution and allowing install scripts remain separate choices.

Install tool plugins with `offckb plugin install <npm-package|github:owner/repo[#ref]>` (the top-level `offckb install <source>` is an equivalent alias), or link a development directory with `offckb plugin link <directory>`. Inspect them with `offckb plugin list`, and run them as `offckb <plugin-command>`. Default sandbox mode requires macOS/Linux and Node 22.21+ (22.x) or 24.5+. Windows users can run plugins natively with Node 22+ by explicitly installing/linking with `--trust`; this mode runs with the user's OS permissions and needs no WSL or sandbox setup. Both modes filter inherited credentials, supply minimal devnet context/read-RPC interfaces and own foreground cleanup. A sandbox failure never silently enables trusted execution. See the [plugin guide](docs/plugins.md) for grants, mode differences and security limits. Reinstall to update a managed package; `offckb plugin remove <command>` removes its package while keeping data/cache. Install scripts are disabled unless explicitly authorized with `--trust --allow-scripts`. For npm/GitHub installation, the bundled npm CLI requires Node 22.9+; GitHub sources also require Git. Background plugins and automatic upgrades are deferred.

Native binary tools install from the official catalog or a local directory, without npm packaging or installation scripts: `offckb plugin install ckb-cli --allow devnet-read`, or `offckb plugin install ./dir` for a directory holding an `offckb-tool.json` plus its executable. `offckb plugin list` shows registered binary tools and catalog tools available to install. Binary tools always run natively with your user permissions. See [native tool integration](docs/binary-tools.md) for the catalog, local installs and the pending ckb-cli TUI release.

## Contributing

check [development doc](/docs/develop.md)
