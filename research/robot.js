// A small illustrative arm, in world coordinates with Z up. No external assets.
window.drawRobot = function drawRobot(canvas) {
  const ctx = canvas.getContext("2d");
  const layer = document.createElement("canvas");
  const paint = layer.getContext("2d");
  const {sin, cos, PI} = Math;
  const add = (a,b,k=1) => a.map((v,i) => v + b[i]*k);
  const scale = (a,k) => a.map(v => v*k);
  const unit = a => scale(a,1/Math.hypot(...a));
  const dot = (a,b) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  const cross = ([a,b,c],[x,y,z]) => [b*z-c*y,c*x-a*z,a*y-b*x];
  const z = [0,0,1], y = [0,1,0];
  const white = [245,249,255], dark = [41,53,70], blue = [40,113,228];
  const steel = [145,164,184], black = [21,30,42];
  const lamp = unit([-.45,-.55,1]);
  const points = [], faces = [];
  function vertex(p,n,color) {
    const light = .54 + .5*Math.max(0,dot(n,lamp)) + .08*n[2];
    return points.push([p,n,scale(color,light)])-1;
  }
  function quad(a,b,c,d) {
    faces.push([a,b,c],[a,c,d]);
  }
  function box(center,dimensions,color) {
    for (let i=0;i<3;i++) for (const sign of [-1,1]) {
      const normal = [0,0,0];
      normal[i] = sign;
      quad(...[[-1,-1],[1,-1],[1,1],[-1,1]].map(([a,b]) => {
        const corner = [...normal];
        corner[(i+1)%3]=a;
        corner[(i+2)%3]=b;
        return vertex(add(center,corner.map((v,j)=>v*dimensions[j]/2)),normal,color);
      }));
    }
  }
  // Revolve a tapered profile with bevels and flat end caps.
  function part(start,axis,lo,hi,r,color,end=r) {
    const u = unit(cross(axis,Math.abs(axis[2])>.94 ? y : z));
    const v = cross(axis,u);
    const bevel = Math.min(.035,r*.18,(hi-lo)*.24);
    const profile = [[lo,0],[lo,r-bevel],[lo+bevel,r],[hi-bevel,end],[hi,end-bevel],[hi,0]];
    for (let i=1;i<profile.length;i++) {
      const [a,ra] = profile[i-1], [b,rb] = profile[i];
      let prev;
      for (let j=0;j<=32;j++) {
        const angle = j*PI/16;
        const radial = add(scale(u,cos(angle)),v,sin(angle));
        const normal = unit(add(scale(radial,b-a),axis,ra-rb));
        const ring = [[a,ra],[b,rb]].map(([d,radius]) =>
          vertex(add(add(start,axis,d),radial,radius),normal,color));
        if (prev) quad(prev[0],prev[1],ring[1],ring[0]);
        prev = ring;
      }
    }
  }
  function joint(p,r) {
    const shell = (a,b,k,c) => part(p,y,a*r,b*r,k*r,c);
    shell(-1,1,1,dark);
    shell(-.72,.72,1.06,white);
    for (const s of [-1,1]) {
      shell(s-.04,s+.04,.81,steel);
      shell(s*1.05-.04,s*1.05+.04,.72,black);
      shell(s*1.1-.025,s*1.1+.025,.54,blue);
      shell(s*1.13-.03,s*1.13+.03,.39,dark);
    }
  }
  function link(a,b,r) {
    const d = add(b,a,-1), l = Math.hypot(...d), axis = unit(d);
    part(a,axis,0,l,r*.91,dark,r*.72);
    part(a,axis,r*.82,l-r*.8,r,white,r*.8);
    part(a,axis,r*.95,r*1.12,r*1.01,blue);
  }
  const base = [-1.16,0,0], shoulder = [-1.16,0,.81];
  const elbow = [-1.51,0,2.7], wrist = [.82,0,1.86], tool = [1.44,0,1.86];
  part(base,z,0,.12,.55,black);
  part(base,z,.1,.35,.51,white,.39);
  part(base,z,.35,.48,.39,dark);
  part(base,z,.39,.43,.4,blue);
  part(base,z,.48,.81,.37,white,.29);
  joint(shoulder,.36);
  link(shoulder,elbow,.279);
  joint(elbow,.307);
  link(elbow,wrist,.241);
  joint(wrist,.241);
  link(wrist,tool,.193);
  joint(tool,.202);
  part(tool,z,-.4,0,.155,dark);
  part(tool,z,-.33,-.24,.177,blue);
  part(tool,z,-.5,-.38,.195,steel);
  box([1.44,0,1.29],[.72,.31,.19],dark);
  for (const s of [-1,1]) {
    box([1.44+s*.306,0,.985],[.095,.21,.46],steel);
    box([1.44+s*.245,0,.816],[.075,.2,.155],black);
  }
  box([1.44,0,.254],[.508,.508,.508],blue);

  // Depth-test opaque triangles with interpolated vertex lighting.
  let frame,depth,angle,elevation,queued;
  function render() {
    queued = 0;
    const ratio = 2;
    const w = Math.round(canvas.clientWidth*ratio), h = Math.round(canvas.clientHeight*ratio);
    if (!w || !h) return;
    if (!frame || frame.width!==w || frame.height!==h) {
      canvas.width = layer.width = w;
      canvas.height = layer.height = h;
      frame = paint.createImageData(w,h);
      depth = new Float32Array(w*h);
    }
    depth.fill(-Infinity);
    const pixels = frame.data;
    pixels.fill(0);
    const right = [cos(angle),sin(angle),0];
    const view = [sin(angle)*cos(elevation),-cos(angle)*cos(elevation),sin(elevation)];
    const up = cross(view,right);
    // Fit the full orbit, including the elbow at high elevations.
    const extent = 1.38*up[2]+1.51*Math.abs(up[0])+.34;
    const size = Math.min(w/4.42,h/(2.19*extent));
    const project = p => [w/2+size*dot(p,right),h/2-size*(dot(p,up)-1.4*up[2]),dot(p,view)];
    ctx.fillStyle = "#f1f5f8";
    ctx.fillRect(0,0,w,h);
    ctx.save();
    const origin = project([0,0,0]);
    ctx.setTransform(size*right[0],-size*up[0],size*right[1],-size*up[1],origin[0],origin[1]);
    const grid = ctx.createRadialGradient(0,0,.4,0,0,4.7);
    grid.addColorStop(0,"#a4b7c990");
    grid.addColorStop(1,"#a4b7c900");
    ctx.strokeStyle = grid;
    ctx.lineWidth = .012;
    ctx.beginPath();
    for (let i=-5;i<=5;i+=.5) {
      ctx.moveTo(i,-5); ctx.lineTo(i,5);
      ctx.moveTo(-5,i); ctx.lineTo(5,i);
    }
    ctx.stroke();
    function shadow(x,y,width,height,opacity) {
      ctx.save();
      ctx.translate(x,y);
      ctx.scale(width,height);
      const shade = ctx.createRadialGradient(0,0,.2,0,0,1);
      shade.addColorStop(0,"rgba(26,51,83,"+opacity+")");
      shade.addColorStop(1,"rgba(26,51,83,0)");
      ctx.fillStyle = shade;
      ctx.fillRect(-1,-1,2,2);
      ctx.restore();
    }
    shadow(.1,.47,2.65,1,.13);
    shadow(-1.11,.04,.85,.8,.39);
    shadow(1.5,.06,.58,.48,.36);
    ctx.restore();
    const half = unit(add(view,lamp));
    const screen = points.map(([p,n,color]) => {
      const gloss = 43*Math.pow(Math.max(0,dot(n,half)),26);
      return [...project(p),...color.map(c=>c+gloss)];
    });
    for (const face of faces) {
      const a=screen[face[0]], b=screen[face[1]], c=screen[face[2]];
      const x1=b[0]-a[0], x2=c[0]-a[0], y1=b[1]-a[1], y2=c[1]-a[1];
      const det=x1*y2-x2*y1;
      if (Math.abs(det)<1e-6) continue;
      const left=Math.max(0,Math.ceil(Math.min(a[0],b[0],c[0])));
      const top=Math.max(0,Math.ceil(Math.min(a[1],b[1],c[1])));
      const endX=Math.min(w-1,Math.max(a[0],b[0],c[0]));
      const endY=Math.min(h-1,Math.max(a[1],b[1],c[1]));
      for (let j=top;j<=endY;j++) for (let i=left;i<=endX;i++) {
        const x=i-a[0], y=j-a[1];
        const u=(x*y2-y*x2)/det, v=(y*x1-x*y1)/det, t=1-u-v;
        if (Math.min(u,v,t)<-1e-7) continue;
        const k=j*w+i, d=t*a[2]+u*b[2]+v*c[2];
        if (d<depth[k]) continue;
        depth[k]=d;
        for (let m=0;m<3;m++) pixels[k*4+m]=t*a[m+3]+u*b[m+3]+v*c[m+3];
        pixels[k*4+3]=255;
      }
    }
    paint.putImageData(frame,0,0);
    ctx.drawImage(layer,0,0);
  }
  function orbit(a,e) {
    angle=a;
    elevation=Math.max(.14,Math.min(.72,e));
    if (!queued) queued=requestAnimationFrame(render);
  }
  const reset = () => orbit(.42,.32);
  canvas.tabIndex=0;
  canvas.style.touchAction="none";
  canvas.style.cursor="grab";
  canvas.onpointerdown = e => {
    canvas.setPointerCapture(e.pointerId);
    canvas.style.cursor="grabbing";
    const {clientX,clientY}=e, a=angle, b=elevation;
    canvas.onpointermove = event => {
      if (event.pointerId===e.pointerId) orbit(a+(clientX-event.clientX)*.011,b+(event.clientY-clientY)*.006);
    };
  };
  canvas.onlostpointercapture = () => {
    canvas.onpointermove=null;
    canvas.style.cursor="grab";
  };
  canvas.onkeydown = e => {
    if (e.key==="Home") reset();
    else if (e.key==="ArrowLeft") orbit(angle-.15,elevation);
    else if (e.key==="ArrowRight") orbit(angle+.15,elevation);
    else if (e.key==="ArrowUp") orbit(angle,elevation+.08);
    else if (e.key==="ArrowDown") orbit(angle,elevation-.08);
    else return;
    e.preventDefault();
  };
  new ResizeObserver(()=>orbit(angle,elevation)).observe(canvas);
  reset();
  return reset;
};
