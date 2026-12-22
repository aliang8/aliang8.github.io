'use strict';
const el = id => document.getElementById(id);
const bytes = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
el('reset').onclick = drawRobot(document.querySelector('canvas'));
el('lock').onclick = () => location.reload();
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});

async function unlock(password, files) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password),
    'PBKDF2', false, ['deriveKey']);
  for (const [salt, iv, payload] of files) {
    const aes = await crypto.subtle.deriveKey({
      name:'PBKDF2', hash:'SHA-256', iterations:600000, salt:bytes(salt)
    }, key, {name:'AES-GCM',length:256}, false, ['decrypt']);
    try {
      const data = await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes(iv)}, aes, bytes(payload));
      return JSON.parse(new TextDecoder().decode(data));
    } catch (error) {
      if (error.name !== 'OperationError') throw error;
    }
  }
}

function show({name, question, plan, next, rows, page, notebook}) {
  el('gate').hidden = el('brand').hidden = true;
  el('project').hidden = el('report').hidden = el('lock').hidden = false;
  el('name').textContent = name;
  el('name').focus({preventScroll:true});
  el('question').textContent = question;
  el('plan').textContent = plan || '';
  el('next').textContent = next || '';
  document.querySelector('dl').hidden = !plan;
  el('notebook').hidden = !page;
  if (page) {
    el('notebook').innerHTML = page;
    const result = el('notebook').querySelector('.outcome');
    if (result) {
      const older = [...el('notebook').children].filter(node => node !== result && node.tagName !== 'STYLE');
      if (older.length) fold('Earlier studies', older);
    } else compactNotebook(el('notebook'));
    const appendix = el('notebook').querySelector(':scope > .bsp');
    if (!result && appendix) fold('Figures and experiment notes', [appendix]);
    document.body.classList.add('study');
    if (result && notebook) renderNotebook(result, notebook);
  }
  el('report').hidden = !rows.length;
  el('count').textContent = rows.length + ' verified ' + (rows.length === 1 ? 'run' : 'runs');
  if (rows.length) plotMetrics(el('plot'), rows);
}

document.querySelector('form').onsubmit = async event => {
  event.preventDefault();
  if (el('submit').disabled) return;
  el('submit').disabled = true;
  el('error').textContent = '';
  const password = el('key').value;
  try {
    const res = await fetch('data.json', {cache:'no-store'});
    if (!res.ok) throw Error();
    const data = await unlock(password, await res.json());
    if (data) {
      el('account').value = data.name;
      if (window.PasswordCredential && navigator.credentials?.store) {
        try {
          const login = new PasswordCredential({id:data.name, password});
          navigator.credentials.store(login).catch(() => {});
        } catch {
          // Native autofill remains available when browser policy blocks storage.
        }
      }
      show(data);
    }
    else {
      el('error').textContent = 'Incorrect project password.';
      el('key').focus();
    }
  } catch {
    el('error').textContent = 'Report unavailable. Reload and try again.';
  } finally {
    el('key').value = '';
    el('submit').disabled = false;
  }
};

// Keep each figure with its caption, legend and evidence when it moves.
function fold(label, nodes) {
  const details = document.createElement('details');
  details.className = 'fold';
  const summary = document.createElement('summary');
  summary.textContent = label;
  nodes[0].before(details);
  details.append(summary, ...nodes);
  return details;
}

function compactNotebook(container) {
  for (const scroll of container.querySelectorAll(".bsp .scroll")) {
    const table = scroll.querySelector("table");
    if (table?.tHead && table.rows.length > 8 && !scroll.closest("details")) {
      const label = table.tHead.rows[0]?.cells[0]?.textContent.trim() || "Breakdown";
      fold(label + " · " + (table.rows.length - table.tHead.rows.length) + " rows", [scroll]);
    }
  }
  const sections = [...container.querySelectorAll(':scope > .bsp > section')];
  const results = sections.find(s => s.querySelector(':scope > .tiles') && s.querySelector('figure'));
  if (!results) return;
  const overview = sections.find(s => s.querySelector(':scope > h1'));
  if (overview) {
    const method = fold('Study design and protocol', [overview]);
    overview.querySelectorAll(':scope > small, :scope > h1').forEach(node => node.hidden = true);
    results.after(method);
  }
  const headings = [...results.querySelectorAll(':scope > h3')];
  for (const heading of headings.slice(1).reverse()) {
    const nodes = [heading];
    let next = heading.nextSibling;
    while (next && !next.matches?.('h3, details.fold')) {
      nodes.push(next);
      next = next.nextSibling;
    }
    fold(heading.textContent, nodes);
    heading.hidden = true;
  }
  const title = results.querySelector(':scope > h2');
  if (title) title.hidden = true;
  for (const section of sections) {
    if (section === overview || section === results) continue;
    const heading = section.querySelector(':scope > h2');
    if (!heading) continue;
    const label = section.classList.contains('log') ? 'Experiment notes' : heading.textContent;
    fold(label, [section]);
    heading.hidden = true;
    const category = section.querySelector(':scope > small');
    if (category) category.hidden = true;
  }
}
