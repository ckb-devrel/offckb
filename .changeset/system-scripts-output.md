---
'@offckb/cli': minor
---

`system-scripts --output` now respects `--network` and `--export-style`. A bare `--output` still writes the scripts of all networks. `--export-style lumos|ccc` prints plain JSON without a title, and unknown `--network` and `--export-style` values are rejected. Except for a bare `--output`, the command now exits with an error when the devnet scripts cannot be resolved.
