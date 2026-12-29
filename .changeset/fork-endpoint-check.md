---
'@offckb/cli': patch
---

On a Mainnet fork, signing commands now check that the node at the devnet RPC URL is really the fork, and refuse to sign if it is not. A real Mainnet node on the same port has the same genesis and address prefix, so a transfer could spend real funds.
