"""Buttons: stop everything, skip to the next zone, 24 h rain delay."""

from __future__ import annotations

from homeassistant.components.button import ButtonEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .engine import Controller
from .entity import NawEntity


async def async_setup_entry(hass: HomeAssistant, entry, async_add_entities: AddEntitiesCallback) -> None:
    ctrl: Controller = entry.runtime_data
    async_add_entities([
        NawButton(ctrl, "stop", "mdi:stop-circle-outline"),
        NawButton(ctrl, "skip_zone", "mdi:skip-next-circle-outline"),
        NawButton(ctrl, "rain_delay", "mdi:weather-pouring"),
    ])


class NawButton(NawEntity, ButtonEntity):
    def __init__(self, ctrl: Controller, key: str, icon: str) -> None:
        super().__init__(ctrl, key)
        self.key = key
        self._attr_translation_key = key
        self._attr_icon = icon

    async def async_press(self) -> None:
        if self.key == "stop":
            self.ctrl.stop()
        elif self.key == "skip_zone":
            self.ctrl.skip_step()
        else:
            await self.ctrl.set_rain_delay(24)
