---
'@offckb/cli': minor
---

`accounts` now accepts `--network devnet|testnet|mainnet` to print the built-in accounts with the addresses of that network, and `--with-balance` to query their spendable CKB balances in the same command. Private keys are hidden by default on Mainnet. A balance that cannot be read is reported as unavailable, and the command fails when none can be read.
