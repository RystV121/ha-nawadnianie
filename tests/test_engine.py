"""Behaviour tests in a real Home Assistant instance."""

from __future__ import annotations

import asyncio
from datetime import date, datetime, timedelta

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry, async_fire_time_changed

from homeassistant.core import HomeAssistant
from homeassistant.setup import async_setup_component
from homeassistant.util import dt as dt_util

from custom_components.nawadnianie.const import DOMAIN, STATE_STORE
from custom_components.nawadnianie.engine import Controller
from custom_components.nawadnianie.model import build_steps, normalize_program, normalize_zone, occurrences, runs_on

Controller.TICK = 0.02
Controller.CONFIRM_POLL = 0.01
Controller.CONFIRM_TIMEOUT = 0.3

VALVES = ["input_boolean.z1", "input_boolean.z2", "input_boolean.z3"]


@pytest.fixture(autouse=True)
def auto_enable(enable_custom_integrations):
    yield


async def _setup(hass: HomeAssistant, extra: dict | None = None) -> tuple[MockConfigEntry, Controller]:
    await async_setup_component(hass, "input_boolean", {"input_boolean": {"z1": {"name": "Trawnik przód"}, "z2": {"name": "Trawnik tył"}, "z3": {"name": "Kropla"}, "rain": {}}})
    entry = MockConfigEntry(domain=DOMAIN, title="Nawadnianie", data={"name": "Nawadnianie", "valves": VALVES, **(extra or {})})
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry, entry.runtime_data


async def _advance(hass: HomeAssistant, freezer, seconds: float, step: float = 1.0) -> None:
    """Move the frozen clock forward in small steps, letting the loop run in between."""
    for _ in range(max(1, int(round(seconds / step)))):
        freezer.tick(timedelta(seconds=step))
        async_fire_time_changed(hass)
        for _ in range(6):
            await asyncio.sleep(0)
        await hass.async_block_till_done()


def on(hass, ent):
    return hass.states.get(ent).state == "on"


# ------------------------------------------------------------------ pure logic


def test_cycle_soak_interleaves():
    a = normalize_zone({"id": "a", "name": "A", "entity": "x", "cycle_soak": True, "cycle_minutes": 10, "soak_minutes": 20})
    b = normalize_zone({"id": "b", "name": "B", "entity": "y"})
    steps = build_steps([(a, 25 * 60), (b, 5 * 60)])
    assert [(s["zone_id"], s["cycle"]) for s in steps] == [("a", 1), ("b", 1), ("a", 2), ("a", 3)]
    assert sum(s["seconds"] for s in steps if s["zone_id"] == "a") == 25 * 60


def test_schedules():
    p = normalize_program({"start_times": ["05:00", "bad", "20:30"], "schedule": {"mode": "interval", "every": 2, "anchor": "2026-06-01"},
                           "zones": [{"zone_id": "a", "minutes": 10}]}, {"a"})
    assert p["start_times"] == ["05:00", "20:30"]
    assert runs_on(p, date(2026, 6, 3)) and not runs_on(p, date(2026, 6, 4))
    tz = dt_util.get_time_zone("Europe/Warsaw")
    occ = occurrences(p, datetime(2026, 6, 3, 6, 0, tzinfo=tz), limit=2)
    assert [o.strftime("%d %H:%M") for o in occ] == ["03 20:30", "05 05:00"]
    w = normalize_program({"schedule": {"mode": "weekdays", "days": [0, 2]}, "zones": [{"zone_id": "a", "minutes": 5}], "months": [5, 6]}, {"a"})
    assert runs_on(w, date(2026, 6, 1)) and not runs_on(w, date(2026, 6, 2)) and not runs_on(w, date(2026, 9, 7))


# ------------------------------------------------------------------ integration


async def test_setup_creates_zones_and_entities(hass: HomeAssistant):
    entry, c = await _setup(hass)
    assert [z["name"] for z in c.config["zones"]] == ["Trawnik przód", "Trawnik tył", "Kropla"]
    assert hass.states.get("sensor.nawadnianie_status").state == "idle"
    assert hass.states.get("switch.nawadnianie_harmonogram_automatyczny") or hass.states.get("switch.nawadnianie_automatic_schedule")
    zone_switches = [s.entity_id for s in hass.states.async_all("switch") if s.attributes.get("zone_id")]
    assert len(zone_switches) == 3
    p = await c.save_program({"name": "Trawnik", "zones": [{"zone_id": c.config["zones"][0]["id"], "minutes": 10}]})
    await hass.async_block_till_done()
    assert any(s.attributes.get("program_id") == p["id"] for s in hass.states.async_all("switch"))
    await c.delete_zone(c.config["zones"][2]["id"])
    await hass.async_block_till_done()
    assert len([s for s in hass.states.async_all("switch") if s.attributes.get("zone_id")]) == 2


