/* PathRig 1.0 | Browser global PathRig, CommonJS require('./engine.js')
 * The public boundary takes inert, schema-versioned model data. It takes
 * neither callbacks nor a per-character painter. No dependency on a DOM.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PathRig = factory();
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';
  const own = (obj,key) => Object.prototype.hasOwnProperty.call(obj,key);
  const finite = Number.isFinite;
  const clamp = (x,lo=0,hi=1) => Math.max(lo,Math.min(hi,x));
  const smooth = u => u*u*(3-2*u);
  const check = (yes,at) => { if (!yes) throw new TypeError('PathRig: '+at); };
  const dict = obj => obj!==null && typeof obj==='object' && !Array.isArray(obj);
  const numbers = (arr,n) => Array.isArray(arr) && arr.length===n && arr.every(finite);
  const validID = id => typeof id==='string' && /^[A-Za-z0-9_:@./-]{1,180}$/.test(id)
    && !['__proto__','constructor','prototype'].includes(id);
  const identity = [1,0,0,1,0,0];
  const width = {M:2,L:2,C:6,Q:4,Z:0};
  const checkColor = s => typeof s==='string' && /^#(?:[a-f0-9]{3,4}|[a-f0-9]{6}|[a-f0-9]{8})$/i.test(s);
  const rgba = s => {
    check(checkColor(s),'expected a hex color');
    s=s.slice(1); if(s.length<=4)s=[...s].map(k=>k+k).join('');
    if(s.length===6)s+='ff';
    return s.match(/../g).map(x=>parseInt(x,16));
  };
  const hex = (v,i=0) => {
    let s='#';
    for(let n=0;n<4;n++)s+=Math.round(clamp(v[i+n],0,255)).toString(16).padStart(2,'0');
    return s;
  };
  function bracket(keys,x) {
    if(x<=keys[0][0])return [keys[0][1],null,0];
    const last=keys.length-1;
    if(x>=keys[last][0])return [keys[last][1],null,0];
    let lo=0,hi=last;
    while(hi-lo>1){const mid=(hi+lo)>>1;if(keys[mid][0]<=x)lo=mid;else hi=mid;}
    const a=keys[lo],b=keys[hi];
    return [a[1],b[1],(x-a[0])/(b[0]-a[0])];
  }
  function ordered(keys,label) {
    check(Array.isArray(keys)&&keys.length>=1 && keys.every((p,i)=>
      Array.isArray(p)&&p.length===2&&finite(p[0])&&(!i||keys[i-1][0]<p[0])),label+' (increasing keys)');
  }
  function commands(op) {
    check(typeof op==='string'&&op[0]==='M'&&/^[MLQCZ]+$/.test(op),'path verbs M L Q C Z');
    return [...op].reduce((n,k)=>n+width[k],0);
  }
  function slot(value) {
    return {rest:Float64Array.from(value),value:Float64Array.from(value),used:false,dirty:true,revision:0};
  }
  // Every shape, gradient and clipping path has one stable public ID.
  function compileArt(art) {
    check(dict(art)&&finite(art.width)&&finite(art.height)&&art.width>0&&art.height>0,'art size');
    check(Array.isArray(art.paths)&&art.paths.length>0,'art.paths');
    const byId=new Map(),list=[];
    for(const item of art.paths) {
      const {id,op,xy,paint,mask=false,clips=[],alpha=1,matrix=identity,width:line=0}=item;
      check(validID(id)&&!byId.has(id),'duplicate or invalid path '+id);
      check(numbers(xy,commands(op)),id+' coordinates'); check(numbers(matrix,6),id+' matrix');
      check(finite(alpha)&&alpha>=0&&alpha<=1&&finite(line)&&line>=0,id+' alpha / stroke');
      check(Array.isArray(clips)&&clips.every(key=>byId.get(key)?.mask===true),id+' unknown mask, masks must precede use');
      const s={id,op,mask,line,group:item.group,clips:clips.map(key=>byId.get(key)),xy:slot(xy),matrix:slot(matrix),
        alpha:slot([alpha]),cachedPath:null,paint,flat:typeof paint==='string'};
      if(s.flat){s.tint=slot(rgba(paint));}
      else {
        check(dict(paint)&&['linear','radial'].includes(paint.type),id+' paint');
        check(numbers(paint.coords,paint.type==='linear'?4:6),id+' gradient dimensions');
        if(paint.type==='radial')check(paint.coords[2]>=0&&paint.coords[5]>=0,id+' negative gradient radius');
        check(Array.isArray(paint.stops)&&paint.stops.length>1&&paint.stops.every((v,i)=>
          Array.isArray(v)&&v.length===2&&finite(v[0])&&v[0]>=0&&v[0]<=1&&(!i||v[0]>=paint.stops[i-1][0])&&checkColor(v[1])),id+' gradient stops');
        s.gradient=slot(paint.coords);s.tint=slot(paint.stops.flatMap(p=>rgba(p[1])));
      }
      byId.set(id,s);list.push(s);
    }
    return {byId,list};
  }
  const kinds=new Set(['xy','matrix','gradient','alpha','tint']);
  const operators=new Set(['sum','product','hypot','curve','rate','relax','lag','spring']);
  function build(bundle,mode) {
    check(dict(bundle)&&bundle.version===1,'expected version 1');
    const {art,rig,clips={}}=bundle;
    // Motion-only instances share the validated model with a separate renderer.
    // They hold the signal graph and spring history, without a second copy of
    // geometry, path caches, delta bindings or per-vertex bend weights.
    const motionOnly=mode==='motion';
    const {byId,list}=motionOnly?{}:compileArt(art);
    check(dict(rig)&&dict(rig.parameters)&&dict(clips),'rig.parameters / clips');
    const manual=Object.create(null),base=Object.create(null),params=Object.create(null);
    const {parameters}=rig;
    const names=[],indexOf=new Map(),baseKeys=[];
    for(const [key,p] of Object.entries(parameters)) {
      check(validID(key)&&dict(p)&&[p.min,p.max,p.default].every(finite)&&p.min<p.max&&p.min<=p.default&&p.default<=p.max,key+' range');
      params[key]=manual[key]=base[key]=p.default;
      indexOf.set(key,names.length);names.push(key);baseKeys.push(key);
    }
    const baseCount=baseKeys.length;
    const normalizers=(rig.normalize??[]).map(ids=>{
      check(Array.isArray(ids)&&ids.every(id=>own(base,id)&&parameters[id].min>=0&&parameters[id].default===0),'normalize');
      return ids;
    });
    const normIdx=normalizers.map(ids=>Int32Array.from(ids,id=>indexOf.get(id)));
    // Ordered, acyclic signal graph. Outputs can only use previously declared inputs.
    const signals=(rig.signals??[]).map(s=>{
      check(validID(s.id)&&!own(params,s.id),s.id+' duplicate signal');
      check(Array.isArray(s.inputs)&&s.inputs.length>0&&s.inputs.every(k=>own(params,k)),s.id+' input');
      check(operators.has(s.op),s.id+' operator');
      const weights=s.weights??s.inputs.map(()=>1),offset=s.offset??0,min=s.min??-Infinity,max=s.max??Infinity;
      check(numbers(weights,s.inputs.length)&&finite(offset)&&min<max&&(s.min==null||finite(min))&&(s.max==null||finite(max)),s.id+' weights / limits');
      const spring=s.op==='lag'||s.op==='spring';
      if(spring)check(s.frequency>0&&s.frequency<=100&&s.damping>=0&&s.damping<=2&&finite(s.damping)&&finite(s.frequency),s.id+' spring');
      if(s.op==='curve'){
        ordered(s.keys,s.id);
        check(s.keys.every(([,y])=>finite(y)),s.id+' curve values');
      }
      if(s.op==='relax')
        check([s.attackMs,s.releaseMs].every(t=>finite(t)&&t>0&&t<=60000),s.id+' relaxation times');
      const stateful=spring||s.op==='rate'||s.op==='relax';
      const idx=names.length;
      indexOf.set(s.id,idx);names.push(s.id);
      params[s.id]=0;
      const inIdx=Int32Array.from(s.inputs,k=>indexOf.get(k));
      const wArr=Float64Array.from(weights);
      const opCode=s.op==='product'?1:s.op==='hypot'?2:0;
      return {...s,idx,inIdx,wArr,opCode,spring,stateful,weights,offset,min,max,x:0,v:0,out:0};
    });
    const manualArr=new Float64Array(baseCount);
    const valArr=new Float64Array(names.length);
    for(let i=0;i<baseCount;i++)manualArr[i]=valArr[i]=base[baseKeys[i]];
    let paramsSynced=true;
    function syncParams(){
      if(paramsSynced)return;
      for(let i=0;i<names.length;i++)params[names[i]]=valArr[i];
      paramsSynced=true;
    }
    // Independent springs can integrate against a fixed pose in isolation.
    // Rates, envelopes and linked springs depend on the order of substeps.
    const dynamicSignals=new Set();
    let coupled=false;
    for(const s of signals){
      const depends=s.inputs.some(k=>dynamicSignals.has(k));
      if(depends||s.stateful)dynamicSignals.add(s.id);
      if((depends&&s.stateful)||s.op==='rate'||s.op==='relax')coupled=true;
    }
    function changes(items) {
      check(Array.isArray(items),'binding key requires a list of deltas');
      return items.map(row=>{
        check(Array.isArray(row)&&row.length>=3&&row.length<=5,'delta array');
        const [id,key,deltas,first=0,unit=1]=row;
        const node=byId.get(id),dest=node?.[key];
        check(node&&kinds.has(key)&&dest,id+'.'+key+' missing target');
        check(Number.isSafeInteger(first)&&first>=0&&finite(unit)&&unit>0&&
          (Array.isArray(deltas)&&deltas.every(finite)||deltas instanceof Int8Array||
           deltas instanceof Int16Array||deltas instanceof Int32Array)&&deltas.length>0&&
          first+deltas.length<=dest.rest.length,id+' invalid channel offsets');
        // PRB rows are immutable model data shared by all actors.
        if(!Array.isArray(deltas)){
          // All 16-bit integers multiplied by these powers of two are exactly
          // representable in Float32. Other units still use the original rounding.
          const exact=deltas.BYTES_PER_ELEMENT<=2&&(unit===1/64||unit===1/16384);
          return {dest,first,delta:deltas,unit,exact};
        }
        const delta=new Float32Array(deltas.length);
        for(let i=0;i<delta.length;i++)delta[i]=deltas[i]*unit;
        return {dest,first,delta,unit:0,exact:false};
      });
    }
    const bindings=(motionOnly?[]:rig.bindings??[]).map(b=>{
      const {input,gain=1,keys}=b;
      check(own(params,input)&& (finite(gain)||own(params,gain)),'unknown binding input/gain '+input);
      ordered(keys,input);
      const rows=keys.map(([x,d])=>[x,changes(d)]);
      return {input,gain,keys:rows};
    });
    const bends=(motionOnly?[]:rig.bends??[]).map(b=>{
      check(numbers(b.origin,2)&&numbers(b.tip,2)&&numbers(b.scale,2)&&finite(b.cross??0)&&own(params,b.x)&&own(params,b.y),'bend');
      check(Array.isArray(b.targets)&&b.targets.every(id=>byId.has(id)),'bend targets');
      const [ox,oy]=b.origin,u=b.tip[0]-ox,v=b.tip[1]-oy,s=u*u+v*v;
      check(s>0,'bend axis');
      const targets=b.targets.map(id=>{
        const {xy,matrix}=byId.get(id);
        const [a,b,c,d,e,f]=matrix.rest,det=a*d-b*c;
        check(Math.abs(det)>1e-10,id+' bend transform');
        const weights=new Float32Array(xy.rest.length/2);
        for(let j=0;j<weights.length;j++){
          const x=xy.rest[j*2],y=xy.rest[j*2+1];
          weights[j]=smooth(clamp(((a*x+c*y+e-ox)*u+(b*x+d*y+f-oy)*v)/s));
        }
        return {xy,weights,ia:d/det,ib:-b/det,ic:-c/det,id:a/det};
      });
      return {...b,targets};
    });
    const pivots=(motionOnly?[]:rig.rotations??[]).map(b=>{
      check(own(params,b.input)&&numbers(b.pivot,2)&&finite(b.degrees)&&Array.isArray(b.targets)&&b.targets.every(id=>byId.has(id)),'rotation');
      return {...b,targets:b.targets.map(id=>{return byId.get(id).matrix;})};
    });
    const animations=Object.create(null);
    for(const [name,clip] of Object.entries(clips)){
      check(validID(name)&&dict(clip)&&dict(clip.tracks)&&finite(clip.durationMs)&&clip.durationMs>0&&clip.durationMs<=600000,'clip '+name);
      const tracks=Object.entries(clip.tracks);
      check(tracks.length>0&&['linear','smooth'].includes(clip.easing??'linear'),name+' interpolation');
      for(const [id,keys] of tracks) {
        check(own(base,id),name+' unknown parameter '+id);ordered(keys,name+'.'+id);
        const p=parameters[id];
        check(keys.every(([t,x])=>t>=0&&t<=clip.durationMs&&finite(x)&&x>=p.min&&x<=p.max),name+' out-of-range key '+id);
      }
      animations[name]={...clip,tracks:tracks.map(([id,keys])=>[id,keys,indexOf.get(id)])};
    }
    let revision=0;
    function invalidate(dest){
      if(dest.revision===revision)return;
      dest.revision=revision;
      if(dest.used){dest.value.set(dest.rest);dest.used=false;dest.dirty=true;}
    }
    function replaceRows(oldRows,newRows){
      if(oldRows)for(const row of oldRows)invalidate(row.dest);
      if(newRows&&oldRows!==newRows)for(const row of newRows)invalidate(row.dest);
    }
    function normalize(values){
      for(const ids of normalizers){
        const sum=ids.reduce((n,key)=>n+values[key],0);
        if(sum>1)for(const key of ids)values[key]/=sum;
      }
    }
    function goalFor(s,values){
      let goal=s.op==='product'?1:0;
      for(let i=0;i<s.inputs.length;i++){
        const x=values[s.inputs[i]]*s.weights[i];
        if(s.op==='product')goal*=x;
        else if(s.op==='hypot')goal+=x*x;
        else goal+=x;
      }
      return (s.op==='hypot'?Math.sqrt(goal):goal)+s.offset;
    }
    function staticValue(s,goal){
      if(s.op==='curve'){
        const [a,b,u]=bracket(s.keys,goal);
        if(b!==null)goal=a+(b-a)*u;else goal=a;
      }
      return clamp(goal,s.min,s.max);
    }
    let current=null,ms=0,playing=false,repeat=false,dirty=true;
    function step(t,dt,reset) {
      for(let i=0;i<baseCount;i++)valArr[i]=manualArr[i];
      if(current){
        const anim=animations[current],sm=anim.easing==='smooth';
        for(const [,keys,idx] of anim.tracks) {
          const [a,b,f]=bracket(keys,t),u=sm?smooth(f):f;
          valArr[idx]=b===null?a:a+(b-a)*u;
        }
      }
      for(let n=0;n<normIdx.length;n++){
        const ids=normIdx[n];
        let sum=0;
        for(let j=0;j<ids.length;j++)sum+=valArr[ids[j]];
        if(sum>1)for(let j=0;j<ids.length;j++)valArr[ids[j]]/=sum;
      }
      for(let si=0;si<signals.length;si++){
        const s=signals[si],inIdx=s.inIdx,wArr=s.wArr,opCode=s.opCode;
        let goal=opCode===1?1:0;
        for(let i=0;i<inIdx.length;i++){
          const x=valArr[inIdx[i]]*wArr[i];
          if(opCode===1)goal*=x;
          else if(opCode===2)goal+=x*x;
          else goal+=x;
        }
        goal=(opCode===2?Math.sqrt(goal):goal)+s.offset;
        let value=goal;
        if(s.op==='rate'){
          if(reset){s.x=goal;s.out=0;}
          else if(dt){s.out=(goal-s.x)*1000/dt;s.x=goal;}
          value=s.out;
        }else if(s.op==='relax'){
          if(reset)s.x=goal;
          else if(dt){
            const loading=goal*s.x>=0&&Math.abs(goal)>Math.abs(s.x);
            const tau=loading?s.attackMs:s.releaseMs;
            s.x+=(goal-s.x)*dt/(dt+tau);
            if(Math.abs(goal-s.x)<1e-7)s.x=goal;
          }
          value=s.x;
        }else if(s.spring) {
          if(reset){s.x=goal;s.v=0;}
          else {
            const k=s.frequency;
            let elapsed=0;
            do{
              const delta=Math.min(dt-elapsed,4),h=delta/1000;
              s.v+=h*(k*k*(goal-s.x)-2*s.damping*k*s.v);s.x+=h*s.v;
              elapsed+=delta;
            }while(elapsed<dt);
          }
          value=s.op==='lag'?s.x-goal:s.x;
        }
        valArr[s.idx]=staticValue(s,value);
      }
      paramsSynced=false;
      dirty=true;
    }
    function apply(deltas,gain){
      if(!deltas||gain===0)return;
      for(const {dest,delta,first,unit,exact} of deltas){
        if(dest.revision!==revision)continue;
        const out=dest.value;
        if(exact){
          for(let j=0;j<delta.length;j++)out[first+j]+=gain*(unit*delta[j]);
        }else if(unit){
          for(let j=0;j<delta.length;j++)out[first+j]+=gain*Math.fround(delta[j]*unit);
        }else for(let j=0;j<delta.length;j++)out[first+j]+=gain*delta[j];
        dest.used=true;dest.dirty=true;
      }
    }
    function deform(){
      if(!dirty)return;
      syncParams();
      // Invalidate both departing and incoming contributions. Replay all
      // contributions to each changed slot in the original arithmetic order.
      revision++;
      for(const binding of bindings){
        const {keys,input,gain}=binding;
        const [a,b,u]=bracket(keys,params[input]);
        const strength=finite(gain)?gain:params[gain];
        const left=(1-u)*strength,right=u*strength;
        const l=left?a:null,r=right?b:null;
        if(binding.a!==l||binding.left!==left){
          replaceRows(binding.a,l);binding.a=l;binding.left=left;
        }
        if(binding.b!==r||binding.right!==right){
          replaceRows(binding.b,r);binding.b=r;binding.right=right;
        }
      }
      for(const b of bends)if(params[b.x]!==b.lastX||params[b.y]!==b.lastY){
        b.lastX=params[b.x];b.lastY=params[b.y];
        for(const q of b.targets)invalidate(q.xy);
      }
      for(const b of pivots)for(const m of b.targets)invalidate(m);
      for(const {a,b,left,right} of bindings){
        apply(a,left);apply(b,right);
      }
      for(const b of bends){
        const x=params[b.x],y=params[b.y];if(!x&&!y)continue;
        const dx=b.scale[0]*Math.tanh(1.43*(x+(b.cross??0)*y)),dy=b.scale[1]*Math.tanh(1.35*(y-(b.cross??0)*x));
        for(const q of b.targets){
          if(q.xy.revision!==revision)continue;
          const a=q.ia*dx+q.ic*dy,c=q.ib*dx+q.id*dy,v=q.xy.value;
          for(let i=0;i<q.weights.length;i++){v[2*i]+=a*q.weights[i];v[2*i+1]+=c*q.weights[i];}
          q.xy.used=q.xy.dirty=true;
        }
      }
      for(const b of pivots){
        const theta=b.degrees*Math.PI/180*params[b.input],c=Math.cos(theta),s=Math.sin(theta),[x,y]=b.pivot;
        if(!theta)continue;
        for(const m of b.targets){
          const [a,q,r,d,e,f]=m.value;
          m.value.set([c*a-s*q,s*a+c*q,c*r-s*d,s*r+c*d,x+c*(e-x)-s*(f-y),y+s*(e-x)+c*(f-y)]);
          m.used=m.dirty=true;
        }
      }
      dirty=false;
    }
    function advance(from,to) {
      let t=from;
      while(t<to){const dt=Math.min(to-t,4);t+=dt;step(t,dt,false);}
    }
    function seek(name,time=0) {
      check(own(animations,name)&&finite(time),'unknown clip or invalid time');
      current=name;ms=clamp(time,0,animations[name].durationMs);playing=false;repeat=false;
      step(0,0,true);advance(0,ms);return actor;
    }
    function play(name,options={}) {
      seek(name,0);playing=true;repeat=!!options.loop;return actor;
    }
    function validateParams(values){
      check(dict(values),'expected parameter map');
      for(const [k,v] of Object.entries(values))
        check(own(base,k)&&finite(v)&&v>=parameters[k].min&&v<=parameters[k].max,'invalid parameter '+k);
    }
    function set(values,options={}) {
      check(dict(values),'expected parameter map');
      for(const k in values){
        if(!own(values,k))continue;
        const v=values[k],p=parameters[k];
        check(own(base,k)&&finite(v)&&v>=p.min&&v<=p.max,'invalid parameter '+k);
      }
      for(const k in values){
        if(!own(values,k))continue;
        const v=values[k];
        manual[k]=v;
        manualArr[indexOf.get(k)]=v;
      }
      if(!options.keepClip){current=null;playing=false;ms=0;}
      const dt=options.dt;
      if(options.dynamic&&dt>0){
        check(finite(dt)&&dt<=600000,'dt outside 0..600000 ms');
        if(signals.length){if(coupled)advance(0,dt);else step(0,dt,false);}
        else step(ms,0,false);
      }else step(ms,0,!options.dynamic);
      return actor;
    }
    function update(dt) {
      check(finite(dt)&&dt>=0&&dt<=600000,'dt outside 0..600000 ms');
      if(playing){
        const end=animations[current].durationMs;
        if(repeat&&ms+dt>=end){ms=(ms+dt)%end;step(0,0,true);advance(0,ms);}
        else{
          const next=Math.min(ms+dt,end);
          advance(ms,next);ms=next;if(ms===end)playing=false;
        }
      }else if(current===null&&signals.length&&dt){
        if(coupled)advance(0,dt);else step(0,dt,false);
      }
      return actor;
    }
    function pathAt(id) {
      const n=byId.get(id);check(n,'unknown path '+id);deform();
      return {id:n.id,op:n.op,xy:[...n.xy.value],matrix:[...n.matrix.value],alpha:clamp(n.alpha.value[0]),
        gradient:n.gradient?[...n.gradient.value]:undefined,colors:[...n.tint.value]};
    }
    function path(n,Path){
      if(n.cachedPath&&!n.xy.dirty)return n.cachedPath;
      const p=new Path(),q=n.xy.value;
      let i=0;
      for(let j=0;j<n.op.length;j++){
        switch(n.op[j]){
          case 'M':p.moveTo(q[i++],q[i++]);break;
          case 'L':p.lineTo(q[i++],q[i++]);break;
          case 'Q':p.quadraticCurveTo(q[i++],q[i++],q[i++],q[i++]);break;
          case 'C':p.bezierCurveTo(q[i++],q[i++],q[i++],q[i++],q[i++],q[i++]);break;
          case 'Z':p.closePath();break;
        }
      }
      n.cachedPath=p;n.xy.dirty=false;return p;
    }
    function paint(ctx,n){
      if(n.flat)return n.tint.used?hex(n.tint.value):n.paint;
      if(n.cachedGradient&&n.context===ctx&&!n.gradient.dirty&&!n.tint.dirty)return n.cachedGradient;
      const c=n.gradient.value;
      const g=n.paint.type==='linear'?ctx.createLinearGradient(c[0],c[1],c[2],c[3]):
        ctx.createRadialGradient(c[0],c[1],Math.max(c[2],0),c[3],c[4],Math.max(c[5],0));
      n.paint.stops.forEach(([u,color],i)=>g.addColorStop(u,n.tint.used?hex(n.tint.value,i*4):color));
      n.context=ctx;n.cachedGradient=g;n.gradient.dirty=n.tint.dirty=false;
      return g;
    }
    function draw(ctx,{Path=globalThis.Path2D,clear=true,view=[0,0,art.width,art.height]}={}) {
      deform();check(typeof Path==='function'&&numbers(view,4)&&view[2]>0&&view[3]>0,'Path2D or view');
      const W=ctx.canvas.width,H=ctx.canvas.height,scale=Math.min(W/view[2],H/view[3]);
      const x=(W-view[2]*scale)/2-view[0]*scale,y=(H-view[3]*scale)/2-view[1]*scale;
      let previous=null,fillStyle=null;
      const place=n=>{
        const m=n.matrix.value;
        if(previous&&m[0]===previous[0]&&m[1]===previous[1]&&m[2]===previous[2]&&
          m[3]===previous[3]&&m[4]===previous[4]&&m[5]===previous[5])return;
        ctx.setTransform(m[0]*scale,m[1]*scale,m[2]*scale,m[3]*scale,m[4]*scale+x,m[5]*scale+y);
        previous=m;
      };
      ctx.save();
      let open=[];
      try{
        ctx.setTransform(1,0,0,1,0,0);if(clear)ctx.clearRect(0,0,W,H);
        ctx.lineJoin='round';ctx.lineCap='round';
        for(const n of list){
          if(n.mask||n.alpha.value[0]<=.00001)continue;
          let i=0;
          while(i<n.clips.length&&i<open.length&&open[i]===n.clips[i])i++;
          if(open.length>i){previous=null;fillStyle=null;}
          while(open.length>i){ctx.restore();open.pop();}
          for(;i<n.clips.length;i++){
            const mask=n.clips[i];ctx.save();open.push(mask);place(mask);ctx.clip(path(mask,Path));
          }
          place(n);ctx.globalAlpha=clamp(n.alpha.value[0]);
          if(n.line){ctx.strokeStyle=paint(ctx,n);ctx.lineWidth=n.line;ctx.stroke(path(n,Path));}
          else{
            const next=paint(ctx,n);
            if(fillStyle!==next){ctx.fillStyle=next;fillStyle=next;}
            ctx.fill(path(n,Path));
          }
        }
      }finally{while(open.length){ctx.restore();open.pop();}ctx.restore();}
      return actor;
    }
    function reset(){
      Object.assign(manual,base);
      for(let i=0;i<baseCount;i++)manualArr[i]=base[baseKeys[i]];
      return set({});
    }
    function state(overrides){
      syncParams();
      const values={...params};
      if(overrides){
        validateParams(overrides);
        Object.assign(values,overrides);
        normalize(values);
        // Comparison panes can mute gains without running a second clock.
        for(const s of signals)if(!s.stateful)values[s.id]=staticValue(s,goalFor(s,values));
      }
      return {clip:current,time:ms,playing,parameters:values};
    }
    function describe(){return {name:bundle.name,width:art.width,height:art.height,paths:art.paths.length,
      parameters:Object.entries(parameters).map(([id,p])=>({id,...p})),clips:Object.entries(clips).map(([id,c])=>({id,label:c.label,durationMs:c.durationMs}))}}
    // Worker snapshots already include the signal graph and spring state.
    // Skipping a queued draw never skips an integration step.
    let actor;
    if(mode==='renderer')return (ctx,values,options)=>{
      for(const k of Object.keys(params)){
        check(own(values,k)&&finite(values[k]),'missing parameter '+k);
        params[k]=values[k];
      }
      dirty=true;draw(ctx,options);
    };
    const motion={set,seek,play,update,reset,state,describe};
    actor=Object.freeze(motionOnly?motion:{...motion,draw,pathAt});
    return reset();
  }
  return Object.freeze({version:'1.0.0',load:bundle=>build(bundle,'actor'),
    createMotion:bundle=>build(bundle,'motion'),createRenderer:bundle=>build(bundle,'renderer')});
});
