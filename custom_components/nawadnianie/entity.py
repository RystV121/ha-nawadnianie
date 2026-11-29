"""Shared entity base and dynamic entity bookkeeping."""

from __future__ import annotations

from collections.abc import Callable

from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.helpers.entity import Entity
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import DOMAIN, VERSION
from .engine import Controller, signal_structure, signal_update


class NawEntity(Entity):
    _attr_has_entity_name = True
    _attr_should_poll = False

    def __init__(self, ctrl: Controller, key: str) -> None:
        self.ctrl = ctrl
        self._attr_unique_id = f"{ctrl.entry_id}_{key}"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, ctrl.entry_id)},
            name=ctrl.entry.title,
            manufacturer="Nawadnianie",
            model="Sterownik nawadniania",
            sw_version=VERSION,
        )

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(async_dispatcher_connect(self.hass, signal_update(self.ctrl.entry_id), self._refresh))

    @callback
    def _refresh(self) -> None:
        self.async_write_ha_state()


def track_dynamic(
    hass: HomeAssistant,
    ctrl: Controller,
    async_add_entities: AddEntitiesCallback,
    domain: str,
    build: Callable[[], dict[str, Entity]],
) -> Callable[[], None]:
    """Add entities for new zones/programs and remove the ones that disappeared."""
    current: dict[str, Entity] = {}

    @callback
    def sync() -> None:
        wanted = build()
        new = [e for k, e in wanted.items() if k not in current]
        for k in list(current):
            if k not in wanted:
                ent = current.pop(k)
                reg = er.async_get(hass)
                if ent.entity_id and reg.async_get(ent.entity_id):
                    reg.async_remove(ent.entity_id)
                else:
                    hass.async_create_task(ent.async_remove())
        for k, e in wanted.items():
            current.setdefault(k, e)
        if new:
            async_add_entities(new)

    sync()
    return async_dispatcher_connect(hass, signal_structure(ctrl.entry_id), sync)
