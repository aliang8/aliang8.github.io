"use strict";
// A file-backed History record page, written by `python -m yam_eval.export_history` for sharing a rollout outside the
// hub (static hosting, no station, no API). The page loads the same app.js / history.js as the console with
// window.YAM_STATIC_PAGE set (so app.js does not boot), then boot() reads data.json ({record, plans, trajectory,
// judge_log?, agentic_trace?, log?}) and installs window.YAM_STATIC: history.js routes every record URL through
// url(), which maps the API paths the view builds to the files next to data.json (media) or to static:// keys that the
// fetch override answers from the bundle (JSON). replay3d.html gets the same data.json through its ?static= query.
window.YamStatic = (() => {
  const pad = (n, w) => String(n).padStart(w, "0");
  function make(bundle) {
    const rec = bundle.record || {}, sid = rec.session_id || "";
    const pre = `/vibe/history/${encodeURIComponent(sid)}`;
    const url = (p) => {
      if (p === "/formal/assets/plotly.min.js") return "../assets/plotly.min.js";
      if (p === pre) return "static://record";
      if (!p.startsWith(pre + "/")) return "static://404";
      const rest = p.slice(pre.length + 1);
      let m;
      if ((m = rest.match(/^video\/(.+)$/))) { const v = (rec.video || {})[decodeURIComponent(m[1])]; return v && v.file ? v.file : "static://404"; }
      if (rest === "poster.jpg") return rec.poster || "static://404";
      if ((m = rest.match(/^prediction\/(\d+)\/obs\.jpg$/))) return `predictions/plan_${pad(m[1], 4)}/obs.jpg`;
      if ((m = rest.match(/^prediction\/(\d+)\/(\d+)\.jpg$/))) return `predictions/plan_${pad(m[1], 4)}/${pad(m[2], 2)}.jpg`;
      if (["plans", "trajectory", "judge_log", "agentic_trace", "log"].includes(rest)) return `static://${rest}`;
      return "static://404";
    };
    const json = { record: rec, plans: {entries: bundle.plans || []}, trajectory: bundle.trajectory || null,
                   judge_log: bundle.judge_log || null, agentic_trace: bundle.agentic_trace || null };
    const realFetch = window.fetch.bind(window);
    const headers = {"content-type": "application/json"};
    window.fetch = (u, o) => {
      const s = typeof u === "string" ? u : (u && u.url) || "";
      if (!s.startsWith("static://")) return realFetch(u, o);
      const key = s.slice("static://".length);
      if (key === "log") return Promise.resolve(new Response(bundle.log || "", {status: bundle.log ? 200 : 404}));
      const v = json[key];
      return Promise.resolve(v == null ? new Response(JSON.stringify({detail: "not in this export"}), {status: 404, headers})
                                       : new Response(JSON.stringify(v), {status: 200, headers}));
    };
    const replaySrc = () => `../assets/replay3d.html?kind=vibe&id=${encodeURIComponent(sid)}&static=${encodeURIComponent(`../${sid}/data.json`)}`;
    return { sid, record: rec, url, replaySrc };
  }
  async function boot(dataUrl = "data.json") {
    const r = await fetch(dataUrl);
    if (!r.ok) throw new Error(`${dataUrl}: ${r.status}`);
    const bundle = await r.json();
    window.YAM_STATIC = make(bundle);
    document.body.classList.add("yam-static");
    await window.YamHistory.open(bundle.record.session_id);
  }
  return { make, boot };
})();
