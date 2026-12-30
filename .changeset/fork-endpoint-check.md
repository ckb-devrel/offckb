---
'@offckb/cli': patch
---

On a Mainnet fork, signing commands now check before each transaction that the node they send it to is really a Mainnet fork, and refuse to sign if it is not. A real Mainnet node on the same port has the same genesis and address prefix, so a transfer could spend real funds.
