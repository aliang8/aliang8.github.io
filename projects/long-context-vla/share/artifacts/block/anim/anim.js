(function(){const root=document.getElementById('blkanim');if(!root)return;const $=id=>document.getElementById(id);const N=BLK.length,NS='http://www.w3.org/2000/svg';
 const STAGE={0:['#dedbd2','nothing moved'],1:['#949494','contact'],2:['#b3261e','grasp'],3:['#b26a00','carry'],4:['#0b7a4b','done']};
 const el=(tag,attrs,parent)=>{const e=document.createElementNS(NS,tag);for(const k in attrs)e.setAttribute(k,attrs[k]);parent.appendChild(e);return e;};
 const codes=$('codes');for(let i=0;i<32;i++)el('rect',{x:490+(i%16)*7.6,y:176+(i>=16?9:0),width:6,height:7,rx:1,fill:'#e4dfd3'},codes);
 const rows=$('rows');for(let j=0;j<60;j++){const x=632+j*2.6;el('path',{d:'M'+x+' '+(j%2?212:208)+' L'+x+' '+(j%2?218:222),'stroke-width':1,stroke:'#e4dfd3'},rows);}
 const dots=$('dots');for(let k=0;k<N;k++){const g=el('g',{},dots);const c=el('circle',{cx:20+k*(780/(N-1)),cy:404,r:6,fill:'#dedbd2',stroke:'#2c2c28'},g);c.style.cursor='pointer';c.addEventListener('click',()=>{T=k;playing=false;render();});const t=el('text',{x:20+k*(780/(N-1)),y:424,'font-size':10,'text-anchor':'middle',fill:'#52514e'},g);t.textContent=k;}
 const ctx=$('ctx');for(let k=0;k<N;k++)el('rect',{x:244+(k%9)*25,y:112+Math.floor(k/9)*16,width:22,height:12,rx:2,fill:'#faf8f2',stroke:'#2c2c28'},ctx);
 // phases within one block of animation time: form 0-.22, slide .22-.36, think .36-.52, text .52-.72, codes .72-.84, chunk .84-.93, robot .93-1
 let T=0,playing=false,speed=1,last=null;const reduced=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
 const ph=(t,a,b)=>Math.max(0,Math.min(1,(t-a)/(b-a)));
 function render(){const k=Math.min(N-1,Math.floor(T)),f=T-Math.floor(T),b=BLK[k];
  $('c-scene').setAttribute('href',b.img.scene);$('c-left').setAttribute('href',b.img.left);$('c-right').setAttribute('href',b.img.right);
  $('c-lab').textContent='block '+k+' · tick '+b.tick+' · '+(b.tick/30).toFixed(1)+' s';
  const form=ph(f,0,.22);root.querySelectorAll('.fm').forEach((r,i)=>r.setAttribute('opacity',form>(i+1)/4-.01?1:0.15));
  const slide=ph(f,.22,.36);$('card').setAttribute('transform','translate(10 40)');
  const gx=10+slide*(244+(k%9)*25-10),gy=40+slide*(112+Math.floor(k/9)*16-40),gw=192-slide*170,gh=152-slide*140;const gh_=$('ghost');gh_.setAttribute('x',gx);gh_.setAttribute('y',gy);gh_.setAttribute('width',gw);gh_.setAttribute('height',gh);gh_.setAttribute('opacity',f>=.22&&f<.36?0.9:0);
  $('arrow1').setAttribute('opacity',f>=.22&&f<.36?1:.25);
  ctx.childNodes.forEach((r,i)=>r.setAttribute('fill',i<k||(i===k&&f>=.36)?'#2c2c28':'#faf8f2'));
  $('ctx-lab').textContent='context so far: '+(k+(f>=.36?1:0))+' of 120 blocks';
  const th=ph(f,.36,.52);$('think').setAttribute('width',208*th);
  $('think-lab').textContent=f>=.36&&f<.52?'thinking '+b.t_policy+' s + Astra '+b.t_astra+' s · twin clock paused':'1.4 s of thinking per block · twin clock paused';
  $('arrow2').setAttribute('opacity',f>=.52?1:.25);
  const tx=ph(f,.52,.63),mx=ph(f,.63,.72);const wrap=(t,n)=>{const w=t.split(' ');let a='',c='';for(const x of w){if(!c&&(a+' '+x).trim().length<=n)a=(a+' '+x).trim();else c=(c+' '+x).trim();}return [a,c.length>n?c.slice(0,n-1)+'…':c];};const g=b.goal||'',m=b.motor||'';
  const gl=wrap(f>=.52?g.slice(0,Math.ceil(g.length*tx)):'',40);$('o-sub').textContent=gl[0];$('o-sub2').textContent=gl[1];let said=(f>=.63&&b.model&&b.model!==b.goal)?'model said: '+b.model:'';if(f>=.72&&b.model_motor&&b.model_motor!==b.motor){said+=(said?' · motor: ':'model said, motor: ')+b.model_motor;}$('o-model').textContent=said.length>66?said.slice(0,65)+'…':said;
  const mm=f>=.63?m.slice(0,Math.ceil(m.length*mx)):'';const cut=mm.indexOf(';');const ml=cut>0?[mm.slice(0,cut+1),mm.slice(cut+1).trim()]:wrap(mm,50);$('o-motor').textContent=ml[0].length>50?ml[0].slice(0,49)+'…':ml[0];$('o-motor2').textContent=ml[1].length>50?ml[1].slice(0,49)+'…':ml[1];
  const cd=ph(f,.72,.84);codes.childNodes.forEach((r,i)=>r.setAttribute('fill',f>=.72&&i<cd*32?'#2c2c28':'#e4dfd3'));
  const ck=ph(f,.84,.93);rows.childNodes.forEach((l,j)=>l.setAttribute('stroke',f>=.84&&j<ck*60?(j%2?'#b0aa9e':'#2c2c28'):'#e4dfd3'));
  $('o-after').setAttribute('href',f>=.93?b.after:b.img.scene);$('o-after').setAttribute('opacity',f>=.93?1:.35);
  const st=STAGE[b.stage]||STAGE[0];$('stage-chip').setAttribute('fill',st[0]);$('stage-lab').textContent=st[1];$('stage-lab').setAttribute('fill',b.stage>=2?'#fff':'#2c2c28');
  $('o-time').textContent='policy '+b.t_policy.toFixed(2)+' s · Astra '+b.t_astra.toFixed(2)+' s · chunk span '+b.span.toFixed(2)+' rad'+(b.tick+30>=558?' · task done at tick 558':'');
  dots.childNodes.forEach((g,i)=>g.firstChild.setAttribute('fill',i<k?'#2c2c28':i===k?'#b26a00':'#dedbd2'));
  const caps=['the card forms: four frames per camera and the state at the anchor','the block slides into the model and joins the context','the model thinks (the twin pauses its clock)','it writes the sub-task sentence'+(b.model&&b.model!==b.goal?' (Astra’s is forced; the model’s own is shown beneath)':''),'then the motor sentence','then the 32 action codes, 16 per arm (their values are not logged; the squares are schematic)','codec v3 decodes them to 60 rows at 60 Hz','the robot plays every second row at 30 Hz: this is the next second'];
  const ci=f<.22?0:f<.36?1:f<.52?2:f<.63?3:f<.72?4:f<.84?5:f<.93?6:7;$('anim-cap').textContent='block '+k+' ('+(b.tick/30).toFixed(0)+' s): '+caps[ci];$('anim-pos').textContent='block '+k+' of '+(N-1);
  root.querySelector('[data-act=play]').textContent=playing?'Pause':'Play';}
 function tick(ts){if(!playing)return;if(last!==null){T+=(ts-last)/1000*speed;if(T>=N){T=N-1e-6;playing=false;}}last=ts;render();if(playing)requestAnimationFrame(tick);}
 root.querySelectorAll('[data-act]').forEach(b=>b.addEventListener('click',()=>{const a=b.dataset.act;if(a==='play'){playing=!playing;last=null;if(playing)requestAnimationFrame(tick);render();}else if(a==='step'){playing=false;T=Math.min(N-1e-6,Math.floor(T)+1);render();}else{T=0;playing=!reduced;last=null;if(playing)requestAnimationFrame(tick);render();}}));
 root.querySelectorAll('[data-speed]').forEach(b=>b.addEventListener('click',()=>{speed=parseFloat(b.dataset.speed);root.querySelectorAll('[data-speed]').forEach(x=>x.classList.toggle('on',x===b));}));
 if(reduced)T=N-1e-6;render();
})();
