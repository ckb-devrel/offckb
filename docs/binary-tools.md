# Native binary tool plugins

Binary tools are native executables managed by offckb: installed into a stable host-owned path,
exposed through PATH shims and `OFFCKB_TOOL_*` environment variables, so third-party tools can
spawn them directly. They share the plugin registry and install/remove/list lifecycle with
JavaScript plugins, but there is no context/sandbox protocol — **binary tools always run natively
with your user permissions**.

## Where binaries come from

| Source | Command | Trust |
| --- | --- | --- |
| Official catalog (pinned per offckb release) | `offckb plugin install ckb-debugger` / `ckb-cli` | Implicit: the descriptor (URLs, versions, SHA-256s) is reviewed and shipped with offckb. Installing is trusting offckb's release process. |
| Local directory you point at | `offckb plugin install ./dir` | Your own decision, like running any local executable. |

The `Binary tools` section of `offckb plugin list` shows registered tools and catalog entries.
A catalog tool is marked `blocked` when a JavaScript plugin already uses its command name.
Use `offckb --json plugin list` for full source details.
The catalog accepts the bare tool name, `@latest` or its exact pinned version. A different
version returns an error showing the pin. Newer upstream releases arrive with OffCKB updates.
For the debugger's first-install adoption behavior, see [Upgrading ckb-debugger](#upgrading-ckb-debugger).
Request additional tools by issue or PR; there is no author-side adaptation requirement and no
third-party distribution channel.

A local binary directory contains an `offckb-tool.json` and the executable it declares:

```
my-tool/
  offckb-tool.json
  bin/my-tool          # POSIX: executable bit required; Windows: .exe
```

```sh
offckb plugin install ./my-tool
offckb my-tool --help
offckb plugin remove my-tool
```

The installer validates the declaration and the entry (a regular file inside the directory; no
escaping symlinks), then **copies** the declared executable into a managed directory — your
directory is never moved or modified. Reinstalling recopies, which is the intended author loop:
rebuild, `install ./dir`, test. Declared `permissions` still require explicit `--allow` flags.
`plugin link` is the JavaScript development flow and rejects binary directories with a pointer to
`install`.

## Using an installed binary

```sh
offckb ckb-debugger -- --version      # human passthrough: spawn the managed binary
offckb plugin which ckb-debugger      # stable path (--json for machines)
offckb plugin env                     # OFFCKB_TOOL_*=path lines; eval "$(offckb plugin env)"
```

`plugin remove` deletes the managed copy and the offckb-owned PATH shim (foreign files at the shim
location are never touched) and keeps data/cache. Upgrades are atomic replacements at the same
stable path; on Windows a running binary blocks the swap before the registry changes, leaving the
previous version fully usable.

### Upgrading ckb-debugger

`offckb install ckb-debugger` remains available as an alias of `offckb plugin install ckb-debugger`.
The v0.5.0 catalog pins v1.1.2. On first registration, all three accepted spellings
(`ckb-debugger`, `ckb-debugger@latest` and `ckb-debugger@1.1.2`) can adopt a runnable legacy
binary under `tools.rootFolder/ckb-debugger/` that reports a version at or above the
catalog's adoption minimum (0.200.0). Adoption works offline and can remove the legacy
directory after registration succeeds.

If adoption kept a different version and your platform has a catalog asset, rerun
`offckb plugin install ckb-debugger` to install the pin. Run the executable reported by
`offckb plugin which ckb-debugger` with `--version` to verify it.

On Intel macOS (`darwin-x64`), the v0.5.0 catalog has no v1.1.2 asset. Keep the adopted
executable or put a compatible local build on PATH ahead of the managed shim and verify
it with `ckb-debugger --version`. Scripts that need an absolute path to the local build
should use that build's path directly. `offckb plugin which ckb-debugger` still returns
the registered (adopted) executable after a PATH change.

For scripts that use the OffCKB-managed executable, discover its path with
`offckb plugin which ckb-debugger` or `offckb --json plugin which ckb-debugger`.
`tools.ckbDebugger.minVersion` still controls whether `offckb create` can reuse an already
registered debugger. The explicit install command uses the catalog's version and adoption minimum.

The core `offckb debug` and `offckb debugger` commands can still use an existing debugger on
PATH or fall back to the managed and legacy locations. For projects that directly invoke
`ckb-debugger`, the default plugin home creates its shim next to the `offckb` command on PATH
when possible. On Windows it also places a real `ckb-debugger.exe` there for shell-free callers.
An isolated `OFFCKB_PLUGIN_HOME` puts shims under `<home>/bin`, which you can add to PATH.
If a user-owned executable or an unmarked old shim occupies the destination, OffCKB leaves
it in place. Check which executable your shell resolves, then adjust PATH or move a stale
shim you recognize before reinstalling.

## Descriptor v1 (maintainer format)

Catalog entries and local directories share one data format. This section documents the format
for maintainers writing catalog entries in `tools/`; end users only ever type install commands.

