# Nawadnianie – integracja + karta (v1.1.0)

Integracja Home Assistant (nie dodatek). Steruje zaworami (`switch.*`, `valve.*`), ma programy, osobne czasy sekcji, pogodę, powiadomienia z przyciskami i własną kartę, która **ładuje się sama** – nie trzeba dodawać zasobu.

## 1. Instalacja

1. Rozpakuj zip i skopiuj folder `custom_components/nawadnianie` do `/config/custom_components/` (Samba / File editor / Studio Code Server).
2. Zrestartuj Home Assistanta.
3. **Ustawienia → Urządzenia i usługi → Dodaj integrację → Nawadnianie**.
   - Nazwa: np. „Ogród”.
   - Zawory: zaznacz `switch.sprinkler_controler_sekcja_1` … `_6` – każdy stanie się sekcją.
   - Prognoza: `weather.forecast_dom` (lub inna z prognozą godzinową).
   - Czujnik deszczu: `binary_sensor.sprinkler_controler_switch1`.
4. Odśwież aplikację (na telefonie: zamknij i otwórz).

> **Ważne – wyłącz stare podlewanie.** Masz już automatyzacje/programy na `input_boolean.watering_schedule_enabled`, `input_boolean.watering_program_*`. Wyłącz je (lub `watering_schedule_enabled` → off), inaczej zawory będą sterowane z dwóch miejsc. Jeśli ESPHome ma komponent `sprinkler:` z własnym harmonogramem – też go nie używaj, integracja steruje zaworami bezpośrednio.

## 2. Karta

Na dowolnym panelu: **Dodaj kartę → Nawadnianie** albo w YAML:

```yaml
type: custom:nawadnianie-card
title: Ogród          # opcjonalnie
tab: now              # now | zones | programs | history | settings
```

Zakładki: **Teraz** (podlewanie na żywo, pytania o deszcz, pogoda, wstrzymanie, plan, ostatnie 24 h), **Sekcje** (stuknij → podlej teraz / ustawienia), **Programy** (kreator „Nowy harmonogram”, plan na 7 dni, edycja godzin, dni, sezonu, czasów i kolejności), **Historia** (wykres 14 dni, zdarzenia), **Ustawienia**.

Opcje karty: `entry_id`, `title`, `tab`, `embedded: true` (bez tła – do osadzania w Panelu Glass), `plain: true` (wygląd zwykłej karty HA – do widoków Mushroom), `header: false` (bez nagłówka), `mode: day|night`.

**Nowy harmonogram bez automatyzacji:** Programy → „Nowy harmonogram” → wybierz szablon albo „Od zera” → sekcje → czas → dni → godziny → Zapisz. Pojedynczy start pominiesz, stukając go w „Planie na 7 dni”.

Ikona integracji jest w `custom_components/nawadnianie/brand/` (widoczna od Home Assistant 2026.3).

## 3. Panel Glass na tablecie

W `glass-dashboard.yaml`, w strefie „Taras i ogród”, zamień cały blok `irrigation:` na:

```yaml
            irrigation:
              nawadnianie: sensor.ogrod_status     # sensor „Status” tej integracji
```

Nazwa sensora zależy od nazwy z kroku 1 (dla „Nawadnianie” → `sensor.nawadnianie_status`). Kafelek pokaże aktualną sekcję / następny start, a stuknięcie otworzy pełną kartę w dużym oknie. Pliku `glass-panel.js` nie trzeba podmieniać.

## 4. Programy – przykład pod Twój ogród

| Program | Kiedy | Sekcje |
|---|---|---|
| Trawnik | codziennie 05:00, kwiecień–wrzesień | 4 sekcje trawnika po 15 min |
| Kropla | **co 2 dni** 20:00 | 2 sekcje kropli po 25 min |

Sekcje lecą **po kolei**. Każdy program ma własny harmonogram: dni tygodnia, co N dni (z datą startu), dni parzyste/nieparzyste, kilka godzin startu, sezon (miesiące).

**Cykl i namaczanie** (ustawienia sekcji): np. trawnik 30 min dzieli się na 3×10 min z 20 min przerwy; w przerwie podlewają inne sekcje.

## 5. Pogoda

