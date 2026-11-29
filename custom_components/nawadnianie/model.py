"""Pure logic: data validation, schedules and run plans (no Home Assistant imports)."""

from __future__ import annotations

from copy import deepcopy
from datetime import date, datetime, time, timedelta
import re
import uuid

from .const import DEFAULT_PROGRAM, DEFAULT_SETTINGS, DEFAULT_ZONE, WEATHER_MODES, ZONE_KINDS

_TIME_RE = re.compile(r"^([01]?\d|2[0-3]):([0-5]\d)$")


def new_id() -> str:
    return uuid.uuid4().hex[:8]


def _num(value, default, lo=None, hi=None, integer=False):
    try:
        v = float(value)
    except (TypeError, ValueError):
        v = float(default)
    if lo is not None:
        v = max(lo, v)
    if hi is not None:
        v = min(hi, v)
    return int(round(v)) if integer else round(v, 2)


def _bool(value, default=False) -> bool:
    if value is None:
        return default
    if isinstance(value, str):
        return value.lower() in ("1", "true", "on", "yes", "tak")
    return bool(value)


def _str(value, default="") -> str:
    return default if value is None else str(value).strip()


def parse_time(value: str) -> time | None:
    m = _TIME_RE.match(str(value).strip())
    if not m:
        return None
    return time(int(m.group(1)), int(m.group(2)))


# ---------------------------------------------------------------- normalisation


def normalize_zone(data: dict, existing: dict | None = None) -> dict:
    base = deepcopy(existing or DEFAULT_ZONE)
    for k, v in DEFAULT_ZONE.items():
        base.setdefault(k, deepcopy(v))
    src = {**base, **(data or {})}
    z = {
        "id": _str(src.get("id")) or new_id(),
        "name": _str(src.get("name"), "Sekcja") or "Sekcja",
        "entity": _str(src.get("entity")),
        "kind": src.get("kind") if src.get("kind") in ZONE_KINDS else "other",
        "icon": _str(src.get("icon")),
        "enabled": _bool(src.get("enabled"), True),
        "flow_lpm": _num(src.get("flow_lpm"), 0, 0, 1000),
        "max_minutes": _num(src.get("max_minutes"), 60, 1, 600, True),
        "manual_minutes": _num(src.get("manual_minutes"), 10, 1, 600, True),
        "cycle_soak": _bool(src.get("cycle_soak")),
        "cycle_minutes": _num(src.get("cycle_minutes"), 10, 1, 240, True),
        "soak_minutes": _num(src.get("soak_minutes"), 20, 1, 480, True),
        "weather_adjust": _bool(src.get("weather_adjust"), True),
        "moisture_entity": _str(src.get("moisture_entity")),
        "moisture_max": _num(src.get("moisture_max"), 0, 0, 100000),
    }
    z["manual_minutes"] = min(z["manual_minutes"], z["max_minutes"])
    return z


def normalize_schedule(s: dict | None) -> dict:
    s = s or {}
    mode = s.get("mode", "weekdays")
    if mode == "interval":
        anchor = _str(s.get("anchor"))
        try:
            date.fromisoformat(anchor)
        except ValueError:
            anchor = date.today().isoformat()
        return {"mode": "interval", "every": _num(s.get("every"), 2, 1, 60, True), "anchor": anchor}
    if mode in ("odd", "even"):
        return {"mode": mode}
    days = sorted({int(d) for d in (s.get("days") or []) if str(d).lstrip("-").isdigit() and 0 <= int(d) <= 6})
    return {"mode": "weekdays", "days": days if days else [0, 1, 2, 3, 4, 5, 6]}