```json
{
  "apiVersion": 1,
  "name": "my-native-tool",
  "version": "1.2.3",
  "command": "my-tool",
  "description": "My native development tool",
  "entry": "bin/my-tool",
  "permissions": ["devnet-read"],
  "execution": {
    "args": ["--rpc", "${devnet.rpcUrl}"],
    "env": {"MY_TOOL_HOME": "${plugin.dataPath}"}
  },
  "platforms": {
    "linux-x64": {
      "url": "https://example.org/releases/v1.2.3/my-tool.tar.gz",
      "sha256": "64 lowercase hex digits",
      "format": "tar.gz",
      "executable": "my-tool-v1.2.3/my-tool"
    }
  }
}
```

- `name`: stable package identity, optionally scoped; owns storage across versions.
- `version`: exact semver. Catalog entries pin it; local directories record it as installed.
- `command`: what users type and what other tools spawn; core-command conflicts are rejected.
- `entry`: the executable, relative to the package root. Managed installs rewrite it to the
  managed binary name; local directories must have it executable (`.exe` on Windows).
- `permissions`: existing `devnet-read`, `project-deployment`, `serve` grants; every declared
  permission needs an explicit `--allow`.
- `execution`: optional fixed argv prefix and env bindings. Substitutions are limited to
  `${devnet.rpcUrl}` (requires `devnet-read`), `${plugin.dataPath}`, `${plugin.cachePath}`,
  `${cwd}`. There is no shell.
- `platforms`: required for catalog entries (downloads), optional for local directories.
  Keys are `darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `win32-arm64`, `win32-x64`.
  Each asset pins an exact HTTPS URL, SHA-256, `format` (`raw`, `zip`, `tar.gz`) and the exact
  archive member to extract. Missing platform means a clean "no binary for this platform" error.

Catalog files may additionally carry `minVersion` (the adoption gate for pre-plugin legacy
installs) and `legacyInstallDir` (a leftover pre-plugin install is adopted instead of downloaded,
once, fully offline). To add a catalog tool: add `tools/<command>.json` and one line in
`src/plugins/catalog.ts`.

## ckb-cli

[tools/ckb-cli.json](../tools/ckb-cli.json) pins the official v2.0.0 release archives. Bindings
supply the read-only devnet gateway through `--url` and independent persistent storage through
`CKB_CLI_HOME`; existing accounts and keys are not imported.

```sh
offckb plugin install ckb-cli --allow devnet-read
offckb ckb-cli --help
offckb ckb-cli --local-only rpc get_tip_block_number
```

`--local-only` skips ckb-cli startup probes. Explicit RPCs still use the gateway. Ordinary
`offckb ckb-cli` invocations keep the read-only Devnet binding and persistent plugin home.

For [contract deployment](../README.md#3-deploy-your-contract-deploy-contract), the host
checks the catalog source, version, execution settings, grant and executable digest under
an exclusive plugin lease. The digest is recorded after verifying the official archive.
Reinstall once if it is missing. Local descriptors and PATH binaries cannot substitute.
The host selects the RPC from local settings and checks chain identity before binding a
read-only gateway for this operation. Public networks require an explicit `--network`.
Each invocation has a temporary working directory and `CKB_CLI_HOME`. The tool runs
`deploy gen-txs` or `deploy sign-txs` with a 60-second process timeout. Only the host
performs dry runs and broadcasts. The gateway does not grant write methods.

The native process has the current user's OS permissions. Use a trusted signing machine.
A file-based signing request passes the key path directly to ckb-cli. The Devnet and
Testnet shortcuts can also normalize a raw key into a temporary owner-only file removed
on exit. A hard kill may leave temporary files. Prefer a dedicated, access-restricted
64-hex-digit key file. The signing workflow requires a trusted live RPC.

The [status migration follow-up](status-tui-migration.md) records the refreshed PR
and release evidence, per-platform archive audit, fixed-source prebuild procedure,
RPC source review and remaining real TUI acceptance checks. The migration remains
blocked; installing the current descriptor does not provide TUI.

## Validation

```sh
pnpm test --runInBand
pnpm typecheck
pnpm lint
pnpm build
node scripts/plugin-binary-smoke.mjs
# Optional real download of the pinned ckb-cli archive against a local RPC fixture:
node scripts/plugin-binary-smoke.mjs --ckb-cli
# Disposable Devnet, with both files supplied locally
# Optionally supply an OffCKB v0.5.1 build to test an actual legacy upgrade
node scripts/contract-prepare-smoke.mjs <ckb-executable> <ckb-cli-release-archive> [v0.5.1-build/index.js]
```

The synthetic production smoke uses a fixture binary, isolated settings/storage, a local RPC and
(on POSIX, with Python 3) a real PTY/raw-mode ioctl. The optional `--ckb-cli` run additionally
downloads the real pinned archive and exercises install/help/read RPC/write denial/removal.
Local success on one platform is not evidence of success elsewhere.
