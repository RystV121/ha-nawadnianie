"""Weather evaluation: forecast, rain sensor, optional station sensors."""

from __future__ import annotations

from datetime import datetime, timedelta
import logging
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.util import dt as dt_util

from .model import adjust_factor

_LOGGER = logging.getLogger(__name__)

WET_STATES = {"on", "wet", "rain", "raining", "true", "detected"}


def _float(hass: HomeAssistant, entity_id: str) -> float | None:
    if not entity_id:
        return None
    st = hass.states.get(entity_id)
    if st is None:
        return None
    try:
        return float(st.state)
    except (TypeError, ValueError):
        return None


async def _forecast(hass: HomeAssistant, entity_id: str) -> tuple[str, list[dict]]:
    st = hass.states.get(entity_id)
    if st is None or st.state in ("unavailable", "unknown"):
        return "", []
    features = int(st.attributes.get("supported_features", 0) or 0)
    # WeatherEntityFeature: DAILY=1, HOURLY=2, TWICE_DAILY=4
    for kind, bit in (("hourly", 2), ("daily", 1), ("twice_daily", 4)):
        if not features & bit:
            continue
        try:
            res = await hass.services.async_call(
                "weather", "get_forecasts", {"entity_id": entity_id, "type": kind}, blocking=True, return_response=True
            )
        except Exception as err:  # noqa: BLE001 - weather providers fail in many ways
            _LOGGER.debug("Forecast %s/%s failed: %s", entity_id, kind, err)
            continue
        fc = ((res or {}).get(entity_id) or {}).get("forecast") or []
        if fc:
            return kind, fc
    return "", []


async def evaluate(hass: HomeAssistant, settings: dict) -> dict[str, Any]:
    """Return what the weather says right now, and whether to skip / how much to adjust."""
    now = dt_util.now()
    out: dict[str, Any] = {
        "at": now.isoformat(),
        "rain_probability": None,
        "rain_amount": None,
        "temp_now": None,
        "temp_max": None,
        "temp_min": None,
        "raining": None,
        "rain_today": None,
        "wind": None,
        "condition": None,
        "forecast_type": "",
        "factor": 100,
        "reasons": [],
        "hard": False,  # raining now / frost: skip even when only notifying
    }
    hours = settings["forecast_hours"]
    we = settings.get("weather_entity")
    if we:
        st = hass.states.get(we)
        if st is not None and st.state not in ("unavailable", "unknown"):
            out["condition"] = st.state
            try:
                out["temp_now"] = float(st.attributes.get("temperature"))
            except (TypeError, ValueError):
                pass
        kind, fc = await _forecast(hass, we)
        out["forecast_type"] = kind
        end = now + timedelta(hours=hours)
        probs, amounts, temps, temps_min = [], [], [], []
        for i, f in enumerate(fc):
            try:
                t = dt_util.parse_datetime(str(f.get("datetime")))
            except (TypeError, ValueError):
                t = None
            if t is None:
                continue
            if kind == "hourly":
                if t < now - timedelta(hours=1) or t > end:
                    continue
            else:
                # daily / twice daily: today's entry (and tomorrow's if the window reaches it)
                if t.date() < now.date() or t > end + timedelta(hours=12):
                    continue
                if i > 1:
                    continue
            if f.get("precipitation_probability") is not None:
                probs.append(float(f["precipitation_probability"]))
            if f.get("precipitation") is not None:
                amounts.append(float(f["precipitation"]))
            if f.get("temperature") is not None:
                temps.append(float(f["temperature"]))
            if f.get("templow") is not None:
                temps_min.append(float(f["templow"]))
            elif f.get("temperature") is not None:
                temps_min.append(float(f["temperature"]))
        if probs:
            out["rain_probability"] = round(max(probs))
        if amounts:
            out["rain_amount"] = round(sum(amounts) if kind == "hourly" else amounts[0], 1)
        if temps:
            out["temp_max"] = round(max(temps), 1)
        if temps_min:
            out["temp_min"] = round(min(temps_min), 1)

    t_sensor = _float(hass, settings.get("temperature_sensor"))
    if t_sensor is not None:
        out["temp_now"] = t_sensor
        if out["temp_max"] is None:
            out["temp_max"] = t_sensor

    rs = settings.get("rain_sensor")
    if rs:
        st = hass.states.get(rs)
        if st is not None and st.state not in ("unavailable", "unknown"):
            num = _float(hass, rs)
            out["raining"] = (num > 0) if num is not None else st.state.lower() in WET_STATES

    out["rain_today"] = _float(hass, settings.get("rain_today_sensor"))
    out["wind"] = _float(hass, settings.get("wind_sensor"))

    reasons = out["reasons"]
    if out["raining"]:
        reasons.append({"code": "raining", "text": "Teraz pada"})
        out["hard"] = True
    if out["rain_today"] is not None and settings["rain_today_mm"] > 0 and out["rain_today"] >= settings["rain_today_mm"]:
        reasons.append({"code": "rain_today", "text": f"Dziś spadło {out['rain_today']:g} mm"})
        out["hard"] = True
    if out["temp_now"] is not None and out["temp_now"] <= settings["freeze_temp"]:
        reasons.append({"code": "freeze", "text": f"Za zimno ({out['temp_now']:g}°C)"})
        out["hard"] = True
    if out["rain_probability"] is not None and settings["rain_probability"] > 0 and out["rain_probability"] >= settings["rain_probability"]:
        reasons.append({"code": "probability", "text": f"Prognoza {out['rain_probability']}% deszczu"})
    if out["rain_amount"] is not None and settings["rain_amount_mm"] > 0 and out["rain_amount"] >= settings["rain_amount_mm"]:
        reasons.append({"code": "amount", "text": f"Prognoza {out['rain_amount']:g} mm deszczu"})
    if out["wind"] is not None and settings["wind_max"] > 0 and out["wind"] >= settings["wind_max"]:
        reasons.append({"code": "wind", "text": f"Silny wiatr ({out['wind']:g} km/h)"})

    out["factor"] = adjust_factor(settings, out["temp_max"])
    return out


def reasons_text(ev: dict) -> str:
    return ", ".join(r["text"] for r in ev.get("reasons") or [])


def short_forecast(ev: dict) -> str:
    parts = []
    if ev.get("rain_probability") is not None:
        parts.append(f"deszcz {ev['rain_probability']}%")
    if ev.get("rain_amount") is not None:
        parts.append(f"{ev['rain_amount']:g} mm")
    if ev.get("temp_max") is not None:
        parts.append(f"max {ev['temp_max']:g}°C")
    return ", ".join(parts)


def iso(dt: datetime | None) -> str | None:
    return dt.isoformat() if dt else None