async def test_sequential_run(hass: HomeAssistant, freezer):
    entry, c = await _setup(hass)
    c.config["settings"]["zone_delay_seconds"] = 2
    z1, z2 = c.config["zones"][0], c.config["zones"][1]
    assert c.run_zones([(z1["id"], 1), (z2["id"], 1)])
    await _advance(hass, freezer, 1)
    assert on(hass, z1["entity"]) and not on(hass, z2["entity"])
    assert hass.states.get("sensor.nawadnianie_status").state == "watering"
    await _advance(hass, freezer, 62)
    assert not on(hass, z1["entity"])
    await _advance(hass, freezer, 5)
    assert on(hass, z2["entity"]) and not on(hass, z1["entity"])
    await _advance(hass, freezer, 65)
    assert not on(hass, z2["entity"])
    assert c.state["active"] is None
    steps = [h for h in c.state["history"] if h["type"] == "step"]
    assert [h["zone"] for h in steps] == [z1["id"], z2["id"]]
    assert all(55 <= h["sec"] <= 70 for h in steps)


async def test_pause_resume_skip_stop(hass: HomeAssistant, freezer):
    entry, c = await _setup(hass)
    z1, z2 = c.config["zones"][0], c.config["zones"][1]
    c.run_zones([(z1["id"], 2), (z2["id"], 2)])
    await _advance(hass, freezer, 1)
    await _advance(hass, freezer, 30)
    c.pause()
    await _advance(hass, freezer, 5)
    assert not on(hass, z1["entity"])
    assert hass.states.get("sensor.nawadnianie_status").state == "paused"
    rem = c.state["active"]["paused_remaining"]
    assert 80 <= rem <= 92
    await _advance(hass, freezer, 300)  # paused time does not count
    c.resume()
    await _advance(hass, freezer, 5)
    assert on(hass, z1["entity"])
    c.skip_step()
    await _advance(hass, freezer, 10)
    assert on(hass, z2["entity"]) and not on(hass, z1["entity"])
    c.stop()
    await _advance(hass, freezer, 5)
    assert not on(hass, z2["entity"])
    assert c.state["active"] is None and not c.state["queue"]


async def test_restart_resumes_remaining(hass: HomeAssistant, freezer):
    entry, c = await _setup(hass)
    z1 = c.config["zones"][0]
    c.run_zones([(z1["id"], 3)])
    await _advance(hass, freezer, 1)
    await _advance(hass, freezer, 60)
    assert on(hass, z1["entity"])
    # HA restart: the entry unloads (valve must close), comes back 2 minutes later
    assert await hass.config_entries.async_unload(entry.entry_id)
    await hass.async_block_till_done()
    assert not on(hass, z1["entity"])
    freezer.tick(timedelta(seconds=30))
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    await _advance(hass, freezer, 5)
    c2 = entry.runtime_data
    assert c2.state["active"] is not None
    assert on(hass, z1["entity"])
    left = c2.remaining_seconds()
    assert 80 <= left <= 100, left
    await _advance(hass, freezer, 110)
    assert not on(hass, z1["entity"]) and c2.state["active"] is None


async def test_crash_too_long_not_resumed_and_valve_closed(hass: HomeAssistant, hass_storage, freezer):
    await async_setup_component(hass, "input_boolean", {"input_boolean": {"z1": {}, "z2": {}, "z3": {}}})
    entry = MockConfigEntry(domain=DOMAIN, title="Nawadnianie", data={"valves": VALVES})
    entry.add_to_hass(hass)
    now = dt_util.utcnow()
    hass_storage[f"nawadnianie.{entry.entry_id}"] = {"version": 1, "key": "x", "data": {"zones": [{"id": "a", "name": "A", "entity": "input_boolean.z1"}], "programs": [], "settings": {}}}
    hass_storage[STATE_STORE.format(entry.entry_id)] = {"version": 1, "key": "y", "data": {
        "active": {"id": "r", "name": "Nocny", "source": "schedule", "steps": [{"zone_id": "a", "seconds": 1800, "cycle": 1, "cycles": 1, "soak": 0}],
                   "step_index": 0, "phase": "watering", "phase_until": (now + timedelta(minutes=10)).isoformat(), "zone_last_end": {}, "total": 1800},
        "heartbeat": (now - timedelta(hours=3)).isoformat(), "queue": []}}
    # the valve came back "on" (ESP kept it open while HA was dead)
    await hass.services.async_call("input_boolean", "turn_on", {"entity_id": "input_boolean.z1"}, blocking=True)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    await _advance(hass, freezer, 1)
    await hass.async_block_till_done()
    c = entry.runtime_data
    assert c.state["active"] is None
    assert not on(hass, "input_boolean.z1")
    assert any(h.get("status") == "interrupted" for h in c.state["history"])


