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

function show({name, question, plan, next, rows, page}) {
  el('gate').hidden = el('brand').hidden = true;
  el('project').hidden = el('report').hidden = el('lock').hidden = false;
  el('name').textContent = name;
  el('name').focus({preventScroll:true});
  el('question').textContent = question;
  el('plan').textContent = plan || '';
  el('next').textContent = next || '';
  document.querySelector('dl').hidden = !plan;
  el('notebook').hidden = !page;
  if (page) el('notebook').innerHTML = page;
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
