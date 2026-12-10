"use strict";

const $ = (s) => document.querySelector(s) || (window.YAM_STATIC_PAGE ? document.createElement("div") : null);   // an exported record page has none of the console's elements
const $$ = (s) => [...document.querySelectorAll(s)];
// On the hosted copy, every /api call is addressed to the ATTACHED station through the hub's
// /s/<station>/api/... proxy (state.stationPrefix); on a station, and before attaching, it is local.
const api = (p) => `${(typeof state !== "undefined" && state.stationPrefix) || ""}/api${p}`;
const esc = ui.esc;   // the one HTML escaper for every template in this file

// ── ANSI → HTML for the RL log (pretty_log emits color when YAM_EVAL_FORCE_COLOR=1). Escapes HTML
// first, then maps the SGR codes pretty_log uses (bold/dim/reset + fg 31-36) to <span> styles.
const _ANSI_FG = { 31: "#f87171", 32: "#4ade80", 33: "#fbbf24", 34: "#6ea8fe", 35: "#c084fc", 36: "#67e8f9" };
function ansiToHtml(s) {
  if (!s) return "";
  s = s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  let open = 0, out = "";
  // split on SGR escapes: ESC [ <codes> m
  const parts = s.split(/\x1b\[([0-9;]*)m/);
  out += parts[0];
  for (let i = 1; i < parts.length; i += 2) {
    const codes = parts[i].split(";").filter((x) => x !== "").map(Number);
    let txt = parts[i + 1] || "";
    for (const c of codes.length ? codes : [0]) {
      if (c === 0) { while (open-- > 0) out += "</span>"; open = 0; }
      else if (c === 1) { out += "<span style=\"font-weight:bold\">"; open++; }
      else if (c === 2) { out += "<span style=\"opacity:0.6\">"; open++; }
      else if (_ANSI_FG[c]) { out += `<span style="color:${_ANSI_FG[c]}">`; open++; }
    }
    out += txt;
  }
  while (open-- > 0) out += "</span>";
  return out;
}

// ── active-run guard: kill the vibe/RL run (so the arm homes) when the tab is closed/navigated away, and warn before
// leaving while a run is live.
const activeRuns = { vibe: false, rl: false };
function _liveRunEndpoints() {
  // the /stop endpoint for each currently-active run (POST, no body — sendBeacon-compatible).
  // vibe: kill_server=true so tab-close frees the shared 4090 (a lingering pi05 server OOMs RL).
  const eps = [];
  if (activeRuns.vibe) eps.push(api("/vibe/stop?kill_server=true"));
  if (activeRuns.rl) eps.push(api("/rl/stop"));
  return eps;
}
function _anyRunActive() { return activeRuns.vibe || activeRuns.rl; }

// Confirm before leaving/reloading while a run is live (native browser dialog; text is UA-controlled).
window.addEventListener("beforeunload", (e) => {
  if (!_anyRunActive()) return;
  e.preventDefault();
  e.returnValue = "";   // triggers the browser's "Leave site? Changes you made may not be saved." prompt
  return "";
});
// On actual unload (tab close / navigation / reload), fire a best-effort Stop so the arm homes and
// wandb finishes. sendBeacon survives page teardown where a normal fetch would be cancelled.
function _killRunsOnExit() {
  for (const ep of _liveRunEndpoints()) {
    try { navigator.sendBeacon(ep); } catch { /* best-effort */ }
  }
}
// pagehide fires on tab close / navigation / reload (the real "exit"), but NOT on a mere tab switch (backgrounding), so
// a briefly-backgrounded run is not killed.
window.addEventListener("pagehide", _killRunsOnExit);

const state = {
  connected: false,
  station: null,        // connected station id
  runStation: null,     // {id,label,host,connected}: the station a vibe/rollout from this UI drives (from /status)
  pickStation: null,    // station chosen in the dropdown
  stations: [],
  cameras: [],          // camera health entries from /status
  tab: "eval",
  // hosted copy (browse profile) driving stations through the hub
  hosted: false,        // this page is the hosted copy: stations are reached over their tunnels
  stationPrefix: "",    // "/s/<sid>" once a station is attached; "" = talk to this backend
  hubStations: [],      // /api/hub/stations rows (online / health / busy / lease)
};

// The message of a failed call. An expired AWS login (503 aws_login_required) also opens the login banner.
function errorText(b, r) {
  if (window.YamAws && window.YamAws.handle(b)) return b.detail.message;
  return (b && (b.detail || b.error)) || r.statusText;
}
// A 409 ckpt_missing body: offer to mirror the checkpoint onto this station (the corner card follows it).
// `retry`: the action to offer again ("Downloaded — Start") once the files are on the station.
async function offerCkptDownload(b, retry = null) {
  const d = b && b.detail;
  if (!d || typeof d !== "object" || !["ckpt_missing", "ckpt_incomplete"].includes(d.code)) return false;
  const ok = await ui.confirm({title: d.message, body: "Download it from S3 to this station? The bar in the corner follows it" +
                               (retry ? " and offers Start when it lands." : "."), ok: "Download checkpoint", cancel: "Not now"});
  if (!ok) return true;
  await startCheckpointDownload(d.run, d.model_family, d.step === "?" ? null : d.step,
                                 {label: d.step === "?" ? d.run : `${d.run} @ ${d.step}`, onDone: retry});
  return true;
}
// POST the download; a 409 ckpt_on_station (registered only as file://<station>) offers a station-to-station copy
// instead. Returns true when a job (download or copy) was started.
async function startCheckpointDownload(run, family, step, track = {}) {
  const post = (p) => fetch(api(p), {method: "POST", headers: {"Content-Type": "application/json"},
                                      body: JSON.stringify({run, model_family: family, step})});
  try {
    let r = await post("/checkpoints/download");
    if (r.status === 409) {
      const d = (await safeJson(r)).detail;
      if (!d || d.code !== "ckpt_on_station") throw new Error(errorText({detail: d}, r));
      const ok = await ui.confirm({title: d.message, body: `This station has no S3 copy of it; ${d.host} does.`,
                                   ok: `Copy from ${d.host}`, cancel: "Not now"});
      if (!ok) return false;
      r = await post("/checkpoints/copy_from_station");
    }
    if (!r.ok) throw new Error(errorText(await safeJson(r), r));
    window.YamDownloads.trackDownload({run, step, family, ...track});
    return true;
  } catch (e) { ui.toast("error", "Could not start the download: " + e.message); return false; }
}
async function jget(p) { const r = await fetch(api(p)); if (!r.ok) throw new Error(errorText(await safeJson(r), r)); return r.json(); }
async function jpost(p) { const r = await fetch(api(p), { method: "POST" }); const b = await r.json().catch(() => ({})); if (!r.ok) throw new Error(errorText(b, r)); return b; }
async function jpostbody(p, body) {
  const r = await fetch(api(p), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(errorText(b, r));
  return b;
}
async function safeJson(r) { try { return await r.clone().json(); } catch { return {}; } }
// Connect a station's cameras. If the idle station daemon still holds them, the server refuses (409
// daemon_release_required) because releasing the daemon homes the arms; ask the operator, then retry with the flag.
// ask=false (the background reconnect): never home the arms unasked; the refusal comes back as code daemon_release_required.
async function connectStationCameras(sid, signal, {ask = true} = {}) {
  const call = async (release) => {
    const q = [release ? "release_daemon=true" : "", ask ? "" : "auto=true"].filter(Boolean).join("&");
    const r = await fetch(api(`/connect/${encodeURIComponent(sid)}${q ? "?" + q : ""}`),
                          { method: "POST", signal });
    return { r, b: await r.json().catch(() => ({})) };
  };
  let { r, b } = await call(false);
  if (r.status === 409 && b.detail && b.detail.code === "daemon_release_required") {
    if (!ask) { const e = new Error(b.detail.message || "the daemon holds the cameras"); e.code = b.detail.code; throw e; }
    if (!await ui.confirm({body: `${b.detail.message}\n\nHome the arms and connect the cameras?`, danger: true})) throw new Error("Connect cancelled: the arms were not homed");
    ({ r, b } = await call(true));
  }
  if (!r.ok) {
    const e = new Error((b.detail && (b.detail.message || b.detail)) || b.error || r.statusText);
    e.code = b.detail && b.detail.code;
    throw e;
  }
  return b;
}

/* ---------------- tabs ---------------- */
const _VIEWS = ["models", "data", "eval", "vibe", "rl", "capture", "ics", "formal", "evalstats", "collect", "history", "train", "leaderboard", "queue"];
// The "Evals" top tab + sub-nav: Eval (ranked, AnyRank) and Initial conditions. Capture IC is hidden (see _HIDDEN_VIEWS).
// Stats (evalstats, who ran the ranked evals) is a top-level tab of its own; its hash stays #evalstats.
const _EVALS = new Set(["capture", "ics", "formal"]);
// full-width views without a left sidebar — the collapse toggle is meaningless here
const _NO_SIDEBAR = new Set(["data", "history", "train", "leaderboard", "ics", "formal", "evalstats", "queue"]);
// Views kept in the code (their API routes stay) but hidden from the UI: a link or hash to one opens the Eval view.
const _HIDDEN_VIEWS = new Set(["capture"]);
// Views this deployment hides (YAM_EVAL_HIDE, read from the page's own /api/status): a link or hash opens Models.
const _FEATURE_VIEW = { registry: "data", collect: "collect", leaderboard: "leaderboard" };
const _deployHidden = new Set();
function applyHidden(features) {
  const hide = new Set(features);
  Object.entries(_FEATURE_VIEW).forEach(([f, v]) => {
    if (!hide.has(f)) return;
    _deployHidden.add(v);
    const tab = $(`#tab-${v}`); if (tab) tab.remove();
  });
  if (hide.has("search")) { const w = $(".reg-search-wrap"); if (w) w.remove(); }
  state.searchHidden = hide.has("search");
  state.registryHidden = hide.has("registry");
}
// The one place a URL hash maps to a tab: plain "#<tab>", record deep links (#history/<id>, #rl-history/<id>,
// #eval-history/<id> -> History), "#models/<run>" -> Models, "#data/..." -> Registry. null = not a route.
function tabOfHash(hash) {
  const h = String(hash || "").replace(/^#/, "");
  if (!h) return null;
  if (h.startsWith("data/")) return window.YamRegistry.fromHash() ? "data" : null;
  if (h.startsWith("models/")) return "models";
  if (/^(history|rl-history|eval-history)(\/|$)/.test(h)) return "history";
  if (h.startsWith("eval-report/")) return "formal";   // the in-app ranking report page (formal_eval.js openReport)
  return _VIEWS.includes(h) ? h : null;
}
// Back / Forward (and typed hashes): show the tab the hash names; the record modals and the model page follow.
window.addEventListener("hashchange", () => {
  const h = location.hash, tab = tabOfHash(h);
  if (!tab) return;
  if (state.tab !== tab) showView(tab);   // no push: the hash is already there
  if (tab === "history" && /^#(history|rl-history|eval-history)$/.test(h) && window.HistoryAll) window.HistoryAll.closeModals();
  if (h.startsWith("#models/")) window.openModelPage(decodeURIComponent(h.slice(8)));
  if (h.startsWith("#eval-report/") && tab === state.tab) window.YamFormal.openReport(decodeURIComponent(h.slice(13)));
});
function showView(which) {
  if (_HIDDEN_VIEWS.has(which)) which = "formal";
  if (document.documentElement.classList.contains("compact") && ["data", "collect", "train"].includes(which)) which = "models";
  if (_deployHidden.has(which)) which = "models";
  // Teachers view (docs/TEACHERS.md): its hidden tabs open Models
  if (teachersMode() && ["data", "collect", "train", "leaderboard"].includes(which)) which = "models";
  const _prevTab = state.tab;
  state.tab = which;
  // the URL follows the tab so Back/Forward work; a hash that already names this tab (a deep link, Back) is kept
  if (_prevTab !== which && tabOfHash(location.hash) !== which) history.pushState(null, "", `#${which}`);
  _VIEWS.forEach((v) => {
    const tab = $(`#tab-${v}`); if (tab) tab.classList.toggle("active", which === v);
    const view = $(`#view-${v}`); if (view) view.classList.toggle("hidden", which !== v);
  });
  // hide the sidebar collapse toggle on views that have no sidebar
  const stb = $("#sidebar-toggle"); if (stb) stb.classList.toggle("hidden", _NO_SIDEBAR.has(which));
  // Evals group: Results / Compare / Capture IC live under one top tab + a sub-nav. Keep the group
  // tab lit and the sub-nav visible for any of its sub-views.
  const inEvals = _EVALS.has(which);
  const et = $("#tab-evals"); if (et) et.classList.toggle("active", inEvals);
  const subnav = $("#evals-subnav");
  if (subnav) {
    subnav.classList.toggle("hidden", !inEvals);
    subnav.querySelectorAll("[data-eview]").forEach((b) =>
      b.classList.toggle("active", b.dataset.eview === which));
  }
  if (inEvals) state.evalsLast = which;
  if (which === "ics") window.YamIC.enter(); else if (_prevTab === "ics") window.YamIC.leave();
  if (which === "formal") { window.YamFormal.enter(); renderUnfinishedEvals(); } else if (_prevTab === "formal") window.YamFormal.leave();
  if (which === "queue") window.YamQueue.enter(); else if (_prevTab === "queue") window.YamQueue.leave();
  // Stats (static/eval_activity.js): reads every reachable station's /api/formal/activity, refreshes while open
  if (which === "evalstats") window.YamEvalActivity.enter(); else if (_prevTab === "evalstats") window.YamEvalActivity.leave();
  if (_prevTab === "vibe" && which !== "vibe") window.YamIC.stopSetup();
  if (which === "capture" && state.connected) startCapturePreviews();
  else stopCapturePreviews();
  if (which === "models") loadRegistry();
  if (which === "data") window.YamRegistry.enter();
  if (which === "eval") enterEval(); else stopEvalPoll();
  if (which === "vibe") enterVibe(); else if (_prevTab === "vibe") leaveVibe(); else stopVibePoll();
  // History: unified vibe sessions + RL runs (static/history_all.js). It fan-out fetches both list endpoints and
  // delegates each card's modal to history.js / rl_history.js; leaving closes any open modal and stops the refresh loop.
  if (which === "history") window.HistoryAll.enter(); else if (_prevTab === "history") window.HistoryAll.leave();
  if (which === "rl") enterRL(); else stopRLPoll();
  pollActiveRun();   // the return pill follows the tab change at once (it hides on the run's own view)
  if (which !== "rl" && which !== "vibe") setHdrContext("");
  if (which === "collect") enterCollect(); else stopCollectPoll();
  if (which === "train") enterTrain(); else stopTrainPoll();
  // Leaderboard: "YAM Arena" gaming-style ranking (static/leaderboard.js); static content, stop is a no-op.
  if (which === "leaderboard") window.Leaderboard.enter(); else if (_prevTab === "leaderboard") window.Leaderboard.stop();
}
// Train tab (static/train.js; dev feature behind YAM_EVAL_TRAIN_ENABLED, see docs/TRAINING.md).
function enterTrain() { if (window.YamTrain) window.YamTrain.enter(); }
function stopTrainPoll() { if (window.YamTrain) window.YamTrain.stop(); }
$("#tab-vibe").addEventListener("click", () => showView("vibe"));   // button stays hidden (Vibe is not a top-level tab); handler serves #vibe deep-links only
$("#tab-collect").addEventListener("click", () => showView("collect"));
$("#tab-history").addEventListener("click", () => showView("history"));
$("#tab-leaderboard").addEventListener("click", () => showView("leaderboard"));
$("#tab-evalstats").addEventListener("click", () => showView("evalstats"));
$("#tab-queue").addEventListener("click", () => showView("queue"));
$("#tab-train").addEventListener("click", () => showView("train"));
$("#tab-models").addEventListener("click", () => showView("models"));
$("#tab-data").addEventListener("click", () => showView("data"));
// Evals group tab → last sub-view (default Capture IC); sub-nav buttons switch within the group.
$("#tab-evals").addEventListener("click", () => showView(state.evalsLast || "formal"));
$("#evals-subnav").querySelectorAll("[data-eview]").forEach((b) =>
  b.addEventListener("click", () => showView(b.dataset.eview)));
$("#brand").addEventListener("click", () => showView("models"));
window.showView = showView;   // registry.js navigates here from a search hit

/* ---------------- stations ---------------- */
async function loadStations() {
  if (state.hosted) return loadHubStations();
  const s = await jget("/stations");
  // mock stations stay out of the picker on a real deployment; /api/stations says when to show
  // them (YAM_EVAL_SHOW_MOCK=1, or the default station itself is a mock = a dev / test box)
  const shown = s.show_mock ? s.stations : s.stations.filter((st) => !/^mock/.test(st.kind || ""));
  state.stations = shown.length ? shown : s.stations;
  state.pickStation = s.connected_station || s.default || (state.stations[0] && state.stations[0].id);
  const sel = $("#station-select");
  sel.innerHTML = state.stations.map((st) => `<option value="${st.id}">${st.label}</option>`).join("");
  sel.value = state.pickStation;
}
$("#project-select").addEventListener("change", (e) => selectProject(e.target.value));
$("#station-select").addEventListener("change", (e) => {
  if (state.hosted) {
    localStorage.setItem("yam_hub_station", e.target.value);     // re-attached on the next load (hub redeploys reload the page)
    attachStation(e.target.value).catch((err) => toast(err.message)); return;
  }
  if (e.target.value !== state.pickStation) resetVibeView();
  state.pickStation = e.target.value;
  // Changing station while connected requires reconnecting to the new one.
  if (state.connected && state.station !== state.pickStation) {
    $("#ch-msg").className = "ch-msg";
    $("#ch-msg").textContent = "Station changed. Click Connect to switch.";
  }
});

/* ---------------- hosted copy: stations over the hub ---------------- */
// The hosted site has no hardware. Stations dial in to it (/api/hub/ws) and the selector lists them with live badges;
// picking one routes every /api call through /s/<sid>/api/...
const hubGet = async (p) => { const r = await fetch(p); if (!r.ok) throw new Error((await safeJson(r)).detail || r.statusText); return r.json(); };
// No identity: network placement is the access control, as for the rest of the site.
const clientId = () => { let c = localStorage.getItem("yam_client_id"); if (!c) { c = Math.random().toString(36).slice(2, 10); localStorage.setItem("yam_client_id", c); } return c; };
(() => {
  const raw = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (url.startsWith("/s/") || url.startsWith("/api/")) {
      init = Object.assign({}, init || {});
      const h = new Headers(init.headers || (typeof input !== "string" && input.headers) || undefined);
      h.set("X-Yam-Client", clientId());
      const typed = localStorage.getItem("yam_eval_operator");   // the lease holder is the person (identity.py)
      if (typed && !h.has("X-Yam-Operator")) h.set("X-Yam-Operator", typed);
      init.headers = h;
    }
    return raw(input, init);
  };
})();
const hubStationDot = (st) => (!st.online ? "○" : st.busy ? "◐" : (st.all_healthy === false ? "◑" : "●"));
// the picker's closed face: the dot and the name only (Sergey 2026-11-24: one header row; the details are in the open list)
const hubStationShort = (st) => `${hubStationDot(st)} ${st.label}${!st.online ? " (offline)" : ""}`;
function hubStationLabel(st) {
  const dot = hubStationDot(st);
  const since = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const by = (l) => (l.user ? `by ${l.user}` : `on ${l.env}`);
  const who = st.elsewhere ? ` · in use ${by(st.elsewhere)} since ${since(st.elsewhere.since)}`
    : st.lease ? ` · in use ${by(st.lease)} since ${since(st.lease.since)}` : (st.busy ? " · busy" : "");
  return `${dot} ${st.label}${!st.online ? " (offline)" : who}`;
}
async function loadHubStations() {
  const h = await hubGet("/api/hub/stations");
  state.hubStations = h.stations;
  state.stations = h.stations.map((s) => ({ id: s.id, label: s.label, kind: "raiden", host: s.host, cameras: (s.cameras || []).map((c) => c.camera) }));
  const sel = $("#station-select");
  const cur = state.pickStation;
  sel.innerHTML = `<option value="">— pick a station (${h.env}) —</option>`
    + h.stations.map((st) => `<option value="${st.id}" data-short="${esc(hubStationShort(st))}" ${st.online ? "" : "disabled"}>${esc(hubStationLabel(st))}</option>`).join("");
  sel.value = cur && h.stations.some((s) => s.id === cur) ? cur : "";
  renderHubBadge();
  window.YamDownloads.discover();
  // First load: re-attach the station picked last time if it is online, so the Evals / Data collection tabs come
  // back without re-picking (the hub forgot it on every reload).
  const remembered = localStorage.getItem("yam_hub_station");
  if (!state.stationPrefix && !state.hubAutoAttached && remembered && h.stations.some((s) => s.id === remembered && s.online)) {
    state.hubAutoAttached = true;
    sel.value = remembered;
    attachStation(remembered).catch((err) => toast(err.message));
  }
}
function renderHubBadge() {
  const el = $("#hub-badge"); if (!el) return;
  const st = state.hubStations.find((s) => s.id === state.pickStation);
  if (!state.stationPrefix || !st) { el.textContent = "no station"; el.title = "No station attached: pick one to drive it from here"; el.className = "hub-badge"; return; }
  const cams = (st.cameras || []); const up = cams.filter((c) => c.ok).length;
  // the pill says the cameras (its colour says in use / offline); the rest is its tooltip, so the header stays one row
  el.textContent = st.online ? (cams.length ? `${up}/${cams.length} cams` : "online") : "offline";
  el.title = `${st.label} · ${st.online ? (cams.length ? `${up}/${cams.length} cams` : "online") : "offline"}${st.elsewhere ? ` · in use ${st.elsewhere.user ? "by " + st.elsewhere.user : "on " + st.elsewhere.env} (${st.elsewhere.job})` : st.lease ? ` · in use by ${st.lease.user} (${st.lease.job})` : ""}`;
  el.className = "hub-badge " + (!st.online ? "off" : (st.busy || st.elsewhere) ? "busy" : "ok");
}
// One header row (Sergey 2026-11-24: "optimize this header so that it fits into 1 line"): the station picker and the
// status pill show their short forms; if the row still wraps, Reset arms and Release cameras drop their words (icon +
// tooltip, html.hdr-tight). Re-checked whenever the header's content changes or the window resizes.
function fitHeader() {
  const h = document.querySelector("header"), html = document.documentElement;
  if (!h) return;
  const wraps = () => {
    const tops = [...h.children].filter((c) => c.offsetWidth).map((c) => c.getBoundingClientRect().top);
    return tops.length > 1 && Math.max(...tops) - Math.min(...tops) > 16;
  };
  html.classList.remove("hdr-tight");
  if (wraps()) html.classList.add("hdr-tight");
}
(() => {
  let queued = false;
  const later = () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; fitHeader(); }); } };
  const h = document.querySelector("header");
  if (h && typeof MutationObserver === "function")   // (absent in the node DOM stub the frontend tests load this file under)
    new MutationObserver(later).observe(h, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class", "hidden"] });
  window.addEventListener("resize", later);
  later();
})();
// Mirror state of a checkpoint step on the PICKED station (hosted copy only): {state, pct, reason} or null.
function mirrorStateFor(run, step) {
  if (!state.hosted || !state.pickStation) return null;
  const st = state.hubStations.find((x) => x.id === state.pickStation);
  const items = st && st.mirror && st.mirror.items;
  return (items && items[`${run}@${step}`]) || null;
}
function mirrorDot(run, step) {
  const ms = mirrorStateFor(run, step);
  if (!ms) return "";
  const cls = ms.state === "mirrored" ? "cached" : ms.state === "mirroring" ? "warn" : "missing";
  const title = ms.state === "mirrored" ? `on ${state.pickStation}` : ms.state === "mirroring" ? `mirroring to ${state.pickStation} ${Math.round(ms.pct || 0)}%`
    : ms.state === "no_s3" ? `no S3 copy: ${ms.reason || ""}` : `not on ${state.pickStation}${ms.reason ? ` — ${ms.reason}` : ""}`;
  return `<span class="src-dot ${cls}" title="${esc(title)}"></span>`;
}
function mirrorBadge(run, step) { return mirrorDot(run, step); }
async function mirrorNow(what) {
  if (!state.pickStation) return;
  try {
    const r = await fetch(`/api/hub/mirror/${encodeURIComponent(state.pickStation)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ what }) });
    if (!r.ok) throw new Error((await safeJson(r)).detail || r.statusText);
    window.YamDownloads.trackMirror({station: state.pickStation, what});
  } catch (e) { toast(e.message); }
}
document.addEventListener("click", (e) => { const b = e.target.closest("[data-mirror-now]"); if (b) { e.preventDefault(); mirrorNow(b.dataset.mirrorNow); } });

async function attachStation(sid) {
  window.YamIC.detachStation();
  if (sid !== state.pickStation) resetVibeView();
  state.pickStation = sid;
  state.stationPrefix = sid ? `/s/${encodeURIComponent(sid)}` : "";
  // Everything below re-reads through the new prefix: status, the model library (local step paths come
  // from the STATION's outputs tree), the checkpoint list, the vibe picker.
  await refreshStatus();
  if (state.tab === "ics") window.YamIC.enter();
  window.YamIC.recover().catch(e => toast(e.message));
  applyHosted();
  renderHubBadge();
  if (typeof loadRegistry === "function") { await loadRegistry().catch(() => {}); if (typeof renderRegistry === "function") renderRegistry(); }
  if (sid && typeof loadCheckpoints === "function") loadCheckpoints().catch(() => {});
}
// Transient message in the corner (ui.js draws it; many call sites use this short name).
function toast(msg) { ui.toast("info", msg); }
// What the hosted page offers depends on whether a station is attached: browsing always, the station
// workspaces once one is — the backend refuses hardware writes that are not addressed to a station.
function applyHosted() {
  if (!state.hosted) return;
  const attached = !!state.stationPrefix;
  _STATION_ONLY_TABS.forEach((v) => { const tab = $(`#tab-${v}`); if (tab) tab.classList.toggle("hidden", !attached); });
  const home = $("#home-btn"); if (home) home.classList.toggle("hidden", !attached);
  const note = $("#hosted-note");
  if (note) note.textContent = !attached ? "Pick a station to drive it from here. Browsing works without one." : "";
}

/* ---------------- connection ---------------- */
function renderConn() {
  const dot = $("#conn-dot"), label = $("#conn-label");
  const allOk = state.connected && state.cameras.length && state.cameras.every((c) => c.ok);
  dot.className = "dot " + (!state.connected ? "off" : allOk ? "ok" : "warn");
  const stLabel = (state.stations.find((s) => s.id === state.station) || {}).label || state.station;
  label.textContent = !state.connected ? "Disconnected"
    : allOk ? `${stLabel} · ${state.cameras.length} cameras`
    : `${stLabel} · ${state.cameras.filter((c) => c.ok).length}/${state.cameras.length} cameras up`;
  $("#connect-btn").classList.toggle("hidden", state.connected);
  $("#disconnect-btn").classList.toggle("hidden", !state.connected);
  // a station console locks the picker while its cameras are connected (disconnect first); the hub only re-points
  // this browser, so another operator's connected run must not pin everyone to that station
  $("#station-select").disabled = state.connected && !state.hosted;
  renderCamHealth();
}

function renderCamHealth() {
  const list = $("#ch-list"), msg = $("#ch-msg");
  if (!state.connected) {
    list.innerHTML = `<span class="subtle">Not connected. Pick a station and click “Connect cameras”.</span>`;
    if (!msg.textContent) msg.className = "ch-msg";
    return;
  }
  if (!state.cameras.length) { list.innerHTML = `<span class="subtle">No cameras reported.</span>`; return; }
  list.innerHTML = "";
  state.cameras.forEach((c) => {
    const pill = document.createElement("div");
    pill.className = "ch-pill " + (c.ok ? "ok" : "bad");
    pill.innerHTML = `<span class="ch-cam-dot"></span>
      <span class="ch-cam-name">${c.camera}</span>
      <span class="ch-cam-info mono">${c.ok ? (c.shape ? c.shape.join("×") : "ok") : "DOWN"}</span>`;
    if (!c.ok && c.error) pill.title = c.error;
    list.appendChild(pill);
  });
  const down = state.cameras.filter((c) => !c.ok);
  if (down.length) {
    msg.className = "ch-msg bad";
    msg.innerHTML = down.map((c) => `⚠ <b>${c.camera}</b>: ${c.error || "no live frame"}`).join("<br>");
  } else {
    msg.className = "ch-msg ok";
    msg.innerHTML = "✓ All cameras connected and streaming. "
      + `<span class="ch-remind">Cameras are held while connected. Click <b>Disconnect</b> when finished so teleop/recording can use them.</span>`;
  }
}

async function refreshStatus() {
  try {
    const s = await jget("/status");
    state.connected = s.connected;
    state.station = s.station;
    state.runStation = s.run_station || null;
    state.cameras = s.cameras || [];
    state.icS3Base = s.ic_s3_base || null;
    state.profile = s.profile || "station";
    state.profileReason = s.profile_reason || null;
    state.relayAllowed = !!s.relay_allowed;
    state.trainEnabled = !!s.train_enabled;
    window.YamAws.configure(s.aws);  // null on the hosted copy; an older station omits it
    window.YamIC.configure(s.ic_viewer_enabled === true);  // an older yam_eval without IC routes omits the key
    // null = available; a reason string = not on this station; an older yam_eval without formal routes omits the key
    window.YamFormal.configure("formal_eval_unavailable" in s ? s.formal_eval_unavailable : "its yam_eval predates ranked evals");
    const tt = $("#tab-train"); if (tt) tt.classList.toggle("hidden", !state.trainEnabled);
  } catch {
    state.connected = false; state.cameras = [];
    window.YamAws.configure(null);
    window.YamIC.configure(null);  // unknown: don't keep the previous station's IC setting
    window.YamFormal.configure(undefined);
  }
  // Show where IC captures will upload (per-snapshot <station>/<task>/<name>/ appended).
  const dest = $("#capture-upload-dest");
  if (dest) dest.textContent = state.icS3Base
    ? `→ ${state.icS3Base}${state.station || "<station>"}/<task>/<name>/`
    : "S3 upload disabled (no bucket configured)";
  renderConn();
  applyConnGating();
}

// Keep the picked station's cameras connected while a view that shows them is open: the console drops its hold whenever
// a rollout starts, and if only an eval's IC gate took it back, once, a failed try (a dev-site redeploy, a busy daemon)
// would leave the tiles blank until a reload.
// Never while a rollout is live (the daemon has the cameras), never homing the arms (that stays the Connect button's
// question), and not after this page's Disconnect or Release cameras: those mean someone else needs the cameras.
const camAuto = {off: false, busy: false, next: 0, wait: 10000, station: null};
const CAMERA_VIEWS = new Set(["vibe", "formal", "ics", "capture", "eval"]);
async function autoConnectCameras() {
  if (camAuto.station !== state.pickStation) Object.assign(camAuto, {off: false, next: 0, wait: 10000, station: state.pickStation});
  if (camAuto.off || camAuto.busy || document.hidden || Date.now() < camAuto.next) return;
  if (state.connected || !state.pickStation || !CAMERA_VIEWS.has(state.tab) || typeof connectStationCameras !== "function") return;
  camAuto.busy = true;
  try {
    let live = true;
    try { live = !!(await jget("/vibe/poll")).active; } catch { /* the station did not answer: try again later */ }
    if (live) { camAuto.next = Date.now() + camAuto.wait; return; }
    const s = await connectStationCameras(state.pickStation, undefined, {ask: false});
    state.connected = true; state.station = s.station; state.cameras = s.cameras || [];
    camAuto.wait = 10000;
    renderConn(); applyConnGating();
    if (state.tab === "capture") startCapturePreviews();
    if (window.YamIC && window.YamIC.camerasConnected) window.YamIC.camerasConnected();
  } catch (e) {
    if (e.code === "daemon_release_required") camAuto.off = true;   // homing the arms is the operator's call: Connect
    // released on purpose from some browser: look again later (a Connect anywhere clears it on the station)
    if (e.code === "released_by_operator") camAuto.wait = 120000;
    camAuto.next = Date.now() + camAuto.wait; camAuto.wait = Math.min(camAuto.wait * 2, 120000);
  } finally { camAuto.busy = false; }
}
if (!window.YAM_STATIC_PAGE) setInterval(autoConnectCameras, 5000);   // not on an exported (file-backed) record page

$("#connect-btn").addEventListener("click", async () => {
  camAuto.off = false; camAuto.wait = 10000;   // connected by hand: keep it connected again
  const btn = $("#connect-btn");
  btn.disabled = true; btn.textContent = "Connecting…";
  $("#ch-msg").textContent = "";
  $("#ch-list").innerHTML = `<span class="subtle">Opening ${state.pickStation} cameras…</span>`;
  try {
    const s = await connectStationCameras(state.pickStation);
    state.connected = true;
    state.station = s.station;
    state.cameras = s.cameras || [];
  } catch (e) {
    state.connected = false; state.cameras = [];
    $("#ch-msg").className = "ch-msg bad";
    $("#ch-msg").textContent = "Connect failed: " + e.message;
  } finally {
    btn.disabled = false; btn.textContent = "Connect cameras";
    renderConn();
    applyConnGating();
    if (state.connected && state.tab === "capture") startCapturePreviews();
  }
});

$("#disconnect-btn").addEventListener("click", async () => {
  camAuto.off = true;                           // released on purpose: no background reconnect until Connect
  await jpost("/disconnect").catch(() => {});
  state.connected = false; state.cameras = []; state.station = null;
  stopCapturePreviews();
  $("#ch-msg").textContent = "";
  renderConn();
  applyConnGating();
});

$("#home-btn").addEventListener("click", async () => {
  const btn = $("#home-btn");
  if (!await ui.confirm({body: "Reset both arms to home position?\n\nBoth arms will move. Make sure the workspace is clear and no rollout is running.", danger: true})) return;
  const prev = btn.innerHTML;   // the icon + word spans (fitHeader hides the word when the row is tight)
  btn.disabled = true; btn.textContent = "⌂ Homing…";
  try {
    const r = await fetch(api("/robot/home"), { method: "POST" });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) { ui.toast("error", "Reset arms failed:\n" + (b.detail || r.statusText)); }
    else { btn.textContent = "⌂ Homed ✓"; setTimeout(() => (btn.innerHTML = prev), 2500); }
  } catch (e) {
    ui.toast("error", "Reset arms error: " + e.message);
  } finally {
    btn.disabled = false;
    if (btn.textContent === "⌂ Homing…") btn.innerHTML = prev;
  }
});

$("#release-cam-btn").addEventListener("click", async () => {
  const btn = $("#release-cam-btn");
  camAuto.off = true;                           // someone needs the cameras: no background reconnect until Connect
  if (!await ui.confirm({body: "Force-release the ZED cameras?\n\nThis terminates ANY external process holding a camera on this station (e.g. a leftover `rd record` teleop/data-collection session). Make sure nobody is actively recording. It will NOT touch a vibe/eval/RL run started here — stop those with their own Stop button.", danger: true})) return;
  const prev = btn.innerHTML;
  btn.disabled = true; btn.textContent = "📷 Releasing…";
  try {
    const r = await fetch(api("/cameras/release"), { method: "POST" });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) { ui.toast("error", "Release cameras failed:\n" + (b.detail || r.statusText)); }
    else {
      toast(b.message || "cameras released");
      btn.textContent = b.n_killed ? `📷 Released ${b.n_killed} ✓` : "📷 None held ✓";
      setTimeout(() => (btn.innerHTML = prev), 2500);
    }
  } catch (e) {
    ui.toast("error", "Release cameras error: " + e.message);
  } finally {
    btn.disabled = false;
    if (btn.textContent === "📷 Releasing…") btn.innerHTML = prev;
  }
});

/* Global active-run watcher: a vibe/RL run keeps the arm + ZED cameras even after you leave its workspace, and the
   RL tab's own 1.5s poller is killed on exit (stopRLPoll). This independent ~4s poll hits the unified
   /api/rollout/current so a live run is always surfaced as a header pill that deep-links back to it. */
async function pollActiveRun() {
  const pill = $("#active-run-pill");
  if (!pill) return;
  // Needs one station to ask: station-local always; the hub copy once a station is picked (its API is relayed).
  // (Not gated on the UI's own camera hold: a daemon-backed run never takes one.)
  if (state.hosted && !state.pickStation) { pill.classList.add("hidden"); return; }
  try {
    const r = await fetch(api("/rollout/current"));
    if (!r.ok) { pill.classList.add("hidden"); return; }
    const c = await r.json();
    let mode = c && c.mode;
    // a staged run (reset-scene gate, not yet POSTed) is also "active" for the operator who left the tab
    if (mode !== "rl" && mode !== "vibe" && vibeState.staged) mode = "vibe";
    // Hide when nothing is running, or when you're already standing in that workspace.
    if (mode !== "rl" && mode !== "vibe") { pill.classList.add("hidden"); return; }
    // a ranked eval's rollout lives in the Eval view's Evaluate stage, not the Vibe tab
    const view = mode === "vibe" && vibeState.evalSession && vibeState.evalSession.formal ? "formal" : mode;
    // (a staged, not-yet-started run covers the live one on the Vibe view: keep the way back)
    if (state.tab === view && !(view === "vibe" && vibeState.staged)) { pill.classList.add("hidden"); return; }
    const verb = c.status === "stopping" ? "stopping" : "running";
    const label = mode === "rl" ? "RL running" : view === "formal" ? `Eval ${verb}` : `Vibe ${verb}`;
    const what = c.label || c.task;
    pill.textContent = `⏺ ${label} ▸`;
    pill.title = `${label}${what ? `: ${what}` : ""}. It holds the arm and the cameras; click to go back to it.`;
    pill.dataset.mode = view;
    pill.classList.remove("hidden");
  } catch { pill.classList.add("hidden"); }
}
$("#active-run-pill").addEventListener("click", (e) => {
  e.preventDefault();
  const m = $("#active-run-pill").dataset.mode;
  if (m === "vibe" && vibeState.staged) { vibeState.staged = null; stopVibePoll(); }   // drop the staged run; the poll re-shows the live one
  if (m === "rl" || m === "vibe" || m === "formal") showView(m);
});

function applyConnGating() {
  const on = state.connected;
  $("#capture-btn").disabled = !on;
  $("#capture-empty").classList.toggle("hidden", on);
  $("#capture-grid").classList.toggle("hidden", !on);
}

/* ---------------- capture mode ---------------- */
function startCapturePreviews() {
  const grid = $("#capture-grid");
  grid.innerHTML = "";
  state.cameras.forEach((c) => {
    const tile = document.createElement("div");
    tile.className = "cam-tile" + (c.ok ? "" : " bad");
    tile.innerHTML = `<div class="cam-label">${c.camera}${c.ok ? "" : " · DOWN"}</div>` +
      (c.ok
        ? `<img class="cam-live" src="${api(`/live_stream?camera=${encodeURIComponent(c.camera)}&_=${Date.now()}`)}" alt="${c.camera}">`
        : `<div class="cam-down">⚠ ${c.error || "no live frame"}</div>`);
    grid.appendChild(tile);
  });
}
function stopCapturePreviews() {
  $("#capture-grid").querySelectorAll("img").forEach((i) => (i.src = ""));
}

$("#capture-btn").addEventListener("click", async () => {
  const task = $("#capture-task").value.trim();
  const name = $("#capture-name").value.trim();
  const note = $("#capture-note").value.trim();
  const status = $("#capture-status");
  if (!task) { status.textContent = "Enter a task name first."; status.classList.remove("ok"); return; }
  const upload = $("#capture-upload").checked;
  status.textContent = "Capturing…"; status.classList.remove("ok");
  try {
    let p = `/stations/${state.station}/snapshots/${encodeURIComponent(task)}?upload=${upload}&`;
    if (name) p += `name=${encodeURIComponent(name)}&`;
    if (note) p += `note=${encodeURIComponent(note)}`;
    const r = await jpost(p);
    let msg = `✓ Saved ${r.station}/${r.task}/${r.name} (${r.cameras.length} cam). Available as an IC in the Eval tab.`;
    const s3 = r.s3 || {};
    if (s3.uploaded) msg += `\n↑ S3: ${s3.uri} (${s3.n_files} files)`;
    else if (upload) msg += `\n⚠ S3 upload failed: ${s3.reason || "unknown"}`;
    status.textContent = msg;
    status.classList.add("ok");
    lastSnapshot = { task: r.task, name: r.name };
    $("#capture-name").value = "";
  } catch (e) {
    status.textContent = "Capture failed: " + e.message;
    status.classList.remove("ok");
  }
});

// The most recent 2D capture, so "Capture 3D IC" knows which snapshot to build a point cloud for.
let lastSnapshot = null;
$("#capture-3d-btn").addEventListener("click", async () => {
  const status = $("#capture-status");
  const task = $("#capture-task").value.trim() || (lastSnapshot && lastSnapshot.task);
  const name = $("#capture-name").value.trim() || (lastSnapshot && lastSnapshot.name);
  if (!task || !name) {
    status.textContent = "Capture a 2D scene first (or fill in task + name), then build its 3D IC.";
    status.classList.remove("ok"); return;
  }
  status.textContent = "Building 3D point-cloud IC…"; status.classList.remove("ok");
  try {
    const r = await jpost(`/stations/${state.station}/snapshots/${encodeURIComponent(task)}/${encodeURIComponent(name)}/reference3d`);
    status.textContent = `⬢ 3D IC saved for ${task}/${name} : ${r.clusters.length} object(s), ${r.n_points} points. Drives live scene-reset alignment in the Eval tab.`;
    status.classList.add("ok");
  } catch (e) {
    status.textContent = "3D IC capture failed: " + e.message;
    status.classList.remove("ok");
  }
});

/* ---------------- eval mode ---------------- */
const evalState = { checkpoints: [], selectedCkpts: {}, selectedICs: {}, run: null, orch: null, pollTimer: null, mode: "eval" };

// Toggle the Eval sidebar between "eval" (score: checkboxes + plan) and "vibe" (watch: ▶Vibe per ckpt).
function applyEvalMode() {
  const vibe = evalState.mode === "vibe";
  document.getElementById("mode-toggle").checked = vibe;
  $("#mode-title").textContent = vibe ? "Vibe checkpoints" : "Build eval plan";
  $("#ckpt-list-label").textContent = vibe ? "Checkpoints to watch" : "Checkpoints to evaluate";
  $("#eval-only-fields").classList.toggle("hidden", vibe);
  $("#vibe-mode-hint").classList.toggle("hidden", !vibe);
  $("#mode-lbl-eval").classList.toggle("on", !vibe);
  $("#mode-lbl-vibe").classList.toggle("on", vibe);
  // per-card: checkbox (eval) vs ▶Vibe button (vibe)
  document.querySelectorAll("#ckpt-list .ckpt-card").forEach((card) => {
    const cb = card.querySelector(".ckpt-check");
    const vb = card.querySelector(".ckpt-vibe");
    if (cb) cb.classList.toggle("hidden", vibe);
    if (vb) vb.classList.toggle("hidden", !vibe);
  });
}

// Launch a vibe run on a specific discovered checkpoint.
async function evVibeCkpt(r, step) {
  // pi05 + vla_foundry are language-conditioned and need a task. This eval-sidebar path has no inline task field, so
  // route the operator to the Models tab (which has the editable task field) rather than a popup or a default.
  const langCond = (r.model_family === "pi05" || r.model_family === "vla_foundry");
  if (langCond) {
    const st = $("#plan-status");
    if (st) { st.textContent = "This model is language-conditioned. Open it in the Models tab to enter the task instruction, then ▶ Vibe there."; st.classList.remove("ok"); }
    showView("models");
    await loadRegistry();
    selectModel(r.run);   // jump to the model's detail pane (has the editable task field)
    return;
  }
  if (state.connected && !await ui.confirm({body: "The UI is connected to the station (holding cameras). Vibe will take them over. Continue?"})) return;
  resetVibeView();   // a fresh Vibe page for the new run: no previous run's cameras, score or popup
  // no confirm here: the START gate that follows (reset the scene, objects match, press START) is the confirmation
  const body = { dry_run: false, prompt: "" };
  if (r.model_family === "pi05") {
    const stepObj = (r.steps || []).find((s) => String(s.step) === String(step));
    if (!stepObj || !stepObj.path) { ui.toast("error", "Could not resolve checkpoint path for step " + step); return; }
    body.model = "pi05_adhoc";
    body.config = r.run;          // openpi config name == the run dir name (pi05_yam_banana, …)
    body.ckpt = stepObj.path;     // absolute <step> dir serve_policy loads
  } else if (r.model_family === "vla_foundry") {
    body.model = "vla_foundry";   // its server uses the configured foundry run dir
  } else { ui.toast("info", "No policy rollout runner for this family."); return; }
  const st = $("#plan-status");
  st.textContent = "Starting vibe… (first pi05 start loads the model, ~40s)"; st.classList.remove("ok");
  try {
    const res = await fetch(api("/vibe/start"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const b = await res.json().catch(() => ({}));
    if (!res.ok) { st.textContent = (await offerCkptDownload(b, () => evVibeCkpt(r, step))) ? b.detail.message : errorText(b, res); return; }
    st.textContent = "Policy rollout running. Switch to the Vibe tab to watch."; st.classList.add("ok");
    showView("vibe");   // jump to the live readout + camera feed
  } catch (e) { st.textContent = "Policy rollout start failed: " + e.message; }
}

async function enterEval() {
  // Load checkpoints + snapshot tasks for the plan builder, and any active run.
  await Promise.all([loadCheckpoints(), loadEvalICs()]).catch(() => {});
  await refreshEvalRun();
}

async function loadCheckpoints() {
  let meta = {};
  try {
    const d = await jget("/checkpoints");
    evalState.checkpoints = d.runs || [];
    meta = d;
    const dest = $("#upload-dest");
    if (dest && d.s3_dest) dest.textContent = "→ " + d.s3_dest;
  } catch { evalState.checkpoints = []; }
  const box = $("#ckpt-list");
  // scan-path banner: show WHERE the picker looks (local outputs + S3 ckpt prefix), and any S3 error
  const paths = `<div class="ckpt-paths mono subtle">
      <div>local: ${meta.outputs_dir || "—"}${meta.ckpt_cache ? ` · cache ${meta.ckpt_cache.gb} / ${meta.ckpt_cache.cap_gb} GB (${meta.ckpt_cache.runs} runs)` : ""}</div>
      <div>s3: ${meta.ckpt_s3_base || "—"}</div>
      ${meta.s3_error ? `<div class="ckpt-s3err">⚠ S3: ${meta.s3_error}</div>` : ""}
    </div>`;
  const scoped = evalState.checkpoints.filter((r) => inProjectScope(r.run));   // the project's runs while a project is picked
  if (!scoped.length) {
    box.innerHTML = paths + `<span class="subtle">${evalState.checkpoints.length ? `No checkpoints of ${esc(window.activeProjectName())} on this station.` : "No checkpoints found (local outputs or S3)."}</span>`;
    return;
  }
  box.innerHTML = paths;
  // Model-family chip color class (falls back to a neutral chip).
  const famClass = { flow_bc: "fam-flow", pi05: "fam-pi05", vla_foundry: "fam-vf" };
  scoped.forEach((r) => {
    const s3only = r.source === "s3";   // present in S3, not yet downloaded → no local steps
    const card = document.createElement("div");
    card.className = "ckpt-card";
    if (s3only) {
      // S3-only run: not selectable/vibe-able until downloaded. Show a Download button that pulls it
      // into the local outputs tree; loadCheckpoints() re-runs after, so it re-appears as local/both.
      card.classList.add("ckpt-s3only");
      card.innerHTML = `
        <div class="ckpt-head">
          <div class="ckpt-meta">
            <div class="ckpt-name">${r.task_label}
              <span class="chip ${famClass[r.model_family] || ""}">${r.family_label || r.model_family}</span>
              <span class="chip">${r.policy_type}</span>
              <span class="chip src-s3">S3 · not downloaded</span>
            </div>
            <div class="ckpt-sub mono subtle">${r.run} · ${r.size_mb} MB · ${r.n_objects} files</div>
          </div>
          <button class="ckpt-dl big-btn" type="button" data-run="${r.run}" data-family="${r.model_family}">⤓ Download</button>
        </div>`;
      const dl = card.querySelector(".ckpt-dl");
      dl.addEventListener("click", async () => {
        dl.disabled = true; dl.textContent = "Starting…";
        try {
          if (!await startCheckpointDownload(r.run, r.model_family, null)) { dl.disabled = false; dl.textContent = "⤓ Download"; return; }
          // poll progress on the button label; refresh the picker when done
          const poll = setInterval(async () => {
            let s; try { s = await jget("/checkpoints/download/status?run=" + encodeURIComponent(r.run)); } catch { return; }
            if (s.status === "running") { dl.textContent = `↓ ${s.pct}% (${s.mb_done}/${s.mb_total} MB)`; }
            else if (s.status === "done") { clearInterval(poll); dl.textContent = `✓ ${s.mb_total} MB`; setTimeout(loadCheckpoints, 500); }
            else if (s.status === "error") { clearInterval(poll); dl.disabled = false; dl.textContent = "⤓ Download"; ui.toast("error", "Download failed: " + (s.detail || "")); }
          }, 1000);
        } catch (e) {
          dl.disabled = false; dl.textContent = "⤓ Download";
          ui.toast("error", "Could not start download: " + e.message);
        }
      });
      box.appendChild(card);
      return;
    }
    const latest = r.steps[r.steps.length - 1];
    const stepOpts = r.steps.map((s) => `<option value="${s.step}"${s.step === latest.step ? " selected" : ""}>${s.step}</option>`).join("");
    // Rows for the expandable metadata panel: every checkpoint step + size/date/EMA.
    const weightChip = (s) => s.has_ema ? '<span class="chip ok-chip">EMA</span>'
      : (s.kind === "file" ? '<span class="chip">.pt</span>'
      : (r.model_family === "pi05" ? '<span class="chip">params</span>' : '<span class="chip">actor</span>'));
    const stepRows = r.steps.slice().reverse().map((s) =>
      `<tr><td class="mono">${s.step}</td><td class="mono subtle">${s.size_mb} MB</td>` +
      `<td class="mono subtle">${s.mtime || "—"}</td>` +
      `<td>${weightChip(s)}</td></tr>`
    ).join("");
    const s3 = r.source === "both" || r.s3_uploaded
      ? `<span class="chip ok-chip">local + S3</span> <span class="mono subtle tiny">${r.s3_uri || ""}</span>`
      : `<span class="chip">local only</span>`;
    // Non-deployable families (pi05/vla_foundry) are shown for reference but can't be
    // driven by the raiden eval runner yet — disable the checkbox + say why.
    const deployable = r.deployable !== false;
    const checkbox = deployable
      ? `<input type="checkbox" data-run="${r.run}">`
      : `<input type="checkbox" disabled title="No on-arm eval runner for ${r.family_label} yet">`;
    const deployNote = deployable
      ? `<span class="mono">${r.deploy_desc || "—"}</span>`
      : `<span class="mono">${r.deploy_desc || "—"}</span> <span class="chip warn-chip">no on-arm runner yet</span>`;
    if (!deployable) card.classList.add("ckpt-disabled");
    // Language-conditioned checkpoints run with an instruction: the strings the model saw in training (sidecar
    // task_instruction; several for a multitask run) or a free-text one.
    const instrOpts = r.instruction_options || [];
    const instrPicker = r.language_conditioned
      ? `<span class="ckpt-instr" title="Language instruction this checkpoint runs with (multitask models need one picked)">
           <select class="ckpt-prompt" data-run="${r.run}">${instrOpts.map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join("")}<option value="">other…</option></select>
           <input class="ckpt-prompt-free ${instrOpts.length ? "hidden" : ""}" type="text" placeholder="task instruction" data-run="${r.run}"></span>`
      : "";
    card.innerHTML = `
      <div class="ckpt-head">
        <label class="ckpt-check">${checkbox} </label>
        <div class="ckpt-meta">
          <div class="ckpt-name">${r.task_label}
            <span class="chip ${famClass[r.model_family] || ""}" title="${r.family_desc || ""}">${r.family_label || r.model_family}</span>
            <span class="chip" title="${r.action_desc || ""}">${r.policy_type}</span>
            <span class="chip ${r.source === "both" ? "src-both" : "src-local"}" title="${r.source === "both" ? "cached locally + backed up to S3" : "local only"}">${r.source === "both" ? "local + S3" : "local"}</span>
          </div>
          <div class="ckpt-sub mono subtle">${r.run}</div>
        </div>
        <select class="ckpt-step" data-run="${r.run}">${stepOpts}</select>
        ${instrPicker}
        <button class="ckpt-vibe hidden" type="button" data-family="${r.model_family}" data-run="${r.run}"
          title="Watch this checkpoint run (no scoring)">▶ Vibe</button>
        <button class="ckpt-expand" type="button" title="Show details" aria-expanded="false">▸</button>
      </div>
      <div class="ckpt-detail hidden">
        <div class="kv"><span>Model family</span><b>${r.family_label}</b></div>
        <div class="kv subtle">${r.family_desc || ""}</div>
        <div class="kv"><span>Deploy path</span>${deployNote}</div>
        <div class="kv"><span>Action space</span><span class="mono">${r.policy_type} → ${r.action_type}</span> <span class="subtle">(${r.action_desc || ""})</span></div>
        <div class="kv"><span>Task</span><span>${r.task_label} <span class="mono subtle">(${r.task_key})</span></span></div>
        <div class="kv"><span>Checkpoints</span><span>${r.n_steps} steps · ${r.total_size_mb} MB total</span></div>
        <div class="kv"><span>Backup</span>${s3}</div>
        <table class="ckpt-steps"><tr><th>step</th><th>size</th><th>written</th><th>weights</th></tr>${stepRows}</table>
      </div>`;
    // "other…" reveals the free-text instruction field
    const psel = card.querySelector(".ckpt-prompt");
    if (psel) psel.addEventListener("change", () => {
      card.querySelector(".ckpt-prompt-free").classList.toggle("hidden", psel.value !== "");
    });
    // expand/collapse toggle
    card.querySelector(".ckpt-expand").addEventListener("click", (e) => {
      const btn = e.currentTarget;
      const det = card.querySelector(".ckpt-detail");
      const open = det.classList.toggle("hidden") === false;
      btn.textContent = open ? "▾" : "▸";
      btn.setAttribute("aria-expanded", String(open));
    });
    // vibe launcher on this card (pi05/vla_foundry have runners; flow_bc/molmoact by family only)
    const vbtn = card.querySelector(".ckpt-vibe");
    if (!VIBE_RUNNER_FAMILIES.has(r.model_family)) {
      vbtn.disabled = true;
      vbtn.title = `No policy rollout runner for ${r.family_label || r.model_family} yet`;
    } else {
      vbtn.addEventListener("click", () => {
        const step = card.querySelector(".ckpt-step").value;
        evVibeCkpt(r, step);
      });
    }
    box.appendChild(card);
  });
  applyEvalMode();   // show/hide checkboxes vs vibe buttons per current mode
  // preselect a checkpoint if we arrived here via a model's ✓Eval action
  if (evalState.preselect && evalState.preselect.run) {
    const cb = box.querySelector(`.ckpt-card input[type="checkbox"][data-run="${evalState.preselect.run}"]`);
    if (cb) { cb.checked = true; cb.closest(".ckpt-card").scrollIntoView({ block: "nearest" }); }
    evalState.preselect = null;
  }
}

// Families that have an on-arm vibe runner. pi05 = ad-hoc (config+ckpt); vla_foundry = its server.
const VIBE_RUNNER_FAMILIES = new Set(["pi05", "vla_foundry"]);

$("#mode-toggle").addEventListener("change", (e) => {
  evalState.mode = e.target.checked ? "vibe" : "eval";
  applyEvalMode();
});

// Initial conditions come from the plan's station snapshot store. We use the
// station currently selected in the header picker as the eval station.
async function loadEvalICs() {
  const station = state.pickStation || (state.stations[0] && state.stations[0].id);
  $("#plan-station").textContent = station || "—";
  const box = $("#ic-list");
  if (!station) { box.innerHTML = `<span class="subtle">No station.</span>`; return; }
  let tasks = {};
  try { tasks = (await jget(`/stations/${station}/snapshots`)).tasks || {}; } catch {}
  const ics = [];
  Object.entries(tasks).forEach(([task, snaps]) => snaps.forEach((s) => ics.push(`${task}/${s.name}`)));
  if (!ics.length) {
    box.innerHTML = `<span class="subtle">No snapshots on ${station}. Capture some ICs first.</span>`;
    return;
  }
  box.innerHTML = "";
  ics.forEach((ic) => {
    const id = `ic_${ic.replace(/\W/g, "_")}`;
    const row = document.createElement("label");
    row.className = "ic-row";
    row.innerHTML = `<input type="checkbox" value="${ic}"> <span class="mono">${ic}</span>`;
    box.appendChild(row);
  });
}

$("#build-plan-btn").addEventListener("click", async () => {
  const status = $("#plan-status");
  const station = state.pickStation || (state.stations[0] && state.stations[0].id);
  const checkpoints = [];
  $("#ckpt-list").querySelectorAll(".ckpt-card").forEach((card) => {
    const cb = card.querySelector('input[type="checkbox"]');
    // disabled (non-deployable) checkboxes have no data-run and can't be checked.
    if (cb && cb.checked && cb.dataset.run) {
      const step = parseInt(card.querySelector(".ckpt-step").value, 10);
      const psel = card.querySelector(".ckpt-prompt"), pfree = card.querySelector(".ckpt-prompt-free");
      const prompt = ((pfree && pfree.value.trim()) || (psel && psel.value) || "").trim();
      checkpoints.push({ run: cb.dataset.run, step, prompt });
    }
  });
  const initial_conditions = [...$("#ic-list").querySelectorAll('input:checked')].map((i) => i.value);
  if (!checkpoints.length) { status.textContent = "Select at least one checkpoint."; status.classList.remove("ok"); return; }
  if (!initial_conditions.length) { status.textContent = "Select at least one initial condition."; status.classList.remove("ok"); return; }
  status.textContent = "Creating run…"; status.classList.remove("ok");
  try {
    await jpostbody("/eval/plan", {
      station, checkpoints, initial_conditions,
      num_repetitions: parseInt($("#plan-reps").value, 10) || 1,
      seed: parseInt($("#plan-seed").value, 10) || 0,
      upload_s3: $("#plan-upload").checked,
      auto_success: autoSuccessPref(),
      ...autoResetPlanFields(),
    });
    status.textContent = "";
    await refreshEvalRun();
    startEvalPoll();
  } catch (e) { status.textContent = "Failed: " + e.message; status.classList.remove("ok"); }
});

$("#end-run-btn").addEventListener("click", async () => {
  if (!await ui.confirm({body: "End this eval run? Results are saved; the run is cleared from the dashboard."})) return;
  await jpostbody("/eval/end", {}).catch(() => {});
  evalState.run = null;
  stopEvalPoll();
  await refreshEvalRun();
});

// ── AutoEval plan fields (reset policy picker; all off unless the toggle is on) ─────────────────────────
function autoResetPlanFields() {
  if (!$("#plan-auto-reset").checked) return {};
  const sel = $("#plan-reset-ckpt");
  const [run, step] = (sel.value || "").split("@");
  const opt = sel.selectedOptions[0];
  return {
    auto_reset: true,
    reset_checkpoint: run ? { run, step: parseInt(step, 10) } : null,
    reset_mode: $("#plan-reset-mode").value,
    reset_max_attempts: parseInt($("#plan-reset-attempts").value, 10) || 3,
    record_resets: $("#plan-record-resets").checked,
    reset_policy_stub: !!(opt && opt.dataset.stub === "1"),
  };
}
// The reset checkpoint picker: role=reset runs first (the task's registered default preselected), then every
// other pi05 checkpoint as a stand-in stub for testing the loop before a reset policy is trained.
function renderResetPicker() {
  const sel = $("#plan-reset-ckpt"); if (!sel) return;
  const icTask = ([...$("#ic-list").querySelectorAll('input:checked')][0] || {}).value;
  const task = (icTask || "").split("/")[0];
  const pols = regState.resetPolicies || {};
  const def = pols[task];
  $("#plan-reset-default").textContent = def ? `· default for ${task}: ${def.run} @${def.step}` : (task ? `· no reset policy registered for ${task}` : "");
  const opts = [];
  (evalState.checkpoints || []).forEach((r) => {
    if (!r.steps || !r.steps.length) return;
    const isReset = r.role === "reset";
    if (!isReset && r.model_family !== "pi05") return;
    const latest = Math.max(...r.steps.map((s) => s.step));
    opts.push({ v: `${r.run}@${latest}`, label: `${isReset ? "↺ " : "stub · "}${r.run} @${latest}${r.resets_task ? ` (resets ${r.resets_task})` : ""}`, stub: !isReset, sel: !!def && def.run === r.run, reset: isReset });
  });
  opts.sort((a, b) => (a.reset === b.reset ? a.label.localeCompare(b.label) : (a.reset ? -1 : 1)));
  sel.innerHTML = opts.map((o) => `<option value="${o.v}" data-stub="${o.stub ? 1 : 0}" ${o.sel ? "selected" : ""}>${o.label}</option>`).join("")
    || `<option value="">no pi05 checkpoints on this station</option>`;
}
$("#plan-auto-reset").addEventListener("change", () => {
  $("#plan-reset-fields").classList.toggle("hidden", !$("#plan-auto-reset").checked);
  if ($("#plan-auto-reset").checked) {
    if (!regState.resetPolicies) jget("/registry").then((d) => { regState.resetPolicies = d.reset_policies || {}; renderResetPicker(); }).catch(() => {});
    renderResetPicker();
  }
});
$("#ic-list").addEventListener("change", () => { if ($("#plan-auto-reset").checked) renderResetPicker(); });

async function refreshEvalRun() {
  let d;
  try { d = await jget("/eval/run"); } catch { return; }
  evalState.run = d.run;
  evalState.orch = d.orchestrator;
  evalState.serve = d.serve;
  const hasRun = !!d.run;
  $("#plan-builder").classList.toggle("hidden", hasRun);
  $("#run-controls").classList.toggle("hidden", !hasRun);
  $("#eval-empty").classList.toggle("hidden", hasRun);
  $("#eval-run-view").classList.toggle("hidden", !hasRun);
  if (!hasRun) { stopEvalPoll(); return; }
  renderRunDashboard(d.run, d.orchestrator);
  // Keep polling alive whenever a rollout is running (e.g. after a page reload), and fetch telemetry once immediately so
  // the live panel isn't blank until the first timer tick.
  if (d.orchestrator && d.orchestrator.phase === "rollout") {
    startEvalPoll();
    try {
      const st = await jget("/eval/trial/poll");
      evalState.telemetry = st.telemetry || {};
      evalState.rolloutMeta = st.rollout_meta || evalState.rolloutMeta;
      renderLivePanel(evalState.rolloutMeta || {}, evalState.telemetry);
    } catch {}
  }
}

function renderRunDashboard(run, orch) {
  $("#run-id").textContent = run.run_id;
  const st = run.stats;
  $("#run-tally").innerHTML = `
    <div class="tally">
      <span class="t-succ">✓ ${st.success}</span>
      <span class="t-fail">✗ ${st.failure}</span>
      <span class="t-disc">⊘ ${st.discard}</span>
      <span class="t-pend">• ${st.pending} left</span>
    </div>
    <div class="tally-rate">success rate: <b>${st.success_rate == null ? "—" : (st.success_rate * 100).toFixed(0) + "%"}</b>
      <span class="subtle">(${st.scored} scored / ${st.total} total)</span>
      ${st.mean_progress == null ? "" : ` · mean progress: <b>${(st.mean_progress * 100).toFixed(0)}%</b>`}</div>`;

  // Trial table
  const table = $("#trial-table");
  const pct = (p) => (p == null ? "—" : (p * 100).toFixed(0) + "%");
  table.innerHTML = "<tr><th>#</th><th>checkpoint</th><th>IC</th><th>rep</th><th>verdict</th><th>progress</th></tr>" +
    run.trials.map((t) => {
      const cur = orch.trial_index === t.index && orch.phase !== "done" && orch.phase !== "idle";
      const vClass = { success: "v-succ", failure: "v-fail", discard: "v-disc", pending: "v-pend" }[t.verdict];
      return `<tr class="${cur ? "cur" : ""}">
        <td>${t.index}</td>
        <td>${t.checkpoint.task_label} <span class="mono subtle">@${t.checkpoint.step}</span>${t.checkpoint.prompt ? ` <span class="chip" title="language instruction">“${t.checkpoint.prompt}”</span>` : ""}</td>
        <td class="mono">${t.ic_task}/${t.ic_name}</td>
        <td>${t.repetition}</td>
        <td class="${vClass}">${t.verdict}</td>
        <td class="mono">${pct(t.progress)}</td></tr>`;
    }).join("");

  renderTrialControls(run, orch);
}

// The phase-driven control surface: one clear next action for the operator.
function renderTrialControls(run, orch) {
  const banner = $("#trial-banner");
  const ctl = $("#trial-controls");
  const phase = orch.phase;
  const idx = orch.trial_index;
  const next = run.next_pending;
  const trial = (idx != null && idx < run.trials.length) ? run.trials[idx] : null;

  const stopStream = () => {
    const s = $("#eval-stream"); s.src = ""; s.classList.add("hidden");
    const f = $("#ic3d-embed"); if (f) { f.src = ""; f.classList.add("hidden"); }
    evalState.ic3dKey = null;
  };
  // The live telemetry panel only belongs in the rollout phase.
  if (phase !== "rollout") clearLivePanel();

  if (phase === "idle" || phase === "done") {
    stopStream();
    if (next == null) {
      banner.innerHTML = `<div class="tb-done">✓ All trials complete. Success rate ${run.stats.success_rate == null ? "—" : (run.stats.success_rate * 100).toFixed(0) + "%"}.</div>`;
      ctl.innerHTML = "";
      return;
    }
    const t = run.trials[next];
    const autoR = !!(run.plan && run.plan.auto_reset);
    banner.innerHTML = `<div class="tb-next">Next: trial ${next} — <b>${t.checkpoint.task_label}</b> @${t.checkpoint.step} · IC <span class="mono">${t.ic_task}/${t.ic_name}</span>${autoR ? ` · <span class="chip">AUTO RESET</span>` : ""}${resetMetricsLine(run.stats)}</div>`;
    ctl.innerHTML = autoR
      ? `<button class="big-btn danger" id="ev-start-reset">① Start trial ${next} — auto reset (the arm will move)</button>
         <button class="conn-btn ghost" id="ev-start-reset-manual" style="width:100%;margin-top:0.4rem;">reset by hand instead</button>`
      : `<button class="big-btn" id="ev-start-reset">① Start trial ${next} — reset scene</button>`;
    $("#ev-start-reset").addEventListener("click", () => evAction(`/eval/trial/${next}/start_reset`));
    const man = $("#ev-start-reset-manual"); if (man) man.addEventListener("click", () => evAction(`/eval/trial/${next}/start_reset?manual=true`));
    return;
  }

  if (phase === "auto_reset") {
    stopStream();
    const r = orch.reset || {};
    const boot = orch.boot_detail ? ` — ${orch.boot_detail}` : "";
    const v = r.verify ? ` · last chamfer ${r.verify.chamfer_mm ?? "—"} mm` : "";
    banner.innerHTML = `<div class="tb-rollout">① AUTO RESET: ${r.source === "scripted" ? "replaying the recorded reset" : "reset policy driving"} · attempt ${r.attempts}/${r.max_attempts}${v}${boot}</div>`;
    ctl.innerHTML = `<button class="big-btn danger" id="ev-abort">■ Stop the reset — take over by hand</button>`;
    $("#ev-abort").addEventListener("click", () => evAction("/eval/trial/abort"));
    return;
  }

  if (phase === "reset") {
    // live alignment overlay for this trial's IC
    const s = $("#eval-stream");
    const nh = orch.reset && orch.reset.needs_human;
    const streamSrc = () => api(`/align/stream?alpha=0.4&view=ssim&_=${Date.now()}`);
    // after a failed auto reset the runner may still be homing with the cameras: retry the stream until they are back
    s.onerror = nh ? () => setTimeout(() => { if (evalState.orch && evalState.orch.phase === "reset" && !s.classList.contains("hidden")) s.src = streamSrc(); }, 2000) : null;
    s.src = streamSrc();
    s.classList.remove("hidden");
    banner.innerHTML = `${nh ? `<div class="tb-verdict">⚠ AUTO RESET NEEDS YOU: ${orch.reset.reason || "the reset policy gave up"} (after ${orch.reset.attempts} attempt${orch.reset.attempts === 1 ? "" : "s"}${orch.reset.verify && orch.reset.verify.chamfer_mm != null ? `, chamfer ${orch.reset.verify.chamfer_mm} mm` : ""}). Fix the scene by hand, then confirm.</div>` : ""}<div class="tb-reset">① RESET: align the scene to the IC (red = mismatch), then confirm.</div>`;
    ctl.innerHTML = `<button class="big-btn" id="ev-confirm">② Scene aligned: confirm & release cameras</button>`;
    $("#ev-confirm").addEventListener("click", () => evAction("/eval/trial/confirm_reset"));
    if (trial) enable3dReset(trial.ic_task, trial.ic_name);
    return;
  }

  stopStream();
  if (phase === "ready") {
    const serve = evalState.serve || {};
    // Only ee_pose (client-mode) checkpoints need rd serve; joint runs are
    // self-contained, so don't gate them on it.
    const needServe = !!serve.needed;
    const ok = !needServe || serve.reachable;
    const modeLine = serve.mode === "auto"
      ? `<p class="hint ok-hint">✓ Policy server boots automatically for this checkpoint (same launcher as the Vibe tab); the request returns at once and the panel shows boot progress.</p>`
      : serve.mode === "monolithic"
      ? `<p class="hint">Joint policy: self-contained runner (no <span class="mono">rd serve</span> needed), records the episode.</p>`
      : (serve.reachable
          ? `<p class="hint ok-hint">✓ <span class="mono">rd serve</span> reachable at ${serve.server} (ee_pose → IK).</p>`
          : `<p class="hint bad-hint">⚠ ee_pose policy needs <span class="mono">rd serve</span>, NOT running (${serve.server}). Start it: <span class="mono">cd ~/raiden && rd serve --action-type ee_pose</span>.</p>`);
    banner.innerHTML = `<div class="tb-ready">② READY: cameras released. Start the rollout when the robot is clear.</div>`;
    ctl.innerHTML = `
      <button class="big-btn danger" id="ev-roll-live" ${ok ? "" : "disabled"}>③ Start rollout (the arm will move)</button>
      ${modeLine}
      ${needServe ? `<button class="conn-btn ghost" id="ev-recheck" style="width:100%;margin-top:0.4rem;">↻ Re-check rd serve</button>` : ""}`;
    if (needServe) $("#ev-recheck").addEventListener("click", refreshEvalRun);
    if (ok) {
      $("#ev-roll-live").addEventListener("click", async () => {
        if (!await ui.confirm({body: "LIVE rollout: the arm WILL move under policy control. Are you at the station with the e-stop ready?", danger: true})) return;
        evStartRollout();
      });
    }
    return;
  }

  if (phase === "rollout") {
    const m = evalState.rolloutMeta || {};
    const dryTag = m.no_robot ? ` <span class="chip">NO ROBOT</span>` : "";
    const boot = (orch && orch.boot_detail) || "";
    banner.innerHTML = `<div class="tb-rollout">③ ROLLOUT ${boot ? "— " + boot : "running"}${dryTag} — ${m.no_robot ? "cameras + policy only, no robot" : "policy driving the arm"}</div>`;
    ctl.innerHTML = `<button class="big-btn danger" id="ev-abort">■ Abort rollout (E-stop)</button>`;
    $("#ev-abort").addEventListener("click", () => evAction("/eval/trial/abort"));
    renderLivePanel(m, evalState.telemetry || {});
    return;
  }

  if (phase === "verdict") {
    banner.innerHTML = `<div class="tb-verdict">④ VERDICT: score trial ${idx} against the rubric</div>`;
    const trial = (run.trials || []).find((t) => t.index === idx);
    const task = trial ? trial.ic_task : "";
    ctl.innerHTML = `<div class="subtle" id="rub-loading">Loading rubric…</div>`;
    renderRubricVerdict(task);
    return;
  }
}

// AutoEval session metrics (eval_plan.reset_metrics): shown under the run tally once a reset policy ran.
function resetMetricsLine(stats) {
  const r = stats && stats.resets;
  if (!r || !r.auto_attempted) return "";
  const bits = [`reset ok ${Math.round((r.reset_success_rate || 0) * 100)}% (${r.auto_ok}/${r.auto_attempted})`];
  if (r.interventions_per_h != null) bits.push(`${r.interventions_per_h} interventions/h`);
  if (r.operator_min_per_episode != null) bits.push(`${r.operator_min_per_episode} operator min/ep`);
  bits.push(`${r.ic_coverage} ICs reached`);
  return `<div class="subtle" style="font-size:var(--fs-sm);">${bits.join(" · ")}</div>`;
}

// Episode-end scoring for an eval trial: the task's rubric checklist (partial credit, keyboard 1..9)
// plus the operator's EXPLICIT Success/Failure/Discard. The verdict is never derived from the checklist.
async function renderRubricVerdict(task) {
  const ctl = $("#eval-controls");
  await Rubric.verdictPanel(ctl, { task, allowDiscard: true, onSubmit: (body) => evVerdict(body) });
}

// If this trial's IC has a captured 3D reference, swap the SSIM overlay for the live point-cloud aligner (moving clouds
// + chamfer score). No 3D reference (or an RGB-only station) -> silently stay on the SSIM overlay.
async function enable3dReset(task, name) {
  const key = `${task}/${name}`;
  if (evalState.ic3dKey === key) return;
  evalState.ic3dKey = key;
  const frame = $("#ic3d-embed"), img = $("#eval-stream");
  try {
    await jpost(`/stations/${state.station}/ic3d/${encodeURIComponent(task)}/${encodeURIComponent(name)}/select`);
  } catch {
    frame.classList.add("hidden"); frame.src = "";
    return;
  }
  img.classList.add("hidden"); img.src = "";
  frame.src = `/ic3d.html?_=${Date.now()}`;
  frame.classList.remove("hidden");
}

// The embedded 3D aligner (ic3d.html) posts this when the operator hits its "start eval"
// button; treat it exactly like the reset-phase "confirm & release cameras" action.
window.addEventListener("message", (e) => {
  const d = e.data;
  if (!d || d.type !== "ic3d-aligned") return;
  if (!evalState.orch || evalState.orch.phase !== "reset") return;
  evAction("/eval/trial/confirm_reset");
});

async function evAction(path) {
  try { await jpost(path); } catch (e) { ui.toast("error", "Action failed: " + e.message); }
  await refreshEvalRun();
}

// Start a rollout and surface a launch crash (the endpoint returns ok:false with
// the error + log tail rather than a plain HTTP error, so a silent no-op can't happen).
async function evStartRollout() {
  let r;
  try {
    r = await jpostbody(`/eval/trial/start_rollout?dry_run=false&no_robot=false`, {});
  } catch (e) { ui.toast("error", "Could not start rollout: " + e.message); await refreshEvalRun(); return; }
  if (r && r.ok === false) {
    ui.toast("error", "Rollout failed to start:\n\n" + (r.error || "unknown error") +
          "\n\n--- log ---\n" + (r.log_tail || "(no log)"));
  }
  startEvalPoll();          // ensure telemetry polling is live for this rollout
  await refreshEvalRun();
}
async function evVerdict(body) {
  try { await jpostbody("/eval/trial/verdict", body); } catch (e) { ui.toast("error", "Verdict failed: " + e.message); }
  await refreshEvalRun();
}

// While in ROLLOUT, poll the subprocess: advances to VERDICT on exit, and streams
// live telemetry (tick/joint/commanded) into the panel between full refreshes.
function startEvalPoll() {
  stopEvalPoll();
  evalState.pollTimer = setInterval(async () => {
    if (state.tab !== "eval" || !evalState.run) return;
    const phase = evalState.orch && evalState.orch.phase;
    if (phase === "auto_reset") {
      // the reset policy drives; the verifier runs server-side when the runner exits (poll advances the phase)
      let st;
      try { st = await jget("/eval/trial/poll"); } catch { return; }
      const prev = JSON.stringify([evalState.orch.boot_detail, (evalState.orch.reset || {}).attempts]);
      evalState.orch = { ...(evalState.orch || {}), phase: st.phase, trial_index: st.trial_index, boot_detail: st.boot_detail || "", reset: st.reset };
      if (st.phase !== "auto_reset") { await refreshEvalRun(); return; }
      if (JSON.stringify([st.boot_detail || "", (st.reset || {}).attempts]) !== prev && evalState.run) renderTrialControls(evalState.run, evalState.orch);
      return;
    }
    if (phase === "rollout") {
      let st;
      try { st = await jget("/eval/trial/poll"); } catch { return; }
      evalState.telemetry = st.telemetry || {};
      evalState.rolloutMeta = st.rollout_meta || evalState.rolloutMeta;
      if (st.phase === "rollout") {
        // still running: just update the live panel in place (no full re-render); the banner only when
        // the policy-server boot progress line changed
        const prevBoot = (evalState.orch && evalState.orch.boot_detail) || "";
        evalState.orch = { ...(evalState.orch || {}), phase: st.phase, trial_index: st.trial_index, boot_detail: st.boot_detail || "" };
        if ((st.boot_detail || "") !== prevBoot && evalState.run) renderTrialControls(evalState.run, evalState.orch);
        renderLivePanel(evalState.rolloutMeta || {}, evalState.telemetry);
      } else {
        await refreshEvalRun();   // rollout ended → advance to verdict
      }
    }
  }, 1200);
}
function stopEvalPoll() { if (evalState.pollTimer) { clearInterval(evalState.pollTimer); evalState.pollTimer = null; } }

// Live "what's running + telemetry" panel shown in the stage during a rollout.
function renderLivePanel(m, t) {
  const host = $("#eval-run-view");
  let el = $("#live-panel");
  if (!el) { el = document.createElement("div"); el.id = "live-panel"; el.className = "live-panel"; host.prepend(el); }
  const fmt = (a) => Array.isArray(a) ? a.map((x) => x.toFixed(3)).join(", ") : "—";
  const pct = (t.tick != null && t.total) ? Math.round((t.tick / t.total) * 100) : null;
  el.innerHTML = `
    <div class="lp-meta">
      <div class="lp-title">▶ ${m.task_label || "policy"} <span class="chip">${m.policy_type || ""}</span>${m.no_robot ? '<span class="chip">NO ROBOT</span>' : ""}</div>
      ${m.prompt ? `<div class="lp-sub">“${m.prompt}”</div>` : ""}
      <div class="lp-sub mono">${m.run || ""} @${m.step ?? ""} · ${m.action_type || ""} · IC ${m.ic || ""}</div>
      <div class="lp-sub mono">max_steps ${m.max_steps ?? "?"} · ${m.control_hz ?? "?"} Hz${m.upload_s3 ? " · ↑S3" : ""}</div>
    </div>
    <div class="lp-live">
      <div class="lp-row"><span>tick</span><b>${t.tick ?? "—"}${t.total ? " / " + t.total : ""}</b>${pct != null ? `<span class="lp-bar"><span style="width:${pct}%"></span></span>` : ""}</div>
      ${t.infer_ms != null ? `<div class="lp-row"><span>inference</span><b>${t.infer_ms.toFixed(1)} ms</b></div>` : ""}
      <div class="lp-row"><span>commanded j0..</span><b class="mono">${fmt(t.cmd)}</b></div>
      ${t.cmd_grip != null ? `<div class="lp-row"><span>cmd gripper</span><b class="mono">${t.cmd_grip.toFixed(3)}</b></div>` : ""}
      ${t.proprio ? `<div class="lp-row"><span>measured j0..</span><b class="mono">${fmt(t.proprio)}</b></div>` : ""}
      ${t.proprio_grip != null ? `<div class="lp-row"><span>meas gripper</span><b class="mono">${t.proprio_grip.toFixed(3)}</b></div>` : ""}
      ${t.step != null ? `<div class="lp-row"><span>cmd jump</span><b class="mono ${t.step > 0.15 ? "warn" : ""}">${t.step.toFixed(3)}</b></div>` : ""}
      ${t.safety ? `<div class="lp-alert">⚠ SAFETY joint-jump abort triggered</div>` : ""}
      ${t.estop ? `<div class="lp-alert">■ E-STOP</div>` : ""}
    </div>
    <pre class="lp-log">${(t.last_lines || "").replace(/</g, "&lt;")}</pre>`;
}
function clearLivePanel() { const el = $("#live-panel"); if (el) el.remove(); }

/* ---------------- model registry (master-detail home) ---------------- */
// sort defaults to newest-first (the registry's per-checkpoint created_at); the selector keeps the others
const regState = { propsOpen: {}, models: [], selected: null, filter: "", taskFilter: "", familyFilters: new Set(), sort: "newest", openTasks: {},
                   inputFilter: localStorage.getItem("yam_reg_input") || "" };   // "" | rgb | dino | pointmap (what the model takes as input)
// Input-modality filter: "rgb" = RGB only (no DINO, no pointmap); "dino" / "pointmap" = takes that input.
const takesInput = (m, k) => {
  const mod = m.modality; if (!k) return true;
  if (!mod) return false;
  return k === "rgb" ? mod.dino === false && mod.pointmap === false : mod[k] === true;   // unknown (null) never matches
};
const matchesInput = (m) => takesInput(m, regState.inputFilter);
// Tasks that are part of "our harvest" — the subset we actively eval. Kept in static/harvest_tasks.js (window.HARVEST_TASKS)
// so the set grows by editing one small file as tasks are added. Match is on task_key.
const harvestSet = () => new Set((typeof window !== "undefined" && window.HARVEST_TASKS) || []);
const harvestFamilies = () => new Set((typeof window !== "undefined" && window.HARVEST_FAMILIES) || []);
const inHarvest = (m) => harvestSet().has(m.task_key) && harvestFamilies().has(m.family);
// Teachers view (docs/TEACHERS.md): the Models page lists the harvest models only, filtered by family chips and the
// search box; the other sidebar filters are hidden (style.css) and ignored here, their Dev state untouched.
const teachersMode = () => document.documentElement.classList.contains("teachers");
// the old Raiden view (header switch, removed 2026-12) was Teacher + project `raiden`: a browser that still has it saved
// (or opens ?view=raiden) lands there. Read before applyView() below overwrites the saved view.
let _raidenSaved = false;
try { _raidenSaved = localStorage.getItem("yam_view") === "raiden" || new URLSearchParams(location.search).get("view") === "raiden"; } catch (e) {}

/* ---------------- projects (docs/PROJECTS.md) ---------------- */
// user -> the projects they belong to -> that project's model list, plus `shared` (everyone's). Answered by THIS backend
// (the hub's own registry), never the attached station: raw fetch, not api().
const projState = { user: null, projects: [], shared: null, slug: "", loaded: false };
const projKey = () => `yam_project:${projState.user || "anon"}`;
const projectBySlug = (slug) => slug === "shared" ? projState.shared : projState.projects.find((p) => p.slug === slug) || null;
const activeProject = () => projState.slug;   // "" = All models
// a project's list as [{run, group, label, step}] in position order
function projectRuns(slug) {
  const p = projectBySlug(slug);
  const rows = p ? p.models.map((m) => ({ run: m.run, group: m.group_label || "", label: m.run, step: m.step })) : [];
  // project `raiden` (docs/PROJECTS.md): harvest_tasks.js RAIDEN_RUNS is the fallback while its table is empty
  return !rows.length && slug === "raiden" ? ((typeof window !== "undefined" && window.RAIDEN_RUNS) || []) : rows;
}
const inRuns = (run, runs) => runs.some((r) => r.run === run);
const modelKey = (m) => m.run || m.vibe_key || m.id;   // a project lists runs; a zero-shot family card (ltx, aspire) goes by its key
// every key a card answers to: its own plus its variants' (the one Optimist card covers ltx and ltx_pdd)
const modelKeys = (m) => [modelKey(m), ...(m.variants || []).map((v) => v.key)].filter(Boolean);
// the project's runs widened by the registry: a family card listed by its key or by one variant covers all its variants
function projectKeys(slug) {
  const keys = new Set(projectRuns(slug).map((r) => r.run));
  regState.models.forEach((m) => { const ks = modelKeys(m); if (ks.some((k) => keys.has(k))) ks.forEach((k) => keys.add(k)); });
  return keys;
}
// the project's runs only (Shared is its own picker entry, not a union): what Models, Eval Config and History show.
// `run` is one key or the keys a row answers to (modelKeys for a card; History records fall through run / model / family_key / vibe_key)
const inProjectScope = (run, slug = activeProject()) => { if (!slug) return true; const keys = projectKeys(slug); return [].concat(run).some((k) => keys.has(k)); };
// the rows a filter control may offer values from: the project's while a project is picked, everything otherwise.
// Models passes its cards (modelKeys), History its records; both derive their option sets from the result.
const scopedRows = (rows, runOf = modelKeys) => rows.filter((r) => inProjectScope(runOf(r)));
window.inProjectScope = inProjectScope; window.activeProject = activeProject; window.scopedRows = scopedRows;
window.activeProjectName = () => { const p = projectBySlug(activeProject()); return p ? p.name : activeProject(); };
async function pfetch(method, path, body) {
  const r = await fetch("/api/projects" + path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(errorText(await safeJson(r), r));
  return r.json();
}
async function loadProjects() {
  try { const d = await pfetch("GET", ""); projState.user = d.user; projState.projects = d.projects || []; projState.shared = d.shared; }
  catch { projState.projects = []; projState.shared = null; }
  try { const me = await hubGet("/api/whoami"); projState.verified = !!me.verified; if (me.verified && me.user) projState.user = me.user; } catch { projState.verified = false; }   // Google sign-in at the ALB / ngrok gate
  projState.loaded = true;
  const remembered = localStorage.getItem(projKey()) || (_raidenSaved ? "raiden" : "");
  projState.slug = remembered && projectBySlug(remembered) ? remembered : "";
  if (_raidenSaved && projState.slug) { localStorage.setItem(projKey(), projState.slug); _raidenSaved = false; }
  renderProjectPicker(); renderProjectPanel();
}
function renderProjectPicker() {
  const sel = $("#project-select"); if (!sel) return;
  sel.innerHTML = `<option value="">All models</option>` + (projState.shared ? `<option value="shared">Shared</option>` : "")
    + projState.projects.map((p) => `<option value="${esc(p.slug)}">${esc(p.name)}</option>`).join("")
    + (projState.user ? `<option value="__new">New project…</option>` : projState.verified ? "" : `<option value="__who">Sign in with your name…</option>`);
  sel.value = projState.slug;
  const who = $("#who-chip");
  if (who) {
    const mine = projState.projects.map((p) => `${p.name} (${p.role || "member"})`);
    who.textContent = projState.user ? `\u{1F464} ${projState.user}` : "not signed in";
    who.title = projState.verified ? `Signed in via Google as ${projState.user}. Projects: ${mine.join(", ") || "none"}.`
              : projState.user ? `Signed in as ${projState.user}. Projects: ${mine.join(", ") || "none"}. Click to change the name or sign out.`
                               : "Not signed in: only Shared is visible. Click to enter your name.";
    who.disabled = !!projState.verified;
  }
}
// the header chip: who the projects are for; blank = sign out (back to Shared only)
$("#who-chip") && $("#who-chip").addEventListener("click", async () => {
  const v = await ui.prompt({ title: "Who are you?", body: "Your name or email, as invited to projects. Leave blank to sign out.",
                              value: localStorage.getItem("yam_eval_operator") || "", placeholder: "your name", ok: "Continue" });
  if (v === null) return;
  if (v.trim()) localStorage.setItem("yam_eval_operator", v.trim()); else localStorage.removeItem("yam_eval_operator");
  projState.slug = ""; localStorage.removeItem(projKey());
  await loadProjects(); renderRegistry(); renderModelDetail();
});
async function selectProject(slug) {
  if (slug === "__who") {   // no operator name yet: the same prompt an eval start uses, then the picker knows the user's projects
    $("#project-select").value = projState.slug;
    if (await askOperator("Who are you?")) await loadProjects();
    return;
  }
  if (slug === "__new") {
    const name = await ui.prompt({ title: "New project", body: "You become its owner; invite members from Manage project.", placeholder: "project name", ok: "Create" });
    $("#project-select").value = projState.slug;
    if (!name || !name.trim()) return;
    try { const p = await pfetch("POST", "", { slug: name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64), name: name.trim() }); await loadProjects(); slug = p.slug; }
    catch (e) { ui.toast("error", e.message); return; }
  }
  projState.slug = slug; localStorage.setItem(projKey(), slug);
  $("#project-select").value = slug;
  // the project's remembered layout is only ever Teacher or Prod; a page in Dev (?view=dev) stays in Dev
  const want = localStorage.getItem(`yam_view:${slug}`), dev = !document.documentElement.classList.contains("simple");
  if (slug && !dev && !document.documentElement.dataset.forcedView && (want === "teachers" || want === "prod")) applyView(want);
  if (regState.selected && !inProjectScope(modelKeys(regState.selected))) regState.selected = null;
  renderRegistry(); renderModelDetail();   // an empty library still lists the project's runs as pending rows
  renderProjectPanel();
  if (window.YamHistoryAll && state.tab === "history") window.YamHistoryAll.load();
}
// Manage project (Dev view, Models sidebar): members (owners invite / promote / remove; anyone leaves), models (order,
// group label, remove). Buttons carry data-pact; one delegated handler below.
function renderProjectPanel() {
  const box = $("#proj-manage"); if (!box) return;
  const p = projState.slug ? projectBySlug(projState.slug) : null;
  const show = !!p && !simpleMode() && !!p.role;
  box.classList.toggle("hidden", !show);
  if (!show) return;
  const me = projState.user, owner = p.role === "owner";
  const members = p.members.map((mb) => `<div class="proj-row"><span class="mono proj-name" title="${esc(mb.user)}">${esc(mb.user)}</span><span class="chip sm">${mb.role}</span>`
    + (owner && mb.role !== "owner" ? `<button type="button" class="chip sm" data-pact="owner" data-user="${esc(mb.user)}" title="Make owner">↑ owner</button>` : "")
    + (mb.user === me || owner ? `<button type="button" class="chip sm" data-pact="unmember" data-user="${esc(mb.user)}">${mb.user === me ? "leave" : "remove"}</button>` : "")
    + `</div>`).join("");
  const models = p.models.map((m, i) => `<div class="proj-row"><span class="mono proj-name" title="${esc(m.run)}">${esc(m.run)}</span>`
    + `<input class="proj-group" data-run="${esc(m.run)}" data-step="${m.step ?? ""}" value="${esc(m.group_label || "")}" placeholder="group" title="Group label; Enter saves">`
    + `<button type="button" class="chip sm" data-pact="up" data-run="${esc(m.run)}" ${i ? "" : "disabled"}>▲</button>`
    + `<button type="button" class="chip sm" data-pact="down" data-run="${esc(m.run)}" ${i < p.models.length - 1 ? "" : "disabled"}>▼</button>`
    + `<button type="button" class="chip sm" data-pact="remove" data-run="${esc(m.run)}" title="Remove from ${esc(p.name)}">✕</button></div>`).join("");
  box.innerHTML = `<summary>Manage ${esc(p.name)} <span class="subtle">· ${p.role}</span></summary>
    <div class="proj-sec">Members</div>${members}
    ${owner ? `<form class="proj-row" id="proj-invite"><input id="proj-invite-user" placeholder="email or operator name" required><button class="conn-btn ghost" type="submit">Invite</button></form>` : ""}
    <div class="proj-sec">Models</div>${models || `<span class="subtle">None yet: open a model and “Add to ${esc(p.name)}”.</span>`}`;
}
async function projectAction(act, el) {
  const slug = projState.slug, run = el.dataset.run, user = el.dataset.user;
  try {
    if (act === "add") await pfetch("POST", `/${slug}/models`, { run, group_label: "" });
    else if (act === "remove") await pfetch("DELETE", `/${slug}/models/${encodeURIComponent(run)}`);
    else if (act === "promote") await pfetch("POST", `/${slug}/promote`, { run });
    else if (act === "owner") await pfetch("POST", `/${slug}/members`, { user, role: "owner" });
    else if (act === "unmember") await pfetch("DELETE", `/${slug}/members/${encodeURIComponent(user)}`);
    else if (act === "up" || act === "down") {
      const runs = projectBySlug(slug).models.map((m) => m.run), i = runs.indexOf(run), j = act === "up" ? i - 1 : i + 1;
      [runs[i], runs[j]] = [runs[j], runs[i]];
      await pfetch("PUT", `/${slug}/models`, { runs });
    }
    await loadProjects();
    renderRegistry(); renderModelDetail();
  } catch (e) { ui.toast("error", e.message); }
}
document.addEventListener("click", (e) => { const b = e.target.closest && e.target.closest("[data-pact]"); if (b && !b.disabled) projectAction(b.dataset.pact, b); });
document.addEventListener("change", async (e) => {
  const inp = e.target.closest && e.target.closest(".proj-group"); if (!inp) return;
  try { await pfetch("POST", `/${projState.slug}/models`, { run: inp.dataset.run, step: inp.dataset.step ? Number(inp.dataset.step) : null, group_label: inp.value.trim() }); await loadProjects(); renderRegistry(); }
  catch (err) { ui.toast("error", err.message); }
});
document.addEventListener("submit", async (e) => {
  if (e.target.id !== "proj-invite") return;
  e.preventDefault();
  const who = $("#proj-invite-user").value.trim(); if (!who) return;
  try { await pfetch("POST", `/${projState.slug}/members`, { user: who }); await loadProjects(); } catch (err) { ui.toast("error", err.message); }
});
// the model card's project actions (Dev view): add / remove on the picked project, promote to shared
function projectActionsHtml(m) {
  const p = projState.slug ? projectBySlug(projState.slug) : null;
  const key = modelKey(m);
  if (simpleMode() || !p || !p.role || !key) return "";
  const inP = p.models.some((x) => x.run === key), inS = !!projState.shared && projState.shared.models.some((x) => x.run === key);
  return `<div class="reg-card reg-box"><div class="reg-box-title">Project</div><div class="reg-actions proj-actions">
      ${inP ? `<button type="button" class="conn-btn ghost" data-pact="remove" data-run="${esc(key)}">Remove from ${esc(p.name)}</button>`
            : `<button type="button" class="conn-btn" data-pact="add" data-run="${esc(key)}">Add to ${esc(p.name)}</button>`}
      ${inP && p.slug !== "shared" && !inS ? `<button type="button" class="conn-btn ghost" data-pact="promote" data-run="${esc(key)}" title="Everyone sees the Shared list; the run must be a registered checkpoint">Promote to shared</button>` : ""}
      ${inS ? `<span class="chip sm">shared</span>` : ""}
    </div></div>`;
}
// s3://bucket/key → the AWS console on the key's folder (a Flex-π bundle's, a pi05 step's, a VLA Foundry run's
// checkpoints/), or null; the YAM buckets are in us-west-2
const s3ConsoleUrl = (uri) => {
  const m = /^s3:\/\/([^/]+)\/(.+)$/.exec(uri || "");
  if (!m) return null;
  const dir = m[2].replace(/\/+$/, "").replace(/[^/]*$/, "");
  return `https://s3.console.aws.amazon.com/s3/buckets/${m[1]}?region=us-west-2&prefix=${encodeURIComponent(dir)}`;
};
// a model card's checkpoint on S3: the step's own s3_uri (registry steps[]), else the model's
const stepS3Uri = (m, step) => {
  const s = (m.steps || []).find((x) => String(x.step) === String(step));
  return (s && s.s3_uri) || (m.source && m.source.s3_uri) || m.s3_uri || "";
};
// the "S3 ↗" link in a model card's header (every view: Teachers hides the card-links row), following the step picker
const s3HeadLink = (m, step) => {
  const uri = stepS3Uri(m, step), url = s3ConsoleUrl(uri);
  return url ? `<a class="reg-s3" id="reg-s3" href="${esc(url)}" target="_blank" rel="noopener" title="${esc(uri)}">S3 ↗</a>` : "";
};
// the simplified rollout UI (Vibe sidebar, popups, eval sidebar, IC gate, Eval Config): Prod and Teachers, not Dev
const simpleMode = () => document.documentElement.classList.contains("simple");
// Teachers: one short plain sentence per line, no chips, no "·" runs; the Dev strings stay as they are
const teachLines = (...ls) => ls.filter(Boolean).map((l) => `<div class="teach-line">${l}</div>`).join("");

// Optimist (LTX world-action model): ONE Models card, the operator picks the lane on it. The variant key is the model a
// launch posts and the family_key its record keeps (ltx / ltx_pdd); mirrors vibe.LTX_VARIANTS.
const LTX_VARIANTS = { ltx: "LTX base", ltx_pdd: "PDD 1125" };
const optimistLabel = (key) => `Optimist · ${LTX_VARIANTS[key] || key}`;
const FAM_CLASS = { flow_bc: "fam-flow", pi05: "fam-pi05", vla_foundry: "fam-vf", molmoact2: "fam-molmo", cosmos3: "fam-cosmos3", ltx: "fam-ltx", flexipi: "fam-flexipi", agentic: "fam-agentic", astranomy: "fam-astranomy", simbench: "fam-simbench" };
const FAM_LABEL = { flow_bc: "Flow BC", pi05: "pi", vla_foundry: "VLA Foundry", molmoact2: "MolmoAct2", cosmos3: "Cosmos3-Edge", ltx: "Optimist", flexipi: "Flex-π", agentic: "astra-TRI", astranomy: "Astranomy", simbench: "Astra bench" };
// Rows of the Models tab's family filter. Add a new family here; one that is missing lands under Other.
const FAMILY_CATEGORY = { VLA: ["pi05", "vla_foundry", "molmoact2", "flow_bc"], WAMs: ["cosmos3", "ltx", "flexipi"], Astra: ["agentic", "astranomy", "simbench"], Other: [] };
// THE definition of an Astra model: the Models page's Astra row. Everything that treats Astra models
// differently (their grouping here and in Eval Config, their verbose prompts) asks this, so editing the row above
// changes them all.
function isAstraFamily(family) { return FAMILY_CATEGORY.Astra.includes(family); }
window.isAstraFamily = isAstraFamily;
// Label of a launch (Vibe / Eval) by runner family; flow_bc distinguishes DICE runs by their run-name prefix.
function launchFamLabel(m, fam) {
  return { flow_bc: (m.run || "").startsWith("dice_") ? "DICE" : "Flow BC", pi05: "pi", vla_foundry: "VLA Foundry", molmoact: "MolmoAct", cosmos3: "Cosmos3-Edge", flexipi: "Flex-π", ltx: optimistLabel(m.vibe_key || "ltx"), agentic: "astra-TRI", astranomy: "Astranomy", simbench: m.pill || m.family_label || "Astra bench" }[fam] || "";
}

async function loadRegistry() {
  try { const d = await jget("/registry"); regState.models = d.models || []; regState.outputsDir = d.outputs_dir || ""; regState.localResolution = d.local_resolution !== false; regState.taskInstructions = d.task_instructions || [];
        regState.astraInstructions = d.astra_instructions || {}; regState.recordedInstructions = d.recorded_instructions || []; }
  catch { regState.models = []; }
  regState.models.forEach(applyVariant);   // the queue / RL pickers read vibe_key before any card is opened
  if (window.YamFormal) await window.YamFormal.loadAliases();   // the rubric aliases instructionChoices() attributes tasks with
  // Prune redundant family/placeholder entries so the tree isn't cluttered: - the generic "flow_bc" family placeholder
  // (flow_bc checkpoints are now vibe-able directly); - a NON-zero-shot pi05 family variant whose.
  const ckptTaskFam = new Set(regState.models
    .filter((m) => m.kind === "checkpoint")
    .map((m) => `${m.task_key}|${m.family}`));
  regState.models = regState.models.filter((m) => {
    if (m.kind !== "family") return true;
    if (m.vibe_key === "flow_bc") return false;                 // generic placeholder — drop
    if (!m.is_zero_shot && ckptTaskFam.has(`${m.task_key}|${m.family}`)) return false;  // dup of a ckpt
    return true;
  });
  renderRegistry();               // paint immediately; registry status arrives async below
  decorateFromRegistry();
}

// Decorate each checkpoint row with registry status in ONE batch call: registered? evaluated? alias? This is what powers
// the row's alias badge + eval and the registered→evaluated→unregistered sort.
async function decorateFromRegistry() {
  if (!window.YamRegistry || !window.YamRegistry.resolveCheckpointsBatch || state.registryHidden) return;   // refused when hidden
  const runs = [...new Set(regState.models
    .filter((m) => m.kind === "checkpoint" && m.run).map((m) => m.run))];
  if (!runs.length) return;
  let resolved;
  try { resolved = await window.YamRegistry.resolveCheckpointsBatch(runs); } catch { return; }
  let any = false;
  for (const m of regState.models) {
    if (m.kind !== "checkpoint" || !m.run) continue;
    const entry = resolved[m.run];
    if (!entry) { m.registry = { registered: false }; continue; }
    const bs = entry.by_step || {};
    const info = (m.latest_step != null && bs[String(m.latest_step)]) || entry.latest || null;
    m.registry = {
      registered: true,
      checkpoint_id: info && info.checkpoint_id,
      aliases: (info && info.aliases) || [],
      canonical_eval: info ? info.canonical_eval : null,
    };
    any = true;
  }
  if (any) renderRegistry();      // repaint with badges/eval + registry-aware sort
}
// Collapsible TASK dropdowns → model rows (family chip inline). Zero-shot open-source VLAs live in
// their own group at the bottom. regState.openTasks tracks which <details> are expanded across renders.
function renderRegistry() {
  const box = $("#reg-list");
  const f = regState.filter.toLowerCase(), T = teachersMode();
  // a selected project: its list only (the header picker is the only way to change scope)
  const P = activeProject(), pRuns = P ? projectRuns(P) : [];
  $("#reg-count").textContent = `(${P ? pRuns.length : regState.models.length})`;   // a project's rows include its pending runs
  syncModelFilterOptions();   // first: a selection the scoped options no longer offer is cleared before filtering
  const shown = regState.models.filter((m) =>
    (!f || (m.label + m.family + (m.run || "") + (m.task_label || "")).toLowerCase().includes(f))
    && (!P || inProjectScope(modelKeys(m), P))
    && (T || !regState.taskFilter || (m.task_label || m.task_key) === regState.taskFilter)
    && (!regState.familyFilters.size || regState.familyFilters.has(m.family))
    && (P || !T || inHarvest(m))   // Teachers (no project): the harvest set only
    && !(T && m.family === "agentic" && !m.teachers)   // Teachers: only the Agentic variants flagged `teachers` in the backends config
    && (T || matchesInput(m)));
  document.querySelectorAll("#reg-filter-input .input-chip").forEach((b) => {
    const on = (b.dataset.input || "") === regState.inputFilter;
    b.classList.toggle("active", on); b.setAttribute("aria-pressed", String(on));
  });

  const ZERO = "★ Zero-shot VLAs", AGENTIC = "Astra";   // the CATEGORY; pills name the harness: astra-TRI, Astranomy, ASPIRE, CaP-X ...
  // Agentic entries are not VLAs: their own group, listed after the zero-shot VLAs.
  const groupOf = (m) => isAstraFamily(m.family) ? AGENTIC : m.is_zero_shot ? ZERO : (m.task_label || "Other");   // both Astra harnesses
  const tasks = {};
  shown.forEach((m) => { (tasks[groupOf(m)] ||= []).push(m); });
  const rank = (t) => t === ZERO ? 0 : t === AGENTIC ? 1 : 2;
  const taskNames = Object.keys(tasks).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));

  const selTask = regState.selected ? groupOf(regState.selected) : null;
  // when filtering, expand everything; else honor per-task open state (default: task with selection)
  const isOpen = (t) => !!f || regState.openTasks[t] || t === selTask;

  // one list row; shared by the task groups and the project flat list
  const rowHTML = (m) => {
      const sel = regState.selected && regState.selected.id === m.id ? "sel" : "";
      const reg = m.registry || {};
      // Eval: prefer the registry's canonical eval when the model is registered, else the local
      // rollout history. Scanned-for number → its own right-aligned column.
      const h = m.history || {};
      const evalPct = reg.canonical_eval != null ? reg.canonical_eval : h.best_success;
      const perf = evalPct != null
        ? `<span class="reg-perf">${Math.round(evalPct * 100)}%</span>`
        : (h.eval_runs ? `<span class="reg-perf subtle">${h.eval_runs}r</span>`
                       : '<span class="reg-perf subtle">—</span>');
      const stepTag = m.kind === "checkpoint" && m.latest_step != null
        ? `<span class="reg-step mono">${fmtStep(m.latest_step)}</span>` : "";
      const dateTag = m.kind === "checkpoint" ? ckptDateChip(m, "reg-date") : "";
      const cache = m.source && m.source.cached ? '<span class="src-dot cached" title="cached on russet"></span>'
                                                : '<span class="src-dot remote" title="in S3, downloads on use"></span>';
      // Alias chip (PRODUCTION / CANDIDATE / …) — the operational identity, more useful than the ULID.
      const alias = (reg.aliases && reg.aliases[0])
        ? `<span class="chip sm alias-${reg.aliases[0]}">${reg.aliases[0]}</span>` : "";
      // PRIMARY: family chip + a short display name. SECONDARY (muted second line): the raw run name.
      // The long training-run directory dominated the list before; it is reference, not the headline.
      // The family pill already carries the family, so the headline is the full run name (mono) rather than a
      // short name that just repeated the family ("Flow BC · Flow BC"). It truncates with an ellipsis in the
      // narrow row (.reg-name is nowrap+ellipsis); the full string is in the title tooltip. Non-checkpoint
      // entries (family placeholders) have no run name — fall back to their label.
      const headline = m.kind === "checkpoint" ? (m.run || m.family_label || m.family) : (m.label || m.family_label || m.family);
      const title = reg.registered === false ? "not registered in the registry"
        : (h.eval_runs ? `${h.eval_runs} eval run(s)` : "no eval runs yet");
      return `<button class="reg-item ${sel}" data-id="${m.id}" title="${m.run || headline}">` +
        `<div class="reg-item-main">${cache}` +
          `<span class="chip sm ${FAM_CLASS[m.family] || ""}">${m.family_label || m.family}</span>` +
          `<span class="reg-name mono">${headline}</span>${stepTag}${dateTag}${alias}` +
          `<span title="${title}">${perf}</span></div>` +
      `</button>`;
  };
  // Project mode: a flat list in the project's order — the deployed card (with a link to its
  // checkpoint's S3 folder beside it, outside the card's button), or an inert "not yet deployed" row; a header where
  // the group label changes
  if (P) {
    const byRun = new Map(shown.flatMap((m) => modelKeys(m).map((k) => [k, m])));
    const drawn = new Set();   // a family card listed under two variant keys is one row
    const s3Link = (m) => {
      const uri = (m.source && m.source.s3_uri) || m.s3_uri, url = s3ConsoleUrl(uri);
      return url ? `<a class="reg-s3" href="${esc(url)}" target="_blank" rel="noopener" title="${esc(uri)}">S3 ↗</a>` : "";
    };
    // a section header where the run's `group` changes (harvest_tasks.js: "Main baselines", "Sim-cotrained", ...)
    let lastGroup = null;
    const pName = window.activeProjectName();
    box.innerHTML = `<div class="reg-proj-head"><span class="chip sm">${esc(pName)}</span></div>` + pRuns.map((r) => {
      const card = byRun.get(r.run);
      if (card && drawn.has(card)) return "";
      if (card) drawn.add(card);
      const head = r.group && r.group !== lastGroup ? `<div class="reg-group-head">${esc(r.group)}</div>` : "";
      lastGroup = r.group || lastGroup;
      return head + (byRun.has(r.run)
        ? `<div class="raiden-row">${rowHTML(byRun.get(r.run))}${s3Link(byRun.get(r.run))}</div>` :
        `<div class="reg-item raiden-pending" data-run="${r.run}" title="${r.run}"><div class="reg-item-main">` +
        `<span class="chip sm">pending</span><span class="reg-name mono">${r.label}</span>` +
        `<span class="reg-perf subtle">not yet deployed</span></div></div>`);
    }).join("");
    box.querySelectorAll(".reg-item[data-id]").forEach((b) => b.addEventListener("click", () => selectModel(b.dataset.id)));
    return;
  }
  box.innerHTML = taskNames.map((t) => {
    // Sort each task's entries by the selected order (default Recommended).
    const ms = tasks[t].slice().sort(modelSort(regState.sort));
    const rows = ms.map(rowHTML).join("");
    return `<details class="reg-task" data-task="${t}" ${isOpen(t) ? "open" : ""}>` +
      `<summary><span class="reg-task-name">${t}</span><span class="reg-task-n subtle">${ms.length}</span></summary>` +
      `${rows}</details>`;
  }).join("");

  box.querySelectorAll(".reg-item[data-id]").forEach((b) =>
    b.addEventListener("click", () => selectModel(b.dataset.id)));
  // remember expand/collapse without a full re-render
  box.querySelectorAll("details.reg-task").forEach((el) =>
    el.addEventListener("toggle", () => { regState.openTasks[el.dataset.task] = el.open; }));
}
// Comparators for the left-list sort selector. `m.registry.aliases` / `.canonical_eval` populate once a
// model is registered (the model-contract work); until then Recommended falls back to eval/step/time.
const _ALIAS_RANK = { production: 0, candidate: 1, best: 2, baseline: 3 };
function _bestEval(m) {
  const r = m.registry && m.registry.canonical_eval;
  return r != null ? r : (m.history && m.history.best_success);
}
function _aliasRank(m) {
  const as = (m.registry && m.registry.aliases) || [];
  let best = 99;
  for (const a of as) best = Math.min(best, _ALIAS_RANK[a] != null ? _ALIAS_RANK[a] : 99);
  return best;
}
// Coverage tier: registered+evaluated (0) beats registered-but-unevaluated (1) beats legacy/unregistered (2).
function _tier(m) {
  const r = m.registry;
  if (r && r.registered && _bestEval(m) != null) return 0;
  if (r && r.registered) return 1;
  return 2;
}
function modelSort(mode) {
  const evalDesc = (a, b) => (_bestEval(b) ?? -1) - (_bestEval(a) ?? -1);
  const stepDesc = (a, b) => (b.latest_step ?? -1) - (a.latest_step ?? -1);
  // registry created_at (per checkpoint) leads; the cached-weights mtime is the legacy stand-in
  const ts = (m) => m.created_ts || m.mtime_ts || 0;
  const newest = (a, b) => ts(b) - ts(a);
  const fam = (a, b) => (a.family_label || "").localeCompare(b.family_label || "");
  const tier = (a, b) => _tier(a) - _tier(b);
  switch (mode) {
    case "best_eval": return (a, b) => tier(a, b) || evalDesc(a, b) || stepDesc(a, b) || newest(a, b);
    case "newest": return (a, b) => newest(a, b) || stepDesc(a, b) || fam(a, b);
    case "step": return (a, b) => stepDesc(a, b) || newest(a, b);
    case "recent_eval": {
      const evAt = (m) => (m.history && m.history.last_eval_ts) || 0;
      return (a, b) => (evAt(b) - evAt(a)) || evalDesc(a, b) || newest(a, b);
    }
    default:  // Recommended: coverage tier → alias priority → eval desc → newest
      return (a, b) => {
        const t = tier(a, b);
        if (t) return t;
        const ar = _aliasRank(a), br = _aliasRank(b);
        if (ar !== br) return ar - br;
        return evalDesc(a, b) || newest(a, b);
      };
  }
}

// Steps read as 70k / 100k in the list; the exact number is in the header and the step picker.
function fmtStep(step) {
  const n = Number(step);
  if (!Number.isFinite(n)) return String(step);
  if (n >= 1000 && n % 1000 === 0) return `${n / 1000}k`;
  if (n >= 10000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

// A checkpoint's date, compact. `short` is what sits in the row ("Sep 17"; a checkpoint from today reads "today 04:36";
// another year adds it), `rel` is the "2 h ago" the tooltip carries.
const _MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function fmtCkptDate(iso, now = new Date()) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const short = sameDay ? `today ${hhmm}`
    : `${_MON[d.getMonth()]} ${d.getDate()}${d.getFullYear() !== now.getFullYear() ? ` ${d.getFullYear()}` : ""}`;
  const s = Math.max(0, Math.round((now - d) / 1000));
  const rel = s < 60 ? "just now"
    : s < 3600 ? `${Math.round(s / 60)} min ago`
    : s < 86400 ? `${Math.round(s / 3600)} h ago`
    : s < 86400 * 30 ? `${Math.round(s / 86400)} d ago`
    : `${Math.round(s / (86400 * 30))} mo ago`;
  const full = `${_MON[d.getMonth()]} ${d.getDate()} ${d.getFullYear()} ${hhmm}`;
  return { short, rel, full };
}
// Tooltip for the chip: when it was registered (+ when the train run finished, if that is a different time).
function ckptDateTitle(m, f) {
  const bits = [`${m.date_source === "registry" ? "registered" : m.date_source === "sidecar" ? "trained" : "cached"} ${f.full} · ${f.rel}`];
  if (m.trained_at && m.created_at && Math.abs(new Date(m.trained_at) - new Date(m.created_at)) > 60_000) {
    const t = fmtCkptDate(m.trained_at);
    if (t) bits.push(`train run finished ${t.full}`);
  }
  return bits.join("\n");
}
function ckptDateChip(m, cls) {
  const f = fmtCkptDate(m.created_at);
  return f ? `<span class="${cls}" title="${ckptDateTitle(m, f)}">${f.short}</span>` : "";
}

// Populate the Task dropdown and the Family chip row from the models actually loaded.
function syncModelFilterOptions() {
  const tsel = $("#reg-filter-task"), fbox = $("#reg-filter-family .family-chips");
  if (!tsel || !fbox) return;
  // Every control offers only the values present in the rows in scope: a picked project's (∪ shared) models; in Teachers
  // the harvest tasks / families. A selection no longer offered is dropped (it would otherwise hide everything).
  const P = activeProject(), hv = !P && teachersMode(), hTasks = harvestSet(), hFams = harvestFamilies();
  const scoped = scopedRows(regState.models);
  const tasks = [...new Set(scoped.filter((m) => !hv || hTasks.has(m.task_key))
    .map((m) => m.task_label || m.task_key).filter(Boolean))].sort();
  // All models: every known policy class (FAM_CLASS catalog) is a chip, unioned with any discovered family, so a class
  // like cosmos3 is filterable even before a checkpoint of it is registered. A project: the families of its models only.
  const fams = [...new Set([...(P ? [] : Object.keys(FAM_CLASS)), ...scoped.map((m) => m.family).filter(Boolean)])]
    .filter((f) => !hv || hFams.has(f)).sort();
  if (regState.taskFilter && !tasks.includes(regState.taskFilter)) regState.taskFilter = "";
  [...regState.familyFilters].forEach((f) => { if (!fams.includes(f)) regState.familyFilters.delete(f); });
  // input chips: a project offers only the modalities one of its models takes (the row hides when that is none)
  let anyInput = false;
  document.querySelectorAll("#reg-filter-input .input-chip").forEach((b) => {
    const k = b.dataset.input || "", off = !!P && !!k && !scoped.some((m) => takesInput(m, k));
    b.classList.toggle("hidden", off); anyInput ||= !!k && !off;
    if (off && regState.inputFilter === k) regState.inputFilter = "";
  });
  $("#reg-filter-input").classList.toggle("hidden", !anyInput);
  const fill = (sel, values, current, labelOf) => {
    const want = JSON.stringify(values);
    if (sel.dataset.values === want) { sel.value = current || ""; return; }
    sel.dataset.values = want;
    sel.innerHTML = `<option value="">All</option>` +
      values.map((v) => `<option value="${v}">${labelOf ? labelOf(v) : v}</option>`).join("");
    sel.value = current || "";
  };
  fill(tsel, tasks, regState.taskFilter);
  const famLabel = (v) => {
    const m = regState.models.find((x) => x.family === v);
    return (m && m.family_label) || FAM_LABEL[v] || v;
  };
  const wantFams = JSON.stringify(fams);
  if (fbox.dataset.values !== wantFams) {
    fbox.dataset.values = wantFams;
    const known = new Set(Object.values(FAMILY_CATEGORY).flat());
    const unknown = fams.filter((v) => !known.has(v));
    if (unknown.length) console.warn("family filter: not in FAMILY_CATEGORY, shown under Other:", unknown.join(", "));
    const rows = Object.entries(FAMILY_CATEGORY).map(([cat, list]) => {
      const members = fams.filter((v) => list.includes(v) || (cat === "Other" && !known.has(v)))
        .sort((a, b) => famLabel(a).localeCompare(famLabel(b)));
      if (!members.length) return "";
      return `<div class="fam-row"><button type="button" class="fam-row-label" data-row="${cat}" data-families="${members.join(",")}">${cat}</button>` +
        members.map((v) => `<button type="button" class="chip fam-chip ${FAM_CLASS[v] || ""}" data-family="${v}">${famLabel(v)}</button>`).join("") +
        `</div>`;
    }).join("");
    fbox.innerHTML = `<button type="button" class="chip fam-chip" data-family="">All</button>${rows}`;
  }
  fbox.querySelectorAll(".fam-row-label").forEach((b) => {
    const on = b.dataset.families.split(",").every((f) => regState.familyFilters.has(f));
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  });
  fbox.querySelectorAll(".fam-chip").forEach((b) => {
    // Multi-select: "All" (empty data-family) is active only when nothing is picked; each family chip is
    // active when it's in the set. Picking families is additive, so several chips can be lit at once.
    const fam = b.dataset.family || "";
    const on = fam ? regState.familyFilters.has(fam) : regState.familyFilters.size === 0;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  });
}

// Open the Models page on one model (History's model-name links, and #models/<run> deep links). Model ids are the
// run names for checkpoints; the registry is loaded on demand when the page was not visited yet.
window.openModelPage = async function openModelPage(run) {
  if (!run) return;
  const wasModels = state.tab === "models";   // showView pushes "#models" when coming from another tab: refine that entry, don't add a second
  showView("models");
  const target = `#models/${encodeURIComponent(run)}`;
  if (location.hash !== target) (wasModels ? history.pushState : history.replaceState).call(history, null, "", target);
  if (!(regState.models || []).length) await loadRegistry();
  const m = (regState.models || []).find((x) => x.id === run || x.run === run || x.label === run);
  if (!m) { toast(`model "${run}" is not in the registry`); return; }
  selectModel(m.id);
  const d = $("#reg-detail"); if (d && d.scrollIntoView) d.scrollIntoView({ block: "start" });
};
function selectModel(id) {
  regState.selected = regState.models.find((m) => m.id === id) || null;
  renderRegistry();
  renderModelDetail();
}
// A card with `variants` (Optimist): swap the remembered (else first) variant's lane into the card — vibe_key is what
// every launch posts, note / facts / source are what the card shows — and return the picker for the header.
function applyVariant(m) {
  if (!m.variants) return "";
  let saved = ""; try { saved = localStorage.getItem("yam_optimist_variant") || ""; } catch (err) {}
  // a project listing exactly one of the card's variants picks that lane; otherwise the remembered (else first) one
  const listed = activeProject() ? m.variants.filter((x) => inRuns(x.key, projectRuns(activeProject()))) : [];
  const v = (listed.length === 1 && listed[0]) || m.variants.find((x) => x.key === saved) || m.variants[0];
  Object.assign(m, { vibe_key: v.key, note: v.note, facts: v.facts, source: v.source });
  return `<label class="reg-step-pick">variant <select id="reg-variant">${m.variants.map((x) =>
    `<option value="${x.key}"${x === v ? " selected" : ""}>${x.label}</option>`).join("")}</select></label>`;
}
function renderModelDetail() {
  const m = regState.selected;
  const d = $("#reg-detail");
  if (!m) { d.innerHTML = `<div class="empty">Select a model to vibe-test, evaluate, or RL fine-tune it.</div>`; return; }
  const a = m.actions;
  const step = m.kind === "checkpoint" ? (m.latest_step ?? "") : "";
  // Step selector lives in the header next to the checkpoint name (a multi-step ckpt picks which step to act on).
  // Single-step / family models don't need it.
  const stepDate = (s) => { const f = fmtCkptDate(s.created_at); return f ? ` · ${f.short}` : ""; };
  const stepSel = (m.steps && m.steps.length > 1)
    ? `<label class="reg-step-pick">step <select id="reg-step">${m.steps.slice().reverse().map((s) => `<option value="${s.step}"${s.step === m.latest_step ? " selected" : ""}>${s.step}${stepDate(s)}</option>`).join("")}</select></label>`
    : (m.kind === "checkpoint" ? `<span class="chip sm">step ${step}</span>` : "");
  const dateChip = m.kind === "checkpoint" ? ckptDateChip(m, "chip sm reg-date-chip") : "";
  const variantSel = applyVariant(m);
  // Labeled key/value rows. Prefer the saved sidecar/config (the source of truth); only show a
  // field when we actually have it (no name-guessed placeholders).
  // Task: the training task_instruction from the sidecar (not the name-inferred task_label); a multitask checkpoint's
  // joined string is its instructions, not a task (the Trained-on chips list those), so it shows the label instead.
  const taskVal = m.multitask ? (m.task_label || "multi-task") : (m.task_instruction || (m.kind !== "checkpoint" ? m.task_label : ""));
  // ── BOX 1: HEADER — the five-second answers only. What is this, what task, how good, what trained it, can I run it,
  // where is it.
  const kvRow = (label, val, cls, rowCls) => val
    ? `<div class="reg-kv ${rowCls || ""}"><span class="reg-kv-k">${label}</span><span class="reg-kv-v ${cls || ""}">${val}</span></div>` : "";
  // what the model takes as input, from its own config / sidecar (FlexiPi: RGB + DINO [+ Pointmap]; Cosmos: RGB [+ Pointmap])
  const modalityChips = (mod) => !mod ? "" : ["rgb", "dino", "pointmap"].map((k) => mod[k] === true
    ? `<span class="chip sm mod-chip mod-${k}">${{ rgb: "RGB", dino: "DINO", pointmap: "Pointmap" }[k]}</span>`
    : mod[k] == null && k !== "rgb" ? `<span class="chip sm subtle" title="the checkpoint's config does not say">${{ dino: "DINO", pointmap: "Pointmap" }[k]}?</span>` : "").join(" ");
  // Family cards carry structured facts (base model, data, parameters, ...) from their ModelSpec; shown first. A value's
  // "; "-separated clauses (or a list) render as bullets. The block collapses behind a "Properties (N)" toggle: the
  // input / action rows stay visible, the rest hide; open state is per card for the page session (regState.propsOpen).
  const factVal = (v) => {
    const parts = Array.isArray(v) ? v : String(v).split(/;\s+/);
    return parts.length > 1 ? `<ul class="reg-kv-list">${parts.map((p) => `<li>${p}</li>`).join("")}</ul>` : parts[0];
  };
  const facts = m.facts || [], PIN = /^(actions?|observations?|inputs?|cameras?)$/i;
  const pinned = facts.filter(([k]) => PIN.test(k)), rest = facts.filter(([k]) => !PIN.test(k));
  if (!pinned.length) pinned.push(...rest.splice(0, 2));
  const propsOpen = !!regState.propsOpen[m.id];
  const factRows = (rest.length ? `<div class="reg-kv reg-props-head"><button type="button" class="reg-props-toggle" aria-expanded="${propsOpen}">Properties (${facts.length})</button></div>` : "")
    + pinned.map(([k, v]) => kvRow(k, factVal(v))).join("")
    + rest.map(([k, v]) => kvRow(k, factVal(v), "", "reg-prop-more")).join("");
  const headRows = factRows
    + kvRow("Input", modalityChips(m.modality))
    + kvRow("Task", taskVal || '<span class="subtle">not recorded in the checkpoint metadata</span>', "", "reg-kv-task")
    + kvRow("Trained on", trainedTaskTags(m))
    // Eval / Training data / Train run are filled in from the registry after render (see
    // enrichFromRegistry). Rendered as placeholders so the layout does not jump.
    + `<div class="reg-kv"><span class="reg-kv-k">Eval</span><span class="reg-kv-v" id="mdl-eval"><span class="subtle">—</span></span></div>`
    + `<div class="reg-kv"><span class="reg-kv-k">Training data</span><span class="reg-kv-v" id="mdl-dataset"><span class="subtle">—</span></span></div>`
    + `<div class="reg-kv"><span class="reg-kv-k">Train run</span><span class="reg-kv-v" id="mdl-run"><span class="subtle">—</span></span></div>`
    + kvRow("Availability", availabilityLine(m));
  const boxInfo = `
    <div class="reg-card reg-box">
      <div class="reg-detail-head">
        <span class="chip ${FAM_CLASS[m.family] || ""}">${m.family_label || m.family}</span>
        ${m.kind === "checkpoint" ? `<h2 class="mono">${m.run}</h2>` : `<h2>${m.label}</h2>`}
        ${stepSel}
        ${variantSel}
        ${dateChip}
        ${depthChip(m)}
        ${s3HeadLink(m, m.latest_step)}
        ${m.multitask ? `<span class="chip sm tag-multi">multitask · ${(m.trained_tasks || []).length} tasks</span>` : ""}
        ${mirrorBadge(m.run, m.latest_step)}
        <span id="mdl-aliases" class="mdl-aliases"></span>
      </div>
      ${cardLinks(m)}
      ${m.kind !== "checkpoint" && m.note && !(m.facts && m.facts.length) && !(teachersMode() && m.family === "agentic") ? `<div class="reg-note subtle">${m.note}</div>` : ""}
      <div class="reg-meta-kv${propsOpen ? " props-open" : ""}">${headRows}</div>
    </div>`;

  // ── LINEAGE — dataset → train run → this checkpoint → eval runs. Hidden entirely when the
  // registry has no entry for this run, rather than showing an empty frame.
  const boxLineage = `
    <div class="reg-card reg-box hidden" id="mdl-lineage-box">
      <div class="reg-box-title">Lineage</div>
      <div id="mdl-strip" class="strip-scroll"></div>
    </div>`;

  // ── BOX 2: EXECUTION — run it (task prompt + actions, or download if S3-only) ──
  // Teachers (docs/TEACHERS.md): two large buttons, Vibe and Eval. Vibe on a model that is not on this station is the
  // download (progress inline, then the pane re-renders cached); Eval ticks the checkpoint in Eval Config.
  const T = teachersMode();
  const teachActions = (dl) => `<div class="reg-actions teach-actions">
        <button class="big-btn primary" id="${dl ? "act-download" : "act-vibe"}">Vibe</button>
        <button class="big-btn" id="act-eval">Eval</button>
        ${!dl && a.rl ? `<button class="big-btn" id="act-rl">RL fine-tune</button>` : ""}
      </div>${dl ? `<p class="hint">Not on this station yet: Vibe downloads it first (${m.total_size_mb} MB).</p>` : ""}`;
  const boxExec = m.downloadable ? `
    <div class="reg-card reg-box">
      <div class="reg-box-title">Run <span id="reg-mirror-badge">${mirrorBadge(m.run, m.latest_step ?? "")}</span></div>
      ${T ? teachActions(true) : `<div class="reg-actions">
        <button class="big-btn v-success" id="act-download">⤓ Download from S3 (${m.total_size_mb} MB)</button>
      </div>`}
      <div id="dl-prog" class="dl-prog hidden">
        <div class="dl-prog-bar"><div id="dl-prog-fill" class="dl-prog-fill" style="width:0%"></div></div>
        <div id="dl-prog-lbl" class="dl-prog-lbl subtle mono"></div>
      </div>
    </div>` : `
    <div class="reg-card reg-box">
      <div class="reg-box-title">Run</div>
      ${isLanguageConditioned(m) ? renderInstructionPicker(m) : ""}
      ${renderVibeKnobs(vibeFamily(m))}
      ${T ? teachActions(false) : `<div class="reg-actions seg sticky-actions">
        <button class="seg-btn primary" id="act-vibe" ${a.vibe ? "" : "disabled title='no on-arm vibe runner'"}>Vibe</button>
        <button class="seg-btn" id="act-eval" ${a.eval ? "" : "disabled title='no scored eval runner'"}>Eval</button>
        <button class="seg-btn" id="act-rl" ${a.rl ? "" : "disabled title='RL not supported'"}>RL fine-tune</button>
      </div>`}
      ${(m.s3_only_steps && m.s3_only_steps.length) ? `
      <div class="reg-sync">
        <span class="reg-sync-text">
          <span class="reg-sync-dot"></span>
          ${m.s3_only_steps.length} newer step${m.s3_only_steps.length > 1 ? "s" : ""} on S3
          <span class="mono subtle">${m.s3_only_steps.join(", ")}</span>
        </span>
        <button class="sync-btn" id="act-sync" title="Download the newer step${m.s3_only_steps.length > 1 ? "s" : ""} from S3 into the local outputs tree">⤓ Sync</button>
      </div>
      <div id="dl-prog" class="dl-prog hidden">
        <div class="dl-prog-bar"><div id="dl-prog-fill" class="dl-prog-fill" style="width:0%"></div></div>
        <div id="dl-prog-lbl" class="dl-prog-lbl subtle mono"></div>
      </div>` : ""}
      <div id="reg-vibe-note" class="confirm-status"></div>
    </div>`;

  // ── BOX 3: POST — after running: eval history, operator notes, delete ──
  const isCkpt = (m.kind === "checkpoint" || m.kind === "s3_checkpoint");
  const boxPost = `
    <div class="reg-card reg-box reg-box-post">
      <div class="reg-box-title">After the rollout</div>
      <div class="reg-hist-panel">
        <div class="panel-title">Recent activity</div>
        ${m.history && m.history.eval_runs
          ? `<div>${m.history.eval_runs} eval run(s)${m.history.best_success != null ? ` · best success <b>${Math.round(m.history.best_success * 100)}%</b>` : ""}${m.history.best_progress != null ? ` · best progress <b>${Math.round(m.history.best_progress * 100)}%</b>` : ""}</div>`
          : `<span class="subtle">No runs yet.</span>`}
      </div>
      <div id="mdl-evals" class="mdl-evals"></div>
      <div id="mdl-reset-overlay" class="mdl-reset-overlay"></div>
      <div id="mdl-examples" class="mdl-examples"></div>
      ${isCkpt ? `
      <div class="reg-notes">
        <div class="panel-title" style="margin-top:1rem;">Notes <span class="subtle" style="font-weight:400;">— observations after rollouts</span></div>
        <textarea id="reg-notes-text" class="reg-notes-text" placeholder="e.g. grasps the block reliably but overshoots the stack; struggles when the target is far left…"></textarea>
        <div class="reg-notes-foot">
          <span id="reg-notes-updated" class="subtle mono tiny"></span>
          <button class="conn-btn ghost" id="act-save-notes">Save notes</button>
        </div>
      </div>` : ""}
      ${isCkpt ? `
      <details class="reg-danger" data-keep="danger">
        <summary>Danger zone</summary>
        <div class="reg-danger-body">
          <p class="hint">Delete this checkpoint's weights. This cannot be undone.</p>
          <label class="check-row"><input type="checkbox" id="del-local" ${m.source && m.source.cached ? "checked" : ""} ${m.source && m.source.cached ? "" : "disabled"}> Local copy <span class="subtle">(${(regState.outputsDir || "raiden_ckpts")}/${m.run})</span></label>
          <label class="check-row"><input type="checkbox" id="del-s3" ${m.s3_uploaded ? "" : "disabled"}> S3 copy <span class="subtle">${m.s3_uri || "(not on S3)"}</span></label>
          <label class="check-row">Scope <select id="del-step" style="margin-left:0.4rem;"><option value="">whole run</option>${(m.steps || []).map((st) => `<option value="${st.step}">step ${st.step} only</option>`).join("")}</select></label>
          <label class="check-row"><input type="checkbox" id="del-registry"> Also unregister from the registry <span class="subtle">(tombstone if other runs derive from it)</span></label>
          <button class="conn-btn danger" id="act-delete" style="width:100%;margin-top:0.5rem;">🗑 Delete checkpoint</button>
          <div id="del-status" class="confirm-status"></div>
        </div>
      </details>` : ""}
    </div>`;

  // Order: what it is -> how to run it -> where it came from -> how it did -> the details.
  setHtmlKeepDetails(d, `<div class="reg-boxes">${boxInfo}${boxExec}${projectActionsHtml(m)}${boxLineage}${boxPost}</div>`);
  const curStep = () => ($("#reg-step") ? $("#reg-step").value : step);
  const propsBtn = d.querySelector(".reg-props-toggle");
  if (propsBtn) propsBtn.addEventListener("click", () => {
    const open = (regState.propsOpen[m.id] = !regState.propsOpen[m.id]);
    propsBtn.closest(".reg-meta-kv").classList.toggle("props-open", open);
    propsBtn.setAttribute("aria-expanded", String(open));
  });
  if (m.downloadable) {
    $("#act-download").addEventListener("click", () => actDownloadCkpt(m));
    // re-attach to an already-running download for this run (survives clicking away + back)
    reattachDownload(m);
  } else {
    wireInstructionPicker(m);   // the rubric line under the instruction field must not wait for the knobs to load
    if (a.vibe) $("#act-vibe").addEventListener("click", () => actVibe(m, curStep()));
    else if (T) $("#act-vibe").addEventListener("click", () => ui.toast("error", `No vibe runner for ${m.family_label || m.family} on this station`));
    if (a.vibe) prefillVibeFromSidecar(m, "knob-");
    if (a.eval) $("#act-eval").addEventListener("click", () => actEval(m, curStep()));     // Teachers too: the eval session (tally), not the ranked eval
    if (a.rl && $("#act-rl")) $("#act-rl").addEventListener("click", () => actRL(m, curStep()));   // Teachers too
    // "sync newer steps from S3" for a cached run whose training produced more checkpoints.
    // Reuses the same download job + progress bar as the S3-only Download action.
    if ($("#act-sync")) {
      $("#act-sync").addEventListener("click", () => actSyncCkpt(m));
      reattachDownload(m);   // resume the bar if a sync for this run is already running
    }
  }
  if (T && !a.eval) $("#act-eval").addEventListener("click", () => ui.toast("error", `No eval runner for ${m.family_label || m.family} on this station`));
  if ($("#act-delete")) $("#act-delete").addEventListener("click", () => actDeleteCkpt(m));
  if ($("#reg-notes-text")) loadCheckpointNotes(m);
  enrichFromRegistry(m, curStep());
  loadResetOverlays(m, curStep());
  loadExampleVibes(m, curStep());
  if ($("#reg-variant")) $("#reg-variant").addEventListener("change", (e) => {
    try { localStorage.setItem("yam_optimist_variant", e.target.value); } catch (err) {}
    renderModelDetail();
  });
  if ($("#reg-step")) {
    // Changing the step changes which registry checkpoint this is, so re-resolve rather than leaving
    // the previous step's dataset and eval on screen.
    $("#reg-step").addEventListener("change", () => {
      enrichFromRegistry(m, curStep()); loadResetOverlays(m, curStep()); loadExampleVibes(m, curStep());
      const l = $("#reg-s3"), uri = stepS3Uri(m, curStep()), url = s3ConsoleUrl(uri);
      if (l && url) { l.href = url; l.title = uri; }
    });
  }
}

// "● Russet  ☁ S3" — the compressed availability line. The full paths live under
// "Artifacts & storage"; a path is where bytes happen to be, not what this checkpoint IS.
function availabilityLine(m) {
  const uri = m.s3_uri || (m.source && m.source.s3_uri) || "";
  if (!uri.startsWith("s3://")) return '<span class="subtle">no S3 copy recorded</span>';
  const parts = uri.replace(/\/+$/, "").split("/");
  const short = "…/" + parts.slice(-3).join("/");
  const mm = /^s3:\/\/([^\/]+)\/(.*)$/.exec(uri);
  const console_ = mm ? `https://s3.console.aws.amazon.com/s3/object/${encodeURIComponent(mm[1])}?prefix=${encodeURIComponent(mm[2])}` : null;
  return `<a class="reg-link mono" href="#" data-copy-s3="${esc(uri)}" title="click to copy ${esc(uri)}">${esc(short)}</a>`
    + (console_ ? ` <a class="reg-link tiny" href="${console_}" target="_blank" rel="noopener" title="open in the S3 console">console ↗</a>` : "")
    + ` ${mirrorDot(m.run, m.latest_step)}`;
}
document.addEventListener("click", (e) => {
  const a = e.target.closest("[data-copy-s3]"); if (!a) return;
  e.preventDefault(); navigator.clipboard && navigator.clipboard.writeText(a.dataset.copyS3).then(() => toast("S3 path copied")).catch(() => {});
});

// Fill Eval / Training data / Train run / lineage from the registry, if it has this checkpoint.
// Reset-distribution overlays for this checkpoint, one image per eval. Two sources, since "eval" has two
// shapes: structured eval RUNS (/eval/runs, scene cam at each confirmed reset) and finished eval SESSIONS
// (/eval/history, first frame of each rollout). A model evaled on N stations yields up to N images; the
// per-station split falls out of the records. Fleet-wide for sessions, so the hub shows every station.
// Best-effort — both fetches are optional and the box stays empty if neither has an overlay.
// "Example vibes": the newest recorded vibe rollouts of this checkpoint (History records with a video), so the
// Models pane shows what the model actually does. Prefers the selected step; falls back to any step of the run
// (the caption then names the step). Best-effort: the box stays empty when there is nothing to show.
async function loadExampleVibes(m, step) {
  const box = $("#mdl-examples");
  if (!box) return;
  box.innerHTML = "";
  const run = m.run;
  if (!run || m.kind !== "checkpoint") return;
  const fetchFor = async (st) => {
    const qs = `run=${encodeURIComponent(run)}${st ? `&step=${encodeURIComponent(st)}` : ""}&with_video=1&limit=3`;
    return ((await jget(`/vibe/history?${qs}`)).items || []).filter((r) => r.poster_camera || (r.cameras || []).length);
  };
  let items = [];
  try {
    items = await fetchFor(step);
    if (!items.length) items = await fetchFor(null);
  } catch { return; }
  if (!items.length || regState.selected !== m) return;
  const cam = (r) => r.poster_camera || (r.cameras || []).find((c) => /scene|ego|head|base/.test(c)) || (r.cameras || [])[0];
  const verdictOf = (r) => r.verdict || (r.score && r.score.verdict) || "";
  const vchip = (v) => v === "success" ? '<b class="v-succ">✓ success</b>' : v === "failure" ? '<b class="v-fail">✗ failure</b>' : '<span class="subtle">unscored</span>';
  const when = (r) => r.started ? new Date(r.started * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
  box.innerHTML = `<div class="panel-title" style="margin-top:0.8rem;">Example vibes <span class="subtle" style="font-weight:400;">— recent rollouts of this checkpoint, hover to play</span></div>
    <div class="mdl-examples-grid">${items.map((r) => `
      <figure class="mdl-example">
        <video muted playsinline loop preload="none" poster="${r.poster ? api(`/vibe/history/${encodeURIComponent(r.session_id)}/poster.jpg`) : ""}"
               src="${api(`/vibe/history/${encodeURIComponent(r.session_id)}/video/${encodeURIComponent(cam(r))}`)}"></video>
        <figcaption>${vchip(verdictOf(r))} · ${esc(r.prompt || "")}${r.step != null && String(r.step) !== String(step) ? ` · <span class="chip sm">step ${esc(r.step)}</span>` : ""}
          <span class="subtle">· ${esc(when(r))}${r.station && r.station.id ? ` · ${esc(r.station.id)}` : ""}</span>
          <a href="#history/${encodeURIComponent(r.session_id)}" class="mdl-example-open" data-id="${esc(r.session_id)}">open in History ▸</a></figcaption>
      </figure>`).join("")}</div>`;
  box.querySelectorAll("video").forEach((v) => {
    v.addEventListener("mouseenter", () => { v.play().catch(() => {}); });
    v.addEventListener("mouseleave", () => { v.pause(); });
    v.addEventListener("click", () => { if (v.paused) v.play().catch(() => {}); else v.pause(); });
  });
  box.querySelectorAll(".mdl-example-open").forEach((a) => a.addEventListener("click", (e) => {
    e.preventDefault(); showView("history"); if (window.YamHistory) window.YamHistory.open(a.dataset.id);
  }));
}

async function loadResetOverlays(m, step) {
  const box = $("#mdl-reset-overlay");
  if (!box) return;
  box.innerHTML = "";
  const run = m.run || m.id;
  if (!run) return;
  const items = [];
  // structured eval RUNS (local to the connected station)
  try {
    const runs = (await jget("/eval/runs")).runs || [];
    const prefix = step ? `${run}@${step}` : `${run}@`;
    runs.filter((r) => r.has_reset_overlay
        && (r.checkpoints || []).some((c) => step ? c === prefix : String(c).startsWith(prefix)))
      .forEach((r) => items.push({
        src: api(`/eval/runs/${r.run_id}/reset_overlay.jpg`),
        cap: `${(r.created || r.run_id).replace("T", " ").slice(0, 16)} · ${r.n_trials} trials`,
      }));
  } catch { /* no local eval runs (e.g. the hub) — fall through to sessions */ }
  // finished eval SESSIONS (fleet-wide: every station the checkpoint was evaled on)
  try {
    const sess = (await jget("/eval/history?limit=500&offset=0")).items || [];
    sess.filter((s) => {
        if (!s.has_reset_overlay) return false;
        const srun = (s.model || "").split("@")[0].trim();
        if (srun !== run) return false;
        return step == null || step === "" || (s.model || "").trim() === `${run} @ ${step}`;
      })
      .forEach((s) => items.push({
        src: api(`/eval/history/${encodeURIComponent(s.eval_id)}/poster.jpg`),
        cap: `${((s.station || {}).label || (s.station || {}).id || "")} · ${s.k || 0}/${s.n || 0}`.replace(/^ · /, ""),
      }));
  } catch { /* best-effort */ }
  if (!items.length) return;
  box.innerHTML = `
    <div class="panel-title" style="margin-top:1rem;">Reset distribution
      <span class="subtle" style="font-weight:400;">— each eval's initial frames, alpha-blended</span></div>
    <div class="mdl-reset-grid">
      ${items.slice(0, 8).map((it) => `
        <figure class="mdl-reset-fig">
          <img src="${it.src}" alt="reset distribution" loading="lazy" onerror="this.closest('.mdl-reset-fig').remove()">
          <figcaption class="subtle tiny mono">${esc(it.cap)}</figcaption>
        </figure>`).join("")}
    </div>`;
}

async function enrichFromRegistry(m, step) {
  const set = (id, html) => { const el = $(`#${id}`); if (el) el.innerHTML = html; };
  const run = m.run || m.id;
  if (!window.YamRegistry || m.kind !== "checkpoint" || !run) return;
  const link = (id, label, extra) =>
    `<a class="reg-link" data-reg-open="${id}">${label}</a>${extra ? ` <span class="subtle">· ${extra}</span>` : ""}`;

  if (state.registryHidden) {
    // This deployment hides the registry routes (prod); only /registry/{id}/lineage stays open. The card
    // from /api/registry already carries the provenance, so build the rows from it and skip the lookups.
    const ds = m.trained_datasets || [];
    set("mdl-dataset", ds.length ? trainedDatasetChips(ds) : `<span class="subtle">not recorded in the registry</span>`);
    const wb = m.wandb && typeof m.wandb === "object" ? m.wandb.url : (typeof m.wandb === "string" && m.wandb.startsWith("http") ? m.wandb : null);
    set("mdl-run", wb ? `<a href="${wb.replace(/"/g, "&quot;")}" target="_blank" rel="noopener">W&amp;B run</a>${m.created_by ? ` <span class="subtle">· ${String(m.created_by).replace(/</g, "&lt;")}</span>` : ""}`
                      : `<span class="subtle">${m.created_by ? String(m.created_by).replace(/</g, "&lt;") : "—"}</span>`);
    const h = m.history || {};
    if (h.best_success != null) set("mdl-eval", `<b>${Math.round(h.best_success * 100)}%</b> <span class="subtle tiny">best of ${h.eval_runs || 0} run(s) on this station</span>`);
    const sel = (m.steps || []).find((s) => String(s.step) === String(step));
    const cid = (sel && sel.checkpoint_id) || m.checkpoint_id;
    const box = $("#mdl-lineage-box");
    if (cid && box && await window.YamRegistry.lineageStripInto($("#mdl-strip"), cid)) box.classList.remove("hidden");
    return;
  }
  const res = await window.YamRegistry.resolveCheckpoint(run, step || null);
  if (!res || !res.checkpoint_id) {
    // §13 / feedback: distinguish the states. A run the registry has never heard of is LEGACY / UNREGISTERED (needs
    // registering — the model-contract path), not merely "missing data".
    const reason = (res && res.reason) || "the registry has no entry for this run";
    const legacy = /no train run named/i.test(reason);
    const label = legacy ? "Unregistered (no train run)" : "⚠ Missing training provenance";
    const tone = legacy ? "subtle" : "tone-warn";
    ["mdl-eval", "mdl-dataset", "mdl-run"].forEach((id) =>
      set(id, `<span class="${tone}" title="${String(reason).replace(/"/g, "&quot;")}">${label}</span>`));
    return;
  }
  const d = await window.YamRegistry.checkpointDetail(res.checkpoint_id);
  if (!d) return;
  const byLabel = {};
  (d.headline || []).forEach((f) => { byLabel[f.label] = f; });

  // Alias badges (PRODUCTION / CANDIDATE / …) beside the run name — the operational identity.
  const aliasBadges = (d.badges || []).filter((b) => b.label && b.label !== d.id
    && !/^(mock|flow_bc|pi05|foundry|molmoact)$/i.test(b.label));   // drop the serving-adapter chip
  set("mdl-aliases", aliasBadges.map((b) =>
    `<span class="chip sm alias-${String(b.label).toLowerCase()}">${b.label}</span>`).join(" "));

  const ev = byLabel["Canonical Eval"] || byLabel["Eval"];
  if (ev) {
    set("mdl-eval", `<b class="tone-${ev.tone || "neutral"}">${ev.value || "—"}</b>` +
      (ev.hint ? ` <span class="subtle tiny">${String(ev.hint).replace(/</g, "&lt;")}</span>` : ""));
  }
  const ds = byLabel["Training Data"] || byLabel["Training data"];
  const lineageDs = (m && m.trained_datasets) || [];
  if (lineageDs.length) set("mdl-dataset", trainedDatasetChips(lineageDs));
  else if (ds && ds.ref) set("mdl-dataset", link(ds.ref.id, ds.ref.label, ds.ref.value));
  const tr = byLabel["Training Run"] || byLabel["Train run"];
  if (tr && tr.ref) set("mdl-run", link(tr.ref.id, tr.ref.label, tr.ref.value));

  // recent eval runs, newest first — so the answer to "how did it do" is on this page
  const evals = (d.related || []).find((g) => g.title === "Eval runs");
  if (evals && evals.items.length) {
    $("#mdl-evals").innerHTML = `
      <div class="panel-title" style="margin-top:1rem;">Evaluation
        <span class="subtle" style="font-weight:400;">— ${evals.total} run(s)</span></div>
      ${evals.items.slice(0, 5).map((i) => `
        <a class="mdl-eval-row" data-reg-open="${i.id}">
          <span class="mdl-eval-suite">${i.label}</span>
          <span class="subtle tiny">${i.sublabel || ""}</span>
          <span class="mono mdl-eval-val">${i.value || ""}</span></a>`).join("")}`;
  }

  const box = $("#mdl-lineage-box");
  if (box && await window.YamRegistry.lineageStripInto($("#mdl-strip"), res.checkpoint_id)) {
    box.classList.remove("hidden");
  }
  // Every registry id on this page opens the Data section at that object.
  $("#reg-detail").querySelectorAll("[data-reg-open]").forEach((el) =>
    el.addEventListener("click", () => window.YamRegistry.open(el.dataset.regOpen)));
}

// Per-checkpoint operator notes (observations after watching rollouts). Loaded on select, saved
// on demand; persisted server-side keyed by run name.
async function loadCheckpointNotes(m) {
  const ta = $("#reg-notes-text"), upd = $("#reg-notes-updated"), btn = $("#act-save-notes");
  if (!ta) return;
  try {
    const d = await jget(`/checkpoints/notes?run=${encodeURIComponent(m.run || m.id)}`);
    ta.value = d.text || "";
    if (upd) upd.textContent = d.updated ? `saved ${new Date(d.updated).toLocaleString()}` : "";
  } catch { /* no notes yet — leave empty */ }
  if (btn) btn.onclick = async () => {
    btn.disabled = true; const prev = btn.textContent; btn.textContent = "Saving…";
    try {
      const r = await jpostbody("/checkpoints/notes", { run: m.run || m.id, text: ta.value });
      if (upd) upd.textContent = r.updated ? `saved ${new Date(r.updated).toLocaleString()}` : "cleared";
      btn.textContent = "Saved ✓";
    } catch (e) { btn.textContent = "Save failed"; ui.toast("error", "Save notes failed: " + e.message); }
    setTimeout(() => { btn.textContent = prev; btn.disabled = false; }, 1200);
  };
}

// Delete a checkpoint's weights (local and/or S3). Hard to reverse → require an explicit scope
// selection + a typed/confirm gate.
async function actDeleteCkpt(m) {
  const local = $("#del-local").checked, s3 = $("#del-s3").checked;
  const registry = !!($("#del-registry") && $("#del-registry").checked);
  const stepSel = $("#del-step"); const step = stepSel && stepSel.value ? Number(stepSel.value) : null;
  const st = $("#del-status");
  if (!local && !s3 && !registry) { st.textContent = "Pick local, S3 and/or registry."; st.className = "confirm-status"; return; }
  const scope = [local ? "LOCAL" : null, s3 ? "S3" : null, registry ? "REGISTRY" : null].filter(Boolean).join(" + ");
  const what = step != null ? `step ${step} of "${m.run}"` : `"${m.run}"`;
  if (!await ui.confirm({body: `Delete ${what} from ${scope}?\n\nThis permanently removes the checkpoint weights${registry ? " and its registry rows" : ""} and cannot be undone.`, danger: true})) return;
  const btn = $("#act-delete");
  btn.disabled = true; btn.textContent = "Deleting…"; st.textContent = "";
  try {
    const res = await jpostbody("/checkpoints/delete", { run: m.run, model_family: m.family, local, s3, step, registry });
    const bits = [];
    if (res.local_deleted) bits.push("local removed");
    if (res.s3_deleted) bits.push(`${res.s3_deleted} S3 objects removed`);
    if (res.registry) bits.push(res.registry.map((r) => `${r.step}: ${r.action}`).join(", ") + " in registry");
    st.textContent = `Deleted (${bits.join(", ") || "nothing to remove"}).`
      + (res.eval_runs_referencing ? ` ⚠ ${res.eval_runs_referencing} eval run(s) referenced it.` : "");
    st.className = "confirm-status ok";
    regState.selected = null;
    await loadRegistry();
    renderModelDetail();          // back to the empty "select a model" pane
  } catch (e) {
    btn.disabled = false; btn.textContent = "🗑 Delete checkpoint";
    st.textContent = "Delete failed: " + e.message; st.className = "confirm-status";
  }
}

// Start a background S3 download for an S3-only checkpoint, then poll live progress. The transfer
// runs server-side (keeps going if you switch tabs); polling shows a % bar and re-attaches on return.
const dlPollTimers = {};   // run → interval id (so we don't double-poll)
async function actDownloadCkpt(m) {
  const btn = $("#act-download");
  btn.disabled = true; btn.textContent = "Starting…";
  try {
    await jpostbody("/checkpoints/download", { run: m.run, model_family: m.family });
    _pollDownload(m);
  } catch (e) {
    btn.disabled = false; btn.textContent = teachersMode() ? "Vibe" : "⤓ Download from S3";
    ui.toast("error", "Could not start download: " + e.message);
  }
}

// Sync newer S3 steps into a cached run. Same download job as actDownloadCkpt (download_s3_run skips
// size-matched files, so only the missing steps transfer); the progress bar + poll are shared.
async function actSyncCkpt(m) {
  const btn = $("#act-sync");
  btn.disabled = true; btn.textContent = "Starting…";
  try {
    await jpostbody("/checkpoints/download", { run: m.run, model_family: m.family });
    _pollDownload(m);
  } catch (e) {
    btn.disabled = false; btn.textContent = "⤓ Sync from S3";
    ui.toast("error", "Could not start sync: " + e.message);
  }
}

// If a download/sync for this run is already running (started earlier, then navigated away), resume the bar.
async function reattachDownload(m) {
  try {
    const s = await jget("/checkpoints/download/status?run=" + encodeURIComponent(m.run));
    if (s.status === "running") { const b = $("#act-download") || $("#act-sync"); if (b) { b.disabled = true; b.textContent = "Downloading…"; } _pollDownload(m); }
  } catch { /* no job / status unavailable — leave the button idle */ }
}

function _pollDownload(m) {
  window.YamDownloads.trackDownload({run: m.run});   // the corner card follows it on every tab
  if (dlPollTimers[m.run]) return;   // already polling this run
  const prog = $("#dl-prog"), fill = $("#dl-prog-fill"), lbl = $("#dl-prog-lbl"), btn = $("#act-download") || $("#act-sync");
  if (prog) prog.classList.remove("hidden");
  const tick = async () => {
    // stop if the user navigated away from THIS model's detail pane
    if (!$("#dl-prog") || !regState.selected || regState.selected.id !== m.id) {
      clearInterval(dlPollTimers[m.run]); delete dlPollTimers[m.run]; return;
    }
    let s; try { s = await jget("/checkpoints/download/status?run=" + encodeURIComponent(m.run)); } catch { return; }
    if (s.status === "running") {
      if (fill) fill.style.width = (s.pct || 0) + "%";
      if (lbl) lbl.textContent = `${s.pct}% · ${s.mb_done}/${s.mb_total} MB`;
      // compact sync button stays short (progress shows in the bar); full download button shows %.
      if (btn) btn.textContent = btn.id === "act-sync" ? `↓ ${s.pct}%` : `Downloading… ${s.pct}%`;
    } else if (s.status === "done") {
      clearInterval(dlPollTimers[m.run]); delete dlPollTimers[m.run];
      if (fill) fill.style.width = "100%";
      if (lbl) { lbl.textContent = `✓ done · ${s.mb_total} MB`; lbl.classList.add("ok"); }
      await loadRegistry(); selectModel(m.run);   // now cached + actionable
    } else if (s.status === "error") {
      clearInterval(dlPollTimers[m.run]); delete dlPollTimers[m.run];
      if (btn) { btn.disabled = false; btn.textContent = btn.id === "act-sync" ? "⤓ Sync" : teachersMode() ? "Vibe" : "⤓ Download from S3"; }
      if (lbl) { lbl.textContent = "✗ " + (s.detail || "download failed"); }
    }
  };
  dlPollTimers[m.run] = setInterval(tick, 1000);
  tick();
}

// Which policy family does a model card map to, for inference-knob gating (flow_bc / pi05 /
// molmoact / cosmos3 / vla_foundry). molmoact2 discovered checkpoints serve via the molmoact runner.
function vibeFamily(m) {
  if (m.family === "molmoact2" || m.family === "molmoact") return "molmoact";
  if (m.family === "cosmos3") return "cosmos3";
  if (m.family === "pi05") return "pi05";
  if (m.family === "vla_foundry") return "vla_foundry";
  if (m.family === "flexipi") return "flexipi";
  if (m.family === "flow_bc") return "flow_bc";
  return m.family || "";
}

// Collapsible "Advanced parameters" panel — the inference-time dials (see INFERENCE_TUNING.md). Family-aware: common
// dials for all, plus flow-BC (ensemble/stochastic), pi05 (action-horizon), molmoact / cosmos3 (num-steps).
function renderVibeKnobs(fam, prefix = "knob-", vals = {}, open = false) {
  // Match the app's native field style (label on top, input below, short hint) — laid out in a grid
  // that's multi-column in the wide detail pane and collapses to one column in the narrow sidebar.
  const v = (k) => (vals[k] != null ? ` value="${vals[k]}"` : "");
  const numRow = (key, id, name, hint, attrs, ph) => `
    <div class="knob" title="${hint}">
      <label for="${prefix}${id}">${name}</label>
      <input type="number" id="${prefix}${id}" ${attrs} placeholder="${ph}"${v(key)}>
    </div>`;
  const selectRow = (key, id, name, hint, opts, dflt) => `
    <div class="knob" title="${hint}">
      <label for="${prefix}${id}">${name}</label>
      <select id="${prefix}${id}">${opts.map(([v, l]) => `<option value="${v}"${String(vals[key] ?? dflt) === v ? " selected" : ""}>${l}</option>`).join("")}</select>
    </div>`;
  // dflt = checked when the operator has not said otherwise (a preset-on knob; readVibeKnobs sends its state either way)
  const checkRow = (key, id, name, hint, dflt = false) => `
    <div class="knob knob-check" title="${hint}">
      <label for="${prefix}${id}"><input type="checkbox" id="${prefix}${id}"${(vals[key] ?? dflt) ? " checked" : ""}> ${name}</label>
    </div>`;
  const rows = [
    numRow("control_hz", "control-hz", "control-hz", "cmd rate · ↓ smoother, ↑ reactive", 'min="1" max="60" step="1"', (fam === "flexipi" || fam === "cosmos3") ? "30" : "15"),
    numRow("max_joint_delta", "max-joint-delta", "max-joint-delta", fam === "flexipi"
      ? "Per-tick joint-jump e-stop (rad). Blank = 0.3 for RGB-only bundles (station daemon, stop-and-go), the bridge's own 0.8 for pointmap bundles; a dry run lifts it."
      : "per-tick safety cap (rad)", 'min="0.01" max="1" step="0.01"', fam === "cosmos3" ? "0.5" : fam === "flexipi" ? "0.3 · bridge 0.8" : "0.2"),
  ];
  // FlexiPi runs via its own rd-infer bridge; the max-steps dial isn't exposed by that entry, so it is omitted
  // rather than shown as a control that does nothing.
  if (fam !== "flexipi") {
    if (fam === "flow_bc" || fam === "cosmos3") {
      rows.push(numRow("max_joint_step", "max-joint-step", "max-joint-step", "slew cap (rad/tick) · blank = auto", 'min="0.005" max="1" step="0.005"', fam === "cosmos3" ? "0.1" : "auto"));
    }
    rows.push(numRow("max_steps", "max-steps", "max-steps", "rollout length (ticks) · blank = unlimited", 'min="1" max="50000" step="10"', "unlimited"));
  }
  rows.push(numRow("time_limit_s", "time-limit", "time limit (s)", "seconds of robot time from the first plan · blank = none (an eval prefills the task's)", 'min="1" max="3600" step="5"', "none"));
  if (fam === "flow_bc") {
    rows.push(numRow("ensemble_coeff", "ensemble-coeff", "ensemble-coeff", "smoothing · 0 = smoothest, − = snappier", 'min="-5" max="0" step="0.05"', "-0.1"));
    rows.push(checkRow("stochastic", "stochastic", "stochastic", "sample vs. deterministic mean"));
    rows.push(numRow("exec_horizon", "exec-horizon", "exec-horizon", "execute N open-loop then re-plan", 'min="1" max="64" step="1"', ""));
  } else if (fam === "vla_foundry") {
    rows.push(numRow("exec_horizon", "exec-horizon", "exec-horizon", "ticks executed per chunk", 'min="1" max="64" step="1"', "10"));
    rows.push(selectRow("plan_mode", "plan-mode", "plan mode", "dense = re-plan asap; horizon = per exec-horizon", [["dense", "dense"], ["horizon", "horizon"]], "dense"));
    rows.push(numRow("ensemble_tau", "ensemble-tau", "ensemble tau", "replan weight · ↑ favours newer plans", 'min="-2" max="2" step="0.01"', "0.1"));
    rows.push(numRow("ensemble_max", "ensemble-max", "ensemble max", "plans averaged per tick", 'min="1" max="12" step="1"', "6"));
    rows.push(numRow("start_ramp", "start-ramp", "start ramp (s)", "blend from measured pose into first plan", 'min="0" max="5" step="0.1"', "0.5"));
    rows.push(numRow("leash", "leash", "leash (rad)", "bound |cmd − measured| per joint (0 = off)", 'min="0" max="1" step="0.05"', "0"));
    rows.push(numRow("lowpass", "lowpass", "lowpass", "output low-pass fraction/tick (0 = off)", 'min="0" max="1" step="0.05"', "0.15"));
    rows.push(numRow("motor_hz", "motor-hz", "motor-hz", "sub-interp micro-setpoints · >control-hz = smoother (blank = off)", 'min="30" max="400" step="10"', "off"));
    rows.push(numRow("num_steps", "num-steps", "num-steps", "diffusion sampling steps", 'min="1" max="50" step="1"', "10"));
  } else if (fam === "pi05") {
    rows.push(numRow("action_horizon", "action-horizon", "action-horizon", "ticks per plan · ↓ reactive, ↑ smooth", 'min="1" max="100" step="1"', "10"));
    rows.push(selectRow("plan_mode", "plan-mode", "plan mode", "dense = re-plan asap; horizon = per action-horizon", [["dense", "dense"], ["horizon", "horizon"]], "dense"));
    rows.push(numRow("ensemble_tau", "ensemble-tau", "ensemble tau", "replan weight · ↑ favours newer plans", 'min="-2" max="2" step="0.01"', "0.1"));
    rows.push(numRow("ensemble_max", "ensemble-max", "ensemble max", "plans averaged per tick", 'min="1" max="12" step="1"', "6"));
    rows.push(numRow("start_ramp", "start-ramp", "start ramp (s)", "blend from measured pose into first plan", 'min="0" max="5" step="0.1"', "0.5"));
    rows.push(numRow("leash", "leash", "leash (rad)", "bound |cmd − measured| per joint (0 = off)", 'min="0" max="1" step="0.05"', "0"));
    rows.push(numRow("lowpass", "lowpass", "lowpass", "output low-pass fraction/tick (0 = off)", 'min="0" max="1" step="0.05"', "0"));
    rows.push(numRow("motor_hz", "motor-hz", "motor-hz", "sub-interp micro-setpoints · >control-hz = smoother (blank = off)", 'min="30" max="400" step="10"', "off"));
    rows.push(checkRow("rtc", "rtc", "real-time chunking", "smooth chunk boundaries (restarts server)"));
    rows.push(numRow("rtc_sigma", "rtc-sigma", "rtc σ", "conditioned-prior std · lower = stronger guidance", 'min="0.05" max="1" step="0.05"', "0.2"));
    rows.push(numRow("rtc_max_guidance", "rtc-max-guidance", "rtc max-guidance", "guidance clip β (blank = num_steps)", 'min="0" max="50" step="1"', "10"));
  } else if (fam === "molmoact") {
    rows.push(numRow("num_steps", "num-steps", "num-steps", "flow steps · ↑ quality, ↓ speed", 'min="1" max="50" step="1"', "10"));
  } else if (fam === "cosmos3") {
    // placeholders = the family's smooth config; blank sends that value
    rows.push(numRow("num_steps", "num-steps", "num-steps", "denoising steps · ↑ quality, ↓ speed", 'min="1" max="50" step="1"', "2"));
    rows.push(`
    <div class="knob" title="fit frames within HxW before sending (keeps aspect)">
      <label for="${prefix}send-hw">send HxW</label>
      <input type="text" id="${prefix}send-hw" placeholder="180x320" pattern="\\d+x\\d+"${v("send_hw")}>
    </div>`);
    rows.push(numRow("exec_horizon", "exec-horizon", "exec-horizon", "ticks executed per chunk", 'min="1" max="64" step="1"', "16"));
    rows.push(selectRow("plan_mode", "plan-mode", "plan mode", "dense = re-plan asap; horizon = per exec-horizon", [["dense", "dense"], ["horizon", "horizon"]], "horizon"));
    rows.push(numRow("ensemble_tau", "ensemble-tau", "ensemble tau", "replan weight · ↑ favours newer plans", 'min="-2" max="2" step="0.01"', "0.1"));
    rows.push(numRow("ensemble_max", "ensemble-max", "ensemble max", "plans averaged per tick", 'min="1" max="12" step="1"', "6"));
    rows.push(numRow("start_ramp", "start-ramp", "start ramp (s)", "blend from measured pose into first plan", 'min="0" max="5" step="0.1"', "0.5"));
    rows.push(numRow("leash", "leash", "leash (rad)", "bound |cmd − measured| per joint (0 = off)", 'min="0" max="1" step="0.05"', "0.2"));
    rows.push(numRow("lowpass", "lowpass", "lowpass", "output low-pass fraction/tick (0 = off)", 'min="0" max="1" step="0.05"', "0.4"));
    rows.push(numRow("motor_hz", "motor-hz", "motor-hz", "sub-interp micro-setpoints · >control-hz = smoother", 'min="30" max="400" step="10"', "150"));
  } else if (fam === "flexipi") {
    // docs/FLEXIPI.md: three inference modes, preset to Ge Yan's full-joint recipe. A History body from
    // before the mode knob carries joint_video / joint_dino instead: both off reads back as action-only, and one of the
    // two off (a video-only or DINO-only run, which no mode matches) is offered as recorded. Blank / preset = his
    // values; the server restarts when a regime knob changes.
    const jv = vals.joint_video, jd = vals.joint_dino;
    const modeOpts = [["full_joint", "full joint"], ["kv1", "KV-1 (one video pass)"], ["action_only", "action-only"]];
    let modeDflt = "full_joint";
    if (vals.flex_mode == null && jv === false && jd === false) modeDflt = "action_only";
    else if (vals.flex_mode == null && (jv === false || jd === false)) {
      modeDflt = jv === false ? "legacy:dino" : "legacy:video";
      modeOpts.push([modeDflt, `as recorded: joint ${jv === false ? "DINO" : "video"} only`]);
    }
    rows.push(selectRow("flex_mode", "flex-mode", "mode", "What the model denoises with each action chunk. Full joint: the future video and DINO streams at every denoise step (Ge: works best; the only mode that can record predictions). KV-1: the same streams read once and cached, only the action denoised (needs a flex-pi_release checkout with KV-1). Action-only: no streams. Changing it restarts the server, which compiles the new mode at boot. RGB-only bundles run stop-and-go: the arm pauses while each chunk is computed.", modeOpts, modeDflt));
    rows.push(selectRow("torch_compile", "torch-compile", "execution", "Compiled: the denoise loop under torch.compile, the fastest chunks (A100, 4 steps: full joint 274 ms, KV-1 121 ms, action-only 90 ms). A mode's FIRST boot on a station compiles for several minutes (cached on disk after that). Eager: boots in about 2 min, chunks 1.5-3x slower. Changing it restarts the server.", [["", "station default (compiled)"], ["true", "compiled · fastest; a mode's first boot takes minutes"], ["false", "eager · boots in ~2 min, slower chunks"]], ""));
    rows.push(selectRow("present_pointmap", "present-pointmap", "present pointmap", "Condition the model on the input pointmap/depth stream; bundle default = off for *_nopm (rgb-only) bundles, on otherwise.", [["", "bundle default"], ["true", "on"], ["false", "off"]], ""));
    rows.push(numRow("num_inference_steps", "num-inference-steps", "denoise steps", "Flow-matching denoise steps per chunk; more = slower, the bundle ships 4 (abc4pq: 10).", 'min="1" max="50" step="1"', "4"));
    rows.push(numRow("action_horizon", "action-horizon", "action-horizon", "Actions predicted per chunk (server and bridge); 32 at 30 Hz is about one second of motion.", 'min="1" max="100" step="1"', "32"));
    rows.push(numRow("max_joint_step", "max-joint-step", "max-joint-step", "Per-tick slew cap (rad) on the RGB-only (station daemon) path; blank = 0.2, just above the largest 30 Hz step in a sample of the RAIDEN demos.", 'min="0.005" max="1" step="0.005"', "0.2"));
    rows.push(checkRow("use_rtc", "use-rtc", "real-time chunking", "Depth bridge (pointmap bundles) only: predict the next chunk while the current one plays and blend them over merge-steps. RGB-only bundles run stop-and-go on the station daemon and ignore it.", true));
    rows.push(numRow("merge_steps", "merge-steps", "merge-steps", "Depth bridge only (RTC): how many actions the old and new chunk are cross-faded over at a chunk boundary.", 'min="1" max="32" step="1"', "4"));
    rows.push(numRow("replan_steps", "replan-steps", "replan-steps", "Depth bridge only (RTC): how many actions of a chunk execute before the next chunk is requested.", 'min="1" max="64" step="1"', "8"));
    rows.push(selectRow("eef_base", "eef-base", "eef base", "Depth bridge only: anchor the relative actions on the commanded or the measured joints. RAIDEN-trained bundles were trained against the measured state, and commanded adds the command's lead again (the two have not been compared on the arm).", [["commanded", "commanded"], ["measured", "measured"]], "commanded"));
    rows.push(numRow("record_predictions_fps", "record-predictions-fps", "record predictions (fps)", "Save the imagined video the model generates at this frame rate; full-joint mode only. The server decodes it inside every request, about 0.33 s more per chunk on taro at 8 fps. Blank or 0 = off (the default).", 'min="0" max="60" step="1"' + (modeDflt === "full_joint" ? "" : " disabled"), "0 = off"));
  } else if (fam === "simbench") {
    // Astra bench (ASPIRE ...): the station's depth backend the harness localizes from (rd serve --stereo-method);
    // changing it restarts the bench station server before the next episode
    const dv = `${prefix}depth-variant`;
    // tri_stereo_filtered (default): TRI Stereo's filtered disp_sparse, only the pixels the network trusts (raiden >= 2.0)
    rows.push(selectRow("depth", "depth", "depth", "the depth the harness localizes from: TRI Stereo filtered (default: only the pixels the network trusts), TRI Stereo dense, the ZED SDK's neural depth, Fast Foundation Stereo, or none",
      [["tri_stereo_filtered", "TRI Stereo, filtered"], ["tri_stereo", "TRI Stereo, dense"], ["zed", "ZED neural"], ["ffs", "Fast Foundation Stereo"], ["none", "no depth"]], "tri_stereo_filtered")
      .replace("<select ", `<select onchange="document.getElementById('${dv}').closest('.knob').style.display = this.value.startsWith('tri_stereo') ? '' : 'none'" `));
    rows.push(selectRow("depth_variant", "depth-variant", "TRI Stereo model", "c64 = higher quality (default), c32 = faster", [["c64", "c64"], ["c32", "c32 (fast)"]], "c64")
      .replace('<div class="knob"', `<div class="knob"${(vals.depth || "tri_stereo_filtered").startsWith("tri_stereo") ? "" : ' style="display:none"'}`));
  } else if (fam === "ltx") {
    // stop-and-go through Max's adapter: the arm holds during each ~5 s plan, then plays the whole chunk open
    // loop (the chunk length comes from the adapter; there is no exec-horizon dial on purpose)
    rows.push(numRow("motor_hz", "motor-hz", "motor-hz", "sub-interp micro-setpoints · >control-hz = smoother (blank = off)", 'min="30" max="400" step="10"', "off"));
  }
  const presets = (fam === "vla_foundry" || fam === "pi05") ? `
      <div class="knob-presets">
        <span class="subtle tiny">presets</span>
        ${fam === "vla_foundry" ? `<button type="button" class="conn-btn ghost tiny" data-preset="chen_filtered" title="Chen parity plus a light output low-pass (0.15): the foundry default — on the live scene the unfiltered ensemble stepped 0.108 rad p99 per tick">Chen parity (filtered)</button>` : ""}
        <button type="button" class="conn-btn ghost tiny" data-preset="chen" title="dense re-planning, 6-plan ensemble tau 0.1, lowpass 0, 0.5 s start ramp, 10 sampling steps${fam === "pi05" ? " (the default)" : ""}">Chen parity</button>
        <button type="button" class="conn-btn ghost tiny" data-preset="legacy" title="one plan per 10 ticks, lowpass 0.3, ACT-style ensemble (older plans weigh more); kept for A/B">horizon (A/B)</button>
      </div>` : "";
  return `
    <details class="reg-knobs"${open ? " open" : ""}>
      <summary><span>Advanced</span></summary>
      ${presets}
      <div class="knob-grid">${rows.join("")}</div>
    </details>`;
}

// Prefill the vibe knobs from the checkpoint's sidecar: the trained control rate (control_hz) and, for flow-BC/DICE,
// the chunk length (act_steps) as the open-loop exec horizon — the semantics the sim evals were measured with.
async function prefillVibeFromSidecar(m, prefix = "knob-") {
  const fam = vibeFamily(m);
  const set = (id, v) => { const e = $("#" + prefix + id); if (e && e.value.trim() === "" && v != null) e.value = v; };
  let meta = {};
  try {
    if (m.run) {
      const r = await fetch(api(`/checkpoints/metadata?run=${encodeURIComponent(m.run)}`));
      if (r.ok) meta = await r.json();
    }
  } catch (e) { /* sidecar optional */ }
  if (meta.control_hz) set("control-hz", meta.control_hz);
  if (fam === "flow_bc" && meta.act_steps) set("exec-horizon", meta.act_steps);
  if (fam === "pi05" && meta.act_steps) set("action-horizon", meta.act_steps);
  // a checkpoint's own tuned runner knobs (sidecar / registry `client`): fill blanks, the operator can still edit
  for (const [k, val] of Object.entries(meta.client || m.client || {})) {
    if (k === "plan_mode") { const sel = $("#" + prefix + "plan-mode"); if (sel && val) sel.value = val; continue; }
    if (k === "motor_hz" && !val) continue;   // 0 = off = blank in the form
    set(k.replace(/_/g, "-"), val);
  }
  // Family defaults where the sidecar is silent: foundry runs were trained and served at 30 Hz.
  if (fam === "vla_foundry") set("control-hz", 30);
  const grid = $("#" + prefix + "control-hz");
  wireInstructionPicker();
  const panel = grid ? grid.closest(".reg-knobs") : null;
  if (panel) panel.querySelectorAll("[data-preset]").forEach((b) => b.addEventListener("click", () => {
    const set = (id, v) => { const e = $("#" + prefix + id); if (e) e.value = v; };
    const chen = b.dataset.preset === "chen" || b.dataset.preset === "chen_filtered";
    const sel = $("#" + prefix + "plan-mode"); if (sel) sel.value = chen ? "dense" : "horizon";
    set(fam === "pi05" ? "action-horizon" : "exec-horizon", 10);
    set("ensemble-tau", chen ? 0.1 : -0.05);
    set("ensemble-max", 6);
    set("lowpass", b.dataset.preset === "chen_filtered" ? 0.15 : chen ? 0 : 0.3);
    set("start-ramp", chen ? 0.5 : 0);
    set("leash", 0);
    if (fam === "vla_foundry") set("num-steps", 10);
  }));
}

// Read the knob inputs (namespaced by `prefix`) into a request-body fragment. Only includes fields
// the operator actually set (blank → omitted → runner default). The backend range-checks + fails loud.
function readVibeKnobs(prefix = "knob-") {
  const out = {};
  const num = (id, key) => { const el = $("#" + prefix + id); if (el && el.value.trim() !== "") out[key] = Number(el.value); };
  num("control-hz", "control_hz");
  num("motor-hz", "motor_hz");
  num("max-joint-delta", "max_joint_delta");
  num("max-joint-step", "max_joint_step");
  num("max-steps", "max_steps");
  num("time-limit", "time_limit_s");
  num("ensemble-coeff", "ensemble_coeff");
  num("exec-horizon", "exec_horizon");
  num("action-horizon", "action_horizon");
  num("num-steps", "num_steps");
  num("rtc-sigma", "rtc_sigma");
  num("rtc-max-guidance", "rtc_max_guidance");
  const sto = $("#" + prefix + "stochastic"); if (sto && sto.checked) out.stochastic = true;
  const rtc = $("#" + prefix + "rtc"); if (rtc && rtc.checked) out.rtc = true;
  num("blend-k", "blend_k");
  num("snap-steps", "snap_steps");
  num("lowpass", "lowpass");
  num("ensemble-tau", "ensemble_tau");
  num("ensemble-max", "ensemble_max");
  num("start-ramp", "start_ramp");
  num("leash", "leash");
  const pm = $("#" + prefix + "plan-mode"); if (pm && pm.value) out.plan_mode = pm.value;
  const hw = $("#" + prefix + "send-hw"); if (hw && hw.value.trim() !== "") out.send_hw = hw.value.trim();
  const dp = $("#" + prefix + "depth"); if (dp && dp.value) out.depth = dp.value;
  const dpv = $("#" + prefix + "depth-variant"); if (dpv && dpv.value && dp && dp.value.startsWith("tri_stereo")) out.depth_variant = dpv.value;
  // FlexiPi regime. The mode always has a value; the two joint flags it implies go with it for a station backend from
  // before the mode knob (it ignores flex_mode; a newer one ignores the flags when flex_mode is set), and an as-recorded
  // video-only / DINO-only run sends only its flags. A blank record fps goes as 0, so an older backend (default 8 fps)
  // does not decode either. The preset-on RTC box sends its state either way (an unchecked box must reach the server
  // as false).
  const fm = $("#" + prefix + "flex-mode");
  if (fm && fm.value.startsWith("legacy:")) {
    out.joint_video = fm.value === "legacy:video"; out.joint_dino = fm.value === "legacy:dino";
  } else if (fm && fm.value) {
    out.flex_mode = fm.value; out.joint_video = out.joint_dino = fm.value !== "action_only";
  }
  const rt = $("#" + prefix + "use-rtc"); if (rt) out.use_rtc = rt.checked;
  num("num-inference-steps", "num_inference_steps");
  num("merge-steps", "merge_steps");
  num("replan-steps", "replan_steps");
  num("record-predictions-fps", "record_predictions_fps");
  if (fm && out.record_predictions_fps == null) out.record_predictions_fps = 0;
  const pp = $("#" + prefix + "present-pointmap"); if (pp && pp.value) out.present_pointmap = pp.value === "true";
  const tc = $("#" + prefix + "torch-compile"); if (tc && tc.value) out.torch_compile = tc.value === "true";
  const eb = $("#" + prefix + "eef-base"); if (eb && eb.value) out.eef_base = eb.value;
  return out;
}

// the knob fields a rerun carries over from the last run's body (the rerun panel edits exactly these)
window.TIME_LIMIT_SOURCE = { rubric: "from the task's rubric", default: "the task's default", global: "the global default", operator: "set by the operator" };

// Language instruction for a language-conditioned checkpoint (pi05 / vla_foundry / molmoact / cosmos3 / flexipi).
// Instruction vs task: a checkpoint's training string is often the TASK's name or label ("make
// coffee", "hang mugs", "multi-task"), not a sentence the policy is prompted with. instructionChoices() is the one
// source for the Models picker, Eval Config and the Queue form: [{task, taskLabel, instruction, source, canonical}]
// grouped by task, the registry's canonical sentence first, label-like texts dropped; a task left without a sentence
// keeps one entry with instruction "" so the UI can say so.
const normTask = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const sameTaskAny = (a, b) => window.YamFormal ? window.YamFormal.sameTask(a, b) : normTask(a) === normTask(b);
function taskLabelFor(task) {
  const m = (regState.models || []).find((x) => x.task_label && sameTaskAny(x.task_key, task));
  return m ? m.task_label : String(task || "");
}
// label-like: the text, normalised, is the task's name, slug, label or a rubric alias (sameTask), or says "multi-task"
function isTaskLabel(text, task) {
  const n = normTask(text);
  if (!n || n === "multitask") return true;
  if (sameTaskAny(text, task)) return true;            // the task's name, slug or an alias
  // a display label that IS the registry's canonical sentence is a sentence, not a label (PlaceTeaBagInTeapot:
  // its only training string equals the label and would otherwise be dropped, leaving the picker with "no instruction")
  const canon = ((regState.taskInstructions || []).find((r) => sameTaskAny(r.task, task)) || {}).instruction || "";
  const label = taskLabelFor(task);
  return n === normTask(label) && !(canon && normTask(canon) === normTask(label));
}
function instructionChoices(m, task) {
  const trained = ((m && m.trained_tasks) || []).map((t) => t && t.task).filter((t) => t && t !== "?");
  const own = m ? (m.task_key || m.task_label || "") : "";
  const known = [...trained, own].filter(Boolean);
  // the model's training strings, each attributed to a task: the backend's tag, a trained task the text names, else the model's own task
  const strings = ((m && m.instruction_options) || []).filter((o) => o && o.instruction && o.source === "training")
    .map((o) => ({ instruction: o.instruction.trim(), kind: o.kind || "original", task: o.task || known.find((t) => sameTaskAny(t, o.instruction)) || own }));
  if (m && m.task_instruction && !strings.length) strings.push({ instruction: m.task_instruction.trim(), task: own });
  const labelLike = (text) => known.some((k) => isTaskLabel(text, k));
  const sentences = strings.filter((s) => !labelLike(s.instruction));
  const tasks = [];
  const addTask = (t) => { if (t && !tasks.some((x) => sameTaskAny(x, t))) tasks.push(t); };
  if (task) addTask(task);
  else { if (!(m && m.multitask)) addTask(own); trained.forEach(addTask); sentences.forEach((s) => addTask(s.task)); }
  const out = [], seen = new Set();
  const push = (c) => { const k = normTask(c.instruction); if (seen.has(k)) return; seen.add(k); out.push(c); };
  tasks.forEach((t) => {
    const taskLabel = taskLabelFor(t), before = out.length;
    const canon = ((regState.taskInstructions || []).find((r) => sameTaskAny(r.task, t)) || {}).instruction || "";
    if (canon && !isTaskLabel(canon, t) && !labelLike(canon)) push({ task: t, taskLabel, instruction: canon, source: "registry", canonical: true });
    sentences.filter((s) => sameTaskAny(s.task, t)).forEach((s) => push({ task: t, taskLabel, instruction: s.instruction, source: "training", canonical: false, kind: s.kind }));
    if (out.length === before) out.push({ task: t, taskLabel, instruction: "", source: "none", canonical: false });
  });
  return out;
}
window.instructionChoices = instructionChoices;
// The Models card's run setup: the TASK first, one dropdown with the model's tasks, every other task
// and "Other (name it, Vibe only)"; then the language instruction, a dropdown of that task's sentences (the first
// preselected) and the text field. Picking another sentence or editing the words never changes the task; only the Task
// dropdown does. A single-task model preselects its own task, a multi-task one starts at "Choose a task…". "Other" is
// a Vibe run with an operator-named task (its recording folder): no rubric, no IC, never an Eval.
const OTHER_TASK = "__other__";
function renderInstructionPicker(m) {
  const own = modelOwnTask(m);
  return `
      <div class="reg-task-instr">
        <label for="reg-task-task" class="reg-task-task-label">Task</label>
        <select id="reg-task-task" class="reg-task-task" aria-label="The run's task">${runTaskOptions(m, instructionChoices(m), own)}</select>
        <input id="reg-task-other" class="reg-task-other hidden" type="text" autocomplete="off"
               placeholder="name this task (letters, digits, _ or -)" aria-label="Name of the other task">
        <label for="reg-task-instr">Language instruction</label>
        <select id="reg-task-pick" class="reg-task-pick" aria-label="Instructions of this task">${sentenceOptions(m, own)}</select>
        <input id="reg-task-instr" type="text" value="${esc(defaultSentence(m, own))}"
               placeholder="${own ? "type the instruction" : "choose a task first"}" autocomplete="off" aria-label="Instruction, or type your own">
        <div id="reg-rubric-hint" class="hint"></div>
      </div>`;
}
// The one spelling a task is stored and compared under: a registry slug or rubric alias (place_teabag, hang_mugs) ->
// the rubric's task name (PlaceTeaBagInTeapot, HangMugs), which the IC collections use too. YamFormal holds the
// aliases (loaded with the registry); a task without a rubric stays as given.
function officialTask(t) {
  return window.YamFormal && window.YamFormal.officialTask ? window.YamFormal.officialTask(t) : String(t || "");
}
// A single-task model's own task (official spelling), "" for a multi-task or task-less model.
function modelOwnTask(m) {
  return m && !m.multitask && m.task_key && m.task_key !== "?" ? officialTask(m.task_key) : "";
}
// The Astra models' verbose prompts for a task (instructions/astra.yaml, first = default), as sentence choices.
function astraSentences(task) {
  const list = (regState.astraInstructions || {})[officialTask(task)] || [];
  return list.map((instruction) => ({ instruction, source: "astra", kind: "astra" }));
}
// A task's recorded sentences (language_annotations.yaml originals and variants), whatever the model: an Astra model
// has no training strings of its own, so these are its alternatives (and its fallback without a verbose prompt).
function recordedSentences(task) {
  return (regState.recordedInstructions || []).filter((r) => sameTaskAny(r.task, task))
    .map((r) => ({ instruction: r.instruction, source: "training", kind: r.kind }));
}
// One task's sentences for this model, in order. A trained model: the registry's registered sentence first, then its
// training sentences (instructionChoices). An Astra model (the Models page's Astra row): its verbose prompts first,
// then the task's registered and recorded sentences. [] for "Other" or no task.
function taskSentences(m, task) {
  if (!task || task === OTHER_TASK) return [];
  const own = instructionChoices(m, task).filter((c) => c.instruction);
  if (!isAstraFamily(m && m.family)) return own;
  const out = [], seen = new Set();
  [...astraSentences(task), ...own, ...recordedSentences(task)].forEach((c) => {
    const k = normTask(c.instruction); if (!seen.has(k)) { seen.add(k); out.push(c); }
  });
  return out;
}
// The sentence a task opens with: for the model's own task the one it was trained with (a reset checkpoint keeps its
// own); an Astra model's first verbose prompt; else the task's first sentence; "" when it has none (the operator types it).
function defaultSentence(m, task) {
  const list = taskSentences(m, task);
  if (!list.length) return "";
  const trained = task === modelOwnTask(m) ? list.find((c) => c.source === "training" && (c.kind || "original") === "original") : null;
  return (trained || list[0]).instruction;
}
// What kind of prompt a run gets, recorded with it (prompt_kind): "astra" (a verbose Astra prompt), "recorded" (a
// listed registered / recorded sentence), "edited" (typed over one), "typed" (a task with none listed), "" (no task).
function promptKind(m, task, text) {
  if (!task) return "";
  const hit = taskSentences(m, task).find((c) => c.instruction === (text || "").trim());
  if (hit) return hit.kind === "astra" ? "astra" : "recorded";
  return taskSentences(m, task).length ? "edited" : "typed";
}
function sentenceOptions(m, task, cur) {
  if (!task) return `<option value="" selected>Choose a task first</option>`;
  if (task === OTHER_TASK) return `<option value="" selected>Other task: type the instruction</option>`;
  const list = taskSentences(m, task);
  if (!list.length) return `<option value="" selected>No instruction registered; type one</option>`;
  const pick = cur != null ? cur : defaultSentence(m, task);
  // a verbose Astra prompt reads "✦ Astra · …" (in the list and on the closed field), a recorded variant "(variant) …"
  const label = (c, i) => (c.kind === "astra" ? "✦ Astra · " : c.kind === "variant" || (!c.kind && i && c.source !== "registry") ? "(variant) " : "") + c.instruction;
  const opt = (c, i) => `<option value="${esc(c.instruction)}"${c.instruction === pick ? " selected" : ""}>${esc(label(c, i))}</option>`;
  const astra = list.filter((c) => c.kind === "astra"), rest = list.filter((c) => c.kind !== "astra");
  const body = astra.length
    ? `<optgroup label="For Astra (verbose)">${astra.map(opt).join("")}</optgroup><optgroup label="Recorded (training)">${rest.map((c, i) => opt(c, i)).join("")}</optgroup>`
    : list.map(opt).join("");
  return body + `<option value=""${list.some((c) => c.instruction === pick) ? "" : " selected"}>edited (custom words, same task)</option>`;
}
// The Task dropdown: "Choose a task…" (a multi-task model's start), this model's tasks, every other task the station
// knows (a rubric or a registry entry), and "Other (name it, Vibe only)".
function runTaskOptions(m, choices, cur) {
  const mine = [], others = [];
  const add = (list, t) => {
    if (!t || mine.some((x) => sameTaskAny(x.task, t)) || others.some((x) => sameTaskAny(x.task, t))) return;
    list.push({ task: t, label: t });   // the task's machine ID, the same everywhere (no per-model labels)
  };
  [modelOwnTask(m), ...choices.map((c) => officialTask(c.task))].forEach((t) => add(mine, t));
  const rubricTasks = window.YamFormal && window.YamFormal.rubricTasks ? window.YamFormal.rubricTasks() : [];
  rubricTasks.forEach((r) => add(others, r.task));
  (regState.taskInstructions || []).forEach((r) => add(others, officialTask(r.task)));
  others.sort((a, b) => a.label.localeCompare(b.label));
  const opt = (r) => `<option value="${esc(r.task)}"${r.task === cur ? " selected" : ""}>${esc(r.label)}</option>`;
  return `<option value=""${cur ? "" : " selected"}>Choose a task…</option>` +
    (mine.length ? `<optgroup label="This checkpoint's tasks">${mine.map(opt).join("")}</optgroup>` : "") +
    (others.length ? `<optgroup label="Other tasks">${others.map(opt).join("")}</optgroup>` : "") +
    `<option value="${OTHER_TASK}">Other (name it, Vibe only)</option>`;
}
// A task the station already knows, under any spelling: an "Other" name must not be one (the same task would be
// stored under two names).
function knownTask(name) {
  const known = [...(window.YamFormal && window.YamFormal.rubricTasks ? window.YamFormal.rubricTasks().map((r) => r.task) : []),
                 ...(regState.taskInstructions || []).map((r) => r.task)];
  (regState.models || []).forEach((x) => {
    if (x.task_key && !x.multitask) known.push(x.task_key);
    (x.trained_tasks || []).forEach((t) => { if (t && t.task) known.push(t.task); });
  });
  return known.find((t) => t && t !== "?" && sameTaskAny(t, name)) || null;
}
const OTHER_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
// The run's task as the Models card has it: {task, other, error}. A model without a picker (not language-conditioned)
// runs its own task; task "" = not chosen.
function chosenRun(m) {
  const sel = $("#reg-task-task");
  if (!sel) return { task: modelOwnTask(m), other: false };
  if (sel.value !== OTHER_TASK) return { task: sel.value || "", other: false };
  const name = (($("#reg-task-other") || {}).value || "").trim();
  if (!name) return { task: "", other: true, error: "Name the other task (it names the recording's folder)." };
  if (!OTHER_NAME_RE.test(name)) return { task: "", other: true, error: "A task name is letters, digits, _ or - (no spaces), starting with a letter." };
  const hit = knownTask(name);
  if (hit) return { task: "", other: true, error: `${name} is already the task ${officialTask(hit)}: pick it in the Task list.` };
  return { task: name, other: true };
}
// The run's task onto a launch body: task and rubric_task are the one chosen task; an "Other" task names the recording
// folder only (no rubric, no IC) and is refused for an Eval. False (the field flagged, the reason shown) when it can't run.
function applyRunTask(body, m, run = chosenRun(m), { forEval = false } = {}) {
  const refuse = (sel, text) => {
    const el = $(sel); if (el) { el.classList.add("field-err"); el.focus(); }
    const st = $("#reg-vibe-note"); if (st) { st.textContent = text; st.classList.add("bad"); }
    return false;
  };
  if (run.error) return refuse("#reg-task-other", run.error);
  if (run.other) {
    if (forEval) return refuse("#reg-task-task", "Other tasks are for Vibe only: an Eval needs one of the listed tasks.");
    body.task = run.task; body.rubric_task = null;
    return true;
  }
  if (run.task) { body.task = run.task; body.rubric_task = run.task; return true; }
  if (!isLanguageConditioned(m)) return true;   // no picker (flow_bc): a task-less model runs without an IC
  return refuse("#reg-task-task", "Choose the task this run is for.");
}
// Wire the card's run setup after it is in the DOM. Task -> its sentences (first preselected) and the rubric line;
// a sentence -> the text field; typing -> the sentence list shows "edited". Only the Task dropdown changes the task.
function wireInstructionPicker(m = regState.selected) {
  const taskSel = $("#reg-task-task"), other = $("#reg-task-other"), pick = $("#reg-task-pick"), fld = $("#reg-task-instr");
  const hint = $("#reg-rubric-hint");
  if (!taskSel || !fld || taskSel.dataset.pickerWired) return;   // called from the detail render and again once the knobs load
  taskSel.dataset.pickerWired = "1";
  const showPick = () => {
    const hit = pick && [...pick.options].find((o) => o.value && o.value === fld.value.trim());
    if (pick) pick.value = hit ? hit.value : "";
  };
  taskSel.addEventListener("change", () => {
    const task = taskSel.value;
    taskSel.classList.remove("field-err");
    if (other) { other.classList.toggle("hidden", task !== OTHER_TASK); if (task !== OTHER_TASK) other.classList.remove("field-err"); }
    if (pick) pick.innerHTML = sentenceOptions(m, task);
    fld.value = task === OTHER_TASK ? "" : defaultSentence(m, task);
    fld.placeholder = task ? "type the instruction" : "choose a task first";
    fld.classList.remove("field-err");
    if (task === OTHER_TASK && other) other.focus();
    paintTaskHint();
  });
  if (pick) pick.addEventListener("change", () => {
    if (pick.value) { fld.value = pick.value; fld.classList.remove("field-err"); }
    else fld.focus();                              // "edited": keep the words, type over them
  });
  fld.addEventListener("input", showPick);         // editing the words never changes the task
  if (other) other.addEventListener("input", () => { other.classList.remove("field-err"); paintTaskHint(); });
  // under the field: the task's rubric (View opens it) or that it has none; for Other, its name check and what it means
  let painted = null;
  async function paintTaskHint() {
    if (!hint) return;
    const run = chosenRun(m), key = `${taskSel.value}|${run.task}|${run.error || ""}`;
    if (key === painted) return;
    painted = key;
    if (taskSel.value === OTHER_TASK) {
      hint.innerHTML = run.error ? `<span class="bad-hint">${esc(run.error)}</span>`
        : `Other task <b>${esc(run.task)}</b>: Vibe only, no rubric (the score asks "Task succeeded?"), no IC; recorded under <span class="mono">${esc(run.task)}/</span>`;
      return;
    }
    if (!run.task) { hint.innerHTML = `<span class="bad-hint">Choose the task this run is for.</span>`; return; }
    let rub = null;
    try { rub = await Rubric.get(run.task); } catch (e) { rub = null; }
    if (painted !== key) return;   // the operator changed it meanwhile
    // rubrics are read-only (the repo's yam_eval/rubric_defs/): show it, or say where one is added
    hint.innerHTML = rub
      ? `Rubric: <b>${esc(rub.task)}</b>${rub.time_limit_s ? ` · time limit ${Math.round(rub.time_limit_s)} s` : ""} · <button type="button" class="conn-btn ghost rubric-view" style="padding:0.1rem 0.5rem;">View</button>`
      : `<span class="bad-hint">No rubric for ${esc(run.task)}</span> <span class="subtle" title="${esc(Rubric.REPO_NOTE)}">· rubrics are added in the yam-eval repo</span>`;
    const btn = hint.querySelector(".rubric-view");
    if (btn) btn.onclick = () => Rubric.openViewer(run.task);
  }
  showPick();
  paintTaskHint();
}

// Trained-task tags: one chip per task in the checkpoint's dataset lineage (tooltip = the datasets behind it); a
// multitask checkpoint (several tasks, or a sidecar that joins several instructions) gets a badge.
function vizLinkFor(uri) {
  let m = /^s3:\/\/tri-yam\/sim_datasets\/([^\/]+)\//.exec(uri || "");
  if (m) return `https://yam-data-visualizer.robotics-apps.tri.global/#yam_sim/${encodeURIComponent(m[1])}`;
  m = /^s3:\/\/tri-ml-datasets-uw2\/tri-yam\/processed\/([^\/]+)\//.exec(uri || "");
  if (m) return `https://yam-data-visualizer.robotics-apps.tri.global/#raiden/${encodeURIComponent(m[1])}`;
  return null;
}
function trainedDatasetChips(list, limit = 4) {
  const chip = (d) => {
    const viz = vizLinkFor(d.source_uri);
    return `<span class="chip sm tag-ds"><a class="reg-link" data-reg-open="${esc(d.id)}" title="${esc(d.task ? d.task + " · " : "")}${esc(d.source_uri || "")}">${esc(d.name)}</a>${viz ? ` <a class="reg-link tiny" href="${viz}" target="_blank" rel="noopener" title="open in the visualizer">↗</a>` : ""}</span>`;
  };
  if (list.length <= limit) return list.map(chip).join(" ");
  const id = "dsx" + Math.random().toString(36).slice(2, 7);
  return `<span class="chip sm" style="cursor:pointer" onclick="document.getElementById('${id}').classList.toggle('hidden');this.textContent=this.textContent.startsWith('▸')?'▾ ${list.length} datasets':'▸ ${list.length} datasets'">▸ ${list.length} datasets</span><span id="${id}" class="hidden" style="display:inline"> ${list.map(chip).join(" ")}</span>`;
}
// Two links per card: the training data in the visualizer (first mapped dataset; all of them in the tooltip)
// and the train run on Weights & Biases (hidden when the run has no wandb url).
// Depth: a model card says what the
// checkpoint takes (registry modality.pointmap); a run says what its policy is actually given, as its runner logged it
// (yam_eval/vibe.py parse_depth: the station daemon's "[vibe] depth:" line, the Flex-π depth bridge's use_depth, an
// Astra bench harness's depth knob).
const DEPTH_METHOD = { tri_stereo: "TRI Stereo", tri_stereo_filtered: "TRI Stereo filtered", zed: "ZED depth", ffs: "Fast Foundation Stereo" };
const DEPTH_VIA = { daemon: "station daemon", bridge: "Flex-π depth bridge", harness: "the harness's station server" };
function depthChip(m) {
  const pm = m && m.modality ? m.modality.pointmap : null;
  if (pm === true) return `<span class="chip sm depth-chip on" title="Takes depth: pointmaps from the station's stereo depth">Depth</span>`;
  if (pm === false) return `<span class="chip sm depth-chip off" title="RGB only: this model takes no depth">No depth</span>`;
  return "";
}
// A ranked eval's rollout (Evals ▸ Eval) is blind: nothing on the Vibe tab may tell the operator which model runs
// (ASPIRE showed its own instruction and its reasoning). History keeps every detail for after the report.
const rankedEval = () => !!(vibeState.evalSession && vibeState.evalSession.formal);
// ... so its instruction rows are ALL of the eval's instructions (trained models' sentence, Astra models' prompt), the
// same on every rollout whichever model runs; nothing until the session view is loaded (the next poll redraws)
function rankedInstructionRows() {
  const list = window.YamFormal && window.YamFormal.instructions ? window.YamFormal.instructions(vibeState.evalSession.formal.formalId) : null;
  if (!list || !list.length) return "";
  const two = list.length > 1;
  // "Instruction" (the recorded sentence) and "Detailed instruction" (the Astra prompt)
  return list.map((o) => `<div class="live-row"><span class="live-k">${two && o.astra ? "Detailed instruction" : "Instruction"}</span>`
    + `<span class="live-v live-prompt">${esc(o.text)}</span></div>`).join("");
}
// the live pane's Depth row; hidden in a ranked eval (one method takes depth, so the row would name the model behind its letter)
function depthRow(s) {
  if (rankedEval()) return "";
  const d = s.depth, m = (regState.models || []).find((x) => x.kind === "checkpoint" && x.run === s.run);
  const wants = m && m.modality ? m.modality.pointmap : null;
  const cam = (c) => String(c).replace(/_camera$/, "").replace(/_/g, " ");
  let v;
  if (d && d.on) {
    v = `<span class="chip sm depth-chip on"${d.note ? ` title="${esc(d.note)}"` : ""}>on</span> ${esc([DEPTH_METHOD[d.method] || d.method, d.variant].filter(Boolean).join(" "))}`
      // which TRI Stereo ran: TensorRT (the station's engine) or ONNX; ONNX on the CPU is several times slower per plan
      + (d.backend === "ONNX CPU" ? ` <span class="chip sm depth-chip warn" title="onnxruntime could not use the GPU here: depth runs on the CPU">ONNX on CPU</span>`
         : d.backend ? ` <span class="subtle">· ${esc(d.backend)}</span>` : "")
      + (d.cameras && d.cameras.length ? ` <span class="subtle">· ${esc(d.cameras.map(cam).join(", "))}</span>` : "")
      + ` <span class="subtle">· ${esc(DEPTH_VIA[d.via] || d.via || "")}</span>`;
  } else if (d) {
    v = `<span class="chip sm depth-chip off">off</span>${wants === true ? ` <span class="bad">the model takes depth</span>` : ""}`;
  } else if (wants === true) {
    v = s.active ? `<span class="subtle">the model takes depth; waiting for the runner to report it</span>`
      : `<span class="chip sm depth-chip warn">not reported</span> <span class="subtle">the model takes depth, but the run logged none</span>`;
  } else if (wants === false) {
    v = `<span class="subtle">not used (RGB-only model)</span>`;
  } else return "";
  return `<div class="live-row live-depth"><span class="live-k">Depth</span><span class="live-v">${v}</span></div>`;
}
function cardLinks(m) {
  const ds = (m.trained_datasets || []).map((d) => ({ d, viz: vizLinkFor(d.source_uri) })).filter((x) => x.viz);
  const wb = m.wandb && typeof m.wandb === "object" ? m.wandb.url : (typeof m.wandb === "string" && m.wandb.startsWith("http") ? m.wandb : null);
  const b = [];
  if (ds.length) b.push(`<a class="conn-btn ghost tiny" href="${ds[0].viz}" target="_blank" rel="noopener" title="${esc(ds.map((x) => x.d.name).join(", "))}">▶ Training data${ds.length > 1 ? ` (${ds.length})` : ""}</a>`);
  if (wb) b.push(`<a class="conn-btn ghost tiny" href="${esc(wb)}" target="_blank" rel="noopener" title="${esc(wb)}">W&amp;B run</a>`);
  return b.length ? `<div class="card-links">${b.join(" ")}</div>` : "";
}
function trainedTaskTags(m, compact = false) {
  const tags = m.trained_tasks || [];
  if (!tags.length) return "";
  // One chip per task, unique and sorted; the "multitask · N tasks" count is shown once, in the card header.
  const uniq = [...new Map(tags.map((t) => [String(t.task), t])).values()].sort((a, b) => String(a.task).localeCompare(String(b.task)));
  const chips = uniq.map((t) => `<span class="chip sm tag-task" title="${esc((t.datasets || []).join(", ") || t.task)}">${esc(t.task)}</span>`).join("");
  return `<span class="tag-row${compact ? " compact" : ""}">${chips}</span>`;
}

// Is this model language-conditioned (does the prompt matter)? flow_bc conditions on images+proprio
// only → NOT language-conditioned; pi05/vla_foundry/molmoact/cosmos3 are. Families carry the flag explicitly.
function isLanguageConditioned(m) {
  if (m.family === "flow_bc") return false;
  if (m.kind === "family") return !!m.language_conditioned;
  return m.family === "pi05" || m.family === "vla_foundry" || m.family === "molmoact2" || m.family === "flexipi" || m.family === "cosmos3";  // finetuned VLA checkpoints
}

// Vibe a registry model.
function vibeBodyFor(m, step, prompt, extra = {}) {
  const body = { dry_run: false, prompt, ...extra };
  const so = (m.steps || []).find((s) => String(s.step) === String(step)) || (m.path ? { path: m.path } : null);
  if (m.kind === "checkpoint" && m.family === "pi05") {
    body.model = "pi05_adhoc"; body.config = m.run; body.ckpt = so ? so.path : "";
  } else if (m.kind === "checkpoint" && m.family === "flow_bc") {
    body.model = "flow_bc_adhoc"; body.config = m.run; body.ckpt = so ? so.path : "";
    body.policy = (m.policy_type === "flow") ? "flow" : "joint";
  } else if (m.kind === "checkpoint" && m.family === "molmoact2") {
    body.model = "molmoact_adhoc"; body.ckpt = so ? so.path : "";
  } else if (m.kind === "checkpoint" && m.family === "cosmos3") {
    // cosmos3 serves from its docker image (configured CKPT), so the runner key is the single "cosmos3".
    body.model = "cosmos3"; body.config = m.run; body.ckpt = so ? so.path : "";
  } else if (m.kind === "checkpoint" && m.family === "vla_foundry") {
    body.model = "vla_foundry_adhoc"; body.ckpt = so ? so.path : "";
  } else if (m.kind === "checkpoint" && m.family === "flexipi") {
    body.model = "flexipi_adhoc"; body.ckpt = so ? so.path : "";
  } else if (m.family === "vla_foundry" && m.kind !== "checkpoint") { body.model = "vla_foundry"; }
  else if (m.kind === "family" || m.kind === "legacy") { body.model = m.vibe_key || m.key; }
  else { ui.toast("info", "No policy rollout path for this model."); return null; }
  if (m.kind === "checkpoint" && !body.ckpt) {
    if (state.hosted && !state.stationPrefix) {
      ui.toast("info", `${m.run} @ ${step}: pick a station in the header first.\n\nThis hosted copy has no weights of its own; once a station is picked, the model library and every run resolve on that station.`);
      return null;
    }
    if (regState.localResolution === false) {   // library still from the hub itself: reload from the station
      ui.toast("info", `${m.run} @ ${step}: the model library has not been read from the station yet. Reloading it; try again in a moment.`);
      loadRegistry().catch(() => {});
      return null;
    }
    const ms = mirrorStateFor(m.run, step);
    if (ms && ms.state === "mirroring") {
      // the progress shows in the corner card; run it again once that says it is on the station
      window.YamDownloads.trackMirror({station: state.pickStation, what: `${m.run}@${step}`});
      toast(`${m.run} @ ${step} is still mirroring to ${state.pickStation}. Run it once the card in the corner says it is there.`, 6000);
      return null;
    }
    if (ms && ms.state === "no_s3") {
      // registered from another station's disk: offer that station's copy ("Only on taro. Copy from taro (N GB)?")
      if (String(m.s3_uri || "").startsWith("file://")) { startCheckpointDownload(m.run, m.family, step); return null; }
      ui.toast("info", `${m.run} @ ${step}: this checkpoint has no S3 copy (${ms.reason}); upload it first, then it mirrors to every station.`); return null;
    }
    if (ms && (ms.state === "missing" || ms.state === "failed")) {
      ui.confirm({body: `${m.run} @ ${step} is not on ${state.pickStation} yet${ms.reason ? ` (${ms.reason})` : ""}.\n\nMirror it now?`, ok: "Mirror it now"}).then((ok) => { if (ok) mirrorNow(`${m.run}@${step}`); });
      return null;
    }
    // no local path known here (the hosted page never knows a station's files): send run/step and let the
    // station resolve it or answer ckpt_missing, which offers the download and re-runs this launch after it.
  }
  body.run = m.run; body.step = step; body.checkpoint_file = m.checkpoint_file || "";
  body.checkpoint_id = m.checkpoint_id || "";
  // the recorded rollout's <task> level (policy/<task>/rollout_NNNN), in the official spelling;
  // a Models-page launch replaces it with the task chosen with the instruction (applyRunTask)
  if (modelOwnTask(m)) body.task = modelOwnTask(m);
  return body;
}
async function actVibe(m, step) {
  vibeState.evalSession = null;   // a plain Vibe run is not part of an eval tally
  const langCond = isLanguageConditioned(m);
  const run = chosenRun(m);   // read once: the gate and the launch body get the same task
  if (!applyRunTask({}, m, run)) return;   // the task is chosen first (Models card), before anything moves
  let prompt = "";
  if (langCond) {
    // read the inline task field (pre-filled from ckpt metadata / operator-edited) — no popup.
    const fld = $("#reg-task-instr");
    prompt = (fld ? fld.value : "").trim();
    if (!prompt) {
      // block + highlight the field instead of a default or a popup
      if (fld) { fld.classList.add("field-err"); fld.focus(); }
      const st = $("#reg-vibe-note");
      if (st) { st.textContent = "Enter a task instruction first: this model is language-conditioned."; st.classList.add("bad"); }
      return;
    }
    if (fld) fld.classList.remove("field-err");
  }
  if (state.connected && !await ui.confirm({body: "UI holds the cameras; vibe will take them over. Continue?"})) return;
  resetVibeView();   // a fresh Vibe page for the new run: no previous run's cameras, score or popup
  // no confirm here: the START gate that follows (reset the scene, objects match, press START) is the confirmation
  const body = vibeBodyFor(m, step, prompt, { dry_run: false, no_robot: false, ...readVibeKnobs() });
  if (!body) return;
  applyRunTask(body, m, run);   // the Score step, the judge, the IC step and the recording all use this one task
  body.prompt_kind = promptKind(m, run.task, prompt);   // astra / recorded / edited / typed: kept with the run
  const famLabel = launchFamLabel(m, vibeFamily(m));
  await launchVibe(body, `${m.run || m.label} @ ${step} · ${famLabel}`, vibeFamily(m));
  showView("vibe");
}

// Pre-launch gate: reset the scene first, then hit START, as the RL view does.
function launchVibe(body, label, fam) {
  fam = fam || (vibeState.lastRun && vibeState.lastRun.fam) || "";
  const fresh = window.YamIC.retryTarget(body);
  vibeState.staged = { body: JSON.parse(JSON.stringify(fresh.body)), label, fam, icTarget: fresh.target };
  stopVibePoll();                 // no live run to poll yet; keep a prior run's poll from clobbering the gate
  ["#score-modal", "#next-modal"].forEach((sel) => { const el = $(sel); if (el) el.remove(); });   // the previous run's popups
  nextModal.runId = null;
  renderVibeStage();              // paint the reset-scene + START card
  return true;
}

// ---- Auto reset (debug v1): run a task's paired reset policy from the START gate, then come back to
// the gate of the run that was staged. The reset policy is a normal registry checkpoint whose run name says "Reset"
// on the same task_key (e.g. pi05_yam_st_PlaceTeaBagInTeapotReset_h32_66699 for place_teabag); the latest one wins.
// The full reset-free loop (home, reset policy, verify, retry) is docs/AUTOEVAL.md on the anthony/autoeval-ui branch.
function resetCheckpointFor(taskKey) {
  if (!taskKey) return null;
  // the run's task is in the official spelling (PlaceTeaBagInTeapot) while a reset checkpoint may carry the registry
  // slug (place_teabag): compare them as tasks, through the rubric aliases
  return (regState.models || [])
    .filter((m) => m.kind === "checkpoint" && /reset/i.test(m.run || "") && m.task_key && sameTaskAny(m.task_key, taskKey))
    .sort((a, b) => (b.latest_step || 0) - (a.latest_step || 0))[0] || null;
}
const stagedTaskKey = (st) => (st && st.body && (st.body.task || st.body.rubric_task)) || "";
function startAutoReset() {
  const st = vibeState.staged; if (!st || st.body.reset_debug) return;
  const rk = resetCheckpointFor(stagedTaskKey(st)); if (!rk) return;
  const step = rk.latest_step || ((rk.steps || []).slice(-1)[0] || {}).step;
  const prompt = rk.task_instruction || `reset: ${stagedTaskKey(st)}`;
  const body = vibeBodyFor(rk, step, prompt, { dry_run: false, no_robot: false, reset_debug: true });
  if (!body) return;
  vibeState.resetReturn = { body: st.body, label: st.label, fam: st.fam };   // the gate that comes back after the reset
  launchVibe(body, `${rk.run} @ ${step} · reset`, st.fam);
}
// Called by the poll once the reset rollout is over (post-run step "next"): no score, no popup; the recording is
// discarded like the Discard button does and the original run's gate comes back with a note.
function finishAutoReset(s) {
  if (s.upload === "unsaved") saveRolloutToS3(s.session_id, "discard", null);
  const back = vibeState.resetReturn; vibeState.resetReturn = null;
  if (!back) return;   // reloaded mid-reset: nothing to come back to, the Models tab stages the next run
  launchVibe(back.body, back.label, back.fam);
  vibeState.staged.note = "Reset finished — check the scene, then START.";
  renderVibeStage();
}

// Release the staged run: the operator reset the scene and pressed START (or Enter/Space). This is where
// the deferred POST /vibe/start actually fires.
// Uploads are not automatic: a recorded rollout is "unsaved" until the operator labels it and presses Save to S3
// (or discards it). The daemon refuses the next start while the last rollout is unsaved or uploading, so the gate
// waits here with the reason in view. A failed upload does not trap the operator (reason shows; START enabled).
const uploadBlocksStart = () => !!(vibeState.stationUpload && ["unsaved", "uploading"].includes(vibeState.stationUpload.upload));
// stopped before the first chunk: the daemon wrote nothing (upload "not_recorded", yam-robot 2026-12-09; older daemons report it
// as a failed save "no ticks recorded" / "nothing to save"). Terminal: nothing to score or keep, never a Save step.
const notRecorded = (up) => up === "not_recorded" || (String(up || "").startsWith("failed") && /no ticks recorded|nothing to save/i.test(String(up)));
const NOT_RECORDED_LINE = "Nothing recorded (stopped before the first chunk).";
const uploadPct = (prog) => (prog && prog.bytes_total ? Math.round(100 * prog.bytes_done / prog.bytes_total) : 0);
function renderStageUpload() {
  const box = $("#vibe-stage-upload"); if (!box) return;
  const su = vibeState.stationUpload, up = su ? su.upload : "";
  const btn = $("#vibe-start-btn");
  // the IC gate (objects confirmed) and the upload gate both have to clear; this repaints every 2 s from pollStationUpload
  if (btn && !(vibeState.staged && vibeState.staged.starting)) btn.disabled = uploadBlocksStart() || window.YamIC.blocksStart();
  if (!su || !up) { box.innerHTML = ""; return; }
  if (simpleMode()) {
    const line = notRecorded(up) ? NOT_RECORDED_LINE : { unsaved: "Save or discard the previous recording first.", uploading: "Saving the previous recording.", uploaded: "Previous recording saved." }[up]
      || (up.startsWith("failed") ? "The previous recording did not save." : "");
    box.innerHTML = teachLines(line) + ((up === "unsaved" || up.startsWith("failed")) && !notRecorded(up) ? gateSaveButtons() : ""); return;
  }
  if (notRecorded(up)) {
    box.innerHTML = `<div class="stage-upload-row subtle">${NOT_RECORDED_LINE}</div>`;
  } else if (up === "unsaved") {
    box.innerHTML = `<div class="stage-upload-row v-fail">⬆ Label and save (or discard) the previous rollout before starting the next one.</div>${gateSaveButtons()}`;
  } else if (up === "uploading") {
    const p = su.progress || {};
    box.innerHTML = `<div class="stage-upload-row">⬆ Uploading previous rollout to S3 … <b>${uploadPct(p)} % (${p.files_done || 0}/${p.files_total || 0} files)</b></div>`
      + `<div class="lp-bar"><span style="width:${uploadPct(p)}%"></span></div>`;
  } else if (up.startsWith("failed")) {
    const retry = vibeState.lastSave ? ` <button type="button" class="conn-btn ghost stage-upload-retry">Retry save</button>` : "";
    box.innerHTML = `<div class="stage-upload-row v-fail">⚠ previous rollout did not reach S3: ${esc(up.slice(8))}${retry}</div>${gateSaveButtons()}`;
    const b = box.querySelector(".stage-upload-retry");
    if (b) b.addEventListener("click", async () => {
      const ls = vibeState.lastSave; b.disabled = true;
      await saveRolloutToS3(ls.sessionId, ls.verdict, ls.score);
      pollStationUpload();
    });
  } else if (up === "uploaded") {
    box.innerHTML = `<div class="stage-upload-row subtle">✓ previous rollout on S3${su.progress ? ` (${su.progress.files_total} files${su.progress.verified ? " verified" : ""})` : ""}</div>`;
  } else {
    box.innerHTML = "";   // discarded / no S3
  }
}

// ---- After a run the sidebar walks ONE step at a time: "score" (rubric panel) until a verdict
// exists (score panel or pedal); "save" (Save to S3 / Discard, in the sidebar) while the recording waits or uploads;
// "next" (Run again, or the eval's next START gate) once it is on S3, discarded, or there was nothing to keep.
// A foot-pedal verdict is the operator's; the live judge's ("auto:…") is only a proposal until the operator confirms it
// in the Score step, so it does not count here.
const verdictFor = (s) => ((vibeState.scoreRecs[s.session_id] || {}).verdict)
  || (s.pedal_verdict && ["success", "failure"].includes(s.pedal_verdict.action) && !String(s.pedal_verdict.source || "").startsWith("auto:")
      ? s.pedal_verdict.action : null);
function postRunStep(s) {
  const body = s.start_body || {};
  if (s.dry_run || s.no_robot || body.dry_run || body.no_robot || body.reset_debug) return "next";   // nothing to score or keep
  if (s.upload === "discarded" || notRecorded(s.upload)) return "next";   // discarded / nothing recorded: nothing left to score or keep
  if (vibeScore.dismissed.has(runIdOf(s))) return "next";   // nothing recorded, and the operator discarded or closed it
  if (!verdictFor(s)) return "score";
  return hasUnsavedRecording(s) ? "save" : "next";
}
// The rollout left a recording on the station that is not saved yet (Save uploads it, Discard deletes it). Once Save
// is pressed it is saved as far as the operator is concerned: the daemon uploads in the background while the next IC
// is set up, and the next START waits for the upload at the gate (uploadBlocksStart, which shows its progress and a
// Retry if it fails). Waiting here would hold the Next popup ~10 s after every rollout.
function hasUnsavedRecording(s) {
  const up = s.upload || "";
  if (notRecorded(up)) return false;
  const recorded = !!(s.daemon && s.recording_dir);   // an errored rollout that recorded frames still has to be saved or discarded
  return recorded && (up === "unsaved" || up.startsWith("failed"));
}
function renderVibeSave(s, step) {
  const box = $("#vibe-save"); if (!box) return;
  // the scoring popup owns Save / Discard until the score is recorded (a pedal verdict alone is not a record yet)
  if (step !== "save" || $("#score-modal") || !vibeState.scoreRecs[s.session_id]) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  const up = s.upload || "", v = verdictFor(s), busy = vibeState.saving === s.session_id || up === "uploading";
  const html = simpleMode() ? `<div class="cfg-head">Save this run</div>
    ${teachLines(`Scored ${v}.`, "Save the recording or discard it.")}
    <button class="big-btn save-s3-btn" data-save-verdict="${v}" ${busy ? "disabled" : ""}>${up.startsWith("failed") ? "Retry save" : "Save"}</button>
    <button class="conn-btn danger save-s3-discard" data-discard="1" ${busy ? "disabled" : ""}>Discard</button>` : `<div class="cfg-head">Save this run</div>
    <div class="hint">Scored <b class="${v === "success" ? "v-succ" : "v-fail"}">${v}</b>. Keep the recording on S3 with that verdict, or discard it.</div>
    <button class="big-btn save-s3-btn" data-save-verdict="${v}" ${busy ? "disabled" : ""}>⬆ ${up.startsWith("failed") ? "Retry: save" : "Save"} as ${v.toUpperCase()} to S3</button>
    <button class="conn-btn danger save-s3-discard" data-discard="1" ${busy ? "disabled" : ""}>Discard (deletes it everywhere)</button>
    ${up === "uploading" || up.startsWith("failed") ? `<div class="hint">${uploadStateHtml(s)}</div>` : ""}`;
  box.classList.remove("hidden");
  if (box.innerHTML !== html) box.innerHTML = html;
}
async function saveRolloutToS3(sessionId, verdict, score) {
  vibeState.saving = sessionId;
  // the gate of the next rollout offers a Retry with this if the background upload fails (renderStageUpload)
  if (verdict !== "discard") vibeState.lastSave = { sessionId, verdict, score: score || null };
  try {
    await jpostbody("/vibe/upload", { session_id: sessionId, verdict, score: score || null });
    if (verdict === "discard") uncountEvalRollout(sessionId);
    toast(verdict === "discard" ? "rollout discarded — deleted from the station and History" : `saving rollout as ${verdict} to S3…`);
  } catch (e) {
    vibeState.saving = null;
    const msg = String(e && e.message || e);
    if (/nothing to save|no ticks recorded|nothing recorded/i.test(msg)) { vibeScore.dismissed.add(sessionId); toast(NOT_RECORDED_LINE); }   // an older daemon: 0 ticks, nothing written
    else ui.toast("error", "Save to S3 failed: " + msg);
  }
  if (vibeState.current) refreshVibe();
}
document.addEventListener("click", async (e) => {
  const save = e.target.closest && e.target.closest("[data-save-verdict]");
  const disc = e.target.closest && e.target.closest("[data-discard]");
  if (!save && !disc) return;
  if (!e.target.closest("#vibe-save")) return;
  e.preventDefault();
  const s = vibeState.current; if (!s || !s.session_id) return;
  if (disc) {   // the last browser-native confirm; the centred ui.confirm card like every other question
    if (await ui.confirm({title: "Discard this rollout?", body: "It is deleted from the station and removed from History. Nothing is kept.", ok: "Discard", danger: true}))
      saveRolloutToS3(s.session_id, "discard", null);
    return;
  }
  const v = save.dataset.saveVerdict;
  saveRolloutToS3(s.session_id, v, vibeState.scoreRecs[s.session_id] || { verdict: v, source: "pedal" });
});
// A rollout that ended in error (or whose page was reloaded) has no Save panel and no History card, yet the daemon holds it
// unsaved and blocks START: these buttons are the only way out. The session id comes from /vibe/poll, which synthesises one
// from the daemon's last episode when this page holds no session.
const gateSaveButtons = () => `<div class="stage-upload-row">
    <button type="button" class="conn-btn" data-gate-save="failure" ${vibeState.saving ? "disabled" : ""}>Save as failure</button>
    <button type="button" class="conn-btn danger" data-gate-save="discard" ${vibeState.saving ? "disabled" : ""}>Discard</button></div>`;
document.addEventListener("click", async (e) => {
  const b = e.target.closest && e.target.closest("#vibe-stage-upload [data-gate-save]");
  if (!b) return;
  e.preventDefault();
  const verdict = b.dataset.gateSave;
  if (verdict === "discard" && !await ui.confirm({title: "Discard the previous rollout?", body: "It is deleted from the station. Nothing is kept.", ok: "Discard", danger: true})) return;
  let s; try { s = await jget("/vibe/poll"); } catch (err) { ui.toast("error", "station unreachable: " + (err && err.message || err)); return; }
  if (!s || !s.session_id) { ui.toast("error", "no unsaved rollout found on the station"); return; }
  $("#vibe-stage-upload").querySelectorAll("[data-gate-save]").forEach(x => { x.disabled = true; });
  await saveRolloutToS3(s.session_id, verdict, null);
  pollStationUpload();
});
// While the gate is up, refreshVibe does not poll (it would clobber the stage): this light poll keeps the upload row live.
async function pollStationUpload() {
  if (!vibeState.staged) return;
  let s; try { s = await jget("/vibe/poll"); } catch { return; }
  vibeState.stationUpload = s.station_upload || null;
  renderStageUpload();
}

async function startStagedVibe() {
  const st = vibeState.staged;
  if (!st || st.starting || uploadBlocksStart()) return;
  st.starting = true;
  const button = $("#vibe-start-btn"); if (button) { button.disabled = true; button.textContent = simpleMode() ? "Starting." : "starting…"; }
  try {
    const body = st.icPrepared || await window.YamIC.prepare(st);
    if (body.ic_confirmation) st.icPrepared = body;   // an eval attempt: a retry must reuse it (a plain Vibe's IC has none)
    body.auto_success = autoSuccessPref();
    const accepted = await launchVibeNow(body, st.label, st.fam);
    if (accepted) {
      vibeState.staged = null;
      window.YamIC.stopSetup();
      renderVibeStage();
      // the right pane goes straight to the live layout; the poll fills the cameras and the run header
      { const empty = $("#vibe-empty"), live = $("#vibe-live"), head = $("#vibe-live-head");
        if (empty) empty.classList.add("hidden");
        if (live) live.classList.remove("hidden");
        if (head) head.innerHTML = `<div class="live-row"><span class="live-k">Status</span><span class="live-v subtle">${simpleMode() ? "Starting the policy." : "starting…"}</span></div>`; }
      // the sidebar too: the mode + knob chips the launch put there give way to one status chip and the Stop
      // button right now, not after the first poll (that swap was the flash the operator saw on START)
      { const meta = $("#vibe-run-meta"), stop = $("#vibe-stop");
        if (meta) meta.innerHTML = simpleMode() ? "" : `<span class="chip warn-chip">starting…</span>`;
        if (stop) stop.classList.remove("hidden"); }
    } else if (st.useIC) {
      // Reconcile an ambiguous HTTP result with the durable server session.
      await window.YamIC.reconcile(st);
    }
  } catch (e) { ui.toast("error", e.message); }
  finally {
    st.starting = false;
    if (vibeState.staged && !st.icPrepared && button) { button.disabled = false; button.textContent = "▶ START"; }
  }
}

// Paint (or clear) the pre-launch gate card in the vibe sidebar. While staged, the run controls (Stop, Run-again,
// score) are hidden — there is no run yet — and only the START gate shows, plus the eval tally + End eval session
// when a plain eval session is between rollouts.
// Auto success: a VLM judge (Astra | Claude) or the local reward model watches the live episode and stops it on a
// confirmed success; "off" leaves scoring to the operator/pedals. One preference per browser, shown on the Vibe START
// card and the Eval plan form; sent as body.auto_success and echoed back by /vibe/poll.
const AUTO_SUCCESS_OPTS = [["off", "Off"], ["astra", "Astra"], ["luna", "Luna"], ["claude", "Claude"], ["local", "Local"]];   // Luna: the faster OpenAI tier
// Always Off at the start of a page; a change holds for the page only, never remembered.
const autoSuccessPref = () => { const v = window.__autoSuccess; return AUTO_SUCCESS_OPTS.some(([k]) => k === v) ? v : "off"; };
function fillAutoSuccessSelect(sel) {
  if (!sel) return;
  sel.innerHTML = AUTO_SUCCESS_OPTS.map(([k, l]) => `<option value="${k}"${k === autoSuccessPref() ? " selected" : ""}>${l}</option>`).join("");
  sel.onchange = () => { window.__autoSuccess = sel.value; document.querySelectorAll(".auto-success-select").forEach((o) => { if (o !== sel) o.value = sel.value; }); };
}
// help panels (ui.help specs): one source each, structured as sections of sentences and KEY / value rows
const AUTO_SUCCESS_HELP = {title: "Auto success", sections: [
  {items: ["A **vision-language judge** (Astra, Luna, Claude or a local model) watches the cameras while the policy runs.",
           "It **stops the episode** as soon as it is confident the task succeeded.",
           "Its grade **prefills the rubric** in the Score step; you confirm it or correct it.",
           "**Off**: you score by hand or with the pedal."]},
  {heading: "How it decides", items: [
    {key: "Threshold", value: "An answer counts as confident above **70%** success probability."},
    {key: "Confirmations", value: "**Two** confident answers in a row end the episode as a {ok:✓ success}."},
    {key: "Time limit", value: "Reaching the task's time limit marks the run a {bad:✗ failure} (source `auto:timeout`)."}]},
  {heading: "What is logged", items: [
    {key: "Judge log", value: "Every call: prompt, answer, probability and rubric checks. Live under the cameras and in the History record."},
    {key: "Files", value: ["`judge_log.jsonl` with the History record", "`auto_success_log.jsonl` beside `metadata.json` in the rollout folder, uploaded with it"]}]}]};
const JUDGE_LOG_HELP = {title: "Judge log", sections: [
  {heading: "Each row", items: [
    {key: "Time", value: "When the judge was asked, in seconds of robot time."},
    {key: "Decision", value: ["**continue**: not convinced yet", "**confirm k/n**: k consecutive confident answers of the n needed", "{ok:STOP}: success confirmed, the episode ends"]},
    {key: "Success NN%", value: "The judge's probability that the task is complete."},
    {key: "Checks", value: ["The rubric subtasks as the judge saw them:", "{ok:✓ passed} · {bad:✗ failed} · {warn:? uncertain}"]},
    {key: "Latency", value: "Round trip of that call."}]},
  {items: ["**Click a row** for the per-check evidence, the exact prompt and the model's answer."]}]};
const autoSuccessHtml = () => `<label class="check-row auto-success-row" style="display:flex;gap:0.4rem;align-items:center;margin:0.3rem 0;">Auto success <select id="vibe-auto-success" class="auto-success-select"></select> ${ui.help(AUTO_SUCCESS_HELP)}</label>`;
function renderVibeStage() {
  const box = $("#vibe-stage"); if (!box) return;
  const st = vibeState.staged;
  const staged = !!st;
  // hide the live/finished-run controls while the gate is up (restored by the poll once the run starts)
  ["#vibe-stop", "#vibe-idle-hint", "#vibe-eval", "#vibe-score", "#vibe-save"]
    .forEach((sel) => { const el = $(sel); if (el && staged) el.classList.add("hidden"); });
  if (staged) ["#score-modal", "#next-modal"].forEach((sel) => { const el = $(sel); if (el) el.remove(); });
  // between eval rollouts the operator can still end the session: keep the tally + End eval session under the gate
  if (staged && vibeState.evalSession && !vibeState.evalSession.formal) renderEvalBanner(null);
  // an Eval rollout's stepper sits just above the staging box, outside what the IC gate redraws
  const steps = $("#vibe-stage-steps"); if (steps) steps.remove();
  document.querySelectorAll("#view-vibe .stage > .ic-confirm").forEach((el) => el.remove());   // Teachers' match row under the cameras
  if (!staged) { box.classList.add("hidden"); box.innerHTML = ""; const xb = $("#vibe-exit-eval"); if (xb) xb.classList.add("hidden"); return; }
  // the panel is hidden by resetVibeView (the hub hides it when it attaches a station); the gate lives inside it
  $("#vibe-run").classList.remove("hidden");
  const titleEl = $("#vibe-run-title"); if (titleEl) titleEl.textContent = vibeState.evalSession ? "Eval" : "Vibe test";
  // first launch: the right pane reads "ready". A re-run keeps the previous run's cameras and log on the right;
  // only this sidebar card changes.
  const empty = $("#vibe-empty"), live = $("#vibe-live");
  if (live && empty) {
    // the stage opens with the live head itself: Model + Instruction rows in their usual style; once the run starts
    // the Status row, the progress strip and the cameras appear under them
    const hel = $("#vibe-live-head");
    if (hel) hel.innerHTML = `<div class="live-row"><span class="live-k">Model</span><span class="live-v">${esc(st.label)}</span></div>`
      + (rankedEval() ? rankedInstructionRows()
         : st.body && st.body.prompt ? `<div class="live-row"><span class="live-k">Instruction</span><span class="live-v live-prompt">${esc(st.body.prompt)}</span></div>` : "")
      + `<div class="stage-ready-note">Reset the scene, then press START when ready.</div>`;
    empty.classList.add("hidden"); live.classList.remove("hidden");
  }
  box.classList.remove("hidden");
  const formal = vibeState.evalSession && vibeState.evalSession.formal;
  if (formal) {
    // the gate is exclusive: the previous rollout's pane (its cameras, log, status) and sidebar boxes go, only the
    // IC viewer, the session rows and START stay (the IC confirm page showed the last rollout)
    if (live) live.classList.add("hidden");
    if (empty) empty.classList.add("hidden");
    ["#vibe-eval", "#vibe-score", "#vibe-save", "#vibe-status", "#vibe-run-meta"].forEach((sel) => { const el = $(sel); if (el) el.innerHTML = ""; });
    // at the IC gate the operator needs the IC, the alignment view and START: no ①②③ bar, Exit eval sits at the bottom
    const el = document.createElement("div"); el.id = "vibe-stage-steps"; el.className = "side-sec";
    el.innerHTML = window.YamFormal.vibeSide(formal.formalId);
    box.parentNode.insertBefore(el, box);
  }
  { const xb = $("#vibe-exit-eval"); if (xb) xb.classList.toggle("hidden", !formal); }
  // Prod + Teachers (simpleMode): short sections separated by rules, no model/instruction (the stage shows them);
  // the same gate after an eval's progress section. Dev's eval gate: Auto success, upload line, START under the rows.
  box.innerHTML = simpleMode() ? `
    <div class="side-sec"><div class="cfg-head">Ready to start</div>${teachLines("Reset the scene.", "Press START when ready.")}</div>
    <div class="side-sec">${autoSuccessHtml()}</div>
    <div class="side-sec"><div id="vibe-stage-upload" class="stage-upload"></div>
    <button id="vibe-start-btn" class="big-btn rl-start-btn">▶ START</button></div>` : formal ? `
    <div class="side-sec">${autoSuccessHtml()}<div id="vibe-stage-upload" class="stage-upload"></div>
    <button id="vibe-start-btn" class="big-btn rl-start-btn">▶ START</button></div>` : `
    <div class="cfg-head">Ready to start</div>
    <div class="veval-label" style="margin:0.25rem 0;">${esc(st.label)}</div>
    ${vibeState.evalSession && st.body && st.body.prompt ? `<div class="hint"><b>Language prompt</b> · ${esc(st.body.prompt)}</div>` : ""}
    <div class="rl-reset-note">🔄 <b>Reset the scene</b> to the layout shown, then press <b>START</b> (or Enter / Space).<br>The foot pedal scores ✓ / ✗ while it runs.</div>
    ${autoSuccessHtml()}
    <div id="vibe-stage-upload" class="stage-upload"></div>
    <button id="vibe-start-btn" class="big-btn rl-start-btn">▶ START</button>`;
  fillAutoSuccessSelect($("#vibe-auto-success"));
  const sb = $("#vibe-start-btn"); if (sb) sb.addEventListener("click", startStagedVibe);
  if (st.note) box.insertAdjacentHTML("afterbegin", `<div class="side-sec">${teachLines(esc(st.note))}</div>`);
  // Auto reset (debug): the task's reset policy as a rollout, below START; Teachers hides it (style.css)
  if (sb && !st.body.reset_debug) {
    const rk = resetCheckpointFor(stagedTaskKey(st));
    sb.insertAdjacentHTML("afterend", rk
      ? `<button id="vibe-auto-reset" class="conn-btn" title="Run the reset policy, then come back to this gate">Auto reset · ${esc(rk.run.replace(/^pi05_yam_st_/, ""))}</button>`
      : `<button id="vibe-auto-reset" class="conn-btn" disabled title="No reset policy for ${esc(stagedTaskKey(st) || "this task")} in the registry">Auto reset</button>`);
    if (rk) $("#vibe-auto-reset").addEventListener("click", startAutoReset);
  }
  renderStageUpload();

  if (!st.body.reset_debug) window.YamIC.stage(st);   // a reset rollout skips the IC object-match gate
}

// Shared launcher: POST /vibe/start with `body`, remember it as the last run (so "Run again" can replay + tweak the
// config), and land on the active-run panel.
// What a vibe run is "of": the same target on the same station is a Run again; anything else is a new run.
const vibeTargetKey = (body) => JSON.stringify([state.stationPrefix || state.station || "", body.model, body.config, body.ckpt, body.run, body.step]);
async function launchVibeNow(body, label, fam) {
  fam = fam || (vibeState.lastRun && vibeState.lastRun.fam) || "";
  const prevRun = vibeState.lastRun;
  const sameTarget = !!prevRun && prevRun.target === vibeTargetKey(body);
  if (!body.operator && knownOperator()) body.operator = knownOperator();   // the server records it on the session
  vibeState.lastRun = { body: JSON.parse(JSON.stringify(body)), label, fam, target: vibeTargetKey(body) };
  try {
    const r = await fetch(api("/vibe/start"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) { if (!(await offerCkptDownload(b, () => launchVibeNow(body, label, fam)))) ui.toast("error", "Policy rollout failed: " + errorText(b, r)); return false; }
    // land on the active-run panel (vibe is always launched from a model card)
    // per-run state: the previous run's reward strip, log, readouts and camera grid must not linger
    fmClear("#vibe-fm");   // wipe the previous session's FM progress curve first
    // Run again keeps the previous run's runner log above a divider; the poll paints the new tail after it.
    // The server pane shows the (kept) server's log and is repainted by the poll. Frozen camera tiles are
    // re-pointed to their live stream in place by showVibeLiveGrid, never rebuilt.
    const lgr = $("#vibe-log-runner");
    const prev = sameTarget && lgr ? lgr.textContent : "";
    // shortcut: the kept log is capped at 20k chars, enough for a few re-runs; make it a ring of runs if operators chain more
    vibeState.logPrefix = prev ? `${prev.slice(-20000)}\n── Run again · ${fmtClock(Date.now() / 1000)} ──\n` : "";
    if (!sameTarget) clearVibeRunPanes();   // a different model: nothing of the previous run stays on screen
    vibeCam.wasActive = false; vibeCam.liveIdle = false;
    $("#vibe-run").classList.remove("hidden");
    const knobChips = (b && b.knobs && Object.keys(b.knobs).length)
      ? Object.entries(b.knobs).map(([k, v]) => `<span class="chip mono">${k}=${v}</span>`).join(" ")
      : "";
    $("#vibe-run-meta").innerHTML = `${vibeModeChip(body)} ${knobChips}`;
    $("#vibe-stop").classList.remove("hidden");
    vibeState.resetTask = body.task && !String(body.task).endsWith("_reset") ? body.task : vibeState.resetTask;
    const ih = $("#vibe-idle-hint"); if (ih) ih.classList.add("hidden");
    startVibePoll();
    return true;
  } catch (e) { ui.toast("error", "Policy rollout start failed: " + e.message); return false; }
}

// ── AutoEval actions in the Next popup (openNextModal): Auto-reset (paired reset policy once) · Verify · Record reset demo ──
async function resetScene(out) {
  const task = vibeState.resetTask; if (!task) return;
  if (!await ui.confirm({ body: `Run ${task}'s reset policy once (the arm WILL move)? Verify the scene afterwards with ⌖ Verify in the popup that follows.`, danger: true })) return;
  out.textContent = "starting the reset policy…";
  try { await jpostbody("/vibe/reset_scene", { task }); out.textContent = "reset policy running — ⌖ Verify when it stops"; startVibePoll(); }
  catch (e) { out.textContent = ""; ui.toast("error", "Auto-reset failed: " + e.message); }
}
async function verifyScene(out) {
  const task = vibeState.resetTask; if (!task) return;
  out.textContent = "verifying…";
  try {
    const v = await jget(`/reset/verify?task=${encodeURIComponent(task)}`);
    out.innerHTML = `${v.ok ? "✓ at an IC" : "✗ not at an IC"} · nearest <b>${v.reached_ic || "—"}</b> · chamfer ${v.chamfer_mm ?? "—"} mm (≤${v.thresholds.chamfer_mm}) · worst object ${v.worst_object_mm ?? "—"} mm (≤${v.thresholds.object_mm})${v.outside_workspace ? " · ⚠ object outside the workspace" : ""}`;
  } catch (e) { out.textContent = "verify failed: " + e.message; }
}
// true when the recorder started (the view moved to Data collection)
async function recordResetDemo(out) {
  const task = vibeState.resetTask; if (!task) return false;
  const sid = (vibeState.current && vibeState.current.session_id) || null;
  const teacher = await resolveOperator("Who is recording this reset demo?");
  if (teacher === null) return false;
  if (!await ui.confirm({ body: `Home the arms, then record a reset demo for ${task} from this end state?` })) return false;
  out.textContent = "homing the arms…";
  try {
    await jpost("/robot/home");
    out.textContent = "starting the recorder…";
    await jpostbody("/record/start", { task, instruction: "", teacher, control: $("#collect-control").value, arms: $("#collect-arms").value,
      upload: $("#collect-upload").checked, reset_episode: true, source_rollout_id: sid });
    out.textContent = "";
    $("#tab-collect").click(); refreshCollect();
    return true;
  } catch (e) { out.textContent = ""; ui.toast("error", "Record reset demo failed: " + e.message); return false; }
}
// Verify needs a 3D reference of the task on this station (a snapshot's reference3d; a reset demo's reached-scene
// capture does not count, as in the verifier's candidates)
async function taskHas3dReference(task) {
  const sid = state.station || (state.runStation && state.runStation.id);   // the verifier's station (_station_id)
  if (!sid || !task) return false;
  try { const d = await jget(`/stations/${encodeURIComponent(sid)}/snapshots`); return (d.tasks[task] || []).some((m) => m.reference3d && !m.name.startsWith("reset_")); }
  catch { return false; }
}

// Populate the Next popup's knob editor (its "Inference parameters" fold) with the last run's family + values, so the
// operator can tweak a knob and re-run without going back to the Models tab.
// FlexiPi: the record-predictions knob follows the mode (full joint is the only mode with a video to record); any
// knob panel (detail pane "knob-", rerun "rknob-") -- the ids share the suffixes.
document.addEventListener("change", (e) => {
  const sel = e.target;
  if (!(sel instanceof HTMLSelectElement) || !sel.id.endsWith("flex-mode")) return;
  const rec = document.getElementById(sel.id.replace(/flex-mode$/, "record-predictions-fps"));
  if (!rec) return;
  const full = sel.value === "full_joint";
  rec.disabled = !full;
  if (!full) rec.value = "";
  const knob = rec.closest(".knob"); if (knob) knob.classList.toggle("knob-off", !full);
});
// Run again (the Next popup): the last run's body (knobs included) with the popup's prompt; stages the IC/START gate
// as every launch does.
async function rerunVibe(promptText) {
  const last = vibeState.lastRun;
  if (!last) { ui.toast("info", "No previous policy rollout to re-run."); return; }
  const body = JSON.parse(JSON.stringify(last.body));
  // the instruction for the next trajectory comes from the popup's prompt field (falls back to the last one);
  // the popup closes before this runs, so the caller hands the text over
  const pi = $("#next-prompt");
  const prompt = (promptText != null ? promptText : pi ? pi.value || "" : "").trim();
  // the instruction may change; the task does not (it was chosen with the first instruction): task and
  // rubric_task ride along from the last run, and another task means going back to the Models page
  if (prompt) body.prompt = prompt;
  await launchVibe(body, last.label, last.fam);
}
// Eval: repeated Vibe rollouts of one model on one task, each scored (Success / Fail) and saved to S3 before the
// next one is staged; the running k/N tally lives in a History eval record from the first rollout (POST /eval/begin)
// and feeds the leaderboard once the session is ended and pushed.
async function actEval(m, step) {
  const fam = vibeFamily(m);
  const run = chosenRun(m);   // read once: the gate, the rubric and the launch body get the same task
  if (!applyRunTask({}, m, run, { forEval: true })) return;   // an Eval needs a listed task (Other is Vibe only)
  let prompt = "";
  if (isLanguageConditioned(m)) {
    const fld = $("#reg-task-instr");
    prompt = (fld ? fld.value : "").trim();
    if (!prompt) {
      if (fld) { fld.classList.add("field-err"); fld.focus(); }
      const st = $("#reg-vibe-note"); if (st) { st.textContent = "Enter a task instruction first: this model is language-conditioned."; st.classList.add("bad"); }
      return;
    }
    if (fld) fld.classList.remove("field-err");
  }
  // who is conducting the eval: logged on the session and each rollout in History (remembered per browser)
  const operator = await resolveOperator("Who is running this eval?");
  if (operator === null) return;
  if (state.connected && !await ui.confirm({body: "UI holds the cameras; eval rollouts will take them over. Continue?"})) return;
  // Each rollout is bounded in ROBOT TIME (seconds from the policy's first plan), not ticks, so the budget does not
  // depend on the control rate. Prefilled from the task's rubric -> per-task default -> global default; editable for
  // this session only (the rubric stays the durable per-task value).
  const knobs = readVibeKnobs();
  const rubric = run.task || null;   // the run's task (chosen first on the card) is the rubric it is scored with
  let tl = { time_limit_s: 360, source: "global" };   // the station default (config.EVAL_TIME_LIMIT_S) when the hub is offline
  try { tl = await jget(`/eval/time_limit?task=${encodeURIComponent(rubric || m.task_key || "")}&prompt=${encodeURIComponent(prompt || "")}`); } catch (e) { /* offline hub: the global default */ }
  const offered = knobs.time_limit_s != null ? knobs.time_limit_s : tl.time_limit_s;
  const ans = await ui.prompt({title: "Start the eval rollouts?",
    body: `Time limit per rollout, in seconds of robot time (${window.TIME_LIMIT_SOURCE[tl.source] || tl.source}: ${tl.time_limit_s} s).\nThe arm will move under policy control. Be at the station with the e-stop ready.`,
    value: String(offered), placeholder: "seconds", ok: "Start"});
  if (ans === null) return;
  const chosen = Number(ans);
  if (!(chosen > 0) || chosen > 3600) { ui.toast("error", "The time limit must be 1 to 3600 seconds."); return; }
  knobs.time_limit_s = chosen; knobs.time_limit_default_s = tl.time_limit_s;
  knobs.time_limit_source = chosen === tl.time_limit_s ? tl.source : "operator";
  const body = vibeBodyFor(m, step, prompt, { dry_run: false, no_robot: false, ...knobs });
  if (!body) return;
  body.origin = "eval";   // an Eval rollout: History hides the trajectory from the vibe list (the eval session links to it)
  body.operator = operator;
  applyRunTask(body, m, run, { forEval: true });   // task + rubric_task: the one task chosen on the card
  body.prompt_kind = promptKind(m, run.task, prompt);
  const famLabel = launchFamLabel(m, fam);
  const base = `${m.run || m.label} @ ${step}`;
  vibeState.evalResult = null;    // clear any just-ended eval result card
  vibeState.evalSession = { fam, famLabel, model: base, label: base, taskLabel: prompt || "",
                            launchLabel: `EVAL · ${base} · ${famLabel}`,
                            body: JSON.parse(JSON.stringify(body)), dryRun: false, noRobot: false,
                            started: Date.now() / 1000, rubricTask: rubric, rollouts: [], operator,
                            total: 0, success: 0, marks: [], counted: new Set(), evalId: null, planned: EVAL_PLANNED };
  // open the session record now: History lists it as "in progress" and keeps it if this page goes away
  try {
    const es = vibeState.evalSession;
    const r = await jpostbody("/eval/begin", evalFinishPayload(es));
    es.evalId = r.eval_id; body.eval_id = r.eval_id; es.body.eval_id = r.eval_id;
  } catch (e) { ui.toast("error", "Could not open the eval session record: " + (e && e.message || e)); }
  await launchVibe(body, vibeState.evalSession.launchLabel, fam);
  showView("vibe");
}
// The operator's name, remembered per browser; null when they cancel. Logged on eval sessions, their rollouts and RL runs.
async function askOperator(title) {
  for (;;) {
    const v = await ui.prompt({title, body: "Logged with the run in History.",
                               value: localStorage.getItem("yam_eval_operator") || "", placeholder: "your name", ok: "Continue"});
    if (v === null) return null;
    const name = v.trim();
    if (name) { localStorage.setItem("yam_eval_operator", name); return name; }
    ui.toast("error", "Enter your name to start.");
  }
}
// Who the operator is, in order: the verified sign-in (/api/whoami, Google at the hub's gate) -> the name typed in this
// browser -> the prompt (null = cancelled). A verified session never sees the prompt; every launch goes through here.
const knownOperator = () => (projState.verified && projState.user) || localStorage.getItem("yam_eval_operator") || null;
const resolveOperator = async (title) => knownOperator() || askOperator(title);

// RL fine-tune a registry model: jump to the RL workspace seeded with this base policy.
function actRL(m, step) {
  // resolve the SELECTED step's checkpoint dir — the RL launch needs the actual base ckpt path (RLManager injects it as
  // ++dsrl.pi0_checkpoint / DICE --base-ckpt; fail-loud without it).
  const so = (m.steps || []).find((s) => String(s.step) === String(step)) || (m.steps || []).slice(-1)[0];
  const ckptPath = (so && so.path) || "";
  // the registry lineage rides along: the expert-dataset picker ranks feature sets against the base's
  // run/step/checkpoint file and its trained-on tasks, and a single-task base seeds prompt + rubric.
  const cardFld = $("#reg-task-instr");
  const cardPrompt = (cardFld ? cardFld.value : "").trim();
  rlState.base = { id: m.id, kind: m.kind, family: m.family, run: m.run, config: m.run,
                   ckpt_step: step, step, label: m.label, vibe_key: m.vibe_key, card_prompt: cardPrompt,
                   local_path: ckptPath, path: ckptPath, task: m.task_key || "",
                   checkpoint_file: m.checkpoint_file || (ckptPath.endsWith(".pt") ? ckptPath.split("/").pop() : ""),
                   task_label: m.task_label || "", task_instruction: m.task_instruction || "",
                   instruction_options: m.instruction_options || [], single_task: m.single_task || null,
                   multitask: !!m.multitask, trained_tasks: m.trained_tasks || [], trained_datasets: m.trained_datasets || [] };
  showView("rl");
  // the step is registered (S3) but not on this station: pull it now and fill local_path when it lands, so Start
  // does not fail with "needs the base checkpoint dir" (qwen_yam_placeteabag_st step 3000)
  if (!ckptPath) ensureBaseOnStation(m, step);
}

// Download the selected base step onto this station (same job as the Models tab's ⤓ Download / Sync), show the
// progress in the RL header, then re-resolve the step's local path from the refreshed registry card.
async function ensureBaseOnStation(m, step) {
  const hdr = $("#rl-h-base");
  const note = (() => { let el = $("#rl-base-dl"); if (!el && hdr) { el = document.createElement("span"); el.id = "rl-base-dl"; el.className = "subtle tiny"; hdr.insertAdjacentElement("afterend", el); } return el; })();
  const say = (t, bad) => { if (note) { note.textContent = " · " + t; note.classList.toggle("bad-hint", !!bad); } const st = $("#rl-status"); if (st && bad) { st.textContent = t; st.classList.add("bad"); } };
  say(`downloading step ${step}…`);
  try {
    await jpostbody("/checkpoints/download", { run: m.run, model_family: m.family, step: Number(step) });
  } catch (e) { say(`download could not start: ${e.message}`, true); return; }
  window.YamDownloads.trackDownload({run: m.run, step, family: m.family, label: `${m.run} @ ${step}`});
  for (;;) {
    await new Promise((r) => setTimeout(r, 3000));
    let s; try { s = await jget("/checkpoints/download/status?run=" + encodeURIComponent(m.run)); } catch { continue; }
    if (s.status === "running") { say(`downloading step ${step}: ${s.pct}% (${(s.mb_done / 1000).toFixed(1)} / ${(s.mb_total / 1000).toFixed(1)} GB)`); continue; }
    if (s.status !== "done") { say(`download failed: ${s.detail || s.status}`, true); return; }
    break;
  }
  await loadRegistry();
  const m2 = regState.models.find((x) => x.id === m.id) || m;
  const so = (m2.steps || []).find((x) => String(x.step) === String(step));
  if (!so || !so.path || !rlState.base || rlState.base.id !== m.id) {
    say(`downloaded, but the registry still has no on-station path for step ${step}. Pick a step marked on-station`, true); return;
  }
  rlState.base.local_path = so.path; rlState.base.path = so.path;
  rlState.base.checkpoint_file = m2.checkpoint_file || (so.path.endsWith(".pt") ? so.path.split("/").pop() : "");
  say(`✓ step ${step} on station: ${so.path}`);
}
$("#reg-refresh").addEventListener("click", loadRegistry);
$("#reg-search").addEventListener("input", (e) => { regState.filter = e.target.value; renderRegistry(); });
$("#reg-filter-task").addEventListener("change", (e) => {
  regState.taskFilter = e.target.value; renderRegistry();
});
$("#reg-filter-family").addEventListener("click", (e) => {
  const row = e.target.closest ? e.target.closest(".fam-row-label") : null;
  if (row) {                                             // a row label toggles its whole row
    const fams = row.dataset.families.split(",");
    const all = fams.every((f) => regState.familyFilters.has(f));
    fams.forEach((f) => (all ? regState.familyFilters.delete(f) : regState.familyFilters.add(f)));
    renderRegistry();
    return;
  }
  const b = e.target.closest ? e.target.closest(".fam-chip") : null;
  if (!b) return;
  const fam = b.dataset.family || "";
  if (!fam) regState.familyFilters.clear();              // "All" resets the selection
  else if (regState.familyFilters.has(fam)) regState.familyFilters.delete(fam);
  else regState.familyFilters.add(fam);
  renderRegistry();
});
$("#reg-filter-input").addEventListener("click", (e) => {
  const b = e.target.closest ? e.target.closest(".input-chip") : null;
  if (!b) return;
  regState.inputFilter = b.dataset.input || "";
  try { localStorage.setItem("yam_reg_input", regState.inputFilter); } catch (err) {}
  renderRegistry();
});
$("#reg-sort").addEventListener("change", (e) => { regState.sort = e.target.value; renderRegistry(); });

/* ---------------- RL fine-tune ---------------- */
const rlState = { base: null, baseKey: null, pollTimer: null, algos: [], algoId: null, history: [],
                  datasets: [], datasetRel: null, datasetsNote: "" };

// Load the algorithm catalog for the selected base's family (the knob set and the supported verdict
// depend on it), populate the selector, render the chosen algo's params. Re-fetched when the base changes.
async function loadRLAlgos() {
  const fam = (rlState.base && rlState.base.family) || "";
  if (rlState.algos.length && rlState.algosFamily === fam) {
    // same family, possibly another base: the feature-set ranking is per checkpoint, so re-rank
    const a = rlState.algos.find((x) => x.id === rlState.algoId);
    if (a && a.needs_dataset) loadRLDatasets();
    return;
  }
  try {
    const d = await jget("/rl/algorithms" + (fam ? `?family=${encodeURIComponent(fam)}` : ""));
    rlState.algos = d.algorithms || [];
    rlState.algosFamily = fam;
  } catch { rlState.algos = []; }
  const sel = $("#rl-algo");
  sel.innerHTML = rlState.algos.map((a) =>
    `<option value="${a.id}" ${a.supported === false ? "disabled" : ""}>${a.label}${a.supported === false ? " — not for this base" : ""}</option>`).join("");
  sel.onchange = () => selectAlgo(sel.value);
  const keep = rlState.algos.find((a) => a.id === rlState.algoId && a.supported !== false);
  const first = keep || rlState.algos.find((a) => a.supported !== false) || rlState.algos[0];
  if (first) { sel.value = first.id; selectAlgo(first.id); }
}

// One form control for a param spec (int/float/text/bool/select). data-path carries the
// Hydra override target; data-type drives parsing on submit.
function paramControl(p) {
  const base = `data-path="${p.path}" data-ptype="${p.type}"`;
  const tip = p.hint ? ` title="${String(p.hint).replace(/"/g, "&quot;")}"` : "";
  if (p.type === "bool")
    return `<label class="check-row"${tip}><input type="checkbox" class="rl-p" ${base} ${p.default ? "checked" : ""}> ${p.label}</label>`;
  let input;
  if (p.type === "select")
    input = `<select class="rl-p" ${base}>${p.options.map((o) =>
      `<option ${o === p.default ? "selected" : ""}>${o}</option>`).join("")}</select>`;
  else if (p.type === "int" || p.type === "float")
    input = `<input type="number" class="rl-p" ${base} value="${p.default}"${p.step != null ? ` step="${p.step}"` : ""}${p.min != null ? ` min="${p.min}"` : ""}${p.max != null ? ` max="${p.max}"` : ""}>`;
  else
    input = `<input type="text" class="rl-p" ${base} value="${p.default}">`;
  // inline: label on the left, input on the right (compact — no label-on-its-own-line)
  return `<div class="field-inline"${tip}><label>${p.label}</label>${input}</div>`;
}

// What each RL algorithm does, whether it touches the base policy's weights, what it needs, when to pick it, and which
// hyper-parameters the details below the selector lists (by Hydra path; values come from the launch form / recipe).
// Checked against rfm_rl (algorithms/dice, algorithms/dsrl, docs/DICE_RL.md, docs/BOOST.md) and the recipes in
// yam_eval/rl_manager.py ALGORITHMS. One object so the popup and the details cannot drift.
const RL_ALGO_HELP = {
  dice: {
    summary: ["The **base policy stays frozen**; a small **residual** is learned on top of it.",
              "Each chunk: the base is sampled **K times** from different seed noise.",
              "A **critic** ranks the K candidates; the residual corrects the winner.",
              "Expert demos are mixed into every update (**RLPD**)."],
    finetunes_base: false,
    needs: ["an **expert demo dataset** for this base", "a **reward per episode**: your verdict, the rubric steps or the FM detector", "typically **a few hundred episodes**"],
    pick_when: "you have demos for the task and want the **safest improvement** over a frozen pi05 / flow-BC / VLA Foundry base.",
    demo_use: ["Demos are **mixed into every update** (RLPD).", "They **anchor** the residual: it is pulled toward what the demos did, so the policy improves without drifting off the task."],
    read_more: ["[DICE: method and recipe (rfm_rl docs)](https://github.com/TRI-ML/rfm_rl/blob/main/docs/DICE_RL.md)",
                "[Efficient Online RL with Offline Data, Ball et al. (ICML 2023)](https://arxiv.org/abs/2302.02948)"],
    hparams: ["dice.batch_size", "dice.gradient_steps", "dice.actor_lr", "dice.critic_lr", "dice.num_exploration_samples",
              "dice.expert_ratio_start", "dice.expert_ratio_end", "dice.gamma", "dice.tau", "dice.replay_flow_warmup_steps",
              "dice.critic_ensemble_size", "dice.expert_demos"],
  },
  boost: {
    summary: ["**DICE plus a learned steering head**; the base policy stays frozen.",
              "The head, trained on flow-reversed successes, proposes the **K base latents** instead of random seed noise.",
              "A **bounded residual** anchored to the demos corrects the chosen chunk.",
              "The critic carries a **transition head**."],
    finetunes_base: false,
    needs: ["an **expert demo dataset**", "a **per-episode reward**", "**pretraining steps** on the learner before the arm starts (a few minutes)", "**a few hundred episodes**"],
    pick_when: "DICE **plateaus or wanders**: the steering head and the anchored residual keep the policy close to the demos while it improves.",
    demo_use: ["Demos **pretrain** the steering head and the residual anchor before the arm starts.", "Demo transitions keep being mixed into the updates.", "The **demo-BC weight** is the strength of that anchor."],
    read_more: ["[BOOST: method and recipe (rfm_rl docs)](https://github.com/TRI-ML/rfm_rl/blob/main/docs/BOOST.md)",
                "[DICE: method and recipe (rfm_rl docs)](https://github.com/TRI-ML/rfm_rl/blob/main/docs/DICE_RL.md)"],
    hparams: ["dice.batch_size", "dice.gradient_steps", "dice.actor_lr", "dice.critic_lr", "dice.num_exploration_samples",
              "dice.demo_bc_weight", "dice.demo_bc_pretrain_steps", "dice.transition_pretrain_steps",
              "dice.flowrev_alpha_anneal_steps", "dice.flowrev_expert_frac_anneal_successes", "dice.flowrev_demo_pretrain",
              "dice.replay_flow_warmup_steps", "dice.gamma", "dice.tau", "dice.critic_ensemble_size",
              "dice.residual_max_norm", "dice.residual_l2_weight", "dice.bc_loss_weight"],
  },
  dsrl: {
    summary: ["Steers a **frozen base** by choosing the **seed noise** it decodes.",
              "A **SAC policy** outputs the latent; the base turns it into the action chunk.",
              "The **critic** scores chunks. No base weights change."],
    finetunes_base: false,
    needs: ["only the **checkpoint** (no demos)", "a **per-episode reward**", "a **base-only warm-up** phase first, then typically a few hundred episodes"],
    pick_when: "you have **no demo dataset** for this task, or want to adapt a VLA **without touching its weights**.",
    demo_use: ["DSRL **does not use a demo dataset**: it learns only from the episodes it runs (the picker is hidden for it)."],
    read_more: ["[Steering Your Diffusion Policy with Latent Space RL, Wagenmaker et al. (2025)](https://arxiv.org/abs/2506.15799)",
                "[DSRL in rfm_rl (docs)](https://github.com/TRI-ML/rfm_rl/blob/main/docs/DSRL.md)",
                "[Soft Actor-Critic, Haarnoja et al. (ICML 2018)](https://arxiv.org/abs/1801.01290)"],
    hparams: ["dsrl.batch_size", "dsrl.gradient_steps", "dsrl.actor_lr", "dsrl.critic_lr", "dsrl.noise_action_bound",
              "dsrl.initial_rollout_steps", "dsrl.gamma", "dsrl.tau", "dsrl.critic_ensemble_size",
              "online_algorithm.batch_size", "online_algorithm.learning_starts", "online_algorithm.actor_optimizer_lr",
              "online_algorithm.critic_optimizer_lr", "online_algorithm.gamma", "online_algorithm.tau", "online_algorithm.num_critics",
              "dsrl.noise_dim", "dsrl.action_exec_len"],
  },
};
const RL_DEMO_HELP_COMMON = [
  "**One set per base + task**: it is built for this exact checkpoint from the base's own training demos (its decodes form the candidate bank), so the console resolves it for you; the learner refuses any other base.",
  "**None built?** Build it offline on a GPU box with rfm_rl's `make_pi05_yam_feature_dataset` (~3 min per demo at K=16) and upload it; the console lists it once it is on S3.",
  "**on this station / downloaded**: the HDF5 is cached here; an S3-only set downloads when resolved.",
  "Without a set, an algorithm that needs demos cannot start."];
// Demo dataset help for the selected algorithm (panel spec)
function rlDemoHelpSpec(a) {
  const h = RL_ALGO_HELP[a.id];
  return h && h.demo_use ? {title: "Demo dataset", sections: [
    {items: h.demo_use},
    {heading: "The list", items: RL_DEMO_HELP_COMMON}]} : null;
}
// Algorithm help (panel spec); a function so the hyper-parameter rows show the values at the time the "?" is clicked
function rlAlgoHelpSpec(a) {
  const h = RL_ALGO_HELP[a.id];
  if (!h) return null;
  return () => ({title: `${a.label || a.id} · algorithm`, sections: [
    {items: h.summary},
    {items: [{key: "Fine-tunes the base?", value: h.finetunes_base ? "{warn:Yes}: the base policy's weights are updated." : "{ok:No}: the base policy's weights stay frozen."},
             {key: "Needs", value: h.needs},
             {key: "Pick it when", value: h.pick_when}]},
    {heading: "Main hyper-parameters", items: rlHparamRows(a).map((r) => ({key: r.label, value: r.value, note: [r.note, r.recipe ? "recipe" : ""].filter(Boolean).join(" · ")}))},
    {heading: "Read more", items: h.read_more || []}]});
}
// The selected algorithm's main hyper-parameters: the current form values (what the launch body sends), else the
// recipe's fixed value; keys the recipe does not have are skipped.
// One very short note per hyper-parameter (shown in the details block and the help panel).
const RL_HPARAM_NOTES = {
  "dice.batch_size": "transitions per update", "dice.gradient_steps": "updates per episode", "dice.actor_lr": "residual actor step size",
  "dice.critic_lr": "critic step size", "dice.num_exploration_samples": "base samples ranked per chunk (K)",
  "dice.expert_ratio_start": "demo share in batches, start", "dice.expert_ratio_end": "demo share in batches, end",
  "dice.gamma": "reward discount", "dice.tau": "target-net update rate", "dice.replay_flow_warmup_steps": "base-only steps before learning",
  "dice.critic_ensemble_size": "number of critics", "dice.expert_demos": "demo episodes loaded",
  "dice.demo_bc_weight": "pull toward demos", "dice.demo_bc_pretrain_steps": "demo pretraining steps",
  "dice.transition_pretrain_steps": "critic pretraining steps", "dice.flowrev_alpha_anneal_steps": "steering-head anneal length",
  "dice.flowrev_expert_frac_anneal_successes": "successes before demo share drops", "dice.flowrev_demo_pretrain": "pretrain head on demos",
  "dice.residual_max_norm": "max residual size", "dice.residual_l2_weight": "penalty on residual size", "dice.bc_loss_weight": "BC loss weight",
  "dsrl.batch_size": "transitions per update", "dsrl.gradient_steps": "updates per episode", "dsrl.actor_lr": "latent policy step size",
  "dsrl.critic_lr": "critic step size", "dsrl.noise_action_bound": "latent range", "dsrl.initial_rollout_steps": "base-only warm-up steps",
  "dsrl.gamma": "reward discount", "dsrl.tau": "target-net update rate", "dsrl.critic_ensemble_size": "number of critics",
  "dsrl.noise_dim": "latent size", "dsrl.action_exec_len": "chunk steps executed",
  "online_algorithm.batch_size": "SAC batch size", "online_algorithm.learning_starts": "steps before SAC updates",
  "online_algorithm.actor_optimizer_lr": "SAC actor step size", "online_algorithm.critic_optimizer_lr": "SAC critic step size",
  "online_algorithm.gamma": "SAC discount", "online_algorithm.tau": "SAC target update rate", "online_algorithm.num_critics": "SAC critics",
};
function rlHparamRows(a) {
  const h = a && RL_ALGO_HELP[a.id];
  if (!h) return [];
  const specs = [...(a.params || []), ...(a.advanced || [])];
  const fixed = Object.fromEntries((a.fixed_params || []).map((f) => [f.key, f.value]));
  return h.hparams.map((key) => {
    const ctl = document.querySelector(`.rl-p[data-path="${key}"]`);
    const spec = specs.find((p) => p.path === key);
    const val = ctl ? (ctl.type === "checkbox" ? (ctl.checked ? "on" : "off") : ctl.value) : fixed[key];
    if (val == null || val === "") return null;
    return {label: spec ? spec.label : key.replace(/^(dice|dsrl|online_algorithm)\./, "").replace(/_/g, " "), value: val, recipe: !ctl,
            note: RL_HPARAM_NOTES[key] || ""};
  }).filter(Boolean);
}
// "Main hyper-parameters" details below the selector; re-rendered on algorithm change and on edits.
function renderRLHparams() {
  const box = $("#rl-hparams"); if (!box) return;
  const a = rlState.algos.find((x) => x.id === rlState.algoId);
  const rows = rlHparamRows(a).map((r) =>
    `<div><span class="hist-core-k">${esc(r.label)}</span><span class="mono">${esc(r.value)}</span>${r.note ? ` <span class="subtle">${esc(r.note)}</span>` : ""}${r.recipe ? ` <span class="subtle">· recipe</span>` : ""}</div>`).join("");
  setHtmlKeepDetails(box, rows ? `<details class="rl-hparams" data-keep="rl-hparams"><summary>Main hyper-parameters</summary><div class="hist-core rl-hparams-rows">${rows}</div></details>` : "");
}
function selectAlgo(id) {
  const a = rlState.algos.find((x) => x.id === id);
  rlState.algoId = id;
  if (!a) return;
  // no prose description (the catalog blurbs were wrong for the deployed recipes — the fixed-params list
  // below IS the recipe); only a loud refusal when this algorithm cannot run over the selected base's family
  $("#rl-algo-refusal").innerHTML = a.supported === false
    ? `<div class="bad-hint">${esc(a.unsupported_reason || "not supported for this base")}</div>` : "";
  // Keep the side panel short: the core knobs (batch, gradient steps, learning rates) stay visible; every other
  // catalog param (best-of-K candidates, expert-mix anneal, …) goes under Advanced. Same controls, same submit.
  const isCore = (p) => /batch|gradient steps|\bLR\b|learning rate/i.test(p.label || p.path || "");
  const core = (a.params || []).filter(isCore), extra = (a.params || []).filter((p) => !isCore(p));
  $("#rl-params").innerHTML = core.map(paramControl).join("");
  const adv = [...extra, ...(a.advanced || [])];
  $("#rl-adv").style.display = "";
  $("#rl-adv-params").innerHTML = adv.map(paramControl).join("");
  // Fixed algorithm-specific hparams: the recipe overrides baked into this variant that the operator
  // does NOT edit (everything editable is a knob above). Shown read-only so the run is fully legible.
  const fixed = a.fixed_params || [];
  $("#rl-fixed-group").style.display = fixed.length ? "" : "none";
  $("#rl-fixed").innerHTML = fixed.map((f) =>
    `<div class="rl-fixed-row"><code class="mono tiny">${esc(f.key)}</code><span class="rl-fixed-val mono tiny">${esc(f.value)}</span></div>`
  ).join("");
  const hb = $("#rl-algo-help"); if (hb) { const s = rlAlgoHelpSpec(a); hb.innerHTML = s ? ui.help(s) : ""; }
  const dh = $("#rl-ds-help"); if (dh) { const s = rlDemoHelpSpec(a); dh.innerHTML = s ? ui.help(s) : ""; }
  renderRLHparams();
  // dataset picker: the DICE family mixes expert demos (RLPD) and needs the base's feature HDF5
  $("#rl-dataset-field").style.display = a.needs_dataset ? "" : "none";
  if (a.needs_dataset) loadRLDatasets();
  const start = $("#rl-start");
  start.disabled = a.supported === false;
  start.textContent = "⚡ Start RL run";
  start.title = a.supported === false ? (a.unsupported_reason || "") : "";
}

// Load expert-demo datasets from S3 (with local-parity status) and populate the picker; a station
// without S3 access gets the locally staged cache (the status line says so).
async function loadRLDatasets(force) {
  const status = $("#rl-dataset-status");
  if (rlState.datasets.length && !force) { renderRLDatasets(); return; }
  if (status) status.textContent = "loading…";
  try {
    const d = await jget("/datasets");
    rlState.datasets = d.datasets || [];
    // where the list came from — kept on every later status line (the picker re-renders per base)
    rlState.datasetsNote = d.source === "local"
      // S3 could not be listed (stations have no AWS identity): these are the HDF5s staged on this machine.
      ? `${rlState.datasets.length} staged locally <span class="bad-hint" title="${esc(d.s3_error || "")}">(S3 unavailable, showing the local cache only)</span>`
      : (rlState.datasets.length
          ? `${rlState.datasets.filter((x) => x.origin === "yamdata").length} yam-data · ${rlState.datasets.filter((x) => x.origin !== "yamdata").length} manual`
          : `none found`)
        + (d.registry_error ? ` <span class="subtle" title="${esc(d.registry_error)}">(registry unavailable, names from S3 paths)</span>` : "");
    status.innerHTML = rlState.datasetsNote;
  } catch (e) {
    rlState.datasets = [];
    rlState.datasetsNote = `<span class="bad-hint">S3 error: ${e.message}</span>`;
    status.innerHTML = rlState.datasetsNote;
  }
  renderRLDatasets();
}

// ONE feature set per (base, task): the server resolves the set built for this checkpoint (narrowed by the task);
// when there is none the operator builds it on Puget from the base's own training demos (feature sets are built for
// ONE base checkpoint; the learner refuses any other).
async function renderRLDatasets() {
  const line = $("#rl-dataset-line"), status = $("#rl-dataset-status");
  if (!line) return;
  const list = rlState.datasets.filter((d) => d.kind === "image");
  const prompt = $("#rl-prompt") ? $("#rl-prompt").value : "";
  let r;
  try {
    r = await jpostbody("/rl/datasets/resolve", { base: rlState.base || {}, datasets: list, task: rlState.rubricTask || null, prompt });
  } catch (e) {
    line.innerHTML = `<span class="bad-hint">could not resolve the demo dataset: ${esc(e.message)}</span>`; return;
  }
  rlState.ranked = { datasets: r.dataset ? [r.dataset] : [], default_rel: r.dataset ? r.dataset.rel : null, hint: r.hint, n_exact: r.n_match };
  if (r.missing) {
    rlState.datasetRel = null; rlState.datasetLocalPath = null;
    const b = rlState.base || {};
    line.innerHTML = `<div class="rl-ds-row"><span class="bad-hint">none built for ${esc(b.run || "this base")}${b.ckpt_step ? ` @ ${esc(b.ckpt_step)}` : ""}</span></div>
      <div class="rl-ds-row subtle">Build it offline on a GPU box (rfm_rl <code>make_pi05_yam_feature_dataset</code>, ~3 min per demo); it appears here once it is on S3.</div>`;
    status.innerHTML = /error|unavailable/i.test(rlState.datasetsNote || "") ? rlState.datasetsNote : "";
    return;
  }
  const d = r.dataset;
  line.innerHTML = `<div class="rl-ds-row"><b title="${esc(d.rel)}">${esc(d.label || d.name)}</b></div>
    <div class="rl-ds-row"><span class="hist-core-k">Built for</span><span>${esc(d.match.built_on)}${d.demos != null ? ` · ${d.demos} demos` : ""}${r.n_match > 1 ? ` <span class="subtle">(${r.n_match} sets for this checkpoint; newest used)</span>` : ""}</span></div>`;
  selectDataset(d.rel);
}

// Why the picked set is (or is not) the right one for this base: exact match → plain; anything else → loud.
function datasetMatchNote(d) {
  const m = (d && d.match) || {};
  if (!m.group) return "";
  if (m.group === "exact") {
    const n = (rlState.ranked && rlState.ranked.n_exact) || 0;
    return ` · ${esc(m.reason)}${n > 1 ? ` <span class="subtle">(${n} sets built for this checkpoint; pick the one for your task)</span>` : ""}`;
  }
  return ` · <span class="bad-hint">${esc(m.reason)}</span>`;
}

// On select: download-on-select (idempotent — the endpoint skips the transfer if already in local
// parity) and store the returned local_path, which the Start gate requires for DICE/EXPO.
async function selectDataset(rel) {
  rlState.datasetRel = rel || null;
  rlState.datasetLocalPath = null;
  const status = $("#rl-dataset-status");
  const ranked = (rlState.ranked && rlState.ranked.datasets) || [];
  const d = ranked.find((x) => x.rel === rel) || rlState.datasets.find((x) => x.rel === rel);
  if (!d) {
    if (!rel) status.innerHTML = `${rlState.datasetsNote ? rlState.datasetsNote + " · " : ""}<span class="bad-hint">${(rlState.ranked && rlState.ranked.hint) || "no feature set selected"}</span>`;
    return;
  }
  status.textContent = d.synced ? `resolving cached ${d.name}…` : `downloading ${d.name}…`;
  try {
    const r = await jpostbody("/datasets/download", { rel });
    rlState.datasetLocalPath = r.local_path;
    d.synced = true; d.local = true; d.local_size = r.size;
    const raw = rlState.datasets.find((x) => x.rel === rel);
    if (raw) { raw.synced = true; raw.local = true; raw.local_size = r.size; }
    const got = r.skipped ? `✓ on this station · ${(r.size / 1e6).toFixed(0)} MB` : `✓ downloaded · ${(r.size / 1e6).toFixed(0)} MB`;
    const note = /error|unavailable/i.test(rlState.datasetsNote || "") ? ` <span class="subtle">· ${rlState.datasetsNote}</span>` : "";
    status.innerHTML = `<span title="${esc(r.local_path || "")}">${got}</span>${datasetMatchNote(d)}${note}`;
  } catch (e) { status.innerHTML = `<span class="bad-hint">download failed: ${e.message}</span>${datasetMatchNote(d)}`; }
}

// Collect the param controls into { path: value } (only from the active algo's forms).
function collectRLParams() {
  const out = {};
  document.querySelectorAll("#rl-params .rl-p, #rl-adv-params .rl-p").forEach((el) => {
    const path = el.dataset.path, t = el.dataset.ptype;
    let v;
    if (t === "bool") v = el.checked;
    else if (t === "int") { v = parseInt(el.value, 10); if (Number.isNaN(v)) return; }
    else if (t === "float") { v = parseFloat(el.value); if (Number.isNaN(v)) return; }
    else v = el.value;
    out[path] = v;
  });
  return out;
}

// The single registry task a base was trained on (server-side `single_task` from the lineage), else null.
function rlBaseSingleTask(b) {
  if (!b) return null;
  if (b.single_task) return b.single_task;
  const tasks = (b.trained_tasks || []).map((t) => t && t.task).filter((t) => t && t !== "?");
  const nInstr = (b.instruction_options || []).filter((o) => o && o.source === "training").length;
  return (tasks.length === 1 && nInstr <= 1 && !b.multitask) ? tasks[0] : null;
}

// A NEW single-task base seeds the prompt (its training instruction — the same string the Vibe tab pre-fills) and the
// rubric (the rubric named after that task, when one exists).
async function applyRLBaseDefaults(b) {
  const single = rlBaseSingleTask(b);
  const fld = $("#rl-prompt");
  if (fld && (!fld.value || rlState.promptAuto)) {
    // the instruction chosen on the model card wins (multitask bases have several; the operator picked one there);
    // else a single-task base's training instruction; a multitask base without a card pick stays empty
    const instr = (b.card_prompt || "").trim()
      || (single ? (b.task_instruction || ((b.instruction_options || []).find((o) => o && o.instruction) || {}).instruction || "") : "");
    fld.value = instr;
    rlState.promptAuto = !!instr;
  }
  // a rubric WE chose for the previous base must not follow the operator to this one
  if (rlState.rubricAuto) { rlState.rubricTask = ""; rlState.rubricAuto = false; }
  if (single && window.Rubric && !rlState.rubricTask) {
    let t = null;
    try { t = await Rubric.suggest(single); } catch { t = null; }
    if (!t && b.task_instruction) { try { t = await Rubric.suggest(b.task_instruction); } catch { t = null; } }
    if (t) { rlState.rubricTask = t; rlState.rubricAuto = true; }
  }
  const sel = $("#rl-rubric-pick .rub-pick");
  if (sel) sel.value = rlState.rubricTask || "";
}

// Header context chip (right-aligned). Left empty during rollouts — the user does not want the
// checkpoint name on the top strip while a vibe/RL run is active.
function setHdrContext(text) {
  const el = $("#hdr-context"); if (!el) return;
  el.textContent = text || ""; el.classList.toggle("hidden", !text);
}

function enterRL() {
  const b = rlState.base;
  setHdrContext("");   // no checkpoint on the top strip during an RL run
  const key = b ? `${b.run}@${b.ckpt_step || ""}|${b.local_path || ""}` : null;
  const changed = key !== rlState.baseKey;
  rlState.baseKey = key;
  const seed = (b && changed) ? applyRLBaseDefaults(b) : Promise.resolve();
  // family-resolved algos (re-fetched when the family changed; re-ranks the feature sets otherwise) — after
  // the prompt is seeded, since the ranking uses it to break ties between same-checkpoint sets
  seed.then(() => loadRLAlgos());
  refreshRL();
  if (!rlState.pollTimer) rlState.pollTimer = setInterval(refreshRL, 1500);
}
for (const id of ["rl-params", "rl-adv-params"]) { const el = $("#" + id); if (el) el.addEventListener("input", renderRLHparams); }
// the prompt breaks ties among feature sets built for the same checkpoint (multitask base): re-rank on change
if ($("#rl-prompt")) $("#rl-prompt").addEventListener("change", () => {
  rlState.promptAuto = false;
  if ($("#rl-dataset-field").style.display !== "none" && rlState.datasets.length) renderRLDatasets();
});
function stopRLPoll() {
  if (rlState.pollTimer) { clearInterval(rlState.pollTimer); rlState.pollTimer = null; }
  fmUnsubscribe("#rl-fm");   // the shared FM poller stops when no view is showing a strip
  // Release the live camera streams too, symmetric with leaveVibe: otherwise the RL grid keeps loading behind the hidden
  // view and starves the next view's streams (~6-conn/host limit).
  const grid = $("#rl-cam-grid");
  if (grid && grid.childElementCount) { releaseStreamImgs(grid); grid.innerHTML = ""; }
}
async function refreshRL() {
  if (!rlState.rubricPickerInit && $("#rl-rubric-pick") && window.Rubric) {
    rlState.rubricPickerInit = true;
    Rubric.picker($("#rl-rubric-pick"), { value: rlState.rubricTask || "", onChange: (v) => { rlState.rubricTask = v; rlState.rubricAuto = false; } })
      .then(async () => {   // pre-select from the prompt when nothing is chosen yet
        const cur = $("#rl-rubric-pick .rub-pick");
        if (cur && rlState.rubricTask) cur.value = rlState.rubricTask;   // the base's default may have landed while the list loaded
        if (!rlState.rubricTask && $("#rl-prompt") && $("#rl-prompt").value) {
          const t = await Rubric.suggest($("#rl-prompt").value).catch(() => null);
          if (t) { rlState.rubricTask = t; rlState.rubricAuto = true; const sel = $("#rl-rubric-pick .rub-pick"); if (sel) sel.value = t; }
        }
      }).catch(() => { rlState.rubricPickerInit = false; });
  }
  let s = null;
  try { s = await jget("/rl/poll"); } catch { /* endpoint may not exist yet */ }
  const dash = $("#rl-dash");
  if (!s || !s.available) {
    activeRuns.rl = false;     // no session → not active for the tab-exit guard
    // Build the idle view ONCE (keyed by base) — rewriting innerHTML every poll destroyed the FM strip + its canvas
    // every 1.5 s (visible flicker / "stale" values between polls). Rebuild only when the base changed.
    const idleKey = "idle|" + (rlState.base ? rlState.base.label : "");
    if (dash.dataset.built === "1" || dash.dataset.idleKey !== idleKey) {
    dash.dataset.built = "";   // idle view replaces the shell → force a rebuild on next run
    dash.dataset.idleKey = idleKey;
    dash.innerHTML = rlState.base
      ? `<div class="reg-card"><h2>RL fine-tune</h2><p class="subtle" id="rl-backend-note"></p></div>`
      : `<div class="empty">Select a base policy (Models → ⚡ RL).</div>`;
    dash.insertAdjacentHTML("beforeend", `<div id="rl-fm"></div>`);
    }
    fmSubscribe("#rl-fm");
    return;
  }
  renderRLDash(s);
}
// Append the latest scalar sample to the run's history (one point per env_steps value).
function pushRLHistory(s) {
  if (s.env_steps == null) return;
  const h = rlState.history;
  const last = h[h.length - 1];
  // n_success is the cumulative successful-trajectory count; the poll payload names it either `n_success` or
  // `successful_trajectories` — accept both.
  const _carry = (v, key) => (v != null ? v : (last ? last[key] : null));
  const pt = { x: s.env_steps, success_rate: s.success_rate,
               reward_mean: _carry(s.reward_mean, "reward_mean"),
               ep_length: _carry(s.ep_length, "ep_length"), buffer: s.buffer, ep_ret: s.ep_ret,
               n_success: s.n_success != null ? s.n_success : s.successful_trajectories };
  if (last && last.x === s.env_steps) h[h.length - 1] = pt;   // same step: refresh in place
  else if (!last || s.env_steps > last.x) h.push(pt);         // advanced: new point
  // periodic eval points, distinct from training success — one per eval block (keyed by the train
  // episode it ran at) so the success plot can overlay eval markers on the training curve.
  if (s.eval_success_rate != null && s.eval_at_train_episode != null
      && s.eval_at_train_episode !== rlState._lastEvalEp) {
    rlState._lastEvalEp = s.eval_at_train_episode;
    (rlState.evalHistory = rlState.evalHistory || []).push({ x: s.env_steps, y: s.eval_success_rate });
  }
}

// small colour helpers so a metric hue can be derived from the theme vars without hardcoding a
// clashing colour: "#rrggbb" → {r,g,b}, a translucent rgba(), and a linear blend of two hexes.
function _hex2rgb(h) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec((h || "").trim());
  return m ? { r: parseInt(m[1], 16), g: parseInt(m[2], 16), b: parseInt(m[3], 16) } : { r: 110, g: 168, b: 254 };
}
function _rgba(h, a) { const c = _hex2rgb(h); return `rgba(${c.r},${c.g},${c.b},${a})`; }
function _mixHex(h1, h2, t) {
  const a = _hex2rgb(h1), b = _hex2rgb(h2), c = (k) => Math.round(a[k] + (b[k] - a[k]) * t);
  return `#${[c("r"), c("g"), c("b")].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}
// compact number: 1.2M / 3.4k / 42 / 0.37 — used for both axes so long env-step counts stay legible
function _abbr(v) {
  const a = Math.abs(v);
  return a >= 1e6 ? (v / 1e6).toFixed(a % 1e6 ? 1 : 0) + "M"
    : a >= 1e3 ? (v / 1e3).toFixed(a % 1e3 ? 1 : 0) + "k"
    : (Number.isInteger(v) ? String(v) : v.toFixed(2));
}
// Dependency-free canvas line+area plot. `pts` = [{x, y}] (nulls filtered).
function drawLinePlot(canvas, pts, { title, color, asPct, overlay, unit }) {
  const cs = getComputedStyle(document.documentElement);
  const cText = (cs.getPropertyValue("--text") || "#e6e6e6").trim();
  const cSub = (cs.getPropertyValue("--subtle") || "#8a94a6").trim();
  const cBorder = (cs.getPropertyValue("--border") || "#2a2f3a").trim();
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth || 420, H = canvas.clientHeight || 220;
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const padL = 48, padR = 14, padT = 24, padB = 28;
  const pw = W - padL - padR, ph = H - padT - padB;
  // title (left) + current-value readout (right, in the series colour)
  ctx.fillStyle = cText; ctx.font = "600 12px system-ui, sans-serif"; ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
  ctx.fillText(title, padL, 15);
  const data = pts.filter((p) => p.y != null && isFinite(p.y) && p.x != null && isFinite(p.x));
  if (data.length) {
    const lastY = data[data.length - 1].y;
    ctx.fillStyle = color; ctx.textAlign = "right"; ctx.font = "600 12px system-ui, sans-serif";
    ctx.fillText(asPct ? Math.round(lastY * 100) + "%" : _abbr(lastY) + (unit || ""), padL + pw, 15);
  }
  // frame
  ctx.strokeStyle = cBorder; ctx.globalAlpha = 0.7; ctx.lineWidth = 1;
  ctx.strokeRect(padL + 0.5, padT + 0.5, pw, ph); ctx.globalAlpha = 1;
  if (!data.length) {
    ctx.fillStyle = cSub; ctx.font = "12px system-ui, sans-serif"; ctx.textAlign = "center";
    ctx.fillText("waiting for data…", padL + pw / 2, padT + ph / 2);
    return;
  }
  const xs = data.map((p) => p.x), ys = data.map((p) => p.y);
  let xMin = Math.min(...xs), xMax = Math.max(...xs);
  if (xMin === xMax) { xMin -= 1; xMax += 1; }   // single point → give the x-axis width
  let yMin, yMax;
  if (asPct) { yMin = 0; yMax = 1; }
  else {
    yMin = Math.min(...ys); yMax = Math.max(...ys);
    if (yMin === yMax) { const d = Math.abs(yMin) || 1; yMin -= d * 0.5; yMax += d * 0.5; }
    const pad = (yMax - yMin) * 0.1; yMin -= pad; yMax += pad;
  }
  const sx = (x) => padL + ((x - xMin) / (xMax - xMin)) * pw;
  const sy = (y) => padT + ph - ((y - yMin) / (yMax - yMin)) * ph;
  // y gridlines + labels (3)
  ctx.textAlign = "right"; ctx.font = "10px system-ui, sans-serif";
  for (let i = 0; i <= 2; i++) {
    const yv = yMin + (i / 2) * (yMax - yMin), py = sy(yv);
    ctx.strokeStyle = cBorder; ctx.globalAlpha = 0.35;
    ctx.beginPath(); ctx.moveTo(padL, py + 0.5); ctx.lineTo(padL + pw, py + 0.5); ctx.stroke();
    ctx.globalAlpha = 1; ctx.fillStyle = cSub;
    ctx.fillText(asPct ? Math.round(yv * 100) + "%" : _abbr(yv), padL - 5, py + 3);
  }
  // x labels (min / max env steps, abbreviated)
  ctx.textAlign = "left"; ctx.fillStyle = cSub;
  ctx.fillText(_abbr(xMin), padL, H - 8);
  ctx.textAlign = "right"; ctx.fillText(_abbr(xMax), padL + pw, H - 8);
  ctx.textAlign = "center"; ctx.fillText("env steps", padL + pw / 2, H - 8);
  // area fill under the line (soft vertical gradient from the metric colour to transparent)
  const grad = ctx.createLinearGradient(0, padT, 0, padT + ph);
  grad.addColorStop(0, _rgba(color, 0.22)); grad.addColorStop(1, _rgba(color, 0.01));
  ctx.beginPath();
  data.forEach((p, i) => { const X = sx(p.x), Y = sy(p.y); i ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y); });
  ctx.lineTo(sx(data[data.length - 1].x), padT + ph); ctx.lineTo(sx(data[0].x), padT + ph); ctx.closePath();
  ctx.fillStyle = grad; ctx.fill();
  // line
  ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.lineJoin = "round"; ctx.lineCap = "round";
  ctx.beginPath();
  data.forEach((p, i) => { const X = sx(p.x), Y = sy(p.y); i ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y); });
  ctx.stroke();
  // last-point marker (filled dot + soft surface ring so it reads as the current value)
  const lp = data[data.length - 1], lx = sx(lp.x), ly = sy(lp.y);
  ctx.beginPath(); ctx.arc(lx, ly, 3.5, 0, 7); ctx.fillStyle = color; ctx.fill();
  ctx.lineWidth = 1.5; ctx.strokeStyle = _rgba(color, 0.35); ctx.beginPath(); ctx.arc(lx, ly, 5.5, 0, 7); ctx.stroke();
  // overlay series (e.g. periodic eval) — hollow diamonds so they read as distinct from the line
  if (overlay && overlay.length) {
    ctx.strokeStyle = cText; ctx.lineWidth = 1.5;
    overlay.filter((p) => p.y != null && isFinite(p.y) && p.x >= xMin && p.x <= xMax)
      .forEach((p) => { const X = sx(p.x), Y = sy(p.y); ctx.beginPath();
        ctx.moveTo(X, Y - 4); ctx.lineTo(X + 4, Y); ctx.lineTo(X, Y + 4); ctx.lineTo(X - 4, Y);
        ctx.closePath(); ctx.stroke(); });
  }
}

function drawRLPlots() {
  const cs = getComputedStyle(document.documentElement);
  const accent = (cs.getPropertyValue("--accent") || "#5b9dff").trim();
  const ok = (cs.getPropertyValue("--ok") || "#4ade80").trim();
  const warn = (cs.getPropertyValue("--warn") || "#fbbf24").trim();
  const text = (cs.getPropertyValue("--text") || "#e8edf4").trim();
  // cohesive palette from the theme vars; two derived tints keep buffer/n_success distinct without
  // touching the reserved --danger status hue.
  const cBuffer = _mixHex(accent, text, 0.35);   // muted cool slate — "capacity" feel
  const cNsucc = _mixHex(ok, accent, 0.5);        // teal — success family, distinct from success-rate green
  const cEpret = _mixHex(accent, warn, 0.5);      // amber-blue — cumulative-reward sibling of reward mean
  const H = rlState.history;
  const plot = (sel, key, opts) => { const c = $(sel); if (c) drawLinePlot(c, H.map((p) => ({ x: p.x, y: p[key] })), opts); };
  const cS = $("#rl-plot-success");
  if (cS) drawLinePlot(cS, H.map((p) => ({ x: p.x, y: p.success_rate })),
    { title: "success rate  (◇ eval)", color: ok, asPct: true, overlay: rlState.evalHistory });
  plot("#rl-plot-reward", "reward_mean", { title: "reward mean", color: accent });
  plot("#rl-plot-epret", "ep_ret", { title: "episode return", color: cEpret });
  plot("#rl-plot-eplen", "ep_length", { title: "episode length", color: warn });
  plot("#rl-plot-buffer", "buffer", { title: "buffer size", color: cBuffer });
  plot("#rl-plot-nsucc", "n_success", { title: "successful trajectories", color: cNsucc });
}

function renderRLDash(s) {
  const dash = $("#rl-dash");
  const epFrac = s.max_episodes ? Math.min(1, (s.episodes || 0) / s.max_episodes) : 0;
  pushRLHistory(s);
  // Build the STABLE shell only once (keyed by run) — rebuilding innerHTML every 1.5s poll destroyed the <pre> log +
  // reset its scroll to top (same bug the vibe log had).
  if (dash.dataset.built !== "1") {
    dash.innerHTML = `
      <!-- BAND 1 — sticky run header -->
      <div class="rl-hdr">
        <div class="rl-hdr-top">
          <div class="rl-hdr-title">RL fine-tune — <span id="rl-d-base"></span>
            <span id="rl-d-algo" class="chip"></span></div>
          <div class="rl-hdr-right">
            <span id="rl-mode-badge" class="rl-mode hold hidden" title="Who is driving the arm right now"></span>
            <span id="rl-d-status" class="chip">idle</span>
            <a id="rl-d-wandb" class="mono" target="_blank" rel="noopener" style="display:none;"
               title="Open this run on Weights & Biases">wandb run</a></div>
        </div>
        <div class="rl-hdr-lineage subtle mono">
          <span>Base <b id="rl-h-base">—</b></span><span class="rl-arrow">→</span>
          <span>Current <b id="rl-h-current">—</b></span>
          <span class="rl-hosts" id="rl-h-hosts">—</span>
          <span class="rl-stage mono subtle" id="rl-h-stage" title="training stage reported by the learner / rollout ([STAGE] log lines)">—</span>
        </div>
        <div class="rl-hdr-stats">
          <div class="rl-stat"><span id="rl-h-eps">—</span><label>episodes</label></div>
          <div class="rl-stat"><span id="rl-h-steps">—</span><label>env steps</label></div>
          <div class="rl-stat"><span id="rl-h-succ">—</span><label>success</label></div>
          <div class="rl-stat"><span id="rl-h-interv">—</span><label>intervention</label></div>
        </div>
        <div class="rl-prog"><div id="rl-d-progbar" class="rl-prog-bar" style="width:0%"></div></div>
        <div id="rl-d-proglbl" class="rl-prog-lbl subtle mono"></div>
      </div>

      <!-- BAND 2 — live robot. The per-episode numbers (episode / success / reward / policy version)
           live once in the sticky header tiles + progress label above; no duplicate live strip here. -->
      <div class="cfg-head" style="margin-top:0.4rem;">Live robot <span class="subtle" id="rl-cam-note"></span></div>
      <div id="rl-cam-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:6px;margin-bottom:0.4rem;"></div>
      <div id="rl-fm"></div>
      <div class="rl-pedal-legend hint">🦶 Pedal — <b>LEFT</b> = start / continue · <b>MIDDLE</b> = <span class="v-succ-t">success</span> · <b>RIGHT</b> = <span class="v-fail-t">failure</span></div>
      <div id="rl-d-verdict"></div>
      <div id="rl-d-rubric"></div>

      <!-- Logs — the two machines side by side: rollout at the arm (left), learner on Puget (right) -->
      <div class="rl-logs">
        <div class="rl-logpane">
          <div class="rl-logpane-h"><span>Rollout (station)</span>
            <a href="#" id="rl-log-dl" class="subtle">↓ full log</a></div>
          <pre id="rl-d-log" class="lp-log rl-logbox"></pre>
        </div>
        <div class="rl-logpane">
          <div class="rl-logpane-h"><span>Learner (Puget)</span>
            <a href="#" id="rl-learner-log-dl" class="subtle">↓ full log</a></div>
          <pre id="rl-d-learner-log" class="lp-log rl-logbox"></pre>
        </div>
      </div>

      <!-- BAND 3 — learning -->
      <div class="cfg-head">Learning</div>
      <div class="rl-plots">
        <canvas id="rl-plot-success" class="rl-plot"></canvas>
        <canvas id="rl-plot-reward" class="rl-plot"></canvas>
        <canvas id="rl-plot-epret" class="rl-plot"></canvas>
        <canvas id="rl-plot-eplen" class="rl-plot"></canvas>
        <canvas id="rl-plot-buffer" class="rl-plot"></canvas>
        <canvas id="rl-plot-nsucc" class="rl-plot"></canvas>
      </div>`;
    dash.dataset.built = "1"; dash.dataset.idleKey = "";
  }
  $("#rl-d-base").textContent = s.base_label || "";
  const algoEl = $("#rl-d-algo");
  algoEl.textContent = s.algorithm_label || ""; algoEl.style.display = s.algorithm_label ? "" : "none";
  const st = $("#rl-d-status"); st.textContent = s.status || "idle";
  st.classList.toggle("warn-chip", !!s.running);
  paintRLMode(s);
  // wandb link: poll() reads the url from the metrics file or the learner/rollout log (the learner owns
  // the run on the distributed path). Cleared whenever the server has none — never a previous run's url.
  const w = $("#rl-d-wandb");
  if (s.wandb_url) {
    if (w.href !== s.wandb_url) w.href = s.wandb_url;
    const rid = s.wandb_run_id || (s.wandb_url.split("/runs/")[1] || "").split(/[/?]/)[0];
    w.textContent = "wandb run" + (rid ? " " + rid : "") + " ↗";
    w.style.display = "";
  } else { w.style.display = "none"; w.removeAttribute("href"); w.textContent = "wandb run"; }
  $("#rl-d-progbar").style.width = Math.round(epFrac * 100) + "%";
  const _pct = (v) => (v != null ? Math.round(v * 100) + "%" : "—");
  const _num = (v) => (v != null ? Number(v).toLocaleString() : "—");
  const _set = (sel, v) => { const e = $(sel); if (e) e.textContent = v; };
  const _isAsync = !!s.async || (s.learner_log_tail != null && s.learner_log_tail !== "");
  // Progress label under the bar = the episode fraction (which the bar tracks) plus the two learning scalars that aren't
  // in the header tiles (eval success, critic loss).
  $("#rl-d-proglbl").textContent =
    `episode ${s.episodes || 0}/${s.max_episodes || "?"}`
    + (s.eval_success_rate != null ? ` · eval ${_pct(s.eval_success_rate)}` : "")
    + (s.critic_loss != null ? ` · critic loss ${s.critic_loss.toFixed(3)}` : "");

  // sticky header stats — read what poll() provides; "—" for fields not emitted yet (Phase 2 wires
  // policy version / lag / intervention rate). policy_version etc. are optional so this fills in later.
  _set("#rl-h-base", s.base_label || "—");
  _set("#rl-h-current", s.policy_version != null ? "policy v" + s.policy_version : "—");
  // Actual station this run is on (learner is always Puget), not a hardcoded "Russet". Prefer the
  // poll-reported host, fall back to the connected/selected station in the UI.
  const _stn = s.station || s.host || state.station || state.pickStation || "station";
  const _stnCap = _stn.charAt(0).toUpperCase() + _stn.slice(1);
  _set("#rl-h-hosts", _isAsync ? `${_stnCap} ↔ Puget` : _stnCap);
  // training stage badge: what each side says it is doing (pretraining Q / actor, online RL, awaiting verdict, ...)
  const _stg = s.stage || {};
  const _stgTxt = (r) => (r && r.name) ? r.name : "—";
  const stageEl = $("#rl-h-stage");
  if (stageEl) {
    stageEl.textContent = (s.running || _stg.learner || _stg.rollout)
      ? `learner: ${_stgTxt(_stg.learner)} · rollout: ${_stgTxt(_stg.rollout)}` : "—";
    stageEl.title = [["learner", _stg.learner], ["rollout", _stg.rollout]]
      .filter(([, r]) => r && r.name).map(([k, r]) => `${k}: ${r.name}${r.detail ? " — " + r.detail : ""}`).join("\n")
      || "training stage reported by the learner / rollout ([STAGE] log lines)";
  }
  _set("#rl-h-eps", `${s.episodes ?? "—"}${s.max_episodes ? "/" + s.max_episodes : ""}`);
  _set("#rl-h-steps", _num(s.env_steps));
  _set("#rl-h-succ", _pct(s.success_rate));
  _set("#rl-h-interv", s.intervention_rate != null ? _pct(s.intervention_rate) : "—");

  // Episode-boundary phase machine: "verdict" → score the outcome; "start" → reset scene + explicit START gate before
  // the next episode. Only (re)build on a phase/episode change so clicks aren't lost mid-poll.
  const vwrap = $("#rl-d-verdict");
  const rlPhase = s.phase || (s.awaiting_start ? "start" : (s.awaiting_verdict ? "verdict" : "running"));
  // operator-reward runs: a foot-pedal verdict ended the episode on the arm and the env goes straight to the START gate
  // (no verdict phase).
  const pend = ((rlPhase === "running" || rlPhase === "start") && s.pedal_score_pending) ? s.pedal_score_pending : null;
  const pendKey = pend ? "score:" + String(pend.episode) + ":" + String(pend.ts) : "";
  const wantKey = (rlPhase === "verdict" || rlPhase === "start") ? rlPhase + ":" + String(s.episodes) + ":" + (s.pedal_verdict || "") + ":" + pendKey
                : pendKey;
  const pedalScorePanel = (el) => Rubric.verdictPanel(el, {
    task: s.rubric_task || "", allowReset: false,
    preset: { verdict: pend.verdict, source: "pedal" },
    title: `Episode ${pend.episode} — pedal marked ${String(pend.verdict).toUpperCase()} (reward applied). Tick the steps reached to score it:`,
    onSubmit: (body) => rlScoreEpisode({ ...body, episode: pend.episode }),
  });
  if (vwrap.dataset.key !== wantKey) {
    vwrap.dataset.key = wantKey;
    vwrap.dataset.vlmSig = "";                 // clear applied-suggestion tracker on (re)build
    if (rlPhase === "verdict") {
      vwrap.innerHTML = `<div class="rl-verdict"></div>`;
      // checklist = partial credit recorded per episode; in rubric-reward runs the ticked steps ARE the reward.
      // A pedal press (rubric mode) proposed the verdict: prefill it, the operator confirms + ticks the steps.
      Rubric.verdictPanel(vwrap.querySelector(".rl-verdict"), {
        task: s.rubric_task || "", allowReset: true,
        preset: s.pedal_verdict ? { verdict: s.pedal_verdict, source: "pedal" } : null,
        title: `Episode ${s.episodes} ended${s.pedal_verdict ? ` — pedal says ${s.pedal_verdict.toUpperCase()}; confirm` : " — mark the outcome"}${s.rubric_task ? " + tick the steps reached" : ""}:`,
        // like the vibe side: a judge's grade confirmed as-is is "auto:vlm", a corrected one "auto:vlm+human"
        onSubmit: (body) => rlVerdict(s.pedal_verdict ? { ...body, source: "pedal" } : { ...body, source: vlmVerdictSource(vwrap, body) }),
      });
    } else if (rlPhase === "start") {
      // explicit continue gate: (pedal-scored episode's rubric, if owed) + reset-scene banner + a big START button
      vwrap.innerHTML = (pend ? `<div class="rl-verdict"></div>` : "") +
        `<div class="rl-reset-note">🔄 <b>Reset the scene</b> to its starting layout, then press <b>START</b> to continue. The next episode begins when you do (or hit the LEFT pedal).</div>`
        + `<button class="big-btn rl-start-btn" id="rl-start-btn">▶ START next episode</button>`;
      if (pend) pedalScorePanel(vwrap.querySelector(".rl-verdict"));
      const sb = vwrap.querySelector("#rl-start-btn");
      if (sb) sb.addEventListener("click", () => rlStart());
    } else if (pend) {
      vwrap.innerHTML = `<div class="rl-verdict"></div>`;
      pedalScorePanel(vwrap.querySelector(".rl-verdict"));
    } else if (rlPhase === "running" && rlState.lastBody && rlState.lastBody.intervention) {
      // live takeover control, shown only while the policy is executing (DAgger grab/return)
      const src = rlInterventionSource(s);
      const how = src === "leader"
        ? `<b>Leader arms</b>: press a leader <b>TOP trigger</b>, the LEFT foot pedal, this button, or <b>Enter</b>/<b>Space</b> — the leaders go limp and the arm follows the leader you grab (gripper tracks the trigger once it crosses the policy's grip). Same controls hand back; the policy eases in from where you left the arm.`
        : `<b>SpaceMouse</b>: this button, the LEFT foot pedal, or <b>Enter</b>/<b>Space</b> — then drive with the puck. Same controls hand back.`;
      vwrap.innerHTML =
        `<button class="big-btn rl-takeover-btn" id="rl-takeover-btn"></button>`
        + `<div class="hint">${how} Human-driven steps are recorded with control_source=human (HIL-SERL intervention buffer). MIDDLE/RIGHT pedal = Success/Failure ends the episode.</div>`;
      const tb = vwrap.querySelector("#rl-takeover-btn");
      if (tb) tb.addEventListener("click", () => rlToggleTakeover());
      _paintTakeoverBtn();
    } else {
      vwrap.innerHTML = "";
    }
  }
  // live-takeover keybind is active only while the policy is executing a takeover-enabled run
  rlState.canTakeover = (rlPhase === "running") && s.running
                        && !!(rlState.lastBody && rlState.lastBody.intervention);
  // VLM autoscore: prefill the verdict panel with the suggested verdict + subtask ticks when it arrives (may lag a few
  // polls behind the verdict phase).
  if (rlPhase === "verdict" && s.vlm_suggestion) {
    const sig = JSON.stringify(s.vlm_suggestion);
    if (vwrap.dataset.vlmSig !== sig
        && applyVlmSuggestion(vwrap.querySelector(".rl-verdict"), s.vlm_suggestion)) {
      vwrap.dataset.vlmSig = sig;
    }
  }
  // per-episode rubric credit so far (server aggregates episodes.jsonl against the run's rubric)
  const rwrap = $("#rl-d-rubric");
  if (rwrap) {
    const sig = JSON.stringify(s.rubric_summary || null);
    if (rwrap.dataset.sig !== sig) {
      rwrap.dataset.sig = sig;
      rwrap.innerHTML = s.rubric_summary ? `<div class="rl-rubric-sum">${Rubric.summaryTable(s.rubric_summary)}</div>` : "";
    }
  }
  // the two log panes: paint in place, preserving scroll (stick to bottom only if already near it —
  // the collect/vibe log contract) so a pane the operator scrolled keeps its position across the poll.
  const _paint = (el, txt, placeholder) => {
    if (!el) return;
    const html = txt ? ansiToHtml(txt) : `<span class="subtle">${placeholder}</span>`;
    if (el.dataset.raw === (txt || "")) return;          // unchanged window → no repaint, no scroll jump
    el.dataset.raw = txt || "";
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    el.innerHTML = html;
    if (atBottom) el.scrollTop = el.scrollHeight;
  };
  _paint($("#rl-d-log"), s.log_tail, s.running ? "waiting for the rollout…" : "(no rollout log)");
  _paint($("#rl-d-learner-log"), s.learner_log_tail,
         _isAsync ? (s.running ? "waiting for the Puget learner…" : "(no learner log)") : "(no learner in this run; the trainer runs on the station)");
  for (const [sel, path] of [["#rl-log-dl", "/rl/log"], ["#rl-learner-log-dl", "/rl/learner_log"]]) {
    const _dl = $(sel);
    if (_dl && !_dl.dataset.wired) { _dl.dataset.wired = "1"; _dl.addEventListener("click", (e) => { e.preventDefault(); window.open(api(path), "_blank"); }); }
  }
  drawRLPlots();
  fmSubscribe("#rl-fm");
  if (s.running) refreshRLCams();
  // Stop is available whenever a session EXISTS and is NOT terminal — so a run in ANY live/transient state
  // (starting/warmup/wired/blocked/running/…) can be force-stopped (kills trainer+server, ends wandb gracefully via
  // SIGINT).
  const TERMINAL = ["done", "stopped", "error"];
  const stoppable = s.available && !TERMINAL.includes(s.status);
  $("#rl-stop").classList.toggle("hidden", !stoppable);
  // Restart shows whenever there's a remembered run to re-launch (live OR just ended) so you can
  // cleanly re-run without fighting the overlap guard. Force-cleanup is ALWAYS available.
  const rr = $("#rl-restart"); if (rr) rr.classList.toggle("hidden", !rlState.lastBody);
  // an RL run that can still be stopped is "active" for the tab-exit guard (kill on close + warn)
  activeRuns.rl = stoppable;
}
// Live camera grid for the RL run: the YAM server relays its policy frames to /api/rollout/frame; we MJPEG-view them
// here (UI never opens the ZEDs).
async function refreshRLCams() {
  const grid = $("#rl-cam-grid");
  if (!grid) return;
  let d; try { d = await jget("/rollout/replay"); } catch { return; }
  const cams = (d.cameras || []).filter((c) => !stillTileKind(c));   // real cameras only: one stream each (see STILL_TILE_MS)
  $("#rl-cam-note").textContent = cams.length ? `(${cams.length} streaming)` : "(waiting for frames…)";
  // set unchanged AND same relay generation → keep streams alive; a new generation (new run) means the
  // old <img> streams are dead, so rebuild even though the camera set is identical
  const sameGen = d.generation == null || grid.dataset.gen === String(d.generation);
  if (grid.childElementCount === cams.length && sameGen) return;
  releaseStreamImgs(grid);
  if (d.generation != null) grid.dataset.gen = String(d.generation);
  grid.innerHTML = cams.map((c) => `
    <div style="position:relative;">
      <img src="${api(`/rollout/live_stream?camera=${encodeURIComponent(c)}&_=${Date.now()}`)}"
           alt="${c}" style="width:100%;background:#05070a;border:1px solid var(--border);border-radius:6px;aspect-ratio:4/3;object-fit:contain;">
      <span style="position:absolute;top:4px;left:6px;font-size:var(--fs-xs);background:rgba(0,0,0,.55);padding:1px 5px;border-radius:4px;">${c}</span>
    </div>`).join("");
}

// ---- Learned-reward ("FM") live progress: yam_reward/live/fm_monitor.py POSTs /api/rl/fm_progress at 2 Hz ----
const FM_COL = { progress: "#2a78d6", success: "#eb6834", thr: "#eb6834" };
const fmState = { thr: 0.65 };
function fmShell(host) {
  if (host.dataset.built === "1") return;
  const id = host.id;   // ids are suffixed by host so the RL dash and the vibe view can both show the strip
  host.innerHTML = `
    <div class="cfg-head" style="margin-top:0.4rem;">FM reward <span class="subtle" id="${id}-note">(learned progress / success, display only)</span></div>
    <div class="fm-strip" id="${id}-strip">
      <span style="min-width:220px;display:inline-flex;align-items:center;gap:8px;">Progress
        <span class="rl-prog" style="display:inline-block;width:140px;margin:0;vertical-align:middle;"><span id="${id}-bar" class="rl-prog-bar" style="display:block;width:0%;background:${FM_COL.progress}"></span></span>
        <b id="${id}-prog">—</b></span>
      <span>P(success) <b id="${id}-succ">—</b> <span class="subtle">thr <span id="${id}-thr">0.65</span></span> <span id="${id}-flag" class="chip" style="display:none;background:${FM_COL.success};color:#fff;">SUCCESS</span></span>
      <span>Step <b id="${id}-step">—</b></span>
      <span>Latency <b id="${id}-lat">—</b></span>
    </div>
    <canvas id="${id}-plot" class="rl-plot" style="width:100%;height:170px;"></canvas>`;
  host.dataset.built = "1";
}
function drawFmPlot(canvas, series) {
  const dpr = window.devicePixelRatio || 1, W = canvas.clientWidth || 600, H = canvas.clientHeight || 170;
  if (canvas.width !== W * dpr || canvas.height !== H * dpr) { canvas.width = W * dpr; canvas.height = H * dpr; }
  const ctx = canvas.getContext("2d"); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
  const cs = getComputedStyle(document.documentElement), ink2 = (cs.getPropertyValue("--muted") || "#8a8f98").trim(), grid = (cs.getPropertyValue("--border") || "#2a2f3a").trim();
  const L = 34, R = 10, T = 18, B = 20, pw = W - L - R, ph = H - T - B;
  const n = series.length, xmax = Math.max(1, n - 1);
  const X = (i) => L + pw * i / xmax, Y = (v) => T + ph * (1 - Math.max(0, Math.min(1, v)));
  ctx.font = "10px Inter, system-ui, sans-serif"; ctx.textBaseline = "middle";
  [0, 0.5, 1].forEach((g) => { ctx.strokeStyle = grid; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(L, Y(g)); ctx.lineTo(W - R, Y(g)); ctx.stroke();
    ctx.fillStyle = ink2; ctx.textAlign = "right"; ctx.fillText(g.toFixed(1), L - 5, Y(g)); });
  ctx.setLineDash([3, 3]); ctx.strokeStyle = FM_COL.thr; ctx.beginPath(); ctx.moveTo(L, Y(fmState.thr)); ctx.lineTo(W - R, Y(fmState.thr)); ctx.stroke(); ctx.setLineDash([]);
  const line = (key, col) => { ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.beginPath();
    series.forEach((p, i) => { const v = p[key]; if (v == null) return; i === 0 ? ctx.moveTo(X(i), Y(v)) : ctx.lineTo(X(i), Y(v)); }); ctx.stroke(); };
  line("progress", FM_COL.progress); line("success_prob", FM_COL.success);
  ctx.fillStyle = FM_COL.progress; ctx.fillRect(L + 4, T - 9, 12, 3); ctx.fillStyle = ink2; ctx.textAlign = "left"; ctx.fillText("progress", L + 20, T - 7);
  ctx.fillStyle = FM_COL.success; ctx.fillRect(L + 78, T - 9, 12, 3); ctx.fillStyle = ink2; ctx.fillText("P(success)", L + 94, T - 7);
  ctx.setLineDash([3, 3]); ctx.strokeStyle = FM_COL.thr; ctx.beginPath(); ctx.moveTo(L + 160, T - 7); ctx.lineTo(L + 172, T - 7); ctx.stroke(); ctx.setLineDash([]); ctx.fillStyle = ink2; ctx.fillText(`threshold ${fmState.thr}`, L + 176, T - 7);
  ctx.fillStyle = ink2; ctx.textAlign = "right"; ctx.fillText(`${n} steps · ${(n / 2).toFixed(0)} s @ 2 Hz`, W - R, H - B / 2);
}
// ONE shared poller for the FM strip.
const fmPoller = { hosts: new Set(), timer: null, seq: 0, applied: 0, last: null, inflight: false, debug: { polls: 0, renders: 0, dropped: 0 } };
function fmSubscribe(hostSel) {
  fmPoller.hosts.add(hostSel);
  if (!fmPoller.timer) { fmPoller.timer = setInterval(fmPoll, 500); fmPoll(); }   // 2 Hz, matching the monitor's post rate
  else if (fmPoller.last) fmRenderAll();                  // show the latest snapshot immediately on mount
}
function fmUnsubscribe(hostSel) {
  fmPoller.hosts.delete(hostSel);
  if (!fmPoller.hosts.size && fmPoller.timer) { clearInterval(fmPoller.timer); fmPoller.timer = null; }
}
// Wipe the previous session's FM progress curve at the start of a vibe/RL run: reset the server-side store, drop the
// shared poller's cached snapshot, and blank the mounted strip so the new session starts clean.
function fmClear(hostSel) {
  jpost("/fm_progress/reset").catch(() => {});
  fmPoller.last = null;
  const host = $(hostSel);
  if (host) { host.dataset.built = ""; host.innerHTML = ""; host.classList.remove("fm-stale"); }
}
async function fmPoll() {
  if (fmPoller.inflight) return;                          // never two requests in flight
  const seq = ++fmPoller.seq; fmPoller.inflight = true; fmPoller.debug.polls++;
  let d = null; try { d = await jget("/fm_progress?max_points=600"); } catch { d = null; } finally { fmPoller.inflight = false; }
  if (seq < fmPoller.applied) { fmPoller.debug.dropped++; return; }   // stale response overtaken by a newer one
  fmPoller.applied = seq; fmPoller.last = d;
  fmRenderAll();
}
function fmRenderAll() {
  for (const sel of [...fmPoller.hosts]) {
    const h = $(sel); if (!h) { fmPoller.hosts.delete(sel); continue; }
    try { fmRender(h, fmPoller.last); } catch (e) { console.warn("fm strip render failed for", sel, e); }   // one bad host never stalls the poller
  }
}
function fmRender(host, d) {
  const q = (suffix) => host.querySelector(`#${host.id}-${suffix}`);
  const set = (suffix, txt) => { const e = q(suffix); if (e) e.textContent = txt; };   // shells differ slightly per view; never throw on a missing span
  if (!d || !d.available) { if (host.dataset.built === "1") { set("note", "(waiting for the FM monitor…)"); host.classList.add("fm-stale"); } else { host.innerHTML = ""; } return; }
  fmShell(host); fmPoller.debug.renders++;
  const l = d.latest || {}, staleS = d.stale_s, stale = staleS != null && staleS > 3;
  host.classList.toggle("fm-stale", stale);
  set("note", stale ? `(stale: no update for ${Math.round(staleS)} s)` : "(live)");
  const bar = q("bar"); if (bar) bar.style.width = Math.round((l.progress || 0) * 100) + "%";
  set("prog", l.progress != null ? l.progress.toFixed(2) : "—");
  set("succ", l.success_prob != null ? l.success_prob.toFixed(2) : "—");
  set("step", l.step ?? "—");
  set("lat", l.latency_ms != null ? Math.round(l.latency_ms) + " ms" : "—");
  set("model", l.model || "");
  const s = d.series || [], k = s.length;
  const fired = !stale && k >= 2 && s[k - 1].success_prob >= fmState.thr && s[k - 2].success_prob >= fmState.thr;
  const flag = q("flag"); if (flag) flag.style.display = fired ? "" : "none";
  const c = q("plot"); if (c) drawFmPlot(c, s);
  let dbg = host.querySelector(`#${host.id}-debug`);
  if (!dbg) { host.insertAdjacentHTML("beforeend", `<span id="${host.id}-debug" hidden></span>`); dbg = host.querySelector(`#${host.id}-debug`); }
  dbg.dataset.polls = fmPoller.debug.polls; dbg.dataset.renders = fmPoller.debug.renders; dbg.dataset.dropped = fmPoller.debug.dropped; dbg.dataset.hosts = fmPoller.hosts.size; dbg.dataset.episode = d.episode ?? "";
}
// Vibe view: the same strip under the camera tiles, behind a "Show reward model" toggle.
const vibeFm = { show: null };
function vibeFmPrefKey() { return `yam_eval.vibe_fm.${(state.station && state.station.id) || "default"}`; }
function loadVibeFmPref() { try { return localStorage.getItem(vibeFmPrefKey()) === "1"; } catch { return false; } }
function saveVibeFmPref(on) { try { localStorage.setItem(vibeFmPrefKey(), on ? "1" : "0"); } catch { /* private mode */ } }
async function refreshVibeFM(hasRun) {
  const wrap = $("#vibe-cam-wrap"); if (!wrap) return;
  let host = $("#vibe-fm");
  if (!host) {
    wrap.insertAdjacentHTML("beforeend", `<div id="vibe-fm" style="margin-top:8px;"></div>`); host = $("#vibe-fm");
    const head = wrap.querySelector("div"); head.insertAdjacentHTML("beforeend",
      `<label class="subtle" style="margin-left:10px;font-size:var(--fs-xs);display:inline-flex;gap:4px;align-items:center;"><input type="checkbox" id="vibe-fm-toggle"> Show reward model</label>`);
    $("#vibe-fm-toggle").addEventListener("change", (e) => { vibeFm.show = e.target.checked; saveVibeFmPref(vibeFm.show); refreshVibeFM(hasRun); });
  }
  if (vibeFm.show === null) { vibeFm.show = loadVibeFmPref(); $("#vibe-fm-toggle").checked = vibeFm.show; }   // default off
  if (!vibeFm.show) { host.style.display = "none"; fmUnsubscribe("#vibe-fm"); return; }   // off: no strip, no probe, no polling
  let d = fmPoller.last;                                   // the shared poller's snapshot when it is running…
  if (!d) { try { d = await jget("/fm_progress?max_points=1"); } catch { d = null; } }   // …else one light probe
  const posting = !!(d && d.available && d.stale_s != null && d.stale_s < 10);
  const show = hasRun !== false || posting;   // a posting monitor means frames are flowing even without a session
  if (!hasRun && posting) {   // relay-only mode (e.g. the FM monitor debugging a run that is not a vibe session): show the live panel + camera tiles
    const live = $("#vibe-live"), empty = $("#vibe-empty");
    if (live && live.classList.contains("hidden")) { live.classList.remove("hidden"); if (empty) empty.classList.add("hidden");
      const head = $("#vibe-live-head"); if (head) head.textContent = "Live camera relay: reward model monitor (no vibe session)";
      const lg = $("#vibe-logs"); if (lg) lg.style.display = "none"; vibeFm.relayOnly = true; }   // the split runner/server log panels
    $("#vibe-cam-grid").style.display = "grid"; await populateVibeCams(); showVibeLiveGrid();
  }
  if (hasRun && vibeFm.relayOnly) { const lg = $("#vibe-logs"); if (lg) lg.style.display = ""; vibeFm.relayOnly = false; }   // a real session took over
  host.style.display = show ? "" : "none";
  if (show) fmSubscribe("#vibe-fm"); else fmUnsubscribe("#vibe-fm");
}

// Post-hoc rubric score for a pedal-labelled episode (operator-reward runs): stored alongside the verdict.
async function rlScoreEpisode(body) {
  try { await jpostbody("/rl/episode/score", body); } catch (e) { ui.toast("error", "Score failed: " + e.message); }
  refreshRL();
}
async function rlVerdict(v) {
  const body = typeof v === "string" ? { verdict: v } : v;   // {verdict, subtasks?, rubric_task?}
  try { await jpostbody("/rl/episode/verdict", body); } catch (e) { ui.toast("error", "Verdict failed: " + e.message); }
  refreshRL();
}
// Explicit continue gate: release the "start" phase so the env begins the next episode. Mirrors the
// LEFT foot pedal, which the backend routes to the same release. Distinct from the run-level /rl/start.
async function rlStart() {
  const btn = $("#rl-start-btn");
  if (btn) { btn.disabled = true; btn.textContent = "▶ starting…"; }
  try { await jpost("/rl/episode/start"); } catch (e) {
    ui.toast("error", "Start failed: " + e.message);
    if (btn) { btn.disabled = false; btn.textContent = "▶ START next episode"; }
  }
  refreshRL();
}
// Live human takeover (DAgger): toggle who drives the rollout arm. "takeover" opens the human (SpaceMouse) via a ramped
// policy→teleop edge; "handback" ramps back to the policy.
function _paintTakeoverBtn() {
  const tb = $("#rl-takeover-btn");
  if (!tb) return;
  tb.textContent = rlState.takeover ? "↩ Hand back to policy (Space)" : "✋ Take over the arm (Space)";
  tb.classList.toggle("danger", !!rlState.takeover);
}
// The takeover source chosen in the Start form ("spacemouse" | "leader" | "" = off).
function rlInterventionChoice() {
  const sel = $("#rl-intervention-src");
  return sel ? (sel.value || "") : "";
}
// The active run's source: what the env reports (poll) beats what we asked for (lastBody).
function rlInterventionSource(s) {
  return (s && s.intervention_source) || (rlState.lastBody && rlState.lastBody.intervention_source)
      || ((rlState.lastBody && rlState.lastBody.intervention) ? "spacemouse" : null);
}
const _SRC_LABEL = { spacemouse: "SpaceMouse", leader: "leader arms" };
// Mode badge (header) + camera-grid outline: AUTONOMOUS while the policy drives, HUMAN INTERVENTION while the operator
// does (env-reported control_source; the optimistic local toggle bridges the poll latency), HOLD at the episode gates.
function paintRLMode(s) {
  const b = $("#rl-mode-badge"); const grid = $("#rl-cam-grid");
  if (!b) return;
  const running = !!(s && s.running);
  const phase = s.phase || (s.awaiting_start ? "start" : (s.awaiting_verdict ? "verdict" : "running"));
  const src = rlInterventionSource(s);
  if (s.control_source === "human" || s.control_source === "policy") {
    rlState.takeover = (s.control_source === "human");   // pedal / trigger toggles bypass the UI: follow the env
    _paintTakeoverBtn();
  }
  const human = running && phase === "running" && (s.control_source === "human" || (s.control_source == null && !!rlState.takeover));
  b.classList.toggle("hidden", !running);
  if (grid) grid.classList.toggle("rl-human", human);
  if (!running) return;
  b.classList.toggle("human", human);
  b.classList.toggle("auto", !human && phase === "running");
  b.classList.toggle("hold", !human && phase !== "running");
  b.textContent = human ? `✋ HUMAN INTERVENTION (${_SRC_LABEL[src] || src || "operator"})`
                : phase === "running" ? (src ? `AUTONOMOUS · takeover armed (${_SRC_LABEL[src] || src})` : "AUTONOMOUS")
                : phase === "verdict" ? "HOLD · awaiting verdict" : "HOLD · reset scene, then START";
}
async function rlTakeover(action) {
  rlState.takeover = (action === "takeover");   // optimistic; button reflects intent at once
  _paintTakeoverBtn();
  try { await jpostbody("/rl/episode/takeover", { action }); }
  catch (e) { ui.toast("error", "Takeover failed: " + e.message); }
}
function rlToggleTakeover() {
  if (!rlState.canTakeover) return;
  rlTakeover(rlState.takeover ? "handback" : "takeover");
}
// Enter/Space anywhere on the RL tab toggles takeover (unless typing in a field). Space would also
// scroll / re-click a focused button, so swallow it when we act.
document.addEventListener("keydown", (e) => {
  if (!rlState.canTakeover) return;
  if (e.key !== "Enter" && e.key !== " " && e.key !== "Spacebar") return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = (e.target && e.target.tagName) || "";
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (e.target && e.target.isContentEditable)) return;
  e.preventDefault();
  rlToggleTakeover();
});
// Prefill a rendered verdict panel from the VLM autoscore suggestion. Purely a DOM overlay on the panel
// Rubric.verdictPanel already rendered — no rubric.js changes, never auto-submits.
// "auto:vlm" when the operator confirmed the judge's grade unchanged, "auto:vlm+human" when they changed the verdict or
// the ticks, "ui" when there was no grade (mirrors auto:astra / auto:astra+human on the vibe side).
function vlmVerdictSource(vwrap, body) {
  const sug = vwrap && vwrap.dataset.vlmSig ? JSON.parse(vwrap.dataset.vlmSig) : null;
  if (!sug || sug.error) return "ui";
  const same = body.verdict === sug.verdict
    && JSON.stringify([...(body.subtasks || [])].sort()) === JSON.stringify([...(sug.subtasks || [])].sort());
  return same ? "auto:vlm" : "auto:vlm+human";
}
function applyVlmSuggestion(panelEl, sug) {
  if (!panelEl || !sug) return false;
  const vbtns = panelEl.querySelector(".verdict-btns");
  if (!vbtns) return false;                                   // panel not painted yet → retry next poll
  // judge-failure shape {error}: show a muted note, no prefill, and lock it in so we don't retry.
  if (sug.error) {
    let en = panelEl.querySelector(".rl-vlm-suggest");
    if (!en) { en = document.createElement("div"); en.className = "rl-vlm-suggest hint";
      vbtns.parentNode.insertBefore(en, vbtns); }
    en.textContent = "The VLM judge could not grade this episode. Score it by hand.";
    return true;
  }
  // if subtasks were suggested but the async checklist hasn't rendered its boxes yet, retry so we
  // don't lock in a suggestion that only set the verdict and dropped the ticks.
  if ((sug.subtasks || []).length && !panelEl.querySelector(".rub-sub")) return false;
  // highlight the suggested verdict button (don't click — operator confirms)
  panelEl.querySelectorAll(".rub-v").forEach((b) => {
    b.classList.toggle("vlm-pick", sug.verdict && b.dataset.v === sug.verdict);
  });
  // tick the subtasks the VLM says were reached
  const reached = new Set(sug.subtasks || []);
  panelEl.querySelectorAll(".rub-sub").forEach((cb) => {
    const want = reached.has(cb.dataset.key);
    if (cb.checked !== want) { cb.checked = want; cb.dispatchEvent(new Event("change", { bubbles: true })); }
  });
  // insert / refresh the rationale line just above the verdict buttons
  let note = panelEl.querySelector(".rl-vlm-suggest");
  if (!note) {
    note = document.createElement("div");
    note.className = "rl-vlm-suggest subtle tiny";
    vbtns.parentNode.insertBefore(note, vbtns);
  }
  const pick = sug.verdict ? sug.verdict.toUpperCase() : "—";
  note.innerHTML = `🤖 <b>VLM suggests: ${esc(pick)}</b>${sug.rationale ? " — " + esc(sug.rationale) : ""} <i>(review & confirm)</i>`;
  // the grade reads like the vibe side's "Graded by Astra": verdict first, the operator confirms or changes it
  let bn = panelEl.querySelector(".rl-vlm-suggest");
  if (!bn) { bn = document.createElement("div"); bn.className = "rl-vlm-suggest hint"; vbtns.parentNode.insertBefore(bn, vbtns); }
  bn.innerHTML = `Graded by the VLM judge · <b class="${sug.verdict === "success" ? "v-succ" : "v-fail"}">${esc(sug.verdict || "?")}</b>`
    + `${(sug.subtasks || []).length ? ` · ${(sug.subtasks || []).length} step${(sug.subtasks || []).length === 1 ? "" : "s"} reached` : ""}`
    + ` — confirm, or change the ticks or the verdict first.${sug.rationale ? ` <span class="subtle" title="${esc(sug.rationale)}">why?</span>` : ""}`;
  return true;
}
// RTC toggle: reveal options when enabled
$("#rl-rtc").addEventListener("change", (e) => {
  $("#rl-rtc-opts").style.display = e.target.checked ? "" : "none";
});
function collectRTC() {
  if (!$("#rl-rtc").checked) return { enabled: false };
  return { enabled: true,
    prefix_len: parseInt($("#rl-rtc-prefix").value, 10) || 2,
    guidance_weight: parseFloat($("#rl-rtc-weight").value) || 1.0 };
}

$("#rl-start").addEventListener("click", async () => {
  // Loud, specific feedback for every reason a Start can't proceed (popup + status line). Added
  //: a bare status-line hint was too easy to miss, so silent no-ops read as "nothing happened".
  const rlFail = (msg) => { const el = $("#rl-status"); if (el) { el.textContent = msg; el.classList.add("bad"); } ui.toast("error", msg); };
  const b = rlState.base;
  if (!b) { rlFail("Can't start an RL run: no base policy selected.\n\nPick one from the Models tab, then open its RL workspace."); return; }
  if (!b.local_path && !b.path) {
    const step = b.ckpt_step ?? b.step;
    const detail = {code: "ckpt_missing", run: b.run, step, model_family: b.family,
                    message: `Checkpoint ${b.run} step ${step} isn't on this station yet.`};
    await offerCkptDownload({detail}, async () => {
      await loadRegistry();
      const m = (regState.models || []).find((x) => x.run === b.run);
      const so = m && (m.steps || []).find((x) => String(x.step) === String(step));
      if (so && so.path) { rlState.base.local_path = so.path; rlState.base.path = so.path; $("#rl-start").click(); }
      else rlFail(`Checkpoint ${b.run} step ${step} still isn't on this station.`);
    });
    return;
  }
  const algo = rlState.algos.find((x) => x.id === rlState.algoId);
  if (algo && algo.needs_dataset && !rlState.datasetLocalPath) {
    rlFail(`Can't start: ${algo.label} needs an expert-demo dataset. Select one first (it downloads on select).`); return;
  }
  const dataset = (algo && algo.needs_dataset)
    ? { rel: rlState.datasetRel, local_path: rlState.datasetLocalPath } : null;
  const mock = false;   // the mock-run toggle is hidden; the backend's mock path stays for tests
  const body = { base: b, algorithm: rlState.algoId, params: collectRLParams(), dataset,
    rtc: collectRTC(),
    // rubric (partial credit = stages_reached / n_subtasks) is the default reward; a task without a rubric
    // falls back to the operator's binary verdict instead of failing the start
    reward_source: ($("#rl-reward").value === "rubric" && !rlState.rubricTask) ? "operator" : $("#rl-reward").value,
    max_episodes: parseInt($("#rl-max-eps").value, 10) || 500,
    max_steps: parseInt($("#rl-max-steps").value, 10) || 700,
    log_mode: ($("#rl-log-mode") && $("#rl-log-mode").value) || "light",   // rfm_rl ++log_mode on both sides
    prompt: $("#rl-prompt").value,
    rubric_task: rlState.rubricTask || "",   // the task rubric the operator scores each episode against
    mock,
    // live human takeover (DAgger): opens the SpaceMouse on the rollout arm; the operator grabs/returns
    // control with the Takeover button, the LEFT foot pedal, or Enter/Space. Ignored for mock runs.
    intervention: !!rlInterventionChoice(),
    intervention_source: rlInterventionChoice() || null,   // "spacemouse" | "leader" | null (off)
    // launching NON-mock is the operator's explicit consent to drive the arm (they confirm below).
    // The backend gates a live arm run on allow_live; the mock path needs neither.
    allow_live: !mock };
  if (algo && algo.supported === false) { rlFail("Can't start: " + (algo.unsupported_reason || "this algorithm is not supported for the selected base.")); return; }
  body.operator = await resolveOperator("Who is running this RL run?");
  if (body.operator === null) return;
  // (the mock-run wording is gone with the toggle: `Start a MOCK RL run (software YamStepEnv, NO arm motion)…`)
  const msg = `Start a LIVE RL run on the arm?\n\nAlgorithm: ${algo ? algo.label : rlState.algoId}\nThe arm moves under a LEARNING policy. Be on the e-stop.`;
  if (!await ui.confirm({body: msg})) return;
  rlState.history = [];   // fresh curves for the new run
  // clear the previous run's reward strip + rollout/learner log tails FIRST, so nothing stale lingers
  fmClear("#rl-fm");
  const _rlLog = $("#rl-d-log"); if (_rlLog) _rlLog.textContent = "";
  const _rlLearn = $("#rl-d-learner-log"); if (_rlLearn) _rlLearn.textContent = "";
  rlState.lastBody = body;   // remember it so the Restart button can cleanly re-run the same config
  $("#rl-status").textContent = "Starting RL run…";
  try {
    const r = await fetch(api("/rl/start"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      $("#rl-status").textContent = "RL run started."; $("#rl-status").classList.remove("bad");
    } else {
      // 409 = a vibe/eval run owns the arm or the station is busy; 503 = the station isn't connected to
      // this hub; 501/422 = the run couldn't launch (base server / GPU / bad params). Surface the reason.
      rlFail("RL run didn't start: " + (j.detail || r.statusText || `HTTP ${r.status}`));
    }
    refreshRL();
  } catch (e) { rlFail("Start failed: couldn't reach the station (is it online and connected on this hub?):\n\n" + e.message); }
});
$("#rl-stop").addEventListener("click", async () => {
  const btn = $("#rl-stop");
  btn.disabled = true; const _t = btn.textContent; btn.textContent = "■ Stopping…";
  try {
    await jpost("/rl/stop");   // kills trainer + sweeps orphans + frees GPU (server-side)
  } catch (e) {
    ui.toast("error", "Stop failed: " + e.message);   // surface instead of silently swallowing
  } finally {
    btn.disabled = false; btn.textContent = _t;
    refreshRL();
  }
});
// Restart: fully terminate the current run then start the SAME config fresh (server-side stop→start,
// so it never collides with the overlap guard). This is the clean "I want to re-run it" action.
$("#rl-restart").addEventListener("click", async () => {
  if (!rlState.lastBody) { ui.toast("info", "No run to restart. Start one first."); return; }
  if (!await ui.confirm({body: "Restart: fully stop the current run (kill server/trainer, free GPU + cameras) and "
             + "re-launch the same config? The arm re-homes on boot.", danger: true})) return;
  const btn = $("#rl-restart"); btn.disabled = true; const _t = btn.textContent; btn.textContent = "⟳ Restarting…";
  try {
    const r = await fetch(api("/rl/restart"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(rlState.lastBody) });
    const j = await r.json().catch(() => ({}));
    $("#rl-status").textContent = r.ok ? "RL run restarted." : (j.detail || r.statusText);
  } catch (e) { ui.toast("error", "Restart failed: " + e.message); }
  finally { btn.disabled = false; btn.textContent = _t; refreshRL(); }
});
// Force stop & clean up: always available — kill any lingering RL procs, free GPU + cameras, home
// the arm. Use it after an error/crash when the normal Stop button is hidden.
$("#rl-force-cleanup").addEventListener("click", async () => {
  if (!await ui.confirm({body: "Force-stop and clean up? Kills any RL server/trainer still running, frees the GPU + "
             + "cameras, and homes the arm. Safe if nothing's running.", danger: true})) return;
  const btn = $("#rl-force-cleanup"); btn.disabled = true; const _t = btn.textContent; btn.textContent = "⨯ Cleaning up…";
  try {
    await jpost("/rl/stop");
    $("#rl-status").textContent = "Cleaned up: GPU + cameras freed, arm homing.";
  } catch (e) { ui.toast("error", "Cleanup failed: " + e.message); }
  finally { btn.disabled = false; btn.textContent = _t; refreshRL(); }
});
$("#rl-ds-refresh").addEventListener("click", () => loadRLDatasets(true));

/* ---------------- data collection (rd record) ---------------- */
const collectState = { pollTimer: null, loadedTasks: false };

async function enterCollect() {
  // populate known task/teacher suggestions once
  if (!collectState.loadedTasks) {
    try {
      const d = await jget("/record/tasks");
      $("#collect-task-list").innerHTML = (d.tasks || [])
        .map((t) => `<option value="${t.name}">${t.instruction || ""}</option>`).join("");
      $("#collect-teacher-list").innerHTML = (d.teachers || [])
        .map((t) => `<option value="${t}"></option>`).join("");
      collectState._taskInstr = Object.fromEntries((d.tasks || []).map((t) => [t.name, t.instruction || ""]));
      if (d.default_bucket) $("#collect-bucket").placeholder = d.default_bucket;
      collectState.s3ok = d.s3_ok; collectState.s3detail = d.s3_detail;
      collectState.loadedTasks = true;
    } catch { /* DB may be unavailable; fields still work free-form */ }
  }
  // re-check S3 auth each time the tab opens (SSO expires between sessions)
  try { const s = await jget("/record/tasks"); collectState.s3ok = s.s3_ok; collectState.s3detail = s.s3_detail; } catch {}
  syncCollectUploadField();
  syncCollectLegend();
  loadCollectSummary();
  refreshCollect();
  if (!collectState.pollTimer) collectState.pollTimer = setInterval(refreshCollect, 1500);
}
function stopCollectPoll() { if (collectState.pollTimer) { clearInterval(collectState.pollTimer); collectState.pollTimer = null; } }

// show the bucket field + S3 auth status only when Upload is on; block Start if creds are down
function syncCollectUploadField() {
  const uploading = $("#collect-upload").checked;
  $("#collect-bucket-field").classList.toggle("hidden", !uploading);
  const banner = $("#collect-s3-status");
  const startBtn = $("#collect-start");
  const s3ok = collectState.s3ok;
  if (uploading && s3ok === false) {
    banner.classList.remove("hidden");
    banner.className = "s3-status bad";
    banner.textContent = "⚠ " + (collectState.s3detail || "S3 credentials not loaded.");
    startBtn.disabled = true;
    startBtn.title = "S3 upload is on but credentials are down. Fix auth or uncheck Upload.";
  } else if (uploading && s3ok === true) {
    banner.classList.remove("hidden");
    banner.className = "s3-status ok";
    banner.textContent = "✓ S3 authenticated";
    startBtn.disabled = false; startBtn.title = "";
  } else {
    banner.classList.add("hidden");
    startBtn.disabled = false; startBtn.title = "";
  }
}
$("#collect-upload").addEventListener("change", syncCollectUploadField);

// the "start" control differs by mode (leader button vs Enter for spacemouse)
function syncCollectLegend() {
  const mode = $("#collect-control").value;
  $("#collect-legend-mode").textContent = mode === "spacemouse" ? "(SpaceMouse)" : mode === "vr" ? "(VR controllers)" : "(leader arms)";
  $("#lg-start").querySelector(".lg-key").textContent =
    mode === "spacemouse" ? "Enter / left pedal" : mode === "vr" ? "A (right controller) / left pedal" : "Leader button / left pedal";
  $("#lg-start").querySelector("td:last-child").innerHTML =
    mode === "spacemouse"
      ? "Start the next episode; press again (Enter) to <b>stop &amp; save</b> it."
      : mode === "vr"
      ? "Start the next episode; press again to <b>stop &amp; save</b> it. Hold a grip to move that arm, pull its trigger to close the gripper; X / Y mark success / failure."
      : "Start the next episode; press again to <b>stop &amp; save</b> it.";
}
$("#collect-control").addEventListener("change", syncCollectLegend);

// per-task "collected so far" side panel (expandable → per-episode delete)
const collectExpanded = new Set();   // task names whose episode list is open
async function loadCollectSummary() {
  const box = $("#collect-summary-list");
  let d = null;
  try { d = await jget("/record/collected"); } catch { box.innerHTML = `<span class="subtle">unavailable</span>`; return; }
  const rows = d.tasks || [];
  if (!rows.length) { box.innerHTML = `<span class="subtle">No episodes recorded yet.</span>`; return; }
  const cur = $("#collect-task").value.trim();
  const totalEps = rows.reduce((a, t) => a + t.episodes, 0);
  box.innerHTML =
    `<div class="cs-total">${totalEps} episode${totalEps === 1 ? "" : "s"} · ${rows.length} task${rows.length === 1 ? "" : "s"}</div>` +
    rows.map((t) => {
      const bits = [];
      if (t.incomplete) bits.push(`<span class="cs-warn">${t.incomplete} incomplete</span>`);
      if (t.total_minutes) bits.push(`${t.total_minutes} min`);
      const sub = bits.length ? `<div class="cs-sub">${bits.join(" · ")}</div>` : "";
      const open = collectExpanded.has(t.task);
      return `<div class="cs-item">
        <div class="cs-row${t.task === cur ? " cs-cur" : ""}" data-task="${t.task}">
          <button class="cs-exp" data-task="${t.task}" title="Show episodes">${open ? "▾" : "▸"}</button>
          <div class="cs-name" data-fill="${t.task}" title="click to use this task">${t.task}</div>
          <div class="cs-count">${t.episodes}</div>${sub}
        </div>
        <div class="cs-eps" data-eps="${t.task}">${open ? '<span class="subtle">Loading…</span>' : ""}</div>
      </div>`;
    }).join("");
  // name → fill the form
  box.querySelectorAll(".cs-name").forEach((n) => n.addEventListener("click", () => {
    $("#collect-task").value = n.dataset.fill;
    $("#collect-task").dispatchEvent(new Event("change"));
    $("#collect-task").dispatchEvent(new Event("input"));
    loadCollectSummary();
  }));
  // chevron → expand/collapse episode list
  box.querySelectorAll(".cs-exp").forEach((b) => b.addEventListener("click", (e) => {
    e.stopPropagation();
    const task = b.dataset.task;
    if (collectExpanded.has(task)) { collectExpanded.delete(task); loadCollectSummary(); }
    else { collectExpanded.add(task); loadCollectSummary().then(() => renderCollectEpisodes(task)); }
  }));
  // re-render any already-open episode lists
  collectExpanded.forEach((task) => renderCollectEpisodes(task));
}

async function renderCollectEpisodes(task) {
  const wrap = document.querySelector(`.cs-eps[data-eps="${CSS.escape(task)}"]`);
  if (!wrap) return;
  let d = null;
  try { d = await jget("/record/episodes?task=" + encodeURIComponent(task)); }
  catch { wrap.innerHTML = `<span class="subtle">couldn't load episodes</span>`; return; }
  const eps = d.episodes || [];
  if (!eps.length) { wrap.innerHTML = `<span class="subtle">no episodes</span>`; return; }
  wrap.innerHTML =
    eps.map((e) => {
      const v = e.status === "success" ? "✓" : e.status === "failure" ? "✗" : "";
      const flags = [];
      if (!e.complete) flags.push(`<span class="cs-warn">incomplete</span>`);
      if (e.duration_s) flags.push(`${e.duration_s}s`);
      return `<label class="ep-row">
        <input type="checkbox" class="ep-ck" data-name="${e.name}">
        <span class="ep-num">${e.name}</span>
        <span class="ep-verdict ${e.status}">${v}</span>
        <span class="ep-meta">${flags.join(" · ")}</span>
      </label>`;
    }).join("") +
    `<div class="ep-actions">
       <button class="ep-selall seg-btn" data-task="${task}">All</button>
       <button class="ep-delete conn-btn danger" data-task="${task}" disabled>🗑 Delete selected</button>
     </div>
     <div class="ep-status confirm-status" data-status="${task}"></div>`;
  const cks = () => Array.from(wrap.querySelectorAll(".ep-ck"));
  const delBtn = wrap.querySelector(".ep-delete");
  const sync = () => {
    const n = cks().filter((c) => c.checked).length;
    delBtn.disabled = n === 0;
    delBtn.textContent = n ? `🗑 Delete ${n} selected` : "🗑 Delete selected";
  };
  cks().forEach((c) => c.addEventListener("change", sync));
  wrap.querySelector(".ep-selall").addEventListener("click", () => {
    const anyOff = cks().some((c) => !c.checked);
    cks().forEach((c) => (c.checked = anyOff)); sync();
  });
  delBtn.addEventListener("click", () => deleteCollectEpisodes(task, wrap));
}

async function deleteCollectEpisodes(task, wrap) {
  const names = Array.from(wrap.querySelectorAll(".ep-ck")).filter((c) => c.checked).map((c) => c.dataset.name);
  if (!names.length) return;
  const st = wrap.querySelector(".ep-status");
  if (!await ui.confirm({body: `Delete ${names.length} episode(s) of "${task}" from BOTH local disk and S3?\n\n${names.join(", ")}\n\nThis cannot be undone.`, danger: true})) return;
  st.textContent = "Deleting…"; st.className = "ep-status confirm-status";
  try {
    const r = await jpostbody("/record/delete", { task, names });
    const okN = (r.results || []).filter((x) => x.ok).length;
    const s3N = (r.results || []).reduce((a, x) => a + (x.s3 || 0), 0);
    st.textContent = `Deleted ${okN} episode(s) (${s3N} S3 objects removed).`;
    st.className = "ep-status confirm-status ok";
  } catch (e) {
    st.textContent = e.message; st.className = "ep-status confirm-status";
  }
  // refresh counts + this task's list
  loadCollectSummary();
}
$("#collect-summary-refresh").addEventListener("click", loadCollectSummary);

// auto-fill instruction when a known task is chosen
$("#collect-task").addEventListener("change", () => {
  const instr = (collectState._taskInstr || {})[$("#collect-task").value.trim()];
  if (instr) $("#collect-instruction").value = instr;
});

async function refreshCollect() {
  let s = null;
  try { s = await jget("/record/poll"); } catch { return; }
  const running = s && s.available && s.running;
  $("#collect-config").classList.toggle("hidden", !!running);
  $("#collect-active").classList.toggle("hidden", !running);
  $("#collect-empty").classList.toggle("hidden", !!(s && s.available));
  $("#collect-live").classList.toggle("hidden", !(s && s.available));
  if (s && s.available) {
    $("#collect-active-meta").textContent =
      `${s.task}  ·  ${s.teacher}  ·  ${s.control}/${s.arms}  ·  upload ${s.upload ? "ON" : "OFF"}`;
    // live "so far" counter for THIS task (ticks up as episodes save)
    if (s.task_episodes != null) {
      $("#cc-total").textContent = s.task_episodes;
      $("#cc-task").textContent = s.task;
      const n = s.task_episodes_this_session || 0;
      $("#cc-session").textContent = `+${n} this session`;
    }
    // in-place log update that preserves scroll position unless pinned to bottom
    const box = $("#collect-log");
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    if (box.textContent !== (s.log_tail || "")) box.textContent = s.log_tail || "";
    if (atBottom) box.scrollTop = box.scrollHeight;
    if (!running && (s.status === "done" || s.status === "stopped" || s.status === "error")) {
      $("#collect-status").textContent = `Session ${s.status}.`;
      $("#collect-status").className = "confirm-status" + (s.status === "error" ? "" : " ok");
      // a session just ended → episodes likely added; refresh the per-task totals once
      if (!collectState._refreshedFor || collectState._refreshedFor !== s.started) {
        collectState._refreshedFor = s.started;
        loadCollectSummary();
      }
    }
  }
}

$("#collect-start").addEventListener("click", async () => {
  const body = {
    task: $("#collect-task").value.trim(),
    instruction: $("#collect-instruction").value.trim(),
    teacher: $("#collect-teacher").value.trim(),
    control: $("#collect-control").value,
    arms: $("#collect-arms").value,
    visualize: $("#collect-visualize").checked,
    upload: $("#collect-upload").checked,
    s3_bucket: $("#collect-bucket").value.trim(),   // blank → configured default
  };
  const st = $("#collect-config-status");
  st.textContent = "Starting recorder…"; st.className = "confirm-status";
  try {
    await jpostbody("/record/start", body);
    st.textContent = ""; refreshCollect();
  } catch (e) {
    st.textContent = e.message; st.className = "confirm-status";
  }
});

// AutoEval reset demos: same recorder, task "<task>_reset", prompt "reset: <task>: <goal>"; the goal is labelled in
// hindsight (ic3d) when the session stops. The per-task counter is the "<task>_reset" row of the collected summary.
$("#collect-start-reset").addEventListener("click", async () => {
  const body = {
    task: $("#collect-task").value.trim(), instruction: "", teacher: $("#collect-teacher").value.trim(),
    control: $("#collect-control").value, arms: $("#collect-arms").value, visualize: $("#collect-visualize").checked,
    upload: $("#collect-upload").checked, s3_bucket: $("#collect-bucket").value.trim(),
    reset_episode: true, goal_ic: $("#collect-reset-goal").value || null,
  };
  const st = $("#collect-config-status");
  st.textContent = "Starting recorder (reset demo)…"; st.className = "confirm-status";
  try { await jpostbody("/record/start", body); st.textContent = ""; refreshCollect(); }
  catch (e) { st.textContent = e.message; st.className = "confirm-status"; }
});
async function refreshResetGoals() {
  const task = $("#collect-task").value.trim(), sel = $("#collect-reset-goal");
  let snaps = [];
  if (task && state.station) { try { snaps = ((await jget(`/stations/${state.station}/snapshots`)).tasks || {})[task] || []; } catch {} }
  sel.innerHTML = `<option value="">any start state</option>` + snaps.filter((s) => !s.name.startsWith("reset_")).map((s) => `<option value="${task}/${s.name}">${s.name}</option>`).join("");
  let n = 0;
  try { n = (((await jget("/record/collected")).tasks || []).find((t) => t.task === `${task}_reset`) || {}).episodes || 0; } catch {}
  $("#collect-reset-count").textContent = task ? `(${n} for ${task})` : "";
}
$("#collect-task").addEventListener("change", refreshResetGoals);

$("#collect-stop").addEventListener("click", async () => {
  const st = $("#collect-status");
  st.textContent = "Stopping (homing arms)…"; st.className = "confirm-status";
  try { await jpost("/record/stop"); } catch (e) { st.textContent = e.message; }
  refreshCollect();
});

// Open a registry CollectionSession for this activity (provenance captured up front). Additive +
// best-effort: it never touches the recording flow, and a registry hiccup just shows an error here.
$("#collect-session")?.addEventListener("click", async () => {
  const out = $("#collect-session-status");
  const task = $("#collect-task").value.trim();
  const station = ($("#station-select") || {}).value || "";
  if (!task) { out.textContent = "Set a task first."; return; }
  if (!window.YamRegistry || !window.YamRegistry.createSession) {
    out.textContent = "Registry unavailable."; return;
  }
  out.textContent = "Opening session…";
  try {
    const r = await window.YamRegistry.createSession({
      task_name: task, station_name: station, source_kind: "teleop",
      operator: $("#collect-teacher").value.trim() || null,
    });
    out.innerHTML = `session <a class="reg-link" id="collect-session-link">${r.id}</a> · ${r.status}`;
    $("#collect-session-link").addEventListener("click", () => window.YamRegistry.open(r.id));
  } catch (e) { out.textContent = "Session not opened: " + e.message; }
});

// show the S3 destination hint as the task is typed
$("#collect-task").addEventListener("input", () => {
  const t = $("#collect-task").value.trim();
  $("#collect-dest").textContent = t ? `→ data/raw/${t}/  (+ S3 raw/${t}/ on upload)` : "";
  if ($("#lg-dest")) $("#lg-dest").textContent = t ? `data/raw/${t}/<NNNN>/` : "data/raw/<task>/<NNNN>/";
});

/* ---------------- vibe test ---------------- */
const vibeState = { models: [], pollTimer: null, stationUpload: null, scoreRecs: {}, saving: null };   // stationUpload: poll station_upload (START gate); scoreRecs: run id -> rubric score record
// Wipe what a previous run left in the Vibe panes (logs, head, meta, error toast memory).
function clearVibeRunPanes() {
  ["#vibe-log-runner", "#vibe-log-server", "#vibe-live-head", "#vibe-run-meta", "#vibe-phase"].forEach((sel) => { const el = $(sel); if (el) el.textContent = ""; });
  vibeState.phaseSig = null;
  vibeState.erroredRun = null;
  fmClear("#vibe-fm");
}
// Station changed: the whole Vibe view belongs to the old station (its cameras, run, log). Start over.
function resetVibeView() {
  stopVibePoll();
  vibeState.lastRun = null; vibeState.current = null; vibeState.staged = null; vibeState.logPrefix = "";
  clearVibeRunPanes();
  const grid = $("#vibe-cam-grid"); if (grid) { releaseStreamImgs(grid); grid.innerHTML = ""; }
  resetAgenticTrace();   // the previous run's Astra reasoning goes with its cameras
  resetPlans();
  vibeCam.wasActive = false; vibeCam.liveIdle = false; vibeCam.frozen = false; vibeCam.gen = null; vibeCam.builtGen = null;
  const live = $("#vibe-live"), empty = $("#vibe-empty");
  if (live) live.classList.add("hidden");
  if (empty) empty.classList.remove("hidden");
  ["#vibe-run", "#vibe-stop", "#vibe-save"].forEach((sel) => { const el = $(sel); if (el) el.classList.add("hidden"); });
  const vst = $("#vibe-status"); if (vst) { vst.textContent = ""; vst.classList.remove("ok"); }
  ["#score-modal", "#next-modal"].forEach((sel) => { const el = $(sel); if (el) el.remove(); });
  nextModal.runId = null;
}

async function enterVibe() {
  setHdrContext("");   // top strip stays clear of the checkpoint name during a rollout
  // A staged (not-yet-started) run shows the reset-scene + START gate; there is no live run to poll.
  if (vibeState.staged) { renderVibeStage(); return; }
  // Resume polling; the model is chosen in the Models tab, this view only shows the live / last run.
  // The panel is never blanked here: its log is emptied exactly once, when a new vibe is launched.
  startVibePoll();
}
function startVibePoll() {
  stopVibePoll();
  vibeState.pollTimer = setInterval(refreshVibe, 1200);
  refreshVibe();
}
function stopVibePoll() { if (vibeState.pollTimer) { clearInterval(vibeState.pollTimer); vibeState.pollTimer = null; } fmUnsubscribe("#vibe-fm"); if (typeof stopTraceTimer === "function") stopTraceTimer(); }
// Enter/Space starts a staged (reset-scene) Vibe/Eval run — mirrors the RL START keybind.
document.addEventListener("keydown", (e) => {
  if (!vibeState.staged || uploadBlocksStart()) return;
  if (window.YamIC.used()) return;
  const view = document.getElementById("view-vibe");
  if (!view || view.classList.contains("hidden")) return;
  if (e.key !== "Enter" && e.key !== " " && e.key !== "Spacebar") return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = (e.target && e.target.tagName) || "";
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (e.target && e.target.isContentEditable)) return;
  e.preventDefault();
  startStagedVibe();
});
// Switching to another in-app tab only pauses polling. It never stops the run and never forgets the panel: the operator
// must be able to come back to the live log and the Stop button.
function leaveVibe() {
  stopVibePoll();
  // Free the live MJPEG camera streams so their connections don't keep loading behind the hidden view and starve the
  // next view's relay (e.g. the RL reward-model grid) against the ~6-conn/host limit.
  if (vibeCam.wasActive || vibeCam.liveIdle || vibeFm.relayOnly) {
    const grid = $("#vibe-cam-grid");
    if (grid) { releaseStreamImgs(grid); grid.innerHTML = ""; }
    vibeCam.wasActive = false; vibeCam.liveIdle = false;
  }
  if (vibeFm.relayOnly) {  // undo the relay-only reward-monitor takeover of the panel
    const lg = $("#vibe-logs"); if (lg) lg.style.display = "";
    const live = $("#vibe-live"); if (live) live.classList.add("hidden");
    const empty = $("#vibe-empty"); if (empty) empty.classList.remove("hidden");
    vibeFm.relayOnly = false;
  }
}
// builtGen = the relay generation the current <img> tiles were built for; frozen = the tiles hold static replay JPEGs
// (run over).
const vibeCam = { mode: "live", cam: null, wasActive: false, liveIdle: false, gen: null, builtGen: null, frozen: false,
                  showDepth: localStorage.getItem("yam_show_depth") === "1" };
// the MJPEG of the frames the runner / station daemon relays for `cam`, through the hub prefix when attached
// (the Vibe grid and the Eval view's tiles)
const rolloutStreamUrl = (cam) => api(`/rollout/live_stream?camera=${encodeURIComponent(cam)}&_=${Date.now()}`);
// Only the real cameras stream. A browser keeps ~6 connections per host and an MJPEG <img> holds one for the whole run;
// with a depth tile per camera (7 streams) the page's own requests, status polls and Stop included, queued behind them
// and Stop never left the browser. Pseudo-camera tiles (a policy's depth, a world model's
// prediction) are stills, refreshed from /rollout/latest while the Vibe view shows them: one short request each.
const STILL_TILE_MS = { depth: 1000, prediction: 400 };
const stillTileKind = (cam) => (String(cam).endsWith("_depth") ? "depth" : cam === "prediction" ? "prediction" : null);
const rolloutLatestUrl = (cam) => api(`/rollout/latest?camera=${encodeURIComponent(cam)}&_=${Date.now()}`);
function refreshStillTiles() {
  const grid = $("#vibe-cam-grid");
  if (!grid || vibeCam.frozen || document.hidden || state.tab !== "vibe") return;
  const now = Date.now();
  document.querySelectorAll("#vibe-cam-grid img[data-still], #vibe-imagined img[data-still]").forEach((im) => {   // the imagined section refreshes like a still tile
    const kind = im.dataset.still, due = Number(im.dataset.next || 0);
    if (im.dataset.loading === "1" || now < due) return;          // one request in flight per tile
    im.dataset.loading = "1";
    const next = new Image(), cam = im.getAttribute("alt") || "";
    const done = () => { im.dataset.loading = "0"; im.dataset.next = String(Date.now() + (STILL_TILE_MS[kind] || 1000)); };
    next.onload = () => { if (!vibeCam.frozen) im.src = next.src; done(); };
    next.onerror = done;                                            // not relayed yet: try again next round
    next.src = rolloutLatestUrl(cam);
  });
}
setInterval(refreshStillTiles, 200);
// Abort every <img> stream inside `el` BEFORE its markup is replaced.
function releaseStreamImgs(el) {
  if (!el) return;
  el.querySelectorAll("img").forEach((im) => { im.removeAttribute("src"); im.src = ""; });
}
// Run over: swap each live camera tile to its last recorded frame (a plain JPEG) so the picture stays
// on screen while the MJPEG connection is released.
async function freezeVibeGrid() {
  const grid = $("#vibe-cam-grid");
  vibeCam.frozen = true;   // the next live run must rebuild the tiles (their streams are gone)
  if (!grid || !grid.childElementCount) return;
  let d; try { d = await jget("/rollout/replay"); } catch { d = {}; }
  const counts = (d && d.counts) || {};
  grid.querySelectorAll("img").forEach((im) => {
    const cam = im.getAttribute("alt") || "";
    const n = counts[cam] || 0;
    if (n > 0) im.src = api(`/rollout/replay/frame?camera=${encodeURIComponent(cam)}&index=${n - 1}`);   // one swap, no blank frame
    else im.removeAttribute("src");
  });
}
// Wording for how a run touches the arm: never internal flag names.
function vibeModeChip(s) {
  if (s.no_robot) return '<span class="chip">Cameras only (no robot)</span>';
  return '<span class="chip warn-chip">Driving the arm</span>';
}
const fmtClock = (t) => (t ? new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "");
// Side panel: the inference-time parameters of the live run — what the operator asked for (knobs), what the runner
// reports it runs with ([KNOBS]/[SPEED]), the first-command readout, and the end-of-run [METRICS].
function renderVibeParams(s) {
  const panel = $("#vibe-params"), body = $("#vibe-params-body"); if (!panel || !body) return;
  if (rankedEval()) { panel.classList.add("hidden"); body.innerHTML = ""; vibeState.paramsSig = null; return; }   // blind: they name the family
  const kv = (k, v) => `<div class="pp-row"><span class="pp-k">${esc(k)}</span><span class="pp-v mono">${esc(v)}</span></div>`;
  const nice = (k) => ({ control_hz: "control rate (Hz)", exec_horizon: "exec horizon (ticks)", action_horizon: "exec horizon (ticks)",
    chunk: "chunk length", chunk_len: "chunk length", blend_k: "blend k", lowpass: "low-pass", num_steps: "sampling steps",
    max_joint_delta: "guard (rad/tick)", max_joint_step: "slew cap (rad/tick)", sync: "executor", ensemble_coeff: "ensemble coeff",
    stochastic: "stochastic", rtc: "real-time chunking", rtc_sigma: "RTC sigma", rtc_max_guidance: "RTC max guidance",
    max_steps: "rollout length (ticks)", torch_compile: "execution (compiled)", dry_run: "dry run", prompt: "prompt", model: "model" }[k] || k.replace(/_/g, " "));
  const secs = [];
  const req = s.knobs || {};
  const reqRows = Object.entries(req).map(([k, v]) => kv(nice(k), k === "sync" ? (v ? "sync" : "async") : v));
  reqRows.push(kv("prompt", s.prompt || "—"));
  if (s.station) reqRows.push(kv("station", s.station.label || s.station.id));
  const card = (regState.models || []).find((c) => c.run === s.run);
  const anon = !!(vibeState.evalSession && vibeState.evalSession.formal);   // a ranked eval: no run facts while it runs
  if (!anon && card && (card.trained_datasets || []).length) reqRows.push(kv("trained on", card.trained_datasets.map((d) => d.name).join(", ")));
  const cams = Array.from(document.querySelectorAll("#vibe-cam-grid [data-cam]")).map((e) => e.dataset.cam);
  if (cams.length) reqRows.push(kv("cameras", cams.join(", ")));
  secs.push(`<div class="pp-sec">Requested</div>${reqRows.join("")}`);
  if (s.params && Object.keys(s.params).length) {
    const rows = Object.entries(s.params).filter(([k]) => !["dry_run", "model"].includes(k)).map(([k, v]) => kv(nice(k), v));
    secs.push(`<div class="pp-sec">Runner reports</div>${rows.join("")}${s.speed ? kv("pace", s.speed) : ""}`);
  } else {
    secs.push(`<div class="pp-sec">Runner reports</div><div class="subtle tiny">waiting for the runner's parameter line…</div>`);
  }
  // First command: under a start ramp (start_ramp_s > 0) the first target is the measured pose by design, so
  // show the runner's [FIRST_POST_RAMP] number (median in the tooltip); without a ramp, the plain [FIRST].
  const ramp = s.params && Number(s.params.start_ramp_s || s.params.start_ramp || 0);
  const pr = s.first_post_ramp || (s.metrics && s.metrics.first_post_ramp_rad != null ? { max_rad: s.metrics.first_post_ramp_rad } : null);
  if (ramp > 0 && pr) {
    const tip = pr.median_rad != null ? ` title="median ${pr.median_rad} rad over the ${pr.ticks} ticks after the ${pr.ramp_ticks}-tick ramp"` : "";
    secs.push(`<div class="pp-sec">First command (after ramp)</div><div class="pp-first mono"${tip}>max |cmd − measured| ${pr.max_rad} rad</div>`);
  } else if (s.first) {
    const note = ramp > 0 ? `<div class="subtle tiny">start ramp ${ramp} s: the post-ramp number appears once the runner reports it</div>` : "";
    secs.push(`<div class="pp-sec">First command</div><div class="pp-first mono">${esc(s.first)}</div>${note}`);
  }
  // (The end-of-run latency/jerk metrics block was removed — the "little label" clutter the operator
  // didn't want in this panel; the runner still logs them, and History keeps the full record.)
  const html = secs.join("");
  if (vibeState.paramsSig !== html) { vibeState.paramsSig = html; body.innerHTML = html; }   // no per-poll re-render
  panel.classList.remove("hidden");
}

/* ---- progress strip: the poll's `phase` (yam_eval/vibe.py phase_of) as a step chain; Teachers sees it instead of the logs ---- */
// [key, full text (the current step, one sentence), short label (the other steps: one row at 1440 keeps the cameras above the fold)]
const PHASES = [["loading_policy", "Loading policy…", "Policy"], ["starting_cameras", "Starting cameras…", "Cameras"],
                ["connecting_robot", "Connecting to the robot…", "Robot"], ["running", "Policy running", "Running"],
                ["stopping", "Stopping…", "Stopping"], ["saving", "Saving the recording…", "Saving"], ["done", "Rollout finished", "Done"]];
const PHASE_TEXT = Object.fromEntries(PHASES.map(([k, full]) => [k, full]));
// a poll without `phase` (an older hub): the coarse state from `status`
function phaseOf(s) {
  if (s.phase) return s.phase;
  return { booting: "loading_policy", starting: "loading_policy", serving: "loading_policy", running: "running", stopping: "stopping",
           error: "bug", done: "done", stopped: "done" }[s.status] || "idle";
}
// the one-sentence form of the current phase (the Teachers sidebar's first line)
const mmss = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
// the task's time limit (robot time from the first plan; knobs.time_limit_s, prefilled per task for evals) and how much
// of it has run: the time in the running phase (the budget's clock starts a moment after the phase does)
function timeBudget(s) {
  const limit = Number((s.knobs || {}).time_limit_s) || 0;
  const run = phaseOf(s) === "running" && s.phase_since && s.started ? Math.max(0, (s.elapsed || 0) - (s.phase_since - s.started)) : (s.elapsed || 0);
  return { limit, run };
}
function phaseSentence(s) {
  const ph = phaseOf(s);
  if (ph === "bug") return "Bug! The rollout stopped.";
  if (ph === "done" && s.end_reason === "time_limit") return teachersMode() ? "Time is up." : `Time limit (${mmss(timeBudget(s).limit)}) reached.`;
  if (ph === "done" && s.end_reason === "robot_fault") return "Rollout finished. Robot fault after the recording.";   // kept, score it ([CC] Robot fault after the recording keeps the rollout: not a bug in the strip, end_reason robot_fault, rubric + Save as usual; an unsaved rollout survives a yam_eval restart (daemon episode matched to its History record); scripts/recover_orphan_rollout.py)
  const label = PHASE_TEXT[ph] || "No run in progress.";
  return /…$/.test(label) ? label : label + ".";
}
function copyText(txt) {
  const fallback = () => { const ta = document.createElement("textarea"); ta.value = txt; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select(); try { document.execCommand("copy"); } finally { ta.remove(); } };
  const p = navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText(txt).catch(fallback) : Promise.resolve(fallback());
  return p.then(() => ui.toast("success", "Copied"));
}
function renderVibePhase(s) {
  const el = $("#vibe-phase"); if (!el) return;
  const ph = phaseOf(s), bug = ph === "bug";
  const at = bug ? (s.phase_failed || "running") : ph;
  let idx = PHASES.findIndex(([k]) => k === at); if (idx < 0) idx = ph === "idle" ? -1 : 0;
  const detail = s.phase_detail || s.detail || s.error || "no error message";
  // elapsed, and against the task's time limit when there is one: "0:32 / 1:30" plus a bar, warn colour in the last 10 s
  const { limit, run } = timeBudget(s);
  const elapsed = ph !== "running" ? "" : !limit ? ` <span class="subtle phase-time">${mmss(run)}</span>`
    : ` <span class="subtle phase-time${limit - run <= 10 ? " warn" : ""}">${mmss(run)} / ${mmss(limit)}</span>`
      + `<span class="phase-bar${limit - run <= 10 ? " warn" : ""}"><i style="width:${Math.min(100, Math.round(100 * run / limit))}%"></i></span>`;
  const steps = PHASES.map(([k, full, short], i) => {
    const cls = i < idx ? "past" : i === idx ? (bug ? "now bug" : "now") : "next";
    const text = i !== idx ? esc(short) : bug ? "Bug!" : esc(phaseSentence(s)) + elapsed;
    const tip = i === idx && bug ? `<div class="phase-tip">${esc(detail)}<div style="margin-top:0.5rem;"><button class="conn-btn ghost phase-copy" type="button">Copy error</button></div></div>` : "";
    const title = i === idx && (bug || s.end_reason === "robot_fault") ? esc(detail) : esc(full);   // the fault text on hover
    return `<span class="phase-step ${cls}" data-phase="${k}" title="${title}"><span class="phase-dot"></span>${text}${tip}</span>`;
  }).join("");
  const html = `<div class="phase-chain">${steps}</div>`;
  el.classList.toggle("is-bug", bug);
  if (vibeState.phaseSig === html) return;
  vibeState.phaseSig = html; el.innerHTML = html;
  const step = el.querySelector(".phase-step.bug");
  if (step) {
    step.addEventListener("click", (e) => { if (!e.target.closest(".phase-copy")) step.classList.toggle("open"); });   // tap = hover
    const tail = (s.run_log_tail || "").includes(detail.split(" · ").pop()) || !s.server_log_tail ? s.run_log_tail : s.server_log_tail;
    const txt = detail + "\n\n" + (tail || "").split("\n").slice(-40).join("\n");
    el.querySelector(".phase-copy").addEventListener("click", (e) => { e.stopPropagation(); copyText(txt); });
  }
}

async function refreshVibe() {
  if (vibeState.staged) { renderVibeStage(); return; }   // gate up, no run yet — don't clobber it
  let s;
  try { s = await jget(teachersMode() ? "/vibe/poll?logs=0" : "/vibe/poll"); } catch { return; }   // Teachers has no log pane: 7 KB, not 43
  if (vibeState.staged) { renderVibeStage(); return; }   // staged while this poll was in flight (Run again): the gate wins, no popups
  vibeState.current = s;   // remembered across polls for the re-render below
  vibeState.stationUpload = s.station_upload || null;
  const live = $("#vibe-live"), empty = $("#vibe-empty");
  // any session, live or finished, keeps its panel (log, params, cameras) until the next launch replaces it
  const hasRun = s.active || ["done", "error", "stopped", "booting", "running", "starting", "serving", "stopping"].includes(s.status);
  refreshVibeFM(hasRun).catch(() => {});
  // a Stop was requested from this page: report how it ended once the session settles
  if (vibeState.stopPending && !s.active) {
    vibeState.stopPending = false;
    const st = $("#vibe-status"), btn = $("#vibe-stop");
    if (st) {
      const forced = /killed|terminated|did not exit/i.test(s.detail || "");
      st.textContent = simpleMode() ? "Robot stopped." : forced ? `Stopped — ${s.detail}` : "Stopped. Arm homed.";
      st.classList.toggle("ok", !forced);
      // a transient notice: the scoring popup takes over, so the line clears after a few seconds
      const shown = st.textContent;
      setTimeout(() => { if (st.textContent === shown) { st.textContent = ""; st.classList.remove("ok"); } }, 6000);
    }
    if (btn) btn.disabled = false;
  }
  // a run that ended in error is not kept in History: renderVibeScore shows the message (no rubric) and then the Next popup
  const ih = $("#vibe-idle-hint"); if (ih) ih.classList.toggle("hidden", hasRun);
  const rg = $("#vibe-run").querySelector(".cfg-group"); if (rg) rg.classList.toggle("hidden", !hasRun);
  if (!hasRun) { activeRuns.vibe = false; $("#vibe-stop").classList.add("hidden"); if (!s.active) stopVibePoll(); return; }
  // a vibe run that is actively running/driving is "active" for the tab-exit guard (kill on close + warn)
  activeRuns.vibe = !!s.active;
  // booting/starting counts as live for the sidebar: Stop shows the moment START is pressed, and the post-run steps
  // stay away until the run has really ended
  const liveRun = !!s.active || ["booting", "starting", "serving"].includes(s.status);
  renderEvalBanner(s);   // eval tally (no-op unless an eval session is active)

  // fill the active-run panel (no re-asking for the model/prompt already chosen)
  const dry = vibeModeChip(s);
  // daemon-backed session: the chip follows the station daemon's state machine
  const DAEMON_TEXT = { starting: "starting episode…", running: "running", homing: "homing the arm…", saving: "saving episode…" };
  const statusText = (s.active && s.daemon && DAEMON_TEXT[s.daemon.state]) ? DAEMON_TEXT[s.daemon.state]
                   : s.status === "stopping" ? "stopping — homing the arm" : (s.status || "idle");
  const statusChip = `<span class="chip ${s.active ? "warn-chip" : ""}">${statusText}</span>`;
  // sidebar stays lean: just status + elapsed. The prompt and the "driving the arm" mode chip live in
  // the stage head below.
  { const meta = `${statusChip} <span class="subtle">${s.elapsed||0}s</span>`; const el = $("#vibe-run-meta"); if (el && el.innerHTML !== meta) el.innerHTML = meta; }
  $("#vibe-stop").classList.toggle("hidden", !liveRun);
  if (simpleMode()) {   // the progress strip in the middle carries the phase and the time; the sidebar only says what to do next
    const tstep = liveRun ? "" : postRunStep(s);
    const meta = phaseOf(s) === "bug" ? teachLines("It was not saved.")
      : liveRun || s.status === "stopping" ? ""
      : teachLines(tstep === "score" ? "Score it in the popup." : tstep === "save" ? "Save the recording or discard it." : "");
    const el = $("#vibe-run-meta"); if (el && el.innerHTML !== meta) el.innerHTML = meta;
  }
  // the last run's body feeds Run again (the Next popup) after a reload
  if (!vibeState.lastRun && s.start_body && s.start_body.model) {
    const fam = String(s.start_body.model).replace("_adhoc", "").replace(/^pi05.*/, "pi05");
    vibeState.lastRun = { body: JSON.parse(JSON.stringify(s.start_body)), label: s.label || s.model, fam };
  }
  const step = liveRun ? "" : postRunStep(s);
  renderVibeSave(s, step);
  scoreModalSync(s, step);   // the scoring popup follows the upload and closes at "next"
  nextModalSync(s, step);    // ... and the Next popup (Run again / Next rollout / Exit) opens at "next", once per rollout

  empty.classList.add("hidden"); live.classList.remove("hidden");
  renderVibePhase(s);
  renderVibeParams(s);
  { // one fact per line: the model, its instruction, then the run state
    const head = `<div class="live-row"><span class="live-k">Model</span><span class="live-v">${esc(s.label || "")}</span></div>`
      + (rankedEval() ? rankedInstructionRows() : `<div class="live-row"><span class="live-k">Instruction</span><span class="live-v live-prompt">${esc(s.prompt || "")}</span></div>`)
      + `<div class="live-row"><span class="live-k">Status</span><span class="live-v">${dry} ${statusChip} <span class="subtle">${s.elapsed||0}s</span></span></div>`
      + depthRow(s)
      + autoSuccessRow(s)
      // (not in a ranked eval: the rollout's path names the model, which stays hidden until the report)
      + (!s.active && s.daemon && !s.dry_run && !s.no_robot && !(vibeState.evalSession && vibeState.evalSession.formal)
         ? `<div class="live-row live-saved"><span class="live-k">Saved to</span><span class="live-v">${savedToHtml(s)}</span></div>` : "");
    if (vibeState.saving === s.session_id && s.upload !== "unsaved" && !(s.upload || "").startsWith("failed")) vibeState.saving = null;
    // while the START gate is up the head shows the STAGED run (renderVibeStage), not the previous run's status
    const hel = $("#vibe-live-head"); if (hel && !vibeState.staged && hel.innerHTML !== head) setHtmlKeepDetails(hel, head); }
  renderJudgeLog(s);
  renderAgenticTrace(s);
  renderPlans(s);   // ltx: Gemini's decisions and the arm timeline under the cameras
  renderLiveScore(s);   // the rubric beside the cameras while the rollout runs
  setHdrContext("");   // no checkpoint on the top strip during a vibe run
  // Two panels: the runner's per-tick readout (primary) and the policy server's output, each stuck to bottom only if the
  // user is already near it.
  const paintVibeLog = (el, txt) => {
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (el.textContent !== txt) el.textContent = txt;
    if (atBottom) el.scrollTop = el.scrollHeight;
  };
  const runTxt = (s.run_log_tail != null ? s.run_log_tail : (s.log_tail || ""))
    + (s.detail ? "\n\n" + s.detail : "");
  const blindLogs = rankedEval();   // blind: the logs name the run, its adapter and its server
  { const w = $("#vibe-logs-wrap"); if (w) w.classList.toggle("hidden", blindLogs); }
  if (!blindLogs) {
    paintVibeLog($("#vibe-log-runner"), (vibeState.logPrefix || "") + runTxt);
    paintVibeLog($("#vibe-log-server"), s.server_log_tail || "");
  }

  if (s.active) {
    // the episode is over once the daemon saves it (arm homed): score it now, the recording finishes underneath
    // (operators waited through the SVO finalize for the rubric to pop up)
    if (s.daemon && s.daemon.state === "saving") renderVibeScore(s);
    updateVibeSourceBadge();   // light up the "human takeover" badge while the operator is engaged
    if (!vibeCam.wasActive) { vibeCam.wasActive = true; vibeCam.liveIdle = false; startVibeLive(); }
    // Keep (re)populating the live grid while it's empty: pi05 spends ~40s loading serve_policy before the runner relays
    // its first frame, so the one-shot populate in startVibeLive() runs too early and finds zero cameras.
    else if (vibeCam.mode === "live") { await populateVibeCams(); showVibeLiveGrid(); }
  } else {
    // keep polling while the finished rollout awaits Save to S3 or is uploading, so the button, the progress and the
    // final "on S3" state render without a reload; stop once it is uploaded / discarded / failed / not recorded
    if (!["unsaved", "uploading"].includes(s.upload || "")) stopVibePoll();
    { const b = $("#vibe-source-badge"); if (b) b.classList.add("hidden"); }   // no live source when idle
    if (s.daemon) {
      // daemon-backed station: the relay keeps running between episodes, so the tiles stay LIVE — nothing to freeze and
      // nothing to rebuild on Run again (rebuilding was the flash).
      vibeCam.wasActive = false; vibeCam.liveIdle = true;
      const grid = $("#vibe-cam-grid");
      if (grid && !grid.childElementCount) { await populateVibeCams(); showVibeLiveGrid(); }
      enterVibeReplay();
    } else if (vibeCam.wasActive) { vibeCam.wasActive = false; freezeVibeGrid(); enterVibeReplay(); }  // run just ended
    renderVibeScore(s);   // offer the rubric score panel for the finished run (once per run)
  }
}

// Where the daemon's recorder put this rollout (policy/<task>/rollout_NNNN): the S3 URI with its upload state, and
// the station-local raw dir. Click a path to copy it. Shared by the Vibe live pane and the History record view.
function savedToHtml(r) {
  if (!r.recording_dir && !r.recording_s3) return `<span class="subtle">not recorded</span>`;
  const copy = (p) => `<span class="mono copy-path" title="click to copy" onclick="navigator.clipboard&&navigator.clipboard.writeText(this.textContent).then(()=>toast('copied'))">${esc(p)}</span>`;
  const state = uploadStateHtml(r);
  // AnyFile browses the S3 URI verbatim after /browse/ (us-west-2 buckets, which tri-ml-datasets-uw2 is)
  const anyfile = r.recording_s3 ? ` <a class="anyfile-link" href="https://anyfile.us-west-2.awsinternal.tri.global/browse/${esc(r.recording_s3)}" target="_blank" rel="noopener" title="Browse this rollout in AnyFile (opens in a new tab)">AnyFile ↗</a>` : "";
  // one line per location: the S3 copy with its upload state, then the station's local dir
  return `<span class="saved-to">${r.recording_s3 ? `<span>${copy(r.recording_s3)}${anyfile}${state}</span>` : state ? `<span>${state}</span>` : ""}`
    + `${r.recording_dir ? `<span>${copy(r.recording_dir)} <span class="subtle tiny">on the station</span></span>` : ""}</span>`;
}
// The rollout's S3 state as chips: "" (no S3) | unsaved | uploading (with progress) | uploaded (verified · n files) |
// "failed: …" | discarded. Shared with the History cards (history.js / history_all.js read window.uploadStateHtml).
function uploadStateHtml(r) {
  const up = r.upload || "", prog = r.upload_progress, pct = uploadPct(prog);
  if (!up) return "";
  if (up === "uploaded") return ` <span class="chip sm ok-chip">uploaded${prog && prog.verified ? " ✓ verified" : ""}</span>${prog ? ` <span class="subtle tiny">${prog.files_total} files</span>` : ""}`;
  if (up === "uploading") return ` <span class="chip sm warn-chip">uploading ${pct} %</span> <span class="subtle tiny">${prog ? `${prog.files_done}/${prog.files_total} files` : ""}</span><span class="lp-bar saved-bar"><span style="width:${pct}%"></span></span>`;
  if (up === "unsaved") return ` <span class="chip sm warn-chip" title="label the outcome, then Save to S3">not saved to S3</span>`;
  if (up === "discarded") return ` <span class="chip sm" title="deleted from the station and History">discarded</span>`;
  if (up.startsWith("failed")) return ` <span class="chip sm bad-chip" title="${esc(up)}">upload failed</span> <span class="subtle tiny">${esc(up.slice(8))}</span>`;
  return ` <span class="chip sm warn-chip">${esc(up)}</span>`;
}
window.uploadStateHtml = uploadStateHtml;
// History mirror refused the session dir (too many files: a leftover agent tool tree); the local record is intact
window.mirrorRefusedChip = (r) => r.mirror_refused ? `<span class="chip sm warn-chip" title="not mirrored to S3: ${esc(String(r.mirror_refused.n_files))} files (limit ${esc(String(r.mirror_refused.limit))}); largest ${esc((r.mirror_refused.largest || []).map((x) => x[0] + " " + x[1]).join(", "))}">not mirrored</span>` : "";

// Live takeover badge: lit while the newest relayed frame's control source is the human operator.
// One tiny GET per poll tick during an active run (the store already tracks the latest source).
async function updateVibeSourceBadge() {
  const badge = $("#vibe-source-badge"); if (!badge) return;
  let d; try { d = await jget("/rollout/replay"); } catch { return; }
  badge.classList.toggle("hidden", d.source !== "human");
}

// ---- Eval (vibe-based, no IC): repeated rollouts on one task, scored per rollout. ----
// Every scored rollout already lands in scores.jsonl (feeding the leaderboard); this layer just adds a running k/N tally
// over the normal Vibe live view; the next rollout is staged by itself once the finished one is scored and saved.
function renderEvalBanner(s) {
  const box = $("#vibe-eval"); if (!box) return;
  const es = vibeState.evalSession;
  // The vibe view is reused for eval; relabel its panel so it reads "Eval" (not "Vibe test") while an
  // eval session is live, and restore the plain vibe title once it ends.
  const titleEl = $("#vibe-run-title"); if (titleEl) titleEl.textContent = es || vibeState.evalResult ? "Eval" : "Vibe test";
  if (!es) { renderEvalResult(); return; }   // no live session: show the just-ended result card, if any
  box.classList.remove("hidden");
  if (es.formal) {
    // An Eval session decides what runs next; this draft only carries one rollout at a time.
    box.innerHTML = window.YamFormal.vibeStepper(es.formal.formalId) + window.YamFormal.vibeSide(es.formal.formalId);
    window.YamFormal.wireVibeStepper(box.querySelector(".fe-stepper"));
    return;
  }
  const n = es.total, k = es.success, rate = n ? Math.round(100 * k / n) : 0;
  const running = !!(s && (s.active || ["booting", "starting", "serving"].includes(s.status)));
  // a finished rollout must be scored AND saved (or discarded) before START / End eval session come back; a rollout
  // that errored has nothing to save
  const pending = !running && !vibeState.staged && !!(s && s.session_id && s.started)
    && !(es.counted.has(s.session_id) && postRunStep(s) === "next");
  const dots = es.marks.map((m) => `<span class="veval-dot ${m}"></span>`).join("");
  box.innerHTML = simpleMode() ? `<div class="veval">
      <div class="veval-label">${esc(es.label)}</div>
      ${teachLines(running ? `Rollout ${n + 1}${es.planned ? ` of ${es.planned}` : ""} running.` : "", `${k} ${k === 1 ? "success" : "successes"} so far.`, pending ? "Score this rollout." : "")}
      ${dots ? `<div class="veval-dots">${dots}</div>` : ""}
      ${running || pending ? "" : `<button id="veval-end" class="conn-btn" style="width:100%;margin-top:0.45rem;">End eval session</button>`}
    </div>` : `
    ${es.icId ? `<div class="cfg-head">Selected initial conditions</div>` : ""}
    <div class="veval">
      <div class="veval-label">${esc(es.label)}${es.taskLabel ? ` · <span class="subtle">"${esc(es.taskLabel)}"</span>` : ""}</div>
      <div class="veval-tally"><b>${k}/${n}</b> success${n ? ` · ${rate}%` : ""}${es.planned ? ` · rollout ${n}/${es.planned}` : ""}</div>
      ${dots ? `<div class="veval-dots">${dots}</div>` : ""}
      ${running ? `<div class="subtle">rollout ${n + 1} running; score it when it finishes</div>` : ""}
      ${pending ? `<div class="subtle">score this rollout, then save or discard it</div>` : ""}
      ${running || pending ? "" : `<button id="veval-end" class="conn-btn" style="width:100%;margin-top:0.45rem;">End eval session</button>`}
    </div>`;
  // the next rollout is Run again in the Next popup once this one is scored and saved (or discarded)
  const eb = $("#veval-end"); if (eb) eb.addEventListener("click", endEvalSession);
}

// "End eval session": close the live session record (POST /api/eval/finish with its eval_id; the rollouts are resent so
// a missed /rollout POST self-heals) and offer to push it to the leaderboard. A session with no scored rollouts has its
// empty record deleted instead.
const evalFinishPayload = (es) => ({
  family: es.fam, family_key: es.fam, family_label: es.famLabel, model: es.model,
  task: es.rubricTask, rubric_task: es.rubricTask, prompt: es.taskLabel,
  dry_run: !!es.dryRun, no_robot: !!es.noRobot, started: es.started, operator: es.operator || null,
  launch_body: es.body, rollouts: es.rollouts, eval_id: es.evalId || undefined, planned: es.planned || undefined,
});
// Rollouts an eval session sets out to run. The record carries it; History offers Continue to a local, non-ranked
// session with fewer scored rollouts (older records have none and count as 20).
const EVAL_PLANNED = 20;
const evalPlanned = (r) => r.planned || EVAL_PLANNED;
const evalCanContinue = (r) => !r.formal_id && !(r.dry_run || r.no_robot) && (r.n || 0) < evalPlanned(r);
window.evalCanContinue = evalCanContinue;
// History -> Continue: reopen the record (POST /eval/history/{id}/continue) and stage the next rollout with the session's
// own model, prompt and settings; the tally resumes at the saved rollouts and End eval session closes the same record.
// An eval continues on the station it started on: the hub switches to that station first (the console of another
// station shows the button disabled, eval_history.js).
async function continueEval(evalId, stationId = null) {
  if (vibeState.evalSession || (vibeState.current && vibeState.current.active)) { ui.toast("error", "Finish the current policy rollout first."); return; }
  if (stationId && state.hosted && stationId !== state.pickStation) {
    localStorage.setItem("yam_hub_station", stationId);
    const sel = $("#station-select"); if (sel) sel.value = stationId;
    try { await attachStation(stationId); }
    catch (e) { ui.toast("error", `Could not switch to ${stationId}: ` + (e && e.message || e)); return; }
  }
  let r;
  try { r = await jpostbody(`/eval/history/${encodeURIComponent(evalId)}/continue`, {}); }
  catch (e) { ui.toast("error", "Could not continue the eval session: " + (e && e.message || e)); return; }
  const rec = r.record;
  vibeState.evalResult = null;
  showView("vibe");
  if (rec.ic_bound) { await window.YamIC.resume(rec.eval_id); return; }   // the IC draft: pick the next IC as before
  const rollouts = (rec.rollouts || []).map((x) => ({ run_id: x.run_id, verdict: x.verdict }));
  const body = JSON.parse(JSON.stringify(rec.launch_body)); body.eval_id = rec.eval_id;
  const fam = rec.family_key || rec.family, famLabel = rec.family_label || fam;
  vibeState.evalSession = { fam, famLabel, model: rec.model, label: rec.model, taskLabel: rec.prompt || "",
                            launchLabel: `EVAL · ${rec.model} · ${famLabel}`, body, dryRun: false, noRobot: false,
                            started: rec.started, rubricTask: rec.rubric_task, rollouts, operator: rec.operator,
                            total: rollouts.length, success: rollouts.filter((x) => x.verdict === "success").length,
                            marks: rollouts.map((x) => x.verdict === "success" ? "ok" : "bad"),
                            counted: new Set(rollouts.map((x) => x.run_id)), evalId: rec.eval_id, planned: r.planned };
  await launchVibe(body, vibeState.evalSession.launchLabel, fam);
}
window.continueEval = continueEval;
// Pause eval: the record stays live and paused on the server with its rollouts and planned count; the
// console forgets the session and the station is free. The Evals tab lists it with Continue / Finish now.
async function pauseEvalSession() {
  const es = vibeState.evalSession; if (!es || !es.evalId) return false;
  try { await jpostbody(`/eval/${encodeURIComponent(es.evalId)}/pause`, {}); }
  catch (e) { ui.toast("error", "Could not pause the eval session: " + (e && e.message || e)); return false; }
  vibeState.evalSession = null; vibeState.evalResult = null;
  if (vibeState.queueItem) { window.YamQueue.finish(vibeState.queueItem, null); vibeState.queueItem = null; }   // back to queued
  renderEvalBanner(null);
  return true;
}
// The Evals tab's top strip: this station's paused (or left open) eval sessions with Continue and Finish now.
async function renderUnfinishedEvals() {
  const box = $("#eval-unfinished"); if (!box) return;
  // the strip lists policy-rollout eval sessions; the Prod/Dev Evals tab is the ranked-eval page, so only Teachers
  // (whose Eval IS the eval session) shows it here — Prod/Dev continue a session from its History record
  if (!teachersMode()) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  let items = [];
  try { items = (await jget("/eval/unfinished")).items || []; } catch { items = []; }
  if (!items.length || vibeState.evalSession) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  const when = (t) => { if (!t) return ""; const d = new Date(t * 1000); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
  box.innerHTML = `<div class="panel"><div class="cfg-head">${teachersMode() ? "Evals to finish" : "Unfinished eval sessions"}</div>
    ${items.map((it) => `<div class="eval-unfinished-row" data-id="${esc(it.eval_id)}">
      <span class="eval-unfinished-text">${esc(it.task_label || it.task || "—")} · ${esc(it.model || "")} · ${it.n || 0} of ${it.planned} scored · ${it.paused ? `paused ${when(it.ts_paused)}` : "left open"}</span>
      <button type="button" class="big-btn eval-unfinished-continue">Continue</button>
      <button type="button" class="conn-btn ghost eval-unfinished-finish">Finish now</button></div>`).join("")}</div>`;
  box.classList.remove("hidden");
  if (!box.dataset.wired) {
    box.dataset.wired = "1";
    box.addEventListener("click", async (e) => {
      const row = e.target.closest(".eval-unfinished-row"); if (!row) return;
      if (e.target.closest(".eval-unfinished-continue")) { continueEval(row.dataset.id); return; }
      const f = e.target.closest(".eval-unfinished-finish"); if (!f) return;
      f.disabled = true;
      try { await jpostbody("/eval/finish", { eval_id: row.dataset.id }); }
      catch (err) { f.disabled = false; ui.toast("error", "Could not finish the eval session: " + (err && err.message || err)); return; }
      renderUnfinishedEvals();
    });
  }
}
async function endEvalSession() {
  const es = vibeState.evalSession; if (!es) return;
  if (!es.total && !es.icId) {   // plain (non-IC) session without scores
    vibeState.evalSession = null; vibeState.evalResult = null; renderEvalBanner(null);
    if (es.evalId) jpostbody("/eval/finish", evalFinishPayload(es)).catch(() => {});   // drops the empty live record
    if (vibeState.queueItem) { window.YamQueue.finish(vibeState.queueItem, null); vibeState.queueItem = null; }   // back to queued
    return;
  }
  const eb = $("#veval-end"); if (eb) { eb.disabled = true; eb.textContent = "Saving…"; }
  const payload = evalFinishPayload(es);
  let res;
  try { res = await jpostbody("/eval/finish", es.icId ? {eval_id: es.icId} : payload); }
  catch (e) { if (eb) { eb.disabled = false; eb.textContent = "End eval session"; } ui.toast("error", "Could not save eval session: " + (e && e.message || e)); return; }
  vibeState.evalSession = null;
  // started from the Queue tab: the item is done, linked to this History record (docs/EVAL_QUEUE.md)
  if (vibeState.queueItem) { window.YamQueue.finish(vibeState.queueItem, { eval_id: es.evalId }); vibeState.queueItem = null; }
  if (vibeState.staged) { vibeState.staged = null; renderVibeStage(); }   // ended from the START gate: no next rollout
  if (es.icId) window.YamIC.finish();
  vibeState.evalResult = res && res.saved ? { rec: res.record, pushable: res.pushable } : null;
  renderEvalBanner(null);
  if (typeof Leaderboard !== "undefined" && Leaderboard.refresh) Leaderboard.refresh();   // reflect a push immediately
}

// The result card shown after an eval session ends: tally + Push-to-leaderboard + View-in-History. Ended from the Next
// popup's Exit, the card takes the popup's place (so the push is not lost on the way to Models).
function renderEvalResult() {
  const box = $("#next-modal .next-result") || $("#vibe-eval"); if (!box) return;
  const r = vibeState.evalResult && vibeState.evalResult.rec;
  if (!r) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  box.classList.remove("hidden");
  { const sc = $("#vibe-score"); if (sc) sc.classList.add("hidden"); }   // the last rollout is already scored and saved
  const n = r.n || 0, k = r.k || 0, rate = n ? Math.round(100 * k / n) : 0;
  const pushable = !!(vibeState.evalResult.pushable);
  const pushed = !!r.pushed;
  box.innerHTML = `
    <div class="cfg-head">Eval session ended</div>
    <div class="veval">
      <div class="veval-label">${esc(r.family_label || r.model || "")}${r.task_label ? ` · ${esc(r.task_label)}` : ""}</div>
      <div class="veval-tally"><b>${k}/${n}</b> success · ${rate}%</div>
      <div class="subtle tiny">Saved to History${pushed ? ` · <b class="v-succ">on the leaderboard</b>` : ""}</div>
      ${pushed
        ? `<button id="veval-unpush" class="conn-btn" style="width:100%;margin-top:0.4rem;">Remove from leaderboard</button>`
        : (pushable
            ? `<button id="veval-push" class="big-btn" style="width:100%;margin-top:0.45rem;">⬆ Push to leaderboard</button>`
            : `<div class="subtle tiny" style="margin-top:0.3rem;">${r.dry_run || r.no_robot ? "Dry-run / no-robot eval: not eligible for the leaderboard." : "No gradeable task, so it can't map to a leaderboard cell."}</div>`)}
      <button id="veval-viewhist" class="conn-btn" style="width:100%;margin-top:0.3rem;">View in History</button>
      <button id="veval-dismiss" class="conn-btn" style="width:100%;margin-top:0.3rem;">Done</button>
    </div>`;
  const pb = $("#veval-push"); if (pb) pb.addEventListener("click", () => pushEvalResult(true));
  const ub = $("#veval-unpush"); if (ub) ub.addEventListener("click", () => pushEvalResult(false));
  const vh = $("#veval-viewhist"); if (vh) vh.addEventListener("click", () => {
    const id = r.eval_id; if (!id) return;
    showView("history");
    if (typeof HistoryAll !== "undefined" && HistoryAll.openEval) HistoryAll.openEval(id);
    else if (typeof YamEval !== "undefined" && YamEval.open) YamEval.open(id);
  });
  const db = $("#veval-dismiss"); if (db) db.addEventListener("click", () => { vibeState.evalResult = null; renderEvalBanner(null); resetVibeView(); showView("models"); });
}

async function pushEvalResult(push) {
  const er = vibeState.evalResult; if (!er || !er.rec || !er.rec.eval_id) return;
  const btn = $(push ? "#veval-push" : "#veval-unpush"); if (btn) { btn.disabled = true; btn.textContent = push ? "Pushing…" : "Removing…"; }
  try {
    const r = await jpostbody(`/eval/${er.rec.eval_id}/push`, { pushed: push });
    er.rec = r.record;
    renderEvalResult();
    if (typeof Leaderboard !== "undefined" && Leaderboard.refresh) Leaderboard.refresh();
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = push ? "⬆ Push to leaderboard" : "Remove from leaderboard"; }
    ui.toast("error", "Push failed: " + (e && e.message || e));
  }
}
function recordEvalRollout(runId, verdict, rubricTask) {
  const es = vibeState.evalSession; if (!es || !runId) return;
  if (verdict !== "success" && verdict !== "failure") return;
  if (es.counted.has(runId)) return;      // one tally per rollout, even across re-renders / reloads
  es.counted.add(runId);
  es.total += 1;
  if (verdict === "success") es.success += 1;
  es.marks.push(verdict === "success" ? "ok" : "bad");
  es.rollouts.push({ run_id: runId, verdict });   // run_id = vibe session id → trajectory link
  if (!es.rubricTask && rubricTask) es.rubricTask = rubricTask;   // the task this eval scored against
  renderEvalBanner(vibeState.current);
  // the live session record in History follows each scored rollout (End eval session resends them all)
  // the live judge's record rides along so the eval session keeps who decided (auto_verdict.backend / outcome)
  const cur = vibeState.current && vibeState.current.session_id === runId ? vibeState.current : null;
  if (es.evalId) jpostbody(`/eval/${es.evalId}/rollout`, { run_id: runId, verdict, rubric_task: rubricTask || null,
                                                           auto_verdict: cur && cur.auto_verdict ? cur.auto_verdict : undefined,
                                                           verdict_source: cur && cur.pedal_verdict ? (cur.pedal_verdict.source || "pedal") : "ui" })
    .catch((e) => ui.toast("error", "Eval record not updated: " + (e && e.message || e)));
}
// A discarded rollout leaves the tally (the server drops it from the eval record too): the next one takes its number.
function uncountEvalRollout(runId) {
  const es = vibeState.evalSession; if (!es || !es.counted.has(runId)) return;
  es.counted.delete(runId);
  const i = es.rollouts.findIndex((x) => x.run_id === runId);
  if (i >= 0) { if (es.rollouts[i].verdict === "success") es.success -= 1; es.rollouts.splice(i, 1); es.marks.splice(i, 1); }
  es.total = es.rollouts.length;
  renderEvalBanner(vibeState.current);
}
// Run again in the Next popup during an eval session: the same body (one task per session); evalSession persists
async function evalNextRollout() {
  const es = vibeState.evalSession; if (!es) return;
  await launchVibe(JSON.parse(JSON.stringify(es.body)), es.launchLabel, es.fam);
}

// Score a finished vibe run against a task rubric (partial credit) + Success/Fail. Records go to /api/rubrics/score
// (scores.jsonl). The scoring happens in a full-window popup (openScoreModal) with one Y/N row per
// rubric item and the Save / Discard actions; the sidebar's Score step only shows the compact "Scored" line after.
// Live scoring (so the operator does not score from memory): the rubric's Y/N questions sit in a panel beside the cameras while the rollout runs. Every
// answer is kept in this browser under its rollout (localStorage), so Stop, the end of the run or a reload never lose
// it; the scoring popup opens with those answers, and a pedal / judge verdict only fills what is still blank. Saving
// stays in the popup after the run, so a score always goes with the finished recording.
const LIVE_SCORE_KEY = "yam_eval.live_score";
function liveScoreAll() { try { return JSON.parse(localStorage.getItem(LIVE_SCORE_KEY) || "{}") || {}; } catch { return {}; } }
function liveScoreGet(runId, task) {
  const r = liveScoreAll()[runId];
  return r && r.task === (task || "") ? r : null;           // answers for another rubric are not this rubric's
}
function liveScorePut(runId, task, m, note) {
  const all = liveScoreAll();
  all[runId] = { task: task || "", ans: m.ans, instances: m.instances, note: note || "", t: Date.now() };
  Object.keys(all).sort((a, b) => all[b].t - all[a].t).slice(20).forEach((k) => { delete all[k]; });   // the last 20 rollouts
  try { localStorage.setItem(LIVE_SCORE_KEY, JSON.stringify(all)); } catch { /* private mode: the answers live in the page only */ }
}
function liveScoreDrop(runId) {
  const all = liveScoreAll(); if (!(runId in all)) return;
  delete all[runId];
  try { localStorage.setItem(LIVE_SCORE_KEY, JSON.stringify(all)); } catch { /* private mode */ }
}
// The answers of one scoring form (the live panel and the popup share it): the rubric's questions, expanded per instance
// for a repeating rubric (HangMugs' mugs, SortUtensils' utensils; key "<key>__<i>", the server's rubrics.expand), and
// the Y (true) / N (false) of each; `saved` = a live record ({ans, instances}).
function scoreAnswers(rubric, saved) {
  const rep = rubric && rubric.repeat ? rubric.repeat : null;
  const nounCap = rep ? rep.noun.charAt(0).toUpperCase() + rep.noun.slice(1) : "";
  const base = rubric ? (rubric.subtasks || []) : [{ key: "__task__", text: "Task succeeded?", critical: true }];
  const m = { rubric, rep, nounCap, base, instances: rep ? Math.min(rep.max, Math.max(1, Number((saved && saved.instances) || 1))) : 1, ans: {} };
  m.subs = () => (rep ? Array.from({ length: m.instances }, (_, j) => base.map((t) =>
    ({ ...t, key: `${t.key}__${j + 1}`, text: `${nounCap} ${j + 1}: ${t.text}`, instance: j + 1, base: t.key }))).flat() : base);
  const known = new Set(m.subs().map((t) => t.key));
  Object.entries((saved && saved.ans) || {}).forEach(([k, v]) => { if (known.has(k) && typeof v === "boolean") m.ans[k] = v; });
  m.need = () => m.subs().filter((t) => t.critical !== false);
  m.verdict = () => { const subs = m.subs(); return subs.every((t) => m.ans[t.key] !== undefined) ? ((m.need().length ? m.need() : subs).every((t) => m.ans[t.key]) ? "success" : "failure") : null; };
  m.keys = () => m.subs().filter((t) => m.ans[t.key]).map((t) => t.key);
  m.answered = () => m.subs().filter((t) => m.ans[t.key] !== undefined).length;
  // add a column, or remove column `removed` (later ones renumber, keeping their answers)
  m.resize = (to, removed) => {
    if (removed) {
      for (let j = removed; j < m.instances; j++) base.forEach((t) => {
        const from = m.ans[`${t.key}__${j + 1}`];
        if (from === undefined) delete m.ans[`${t.key}__${j}`]; else m.ans[`${t.key}__${j}`] = from;
      });
      base.forEach((t) => { delete m.ans[`${t.key}__${m.instances}`]; });
    }
    m.instances = to;
  };
  m.setCol = (j, v) => { base.forEach((t) => { m.ans[`${t.key}__${j}`] = v; }); };
  return m;
}
// The form's questions: one Y/N row each, or a repeating rubric's grid (a row per question, a column per instance with
// its own All Y / All N and x, "+" under it). `noteKeys` / `noteLabel`: rows pre-filled by the pedal / judge.
function scoreItemsHtml(m, { noteKeys = null, noteLabel = "", noteLine = "" } = {}) {
  const yn = `<span class="yn"><button type="button" class="yn-btn yn-y" data-yn="1">Y</button><button type="button" class="yn-btn yn-n" data-yn="0">N</button></span>`;
  const opt = (t) => (t.critical === false ? ' <span class="subtle">(optional)</span>' : "");
  if (!m.rep) return m.subs().map((t) => `<div class="score-item" data-key="${esc(t.key)}">
        <span class="score-text">${esc(t.text)}${opt(t)}</span>
        ${noteKeys && noteKeys.has(t.key) ? `<span class="score-note">${esc(noteLabel)}</span>` : ""}
        ${yn}
      </div>`).join("");
  const rep = m.rep, cols = Array.from({ length: m.instances }, (_, j) => j + 1);
  const head = cols.map((j) => `<th class="score-col"><div class="score-col-name">${esc(m.nounCap)} ${j}${m.instances > 1
      ? ` <button type="button" class="mini-btn score-col-x" data-col="${j}" title="Remove ${esc(rep.noun)} ${j}" aria-label="Remove ${esc(rep.noun)} ${j}">×</button>` : ""}</div>
      <div class="score-col-all"><button type="button" class="mini-btn score-col-set" data-col="${j}" data-v="1">All Y</button><button type="button" class="mini-btn score-col-set" data-col="${j}" data-v="0">All N</button></div></th>`).join("");
  const add = m.instances < rep.max ? `<button type="button" class="conn-btn ghost score-add">+ ${esc(rep.add)}</button>` : `<span class="subtle tiny">at most ${rep.max}</span>`;
  const rows = m.base.map((t) => `<tr><td class="score-text">${esc(t.text)}${opt(t)}</td>${
    cols.map((j) => `<td class="score-item" data-key="${esc(`${t.key}__${j}`)}">${yn}</td>`).join("")}</tr>`).join("");
  // the add button sits under the grid, so it stays in view however far the grid scrolls sideways
  return `${noteLine ? `<div class="score-note-line subtle tiny">${esc(noteLine)}</div>` : ""}
    <div class="score-grid-wrap"><table class="score-grid"><thead><tr><th></th>${head}</tr></thead><tbody>${rows}</tbody></table></div>
    <div class="score-add-row">${add}</div>`;
}
// Light the answered Y / N buttons of a form; `locked` (a saved score) disables every control.
function scoreItemsPaint(root, m, locked) {
  root.querySelectorAll(".score-item").forEach((row) => {
    const a = m.ans[row.dataset.key];
    row.querySelector(".yn-y").classList.toggle("on", a === true);
    row.querySelector(".yn-n").classList.toggle("on", a === false);
    row.querySelectorAll(".yn-btn").forEach((b) => { b.disabled = locked; });
  });
  root.querySelectorAll(".score-add, .score-col-x, .score-col-set").forEach((b) => { b.disabled = locked; });
}
// A click on a form's question controls: "changed" (an answer), "resized" (a column added / removed; re-render the grid),
// or null (not a question control).
function scoreItemsClick(e, m) {
  const gridBtn = e.target.closest(".score-add, .score-col-x, .score-col-set");
  if (gridBtn) {
    if (gridBtn.disabled || !m.rep) return null;
    if (gridBtn.classList.contains("score-add")) { if (m.instances < m.rep.max) m.resize(m.instances + 1); return "resized"; }
    const j = Number(gridBtn.dataset.col);
    if (gridBtn.classList.contains("score-col-x")) { if (m.instances > 1) m.resize(m.instances - 1, j); return "resized"; }
    m.setCol(j, gridBtn.dataset.v === "1"); return "changed";
  }
  const yn = e.target.closest(".score-item .yn-btn");
  if (!yn || yn.disabled) return null;
  m.ans[yn.closest(".score-item").dataset.key] = yn.dataset.yn === "1";
  return "changed";
}

// The live panel beside the cameras (#vibe-live-score): built once per rollout, from the answers kept for it.
const liveScore = { runId: null, m: null, task: "", loading: null };
function hideLiveScore() {
  const el = $("#vibe-live-score"); if (el) { el.classList.add("hidden"); el.innerHTML = ""; }
  liveScore.runId = null; liveScore.m = null; liveScore.loading = null;
}
// The rubric a run is scored against, as renderVibeScore resolves it: its IC's task, else the task chosen at launch,
// else a guess from its words.
async function scoreRubricOf(s) {
  const b = s.start_body || {};
  let task = (s.ic_context && s.ic_context.target && s.ic_context.target.task) || b.rubric_task || b.task || null;
  if (!task) { try { task = await Rubric.suggest(`${s.prompt || ""} ${s.label || ""} ${s.run || ""}`); } catch { task = null; } }
  if (!task) return null;
  try { return await Rubric.get(task); } catch { return null; }
}
async function renderLiveScore(s) {
  const el = $("#vibe-live-score"); if (!el) return;
  const b = s.start_body || {};
  const runId = runIdOf(s);
  const liveRun = !!s.active || ["booting", "starting", "serving"].includes(s.status);
  const off = !liveRun || !s.started || s.dry_run || s.no_robot || b.dry_run || b.no_robot || b.reset_debug
    || phaseOf(s) === "bug" || $("#score-modal") || vibeState.scoreRecs[runId];
  if (off) { if (liveScore.runId || liveScore.loading || !el.classList.contains("hidden")) hideLiveScore(); return; }   // also cancels a build in flight
  if (liveScore.runId === runId || liveScore.loading === runId) return;   // built (or being built) for this rollout
  liveScore.loading = runId;
  const rubric = await scoreRubricOf(s);
  if (liveScore.loading !== runId) return;                                 // the view moved on meanwhile
  const task = rubric ? rubric.task : "";
  const m = scoreAnswers(rubric, liveScoreGet(runId, task));
  Object.assign(liveScore, { runId, m, task, loading: null });
  // All Y / All N for every rubric, as in the popup: a plain rubric's rows had none (only a repeating grid's columns carry
  // their own), so a run where everything went right meant a click per row
  el.classList.toggle("collapsed", localStorage.getItem("yam_live_score_open") === "0");   // hideable (Anthony 2026-12-09); default open
  el.innerHTML = `<div class="live-score-head"><button type="button" class="live-score-toggle" aria-label="Show or hide Score as you go" title="Show / hide">${el.classList.contains("collapsed") ? "▸" : "▾"}</button><span class="live-score-title">Score as you go</span><span class="live-score-count subtle tiny"></span>
      <span class="yn score-all"><button type="button" class="yn-btn yn-y all-y" data-all="1">All Y</button><button type="button" class="yn-btn yn-n all-n" data-all="0">All N</button></span></div>
    <div class="score-items live-score-items"></div>
    <textarea class="score-comment live-score-note" rows="2" placeholder="Note (optional)" aria-label="Note"></textarea>`;
  const items = el.querySelector(".live-score-items"), note = el.querySelector(".live-score-note");
  el.querySelector(".live-score-toggle").addEventListener("click", (ev) => { const c = el.classList.toggle("collapsed"); ev.currentTarget.textContent = c ? "▸" : "▾"; localStorage.setItem("yam_live_score_open", c ? "0" : "1"); });
  const saved = liveScoreGet(runId, task); if (saved && saved.note) note.value = saved.note;
  const draw = () => { items.innerHTML = scoreItemsHtml(m); paint(); };
  const paint = () => {
    const subs = m.subs();
    scoreItemsPaint(el, m, false);
    el.querySelector(".live-score-count").textContent = `${m.answered()}/${subs.length} answered`;
    el.querySelector(".all-y").classList.toggle("on", subs.every((t) => m.ans[t.key] === true));    // lit while every row agrees
    el.querySelector(".all-n").classList.toggle("on", subs.every((t) => m.ans[t.key] === false));
  };
  const keep = () => liveScorePut(runId, task, m, note.value);
  el.addEventListener("click", (e) => {
    const all = e.target.closest(".score-all .yn-btn");
    if (all) { m.subs().forEach((t) => { m.ans[t.key] = all.dataset.all === "1"; }); paint(); keep(); return; }   // every row, every column
    const what = scoreItemsClick(e, m);
    if (!what) return;
    if (what === "resized") draw(); else paint();
    keep();
  });
  note.addEventListener("input", keep);
  draw();
  el.classList.remove("hidden");
}

const vibeScore = { runId: null, rubricTask: null, dismissed: new Set() };   // dismissed: rollouts with nothing recorded, discarded/closed here
async function renderVibeScore(s) {
  const box = $("#vibe-score");
  const saving = !!(s.active && s.daemon && s.daemon.state === "saving" && s.status === "stopping");
  if (!box || !s || !s.started || !(saving || (!s.active && ["done", "stopped", "error"].includes(s.status)))) return;
  const runId = s.session_id || `vibe-${Math.floor(s.started)}`;   // = the History record id
  if (vibeScore.runId === runId) return;          // already rendered (or scored) for this run
  vibeScore.runId = runId;
  vibeScore.rubricTask = null;                     // a new run resolves its own rubric (the teapot rubric stuck on a coffee run)
  const body0 = s.start_body || {};
  if (phaseOf(s) === "bug") {   // a failed rollout: no rubric, just the message, then the Next popup; it is not counted
    box.classList.add("hidden"); box.innerHTML = "";
    liveScoreDrop(runId);
    const detail = s.phase_detail || s.detail || s.error || "no error message";
    const tail = (s.run_log_tail || "").split("\n").slice(-40).join("\n");
    const pick = await ui.choose({ title: "Bug! The rollout stopped.", body: `${detail}\n\nIt was not saved. It does not count.`,
                                   buttons: [{ id: "copy", label: "Copy error" }, { id: "close", label: "Close", primary: true }] });
    if (pick === "copy") copyText(detail + "\n\n" + tail);
    if (!body0.reset_debug && vibeScore.runId === runId && !$("#next-modal")) { nextModal.runId = runId; openNextModal(s); }
    return;
  }
  if (s.dry_run || s.no_robot || body0.dry_run || body0.no_robot || body0.reset_debug) return;   // nothing to score or keep
  if (s.upload === "discarded") return;   // discarded: gone everywhere, nothing to score (a reload must not reopen it)
  if (vibeScore.dismissed.has(runId)) return;   // discarded or closed with nothing recorded (postRunStep: "next")
  box.classList.remove("hidden");
  box.innerHTML = `<div class="subtle tiny">loading rubric…</div>`;
  let scored;
  try { scored = await jget("/rubrics/scores"); } catch { scored = { scored_run_ids: [] }; }
  if ((scored.scored_run_ids || []).includes(runId)) {
    const rec = (scored.records || []).filter((r) => r.run_id === runId).slice(-1)[0];
    box.innerHTML = rec ? vibeScoreDone(rec) : "";
    if (rec) { vibeState.scoreRecs[runId] = rec; recordEvalRollout(runId, rec.verdict, rec.rubric_task); }
    return;
  }
  // The rubric is the run's task: an IC run's is its IC's (what the server scores it against; a
  // HangMugs prompt on a BikeRotor IC loaded the HangMugs rubric, every Save was refused and the station was stuck),
  // else the task chosen at launch; only a run from before the task was carried guesses from its words.
  const icTask = s.ic_context && s.ic_context.target && s.ic_context.target.task;
  if (!vibeScore.rubricTask) vibeScore.rubricTask = icTask || body0.rubric_task || body0.task || null;
  if (!vibeScore.rubricTask) {
    try { vibeScore.rubricTask = await Rubric.suggest(`${s.prompt || ""} ${s.label || ""} ${s.run || ""}`); } catch { vibeScore.rubricTask = null; }
  }
  let rubric = null;
  if (vibeScore.rubricTask) { try { rubric = await Rubric.get(vibeScore.rubricTask); } catch { rubric = null; } }
  box.classList.add("hidden"); box.innerHTML = "";
  openScoreModal(s, runId, rubric);
}
// The scoring popup: covers the window, a header row
// with "run · step" and the All Y / All N toggles above the Y / N column, one Y/N row per rubric item (or a single
// "Task succeeded?" row without a rubric), the verdict derived from the answers (SUCCESS = every critical item Y, as
// the server's critical_all_done), then Save as <verdict> / Discard in the same card. A foot-pedal or judge verdict
// pre-selects the rows (the row's small note names the source; one click on Save confirms). All Y / All N set every
// row and light up while the rows agree; rows stay editable. No rubric picker, no editor, no "Score later": the
// popup is resolved with Save or Discard (a reload reopens it from the poll). It mounts inside #view-vibe so it
// hides with the tab; Esc / backdrop do not close it.
const scoreModal = { runId: null, paint: null };
function openScoreModal(s, runId, rubric) {
  const box = $("#vibe-score");
  const pedal = s.pedal_verdict && ["success", "failure"].includes(s.pedal_verdict.action) ? s.pedal_verdict : null;
  const vsrc = pedal ? (pedal.source || "pedal") : null;   // "pedal" | "auto:astra" | "auto:timeout"
  const auto = pedal && vsrc.startsWith("auto:") ? pedal : null;
  const done = (auto && s.auto_verdict) || {};
  const judge = auto ? (done.backend || vsrc.slice(5)).replace(/^./, (c) => c.toUpperCase()) : "";
  const vlabel = auto ? judge : pedal ? vsrc : "";
  // A repeating rubric (HangMugs' mugs, SortUtensils' utensils) asks its questions once per instance,
  // in a grid: a column per instance, starting at one, the operator adding (+) or removing (x) columns up to its max.
  // The answers start from the ones given live during the run (renderLiveScore), kept per rollout.
  const task = rubric ? rubric.task : "";
  const m = scoreAnswers(rubric, liveScoreGet(runId, task));
  const rep = m.rep;
  const live = m.answered() > 0;
  // pre-selected answers: the judge's per-item checks (PASSED = Y, else N), or the pedal's verdict on every row; a
  // repeating rubric's first column takes the pedal's verdict (the judge cannot tell instances apart), and a column the
  // operator adds afterwards starts unanswered. The operator's live answers win: the verdict only fills the blanks.
  const passed = new Set((done.checks || []).filter((c) => c.status === "PASSED").map((c) => c.id));
  const byChecks = !!(rubric && !rep && auto && (done.checks || []).length);
  const preset = {};
  if (pedal) m.subs().filter((t) => !rep || t.instance === 1).forEach((t) => {
    if (m.ans[t.key] === undefined) preset[t.key] = byChecks ? passed.has(t.key) : pedal.action === "success";
  });
  Object.assign(m.ans, preset);
  const ans = m.ans;
  const verdict = () => m.verdict();
  const keys = () => m.keys();
  // the score's source records whether a human changed (or gave, live) the pedal's / judge's proposal
  const source = () => (!pedal ? undefined : (verdict() !== pedal.action || m.subs().some((t) => ans[t.key] !== preset[t.key])) ? `${vsrc}+human` : vsrc);
  const keep = () => liveScorePut(runId, task, m, (el.querySelector(".score-comment") || {}).value || "");
  const vb = (v, label) => `<b class="${v === "success" ? "v-succ" : "v-fail"}">${esc(label || v)}</b>`;

  const old = $("#score-modal"); if (old) old.remove();
  const el = document.createElement("div");
  el.id = "score-modal"; el.className = "score-modal";
  el.setAttribute("role", "dialog"); el.setAttribute("aria-modal", "true"); el.setAttribute("aria-label", "Score this rollout");
  el.innerHTML = `<div class="score-card">
    <div class="score-head">
      <span class="score-meta">Score rollout</span>
      <span class="yn score-all"><button type="button" class="yn-btn yn-y all-y" data-all="1">All Y</button><button type="button" class="yn-btn yn-n all-n" data-all="0">All N</button></span>
    </div>
    <div class="score-items"></div>
    <div class="score-verdict"></div>
    <textarea class="score-comment" rows="2" placeholder="Note (optional): anything worth remembering about this rollout" aria-label="Note"></textarea>
    <div class="score-actions">
      <button type="button" class="big-btn primary score-save" disabled>Save</button>
      <button type="button" class="conn-btn score-discard" disabled>Discard</button>
    </div>
    <div class="score-upload"></div>
  </div>`;
  const presetKeys = new Set(Object.keys(preset));
  const renderGrid = () => {
    el.querySelector(".score-items").innerHTML = scoreItemsHtml(m, { noteKeys: presetKeys, noteLabel: vlabel,
      noteLine: [live ? "your answers from the run" : "", rep && Object.keys(preset).length ? `${m.nounCap} 1 pre-filled from ${vlabel}` : ""].filter(Boolean).join(" · ") });
  };
  renderGrid();
  { const c = el.querySelector(".score-comment"), saved = liveScoreGet(runId, task); if (c && saved && saved.note) c.value = saved.note; }
  let busy = false;
  const paint = () => {
    const scored = !!vibeState.scoreRecs[runId], v = verdict(), n = keys().length, subs = m.subs();
    scoreItemsPaint(el, m, scored);   // a saved score is final
    el.querySelector(".all-y").classList.toggle("on", subs.every((t) => ans[t.key] === true));
    el.querySelector(".all-n").classList.toggle("on", subs.every((t) => ans[t.key] === false));
    el.querySelectorAll(".score-all .yn-btn").forEach((b) => { b.disabled = scored; });
    el.querySelector(".score-verdict").innerHTML = !v ? `<span class="subtle">Answer every item</span>`
      : `${vb(v, v.toUpperCase())}${rubric ? ` <span class="subtle">· partial credit ${n}/${subs.length} (${Rubric.pct(n / subs.length)})</span>` : ""}`;
    const cur = vibeState.current && vibeState.current.session_id === runId ? vibeState.current : s;
    const up = cur.upload || "", writing = !!cur.active;   // the daemon is still writing the recording: answer now, Save once it is written
    const save = el.querySelector(".score-save");
    save.disabled = !v || busy || up === "uploading" || writing;
    save.textContent = v ? `⬆ ${up.startsWith("failed") ? "Retry: save" : "Save"} as ${v.toUpperCase()}` : "Save";
    // Discard needs no answers: a rollout that is thrown away is not scored (only the recording must be written first)
    el.querySelector(".score-discard").disabled = busy || up === "uploading" || writing;
    const upBox = el.querySelector(".score-upload");
    if (up === "uploading" || up.startsWith("failed")) upBox.innerHTML = uploadStateHtml(cur);
    else if (writing) upBox.innerHTML = `<div class="subtle score-writing">${simpleMode() ? "Saving the recording." : "Saving the recording…"}</div>`;
    else if (upBox.querySelector(".score-writing")) upBox.innerHTML = "";
    // never a trap: a failed save (e.g. "no metadata.json: the rollout was not written") offers a way out; the
    // rollout stays unsaved on the station, as it is
    if (up.startsWith("failed") && !el.querySelector(".score-close")) {
      const c = document.createElement("button"); c.type = "button"; c.className = "conn-btn ghost score-close"; c.textContent = "Close";
      c.addEventListener("click", () => { el.remove(); if (vibeState.current) refreshVibe(); });
      el.querySelector(".score-actions").appendChild(c);
    }
  };
  const submit = async (body) => {
    const r = await jpostbody("/rubrics/score", { ...body, run_id: runId, rubric_task: body.rubric_task || vibeScore.rubricTask || null });
    box.classList.remove("hidden"); box.innerHTML = vibeScoreDone(r.record);
    vibeState.scoreRecs[runId] = r.record;          // enables the Save step (postRunStep)
    recordEvalRollout(runId, r.record.verdict, r.record.rubric_task);
  };
  const scoreNow = async (v) => {
    const body = { verdict: v, source: source() };
    const note = (el.querySelector(".score-comment") || {}).value || "";
    if (note.trim()) body.note = note.trim();                     // optional operator comment, stored on the score record
    if (rubric) { body.subtasks = keys(); body.rubric_task = rubric.task; }
    if (rep) body.instances = m.instances;   // how many mugs / utensils the operator scored
    await submit(body);
    liveScoreDrop(runId);                    // scored: the live answers have done their job
  };
  const leave = () => { el.remove(); if (vibeState.current) refreshVibe(); };
  // nothing recorded to save or delete: the rollout is done on this page (the Next popup follows, no dead end)
  const dismiss = () => { vibeScore.dismissed.add(runId); liveScoreDrop(runId); leave(); };
  // Save: score first (once), then upload the recording; a rollout with nothing to keep (no recording) is done once
  // scored. Discard: delete the recording without scoring it (a refused score blocked Discard too and
  // the station could start nothing); a rollout with no recording is scored if answered, and closed either way. The
  // poll then drives the upload state (scoreModalSync) until the step is "next".
  const commit = async (action) => {
    const v = verdict(); if (busy || (action !== "discard" && !v)) return;
    busy = true; paint();
    try {
      const cur = vibeState.current && vibeState.current.session_id === runId ? vibeState.current : s;
      if (action === "discard") {
        if (hasUnsavedRecording(cur)) { await saveRolloutToS3(runId, "discard", null); liveScoreDrop(runId); }   // discarded: the live answers go too
        else {
          if (v && !vibeState.scoreRecs[runId]) { try { await scoreNow(v); } catch (e) { /* nothing recorded to keep or delete */ } }
          dismiss();
        }
      } else {
        if (!vibeState.scoreRecs[runId]) await scoreNow(v);
        if (postRunStep(cur) === "save") await saveRolloutToS3(runId, v, vibeState.scoreRecs[runId]);
        else leave();
      }
    } catch (e) {
      // never a trap: say what failed, in the card. A recording on the station blocks the next run until it is saved
      // or deleted, so Discard (which needs no score) is the way out there; with nothing recorded, Close also ends it.
      const cur = vibeState.current && vibeState.current.session_id === runId ? vibeState.current : s;
      const recorded = hasUnsavedRecording(cur);
      el.querySelector(".score-upload").innerHTML = `<div class="v-fail score-error">Save failed: ${esc(e && e.message || e)}${recorded ? " · Discard deletes the recording so the station can run again" : ""}</div>`;
      if (!recorded && !el.querySelector(".score-close")) {
        const c = document.createElement("button"); c.type = "button"; c.className = "conn-btn ghost score-close"; c.textContent = "Close";
        c.addEventListener("click", dismiss);
        el.querySelector(".score-actions").appendChild(c);
      }
    }
    busy = false; if (el.isConnected) paint();
  };
  el.addEventListener("click", (e) => {
    const what = scoreItemsClick(e, m);
    if (what) { if (what === "resized") renderGrid(); keep(); paint(); return; }
    const yn = e.target.closest(".yn-btn");
    if (yn && yn.disabled) return;
    if (yn && yn.dataset.all !== undefined) { m.subs().forEach((t) => { ans[t.key] = yn.dataset.all === "1"; }); keep(); paint(); return; }
    if (e.target.closest(".score-save")) { commit("save"); return; }
    const d = e.target.closest(".score-discard");
    if (d) {   // the confirmation is the second click (no nested dialog); it disarms by itself
      if (!d.classList.contains("armed")) { d.classList.add("armed"); d.textContent = "Discard, really?"; setTimeout(() => { d.classList.remove("armed"); d.textContent = "Discard"; }, 5000); return; }
      commit("discard");
    }
  });
  el.addEventListener("input", (e) => { if (e.target.closest(".score-comment")) keep(); });   // the note survives a reload too
  ($("#view-vibe") || document.body).appendChild(el);
  scoreModal.runId = runId; scoreModal.paint = paint;
  hideLiveScore();                         // the popup takes over from the live panel
  paint();
  if (pedal) toast(`${vlabel}: ${pedal.action} — ${live ? "your answers kept, blanks filled; " : ""}check the answers, then Save`);
}
// Called by every poll: the popup follows the upload (progress, failure + retry) and closes once the step is "next".
function scoreModalSync(s, step) {
  const el = $("#score-modal"); if (!el) return;
  // the station forgot the session (console restart, another operator): nothing left to score here
  if (!s.session_id && !s.started) { el.remove(); return; }
  if (scoreModal.runId !== (s.session_id || `vibe-${Math.floor(s.started || 0)}`) || step === "next") { el.remove(); return; }
  if (scoreModal.paint) scoreModal.paint();
}
// The Next popup: once the rollout is saved or discarded (post-run step "next")
// a second dialog in the scoring popup's style replaces the sidebar's Next test box in every view: "Next 🏃", the
// language prompt for the next rollout (big, focused; Enter = Run again), then Run again or Exit to the Models page.
// The knobs are the last run's (no fold here). An eval session shows its tally and the task read-only, and Exit ends
// the session; a ranked eval shows its progress rows and offers Next rollout (the next IC gate) or Exit eval, and
// Report once the eval is complete. Esc / backdrop do not close it. Mounted in #view-vibe so it hides with the tab.
const nextModal = { runId: null, done: null };   // done: the rollout whose popup was left with Exit (the poll does not reopen it)
const runIdOf = (s) => s.session_id || `vibe-${Math.floor(s.started || 0)}`;
// Under the Next popup's prompt: the task Run again keeps (chosen with the first instruction; only the words change here)
function nextTaskLine(s) {
  const b = (vibeState.lastRun && vibeState.lastRun.body) || s.start_body || {};
  const task = b.task || b.rubric_task;
  return task ? `<div class="next-task subtle tiny">Task: <b>${esc(task)}</b> · another task: Exit, then pick it on the Models page</div>` : "";
}
// "12 decisions · 3 grasp attempts · 4.0 per grasp · 2 holds · model 67 s": the Agentic family's audit summary, plain words
function agenticLine(a) {
  const parts = [`${a.decisions} decisions`];
  if (a.grasp_attempts) parts.push(`${a.grasp_attempts} grasp attempt${a.grasp_attempts === 1 ? "" : "s"}`, `${a.decisions_per_grasp} per grasp`, `${a.holds} hold${a.holds === 1 ? "" : "s"}`);
  if (a.hangs) parts.push(`${a.hangs} hung`);
  if (a.model_time_s != null) parts.push(`model ${Math.round(a.model_time_s)} s`);
  if (a.episode_wall_s != null) parts.push(`episode ${Math.round(a.episode_wall_s)} s`);
  return parts.join(" · ");
}
window.agenticLine = agenticLine;
async function openNextModal(s) {
  const es = vibeState.evalSession, formal = es && es.formal;
  let fe = null;   // the ranked eval re-read (so the sync counts this rollout): its progress rows + whether it is complete
  if (formal) { try { fe = await window.YamFormal.nextInfo(formal.formalId); } catch (e) { ui.toast("error", `Eval: ${e.message}`); } }
  const has3d = vibeState.resetTask ? await taskHas3dReference(vibeState.resetTask) : false;
  if (nextModal.runId !== runIdOf(s)) return;   // the view moved on while the session was read
  const done = !!(fe && fe.done);
  // AutoEval next steps (hidden under Teachers: html.teachers #vibe-reset-box); Verify only with a 3D reference to score against
  const resetRow = vibeState.resetTask ? `<div id="vibe-reset-box" class="score-actions next-reset">
      <button type="button" class="conn-btn ghost next-record-reset" title="Home the arms, then record a reset demo from this end state (Data collection tab)">● Record reset demo</button>
      <button type="button" class="conn-btn ghost next-auto-reset" title="Run the task's reset policy once">↺ Auto-reset</button>
      ${has3d ? `<button type="button" class="conn-btn ghost next-verify" title="Score the live scene against the task's 3D ICs (chamfer + per-object)">⌖ Verify</button>` : ""}
      <div id="vibe-reset-readout" class="hint mono"></div></div>` : "";
  const pausable = !!(es && !formal && es.evalId && !es.icId);   // a plain eval session can be left and continued later
  const actions = (run, exit) => `<div class="score-actions">${run ? `<button type="button" class="big-btn next-run">${run}</button>` : ""}
      ${done ? `<button type="button" class="big-btn next-report">Report</button>` : ""}
      ${pausable ? `<button type="button" class="conn-btn ghost next-pause">${teachersMode() ? "Pause" : "Pause eval"}</button>` : ""}
      <button type="button" class="conn-btn ghost next-exit">${exit}</button></div>${resetRow}`;
  const ag = !formal && s.agentic && !s.agentic.error ? `<div class="next-agentic subtle">${esc(agenticLine(s.agentic))}</div>` : "";   // blind in a ranked eval
  const body = ag + (formal ? `${fe ? fe.side : ""}${actions(done ? "" : "Next rollout", done ? (fe.canExtend && !teachersMode() ? "Review / extend eval" : "Exit") : "Exit eval")}`
    : es ? `<div class="next-tally">${es.total}${es.planned ? ` of ${es.planned}` : ""} rollout${es.total === 1 && !es.planned ? "" : "s"} scored · ${es.success} ${es.success === 1 ? "success" : "successes"}</div>
      <div class="next-prompt-ro">${esc(es.taskLabel || s.prompt || "")}</div>${actions("Run again", "Exit")}`
    : `<input id="next-prompt" type="text" aria-label="Language prompt" placeholder="language instruction" value="${esc(s.prompt || "")}">
      ${nextTaskLine(s)}${actions("Run again", "Exit")}`);
  const old = $("#next-modal"); if (old) old.remove();
  const el = document.createElement("div");
  el.id = "next-modal"; el.className = "score-modal next-modal";
  el.setAttribute("role", "dialog"); el.setAttribute("aria-modal", "true"); el.setAttribute("aria-labelledby", "next-modal-title");
  el.innerHTML = `<div class="score-card">
    <h2 id="next-modal-title">${done ? (fe.budgetExhausted ? "Stopped, evaluation budget exhausted" : fe.canExtend ? "Planned target reached" : "Eval complete") : "Next 🏃"}</h2>
    ${body}
  </div>`;
  const leave = () => { nextModal.done = runIdOf(s); el.remove(); };
  el.addEventListener("click", async (e) => {
    if (e.target.closest(".next-run")) {
      if (formal) { el.remove(); window.YamFormal.next(formal.formalId); }
      else if (es) { el.remove(); evalNextRollout(); }
      else { const p = el.querySelector("#next-prompt"); const txt = p ? p.value : null; leave(); rerunVibe(txt); }   // close now; the staged gate takes over (it popped back up)
      return;
    }
    if (e.target.closest(".next-report")) { leave(); window.YamFormal.report(formal.formalId); return; }
    const out = el.querySelector("#vibe-reset-readout");
    if (e.target.closest(".next-auto-reset")) { resetScene(out); return; }
    if (e.target.closest(".next-verify")) { verifyScene(out); return; }
    if (e.target.closest(".next-record-reset")) { if (await recordResetDemo(out)) leave(); return; }
    const p = e.target.closest(".next-pause");
    if (p) { p.disabled = true; if (await pauseEvalSession()) { leave(); resetVibeView(); showView("formal"); } else p.disabled = false; return; }
    const x = e.target.closest(".next-exit"); if (!x) return;
    x.disabled = true;
    if (formal) {   // Exit eval asks save-or-discard (YamFormal.exit) and lands on the Evals tab; a cancel keeps the popup
      if (done) { leave(); showView("formal"); return; }
      await window.YamFormal.vibeExit();
      if (state.tab !== "vibe") leave(); else x.disabled = false;
      return;
    }
    if (es) {
      await endEvalSession();
      if (vibeState.evalSession) { x.disabled = false; return; }   // the end failed: stay
      if (vibeState.evalResult) {   // the session's result card (Push to leaderboard, View in History, Done → Models) takes the popup
        nextModal.done = runIdOf(s); $("#vibe-eval").innerHTML = "";
        el.querySelector(".score-card").innerHTML = `<div class="next-result"></div>`; renderEvalResult(); return;
      }
    }
    leave(); resetVibeView(); showView("models");
  });
  ($("#view-vibe") || document.body).appendChild(el);
  const pi = el.querySelector("#next-prompt");
  if (pi) {
    pi.addEventListener("keydown", (e) => { if (e.code === "Enter" || e.code === "NumpadEnter") { e.preventDefault(); const txt = pi.value; leave(); rerunVibe(txt); } });   // Enter = Run again
    pi.focus(); pi.select();   // type the next prompt straight away, or Enter to run the same one
  }
}
// Called by every poll: opens the Next popup once the step is "next" (once per rollout; not again after Exit) and drops
// a popup that belongs to another rollout.
function nextModalSync(s, step) {
  const id = runIdOf(s);
  const el = $("#next-modal"); if (el && nextModal.runId !== id) el.remove();
  if (vibeState.staged || step !== "next" || nextModal.runId === id || nextModal.done === id || vibeState.evalResult) return;
  if ((s.start_body || {}).reset_debug) { nextModal.done = id; finishAutoReset(s); return; }   // no popup: the staged run's gate comes back
  nextModal.runId = id; openNextModal(s);
}
// One line of judge state for the live header: "Astra: watching · local 0.42" while running, then the verdict line
// ("Astra: success — teabag_in_pot (7, 10); p=0.93") with the judge's record behind a details toggle.
function autoSuccessRow(s) {
  const mode = s && s.auto_success && s.auto_success !== "off" ? s.auto_success : null;
  if (!mode || !s.active) return "";          // after the run the judge's grade is in the sidebar's Score step
  const live = s.auto_judge, done = s.auto_verdict;
  let text, detail = null;
  let extra = "";
  if (done) {
    text = done.explanation || `${mode}: ${done.outcome}`;
    extra = ` <span class="jl-p">${esc(window.judgeSuccessText(done.p_success))}</span>${window.judgeChecksStrip(done.checks)}`;
    detail = { backend: done.backend, outcome: done.outcome, p_success: done.p_success, calls: done.calls, cost_usd: done.cost_usd,
               decided_at_s: done.decided_at_s, checks: done.checks, evidence_frames: done.evidence_frames };
  } else if (live) {
    const st = live.status === "success" ? "success" : (live.streak ? `confirming ${live.streak}/${live.confirmations}` : "watching");
    const p = live.last && live.last.p_success != null ? ` · p ${Number(live.last.p_success).toFixed(2)}` : "";
    const lp = live.local_p != null ? ` · local ${Number(live.local_p).toFixed(2)}` : "";
    text = live.status === "success" && live.explanation ? live.explanation : `${mode[0].toUpperCase()}${mode.slice(1)}: ${st}${p}${lp} · ${live.calls || 0} calls`;
  } else {
    text = `${mode[0].toUpperCase()}${mode.slice(1)}: waiting for the episode`;
  }
  const more = detail ? `<details data-keep="auto-detail" style="display:inline-block;margin-left:0.4rem;"><summary class="subtle tiny" style="cursor:pointer;display:inline;">detail</summary><pre class="tiny" style="white-space:pre-wrap;max-height:14rem;overflow:auto;">${esc(JSON.stringify(detail, null, 1))}</pre></details>` : "";
  return `<div class="live-row auto-success-row"><span class="live-k">Auto success</span><span class="live-v">${esc(text)}${extra}${more}</span></div>`;
}
// Replace a container's HTML without losing which <details data-keep="…"> the operator opened: polled panes are
// rebuilt every second, and a plain innerHTML swap snaps every disclosure back to its default.
window.setHtmlKeepDetails = function setHtmlKeepDetails(el, html) {
  const open = {};
  el.querySelectorAll("details[data-keep]").forEach((d) => { open[d.dataset.keep] = d.open; });
  el.innerHTML = html;
  el.querySelectorAll("details[data-keep]").forEach((d) => { if (d.dataset.keep in open) d.open = open[d.dataset.keep]; });
};
// "success 72%" instead of a bare probability; "—" when the judge gave no number.
window.judgeSuccessText = (p) => (p == null ? "—" : `success ${Math.round(Number(p) * 100)}%`);
// One small chip per rubric check (✓ passed · ✗ failed · ? uncertain), the subtask text as the tooltip.
window.judgeChecksStrip = function judgeChecksStrip(checks) {
  const mark = { PASSED: ["✓", "ok-chip"], FAILED: ["✗", "bad-chip"], UNCERTAIN: ["?", ""] };
  return (checks || []).length ? `<span class="jl-checks">${checks.map((c) => {
    const [m, cls] = mark[String(c.status || "").toUpperCase()] || ["?", ""];
    return `<span class="chip sm ${cls}" title="${esc(c.text || c.id || "")}${c.evidence ? ` — ${esc(c.evidence)}` : ""}">${m} ${esc(String(c.id || "").replace(/_/g, " "))}</span>`;
  }).join("")}</span>` : "";
};
// Judge log rows: one line per call (time · decision · success % · checks · latency); a click opens the checks table,
// the prompt and the model's answer. Shared with the History record (static/history.js).
window.judgeLogHtml = function judgeLogHtml(entries, open) {
  open = open || new Set();
  const chip = (d) => {
    const k = String(d || "");
    const cls = k === "stop" ? "ok-chip" : k.startsWith("confirm") ? "warn-chip" : k === "error" ? "bad-chip" : "";
    return `<span class="chip sm ${cls}">${esc(k === "stop" ? "STOP · success" : k)}</span>`;
  };
  const fold = (txt) => {
    const lines = String(txt || "").split("\n");
    if (lines.length <= 8) return `<pre class="jl-pre">${esc(txt || "")}</pre>`;
    return `<pre class="jl-pre jl-folded" data-full="${esc(txt)}">${esc(lines.slice(0, 8).join("\n"))}\n…</pre><button type="button" class="chip sm jl-more">show all</button>`;
  };
  const table = (checks) => !(checks || []).length ? "" : `<div class="jl-k">Checks</div><table class="jl-table">${checks.map((c) =>
    `<tr><td>${window.judgeChecksStrip([{ ...c, evidence: "" }])}</td><td>${esc(c.text || "")}</td><td class="subtle">${esc(c.evidence || "")}</td><td class="subtle">${(c.evidence_frames || []).length ? `frames ${esc(c.evidence_frames.join(", "))}` : ""}</td></tr>`).join("")}</table>`;
  return entries.map((e, i) => {
    const pa = e.parsed || {};
    const t = e.t_s != null ? `${Math.round(e.t_s)}s` : "";
    const lat = e.latency_ms != null ? `${(e.latency_ms / 1000).toFixed(1)}s` : "";
    const isOpen = open.has(i);
    return `<div class="jl-row${isOpen ? " open" : ""}" data-i="${i}">
      <div class="jl-line"><span class="jl-t">${esc(t)}</span>${chip(e.decision)}<span class="jl-p">${esc(window.judgeSuccessText(pa.p_success))}</span>${pa.hard_failure ? `<span class="chip sm bad-chip">hard failure: ${esc(pa.hard_failure)}</span>` : ""}${window.judgeChecksStrip(pa.checks)}<span class="jl-lat">${esc(lat)}</span>${e.error ? `<span class="jl-err">${esc(e.error)}</span>` : ""}</div>
      ${isOpen ? `<div class="jl-body">
        ${table(pa.checks)}
        <div class="jl-k">Prompt <span class="jl-frames">${esc((e.frames || []).length)} frames</span></div>${fold(e.prompt)}
        <div class="jl-k">Answer</div>${fold(e.response_raw)}
      </div>` : ""}
    </div>`;
  }).join("");
};
// click handling shared by both hosts: a row toggles open, "show all" unfolds a long prompt / answer
window.wireJudgeLog = function wireJudgeLog(box, open, repaint) {
  box.onclick = (e) => {
    const more = e.target.closest(".jl-more");
    if (more) { const pre = more.previousElementSibling; pre.textContent = pre.dataset.full; pre.classList.remove("jl-folded"); more.remove(); return; }
    const row = e.target.closest(".jl-row"); if (!row) return;
    const i = Number(row.dataset.i);
    if (open.has(i)) open.delete(i); else open.add(i);
    repaint();
  };
};
// Live panel under the camera feed: shows while the detector is on; fetches new entries as the poll's log_n grows.
const judgeLogState = { sid: null, entries: [], open: new Set(), fetching: false };
function renderJudgeLog(s) {
  const box = $("#vibe-judge-log"); if (!box) return;
  const mode = s && s.auto_success && s.auto_success !== "off" ? s.auto_success : null;
  if (!mode || !s.session_id) { box.classList.add("hidden"); return; }
  if (judgeLogState.sid !== s.session_id) { judgeLogState.sid = s.session_id; judgeLogState.entries = []; judgeLogState.open = new Set(); }
  const logN = (s.auto_judge && s.auto_judge.log_n) || (s.auto_verdict && s.auto_verdict.log_n) || 0;
  if (logN > judgeLogState.entries.length && !judgeLogState.fetching) {
    judgeLogState.fetching = true;
    jget(`/vibe/judge_log?since=${judgeLogState.entries.length}`).then((d) => {
      if (d.session_id === judgeLogState.sid) judgeLogState.entries = judgeLogState.entries.concat(d.entries || []);
    }).catch(() => {}).finally(() => { judgeLogState.fetching = false; paintJudgeLog(s.active); });
  }
  box.classList.remove("hidden");
  paintJudgeLog(s.active);
}
// Astra (Agentic family): the model's reasoning trace — tool calls with the model's stated reason, result heads, its text
// and the done decision — tailed from the model host (/vibe/agentic_trace, the poll carries agentic_trace_n). Shown right
// above the runner logs; History keeps the same entries (record.agentic_trace).
const traceState = { sid: null, entries: [], fetching: false, timer: null, live: false, lastRecv: 0 };

// ---- LTX plans: the world-action model's stop-and-go plans (POST /api/rollout/plan from the station, GET /api/vibe/plans live,
// /vibe/history/<sid>/plans afterwards). A plan = one 45-tick chunk; in Gemini decision mode its instruction reads
// "left arm: approach mug -> left arm: grasp mug": the motion of each 0.75 s half. Shown as two plain lists, the subtasks
// predicted for the left and for the right arm (newest at the bottom, the current one bold, repeats collapsed), above
// the cameras. Shared with History (window.plansHtml / window.plansSetTime).
const plansState = { sid: null, entries: [], timer: null, fetching: false, live: false, task: "", bankOpen: null };   // bankOpen: the reader's toggle of the Action bank card (null = automatic)
// "left arm: grasp mug (red mug)" -> {arm: "left", text: "grasp mug (red mug)"}; a hold reason has no arm
function planHalf(text) {
  const m = /^(left|right|both) arms?:\s*(.*)$/.exec(String(text || "").trim());
  return m ? { arm: m[1], text: m[2].replace(/\s*—\s*$/, "") } : { arm: null, text: String(text || "").trim() };
}
function planHalves(e) {
  // a half can name both arms at once: "left arm: hold left corner (towel); right arm: regrasp right corner (towel)"
  const clauses = (half) => half.split(/;\s+(?=(?:left|right|both) arms?:)/).map(planHalf);
  const parts = String(e.instruction || "").split(" -> ");
  const a = clauses(parts[0]), b = parts.length > 1 ? clauses(parts[1]) : a;
  return a.concat(b);
}
// a held plan with an instruction that is not a motion carries the hold reason instead (bank wait); the IK gate gives none
function planHold(e) {
  if (!e.held) return null;
  const h = planHalves(e);
  return h[0].arm ? "held by the safety gate" : (h[0].text || "held");
}
const planClock = (tick) => { const t = Math.max(0, Math.round(Number(tick) / 30)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
// One row per half-plan motion, per arm ("both" goes to both lists); consecutive identical motions collapse into one
// row with a count. opts.started (the History record's start epoch) gives each row a wall-clock window so plansSetTime
// can follow the recorded video (which runs in wall time: planning pauses are in it, robot time skips them).
function planRows(entries, opts) {
  const o = opts || {}, hz = 30, cl = (e) => Number(e.chunk_len) || 45;
  // shortcut: wall window = this plan's post time until the next plan's; the recording start is the session start
  // (a few hundred ms early at most). Upgrade when the station posts per-plan wall timestamps.
  const wall = (i) => (o.started && entries[i].ts ? [entries[i].ts - o.started, (entries[i + 1] ? entries[i + 1].ts : entries[i].ts + (entries[i].wall_s || 0) + cl(entries[i]) / hz) - o.started] : null);
  const rows = { left: [], right: [] };
  entries.forEach((e, i) => {
    const w = wall(i);
    planHalves(e).forEach((h) => {
      if (!h.arm || !h.text) return;
      (h.arm === "both" ? ["left", "right"] : [h.arm]).forEach((arm) => {
        const list = rows[arm], prev = list[list.length - 1];
        if (e.held && !list.length) return;   // a hold before the arm's first motion (bank wait, IK gate) is status, not a row
        if (prev && prev.text === h.text) { if (prev.i !== i) { prev.n += 1; prev.i = i; } if (w) prev.w1 = w[1]; return; }
        list.push({ i, i0: i, tick: Number(e.tick), text: h.text, both: h.arm === "both", n: 1, w0: w ? w[0] : null, w1: w ? w[1] : null });
      });
    });
  });
  return rows;
}
const planRowHtml = (r, cur, step) => `<div class="pl-row${r.i === cur ? " on" : ""}" data-i="${r.i}"${r.w0 != null ? ` data-w0="${r.w0.toFixed(2)}" data-w1="${r.w1.toFixed(2)}"` : ""}>`
  + `<span class="pl-dim">plan ${r.i0 + 1}${r.n > 1 ? `–${r.i + 1}` : ""} · ${planClock(r.tick)}</span> ${step ? `${stepChip(step)}<span class="pl-dim">${step.label} ·</span> ` : ""}${esc(r.text)}`
  + `${r.both ? ' <span class="pl-dim">(both arms)</span>' : ""}${r.n > 1 ? ` <span class="pl-dim">×${r.n}</span>` : ""}</div>`;
// The Action bank card: the task's motion list Gemini wrote, as the station client read it from the adapter console
// (plan record `bank` = {task, steps: [{arm, step, when, kind}]}; the latest record that carries one wins, so a rewrite
// replaces it). Grouped by arm, each motion with its when-condition under it and, on the right, how often the planner
// has picked it so far; the motions of the current plan are bold. Open while the bank waits for Accept (so it can be
// read first), collapsed once planning runs; opts.bankOpen (true/false) is the reader's own toggle and wins.
// The latest bank in the plan records (a rewrite replaces it), its steps labelled once for the card and the timeline:
// happy-path steps numbered in bank order across both arms (L3 and R3 are the same either-arm step), fix-ups f1.., both-arms
// steps B1... Template motions "{arm} arm: X" (parse_bank arm "") belong to both arm columns with the prefix stripped.
const bankStepText = (st) => String(st.step || "").replace(/^\{arm\}\s*arms?:\s*/i, "");
function bankSteps(entries) {
  let bank = null;
  for (let i = entries.length - 1; i >= 0 && !bank; i--) if (entries[i].bank && Array.isArray(entries[i].bank.steps)) bank = entries[i].bank;
  if (!bank) return null;
  const either = (st) => !st.arm || st.arm === "{arm}";
  const out = {bank, left: [], right: [], both: []};
  let n = 0, nf = 0, nb = 0;
  bank.steps.forEach((st) => {
    const fix = st.kind === "fixup", text = bankStepText(st);
    if (st.arm === "both") { out.both.push({idx: ++nb, label: `B${nb}`, text, st, fix}); return; }
    const idx = fix ? ++nf : ++n;
    ["left", "right"].forEach((arm) => { if (st.arm === arm || either(st)) out[arm].push({idx, label: `${arm[0].toUpperCase()}${fix ? "f" : ""}${idx}`, text, st, fix}); });
  });
  return out;
}
// One muted colour per happy-path step index (L3 and R3 share it), fix-ups grey, both-arms/hold in ink; 10 hues at
// ~55 % saturation that read in light and dark. Anthony 2026-12-09: colour-code the predicted subtasks, no charts.
const STEP_PALETTE = ["#5b8def", "#d4a03a", "#5fb37a", "#c86f8f", "#8f7fd6", "#4fa9b8", "#d08a5a", "#8aa64d", "#b36fc2", "#6c8fa3"];
const stepColor = (s) => (s.fix ? "#9a9a9a" : s.label[0] === "B" ? "currentColor" : STEP_PALETTE[(s.idx - 1) % STEP_PALETTE.length]);
const stepChip = (s) => `<span class="pl-chip" style="background:${stepColor(s)}"></span>`;
const normMotion = (t) => String(t || "").trim().toLowerCase().replace(/[.\s]+$/, "");
// (arm, motion text) -> the labelled bank step, by exact text after the arm prefix; null when the motion is not in the bank
function bankLookup(entries) {
  const B = bankSteps(entries); if (!B) return () => null;
  const m = {left: {}, right: {}};
  ["left", "right"].forEach((a) => B[a].forEach((s) => { m[a][normMotion(s.text)] = s; }));
  B.both.forEach((s) => ["left", "right"].forEach((a) => { m[a][normMotion(s.text)] = m[a][normMotion(s.text)] || s; }));
  return (arm, text) => (arm === "both" ? m.left[normMotion(text)] || m.right[normMotion(text)] : (m[arm] || {})[normMotion(text)]) || null;
}
function bankHtml(entries, opts, cur) {
  const B = bankSteps(entries);
  if (!B) return "";
  const bank = B.bank, picks = {}, now = new Set();
  entries.forEach((e, i) => { if (e.held) return; planHalves(e).forEach((h) => { if (!h.arm) return; const k = `${h.arm}|${h.text}`; picks[k] = (picks[k] || 0) + 1; if (i === cur) now.add(k); }); });
  const hold = planHold(entries[cur]) || "";
  const waiting = /waiting for 'ok'|^write$|bank to be written|writing the bank/i.test(hold);   // open while the bank is written and until it is accepted
  const open = typeof opts.bankOpen === "boolean" ? opts.bankOpen : (!!opts.live && waiting);
  const group = (arm, title) => { const steps = B[arm]; if (!steps.length) return "";
    return `<div class="pl-bank-arm">${title}</div>` + steps.map((s) => { const k = `${arm}|${s.text}`;
      return `<div class="pl-bank-row${now.has(k) ? " on" : ""}${s.fix ? " fixup" : ""}"><span class="pl-bank-step">${stepChip(s)}<span class="pl-dim">${s.label} ·</span> ${esc(s.text)}</span>`
        + `<span class="pl-bank-n">${picks[k] ? `×${picks[k]}` : ""}</span>${s.st.when ? `<div class="pl-bank-when">when: ${esc(s.st.when)}</div>` : ""}</div>`; }).join(""); };
  const same = (x) => String(x || "").toLowerCase().replace(/[.\s]+$/, "");
  return `<details class="pl-bank"${open ? " open" : ""}><summary>Action bank · ${bank.steps.length} motions${esc(bank.task && same(bank.task) !== same(opts.task) ? ` · ${bank.task}` : "")}</summary>`
    + `<div class="pl-bank-cols"><div>${group("left", "Left arm")}</div><div>${group("right", "Right arm")}</div></div>` + group("both", "Both arms") + `</details>`;
}
// Gemini's pick: what the planner ranked for ONE plan (record `decision` from the adapter: top_choices.first_half /
// second_half = [[motion, p], …], the chosen motion = first / second). Plain text, the chosen option bold, p as a
// percentage; below it a collapsed per-plan list (newest first) of the top pick and its confidence, so a run of low
// confidences is visible at a glance. `idx` is the plan shown (the live current plan, or the one under the History video).
function pickHtml(entries, idx) {
  const e = entries[idx], d = e && e.decision;
  const pct = (p) => `${Math.round(Number(p) * 100)}%`;
  const lookup = bankLookup(entries), tag = (m) => { const h = planHalf(m), st = h.arm ? lookup(h.arm, h.text) : null; return st ? `${stepChip(st)}<span class="pl-dim">${st.label} ·</span> ` : ""; };
  // one muted bar per ranked option (width = p, the motion's chip colour), label + percentage at the end, the chosen one bold
  const bar = (m, p) => { const h = planHalf(m), st = h.arm ? lookup(h.arm, h.text) : null;
    return `<span class="pl-pick-bar" style="width:${Math.max(0, Math.min(100, Number(p) * 100)).toFixed(1)}%;background:${st ? stepColor(st) : "var(--subtle)"}"></span>`; };
  const half = (title, opts, chosen) => `<div class="pl-pick-half"><span class="pl-dim">${title}</span>` + (opts || []).slice(0, 3).map(([m, p]) =>
    `<div class="pl-pick-opt${m === chosen ? " on" : ""}" title="${esc(m)} · ${pct(p)}">${bar(m, p)}<span class="pl-pick-txt">${tag(m)}${esc(m)} <span class="pl-dim">${pct(p)}</span></span></div>`).join("") + `</div>`;
  const now = d && d.top_choices ? `<div class="pl-pick-now">${half("first half", d.top_choices.first_half, d.first)}${half("second half", d.top_choices.second_half, d.second)}</div>`
    : `<div class="pl-dim">${e && e.held ? "held · no pick" : "no pick recorded for this plan"}</div>`;
  const hist = entries.map((x, i) => x.decision && x.decision.top_choices ? [i, x] : null).filter(Boolean).reverse().map(([i, x]) =>
    `<div class="pl-row${i === idx ? " on" : ""}"><span class="pl-dim">plan ${i + 1} · ${planClock(x.tick)} · ${pct(x.decision.first_confidence)}</span> ${esc(planHalf(x.decision.first).text || x.decision.first)}</div>`).join("");
  return `<div class="pl-pick" data-i="${idx}"><div class="pl-title">Gemini's pick · plan ${idx + 1}</div>${now}`
    + (hist ? `<details class="pl-pick-hist"><summary>top pick per plan</summary>${hist}</details>` : "") + `</div>`;
}
// "What the policy sees": the 768x192 composite (top | left wrist | right wrist) the adapter fed the model for the plan
// shown, so a wrong camera or crop shows at a glance (yukon fed the front camera as "top" for a week, 2026-12-08). Max's
// training tiles (batch_value_learning apps/planner_harness/console/reference_frames) sat under it in a fold until
// 2026-12-09 (Anthony: remove).
function obsHtml(entries, idx, o) {
  let i = -1;
  for (let k = idx; k >= 0 && i < 0; k--) if (entries[k].observation && entries[k].observation.file) i = k;
  if (i < 0) return "";
  const e = entries[i], base = o.obsBase != null ? o.obsBase : api("");
  const src = o.live ? `${base}/vibe/plan_observation/${e.i}.jpg` : o.predUrl ? o.predUrl(e.i, "obs.jpg") : `${base}/vibe/history/${encodeURIComponent(o.sid || "")}/prediction/${e.i}/obs.jpg`;
  return `<div class="pl-obs" data-i="${i}"><div class="pl-title">What the policy sees <span class="pl-dim">· plan ${i + 1}</span></div>`
    + `<img class="pl-obs-img" src="${src}" alt="the composite the policy was given"><div class="pl-obs-labs"><span>top</span><span>left wrist</span><span>right wrist</span></div></div>`;
}
window.plansHtml = function plansHtml(entries, opts) {
  const o = opts || {}, live = !!o.live;
  const task = o.task ? `<div class="pl-task">${esc(o.task)}${o.outcome ? ` <span class="pl-dim">· ${esc(o.outcome)}</span>` : ""}</div>` : "";
  if (!entries.length) return `${task}<div class="pl-empty subtle">${live ? "waiting for the first plan…" : "no plans"}</div>`;
  const rows = planRows(entries, o), cur = entries.length - 1, lookup = bankLookup(entries);
  const col = (arm, title) => `<div class="pl-col"><div class="pl-title">${title}</div><div class="pl-list" data-arm="${arm}">`
    + `${rows[arm].length ? rows[arm].map((r) => planRowHtml(r, cur, lookup(r.both ? "both" : arm, r.text))).join("") : '<div class="pl-dim">no motion yet</div>'}</div></div>`;
  // a thin strip per arm, one block per plan coloured by the chosen first-half motion (gap = held / not in the bank)
  // the strip starts at the arm's first plan with a motion: the holds before Accept (and any pick-less plan before the first
  // motion) draw nothing; gaps after the first motion stay, they carry information (Anthony 2026-12-09). data-i = entry index.
  const strip = (arm) => { const blocks = entries.map((e, i) => {
    const h = e.held ? null : planHalves(e).slice(0, Math.ceil(planHalves(e).length / 2)).find((c) => c.arm === arm || c.arm === "both");
    const st = h ? lookup(h.arm, h.text) : null;
    const title = h ? `plan ${i + 1} · ${planClock(e.tick)} · ${st ? st.label + " " : ""}${h.text}` : `plan ${i + 1} · ${planClock(e.tick)} · ${e.held ? "held" : "no motion"}`;
    return {st, html: `<span class="pl-strip-b${i === cur ? " on" : ""}${st ? "" : " gap"}" data-i="${i}" title="${esc(title)}"${st ? ` style="background:${stepColor(st)}"` : ""}></span>`}; });
    const first = blocks.findIndex((b) => b.st);
    return `<div class="pl-strip" data-arm="${arm}">${first < 0 ? "" : blocks.slice(first).map((b) => b.html).join("")}</div>`; };
  const picks = entries.some((e) => e.decision) ? pickHtml(entries, cur) : "";   // lanes started before 2026-12-01 send no decision
  return `${task}${obsHtml(entries, cur, o)}${bankHtml(entries, o, cur)}<div class="pl-cols">${strip("left")}${strip("right")}</div><div class="pl-cols">${col("left", "Left arm")}${col("right", "Right arm")}</div>${picks}`;
};
// newest rows sit at the bottom: keep both lists scrolled to the end whenever they are redrawn
window.plansScrollEnd = function plansScrollEnd(root) { if (root) root.querySelectorAll(".pl-list").forEach((l) => { l.scrollTop = l.scrollHeight; }); };
// Follow a recorded video (History): bold each list's row under wall-clock `seconds` and keep it in view.
window.plansSetTime = function plansSetTime(root, seconds, entries) {
  if (!root || !entries || !entries.length) return;
  root.querySelectorAll(".pl-list").forEach((list) => {
    const rows = Array.from(list.querySelectorAll(".pl-row[data-w0]"));
    let hit = null; rows.forEach((r) => { if (Number(r.dataset.w0) <= seconds) hit = r; });
    rows.forEach((r) => r.classList.toggle("on", r === hit));
    if (hit) hit.scrollIntoView({ block: "nearest" });
  });
  let idx = -1; entries.forEach((e, i) => { if (e.ts != null && root._plansStart != null && e.ts - root._plansStart <= seconds) idx = i; });
  const ob = root.querySelector(".pl-obs");   // the policy-input strip follows the plan under the video
  if (ob && idx >= 0 && root._plansOpts) { const h = obsHtml(entries, idx, root._plansOpts); if (h && !h.startsWith(`<div class="pl-obs" data-i="${ob.dataset.i}"`)) ob.outerHTML = h; }
  if (idx >= 0) root.querySelectorAll(".pl-strip-b").forEach((b) => b.classList.toggle("on", Number(b.dataset.i) === idx));   // the colour strips mark the plan under the video
  const pick = root.querySelector(".pl-pick");   // Gemini's pick follows the plan under the video as well
  if (pick) {
    if (idx >= 0 && String(idx) !== pick.dataset.i) { const open = !!(pick.querySelector(".pl-pick-hist") || {}).open; pick.outerHTML = pickHtml(entries, idx);
      const h = root.querySelector(".pl-pick-hist"); if (h && open) h.open = true; }
  }
};
// Operator input for the LTX adapter's console: one button, "Accept bank", shown only while the adapter waits for the
// written motion bank to be accepted, and a small "Rewrite bank" link; the adapter's reply and the hold reason share one
// quiet line. A new task is the instruction given at launch; nothing is typed mid-run.
const ltxCmd = { busy: false, reply: "", replyAt: 0 };
function ltxHold() {   // a bank waiting for Accept shows even if the newest record is a later hold or a write retry
  const E = plansState.entries, last = E[E.length - 1];
  const waiting = E.slice(-3).map(planHold).find((h) => h && /waiting for 'ok'/.test(h));
  return waiting || (last ? planHold(last) : null);
}
function ltxHoldLine() {
  const hold = ltxHold(); if (!hold) return "";
  if (/waiting for 'ok'/.test(hold)) return "bank written · waiting for Accept";
  if (/writing the bank failed/i.test(hold)) return "bank write failed · the adapter retries on the next plan";
  if (/^write$/.test(hold) || /bank to be written/i.test(hold)) return "writing the bank from the cameras…";
  return `held · ${hold}`;
}
function paintLtxStatus() {
  const row = $("#vibe-plans-cmd"); if (!row) return;
  // The client queues the word and sends it right before its next plan request, so the adapter's answer arrives in a
  // later plan record (command_reply); until then the line says so.
  if (ltxCmd.reply === "queued") {
    const answered = plansState.entries.find((e) => e.command_reply && Number(e.ts || 0) * 1000 >= ltxCmd.replyAt - 2000);
    if (answered) { ltxCmd.reply = answered.command_reply; ltxCmd.replyAt = Date.now(); }
  }
  const waiting = plansState.live && /waiting for 'ok'/.test(ltxHold() || "") && ltxCmd.reply !== "queued";
  $("#vibe-plans-accept").classList.toggle("hidden", !waiting);
  $("#vibe-plans-rewrite").classList.toggle("hidden", !plansState.live);
  row.querySelectorAll("[data-ltx]").forEach((b) => { b.disabled = ltxCmd.busy; });
  const st = $("#vibe-plans-status"); if (!st) return;
  const fresh = ltxCmd.reply && (ltxCmd.reply === "queued" || Date.now() - ltxCmd.replyAt < 15000);
  st.textContent = fresh ? (ltxCmd.reply === "queued" ? "queued · applies at the next plan" : ltxCmd.reply)
    : (plansState.live ? ltxHoldLine() : "");
}
function sendLtxCommand(cmd) {
  if (ltxCmd.busy) return;
  ltxCmd.busy = true; ltxCmd.reply = "sending…"; ltxCmd.replyAt = Date.now(); paintLtxStatus();
  jpost(`/vibe/ltx_command?command=${encodeURIComponent(cmd)}`)
    .then((d) => { ltxCmd.reply = d.reply || "sent"; })
    .catch((e) => { ltxCmd.reply = String(e.message || e); })
    .finally(() => { ltxCmd.busy = false; ltxCmd.replyAt = Date.now(); paintLtxStatus(); });
}
function renderPlans(s) {
  const box = $("#vibe-plans"); if (!box) return;
  if (rankedEval()) { box.classList.add("hidden"); stopPlansTimer(); return; }   // blind: only the ltx family has plans
  const isLtx = s && (LTX_VARIANTS[s.model] || LTX_VARIANTS[s.family_key] || /^(LTX|Optimist)/.test(String(s.family || "")));
  if (!isLtx || !s.session_id) { box.classList.add("hidden"); stopPlansTimer(); return; }
  if (plansState.sid !== s.session_id) { plansState.sid = s.session_id; plansState.entries = []; plansState.bankOpen = null; }
  plansState.live = !!s.active; plansState.task = s.prompt || s.instruction || "";
  box.classList.remove("hidden");
  if (s.active) { if (!plansState.timer) plansState.timer = setInterval(fetchPlans, 1000); fetchPlans(); }
  else { stopPlansTimer(); fetchPlans(); }   // one last pull once the run is over
}
function stopPlansTimer() { if (plansState.timer) { clearInterval(plansState.timer); plansState.timer = null; } }
function resetPlans() {
  stopPlansTimer();
  plansState.sid = null; plansState.entries = []; plansState.live = false; plansState.fetching = false; plansState.bankOpen = null;
  const box = $("#vibe-plans"); if (box) { box.innerHTML = ""; box.classList.add("hidden"); }
}
function fetchPlans() {
  if (plansState.fetching || !plansState.sid) { paintPlans(); return; }
  plansState.fetching = true;
  const sid = plansState.sid;
  jget(`/vibe/plans?since=${plansState.entries.length}`).then((d) => {
    if (d.session_id === sid && (d.entries || []).length) plansState.entries = plansState.entries.concat(d.entries);
  }).catch(() => {}).finally(() => { plansState.fetching = false; paintPlans(); });
}
function paintPlans() {
  const box = $("#vibe-plans"); if (!box) return;
  const n = plansState.entries.length, held = plansState.entries.filter((e) => e.held).length;
  if (!$("#vibe-plans-body")) {
    setHtmlKeepDetails(box, `<details class="jl" data-keep="ltx-plans" open><summary><span class="lp-title" style="margin:0;display:inline;">Plans</span> <span class="jl-count" id="vibe-plans-count"></span></summary>`
      + `<div class="pl-cmd" id="vibe-plans-cmd"><span class="pl-dim" id="vibe-plans-status"></span>`
      + `<button type="button" class="mini-btn hidden" id="vibe-plans-accept" data-ltx="ok" title="accept the motion bank Gemini wrote for this task (adapter console: ok)">Accept bank</button>`
      + `<a href="#" class="pl-link hidden" id="vibe-plans-rewrite" data-ltx="rewrite" title="write the bank again from the current cameras (adapter console: r)">Rewrite bank</a></div>`
      + `<div id="vibe-plans-body"></div></details>`);
    $("#vibe-plans-cmd").addEventListener("click", (ev) => { const b = ev.target.closest("[data-ltx]"); if (b) { ev.preventDefault(); sendLtxCommand(b.dataset.ltx); } });
    // the reader's open/close of the Action bank card survives the redraw that every new plan brings ("toggle" does not bubble: capture)
    $("#vibe-plans-body").addEventListener("toggle", (ev) => { if (ev.target.classList.contains("pl-bank")) plansState.bankOpen = ev.target.open;
      }, true);
  }
  const cnt = $("#vibe-plans-count"); if (cnt) cnt.textContent = n ? `${n} plan${n === 1 ? "" : "s"}${held ? ` · ${held} held` : ""}` : (plansState.live ? "waiting for the first plan" : "no plans");
  { const sum = $("#vibe-imag-sum"); if (sum) sum.textContent = plansState.entries.length ? `· plan ${plansState.entries.length}` : ""; }
  const body = $("#vibe-plans-body"); const html = window.plansHtml(plansState.entries, { live: plansState.live, task: plansState.task, bankOpen: plansState.bankOpen });
  if (body && body.innerHTML !== html) { body.innerHTML = html; window.plansScrollEnd(body); }
  paintLtxStatus();
}

function renderAgenticTrace(s) {
  const box = $("#vibe-trace"); if (!box) return;
  if (rankedEval()) { box.classList.add("hidden"); stopTraceTimer(); return; }   // blind: only an Astra model has one
  const isAgentic = s && (s.family === "agentic" || String(s.model || "").startsWith("agentic") || s.model === "astranomy" || s.family === "astranomy" || String(s.model || "").startsWith("simbench__") || s.family === "simbench");
  if (!isAgentic || !s.session_id) { box.classList.add("hidden"); stopTraceTimer(); return; }
  if (traceState.sid !== s.session_id) { traceState.sid = s.session_id; traceState.entries = []; traceState.lastRecv = 0; }
  traceState.live = !!s.active;
  box.classList.remove("hidden");
  // the trace has its own 1 s cadence while the run is live (the poll runs slower and the model's steps land in bursts);
  // once the run is over the poll's agentic_trace_n still pulls the last rows
  if (s.active) { if (!traceState.timer) traceState.timer = setInterval(fetchAgenticTrace, 1000); fetchAgenticTrace(); }
  else { stopTraceTimer(); if ((s.agentic_trace_n || 0) > traceState.entries.length) fetchAgenticTrace(); else paintAgenticTrace(false); }
}
function stopTraceTimer() { if (traceState.timer) { clearInterval(traceState.timer); traceState.timer = null; } }
// a fresh Vibe page (new run, station switch): no previous run's trace in the panel or in memory
function resetAgenticTrace() {
  stopTraceTimer();
  traceState.sid = null; traceState.entries = []; traceState.lastRecv = 0; traceState.live = false; traceState.fetching = false;
  const box = $("#vibe-trace"); if (box) { box.innerHTML = ""; box.classList.add("hidden"); }
}
function fetchAgenticTrace() {
  if (traceState.fetching || !traceState.sid) { paintAgenticTrace(traceState.live); return; }
  traceState.fetching = true;
  const sid = traceState.sid;
  jget(`/vibe/agentic_trace?since=${traceState.entries.length}`).then((d) => {
    if (d.session_id === sid && (d.entries || []).length) {
      const now = Date.now();
      traceState.entries = traceState.entries.concat(d.entries.map((e) => Object.assign({ recv: now }, e)));
      traceState.lastRecv = now;
    }
  }).catch(() => {}).finally(() => { traceState.fetching = false; paintAgenticTrace(traceState.live); });
}
function paintAgenticTrace(live) {
  const box = $("#vibe-trace"); if (!box) return;
  const n = traceState.entries.length, s = vibeState.current || {};
  if (!$("#vibe-trace-body")) {
    setHtmlKeepDetails(box, `<details class="jl" data-keep="agentic-trace" open><summary><span class="lp-title" style="margin:0;display:inline;">Astra reasoning</span> <span class="jl-count" id="vibe-trace-count"></span></summary><div id="vibe-trace-body"></div></details>`);
  }
  const cnt = $("#vibe-trace-count"); if (cnt) cnt.textContent = n ? `${n} step${n === 1 ? "" : "s"}` : (live ? "waiting for the model's first call" : "no steps");
  const last = n ? traceState.entries[n - 1] : null;
  // the model is "thinking" while the loop is alive and its last logged step is not a pending tool call: codex emits the
  // next tool_call (and the reason riding on it) only once the model has finished, 3–9 s later — count that up here so
  // the gap reads as model latency, not a stuck panel
  const thinking = live && n && last.kind !== "call" ? Math.max(0, (Date.now() - last.recv) / 1000) : null;
  // the run's clock: the poll's started/ended; a recorded video playing in the grid after the run drives setTraceTime
  window.renderTrace($("#vibe-trace-body"), traceState.entries, { live, now: Date.now(), t0: s.started, end: s.ended, thinking, keep: "tr" });
}
{ const g = $("#vibe-cam-grid"); if (g) g.addEventListener("timeupdate", (ev) => { const b = $("#vibe-trace-body"); if (b && !traceState.live && ev.target.tagName === "VIDEO") window.setTraceTime(b, ev.target.currentTime); }, true); }
function paintJudgeLog(live) {
  const box = $("#vibe-judge-log"); if (!box) return;
  const n = judgeLogState.entries.length;
  const list = $("#vibe-judge-rows");
  if (!list) {
    setHtmlKeepDetails(box, `<details class="jl" data-keep="judge-log" open><summary><span class="lp-title" style="margin:0;display:inline;">Judge log</span> <span class="jl-count" id="vibe-judge-count"></span> ${ui.help(JUDGE_LOG_HELP)}</summary><div class="jl-rows" id="vibe-judge-rows"></div></details>`);
    window.wireJudgeLog($("#vibe-judge-rows"), judgeLogState.open, () => paintJudgeLog(false));
  }
  const cnt = $("#vibe-judge-count"); if (cnt) cnt.textContent = n ? `${n} call${n === 1 ? "" : "s"}` : (live ? "waiting for the first call" : "no calls");
  const rows = $("#vibe-judge-rows");
  const html = window.judgeLogHtml(judgeLogState.entries, judgeLogState.open);
  if (rows.innerHTML !== html) { const atBottom = rows.scrollHeight - rows.scrollTop - rows.clientHeight < 40; rows.innerHTML = html; if (live && atBottom) rows.scrollTop = rows.scrollHeight; }
}
function vibeScoreDone(rec) {
  const v = (rec.verdict === "success" ? '<b class="v-succ">✓ success</b>' : '<b class="v-fail">✗ failure</b>');
  // just the verdict and the credit: the rubric name/version and the "Vibe runs on this rubric" table were noise
  const credit = rec.progress != null ? ` · partial credit <b>${(rec.subtasks || []).length}/${Math.round((rec.subtasks || []).length / rec.progress) || 0}</b> (${Rubric.pct(rec.progress)})` : "";
  if (simpleMode()) {
    const n = (rec.subtasks || []).length, tot = rec.progress ? Math.round(n / rec.progress) : 0;
    return `<div class="cfg-head">Scored</div><div id="vibe-score-result">${teachLines(v, rec.progress != null ? `${n} of ${tot} steps done.` : "")}</div>`;
  }
  return `<div class="cfg-head">Scored</div><div class="hint" id="vibe-score-result">${v}${credit}</div>`;
}

// LIVE: MJPEG of ALL relayed cameras in a grid (UI never opens the cameras itself).
async function startVibeLive() {
  vibeCam.mode = "live";
  { const b = $("#vibe-download-btn"); if (b) b.style.display = "none"; }   // hide the download button while live
  $("#vibe-cam-grid").style.display = "grid";
  await populateVibeCams();
  showVibeLiveGrid();
}
function showVibeLiveGrid() {
  const grid = $("#vibe-cam-grid");
  // depth tiles are off by default (the Depth button in the grid header shows them; remembered per browser)
  const all = (vibeCam.cams || []).filter((c) => vibeCam.showDepth || !c.endsWith("_depth"));
  // the imagined future is not a camera tile: it has its own full-width section at the bottom of the page (Anthony 2026-12-09)
  const cams = all.filter((c) => c !== "prediction");
  { const sec = $("#vibe-imagined"); if (sec) sec.classList.toggle("hidden", !all.includes("prediction")); }
  const pin = vibeCam.policyInput || {};
  // Reconcile the grid PER CAMERA instead of rebuilding it: existing <img> tiles keep their MJPEG connection (the
  // backend live_stream follows relay generations on the same connection), so a new episode, a policy-input flip.
  // frozen tiles (run over, static JPEGs) go back to their live stream on the same <img>: no rebuild, no flash
  if (vibeCam.frozen && cams.length) {
    document.querySelectorAll("#vibe-cam-grid [data-cam] img, #vibe-imagined img[data-still]").forEach((im) => { if (im.dataset.src) im.src = im.dataset.src; else if (im.dataset.still) im.dataset.next = "0"; });
    vibeCam.frozen = false;
  }
  if (!cams.length) return;                       // relay between frames / before the first one: keep what is shown
  { const b = $("#vibe-depth-btn"), on = vibeCam.showDepth; if (b) { b.classList.toggle("hidden", !vibeCam.cams.some((c) => c.endsWith("_depth"))); b.classList.toggle("active", on); b.setAttribute("aria-pressed", String(on)); } }
  vibeCam.builtGen = vibeCam.gen;
  const tiles = new Map(Array.from(grid.children).map((el) => [el.dataset.cam, el]));
  for (const [cam, el] of tiles) if (!cams.includes(cam)) { releaseStreamImgs(el); el.remove(); tiles.delete(cam); }
  const anyPolicy = cams.some((c) => pin[c] === true);   // a policy is running: the relay tagged its model cameras
  // Tiles keep one fixed place: scene, ego, left wrist, right wrist, then anything else by name. The relay lists
  // policy inputs first and that order changes when the policy starts, which would make the feeds jump around.
  const ordered = cams.slice().sort((a, b) => camRank(a) - camRank(b) || a.localeCompare(b));
  for (const c of ordered) {
    const viewOnly = pin[c] === false;   // relayed for the operator's benefit only; the policy never sees it
    let el = tiles.get(c);
    if (!el) {
      el = document.createElement("div");
      el.dataset.cam = c; el.style.position = "relative";
      const still = stillTileKind(c), src = still ? "" : rolloutStreamUrl(c);
      el.innerHTML = `
        <img ${still ? `data-still="${still}"` : `src="${src}" data-src="${src}"`}
             alt="${c}" style="width:100%;background:#05070a;border:1px solid var(--border);border-radius:6px;aspect-ratio:4/3;object-fit:contain;">
        <span class="vibe-cam-label" style="position:absolute;top:4px;left:6px;color:#fff;background:rgba(0,0,0,.6);padding:2px 7px;border-radius:4px;"></span>`;
      // insert at the canonical position so a tile that appears later does not shove the others around
      const next = Array.from(grid.children).find((o) => camRank(o.dataset.cam) > camRank(c) || (camRank(o.dataset.cam) === camRank(c) && o.dataset.cam.localeCompare(c) > 0));
      grid.insertBefore(el, next || null);
      tiles.set(c, el);
    }
    // policy-input styling is refreshed in place — a style change, never a new <img>.
    const img = el.querySelector("img"), lab = el.querySelector(".vibe-cam-label");
    // Agentic runs relay the executor's frames = the bridge's square 384x384 model inputs (the 1280x720 ZED image
    // squashed): a 16:9 box with object-fit fill stretches them back to the cameras' proportions.
    const sq = vibeState.current && (vibeState.current.family === "agentic" || String(vibeState.current.model || "").startsWith("agentic"));
    if (img) { img.style.aspectRatio = sq ? "16/9" : "4/3"; img.style.objectFit = sq ? "fill" : "contain"; }
    const show = !vibeCam.liveIdle && anyPolicy && viewOnly;
    if (img) img.style.borderStyle = show ? "dashed" : "solid";
    const depth = c.endsWith("_depth");   // the depth the policy got for that camera (the daemon's relay, once per plan)
    const label = depth ? `${c.slice(0, -6)} · depth the policy gets · red near, blue far (${DEPTH_TILE_RANGE})`
      : `${c}${show ? ' · not a policy input' : ""}`;
    if (lab && lab.textContent !== label) lab.textContent = label;
    if (lab && depth) lab.title = `The depth map the policy was given for ${c.slice(0, -6)} on its latest plan, as the station computed it `
      + `(TRI Stereo, turned with the camera's image). Colour: turbo, ${DEPTH_TILE_RANGE} from red to blue; black = no depth. Updates once per plan.`;
  }
}
const _CAM_ORDER = ["scene_camera", "ego_camera", "left_wrist_camera", "right_wrist_camera"];
// a camera's depth tile ("<camera>_depth") sits right after that camera
function camRank(c) { if (c.endsWith("_depth")) return camRank(c.slice(0, -6)) + 0.5; if (c === "prediction") return camRank("ego_camera") + 0.75; const i = _CAM_ORDER.indexOf(c); return i < 0 ? _CAM_ORDER.length : i; }   // a world model's imagined future sits beside the ego view
// yam-robot hardware.DEPTH_VIEW_NEAR_M / FAR_M: the depth tiles' colour scale
const DEPTH_TILE_RANGE = "0.1–1.5 m";
async function populateVibeCams() {
  let d; try { d = await jget("/rollout/replay"); } catch { return; }
  vibeCam.cams = (d.cameras || []).filter((c) => !(rankedEval() && String(c).endsWith("_depth")));   // blind: only depth models have depth tiles
  if (d.generation != null) vibeCam.gen = d.generation;   // relay generation (bumped by each /rollout/begin)
  vibeCam.policyInput = d.policy_input || {};   // camera -> false = opened for the live view only, not a model input
}

// Run over: the live grid froze to its last frame (freezeVibeGrid); reveal the "Download video" button
// so the operator can grab the whole trajectory as one 2×2 grid mp4 (built server-side on click).
async function enterVibeReplay() {
  let d; try { d = await jget("/rollout/replay"); } catch { return; }
  const cams = d.cameras || [];
  const b = $("#vibe-download-btn");
  if (b) b.style.display = cams.length ? "" : "none";   // nothing relayed → no video to offer
  const s = vibeState.current;
  if (!rankedEval() && s && s.session_id && String(s.start_body && s.start_body.model || "").startsWith("flexipi")) showPredictionTile(s.session_id);   // blind in a ranked eval
}
// FlexiPi records its imagined video server-side (RGB · DINO · pointmap depth); History attaches it once the episode's
// socket closes. Poll the record for up to a minute and add it to the camera grid as a clearly labelled model-output tile.
async function showPredictionTile(sid) {
  // one tile per predicted modality (prediction_rgb / _dino / _depth, cut from the server's stacked file after the
  // run); the stacked prediction.mp4 itself is never shown, so nothing appears twice
  const grid = $("#vibe-cam-grid"); if (!grid || grid.querySelector("[data-cam^='prediction']")) return;
  // one poller per session: this is called from every redraw, and without the guard each poll started another
  // 20-step loop (~10 History requests a second, the page too busy to send a Save)
  if (showPredictionTile.pending === sid) return;
  showPredictionTile.pending = sid;
  try { await _pollPredictionTile(sid, grid); } finally { if (showPredictionTile.pending === sid) showPredictionTile.pending = null; }
}
async function _pollPredictionTile(sid, grid) {
  for (let i = 0; i < 20; i++) {
    if (!vibeState.current || vibeState.current.session_id !== sid || vibeState.current.active) return;   // a new run took the pane
    let rec; try { rec = await jget(`/vibe/history/${encodeURIComponent(sid)}`); } catch { rec = null; }
    const keys = ["prediction_rgb", "prediction_dino", "prediction_depth"].filter((k) => rec && rec.video && rec.video[k]);
    if (keys.length) {
      for (const k of keys) {
        const el = document.createElement("div"); el.className = "cam-tile"; el.dataset.cam = k;
        el.innerHTML = `<video muted playsinline loop controls preload="metadata" src="${api(`/vibe/history/${encodeURIComponent(sid)}/video/${k}`)}" style="width:100%;display:block;"></video>
          <span class="cam-label" style="font-size:var(--fs-xs);color:#fff;background:rgba(0,0,0,.6);padding:2px 7px"${k === "prediction_rgb" ? ` title="the model's imagined input composite: head above, wrists below"` : ""}>${esc(rec.video[k].label || k)} — model output, not a camera</span>`;
        grid.appendChild(el);
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}
// Build + download the just-run trajectory as a single mp4 (all cameras tiled 2×2). The server stitches
// the buffered frames with ffmpeg on demand, so give the button a "building…" state while it works.
async function downloadVibeVideo() {
  const b = $("#vibe-download-btn"); if (!b || b.disabled) return;
  const old = b.textContent; b.disabled = true; b.textContent = "⏳ building video…";
  try {
    const res = await fetch(api("/rollout/replay/montage.mp4"));
    if (!res.ok) { const t = await res.text().catch(() => ""); throw new Error(t || res.statusText); }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const label = (vibeState.current && vibeState.current.label) || "vibe";
    const a = document.createElement("a");
    a.href = url; a.download = `${String(label).replace(/[^\w.-]+/g, "_")}_grid.mp4`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (e) {
    ui.toast("error", "Could not build the video: " + e.message);
  } finally { b.disabled = false; b.textContent = old; }
}
{ const b = $("#vibe-download-btn"); if (b) b.addEventListener("click", downloadVibeVideo); }
{ const b = $("#vibe-depth-btn"); if (b) b.addEventListener("click", () => { vibeCam.showDepth = !vibeCam.showDepth; localStorage.setItem("yam_show_depth", vibeCam.showDepth ? "1" : "0"); showVibeLiveGrid(); }); }
// ---- Vibe full-screen mode (Anthony 2026-12-09): #vibe-live into the Fullscreen API (fixed overlay when refused). The floating
// STOP / START / Accept bank buttons click the sidebar's own buttons (one stop path, the START gate keeps its rules); a
// 500 ms mirror keeps their enabled / hidden state and the status chip (plan N · motion · hold/running) in step.
const vibeFs = { on: false, fallback: false, timer: null };
function vibeFsStatusText() {
  const E = plansState.entries || [], last = E[E.length - 1];
  if (!last) return plansState.live ? "waiting for the first plan" : "";
  const hold = ltxHoldLine(); if (hold) return `plan ${E.length} · ${hold}`;
  const h = planHalves(last)[0];
  return `plan ${E.length} · ${h && h.text ? h.text : String(last.instruction || "")} · running`;
}
function syncVibeFs() {
  const ctl = $("#vibe-fs-ctl"); if (!ctl) return;
  ctl.classList.toggle("hidden", !vibeFs.on);
  if (!vibeFs.on) return;
  const stop = $("#vibe-stop"), fsStop = $("#vibe-fs-stop");
  if (fsStop && stop) { fsStop.classList.toggle("hidden", stop.classList.contains("hidden")); fsStop.disabled = stop.disabled; }
  const start = $("#vibe-start-btn"), fsStart = $("#vibe-fs-start");
  if (fsStart) { fsStart.classList.toggle("hidden", !start); if (start) { fsStart.disabled = start.disabled; fsStart.textContent = start.textContent; } }
  const acc = $("#vibe-plans-accept"), fsAcc = $("#vibe-fs-accept");
  if (fsAcc) { fsAcc.classList.toggle("hidden", !acc || acc.classList.contains("hidden")); if (acc) fsAcc.disabled = acc.disabled; }
  const chip = $("#vibe-fs-status"); if (chip) { const t = vibeFsStatusText(); if (chip.textContent !== t) chip.textContent = t; chip.classList.toggle("hidden", !t); }
}
function leaveVibeFullscreen() {
  const el = $("#vibe-live"); if (!el) return;
  el.classList.remove("vibe-fullscreen", "vibe-fs-fallback");
  vibeFs.on = false; vibeFs.fallback = false;
  if (vibeFs.timer) { clearInterval(vibeFs.timer); vibeFs.timer = null; }
  const b = $("#vibe-fs-btn"); if (b) { b.setAttribute("aria-pressed", "false"); b.classList.remove("active"); }
  syncVibeFs();
}
async function toggleVibeFullscreen() {
  const el = $("#vibe-live"); if (!el) return;
  if (vibeFs.on) { if (document.fullscreenElement === el) { try { await document.exitFullscreen(); } catch {} } leaveVibeFullscreen(); return; }
  vibeFs.on = true; vibeFs.fallback = false;
  el.classList.add("vibe-fullscreen");
  try { if (!el.requestFullscreen) throw new Error("no Fullscreen API"); await el.requestFullscreen(); }
  catch { vibeFs.fallback = true; el.classList.add("vibe-fs-fallback"); }   // refused (no gesture, iframe, browser setting): fixed full-viewport overlay
  const b = $("#vibe-fs-btn"); if (b) { b.setAttribute("aria-pressed", "true"); b.classList.add("active"); }
  syncVibeFs();
  if (!vibeFs.timer) vibeFs.timer = setInterval(syncVibeFs, 500);
}
window.toggleVibeFullscreen = toggleVibeFullscreen;
document.addEventListener("fullscreenchange", () => { if (vibeFs.on && !vibeFs.fallback && !document.fullscreenElement) leaveVibeFullscreen(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && vibeFs.on && vibeFs.fallback && !$("#score-modal")) { e.preventDefault(); leaveVibeFullscreen(); } });
{ const b = $("#vibe-fs-btn"); if (b) b.addEventListener("click", toggleVibeFullscreen); }
{ const b = $("#vibe-fs-stop"); if (b) b.addEventListener("click", () => { const s = $("#vibe-stop"); if (s && !s.disabled && !s.classList.contains("hidden")) s.click(); }); }
{ const b = $("#vibe-fs-start"); if (b) b.addEventListener("click", () => { const s = $("#vibe-start-btn"); if (s && !s.disabled) s.click(); }); }
{ const b = $("#vibe-fs-accept"); if (b) b.addEventListener("click", () => { const s = $("#vibe-plans-accept"); if (s && !s.disabled && !s.classList.contains("hidden")) s.click(); }); }
$("#vibe-stop").addEventListener("click", async () => {
  const btn = $("#vibe-stop"), status = $("#vibe-status");
  btn.disabled = true;
  status.textContent = simpleMode() ? "Stopping the robot." : "Stopping: finishing the tick + homing the arm (~10-15 s)…";
  status.classList.remove("ok");
  // /vibe/stop returns at once (the runner homes in the background while the session is "stopping"); the poll loop
  // reports "Stopped" when the session settles (see refreshVibe).
  startVibePoll();
  try {
    const r = await fetch(api("/vibe/stop"), { method: "POST" });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(b.detail || r.statusText);
    if (b.pending) { vibeState.stopPending = true; setTimeout(() => { btn.disabled = false; }, 3000); }
    else { status.textContent = "Stopped."; status.classList.add("ok"); btn.disabled = false; }
  } catch (e) {
    status.textContent = "Stop request failed: " + e.message;
    btn.disabled = false;
  } finally {
    refreshVibe();
  }
});
// "Run again" → replay the exact same vibe test (same model/prompt)
$("#vibe-exit-eval").addEventListener("click", () => window.YamFormal.vibeExit());

/* ---------------- init ---------------- */
// ---- theme: one header icon cycles light → dark → TRI, persisted in localStorage; index.html applies it before first paint ----
const THEMES = { light: ["☀︎", "Light"], dark: ["☾", "Dark"], tri: ["TRI", "TRI"] };
function applyTheme(name) {
  const html = document.documentElement;
  html.dataset.theme = name;
  html.classList.toggle("light", name !== "dark");
  try { localStorage.setItem("yam_theme", name); } catch (e) {}
  const btn = $("#theme-btn"), [glyph, label] = THEMES[name];
  btn.textContent = glyph;
  btn.title = `Colour theme: ${label} (click to change)`;
  btn.setAttribute("aria-label", btn.title);
}
$("#theme-btn").addEventListener("click", () => {
  const names = Object.keys(THEMES);
  applyTheme(names[(names.indexOf(document.documentElement.dataset.theme) + 1) % names.length]);
});
// Teacher / Prod view (header segment, right): Prod hides the developer tabs (Registry, Data collection, Train) and the
// registry search, the same set the production deployment hides server-side. Teachers keeps Models (the harvest
// models, Vibe and Eval only), Evals and History (docs/TEACHERS.md). Kept in the browser; a host started with
// YAM_EVAL_VIEW=teachers is locked to it (data-forced-view) and has no switch. Dev (every tab) is only reachable
// with ?view=dev and is never saved (README).
const _COMPACT_VIEWS = new Set(["data", "collect", "train"]);
function applyView(name) {
  const html = document.documentElement, forced = html.dataset.forcedView;
  if (forced) name = forced;
  const compact = name === "prod", teachers = name === "teachers";
  html.classList.toggle("compact", compact);
  html.classList.toggle("teachers", teachers);
  html.classList.toggle("simple", name !== "dev");   // Prod and Teachers share the simplified rollout UI
  if (!forced && name !== "dev") try { localStorage.setItem("yam_view", name); if (projState.slug) localStorage.setItem(`yam_view:${projState.slug}`, name); } catch (e) {}
  $$("#view-seg .seg-btn").forEach((b) => { b.classList.toggle("active", b.dataset.view === name); b.setAttribute("aria-checked", String(b.dataset.view === name)); });
  $("#view-seg").classList.toggle("hidden", !!forced);
  if (name !== "dev" && _COMPACT_VIEWS.has(state.tab)) showView("models");
  if (teachers && state.tab === "leaderboard") showView("models");
  // the Teachers filters and detail pane follow the view; a Dev selection outside the harvest is dropped
  if (teachers && !projState.slug && regState.selected && !inHarvest(regState.selected)) regState.selected = null;
  if (regState.models.length || projState.loaded) { renderRegistry(); renderModelDetail(); }   // not at script load: keep "Loading models…"
  renderProjectPanel();
  fitHeader();   // the view's tabs and buttons changed: the header may fit on one row again, or no longer
}
$$("#view-seg .seg-btn").forEach((b) => b.addEventListener("click", () => applyView(b.dataset.view)));
applyView(document.documentElement.classList.contains("teachers") ? "teachers" : document.documentElement.classList.contains("compact") ? "prod" : "dev");
applyTheme(document.documentElement.dataset.theme || "dark");

// ---- collapsible side panel ----
function applySidebarToggle() {
  const collapsed = document.documentElement.classList.contains("sidebar-collapsed");
  const b = $("#sidebar-toggle");
  if (b) { b.textContent = collapsed ? "▶" : "◀"; b.title = collapsed ? "Expand the side panel" : "Collapse the side panel"; }
}
$("#sidebar-toggle").addEventListener("click", () => {
  const collapsed = document.documentElement.classList.toggle("sidebar-collapsed");
  try { localStorage.setItem("yam_sidebar", collapsed ? "collapsed" : "open"); } catch (e) {}
  applySidebarToggle();
});
applySidebarToggle();

// ---- the camera feed vs Score as you go: the handle between them (sets --vibe-cam-w on the row, persisted) ----
// Sergey 2026-11-24: "tune the size of the feed vs pane". The cameras keep 30rem at least and leave the pane its 24rem; the
// pane takes the rest of the row once a width is set. Arrow keys move it 20 px (Shift: 80), double-click resets.
(function initVibeSplit() {
  const KEY = "yam_vibe_cam_w";
  const handle = document.getElementById("vibe-split"), row = handle && handle.parentElement;
  const grid = document.getElementById("vibe-cam-grid");
  if (!handle || !row || !grid) return;
  const rem = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const set = (w) => {
    if (w) { row.style.setProperty("--vibe-cam-w", `${Math.round(w)}px`); row.classList.add("tuned"); }
    else { row.style.removeProperty("--vibe-cam-w"); row.classList.remove("tuned"); }
  };
  const save = (w) => { try { if (w) localStorage.setItem(KEY, String(Math.round(w))); else localStorage.removeItem(KEY); } catch (e) {} };
  const clamp = (w) => {
    const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
    const max = row.clientWidth - 2 * gap - handle.offsetWidth - parseFloat(getComputedStyle(handle).marginLeft) * 2 - 24 * rem();
    return Math.max(30 * rem(), Math.min(max, w));
  };
  try { const w = Number(localStorage.getItem(KEY)); if (w > 0) set(w); } catch (e) {}
  let from = null;   // {x, w} at the start of a drag
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    from = { x: e.clientX, w: grid.getBoundingClientRect().width };
    handle.setPointerCapture(e.pointerId); handle.classList.add("dragging"); e.preventDefault();
  });
  handle.addEventListener("pointermove", (e) => { if (from) set(clamp(from.w + e.clientX - from.x)); });
  const end = () => {
    if (!from) return;
    from = null; handle.classList.remove("dragging");
    save(grid.getBoundingClientRect().width);
  };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
  handle.addEventListener("dblclick", () => { set(null); save(null); });
  handle.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (!step) return;
    e.preventDefault();
    const w = clamp(grid.getBoundingClientRect().width + step * (e.shiftKey ? 80 : 20));
    set(w); save(w);
  });
})();

// ---- drag-resizable side panel (sets --sidebar-w, persisted) ----
(function initSidebarResize() {
  // restore saved width
  try {
    const w = localStorage.getItem("yam_sidebar_w");
    if (w) document.documentElement.style.setProperty("--sidebar-w", w + "px");
  } catch (e) {}
  const handle = document.createElement("div");
  handle.id = "sidebar-resize";
  document.body.appendChild(handle);
  const MIN = 240, MAX = 680;
  // keep the handle glued to the active sidebar's right edge
  function place() {
    if (document.documentElement.classList.contains("sidebar-collapsed")) { handle.style.display = "none"; return; }
    const sb = document.querySelector(".view:not(.hidden) .sidebar");
    if (!sb) { handle.style.display = "none"; return; }
    const r = sb.getBoundingClientRect();
    handle.style.display = ""; handle.style.left = (r.right - 3) + "px";
  }
  let dragging = false;
  handle.addEventListener("mousedown", (e) => {
    dragging = true; handle.classList.add("dragging");
    document.body.style.userSelect = "none"; e.preventDefault();
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const view = document.querySelector(".view:not(.hidden)");
    const left = view ? view.getBoundingClientRect().left : 0;
    const w = Math.max(MIN, Math.min(MAX, e.clientX - left));  // sidebar is flush to the view's left edge now
    document.documentElement.style.setProperty("--sidebar-w", w + "px");
    place();
  });
  window.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false; handle.classList.remove("dragging"); document.body.style.userSelect = "";
    const cur = getComputedStyle(document.documentElement).getPropertyValue("--sidebar-w").trim();
    try { if (cur) localStorage.setItem("yam_sidebar_w", parseInt(cur, 10)); } catch (e) {}
  });
  window.addEventListener("resize", place);
  // reposition when views switch or the sidebar collapses; poll lightly (cheap)
  setInterval(place, 500);
  place();
})();

// Views that need the cameras or the arm. A hosted (browse) copy has neither, and its backend refuses the writes they
// depend on, so offering the tabs would be offering buttons that 403.
const _STATION_ONLY_TABS = ["evals", "collect"];

function applyProfile() {
  if (!state.hosted) return;
  // Hosted copy: the station picker stays (it lists the stations dialled in to the hub) and the
  // station-only tabs appear once a station is attached AND an operator is logged in (applyHosted).
  _STATION_ONLY_TABS.forEach((v) => {
    const tab = $(`#tab-${v}`); if (tab) tab.classList.add("hidden");
  });
  const home = $("#home-btn"); if (home) home.classList.add("hidden");
  // Relay opt-in (status.relay_allowed): the Vibe workspace doubles as a live camera relay + reward-model view (no
  // session controls work here; the strip appears once yam_reward/live/fm_monitor.py posts).
  const hero = document.querySelector(".home-lede");
  if (hero && !$("#hosted-note")) {
    const note = document.createElement("p");
    note.id = "hosted-note";
    note.className = "home-lede";
    note.style.opacity = "0.8";
    hero.insertAdjacentElement("afterend", note);
  }
  applyHosted();
}

async function init() {
  fillAutoSuccessSelect($("#plan-auto-success"));   // eval plan form shares the Auto success preference
  // Am I the hosted copy? Ask THIS backend (never prefixed) before anything else.
  try {
    const own = await hubGet("/api/status");
    state.hosted = own.profile === "browse";
    applyHidden(own.hidden_features || []);
    // YAM_EVAL_VIEW locks the view; GET / stamps it on <html> already, this covers a page opened as /index.html
    if (own.view) { document.documentElement.dataset.forcedView = own.view; applyView(own.view); }
    if (state.hosted) {
      setInterval(() => loadHubStations().catch(() => {}), 10000);
    }
  } catch { /* status failing is reported by refreshStatus below */ }
  await loadProjects();
  await loadStations();
  await refreshStatus();       // starts DISCONNECTED unless a prior connect persists
  setInterval(pollActiveRun, 4000); pollActiveRun();   // always-on: surface a live vibe/RL run holding the cameras
  setInterval(pollStationUpload, 2000);                 // START gate: previous rollout's S3 upload progress
  window.YamDownloads.resume();                        // transfers that were running before a reload
  // Landing is the Models page; honor a URL hash for deep-links.
  applyProfile();
  if (!state.searchHidden) window.YamRegistry.wireSearch();
  // Deep links: see tabOfHash (the one hash -> tab map).
  const hash = location.hash.slice(1);
  const initial = tabOfHash(location.hash) || "models";
  // A bookmarked station-only workspace must not drop a browse copy onto a view whose routes are refused.
  const browseVibe = state.profile === "browse" && state.relayAllowed;
  const reachable = (state.profile === "browse"
    ? ["data", "models", "history", "evalstats"].includes(initial) || (browseVibe && initial === "vibe") : true)
    && (initial !== "train" || state.trainEnabled);
  showView(reachable ? initial : "models");
  if (hash.startsWith("models/")) window.openModelPage(decodeURIComponent(hash.slice(7)));
  window.YamIC.recover().catch(e => toast(e.message));
}
// an exported record page (yam_eval.export_history, static/export.js) loads this file for plansHtml & co. and boots itself
if (!window.YAM_STATIC_PAGE) init().catch((e) => { document.body.innerHTML = `<pre style="padding:2rem">init failed: ${e.message}</pre>`; });