async def test_watchdog_closes_external_valve(hass: HomeAssistant, freezer):
    entry, c = await _setup(hass)
    z = c.config["zones"][2]
    await c.save_zone({**z, "max_minutes": 5})
    c._started = dt_util.utcnow() - timedelta(hours=1)  # past the startup grace period
    await hass.services.async_call("input_boolean", "turn_on", {"entity_id": z["entity"]}, blocking=True)
    await _advance(hass, freezer, 4 * 60)
    assert on(hass, z["entity"])
    await _advance(hass, freezer, 2 * 60)
    assert not on(hass, z["entity"])
    assert c.state["history"][-1]["status"] == "limit"


async def test_schedule_runs_and_rain_sensor_skips(hass: HomeAssistant, freezer):
    freezer.move_to(dt_util.as_utc(datetime(2026, 6, 10, 4, 58, tzinfo=dt_util.get_time_zone(hass.config.time_zone))))
    entry, c = await _setup(hass)
    z1 = c.config["zones"][0]
    p = await c.save_program({"name": "Rano", "start_times": ["05:00"], "zones": [{"zone_id": z1["id"], "minutes": 1}], "weather_adjust": False})
    await _advance(hass, freezer, 125)
    assert any(h.get("zone") == z1["id"] for h in c.state["history"]) or c.state["active"]
    # next day it rains: the rain sensor stops the program
    await c.set_settings({"rain_sensor": "input_boolean.rain"})
    await hass.services.async_call("input_boolean", "turn_on", {"entity_id": "input_boolean.rain"}, blocking=True)
    freezer.move_to(dt_util.as_utc(datetime(2026, 6, 11, 4, 59, 30, tzinfo=dt_util.get_time_zone(hass.config.time_zone))))
    await _advance(hass, freezer, 60)
    skips = [h for h in c.state["history"] if h["type"] == "skip"]
    assert skips and "pada" in skips[-1]["reason"].lower()
    assert not on(hass, z1["entity"])


async def test_ask_mode_answer_skip(hass: HomeAssistant, freezer):
    freezer.move_to(dt_util.as_utc(datetime(2026, 6, 10, 3, 58, tzinfo=dt_util.get_time_zone(hass.config.time_zone))))
    entry, c = await _setup(hass)
    await hass.services.async_call("input_boolean", "turn_on", {"entity_id": "input_boolean.rain"}, blocking=True)
    await c.set_settings({"rain_sensor": "input_boolean.rain", "weather_mode": "ask", "ask_lead_minutes": 60})
    z1 = c.config["zones"][0]
    await c.save_program({"name": "Rano", "start_times": ["05:00"], "zones": [{"zone_id": z1["id"], "minutes": 1}]})
    await _advance(hass, freezer, 125)
    assert len(c.state["pending"]) == 1
    tok = c.state["pending"][0]["token"]
    # answer from the phone notification
    hass.bus.async_fire("mobile_app_notification_action", {"action": f"NAWADNIANIE_SKIP_{tok}"})
    await hass.async_block_till_done()
    assert not c.state["pending"] and c.state["skip_slots"]
    await _advance(hass, freezer, 3600)
    assert not any(h.get("type") == "step" for h in c.state["history"])
    assert any(h.get("type") == "skip" for h in c.state["history"])


async def test_websocket(hass: HomeAssistant, hass_ws_client):
    entry, c = await _setup(hass)
    ws = await hass_ws_client(hass)
    await ws.send_json({"id": 1, "type": "nawadnianie/subscribe"})
    msg = await ws.receive_json()
    assert msg["success"]
    snap = (await ws.receive_json())["event"]
    assert snap["status"] == "idle" and len(snap["config"]["zones"]) == 3
    await ws.send_json({"id": 2, "type": "nawadnianie/save", "kind": "program", "data": {"name": "Kropla co 2 dni", "start_times": ["20:00"],
                        "schedule": {"mode": "interval", "every": 2}, "zones": [{"zone_id": snap["config"]["zones"][2]["id"], "minutes": 15}]}})
    while True:
        m = await ws.receive_json()
        if m.get("id") == 2:
            assert m["success"] and m["result"]["schedule"]["every"] == 2
            break
    await ws.send_json({"id": 3, "type": "nawadnianie/command", "command": "rain_delay", "hours": 48})
    while True:
        m = await ws.receive_json()
        if m.get("id") == 3:
            assert m["success"]
            break
    assert c.rain_delay_until is not None


