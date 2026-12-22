import { NextResponse } from "next/server";

export interface BasinPreset {
  id: string;
  label: string;
  river: string;
  latE2: number;
  lonE2: number;
  defaultDroughtExhaustE2: number;
  defaultDroughtFloorE2: number;
  defaultFloodCapE2: number;
  defaultFloodExhaustE2: number;
}

const BASINS: BasinPreset[] = [
  {
    id: "rhine",
    label: "Rhine Basin (Cologne)",
    river: "Rhine",
    latE2: 5094,
    lonE2: 696,
    defaultDroughtExhaustE2: 40000,
    defaultDroughtFloorE2: 90000,
    defaultFloodCapE2: 320000,
    defaultFloodExhaustE2: 600000,
  },
  {
    id: "danube",
    label: "Danube Basin (Vienna)",
    river: "Danube",
    latE2: 4821,
    lonE2: 1637,
    defaultDroughtExhaustE2: 50000,
    defaultDroughtFloorE2: 110000,
    defaultFloodCapE2: 350000,
    defaultFloodExhaustE2: 650000,
  },
  {
    id: "mississippi",
    label: "Mississippi Basin (St. Louis)",
    river: "Mississippi",
    latE2: 3863,
    lonE2: -9019,
    defaultDroughtExhaustE2: 100000,
    defaultDroughtFloorE2: 220000,
    defaultFloodCapE2: 900000,
    defaultFloodExhaustE2: 1500000,
  },
  {
    id: "mekong",
    label: "Mekong Basin (Phnom Penh)",
    river: "Mekong",
    latE2: 1156,
    lonE2: 10492,
    defaultDroughtExhaustE2: 80000,
    defaultDroughtFloorE2: 180000,
    defaultFloodCapE2: 1400000,
    defaultFloodExhaustE2: 2400000,
  },
];

function formatE2(val: number): string {
  const sign = val < 0 ? "-" : "";
  const a = Math.abs(Math.trunc(val));
  return `${sign}${Math.floor(a / 100)}.${String(a % 100).padStart(2, "0")}`;
}

function parseNonNegE2(val: unknown): number | null {
  if (val === null || val === undefined || typeof val === "boolean") return null;
  const s = String(val).trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const whole = Number.parseInt(m[1], 10);
  const frac = m[2] ?? "";
  let fracE2 = 0;
  if (frac.length <= 2) {
    fracE2 = Number.parseInt(frac.padEnd(2, "0"), 10);
  } else {
    fracE2 = Number.parseInt(frac.slice(0, 2), 10) + (Number.parseInt(frac[2], 10) >= 5 ? 1 : 0);
  }
  return whole * 100 + fracE2;
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const basinId = (searchParams.get("basin") || "rhine").toLowerCase();
  const preset = BASINS.find((b) => b.id === basinId) ?? BASINS[0];
  const latE2 = Number(searchParams.get("latE2") ?? preset.latE2);
  const lonE2 = Number(searchParams.get("lonE2") ?? preset.lonE2);
  const maxDivBps = Number(searchParams.get("maxDivBps") ?? 2500);

  const today = new Date();
  const defaultEnd = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 2));
  const defaultStart = new Date(defaultEnd.getTime() - 6 * 86400_000);
  const startDate = searchParams.get("start") || defaultStart.toISOString().slice(0, 10);
  const endDate = searchParams.get("end") || defaultEnd.toISOString().slice(0, 10);

  const url =
    `https://flood-api.open-meteo.com/v1/flood?latitude=${formatE2(latE2)}&longitude=${formatE2(lonE2)}` +
    `&daily=river_discharge,river_discharge_median&start_date=${startDate}&end_date=${endDate}`;

  try {
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) {
      return NextResponse.json({ ok: false, error: `GloFAS HTTP ${res.status}` }, { status: 502 });
    }
    const payload = (await res.json()) as {
      daily?: { time?: string[]; river_discharge?: Array<number | null>; river_discharge_median?: Array<number | null> };
      error?: boolean;
      reason?: string;
    };
    if (payload.error || !payload.daily?.time) {
      return NextResponse.json({ ok: false, error: payload.reason || "Invalid GloFAS payload" }, { status: 502 });
    }

    const times = payload.daily.time;
    const det = payload.daily.river_discharge ?? [];
    const med = payload.daily.river_discharge_median ?? [];

    const series: Array<{
      date: string;
      deterministicE2: number | null;
      medianE2: number | null;
      midpointE2: number | null;
      divergenceBps: number | null;
    }> = [];

    const mids: number[] = [];
    let maxObsBps = 0;
    let nullDays = 0;

    for (let i = 0; i < times.length; i++) {
      const pd = parseNonNegE2(det[i]);
      const pm = parseNonNegE2(med[i]);
      if (pd === null || pm === null) {
        nullDays += 1;
        series.push({ date: times[i], deterministicE2: pd, medianE2: pm, midpointE2: null, divergenceBps: null });
        continue;
      }
      const denom = Math.max(pd, pm, 100);
      const divBps = Math.floor((Math.abs(pd - pm) * 10000) / denom);
      if (divBps > maxObsBps) maxObsBps = divBps;
      const mid = Math.floor((pd + pm) / 2);
      mids.push(mid);
      series.push({ date: times[i], deterministicE2: pd, medianE2: pm, midpointE2: mid, divergenceBps: divBps });
    }

    let status = "VERIFIED";
    if (nullDays > 0) status = "PENDING";
    else if (maxObsBps > maxDivBps) status = "ENSEMBLE_DIVERGED";

    return NextResponse.json({
      ok: true,
      basin: preset,
      basins: BASINS,
      startDate,
      endDate,
      status,
      daysVerified: mids.length,
      minDischargeE2: mids.length ? Math.min(...mids) : 0,
      peakDischargeE2: mids.length ? Math.max(...mids) : 0,
      avgDischargeE2: mids.length ? Math.floor(mids.reduce((a, b) => a + b, 0) / mids.length) : 0,
      maxObservedDivergenceBps: maxObsBps,
      series,
      sourceUrl: url,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Failed to fetch GloFAS telemetry" },
      { status: 500 }
    );
  }
}
