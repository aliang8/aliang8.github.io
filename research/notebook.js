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
  const notes = result.querySelector('.updates');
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
  runs.append(make('h2',data.study));
  if (groups.size) {
    runs.append(make('p','Full policy at 499,968 steps · 100 trials per seed. Only completed evaluations appear here.'));
    for (const [name,entries] of groups) {
      const rows = entries.map(([seed,n,total]) => ['Seed '+seed,n+'/'+total,percent(n/total*100)]);
      runLinks.set(name,section(runs,name+' · '+entries.length+' of 3 seeds',table(['Training run','Successes','Rate'],rows)));
    }
    runs.append(make('p','Frozen π0.5 calibration · '+data.scores[0][1]+'/'+data.scores[0][2]));
  } else if (scores.length) {
    runs.append(table(['Method','Successes','Rate'],data.scores.map(([label,n,total])=>[label,n+'/'+total,percent(n/total*100)])));
    runs.append(make('p','Reported totals. Individual episode records are unavailable.'));
  } else runs.append(make('p','No matched evaluation counts have been confirmed.'));
  if (archive) runs.append(archive);
  if (focus?.length && scores.length) {
    const values = rates(focus);
    scores.splice(1, scores.length-1, ['BOOST · c02',mean(values)]);
    scores[0][0]='Frozen π0.5';
    title.textContent = 'BOOST c02 averaged '+percent(mean(values))+' success across '+values.length+' training seeds';
    limit.textContent = 'Seed range '+Math.min(...values)+'–'+percent(Math.max(...values))+'. The same 100 starts were used for calibration and evaluation.';
    setup.lastElementChild.textContent='Configuration c02 · '+values.length+' completed seeds · 100 shared starting states.';
  }
  overview.append(title,limit);
  if (scores.length) {
    const pair = make('div','','pair');
    const chart = make('div','','chart');
    chart.append(make('h3','Task success'));
    const axis = make('div','','scale');
    for (const tick of ['0','25','50','75','100%']) axis.append(make('span',tick));
    chart.append(axis);
    for (const [label,rate] of scores) {
      const row = link('',3,label==='BOOST · c02' ? runLinks.get('c02') : null);
      row.className='measure';
      const bar = make('span','','meter');
      bar.style.setProperty('--rate',rate+'%');
      row.append(make('span',label),bar,make('strong',percent(rate)));
      chart.append(row);
    }
    chart.append(link('View runs ↗',3));
    if (setup?.firstElementChild) chart.append(make('p',setup.firstElementChild.lastChild.textContent,'training'));
    pair.append(chart);
    if (video) {
      video.querySelector('video').preload='auto';
      const example = make('div');
      example.append(make('h3',focus?'Same start · Replay':'Task example'),video);
      pair.append(example);
    }
    overview.append(pair);
  } else if (video) overview.append(video);
  else if (setup) overview.append(setup);
  if (scores.length) section(overview,'Evaluation protocol',setup.lastElementChild);
  studies.append(make('h2',data.goal));
  if (groups.size) {
    studies.append(make('h3','Sort Utensils · Final success'));
    const rows = [...groups].map(([name,entries]) => {
      const values=rates(entries);
      return [link(name,3,runLinks.get(name)),entries.length+'/3',percent(mean(values)),
        values.length>1 ? Math.min(...values)+'–'+percent(Math.max(...values)) : '—'];
    });
    studies.append(table(['Config','Seeds','Mean','Range'],rows),
      make('p','Each seed has equal weight. Ranges show the lowest and highest scores. Single-seed results are preliminary.'));
  }
  const design = make('div');
  design.append(make('p',data.design),make('h3','Next decision'),make('p',data.next));
  section(studies,'Study design',design);
  ablations.append(make('h2','What changes the result?'));
  for (const x of data.experiments) {
    const body = make('div');
    for (const [label,key] of [['Result','result'],['Protocol','protocol'],['Source','evidence']])
      body.append(make('h3',label),make('p',x[key]));
    const target = x.kind==='ablation' ? ablations : studies;
    const item = section(target,x.hypothesis,body);
    item.firstChild.prepend(make('small',x.environment+' · '+x.status));
  }
  if (!ablations.querySelector('details')) ablations.append(make('p','No isolated comparisons reported yet.'));
  if (notes) {
    const context = make('div');
    context.append(...notes.querySelectorAll(':scope > p:nth-of-type(3),:scope > p:nth-of-type(5)'));
    section(studies,'Research notes',context);
  }
  root.replaceChildren(nav,...panels);
  el('name').after(make('span',data.study,'context'));
  if (date) root.append(make('footer',date.textContent));
  document.body.classList.add('journal');
  select(0);
}
