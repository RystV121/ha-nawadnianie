"""Select: what to do when the weather says no."""

from __future__ import annotations

from homeassistant.components.select import SelectEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import WEATHER_MODES
from .engine import Controller
from .entity import NawEntity


async def async_setup_entry(hass: HomeAssistant, entry, async_add_entities: AddEntitiesCallback) -> None:
    async_add_entities([WeatherModeSelect(entry.runtime_data)])


class WeatherModeSelect(NawEntity, SelectEntity):
    _attr_translation_key = "weather_mode"
    _attr_options = WEATHER_MODES
    _attr_icon = "mdi:weather-partly-rainy"

    def __init__(self, ctrl: Controller) -> None:
        super().__init__(ctrl, "weather_mode")

    @property
    def current_option(self) -> str:
        return self.ctrl.settings["weather_mode"]

    async def async_select_option(self, option: str) -> None:
        await self.ctrl.set_weather_mode(option)
