"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  ArrowDownToLine,
  CheckCircle2,
  Droplets,
  ExternalLink,
  Layers,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Wallet,
  Waves,
} from "lucide-react";
import {
  connectInjectedWallet,
  createTempRole,
  formatError,
  formatGen,
  fundStudioAccount,
  getNativeBalanceWei,
  isValidAddress,
  NetworkKey,
  parseGenToWei,
  readContractView,
  RoleSigner,
  TxLifecycleState,
  writeWithSigner,
} from "@/lib/genlayer";

const DEFAULT_ORACLE = "0x4aaaD868286aE7f5A469bBd990Ff75E9FDeA89F1";
const DEFAULT_VAULT = "0x5E5a27bBaA7Aae3C30e1AA574f5DC8409cAb7fc3";

interface BasinWindow {
  window_id: string;
  basin_label: string;
  lat_e2: number;
  lon_e2: number;
  start_date: string;
  end_date: string;
  expected_days: number;
  days_verified: number;
  max_ensemble_divergence_bps: number;
  min_discharge_e2: number;
  peak_discharge_e2: number;
  avg_discharge_e2: number;
  max_observed_divergence_bps: number;
  status: string;
  reason: string;
  evidence_hash: string;
}

interface CorridorRecord {
  corridor_id: string;
  window_id: string;
  basin_label: string;
  underwriter: string;
  reserve_wei: string;
  drought_exhaust_e2: number;
  drought_floor_e2: number;
  flood_cap_e2: number;
  flood_exhaust_e2: number;
  drought_premium_wei: string;
  flood_premium_wei: string;
  drought_beneficiary: string;
  flood_beneficiary: string;
  regime: string;
  drought_payout_wei: string;
  flood_payout_wei: string;
  underwriter_payout_wei: string;
  status: string;
}

interface InvariantState {
  total_deposited_wei: string;
  total_withdrawn_wei: string;
  total_withdrawable_wei: string;
  total_active_locked_wei: string;
  invariant_balanced: boolean;
}

interface HydroApiData {
  ok: boolean;
  basin: {
    id: string;
    label: string;
    river: string;
    latE2: number;
    lonE2: number;
    defaultDroughtExhaustE2: number;
    defaultDroughtFloorE2: number;
    defaultFloodCapE2: number;
    defaultFloodExhaustE2: number;
  };
  basins: Array<{ id: string; label: string; river: string; latE2: number; lonE2: number }>;
  startDate: string;
  endDate: string;
  status: string;
  daysVerified: number;
  minDischargeE2: number;
  peakDischargeE2: number;
  avgDischargeE2: number;
  maxObservedDivergenceBps: number;
  series: Array<{
    date: string;
    deterministicE2: number | null;
    medianE2: number | null;
    midpointE2: number | null;
    divergenceBps: number | null;
  }>;
  sourceUrl: string;
  error?: string;
}

function fmtFlow(e2: number): string {
  return `${(Number(e2 || 0) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} m³/s`;
}

