# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

from genlayer import *
from datetime import date, datetime, timedelta, timezone
import hashlib
import json
import re
import typing

GLOFAS_FLOOD_API = "https://flood-api.open-meteo.com/v1/flood"
MAX_WINDOW_DAYS = 14


def canonical_json(data: typing.Any) -> str:
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def parse_chain_datetime_epoch(raw_dt: str) -> int:
    s = str(raw_dt or "").strip()
    if not s:
        raise ValueError("Missing trusted chain timestamp in gl.message_raw['datetime']")
    if s.endswith("Z") or s.endswith("z"):
        s = s[:-1] + "+00:00"
    dt = datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return int(dt.timestamp())


def parse_ymd(d_str: str) -> date:
    s = str(d_str or "").strip()
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", s):
        raise ValueError(f"Date must be YYYY-MM-DD: {d_str}")
    return date.fromisoformat(s)


def format_e2(val_e2: int) -> str:
    sign = "-" if val_e2 < 0 else ""
    a = abs(int(val_e2))
    return f"{sign}{a // 100}.{a % 100:02d}"


def parse_nonneg_e2(val: typing.Any) -> typing.Optional[int]:
    if val is None or isinstance(val, bool):
        return None
    s = str(val).strip()
    m = re.match(r"^(\d+)(?:\.(\d+))?$", s)
    if not m:
        return None
    whole = int(m.group(1))
    frac = m.group(2) or ""
    if len(frac) <= 2:
        frac_e2 = int(frac.ljust(2, "0"))
    else:
        frac_e2 = int(frac[:2])
        if int(frac[2]) >= 5:
            frac_e2 += 1
    return whole * 100 + frac_e2


def expected_dates(sd: date, ed: date) -> list:
    out = []
    cur = sd
    while cur <= ed:
        out.append(cur.isoformat())
        cur += timedelta(days=1)
    return out


