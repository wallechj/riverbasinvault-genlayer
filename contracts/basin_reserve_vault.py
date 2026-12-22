# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

from genlayer import *
from datetime import datetime, timezone
import json
import typing


@gl.evm.contract_interface
class _Wallet:
    class View:
        pass

    class Write:
        pass


def canonical_json(data: typing.Any) -> str:
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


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


def compute_double_barrier_payouts(
    min_discharge_e2: int,
    peak_discharge_e2: int,
    drought_exhaust_e2: int,
    drought_floor_e2: int,
    flood_cap_e2: int,
    flood_exhaust_e2: int,
    drought_bound: bool,
    flood_bound: bool,
    reserve_wei: int,
) -> dict:
    """
    Pure integer shared-capital Double-Barrier (Drought Floor + Flood Ceiling) Corridor Reserve:
      - Drought breach bps (0..10000): linear as min_discharge drops from drought_floor down to drought_exhaust.
      - Flood breach bps (0..10000): linear as peak_discharge rises from flood_cap up to flood_exhaust.
      - If combined breach <= 10000 bps -> each bound side receives reserve * bps // 10000.
      - If combined breach > 10000 bps (extreme volatility!) -> reserve splits pro-rata with 0 wei dust.
    """
    d_bps = 0
    if drought_bound and min_discharge_e2 < drought_floor_e2:
        if min_discharge_e2 <= drought_exhaust_e2:
            d_bps = 10000
        else:
            d_bps = ((drought_floor_e2 - min_discharge_e2) * 10000) // (drought_floor_e2 - drought_exhaust_e2)

    f_bps = 0
    if flood_bound and peak_discharge_e2 > flood_cap_e2:
        if peak_discharge_e2 >= flood_exhaust_e2:
            f_bps = 10000
        else:
            f_bps = ((peak_discharge_e2 - flood_cap_e2) * 10000) // (flood_exhaust_e2 - flood_cap_e2)

    tot_bps = d_bps + f_bps
    if tot_bps == 0:
        d_pay, f_pay, regime = 0, 0, "NORMAL"
    elif tot_bps <= 10000:
        d_pay = (reserve_wei * d_bps) // 10000
        f_pay = (reserve_wei * f_bps) // 10000
        if d_bps > 0 and f_bps > 0:
            regime = "EXTREME_VOLATILITY"
        elif d_bps > 0:
            regime = "DROUGHT_STRESS"
        else:
            regime = "FLOOD_SURGE"
    else:
        d_pay = (reserve_wei * d_bps) // tot_bps
        f_pay = reserve_wei - d_pay
        regime = "EXTREME_VOLATILITY"

    underwriter_rem = reserve_wei - d_pay - f_pay
    return {
        "regime": regime,
        "drought_breach_bps": d_bps,
        "flood_breach_bps": f_bps,
        "drought_payout_wei": d_pay,
        "flood_payout_wei": f_pay,
        "underwriter_reserve_return_wei": underwriter_rem,
    }


