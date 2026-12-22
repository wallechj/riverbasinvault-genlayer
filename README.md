# RiverBasinVault

**Shared-Capital Double-Barrier Drought & Flood Hydrological Corridor Reserve on GenLayer**

Live Web App: [https://riverbasinvault-genlayer.vercel.app/](https://riverbasinvault-genlayer.vercel.app/)

## Problem & Architecture

Traditional parametric weather pools force underwriters to lock separate capital for drought risk and flood risk even though extreme drought and extreme flood rarely occur simultaneously in the same river basin window. **RiverBasinVault** introduces a shared-capital double-barrier corridor reserve backed by global satellite-assimilated hydrology:

1. **`HydroDischargeOracle`** (`contracts/hydro_discharge_oracle.py`)
   - Queries **Open-Meteo GloFAS v4** (`flood-api.open-meteo.com/v1/flood`) for daily `river_discharge` (deterministic) and `river_discharge_median` (ensemble median) across any global river gauge coordinates.
   - Executes inside `gl.eq_principle.strict_eq` using exact integer `e2` (`0.01 m³/s`) fixed-point arithmetic (zero floating-point drift).
   - **Publication-Lag Retry**: keeps status `PENDING` when recent days return `null` without malformed rows.
   - **Ensemble Coherence Circuit Breaker**: fails closed to `ENSEMBLE_DIVERGED` if deterministic-vs-median spread exceeds `max_ensemble_divergence_bps`, and `ORACLE_UNAVAILABLE` on HTTP errors, malformed JSON, or calendar misalignment.
   - **Trusted Chain-Time Guard**: requires `gl.message_raw["datetime"] > end_epoch` before sealing.

2. **`BasinReserveVault`** (`contracts/basin_reserve_vault.py`)
   - Underwriters lock a single shared native GEN reserve covering opposite hydrological barriers on a future `PENDING` window (`gl.message_raw["datetime"] < window.start_epoch`):
     - **Lower Drought Barrier** (`min_discharge < drought_floor`): bound by an irrigation co-op paying exact `drought_premium_wei`.
     - **Upper Flood Barrier** (`peak_discharge > flood_cap`): bound by a river port operator paying exact `flood_premium_wei`.
   - **Capital-Efficient Double Yield**: if flow remains within `[drought_floor, flood_cap]`, the underwriter retains 100% of collateral and earns **both** premiums on one unit of capital.
   - **Exact Linear & Dual-Breach Pro-Rata Settlement**: single breaches pay linear indemnity (`0..10000 bps`); extreme dual breaches exceeding `10000 bps` split the reserve pro-rata with zero wei dust.
   - **No-Fault Oracle Refunds & Pull-Payment Conservation**: `ORACLE_UNAVAILABLE` / `ENSEMBLE_DIVERGED` refunds 100% to every party; withdrawals use pull-payment `_Wallet.emit_transfer` with exact on-chain wei conservation (`total_deposited == total_withdrawn + total_withdrawable + total_active_locked`).

## Live GenLayer StudioNet Deployment (Chain ID 61999)

| Contract | Address | Studio Explorer |
|---|---|---|
| `HydroDischargeOracle` | `0x4aaaD868286aE7f5A469bBd990Ff75E9FDeA89F1` | [View Contract](https://explorer-studio.genlayer.com/address/0x4aaaD868286aE7f5A469bBd990Ff75E9FDeA89F1) |
| `BasinReserveVault` | `0x5E5a27bBaA7Aae3C30e1AA574f5DC8409cAb7fc3` | [View Contract](https://explorer-studio.genlayer.com/address/0x5E5a27bBaA7Aae3C30e1AA574f5DC8409cAb7fc3) |

### Verified StudioNet Transactions (`15/15 MAJORITY_AGREE`)
- Deploy `HydroDischargeOracle`: `0x49126f958be4d53f4f149598e51b539c86c17f9fd8a535dc009c7a1824723f26`
- Deploy `BasinReserveVault`: `0x08f261011ed5d0004f1f3e073711d3f85d48cb46311b4632ee43728586b91018`
- Live 5-day Rhine GloFAS v4 ensemble verification (`HYD-0001`, 5/5 days verified, `min = 14.06 m³/s`, `peak = 17.22 m³/s`): `0x902c54f67b84c30676936b8baf10fbe7710fe6857de88420f7032245b8ce8cf5`
- Live Double-Barrier Corridor (`RBV-0001`: `1.00 GEN` shared reserve + `0.10 GEN` drought bind + `0.12 GEN` flood bind):
  - Open: `0x9f00b3457b622391209fcf642e18f7b824a033774a244caabcc64ea6bc5deef6`
  - Bind Drought: `0x7c4ce11f919dad26ee81f67e1a0002e4444e195aa14551c5c722d1f2d0f86f33`
  - Bind Flood: `0x0b820f547226b1297fcaad010f1117ce24966c2c198298fedbc2a5dc86313633`
- Unbound Corridor Cancel + Pull-Payment Withdraw (`RBV-0002`, `0.30 GEN` cancelled & withdrawn, `invariant_balanced: true` across `1.52 GEN` deposited):
  - Cancel: `0x57b8a50798276857c9601bd98ab174787bd99e2d7fca8ac73fedad60eeee96e1`
  - Withdraw: `0x39a4af671c8c49740750640248b773fcd3d5575b07d0c73af278bc5be8cb21b3`
- Negative security guards verified on-chain (`MAJORITY_AGREE`, expected revert): past-window `open_corridor`, underwriter self-bind, premature future `seal_basin_window`, and premature `settle_corridor`.

## Local Development & Testing

```bash
# Run deterministic Python unit test suite (normal double-premium, drought stress, extreme dual breach, ensemble divergence refund)
python3 tests/test_river_basin_vault.py

# Run Next.js 15 frontend locally
npm install
npm run dev
```

## License

MIT
