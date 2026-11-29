"""Not a real test: dumps snapshots used by the card preview."""

import json
import os
from datetime import datetime, timedelta

from homeassistant.core import SupportsResponse
from homeassistant.util import dt as dt_util

from .test_engine import _advance, _setup

OUT = os.environ.get("NW_DUMP")


async def test_dump(hass, freezer):
    if not OUT:
        return
    tz = dt_util.get_time_zone(hass.config.time_zone)
    freezer.move_to(dt_util.as_utc(datetime(2026, 7, 14, 4, 58, tzinfo=tz)))
    now = dt_util.now()
    fc = [{"datetime": (now + timedelta(hours=h)).isoformat(), "temperature": 21 + h * 0.8, "precipitation_probability": 5 * h, "precipitation": 0.2}
          for h in range(0, 14)]

    async def handler(call):
        return {"weather.dom": {"forecast": fc}}

    hass.services.async_register("weather", "get_forecasts", handler, supports_response=SupportsResponse.ONLY)
    hass.states.async_set("weather.dom", "partlycloudy", {"temperature": 19.4, "supported_features": 3})
    entry, c = await _setup(hass)
    names = ["Trawnik przód", "Trawnik tył", "Trawnik bok", "Trawnik ogród", "Kropla warzywnik", "Kropla tuje"]
    kinds = ["lawn"] * 4 + ["drip"] * 2
    zs = []
    for i, (n, k) in enumerate(zip(names, kinds)):
        ent = f"input_boolean.z{i + 1}"
        hass.states.async_set(ent, "off", {"friendly_name": n})
        z = c.config["zones"][i] if i < len(c.config["zones"]) else {}
        zs.append(await c.save_zone({**z, "name": n, "entity": ent, "kind": k, "flow_lpm": 18 if k == "lawn" else 6,
                                     "cycle_soak": i == 0, "cycle_minutes": 10, "soak_minutes": 20}))
    await c.set_settings({"weather_entity": "weather.dom", "notify_targets": ["notify.mobile_app_iphone_maks"]})
    await c.save_program({"name": "Trawnik rano", "start_times": ["05:00"], "schedule": {"mode": "weekdays", "days": [0, 1, 2, 3, 4, 5, 6]},
                          "zones": [{"zone_id": z["id"], "minutes": 15} for z in zs[:4]], "months": [4, 5, 6, 7, 8, 9]})
    await c.save_program({"name": "Kropla co 2 dni", "start_times": ["20:00"], "schedule": {"mode": "interval", "every": 2},
                          "zones": [{"zone_id": z["id"], "minutes": 25} for z in zs[4:]]})
    # some history: yesterday's run
    for d in range(1, 8):
        for i, z in enumerate(zs):
            if i >= 4 and d % 2:
                continue
            t = now - timedelta(days=d, minutes=-i * 16)
            c._history({"type": "step", "zone": z["id"], "t": t.isoformat(), "end": (t + timedelta(minutes=14)).isoformat(), "sec": 840 + i * 30,
                        "l": round((840 + i * 30) / 60 * z["flow_lpm"], 1), "run": "Trawnik rano" if i < 4 else "Kropla co 2 dni", "src": "schedule", "status": "ok", "cycle": 1, "cycles": 1})
    c._history({"type": "skip", "t": (now - timedelta(days=3, hours=-15)).isoformat(), "run": "Kropla co 2 dni", "reason": "Prognoza 80% deszczu"})
    await c.refresh_weather()
    await _advance(hass, freezer, 2)
    json.dump(c.snapshot(), open(f"{OUT}/idle.json", "w"), ensure_ascii=False)
    await _advance(hass, freezer, 125)
    await _advance(hass, freezer, 60 * 7)
    snap = c.snapshot()
    json.dump(snap, open(f"{OUT}/running.json", "w"), ensure_ascii=False)
    json.dump({e: {"state": hass.states.get(e).state, "attributes": dict(hass.states.get(e).attributes)} for e in hass.states.async_entity_ids()},
              open(f"{OUT}/states.json", "w"), ensure_ascii=False, default=str)