class BasinReserveVault(gl.Contract):
    """
    Shared-Capital Double-Barrier (Drought + Flood) Hydrological Corridor Reserve on GenLayer.

    - Underwriters post a single shared native GEN reserve covering opposite hydrological extremes:
      an irrigation co-op binds the lower Drought barrier (min discharge < floor) and a river port
      operator binds the upper Flood barrier (peak discharge > cap), BOTH strictly before window start
      via trusted chain time (gl.message_raw['datetime'] < window.start_epoch).
    - If river flow stays within [drought_floor, flood_cap], the underwriter earns DOUBLE premiums
      on one unit of collateral. Breaches pay linear indemnity (or pro-rata split on dual breach).
    - ORACLE_UNAVAILABLE / ENSEMBLE_DIVERGED triggers 100% no-fault refund to every party.
    - Pull-payment withdrawals via _Wallet.emit_transfer with exact wei conservation invariant.
    """

    owner: Address
    oracle: Address
    corridor_counter: u256
    corridors: TreeMap[str, str]
    corridor_ids: DynArray[str]
    withdrawable: TreeMap[Address, u256]
    total_deposited_wei: u256
    total_withdrawn_wei: u256
    total_withdrawable_wei: u256
    total_active_locked_wei: u256

    def __init__(self, oracle_address: str):
        self.owner = gl.message.sender_address
        self.oracle = Address(oracle_address)
        self.corridor_counter = u256(0)
        self.total_deposited_wei = u256(0)
        self.total_withdrawn_wei = u256(0)
        self.total_withdrawable_wei = u256(0)
        self.total_active_locked_wei = u256(0)

    def _read_window(self, window_id: str) -> dict:
        raw = gl.get_contract_at(self.oracle).view().get_window_json(window_id)
        if not raw:
            raise ValueError(f"HydroDischargeOracle window not found: {window_id}")
        return json.loads(raw)

    def _credit(self, recipient: Address, amount_wei: int) -> None:
        if amount_wei <= 0:
            return
        cur = int(self.withdrawable.get(recipient, u256(0)))
        self.withdrawable[recipient] = u256(cur + amount_wei)
        self.total_withdrawable_wei = u256(int(self.total_withdrawable_wei) + amount_wei)

    @gl.public.write.payable
    def open_corridor(
        self,
        window_id: str,
        drought_exhaust_e2: int,
        drought_floor_e2: int,
        flood_cap_e2: int,
        flood_exhaust_e2: int,
        drought_premium_wei: int,
        flood_premium_wei: int,
    ) -> str:
        reserve_wei = int(gl.message.value)
        if reserve_wei <= 0:
            raise ValueError("Must attach positive native GEN shared reserve")
        if not (0 <= drought_exhaust_e2 < drought_floor_e2 < flood_cap_e2 < flood_exhaust_e2):
            raise ValueError("Require 0 <= drought_exhaust < drought_floor < flood_cap < flood_exhaust")
        if drought_premium_wei <= 0 or flood_premium_wei <= 0:
            raise ValueError("Both barrier premiums must be positive")

        win = self._read_window(window_id)
        if win["status"] != "PENDING":
            raise ValueError(f"Basin window must be PENDING (status={win['status']})")
        chain_now = parse_chain_datetime_epoch(gl.message_raw.get("datetime", ""))
        if chain_now >= int(win["start_epoch"]):
            raise ValueError("Cannot open corridor once basin window has started")

        self.corridor_counter = u256(int(self.corridor_counter) + 1)
        cid = f"RBV-{int(self.corridor_counter):04d}"
        rec = {
            "corridor_id": cid,
            "window_id": window_id,
            "basin_label": win["basin_label"],
            "start_epoch": int(win["start_epoch"]),
            "underwriter": str(gl.message.sender_address),
            "reserve_wei": str(reserve_wei),
            "drought_exhaust_e2": int(drought_exhaust_e2),
            "drought_floor_e2": int(drought_floor_e2),
            "flood_cap_e2": int(flood_cap_e2),
            "flood_exhaust_e2": int(flood_exhaust_e2),
            "drought_premium_wei": str(drought_premium_wei),
            "flood_premium_wei": str(flood_premium_wei),
            "drought_beneficiary": "",
            "flood_beneficiary": "",
            "regime": "",
            "drought_payout_wei": "0",
            "flood_payout_wei": "0",
            "underwriter_payout_wei": "0",
            "status": "OPEN",
        }
        self.corridors[cid] = canonical_json(rec)
        self.corridor_ids.append(cid)
        self.total_deposited_wei = u256(int(self.total_deposited_wei) + reserve_wei)
        self.total_active_locked_wei = u256(int(self.total_active_locked_wei) + reserve_wei)
        return cid

    @gl.public.write.payable
    def bind_drought_side(self, corridor_id: str) -> str:
        raw = self.corridors.get(corridor_id)
        if not raw:
            raise ValueError(f"Corridor not found: {corridor_id}")
        c = json.loads(raw)
        if c["status"] != "OPEN":
            raise ValueError(f"Corridor is not OPEN (status={c['status']})")
        if c["drought_beneficiary"]:
            raise ValueError("Drought barrier already bound")
        sender = str(gl.message.sender_address)
        if sender == c["underwriter"]:
            raise ValueError("Underwriter cannot bind own drought barrier")
        chain_now = parse_chain_datetime_epoch(gl.message_raw.get("datetime", ""))
        if chain_now >= int(c["start_epoch"]):
            raise ValueError("Binding closed: basin window has started")
        prem = int(c["drought_premium_wei"])
        if int(gl.message.value) != prem:
            raise ValueError(f"Must attach exact drought premium ({prem} wei)")

        c["drought_beneficiary"] = sender
        self.corridors[corridor_id] = canonical_json(c)
        self.total_deposited_wei = u256(int(self.total_deposited_wei) + prem)
        self.total_active_locked_wei = u256(int(self.total_active_locked_wei) + prem)
        return f"DROUGHT_BOUND:{sender}"

    @gl.public.write.payable
    def bind_flood_side(self, corridor_id: str) -> str:
        raw = self.corridors.get(corridor_id)
        if not raw:
            raise ValueError(f"Corridor not found: {corridor_id}")
        c = json.loads(raw)
        if c["status"] != "OPEN":
            raise ValueError(f"Corridor is not OPEN (status={c['status']})")
        if c["flood_beneficiary"]:
            raise ValueError("Flood barrier already bound")
        sender = str(gl.message.sender_address)
        if sender == c["underwriter"]:
            raise ValueError("Underwriter cannot bind own flood barrier")
        chain_now = parse_chain_datetime_epoch(gl.message_raw.get("datetime", ""))
        if chain_now >= int(c["start_epoch"]):
            raise ValueError("Binding closed: basin window has started")
        prem = int(c["flood_premium_wei"])
        if int(gl.message.value) != prem:
            raise ValueError(f"Must attach exact flood premium ({prem} wei)")

        c["flood_beneficiary"] = sender
        self.corridors[corridor_id] = canonical_json(c)
        self.total_deposited_wei = u256(int(self.total_deposited_wei) + prem)
        self.total_active_locked_wei = u256(int(self.total_active_locked_wei) + prem)
        return f"FLOOD_BOUND:{sender}"

    @gl.public.write
    def cancel_unbound_corridor(self, corridor_id: str) -> str:
        raw = self.corridors.get(corridor_id)
        if not raw:
            raise ValueError(f"Corridor not found: {corridor_id}")
        c = json.loads(raw)
        if c["status"] != "OPEN":
            raise ValueError(f"Corridor is not OPEN (status={c['status']})")
        if str(gl.message.sender_address) != c["underwriter"]:
            raise ValueError("Only underwriter can cancel an unbound corridor")
        if c["drought_beneficiary"] or c["flood_beneficiary"]:
            raise ValueError("Cannot cancel corridor once a beneficiary has bound a barrier")

        res = int(c["reserve_wei"])
        c["status"] = "CANCELLED"
        self.corridors[corridor_id] = canonical_json(c)
        self.total_active_locked_wei = u256(int(self.total_active_locked_wei) - res)
        self._credit(Address(c["underwriter"]), res)
        return "CANCELLED"

    @gl.public.write
    def settle_corridor(self, corridor_id: str) -> str:
        raw = self.corridors.get(corridor_id)
        if not raw:
            raise ValueError(f"Corridor not found: {corridor_id}")
        c = json.loads(raw)
        if c["status"] != "OPEN":
            raise ValueError(f"Corridor already settled (status={c['status']})")

        win = self._read_window(c["window_id"])
        w_status = win["status"]
        if w_status == "PENDING":
            raise ValueError("HydroDischargeOracle window is still PENDING")

        res = int(c["reserve_wei"])
        d_bound = bool(c["drought_beneficiary"])
        f_bound = bool(c["flood_beneficiary"])
        d_prem = int(c["drought_premium_wei"]) if d_bound else 0
        f_prem = int(c["flood_premium_wei"]) if f_bound else 0
        total_locked = res + d_prem + f_prem

        if w_status in ("ORACLE_UNAVAILABLE", "ENSEMBLE_DIVERGED"):
            c["status"] = "REFUNDED_ORACLE_FAULT"
            c["regime"] = w_status
            c["underwriter_payout_wei"] = str(res)
            c["drought_payout_wei"] = str(d_prem)
            c["flood_payout_wei"] = str(f_prem)
            self.corridors[corridor_id] = canonical_json(c)
            self.total_active_locked_wei = u256(int(self.total_active_locked_wei) - total_locked)
            self._credit(Address(c["underwriter"]), res)
            if d_bound:
                self._credit(Address(c["drought_beneficiary"]), d_prem)
            if f_bound:
                self._credit(Address(c["flood_beneficiary"]), f_prem)
            return "REFUNDED_ORACLE_FAULT"

        if w_status != "VERIFIED":
            raise ValueError(f"Unexpected HydroDischargeOracle status: {w_status}")

        if not d_bound and not f_bound:
            c["status"] = "SETTLED_UNBOUND"
            c["regime"] = "UNBOUND"
            c["underwriter_payout_wei"] = str(res)
            self.corridors[corridor_id] = canonical_json(c)
            self.total_active_locked_wei = u256(int(self.total_active_locked_wei) - res)
            self._credit(Address(c["underwriter"]), res)
            return "SETTLED_UNBOUND"

        alloc = compute_double_barrier_payouts(
            min_discharge_e2=int(win["min_discharge_e2"]),
            peak_discharge_e2=int(win["peak_discharge_e2"]),
            drought_exhaust_e2=int(c["drought_exhaust_e2"]),
            drought_floor_e2=int(c["drought_floor_e2"]),
            flood_cap_e2=int(c["flood_cap_e2"]),
            flood_exhaust_e2=int(c["flood_exhaust_e2"]),
            drought_bound=d_bound,
            flood_bound=f_bound,
            reserve_wei=res,
        )
        d_pay = int(alloc["drought_payout_wei"])
        f_pay = int(alloc["flood_payout_wei"])
        u_pay = int(alloc["underwriter_reserve_return_wei"]) + d_prem + f_prem

        c["regime"] = str(alloc["regime"])
        c["drought_payout_wei"] = str(d_pay)
        c["flood_payout_wei"] = str(f_pay)
        c["underwriter_payout_wei"] = str(u_pay)
        c["status"] = "SETTLED"
        self.corridors[corridor_id] = canonical_json(c)

        self.total_active_locked_wei = u256(int(self.total_active_locked_wei) - total_locked)
        if d_pay > 0:
            self._credit(Address(c["drought_beneficiary"]), d_pay)
        if f_pay > 0:
            self._credit(Address(c["flood_beneficiary"]), f_pay)
        if u_pay > 0:
            self._credit(Address(c["underwriter"]), u_pay)
        return "SETTLED"

    @gl.public.write
    def withdraw(self) -> str:
        caller = gl.message.sender_address
        amount = int(self.withdrawable.get(caller, u256(0)))
        if amount <= 0:
            raise ValueError("Nothing withdrawable for caller")
        self.withdrawable[caller] = u256(0)
        self.total_withdrawable_wei = u256(int(self.total_withdrawable_wei) - amount)
        self.total_withdrawn_wei = u256(int(self.total_withdrawn_wei) + amount)
        _Wallet(caller).emit_transfer(value=u256(amount), on="finalized")
        return f"WITHDRAWN:{amount}"

    @gl.public.view
    def get_corridor(self, corridor_id: str) -> dict:
        raw = self.corridors.get(corridor_id)
        if not raw:
            raise ValueError(f"Corridor not found: {corridor_id}")
        return json.loads(raw)

    @gl.public.view
    def list_corridors(self) -> list:
        return [json.loads(self.corridors[cid]) for cid in self.corridor_ids]

    @gl.public.view
    def get_withdrawable_wei(self, account: str) -> str:
        return str(int(self.withdrawable.get(Address(account), u256(0))))

    @gl.public.view
    def get_accounting_invariant(self) -> dict:
        dep = int(self.total_deposited_wei)
        wdr = int(self.total_withdrawn_wei)
        wbl = int(self.total_withdrawable_wei)
        lck = int(self.total_active_locked_wei)
        return {
            "total_deposited_wei": str(dep),
            "total_withdrawn_wei": str(wdr),
            "total_withdrawable_wei": str(wbl),
            "total_active_locked_wei": str(lck),
            "invariant_balanced": dep == (wdr + wbl + lck),
        }
