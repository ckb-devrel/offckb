---
'@offckb/cli': minor
---

Use managed ckb-cli 2.0.0 for plain Devnet and Testnet deployments. Install once with `offckb plugin install ckb-cli --allow devnet-read` before non-interactive runs. Local forks retain the SDK path.

Add `offckb contract` for one-step development deployments, reviewed single-signature releases across all three networks, import, history and recovery. Mainnet requires a reviewed plan, detached signature and explicit submission. Run `contract status` to verify confirmations and refresh dependencies after an interruption.
