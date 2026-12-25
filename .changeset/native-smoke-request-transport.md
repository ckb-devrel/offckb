---
'@offckb/cli': patch
---

test: route `--ckb-cli-archive` smoke downloads through an injectable `Request.transport`

Add an optional `Request.transport` override (default `undefined`, production `node-fetch` behavior unchanged) so `scripts/plugin-binary-smoke.mjs --ckb-cli-archive` feeds local archive bytes into `downloadToolFile` without external network downloads, and native takeover offline assertions check `Request.fetch` instead of `global.fetch`.
