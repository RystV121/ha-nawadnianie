"""Switches: automatic mode, one per program (enabled), one per zone (manual run)."""

from __future__ import annotations

from typing import Any

from homeassistant.components.switch import SwitchEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .engine import Controller
from .entity import NawEntity, track_dynamic
from .model import describe_schedule


async def async_setup_entry(hass: HomeAssistant, entry, async_add_entities: AddEntitiesCallback) -> None:
    ctrl: Controller = entry.runtime_data
    async_add_entities([MasterSwitch(ctrl)])

    def build() -> dict:
        out: dict = {}
        for p in ctrl.config["programs"]:
            out[f"p_{p['id']}"] = ProgramSwitch(ctrl, p["id"])
        for z in ctrl.config["zones"]:
            out[f"z_{z['id']}"] = ZoneSwitch(ctrl, z["id"])
        return out

    entry.async_on_unload(track_dynamic(hass, ctrl, async_add_entities, "switch", build))


class MasterSwitch(NawEntity, SwitchEntity):
    _attr_translation_key = "automatic"
    _attr_icon = "mdi:sprinkler-variant"

    def __init__(self, ctrl: Controller) -> None:
        super().__init__(ctrl, "automatic")

    @property
    def is_on(self) -> bool:
        return self.ctrl.settings["enabled"]

    async def async_turn_on(self, **kwargs: Any) -> None:
        await self.ctrl.set_enabled(True)

    async def async_turn_off(self, **kwargs: Any) -> None:
        await self.ctrl.set_enabled(False)


class ProgramSwitch(NawEntity, SwitchEntity):
    _attr_icon = "mdi:calendar-clock"

    def __init__(self, ctrl: Controller, program_id: str) -> None:
        super().__init__(ctrl, f"program_{program_id}")
        self.pid = program_id

    @property
    def available(self) -> bool:
        return self.ctrl.program(self.pid) is not None

    @property
    def name(self) -> str:
        p = self.ctrl.program(self.pid)
        return f"Program {p['name']}" if p else "Program"

    @property
    def is_on(self) -> bool:
        p = self.ctrl.program(self.pid)
        return bool(p and p["enabled"])

    @property
    def extra_state_attributes(self) -> dict:
        p = self.ctrl.program(self.pid)
        if not p:
            return {}
        nxt = next((r for r in self.ctrl.next_runs(20) if r["program_id"] == self.pid), None)
        a = self.ctrl.state.get("active")
        return {
            "program_id": self.pid,
            "schedule": describe_schedule(p),
            "start_times": p["start_times"],
            "minutes": round(sum(z["minutes"] for z in p["zones"]), 1),
            "next_run": nxt["at"] if nxt else None,
            "running": bool(a and a.get("program_id") == self.pid),
        }

    async def async_turn_on(self, **kwargs: Any) -> None:
        await self.ctrl.set_program_enabled(self.pid, True)

    async def async_turn_off(self, **kwargs: Any) -> None:
        await self.ctrl.set_program_enabled(self.pid, False)


class ZoneSwitch(NawEntity, SwitchEntity):
    """On = this zone is watering. Turning on runs it for its manual time."""

    def __init__(self, ctrl: Controller, zone_id: str) -> None:
        super().__init__(ctrl, f"zone_{zone_id}")
        self.zid = zone_id

    @property
    def available(self) -> bool:
        z = self.ctrl.zone(self.zid)
        if not z or not z["entity"]:
            return False
        st = self.hass.states.get(z["entity"])
        return st is not None and st.state != "unavailable"

    @property
    def name(self) -> str:
        z = self.ctrl.zone(self.zid)
        return z["name"] if z else "Sekcja"

    @property
    def icon(self) -> str:
        z = self.ctrl.zone(self.zid) or {}
        if z.get("icon"):
            return z["icon"]
        return {"drip": "mdi:water-outline", "flowers": "mdi:flower-outline", "lawn": "mdi:sprinkler-variant"}.get(z.get("kind"), "mdi:sprinkler")

    @property
    def is_on(self) -> bool:
        cur = self.ctrl.current_zone()
        a = self.ctrl.state.get("active")
        return bool(cur and cur["id"] == self.zid and a and a.get("phase") == "watering" and not a.get("paused"))

    @property
    def extra_state_attributes(self) -> dict:
        z = self.ctrl.zone(self.zid) or {}
        t = self.ctrl.state["totals"].get(self.zid, {})
        last = next((h for h in reversed(self.ctrl.state["history"]) if h.get("type") == "step" and h.get("zone") == self.zid and h.get("sec")), None)
        return {
            "zone_id": self.zid,
            "valve": z.get("entity"),
            "kind": z.get("kind"),
            "manual_minutes": z.get("manual_minutes"),
            "last_run": (last or {}).get("end") or (last or {}).get("t"),
            "last_seconds": (last or {}).get("sec"),
            "total_minutes": round(t.get("sec", 0) / 60),
            "total_liters": t.get("l", 0),
        }

    async def async_turn_on(self, **kwargs: Any) -> None:
        z = self.ctrl.zone(self.zid)
        if z:
            self.ctrl.run_zones([(z["id"], z["manual_minutes"])])

    async def async_turn_off(self, **kwargs: Any) -> None:
        cur = self.ctrl.current_zone()
        if cur and cur["id"] == self.zid:
            self.ctrl.skip_step()
