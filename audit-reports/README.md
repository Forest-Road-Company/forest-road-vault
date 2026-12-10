# Published Audit Reports

This directory holds the two historical **August 2026 Ethereum V1** external review PDFs published
by explicit Forest Road owner carve-out for counterparty diligence:

- `corrovera-mainnet-v1-full-audit-20260816.pdf`: Corrovera Security review of the retired
  Ethereum V1 deployment (16 August 2026).
- `cantina-managed-review-20260827.pdf`: Cantina Managed review of the supply gateway (27 August
  2026).

## Later Ethereum V2, Solana, Cross-Chain & December 2026 Reviews

All subsequent external and internal reviews are published with full scopes, findings, caveats,
and current dispositions on the live **[Audit Register](https://forestroadvault.com/docs/audit)**
and **[Live Deployment Status](https://forestroadvault.com/docs/status)**:

- **20 September 2026:** Corrovera Security Solana curator-vault audit and two re-verifications
  (devnet preview).
- **21 November 2026:** Corrovera Security 22-workstream full-system pre-upgrade audit
  (`1a26a72b`, `0 C / 0 H`, confirming `FRV-NEW-01` through `FRV-NEW-07`).
- **23 November 2026:** Corrovera Security LMV protocol delta audit (`58e651f1`).
- **24 November 2026:** Corrovera Security independent delta re-audit **`PASS`** (`ee9b228a`,
  paired with `66/66` green hosted CI `Security gates` Run #753).
- **1 December 2026:** Corrovera Security US 30/360 accrual fix-check (`0 C / 0 H / 0 M / 0 L`,
  queued in Ethereum governance as `FRV-30360-01`).
- **6 December 2026:** **LMV Stage 2 executed on Ethereum mainnet** (block `26,569,101`, tx
  `0xdd4b...00f3`), upgrading all 11 core UUPS proxies to audited `ee9b228a`, activating
  `ConservativeExitImpairmentSource` (`0x4385...e8CC`), and **remediating `LMV-09`, `LMV-14`, and
  `LMV-18` on live Ethereum mainnet proxies**. Same day: Corrovera Security Core Ethereum Keeper
  Upgrade Wave Fix-Check #3 issued **`GO_FOR_MERGE`** (`0 C / 0 H / 0 M`).
- **7 December 2026:** Corrovera Security Yield Network Vault v4.5 + Step 0 Option-1 Fix-Check #5
  issued **`UNCONDITIONAL GO`** (`6a738602`), and Website FC11 issued **`GO_FOR_MERGE`**.

### Current Open-Finding Status (10 December 2026)

- **`LMV-09`, `LMV-14`, and `LMV-18`:** Remediated on live Ethereum mainnet proxies via Stage 2 on
  6 December 2026 (block `26,569,101`, tx `0xdd4b...00f3`).
- **`FRV-NEW-02` (sole live V2 structured Open item):** Off-chain Ethereum Morpho liquidation-bot
  gas estimation (`HV-01`/`JO-08`). Audited commit `ee9b228a` was rolled out and live-verified on
  25 November 2026 and upgraded on 6 December with batched scans and secondary RPC failover; the
  item is retained **Open** in the register pending independent Corrovera confirmation and live
  liquidation execution.

Raw working archives and reproduction recipes for unremediated/live mechanisms remain withheld
under Forest Road's responsible disclosure policy ([SECURITY.md](../SECURITY.md)).