def normalize_program(data: dict, zone_ids: set[str], existing: dict | None = None) -> dict:
    base = deepcopy(existing or DEFAULT_PROGRAM)
    src = {**base, **(data or {})}
    times = []
    for t in src.get("start_times") or []:
        pt = parse_time(t)
        if pt:
            v = pt.strftime("%H:%M")
            if v not in times:
                times.append(v)
    zones = []
    for item in src.get("zones") or []:
        zid = _str((item or {}).get("zone_id"))
        if zid in zone_ids and not any(z["zone_id"] == zid for z in zones):
            zones.append({"zone_id": zid, "minutes": _num(item.get("minutes"), 10, 0.5, 600)})
    months = sorted({int(m) for m in (src.get("months") or []) if str(m).isdigit() and 1 <= int(m) <= 12})
    return {
        "id": _str(src.get("id")) or new_id(),
        "name": _str(src.get("name"), "Program") or "Program",
        "enabled": _bool(src.get("enabled"), True),
        "start_times": sorted(times),
        "schedule": normalize_schedule(src.get("schedule")),
        "months": [] if len(months) == 12 else months,
        "zones": zones,
        "weather_skip": _bool(src.get("weather_skip"), True),
        "weather_adjust": _bool(src.get("weather_adjust"), True),
    }


def normalize_settings(data: dict, existing: dict | None = None) -> dict:
    src = {**DEFAULT_SETTINGS, **(existing or {}), **(data or {})}
    targets = src.get("notify_targets") or []
    if isinstance(targets, str):
        targets = [t for t in re.split(r"[,\s]+", targets) if t]
    targets = [t if t.startswith("notify.") else f"notify.{t}" for t in (str(x).strip() for x in targets) if t]
    return {
        "enabled": _bool(src.get("enabled"), True),
        "weather_entity": _str(src.get("weather_entity")),
        "rain_sensor": _str(src.get("rain_sensor")),
        "temperature_sensor": _str(src.get("temperature_sensor")),
        "rain_today_sensor": _str(src.get("rain_today_sensor")),
        "wind_sensor": _str(src.get("wind_sensor")),
        "water_meter": _str(src.get("water_meter")),
        "weather_mode": src.get("weather_mode") if src.get("weather_mode") in WEATHER_MODES else "auto",
        "rain_probability": _num(src.get("rain_probability"), 70, 0, 100, True),
        "rain_amount_mm": _num(src.get("rain_amount_mm"), 3, 0, 500),
        "forecast_hours": _num(src.get("forecast_hours"), 12, 1, 72, True),
        "rain_today_mm": _num(src.get("rain_today_mm"), 5, 0, 500),
        "freeze_temp": _num(src.get("freeze_temp"), 4, -30, 30),
        "wind_max": _num(src.get("wind_max"), 0, 0, 300),
        "ask_lead_minutes": _num(src.get("ask_lead_minutes"), 60, 5, 720, True),
        "ask_default": "skip" if src.get("ask_default") == "skip" else "water",
        "adjust_enabled": _bool(src.get("adjust_enabled"), True),
        "adjust_base_temp": _num(src.get("adjust_base_temp"), 22, -10, 45),
        "adjust_percent_per_degree": _num(src.get("adjust_percent_per_degree"), 4, 0, 50),
        "adjust_min": _num(src.get("adjust_min"), 50, 0, 100, True),
        "adjust_max": _num(src.get("adjust_max"), 150, 100, 400, True),
        "zone_delay_seconds": _num(src.get("zone_delay_seconds"), 5, 0, 600, True),
        "resume_after_restart": _bool(src.get("resume_after_restart"), True),
        "resume_max_minutes": _num(src.get("resume_max_minutes"), 30, 1, 720, True),
        "external_max_minutes": _num(src.get("external_max_minutes"), 0, 0, 600, True),
        "notify_targets": targets,
        "notify_start": _bool(src.get("notify_start")),
        "notify_finish": _bool(src.get("notify_finish"), True),
        "notify_skip": _bool(src.get("notify_skip"), True),
        "notify_error": _bool(src.get("notify_error"), True),
    }


