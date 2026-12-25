---
'@offckb/cli': minor
---

feat(deploy): Phase 0 deploy DX improvements

- Filter directory deploy targets to ELF binaries and `.bc` bytecode by default, skip debug/non-contract files with logged reasons, and add `--only` / `--exclude` pattern options.
- Store project-root-relative artifact paths in `deployment.toml` while keeping legacy absolute paths readable.
- Record and preview full minimum Cell capacity, actual output capacity and estimated fees alongside legacy data-only `occupied_capacity`, and include `dataHash` in `scripts.json`.
- Warn on Testnet deployments with built-in public dev keys (by actual key value) and require `--yes` confirmation in non-interactive environments.
