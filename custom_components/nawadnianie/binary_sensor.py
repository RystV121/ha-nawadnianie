"""Binary sensors: watering now, weather says skip."""

from __future__ import annotations

from homeassistant.components.binary_sensor import BinarySensorDeviceClass, BinarySensorEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .engine import Controller
from .entity import NawEntity


async def async_setup_entry(hass: HomeAssistant, entry, async_add_entities: AddEntitiesCallback) -> None:
    ctrl: Controller = entry.runtime_data
    async_add_entities([WateringSensor(ctrl), WeatherSkipSensor(ctrl)])


class WateringSensor(NawEntity, BinarySensorEntity):
    _attr_translation_key = "watering"
    _attr_device_class = BinarySensorDeviceClass.RUNNING
    _attr_icon = "mdi:water"

    def __init__(self, ctrl: Controller) -> None:
        super().__init__(ctrl, "watering")

    @property
    def is_on(self) -> bool:
        a = self.ctrl.state.get("active")
        return bool(a and a.get("phase") == "watering" and not a.get("paused"))


class WeatherSkipSensor(NawEntity, BinarySensorEntity):
    _attr_translation_key = "weather_skip"
    _attr_icon = "mdi:weather-cloudy-alert"

    def __init__(self, ctrl: Controller) -> None:
        super().__init__(ctrl, "weather_skip")

    @property
    def is_on(self) -> bool:
        return bool((self.ctrl.weather or {}).get("reasons"))

    @property
    def extra_state_attributes(self) -> dict:
        w = self.ctrl.weather or {}
        return {"reasons": [r["text"] for r in w.get("reasons") or []], "mode": self.ctrl.settings["weather_mode"], "checked": w.get("at")}
