'use strict';
function renderNotebook(result, data) {
  const root = result.parentElement;
  const make = (tag, text = '', cls = '') => {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = cls;
    return node;
  };
  const section = (parent, title, body) => {
    const detail = make('details');
    detail.append(make('summary', title), body);
    parent.append(detail);
    return detail;
  };
  const nav = make('nav');
  nav.setAttribute('aria-label', 'Project sections');
  const tabs = ['Overview', 'Studies', 'Ablations', 'Runs'];
  const panels = tabs.map(() => make('section', '', 'sheet'));
  const [overview, studies, ablations, runs] = panels;
  const video = result.querySelector('figure');
  const archive = root.querySelector(':scope > details.fold');
  const date = result.querySelector('.report-date');
  const setup = result.querySelector('.setup');
  const evaluation = setup?.lastElementChild?.lastChild?.textContent;
  const title = result.querySelector('.conclusion');
  const limit = result.querySelector('.limit');
  const buttons = tabs.map((label, i) => {
    const button = make('button', label);
    button.onclick = () => select(i);
    nav.append(button);
    return button;
  });
  function select(i) {
    if (i !== 0) video?.querySelector('video')?.pause();
    panels.forEach((panel, j) => {
      panel.hidden = i !== j;
      if (i === j) buttons[j].setAttribute('aria-current','page');
      else buttons[j].removeAttribute('aria-current');
    });
  }
  function link(text, index, detail) {
    const b = make('button',text,'jump');
    b.onclick = () => {
      select(index);
      if (detail) detail.open = true;
      (detail?.querySelector('summary') || buttons[index]).focus();
    };
    return b;
  }
  const percent = n => Number(n.toFixed(1)) + '%';
  const mean = values => values.reduce((sum,n) => sum+n,0)/values.length;
  const groups = new Map();
  for (const [config,seed,n,total] of data.sweep || []) {
    if (!groups.has(config)) groups.set(config,[]);
    groups.get(config).push([seed,n,total]);
  }
  const scores = data.scores.map(([label,n,total]) => [label,n/total*100]);
  const focus = groups.get('c02');
  const rates = entries => entries.map(([,n,total]) => n/total*100);
  const runLinks = new Map();
  function table(headings, rows) {
    const t = make('table');
    const header = t.createTHead().insertRow();
    headings.forEach(h => header.append(make('th',h)));
    const body = t.createTBody();
    for (const fields of rows) {
      const row = body.insertRow();
      for (const value of fields) row.insertCell().append(value);
    }
    return t;
  }

  if (groups.size) {
    runs.append(make('h2','Completed runs'),make('p','499,968 steps · 100 trials per seed'));
    for (const [name,entries] of groups) {
      const rows = entries.map(([seed,n,total]) => ['Seed '+seed,n+'/'+total,percent(n/total*100)]);
      runLinks.set(name,section(runs,name+' · '+entries.length+' of 3 seeds',table(['Training run','Successes','Rate'],rows)));
    }
    runs.append(make('p','Frozen π0.5 calibration · '+data.scores[0][1]+'/'+data.scores[0][2]));
    if (archive) runs.append(archive);
  }
  if (focus?.length && scores.length) {
    const values = rates(focus);
    scores.splice(1, scores.length-1, ['BOOST · c02',mean(values)]);
    scores[0][0]='Frozen π0.5';
    title.textContent = 'BOOST averaged '+percent(mean(values))+' success on Sort Utensils, compared with '+percent(scores[0][1])+' for frozen π0.5.';
    limit.textContent = 'Across '+values.length+' training seeds, success ranged from '+percent(Math.min(...values))+' to '+percent(Math.max(...values))+'. Evaluation reused the 100 calibration starts.';
    setup.lastElementChild.textContent='Configuration c02 · '+values.length+' completed seeds · 100 shared starting states.';
  }
  const study = data.study.replace(/ · Reported pilot$/i, '');
  if (study === 'LIBERO-90' && scores.length === 2 &&
      data.scores[0][1] === 83 && data.scores[1][1] === 95 &&
      data.scores.every(row => row[2] === 200) && limit.textContent.includes('−1.0 to +12.5') && scores[0][0] === 'Random selection') {
    title.textContent = 'Learned selection achieved 47.5% success versus 41.5% for random selection.';
    limit.textContent = 'The estimated difference was 6 percentage points (95% interval, −1 to +12.5).';
    scores[1][0] = 'Learned selection';
  }
  if (data.inventory && !scores.length) {
    const total = data.inventory.counts.reduce((sum,[,n])=>sum+n,0);
    title.textContent = 'The Raiden dataset contains '+total.toLocaleString('en-US')+' episodes across six tasks.';
  }
  overview.append(title);
  if (scores.length) overview.append(limit);
  if (scores.length) {
    const pair = make('div','','pair');
    const chart = make('div','','chart');
    chart.append(make('h3','Task success'));
    const axis = make('div','','scale');
    for (const tick of ['0','25','50','75','100%']) axis.append(make('span',tick));
    chart.append(axis);
    for (const [label,rate] of scores) {
      const row = groups.size ? link('',3,label==='BOOST · c02' ? runLinks.get('c02') : null) : make('div');
      row.className='measure';
      const bar = make('span','','meter');
      bar.style.setProperty('--rate',rate+'%');
      row.append(make('span',label),bar,make('strong',percent(rate)));
      chart.append(row);
    }
    if (groups.size) chart.append(link('View runs ↗',3));
    else {
      const counts = data.scores.map(([,n,total])=>n+'/'+total);
      [...chart.querySelectorAll('.measure')].forEach((row,i) => row.firstChild.append(make('small',counts[i])));
      if (evaluation) chart.append(make('p',evaluation,'training'));
    }
    if (setup?.firstElementChild) chart.append(make('p',setup.firstElementChild.lastChild.textContent,'training'));
    pair.append(chart);
    if (video) {
      video.querySelector('video').preload='auto';
      const example = make('div');
      example.append(make('h3',focus?'Same start · Replay':'Task example'),video);
      pair.append(example);
      const player = video.querySelector('video');
      const frames = make('div','','frames');
      const still = document.createElement('video');
      still.muted = true;
      still.playsInline = true;
      const positions = [0.05, 0.5, 0.9];
      still.onloadedmetadata = () => { still.currentTime = positions.shift()*still.duration; };
      still.onseeked = () => {
        const time = still.currentTime;
        const jump = make('button');
        const canvas = make('canvas');
        canvas.width = 480;
        canvas.height = Math.round(480*still.videoHeight/still.videoWidth);
        canvas.getContext('2d').drawImage(still,0,0,canvas.width,canvas.height);
        jump.append(canvas,make('span',time.toFixed(1)+' s'));
        jump.setAttribute('aria-label','Play video from '+time.toFixed(1)+' seconds');
        jump.onclick = () => { player.currentTime=time; player.play(); };
        frames.append(jump);
        if (positions.length) still.currentTime = positions.shift()*still.duration;
        else { still.removeAttribute('src'); still.load(); }
      };
      still.src = player.src;
      video.after(frames);
    }
    overview.append(pair);
  } else if (video) overview.append(video);
  else if (data.inventory) {
    const {counts,caption} = data.inventory;
    const total = counts.reduce((sum,[,n])=>sum+n,0);
    const bars = make('div','','inventory');
    const legend = make('div','','legend');
    for (const [name,n] of counts) {
      const part = make('div');
      part.style.width = n/total*100+'%';
      bars.append(part);
      legend.append(make('span',name+' · '+n.toLocaleString('en-US')));
    }
    overview.append(make('h3','Episode outcomes'),bars,legend,make('p',caption,'training'));
  } else if (setup?.firstElementChild) {
    overview.append(make('p',setup.firstElementChild.lastChild.textContent,'training'));
  }
  if (groups.size) {
    studies.append(make('h2','Sort Utensils · Final success'));
    const rows = [...groups].map(([name,entries]) => {
      const values=rates(entries);
      return [link(name,3,runLinks.get(name)),entries.length+'/3',percent(mean(values)),
        values.length>1 ? Math.min(...values)+'–'+percent(Math.max(...values)) : '—'];
    });
    studies.append(table(['Config','Seeds','Mean','Range'],rows),
      make('p','Each seed has equal weight. Ranges show the lowest and highest scores. Single-seed results are preliminary.'));
  }
  for (const test of data.comparisons || []) {
    ablations.append(make('h2',test.label),
      table(['Condition','Successes','Rate'],test.rows.map(([name,n,total])=>
        [name,n+'/'+total,percent(n/total*100)])),make('p',test.caption,'training'));
  }
  buttons.forEach((button,i) => { if (!panels[i].childElementCount) button.remove(); });
  nav.hidden = nav.childElementCount < 2;
  root.replaceChildren(nav,...panels);
  el('name').after(make('span',study,'context'));
  if (date) el('project').append(make('small',date.textContent.replace('Report updated ','Updated '),'timestamp'));
  document.body.classList.add('journal');
  select(0);
}
