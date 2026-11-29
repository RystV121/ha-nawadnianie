"""Constants for the Nawadnianie (irrigation controller) integration."""

from __future__ import annotations

DOMAIN = "nawadnianie"
VERSION = "1.0.0"

STORAGE_VERSION = 1
CONFIG_STORE = "nawadnianie.{}"
STATE_STORE = "nawadnianie.{}.state"

PLATFORMS = ["binary_sensor", "button", "select", "sensor", "switch"]

FRONTEND_URL = "/nawadnianie_static"
CARD_FILE = "nawadnianie-card.js"

EVENT = "nawadnianie_event"
NOTIFY_ACTION_PREFIX = "NAWADNIANIE_"

# controller status values (sensor state + card)
ST_IDLE = "idle"
ST_WATERING = "watering"
ST_SOAKING = "soaking"
ST_PAUSED = "paused"
ST_DELAY = "delay"  # between zones
ST_RAIN_DELAY = "rain_delay"
ST_DISABLED = "disabled"

WEATHER_MODES = ["auto", "ask", "notify", "off"]

ZONE_KINDS = ["lawn", "drip", "flowers", "other"]

DEFAULT_SETTINGS: dict = {
    "enabled": True,
    # data sources (all optional)
    "weather_entity": "",
    "rain_sensor": "",
    "temperature_sensor": "",
    "rain_today_sensor": "",
    "wind_sensor": "",
    "water_meter": "",
    # what to do with weather
    "weather_mode": "auto",  # auto = skip by itself, ask = push with buttons, notify = only inform, off
    "rain_probability": 70,  # % in the forecast window
    "rain_amount_mm": 3.0,  # mm in the forecast window
    "forecast_hours": 12,
    "rain_today_mm": 5.0,  # mm already fallen today (station / rain gauge)
    "freeze_temp": 4.0,  # °C, below = no watering
    "wind_max": 0.0,  # km/h, 0 = ignore
    "ask_lead_minutes": 60,
    "ask_default": "water",  # what happens if nobody answers: water / skip
    # temperature based run time adjustment
    "adjust_enabled": True,
    "adjust_base_temp": 22.0,
    "adjust_percent_per_degree": 4.0,
    "adjust_min": 50,
    "adjust_max": 150,
    # running
    "zone_delay_seconds": 5,
    "resume_after_restart": True,
    "resume_max_minutes": 30,
    "external_max_minutes": 0,  # 0 = use the zone's max_minutes for valves opened outside the controller
    # notifications
    "notify_targets": [],
    "notify_start": False,
    "notify_finish": True,
    "notify_skip": True,
    "notify_error": True,
}

DEFAULT_ZONE: dict = {
    "name": "Sekcja",
    "entity": "",
    "kind": "lawn",
    "icon": "",
    "enabled": True,
    "flow_lpm": 0.0,  # litres per minute (estimate when there is no water meter)
    "max_minutes": 60,  # hard safety limit for one opening
    "manual_minutes": 10,
    "cycle_soak": False,
    "cycle_minutes": 10,
    "soak_minutes": 20,
    "weather_adjust": True,
    "moisture_entity": "",
    "moisture_max": 0.0,  # skip the zone when soil moisture >= this (0 = off)
}

DEFAULT_PROGRAM: dict = {
    "name": "Program",
    "enabled": True,
    "start_times": ["05:00"],
    "schedule": {"mode": "weekdays", "days": [0, 1, 2, 3, 4, 5, 6]},
    "months": [],  # empty = all year
    "zones": [],  # [{"zone_id": .., "minutes": ..}]
    "weather_skip": True,
    "weather_adjust": True,
}

HISTORY_MAX = 400
