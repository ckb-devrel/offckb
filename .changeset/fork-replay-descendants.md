---
'@offckb/cli': patch
---

On a Mainnet fork, signing commands now also refuse inputs that were created on the fork only from copied Mainnet cells, because the whole chain of transactions could be replayed on Mainnet. Previously only directly copied cells were refused. The check covers only transactions that offckb signs itself, not those signed by wallets or other tools.
