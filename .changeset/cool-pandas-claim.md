---
'@offckb/cli': minor
---

feat(deposit): support CKB and cWBTC testnet deposits via the new Pudge dual-asset faucet

- Replace the legacy `faucet-api.nervos.org/claim_events` random-relay + `transferAll` sweep on `--network testnet` with direct payouts via `POST /api/claims` and `GET /api/claims/{id}` polling until `confirmed` (no intermediate private keys or extra sweep hop).
- Add `--asset ckb|cwbtc` (default `ckb`, fixed tiers `10000`/`100000`/`300000` CKB or `100` cWBTC), `--faucet-url` / `OFFCKB_FAUCET_URL` (default `https://faucet-new.nervos.org`), and `--timeout` (default `300s` hard overall deadline).
- Send `X-Faucet-Client: offckb` and `User-Agent: offckb/<version>` headers; retry ambiguous POST failures only with the same idempotent UUID `request_id`; surface `400`/`409`/`429`/`503` quota and error details cleanly.
- Update the testnet `--json` result contract (`source: "pudge-faucet"`, `asset`, `amount`, `amountBase`, `claimId`, `requestId`, `status`, `mode`, cWBTC xUDT metadata). Devnet miner deposits and the mainnet guard are unchanged.
