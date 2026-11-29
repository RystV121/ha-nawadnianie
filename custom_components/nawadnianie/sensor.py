"""Sensors: status, next run, time left, weather, water use."""

from __future__ import annotations

from datetime import datetime

from homeassistant.components.sensor import SensorDeviceClass, SensorEntity, SensorStateClass
from homeassistant.const import PERCENTAGE, UnitOfTime, UnitOfVolume
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.util import dt as dt_util

from .const import ST_DELAY, ST_DISABLED, ST_IDLE, ST_PAUSED, ST_RAIN_DELAY, ST_SOAKING, ST_WATERING
from .engine import Controller
from .entity import NawEntity


async def async_setup_entry(hass: HomeAssistant, entry, async_add_entities: AddEntitiesCallback) -> None:
    ctrl: Controller = entry.runtime_data
    async_add_entities([
        StatusSensor(ctrl), NextRunSensor(ctrl), RemainingSensor(ctrl), FactorSensor(ctrl),
        RainSensor(ctrl), WaterTotalSensor(ctrl), WaterTodaySensor(ctrl),
    ])


class StatusSensor(NawEntity, SensorEntity):
    _attr_translation_key = "status"
    _attr_device_class = SensorDeviceClass.ENUM
    _attr_options = [ST_IDLE, ST_WATERING, ST_SOAKING, ST_PAUSED, ST_DELAY, ST_RAIN_DELAY, ST_DISABLED]
    _attr_icon = "mdi:sprinkler-variant"

    def __init__(self, ctrl: Controller) -> None:
        super().__init__(ctrl, "status")

    @property
    def native_value(self) -> str:
        return self.ctrl.status

    @property
    def extra_state_attributes(self) -> dict:
        c = self.ctrl
        a = c.state.get("active") or {}
        z = c.current_zone()
        nxt = c.next_run()
        steps = a.get("steps") or []
        return {
            "program": a.get("name"),
            "zone": z["name"] if z else None,
            "zone_id": z["id"] if z else None,
            "phase_until": a.get("phase_until"),
            "remaining": round(c.remaining_seconds()) if a else 0,
            "step": (a.get("step_index", 0) + 1) if a else None,
            "steps": len(steps) if a else None,
            "queue": [q["name"] for q in c.state["queue"]],
            "next_run": nxt["at"] if nxt else None,
            "next_program": nxt["name"] if nxt else None,
            "rain_delay_until": c.rain_delay_until.isoformat() if c.rain_delay_until else None,
            "entry_id": c.entry_id,
        }


class NextRunSensor(NawEntity, SensorEntity):
    _attr_translation_key = "next_run"
    _attr_device_class = SensorDeviceClass.TIMESTAMP
    _attr_icon = "mdi:calendar-arrow-right"

    def __init__(self, ctrl: Controller) -> None:
        super().__init__(ctrl, "next_run")

    @property
    def native_value(self) -> datetime | None:
        n = self.ctrl.next_run()
        return dt_util.parse_datetime(n["at"]) if n else None

    @property
    def extra_state_attributes(self) -> dict:
        n = self.ctrl.next_run()
        return {"program": n["name"] if n else None, "minutes": n["minutes"] if n else None}


class RemainingSensor(NawEntity, SensorEntity):
    _attr_translation_key = "remaining"
    _attr_device_class = SensorDeviceClass.DURATION
    _attr_native_unit_of_measurement = UnitOfTime.MINUTES
    _attr_suggested_display_precision = 0
    _attr_icon = "mdi:timer-sand"

    def __init__(self, ctrl: Controller) -> None:
        super().__init__(ctrl, "remaining")

    @property
    def native_value(self) -> float:
        return round(self.ctrl.remaining_seconds() / 60, 1)

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        from datetime import timedelta

        from homeassistant.core import callback
        from homeassistant.helpers.event import async_track_time_interval

        @callback
        def tick(_now) -> None:
            if self.ctrl.state.get("active"):
                self.async_write_ha_state()

        self.async_on_remove(async_track_time_interval(self.hass, tick, timedelta(seconds=30)))


class FactorSensor(NawEntity, SensorEntity):
    _attr_translation_key = "factor"
    _attr_native_unit_of_measurement = PERCENTAGE
    _attr_icon = "mdi:thermometer-water"

    def __init__(self, ctrl: Controller) -> None:
        super().__init__(ctrl, "factor")

    @property
    def native_value(self) -> int:
        return (self.ctrl.weather or {}).get("factor", 100)

    @property
    def extra_state_attributes(self) -> dict:
        w = self.ctrl.weather or {}
        return {"temp_max": w.get("temp_max"), "temp_now": w.get("temp_now")}


class RainSensor(NawEntity, SensorEntity):
    _attr_translation_key = "rain_probability"
    _attr_native_unit_of_measurement = PERCENTAGE
    _attr_icon = "mdi:weather-pouring"

    def __init__(self, ctrl: Controller) -> None:
        super().__init__(ctrl, "rain_probability")

    @property
    def native_value(self) -> int | None:
        return (self.ctrl.weather or {}).get("rain_probability")

    @property
    def extra_state_attributes(self) -> dict:
        w = self.ctrl.weather or {}
        return {"rain_amount": w.get("rain_amount"), "hours": self.ctrl.settings["forecast_hours"], "raining": w.get("raining"),
                "rain_today": w.get("rain_today"), "reasons": [r["text"] for r in w.get("reasons") or []]}


class WaterTotalSensor(NawEntity, SensorEntity):
    _attr_translation_key = "water_total"
    _attr_device_class = SensorDeviceClass.WATER
    _attr_state_class = SensorStateClass.TOTAL_INCREASING
    _attr_native_unit_of_measurement = UnitOfVolume.LITERS
    _attr_icon = "mdi:water"

    def __init__(self, ctrl: Controller) -> None:
        super().__init__(ctrl, "water_total")

    @property
    def native_value(self) -> float:
        return round(self.ctrl.state["water_total"], 1)


class WaterTodaySensor(NawEntity, SensorEntity):
    _attr_translation_key = "water_today"
    _attr_native_unit_of_measurement = UnitOfVolume.LITERS
    _attr_icon = "mdi:water-check"

    def __init__(self, ctrl: Controller) -> None:
        super().__init__(ctrl, "water_today")

    @property
    def native_value(self) -> float:
        today = dt_util.now().date()
        total = 0.0
        for h in self.ctrl.state["history"]:
            t = dt_util.parse_datetime(h.get("t") or "") if h.get("type") == "step" else None
            if t and dt_util.as_local(t).date() == today:
                total += h.get("l", 0)
        return round(total, 1)

    @property
    def extra_state_attributes(self) -> dict:
        today = dt_util.now().date()
        sec = 0
        for h in self.ctrl.state["history"]:
            t = dt_util.parse_datetime(h.get("t") or "") if h.get("type") == "step" else None
            if t and dt_util.as_local(t).date() == today:
                sec += h.get("sec", 0)
        return {"minutes": round(sec / 60)}