async def test_forecast_skip_and_adjust(hass: HomeAssistant, freezer):
    from homeassistant.core import SupportsResponse

    from custom_components.nawadnianie.weather import evaluate

    now = dt_util.now()
    fc = [{"datetime": (now + timedelta(hours=h)).isoformat(), "temperature": 20 + h, "precipitation_probability": 10 * h, "precipitation": 0.5}
          for h in range(0, 10)]

    async def handler(call):
        return {"weather.dom": {"forecast": fc}}

    hass.services.async_register("weather", "get_forecasts", handler, supports_response=SupportsResponse.ONLY)
    hass.states.async_set("weather.dom", "rainy", {"temperature": 19, "supported_features": 3})
    entry, c = await _setup(hass)
    await c.set_settings({"weather_entity": "weather.dom", "forecast_hours": 6, "rain_probability": 70, "rain_amount_mm": 10})
    ev = await evaluate(hass, c.settings)
    assert ev["rain_probability"] == 60 and ev["temp_max"] == 26
    assert ev["reasons"] == []
    assert ev["factor"] == 100 + (26 - 22) * 4
    await c.set_settings({"forecast_hours": 9})
    ev = await evaluate(hass, c.settings)
    assert ev["rain_probability"] == 90 and ev["reasons"][0]["code"] == "probability"


async def test_cycle_soak_run(hass: HomeAssistant, freezer):
    entry, c = await _setup(hass)
    c.config["settings"]["zone_delay_seconds"] = 0
    a, b = c.config["zones"][0], c.config["zones"][1]
    await c.save_zone({**a, "cycle_soak": True, "cycle_minutes": 2, "soak_minutes": 5})
    c.run_zones([(a["id"], 4), (b["id"], 1)])
    await _advance(hass, freezer, 1)
    assert on(hass, a["entity"])
    await _advance(hass, freezer, 121)  # first cycle of A done -> B runs while A soaks
    assert on(hass, b["entity"]) and not on(hass, a["entity"])
    await _advance(hass, freezer, 62)
    assert not on(hass, b["entity"]) and not on(hass, a["entity"])
    assert hass.states.get("sensor.nawadnianie_status").state == "soaking"
    await _advance(hass, freezer, 5 * 60 - 60)
    assert on(hass, a["entity"])
    await _advance(hass, freezer, 125)
    assert c.state["active"] is None
    secs = sum(h["sec"] for h in c.state["history"] if h.get("zone") == a["id"])
    assert 235 <= secs <= 250


async def test_week_plan_and_skip_slot(hass: HomeAssistant, freezer):
    freezer.move_to(dt_util.as_utc(datetime(2026, 6, 10, 12, 0, tzinfo=dt_util.get_time_zone(hass.config.time_zone))))
    entry, c = await _setup(hass)
    z = c.config["zones"][0]
    p = await c.save_program({"name": "Co 2 dni", "start_times": ["05:00", "20:00"], "schedule": {"mode": "interval", "every": 2, "anchor": "2026-06-10"},
                              "zones": [{"zone_id": z["id"], "minutes": 5}]})
    week = c.week_plan()
    # 10.06 20:00, 12.06 05:00+20:00, 14.06, 16.06 -> 7 starts within 7 days
    assert [w["at"][5:16] for w in week][:3] == ["06-10T20:00", "06-12T05:00", "06-12T20:00"]
    assert len(week) == 7
    assert c.toggle_skip_slot(p["id"], week[1]["at"]) is True
    assert c.week_plan()[1]["skipped"] and not c.week_plan()[0]["skipped"]
    # the skipped start really does not run
    freezer.move_to(dt_util.as_utc(datetime(2026, 6, 12, 4, 59, 30, tzinfo=dt_util.get_time_zone(hass.config.time_zone))))
    await _advance(hass, freezer, 60)
    assert c.state["active"] is None and any(h["type"] == "skip" for h in c.state["history"])
    assert c.toggle_skip_slot(p["id"], week[1]["at"]) is False
