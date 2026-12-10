/* Shared Plotly rendering for the app and the self-contained eval report export. */
window.YamEvalPlots = (() => {
  const charts = new Map();
  let library, resizeObserver;
  const esc = s => String(s).replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
  function displayState(figure, display = {}) {
    const p = figure.presentation;
    if (!p.orders[display.order]) display.order = "performance";
    if (!p.palettes[display.palette]) display.palette = "YAM Eval";
    display.overrides ||= {};
    if (!p.models.some(m => m.id === display.policy)) display.policy = p.models[0]?.id;
    return display;
  }
  function modelColors(figure, display) {
    return {...figure.presentation.palettes[display.palette], ...display.overrides};
  }
  function applyDisplay(f, display) {
    if (!f.presentation) return f;
    displayState(f, display);
    const order = f.presentation.orders[display.order], colors = modelColors(f, display);
    const shift = id => order.indexOf(id) - f.presentation.base_order.indexOf(id);
    for (const trace of f.data) {
      const id = trace.meta?.policy_id;
      if (!id) continue;
      trace.x = trace.x.map(x => x + shift(id));
      if (trace.type === "violin") { trace.fillcolor = colors[id]; trace.line.color = colors[id]; }
      if (trace.type === "bar") trace.marker.color = colors[id];
      if (trace.meta.role === "policy_hover") trace.hoverlabel.bgcolor = colors[id];
    }
    for (const a of f.layout.annotations || []) {
      if (a.xref === "paper") continue;
      const id = f.presentation.base_order[Math.floor(a.x)];
      if (id) a.x += shift(id);
    }
    for (const shape of f.layout.shapes || []) {
      const id = f.presentation.base_order[shape.xanchor];
      if (id) shape.xanchor += shift(id);
    }
    f.layout.xaxis.ticktext = order.map(id => f.presentation.axis_labels?.[id] ?? id);
    f.layout.xaxis.tickvals = order.map((_, j) => j);
    f.layout.uirevision += `:${display.order}`;
    Object.assign(f.layout.meta, {order: display.order, palette: display.palette, colors});
    return f;
  }
  function applyTable(table, figure, display) {
    if (!table) return;
    displayState(figure, display);
    const colors = modelColors(figure, display), body = table.tBodies[0] || table;
    const rows = new Map([...table.querySelectorAll("tr[data-policy-id]")].map(row => [row.dataset.policyId, row]));
    for (const id of figure.presentation.orders[display.order]) {
      const row = rows.get(id);
      if (!row) continue;
      body.appendChild(row);
      const swatch = row.querySelector(".fe-model-swatch");
      if (swatch) swatch.style.backgroundColor = colors[id];
    }
  }
  function appearanceControls(el, figure, display, onChange) {
    displayState(figure, display);
    el.innerHTML = `<label class="fe-plot-control">Order plot and table by <select data-plot-order aria-label="Order plot and table by">
      <option value="performance">Empirical performance</option><option value="lexicographical">Model name</option></select></label>
      <label class="fe-plot-control">Color palette <select data-plot-palette aria-label="Color palette">${Object.keys(figure.presentation.palettes).map(p => `<option>${esc(p)}</option>`).join("")}</select></label>
      <label class="fe-plot-control">Model color <select data-color-policy aria-label="Model color">${figure.presentation.models.map(m => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join("")}</select>
      <input type="color" data-policy-color aria-label="Custom model color"></label>
      <button type="button" class="conn-btn ghost" data-reset-colors>Reset custom colors</button>`;
    const order = el.querySelector("[data-plot-order]"), palette = el.querySelector("[data-plot-palette]");
    const policy = el.querySelector("[data-color-policy]"), color = el.querySelector("[data-policy-color]");
    order.value = display.order; palette.value = display.palette; policy.value = display.policy;
    const syncColor = () => { color.value = modelColors(figure, display)[display.policy]; };
    syncColor();
    order.onchange = () => { display.order = order.value; onChange(); };
    palette.onchange = () => { display.palette = palette.value; syncColor(); onChange(); };
    policy.onchange = () => { display.policy = policy.value; syncColor(); };
    color.onchange = () => { display.overrides[display.policy] = color.value; onChange(); };
    el.querySelector("[data-reset-colors]").onclick = () => { display.overrides = {}; syncColor(); onChange(); };
  }
  function hoverTextColor(hex) {
    const rgb = hex.match(/[a-f\d]{2}/gi)?.map(v => parseInt(v, 16) / 255);
    if (!rgb || rgb.length !== 3) return "#10131a";
    const linear = rgb.map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
    return .2126 * linear[0] + .7152 * linear[1] + .0722 * linear[2] > .179 ? "#10131a" : "#fff";
  }
  function ensureLibrary(scriptUrl) {
    if (window.Plotly) return Promise.resolve(window.Plotly);
    if (!library) library = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = scriptUrl;
      script.onload = () => resolve(window.Plotly);
      script.onerror = () => { script.remove(); library = null; reject(new Error("Could not load Plotly")); };
      document.head.appendChild(script);
    });
    return library;
  }
  function themed(figure, el, display) {
    const f = applyDisplay(JSON.parse(JSON.stringify(figure)), display);
    const css = getComputedStyle(el);
    const token = (key, fallback) => css.getPropertyValue(key).trim() || fallback;
    const text = token("--text", "#1d1d1f"), border = token("--border", "#ddd");
    const background = token("--panel", "#fff"), subtle = token("--subtle", "#666");
    Object.assign(f.layout, {
      paper_bgcolor: background, plot_bgcolor: background,
      // the page's smallest type token (11.2 px since the 80% scale); 14 outside the app (the exported report.html)
      font: {...f.layout.font, color: text, family: css.fontFamily, size: parseFloat(token("--fs-xs", "14px")) || 14},
      modebar: {bgcolor: background, color: subtle, activecolor: text},
    });
    for (const axis of ["xaxis", "yaxis"]) {
      const a = f.layout[axis] || {};
      f.layout[axis] = {...a, color: text, gridcolor: border, linecolor: border,
        zerolinecolor: border, tickfont: {...a.tickfont, color: text},
        title: {...a.title, font: {...a.title?.font, color: text}}};
    }
    for (const annotation of f.layout.annotations || []) annotation.font = {...annotation.font, color: text};
    for (const shape of f.layout.shapes || []) if (shape.fillcolor === "#172033") shape.fillcolor = text;
    for (const trace of f.data) {
      if (trace.type === "violin") trace.meanline = {...trace.meanline, color: text};
      if (trace.meta?.role === "policy_hover") trace.hoverlabel = {...trace.hoverlabel, font: {color: hoverTextColor(trace.hoverlabel.bgcolor)}};
    }
    return f;
  }
  function render(el, figure, {scriptUrl, display} = {}) {
    const previous = charts.get(el);
    const state = previous || {queue: Promise.resolve(), revision: 0};
    state.figure = figure;
    state.display = display || state.display || {};
    state.scriptUrl = scriptUrl || state.scriptUrl;
    const revision = ++state.revision;
    charts.set(el, state);
    if (!previous) resizeObserver?.observe(el);
    state.queue = state.queue.catch(() => {}).then(async () => {
      const Plotly = await ensureLibrary(state.scriptUrl);
      if (!el.isConnected || state.revision !== revision) return;
      const f = themed(state.figure, el, state.display);
      await Plotly.react(el, f.data, f.layout, f.config);
      if (el.isConnected) el.dataset.plotReady = "true";
    });
    return state.queue;
  }
  function purge(el) {
    const state = charts.get(el);
    if (!state) return;
    ++state.revision;
    charts.delete(el);
    resizeObserver?.unobserve(el);
    window.Plotly?.purge(el);
  }
  // Theme changes recolor all visible plots, preserving Plotly's user zoom via uirevision.
  if (typeof MutationObserver !== "undefined") {
    new MutationObserver(() => {
      for (const [el, state] of charts) {
        if (el.isConnected) render(el, state.figure).catch(() => {});
      }
    }).observe(document.documentElement, {attributes: true, attributeFilter: ["class", "data-theme"]});
    new MutationObserver(() => {
      for (const el of charts.keys()) if (!el.isConnected) purge(el);
    }).observe(document.body, {childList: true, subtree: true});
  }
  // The app's panels can resize independently of the window (e.g. collapsing its sidebar).
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(entries => {
      for (const {target: el} of entries) {
        if (el.isConnected && el.offsetWidth && el.data) window.Plotly?.Plots.resize(el).catch(() => {});
      }
    });
  }
  return {render, purge, appearanceControls, applyTable, ensureLibrary};   // ensureLibrary: other panels (History LTX actions) draw with the same Plotly
})();