function shortAddr(addr: string): string {
  if (!addr || addr.length < 12) return addr || "Unbound";
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function simulateDoubleBarrier(
  minE2: number,
  peakE2: number,
  dExhaust: number,
  dFloor: number,
  fCap: number,
  fExhaust: number,
  reserveGen: number,
  dPremGen: number,
  fPremGen: number
) {
  let dBps = 0;
  if (minE2 < dFloor) {
    dBps = minE2 <= dExhaust ? 10000 : Math.floor(((dFloor - minE2) * 10000) / Math.max(1, dFloor - dExhaust));
  }
  let fBps = 0;
  if (peakE2 > fCap) {
    fBps = peakE2 >= fExhaust ? 10000 : Math.floor(((peakE2 - fCap) * 10000) / Math.max(1, fExhaust - fCap));
  }
  const tot = dBps + fBps;
  let dPay = 0;
  let fPay = 0;
  let regime = "NORMAL";
  if (tot === 0) {
    regime = "NORMAL";
  } else if (tot <= 10000) {
    dPay = (reserveGen * dBps) / 10000;
    fPay = (reserveGen * fBps) / 10000;
    regime = dBps > 0 && fBps > 0 ? "EXTREME_VOLATILITY" : dBps > 0 ? "DROUGHT_STRESS" : "FLOOD_SURGE";
  } else {
    dPay = (reserveGen * dBps) / tot;
    fPay = reserveGen - dPay;
    regime = "EXTREME_VOLATILITY";
  }
  const uwPay = reserveGen - dPay - fPay + dPremGen + fPremGen;
  const uwRoiPct = reserveGen > 0 ? ((uwPay - reserveGen) / reserveGen) * 100 : 0;
  return { dBps, fBps, dPay, fPay, uwPay, uwRoiPct, regime };
}

export default function RiverBasinVaultPage() {
  const [network, setNetwork] = useState<NetworkKey>("studionet");
  const [oracleAddr, setOracleAddr] = useState(DEFAULT_ORACLE);
  const [vaultAddr, setVaultAddr] = useState(DEFAULT_VAULT);

  const [roles, setRoles] = useState<RoleSigner[]>([]);
  const [activeRoleId, setActiveRoleId] = useState("underwriter");
  const [balances, setBalances] = useState<Record<string, bigint>>({});
  const [withdrawableWei, setWithdrawableWei] = useState<string>("0");

  const [windows, setWindows] = useState<BasinWindow[]>([]);
  const [corridors, setCorridors] = useState<CorridorRecord[]>([]);
  const [invariant, setInvariant] = useState<InvariantState | null>(null);
  const [loadingChain, setLoadingChain] = useState(false);

  const [selectedBasin, setSelectedBasin] = useState("rhine");
  const [hydroData, setHydroData] = useState<HydroApiData | null>(null);
  const [loadingHydro, setLoadingHydro] = useState(false);

  // Simulator controls (m^3/s scaled * 100)
  const [simMinFlow, setSimMinFlow] = useState(1100);
  const [simPeakFlow, setSimPeakFlow] = useState(2100);
  const [simDroughtExhaust, setSimDroughtExhaust] = useState(400);
  const [simDroughtFloor, setSimDroughtFloor] = useState(900);
  const [simFloodCap, setSimFloodCap] = useState(3200);
  const [simFloodExhaust, setSimFloodExhaust] = useState(6000);
  const [simReserveGen, setSimReserveGen] = useState(1.0);
  const [simDPremGen, setSimDPremGen] = useState(0.1);
  const [simFPremGen, setSimFPremGen] = useState(0.12);

  // On-chain forms
  const [winLabel, setWinLabel] = useState("Danube Basin (Vienna 2099 Corridor)");
  const [winLatE2, setWinLatE2] = useState("4821");
  const [winLonE2, setWinLonE2] = useState("1637");
  const [winStart, setWinStart] = useState("2099-05-01");
  const [winEnd, setWinEnd] = useState("2099-05-05");
  const [winMaxDivBps, setWinMaxDivBps] = useState("2500");

  const [corWinId, setCorWinId] = useState("HYD-0002");
  const [corReserveGen, setCorReserveGen] = useState("1.0");
  const [corDExh, setCorDExh] = useState("40000");
  const [corDFlr, setCorDFlr] = useState("90000");
  const [corFCap, setCorFCap] = useState("320000");
  const [corFExh, setCorFExh] = useState("600000");
  const [corDPrem, setCorDPrem] = useState("0.10");
  const [corFPrem, setCorFPrem] = useState("0.12");

  const [txState, setTxState] = useState<TxLifecycleState>({
    stage: "idle",
    action: "",
    message: "Ready to interact with GenLayer StudioNet.",
  });

  useEffect(() => {
    const r = [
      createTempRole("underwriter", "Underwriter", "rbv_v1"),
      createTempRole("coop", "Irrigation Co-op (Drought)", "rbv_v1"),
      createTempRole("port", "River Port (Flood)", "rbv_v1"),
    ];
    setRoles(r);
  }, []);

  const activeSigner = useMemo(
    () => roles.find((r) => r.id === activeRoleId) ?? roles[0] ?? null,
    [roles, activeRoleId]
  );

  const refreshBalances = useCallback(async () => {
    if (!roles.length) return;
    const entries = await Promise.all(
      roles.map(async (r) => [r.id, await getNativeBalanceWei(r.address)] as const)
    );
    setBalances(Object.fromEntries(entries));
    if (activeSigner && isValidAddress(vaultAddr)) {
      try {
        const w = await readContractView<string>(network, vaultAddr, "get_withdrawable_wei", [activeSigner.address]);
        setWithdrawableWei(String(w || "0"));
      } catch {
        setWithdrawableWei("0");
      }
    }
  }, [roles, activeSigner, vaultAddr, network]);

  const refreshChain = useCallback(async () => {
    if (!isValidAddress(oracleAddr) || !isValidAddress(vaultAddr)) return;
    setLoadingChain(true);
    try {
      const [wins, cors, inv] = await Promise.all([
        readContractView<BasinWindow[]>(network, oracleAddr, "list_windows"),
        readContractView<CorridorRecord[]>(network, vaultAddr, "list_corridors"),
        readContractView<InvariantState>(network, vaultAddr, "get_accounting_invariant"),
      ]);
      const wList = Array.isArray(wins) ? wins : [];
      const cList = Array.isArray(cors) ? cors : [];
      setWindows(wList);
      setCorridors(cList);
      setInvariant(inv ?? null);
      const pendingFuture = [...wList].reverse().find((w) => w.status === "PENDING");
      if (pendingFuture) setCorWinId(pendingFuture.window_id);
    } catch (err) {
      setTxState({ stage: "error", action: "Refresh State", message: formatError(err, "Failed to read StudioNet contracts.") });
    } finally {
      setLoadingChain(false);
    }
  }, [network, oracleAddr, vaultAddr]);

  const fetchHydro = useCallback(async (basin: string) => {
    setLoadingHydro(true);
    try {
      const res = await fetch(`/api/hydro?basin=${encodeURIComponent(basin)}`, { cache: "no-store" });
      const data = (await res.json()) as HydroApiData;
      setHydroData(data);
      if (data.ok && data.basin) {
        setSimDroughtExhaust(Math.round(data.basin.defaultDroughtExhaustE2 / 100));
        setSimDroughtFloor(Math.round(data.basin.defaultDroughtFloorE2 / 100));
        setSimFloodCap(Math.round(data.basin.defaultFloodCapE2 / 100));
        setSimFloodExhaust(Math.round(data.basin.defaultFloodExhaustE2 / 100));
        if (data.minDischargeE2 > 0) setSimMinFlow(Math.round(data.minDischargeE2 / 100));
        if (data.peakDischargeE2 > 0) setSimPeakFlow(Math.round(data.peakDischargeE2 / 100));
      }
    } catch {
      // ignore transient telemetry error
    } finally {
      setLoadingHydro(false);
    }
  }, []);

  useEffect(() => {
    refreshChain();
  }, [refreshChain]);

  useEffect(() => {
    refreshBalances();
  }, [refreshBalances]);

  useEffect(() => {
    fetchHydro(selectedBasin);
  }, [selectedBasin, fetchHydro]);

  const simResult = useMemo(
    () =>
      simulateDoubleBarrier(
        simMinFlow * 100,
        simPeakFlow * 100,
        simDroughtExhaust * 100,
        simDroughtFloor * 100,
        simFloodCap * 100,
        simFloodExhaust * 100,
        simReserveGen,
        simDPremGen,
        simFPremGen
      ),
    [simMinFlow, simPeakFlow, simDroughtExhaust, simDroughtFloor, simFloodCap, simFloodExhaust, simReserveGen, simDPremGen, simFPremGen]
  );

  const handleConnectWallet = async () => {
    try {
      const w = await connectInjectedWallet();
      setRoles((prev) => [...prev.filter((r) => r.id !== "wallet"), w]);
      setActiveRoleId("wallet");
      setTxState({ stage: "finalized", action: "Connect Wallet", message: `Connected ${shortAddr(w.address)}` });
    } catch (err) {
      setTxState({ stage: "error", action: "Connect Wallet", message: formatError(err) });
    }
  };

  const handleFund = async () => {
    if (!activeSigner) return;
    setTxState({ stage: "pending", action: "StudioNet Faucet", message: `Funding ${activeSigner.label} (+25 GEN)...` });
    try {
      await fundStudioAccount(activeSigner.address, 25);
      await refreshBalances();
      setTxState({ stage: "finalized", action: "StudioNet Faucet", message: `Funded ${activeSigner.label} with +25 GEN on StudioNet.` });
    } catch (err) {
      setTxState({ stage: "error", action: "StudioNet Faucet", message: formatError(err) });
    }
  };

  const runWrite = async (
    contractAddress: string,
    functionName: string,
    args: unknown[],
    actionLabel: string,
    valueWei: bigint = 0n
  ) => {
    if (!activeSigner) return;
    if (!isValidAddress(contractAddress)) {
      setTxState({ stage: "error", action: actionLabel, message: "Invalid contract address." });
      return;
    }
    try {
      await writeWithSigner({
        network,
        contractAddress,
        signer: activeSigner,
        functionName,
        args,
        valueWei,
        actionLabel,
        onProgress: setTxState,
      });
      await Promise.all([refreshChain(), refreshBalances()]);
    } catch (err) {
      setTxState({ stage: "error", action: actionLabel, message: formatError(err) });
    }
  };

  const applyPastPreset = () => {
    setWinLabel("Rhine Basin (Cologne Historical Check)");
    setWinLatE2("5094");
    setWinLonE2("696");
    setWinStart("2026-12-16");
    setWinEnd("2026-12-20");
    setWinMaxDivBps("2500");
  };

  const applyFuturePreset = () => {
    setWinLabel("Danube Basin (Vienna 2099 Corridor)");
    setWinLatE2("4821");
    setWinLonE2("1637");
    setWinStart("2099-05-01");
    setWinEnd("2099-05-05");
    setWinMaxDivBps("2500");
  };

  return (
    <div className="min-h-screen pb-16">
      {/* Top Hydrological Telemetry Header */}
      <header className="sticky top-0 z-30 border-b border-sky-200/80 bg-white/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-teal-600 to-sky-700 text-white shadow-sm">
              <Waves className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-lg font-bold tracking-tight text-slate-900">RiverBasinVault</h1>
                <span className="rounded-full bg-teal-50 px-2.5 py-0.5 text-xs font-semibold text-teal-800 ring-1 ring-teal-200">
                  GloFAS v4 Ensemble Oracle
                </span>
              </div>
              <p className="text-xs text-slate-600">
                Shared-Capital Double-Barrier Drought &amp; Flood Corridor Reserve on GenLayer
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={network}
              onChange={(e) => setNetwork(e.target.value as NetworkKey)}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700"
            >
              <option value="studionet">StudioNet (Chain 61999)</option>
              <option value="testnetBradbury">Testnet Bradbury</option>
            </select>

            <a
              href={`https://explorer-studio.genlayer.com/address/${oracleAddr}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1.5 text-xs font-medium text-sky-900 hover:bg-sky-100"
            >
              Oracle {shortAddr(oracleAddr)} <ExternalLink className="h-3 w-3" />
            </a>
            <a
              href={`https://explorer-studio.genlayer.com/address/${vaultAddr}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-lg border border-teal-200 bg-teal-50 px-2.5 py-1.5 text-xs font-medium text-teal-900 hover:bg-teal-100"
            >
              Vault {shortAddr(vaultAddr)} <ExternalLink className="h-3 w-3" />
            </a>

            <button
              onClick={() => {
                refreshChain();
                refreshBalances();
              }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingChain ? "animate-spin" : ""}`} />
              Sync Chain
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-6 px-4 pt-6 sm:px-6">
        {/* Role Switcher + Faucet + Pull-Payment Withdraw */}
        <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">Active Role:</span>
              {roles.map((r) => {
                const active = r.id === activeSigner?.id;
                return (
                  <button
                    key={r.id}
                    onClick={() => setActiveRoleId(r.id)}
                    className={`rounded-xl px-3 py-1.5 text-xs font-semibold transition ${
                      active
                        ? "bg-teal-700 text-white shadow-sm"
                        : "border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    {r.label} · {shortAddr(r.address)} ({formatGen(balances[r.id] ?? 0n)})
                  </button>
                );
              })}
              <button
                onClick={handleConnectWallet}
                className="inline-flex items-center gap-1 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                <Wallet className="h-3.5 w-3.5" /> EVM Wallet
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {network === "studionet" && (
                <button
                  onClick={handleFund}
                  className="rounded-xl bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-700"
                >
                  +25 GEN Faucet
                </button>
              )}
              <button
                onClick={() => runWrite(vaultAddr, "withdraw", [], "Withdraw Pull-Payment")}
                disabled={BigInt(withdrawableWei || "0") === 0n}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-500"
              >
                <ArrowDownToLine className="h-3.5 w-3.5" />
                Withdraw ({formatGen(withdrawableWei)})
              </button>
            </div>
          </div>

          {/* Live Tx Lifecycle Bar */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
            <div className="flex items-center gap-2">
              {txState.stage === "pending" || txState.stage === "preparing" || txState.stage === "signing" ? (
                <Loader2 className="h-4 w-4 animate-spin text-sky-600" />
              ) : txState.stage === "error" ? (
                <ShieldAlert className="h-4 w-4 text-rose-600" />
              ) : (
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              )}
              <span className="font-semibold text-slate-800">{txState.action || "Status"}:</span>
              <span className={txState.stage === "error" ? "text-rose-700" : "text-slate-600"}>{txState.message}</span>
            </div>
            {txState.hash && (
              <a
                href={`https://explorer-studio.genlayer.com/tx/${txState.hash}`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 font-mono text-sky-700 underline"
              >
                {shortAddr(txState.hash)} <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
        </section>

        {/* Live GloFAS Telemetry + Double-Barrier Corridor Simulator */}
        <section className="grid gap-6 lg:grid-cols-12">
          {/* Left 7 cols: Live GloFAS v4 Basin Discharge Telemetry */}
          <div className="rounded-2xl border border-sky-200 bg-white p-5 shadow-sm lg:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="flex items-center gap-2 text-base font-bold text-slate-900">
                  <Droplets className="h-4 w-4 text-sky-600" /> Live Open-Meteo GloFAS v4 River Discharge
                </h2>
                <p className="text-xs text-slate-500">
                  Cross-checking deterministic discharge vs ensemble median (m³/s scaled to integer e2)
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {["rhine", "danube", "mississippi", "mekong"].map((id) => (
                  <button
                    key={id}
                    onClick={() => setSelectedBasin(id)}
                    className={`rounded-lg px-2.5 py-1 text-xs font-semibold capitalize ${
                      selectedBasin === id
                        ? "bg-sky-700 text-white"
                        : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                    }`}
                  >
                    {id}
                  </button>
                ))}
              </div>
            </div>

            {loadingHydro || !hydroData ? (
              <div className="flex h-48 items-center justify-center text-sm text-slate-500">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading live GloFAS hydrological telemetry...
              </div>
            ) : !hydroData.ok ? (
              <div className="mt-4 rounded-xl bg-rose-50 p-3 text-xs text-rose-700">{hydroData.error}</div>
            ) : (
              <div className="mt-4 space-y-4">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className="rounded-xl bg-amber-50 p-3 ring-1 ring-amber-200/80">
                    <div className="text-[11px] font-medium text-amber-800">Min Flow (Drought)</div>
                    <div className="mono-num mt-1 text-sm font-bold text-amber-950">{fmtFlow(hydroData.minDischargeE2)}</div>
                  </div>
                  <div className="rounded-xl bg-sky-50 p-3 ring-1 ring-sky-200/80">
                    <div className="text-[11px] font-medium text-sky-800">Peak Flow (Flood)</div>
                    <div className="mono-num mt-1 text-sm font-bold text-sky-950">{fmtFlow(hydroData.peakDischargeE2)}</div>
                  </div>
                  <div className="rounded-xl bg-teal-50 p-3 ring-1 ring-teal-200/80">
                    <div className="text-[11px] font-medium text-teal-800">Ensemble Spread</div>
                    <div className="mono-num mt-1 text-sm font-bold text-teal-950">
                      {(hydroData.maxObservedDivergenceBps / 100).toFixed(2)}%
                    </div>
                  </div>
                  <div className="rounded-xl bg-emerald-50 p-3 ring-1 ring-emerald-200/80">
                    <div className="text-[11px] font-medium text-emerald-800">Oracle Verdict</div>
                    <div className="mt-1 text-sm font-bold text-emerald-900">{hydroData.status}</div>
                  </div>
                </div>

                {/* Daily Discharge Table */}
                <div className="overflow-x-auto rounded-xl border border-slate-200">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-50 text-slate-600">
                      <tr>
                        <th className="px-3 py-2 font-semibold">UTC Date</th>
                        <th className="px-3 py-2 font-semibold">Deterministic</th>
                        <th className="px-3 py-2 font-semibold">Ensemble Median</th>
                        <th className="px-3 py-2 font-semibold">Midpoint</th>
                        <th className="px-3 py-2 font-semibold">Divergence</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 mono-num">
                      {hydroData.series.map((row) => (
                        <tr key={row.date} className="hover:bg-sky-50/40">
                          <td className="px-3 py-1.5 font-medium text-slate-800">{row.date}</td>
                          <td className="px-3 py-1.5 text-slate-700">{row.deterministicE2 !== null ? fmtFlow(row.deterministicE2) : "null"}</td>
                          <td className="px-3 py-1.5 text-slate-700">{row.medianE2 !== null ? fmtFlow(row.medianE2) : "null"}</td>
                          <td className="px-3 py-1.5 font-semibold text-teal-800">{row.midpointE2 !== null ? fmtFlow(row.midpointE2) : "null"}</td>
                          <td className="px-3 py-1.5 text-slate-600">
                            {row.divergenceBps !== null ? `${(row.divergenceBps / 100).toFixed(2)}%` : "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>

          {/* Right 5 cols: Shared-Capital Double-Barrier Payoff Simulator */}
          <div className="rounded-2xl border border-teal-200 bg-white p-5 shadow-sm lg:col-span-5">
            <h2 className="flex items-center gap-2 text-base font-bold text-slate-900">
              <Layers className="h-4 w-4 text-teal-600" /> Double-Barrier Payoff Simulator
            </h2>
            <p className="text-xs text-slate-500">
              1 GEN shared reserve backs opposite Drought Floor &amp; Flood Cap barriers simultaneously.
            </p>

            <div className="mt-4 space-y-3 text-xs">
              <div>
                <div className="flex justify-between font-medium text-slate-700">
                  <span>Simulated Window Min Flow (Drought Trigger &lt; {simDroughtFloor} m³/s)</span>
                  <span className="mono-num font-bold text-amber-700">{simMinFlow} m³/s</span>
                </div>
                <input
                  type="range"
                  min={Math.max(0, Math.round(simDroughtExhaust * 0.5))}
                  max={Math.round(simFloodCap * 0.9)}
                  value={simMinFlow}
                  onChange={(e) => setSimMinFlow(Number(e.target.value))}
                  className="mt-1 w-full accent-amber-600"
                />
              </div>

              <div>
                <div className="flex justify-between font-medium text-slate-700">
                  <span>Simulated Window Peak Flow (Flood Trigger &gt; {simFloodCap} m³/s)</span>
                  <span className="mono-num font-bold text-sky-700">{simPeakFlow} m³/s</span>
                </div>
                <input
                  type="range"
                  min={Math.round(simDroughtFloor)}
                  max={Math.round(simFloodExhaust * 1.15)}
                  value={simPeakFlow}
                  onChange={(e) => setSimPeakFlow(Number(e.target.value))}
                  className="mt-1 w-full accent-sky-600"
                />
              </div>

              <div className="grid grid-cols-3 gap-2 pt-1">
                <label className="block">
                  <span className="text-[11px] text-slate-500">Reserve (GEN)</span>
                  <input
                    type="number"
                    step="0.1"
                    value={simReserveGen}
                    onChange={(e) => setSimReserveGen(Math.max(0.1, Number(e.target.value)))}
                    className="mt-0.5 w-full rounded-lg border border-slate-300 px-2 py-1 text-xs"
                  />
                </label>
                <label className="block">
                  <span className="text-[11px] text-slate-500">Drought Prem</span>
                  <input
                    type="number"
                    step="0.02"
                    value={simDPremGen}
                    onChange={(e) => setSimDPremGen(Math.max(0.01, Number(e.target.value)))}
                    className="mt-0.5 w-full rounded-lg border border-slate-300 px-2 py-1 text-xs"
                  />
                </label>
                <label className="block">
                  <span className="text-[11px] text-slate-500">Flood Prem</span>
                  <input
                    type="number"
                    step="0.02"
                    value={simFPremGen}
                    onChange={(e) => setSimFPremGen(Math.max(0.01, Number(e.target.value)))}
                    className="mt-0.5 w-full rounded-lg border border-slate-300 px-2 py-1 text-xs"
                  />
                </label>
              </div>

              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-600">Simulated Regime</span>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                      simResult.regime === "NORMAL"
                        ? "bg-emerald-100 text-emerald-800"
                        : simResult.regime === "DROUGHT_STRESS"
                        ? "bg-amber-100 text-amber-800"
                        : simResult.regime === "FLOOD_SURGE"
                        ? "bg-sky-100 text-sky-800"
                        : "bg-rose-100 text-rose-800"
                    }`}
                  >
                    {simResult.regime}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-2 pt-1 mono-num">
                  <div className="rounded-lg bg-white p-2 ring-1 ring-slate-200">
                    <div className="text-[10px] text-amber-700">Co-op Payout</div>
                    <div className="font-bold text-slate-900">{simResult.dPay.toFixed(4)} GEN</div>
                    <div className="text-[10px] text-slate-500">{(simResult.dBps / 100).toFixed(1)}% breach</div>
                  </div>
                  <div className="rounded-lg bg-white p-2 ring-1 ring-slate-200">
                    <div className="text-[10px] text-sky-700">Port Payout</div>
                    <div className="font-bold text-slate-900">{simResult.fPay.toFixed(4)} GEN</div>
                    <div className="text-[10px] text-slate-500">{(simResult.fBps / 100).toFixed(1)}% breach</div>
                  </div>
                  <div className="rounded-lg bg-white p-2 ring-1 ring-slate-200">
                    <div className="text-[10px] text-teal-700">Underwriter</div>
                    <div className="font-bold text-slate-900">{simResult.uwPay.toFixed(4)} GEN</div>
                    <div className="text-[10px] text-emerald-700">
                      {simResult.uwRoiPct >= 0 ? "+" : ""}
                      {simResult.uwRoiPct.toFixed(1)}% net
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* On-Chain Write Controls */}
        <section className="grid gap-6 lg:grid-cols-2">
          {/* Register Basin Window */}
          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-bold text-slate-900">1. Register GloFAS Basin Window</h2>
              <div className="flex gap-1.5">
                <button
                  onClick={applyPastPreset}
                  className="rounded-lg bg-sky-50 px-2 py-1 text-[11px] font-semibold text-sky-800 hover:bg-sky-100"
                >
                  Past Rhine (Sealable)
                </button>
                <button
                  onClick={applyFuturePreset}
                  className="rounded-lg bg-teal-50 px-2 py-1 text-[11px] font-semibold text-teal-800 hover:bg-teal-100"
                >
                  Future 2099 (Bindable)
                </button>
              </div>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-3 text-xs">
              <label className="col-span-2">
                <span className="text-slate-600">Basin Label</span>
                <input
                  value={winLabel}
                  onChange={(e) => setWinLabel(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5"
                />
              </label>
              <label>
                <span className="text-slate-600">Lat (e2, e.g. 5094 = 50.94°)</span>
                <input
                  value={winLatE2}
                  onChange={(e) => setWinLatE2(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5"
                />
              </label>
              <label>
                <span className="text-slate-600">Lon (e2, e.g. 696 = 6.96°)</span>
                <input
                  value={winLonE2}
                  onChange={(e) => setWinLonE2(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5"
                />
              </label>
              <label>
                <span className="text-slate-600">Start Date (UTC)</span>
                <input
                  value={winStart}
                  onChange={(e) => setWinStart(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5"
                />
              </label>
              <label>
                <span className="text-slate-600">End Date (UTC)</span>
                <input
                  value={winEnd}
                  onChange={(e) => setWinEnd(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5"
                />
              </label>
              <label className="col-span-2">
                <span className="text-slate-600">Max Ensemble Divergence (bps, 500..5000)</span>
                <input
                  value={winMaxDivBps}
                  onChange={(e) => setWinMaxDivBps(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5"
                />
              </label>
            </div>
            <button
              onClick={() =>
                runWrite(
                  oracleAddr,
                  "register_basin_window",
                  [winLabel, Number(winLatE2), Number(winLonE2), winStart, winEnd, Number(winMaxDivBps)],
                  "Register Basin Window"
                )
              }
              className="mt-4 w-full rounded-xl bg-sky-700 py-2 text-xs font-semibold text-white hover:bg-sky-800"
            >
              Register Window on HydroDischargeOracle
            </button>
          </div>

          {/* Open Shared-Capital Corridor */}
          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="text-base font-bold text-slate-900">2. Open Shared-Capital Corridor Reserve</h2>
            <p className="text-xs text-slate-500">
              Requires a future PENDING window (chain time &lt; start_epoch). Locks shared GEN reserve.
            </p>
            <div className="mt-3 grid grid-cols-2 gap-3 text-xs">
              <label>
                <span className="text-slate-600">Window ID</span>
                <input
                  value={corWinId}
                  onChange={(e) => setCorWinId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5"
                />
              </label>
              <label>
                <span className="text-slate-600">Shared Reserve (GEN)</span>
                <input
                  value={corReserveGen}
                  onChange={(e) => setCorReserveGen(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5"
                />
              </label>
              <label>
                <span className="text-slate-600">Drought Exhaust / Floor (e2)</span>
                <div className="mt-1 flex gap-1.5">
                  <input value={corDExh} onChange={(e) => setCorDExh(e.target.value)} className="w-1/2 rounded-lg border border-slate-300 px-2 py-1.5" />
                  <input value={corDFlr} onChange={(e) => setCorDFlr(e.target.value)} className="w-1/2 rounded-lg border border-slate-300 px-2 py-1.5" />
                </div>
              </label>
              <label>
                <span className="text-slate-600">Flood Cap / Exhaust (e2)</span>
                <div className="mt-1 flex gap-1.5">
                  <input value={corFCap} onChange={(e) => setCorFCap(e.target.value)} className="w-1/2 rounded-lg border border-slate-300 px-2 py-1.5" />
                  <input value={corFExh} onChange={(e) => setCorFExh(e.target.value)} className="w-1/2 rounded-lg border border-slate-300 px-2 py-1.5" />
                </div>
              </label>
              <label>
                <span className="text-slate-600">Drought Premium (GEN)</span>
                <input
                  value={corDPrem}
                  onChange={(e) => setCorDPrem(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5"
                />
              </label>
              <label>
                <span className="text-slate-600">Flood Premium (GEN)</span>
                <input
                  value={corFPrem}
                  onChange={(e) => setCorFPrem(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5"
                />
              </label>
            </div>
            <button
              onClick={() => {
                try {
                  const resWei = parseGenToWei(corReserveGen);
                  const dPremWei = Number(parseGenToWei(corDPrem));
                  const fPremWei = Number(parseGenToWei(corFPrem));
                  runWrite(
                    vaultAddr,
                    "open_corridor",
                    [corWinId, Number(corDExh), Number(corDFlr), Number(corFCap), Number(corFExh), dPremWei, fPremWei],
                    `Open Corridor (${corReserveGen} GEN)`,
                    resWei
                  );
                } catch (e) {
                  setTxState({ stage: "error", action: "Open Corridor", message: formatError(e) });
                }
              }}
              className="mt-4 w-full rounded-xl bg-teal-700 py-2 text-xs font-semibold text-white hover:bg-teal-800"
            >
              Lock Shared Reserve &amp; Open Corridor
            </button>
          </div>
        </section>

        {/* Live On-Chain Accounting Invariant */}
        <section className="rounded-2xl border border-emerald-200 bg-white p-5 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-base font-bold text-slate-900">
              <ShieldCheck className="h-4 w-4 text-emerald-600" /> Live On-Chain Wei Conservation Invariant
            </h2>
            <span
              className={`rounded-full px-3 py-0.5 text-xs font-bold ${
                invariant?.invariant_balanced ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-600"
              }`}
            >
              {invariant ? (invariant.invariant_balanced ? "INVARIANT BALANCED (0 WEI DRIFT)" : "UNBALANCED") : "Loading..."}
            </span>
          </div>
          {invariant && (
            <div className="mt-3 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4 mono-num">
              <div className="rounded-xl bg-slate-50 p-3">
                <div className="text-slate-500">Total Deposited</div>
                <div className="mt-1 font-bold text-slate-900">{formatGen(invariant.total_deposited_wei)}</div>
              </div>
              <div className="rounded-xl bg-slate-50 p-3">
                <div className="text-slate-500">Active Locked</div>
                <div className="mt-1 font-bold text-teal-800">{formatGen(invariant.total_active_locked_wei)}</div>
              </div>
              <div className="rounded-xl bg-slate-50 p-3">
                <div className="text-slate-500">Pending Withdrawable</div>
                <div className="mt-1 font-bold text-sky-800">{formatGen(invariant.total_withdrawable_wei)}</div>
              </div>
              <div className="rounded-xl bg-slate-50 p-3">
                <div className="text-slate-500">Total Withdrawn</div>
                <div className="mt-1 font-bold text-emerald-800">{formatGen(invariant.total_withdrawn_wei)}</div>
              </div>
            </div>
          )}
        </section>

        {/* Live On-Chain Corridors & Oracle Windows */}
        <section className="grid gap-6 lg:grid-cols-2">
          {/* Oracle Windows */}
          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="flex items-center gap-2 text-base font-bold text-slate-900">
              <Activity className="h-4 w-4 text-sky-600" /> On-Chain GloFAS Oracle Windows ({windows.length})
            </h2>
            <div className="mt-3 space-y-3">
              {windows.map((w) => (
                <div key={w.window_id} className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold text-slate-900">
                      {w.window_id} · {w.basin_label}
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
                        w.status === "VERIFIED"
                          ? "bg-emerald-100 text-emerald-800"
                          : w.status === "PENDING"
                          ? "bg-amber-100 text-amber-800"
                          : "bg-rose-100 text-rose-800"
                      }`}
                    >
                      {w.status}
                    </span>
                  </div>
                  <div className="mt-1.5 text-slate-600 mono-num">
                    {w.start_date} → {w.end_date} · Verified {w.days_verified}/{w.expected_days} days · Spread{" "}
                    {(w.max_observed_divergence_bps / 100).toFixed(2)}%
                  </div>
                  {w.status === "VERIFIED" && (
                    <div className="mt-2 grid grid-cols-3 gap-2 mono-num">
                      <div className="rounded-lg bg-white p-2 ring-1 ring-slate-200">
                        <span className="text-[10px] text-amber-700">Min</span>
                        <div className="font-bold">{fmtFlow(w.min_discharge_e2)}</div>
                      </div>
                      <div className="rounded-lg bg-white p-2 ring-1 ring-slate-200">
                        <span className="text-[10px] text-sky-700">Peak</span>
                        <div className="font-bold">{fmtFlow(w.peak_discharge_e2)}</div>
                      </div>
                      <div className="rounded-lg bg-white p-2 ring-1 ring-slate-200">
                        <span className="text-[10px] text-teal-700">Avg</span>
                        <div className="font-bold">{fmtFlow(w.avg_discharge_e2)}</div>
                      </div>
                    </div>
                  )}
                  {w.status === "PENDING" && (
                    <button
                      onClick={() => runWrite(oracleAddr, "seal_basin_window", [w.window_id], `Seal ${w.window_id}`)}
                      className="mt-2.5 rounded-lg bg-sky-700 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-sky-800"
                    >
                      Seal via Live GloFAS Consensus
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* Vault Corridors */}
          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="flex items-center gap-2 text-base font-bold text-slate-900">
              <Layers className="h-4 w-4 text-teal-600" /> On-Chain Double-Barrier Corridors ({corridors.length})
            </h2>
            <div className="mt-3 space-y-3">
              {corridors.map((c) => (
                <div key={c.corridor_id} className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold text-slate-900">
                      {c.corridor_id} · {c.basin_label} ({c.window_id})
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
                        c.status === "OPEN"
                          ? "bg-teal-100 text-teal-800"
                          : c.status === "SETTLED"
                          ? "bg-emerald-100 text-emerald-800"
                          : "bg-slate-200 text-slate-700"
                      }`}
                    >
                      {c.status}
                    </span>
                  </div>
                  <div className="mt-1.5 space-y-1 text-slate-600 mono-num">
                    <div>
                      Shared Reserve: <strong className="text-slate-900">{formatGen(c.reserve_wei)}</strong> · UW:{" "}
                      {shortAddr(c.underwriter)}
                    </div>
                    <div>
                      Drought Barrier: &lt; {fmtFlow(c.drought_floor_e2)} (Prem {formatGen(c.drought_premium_wei)}) →{" "}
                      <span className="font-semibold text-amber-800">{shortAddr(c.drought_beneficiary)}</span>
                    </div>
                    <div>
                      Flood Barrier: &gt; {fmtFlow(c.flood_cap_e2)} (Prem {formatGen(c.flood_premium_wei)}) →{" "}
                      <span className="font-semibold text-sky-800">{shortAddr(c.flood_beneficiary)}</span>
                    </div>
                  </div>
                  {c.status === "OPEN" && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      {!c.drought_beneficiary && (
                        <button
                          onClick={() =>
                            runWrite(
                              vaultAddr,
                              "bind_drought_side",
                              [c.corridor_id],
                              `Bind Drought ${c.corridor_id}`,
                              BigInt(c.drought_premium_wei)
                            )
                          }
                          className="rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-700"
                        >
                          Bind Drought ({formatGen(c.drought_premium_wei)})
                        </button>
                      )}
                      {!c.flood_beneficiary && (
                        <button
                          onClick={() =>
                            runWrite(
                              vaultAddr,
                              "bind_flood_side",
                              [c.corridor_id],
                              `Bind Flood ${c.corridor_id}`,
                              BigInt(c.flood_premium_wei)
                            )
                          }
                          className="rounded-lg bg-sky-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-sky-700"
                        >
                          Bind Flood ({formatGen(c.flood_premium_wei)})
                        </button>
                      )}
                      {!c.drought_beneficiary && !c.flood_beneficiary && (
                        <button
                          onClick={() =>
                            runWrite(vaultAddr, "cancel_unbound_corridor", [c.corridor_id], `Cancel ${c.corridor_id}`)
                          }
                          className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
                        >
                          Cancel Unbound
                        </button>
                      )}
                      <button
                        onClick={() => runWrite(vaultAddr, "settle_corridor", [c.corridor_id], `Settle ${c.corridor_id}`)}
                        className="rounded-lg bg-emerald-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-800"
                      >
                        Settle Corridor
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Custom Contract Override Footer */}
        <footer className="rounded-2xl border border-slate-200 bg-white/80 p-4 text-xs text-slate-600">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-slate-800">Custom Deployment Override:</span>
              <input
                value={oracleAddr}
                onChange={(e) => setOracleAddr(e.target.value)}
                placeholder="Oracle 0x..."
                className="w-64 rounded-lg border border-slate-300 px-2 py-1 font-mono text-[11px]"
              />
              <input
                value={vaultAddr}
                onChange={(e) => setVaultAddr(e.target.value)}
                placeholder="Vault 0x..."
                className="w-64 rounded-lg border border-slate-300 px-2 py-1 font-mono text-[11px]"
              />
            </div>
            <a
              href="https://github.com/wallechj/riverbasinvault-genlayer"
              target="_blank"
              rel="noreferrer"
              className="font-semibold text-teal-700 hover:underline"
            >
              GitHub Repository →
            </a>
          </div>
        </footer>
      </main>
    </div>
  );
}
