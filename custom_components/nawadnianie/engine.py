"""The irrigation controller: scheduler, sequential runner, persistence and safety."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from datetime import datetime, timedelta
import logging
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import EVENT_HOMEASSISTANT_STARTED
from homeassistant.core import CoreState, Event, HomeAssistant, callback
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.event import (
    async_track_state_change_event,
    async_track_time_change,
    async_track_time_interval,
)
from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util

from .const import (
    CONFIG_STORE,
    DOMAIN,
    EVENT,
    HISTORY_MAX,
    NOTIFY_ACTION_PREFIX,
    ST_DELAY,
    ST_DISABLED,
    ST_IDLE,
    ST_PAUSED,
    ST_RAIN_DELAY,
    ST_SOAKING,
    ST_WATERING,
    STATE_STORE,
    STORAGE_VERSION,
    VERSION,
)
from .model import (
    build_steps,
    describe_schedule,
    new_id,
    normalize_config,
    normalize_program,
    normalize_settings,
    normalize_zone,
    occurrences,
    runs_on,
    slot_key,
)
from .weather import evaluate, reasons_text, short_forecast

_LOGGER = logging.getLogger(__name__)

ON_STATES = {"on", "open", "opening"}
DEAD_STATES = {"unavailable", "unknown"}


def signal_update(entry_id: str) -> str:
    return f"{DOMAIN}_update_{entry_id}"


def signal_structure(entry_id: str) -> str:
    return f"{DOMAIN}_structure_{entry_id}"


def _parse(value: str | None) -> datetime | None:
    return dt_util.parse_datetime(value) if value else None


def _fmt_dur(seconds: float) -> str:
    m = int(round(seconds / 60))
    return f"{m // 60} h {m % 60} min" if m >= 60 else f"{m} min"


class Controller:
    """One irrigation controller (= one config entry)."""

    # how often the runner re-checks the clock while waiting (seconds); tests lower these
    TICK = 2.0
    CONFIRM_POLL = 0.5
    CONFIRM_TIMEOUT = 6.0
    STARTUP_GRACE = timedelta(minutes=15)

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry) -> None:
        self.hass = hass
        self.entry = entry
        self.entry_id = entry.entry_id
        self._cfg_store: Store = Store(hass, STORAGE_VERSION, CONFIG_STORE.format(entry.entry_id))
        self._st_store: Store = Store(hass, STORAGE_VERSION, STATE_STORE.format(entry.entry_id))
        self.config: dict = normalize_config({})
        self.state: dict = {}
        self.weather: dict = {}
        self._listeners: set[Callable[[], None]] = set()
        self._unsubs: list[Callable[[], None]] = []
        self._zone_unsub: Callable[[], None] | None = None
        self._task: asyncio.Task | None = None
        self._wake = asyncio.Event()
        self._cmd: str | None = None  # "skip" | "stop"
        self._owned: set[str] = set()  # valve entities we opened
        self._ext_on: dict[str, datetime] = {}
        self._started = dt_util.utcnow()
        self._closing = False
        self._weather_lock = asyncio.Lock()

    # ------------------------------------------------------------ lifecycle

    async def async_setup(self) -> None:
        raw = await self._cfg_store.async_load()
        if raw is None:
            raw = self._initial_config()
        self.config = normalize_config(raw)
        st = await self._st_store.async_load() or {}
        self.state = {
            "active": st.get("active"),
            "queue": st.get("queue") or [],
            "rain_delay_until": st.get("rain_delay_until"),
            "history": st.get("history") or [],
            "totals": st.get("totals") or {},
            "water_total": float(st.get("water_total") or 0),
            "done_slots": st.get("done_slots") or [],
            "skip_slots": st.get("skip_slots") or [],
            "asked_slots": st.get("asked_slots") or [],
            "pending": st.get("pending") or [],
            "heartbeat": st.get("heartbeat"),
            "stopped_at": st.get("stopped_at"),
            "last_weather": st.get("last_weather") or {},
        }
        self.weather = self.state["last_weather"]
        await self._cfg_store.async_save(self.config)

        self._resume_check()
        self._track_zone_entities()
        self._unsubs.append(async_track_time_change(self.hass, self._minute_tick, second=0))
        self._unsubs.append(async_track_time_interval(self.hass, self._watchdog, timedelta(seconds=20)))
        self._unsubs.append(async_track_time_interval(self.hass, self._refresh_weather_cb, timedelta(minutes=15)))
        self._unsubs.append(self.hass.bus.async_listen("mobile_app_notification_action", self._on_notify_action))

        if self.hass.state is CoreState.running:
            self.hass.async_create_task(self._after_start())
        else:
            self._unsubs.append(self.hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STARTED, self._after_start_evt))

    def _initial_config(self) -> dict:
        """First start: zones from the valves picked in the config flow."""
        data = self.entry.data or {}
        zones = []
        for ent in data.get("valves") or []:
            st = self.hass.states.get(ent)
            name = (st.attributes.get("friendly_name") if st else None) or ent.split(".")[-1].replace("_", " ").capitalize()
            zones.append({"name": name, "entity": ent})
        settings = {k: data[k] for k in ("weather_entity", "rain_sensor") if data.get(k)}
        return {"zones": zones, "programs": [], "settings": settings}

    async def _after_start_evt(self, _event: Event) -> None:
        await self._after_start()

    async def _after_start(self) -> None:
        # any valve left open by a crash/restart that we are not going to resume gets closed
        keep = self._active_zone_entity() if self.state.get("active") else None
        for z in self.config["zones"]:
            ent = z["entity"]
            if ent and ent != keep and self._is_on(ent):
                _LOGGER.warning("Valve %s was open after start, closing it", ent)
                await self._valve(ent, False)
        await self.refresh_weather()
        await self._minute_tick(dt_util.now())
        if self.state.get("active") or self.state.get("queue"):
            self._ensure_runner()

    async def async_unload(self) -> None:
        self._closing = True
        for u in self._unsubs:
            u()
        self._unsubs.clear()
        if self._zone_unsub:
            self._zone_unsub()
            self._zone_unsub = None
        if self._task and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        # never leave water running when HA stops; the run resumes on next start
        for ent in list(self._owned):
            await self._valve(ent, False, verify=False)
        self.state["stopped_at"] = dt_util.utcnow().isoformat()
        await self._save_now()

    # ------------------------------------------------------------ persistence / notify

    def _state_data(self) -> dict:
        return dict(self.state)

    async def _save_now(self) -> None:
        await self._st_store.async_save(self._state_data())

    def _save(self) -> None:
        self._st_store.async_delay_save(self._state_data, 2)

    async def _save_config(self) -> None:
        await self._cfg_store.async_save(self.config)

    @callback
    def add_listener(self, cb: Callable[[], None]) -> Callable[[], None]:
        self._listeners.add(cb)
        return lambda: self._listeners.discard(cb)

    @callback
    def _changed(self) -> None:
        async_dispatcher_send(self.hass, signal_update(self.entry_id))
        for cb in list(self._listeners):
            try:
                cb()
            except Exception:  # noqa: BLE001
                _LOGGER.exception("Listener failed")

    # ------------------------------------------------------------ lookups

    @property
    def settings(self) -> dict:
        return self.config["settings"]

    def zone(self, zone_id: str) -> dict | None:
        return next((z for z in self.config["zones"] if z["id"] == zone_id), None)

    def program(self, program_id: str) -> dict | None:
        return next((p for p in self.config["programs"] if p["id"] == program_id), None)

    def find_zone(self, ref: str) -> dict | None:
        ref = str(ref).strip()
        return next((z for z in self.config["zones"] if ref in (z["id"], z["name"], z["entity"])), None) or next(
            (z for z in self.config["zones"] if z["name"].lower() == ref.lower()), None
        )

    def find_program(self, ref: str) -> dict | None:
        ref = str(ref).strip()
        return next((p for p in self.config["programs"] if ref in (p["id"], p["name"])), None) or next(
            (p for p in self.config["programs"] if p["name"].lower() == ref.lower()), None
        )

    def _is_on(self, entity_id: str) -> bool:
        st = self.hass.states.get(entity_id)
        return st is not None and st.state in ON_STATES

    def _active_zone_entity(self) -> str | None:
        a = self.state.get("active")
        if not a:
            return None
        steps = a.get("steps") or []
        i = a.get("step_index", 0)
        if i >= len(steps):
            return None
        z = self.zone(steps[i]["zone_id"])
        return z["entity"] if z else None

    # ------------------------------------------------------------ status

    @property
    def status(self) -> str:
        a = self.state.get("active")
        if a:
            if a.get("paused"):
                return ST_PAUSED
            return {"watering": ST_WATERING, "soaking": ST_SOAKING, "delay": ST_DELAY}.get(a.get("phase"), ST_WATERING)
        if not self.settings["enabled"]:
            return ST_DISABLED
        if self.rain_delay_until:
            return ST_RAIN_DELAY
        return ST_IDLE

    @property
    def rain_delay_until(self) -> datetime | None:
        t = _parse(self.state.get("rain_delay_until"))
        if t and t > dt_util.utcnow():
            return t
        return None

    def current_zone(self) -> dict | None:
        a = self.state.get("active")
        if not a:
            return None
        steps = a.get("steps") or []
        i = a.get("step_index", 0)
        return self.zone(steps[i]["zone_id"]) if i < len(steps) else None

    def remaining_seconds(self) -> float:
        """Seconds left in the whole active run (watering + known waits)."""
        a = self.state.get("active")
        if not a:
            return 0
        now = dt_util.utcnow()
        steps = a.get("steps") or []
        i = a.get("step_index", 0)
        left = 0.0
        if i < len(steps):
            if a.get("paused"):
                left += a.get("paused_remaining") or 0
            elif a.get("phase") == "watering":
                end = _parse(a.get("phase_until"))
                left += max(0, (end - now).total_seconds()) if end else steps[i]["seconds"]
            else:
                left += steps[i]["seconds"]
                end = _parse(a.get("phase_until"))
                if end:
                    left += max(0, (end - now).total_seconds())
            left += sum(s["seconds"] for s in steps[i + 1 :])
        return left

    def next_runs(self, limit: int = 6) -> list[dict]:
        if not self.settings["enabled"]:
            return []
        now = dt_util.now()
        delay = self.rain_delay_until
        out = []
        for p in self.config["programs"]:
            if not p["enabled"]:
                continue
            for occ in occurrences(p, now, days=60, limit=3):
                key = slot_key(p["id"], occ)
                out.append({
                    "program_id": p["id"],
                    "name": p["name"],
                    "at": occ.isoformat(),
                    "skipped": key in self.state["skip_slots"],
                    "delayed": bool(delay and occ < delay),
                    "minutes": round(sum(z["minutes"] for z in p["zones"]), 1),
                })
        out.sort(key=lambda r: r["at"])
        return out[:limit]

    def next_run(self) -> dict | None:
        return next((r for r in self.next_runs(12) if not r["skipped"] and not r["delayed"]), None)

    # ------------------------------------------------------------ zone entity tracking / watchdog

    def _track_zone_entities(self) -> None:
        if self._zone_unsub:
            self._zone_unsub()
        ents = [z["entity"] for z in self.config["zones"] if z["entity"]]
        self._zone_unsub = async_track_state_change_event(self.hass, ents, self._on_zone_state) if ents else None

    @callback
    def _on_zone_state(self, event: Event) -> None:
        ent = event.data["entity_id"]
        new, old = event.data.get("new_state"), event.data.get("old_state")
        is_on = new is not None and new.state in ON_STATES
        was_on = old is not None and old.state in ON_STATES
        if is_on and not was_on and ent not in self._owned:
            came_back = old is None or old.state in DEAD_STATES
            if came_back and dt_util.utcnow() - self._started < self.STARTUP_GRACE:
                # device reconnected after a restart reporting "on": we did not ask for it
                _LOGGER.warning("Valve %s reconnected open, closing it", ent)
                self.hass.async_create_task(self._valve(ent, False))
            else:
                self._ext_on[ent] = dt_util.utcnow()
                z = next((z for z in self.config["zones"] if z["entity"] == ent), None)
                self.hass.bus.async_fire(EVENT, {"type": "external_on", "entry_id": self.entry_id, "zone": z["name"] if z else ent})
        if not is_on:
            self._ext_on.pop(ent, None)
        self._changed()

    async def _watchdog(self, _now: datetime) -> None:
        now = dt_util.utcnow()
        a = self.state.get("active")
        active_ent = self._active_zone_entity() if a else None
        for z in self.config["zones"]:
            ent = z["entity"]
            if not ent or not self._is_on(ent):
                continue
            if a and ent == active_ent and a.get("phase") == "watering" and not a.get("paused"):
                end = _parse(a.get("phase_until"))
                if end and now > end + timedelta(seconds=90):
                    _LOGGER.error("Valve %s still open %s after planned end, forcing close", ent, now - end)
                    await self._valve(ent, False)
                    await self._notify_error(f"{z['name']}: zawór był otwarty dłużej niż plan – zamknięty awaryjnie")
                continue
            if ent in self._owned and a:
                continue
            since = self._ext_on.get(ent)
            if since is None:
                st = self.hass.states.get(ent)
                since = st.last_changed if st else now
                self._ext_on[ent] = since
            limit = (self.settings["external_max_minutes"] or z["max_minutes"]) * 60
            if (now - since).total_seconds() > limit:
                _LOGGER.warning("Valve %s open for %s, closing (limit)", ent, now - since)
                await self._valve(ent, False)
                self._ext_on.pop(ent, None)
                self._history({"type": "step", "zone": z["id"], "t": since.isoformat(), "end": now.isoformat(),
                               "sec": round((now - since).total_seconds()), "l": self._estimate_liters(z, (now - since).total_seconds()),
                               "run": "Ręcznie (poza sterownikiem)", "src": "external", "status": "limit"})
                await self._notify_error(f"{z['name']}: zawór był otwarty {int((now - since).total_seconds() // 60)} min – zamknięty (limit bezpieczeństwa)")
        if a:
            self.state["heartbeat"] = now.isoformat()
            self._save()

    # ------------------------------------------------------------ valves

    async def _valve(self, entity_id: str, on: bool, verify: bool = True) -> bool:
        domain = entity_id.split(".")[0]
        if domain == "valve":
            svc_domain, svc = "valve", ("open_valve" if on else "close_valve")
        elif domain in ("switch", "light", "input_boolean", "fan", "siren"):
            svc_domain, svc = domain, ("turn_on" if on else "turn_off")
        else:
            svc_domain, svc = "homeassistant", ("turn_on" if on else "turn_off")
        if on:
            self._owned.add(entity_id)
        attempts = 3 if verify else 1
        for attempt in range(attempts):
            try:
                await self.hass.services.async_call(svc_domain, svc, {"entity_id": entity_id}, blocking=True)
            except Exception as err:  # noqa: BLE001
                _LOGGER.warning("%s.%s on %s failed (try %s): %s", svc_domain, svc, entity_id, attempt + 1, err)
            if not verify:
                break
            waited = 0.0
            while waited < self.CONFIRM_TIMEOUT:
                if self._is_on(entity_id) == on:
                    if not on:
                        self._owned.discard(entity_id)
                    return True
                await asyncio.sleep(self.CONFIRM_POLL)
                waited += self.CONFIRM_POLL
        if not on:
            if not verify:
                self._owned.discard(entity_id)
            elif self._is_on(entity_id):
                await self._notify_error(f"Nie udało się zamknąć zaworu {entity_id}! Sprawdź instalację.", critical=True)
                return False
            self._owned.discard(entity_id)
            return True
        return not verify or self._is_on(entity_id)

    def _meter(self) -> float | None:
        ent = self.settings.get("water_meter")
        st = ent and self.hass.states.get(ent)
        if not st:
            return None
        try:
            v = float(st.state)
        except (TypeError, ValueError):
            return None
        unit = str(st.attributes.get("unit_of_measurement") or "").lower()
        return v * 1000 if unit in ("m³", "m3") else v

    @staticmethod
    def _estimate_liters(zone: dict, seconds: float) -> float:
        return round(zone.get("flow_lpm", 0) * seconds / 60, 1)

    # ------------------------------------------------------------ scheduling

    async def _minute_tick(self, now: datetime) -> None:
        if self._closing:
            return
        now = dt_util.as_local(now).replace(second=0, microsecond=0)
        self._prune_slots(now)
        if not self.settings["enabled"]:
            return
        hm = now.strftime("%H:%M")
        for p in list(self.config["programs"]):
            if not p["enabled"] or not p["zones"]:
                continue
            # ask in advance when the forecast looks wet
            if self.settings["weather_mode"] == "ask" and p["weather_skip"]:
                lead = timedelta(minutes=self.settings["ask_lead_minutes"])
                for occ in occurrences(p, now - timedelta(minutes=1), days=1, limit=4):
                    key = slot_key(p["id"], occ)
                    if occ - lead <= now < occ and key not in self.state["asked_slots"] and key not in self.state["skip_slots"]:
                        self.state["asked_slots"].append(key)
                        await self._maybe_ask(p, occ, key)
            if hm in p["start_times"] and runs_on(p, now.date()):
                key = slot_key(p["id"], now)
                if key in self.state["done_slots"]:
                    continue
                self.state["done_slots"].append(key)
                await self._start_scheduled(p, now, key)
        self._save()
        self._changed()

    def _prune_slots(self, now: datetime) -> None:
        cutoff = (now - timedelta(days=3)).strftime("%Y-%m-%dT%H:%M")
        for k in ("done_slots", "asked_slots", "skip_slots"):
            self.state[k] = [s for s in self.state[k] if s.split("@", 1)[-1] >= cutoff]
        self.state["pending"] = [p for p in self.state["pending"] if (p.get("at") or "") >= (now - timedelta(hours=6)).isoformat()]

    async def _start_scheduled(self, program: dict, slot: datetime, key: str) -> None:
        name = program["name"]
        if self.rain_delay_until:
            return await self._skip(program, "Podlewanie wstrzymane do " + dt_util.as_local(self.rain_delay_until).strftime("%d.%m %H:%M"), key)
        if key in self.state["skip_slots"]:
            return await self._skip(program, "Pominięte ręcznie", key)
        mode = self.settings["weather_mode"]
        ev = await self.refresh_weather()
        note = ""
        if program["weather_skip"] and mode != "off" and ev.get("reasons"):
            why = reasons_text(ev)
            if mode == "auto":
                return await self._skip(program, why, key, ev)
            if mode == "ask":
                pend = next((p for p in self.state["pending"] if p["key"] == key), None)
                decision = (pend or {}).get("decision") or self.settings["ask_default"]
                if pend:
                    self.state["pending"].remove(pend)
                    await self._clear_notification(pend["token"])
                if decision != "water":
                    return await self._skip(program, why + (" (bez odpowiedzi)" if not pend or not pend.get("decision") else ""), key, ev)
                note = f"Podlewam mimo: {why}"
            elif mode == "notify":
                note = f"Uwaga: {why}"
        factor = ev.get("factor", 100) if program["weather_adjust"] else 100
        items, skipped = [], []
        for pz in program["zones"]:
            z = self.zone(pz["zone_id"])
            if not z or not z["enabled"] or not z["entity"]:
                continue
            m = self._moisture(z)
            if m is not None and z["moisture_max"] > 0 and m >= z["moisture_max"]:
                skipped.append({"zone": z["id"], "reason": f"Wilgotność {m:g}"})
                continue
            secs = pz["minutes"] * 60 * ((factor / 100) if z["weather_adjust"] else 1)
            items.append((z, secs))
        steps = build_steps(items)
        if not steps:
            return await self._skip(program, "Brak sekcji do podlania" + (" (gleba wilgotna)" if skipped else ""), key, ev)
        run = self._make_run(name, steps, "schedule", program["id"], factor=factor, note=note, skipped=skipped)
        self._enqueue(run)
        if note:
            await self._notify("Nawadnianie", f"{name}: {note}", "skip")

    def _moisture(self, zone: dict) -> float | None:
        ent = zone.get("moisture_entity")
        st = ent and self.hass.states.get(ent)
        try:
            return float(st.state) if st else None
        except (TypeError, ValueError):
            return None

    async def _skip(self, program: dict, reason: str, key: str | None = None, ev: dict | None = None) -> None:
        _LOGGER.info("Skipping %s: %s", program["name"], reason)
        self._history({"type": "skip", "t": dt_util.utcnow().isoformat(), "run": program["name"], "program": program["id"], "reason": reason})
        self.hass.bus.async_fire(EVENT, {"type": "skipped", "entry_id": self.entry_id, "program": program["name"], "reason": reason})
        await self._notify("Nawadnianie pominięte", f"{program['name']}: {reason}", "skip")
        self._save()
        self._changed()

    async def _maybe_ask(self, program: dict, occ: datetime, key: str) -> None:
        ev = await self.refresh_weather()
        if not ev.get("reasons"):
            return
        token = new_id()
        pend = {"token": token, "key": key, "program_id": program["id"], "name": program["name"], "at": occ.isoformat(),
                "reasons": reasons_text(ev), "forecast": short_forecast(ev), "decision": None, "default": self.settings["ask_default"]}
        self.state["pending"].append(pend)
        default = "podlewanie się odbędzie" if self.settings["ask_default"] == "water" else "podlewanie zostanie pominięte"
        msg = f"{program['name']} o {occ.strftime('%H:%M')}. {reasons_text(ev)}. Pominąć? Bez odpowiedzi {default}."
        actions = [
            {"action": f"{NOTIFY_ACTION_PREFIX}SKIP_{token}", "title": "Pomiń"},
            {"action": f"{NOTIFY_ACTION_PREFIX}WATER_{token}", "title": "Podlewaj"},
            {"action": f"{NOTIFY_ACTION_PREFIX}DELAY_{token}", "title": "Wstrzymaj 24 h"},
        ]
        self.hass.bus.async_fire(EVENT, {"type": "ask", "entry_id": self.entry_id, "program": program["name"], "token": token, "at": occ.isoformat(), "reasons": pend["reasons"]})
        await self._notify("Nawadnianie – pada?", msg, "ask", {"actions": actions, "tag": f"nawadnianie_{token}", "group": "nawadnianie"})
        await self._save_now()
        self._changed()

    async def _on_notify_action(self, event: Event) -> None:
        action = str(event.data.get("action") or "")
        if not action.startswith(NOTIFY_ACTION_PREFIX):
            return
        try:
            _, verb, token = action.split("_", 2)
        except ValueError:
            return
        if any(p["token"] == token for p in self.state["pending"]):
            await self.answer(token, {"SKIP": "skip", "WATER": "water", "DELAY": "delay"}.get(verb, "water"))

    async def answer(self, token: str, decision: str) -> bool:
        pend = next((p for p in self.state["pending"] if p["token"] == token), None)
        if not pend:
            return False
        if decision == "delay":
            await self.set_rain_delay(24)
            decision = "skip"
        pend["decision"] = decision
        if decision == "skip" and pend["key"] not in self.state["skip_slots"]:
            self.state["skip_slots"].append(pend["key"])
            self.state["pending"].remove(pend)
            await self._clear_notification(token)
        await self._save_now()
        self._changed()
        return True

    # ------------------------------------------------------------ runs

    def _make_run(self, name: str, steps: list[dict], source: str, program_id: str | None = None, **extra) -> dict:
        return {"id": new_id(), "name": name, "source": source, "program_id": program_id, "steps": steps,
                "step_index": 0, "phase": None, "phase_until": None, "paused": False, "paused_remaining": None,
                "step_remaining": None, "zone_last_end": {}, "created": dt_util.utcnow().isoformat(),
                "total": sum(s["seconds"] for s in steps), **extra}

    def _enqueue(self, run: dict, now_first: bool = False) -> None:
        if now_first:
            self.state["queue"].insert(0, run)
        else:
            self.state["queue"].append(run)
        self.hass.async_create_task(self._save_now())
        self._ensure_runner()
        self._changed()

    def _ensure_runner(self) -> None:
        if self._closing:
            return
        if self._task is None or self._task.done():
            self._task = self.entry.async_create_background_task(self.hass, self._runner(), f"{DOMAIN}_runner_{self.entry_id}")

    async def _wait(self, seconds: float) -> None:
        self._wake.clear()
        try:
            await asyncio.wait_for(self._wake.wait(), timeout=max(0.01, min(seconds, self.TICK)))
        except TimeoutError:
            pass

    async def _runner(self) -> None:
        while not self._closing:
            a = self.state.get("active")
            if a is None:
                if not self.state["queue"]:
                    break
                a = self.state["queue"].pop(0)
                a["started_at"] = dt_util.utcnow().isoformat()
                self.state["active"] = a
                self.state["heartbeat"] = a["started_at"]
                await self._save_now()
                self.hass.bus.async_fire(EVENT, {"type": "run_started", "entry_id": self.entry_id, "run": a["name"]})
                await self._notify("Nawadnianie", f"Start: {a['name']} ({_fmt_dur(a['total'])})", "start")
                self._changed()
            result = await self._run_active(a)
            if self._closing:
                return
            self.state["active"] = None
            self._cmd = None
            self.hass.bus.async_fire(EVENT, {"type": "run_finished", "entry_id": self.entry_id, "run": a["name"], "result": result})
            done = sum(h.get("sec", 0) for h in self.state["history"] if h.get("run_id") == a["id"])
            liters = round(sum(h.get("l", 0) for h in self.state["history"] if h.get("run_id") == a["id"]), 1)
            if result == "ok":
                await self._notify("Nawadnianie zakończone", f"{a['name']}: {_fmt_dur(done)}" + (f", {liters:g} l" if liters else ""), "finish")
            await self._save_now()
            self._changed()

    async def _run_active(self, a: dict) -> str:
        steps = a["steps"]
        delay = self.settings["zone_delay_seconds"]
        while a["step_index"] < len(steps):
            if self._cmd == "stop":
                return "stopped"
            step = steps[a["step_index"]]
            zone = self.zone(step["zone_id"])
            if not zone or not zone["entity"]:
                a["step_index"] += 1
                continue
            # soak: wait until this zone's previous cycle had time to sink in
            last = _parse(a["zone_last_end"].get(zone["id"]))
            if step["cycle"] > 1 and last and a.get("step_remaining") is None:
                until = last + timedelta(seconds=step["soak"])
                if until > dt_util.utcnow():
                    a["phase"], a["phase_until"] = "soaking", until.isoformat()
                    await self._save_now()
                    self._changed()
                    res = await self._sleep_until(until, a)
                    if res == "stop":
                        return "stopped"
                    if res == "skip":
                        a["step_index"] += 1
                        a["phase"], a["phase_until"] = None, None
                        continue
            res = await self._water(a, zone, step)
            if res == "stop":
                return "stopped"
            a["zone_last_end"][zone["id"]] = dt_util.utcnow().isoformat()
            a["step_index"] += 1
            a["step_remaining"] = None
            a["phase"], a["phase_until"] = None, None
            await self._save_now()
            self._changed()
            if a["step_index"] < len(steps) and delay > 0 and self._cmd != "stop":
                until = dt_util.utcnow() + timedelta(seconds=delay)
                a["phase"], a["phase_until"] = "delay", until.isoformat()
                self._changed()
                if await self._sleep_until(until, a) == "stop":
                    return "stopped"
                a["phase"], a["phase_until"] = None, None
        return "ok"

    async def _sleep_until(self, until: datetime, a: dict) -> str | None:
        while True:
            if self._cmd == "stop":
                return "stop"
            if self._cmd == "skip":
                self._cmd = None
                return "skip"
            left = (until - dt_util.utcnow()).total_seconds()
            if left <= 0:
                return None
            if a.get("paused"):
                t0 = dt_util.utcnow()
                await self._wait(self.TICK)
                until += dt_util.utcnow() - t0
                continue
            await self._wait(left)

    async def _water(self, a: dict, zone: dict, step: dict) -> str | None:
        ent = zone["entity"]
        seconds = min(step["seconds"], zone["max_minutes"] * 60)
        remaining = a.get("step_remaining") or seconds
        a["step_remaining"] = remaining
        rec = {"type": "step", "zone": zone["id"], "run": a["name"], "run_id": a["id"], "src": a["source"],
               "t": dt_util.utcnow().isoformat(), "planned": round(seconds), "sec": 0, "l": 0.0, "status": "ok",
               "cycle": step["cycle"], "cycles": step["cycles"]}
        watered = 0.0
        meter0 = self._meter()
        result: str | None = None
        while True:
            if not await self._valve(ent, True):
                rec["status"] = "error"
                await self._notify_error(f"{zone['name']}: zawór się nie otworzył ({ent})")
                await self._valve(ent, False)
                break
            opened = dt_util.utcnow()
            end = opened + timedelta(seconds=remaining)
            a.update(phase="watering", phase_until=end.isoformat(), paused=False, paused_remaining=None)
            await self._save_now()
            self.hass.bus.async_fire(EVENT, {"type": "zone_started", "entry_id": self.entry_id, "zone": zone["name"], "seconds": round(remaining)})
            self._changed()
            while True:
                if self._cmd in ("stop", "skip"):
                    break
                if a.get("paused"):
                    break
                left = (end - dt_util.utcnow()).total_seconds()
                if left <= 0:
                    break
                await self._wait(left)
            await self._valve(ent, False)
            watered += (dt_util.utcnow() - opened).total_seconds()
            if a.get("paused") and self._cmd not in ("stop", "skip"):
                remaining = max(0.0, (end - dt_util.utcnow()).total_seconds())
                a.update(phase="paused", paused_remaining=remaining, step_remaining=remaining, phase_until=None)
                await self._save_now()
                self._changed()
                while a.get("paused") and self._cmd not in ("stop", "skip"):
                    await self._wait(self.TICK)
                if self._cmd in ("stop", "skip") or remaining < 5:
                    pass
                else:
                    continue
            if self._cmd == "stop":
                rec["status"] = "stopped"
                result = "stop"
            elif self._cmd == "skip":
                self._cmd = None
                rec["status"] = "skipped"
            a["paused"] = False
            break
        rec["sec"] = round(watered)
        rec["end"] = dt_util.utcnow().isoformat()
        meter1 = self._meter()
        if meter0 is not None and meter1 is not None and meter1 >= meter0:
            rec["l"] = round(meter1 - meter0, 1)
        else:
            rec["l"] = self._estimate_liters(zone, watered)
        if rec["sec"] > 0 or rec["status"] != "ok":
            self._history(rec)
        self.hass.bus.async_fire(EVENT, {"type": "zone_finished", "entry_id": self.entry_id, "zone": zone["name"], "seconds": rec["sec"], "status": rec["status"]})
        return result

    def _history(self, rec: dict) -> None:
        h = self.state["history"]
        h.append(rec)
        if len(h) > HISTORY_MAX:
            del h[: len(h) - HISTORY_MAX]
        if rec.get("type") == "step" and rec.get("sec"):
            t = self.state["totals"].setdefault(rec["zone"], {"sec": 0, "l": 0.0})
            t["sec"] += rec["sec"]
            t["l"] = round(t["l"] + rec.get("l", 0), 1)
            self.state["water_total"] = round(self.state["water_total"] + rec.get("l", 0), 1)

    # ------------------------------------------------------------ restart safety

    def _resume_check(self) -> None:
        a = self.state.get("active")
        if not a:
            return
        now = dt_util.utcnow()
        last = _parse(self.state.get("stopped_at")) or _parse(self.state.get("heartbeat")) or _parse(a.get("started_at")) or now
        gap = (now - last).total_seconds()
        ok = self.settings["resume_after_restart"] and gap <= self.settings["resume_max_minutes"] * 60
        steps = a.get("steps") or []
        i = a.get("step_index", 0)
        if not ok:
            if i < len(steps) and a.get("phase") == "watering":
                z = self.zone(steps[i]["zone_id"])
                self._history({"type": "step", "zone": steps[i]["zone_id"], "run": a["name"], "run_id": a["id"], "src": a["source"],
                               "t": a.get("phase_until"), "sec": 0, "l": 0.0, "status": "interrupted"})
                _LOGGER.warning("Run %s interrupted by restart (%s s down), not resuming", a["name"], int(gap))
                if z:
                    self._owned.discard(z["entity"])
            self.state["active"] = None
            self.state["queue"] = []
            self.hass.async_create_task(self._notify_error(f"{a['name']}: przerwane przez restart Home Assistanta ({int(gap // 60)} min przerwy) – nie wznawiam"))
            return
        if a.get("phase") == "watering" and i < len(steps):
            end = _parse(a.get("phase_until"))
            left = (end - now).total_seconds() if end and not a.get("paused") else (a.get("paused_remaining") or 0)
            if left > 15:
                a["step_remaining"] = left
            else:
                a["step_index"] = i + 1
                a["step_remaining"] = None
        a["phase"], a["phase_until"] = None, None
        _LOGGER.info("Resuming run %s after restart", a["name"])

    # ------------------------------------------------------------ weather

    async def _refresh_weather_cb(self, _now: datetime) -> None:
        await self.refresh_weather()

    async def refresh_weather(self) -> dict:
        async with self._weather_lock:
            try:
                self.weather = await evaluate(self.hass, self.settings)
            except Exception:  # noqa: BLE001
                _LOGGER.exception("Weather evaluation failed")
                return self.weather or {"reasons": [], "factor": 100}
            self.state["last_weather"] = self.weather
            self._changed()
            return self.weather

    def would_skip(self) -> bool:
        return self.settings["weather_mode"] in ("auto", "ask") and bool((self.weather or {}).get("reasons"))

    # ------------------------------------------------------------ notifications

    async def _notify(self, title: str, message: str, kind: str, data: dict | None = None) -> None:
        if kind != "ask" and not self.settings.get(f"notify_{kind}", False):
            return
        for target in self.settings["notify_targets"]:
            domain, _, service = target.partition(".")
            if not self.hass.services.has_service(domain, service):
                continue
            payload: dict[str, Any] = {"title": title, "message": message}
            if data:
                payload["data"] = data
            try:
                await self.hass.services.async_call(domain, service, payload, blocking=False)
            except Exception as err:  # noqa: BLE001
                _LOGGER.warning("Notify %s failed: %s", target, err)

    async def _notify_error(self, message: str, critical: bool = False) -> None:
        _LOGGER.error(message)
        self.hass.bus.async_fire(EVENT, {"type": "error", "entry_id": self.entry_id, "message": message})
        data = {"push": {"sound": {"name": "default", "critical": 1, "volume": 1.0}}, "ttl": 0, "priority": "high"} if critical else None
        await self._notify("Nawadnianie – problem", message, "error", data)

    async def _clear_notification(self, token: str) -> None:
        for target in self.settings["notify_targets"]:
            domain, _, service = target.partition(".")
            if service.startswith("mobile_app") and self.hass.services.has_service(domain, service):
                try:
                    await self.hass.services.async_call(domain, service, {"message": "clear_notification", "data": {"tag": f"nawadnianie_{token}"}}, blocking=False)
                except Exception:  # noqa: BLE001
                    pass

    # ------------------------------------------------------------ commands (card, services, entities)

    def _wake_runner(self) -> None:
        self._wake.set()

    def run_program(self, program_id: str, now: bool = False) -> bool:
        p = self.program(program_id)
        if not p:
            return False
        items = [(z, pz["minutes"] * 60) for pz in p["zones"] if (z := self.zone(pz["zone_id"])) and z["enabled"] and z["entity"]]
        steps = build_steps(items)
        if not steps:
            return False
        if now:
            self.stop(clear_queue=False)
        self._enqueue(self._make_run(p["name"], steps, "manual", p["id"]), now_first=now)
        return True

    def run_zones(self, items: list[tuple[str, float]], name: str | None = None, now: bool = False) -> bool:
        pairs = [(z, float(m) * 60) for zid, m in items if (z := self.zone(zid)) and z["entity"]]
        steps = build_steps(pairs)
        if not steps:
            return False
        if name is None:
            name = pairs[0][0]["name"] if len(pairs) == 1 else "Sekcje ręcznie"
        if now:
            self.stop(clear_queue=False)
        self._enqueue(self._make_run(name, steps, "manual"), now_first=now)
        return True

    def stop(self, clear_queue: bool = True) -> None:
        if clear_queue:
            self.state["queue"].clear()
        if self.state.get("active"):
            self._cmd = "stop"
        self._wake_runner()
        self._save()
        self._changed()

    def pause(self) -> None:
        a = self.state.get("active")
        if a and not a.get("paused"):
            a["paused"] = True
            self._wake_runner()
            self._changed()

    def resume(self) -> None:
        a = self.state.get("active")
        if a and a.get("paused"):
            a["paused"] = False
            self._wake_runner()
            self._changed()

    def skip_step(self) -> None:
        if self.state.get("active"):
            self._cmd = "skip"
            a = self.state["active"]
            a["paused"] = False
            self._wake_runner()

    async def set_rain_delay(self, hours: float) -> None:
        self.state["rain_delay_until"] = (dt_util.utcnow() + timedelta(hours=float(hours))).isoformat() if hours > 0 else None
        await self._save_now()
        self._changed()

    def toggle_skip_next(self, program_id: str) -> bool | None:
        p = self.program(program_id)
        if not p:
            return None
        for occ in occurrences(p, dt_util.now(), limit=1):
            key = slot_key(p["id"], occ)
            if key in self.state["skip_slots"]:
                self.state["skip_slots"].remove(key)
                res = False
            else:
                self.state["skip_slots"].append(key)
                res = True
            self._save()
            self._changed()
            return res
        return None

    def toggle_skip_slot(self, program_id: str, at: str) -> bool | None:
        """Skip / restore one particular future start of a program."""
        p = self.program(program_id)
        t = _parse(at)
        if not p or t is None:
            return None
        key = slot_key(p["id"], dt_util.as_local(t))
        if key in self.state["skip_slots"]:
            self.state["skip_slots"].remove(key)
            res = False
        else:
            self.state["skip_slots"].append(key)
            res = True
        self._save()
        self._changed()
        return res

    def week_plan(self, days: int = 7) -> list[dict]:
        """Every planned start in the next `days` days (enabled programs)."""
        now = dt_util.now()
        end = now + timedelta(days=days)
        delay = self.rain_delay_until
        out = []
        for p in self.config["programs"]:
            if not p["enabled"]:
                continue
            for occ in occurrences(p, now, days=days, limit=60):
                if occ > end:
                    break
                key = slot_key(p["id"], occ)
                out.append({"program_id": p["id"], "name": p["name"], "at": occ.isoformat(),
                            "minutes": round(sum(z["minutes"] for z in p["zones"]), 1),
                            "skipped": key in self.state["skip_slots"], "delayed": bool(delay and occ < delay)})
        out.sort(key=lambda r: r["at"])
        return out

    async def set_settings(self, data: dict) -> dict:
        old_entities = (self.settings.get("weather_entity"), self.settings.get("rain_sensor"))
        self.config["settings"] = normalize_settings(data, self.settings)
        await self._save_config()
        if old_entities != (self.settings.get("weather_entity"), self.settings.get("rain_sensor")):
            self.hass.async_create_task(self.refresh_weather())
        self._changed()
        return self.settings

    async def save_zone(self, data: dict) -> dict:
        existing = self.zone(data.get("id", "")) if data.get("id") else None
        z = normalize_zone(data, existing)
        if existing:
            self.config["zones"][self.config["zones"].index(existing)] = z
        else:
            self.config["zones"].append(z)
        await self._save_config()
        self._track_zone_entities()
        async_dispatcher_send(self.hass, signal_structure(self.entry_id))
        self._changed()
        return z

    async def delete_zone(self, zone_id: str) -> None:
        z = self.zone(zone_id)
        if not z:
            return
        self.config["zones"].remove(z)
        for p in self.config["programs"]:
            p["zones"] = [pz for pz in p["zones"] if pz["zone_id"] != zone_id]
        await self._save_config()
        self._track_zone_entities()
        async_dispatcher_send(self.hass, signal_structure(self.entry_id))
        self._changed()

    async def save_program(self, data: dict) -> dict:
        existing = self.program(data.get("id", "")) if data.get("id") else None
        p = normalize_program(data, {z["id"] for z in self.config["zones"]}, existing)
        if existing:
            self.config["programs"][self.config["programs"].index(existing)] = p
        else:
            self.config["programs"].append(p)
        await self._save_config()
        async_dispatcher_send(self.hass, signal_structure(self.entry_id))
        self._changed()
        return p

    async def delete_program(self, program_id: str) -> None:
        p = self.program(program_id)
        if p:
            self.config["programs"].remove(p)
            await self._save_config()
            async_dispatcher_send(self.hass, signal_structure(self.entry_id))
            self._changed()

    async def set_program_enabled(self, program_id: str, enabled: bool) -> None:
        p = self.program(program_id)
        if p:
            p["enabled"] = bool(enabled)
            await self._save_config()
            self._changed()

    async def set_enabled(self, enabled: bool) -> None:
        self.settings["enabled"] = bool(enabled)
        await self._save_config()
        self._changed()

    async def set_weather_mode(self, mode: str) -> None:
        await self.set_settings({"weather_mode": mode})

    # ------------------------------------------------------------ snapshot for the card

    def snapshot(self) -> dict:
        now = dt_util.utcnow()
        a = self.state.get("active")
        active = None
        if a:
            steps = a.get("steps") or []
            i = a.get("step_index", 0)
            cur = steps[i] if i < len(steps) else None
            active = {k: a.get(k) for k in ("id", "name", "source", "program_id", "phase", "phase_until", "paused", "paused_remaining", "step_index", "started_at", "total", "note")}
            active["steps"] = steps
            active["zone_id"] = cur["zone_id"] if cur else None
            active["step"] = cur
            active["remaining"] = round(self.remaining_seconds())
        local_today = dt_util.now().date()
        days: dict[str, dict] = {}
        for h in self.state["history"]:
            if h.get("type") != "step" or not h.get("t"):
                continue
            t = _parse(h["t"])
            if not t:
                continue
            d = dt_util.as_local(t).date()
            if (local_today - d).days > 30:
                continue
            day = days.setdefault(d.isoformat(), {"sec": 0, "l": 0.0, "zones": {}})
            day["sec"] += h.get("sec", 0)
            day["l"] = round(day["l"] + h.get("l", 0), 1)
            day["zones"][h["zone"]] = day["zones"].get(h["zone"], 0) + h.get("sec", 0)
        last_by_zone: dict[str, dict] = {}
        for h in reversed(self.state["history"]):
            if h.get("type") == "step" and h.get("sec") and h["zone"] not in last_by_zone:
                last_by_zone[h["zone"]] = {"t": h.get("end") or h.get("t"), "sec": h["sec"], "l": h.get("l", 0)}
        return {
            "version": VERSION,
            "entry_id": self.entry_id,
            "title": self.entry.title,
            "now": now.isoformat(),
            "status": self.status,
            "config": self.config,
            "active": active,
            "queue": [{"id": q["id"], "name": q["name"], "total": q.get("total", 0)} for q in self.state["queue"]],
            "rain_delay_until": self.rain_delay_until.isoformat() if self.rain_delay_until else None,
            "pending": self.state["pending"],
            "weather": self.weather,
            "would_skip": self.would_skip(),
            "next_runs": self.next_runs(),
            "history": self.state["history"][-60:],
            "days": days,
            "last_by_zone": last_by_zone,
            "totals": self.state["totals"],
            "water_total": self.state["water_total"],
            "schedules": {p["id"]: describe_schedule(p) for p in self.config["programs"]},
            "week": self.week_plan(),
            "notify_services": sorted(f"notify.{s}" for s in self.hass.services.async_services().get("notify", {}) if s not in ("send_message", "persistent_notification")),
        }
