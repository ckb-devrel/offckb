---
'@offckb/cli': patch
---

`offckb devnet info` now reports a fork's network config (from `ckb.toml`) separately from the number of connected peers, instead of saying "Public network isolated: yes" whenever no peer was connected. The JSON output gains `networkConfig` and `networkConfigChanges`, and `networkIsolated` is now `true` only when the config is isolated and no peer is connected. On a Mainnet fork, `devnet fork`, `devnet info` and signing commands now all say to never use real private keys.
