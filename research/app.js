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

function show({name, question, rows}) {
  el('gate').hidden = el('brand').hidden = true;
  el('project').hidden = el('report').hidden = el('lock').hidden = false;
  el('name').textContent = name;
  el('name').focus({preventScroll:true});
  el('question').textContent = question;
  el('count').textContent = rows.length + ' verified ' + (rows.length === 1 ? 'run' : 'runs');
  function render(sample) {
    el('heading').textContent = sample ? 'Sample data' : 'Results';
    el('heading').classList.toggle('sample', sample);
    el('preview').textContent = sample ? 'Back to results' : 'Preview sample charts';
    el('preview').onclick = () => render(!sample);
    const examples = [52,60,58,69,73,78].map((success_pct,i) =>
      ({success_pct, latency_ms:[42,39,40,35,34,31][i]}));
    if (sample || rows.length) plotMetrics(el('plot'), sample ? examples : rows);
    else el('plot').textContent = 'Awaiting the first verified result.';
  }
  render(false);
}

document.querySelector('form').onsubmit = async event => {
  event.preventDefault();
  if (el('submit').disabled) return;
  el('submit').disabled = true;
  el('error').textContent = '';
  const password = el('key').value;
  el('key').value = '';
  try {
    const res = await fetch('data.json', {cache:'no-store'});
    if (!res.ok) throw Error();
    const data = await unlock(password, await res.json());
    if (data) show(data);
    else {
      el('error').textContent = 'Incorrect project password.';
      el('key').focus();
    }
  } catch {
    el('error').textContent = 'Report unavailable. Reload and try again.';
  } finally {
    el('submit').disabled = false;
  }
};
