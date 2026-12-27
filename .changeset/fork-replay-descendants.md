---
'@offckb/cli': patch
---

On a Mainnet fork, signing commands now also refuse inputs that were created on the fork only from copied Mainnet cells, because the whole chain of transactions can be replayed on Mainnet. Previously only directly copied cells were refused.
