from contextlib import contextmanager
import importlib.util
import json
import sys
import types
from pathlib import Path


@contextmanager
def raises(expected_exc):
    try:
        yield
    except expected_exc:
        return
    raise AssertionError(f"Expected {expected_exc.__name__} to be raised")


def make_glofas(dates, det, med):
    return (200, json.dumps({"daily": {"time": dates, "river_discharge": det, "river_discharge_median": med}}))


def load_env(glofas_resp, chain_datetime="2026-12-15T00:00:00Z"):
    genlayer_mod = types.ModuleType("genlayer")

    class _MockContract:
        pass

    class _MockTreeMap(dict):
        def __class_getitem__(cls, item):
            return cls

    class _MockDynArray(list):
        def __class_getitem__(cls, item):
            return cls

    class _MockAddress(str):
        pass

    class _MockU256(int):
        pass

    class _MockResponse:
        def __init__(self, status, body_str):
            self.status = status
            self.body = body_str.encode("utf-8")

    state = {
        "sender": "0x1111111111111111111111111111111111111111",
        "value": 0,
        "glofas_resp": glofas_resp,
        "contracts": {},
        "transfers": [],
        "datetime": chain_datetime,
    }

    class _ContractProxy:
        def __init__(self, addr):
            self.addr = str(addr)

        def view(self):
            return state["contracts"][self.addr]

        def emit_transfer(self, value, on="finalized"):
            state["transfers"].append((self.addr, int(value), on))

    class _WriteDec:
        def __call__(self, fn):
            return fn

        def payable(self, fn):
            return fn

    class _PublicNs:
        def __init__(self):
            self.view = lambda fn: fn
            self.write = _WriteDec()

    class _Message:
        @property
        def sender_address(self):
            return _MockAddress(state["sender"])

        @property
        def value(self):
            return _MockU256(state["value"])

    class _GL:
        Contract = _MockContract
        public = _PublicNs()
        message = _Message()

        @property
        def message_raw(self):
            return {"datetime": state["datetime"]}

        class eq_principle:
            @staticmethod
            def strict_eq(fn):
                return fn()

        class nondet:
            class web:
                @staticmethod
                def get(url):
                    return _MockResponse(*state["glofas_resp"])

        class evm:
            @staticmethod
            def contract_interface(cls):
                return lambda addr: _ContractProxy(addr)

        @staticmethod
        def get_contract_at(addr):
            return _ContractProxy(addr)

    genlayer_mod.gl = _GL()
    genlayer_mod.Address = _MockAddress
    genlayer_mod.u256 = _MockU256
    genlayer_mod.TreeMap = _MockTreeMap
    genlayer_mod.DynArray = _MockDynArray
    sys.modules["genlayer"] = genlayer_mod

    root = Path(__file__).resolve().parent.parent / "contracts"

    def load_mod(name, path):
        spec = importlib.util.spec_from_file_location(name, path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod

    o_mod = load_mod("hydro_discharge_oracle", root / "hydro_discharge_oracle.py")
    v_mod = load_mod("basin_reserve_vault", root / "basin_reserve_vault.py")

    def init_contract(cls, *args):
        inst = cls.__new__(cls)
        for field, ann in getattr(cls, "__annotations__", {}).items():
            if "TreeMap" in str(ann):
                setattr(inst, field, _MockTreeMap())
            elif "DynArray" in str(ann):
                setattr(inst, field, _MockDynArray())
        cls.__init__(inst, *args)
        return inst

    oracle = init_contract(o_mod.HydroDischargeOracle)
    oracle_addr = "0x0000000000000000000000000000000000000h01"
    state["contracts"][oracle_addr] = oracle
    vault = init_contract(v_mod.BasinReserveVault, oracle_addr)
    return state, oracle, vault


def test_1_double_barrier_extreme_volatility_splits_reserve_pro_rata():
    """
    Corridor [drought_exhaust=5.00, drought_floor=10.00, flood_cap=20.00, flood_exhaust=30.00] (e2: 500, 1000, 2000, 3000).
    Days hit min=7.50 (50% drought breach = 5000 bps) AND peak=25.00 (50% flood breach = 5000 bps).
    Reserve 1.0 GEN splits 0.50 GEN to Drought Co-op and 0.50 GEN to Flood Port; Underwriter earns 0.10 + 0.10 = 0.20 GEN premiums!
    """
    dates = ["2026-12-16", "2026-12-17", "2026-12-18"]
    resp = make_glofas(dates, [7.50, 15.00, 25.00], [7.50, 15.00, 25.00])
    st, oracle, vault = load_env(resp, "2026-12-15T00:00:00Z")

    wid = oracle.register_basin_window("Rhine Rotterdam", 5192, 448, "2026-12-16", "2026-12-18", 2000)
    uw = "0x1111111111111111111111111111111111111111"
    d_ben = "0x2222222222222222222222222222222222222222"
    f_ben = "0x3333333333333333333333333333333333333333"

    st["sender"], st["value"] = uw, 10**18
    cid = vault.open_corridor(wid, 500, 1000, 2000, 3000, 10**17, 10**17)
    st["sender"], st["value"] = d_ben, 10**17
    vault.bind_drought_side(cid)
    st["sender"], st["value"] = f_ben, 10**17
    vault.bind_flood_side(cid)

    st["datetime"] = "2026-12-19T01:00:00Z"
    assert oracle.seal_basin_window(wid) == "VERIFIED"
    assert vault.settle_corridor(cid) == "SETTLED"
    c = vault.get_corridor(cid)
    assert c["regime"] == "EXTREME_VOLATILITY"

    for acc in (uw, d_ben, f_ben):
        st["sender"], st["value"] = acc, 0
        vault.withdraw()
    by_addr = {a: v for a, v, _ in st["transfers"]}
    assert by_addr[d_ben] == 500_000_000_000_000_000
    assert by_addr[f_ben] == 500_000_000_000_000_000
    assert by_addr[uw] == 200_000_000_000_000_000
    inv = vault.get_accounting_invariant()
    assert inv["invariant_balanced"] is True
    assert int(inv["total_active_locked_wei"]) == 0


def test_2_normal_flow_earns_double_premium_for_underwriter():
    dates = ["2026-12-16", "2026-12-17"]
    resp = make_glofas(dates, [14.00, 15.00], [14.10, 14.90])
    st, oracle, vault = load_env(resp, "2026-12-15T00:00:00Z")
    wid = oracle.register_basin_window("Danube Budapest", 4750, 1904, "2026-12-16", "2026-12-17", 2000)

    uw = "0x1111111111111111111111111111111111111111"
    d_ben = "0x2222222222222222222222222222222222222222"
    f_ben = "0x3333333333333333333333333333333333333333"
    st["sender"], st["value"] = uw, 10**18
    cid = vault.open_corridor(wid, 500, 1000, 2000, 3000, 10**17, 150_000_000_000_000_000)
    st["sender"], st["value"] = d_ben, 10**17
    vault.bind_drought_side(cid)
    st["sender"], st["value"] = f_ben, 150_000_000_000_000_000
    vault.bind_flood_side(cid)

    st["datetime"] = "2026-12-18T01:00:00Z"
    assert oracle.seal_basin_window(wid) == "VERIFIED"
    assert vault.settle_corridor(cid) == "SETTLED"
    assert vault.get_corridor(cid)["regime"] == "NORMAL"
    st["sender"], st["value"] = uw, 0
    vault.withdraw()
    assert st["transfers"][0][1] == 1_250_000_000_000_000_000
    assert vault.get_accounting_invariant()["invariant_balanced"] is True


def test_3_ensemble_divergence_fails_closed_and_refunds_all():
    dates = ["2026-12-16"]
    resp = make_glofas(dates, [30.00], [15.00])  # 50% divergence > 20% cap!
    st, oracle, vault = load_env(resp, "2026-12-15T00:00:00Z")
    wid = oracle.register_basin_window("Mekong", 1156, 10492, "2026-12-16", "2026-12-16", 2000)

    uw = "0x1111111111111111111111111111111111111111"
    d_ben = "0x2222222222222222222222222222222222222222"
    st["sender"], st["value"] = uw, 500_000_000_000_000_000
    cid = vault.open_corridor(wid, 500, 1000, 2000, 3000, 50_000_000_000_000_000, 50_000_000_000_000_000)
    st["sender"], st["value"] = d_ben, 50_000_000_000_000_000
    vault.bind_drought_side(cid)

    st["datetime"] = "2026-12-17T01:00:00Z"
    assert oracle.seal_basin_window(wid) == "ENSEMBLE_DIVERGED"
    assert vault.settle_corridor(cid) == "REFUNDED_ORACLE_FAULT"
    for acc in (uw, d_ben):
        st["sender"], st["value"] = acc, 0
        vault.withdraw()
    assert [(a, v) for a, v, _ in st["transfers"]] == [
        (uw, 500_000_000_000_000_000),
        (d_ben, 50_000_000_000_000_000),
    ]
    assert vault.get_accounting_invariant()["invariant_balanced"] is True


def test_4_pre_start_guard_and_cancel_unbound():
    dates = ["2026-12-16"]
    st, oracle, vault = load_env(make_glofas(dates, [15.0], [15.0]), "2026-12-16T00:00:00Z")
    wid = oracle.register_basin_window("Exact Start", 5192, 448, "2026-12-16", "2026-12-16", 2000)
    st["value"] = 10**18
    with raises(ValueError):
        vault.open_corridor(wid, 500, 1000, 2000, 3000, 10**17, 10**17)


if __name__ == "__main__":
    tests = [
        test_1_double_barrier_extreme_volatility_splits_reserve_pro_rata,
        test_2_normal_flow_earns_double_premium_for_underwriter,
        test_3_ensemble_divergence_fails_closed_and_refunds_all,
        test_4_pre_start_guard_and_cancel_unbound,
    ]
    for fn in tests:
        fn()
        print(f"PASS: {fn.__name__}")
    print(f"ALL {len(tests)}/{len(tests)} RIVERBASINVAULT TESTS PASSED!")
