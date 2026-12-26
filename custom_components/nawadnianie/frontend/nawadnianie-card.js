/* Nawadnianie card – status, zones, programs, history and settings of the
 * "nawadnianie" integration in one card. Loaded automatically by the
 * integration (no resource to add). Works on phones and inside Glass Panel.
 *
 *   type: custom:nawadnianie-card
 *   entry_id: ...      # optional, when you have more than one controller
 *   title: Ogród       # optional
 *   tab: now           # optional start tab: now | zones | programs | history | settings
 *   embedded: true     # optional, no own background (inside another panel)
 *   plain: true        # optional, plain HA card look (theme background, 22 px corners) for Mushroom views
 *   header: false      # optional, hide the card's own title row
 */

const NW_VERSION = "1.1.0";

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const DAYS = ["Pn", "Wt", "Śr", "Cz", "Pt", "So", "Nd"];
const MONTHS = ["Sty", "Lut", "Mar", "Kwi", "Maj", "Cze", "Lip", "Sie", "Wrz", "Paź", "Lis", "Gru"];
const KINDS = [["lawn", "Trawnik", "mdi:sprinkler-variant", "#5fd39a"], ["drip", "Kropla", "mdi:water-outline", "#3ccfe6"],
  ["flowers", "Kwiaty", "mdi:flower-outline", "#ff7eb6"], ["other", "Inne", "mdi:sprinkler", "#9b8cff"]];
const KIND = Object.fromEntries(KINDS.map((k) => [k[0], { name: k[1], icon: k[2], color: k[3] }]));
const PALETTE = ["#3ccfe6", "#5fd39a", "#7b6bff", "#ffb547", "#ff7eb6", "#5ab0ff", "#ff8a65", "#c38bff", "#9be15d", "#f5d142"];
const MODES = [["auto", "Auto", "mdi:robot-outline", "Sam pomija podlewanie, gdy pada lub ma padać"], ["ask", "Pytaj", "mdi:message-question-outline", "Pyta powiadomieniem z przyciskami"],
  ["notify", "Info", "mdi:bell-outline", "Podlewa, ale daje znać o prognozie"], ["off", "Wył.", "mdi:cancel", "Ignoruje pogodę"]];
const STATUS = { idle: "Czeka", watering: "Podlewa", soaking: "Wsiąka", paused: "Pauza", delay: "Przerwa między sekcjami", rain_delay: "Wstrzymane", disabled: "Harmonogram wyłączony" };
const WEATHER_IC = { "clear-night": "mdi:weather-night", cloudy: "mdi:weather-cloudy", fog: "mdi:weather-fog", hail: "mdi:weather-hail", lightning: "mdi:weather-lightning",
  "lightning-rainy": "mdi:weather-lightning-rainy", partlycloudy: "mdi:weather-partly-cloudy", pouring: "mdi:weather-pouring", rainy: "mdi:weather-rainy",
  snowy: "mdi:weather-snowy", "snowy-rainy": "mdi:weather-snowy-rainy", sunny: "mdi:weather-sunny", windy: "mdi:weather-windy", exceptional: "mdi:alert-circle-outline" };
const TABS = [["now", "Teraz", "mdi:water-sync"], ["zones", "Sekcje", "mdi:sprinkler-variant"], ["programs", "Programy", "mdi:calendar-clock"],
  ["history", "Historia", "mdi:chart-bar"], ["settings", "Ustawienia", "mdi:cog-outline"]];

