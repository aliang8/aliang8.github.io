"use strict";

// One dialog system for the console, in place of the browser's alert/confirm/prompt and the old corner text:
//   ui.confirm({title, body, ok, cancel, danger}) -> Promise<boolean>
//   ui.choose({title, body, buttons: [{id, label, primary, danger}]}) -> Promise<id | null>   (Esc / outside = null)
//   ui.prompt({title, body, value, placeholder, ok, cancel, number, preview}) -> Promise<string | null>
//     number: optional {min, max, step}; preview(value): plain text displayed beneath the input.
//   ui.form({title, body, fields: [{id, label, value, placeholder}], buttons, valid}) -> Promise<{id, values} | null>
//     labelled text fields; valid(values) keeps the primary button disabled until it returns true (a typed confirmation).
//   ui.toast(kind, text)   kind: success | info | error; every kind fades (errors after 20 s); repeats dedupe.
//   ui.fullscreen(on)      hides the top bar (no browser fullscreen); the edge tab or Esc brings it back.
//   ui.esc(s)              HTML-escape a value for a template literal (the one escaper shared by the console scripts).
//   ui.help(spec)          HTML for a small "?" dot; clicking it opens the help panel built from `spec` (string or
//                          {title, lead, sections}); ui.helpPanel(spec) opens it directly; ui.closeHelp() / ui.helpOpen(title).
window.ui = (() => {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));

  // ---- modal ----
  // One modal at a time; a second request waits for the first to close (the browser's dialogs queue the same way).
  let busy = Promise.resolve();
  function modal({title, body, buttons, input, fields, valid}) {
    const run = () => new Promise((resolve) => {
      const prev = document.activeElement;
      const el = document.createElement("div");
      el.className = "ui-modal";
      el.innerHTML = `<div class="ui-modal-card" role="${input ? "dialog" : "alertdialog"}" aria-modal="true" aria-labelledby="ui-modal-title">
        ${title ? `<h2 id="ui-modal-title">${esc(title)}</h2>` : ""}
        ${body ? `<div class="ui-modal-body">${fmt(body)}</div>` : ""}
        ${input ? `<input class="ui-modal-input" type="${input.number ? "number" : "text"}" aria-label="${esc(title || "Response")}" value="${esc(input.value || "")}" placeholder="${esc(input.placeholder || "")}"${input.number
          ? ` required min="${esc(input.number.min)}" max="${esc(input.number.max)}" step="${esc(input.number.step || 1)}"` : ""}${input.preview ? ' aria-describedby="ui-modal-preview"' : ""}>` : ""}
        ${input?.preview ? '<div id="ui-modal-preview" class="ui-modal-preview" aria-live="polite"></div>' : ""}
        ${fields ? `<div class="ui-modal-fields">${fields.map(f => `<label class="ui-modal-label"><span>${fmt(f.label)}</span><input class="ui-modal-input" type="text" data-field="${esc(f.id)}" value="${esc(f.value || "")}" placeholder="${esc(f.placeholder || "")}" autocomplete="off" spellcheck="false"></label>`).join("")}</div>` : ""}
        <div class="ui-modal-actions">${buttons.map(b =>
          `<button type="button" data-id="${esc(b.id)}"${b.primary ? ' data-primary="1"' : ""} class="conn-btn ${b.danger ? "ui-danger" : b.primary ? "ui-primary" : "ghost"}">${esc(b.label)}</button>`).join("")}</div>
      </div>`;
      const card = el.firstElementChild;
      const field = input ? card.querySelector("input") : null;
      const named = [...card.querySelectorAll("input[data-field]")];
      const values = () => Object.fromEntries(named.map(node => [node.dataset.field, node.value]));
      const primary = card.querySelector("button[data-primary]");
      if (named.length) {
        const update = () => { if (primary) primary.disabled = !!valid && !valid(values()); };
        named.forEach(node => node.addEventListener("input", update));
        update();
      }
      if (field) {
        const update = () => {
          const valid = !input.number || field.checkValidity();
          if (primary) primary.disabled = !valid;
          field.setAttribute("aria-invalid", String(!valid));
          if (input.preview) card.querySelector(".ui-modal-preview").textContent = input.preview(field.value);
        };
        field.addEventListener("input", update);
        update();
      }
      const done = (id) => {
        if (primary && id === primary.dataset.id && primary.disabled) return;
        document.removeEventListener("keydown", onKey, true);
        el.remove();
        if (prev && prev.focus) prev.focus();
        resolve(id === null ? null : {id, value: field ? field.value : null, values: named.length ? values() : null});
      };
      const focusables = () => [...card.querySelectorAll("input, button")].filter(node => !node.disabled);
      const onKey = (e) => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done(null); }
        else if (e.key === "Enter" && field && document.activeElement === field) { e.preventDefault(); done((buttons.find(b => b.primary) || buttons[buttons.length - 1]).id); }
        else if (e.key === "Enter" && named.includes(document.activeElement)) { e.preventDefault(); if (primary) done(primary.dataset.id); }
        else if (e.key === "Tab") {        // keep focus inside the card
          const f = focusables(), i = f.indexOf(document.activeElement);
          const next = e.shiftKey ? (i <= 0 ? f.length - 1 : i - 1) : (i >= f.length - 1 ? 0 : i + 1);
          e.preventDefault(); f[next].focus();
        }
      };
      document.addEventListener("keydown", onKey, true);
      el.addEventListener("mousedown", (e) => { if (e.target === el) done(null); });
      card.querySelectorAll("button").forEach(b => b.onclick = () => done(b.dataset.id));
      document.body.appendChild(el);
      (field || named.find(node => !node.value) || named[0] || card.querySelector("button[data-primary]") || card.querySelector("button")).focus();
      if (field) field.select();
    });
    const p = busy.then(run, run);
    busy = p.catch(() => {});
    return p;
  }
  async function confirm({title, body, ok = "OK", cancel = "Cancel", danger = false} = {}) {
    const r = await modal({title, body, buttons: [{id: "cancel", label: cancel}, {id: "ok", label: ok, primary: true, danger}]});
    return r !== null && r.id === "ok";
  }
  async function choose({title, body, buttons}) {
    const r = await modal({title, body, buttons});
    return r === null ? null : r.id;
  }
  async function form({title, body, fields, buttons, valid}) {
    const r = await modal({title, body, fields, buttons, valid});
    return r === null ? null : {id: r.id, values: r.values};
  }
  async function prompt({title, body, value = "", placeholder = "", ok = "OK", cancel = "Cancel", number, preview} = {}) {
    const r = await modal({title, body, input: {value, placeholder, number, preview},
                           buttons: [{id: "cancel", label: cancel}, {id: "ok", label: ok, primary: true}]});
    return r === null || r.id !== "ok" ? null : r.value;
  }

  // ---- toasts ----
  const HIDE_MS = {success: 4000, info: 5000, error: 20000};   // errors linger long enough to read, then go
  function stack() {
    let s = document.getElementById("ui-toasts");
    if (!s) { s = document.createElement("div"); s.id = "ui-toasts"; s.setAttribute("aria-live", "polite"); document.body.appendChild(s); }
    return s;
  }
  function toast(kind, text) {
    text = String(text ?? "");
    // errors are real pop-ups: the centred dialog like every other message box; dedupe while open
    if (kind === "error") {
      if (!toast._openErrors) toast._openErrors = new Set();
      if (toast._openErrors.has(text)) return null;
      toast._openErrors.add(text);
      modal({title: "Something went wrong", body: text, buttons: [{id: "ok", label: "OK", primary: true}]})
        .finally(() => toast._openErrors.delete(text));
      return null;
    }
    const s = stack();
    // the same message again while it is still showing: keep the one card, restart its timer
    let t = [...s.children].find(c => c.dataset.kind === kind && c.dataset.text === text);
    if (!t) {
      t = document.createElement("div");
      t.className = `ui-toast ${kind}`; t.dataset.kind = kind; t.dataset.text = text;
      t.setAttribute("role", kind === "error" ? "alert" : "status");
      t.innerHTML = `<span class="ui-toast-text">${esc(text)}</span><button type="button" class="ui-toast-close" aria-label="Dismiss">×</button>`;
      t.querySelector("button").onclick = () => t.remove();
      s.appendChild(t);
    }
    clearTimeout(t._timer);
    if (HIDE_MS[kind]) t._timer = setTimeout(() => t.remove(), HIDE_MS[kind]);
    return t;
  }

  // ---- hide the top bar ----
  // A thin tab on the right edge hides the top bar and the Evals sub-nav (the page keeps the browser's own frame);
  // the same tab or Esc brings them back.
  function sideTab() {
    let t = document.getElementById("fs-side");
    if (!t) {
      t = document.createElement("button"); t.id = "fs-side"; t.type = "button"; t.className = "fs-side";
      t.onclick = () => fullscreen(!document.body.classList.contains("fullscreen"));
      document.body.appendChild(t);
    }
    return t;
  }
  function fullscreen(on) {
    document.body.classList.toggle("fullscreen", on);
    const t = sideTab();
    t.textContent = on ? "›" : "‹";
    t.title = on ? "Show the top bar (Esc)" : "Hide the top bar";
    t.setAttribute("aria-label", t.title); t.setAttribute("aria-pressed", String(on));
  }
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && document.body.classList.contains("fullscreen") && !document.querySelector(".ui-modal")) fullscreen(false); });
  fullscreen(false);

  // "?" help: help(spec) is the dot's markup; a click opens ONE closeable help panel (a right-side tab, not a tooltip)
  // built from the spec, so help can be structured. spec = string | function -> spec | {title, lead, sections: [{heading,
  // ordered, items: [sentence | {key, value, note, id}]}]}. Esc, ×, a second click, or another "?" closes / replaces it.
  const helpSpecs = new Map();   // dot id -> spec (specs are too big for a data- attribute)
  let helpSeq = 0;
  function help(spec, title) {
    const id = String(++helpSeq);
    helpSpecs.set(id, typeof spec === "string" ? {title: title || "Help", sections: [{items: [spec]}]} : spec);
    return `<button type="button" class="help-dot" aria-label="What is this?" data-help-id="${id}">?</button>`;
  }
  // Tiny inline markup for help text, applied AFTER escaping so a spec can never inject HTML:
  // **bold**, `code`, [text](https://url), {ok:…} {bad:…} {warn:…} {accent:…} colour spans.
  function fmt(s) {
    return esc(s)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
      .replace(/\{(ok|bad|warn|accent):([^}]+)\}/g, '<span class="help-$1">$2</span>');
  }
  function helpPanel(spec) {
    closeHelp();
    const s = typeof spec === "function" ? spec() : typeof spec === "string" ? {title: "Help", sections: [{items: [spec]}]} : spec;
    const row = (it) => `<div class="help-row"${it.id ? ` data-setting="${esc(it.id)}"` : ""}><span class="hist-core-k">${esc(it.key)}</span><span>${Array.isArray(it.value) ? `<ul class="help-list help-list-inrow">${it.value.map(v => `<li>${fmt(v)}</li>`).join("")}</ul>` : fmt(it.value)}${it.note ? ` <span class="subtle">${fmt(it.note)}</span>` : ""}</span></div>`;
    const section = (sec) => {
      const items = sec.items || [], lines = items.filter(x => typeof x === "string"), rows = items.filter(x => typeof x !== "string");
      const tag = sec.ordered ? "ol" : "ul";
      return `<section>${sec.heading ? `<div class="cfg-head">${esc(sec.heading)}</div>` : ""}` +
        `${lines.length ? `<${tag} class="help-list">${lines.map(l => `<li>${fmt(l)}</li>`).join("")}</${tag}>` : ""}${rows.map(row).join("")}</section>`;
    };
    const el = document.createElement("aside");
    el.className = "help-panel"; el.setAttribute("role", "dialog"); el.setAttribute("aria-label", s.title || "Help"); el.dataset.title = s.title || "";
    el.innerHTML = `<div class="help-head"><b class="help-title">${esc(s.title || "Help")}</b><button type="button" class="conn-btn ghost help-close" aria-label="Close">×</button></div>` +
      `${s.lead ? `<p class="help-lead">${fmt(s.lead)}</p>` : ""}<div class="help-body">${(s.sections || []).map(section).join("")}</div>`;
    el.querySelector(".help-close").onclick = closeHelp;
    document.body.appendChild(el);
    return el;
  }
  function closeHelp() { document.querySelectorAll(".help-panel").forEach(p => p.remove()); document.querySelectorAll(".help-dot.open").forEach(b => b.classList.remove("open")); }
  const helpOpen = (title) => { const p = document.querySelector(".help-panel"); return !!p && (title == null || p.dataset.title === title); };
  document.addEventListener("click", (e) => {
    const dot = e.target.closest && e.target.closest(".help-dot");
    if (!dot) return;
    e.preventDefault(); e.stopPropagation();
    const was = dot.classList.contains("open");
    closeHelp();
    if (was) return;
    // static dots in index.html carry their text in data-help (+ data-help-title); rendered ones carry a spec id
    helpPanel(dot.dataset.helpId ? helpSpecs.get(dot.dataset.helpId) : {title: dot.dataset.helpTitle || "Help", sections: [{items: String(dot.dataset.help || "").split("\n").filter(Boolean)}]});
    dot.classList.add("open");
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeHelp(); });
  // a click anywhere outside the panel closes it (the dots and the Evals "?" handle their own toggling); capture phase,
  // so a view that stops propagation on its own clicks cannot keep the panel open
  document.addEventListener("click", (e) => {
    if (!document.querySelector(".help-panel")) return;
    const el = e.target;
    if (el.closest && (el.closest(".help-panel") || el.closest(".help-dot") || el.closest("#evals-help"))) return;
    closeHelp();
  }, true);
  // the AnyFile browser for an s3:// folder (yam_eval/registry_api/anyfile.py has the server-side twin)
  const anyfileUrl = (s3uri) => (typeof s3uri === "string" && s3uri.startsWith("s3://"))
    ? "https://anyfile.us-west-2.awsinternal.tri.global/browse/" + s3uri.replace(/\/+$/, "") : null;
  return {confirm, choose, prompt, form, toast, fullscreen, esc, help, helpPanel, closeHelp, helpOpen, anyfileUrl};
})();
