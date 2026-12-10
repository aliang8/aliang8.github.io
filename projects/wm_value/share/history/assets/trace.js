// Astra reasoning trace as a timeline: a scrubber over the run, one compact row per step (time · kind · tool · text),
// tool results folded. Used by the live Vibe page (app.js); History can call the same two functions on a record.
//
//   renderTrace(container, steps, opts)   draw/refresh; steps = [{ts, kind, tool, reason, text, args, ok, inputs, success}]
//     opts.t0        run start (epoch s; default: first step)        opts.end   run end (epoch s; live runs: omit)
//     opts.live      rows are appended as they land, the scrubber follows the newest step unless the reader held it
//     opts.now       paint time (ms) = the scrubber's right edge while live
//     opts.thinking  seconds the model has been quiet (a spinner row), null = none
//     opts.keep      data-keep prefix so open <details> survive a redraw (setHtmlKeepDetails)
//   setTraceTime(container, t)            highlight the step under t (seconds since t0), dim the earlier ones, scroll it
//                                         into view and move the scrubber there (a playing video calls this on timeupdate)
(function () {
  const esc = ui.esc;
  // What a trace step did to the robot. ACTS: the arm moves. LOOKS: cameras read, nothing moves. THINKS: the model's
  // latent reasoning (its own summary). SAYS: a message. ENDS: the model closed the episode.
  const ACT = new Set(["emit_joint_actions", "emit_relative_joint_actions", "emit_delta_joint_actions",   // Astranomy: a joint chunk is the action
    "move_to_object", "descend", "move_gripper", "rotate_gripper", "set_gripper", "ready_pose",
    "center_over", "grasp", "place", "grasp_mug", "hang_mug", "refine_pick", "move_both", "stop",
    "move_to_pose", "move_synchronized", "move_to_joints", "program_go_home"]);   // ASPIRE: motions and the Home program
  const LOOK = new Set(["get_observation", "localize", "look_closer", "load_skill",
    "localize_object", "observe", "program_observe", "get_capability_graph", "get_controller_metadata", "get_robot_state", "get_job", "read_operator_messages", "shell"]);   // ASPIRE (Astra bench)
  window.traceStepClass = function traceStepClass(e) {
    if (e.kind === "reasoning" || e.kind === "thought") return { cls: "think", label: "thinks", title: "latent reasoning: the model's own summary, nothing executed" };
    if (e.kind === "text") return { cls: "say", label: "says", title: "a message from the model, nothing executed" };
    if (e.kind === "result") return { cls: "result", label: "result", title: "what the tool answered" };
    if (e.kind === "end") return { cls: "end", label: "end", title: "the model loop ended" };
    const tool = e.tool || "";
    if (tool === "done" || e.kind === "decision") return { cls: "end", label: "ends", title: "the model closed the episode" };
    if (ACT.has(tool)) return { cls: "act", label: "acts", title: "an action: the arm moves" };
    if (LOOK.has(tool)) return { cls: "look", label: "looks", title: "perception only: cameras read, nothing moves" };
    return { cls: "call", label: "calls", title: "a tool call" };
  };
  // what Astra read for one call: the system prompt (carried once, on the first call) and the observation text
  window.traceInputsHtml = function traceInputsHtml(inp, keep) {
    if (!inp || !(inp.text || inp.prompt)) return "";
    const k = (x) => keep ? `data-keep="${esc(keep + x)}"` : "";
    return `${inp.prompt ? `<details class="tr-more tr-inputs" ${k("-prompt")}><summary>system prompt</summary><pre class="tr-pre">${esc(inp.prompt)}</pre></details>` : ""}${inp.text ? `<details class="tr-more tr-inputs" ${k("-obs")}><summary>observation text</summary><pre class="tr-pre">${esc(inp.text)}</pre></details>` : ""}`;
  };
  // a result's one-line head: a tool's summary as is; a raw JSON payload or a long dump as a short label
  window.traceResultHead = function traceResultHead(text) {
    const s = String(text || "").trim();
    if (!s) return "";
    if (s[0] === "{" || s[0] === "[") {
      let n = null;
      try { const o = JSON.parse(s); n = Array.isArray(o) ? `${o.length} items` : `${Object.keys(o).length} fields`; } catch (_) { n = `${s.length} chars`; }
      return `raw result (${n}) ▸`;
    }
    if (s.length > 180) return s.slice(0, 160).replace(/\s+\S*$/, "") + " …";
    return s;
  };
  window.traceLegendHtml = () => `<div class="tr-legend subtle"><span class="tr-kind tr-k-act">acts</span> arm moves · <span class="tr-kind tr-k-look">looks</span> reads cameras · <span class="tr-kind tr-k-think">thinks</span> latent reasoning · <span class="tr-kind tr-k-say">says</span> message · <span class="tr-kind tr-k-end">ends</span> closes the episode</div>`;

  const clock = (s) => { s = Math.max(0, s); return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`; };
  const tsOf = (e) => (typeof e.ts === "number" ? e.ts : null);
  const isErr = (e) => e.ok === false || ((e.kind === "result" || e.kind === "end") && /^(error|traceback|exception|failed)\b/i.test(String(e.text || "")));

  function rowHtml(e, i, t0, keep) {
    const k = window.traceStepClass(e), kp = keep ? `${keep}-${i}` : "";
    const fold = (name, body, cls) => `<details class="tr-more${cls ? " " + cls : ""}"${kp ? ` data-keep="${esc(kp + "-" + name)}"` : ""}><summary>${esc(name)}</summary><pre class="tr-pre">${esc(body)}</pre></details>`;
    let main = "", more = "";
    if (e.kind === "result") {   // folded: the head is the summary, the payload under it
      const full = String(e.text || ""), head = window.traceResultHead(full);
      main = head !== full ? `<details class="tr-more tr-result-fold"${kp ? ` data-keep="${esc(kp + "-result")}"` : ""}><summary>${esc(head.replace(/\s▸$/, ""))}</summary><pre class="tr-pre">${esc(full)}</pre></details>` : esc(head);
    } else if (e.kind === "decision") {
      main = `<b class="${e.success ? "v-succ" : "v-fail"}">${e.success ? "success" : "no success"}</b>${e.reason ? " — " + esc(e.reason) : ""}`;
      if (e.text) more += fold("result", e.text);
    } else if (e.kind === "call") {
      main = esc(e.reason || "");
      if (e.result != null && e.result !== "") more += fold("result", typeof e.result === "string" ? e.result : JSON.stringify(e.result, null, 1));
    } else main = esc(e.text || "");
    if (e.args && Object.keys(e.args).length) more = fold("args", JSON.stringify(e.args, null, 1)) + more;
    more += window.traceInputsHtml(e.inputs, kp ? `${kp}-inputs` : "");
    const ts = tsOf(e), t = ts != null && t0 != null ? ts - t0 : null;
    return `<div class="tr-row tr-${esc(e.kind)} tr-is-${k.cls}${isErr(e) ? " tr-err" : ""}" data-i="${i}"${t != null ? ` data-t="${t.toFixed(2)}"` : ""}>`
      + `<span class="tr-t">${t != null ? clock(t) : ""}</span><span class="tr-kind tr-k-${k.cls}" title="${esc(k.title)}">${k.label}</span>`
      + `${e.tool ? `<span class="chip sm tr-chip-${k.cls}">${esc(e.tool)}</span>` : ""}<span class="tr-main">${main}</span>`
      + `${more ? `<div class="tr-body">${more}</div>` : ""}</div>`;
  }

  function renderTrace(container, steps, opts) {
    const o = opts || {}, st = container._trace || (container._trace = { hold: false, t0: null, max: 0 });
    const first = (steps || []).find((e) => tsOf(e) != null);
    st.t0 = o.t0 != null ? o.t0 : (first ? first.ts : null);
    const last = steps.length ? steps[steps.length - 1] : null, lastT = last && tsOf(last) != null && st.t0 != null ? last.ts - st.t0 : 0;
    st.max = Math.max(lastT, o.end != null && st.t0 != null ? o.end - st.t0 : 0, o.live && o.now && st.t0 != null ? o.now / 1000 - st.t0 : 0);
    if (!container.querySelector(".tr-rows")) {
      container.innerHTML = `<div class="tr-scrub"><input type="range" class="tr-scrub-in" min="0" max="0" step="0.1" value="0" aria-label="trace time"><span class="tr-scrub-t subtle"></span></div><div class="tr-rows jl-rows"></div>`;
      const inp = container.querySelector(".tr-scrub-in");
      inp.addEventListener("input", () => setTraceTime(container, Number(inp.value)));
      inp.addEventListener("keydown", (ev) => {   // one step per arrow, not one slider tick
        if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
        const ts = Array.from(container.querySelectorAll(".tr-row[data-t]")).map((r) => Number(r.dataset.t)), t = Number(inp.value);
        const next = ev.key === "ArrowRight" ? ts.find((x) => x > t + 0.05) : ts.filter((x) => x < t - 0.05).pop();
        ev.preventDefault();
        if (next != null) setTraceTime(container, next);
      });
    }
    const rows = container.querySelector(".tr-rows");
    const html = steps.map((e, i) => rowHtml(e, i, st.t0, o.keep)).join("")
      + (o.thinking != null && o.thinking >= 0 ? `<div class="tr-row tr-thinking"><span class="tr-t"></span><span class="tr-kind subtle">astra</span><span class="tr-main subtle">thinking… ${o.thinking.toFixed(0)} s</span></div>` : "");
    if (rows.innerHTML !== html) {
      const atBottom = rows.scrollHeight - rows.scrollTop - rows.clientHeight < 40;
      if (window.setHtmlKeepDetails) window.setHtmlKeepDetails(rows, html); else rows.innerHTML = html;
      if (o.live && atBottom && !st.hold) rows.scrollTop = rows.scrollHeight;
    }
    const inp = container.querySelector(".tr-scrub-in");
    inp.max = st.max.toFixed(1);
    inp.disabled = !steps.length;
    setTraceTime(container, st.hold ? Number(inp.value) : st.max, true);
  }

  // `follow` = called by the renderer, not the reader: the hold flag is left alone
  function setTraceTime(container, t, follow) {
    const st = container._trace; if (!st) return;
    const inp = container.querySelector(".tr-scrub-in"), lab = container.querySelector(".tr-scrub-t");
    t = Math.max(0, Math.min(Number(t) || 0, st.max));
    if (!follow) st.hold = t < st.max - 0.3;
    if (inp && Number(inp.value) !== t) inp.value = t.toFixed(1);
    if (lab) lab.textContent = `${clock(t)} / ${clock(st.max)}`;
    let hit = null;
    container.querySelectorAll(".tr-row[data-t]").forEach((r) => { if (Number(r.dataset.t) <= t + 0.05) hit = r; });
    container.querySelectorAll(".tr-row").forEach((r) => {
      const past = hit && r !== hit && r.dataset.t != null && Number(r.dataset.t) < Number(hit.dataset.t);
      r.classList.toggle("tr-now", r === hit); r.classList.toggle("tr-past", !!past);
    });
    if (hit && !follow) hit.scrollIntoView({ block: "nearest" });
  }
  window.renderTrace = renderTrace;
  window.setTraceTime = setTraceTime;
})();