const pad2 = (n) => String(n).padStart(2, "0");
const clock = (sec) => {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
};
const mins = (sec) => {
  const m = Math.round((sec || 0) / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}` : `${m} min`;
};
const num = (v, d = 1) => (v == null || isNaN(v) ? "–" : Number(v).toLocaleString("pl-PL", { maximumFractionDigits: d }));
const when = (iso) => {
  if (!iso) return "–";
  const d = new Date(iso), now = new Date();
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate()), today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diff = Math.round((day - today) / 86400000);
  const t = d.toLocaleTimeString("pl-PL", { hour: "2-digit", minute: "2-digit" });
  if (diff === 0) return `dziś ${t}`;
  if (diff === 1) return `jutro ${t}`;
  if (diff === -1) return `wczoraj ${t}`;
  if (diff > 1 && diff < 7) return `${d.toLocaleDateString("pl-PL", { weekday: "short" })} ${t}`;
  return `${d.toLocaleDateString("pl-PL", { day: "numeric", month: "short" })} ${t}`;
};
const clone = (o) => JSON.parse(JSON.stringify(o));

class NawadnianieCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._tab = "now";
    this._snap = null;
    this._sheet = null;
    this._sdraft = null;
    this._err = null;
  }

  static getStubConfig() { return {}; }

  setConfig(config) {
    this._config = config || {};
    if (this._config.tab) this._tab = this._config.tab;
    this._built = false;
    if (this._hass) this._build();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (!this._built) this._build();
    if (first || !this._unsub) this._subscribe();
    // zone valve states come from hass – re-render when one of them changes
    if (this._snap) {
      const sig = (this._snap.config.zones || []).map((z) => { const s = hass.states[z.entity]; return s ? s.state : "-"; }).join("|") + (hass.themes && hass.themes.darkMode ? "D" : "L");
      if (sig !== this._vsig) { this._vsig = sig; this._render(); }
    }
  }

  get hass() { return this._hass; }
  getCardSize() { return 8; }
  getGridOptions() { return { columns: "full", rows: "auto" }; }

  _ovl() { return this._layer && this._layer.shadowRoot.getElementById("ovl"); }

  connectedCallback() {
    if (!this._popH) {
      this._popH = () => this._onPop(); window.addEventListener("popstate", this._popH);
      this._keyH = (e) => { if (e.key === "Escape" && this._sheet) this._closeSheet(); }; window.addEventListener("keydown", this._keyH);
    }
    if (this._layer && !this._layer.isConnected) document.body.appendChild(this._layer);
    if (!this._timer) this._timer = setInterval(() => this._tick(), 1000);
    if (this._hass && !this._unsub) this._subscribe();
  }

  disconnectedCallback() {
    clearInterval(this._timer); this._timer = null;
    // leaving the view: close the sheet without touching browser history (HA is navigating)
    if (this._layer) { this._closeSheet(true); this._layer.remove(); }
    if (this._popH) { window.removeEventListener("popstate", this._popH); window.removeEventListener("keydown", this._keyH); this._popH = null; }
    if (this._unsub) { this._unsub.then((u) => u && u()).catch(() => {}); this._unsub = null; }
  }

  // ------------------------------------------------------------ data

  _subscribe() {
    if (!this._hass || !this._hass.connection || this._unsub || !this.isConnected) return;
    const msg = { type: "nawadnianie/subscribe" };
    if (this._config.entry_id) msg.entry_id = this._config.entry_id;
    this._unsub = this._hass.connection.subscribeMessage((snap) => {
      this._snap = snap; this._err = null; this._skew = Date.parse(snap.now) - Date.now();
      this._render();
      if (this._sheet && this._sheet.type === "zone") this._drawSheet();
    }, msg).catch((e) => { this._err = e && e.message ? e.message : "Brak integracji Nawadnianie"; this._unsub = null; this._render(); });
  }

  _ws(type, data = {}) {
    const msg = Object.assign({ type }, data);
    if (this._snap) msg.entry_id = this._snap.entry_id;
    return this._hass.callWS(msg).catch((e) => { this._toast(`Błąd: ${e.message || e}`); throw e; });
  }

  _cmd(command, data = {}) { return this._ws("nawadnianie/command", Object.assign({ command }, data)); }

  _now() { return Date.now() + (this._skew || 0); }
  _zone(id) { return (this._snap.config.zones || []).find((z) => z.id === id); }
  _prog(id) { return (this._snap.config.programs || []).find((p) => p.id === id); }
  _zcolor(id) { const i = (this._snap.config.zones || []).findIndex((z) => z.id === id); return PALETTE[(i < 0 ? 0 : i) % PALETTE.length]; }
  _valve(z) { const s = z && z.entity && this._hass.states[z.entity]; return s ? s.state : "missing"; }

  // ------------------------------------------------------------ shell

  _build() {
    this._built = true;
    this.shadowRoot.innerHTML = `<style>${CSS}</style>
      <ha-card class="${this._config.embedded ? "embedded" : ""} ${this._config.plain ? "plain" : ""}">
        <div class="wrap" id="wrap"></div>
        <div class="toast" id="toast" hidden></div>
      </ha-card>`;
    // sheets live in a layer on <body>: ancestors with backdrop-filter/transform would trap position:fixed
    if (!this._layer) {
      this._layer = document.createElement("nawadnianie-layer");
      const lr = this._layer.attachShadow({ mode: "open" });
      lr.innerHTML = `<style>${CSS}</style><div class="ovl" id="ovl" hidden></div>`;
      for (const r of [this.shadowRoot, lr]) {
        r.addEventListener("click", (e) => this._click(e));
        r.addEventListener("input", (e) => this._input(e));
        r.addEventListener("change", (e) => this._input(e, true));
      }
    }
    if (this.isConnected && !this._layer.isConnected) document.body.appendChild(this._layer);
    this._render();
  }

  _toast(text) {
    const t = this.shadowRoot.getElementById("toast");
    if (!t) return;
    t.textContent = text; t.hidden = false;
    clearTimeout(this._tt); this._tt = setTimeout(() => { t.hidden = true; }, 2600);
  }

  _dark() {
    const m = this._config.mode;
    return m === "night" || (m !== "day" && this._hass && this._hass.themes && this._hass.themes.darkMode);
  }

  _render() {
    const wrap = this.shadowRoot && this.shadowRoot.getElementById("wrap");
    if (!wrap) return;
    this.toggleAttribute("night", !!this._dark());
    if (this._layer) this._layer.toggleAttribute("night", !!this._dark());
    if (this._err && !this._snap) {
      wrap.innerHTML = `<div class="empty">${this._ic("mdi:sprinkler-variant", "lg")}<b>Nawadnianie</b><span>${esc(this._err)}</span><span class="dim">Dodaj integrację: Ustawienia → Urządzenia i usługi → Dodaj → Nawadnianie</span></div>`;
      return;
    }
    if (!this._snap) { wrap.innerHTML = `<div class="empty"><div class="spin"></div><span>Łączenie ze sterownikiem…</span></div>`; return; }
    const keep = wrap.querySelector(".content");
    const scroll = keep ? keep.scrollTop : 0;
    const focused = this.shadowRoot.activeElement;
    if (focused && focused.closest && focused.closest(".content") && ["INPUT", "SELECT"].includes(focused.tagName)) return; // don't kill typing
    wrap.innerHTML = (this._config.header === false ? "" : this._header()) + `<div class="tabs">${TABS.map(([id, label, ic]) => `<button class="tab ${this._tab === id ? "on" : ""}" data-tab="${id}"><ha-icon icon="${ic}"></ha-icon><span>${label}</span></button>`).join("")}</div>
      <div class="content">${this._content()}</div>`;
    const c = wrap.querySelector(".content");
    if (c) c.scrollTop = scroll;
    if (this._sheet && this._sheetDirty) { this._drawSheet(); this._sheetDirty = false; }
    this._tick();
  }

  _content() {
    switch (this._tab) {
      case "zones": return this._zonesTab();
      case "programs": return this._programsTab();
      case "history": return this._historyTab();
      case "settings": return this._settingsTab();
      default: return this._nowTab();
    }
  }

  _ic(icon, cls = "", tint = "") {
    return `<span class="gi ${cls}" ${tint ? `style="--tint:${tint}"` : ""}><ha-icon icon="${esc(icon)}"></ha-icon></span>`;
  }

  _tg(on, attrs) { return `<button class="sw ${on ? "on" : ""}" ${attrs}><i></i></button>`; }

  _header() {
    const s = this._snap, st = s.status, a = s.active;
    const z = a && a.zone_id ? this._zone(a.zone_id) : null;
    const tint = st === "watering" ? "#3ccfe6" : st === "soaking" ? "#7b6bff" : st === "paused" ? "#ffb547" : st === "rain_delay" ? "#5ab0ff" : st === "disabled" ? "" : "#5fd39a";
    const sub = a ? `${esc(a.name)}${z ? ` · ${esc(z.name)}` : ""}` : st === "rain_delay" ? `do ${esc(when(s.rain_delay_until))}` : STATUS[st] || st;
    return `<div class="head">
      ${this._ic("mdi:sprinkler-variant", st === "watering" ? "pulse" : "", tint)}
      <div class="ht"><div class="n">${esc(this._config.title || s.title || "Nawadnianie")}</div><div class="s">${a ? `<b>${STATUS[st] || st}</b> · ` : ""}${sub}</div></div>
      <div class="hauto"><span>Auto</span>${this._tg(s.config.settings.enabled, `data-c="set_enabled" data-enabled="${s.config.settings.enabled ? 0 : 1}"`)}</div>
    </div>`;
  }

  // ------------------------------------------------------------ NOW

  _nowTab() {
    const s = this._snap;
    return `<div class="grid">
      <div class="col">${this._hero()}${(s.pending || []).map((p) => this._askCard(p)).join("")}${this._upcoming()}</div>
      <div class="col">${this._weatherCard()}${this._delayCard()}${this._last24()}${this._todayCard()}</div>
    </div>`;
  }

  _hero() {
    const s = this._snap, a = s.active;
    if (a) {
      const step = a.step || {}, z = this._zone(a.zone_id) || {};
      const k = KIND[z.kind] || KIND.other;
      const total = Math.min(step.seconds || 1, (z.max_minutes || 600) * 60);
      const phase = a.paused ? "paused" : a.phase || "watering";
      const label = { watering: "Podlewa", soaking: "Wsiąka – czeka", delay: "Za chwilę", paused: "Pauza" }[phase] || "";
      const until = a.paused ? "" : a.phase_until || "";
      const R = 62, C = 2 * Math.PI * R;
      const left = a.paused ? a.paused_remaining || 0 : until ? (Date.parse(until) - this._now()) / 1000 : total;
      const ringTotal = phase === "watering" || phase === "paused" ? total : phase === "soaking" ? step.soak || 1 : 5;
      const pct = Math.max(0, Math.min(1, 1 - left / ringTotal));
      const nextSteps = (a.steps || []).slice((a.step_index || 0) + 1, (a.step_index || 0) + 5);
      const col = phase === "soaking" ? "#7b6bff" : phase === "paused" ? "#ffb547" : k.color;
      return `<div class="card hero run" style="--k:${col}">
        <div class="ring">
          <svg viewBox="0 0 150 150"><circle cx="75" cy="75" r="${R}" class="trk"/>
            <circle cx="75" cy="75" r="${R}" class="val" data-ring="${C.toFixed(1)}" data-rtotal="${ringTotal}" data-until="${esc(until)}" stroke-dasharray="${(C * pct).toFixed(1)} ${C.toFixed(1)}"/></svg>
          <div class="rin"><span class="rl">${label}</span><b ${until ? `data-count="${esc(until)}"` : ""}>${clock(left)}</b><span class="rl">${esc(z.name || "")}</span></div>
        </div>
        <div class="hinfo">
          <div class="k">${esc(a.name)}</div>
          <div class="hz">${this._ic(z.icon || k.icon, "sm", col)}<span>${esc(z.name || "")}</span></div>
          <div class="meta">Sekcja ${(a.step_index || 0) + 1} z ${(a.steps || []).length}${step.cycles > 1 ? ` · cykl ${step.cycle}/${step.cycles}` : ""}</div>
          <div class="meta">Do końca całości: <b data-total-left="1">${mins(a.remaining)}</b></div>
          ${nextSteps.length ? `<div class="nexts">${nextSteps.map((x) => { const nz = this._zone(x.zone_id) || {}; return `<span class="chip" style="--c:${this._zcolor(x.zone_id)}"><i></i>${esc(nz.name || "?")}${x.cycles > 1 ? ` ${x.cycle}/${x.cycles}` : ""} · ${mins(x.seconds)}</span>`; }).join("")}</div>` : ""}
          <div class="btns">
            ${a.paused ? `<button class="pill strong" data-c="resume"><ha-icon icon="mdi:play"></ha-icon>Wznów</button>` : `<button class="pill" data-c="pause"><ha-icon icon="mdi:pause"></ha-icon>Pauza</button>`}
            <button class="pill" data-c="skip_zone"><ha-icon icon="mdi:skip-next"></ha-icon>Następna</button>
            <button class="pill stop" data-c="stop" data-confirm="Zatrzymać podlewanie${(s.queue || []).length ? " i wyczyścić kolejkę" : ""}?"><ha-icon icon="mdi:stop"></ha-icon>Stop</button>
          </div>
          ${(s.queue || []).length ? `<div class="meta q"><ha-icon icon="mdi:playlist-play"></ha-icon>W kolejce: ${s.queue.map((q) => esc(q.name)).join(", ")}</div>` : ""}
        </div>
      </div>`;
    }
    const n = (s.next_runs || []).find((r) => !r.skipped && !r.delayed);
    const disabled = !s.config.settings.enabled;
    const noProg = !(s.config.programs || []).length;
    return `<div class="card hero idle">
      ${this._ic(disabled ? "mdi:sprinkler-variant" : "mdi:calendar-clock", "xl", disabled ? "" : "#5fd39a")}
      <div class="hinfo">
        <div class="k">${disabled ? "Harmonogram wyłączony" : s.status === "rain_delay" ? "Wstrzymane" : "Następne podlewanie"}</div>
        <div class="big">${disabled ? "Tylko ręcznie" : n ? esc(when(n.at)) : noProg ? "Brak programów" : "–"}</div>
        <div class="meta">${n && !disabled ? `${esc(n.name)} · ${num(n.minutes, 0)} min${s.weather && s.weather.factor && s.weather.factor !== 100 ? ` · korekta ${s.weather.factor}%` : ""}` : noProg ? "Nie ma jeszcze żadnego harmonogramu" : ""}</div>
        ${s.would_skip && n && !disabled ? `<div class="warn"><ha-icon icon="mdi:weather-pouring"></ha-icon>Przy tej pogodzie ${s.config.settings.weather_mode === "ask" ? "zapytam, czy podlewać" : "podlewanie zostanie pominięte"}</div>` : ""}
        <div class="btns">
          <button class="pill strong" data-open="run"><ha-icon icon="mdi:play"></ha-icon>Uruchom teraz</button>
          ${noProg ? `<button class="pill" data-open="wiz"><ha-icon icon="mdi:calendar-plus"></ha-icon>Dodaj harmonogram</button>` : ""}
          ${disabled ? `<button class="pill" data-c="set_enabled" data-enabled="1"><ha-icon icon="mdi:calendar-check"></ha-icon>Włącz harmonogram</button>` : ""}
        </div>
      </div>
    </div>`;
  }

  _askCard(p) {
    return `<div class="card ask">
      <div class="row">${this._ic("mdi:weather-pouring", "", "#5ab0ff")}
        <div class="ht"><div class="n">${esc(p.name)} ${esc(when(p.at))} – podlewać?</div><div class="s">${esc(p.reasons)}${p.forecast ? ` · ${esc(p.forecast)}` : ""}</div></div></div>
      <div class="btns">
        <button class="pill strong" data-c="answer" data-token="${esc(p.token)}" data-decision="skip"><ha-icon icon="mdi:close"></ha-icon>Pomiń</button>
        <button class="pill" data-c="answer" data-token="${esc(p.token)}" data-decision="water"><ha-icon icon="mdi:water"></ha-icon>Podlewaj</button>
        <button class="pill" data-c="answer" data-token="${esc(p.token)}" data-decision="delay"><ha-icon icon="mdi:timer-pause-outline"></ha-icon>Wstrzymaj 24 h</button>
      </div>
      <div class="meta">Bez odpowiedzi: ${p.default === "skip" ? "pominę" : "podleję"}${p.decision ? ` · wybrano: ${p.decision === "water" ? "podlewaj" : "pomiń"}` : ""}</div>
    </div>`;
  }

  _weatherCard() {
    const s = this._snap, w = s.weather || {}, set = s.config.settings;
    if (!set.weather_entity && !set.rain_sensor && !set.temperature_sensor) {
      return `<div class="card"><div class="row">${this._ic("mdi:weather-partly-rainy", "")}<div class="ht"><div class="n">Pogoda</div><div class="s">Nie wybrano źródła pogody</div></div>
        <button class="pill" data-tab="settings">Ustaw</button></div></div>`;
    }
    const reasons = w.reasons || [];
    const prob = w.rain_probability;
    const ok = !reasons.length;
    const mode = set.weather_mode;
    return `<div class="card wx">
      <div class="row">${this._ic(WEATHER_IC[w.condition] || "mdi:weather-partly-cloudy", "", "#7aa7ff")}
        <div class="ht"><div class="n">${w.temp_now != null ? `${num(w.temp_now)}°` : "Pogoda"}${w.raining ? " · pada" : ""}</div>
        <div class="s">Najbliższe ${set.forecast_hours} h${w.at ? ` · sprawdzone ${new Date(w.at).toLocaleTimeString("pl-PL", { hour: "2-digit", minute: "2-digit" })}` : ""}</div></div>
        <button class="rnd" data-c="refresh_weather" title="Odśwież"><ha-icon icon="mdi:refresh"></ha-icon></button></div>
      <div class="kvs">
        <div class="kv"><b>${prob != null ? prob : "–"}<small>%</small></b><span>szansa deszczu</span><div class="bar"><div style="width:${prob || 0}%;background:${prob >= set.rain_probability ? "#5ab0ff" : "#7aa7ff88"}"></div><em style="left:${set.rain_probability}%"></em></div></div>
        <div class="kv"><b>${num(w.rain_amount)}<small>mm</small></b><span>opad w prognozie</span></div>
        <div class="kv"><b>${num(w.temp_max)}<small>°C</small></b><span>maks. temperatura</span></div>
        <div class="kv"><b>${w.factor != null ? w.factor : 100}<small>%</small></b><span>czas podlewania</span></div>
        ${w.rain_today != null ? `<div class="kv"><b>${num(w.rain_today)}<small>mm</small></b><span>spadło dziś</span></div>` : ""}
        ${w.wind != null ? `<div class="kv"><b>${num(w.wind, 0)}<small>km/h</small></b><span>wiatr</span></div>` : ""}
      </div>
      <div class="verdict ${ok ? "ok" : "no"}"><ha-icon icon="${ok ? "mdi:check-circle-outline" : "mdi:umbrella-outline"}"></ha-icon>
        <span>${ok ? "Pogoda nie przeszkadza w podlewaniu" : `${reasons.map((r) => esc(r.text)).join(", ")}${mode === "auto" ? " – pominę podlewanie" : mode === "ask" ? " – zapytam przed startem" : mode === "notify" ? " – podleję i dam znać" : " – pogoda ignorowana"}`}</span></div>
      <div class="seg">${MODES.map(([m, l, ic]) => `<button class="${mode === m ? "on" : ""}" data-c="set_mode" data-mode="${m}"><ha-icon icon="${ic}"></ha-icon>${l}</button>`).join("")}</div>
    </div>`;
  }

  _delayCard() {
    const s = this._snap;
    if (s.rain_delay_until) {
      return `<div class="card"><div class="row">${this._ic("mdi:timer-pause-outline", "", "#5ab0ff")}
        <div class="ht"><div class="n">Harmonogram wstrzymany</div><div class="s">do ${esc(when(s.rain_delay_until))}</div></div>
        <button class="pill strong" data-c="clear_rain_delay">Wznów</button></div></div>`;
    }
    return `<div class="card"><div class="row">${this._ic("mdi:timer-pause-outline", "")}
      <div class="ht"><div class="n">Wstrzymaj harmonogram</div><div class="s">np. po dużym deszczu</div></div></div>
      <div class="btns">${[24, 48, 72, 168].map((h) => `<button class="pill" data-c="rain_delay" data-hours="${h}">${h === 168 ? "Tydzień" : `${h} h`}</button>`).join("")}</div></div>`;
  }

  _todayCard() {
    const s = this._snap;
    const today = new Date(this._now());
    const key = `${today.getFullYear()}-${pad2(today.getMonth() + 1)}-${pad2(today.getDate())}`;
    const d = (s.days || {})[key] || { sec: 0, l: 0 };
    let wsec = 0, wl = 0;
    for (const [k, v] of Object.entries(s.days || {})) if ((today - new Date(k)) / 86400000 < 7) { wsec += v.sec; wl += v.l; }
    return `<div class="card"><div class="kvs three">
      <div class="kv"><b>${mins(d.sec)}</b><span>podlewania dziś</span></div>
      <div class="kv"><b>${num(d.l, 0)}<small>l</small></b><span>wody dziś</span></div>
      <div class="kv"><b>${num(wl, 0)}<small>l</small></b><span>w 7 dni · ${mins(wsec)}</span></div>
    </div></div>`;
  }

  _upcoming() {
    const runs = this._snap.next_runs || [];
    if (!runs.length) return "";
    return `<div class="card"><div class="sub">Zaplanowane</div>${runs.slice(0, 5).map((r) => `
      <div class="li ${r.skipped || r.delayed ? "off" : ""}">${this._ic("mdi:calendar-clock", "sm", r.skipped || r.delayed ? "" : "#5fd39a")}
        <div class="ht"><div class="n">${esc(when(r.at))}</div><div class="s">${esc(r.name)} · ${num(r.minutes, 0)} min${r.skipped ? " · pominięte" : r.delayed ? " · wstrzymane" : ""}</div></div>
        <button class="pill sm" data-c="skip_slot" data-program_id="${esc(r.program_id)}" data-at="${esc(r.at)}">${r.skipped ? "Przywróć" : "Pomiń"}</button></div>`).join("")}</div>`;
  }

  _last24() {
    const s = this._snap, now = this._now();
    const zones = (s.config.zones || []).filter((z) => z.enabled !== false);
    if (!zones.length) return "";
    const per = {};
    for (const h of s.history || []) {
      if (h.type !== "step" || !h.sec) continue;
      const t = Date.parse(h.end || h.t);
      if (isNaN(t) || now - t > 86400000) continue;
      const e = per[h.zone] || (per[h.zone] = { sec: 0, l: 0, last: 0, bad: false });
      e.sec += h.sec; e.l += h.l || 0; e.last = Math.max(e.last, t);
      if (h.status && h.status !== "ok") e.bad = true;
    }
    const skips = (s.history || []).filter((h) => h.type === "skip" && now - Date.parse(h.t) < 86400000);
    return `<div class="card"><div class="sub">Ostatnie 24 h</div>
      ${zones.map((z) => { const e = per[z.id]; const k = KIND[z.kind] || KIND.other;
        return `<div class="li ${e ? "" : "off"}">${this._ic(e ? "mdi:check-circle-outline" : "mdi:minus-circle-outline", "sm", e ? (e.bad ? "#ffb547" : k.color) : "")}
          <div class="ht"><div class="n">${esc(z.name)}</div><div class="s">${e ? `${mins(e.sec)}${e.l ? ` · ${num(e.l, 0)} l` : ""} · ${esc(when(new Date(e.last).toISOString()))}${e.bad ? " · przerwane" : ""}` : "nie podlewana"}</div></div></div>`; }).join("")}
      ${skips.length ? `<div class="meta">Pominięte: ${skips.map((h) => `${esc(h.run)} (${esc(h.reason)})`).join(", ")}</div>` : ""}
    </div>`;
  }

  _weekCard() {
    const s = this._snap, week = s.week || [];
    if (!(s.config.programs || []).length) return "";
    const base = new Date(this._now());
    const days = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i);
      const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      const label = i === 0 ? "Dziś" : i === 1 ? "Jutro" : d.toLocaleDateString("pl-PL", { weekday: "short", day: "numeric", month: "numeric" });
      days.push({ label, items: week.filter((w) => { const t = new Date(w.at); return `${t.getFullYear()}-${pad2(t.getMonth() + 1)}-${pad2(t.getDate())}` === key; }) });
    }
    return `<div class="card week"><div class="sub">Plan na 7 dni <span class="dim">· stuknij start, żeby go pominąć</span></div>
      ${days.map((d) => `<div class="wd"><span class="wl">${esc(d.label)}</span><div class="wi">${d.items.length ? d.items.map((w) => {
        const t = new Date(w.at).toLocaleTimeString("pl-PL", { hour: "2-digit", minute: "2-digit" });
        return `<button class="chip ws ${w.skipped || w.delayed ? "off" : ""}" style="--c:${PALETTE[(s.config.programs || []).findIndex((p) => p.id === w.program_id) % PALETTE.length]}"
          data-c="skip_slot" data-program_id="${esc(w.program_id)}" data-at="${esc(w.at)}" ${w.delayed ? "disabled" : ""}><i></i><b>${t}</b>${esc(w.name)} · ${num(w.minutes, 0)}′${w.skipped ? " · pominięte" : w.delayed ? " · wstrzymane" : ""}</button>`; }).join("") : `<span class="dim">—</span>`}</div></div>`).join("")}
    </div>`;
  }

  // ------------------------------------------------------------ ZONES

  _zonesTab() {
    const s = this._snap, a = s.active;
    const zones = s.config.zones || [];
    return `<div class="zgrid">${zones.map((z) => {
      const k = KIND[z.kind] || KIND.other;
      const run = a && a.zone_id === z.id && a.phase === "watering" && !a.paused;
      const vs = this._valve(z);
      const open = ["on", "open", "opening"].includes(vs);
      const last = (s.last_by_zone || {})[z.id];
      const sub = run ? `<span data-count="${esc(a.phase_until)}">${clock((Date.parse(a.phase_until) - this._now()) / 1000)}</span> do końca`
        : vs === "missing" ? "Brak zaworu" : vs === "unavailable" ? "Zawór niedostępny" : open ? "Zawór otwarty" : !z.enabled ? "Wyłączona" : last ? `${when(last.t)} · ${mins(last.sec)}` : "Jeszcze nie podlewana";
      return `<button class="zt ${run || open ? "run" : ""} ${vs === "unavailable" || vs === "missing" ? "bad" : ""}" data-open="zone" data-id="${esc(z.id)}" style="--k:${k.color}">
        ${this._ic(z.icon || k.icon, "", run || open ? k.color : "")}
        <div class="zn">${esc(z.name)}</div><div class="zs">${sub}</div>
        <span class="kind">${k.name}</span>
      </button>`;
    }).join("")}
      <button class="zt add" data-open="zedit" data-id="">${this._ic("mdi:plus")}<div class="zn">Dodaj sekcję</div><div class="zs">zawór, typ, czasy</div></button>
    </div>`;
  }

  // ------------------------------------------------------------ PROGRAMS

  _programsTab() {
    const s = this._snap, a = s.active;
    const progs = s.config.programs || [];
    return `<div class="plist"><button class="card addp" data-open="wiz" data-id="">${this._ic("mdi:plus", "", "#7b6bff")}<div class="ht"><div class="n">Nowy harmonogram</div><div class="s">kreator krok po kroku: co, jak długo, kiedy, o której</div></div></button>${this._weekCard()}${progs.map((p) => {
      const nxt = (s.next_runs || []).find((r) => r.program_id === p.id);
      const total = p.zones.reduce((t, z) => t + z.minutes, 0);
      const running = a && a.program_id === p.id;
      return `<div class="card prog ${p.enabled ? "" : "off"} ${running ? "run" : ""}">
        <div class="row">${this._ic("mdi:calendar-clock", "", p.enabled ? "#7b6bff" : "")}
          <div class="ht"><div class="n">${esc(p.name)}</div><div class="s">${esc((s.schedules || {})[p.id] || "")} · ${p.start_times.map(esc).join(", ") || "brak godzin"}</div></div>
          ${this._tg(p.enabled, `data-c="set_program_enabled" data-program_id="${esc(p.id)}" data-enabled="${p.enabled ? 0 : 1}"`)}</div>
        <div class="pz">${p.zones.map((pz) => { const z = this._zone(pz.zone_id) || {}; return `<span class="chip" style="--c:${this._zcolor(pz.zone_id)}"><i></i>${esc(z.name || "?")} ${num(pz.minutes)}′</span>`; }).join("") || `<span class="dim">Brak sekcji</span>`}</div>
        <div class="meta">${mins(total * 60)} łącznie${p.months && p.months.length ? ` · sezon ${p.months.map((m) => MONTHS[m - 1]).join(", ")}` : ""}${!p.weather_skip ? " · bez sprawdzania pogody" : ""}${nxt ? ` · następnie ${esc(when(nxt.at))}${nxt.skipped ? " (pominięte)" : ""}` : ""}</div>
        <div class="btns">
          <button class="pill strong" data-c="run_program" data-program_id="${esc(p.id)}" ${a ? `data-busy="1"` : ""}><ha-icon icon="mdi:play"></ha-icon>Uruchom</button>
          ${nxt ? `<button class="pill" data-c="skip_next" data-program_id="${esc(p.id)}"><ha-icon icon="mdi:debug-step-over"></ha-icon>${nxt.skipped ? "Przywróć następne" : "Pomiń następne"}</button>` : ""}
          <button class="pill" data-open="pedit" data-id="${esc(p.id)}"><ha-icon icon="mdi:pencil-outline"></ha-icon>Edytuj</button>
        </div>
      </div>`;
    }).join("")}
    </div>`;
  }

  // ------------------------------------------------------------ HISTORY

  _historyTab() {
    const s = this._snap;
    const days = [];
    const base = new Date(this._now());
    for (let i = 13; i >= 0; i--) {
      const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() - i);
      const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      days.push({ d, key, v: (s.days || {})[key] || { sec: 0, l: 0, zones: {} } });
    }
    const max = Math.max(60, ...days.map((x) => x.v.sec));
    const W = 340, H = 140, bw = W / days.length;
    const bars = days.map((x, i) => {
      let y = H - 18;
      const segs = Object.entries(x.v.zones || {}).map(([zid, sec]) => {
        const h = (sec / max) * (H - 30);
        y -= h;
        return `<rect x="${(i * bw + 3).toFixed(1)}" y="${y.toFixed(1)}" width="${(bw - 6).toFixed(1)}" height="${Math.max(0, h).toFixed(1)}" rx="3" fill="${this._zcolor(zid)}"/>`;
      }).join("");
      const lab = x.d.toLocaleDateString("pl-PL", { weekday: "narrow" });
      return `${segs}<text x="${(i * bw + bw / 2).toFixed(1)}" y="${H - 4}" class="ax">${lab}</text>${x.v.sec ? `<text x="${(i * bw + bw / 2).toFixed(1)}" y="${(y - 4).toFixed(1)}" class="vl">${Math.round(x.v.sec / 60)}</text>` : ""}`;
    }).join("");
    const week = {};
    for (const x of days.slice(-7)) for (const [zid, sec] of Object.entries(x.v.zones || {})) week[zid] = (week[zid] || 0) + sec;
    const totals = s.totals || {};
    const hist = (s.history || []).slice().reverse().slice(0, 40);
    const ST = { ok: ["mdi:check-circle-outline", "#5fd39a", ""], stopped: ["mdi:stop-circle-outline", "#ffb547", "zatrzymane"], skipped: ["mdi:skip-next-circle-outline", "#9aa4b8", "pominięta"],
      error: ["mdi:alert-circle-outline", "#ff5f6d", "błąd zaworu"], interrupted: ["mdi:restart-alert", "#ff8a65", "przerwane przez restart"], limit: ["mdi:shield-alert-outline", "#ff8a65", "zamknięte przez bezpiecznik"] };
    return `<div class="grid">
      <div class="col">
        <div class="card"><div class="sub">Minuty podlewania – 14 dni</div><svg viewBox="0 0 ${W} ${H}" class="chart">${bars}</svg>
          <div class="legend">${(s.config.zones || []).map((z) => `<span><i style="background:${this._zcolor(z.id)}"></i>${esc(z.name)} <b>${mins(week[z.id] || 0)}</b></span>`).join("")}</div>
          <div class="meta">Ostatnie 7 dni na sekcję</div></div>
        <div class="card"><div class="sub">Razem od początku</div><div class="kvs">
          <div class="kv"><b>${num(s.water_total, 0)}<small>l</small></b><span>wody</span></div>
          ${(s.config.zones || []).map((z) => `<div class="kv"><b>${mins((totals[z.id] || {}).sec || 0)}</b><span>${esc(z.name)}${(totals[z.id] || {}).l ? ` · ${num(totals[z.id].l, 0)} l` : ""}</span></div>`).join("")}
        </div></div>
      </div>
      <div class="col"><div class="card"><div class="sub">Ostatnie zdarzenia</div>
        ${hist.length ? hist.map((h) => {
          if (h.type === "skip") return `<div class="li">${this._ic("mdi:weather-pouring", "sm", "#5ab0ff")}<div class="ht"><div class="n">${esc(h.run)} pominięty</div><div class="s">${esc(when(h.t))} · ${esc(h.reason)}</div></div></div>`;
          const z = this._zone(h.zone) || { name: "Usunięta sekcja" };
          const [ic, col, txt] = ST[h.status] || ST.ok;
          return `<div class="li">${this._ic(ic, "sm", col)}<div class="ht"><div class="n">${esc(z.name)} · ${mins(h.sec)}${h.l ? ` · ${num(h.l, 0)} l` : ""}</div>
            <div class="s">${esc(when(h.t))} · ${esc(h.run || "")}${h.cycles > 1 ? ` · cykl ${h.cycle}/${h.cycles}` : ""}${txt ? ` · ${txt}` : ""}</div></div></div>`;
        }).join("") : `<div class="dim">Jeszcze nic się nie działo</div>`}
      </div></div>
    </div>`;
  }

  // ------------------------------------------------------------ SETTINGS

  _settingsTab() {
    const s = this._snap;
    if (!this._sdraft) this._sdraft = clone(s.config.settings);
    const d = this._sdraft;
    const dirty = JSON.stringify(d) !== JSON.stringify(s.config.settings);
    const ent = (key, label, domains, hint = "") => `<label class="fld"><span>${label}</span><input list="dl-${key}" data-sf="${key}" value="${esc(d[key] || "")}" placeholder="${esc(hint || "nie używam")}" autocomplete="off">
      <datalist id="dl-${key}">${Object.keys(this._hass.states).filter((e) => domains.includes(e.split(".")[0])).sort().map((e) => `<option value="${esc(e)}">${esc(this._hass.states[e].attributes.friendly_name || "")}</option>`).join("")}</datalist></label>`;
    const step = (key, label, unit, stepv = 1, lo = 0, hi = 1000) => `<div class="fld row2"><span>${label}</span><div class="stp">
      <button data-sstep="${key}" data-d="${-stepv}" data-lo="${lo}" data-hi="${hi}"><ha-icon icon="mdi:minus"></ha-icon></button>
      <input type="number" inputmode="decimal" data-sf="${key}" data-t="num" value="${esc(d[key])}" step="${stepv}" min="${lo}" max="${hi}"><em>${unit}</em>
      <button data-sstep="${key}" data-d="${stepv}" data-lo="${lo}" data-hi="${hi}"><ha-icon icon="mdi:plus"></ha-icon></button></div></div>`;
    const tog = (key, label, hint = "") => `<div class="fld row2"><span>${label}${hint ? `<small>${hint}</small>` : ""}</span>${this._tg(d[key], `data-stg="${key}"`)}</div>`;
    const example = (t) => Math.round(Math.max(d.adjust_min, Math.min(d.adjust_max, 100 + (t - d.adjust_base_temp) * d.adjust_percent_per_degree)));
    const svcs = Array.from(new Set([...(s.notify_services || []), ...(d.notify_targets || [])]));
    return `<div class="grid">
      <div class="col">
        <div class="card"><div class="sub">Pogoda – co robić, gdy ma padać</div>
          <div class="seg">${MODES.map(([m, l, ic]) => `<button class="${d.weather_mode === m ? "on" : ""}" data-sset="weather_mode" data-v="${m}"><ha-icon icon="${ic}"></ha-icon>${l}</button>`).join("")}</div>
          <div class="hint">${esc((MODES.find((m) => m[0] === d.weather_mode) || [])[3] || "")}</div>
          ${step("rain_probability", "Pomiń przy szansie deszczu od", "%", 5, 0, 100)}
          ${step("rain_amount_mm", "…albo przy opadzie od", "mm", 0.5, 0, 100)}
          ${step("forecast_hours", "Patrz w prognozę na", "h", 1, 1, 72)}
          ${step("freeze_temp", "Nie podlewaj poniżej", "°C", 1, -20, 20)}
          ${d.weather_mode === "ask" ? `${step("ask_lead_minutes", "Zapytaj przed startem", "min", 15, 5, 720)}
          <div class="fld row2"><span>Gdy nikt nie odpowie</span><div class="seg sm">
            <button class="${d.ask_default === "water" ? "on" : ""}" data-sset="ask_default" data-v="water">Podlewaj</button>
            <button class="${d.ask_default === "skip" ? "on" : ""}" data-sset="ask_default" data-v="skip">Pomiń</button></div></div>` : ""}
        </div>
        <div class="card"><div class="sub">Źródła danych</div>
          ${ent("weather_entity", "Prognoza pogody", ["weather"], "weather.…")}
          ${ent("rain_sensor", "Czujnik deszczu", ["binary_sensor", "sensor"])}
          ${ent("temperature_sensor", "Temperatura ze stacji", ["sensor"])}
          ${ent("rain_today_sensor", "Opad dziś (mm) ze stacji", ["sensor"])}
          ${d.rain_today_sensor ? step("rain_today_mm", "Pomiń, gdy dziś spadło", "mm", 1, 0, 100) : ""}
          ${ent("wind_sensor", "Wiatr (km/h) ze stacji", ["sensor"])}
          ${d.wind_sensor ? step("wind_max", "Pomiń przy wietrze od", "km/h", 5, 0, 200) : ""}
          ${ent("water_meter", "Wodomierz", ["sensor"], "licznik l lub m³ (opcjonalnie)")}
        </div>
      </div>
      <div class="col">
        <div class="card"><div class="sub">Korekta czasu od temperatury</div>
          ${tog("adjust_enabled", "Dłużej w upał, krócej gdy chłodno")}
          ${d.adjust_enabled ? `${step("adjust_base_temp", "100% przy temperaturze", "°C", 1, 0, 40)}
          ${step("adjust_percent_per_degree", "Zmiana na każdy stopień", "%", 1, 0, 30)}
          ${step("adjust_min", "Najkrócej", "%", 5, 0, 100)}${step("adjust_max", "Najdłużej", "%", 10, 100, 400)}
          <div class="hint">Przykład: 15°C → ${example(15)}%, 25°C → ${example(25)}%, 32°C → ${example(32)}%</div>` : ""}
        </div>
        <div class="card"><div class="sub">Bezpieczeństwo i praca</div>
          ${step("zone_delay_seconds", "Przerwa między sekcjami", "s", 5, 0, 600)}
          ${tog("resume_after_restart", "Wznów po restarcie HA", "dokończy przerwany program")}
          ${d.resume_after_restart ? step("resume_max_minutes", "…jeśli przerwa krótsza niż", "min", 5, 1, 720) : ""}
          ${step("external_max_minutes", "Zawór otwarty ręcznie – zamknij po", "min", 5, 0, 600)}
          <div class="hint">0 = limit z ustawień sekcji. Każdy zawór ma też własny „maks. czas otwarcia”.</div>
        </div>
        <div class="card"><div class="sub">Powiadomienia</div>
          <div class="chips">${svcs.length ? svcs.map((t) => `<button class="pill sm ${(d.notify_targets || []).includes(t) ? "strong" : ""}" data-snotify="${esc(t)}"><ha-icon icon="mdi:cellphone"></ha-icon>${esc(t.replace("notify.", "").replace("mobile_app_", ""))}</button>`).join("") : `<span class="dim">Brak usług notify</span>`}</div>
          ${tog("notify_skip", "Gdy podlewanie zostanie pominięte")}
          ${tog("notify_finish", "Po zakończeniu programu")}
          ${tog("notify_start", "Przy starcie programu")}
          ${tog("notify_error", "Problemy z zaworami")}
        </div>
      </div>
    </div>
    <div class="savebar ${dirty ? "show" : ""}"><button class="pill" data-sreset="1">Cofnij</button><button class="pill strong" data-ssave="1"><ha-icon icon="mdi:content-save-outline"></ha-icon>Zapisz ustawienia</button></div>`;
  }

  // ------------------------------------------------------------ sheets (zone, editors, run)

  _openSheet(type, id) {
    const s = this._snap;
    if (type === "zone") this._sheet = { type, id, minutes: (this._zone(id) || {}).manual_minutes || 10 };
    else if (type === "zedit") {
      const z = id ? clone(this._zone(id)) : { name: `Sekcja ${(s.config.zones || []).length + 1}`, entity: "", kind: "lawn", enabled: true, flow_lpm: 0, max_minutes: 60, manual_minutes: 10,
        cycle_soak: false, cycle_minutes: 10, soak_minutes: 20, weather_adjust: true, moisture_entity: "", moisture_max: 0 };
      this._sheet = { type, draft: z };
    } else if (type === "pedit") {
      const p = id ? clone(this._prog(id)) : { name: "Nowy program", enabled: true, start_times: ["05:00"], schedule: { mode: "weekdays", days: [0, 1, 2, 3, 4, 5, 6] },
        months: [], zones: [], weather_skip: true, weather_adjust: true };
      if (p.schedule.mode === "interval" && !p.schedule.anchor) p.schedule.anchor = new Date().toISOString().slice(0, 10);
      this._sheet = { type, draft: p };
    } else if (type === "wiz") {
      this._sheet = { type, step: 0, zones: {}, same: true, min: 15, when: "daily", days: [0, 1, 2, 3, 4, 5, 6], every: 2,
        season: "all", times: ["05:00"], name: "", nameTouched: false, weather_skip: true, weather_adjust: true };
    } else if (type === "run") {
      this._sheet = { type, sel: {}, mode: (s.config.programs || []).length ? "program" : "zones" };
    }
    this._drawSheet();
  }

  _closeSheet(fromPop) {
    this._sheet = null;
    const o = this._ovl();
    if (o) { o.hidden = true; o.innerHTML = ""; }
    // the sheet added a history entry (back gesture closes it) – take it off again
    if (this._pushed && !fromPop) { this._pushed = false; this._ignorePop = true; history.back(); }
    else if (fromPop) this._pushed = false;
  }

  _onPop() {
    if (this._ignorePop) { this._ignorePop = false; return; }
    if (this._sheet) this._closeSheet(true);
  }

  _drawSheet() {
    const o = this._ovl();
    if (!o) return;
    if (!this._sheet) { o.hidden = true; return; }
    const t = this._sheet.type;
    const body = t === "zone" ? this._zoneSheet() : t === "zedit" ? this._zeditSheet() : t === "pedit" ? this._peditSheet() : t === "run" ? this._runSheet() : t === "wiz" ? this._wizSheet() : t === "confirm" ? this._confirmSheet() : "";
    const sc = o.querySelector(".sheet");
    const top = sc ? sc.scrollTop : 0;
    o.innerHTML = `<div class="sheet">${body}</div>`;
    if (o.hidden && !this._pushed) {
      try { history.pushState(Object.assign({}, history.state, { nwSheet: true }), ""); this._pushed = true; } catch (e) { /* ignore */ }
    }
    o.hidden = false;
    const ns = o.querySelector(".sheet");
    if (ns) ns.scrollTop = top;
  }

  _sheetTop(icon, tint, title, sub) {
    return `<div class="stop">${this._ic(icon, "", tint)}<div class="ht"><div class="n">${esc(title)}</div>${sub ? `<div class="s">${sub}</div>` : ""}</div>
      <button class="rnd" data-close="1"><ha-icon icon="mdi:close"></ha-icon></button></div>`;
  }

  _zoneSheet() {
    const sh = this._sheet, z = this._zone(sh.id);
    if (!z) return "";
    const s = this._snap, a = s.active;
    const k = KIND[z.kind] || KIND.other;
    const vs = this._valve(z);
    const run = a && a.zone_id === z.id && a.phase === "watering";
    const last = (s.last_by_zone || {})[z.id];
    const tot = (s.totals || {})[z.id] || {};
    const progs = (s.config.programs || []).filter((p) => p.zones.some((pz) => pz.zone_id === z.id));
    return `${this._sheetTop(z.icon || k.icon, k.color, z.name, `${k.name} · ${esc(z.entity || "brak zaworu")} · ${vs === "on" || vs === "open" ? "otwarty" : vs === "off" || vs === "closed" ? "zamknięty" : esc(vs)}`)}
      ${run ? `<div class="card inner run"><div class="row"><div class="ht"><div class="n">Podlewa – <span data-count="${esc(a.phase_until)}">${clock((Date.parse(a.phase_until) - this._now()) / 1000)}</span></div><div class="s">${esc(a.name)}</div></div>
        <button class="pill" data-c="skip_zone">Zakończ</button></div></div>` : ""}
      <div class="sub">Podlej teraz</div>
      <div class="chips">${[2, 5, 10, 15, 20, 30, 45].map((m) => `<button class="pill sm ${sh.minutes === m ? "strong" : ""}" data-zmin="${m}">${m} min</button>`).join("")}</div>
      <div class="fld row2"><span>Czas</span><div class="stp"><button data-zmd="-1"><ha-icon icon="mdi:minus"></ha-icon></button>
        <input type="number" inputmode="decimal" data-zminput="1" value="${sh.minutes}" min="0.5" max="${z.max_minutes}"><em>min</em><button data-zmd="1"><ha-icon icon="mdi:plus"></ha-icon></button></div></div>
      ${sh.minutes > z.max_minutes ? `<div class="warn"><ha-icon icon="mdi:shield-alert-outline"></ha-icon>Limit sekcji to ${z.max_minutes} min</div>` : ""}
      <div class="btns wide">
        ${a ? `<button class="pill" data-zrun="queue"><ha-icon icon="mdi:playlist-plus"></ha-icon>Do kolejki</button><button class="pill strong" data-zrun="now"><ha-icon icon="mdi:play"></ha-icon>Teraz (przerwij)</button>`
          : `<button class="pill strong" data-zrun="now" ${vs === "unavailable" || vs === "missing" ? "disabled" : ""}><ha-icon icon="mdi:play"></ha-icon>Start ${num(sh.minutes)} min</button>`}
      </div>
      <div class="kvs three">
        <div class="kv"><b>${last ? esc(when(last.t)) : "–"}</b><span>ostatnio${last ? ` · ${mins(last.sec)}` : ""}</span></div>
        <div class="kv"><b>${mins(tot.sec || 0)}</b><span>łącznie</span></div>
        <div class="kv"><b>${num(tot.l || 0, 0)}<small>l</small></b><span>wody</span></div>
      </div>
      <div class="meta">${progs.length ? `W programach: ${progs.map((p) => `${esc(p.name)} (${num(p.zones.find((x) => x.zone_id === z.id).minutes)} min)`).join(", ")}` : "Nie należy do żadnego programu"}</div>
      <div class="btns"><button class="pill" data-open="zedit" data-id="${esc(z.id)}"><ha-icon icon="mdi:pencil-outline"></ha-icon>Ustawienia sekcji</button></div>`;
  }

  _zeditSheet() {
    const d = this._sheet.draft;
    const k = KIND[d.kind] || KIND.other;
    const valves = Object.keys(this._hass.states).filter((e) => ["switch", "valve", "light", "input_boolean"].includes(e.split(".")[0])).sort();
    const sensors = Object.keys(this._hass.states).filter((e) => e.startsWith("sensor.")).sort();
    const f = (key, label, unit, stepv, lo, hi, hint) => `<div class="fld row2"><span>${label}${hint ? `<small>${hint}</small>` : ""}</span><div class="stp">
      <button data-dstep="${key}" data-d="${-stepv}" data-lo="${lo}" data-hi="${hi}"><ha-icon icon="mdi:minus"></ha-icon></button>
      <input type="number" inputmode="decimal" data-df="${key}" data-t="num" value="${esc(d[key])}" step="${stepv}"><em>${unit}</em>
      <button data-dstep="${key}" data-d="${stepv}" data-lo="${lo}" data-hi="${hi}"><ha-icon icon="mdi:plus"></ha-icon></button></div></div>`;
    const st = d.entity && this._hass.states[d.entity];
    return `${this._sheetTop(d.icon || k.icon, k.color, d.id ? "Ustawienia sekcji" : "Nowa sekcja", "")}
      <label class="fld"><span>Nazwa</span><input data-df="name" value="${esc(d.name)}"></label>
      <label class="fld"><span>Zawór (encja)</span><input list="dl-valves" data-df="entity" value="${esc(d.entity)}" placeholder="switch.… / valve.…" autocomplete="off">
        <datalist id="dl-valves">${valves.map((e) => `<option value="${esc(e)}">${esc(this._hass.states[e].attributes.friendly_name || "")}</option>`).join("")}</datalist>
        ${d.entity ? `<small class="${st ? "" : "bad"}">${st ? `${esc(st.attributes.friendly_name || d.entity)} · ${esc(st.state)}` : "Nie ma takiej encji"}</small>` : ""}</label>
      <div class="fld"><span>Typ</span><div class="seg">${KINDS.map(([id, name, ic]) => `<button class="${d.kind === id ? "on" : ""}" data-dset="kind" data-v="${id}"><ha-icon icon="${ic}"></ha-icon>${name}</button>`).join("")}</div></div>
      ${f("manual_minutes", "Domyślny czas ręczny", "min", 1, 1, 600)}
      ${f("max_minutes", "Maks. czas otwarcia", "min", 5, 1, 600, "bezpiecznik – zamknie zawór zawsze")}
      ${f("flow_lpm", "Przepływ", "l/min", 1, 0, 1000, "do liczenia wody bez wodomierza")}
      <div class="fld row2"><span>Cykl i namaczanie<small>dzieli podlewanie, by woda wsiąkała</small></span>${this._tg(d.cycle_soak, `data-dtg="cycle_soak"`)}</div>
      ${d.cycle_soak ? `${f("cycle_minutes", "Jeden cykl maks.", "min", 1, 1, 240)}${f("soak_minutes", "Przerwa na wsiąkanie", "min", 5, 1, 480)}` : ""}
      <div class="fld row2"><span>Korekta od temperatury</span>${this._tg(d.weather_adjust, `data-dtg="weather_adjust"`)}</div>
      <div class="fld row2"><span>Sekcja włączona</span>${this._tg(d.enabled, `data-dtg="enabled"`)}</div>
      <label class="fld"><span>Czujnik wilgotności gleby (opcjonalnie)</span><input list="dl-moist" data-df="moisture_entity" value="${esc(d.moisture_entity)}" placeholder="sensor.…" autocomplete="off">
        <datalist id="dl-moist">${sensors.map((e) => `<option value="${esc(e)}">${esc(this._hass.states[e].attributes.friendly_name || "")}</option>`).join("")}</datalist></label>
      ${d.moisture_entity ? f("moisture_max", "Pomiń, gdy wilgotność od", "", 5, 0, 100000) : ""}
      <div class="btns wide">
        ${d.id ? `<button class="pill stop" data-zdel="1"><ha-icon icon="mdi:delete-outline"></ha-icon>Usuń</button>` : ""}
        <button class="pill" data-close="1">Anuluj</button>
        <button class="pill strong" data-zsave="1" ${d.name && d.entity ? "" : "disabled"}><ha-icon icon="mdi:content-save-outline"></ha-icon>Zapisz</button>
      </div>`;
  }

  _peditSheet() {
    const d = this._sheet.draft, s = this._snap;
    const sch = d.schedule;
    const zones = s.config.zones || [];
    const total = d.zones.reduce((t, z) => t + Number(z.minutes || 0), 0);
    const zrow = (z) => {
      const pz = d.zones.find((x) => x.zone_id === z.id);
      const pos = d.zones.indexOf(pz);
      const k = KIND[z.kind] || KIND.other;
      const over = pz && pz.minutes > z.max_minutes && !z.cycle_soak;
      return `<div class="pzr ${pz ? "on" : ""}">
        <button class="ck ${pz ? "on" : ""}" data-pzt="${esc(z.id)}">${pz ? `<ha-icon icon="mdi:check"></ha-icon>` : ""}</button>
        ${this._ic(z.icon || k.icon, "sm", pz ? k.color : "")}
        <div class="ht"><div class="n">${esc(z.name)}</div><div class="s">${k.name}${z.cycle_soak ? " · cykle" : ""}${over ? ` · <b class="bad">limit ${z.max_minutes} min</b>` : ""}</div></div>
        ${pz ? `<div class="stp sm"><button data-pzd="${esc(z.id)}" data-d="-1"><ha-icon icon="mdi:minus"></ha-icon></button>
          <input type="number" inputmode="decimal" data-pzm="${esc(z.id)}" value="${pz.minutes}" step="1"><em>min</em>
          <button data-pzd="${esc(z.id)}" data-d="1"><ha-icon icon="mdi:plus"></ha-icon></button></div>
          ${d.zones.length > 1 ? `<div class="ord"><button data-pzup="${esc(z.id)}" ${pos === 0 ? "disabled" : ""}><ha-icon icon="mdi:chevron-up"></ha-icon></button>
            <button data-pzdn="${esc(z.id)}" ${pos === d.zones.length - 1 ? "disabled" : ""}><ha-icon icon="mdi:chevron-down"></ha-icon></button></div>` : ""}` : ""}
      </div>`;
    };
    // chosen zones first, in watering order; the others below
    const ordered = [...d.zones.map((pz) => zones.find((z) => z.id === pz.zone_id)).filter(Boolean), ...zones.filter((z) => !d.zones.some((pz) => pz.zone_id === z.id))];
    return `${this._sheetTop("mdi:calendar-edit", "#7b6bff", d.id ? "Edycja programu" : "Nowy program", "")}
      <label class="fld"><span>Nazwa</span><input data-pf="name" value="${esc(d.name)}"></label>
      <div class="fld"><span>Godziny startu</span><div class="chips">
        ${d.start_times.map((t) => `<span class="chip time">${esc(t)}<button data-ptdel="${esc(t)}"><ha-icon icon="mdi:close"></ha-icon></button></span>`).join("")}
        <span class="addt"><input type="time" id="newtime" value="${d.start_times.length ? "20:00" : "05:00"}"><button class="pill sm" data-ptadd="1"><ha-icon icon="mdi:plus"></ha-icon>Dodaj</button></span></div></div>
      <div class="fld"><span>Kiedy</span><div class="seg">
        ${[["weekdays", "Dni tygodnia"], ["interval", "Co N dni"], ["odd", "Nieparzyste"], ["even", "Parzyste"]].map(([m, l]) => `<button class="${sch.mode === m ? "on" : ""}" data-psm="${m}">${l}</button>`).join("")}</div></div>
      ${sch.mode === "weekdays" ? `<div class="chips days">${DAYS.map((n, i) => `<button class="pill sm ${(sch.days || []).includes(i) ? "strong" : ""}" data-pday="${i}">${n}</button>`).join("")}
        <button class="pill sm" data-pdays="all">Codziennie</button><button class="pill sm" data-pdays="alt">Pn·Śr·Pt·Nd</button></div>` : ""}
      ${sch.mode === "interval" ? `<div class="fld row2"><span>Co ile dni</span><div class="stp"><button data-pev="-1"><ha-icon icon="mdi:minus"></ha-icon></button>
        <input type="number" data-pevery="1" value="${sch.every || 2}"><em>dni</em><button data-pev="1"><ha-icon icon="mdi:plus"></ha-icon></button></div></div>
        <label class="fld row2"><span>Licząc od dnia<small>pierwszy dzień podlewania</small></span><input type="date" data-panchor="1" value="${esc(sch.anchor || "")}"></label>` : ""}
      <div class="fld"><span>Sezon <small>nic nie zaznaczone = cały rok</small></span><div class="chips months">${MONTHS.map((n, i) => `<button class="pill sm ${(d.months || []).includes(i + 1) ? "strong" : ""}" data-pmon="${i + 1}">${n}</button>`).join("")}</div></div>
      <div class="fld"><span>Sekcje i czasy <small>kolejność = kolejność podlewania</small></span></div>
      <div class="pzl">${zones.length ? ordered.map(zrow).join("") : `<div class="dim">Najpierw dodaj sekcje</div>`}</div>
      <div class="fld row2"><span>Pomijaj, gdy pogoda mówi „nie”</span>${this._tg(d.weather_skip, `data-ptg="weather_skip"`)}</div>
      <div class="fld row2"><span>Koryguj czas od temperatury</span>${this._tg(d.weather_adjust, `data-ptg="weather_adjust"`)}</div>
      <div class="sum">Razem <b>${mins(total * 60)}</b> · ${d.start_times.length}× dziennie</div>
      <div class="btns wide">
        ${d.id ? `<button class="pill stop" data-pdel="1"><ha-icon icon="mdi:delete-outline"></ha-icon>Usuń</button><button class="pill" data-pcopy="1"><ha-icon icon="mdi:content-copy"></ha-icon>Kopiuj</button>` : ""}
        <button class="pill" data-close="1">Anuluj</button>
        <button class="pill strong" data-psave="1" ${d.zones.length && d.start_times.length ? "" : "disabled"}><ha-icon icon="mdi:content-save-outline"></ha-icon>Zapisz</button>
      </div>`;
  }

  // ------------------------------------------------------------ new schedule wizard

  _wizSchedule(w) {
    if (w.when === "daily") return { mode: "weekdays", days: [0, 1, 2, 3, 4, 5, 6] };
    if (w.when === "every") return { mode: "interval", every: w.every, anchor: new Date(this._now()).toISOString().slice(0, 10) };
    if (w.when === "mwf") return { mode: "weekdays", days: [0, 2, 4] };
    if (w.when === "weekend") return { mode: "weekdays", days: [5, 6] };
    return { mode: "weekdays", days: w.days.slice().sort() };
  }

  _wizWhenText(w) {
    if (w.when === "daily") return "codziennie";
    if (w.when === "every") return w.every === 2 ? "co drugi dzień" : `co ${w.every} dni`;
    if (w.when === "mwf") return "pn, śr, pt";
    if (w.when === "weekend") return "w weekend";
    return w.days.length === 7 ? "codziennie" : w.days.slice().sort().map((d) => DAYS[d].toLowerCase()).join(", ");
  }

  _wizMonths(w) { return w.season === "apr_sep" ? [4, 5, 6, 7, 8, 9] : w.season === "may_aug" ? [5, 6, 7, 8] : []; }

  _wizAutoName(w) {
    const zones = Object.keys(w.zones).map((id) => this._zone(id)).filter(Boolean);
    const kinds = new Set(zones.map((z) => z.kind));
    const what = zones.length === (this._snap.config.zones || []).length && zones.length > 1 ? "Cały ogród"
      : zones.length === 1 ? zones[0].name : kinds.size === 1 ? (KIND[[...kinds][0]] || KIND.other).name : "Wybrane sekcje";
    const t = w.times.length ? (Number(w.times[0].slice(0, 2)) < 12 ? "rano" : "wieczorem") : "";
    return `${what} ${t}`.trim();
  }

  _wizTemplate(id) {
    const zones = this._snap.config.zones || [];
    const pick = (kind) => { const l = zones.filter((z) => z.kind === kind); return l.length ? l : zones; };
    const set = (list, min) => Object.fromEntries(list.map((z) => [z.id, min]));
    const sh = this._sheet;
    if (id === "lawn") Object.assign(sh, { zones: set(pick("lawn"), 15), min: 15, same: true, when: "daily", season: "apr_sep", times: ["05:00"] });
    if (id === "drip") Object.assign(sh, { zones: set(pick("drip"), 25), min: 25, same: true, when: "every", every: 2, season: "apr_sep", times: ["20:00"] });
    if (id === "heat") Object.assign(sh, { zones: set(pick("lawn"), 10), min: 10, same: true, when: "daily", season: "may_aug", times: ["05:00", "21:00"] });
    sh.nameTouched = false;
    sh.name = this._wizAutoName(sh);
    sh.step = 5;
  }

  _wizSheet() {
    const w = this._sheet, s = this._snap;
    const zones = s.config.zones || [];
    const sel = Object.keys(w.zones);
    const steps = ["Start", "Co podlać", "Jak długo", "Kiedy", "O której", "Gotowe"];
    const dots = `<div class="wdots">${steps.slice(1).map((n, i) => `<i class="${w.step > i ? "on" : ""} ${w.step === i + 1 ? "cur" : ""}"></i>`).join("")}</div>`;
    const big = (attr, ic, title, sub, on) => `<button class="wbig ${on ? "on" : ""}" ${attr}>${this._ic(ic, "", on ? "#3ccfe6" : "")}<div class="ht"><div class="n">${title}</div>${sub ? `<div class="s">${sub}</div>` : ""}</div>${on ? `<ha-icon class="wck" icon="mdi:check-circle"></ha-icon>` : ""}</button>`;
    const total = sel.reduce((t, id) => t + Number(w.zones[id] || 0), 0);
    let body = "", next = true;
    if (w.step === 0) {
      body = `<div class="wq">Jak chcesz zacząć?</div>
        ${big(`data-wtpl="lawn"`, "mdi:sprinkler-variant", "Trawnik rano", "trawniki po 15 min, codziennie 5:00, kwiecień–wrzesień")}
        ${big(`data-wtpl="drip"`, "mdi:water-outline", "Kropla wieczorem", "linie kroplujące po 25 min, co drugi dzień 20:00")}
        ${big(`data-wtpl="heat"`, "mdi:white-balance-sunny", "Upał", "trawniki po 10 min, 2× dziennie, maj–sierpień")}
        ${big(`data-wgo="1"`, "mdi:pencil-plus-outline", "Od zera", "wybierz wszystko sam, krok po kroku")}
        <button class="pill wlink" data-open="pedit" data-id=""><ha-icon icon="mdi:tune-variant"></ha-icon>Edytor zaawansowany</button>`;
      next = false;
    } else if (w.step === 1) {
      body = `<div class="wq">Które sekcje podlać?</div>
        <div class="wgrid">${zones.map((z) => { const k = KIND[z.kind] || KIND.other, on = w.zones[z.id] != null;
          return `<button class="wz ${on ? "on" : ""}" data-wz="${esc(z.id)}" style="--k:${k.color}">${this._ic(z.icon || k.icon, "", on ? k.color : "")}<b>${esc(z.name)}</b><span>${k.name}</span>${on ? `<ha-icon class="wck" icon="mdi:check-circle"></ha-icon>` : ""}</button>`; }).join("")}</div>
        <div class="btns"><button class="pill sm" data-wzall="1">${sel.length === zones.length ? "Odznacz wszystkie" : "Zaznacz wszystkie"}</button>
          ${zones.some((z) => z.kind === "lawn") ? `<button class="pill sm" data-wzkind="lawn">Trawniki</button>` : ""}${zones.some((z) => z.kind === "drip") ? `<button class="pill sm" data-wzkind="drip">Kropla</button>` : ""}</div>`;
      next = sel.length > 0;
    } else if (w.step === 2) {
      body = `<div class="wq">Jak długo podlewać?</div>
        <div class="seg"><button class="${w.same ? "on" : ""}" data-wsame="1">Każda tyle samo</button><button class="${!w.same ? "on" : ""}" data-wsame="0">Osobno</button></div>
        ${w.same ? `<div class="wmin"><button class="rnd big" data-wmin="-5"><ha-icon icon="mdi:minus"></ha-icon></button><div class="wv"><b>${w.min}</b><span>min na sekcję</span></div>
          <button class="rnd big" data-wmin="5"><ha-icon icon="mdi:plus"></ha-icon></button></div>
          <div class="chips wc">${[5, 10, 15, 20, 30, 45].map((m) => `<button class="pill sm ${w.min === m ? "strong" : ""}" data-wminset="${m}">${m} min</button>`).join("")}</div>`
        : `<div class="pzl">${sel.map((id) => { const z = this._zone(id) || {}; return `<div class="pzr on"><div class="ht"><div class="n">${esc(z.name)}</div></div>
            <div class="stp"><button data-wzm="${esc(id)}" data-d="-1"><ha-icon icon="mdi:minus"></ha-icon></button><input type="number" inputmode="decimal" data-wzmin="${esc(id)}" value="${w.zones[id]}"><em>min</em>
            <button data-wzm="${esc(id)}" data-d="1"><ha-icon icon="mdi:plus"></ha-icon></button></div></div>`; }).join("")}</div>`}
        <div class="sum">Jedno podlewanie: <b>${mins(total * 60)}</b>${sel.length > 1 ? ` · sekcje po kolei` : ""}</div>
        ${sel.some((id) => { const z = this._zone(id); return z && !z.cycle_soak && w.zones[id] > z.max_minutes; }) ? `<div class="warn"><ha-icon icon="mdi:shield-alert-outline"></ha-icon>Część sekcji ma limit krótszy niż ten czas – zostanie przycięty</div>` : ""}`;
    } else if (w.step === 3) {
      body = `<div class="wq">Kiedy podlewać?</div>
        ${big(`data-wwhen="daily"`, "mdi:calendar-today", "Codziennie", "", w.when === "daily")}
        ${big(`data-wwhen="every"`, "mdi:calendar-sync", w.when === "every" && w.every !== 2 ? `Co ${w.every} dni` : "Co drugi dzień", "np. kropla", w.when === "every")}
        ${w.when === "every" ? `<div class="fld row2"><span>Co ile dni</span><div class="stp"><button data-wev="-1"><ha-icon icon="mdi:minus"></ha-icon></button>
          <input type="number" readonly value="${w.every}"><em>dni</em><button data-wev="1"><ha-icon icon="mdi:plus"></ha-icon></button></div></div>` : ""}
        ${big(`data-wwhen="mwf"`, "mdi:calendar-week", "Pn, śr, pt", "3× w tygodniu", w.when === "mwf")}
        ${big(`data-wwhen="weekend"`, "mdi:calendar-weekend", "W weekend", "sobota i niedziela", w.when === "weekend")}
        ${big(`data-wwhen="custom"`, "mdi:calendar-edit", "Wybrane dni", "", w.when === "custom")}
        ${w.when === "custom" ? `<div class="chips days">${DAYS.map((n, i) => `<button class="pill sm ${w.days.includes(i) ? "strong" : ""}" data-wday="${i}">${n}</button>`).join("")}</div>` : ""}
        <div class="fld"><span>Sezon</span><div class="seg"><button class="${w.season === "all" ? "on" : ""}" data-wseason="all">Cały rok</button>
          <button class="${w.season === "apr_sep" ? "on" : ""}" data-wseason="apr_sep">Kwi–wrz</button><button class="${w.season === "may_aug" ? "on" : ""}" data-wseason="may_aug">Maj–sie</button></div></div>`;
      next = w.when !== "custom" || w.days.length > 0;
    } else if (w.step === 4) {
      const preset = ["04:00", "05:00", "06:00", "19:00", "20:00", "21:00"];
      body = `<div class="wq">O której?</div><div class="hint">Możesz wybrać kilka godzin. Najlepiej rano, przed 6:00 – mniej wody paruje.</div>
        <div class="wtimes">${preset.map((t) => `<button class="wt ${w.times.includes(t) ? "on" : ""}" data-wtime="${t}">${t}</button>`).join("")}</div>
        <div class="fld row2"><span>Inna godzina</span><span class="addt"><input type="time" id="wnewtime" value="07:30"><button class="pill sm" data-wtimeadd="1"><ha-icon icon="mdi:plus"></ha-icon>Dodaj</button></span></div>
        ${w.times.filter((t) => !preset.includes(t)).length ? `<div class="chips">${w.times.filter((t) => !preset.includes(t)).map((t) => `<span class="chip time">${t}<button data-wtime="${t}"><ha-icon icon="mdi:close"></ha-icon></button></span>`).join("")}</div>` : ""}`;
      next = w.times.length > 0;
    } else {
      if (!w.nameTouched) w.name = this._wizAutoName(w);
      const months = this._wizMonths(w);
      body = `<div class="wq">Wszystko gra?</div>
        <label class="fld"><span>Nazwa</span><input data-wname="1" value="${esc(w.name)}"></label>
        <div class="wsum">
          <div class="li" data-wto="1">${this._ic("mdi:sprinkler-variant", "sm", "#3ccfe6")}<div class="ht"><div class="n">${sel.map((id) => esc((this._zone(id) || {}).name)).join(", ")}</div><div class="s">${w.same ? `po ${w.min} min` : "czasy osobno"} · razem ${mins(total * 60)}</div></div><ha-icon icon="mdi:pencil-outline"></ha-icon></div>
          <div class="li" data-wto="3">${this._ic("mdi:calendar-clock", "sm", "#7b6bff")}<div class="ht"><div class="n">${esc(this._wizWhenText(w))}</div><div class="s">${months.length ? `${MONTHS[months[0] - 1]}–${MONTHS[months[months.length - 1] - 1].toLowerCase()}` : "cały rok"}</div></div><ha-icon icon="mdi:pencil-outline"></ha-icon></div>
          <div class="li" data-wto="4">${this._ic("mdi:clock-outline", "sm", "#ffb547")}<div class="ht"><div class="n">o ${w.times.slice().sort().join(", ")}</div><div class="s">${w.times.length}× dziennie</div></div><ha-icon icon="mdi:pencil-outline"></ha-icon></div>
        </div>
        <div class="fld row2"><span>Pomijaj, gdy pada lub ma padać</span>${this._tg(w.weather_skip, `data-wtg="weather_skip"`)}</div>
        <div class="fld row2"><span>Dłużej w upał, krócej gdy chłodno</span>${this._tg(w.weather_adjust, `data-wtg="weather_adjust"`)}</div>`;
      next = sel.length > 0 && w.times.length > 0 && w.name.trim().length > 0;
    }
    const nav = w.step === 0 ? "" : `<div class="btns wide wnav"><button class="pill" data-wback="1"><ha-icon icon="mdi:chevron-left"></ha-icon>Wstecz</button>
      ${w.step < 5 ? `<button class="pill strong" data-wnext="1" ${next ? "" : "disabled"}>Dalej<ha-icon icon="mdi:chevron-right"></ha-icon></button>`
        : `<button class="pill strong" data-wsave="1" ${next ? "" : "disabled"}><ha-icon icon="mdi:check"></ha-icon>Zapisz harmonogram</button>`}</div>`;
    return `${this._sheetTop("mdi:calendar-plus", "#3ccfe6", "Nowy harmonogram", w.step ? `Krok ${w.step} z 5 · ${steps[w.step]}` : "")}${w.step ? dots : ""}${body}${nav}`;
  }

  _runSheet() {
    const sh = this._sheet, s = this._snap;
    const progs = s.config.programs || [];
    const zones = s.config.zones || [];
    const busy = !!s.active;
    const selCount = Object.keys(sh.sel).length;
    return `${this._sheetTop("mdi:play-circle-outline", "#5fd39a", "Uruchom teraz", "bez sprawdzania pogody")}
      <div class="seg"><button class="${sh.mode === "program" ? "on" : ""}" data-rmode="program">Program</button><button class="${sh.mode === "zones" ? "on" : ""}" data-rmode="zones">Wybrane sekcje</button></div>
      ${sh.mode === "program" ? (progs.length ? progs.map((p) => `<div class="li">${this._ic("mdi:calendar-clock", "sm", "#7b6bff")}
          <div class="ht"><div class="n">${esc(p.name)}</div><div class="s">${mins(p.zones.reduce((t, z) => t + z.minutes, 0) * 60)} · ${p.zones.length} sekcji</div></div>
          <button class="pill strong sm" data-rprog="${esc(p.id)}">${busy ? "Do kolejki" : "Start"}</button></div>`).join("") : `<div class="dim">Brak programów</div>`)
        : `<div class="pzr allrow"><button class="ck ${selCount === zones.length && zones.length ? "on" : ""}" data-rall="1">${selCount === zones.length && zones.length ? `<ha-icon icon="mdi:check"></ha-icon>` : ""}</button>
            <div class="ht"><div class="n">Wszystkie sekcje</div><div class="s">każda po tyle samo</div></div>
            <div class="stp sm"><button data-rallm="-1"><ha-icon icon="mdi:minus"></ha-icon></button><input type="number" data-rallmin="1" value="${sh.all || 10}"><em>min</em><button data-rallm="1"><ha-icon icon="mdi:plus"></ha-icon></button></div></div>
          ${zones.map((z) => { const m = sh.sel[z.id]; const k = KIND[z.kind] || KIND.other; return `<div class="pzr ${m ? "on" : ""}">
            <button class="ck ${m ? "on" : ""}" data-rz="${esc(z.id)}">${m ? `<ha-icon icon="mdi:check"></ha-icon>` : ""}</button>${this._ic(z.icon || k.icon, "sm", m ? k.color : "")}
            <div class="ht"><div class="n">${esc(z.name)}</div></div>
            ${m ? `<div class="stp sm"><button data-rzd="${esc(z.id)}" data-d="-1"><ha-icon icon="mdi:minus"></ha-icon></button><input type="number" data-rzm="${esc(z.id)}" value="${m}"><em>min</em><button data-rzd="${esc(z.id)}" data-d="1"><ha-icon icon="mdi:plus"></ha-icon></button></div>` : ""}</div>`; }).join("")}
          <div class="sum">Razem <b>${mins(Object.values(sh.sel).reduce((t, m) => t + Number(m || 0), 0) * 60)}</b></div>
          <div class="btns wide"><button class="pill strong" data-rzones="1" ${selCount ? "" : "disabled"}><ha-icon icon="mdi:play"></ha-icon>${busy ? "Do kolejki" : "Start"}${selCount ? ` (${selCount})` : ""}</button></div>`}`;
  }

  _confirmSheet() {
    const sh = this._sheet;
    return `<div class="cq">${esc(sh.text)}</div><div class="btns wide"><button class="pill" data-close="1">Anuluj</button>
      ${sh.alt ? `<button class="pill" data-alt="1">${esc(sh.alt.label)}</button>` : ""}<button class="pill strong" data-yes="1">${esc(sh.yes || "Tak")}</button></div>`;
  }

  _confirm(text, fn, opts = {}) {
    this._sheetBefore = this._sheet;
    this._sheet = { type: "confirm", text, fn, alt: opts.alt, yes: opts.yes };
    this._drawSheet();
  }

  // ------------------------------------------------------------ events

  _tick() {
    const root = this.shadowRoot;
    if (!root || !this._snap) return;
    const now = this._now();
    const all = (sel) => [...root.querySelectorAll(sel), ...(this._layer ? this._layer.shadowRoot.querySelectorAll(sel) : [])];
    for (const el of all("[data-count]")) {
      const end = Date.parse(el.dataset.count);
      if (!isNaN(end)) el.textContent = clock((end - now) / 1000);
    }
    for (const el of all("[data-ring]")) {
      const end = Date.parse(el.dataset.until);
      if (isNaN(end)) continue;
      const C = Number(el.dataset.ring), tot = Number(el.dataset.rtotal) || 1;
      const pct = Math.max(0, Math.min(1, 1 - (end - now) / 1000 / tot));
      el.setAttribute("stroke-dasharray", `${(C * pct).toFixed(1)} ${C.toFixed(1)}`);
    }
  }

  _input(e, commit) {
    const t = e.target, d = t.dataset;
    const val = d.t === "num" || t.type === "number" ? (t.value === "" ? "" : Number(t.value)) : t.value;
    if (d.sf != null) {
      this._sdraft[d.sf] = val;
      if (commit) this._render();
      else { const bar = this.shadowRoot.querySelector(".savebar"); if (bar) bar.classList.add("show"); }
      return;
    }
    const sh = this._sheet;
    if (!sh) return;
    if (d.df != null) { sh.draft[d.df] = val; if (commit) this._drawSheet(); return; }
    if (d.pf != null) { sh.draft[d.pf] = val; return; }
    if (d.zminput) { sh.minutes = Number(t.value) || 1; if (commit) this._drawSheet(); return; }
    if (d.pzm) { const pz = sh.draft.zones.find((x) => x.zone_id === d.pzm); if (pz) pz.minutes = Math.max(0.5, Number(t.value) || 1); if (commit) this._drawSheet(); return; }
    if (d.pevery) { sh.draft.schedule.every = Math.max(1, Number(t.value) || 1); return; }
    if (d.panchor) { sh.draft.schedule.anchor = t.value; return; }
    if (d.wname) { sh.name = t.value; sh.nameTouched = true; if (commit) this._drawSheet(); return; }
    if (d.wzmin) { sh.zones[d.wzmin] = Math.max(1, Number(t.value) || 1); if (commit) this._drawSheet(); return; }
    if (d.rzm) { sh.sel[d.rzm] = Math.max(0.5, Number(t.value) || 1); return; }
    if (d.rallmin) { sh.all = Math.max(1, Number(t.value) || 10); if (commit) { for (const k of Object.keys(sh.sel)) sh.sel[k] = sh.all; this._drawSheet(); } return; }
  }

  async _click(e) {
    const ovl = this._ovl();
    if (e.target === ovl) { if (this._sheet && this._sheet.type === "confirm") { this._sheet = this._sheetBefore; this._drawSheet(); } else this._closeSheet(); return; }
    const b = e.target.closest("button, [data-open], [data-wto]");
    if (!b || b.disabled) return;
    const d = b.dataset;
    const sh = this._sheet;

    if (d.tab) { this._tab = d.tab; if (d.tab !== "settings") this._sdraft = null; return this._render(); }
    if (d.close) {
      if (sh && sh.type === "confirm" && this._sheetBefore) { this._sheet = this._sheetBefore; this._sheetBefore = null; return this._drawSheet(); }
      return this._closeSheet();
    }
    if (d.yes && sh && sh.type === "confirm") { const fn = sh.fn; this._sheetBefore = null; this._closeSheet(); return fn(); }
    if (d.alt && sh && sh.type === "confirm" && sh.alt) { const fn = sh.alt.fn; this._sheetBefore = null; this._closeSheet(); return fn(); }
    if (d.open) return this._openSheet(d.open, d.id);
    if (d.wto && sh && sh.type === "wiz") { sh.step = Number(d.wto); return this._drawSheet(); }

    // ---- commands
    if (d.c) {
      const data = {};
      for (const k of ["program_id", "token", "decision", "mode", "at"]) if (d[k] != null) data[k] = d[k];
      if (d.hours) data.hours = Number(d.hours);
      if (d.enabled != null) data.enabled = d.enabled === "1";
      const run = async () => {
        b.classList.add("busy");
        try {
          const r = await this._cmd(d.c, data);
          if (d.c === "run_program") this._toast(this._snap.active ? "Dodano do kolejki" : "Start programu");
          if ((d.c === "skip_next" || d.c === "skip_slot") && r != null) this._toast(r ? "Ten start zostanie pominięty" : "Przywrócono");
          if (d.c === "rain_delay") this._toast(`Wstrzymano na ${d.hours} h`);
        } finally { b.classList.remove("busy"); }
      };
      if (d.c === "run_program" && d.busy) {
        return this._confirm("Teraz trwa podlewanie. Co zrobić z tym programem?", () => this._cmd("run_program", { ...data, now: true }),
          { yes: "Przerwij i uruchom", alt: { label: "Do kolejki", fn: () => run() } });
      }
      return d.confirm ? this._confirm(d.confirm, run) : run();
    }

    // ---- settings tab
    const sd = this._sdraft;
    if (d.sset && sd) { sd[d.sset] = d.v; return this._render(); }
    if (d.stg && sd) { sd[d.stg] = !sd[d.stg]; return this._render(); }
    if (d.sstep && sd) { sd[d.sstep] = this._stepv(sd[d.sstep], d); return this._render(); }
    if (d.snotify && sd) {
      const l = sd.notify_targets || (sd.notify_targets = []);
      const i = l.indexOf(d.snotify); if (i >= 0) l.splice(i, 1); else l.push(d.snotify);
      return this._render();
    }
    if (d.sreset) { this._sdraft = null; return this._render(); }
    if (d.ssave && sd) {
      const res = await this._ws("nawadnianie/save", { kind: "settings", data: sd });
      this._sdraft = clone(res); this._toast("Zapisano ustawienia");
      return this._render();
    }

    if (!sh) return;
    // ---- zone quick run
    if (d.zmin) { sh.minutes = Number(d.zmin); return this._drawSheet(); }
    if (d.zmd) { sh.minutes = Math.max(1, Math.round(sh.minutes + Number(d.zmd))); return this._drawSheet(); }
    if (d.zrun) {
      await this._cmd("run_zone", { zone_id: sh.id, minutes: sh.minutes, now: d.zrun === "now" });
      this._toast(d.zrun === "queue" ? "Dodano do kolejki" : "Start");
      return this._closeSheet();
    }
    // ---- zone editor
    if (d.dset) { sh.draft[d.dset] = d.v; return this._drawSheet(); }
    if (d.dtg) { sh.draft[d.dtg] = !sh.draft[d.dtg]; return this._drawSheet(); }
    if (d.dstep) { sh.draft[d.dstep] = this._stepv(sh.draft[d.dstep], d); return this._drawSheet(); }
    if (d.zsave) {
      await this._ws("nawadnianie/save", { kind: "zone", data: sh.draft });
      this._toast("Zapisano sekcję");
      return this._closeSheet();
    }
    if (d.zdel) {
      const id = sh.draft.id;
      return this._confirm(`Usunąć sekcję „${sh.draft.name}”? Zniknie też z programów.`, async () => { await this._ws("nawadnianie/delete", { kind: "zone", id }); this._toast("Usunięto"); });
    }
    // ---- program editor
    const p = sh.draft;
    if (d.ptdel) { p.start_times = p.start_times.filter((x) => x !== d.ptdel); return this._drawSheet(); }
    if (d.ptadd) {
      const v = this._layer.shadowRoot.getElementById("newtime").value;
      if (v && !p.start_times.includes(v)) { p.start_times.push(v); p.start_times.sort(); }
      return this._drawSheet();
    }
    if (d.psm) {
      p.schedule = d.psm === "weekdays" ? { mode: "weekdays", days: (p.schedule.days && p.schedule.days.length ? p.schedule.days : [0, 1, 2, 3, 4, 5, 6]) }
        : d.psm === "interval" ? { mode: "interval", every: p.schedule.every || 2, anchor: p.schedule.anchor || new Date().toISOString().slice(0, 10) } : { mode: d.psm };
      return this._drawSheet();
    }
    if (d.pday != null) {
      const i = Number(d.pday), days = p.schedule.days || (p.schedule.days = []);
      const at = days.indexOf(i); if (at >= 0) days.splice(at, 1); else days.push(i);
      days.sort(); return this._drawSheet();
    }
    if (d.pdays) { p.schedule.days = d.pdays === "all" ? [0, 1, 2, 3, 4, 5, 6] : [0, 2, 4, 6]; return this._drawSheet(); }
    if (d.pev) { p.schedule.every = Math.max(1, Math.min(60, (p.schedule.every || 2) + Number(d.pev))); return this._drawSheet(); }
    if (d.pmon) {
      const m = Number(d.pmon), l = p.months || (p.months = []);
      const at = l.indexOf(m); if (at >= 0) l.splice(at, 1); else l.push(m);
      l.sort((a, b2) => a - b2); return this._drawSheet();
    }
    if (d.pzt) {
      const at = p.zones.findIndex((x) => x.zone_id === d.pzt);
      if (at >= 0) p.zones.splice(at, 1);
      else {
        const z = this._zone(d.pzt);
        p.zones.push({ zone_id: d.pzt, minutes: z ? Math.min(z.manual_minutes || 10, z.max_minutes || 60) : 10 });
      }
      return this._drawSheet();
    }
    if (d.pzup || d.pzdn) {
      const i = p.zones.findIndex((x) => x.zone_id === (d.pzup || d.pzdn)), j = d.pzup ? i - 1 : i + 1;
      if (i >= 0 && j >= 0 && j < p.zones.length) [p.zones[i], p.zones[j]] = [p.zones[j], p.zones[i]];
      return this._drawSheet();
    }
    if (d.pcopy) {
      const c = clone(p); delete c.id; c.name = `${p.name} (kopia)`; c.enabled = false;
      this._sheet = { type: "pedit", draft: c };
      this._toast("Kopia – zmień i zapisz (zapisze się wyłączona)");
      return this._drawSheet();
    }
    if (d.pzd) { const pz = p.zones.find((x) => x.zone_id === d.pzd); if (pz) pz.minutes = Math.max(1, Math.round(pz.minutes + Number(d.d))); return this._drawSheet(); }
    if (d.ptg) { p[d.ptg] = !p[d.ptg]; return this._drawSheet(); }
    if (d.psave) {
      await this._ws("nawadnianie/save", { kind: "program", data: p });
      this._toast("Zapisano program");
      return this._closeSheet();
    }
    if (d.pdel) {
      const id = p.id;
      return this._confirm(`Usunąć program „${p.name}”?`, async () => { await this._ws("nawadnianie/delete", { kind: "program", id }); this._toast("Usunięto"); });
    }
    // ---- wizard
    if (sh.type === "wiz") {
      const w = sh, zones = this._snap.config.zones || [];
      if (d.wtpl) { this._wizTemplate(d.wtpl); return this._drawSheet(); }
      if (d.wgo) { w.step = 1; return this._drawSheet(); }
      if (d.wnext) { w.step = Math.min(5, w.step + 1); return this._drawSheet(); }
      if (d.wback) { w.step = Math.max(0, w.step - 1); return this._drawSheet(); }
      if (d.wz) { if (w.zones[d.wz] != null) delete w.zones[d.wz]; else w.zones[d.wz] = w.min; return this._drawSheet(); }
      if (d.wzall) { if (Object.keys(w.zones).length === zones.length) w.zones = {}; else for (const z of zones) w.zones[z.id] = w.zones[z.id] ?? w.min; return this._drawSheet(); }
      if (d.wzkind) { w.zones = Object.fromEntries(zones.filter((z) => z.kind === d.wzkind).map((z) => [z.id, w.min])); return this._drawSheet(); }
      if (d.wsame != null) { w.same = d.wsame === "1"; if (w.same) for (const k of Object.keys(w.zones)) w.zones[k] = w.min; return this._drawSheet(); }
      if (d.wmin || d.wminset) {
        w.min = d.wminset ? Number(d.wminset) : Math.max(1, Math.min(240, w.min + Number(d.wmin)));
        for (const k of Object.keys(w.zones)) w.zones[k] = w.min;
        return this._drawSheet();
      }
      if (d.wzm) { w.zones[d.wzm] = Math.max(1, Math.round((w.zones[d.wzm] || w.min) + Number(d.d))); return this._drawSheet(); }
      if (d.wev) { w.every = Math.max(2, Math.min(14, w.every + Number(d.wev))); return this._drawSheet(); }
      if (d.wwhen) { w.when = d.wwhen; return this._drawSheet(); }
      if (d.wday != null) { const i = Number(d.wday), at = w.days.indexOf(i); if (at >= 0) w.days.splice(at, 1); else w.days.push(i); return this._drawSheet(); }
      if (d.wseason) { w.season = d.wseason; return this._drawSheet(); }
      if (d.wtime) { const at = w.times.indexOf(d.wtime); if (at >= 0) w.times.splice(at, 1); else w.times.push(d.wtime); w.times.sort(); return this._drawSheet(); }
      if (d.wtimeadd) { const v = this._layer.shadowRoot.getElementById("wnewtime").value; if (v && !w.times.includes(v)) { w.times.push(v); w.times.sort(); } return this._drawSheet(); }
      if (d.wtg) { w[d.wtg] = !w[d.wtg]; return this._drawSheet(); }
      if (d.wsave) {
        const order = zones.map((z) => z.id);
        const prog = { name: w.name.trim(), enabled: true, start_times: w.times.slice().sort(), schedule: this._wizSchedule(w), months: this._wizMonths(w),
          zones: Object.keys(w.zones).sort((a, b2) => order.indexOf(a) - order.indexOf(b2)).map((id) => ({ zone_id: id, minutes: Number(w.zones[id]) })),
          weather_skip: w.weather_skip, weather_adjust: w.weather_adjust };
        await this._ws("nawadnianie/save", { kind: "program", data: prog });
        this._toast(`Zapisano „${prog.name}”`);
        this._tab = "programs";
        this._closeSheet();
        return this._render();
      }
    }
    // ---- run sheet
    if (d.rmode) { sh.mode = d.rmode; return this._drawSheet(); }
    if (d.rprog) { await this._cmd("run_program", { program_id: d.rprog }); this._toast(this._snap.active ? "Dodano do kolejki" : "Start"); return this._closeSheet(); }
    if (d.rall) {
      const zones = this._snap.config.zones || [];
      if (Object.keys(sh.sel).length === zones.length) sh.sel = {};
      else for (const z of zones) sh.sel[z.id] = sh.all || 10;
      return this._drawSheet();
    }
    if (d.rallm) {
      sh.all = Math.max(1, Math.min(120, (sh.all || 10) + Number(d.rallm)));
      for (const k of Object.keys(sh.sel)) sh.sel[k] = sh.all;
      return this._drawSheet();
    }
    if (d.rz) { if (sh.sel[d.rz]) delete sh.sel[d.rz]; else { const z = this._zone(d.rz); sh.sel[d.rz] = z ? z.manual_minutes : 10; } return this._drawSheet(); }
    if (d.rzd) { sh.sel[d.rzd] = Math.max(1, Math.round((sh.sel[d.rzd] || 10) + Number(d.d))); return this._drawSheet(); }
    if (d.rzones) {
      const order = (this._snap.config.zones || []).map((x) => x.id);
      const zones = Object.entries(sh.sel).sort((a, b2) => order.indexOf(a[0]) - order.indexOf(b2[0])).map(([zone_id, minutes]) => ({ zone_id, minutes }));
      await this._cmd("run_zones", { zones });
      this._toast(this._snap.active ? "Dodano do kolejki" : "Start");
      return this._closeSheet();
    }
  }

  _stepv(cur, d) {
    const st = Number(d.d), lo = Number(d.lo ?? -1e9), hi = Number(d.hi ?? 1e9);
    const v = Math.round(((Number(cur) || 0) + st) * 100) / 100;
    return Math.max(lo, Math.min(hi, v));
  }
}

const CSS = `
:host { display: block;
  --txt: #15171c; --sub: rgba(21,23,28,.6); --glass: rgba(255,255,255,.42); --glass-b: rgba(255,255,255,.6); --card: rgba(255,255,255,.5);
  --icon-bg: rgba(255,255,255,.6); --line: rgba(20,22,30,.08); --shadow: 0 6px 22px rgba(40,40,80,.08);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, system-ui, sans-serif; color: var(--txt); }
:host([night]) { --txt: #f2f3f6; --sub: rgba(242,243,246,.6); --glass: rgba(255,255,255,.05); --glass-b: rgba(255,255,255,.1); --card: rgba(255,255,255,.055);
  --icon-bg: rgba(255,255,255,.08); --line: rgba(255,255,255,.08); --shadow: 0 8px 26px rgba(0,0,0,.3); }
ha-card { position: relative; overflow: hidden; border-radius: 26px; border: 1px solid var(--glass-b); color: var(--txt);
  background: radial-gradient(600px 400px at 0% 0%, rgba(60,207,230,.16), transparent 60%), radial-gradient(600px 400px at 100% 100%, rgba(123,107,255,.16), transparent 60%), var(--glass);
  -webkit-backdrop-filter: blur(28px) saturate(140%); backdrop-filter: blur(28px) saturate(140%); box-shadow: var(--shadow); }
ha-card.embedded { background: transparent; border: 0; box-shadow: none; -webkit-backdrop-filter: none; backdrop-filter: none; border-radius: 0; }
.wrap { padding: 14px 14px 16px; }
ha-card.embedded .wrap { padding: 0; }
ha-card.plain { background: var(--ha-card-background, var(--card-background-color)); border: 1px solid var(--divider-color, rgba(0,0,0,.08)); border-radius: 22px;
  box-shadow: none; -webkit-backdrop-filter: none; backdrop-filter: none; }
:host([night]) ha-card.plain { border-color: rgba(255,255,255,.08); }
ha-card.plain .wrap { padding: 14px; }
ha-card.plain .card, ha-card.plain .zt { background: rgba(127,127,127,.08); }
.head { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; }
.ht { flex: 1; min-width: 0; } .ht .n { font-size: 16px; font-weight: 650; line-height: 1.2; } .ht .s { font-size: 13px; color: var(--sub); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; }
.head .ht .n { font-size: 19px; } .head .ht .s b { color: var(--txt); font-weight: 600; }
.hauto { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--sub); }
.gi { --tint: transparent; flex: none; width: 44px; height: 44px; border-radius: 14px; display: inline-flex; align-items: center; justify-content: center;
  color: var(--txt); --mdc-icon-size: 23px; background: var(--icon-bg); border: 1px solid var(--glass-b); }