Tryby (zakładka Teraz lub Ustawienia):
- **Auto** – sam pomija, gdy: pada (czujnik), szansa deszczu ≥ 70% lub opad ≥ 3 mm w najbliższych 12 h, przymrozek. Daje znać powiadomieniem.
- **Pytaj** – godzinę przed startem wysyła powiadomienie z przyciskami **Pomiń / Podlewaj / Wstrzymaj 24 h**. Bez odpowiedzi robi to, co ustawisz (domyślnie podlewa). To samo pytanie widać na karcie.
- **Info** – podlewa, ale informuje o prognozie.
- **Wył.** – ignoruje pogodę.

**Korekta czasu**: 100% przy 22°C, +4% na każdy stopień (np. 30°C → 132%), granice 50–150%. Opcjonalnie stacja pogodowa: temperatura, opad dziś, wiatr, wodomierz, czujnik wilgotności gleby na sekcję.

Powiadomienia: w Ustawieniach zaznacz `notify.mobile_app_…` (Twój telefon).

## 6. Bezpieczeństwo (restart HA)

- Stan podlewania zapisuje się na dysk przy każdej zmianie.
- **Zamykanie HA** (restart, aktualizacja) → zawór zostaje zamknięty, a po starcie program **dokończy pozostały czas**, jeśli przerwa była krótsza niż 30 min (do ustawienia). Dłuższa przerwa → nie wznawia i wysyła powiadomienie.
- **Awaria HA** (bez zamknięcia) → po starcie każdy zawór, który nie należy do wznawianego programu, jest od razu zamykany; także gdy ESP połączy się później i zgłosi „on”.
- Każdy zawór sprawdzany jest po wyłączeniu (3 próby). Gdy nie da się go zamknąć – **krytyczne powiadomienie**.
- Watchdog co 20 s: zawór otwarty dłużej niż plan + 90 s lub ręcznie otwarty dłużej niż „maks. czas otwarcia” sekcji → zamyka.

**Zalecane: bezpiecznik w samym ESPHome** – chroni nawet gdy HA w ogóle nie wstanie. Do YAML sterownika:

```yaml
script:
  - id: bezpiecznik_1
    mode: restart
    then:
      - delay: 60min
      - switch.turn_off: sekcja_1

switch:
  - platform: gpio            # zostaw swoją platformę / pin
    id: sekcja_1
    name: "Sekcja 1"
    restore_mode: ALWAYS_OFF  # po restarcie ESP zawór zamknięty
    on_turn_on:
      - script.execute: bezpiecznik_1
    on_turn_off:
      - script.stop: bezpiecznik_1
```
(powtórz dla sekcji 2–6; 60 min ustaw trochę dłużej niż najdłuższe podlewanie jednej sekcji).

## 7. Encje i usługi (do automatyzacji)

- `sensor.<nazwa>_status` (czeka / podlewa / wsiąka / pauza / wstrzymane / wyłączone, atrybuty: sekcja, program, pozostało, następny start)
- `sensor.<nazwa>_nastepne_podlewanie`, `_pozostaly_czas`, `_korekta_pogodowa`, `_szansa_deszczu`, `_zuzycie_wody` (do panelu Energia → woda), `_woda_dzis`
- `binary_sensor.<nazwa>_podlewa`, `binary_sensor.<nazwa>_pogoda_pomin_podlewanie`
- `switch.<nazwa>_harmonogram_automatyczny`, `switch.<sekcja>` (włączenie = podlej przez czas ręczny), `switch.program_<program>`
- `select.<nazwa>_tryb_pogodowy`, przyciski: Zatrzymaj wszystko, Następna sekcja, Wstrzymaj na 24 h
- Usługi: `nawadnianie.run_program`, `run_zone`, `stop`, `pause`, `resume`, `skip_zone`, `rain_delay`, `clear_rain_delay`, `refresh_weather`
- Zdarzenie `nawadnianie_event` (`run_started`, `zone_started`, `zone_finished`, `run_finished`, `skipped`, `ask`, `error`, `external_on`).

## 8. Aktualizacja

Podmień folder `custom_components/nawadnianie`, restart HA. Konfiguracja (sekcje, programy, ustawienia) i historia są w `.storage/nawadnianie.*` – nie giną.
