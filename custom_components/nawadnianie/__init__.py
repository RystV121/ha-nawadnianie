"""Nawadnianie – irrigation controller for Home Assistant."""

from __future__ import annotations

import logging
from pathlib import Path

import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, ServiceCall, callback
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.typing import ConfigType

from .const import CARD_FILE, DOMAIN, FRONTEND_URL, PLATFORMS, VERSION
from .engine import Controller

_LOGGER = logging.getLogger(__name__)

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)

type NawadnianieConfigEntry = ConfigEntry[Controller]


def _controllers(hass: HomeAssistant) -> dict[str, Controller]:
    return hass.data.setdefault(DOMAIN, {})


def _get(hass: HomeAssistant, entry_id: str | None) -> Controller:
    ctrls = _controllers(hass)
    if entry_id:
        if entry_id in ctrls:
            return ctrls[entry_id]
        raise ServiceValidationError(f"Nie ma sterownika nawadniania {entry_id}")
    if not ctrls:
        raise ServiceValidationError("Brak skonfigurowanego sterownika nawadniania")
    return next(iter(ctrls.values()))


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Register the card, the services and the websocket API once."""
    _controllers(hass)
    path = Path(__file__).parent / "frontend"
    try:
        await hass.http.async_register_static_paths([StaticPathConfig(FRONTEND_URL, str(path), True)])
        from homeassistant.components.frontend import add_extra_js_url

        add_extra_js_url(hass, f"{FRONTEND_URL}/{CARD_FILE}?v={VERSION}")
    except Exception as err:  # noqa: BLE001 - http may be missing in tests
        _LOGGER.debug("Card not registered: %s", err)
    _register_services(hass)
    for fn in (ws_entries, ws_subscribe, ws_save, ws_delete, ws_command):
        websocket_api.async_register_command(hass, fn)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: NawadnianieConfigEntry) -> bool:
    ctrl = Controller(hass, entry)
    await ctrl.async_setup()
    entry.runtime_data = ctrl
    _controllers(hass)[entry.entry_id] = ctrl
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: NawadnianieConfigEntry) -> bool:
    ok = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if ok:
        ctrl = _controllers(hass).pop(entry.entry_id, None)
        if ctrl:
            await ctrl.async_unload()
    return ok


async def async_remove_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    from homeassistant.helpers.storage import Store

    from .const import CONFIG_STORE, STATE_STORE, STORAGE_VERSION

    for key in (CONFIG_STORE, STATE_STORE):
        await Store(hass, STORAGE_VERSION, key.format(entry.entry_id)).async_remove()


# ---------------------------------------------------------------- services

ENTRY = vol.Optional("entry_id")


def _register_services(hass: HomeAssistant) -> None:
    if hass.services.has_service(DOMAIN, "stop"):
        return

    async def run_program(call: ServiceCall) -> None:
        c = _get(hass, call.data.get("entry_id"))
        p = c.find_program(call.data["program"])
        if not p:
            raise ServiceValidationError(f"Nie znam programu {call.data['program']}")
        c.run_program(p["id"], now=call.data.get("now", False))

    async def run_zone(call: ServiceCall) -> None:
        c = _get(hass, call.data.get("entry_id"))
        z = c.find_zone(call.data["zone"])
        if not z:
            raise ServiceValidationError(f"Nie znam sekcji {call.data['zone']}")
        c.run_zones([(z["id"], call.data.get("minutes") or z["manual_minutes"])], now=call.data.get("now", False))

    async def simple(call: ServiceCall) -> None:
        c = _get(hass, call.data.get("entry_id"))
        svc = call.service
        if svc == "stop":
            c.stop()
        elif svc == "pause":
            c.pause()
        elif svc == "resume":
            c.resume()
        elif svc == "skip_zone":
            c.skip_step()
        elif svc == "rain_delay":
            await c.set_rain_delay(call.data.get("hours", 24))
        elif svc == "clear_rain_delay":
            await c.set_rain_delay(0)
        elif svc == "refresh_weather":
            await c.refresh_weather()

    hass.services.async_register(DOMAIN, "run_program", run_program, vol.Schema(
        {ENTRY: cv.string, vol.Required("program"): cv.string, vol.Optional("now", default=False): cv.boolean}))
    hass.services.async_register(DOMAIN, "run_zone", run_zone, vol.Schema(
        {ENTRY: cv.string, vol.Required("zone"): cv.string, vol.Optional("minutes"): vol.All(vol.Coerce(float), vol.Range(min=0.5, max=600)),
         vol.Optional("now", default=False): cv.boolean}))
    base = vol.Schema({ENTRY: cv.string})
    for name in ("stop", "pause", "resume", "skip_zone", "clear_rain_delay", "refresh_weather"):
        hass.services.async_register(DOMAIN, name, simple, base)
    hass.services.async_register(DOMAIN, "rain_delay", simple, vol.Schema(
        {ENTRY: cv.string, vol.Optional("hours", default=24): vol.All(vol.Coerce(float), vol.Range(min=0, max=24 * 30))}))


# ---------------------------------------------------------------- websocket API for the card


@websocket_api.websocket_command({vol.Required("type"): "nawadnianie/entries"})
@callback
def ws_entries(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    connection.send_result(msg["id"], [{"entry_id": c.entry_id, "title": c.entry.title} for c in _controllers(hass).values()])


@websocket_api.websocket_command({vol.Required("type"): "nawadnianie/subscribe", vol.Optional("entry_id"): str})
@callback
def ws_subscribe(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    try:
        ctrl = _get(hass, msg.get("entry_id"))
    except ServiceValidationError as err:
        connection.send_error(msg["id"], "not_found", str(err))
        return
    pending = {"handle": None}

    @callback
    def push() -> None:
        connection.send_message(websocket_api.event_message(msg["id"], ctrl.snapshot()))

    @callback
    def changed() -> None:
        # coalesce bursts of changes into one message
        if pending["handle"] is None:
            def fire() -> None:
                pending["handle"] = None
                push()
            pending["handle"] = hass.loop.call_later(0.15, fire)

    unsub = ctrl.add_listener(changed)

    @callback
    def cancel() -> None:
        unsub()
        if pending["handle"]:
            pending["handle"].cancel()

    connection.subscriptions[msg["id"]] = cancel
    connection.send_result(msg["id"])
    push()


@websocket_api.websocket_command({
    vol.Required("type"): "nawadnianie/save",
    vol.Optional("entry_id"): str,
    vol.Required("kind"): vol.In(["zone", "program", "settings"]),
    vol.Required("data"): dict,
})
@websocket_api.async_response
async def ws_save(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    ctrl = _get(hass, msg.get("entry_id"))
    kind, data = msg["kind"], msg["data"]
    if kind == "zone":
        res = await ctrl.save_zone(data)
    elif kind == "program":
        res = await ctrl.save_program(data)
    else:
        res = await ctrl.set_settings(data)
    connection.send_result(msg["id"], res)


@websocket_api.websocket_command({
    vol.Required("type"): "nawadnianie/delete",
    vol.Optional("entry_id"): str,
    vol.Required("kind"): vol.In(["zone", "program"]),
    vol.Required("id"): str,
})
@websocket_api.async_response
async def ws_delete(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    ctrl = _get(hass, msg.get("entry_id"))
    if msg["kind"] == "zone":
        await ctrl.delete_zone(msg["id"])
    else:
        await ctrl.delete_program(msg["id"])
    connection.send_result(msg["id"], True)


@websocket_api.websocket_command({
    vol.Required("type"): "nawadnianie/command",
    vol.Optional("entry_id"): str,
    vol.Required("command"): str,
    vol.Optional("program_id"): str,
    vol.Optional("zone_id"): str,
    vol.Optional("zones"): list,
    vol.Optional("minutes"): vol.Coerce(float),
    vol.Optional("hours"): vol.Coerce(float),
    vol.Optional("token"): str,
    vol.Optional("decision"): str,
    vol.Optional("enabled"): bool,
    vol.Optional("mode"): str,
    vol.Optional("now"): bool,
    vol.Optional("at"): str,
})
@websocket_api.async_response
async def ws_command(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    ctrl = _get(hass, msg.get("entry_id"))
    cmd = msg["command"]
    now = bool(msg.get("now"))
    res: object = True
    if cmd == "run_program":
        res = ctrl.run_program(msg.get("program_id", ""), now=now)
    elif cmd == "run_zone":
        z = ctrl.zone(msg.get("zone_id", ""))
        res = bool(z) and ctrl.run_zones([(z["id"], msg.get("minutes") or z["manual_minutes"])], now=now)
    elif cmd == "run_zones":
        res = ctrl.run_zones([(i.get("zone_id"), i.get("minutes", 10)) for i in msg.get("zones") or []], now=now)
    elif cmd == "stop":
        ctrl.stop()
    elif cmd == "pause":
        ctrl.pause()
    elif cmd == "resume":
        ctrl.resume()
    elif cmd == "skip_zone":
        ctrl.skip_step()
    elif cmd == "rain_delay":
        await ctrl.set_rain_delay(msg.get("hours", 24))
    elif cmd == "clear_rain_delay":
        await ctrl.set_rain_delay(0)
    elif cmd == "answer":
        res = await ctrl.answer(msg.get("token", ""), msg.get("decision", "water"))
    elif cmd == "skip_next":
        res = ctrl.toggle_skip_next(msg.get("program_id", ""))
    elif cmd == "skip_slot":
        res = ctrl.toggle_skip_slot(msg.get("program_id", ""), msg.get("at", ""))
    elif cmd == "set_enabled":
        await ctrl.set_enabled(msg.get("enabled", True))
    elif cmd == "set_program_enabled":
        await ctrl.set_program_enabled(msg.get("program_id", ""), msg.get("enabled", True))
    elif cmd == "set_mode":
        await ctrl.set_weather_mode(msg.get("mode", "auto"))
    elif cmd == "refresh_weather":
        await ctrl.refresh_weather()
    else:
        connection.send_error(msg["id"], "unknown_command", cmd)
        return
    connection.send_result(msg["id"], res)