.gi[style*="--tint"] { color: #fff; border-color: rgba(255,255,255,.28);
  background: linear-gradient(160deg, color-mix(in srgb, var(--tint) 92%, #fff 8%), color-mix(in srgb, var(--tint) 72%, #000 6%)); box-shadow: 0 4px 14px color-mix(in srgb, var(--tint) 35%, transparent); }
.gi.sm { width: 34px; height: 34px; border-radius: 11px; --mdc-icon-size: 19px; } .gi.lg { width: 56px; height: 56px; border-radius: 18px; --mdc-icon-size: 30px; }
.gi.xl { width: 64px; height: 64px; border-radius: 20px; --mdc-icon-size: 34px; }
.gi.pulse { animation: gp 1.8s ease-in-out infinite; } @keyframes gp { 50% { box-shadow: 0 0 0 8px rgba(60,207,230,0); transform: scale(1.04); } }
.tabs { display: flex; gap: 6px; overflow-x: auto; scrollbar-width: none; margin: 0 -2px 12px; padding: 2px; }
.tabs::-webkit-scrollbar { display: none; }
.tab { flex: 1 0 auto; display: flex; align-items: center; justify-content: center; gap: 6px; padding: 9px 12px; border-radius: 14px; border: 1px solid transparent; background: none;
  color: var(--sub); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; --mdc-icon-size: 18px; white-space: nowrap; }
.tab.on { color: var(--txt); background: var(--card); border-color: var(--glass-b); box-shadow: var(--shadow); }
.tab.on ha-icon { color: #3ccfe6; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(310px, 1fr)); gap: 12px; align-items: start; }
.col { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.card { background: var(--card); border: 1px solid var(--glass-b); border-radius: 22px; padding: 14px; display: flex; flex-direction: column; gap: 12px; position: relative; color: var(--txt); font: inherit; text-align: left; }
.card.inner { padding: 10px 12px; }
.row { display: flex; align-items: center; gap: 12px; }
.sub { font-size: 12px; font-weight: 650; letter-spacing: .5px; text-transform: uppercase; color: var(--sub); }
.meta { font-size: 13px; color: var(--sub); } .meta b { color: var(--txt); } .meta.q { display: flex; align-items: center; gap: 6px; --mdc-icon-size: 16px; }
.dim { color: var(--sub); font-size: 14px; }
.hint { font-size: 13px; color: var(--sub); margin-top: -4px; }
.bad { color: #ff5f6d !important; }
.btns { display: flex; flex-wrap: wrap; gap: 8px; } .btns.wide .pill { flex: 1; justify-content: center; }
.pill { display: inline-flex; align-items: center; gap: 6px; padding: 9px 14px; border-radius: 999px; border: 1px solid var(--glass-b); background: var(--icon-bg);
  color: var(--txt); font: inherit; font-size: 14px; font-weight: 600; cursor: pointer; --mdc-icon-size: 18px; white-space: nowrap; transition: transform .1s; }
.pill:active, .zt:active, .rnd:active { transform: scale(.96); }
.pill.sm { padding: 6px 11px; font-size: 13px; }
.pill.strong { color: #fff; border-color: transparent; background: linear-gradient(150deg, #3ccfe6, #4f6cf0); box-shadow: 0 6px 18px rgba(60,140,230,.3); }
.pill.stop { color: #ff5f6d; }
.pill[disabled] { opacity: .4; pointer-events: none; } .busy { opacity: .55; }
.rnd { width: 38px; height: 38px; border-radius: 50%; border: 1px solid var(--glass-b); background: var(--icon-bg); color: var(--txt); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; --mdc-icon-size: 20px; flex: none; }
.sw { position: relative; flex: none; width: 50px; height: 30px; border-radius: 99px; border: 1px solid var(--glass-b); background: var(--icon-bg); cursor: pointer; padding: 0; transition: background .2s; }
.sw i { position: absolute; top: 2px; left: 2px; width: 24px; height: 24px; border-radius: 50%; background: #fff; box-shadow: 0 2px 6px rgba(0,0,0,.25); transition: left .2s; }
.sw.on { background: linear-gradient(150deg, #3ccfe6, #4f6cf0); border-color: transparent; } .sw.on i { left: 22px; }
.chip { display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; border-radius: 99px; font-size: 12.5px; background: var(--icon-bg); border: 1px solid var(--glass-b); color: var(--txt); }
.chip i { width: 8px; height: 8px; border-radius: 50%; background: var(--c, #3ccfe6); }
.chips { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
/* hero */
.hero { flex-direction: row; align-items: center; gap: 16px; }
.hero.run { background: linear-gradient(150deg, color-mix(in srgb, var(--k) 22%, transparent), var(--card)); border-color: color-mix(in srgb, var(--k) 45%, transparent); flex-wrap: wrap; }
.ring { position: relative; width: 150px; height: 150px; flex: none; margin: 0 auto; }
.ring svg { width: 100%; height: 100%; transform: rotate(-90deg); }
.ring .trk { fill: none; stroke: var(--line); stroke-width: 11; } .ring .val { fill: none; stroke: var(--k); stroke-width: 11; stroke-linecap: round; transition: stroke-dasharray 1s linear; filter: drop-shadow(0 0 6px color-mix(in srgb, var(--k) 60%, transparent)); }
.rin { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; padding: 0 22px; }
.rin b { font-size: 34px; font-weight: 600; letter-spacing: -1px; font-variant-numeric: tabular-nums; line-height: 1.1; }
.rl { font-size: 12px; color: var(--sub); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hinfo { flex: 1; min-width: 190px; display: flex; flex-direction: column; gap: 8px; }
.hinfo .k { font-size: 12px; font-weight: 650; letter-spacing: .5px; text-transform: uppercase; color: var(--sub); }
.hinfo .big { font-size: 28px; font-weight: 600; letter-spacing: -.5px; line-height: 1.1; }
.hz { display: flex; align-items: center; gap: 10px; font-size: 20px; font-weight: 650; }
.nexts { display: flex; flex-wrap: wrap; gap: 6px; }
.warn { display: flex; align-items: center; gap: 8px; font-size: 13px; color: #e8a33a; --mdc-icon-size: 18px; }
:host([night]) .warn { color: #ffc46b; }
.ask { border-color: rgba(90,176,255,.55); background: linear-gradient(150deg, rgba(90,176,255,.2), var(--card)); }
/* weather */
.kvs { display: grid; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: 12px; } .kvs.three { grid-template-columns: repeat(3, 1fr); }
.kv b { font-size: 21px; font-weight: 600; display: block; line-height: 1.15; } .kv b small { font-size: 12px; color: var(--sub); margin-left: 2px; font-weight: 500; }
.kv span { font-size: 12px; color: var(--sub); }
.bar { position: relative; height: 6px; border-radius: 99px; background: var(--icon-bg); margin-top: 6px; overflow: visible; }
.bar div { height: 100%; border-radius: 99px; } .bar em { position: absolute; top: -3px; width: 2px; height: 12px; background: var(--txt); opacity: .5; margin-left: -1px; }
.verdict { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 14px; font-size: 14px; font-weight: 550; --mdc-icon-size: 20px; }
.verdict.ok { background: rgba(95,211,154,.16); color: #2f9e6a; } .verdict.no { background: rgba(90,176,255,.16); color: #3a86d6; }
:host([night]) .verdict.ok { color: #7be0ae; } :host([night]) .verdict.no { color: #8cc6ff; }
.seg { display: flex; padding: 3px; gap: 3px; border-radius: 14px; background: var(--icon-bg); border: 1px solid var(--glass-b); }
.seg button { flex: 1; display: flex; align-items: center; justify-content: center; gap: 5px; padding: 8px 6px; border: 0; border-radius: 11px; background: none; color: var(--sub);
  font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; --mdc-icon-size: 16px; min-width: 0; white-space: nowrap; }
.seg button.on { background: var(--card); color: var(--txt); box-shadow: 0 2px 8px rgba(0,0,0,.12); }
:host([night]) .seg button.on { background: rgba(255,255,255,.14); }
.seg.sm button { padding: 6px 10px; }
.li { display: flex; align-items: center; gap: 10px; padding: 4px 0; } .li.off { opacity: .55; }
/* zones */
.zgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; }
.zt { position: relative; display: flex; flex-direction: column; align-items: flex-start; gap: 8px; padding: 14px; border-radius: 22px; border: 1px solid var(--glass-b); background: var(--card);
  color: var(--txt); font: inherit; text-align: left; cursor: pointer; min-height: 126px; transition: transform .1s; }
.zt .zn { font-size: 15px; font-weight: 650; line-height: 1.2; } .zt .zs { font-size: 12.5px; color: var(--sub); font-variant-numeric: tabular-nums; }
.zt .kind { position: absolute; top: 14px; right: 12px; font-size: 11px; color: var(--sub); }
.zt.run { background: linear-gradient(150deg, color-mix(in srgb, var(--k) 26%, transparent), var(--card)); border-color: color-mix(in srgb, var(--k) 55%, transparent); }
.zt.run .zs { color: var(--txt); font-weight: 600; } .zt.bad .zs { color: #ff5f6d; }
.zt.add { border-style: dashed; background: transparent; }
/* programs */
.plist { display: flex; flex-direction: column; gap: 12px; }
.prog.off { opacity: .7; } .prog.run { border-color: rgba(60,207,230,.6); }
.pz { display: flex; flex-wrap: wrap; gap: 6px; }
.addp { flex-direction: row; align-items: center; border-style: dashed; background: transparent; cursor: pointer; }
/* history */
.chart { width: 100%; height: auto; } .chart .ax { font-size: 10px; fill: var(--sub); text-anchor: middle; } .chart .vl { font-size: 9px; fill: var(--sub); text-anchor: middle; }
.legend { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 12.5px; color: var(--sub); } .legend i { display: inline-block; width: 9px; height: 9px; border-radius: 3px; margin-right: 6px; }
.legend b { color: var(--txt); font-weight: 600; margin-left: 2px; }
/* forms */
.fld { display: flex; flex-direction: column; gap: 6px; font-size: 14px; } .fld > span { color: var(--sub); font-size: 13px; font-weight: 550; }
.fld > span small { display: block; font-size: 11.5px; font-weight: 400; opacity: .85; }
.fld.row2 { flex-direction: row; align-items: center; justify-content: space-between; gap: 10px; } .fld.row2 > span { flex: 1; color: var(--txt); font-size: 14px; }
.fld small { font-size: 12px; color: var(--sub); }
input { font: inherit; font-size: 15px; color: var(--txt); background: var(--icon-bg); border: 1px solid var(--glass-b); border-radius: 12px; padding: 10px 12px; outline: none; min-width: 0; }
input:focus { border-color: #3ccfe6; box-shadow: 0 0 0 3px rgba(60,207,230,.2); }
input[type=date], input[type=time] { padding: 8px 10px; }
.stp { display: flex; align-items: center; gap: 4px; flex: none; }
.stp button { width: 34px; height: 34px; border-radius: 50%; border: 1px solid var(--glass-b); background: var(--icon-bg); color: var(--txt); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; --mdc-icon-size: 18px; padding: 0; }
.stp input { width: 62px; text-align: center; padding: 7px 4px; -moz-appearance: textfield; } .stp input::-webkit-inner-spin-button { display: none; }
.stp em { font-style: normal; font-size: 12px; color: var(--sub); min-width: 22px; }
.stp.sm button { width: 30px; height: 30px; } .stp.sm input { width: 50px; }
.savebar { position: sticky; bottom: 0; display: none; justify-content: flex-end; gap: 8px; padding: 12px 0 0; margin-top: 4px; }
.savebar.show { display: flex; }
.savebar .pill { box-shadow: var(--shadow); }
/* sheets */
.ovl { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: flex-end; justify-content: center; background: rgba(10,10,25,.45); -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px); animation: fade .18s ease; }
:host([night]) .ovl { background: rgba(0,0,0,.62); }
@keyframes fade { from { opacity: 0; } }
.wq { font-size: 20px; font-weight: 650; letter-spacing: -.2px; }
.wdots { display: flex; gap: 6px; margin-top: -6px; } .wdots i { flex: 1; height: 4px; border-radius: 4px; background: var(--line); } .wdots i.on { background: #3ccfe6; } .wdots i.cur { background: linear-gradient(90deg, #3ccfe6, #4f6cf0); }
.wbig { display: flex; align-items: center; gap: 12px; width: 100%; padding: 12px 14px; min-height: 64px; border-radius: 18px; border: 1px solid var(--glass-b); background: var(--icon-bg);
  color: var(--txt); font: inherit; text-align: left; cursor: pointer; box-sizing: border-box; }
.wbig.on { border-color: rgba(60,207,230,.7); background: rgba(60,207,230,.12); }
.wbig .ht .n { font-size: 16px; } .wck { color: #3ccfe6; --mdc-icon-size: 24px; flex: none; }
.inl { display: inline-flex; align-items: center; gap: 8px; color: var(--txt); font-weight: 600; } .inl .rnd { width: 30px; height: 30px; --mdc-icon-size: 16px; }
.wgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 8px; }
.wz { position: relative; display: flex; flex-direction: column; align-items: flex-start; gap: 6px; padding: 12px; min-height: 104px; border-radius: 18px; border: 1px solid var(--glass-b);
  background: var(--icon-bg); color: var(--txt); font: inherit; text-align: left; cursor: pointer; }
.wz b { font-size: 14.5px; line-height: 1.2; } .wz span { font-size: 12px; color: var(--sub); }
.wz.on { border-color: color-mix(in srgb, var(--k) 70%, transparent); background: color-mix(in srgb, var(--k) 14%, transparent); }
.wz .wck { position: absolute; top: 10px; right: 10px; color: var(--k); }
.wmin { display: flex; align-items: center; justify-content: center; gap: 22px; padding: 6px 0; }
.wv { display: flex; flex-direction: column; align-items: center; min-width: 110px; } .wv b { font-size: 54px; font-weight: 300; letter-spacing: -1px; line-height: 1; } .wv span { font-size: 13px; color: var(--sub); }
.rnd.big { width: 56px; height: 56px; --mdc-icon-size: 26px; }
.chips.wc { justify-content: center; }
.wtimes { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
.wt { padding: 16px 0; border-radius: 16px; border: 1px solid var(--glass-b); background: var(--icon-bg); color: var(--txt); font: inherit; font-size: 19px; font-weight: 600; cursor: pointer; font-variant-numeric: tabular-nums; }
.wt.on { color: #fff; border-color: transparent; background: linear-gradient(150deg, #3ccfe6, #4f6cf0); }
.wsum { display: flex; flex-direction: column; gap: 4px; padding: 6px 12px; border-radius: 18px; border: 1px solid var(--glass-b); background: var(--icon-bg); }
.wsum .li { cursor: pointer; } .wsum .li > ha-icon { color: var(--sub); --mdc-icon-size: 18px; }
.wlink { align-self: center; background: none; border: 0; color: var(--sub); }
.wnav { position: sticky; bottom: calc(-18px - env(safe-area-inset-bottom)); padding: 10px 0 4px; margin: 0 0 -4px; background: inherit; }
.ovl[hidden] { display: none; }
.sheet { width: min(560px, 100%); max-height: 88vh; overflow-y: auto; -webkit-overflow-scrolling: touch; padding: 16px 16px calc(18px + env(safe-area-inset-bottom)); box-sizing: border-box;
  border-radius: 26px 26px 0 0; display: flex; flex-direction: column; gap: 14px; color: var(--txt);
  background: color-mix(in srgb, var(--card-background-color, #fff) 82%, transparent); border: 1px solid var(--glass-b); box-shadow: 0 -10px 40px rgba(0,0,0,.25);
  -webkit-backdrop-filter: blur(30px) saturate(150%); backdrop-filter: blur(30px) saturate(150%); animation: up .25s cubic-bezier(.2,.8,.2,1); }
:host([night]) .sheet { background: rgba(30,31,38,.88); }
@media (min-width: 700px) { .ovl { align-items: center; } .sheet { border-radius: 26px; } }
@keyframes up { from { transform: translateY(40px); opacity: 0; } }
.stop { display: flex; align-items: center; gap: 12px; }
.cq { font-size: 17px; font-weight: 600; text-align: center; padding: 8px 4px; }
.pzl { display: flex; flex-direction: column; gap: 6px; margin-top: -6px; }
.pzr { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 16px; border: 1px solid var(--glass-b); background: var(--icon-bg); }
.pzr.on { background: var(--card); }
.pzr.allrow { border-style: dashed; }
.ord { display: flex; flex-direction: column; gap: 2px; } .ord button { width: 26px; height: 20px; border: 0; border-radius: 6px; background: none; color: var(--sub); padding: 0; cursor: pointer; --mdc-icon-size: 18px; display: grid; place-items: center; }
.ord button[disabled] { opacity: .25; }
.week .wd { display: grid; grid-template-columns: 74px 1fr; gap: 8px; align-items: start; padding: 4px 0; border-top: 1px solid var(--line); }
.week .wd:first-of-type { border-top: 0; }
.week .wl { font-size: 13px; font-weight: 600; color: var(--sub); padding-top: 6px; text-transform: capitalize; }
.week .wi { display: flex; flex-wrap: wrap; gap: 6px; } .week .wi .dim { padding-top: 5px; }
.chip.ws { cursor: pointer; font: inherit; font-size: 13px; padding: 6px 10px; } .chip.ws b { font-weight: 700; margin-right: 2px; }
.chip.ws.off { opacity: .5; text-decoration: line-through; } .chip.ws[disabled] { cursor: default; }
.ck { width: 26px; height: 26px; border-radius: 8px; border: 2px solid var(--sub); background: none; color: #fff; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; padding: 0; flex: none; --mdc-icon-size: 18px; }
.ck.on { background: linear-gradient(150deg, #3ccfe6, #4f6cf0); border-color: transparent; }
.chip.time { padding: 4px 4px 4px 12px; font-size: 15px; font-weight: 600; } .chip.time button { width: 24px; height: 24px; border-radius: 50%; border: 0; background: none; color: var(--sub); cursor: pointer; --mdc-icon-size: 16px; padding: 0; }
.addt { display: inline-flex; gap: 6px; align-items: center; }
.days .pill, .months .pill { min-width: 44px; justify-content: center; }
.sum { font-size: 14px; color: var(--sub); text-align: right; } .sum b { color: var(--txt); font-size: 18px; }
.empty { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 30px 10px; text-align: center; color: var(--sub); } .empty b { color: var(--txt); font-size: 18px; }
.spin { width: 28px; height: 28px; border-radius: 50%; border: 3px solid var(--line); border-top-color: #3ccfe6; animation: sp 1s linear infinite; } @keyframes sp { to { transform: rotate(360deg); } }
.toast { position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%); z-index: 30; padding: 10px 16px; border-radius: 99px; background: rgba(20,22,30,.88); color: #fff; font-size: 14px; font-weight: 550; white-space: nowrap; box-shadow: 0 6px 20px rgba(0,0,0,.3); }
.toast[hidden] { display: none; }
@media (max-width: 420px) { .wrap { padding: 12px 10px 14px; } .tab span { display: none; } .tab { padding: 10px; } .tab.on span { display: inline; }
  .ring { width: 132px; height: 132px; } .rin b { font-size: 29px; } .hinfo .big { font-size: 24px; } .zgrid { grid-template-columns: 1fr 1fr; } .kvs.three { gap: 8px; } .pzr .gi { display: none; } .kv b { font-size: 18px; } }
`;

if (!customElements.get("nawadnianie-layer")) customElements.define("nawadnianie-layer", class extends HTMLElement {});
if (!customElements.get("nawadnianie-card")) customElements.define("nawadnianie-card", NawadnianieCard);
window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === "nawadnianie-card")) {
  window.customCards.push({ type: "nawadnianie-card", name: "Nawadnianie", description: "Sterownik nawadniania: status, sekcje, programy, pogoda, historia.", preview: false });
}
console.info(`%c NAWADNIANIE %c ${NW_VERSION} `, "background:#3ccfe6;color:#fff", "background:#333;color:#fff");

// ---------------------------------------------------------------- Glass Panel hook
// In glass-dashboard.yaml, inside a zone:  irrigation: { nawadnianie: sensor.nawadnianie_status }
// The tile then shows this integration's status and opens this card in a big sheet.
customElements.whenDefined("glass-panel").then((GP) => {
  const P = GP.prototype;
  if (P._nwPatched) return;
  P._nwPatched = true;
  const origTile = P._irrig, origOpen = P._openIrrig;
  const desc = Object.getOwnPropertyDescriptor(P, "hass");
  if (desc && desc.set) {
    Object.defineProperty(P, "hass", {
      configurable: true, get: desc.get,
      set(h) { desc.set.call(this, h); if (this._nwEl) this._nwEl.hass = h; },
    });
  }
  P._irrig = function (x) {
    if (!x || !x.nawadnianie) return origTile.call(this, x);
    const st = this._hass && this._hass.states[x.nawadnianie];
    const a = (st && st.attributes) || {};
    const s = st ? st.state : "unavailable";
    const active = ["watering", "soaking", "paused", "delay"].includes(s);
    const title = s === "watering" ? a.zone || "Podlewa" : active ? STATUS[s] : s === "unavailable" ? "Brak połączenia" : s === "disabled" ? "Harmonogram wyłączony" : "Nie podlewa";
    const sub = active ? `${a.program || ""}${a.remaining ? ` · jeszcze ${mins(a.remaining)}` : ""}`
      : s === "rain_delay" ? `Wstrzymane do ${when(a.rain_delay_until)}` : a.next_run ? `${a.next_program || "Następne"} · ${when(a.next_run)}` : "Brak zaplanowanych";
    return `<button class="irr glass ${active ? "on" : ""}" data-irrig="1">
      ${this._icon("mdi:sprinkler-variant", "lg", active ? "#3ccfe6" : s === "rain_delay" ? "#5ab0ff" : "")}
      <div class="gtxt"><div class="k">Nawadnianie</div><div class="n">${esc(title)}</div><div class="s">${esc(sub)}</div></div>
      <ha-icon class="chev" icon="mdi:chevron-right"></ha-icon></button>`;
  };
  P._openIrrig = function (name) {
    const zones = this._config.zones || [];
    const z = (name ? zones.find((q) => q.name === name) : zones[this._zone]) || {};
    const x = z.irrigation;
    if (!x || !x.nawadnianie) return origOpen.call(this, name);
    this._lsheet = null; this._csheet = null; this._tsheet = null;
    const m = this.shadowRoot.getElementById("lmodal");
    if (this._nwEl) this._nwEl.remove();
    m.innerHTML = `<div class="lsh glass" style="width:min(1120px,94vw);max-height:90vh;overflow-y:auto;-webkit-overflow-scrolling:touch">
      <div class="lsh-top">${this._icon("mdi:sprinkler-variant", "", "#3ccfe6")}<div class="gtxt"><div class="n">Nawadnianie</div><div class="s">${esc(z.name || "")}</div></div>
      <button class="rnd" data-lclose="1"><ha-icon icon="mdi:close"></ha-icon></button></div><div class="noswipe" id="nwhost"></div></div>`;
    const el = document.createElement("nawadnianie-card");
    const st = this._hass.states[x.nawadnianie];
    el.setConfig({ embedded: true, entry_id: x.entry_id || (st && st.attributes.entry_id) || undefined, mode: this._config.mode, tab: x.tab });
    el.hass = this._hass;
    m.querySelector("#nwhost").appendChild(el);
    this._nwEl = el;
    m.hidden = false;
  };
});
