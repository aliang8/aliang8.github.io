(() => {
  'use strict';
  const observers = new WeakMap();
  const format = new Intl.NumberFormat('en-US', {maximumSignificantDigits: 5});
  const units = { pct: '%', ms: ' ms', s: ' s', hz: ' Hz', fps: ' fps', mb: ' MB' };

  function label(key) {
    const parts = key.split(/[._-]+/);
    const unit = Object.hasOwn(units, parts.at(-1)) ? units[parts.pop()] : '';
    const title = parts.join(' ') || key;
    return [title.charAt(0).toUpperCase() + title.slice(1), unit];
  }

  function add(parent, tag, style = '', text = '') {
    const el = document.createElement(tag);
    el.style.cssText = style;
    el.textContent = text;
    parent.append(el);
    return el;
  }

  function draw(host, values, color) {
    const w = host.clientWidth;
    if (!w) return;
    host.replaceChildren();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '164');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText = 'display:block;font:12px Manrope,system-ui,sans-serif;fill:#536477';
    host.append(svg);
    function mark(tag, attrs, text = '', parent = svg) {
      const el = document.createElementNS(svg.namespaceURI, tag);
      for (const [key, val] of Object.entries(attrs)) el.setAttribute(key, val);
      el.textContent = text;
      parent.append(el);
      return el;
    }

    const samples = values.filter(Number.isFinite);
    const min = Math.min(...samples), max = Math.max(...samples);
    const range = (max - min) || Math.abs(max) * .2 || 1;
    const base = 10 ** Math.floor(Math.log10(range / 3));
    const step = [1, 2, 2.5, 5, 10].map(n => n * base).find(n => n >= range / 3);
    const low = Math.floor((min === max ? min - range / 2 : min) / step);
    const high = Math.ceil((min === max ? max + range / 2 : max) / step);
    const tickFormat = new Intl.NumberFormat('en-US', {
      maximumFractionDigits: Math.min(15, Math.max(0, 1 - Math.floor(Math.log10(step)))),
      notation: Math.abs(max) >= 1e6 || step < 1e-8 ? 'scientific' : 'standard'
    });
    let left = 20;
    const grid = [];
    for (let i = low; i <= high && grid.length < 8; i++) {
      const y = 125 - (i - low) * 112 / (high - low);
      const tick = mark('text', { y: y + 4, 'text-anchor': 'end' }, tickFormat.format(i * step));
      left = Math.max(left, tick.getComputedTextLength() + 12);
      grid.push({y, tick});
    }
    const right = w - 16;
    for (const {y, tick} of grid) {
      tick.setAttribute('x', left - 10);
      mark('line', {x1: left, x2: right, y1: y, y2: y, stroke: '#e1e8ef'});
    }
    const count = values.length;
    const x = i => count === 1 ? (left + right) / 2 : left + (right - left) * i / (count - 1);
    const y = v => 125 - (v / step - low) * 112 / (high - low);
    const ticks = Math.min(count, Math.max(2, Math.floor((right - left) / 60)));
    for (let j = 0; j < ticks; j++) {
      const i = ticks === 1 ? 0 : Math.round(j * (count - 1) / (ticks - 1));
      mark('text', {x: x(i), y: 151, 'text-anchor': 'middle'}, (i ? '' : 'Run ') + (i + 1));
    }
    const path = values.map((v, i) => !Number.isFinite(v) ? '' :
      (Number.isFinite(values[i - 1]) ? 'L' : 'M') + x(i) + ',' + y(v)).join(' ');
    mark('path', {d: path, fill: 'none', stroke: color, 'stroke-width': 2.5, 'stroke-linejoin': 'round'});
    values.forEach((v, i) => {
      if (!Number.isFinite(v)) return;
      const last = i === count - 1;
      if (last) mark('circle', {cx: x(i), cy: y(v), r: 10, fill: color, opacity: .12});
      const dot = mark('circle', {cx: x(i), cy: y(v), r: last ? 5 : count > 50 ? 1.5 : 3.5,
        fill: color, stroke: 'white', 'stroke-width': count > 50 && !last ? 0 : 1.5});
      mark('title', {}, 'Run ' + (i + 1) + ' · ' + v, dot);
    });
  }

  window.plotMetrics = (container, rows) => {
    observers.get(container)?.disconnect();
    container.replaceChildren();
    const keys = [...new Set(rows.flatMap(row => Object.keys(row).filter(k => Number.isFinite(row[k]))))];
    if (!keys.length) return;
    const grid = add(container, 'div', 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:18px;font-variant-numeric:tabular-nums');
    const observer = new ResizeObserver(entries => entries.forEach(({target}) => target.redraw()));
    observers.set(container, observer);
    keys.forEach((key, index) => {
      const color = index % 2 ? '#08796f' : '#2258db';
      const values = rows.map(row => row[key]);
      const [title, unit] = label(key);
      const figure = add(grid, 'figure', 'min-width:0;background:white;margin:0;padding:clamp(12px,3vw,24px);border:1px solid #dfe6ed;border-radius:16px');
      const caption = add(figure, 'figcaption', 'overflow-wrap:anywhere;color:#31455a;font-size:15px;font-weight:600', title);
      const latest = values.at(-1);
      const stat = add(caption, 'strong', 'display:block;letter-spacing:-.035em;font-size:32px;line-height:1.6;color:' + color,
        Number.isFinite(latest) ? format.format(latest) + unit : 'No value');
      stat.title = 'Run ' + values.length;
      const host = add(figure, 'div', 'height:164px');
      host.redraw = () => draw(host, values, color);
      observer.observe(host);
    });

    const details = add(container, 'details', 'margin-top:16px;font-size:14px;color:#354a60');
    add(details, 'summary', 'cursor:pointer;font-weight:600;padding:6px 0', 'Run data');
    const scroll = add(details, 'div', 'overflow:auto;max-height:360px');
    scroll.tabIndex = 0;
    const table = add(scroll, 'table', 'border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums');
    const cell = 'padding:10px 14px;text-align:right;border-bottom:1px solid #e1e8ef;white-space:nowrap';
    const header = add(add(table, 'thead'), 'tr');
    for (const text of ['Run', ...keys.map(k => label(k).join(''))]) {
      add(header, 'th', cell + ';position:sticky;top:0;background:white', text).scope = 'col';
    }
    const body = add(table, 'tbody');
    rows.forEach((row, i) => {
      const tr = add(body, 'tr');
      add(tr, 'th', cell, i + 1).scope = 'row';
      for (const key of keys) add(tr, 'td', cell, Number.isFinite(row[key]) ? row[key] : 'N/A');
    });
  };
})();
