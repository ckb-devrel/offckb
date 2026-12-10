---
"@offckb/cli": patch
---

Upgrade `tar` to v8 (`^8.0.2`), migrate tar extraction/parsing calls to the v8 API, and patch transitive `cross-spawn`, `ws`, and `node-forge` security advisories. Minimum supported Node.js version is now `>=22.0.0` (Node 20 support removed as required by `tar` v8).