def evaluate_glofas_discharge(raw_json: str, exp_dates: list, max_div_bps: int) -> dict:
    """
    Strictly evaluate Open-Meteo GloFAS v4 river discharge (deterministic vs ensemble median).
      - Exact daily calendar alignment across exp_dates
      - Any None day with 0 malformed entries -> PENDING (retryable)
      - Malformed JSON / wrong dates / negative or non-numeric -> ORACLE_UNAVAILABLE
      - Relative deterministic-vs-median spread > max_div_bps -> ENSEMBLE_DIVERGED
      - 100% aligned -> VERIFIED with exact integer e2 (0.01 m^3/s) min/peak/avg discharge
    """
    try:
        payload = json.loads(raw_json)
    except Exception:
        return {"status": "ORACLE_UNAVAILABLE", "reason": "glofas_malformed_json"}
    if not isinstance(payload, dict) or payload.get("error"):
        return {"status": "ORACLE_UNAVAILABLE", "reason": "glofas_api_error"}
    daily = payload.get("daily")
    if not isinstance(daily, dict):
        return {"status": "ORACLE_UNAVAILABLE", "reason": "glofas_missing_daily"}

    times = daily.get("time")
    det = daily.get("river_discharge")
    med = daily.get("river_discharge_median")
    if not (isinstance(times, list) and isinstance(det, list) and isinstance(med, list)):
        return {"status": "ORACLE_UNAVAILABLE", "reason": "glofas_missing_arrays"}
    if times != exp_dates or len(det) != len(exp_dates) or len(med) != len(exp_dates):
        return {"status": "ORACLE_UNAVAILABLE", "reason": "glofas_date_mismatch"}

    null_days = 0
    mids = []
    max_obs_bps = 0

    for i in range(len(exp_dates)):
        vd, vm = det[i], med[i]
        if vd is None or vm is None:
            null_days += 1
            continue
        pd = parse_nonneg_e2(vd)
        pm = parse_nonneg_e2(vm)
        if pd is None or pm is None:
            return {"status": "ORACLE_UNAVAILABLE", "reason": f"malformed_flow_at_{exp_dates[i]}"}

        denom = max(pd, pm, 100)  # floor denominator at 1.00 m^3/s to avoid zero-division noise
        div_bps = (abs(pd - pm) * 10000) // denom
        if div_bps > max_obs_bps:
            max_obs_bps = div_bps
        if div_bps > max_div_bps:
            return {
                "status": "ENSEMBLE_DIVERGED",
                "reason": f"ensemble_spread_{div_bps}_gt_{max_div_bps}_on_{exp_dates[i]}",
                "max_observed_divergence_bps": div_bps,
                "days_verified": i,
            }
        mids.append((pd + pm) // 2)

    if null_days > 0:
        return {
            "status": "PENDING",
            "reason": f"glofas_lag:{null_days}_days_null",
            "days_verified": len(exp_dates) - null_days,
        }

    return {
        "status": "VERIFIED",
        "reason": "glofas_ensemble_consensus_verified",
        "min_discharge_e2": min(mids),
        "peak_discharge_e2": max(mids),
        "avg_discharge_e2": sum(mids) // len(mids),
        "max_observed_divergence_bps": max_obs_bps,
        "days_verified": len(mids),
    }


class HydroDischargeOracle(gl.Contract):
    """
    GloFAS v4 Global River Discharge Ensemble Oracle on GenLayer.

    Verifies daily hydrological discharge (m^3/s scaled to integer e2) across major river basins
    by cross-checking deterministic river_discharge against ensemble river_discharge_median under
    gl.eq_principle.strict_eq with publication-lag retries and ensemble coherence circuit breakers.
    """

    owner: Address
    window_counter: u256
    windows: TreeMap[str, str]
    window_ids: DynArray[str]

    def __init__(self):
        self.owner = gl.message.sender_address
        self.window_counter = u256(0)

    @gl.public.write
    def register_basin_window(
        self,
        basin_label: str,
        lat_e2: int,
        lon_e2: int,
        start_date: str,
        end_date: str,
        max_ensemble_divergence_bps: int,
    ) -> str:
        clean_label = str(basin_label or "").strip()
        if not (1 <= len(clean_label) <= 80):
            raise ValueError("basin_label must be 1..80 characters")
        if not (-9000 <= lat_e2 <= 9000) or not (-18000 <= lon_e2 <= 18000):
            raise ValueError("Coordinates out of range")
        if not (500 <= max_ensemble_divergence_bps <= 5000):
            raise ValueError("max_ensemble_divergence_bps must be in 500..5000 (5%..50%)")

        sd = parse_ymd(start_date)
        ed = parse_ymd(end_date)
        if ed < sd:
            raise ValueError("end_date must be >= start_date")
        days = (ed - sd).days + 1
        if days > MAX_WINDOW_DAYS:
            raise ValueError(f"Window cannot exceed {MAX_WINDOW_DAYS} days")

        start_ep = int(datetime(sd.year, sd.month, sd.day, 0, 0, 0, tzinfo=timezone.utc).timestamp())
        end_next = ed + timedelta(days=1)
        end_ep = int(datetime(end_next.year, end_next.month, end_next.day, 0, 0, 0, tzinfo=timezone.utc).timestamp())

        self.window_counter = u256(int(self.window_counter) + 1)
        wid = f"HYD-{int(self.window_counter):04d}"
        rec = {
            "window_id": wid,
            "basin_label": clean_label,
            "lat_e2": int(lat_e2),
            "lon_e2": int(lon_e2),
            "start_date": sd.isoformat(),
            "end_date": ed.isoformat(),
            "start_epoch": start_ep,
            "end_epoch": end_ep,
            "expected_days": days,
            "days_verified": 0,
            "max_ensemble_divergence_bps": int(max_ensemble_divergence_bps),
            "min_discharge_e2": 0,
            "peak_discharge_e2": 0,
            "avg_discharge_e2": 0,
            "max_observed_divergence_bps": 0,
            "status": "PENDING",
            "reason": "",
            "sealed_at_epoch": 0,
            "evidence_hash": "",
        }
        self.windows[wid] = canonical_json(rec)
        self.window_ids.append(wid)
        return wid

    @gl.public.write
    def seal_basin_window(self, window_id: str) -> str:
        raw = self.windows.get(window_id)
        if not raw:
            raise ValueError(f"HydroDischargeOracle window not found: {window_id}")
        rec = json.loads(raw)
        if rec["status"] != "PENDING":
            raise ValueError(f"Basin window already finalized with status {rec['status']}")

        chain_now = parse_chain_datetime_epoch(gl.message_raw.get("datetime", ""))
        if chain_now <= int(rec["end_epoch"]):
            raise ValueError(f"Basin window has not ended yet (chain_now={chain_now} <= {rec['end_epoch']})")

        lat_s = format_e2(int(rec["lat_e2"]))
        lon_s = format_e2(int(rec["lon_e2"]))
        sd = parse_ymd(rec["start_date"])
        ed = parse_ymd(rec["end_date"])
        exp = expected_dates(sd, ed)
        max_div = int(rec["max_ensemble_divergence_bps"])

        url = (
            f"{GLOFAS_FLOOD_API}?latitude={lat_s}&longitude={lon_s}"
            f"&daily=river_discharge,river_discharge_median"
            f"&start_date={rec['start_date']}&end_date={rec['end_date']}"
        )

        def fetch_and_eval() -> str:
            resp = gl.nondet.web.get(url)
            if resp.status != 200:
                return canonical_json({"status": "ORACLE_UNAVAILABLE", "reason": f"glofas_http_{resp.status}"})
            return canonical_json(evaluate_glofas_discharge(resp.body.decode("utf-8", errors="replace"), exp, max_div))

        res = json.loads(gl.eq_principle.strict_eq(fetch_and_eval))
        rec["status"] = str(res["status"])
        rec["reason"] = str(res.get("reason", ""))
        rec["days_verified"] = int(res.get("days_verified", 0))
        rec["max_observed_divergence_bps"] = int(res.get("max_observed_divergence_bps", 0))

        if rec["status"] == "VERIFIED":
            rec["min_discharge_e2"] = int(res["min_discharge_e2"])
            rec["peak_discharge_e2"] = int(res["peak_discharge_e2"])
            rec["avg_discharge_e2"] = int(res["avg_discharge_e2"])

        if rec["status"] != "PENDING":
            rec["sealed_at_epoch"] = chain_now
            rec["evidence_hash"] = sha256_hex(
                canonical_json(
                    {
                        "window_id": window_id,
                        "status": rec["status"],
                        "min_discharge_e2": rec["min_discharge_e2"],
                        "peak_discharge_e2": rec["peak_discharge_e2"],
                        "avg_discharge_e2": rec["avg_discharge_e2"],
                    }
                )
            )

        self.windows[window_id] = canonical_json(rec)
        return rec["status"]

    @gl.public.view
    def get_window_json(self, window_id: str) -> str:
        return self.windows.get(window_id, "")

    @gl.public.view
    def get_window(self, window_id: str) -> dict:
        raw = self.windows.get(window_id)
        if not raw:
            raise ValueError(f"HydroDischargeOracle window not found: {window_id}")
        return json.loads(raw)

    @gl.public.view
    def list_windows(self) -> list:
        return [json.loads(self.windows[wid]) for wid in self.window_ids]
