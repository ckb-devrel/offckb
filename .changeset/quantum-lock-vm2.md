---
"@offckb/cli": patch
---

fix(scripts)!: use data2 for the quantum-resistant lock on testnet and local devnet

New script descriptors and addresses use VM2 without changing the deployed code cells or outpoints. Existing addresses keep their original lock script. Mainnet is unchanged.
