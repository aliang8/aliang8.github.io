"use strict";
// Vibe History tab: every past vibe session (record + full-run per-camera videos), newest first.
window.YamHistory = (() => {
  const $ = (s, root = document) => root.querySelector(s);
  const appState = () => (typeof state !== "undefined" ? state : null);   // app.js `const state` (global binding, not window.state)
  // a file-backed record page written by yam_eval.export_history (static/export.js): every record URL maps to a local file
  const S = () => window.YAM_STATIC || null;
  const api = (p) => S() ? S().url(p) : `${(appState() && appState().stationPrefix) || ""}/api${p}`;
  // a record's own station API: the hub's fleet History lists records from every station, but their plans, videos and
  // predictions live on the station's local server, reached through the /s/<station>/api proxy (2026-12-02)
  const recApi = (r, p) => { if (S()) return S().url(p); const sp = appState() && appState().stationPrefix; const sid = r && r.station && r.station.id;
    return `${sp || (sid ? `/s/${encodeURIComponent(sid)}` : "")}/api${p}`; };
  const esc = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  // anyFile browser for the session's S3 mirror: s3://bucket/key/ -> https://anyfile.../browse/s3://bucket/key
  const ANYFILE_BASE = "https://anyfile.us-west-2.awsinternal.tri.global/browse/";
  const anyfileUrl = (s3uri) => (typeof s3uri === "string" && s3uri.startsWith("s3://")) ? ANYFILE_BASE + s3uri.replace(/\/+$/, "") : null;
  // Numeric printouts (metrics, knobs, action/command vectors) → at most 4 decimals; integers untouched, nested too.
  const round4 = (n) => (typeof n === "number" && isFinite(n) && !Number.isInteger(n)) ? Number(n.toFixed(4)) : n;
  const roundDeep = (v) => Array.isArray(v) ? v.map(roundDeep)
    : (v && typeof v === "object") ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, roundDeep(x)])) : round4(v);
  const PAGE = 40;
  const st = { items: [], total: 0, next: null, filters: { family: "", status: "", q: "", since: "", until: "", station: "", instruction: "" },
               timer: null, meta: { families: [], stations: [], instructions: [] }, open: null, hover: null,
               selectMode: false, selected: new Set() };

  async function jget(p) {
    const r = await fetch(api(p));
    if (!r.ok) { let d = ""; try { d = (await r.json()).detail; } catch { /* text */ } throw new Error(d || r.statusText); }
    return r.json();
  }

  // ---- formatting -----------------------------------------------------------------------------
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function fmtWhen(sec) {
    if (!sec) return { short: "—", full: "", rel: "" };
    const d = new Date(sec * 1000), now = new Date();
    const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    const same = d.toDateString() === now.toDateString();
    const yest = new Date(now); yest.setDate(now.getDate() - 1);
    const short = same ? `today ${hhmm}` : d.toDateString() === yest.toDateString() ? `yesterday ${hhmm}`
      : `${MON[d.getMonth()]} ${d.getDate()}${d.getFullYear() !== now.getFullYear() ? ` ${d.getFullYear()}` : ""} ${hhmm}`;
    const s = Math.max(0, Math.round((now - d) / 1000));
    const rel = s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago`
      : `${Math.round(s / 86400)} d ago`;
    return { short, full: `${MON[d.getMonth()]} ${d.getDate()} ${d.getFullYear()} ${hhmm}:${String(d.getSeconds()).padStart(2, "0")}`, rel };
  }
  // the model name opens its Models page (window.openModelPage, app.js); leaving the History tab closes this modal.
  // Shared with the eval record (eval_history.js): `label` defaults to the run name.
  // Astra rollouts are named by their family, not by the backend key
  // older records carry the whole model key as family_key and "Agentic" as the family
  const famKey = (r) => (String(r.family_key || "").startsWith("agentic__") ? "agentic" : (r.family_key || ""));
  const famName = (r) => (famKey(r) === "agentic" || String(r.model || "").startsWith("agentic__") ? "astra-TRI" : (r.family || r.family_key || "?"));
  const isAstra = (r) => famKey(r) === "agentic" || String(r.model || "").startsWith("agentic__");
  const displayModel = window.histDisplayModel = (r) => isAstra(r) ? "astra-TRI" : (r.run || r.model || r.label || "—");
  const modelLink = window.modelLinkHtml = (run, label) => run && !S()
    ? `<a class="hist-model-link" href="#models/${encodeURIComponent(run)}" title="Open this model's page" onclick="event.preventDefault(); window.openModelPage(${JSON.stringify(run).replace(/"/g, "&quot;")})"><b>${esc(label || run)}</b></a>`
    : "<b>—</b>";
  // "45 s · from the task's rubric" / "60 s · set by the operator (default 45 s)"
  const timeLimitText = (k) => `${k.time_limit_s} s · ${(window.TIME_LIMIT_SOURCE || {})[k.time_limit_source] || "set at launch"}` +
    (k.time_limit_source === "operator" && k.time_limit_default_s ? ` (default ${k.time_limit_default_s} s)` : "");
  // how the episode ended, naming the budget when the time limit did it; History cards (history_all.js) reuse it
  const endReasonText = window.endReasonText = (r) => (r.end_reason === "time_limit" && (r.knobs || {}).time_limit_s ? `time limit (${r.knobs.time_limit_s} s)`
    : r.end_reason === "robot_fault" ? "robot fault after the recording" : r.end_reason);
  const fmtDur = (s) => (s == null ? "—" : s < 60 ? `${Math.round(s)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s`);
  const fmtClock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  const famCls = (k) => ({ flow_bc: "fam-flow", pi05: "fam-pi05", vla_foundry: "fam-vf", molmoact2: "fam-molmo", cosmos3: "fam-cosmos3", ltx: "fam-ltx", flexipi: "fam-flexipi", agentic: "fam-agentic", simbench: "fam-simbench", astranomy: "fam-astranomy" }[k] || "");   // same classes as the Models page (FAM_CLASS in app.js)
  const verdictOf = (r) => r.verdict || (r.score && r.score.verdict) || "";   // UI score > pedal / e-stop verdict
  const verdictChip = (v) => v === "success" ? `<span class="chip sm ok-chip">✓ success</span>` : v === "failure" ? `<span class="chip sm bad-chip">✗ failure</span>` : "";
  function stateChip(r) {
    // a finished run with its video, or one with a verdict, needs no state chip: the outcome chip says what happened
    if (r.status === "done" && (r.state === "complete" || verdictOf(r))) return "";
    const status = r.status || (r.state === "legacy" ? "legacy" : r.state);
    const cls = status === "done" ? "ok-chip" : status === "error" ? "bad-chip" : "warn-chip";
    const vid = r.state === "recording" ? " · recording" : r.state === "encoding" ? " · encoding video…" : r.state === "video_failed" ? " · video failed"
      : r.state === "no_video" ? " · no video" : r.state === "legacy" ? "" : "";
    return `<span class="chip sm ${cls}" title="${esc(r.detail || r.error || "")}">${esc(status || "—")}${vid}</span>`;
  }
  function scoreChip(r) {
    const sc = r.score || {};
    const v = verdictChip(verdictOf(r));
    if (!r.score) return v + (v && r.end_reason ? `<span class="chip sm" title="how the episode ended">${esc(endReasonText(r))}</span>` : "");
    const n = (sc.subtasks || []).length;
    const tot = sc.progress ? Math.round(n / sc.progress) : 0;
    const credit = sc.progress != null && tot ? `<span class="chip sm" title="rubric ${esc(sc.rubric_task || "")}: ${n}/${tot} subtasks · stages reached ${sc.stages_reached ?? "—"}">${n}/${tot}</span>` : "";
    return v + credit;
  }
  // History chips read as short rows (one idea per line): [state · mode · station] / [verdict · credit]
  // S3 state of the rollout (app.js), only when it needs attention: a saved rollout is the normal case, no chip
  const uploadChip = (r) => (!r.upload || r.upload === "uploaded" || !window.uploadStateHtml ? "" : window.uploadStateHtml(r)) + mirrorRefusedChip(r);
  const chipRows = (...rows) => rows.filter((x) => x && String(x).trim()).map((x) => `<div class="hist-chip-row">${x}</div>`).join("");
  const modeChip = (r) => r.no_robot ? `<span class="chip sm">cameras only</span>` : r.dry_run ? `<span class="chip sm">dry run</span>` : "";
  const posterCam = (r) => r.poster_camera || (r.cameras || []).find((c) => /scene|ego|head|base/.test(c)) || (r.cameras || [])[0];

  // ---- list -----------------------------------------------------------------------------------
  function query(offset) {
    const f = st.filters;
    const p = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
    if (f.family) p.set("family", f.family);
    if (f.status) p.set("status", f.status);
    if (f.q) p.set("q", f.q);
    if (f.station) p.set("station", f.station);
    if (f.instruction) p.set("instruction", f.instruction);
    if (f.since) p.set("since", String(new Date(f.since + "T00:00:00").getTime() / 1000));
    if (f.until) p.set("until", String(new Date(f.until + "T23:59:59").getTime() / 1000));
    return `/vibe/history?${p}`;
  }
  async function load(reset = true) {
    const grid = $("#hist-grid");
    if (!grid) return;
    if (reset) { st.items = []; st.next = null; }
    let d;
    try { d = await jget(query(reset ? 0 : (st.next || 0))); }
    catch (e) { grid.innerHTML = `<div class="empty">History unavailable: ${esc(e.message)}</div>`; return; }
    st.items = reset ? d.items : st.items.concat(d.items);
    st.total = d.total; st.next = d.next_offset; st.live = d.live_session_id;
    st.meta = { families: d.families || [], stations: d.stations || [], instructions: d.instructions || [], root: d.root, ffmpeg: d.ffmpeg };
    syncFilterOptions();
    render();
  }
  function syncFilterOptions() {
    const fs = $("#hist-f-family"), ss = $("#hist-f-station"), is = $("#hist-f-instruction");
    const fill = (sel, values, label) => {
      if (!sel) return;
      const want = JSON.stringify(values);
      if (sel.dataset.values === want) return;
      sel.dataset.values = want;
      const cur = sel.value;
      sel.innerHTML = `<option value="">${label}</option>` + values.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join("");
      sel.value = values.includes(cur) ? cur : "";
    };
    fill(fs, st.meta.families, "All families");
    fill(ss, st.meta.stations, "All stations");
    fill(is, st.meta.instructions, "All instructions");
    if (is) is.classList.toggle("hidden", st.meta.instructions.length < 2);
    const sw = $("#hist-f-station-wrap"); if (sw) sw.classList.toggle("hidden", st.meta.stations.length < 2);
  }
  function render() {
    const grid = $("#hist-grid"), sum = $("#hist-summary"), more = $("#hist-more");
    if (!grid) return;
    if (!st.items.length) {
      grid.innerHTML = `<div class="empty">No vibe sessions ${Object.values(st.filters).some(Boolean) ? "match these filters" : "recorded yet"}.${st.meta.ffmpeg === false ? `<br><span class="tiny"><b>this station has no ffmpeg</b>: frames are kept but no video is encoded</span>` : ""}</div>`;
    } else {
      grid.innerHTML = st.items.map(card).join("");
      grid.querySelectorAll(".hist-card").forEach((el) => {
        const id = el.dataset.id;
        el.addEventListener("click", () => (st.selectMode ? toggleSel(id) : open(id)));
        if (!st.selectMode) {
          el.addEventListener("mouseenter", () => hoverPlay(el, true));
          el.addEventListener("mouseleave", () => hoverPlay(el, false));
        }
      });
    }
    if (sum) sum.textContent = st.total ? `${st.items.length} of ${st.total} session${st.total === 1 ? "" : "s"}${st.live ? " · one recording now" : ""}` : "";
    if (more) more.classList.toggle("hidden", st.next == null);
    updateBulkBar();
  }

  // No video to play: a rubber duck stands in for each camera with the reason underneath.
  function noVideoReason(r) {
    if (r.upload === "discarded") return "Discarded — no recording";
    if (r.state === "recording") return "Still recording";
    if (r.state === "encoding") return "Encoding… reopen in a few seconds";
    if (r.state === "no_video" || r.state === "video_failed") return r.error ? `Recording missing — ${r.error}` : "Recording missing";
    if (!r.upload) return "Not saved";
    if (r.upload === "uploading" || r.upload === "pending") return "Upload pending";
    return r.error || "No video for this session";
  }
  function duckTiles(r, cams) {
    const list = cams && cams.length ? cams : ["camera"];
    const why = esc(noVideoReason(r));
    return `<div class="hist-videos hist-ducks" style="grid-template-columns:repeat(${Math.min(list.length, 4)},1fr);">${list.map((c) => `
        <div class="hist-video hist-duck" data-reason="${why}"><img src="duck.svg" alt="" class="duck"><span class="hist-video-label">${esc(c)}</span></div>`).join("")}</div>
      <div class="hist-duck-why subtle">${why}</div>`;
  }
  function card(r) {
    const w = fmtWhen(r.started);
    const pc = posterCam(r);
    const hasVideo = pc && r.video && r.video[pc];
    const thumb = r.poster
      ? `<img loading="lazy" src="${recApi(r, `/vibe/history/${encodeURIComponent(r.session_id)}/poster.jpg`)}" alt="">`
      : `<div class="hist-nothumb hist-duck" title="${esc(noVideoReason(r))}"><img src="duck.svg" alt="" class="duck"><span class="tiny">${esc(noVideoReason(r))}</span></div>`;
    const stepTxt = r.step != null && r.step !== "" ? ` <span class="subtle">@ ${esc(r.step)}</span>` : "";
    const sel = st.selected.has(r.session_id);
    return `<div class="hist-card${st.selectMode ? " selectable" : ""}${sel ? " selected" : ""}" data-id="${esc(r.session_id)}" data-station="${esc((r.station && r.station.id) || "")}" data-cam="${esc(pc || "")}" data-video="${hasVideo ? "1" : ""}" title="${esc(r.label || "")} — ${esc(w.full)}">
      ${st.selectMode ? `<span class="hist-check">${sel ? "☑" : "☐"}</span>` : ""}
      <div class="hist-thumb">${thumb}${r.duration_s != null ? `<span class="hist-dur">${fmtDur(r.duration_s)}</span>` : ""}${r.session_id === st.live ? `<span class="hist-live">LIVE</span>` : ""}</div>
      <div class="hist-body">
        <div class="hist-title"><span class="chip sm ${famCls(famKey(r))}">${esc(famName(r))}</span> ${isAstra(r) ? "" : `<b>${esc(displayModel(r))}</b>`}${stepTxt}</div>
        <div class="hist-prompt">${esc(r.prompt || "(no prompt)")}</div>
        <div class="hist-chips">${chipRows(`${stateChip(r)}${modeChip(r)}${(r.station && r.station.id) ? `<span class="chip sm">${esc(r.station.label || r.station.id)}</span>` : ""}`, scoreChip(r) + uploadChip(r))}</div>
        <div class="hist-when subtle" title="${esc(w.full)} · ${esc(w.rel)}">${esc(w.short)}</div>
      </div></div>`;
  }
  function hoverPlay(el, on) {
    const thumb = $(".hist-thumb", el);
    if (!thumb) return;
    const old = $("video", thumb); if (old) { old.pause(); old.removeAttribute("src"); old.load(); old.remove(); }
    if (!on || !el.dataset.video) return;
    const v = document.createElement("video");
    v.muted = true; v.loop = true; v.playsInline = true; v.preload = "auto";
    v.src = recApi({station: {id: el.dataset.station || ""}}, `/vibe/history/${encodeURIComponent(el.dataset.id)}/video/${encodeURIComponent(el.dataset.cam)}`);
    thumb.appendChild(v);
    v.play().catch(() => {});
  }

  // ---- modal ----------------------------------------------------------------------------------
  function ensureModal() {
    let m = $("#hist-modal");
    if (m) return m;
    m = document.createElement("div");
    m.id = "hist-modal"; m.className = "hist-modal hidden";
    m.innerHTML = `<div class="hist-modal-card"><div class="hist-modal-head"><div id="hist-m-title"></div><div class="hist-modal-actions">
        <button id="hist-m-rerun" class="conn-btn" title="Launch this exact configuration again (Vibe tab)">↻ Run again</button>
        <button id="hist-m-link" class="conn-btn ghost" title="Copy a link that opens this session">🔗 Copy link</button>
        <a id="hist-m-s3" class="conn-btn ghost hidden" target="_blank" rel="noopener" title="Browse this session's S3 mirror (mp4s, poster, record.json, log) in anyFile">📁 Files ↗</a>
        <button id="hist-m-del" class="conn-btn ghost" title="Delete this rollout (local copy and S3 copy)">🗑</button>
        <button id="hist-m-close" class="conn-btn ghost" title="Close (Esc)">✕</button></div></div>
      <div id="hist-m-body"></div></div>`;
    document.body.appendChild(m);
    m.addEventListener("click", (e) => { if (e.target === m) close(); });
    $("#hist-m-close", m).addEventListener("click", close);
    $("#hist-m-link", m).addEventListener("click", copyLink);
    $("#hist-m-rerun", m).addEventListener("click", rerun);
    $("#hist-m-del", m).addEventListener("click", del);
    document.addEventListener("keydown", onKey);
    return m;
  }
  // Chrome allows ~16 live WebGL contexts per page: every record's replay iframe takes one, so it is released before the
  // iframe is replaced or the modal closes (replay3d.html answers ltx3d:dispose with renderer.dispose + forceContextLoss)
  function disposeReplay(m) { const f = m && $("#hist-ltx3d", m); if (f && f.contentWindow) { try { f.contentWindow.postMessage({type: "ltx3d:dispose"}, "*"); } catch {} } }
  window.histDisposeReplay = disposeReplay;
  async function open(id) {
    const m = ensureModal();
    document.body.appendChild(m);   // last in the DOM = on top of any other open History modal
    m.classList.remove("hidden");
    disposeReplay(m);
    $("#hist-m-body", m).innerHTML = `<div class="subtle" style="padding:2rem;">loading…</div>`;
    let rec;
    try { rec = await jget(`/vibe/history/${encodeURIComponent(id)}`); }
    catch (e) { $("#hist-m-body", m).innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
    st.open = rec;
    st.pushed = !S() && location.hash !== `#history/${id}`;   // opened by a click (not from the URL): Back closes it
    if (st.pushed) history.pushState(null, "", `#history/${id}`);
    renderModal(rec);
  }
  function close() {
    const m = $("#hist-modal");
    if (S() || !m || m.classList.contains("hidden")) return;   // a static page IS the record: nothing to close
    m.querySelectorAll("video").forEach((v) => { v.pause(); v.removeAttribute("src"); v.load(); });
    disposeReplay(m);
    m.classList.add("hidden");
    const id = st.open && st.open.session_id;
    st.open = null;
    // only when the URL still names THIS record: after Back it already names the tab (#history/<kind>), and a second
    // back() would leave History altogether
    if (id && location.hash === `#history/${id}`) {
      if (st.pushed) { st.pushed = false; history.back(); }   // the entry we pushed: Back and × end up in the same place
      else history.replaceState(null, "", "#history");
    }
    st.pushed = false;
  }
  function kv(rows) {
    const body = rows.filter(([, v]) => v !== undefined && v !== null && v !== "" && !(typeof v === "object" && !Object.keys(v).length))
      .map(([k, v]) => { const rv = roundDeep(v); return `<tr><th>${esc(k)}</th><td class="mono">${typeof rv === "object" ? esc(JSON.stringify(rv)) : esc(rv)}</td></tr>`; }).join("");
    return body ? `<table class="hist-kv">${body}</table>` : `<div class="subtle tiny">—</div>`;
  }
  // Human-intervention timeline over the mp4 replay: highlighted spans are the stretches the operator took over both
  // arms (record.intervention.intervals, in seconds relative to rollout start).
  function intvBandHtml(r) {
    const iv = (r.intervention && r.intervention.intervals) || [];
    const dur = r.duration_s || 0;
    if (!iv.length || !dur) return "";
    const segs = iv.map((x) => {
      const left = Math.max(0, Math.min(100, (x.start_s / dur) * 100));
      const w = Math.max(0.6, Math.min(100 - left, ((x.end_s - x.start_s) / dur) * 100));
      return `<span class="intv-seg" style="left:${left}%;width:${w}%;" title="human takeover ${x.start_s.toFixed(1)}–${x.end_s.toFixed(1)} s"></span>`;
    }).join("");
    return `<div class="intv-band hist-intv" title="human intervention timeline"><span class="intv-band-lbl">intervention</span>${segs}</div>`;
  }
  const CAM_ORDER = ["scene", "ego", "left", "right"];   // the imagined future has its own section below the video (2026-12-09), not a tile here
  const camRank = (c) => { const i = CAM_ORDER.findIndex((k) => c.includes(k)); return i < 0 ? CAM_ORDER.length : i; };
  function renderModal(r) {
    const m = $("#hist-modal");
    m._plans = m._ltxActions = m._trace = m._imag = null;   // the modal is reused: nothing of the previous record follows this one's clock
    const w = fmtWhen(r.started);
    $("#hist-m-title", m).innerHTML = `<span class="chip sm ${famCls(famKey(r))}">${esc(famName(r))}</span> ${isAstra(r) ? "" : `<b>${esc(r.run || r.model || r.label || r.session_id)}</b>`}${stateChip(r)}`;
    $("#hist-m-rerun", m).disabled = !r.launch_body;
    const afUrl = anyfileUrl(r.s3 && r.s3.uploaded ? r.s3.uri : null);
    const s3Link = $("#hist-m-s3", m);
    if (afUrl) { s3Link.href = afUrl; s3Link.classList.remove("hidden"); }
    else { s3Link.removeAttribute("href"); s3Link.classList.add("hidden"); }
    const cams = (r.cameras || []).slice().sort((a, b) => camRank(a) - camRank(b) || a.localeCompare(b));
    // FlexiPi's imagined video comes split per modality (prediction_rgb / _dino / _depth, cut server-side from the
    // stacked prediction.mp4, which stays on disk but is not a tile); shown after the cameras, labelled as model output
    const PRED = ["prediction_rgb", "prediction_dino", "prediction_depth"].filter((k) => r.video && r.video[k]);
    const camVids = cams.filter((c) => r.video && r.video[c] && c !== "prediction");   // the station cameras only
    const vids = camVids.concat(PRED);
    const vidLabel = (c) => (PRED.includes(c) ? esc(r.video[c].label || c) : esc(c));
    const tile = (c) => `
        <div class="hist-video${PRED.includes(c) ? " hist-video-pred" : ""}"><video data-cam="${esc(c)}" muted playsinline preload="auto" src="${recApi(r, `/vibe/history/${encodeURIComponent(r.session_id)}/video/${encodeURIComponent(c)}`)}"></video>
        <span class="hist-video-label"${c === "prediction_rgb" ? ` title="the model's imagined input composite: head above, wrists below"` : ""}>${vidLabel(c)}</span></div>`;
    // row 1: the cameras (4 columns); row 2: the predictions in the same column width, left-aligned, same box size
    // (the portrait composite letterboxes inside it); both rows share the scrub / play controls below
    const cols = Math.max(camVids.length, PRED.length, 1);
    const videoHtml = vids.length ? `
      <div class="hist-videos" style="grid-template-columns:repeat(${cols},1fr);">${camVids.map(tile).join("")}</div>
      ${PRED.length ? `<div class="hist-videos hist-videos-pred" style="grid-template-columns:repeat(${cols},1fr);">${PRED.map(tile).join("")}</div>` : ""}
      ${intvBandHtml(r)}
      <div class="hist-controls"><button id="hist-play" class="conn-btn">▶</button><input id="hist-scrub" type="range" min="0" max="1000" value="0">
        <span id="hist-time" class="mono subtle">0:00 / 0:00</span><span class="hist-speed" title="playback speed ([ and ] keys)"><button type="button" data-rate="1">1×</button><button type="button" data-rate="2">2×</button><button type="button" data-rate="4">4×</button><button type="button" data-rate="8">8×</button></span><button type="button" id="hist-dl" class="conn-btn" title="download the cameras stitched side by side, playing at the selected speed">⬇ video</button></div>`
      : duckTiles(r, cams);
    const sc = r.score || {};
    const outcome = verdictChip(verdictOf(r)) || `<span class="chip sm">unscored</span>`;
    const frames = Math.max(0, ...Object.values(r.video || {}).map((v) => v.frames || 0));
    const stn = r.station || {};
    const core = `<div class="hist-core">
      <div><span class="hist-core-k">Model name</span><span class="chip sm ${famCls(famKey(r))}">${esc(famName(r))}</span> ${isAstra(r) ? "" : modelLink(r.run || r.model)}</div>
      <div><span class="hist-core-k">Checkpoint</span><span class="mono">${esc(r.step != null && r.step !== "" ? `step ${r.step}` : (r.checkpoint_id || "—"))}</span></div>
      <div><span class="hist-core-k">Outcome</span>${outcome}</div>
      <div><span class="hist-core-k">Duration</span>${fmtDur(r.duration_s)}</div>
      ${frames ? `<div><span class="hist-core-k">Frames</span>${frames}</div>` : ""}
      <div><span class="hist-core-k">Task</span>${esc(sc.rubric_task || (isAstra(r) ? (r.prompt || "—") : (r.label || "—")))}<span class="hist-taskhub" data-task="${esc(sc.rubric_task || "")}"></span></div>
      <div><span class="hist-core-k">Language prompt</span>${r.prompt ? `"${esc(r.prompt)}"` : "—"}</div>
      ${(r.knobs || {}).time_limit_s ? `<div><span class="hist-core-k">Time limit</span>${esc(timeLimitText(r.knobs))}</div>` : ""}
      <div><span class="hist-core-k">When</span>${esc(w.full)}</div>
      ${r.operator ? `<div><span class="hist-core-k">Operator</span>${esc(r.operator)}</div>` : ""}
      ${(r.recording_dir || r.recording_s3) && !S() && window.savedToHtml ? `<div><span class="hist-core-k">Saved to</span>${window.savedToHtml(r)}</div>` : ""}</div>`;
    // the auto-success judge's per-call log (prompt + answer on click), when the run had the detector on
    const judge = r.judge_log ? `<details class="jl hist-jl" open><summary><span class="lp-title" style="margin:0;display:inline;">Judge log</span> <span class="jl-count">${esc(r.judge_summary ? `${r.judge_summary.n_calls} calls · ${r.judge_summary.backend || ""}` : "")}</span></summary><div class="jl-rows" id="hist-jl-rows">loading…</div></details>` : "";
    // Agentic rollouts: what the model loop did (from its MCP audit), or why the summary is missing
    const agentic = r.agentic ? (r.agentic.error
      ? `<div class="hist-core"><div><span class="hist-core-k">Astra</span><span class="subtle">${esc(r.agentic.error)}</span></div></div>`
      : `<div class="hist-core">${kv([["decisions", r.agentic.decisions], ["grasp attempts", r.agentic.grasp_attempts],
          ["decisions per grasp", r.agentic.decisions_per_grasp], ["holds", r.agentic.holds], ["hung", r.agentic.hangs],
          ["hold rate", r.agentic.hold_rate != null ? `${Math.round(r.agentic.hold_rate * 100)}%` : null],
          ["model time", r.agentic.model_time_s != null ? fmtDur(r.agentic.model_time_s) : null],
          ["episode wall time", r.agentic.episode_wall_s != null ? fmtDur(r.agentic.episode_wall_s) : null],
          ["tools used", (r.agentic.tools || []).join(", ")]])}</div>`) : "";
    // the model's reasoning trace: one row per tool call (reason, arguments, result) and per thought, saved with the
    // rollout; native <details> rows keep whatever the reader opened
    // steps: the trace saved at the end of the run or, for records before it, the live-tailed entries
    const liveSteps = Array.isArray(r.agentic_trace) && r.agentic_trace.length ? r.agentic_trace : null;
    const trace = ((r.agentic && r.agentic.trace) || liveSteps) ? `<details class="jl hist-jl" open><summary><span class="lp-title" style="margin:0;display:inline;">Reasoning trace</span></summary><div id="hist-astra-rows">loading…</div></details>` : "";
    // the trace reads against the video, so it comes straight after it; the facts follow
    // world-action model (ltx): the subtasks Gemini predicted per arm, read against the video (plans.jsonl)
    const plans = r.plans ? `<details class="jl hist-jl" open><summary><span class="lp-title" style="margin:0;display:inline;">Plans</span></summary><div id="hist-plans-body" class="subtle">loading…</div></details>` : "";
    const ltxArt = r.plans ? actionsHtml() : "";   // world-action model: predicted-vs-achieved actions under the video
    const replay = replayPanelHtml("vibe", r.session_id, recApi(r, ""));   // 3D replay of the recorded joints (+ the commanded ones for ltx); stays hidden without a trajectory
    disposeReplay(m);
    $("#hist-m-body", m).innerHTML = `${plans}${videoHtml}${ltxArt}${replay}${trace}${core}${agentic}${judge}${window.YamIC ? window.YamIC.evidence(r) : ""}`;   // plans above the video (ltx)
    replayWire(m);
    if (r.plans) {
      fetch(recApi(r, `/vibe/history/${encodeURIComponent(r.session_id)}/plans`)).then((x) => { if (!x.ok) throw new Error(x.statusText); return x.json(); }).then((d) => {
        const body = $("#hist-plans-body", m); if (body) { body.classList.remove("subtle"); body._plansOpts = { live: false, started: r.started, task: r.instruction || r.prompt || "", outcome: r.outcome || "", sid: r.session_id, obsBase: recApi(r, ""), predUrl: (plan, file) => recApi(r, `/vibe/history/${encodeURIComponent(r.session_id)}/prediction/${plan}/${file}`) }; body.innerHTML = window.plansHtml(d.entries || [], body._plansOpts); body._plansStart = r.started; window.plansScrollEnd(body); m._plans = d.entries || []; }
        renderLtxActions(m, d.entries || [], r);
        renderImagined(m, d.entries || [], r);
        plansClickWire(m);
      }).catch(() => { const body = $("#hist-plans-body", m); if (body) body.textContent = "plans unavailable"; });
    }
    if (trace) {
      const source = r.agentic && r.agentic.trace
        ? jget(`/vibe/history/${encodeURIComponent(r.session_id)}/agentic_trace`).then((d) => d.steps || [])
        : Promise.resolve(liveSteps || []);
      source.then((steps) => {
        const rows = $("#hist-astra-rows", m); if (!rows) return;
        // the same scrubbable timeline as the live Vibe page (trace.js), on the run's clock (start .. end); the video clock
        // starts at the first frame (video.t0, records since #496), a little after the run start on a daemon run
        const cam = (r.cameras || Object.keys(r.video || {}))[0];
        const offset = ((r.video && r.video[cam] && r.video[cam].t0) || r.started || 0) - (r.started || 0);
        rows.textContent = "";
        window.renderTrace(rows, steps, { t0: r.started, end: r.ended });
        m._trace = { el: rows, offset };                                       // wireSync drives it from the video
        const inp = rows.querySelector(".tr-scrub-in");                        // and the trace scrubber seeks the video
        if (inp) inp.addEventListener("input", () => { if (m._histSync) m._histSync.setAll(Math.max(0, Number(inp.value) - offset)); });
      }).catch(() => { const rows = $("#hist-astra-rows", m); if (rows) rows.textContent = "reasoning trace unavailable"; });
    }
    if (r.judge_log) {
      const open = new Set();
      jget(`/vibe/history/${encodeURIComponent(r.session_id)}/judge_log`).then((d) => {
        const rows = $("#hist-jl-rows", m); if (!rows) return;
        const paint = () => { rows.innerHTML = window.judgeLogHtml(d.entries || [], open); };
        paint(); window.wireJudgeLog(rows, open, paint);
      }).catch(() => { const rows = $("#hist-jl-rows", m); if (rows) rows.textContent = "judge log unavailable"; });
    }
    { // the task's page on the task hub, once its rubric (which carries the hub id) is known
      const th = $(".hist-taskhub", m);
      if (th && th.dataset.task && window.Rubric) window.Rubric.get(th.dataset.task).then((rub) => { th.innerHTML = window.Rubric.taskHubLink(rub.task_hub); }).catch(() => {});
    }
    /* the runner-log toggle of the retired Details block (loads /vibe/history/<sid>/log on open); re-enable with it
    const det = $(".hist-log", m);
    if (det) det.addEventListener("toggle", async () => {
      if (!det.open) return;
      const pre = $("#hist-log-pre", m);
      try { const t = await fetch(recApi(r, `/vibe/history/${encodeURIComponent(r.session_id)}/log`)); pre.textContent = t.ok ? await t.text() : `no log (${t.status})`; }
      catch (e) { pre.textContent = `log unavailable: ${e.message}`; }
    }, { once: true });
    */
    m.dataset.sid = r.session_id; m.dataset.station = (r.station && r.station.id) || "";
    wireSync(m);
  }
  // one play/pause + one scrubber drive every camera; the first video is the clock, the others follow it
  // --- LTX (world-action model) artifacts. Since 2026-12-01 every plan record carries the chunk the adapter answered
  // with (`actions`: 45 rows x 14 joints at 30 Hz, the executed half of the 90-step prediction) and the measured joints
  // the plan was made from (`state`), so History can draw predicted vs achieved without the station's robot_data.npz.
  const LTX_HZ = 30, LTX_JOINTS = ["j1", "j2", "j3", "j4", "j5", "j6", "grip"];
  const actionsHtml = () => `<details class="jl hist-jl"><summary><span class="lp-title" style="margin:0;display:inline;">Joint actions · predicted vs achieved</span></summary><div id="hist-actions" class="hist-actions subtle">loading…</div></details>`;
  // --- 3D replay (replay3d.html: forward kinematics from static/3d/yam_chain.json) of the recorded joints of ANY record
  // kind (/api/<kind>/history/<id>/trajectory, from the rollout's robot_data.npz), plus the commanded trajectory of an ltx
  // record as a ghost arm. The page tells us whether it has anything (ltx3d:ready / ltx3d:empty): the panel stays hidden
  // until then and goes away when there is no trajectory. rl_history.js reuses these three for the RL run view.
  function replayPanelHtml(kind, id, base = api("")) {
    return `<details class="jl hist-jl hist-replay3d hidden" open><summary><span class="lp-title" style="margin:0;display:inline;">3D replay</span></summary><iframe id="hist-ltx3d" class="hist-ltx3d" title="3D replay" src="${S() ? S().replaySrc() : `/replay3d.html?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}&api=${encodeURIComponent(base)}`}"></iframe></details>`;
  }
  function replayWire(m) {
    if (m._replayWired) return;
    m._replayWired = true;
    const frame = () => $("#hist-ltx3d", m);
    addEventListener("message", (e) => {
      const f = frame(), d = e.data || {};
      if (!f || e.source !== f.contentWindow) return;
      if (d.type === "ltx3d:ready") f.closest(".hist-replay3d").classList.remove("hidden");
      else if (d.type === "ltx3d:empty") f.closest(".hist-replay3d").remove();
      // an inactive 3D view forwards its wheel so the modal keeps scrolling over it
      else if (d.type === "ltx3d:wheel") { let el = f.parentElement; while (el && el !== document.body && getComputedStyle(el).overflowY !== "auto" && getComputedStyle(el).overflowY !== "scroll") el = el.parentElement; (el && el !== document.body ? el : window).scrollBy(0, Number(d.dy) || 0); }
    });
    m.addEventListener("pointerdown", (e) => { const f = frame(); if (f && !f.contains(e.target) && f.contentWindow) f.contentWindow.postMessage({type: "ltx3d:deactivate"}, "*"); });   // a click outside the view disarms orbit
  }
  function replaySetTime(m, t) {
    const f = $("#hist-ltx3d", m);
    if (f && f.contentWindow) f.contentWindow.postMessage({type: "ltx3d:time", t}, "*");
  }
  // predicted (the chunk, a line per plan) vs achieved (the measured joints at the next plan, a dot) per joint; the
  // summary is the mean gap between where a chunk ended and where the arm was when the next plan was made
  function ltxActionsFigure(entries, started) {
    const E = entries.filter((e) => Array.isArray(e.actions) && e.actions.length && e.ts);
    if (!E.length) return null;
    const t0 = started || E[0].ts;
    const data = [], gaps = {left: [], right: []}, held = E.filter((e) => e.held).length;
    for (let j = 0; j < 14; j++) {
      const xs = [], ys = [], mx = [], my = [];
      E.forEach((e, k) => {
        const tk = e.ts - t0;
        e.actions.forEach((row, i) => { xs.push(tk + i / LTX_HZ); ys.push(row[j]); });
        xs.push(null); ys.push(null);
        if (Array.isArray(e.state)) { mx.push(tk); my.push(e.state[j]); }
        const nxt = E[k + 1];
        if (nxt && Array.isArray(nxt.state) && !e.held && j % 7 < 6) gaps[j < 7 ? "left" : "right"].push(Math.abs(nxt.state[j] - e.actions[e.actions.length - 1][j]));
      });
      const ax = j + 1, name = `${j < 7 ? "L" : "R"} ${LTX_JOINTS[j % 7]}`;
      data.push({x: xs, y: ys, mode: "lines", line: {width: 1.2, color: "#8da2c0"}, name: `${name} predicted`, xaxis: `x${ax}`, yaxis: `y${ax}`, showlegend: j === 0, legendgroup: "p", hoverinfo: "skip"});
      data.push({x: mx, y: my, mode: "markers", marker: {size: 4, color: "#e8b23a"}, name: `${name} measured`, xaxis: `x${ax}`, yaxis: `y${ax}`, showlegend: j === 0, legendgroup: "m", hovertemplate: "%{y:.3f} rad @ %{x:.1f}s"});
    }
    const layout = {grid: {rows: 2, columns: 7, pattern: "independent", roworder: "top to bottom"}, margin: {l: 36, r: 8, t: 22, b: 24}, height: 300,
                    paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)", legend: {orientation: "h", y: 1.12, x: 0, font: {size: 10}}, font: {size: 9}, shapes: []};
    for (let j = 0; j < 14; j++) {
      layout[`xaxis${j + 1}`] = {showgrid: false, zeroline: false, tickfont: {size: 8}, title: {text: `${j < 7 ? "L" : "R"} ${LTX_JOINTS[j % 7]}`, font: {size: 9}, standoff: 2}};
      layout[`yaxis${j + 1}`] = {showgrid: false, zeroline: false, tickfont: {size: 8}};
      layout.shapes.push({type: "line", xref: `x${j + 1}`, yref: `y${j + 1} domain`, x0: 0, x1: 0, y0: 0, y1: 1, line: {width: 1, color: "#e5484d"}});
    }
    const mean = (a) => a.length ? a.reduce((s, v) => s + v, 0) / a.length : null;
    const summary = {left: mean(gaps.left), right: mean(gaps.right), held, plans: E.length};
    return {data, layout, summary};
  }
  window.ltxActionsFigure = ltxActionsFigure;   // exposed for the test harness
  function renderLtxActions(m, entries, r) {
    const el = $("#hist-actions", m);
    if (!el) return;
    const fig = ltxActionsFigure(entries, r.started);
    if (!fig) { el.textContent = "no action data in this record (plans recorded before 2026-12-01 carry no chunks)"; return; }
    el.classList.remove("subtle"); el.textContent = "";
    const draw = () => window.YamEvalPlots.ensureLibrary(api("/formal/assets/plotly.min.js")).then((Plotly) => {
      Plotly.newPlot(el, fig.data, fig.layout, {displayModeBar: false, responsive: true});
      m._ltxActions = {el, Plotly, last: 0};
    }).catch(() => { el.textContent = "plot library unavailable"; });
    // the panel is collapsed by default (Anthony): Plotly sizes to a closed <details> as 0 px, so draw on first open
    const det = el.closest("details");
    if (det && !det.open) det.addEventListener("toggle", () => { if (det.open) draw(); }, {once: true}); else draw();
  }
  // The imagined future, replayed per plan under the cameras: at video time t the clip of the latest plan made before
  // t plays from that plan's start (its frames at their offsets), looping while the robot waits for the next plan.
  function renderImagined(m, entries, r) {
    const E = entries.filter((e) => e.prediction && e.prediction.n && Array.isArray(e.prediction.offsets_s) && e.ts);
    const vids = $(".hist-videos", m), after = $(".hist-controls", m) || vids;   // its own section under the video (Anthony 2026-12-09)
    if (!E.length || !vids) return;
    after.insertAdjacentHTML("afterend", `<details class="jl hist-jl hist-imagined-sec" open><summary><span class="lp-title" style="margin:0;display:inline;">Imagined future <span class="pl-dim" id="hist-imag-sum">· plan 1</span></span>
        <button type="button" class="conn-btn ghost tiny hist-imag-pin" title="pin this plan: pause the video and loop its full 3 s imagination">pin</button></summary>
        <div class="hist-imagined"><img id="hist-imag" alt="imagined future"><span class="hist-video-label" id="hist-imag-cap">imagined future</span></div></details>`);
    m._imag = {E, started: r.started || E[0].ts, sid: r.session_id, plan: -1, frame: -1, master: $("video", m), pin: null,
               url: (plan, k) => recApi(r, `/vibe/history/${encodeURIComponent(r.session_id)}/prediction/${plan}/${k}.jpg`)};
    imaginedSetTime(m, 0);
    // pinned: the video pauses and the pinned plan's FULL imagination loops in wall time; otherwise the player follows
    // the video clock, plan-locked (imaginedPick). The pin button toggles the plan shown; a plan row / strip block pins its plan.
    $(".hist-imag-pin", m).addEventListener("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); const s = m._imag; if (!s) return;
      if (s.pin) imaginedPin(m, null); else { const p = window.imaginedPick(s.E, s.started, s.master ? s.master.currentTime : 0); if (p) imaginedPin(m, s.E[p.i].i); } });
    const tick = () => { const s = m._imag; if (!s) return;
      if (s.pin) imaginedSetTime(m, null); else if (s.master && !s.master.paused) imaginedSetTime(m, s.master.currentTime);
      requestAnimationFrame(tick); };
    requestAnimationFrame(tick);   // timeupdate fires ~4x a second; the clips run at ~10 fps
  }
  // Plan-locked pick: at video time t the latest plan made before t, but only its EXECUTED frames (offset <= chunk_len / HZ,
  // 1.5 s for 45 steps at 30 Hz); past that the last executed frame holds until the next plan. No restarts, no second half.
  window.imaginedPick = (E, started, t) => {   // -> {plan index into E, frame index, seconds into the clip} or null (before the first plan)
    let i = -1;
    E.forEach((e, k) => { if (e.ts - started <= t) i = k; });
    if (i < 0) return null;
    const off = E[i].prediction.offsets_s, horizon = (Number(E[i].chunk_len) || 45) / 30;
    const rel = Math.min(Math.max(0, t - (E[i].ts - started)), horizon);
    let k = 0; off.forEach((o, j) => { if (o <= horizon + 1e-6 && Math.abs(o - rel) < Math.abs(off[k] - rel)) k = j; });
    return {i, k, rel};
  };
  // pin plan `idx` (the entry index; null unpins): pauses the video, loops that plan's whole imagination
  function imaginedPin(m, idx) {
    const s = m._imag; if (!s) return;
    const i = idx == null ? -1 : s.E.findIndex((e) => e.i === idx);
    s.pin = i < 0 ? null : {i, t0: performance.now()};
    const b = $(".hist-imag-pin", m); if (b) { b.textContent = s.pin ? "✕ unpin" : "pin"; b.classList.toggle("on", !!s.pin); }
    m.querySelectorAll("#hist-plans-body .pl-row.pinned, #hist-plans-body .pl-strip-b.pinned").forEach((el) => el.classList.remove("pinned"));
    if (s.pin) { if (s.master && !s.master.paused) { s.master.pause(); const play = $("#hist-play", m); if (play) play.textContent = "▶"; }
      m.querySelectorAll(`#hist-plans-body .pl-row[data-i="${idx}"], #hist-plans-body .pl-strip-b[data-i="${idx}"]`).forEach((el) => el.classList.add("pinned")); }
    imaginedSetTime(m, s.pin ? null : (s.master ? s.master.currentTime : 0));
  }
  window.imaginedPin = imaginedPin;
  function imaginedSetTime(m, t) {
    const s = m._imag; if (!s) return;
    const img = $("#hist-imag", m), cap = $("#hist-imag-cap", m); if (!img) return;
    let p;
    if (s.pin) {   // loop the pinned plan's full clip in wall time
      const e = s.E[s.pin.i], off = e.prediction.offsets_s, span = off[off.length - 1] + (off.length > 1 ? off[1] - off[0] : 0.1);
      const rel = span > 0 ? ((performance.now() - s.pin.t0) / 1000) % span : 0;
      let k = 0; off.forEach((o, j) => { if (Math.abs(o - rel) < Math.abs(off[k] - rel)) k = j; });
      p = {i: s.pin.i, k, rel};
    } else p = window.imaginedPick(s.E, s.started, t);
    if (!p) { cap.textContent = "imagined future · before the first plan"; return; }
    const e = s.E[p.i];
    if (p.i !== s.plan) {   // new plan: warm its frames so the clip plays without gaps
      for (let k = 0; k < e.prediction.n; k++) { const im = new Image(); im.src = s.url(e.i, k); }
    }
    if (p.i !== s.plan || p.k !== s.frame) {
      s.plan = p.i; s.frame = p.k;
      img.src = s.url(e.i, p.k);
    }
    cap.textContent = `imagined future · plan ${e.i + 1} · made at ${fmtClock(e.ts - s.started)} · +${p.rel.toFixed(1)} s${s.pin ? " · pinned" : ""}`;
    const sum = $("#hist-imag-sum", m); if (sum) sum.textContent = s.pin ? `· plan ${e.i + 1} · pinned · 3 s` : `· plan ${e.i + 1}`;
  }
  // click-to-seek: a plan row or a colour-strip block seeks the master video to that plan's wall time and pins its imagination
  function plansClickWire(m) {
    const body = $("#hist-plans-body", m); if (!body || body._clickWired) return; body._clickWired = true;
    body.addEventListener("click", (ev) => {
      const el = ev.target.closest(".pl-row[data-i], .pl-strip-b[data-i]"); if (!el || !m._plans) return;
      const idx = Number(el.dataset.i), e = m._plans[idx]; if (!e || e.ts == null || body._plansStart == null) return;
      const t = Math.max(0, e.ts - body._plansStart);
      if (m._histSync) m._histSync.setAll(t);
      if (m._imag) imaginedPin(m, m._imag.pin && m._imag.pin.i >= 0 && m._imag.E[m._imag.pin.i].i === idx ? null : idx);   // the same plan again unpins
    });
  }
  function ltxActionsSetTime(m, t) {
    const a = m._ltxActions;
    if (a && Math.abs(t - a.last) > 0.25) {   // the playhead moves at most 4x a second: relayout redraws 14 panels
      a.last = t;
      const upd = {};
      for (let j = 0; j < 14; j++) { upd[`shapes[${j}].x0`] = t; upd[`shapes[${j}].x1`] = t; }
      a.Plotly.relayout(a.el, upd).catch(() => {});
    }
  }

  function wireSync(m) {
    const vids = Array.from(m.querySelectorAll(".hist-videos video"));
    const play = $("#hist-play", m), scrub = $("#hist-scrub", m), time = $("#hist-time", m);
    if (!vids.length || !play) return;
    const master = vids[0];
    const dur = () => master.duration || 0;
    // a predicted video spans the whole run in far fewer seconds (a few frames per planning chunk), so it follows the
    // camera clock proportionally; by absolute time it would end after a few seconds and sit blank for the rest
    const isPred = (v) => v.closest(".hist-videos-pred") !== null;
    const tFor = (v, t) => (isPred(v) && dur() && v.duration ? t / dur() * v.duration : t);
    const setAll = (t) => vids.forEach((v) => { const tt = tFor(v, t); if (Math.abs(v.currentTime - tt) > 0.05) v.currentTime = tt; });
    m._histSync = {master, setAll, dur};   // the Astra trace follows this clock and seeks through it
    const playAll = () => { vids.forEach((v) => { if (isPred(v) && dur() && v.duration) v.playbackRate = Math.max(0.0625, Math.min(16, (v.duration / dur()) * (master.playbackRate || 1))); v.play().catch(() => {}); }); play.textContent = "❚❚"; };
    const pauseAll = () => { vids.forEach((v) => v.pause()); play.textContent = "▶"; };
    const toggle = () => (master.paused ? playAll() : pauseAll());
    play.addEventListener("click", toggle);
    master.addEventListener("timeupdate", () => {
      if (m._plans && window.plansSetTime) window.plansSetTime($("#hist-plans-body", m), master.currentTime, m._plans);   // the plan timeline follows the video
      replaySetTime(m, master.currentTime);                                 // the 3D replay follows it too
      if (m._trace) window.setTraceTime(m._trace.el, master.currentTime + m._trace.offset);   // and the reasoning trace
      if (m._plans) ltxActionsSetTime(m, master.currentTime);                 // and the actions playhead (ltx)
      if (m._imag) imaginedSetTime(m, master.currentTime);                     // and the imagined-future player
      if (dur()) scrub.value = String(Math.round(master.currentTime / dur() * 1000));
      time.textContent = `${fmtClock(master.currentTime)} / ${fmtClock(dur())}`;
      vids.slice(1).forEach((v) => { const tt = tFor(v, master.currentTime); if (Math.abs(v.currentTime - tt) > 0.12) v.currentTime = tt; });
    });
    master.addEventListener("loadedmetadata", () => { time.textContent = `0:00 / ${fmtClock(dur())}`; });
    master.addEventListener("ended", () => { pauseAll(); });
    let wasPlaying = false;
    scrub.addEventListener("pointerdown", () => { wasPlaying = !master.paused; pauseAll(); });
    scrub.addEventListener("input", () => setAll(Number(scrub.value) / 1000 * dur()));
    scrub.addEventListener("change", () => { setAll(Number(scrub.value) / 1000 * dur()); if (wasPlaying) playAll(); });
    vids.forEach((v) => v.addEventListener("click", toggle));
    // playback speed: one rate for every video in the modal (synced grid + montage), remembered across sessions
    const RATES = [1, 2, 4, 8];
    const allVids = () => Array.from(m.querySelectorAll("video"));
    const speedBtns = Array.from(m.querySelectorAll(".hist-speed button"));
    const setRate = (r) => {
      r = RATES.includes(Number(r)) ? Number(r) : 1;
      allVids().forEach((v) => { v.playbackRate = r; v.defaultPlaybackRate = r; });
      speedBtns.forEach((b) => b.classList.toggle("active", Number(b.dataset.rate) === r));
      try { localStorage.setItem("hist_playback_rate", String(r)); } catch {}
      return r;
    };
    const stepRate = (dir) => { const cur = master.playbackRate || 1; const i = Math.max(0, RATES.indexOf(RATES.includes(cur) ? cur : 1)); setRate(RATES[Math.max(0, Math.min(RATES.length - 1, i + dir))]); };
    speedBtns.forEach((b) => b.addEventListener("click", () => setRate(b.dataset.rate)));
    let saved = 1; try { saved = Number(localStorage.getItem("hist_playback_rate")) || 1; } catch {}
    setRate(saved);
    allVids().forEach((v) => v.addEventListener("loadedmetadata", () => { v.playbackRate = master.playbackRate || 1; }));   // a late-loading video picks the rate up
    // download: the cameras stitched into one mp4 at the speed the viewer is set to (built by ffmpeg on the station)
    const dl = $("#hist-dl", m);
    if (dl) dl.addEventListener("click", async () => {
      const rate = master.playbackRate || 1, sid = m.dataset.sid || "";
      dl.disabled = true; const label = dl.textContent; dl.textContent = `building ${rate}× …`;
      try {
        const resp = await fetch(recApi({station: {id: m.dataset.station || ""}}, `/vibe/history/${encodeURIComponent(sid)}/stitched.mp4?rate=${rate}`));
        if (!resp.ok) throw new Error((await resp.text()).slice(0, 200) || resp.statusText);
        const blob = await resp.blob(), url = URL.createObjectURL(blob);
        const a = document.createElement("a"); a.href = url; a.download = `${sid}_${rate}x.mp4`; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
      } catch (e) { toast(`download failed: ${e.message}`); }
      finally { dl.disabled = false; dl.textContent = label; }
    });
    m._sync = { toggle, step: (dt) => setAll(Math.max(0, Math.min(dur(), master.currentTime + dt))), home: () => setAll(0), end: () => setAll(Math.max(0, dur() - 0.05)),
                faster: () => stepRate(1), slower: () => stepRate(-1) };
    // autoplay muted once every camera can play
    let ready = 0;
    vids.forEach((v) => v.addEventListener("canplay", () => { if (++ready === vids.length) playAll(); }, { once: true }));
  }
  function onKey(e) {
    const m = $("#hist-modal");
    if (!m || m.classList.contains("hidden")) return;
    if (["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName) && e.target.id !== "hist-scrub") return;
    const s = m._sync;
    if (e.key === "Escape") { close(); e.preventDefault(); }
    else if (s && e.key === " ") { s.toggle(); e.preventDefault(); }
    else if (s && e.key === "ArrowLeft") { s.step(-1); e.preventDefault(); }
    else if (s && e.key === "ArrowRight") { s.step(1); e.preventDefault(); }
    else if (s && e.key === "Home") { s.home(); e.preventDefault(); }
    else if (s && e.key === "End") { s.end(); e.preventDefault(); }
    else if (s && e.key === "]") { s.faster(); e.preventDefault(); }
    else if (s && e.key === "[") { s.slower(); e.preventDefault(); }
  }
  async function copyLink() {
    if (!st.open) return;
    const url = `${location.origin}${location.pathname}#history/${st.open.session_id}`;
    try { await navigator.clipboard.writeText(url); flash("link copied"); } catch { await ui.prompt({body: "Copy this link", value: url}); }
  }
  async function rerun() {
    const r = st.open;
    if (!r || !r.launch_body) return;
    if (typeof window.launchVibe !== "function") { ui.toast("info", "Run again needs the Vibe workspace (not available in this profile)."); return; }
    const body = JSON.parse(JSON.stringify(r.launch_body));
    body.dry_run = false;
    // no confirm: launchVibe stages the START gate, which is the confirmation
    close();
    const ok = await window.launchVibe(body, r.label || r.run || r.model, r.family_key || "");
    if (ok && typeof window.showView === "function") window.showView("vibe");
  }
  async function del() {
    const r = st.open;
    if (!r) return;
    const stn = (r.station && (r.station.label || r.station.id)) || "this station";
    if (!await ui.confirm({title: "Delete this rollout?", body: `${r.model || r.label || r.session_id}\n${r.prompt || r.task || ""}\n\n**{bad:Deletes the local copy on ${stn} and the S3 copy}**`, ok: "Delete", danger: true})) return;
    try {
      const resp = await fetch(api(`/vibe/history/${encodeURIComponent(r.session_id)}?confirm=true`), { method: "DELETE" });
      const d = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(d.detail || resp.statusText);
      const parts = (d.deleted || {}); const names = {local_record: "local record", local_recording: "local recording", s3_record: "S3 record", s3_recording: "S3 recording"}; const done = Object.keys(names).filter((k) => parts[k] === true).map((k) => names[k]); const errs = d.errors || []; if (errs.length) ui.toast("error", "Deleted " + (done.join(", ") || "nothing") + "; failed: " + errs.join("; ")); else ui.toast("success", "Deleted " + (done.join(", ") || "record") + ((d.skipped || []).length ? " · kept: " + d.skipped.join("; ") : ""));
      close(); window.HistoryAll.load();   // the unified grid shows the deletion at once, not on its next 6 s tick
    } catch (e) { ui.toast("error", "Delete failed: " + e.message); }
  }
  // ---- multi-select + bulk delete ------------------------------------------------------------
  function setSelectMode(on) {
    st.selectMode = on;
    if (!on) st.selected.clear();
    const btn = $("#hist-select"), bar = $("#hist-bulk");
    if (btn) btn.classList.toggle("active", on);
    if (bar) bar.classList.toggle("hidden", !on);
    render();
  }
  function toggleSel(id) {
    if (st.selected.has(id)) st.selected.delete(id); else st.selected.add(id);
    const card = $(`.hist-card[data-id="${(window.CSS && CSS.escape) ? CSS.escape(id) : id}"]`);
    if (card) { const on = st.selected.has(id); card.classList.toggle("selected", on); const c = card.querySelector(".hist-check"); if (c) c.textContent = on ? "☑" : "☐"; }
    updateBulkBar();
  }
  function updateBulkBar() {
    const n = st.selected.size, cnt = $("#hist-bulk-count"), del = $("#hist-bulk-del"), all = $("#hist-select-all");
    if (cnt) cnt.textContent = `${n} selected`;
    if (del) { del.disabled = !n; del.textContent = n ? `🗑 Delete selected (${n})` : "🗑 Delete selected"; }
    if (all) all.checked = st.items.length > 0 && st.items.every((r) => st.selected.has(r.session_id));
  }
  function selectAllLoaded(on) {
    st.items.forEach((r) => (on ? st.selected.add(r.session_id) : st.selected.delete(r.session_id)));
    render();
  }
  async function bulkDelete() {
    const ids = [...st.selected];
    if (!ids.length) return;
    const stn = "this station";
    if (!await ui.confirm({title: `Delete ${ids.length} rollout${ids.length === 1 ? "" : "s"}?`, body: `**{bad:Deletes the local copy on ${stn} and the S3 copy}**\nRecordings still counted by an eval session are kept.`, ok: "Delete", danger: true})) return;
    let d;
    try {
      const resp = await fetch(api(`/vibe/history/delete`), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_ids: ids, confirm: true }),
      });
      d = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(d.detail || resp.statusText);
    } catch (e) { ui.toast("error", "Delete failed: " + e.message); return; }
    const skipped = (d.skipped || []).length;
    setSelectMode(false);
    await load(true);
    flash(`deleted ${d.n_deleted || 0}${skipped ? ` · ${skipped} skipped` : ""}`);
  }
  const flash = (msg) => ui.toast("success", msg);   // the list lives in history_all.js now; this modal has no summary line of its own

  // ---- tab lifecycle --------------------------------------------------------------------------
  let wired = false;
  function wire() {
    if (wired) return; wired = true;
    const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
    on("#hist-f-family", "change", (e) => { st.filters.family = e.target.value; load(true); });
    on("#hist-f-instruction", "change", (e) => { st.filters.instruction = e.target.value; load(true); });
    on("#hist-f-status", "change", (e) => { st.filters.status = e.target.value; load(true); });
    on("#hist-f-station", "change", (e) => { st.filters.station = e.target.value; load(true); });
    on("#hist-f-since", "change", (e) => { st.filters.since = e.target.value; load(true); });
    on("#hist-f-until", "change", (e) => { st.filters.until = e.target.value; load(true); });
    let t = null;
    on("#hist-f-q", "input", (e) => { clearTimeout(t); t = setTimeout(() => { st.filters.q = e.target.value.trim(); load(true); }, 250); });
    on("#hist-more-btn", "click", () => load(false));
    on("#hist-refresh", "click", () => load(true));
    on("#hist-select", "click", () => setSelectMode(!st.selectMode));
    on("#hist-bulk-cancel", "click", () => setSelectMode(false));
    on("#hist-bulk-del", "click", bulkDelete);
    on("#hist-select-all", "change", (e) => selectAllLoaded(e.target.checked));
    window.addEventListener("hashchange", () => {
      const h = location.hash;
      if (h.startsWith("#history/")) { if (appState() && appState().tab !== "history" && typeof window.showView === "function") window.showView("history"); open(decodeURIComponent(h.slice(9))); }
    });
  }
  function enter() {
    wire();
    load(true);
    clearInterval(st.timer);
    // encoding finishes seconds after a run ends: keep the list fresh while the tab is open
    st.timer = setInterval(() => { if (!st.open && !st.selectMode) load(true); }, 6000);
    const h = location.hash;
    if (h.startsWith("#history/")) open(decodeURIComponent(h.slice(9)));
    else if (!h || h === "#history" || !h.startsWith("#history")) history.replaceState(null, "", "#history");
  }
  function leave() { clearInterval(st.timer); st.timer = null; close(); if (st.selectMode) setSelectMode(false); }
  return { enter, leave, open, load, replayPanelHtml, replayWire, replaySetTime };
})();