def normalize_config(data: dict | None) -> dict:
    data = data or {}
    zones = [normalize_zone(z) for z in data.get("zones") or []]
    ids = {z["id"] for z in zones}
    programs = [normalize_program(p, ids) for p in data.get("programs") or []]
    return {"zones": zones, "programs": programs, "settings": normalize_settings(data.get("settings") or {})}


# ---------------------------------------------------------------- schedules


def runs_on(program: dict, day: date) -> bool:
    if program.get("months") and day.month not in program["months"]:
        return False
    s = program.get("schedule") or {}
    mode = s.get("mode")
    if mode == "interval":
        try:
            anchor = date.fromisoformat(s.get("anchor"))
        except (TypeError, ValueError):
            return False
        return (day - anchor).days % max(1, int(s.get("every", 1))) == 0
    if mode == "odd":
        return day.day % 2 == 1
    if mode == "even":
        return day.day % 2 == 0
    return day.weekday() in (s.get("days") or [])


def occurrences(program: dict, after: datetime, days: int = 60, limit: int = 5) -> list[datetime]:
    """Next start datetimes (aware, same tz as `after`) strictly after `after`."""
    out: list[datetime] = []
    if not program.get("start_times") or not program.get("zones"):
        return out
    tz = after.tzinfo
    for i in range(days + 1):
        d = after.date() + timedelta(days=i)
        if not runs_on(program, d):
            continue
        for t in program["start_times"]:
            pt = parse_time(t)
            if pt is None:
                continue
            dt = datetime.combine(d, pt, tzinfo=tz)
            if dt > after:
                out.append(dt)
                if len(out) >= limit:
                    return out
    return out


def slot_key(program_id: str, dt: datetime) -> str:
    return f"{program_id}@{dt.strftime('%Y-%m-%dT%H:%M')}"


# ---------------------------------------------------------------- plans


def build_steps(items: list[tuple[dict, float]]) -> list[dict]:
    """Turn [(zone, seconds)] into ordered steps.

    Zones with cycle & soak are split into chunks; chunks are interleaved
    round-robin with the other zones so the soak time is used by them.
    Each step: {zone_id, seconds, cycle, cycles, soak}.
    """
    queues: list[list[dict]] = []
    for zone, seconds in items:
        seconds = int(round(seconds))
        if seconds < 10:
            continue
        if zone.get("cycle_soak") and seconds > zone["cycle_minutes"] * 60:
            chunk = zone["cycle_minutes"] * 60
            n = -(-seconds // chunk)  # ceil
            base = seconds // n
            parts = [base] * n
            parts[-1] += seconds - base * n
            queues.append([
                {"zone_id": zone["id"], "seconds": p, "cycle": i + 1, "cycles": n, "soak": zone["soak_minutes"] * 60}
                for i, p in enumerate(parts)
            ])
        else:
            queues.append([{"zone_id": zone["id"], "seconds": seconds, "cycle": 1, "cycles": 1, "soak": 0}])
    steps: list[dict] = []
    while any(queues):
        for q in queues:
            if q:
                steps.append(q.pop(0))
    return steps


def adjust_factor(settings: dict, temp_max: float | None) -> int:
    if not settings.get("adjust_enabled") or temp_max is None:
        return 100
    f = 100 + (temp_max - settings["adjust_base_temp"]) * settings["adjust_percent_per_degree"]
    return int(round(max(settings["adjust_min"], min(settings["adjust_max"], f))))


def describe_schedule(program: dict) -> str:
    s = program.get("schedule") or {}
    names = ["Pn", "Wt", "Śr", "Cz", "Pt", "So", "Nd"]
    if s.get("mode") == "interval":
        n = s.get("every", 1)
        return "Codziennie" if n == 1 else f"Co {n} dni"
    if s.get("mode") == "odd":
        return "Dni nieparzyste"
    if s.get("mode") == "even":
        return "Dni parzyste"
    days = s.get("days") or []
    if len(days) == 7:
        return "Codziennie"
    return ", ".join(names[d] for d in days)
