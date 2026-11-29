"""Config flow: name, valves, weather source. Everything else is edited in the card."""

from __future__ import annotations

from typing import Any

import voluptuous as vol

from homeassistant.config_entries import ConfigEntry, ConfigFlow, ConfigFlowResult, OptionsFlow
from homeassistant.core import callback
from homeassistant.helpers import selector

from .const import DOMAIN

VALVE_DOMAINS = ["switch", "valve", "light", "input_boolean"]


def _notify_options(hass) -> list[str]:
    return sorted(f"notify.{s}" for s in hass.services.async_services().get("notify", {}) if s not in ("send_message", "persistent_notification"))


class NawadnianieConfigFlow(ConfigFlow, domain=DOMAIN):
    VERSION = 1

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        if user_input is not None:
            return self.async_create_entry(title=user_input.get("name") or "Nawadnianie", data=user_input)
        schema = vol.Schema({
            vol.Required("name", default="Nawadnianie"): str,
            vol.Optional("valves", default=[]): selector.EntitySelector(selector.EntitySelectorConfig(domain=VALVE_DOMAINS, multiple=True)),
            vol.Optional("weather_entity"): selector.EntitySelector(selector.EntitySelectorConfig(domain="weather")),
            vol.Optional("rain_sensor"): selector.EntitySelector(selector.EntitySelectorConfig(domain=["binary_sensor", "sensor"])),
        })
        return self.async_show_form(step_id="user", data_schema=schema)

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        return NawadnianieOptionsFlow()


class NawadnianieOptionsFlow(OptionsFlow):
    """Sources and notifications (same values as in the card's settings tab)."""

    async def async_step_init(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        ctrl = self.config_entry.runtime_data
        s = ctrl.settings
        if user_input is not None:
            data = {k: user_input.get(k, "") or "" for k in (
                "weather_entity", "rain_sensor", "temperature_sensor", "rain_today_sensor", "wind_sensor", "water_meter")}
            data["notify_targets"] = user_input.get("notify_targets") or []
            data["weather_mode"] = user_input.get("weather_mode", s["weather_mode"])
            await ctrl.set_settings(data)
            for ent in user_input.get("add_valves") or []:
                if not any(z["entity"] == ent for z in ctrl.config["zones"]):
                    st = self.hass.states.get(ent)
                    await ctrl.save_zone({"name": (st.attributes.get("friendly_name") if st else ent), "entity": ent})
            return self.async_create_entry(data={})

        def ent(key: str, domain) -> tuple:
            sel = selector.EntitySelector(selector.EntitySelectorConfig(domain=domain))
            return (vol.Optional(key, description={"suggested_value": s.get(key) or None}), sel)

        fields = dict([
            ent("weather_entity", "weather"),
            ent("rain_sensor", ["binary_sensor", "sensor"]),
            ent("temperature_sensor", "sensor"),
            ent("rain_today_sensor", "sensor"),
            ent("wind_sensor", "sensor"),
            ent("water_meter", "sensor"),
        ])
        fields[vol.Optional("weather_mode", default=s["weather_mode"])] = selector.SelectSelector(selector.SelectSelectorConfig(
            options=["auto", "ask", "notify", "off"], translation_key="weather_mode", mode=selector.SelectSelectorMode.LIST))
        fields[vol.Optional("notify_targets", default=s["notify_targets"])] = selector.SelectSelector(selector.SelectSelectorConfig(
            options=_notify_options(self.hass) or s["notify_targets"] or ["notify.notify"], multiple=True, custom_value=True))
        fields[vol.Optional("add_valves", default=[])] = selector.EntitySelector(selector.EntitySelectorConfig(domain=VALVE_DOMAINS, multiple=True))
        return self.async_show_form(step_id="init", data_schema=vol.Schema(fields))
