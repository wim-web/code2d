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
  const RAW = Symbol.for('PathRig.raw');
  const checkColor = s => typeof s==='string' && /^#(?:[a-f0-9]{3,4}|[a-f0-9]{6}|[a-f0-9]{8})$/i.test(s);
  const hexDigit = c => c<=57 ? c-48 : (c|32)-87;
  const rgba = s => {
    check(checkColor(s),'expected a hex color');
    const n=s.length;
    if(n<=5){
      const r=hexDigit(s.charCodeAt(1))*17,g=hexDigit(s.charCodeAt(2))*17,b=hexDigit(s.charCodeAt(3))*17;
      const a=n===5?hexDigit(s.charCodeAt(4))*17:255;
      return [r,g,b,a];
    }
    const byte=i=>(hexDigit(s.charCodeAt(i))<<4)|hexDigit(s.charCodeAt(i+1));
    return [byte(1),byte(3),byte(5),n===9?byte(7):255];
  };
  function ordered(keys,label) {
    check(Array.isArray(keys)&&keys.length>=1 && keys.every((p,i)=>
      Array.isArray(p)&&p.length===2&&finite(p[0])&&(!i||keys[i-1][0]<p[0])),label+' (increasing keys)');
  }
  function compileKeys(keys) {
    const n=keys.length,times=new Float64Array(n),vals=new Float64Array(n);
    for(let i=0;i<n;i++){times[i]=keys[i][0];vals[i]=keys[i][1];}
    return {times,vals};
  }
  function sampleKeys(times,vals,x,sm,hints,hiIdx) {
    const last=times.length-1;
    if(x<=times[0])return vals[0];
    if(x>=times[last])return vals[last];
    let lo=hints?hints[hiIdx]:0;
    if(lo<0||lo>=last||x<times[lo]||x>=times[lo+1]){
      lo=0;
      let hi=last;
      while(hi-lo>1){const mid=(hi+lo)>>1;if(times[mid]<=x)lo=mid;else hi=mid;}
      if(hints)hints[hiIdx]=lo;
    }
    const f=(x-times[lo])/(times[lo+1]-times[lo]);
    const u=sm?smooth(f):f;
    const a=vals[lo];
    return a+(vals[lo+1]-a)*u;
  }
  function commands(op) {
    check(typeof op==='string'&&op.length>0&&op.charCodeAt(0)===77,'path verbs M L Q C Z');
    let n=0;
    for(let i=0;i<op.length;i++){
      const c=op.charCodeAt(i);
      if(c===77||c===76)n+=2;
      else if(c===67)n+=6;
      else if(c===81)n+=4;
      else if(c!==90)check(false,'path verbs M L Q C Z');
    }
    return n;
  }
  function slot(value) {
    return {rest:Float64Array.from(value),value:Float64Array.from(value),used:false,dirty:true,revision:0};
  }
  function lightSlot(len) { return {restLen:len}; }
  // Every shape, gradient and clipping path has one stable public ID.
  function compileArt(art,allocate=true) {
    check(dict(art)&&finite(art.width)&&finite(art.height)&&art.width>0&&art.height>0,'art size');
    check(Array.isArray(art.paths)&&art.paths.length>0,'art.paths');
    const byId=new Map(),list=[];
    for(const item of art.paths) {
      const {id,op,xy,paint,mask=false,clips=[],alpha=1,matrix=identity,width:line=0}=item;
      check(validID(id)&&!byId.has(id),'duplicate or invalid path '+id);
      const xyLen=commands(op);
      check(numbers(xy,xyLen),id+' coordinates'); check(numbers(matrix,6),id+' matrix');
      check(finite(alpha)&&alpha>=0&&alpha<=1&&finite(line)&&line>=0,id+' alpha / stroke');
      check(Array.isArray(clips)&&clips.every(key=>byId.get(key)?.mask===true),id+' unknown mask, masks must precede use');
      const flat=typeof paint==='string';
      if(!allocate){
        const s={id,mask,xy:lightSlot(xyLen),matrix:lightSlot(6),rawMatrix:matrix,alpha:lightSlot(1),flat};
        if(flat){check(checkColor(paint),'expected a hex color');s.tint=lightSlot(4);}
        else {
          check(dict(paint)&&['linear','radial'].includes(paint.type),id+' paint');
          const gLen=paint.type==='linear'?4:6;
          check(numbers(paint.coords,gLen),id+' gradient dimensions');
          if(paint.type==='radial')check(paint.coords[2]>=0&&paint.coords[5]>=0,id+' negative gradient radius');
          check(Array.isArray(paint.stops)&&paint.stops.length>1&&paint.stops.every((v,i)=>
            Array.isArray(v)&&v.length===2&&finite(v[0])&&v[0]>=0&&v[0]<=1&&(!i||v[0]>=paint.stops[i-1][0])&&checkColor(v[1])),id+' gradient stops');
          s.gradient=lightSlot(gLen);s.tint=lightSlot(paint.stops.length*4);
        }
        byId.set(id,s);
        continue;
      }
      const s={id,op,mask,line,group:item.group,clips:clips.map(key=>byId.get(key)),xy:slot(xy),matrix:slot(matrix),
        alpha:slot([alpha]),paint,flat};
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
    const validateOnly=mode==='validate';
    const allocate=!validateOnly;
    const {byId,list}=motionOnly?{}:compileArt(art,allocate);
    check(dict(rig)&&dict(rig.parameters)&&dict(clips),'rig.parameters / clips');
    const base=Object.create(null),params=Object.create(null);
    const {parameters}=rig;
    const names=[],indexOf=new Map(),baseKeys=[];
    for(const [key,p] of Object.entries(parameters)) {
      check(validID(key)&&dict(p)&&[p.min,p.max,p.default].every(finite)&&p.min<p.max&&p.min<=p.default&&p.default<=p.max,key+' range');
      params[key]=base[key]=p.default;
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
      let curveX=null,curveY=null;
      if(s.op==='curve'){
        ordered(s.keys,s.id);
        check(s.keys.every(([,y])=>finite(y)),s.id+' curve values');
        if(allocate){const c=compileKeys(s.keys);curveX=c.times;curveY=c.vals;}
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
      const stateOp=s.op==='rate'?1:s.op==='relax'?2:s.op==='spring'?3:s.op==='lag'?4:0;
      const isCurve=s.op==='curve';
      const k2=spring?s.frequency*s.frequency:0,damp2k=spring?2*s.damping*s.frequency:0;
      const hint=isCurve?new Int32Array(1):null;
      return {...s,idx,inIdx,wArr,opCode,stateOp,isCurve,curveX,curveY,hint,k2,damp2k,spring,stateful,subNeeded:false,weights,offset,min,max,goal:0,x:0,v:0,out:0};
    });
    const manualArr=new Float64Array(baseCount);
    const valArr=new Float64Array(names.length);
    for(let i=0;i<baseCount;i++)manualArr[i]=valArr[i]=base[baseKeys[i]];
    let paramsSynced=true,poseRev=0;
    function syncParams(){
      if(paramsSynced)return;
      for(let i=0;i<names.length;i++)params[names[i]]=valArr[i];
      paramsSynced=true;
    }
    // Only signals feeding stateful nodes need evaluation between frames.
    const hasStateful=signals.some(s=>s.stateful);
    for(let si=signals.length-1;si>=0;si--){
      const s=signals[si];
      if(s.stateful)s.subNeeded=true;
      if(s.subNeeded){
        for(let i=0;i<s.inIdx.length;i++){
          const src=s.inIdx[i]-baseCount;
          if(src>=0)signals[src].subNeeded=true;
        }
      }
    }
    function changes(items) {
      check(Array.isArray(items),'binding key requires a list of deltas');
      return items.map(row=>{
        check(Array.isArray(row)&&row.length>=3&&row.length<=5,'delta array');
        const [id,key,deltas,first=0,unit=1]=row;
        const node=byId.get(id),dest=node?.[key];
        check(node&&kinds.has(key)&&dest,id+'.'+key+' missing target');
        const restLen=allocate?dest.rest.length:dest.restLen;
        check(Number.isSafeInteger(first)&&first>=0&&finite(unit)&&unit>0&&
          (Array.isArray(deltas)&&deltas.every(finite)||deltas instanceof Int8Array||
           deltas instanceof Int16Array||deltas instanceof Int32Array)&&deltas.length>0&&
          first+deltas.length<=restLen,id+' invalid channel offsets');
        if(!allocate)return null;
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
      const keyRows=keys.map(([,d])=>changes(d));
      if(!allocate)return null;
      const keyX=Float64Array.from(keys,k=>k[0]);
      const inputIdx=indexOf.get(input);
      const gainConst=finite(gain)?gain:0,gainIdx=finite(gain)?-1:indexOf.get(gain);
      return {inputIdx,gainConst,gainIdx,keyX,keyRows,hint:0,a:null,b:null,left:0,right:0};
    });
    const bends=(motionOnly?[]:rig.bends??[]).map(b=>{
      check(numbers(b.origin,2)&&numbers(b.tip,2)&&numbers(b.scale,2)&&finite(b.cross??0)&&own(params,b.x)&&own(params,b.y),'bend');
      check(Array.isArray(b.targets)&&b.targets.every(id=>byId.has(id)),'bend targets');
      const [ox,oy]=b.origin,u=b.tip[0]-ox,v=b.tip[1]-oy,s=u*u+v*v;
      check(s>0,'bend axis');
      if(!allocate){
        for(const id of b.targets){
          const [a,bm,c,d]=byId.get(id).rawMatrix;
          check(Math.abs(a*d-bm*c)>1e-10,id+' bend transform');
        }
        return null;
      }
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
      return {...b,xIdx:indexOf.get(b.x),yIdx:indexOf.get(b.y),sx:b.scale[0],sy:b.scale[1],crossVal:b.cross??0,lastX:undefined,lastY:undefined,targets};
    });
    const pivots=(motionOnly?[]:rig.rotations??[]).map(b=>{
      check(own(params,b.input)&&numbers(b.pivot,2)&&finite(b.degrees)&&Array.isArray(b.targets)&&b.targets.every(id=>byId.has(id)),'rotation');
      if(!allocate)return null;
      return {...b,inIdx:indexOf.get(b.input),radScale:b.degrees*Math.PI/180,px:b.pivot[0],py:b.pivot[1],lastTheta:0,
        targets:b.targets.map(id=>byId.get(id).matrix)};
    });
    function checkFades(options){
      for(const key of ['fadeMs','fadeInMs','fadeOutMs']){
        const t=options[key];
        check(t===undefined||(finite(t)&&t>=0),'invalid '+key);
      }
    }
    function checkPlayback(options){
      check(dict(options),'expected playback options');
      checkFades(options);
      const {blend='override',hold=false}=options;
      check(blend==='override'||blend==='add','invalid blend');
      check(typeof hold==='boolean','invalid hold');
    }
    function keyInRange(id,x,blend){
      const {min,max}=parameters[id];
      return finite(x)&&(blend==='add'?Math.abs(x)<=max-min:x>=min&&x<=max);
    }
    function compileClip(name,clip,blend=clip?.blend??'override'){
      check(dict(clip)&&dict(clip.tracks)&&finite(clip.durationMs)&&clip.durationMs>0&&clip.durationMs<=600000,'clip '+name);
      checkPlayback(clip);
      const tracks=Object.entries(clip.tracks);
      check(tracks.length>0&&['linear','smooth'].includes(clip.easing??'linear'),name+' interpolation');
      for(const [id,keys] of tracks) {
        check(own(base,id),name+' unknown parameter '+id);ordered(keys,name+'.'+id);
        check(keys.every(([t,x])=>t>=0&&t<=clip.durationMs&&keyInRange(id,x,blend)),name+' out-of-range key '+id);
      }
      if(!allocate)return;
      const compiled=tracks.map(([id,keys])=>({idx:indexOf.get(id),...compileKeys(keys)}));
      return {...clip,blend,hints:new Int32Array(tracks.length),tracks:compiled,
        indices:new Set(compiled.map(track=>track.idx))};
    }
    const animations=Object.create(null);
    for(const [name,clip] of Object.entries(clips)){
      check(validID(name),'clip '+name);
      animations[name]=compileClip(name,clip);
    }
    if(validateOnly)return;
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
      let goal=s.opCode===1?1:0;
      for(let i=0;i<s.inputs.length;i++){
        const x=values[s.inputs[i]]*s.wArr[i];
        if(s.opCode===1)goal*=x;
        else if(s.opCode===2)goal+=x*x;
        else goal+=x;
      }
      return (s.opCode===2?Math.sqrt(goal):goal)+s.offset;
    }
    function staticValue(s,goal){
      if(s.isCurve)goal=sampleKeys(s.curveX,s.curveY,goal,false,s.hint,0);
      return clamp(goal,s.min,s.max);
    }
    const transitions=new Map(),layers=[];
    let preview=false,dirty=true;
    function advanceBase(dt){
      for(const [idx,t] of transitions){
        t.elapsed+=dt;
        if(t.elapsed>=t.durationMs){
          manualArr[idx]=t.to;
          transitions.delete(idx);
        }else{
          const u=t.elapsed/t.durationMs;
          manualArr[idx]=t.from+(t.to-t.from)*(t.smooth?smooth(u):u);
        }
      }
    }
    function mix(under,sample,blend,weight){
      return under+(blend==='add'?sample:sample-under)*weight;
    }
    function commitEnd(layer){
      for(const {idx,vals} of layer.clip.tracks){
        const p=parameters[baseKeys[idx]];
        manualArr[idx]=clamp(mix(manualArr[idx],vals[vals.length-1],layer.blend,layer.weight),p.min,p.max);
        transitions.delete(idx);
      }
    }
    function updateWeight(layer){
      const {stop,fadeInMs,fadeOutMs,loop,hold,next}=layer;
      // During A -> B -> C, C fades out the whole A/B mixture. A still
      // finishes on B's original schedule, even with repeated interruptions.
      const share=next?next.previousShare:1;
      const fadeIn=fadeInMs?Math.min(1,layer.elapsed/fadeInMs):1;
      // Once replaced, let the incoming fade control the handoff, even
      // when the outgoing clip reaches its last key before the fade ends.
      if(!next)layer.fadeOut=fadeOutMs&&!loop&&!hold?Math.min(1,(layer.durationMs-layer.time)/fadeOutMs):1;
      layer.previousShare=share*(1-fadeIn);
      layer.weight=share*(stop?stop.from*(1-stop.elapsed/stop.durationMs):layer.strength*Math.min(fadeIn,layer.fadeOut));
    }
    function advanceLayers(dt){
      for(let i=layers.length-1;i>=0;i--){
        const layer=layers[i],{durationMs,loop,stop}=layer;
        layer.elapsed+=dt;
        layer.time=loop?layer.elapsed%durationMs:Math.min(layer.elapsed,durationMs);
        if(stop)stop.elapsed+=dt;
        updateWeight(layer);
        const ended=stop?stop.elapsed>=stop.durationMs:!loop&&!layer.next&&layer.time>=durationMs;
        if(!preview&&(ended||layer.next?.previousShare===0)){
          layer.done=true;
          layer.previousShare=0;
        }
      }
      let count=0;
      for(const layer of layers){
        if(!layer.done)layers[count++]=layer;
        else if(layer.hold&&layer.weight&&!layer.stop&&!layer.next)commitEnd(layer);
      }
      layers.length=count;
    }
    // A replacement override already attenuates the outgoing clip on shared
    // tracks. Compensate for that factor so a crossfade from x to x stays at x.
    function trackWeight(i,idx){
      const layer=layers[i];
      if((!layer.next&&!layer.stop)||layer.id===null)return layer.weight;
      let remaining=1;
      for(let j=i+1;j<layers.length;j++){
        const next=layers[j];
        if(next.id===layer.id&&next.blend==='override'&&next.clip.indices.has(idx))
          remaining-=next.weight;
      }
      return remaining>0?layer.weight/remaining:layer.weight;
    }
    function compose(){
      valArr.set(manualArr);
      for(let i=0;i<layers.length;i++){
        const layer=layers[i],{tracks,hints,easing}=layer.clip;
        if(!layer.weight)continue;
        for(let ti=0;ti<tracks.length;ti++){
          const {times,vals,idx}=tracks[ti];
          const sample=sampleKeys(times,vals,layer.time,easing==='smooth',hints,ti);
          valArr[idx]=mix(valArr[idx],sample,layer.blend,trackWeight(i,idx));
        }
      }
      if(layers.length)for(let i=0;i<baseCount;i++){
        const p=parameters[baseKeys[i]];
        valArr[i]=clamp(valArr[i],p.min,p.max);
      }
      for(let n=0;n<normIdx.length;n++){
        const ids=normIdx[n];
        let sum=0;
        for(let j=0;j<ids.length;j++)sum+=valArr[ids[j]];
        if(sum>1)for(let j=0;j<ids.length;j++)valArr[ids[j]]/=sum;
      }
    }
    function evaluate(dt,mode) {
      const subOnly=mode==='substep',reset=mode==='reset';
      if(subOnly&&!hasStateful)return;
      compose();
      for(let si=0;si<signals.length;si++){
        const s=signals[si];
        if(subOnly&&!s.subNeeded)continue;
        const inIdx=s.inIdx,wArr=s.wArr,opCode=s.opCode;
        let goal=opCode===1?1:0;
        for(let i=0;i<inIdx.length;i++){
          const x=valArr[inIdx[i]]*wArr[i];
          if(opCode===1)goal*=x;
          else if(opCode===2)goal+=x*x;
          else goal+=x;
        }
        goal=(opCode===2?Math.sqrt(goal):goal)+s.offset;
        let value=goal;
        const st=s.stateOp;
        // Move the reference point on an instantaneous edit, preserving the
        // current displacement, velocity and any pending rate sample.
        if(st){
          if(mode==='rebase')s.x+=goal-s.goal;
          s.goal=goal;
        }
        if(st===1){
          if(reset){s.x=goal;s.out=0;}
          else if(dt){s.out=(goal-s.x)*1000/dt;s.x=goal;}
          value=s.out;
        }else if(st===2){
          if(reset)s.x=goal;
          else if(dt){
            const loading=goal*s.x>=0&&Math.abs(goal)>Math.abs(s.x);
            const tau=loading?s.attackMs:s.releaseMs;
            s.x+=(goal-s.x)*dt/(dt+tau);
            if(Math.abs(goal-s.x)<1e-7)s.x=goal;
          }
          value=s.x;
        }else if(st>=3) {
          if(reset){s.x=goal;s.v=0;}
          else if(dt){
            const h=dt*0.001;
            s.v+=h*(s.k2*(goal-s.x)-s.damp2k*s.v);s.x+=h*s.v;
          }
          value=st===4?s.x-goal:s.x;
        }
        valArr[s.idx]=staticValue(s,value);
      }
      if(!subOnly){
        paramsSynced=false;
        dirty=true;
        poseRev++;
      }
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
      // Invalidate both departing and incoming contributions. Replay all
      // contributions to each changed slot in the original arithmetic order.
      revision++;
      for(let bi=0;bi<bindings.length;bi++){
        const binding=bindings[bi];
        const {keyX,keyRows,inputIdx,gainIdx,gainConst}=binding;
        const x=valArr[inputIdx];
        const last=keyX.length-1;
        let a,b=null,u=0;
        if(x<=keyX[0])a=keyRows[0];
        else if(x>=keyX[last])a=keyRows[last];
        else{
          let lo=binding.hint;
          if(lo<0||lo>=last||x<keyX[lo]||x>=keyX[lo+1]){
            lo=0;
            let hi=last;
            while(hi-lo>1){const mid=(hi+lo)>>1;if(keyX[mid]<=x)lo=mid;else hi=mid;}
            binding.hint=lo;
          }
          a=keyRows[lo];b=keyRows[lo+1];
          u=(x-keyX[lo])/(keyX[lo+1]-keyX[lo]);
        }
        const strength=gainIdx<0?gainConst:valArr[gainIdx];
        const left=(1-u)*strength,right=u*strength;
        const l=left?a:null,r=right?b:null;
        if(binding.a!==l||binding.left!==left){
          replaceRows(binding.a,l);binding.a=l;binding.left=left;
        }
        if(binding.b!==r||binding.right!==right){
          replaceRows(binding.b,r);binding.b=r;binding.right=right;
        }
      }
      for(let bi=0;bi<bends.length;bi++){
        const b=bends[bi],x=valArr[b.xIdx],y=valArr[b.yIdx];
        if(x!==b.lastX||y!==b.lastY){
          b.lastX=x;b.lastY=y;
          for(const q of b.targets)invalidate(q.xy);
        }
      }
      for(let pi=0;pi<pivots.length;pi++){
        const b=pivots[pi],theta=b.radScale*valArr[b.inIdx];
        if(theta!==b.lastTheta){
          b.lastTheta=theta;
          for(const m of b.targets)invalidate(m);
        }
      }
      for(let bi=0;bi<bindings.length;bi++){
        const binding=bindings[bi];
        apply(binding.a,binding.left);apply(binding.b,binding.right);
      }
      for(let bi=0;bi<bends.length;bi++){
        const b=bends[bi],x=b.lastX,y=b.lastY;
        if(!x&&!y)continue;
        const dx=b.sx*Math.tanh(1.43*(x+b.crossVal*y)),dy=b.sy*Math.tanh(1.35*(y-b.crossVal*x));
        for(const q of b.targets){
          if(q.xy.revision!==revision)continue;
          const a=q.ia*dx+q.ic*dy,c=q.ib*dx+q.id*dy,v=q.xy.value,w=q.weights;
          for(let i=0;i<w.length;i++){const wi=w[i];v[2*i]+=a*wi;v[2*i+1]+=c*wi;}
          q.xy.used=q.xy.dirty=true;
        }
      }
      for(let pi=0;pi<pivots.length;pi++){
        const b=pivots[pi],theta=b.lastTheta;
        if(!theta)continue;
        const c=Math.cos(theta),s=Math.sin(theta),x=b.px,y=b.py;
        for(const m of b.targets){
          if(m.revision!==revision)continue;
          const v=m.value;
          const a=v[0],q=v[1],r=v[2],d=v[3],e=v[4],f=v[5];
          v[0]=c*a-s*q;v[1]=s*a+c*q;
          v[2]=c*r-s*d;v[3]=s*r+c*d;
          v[4]=x+c*(e-x)-s*(f-y);v[5]=y+s*(e-x)+c*(f-y);
          m.used=m.dirty=true;
        }
      }
      dirty=false;
    }
    function advance(dt){
      while(dt>0){
        let delta=Math.min(dt,4);
        // A held key commits against the base at its exact end time.
        for(const layer of layers){
          if(!preview&&layer.hold&&!layer.loop&&!layer.next&&!layer.stop)
            delta=Math.min(delta,layer.durationMs-layer.time);
        }
        if(transitions.size)advanceBase(delta);
        if(layers.length)advanceLayers(delta);
        dt-=delta;
        if(!hasStateful&&!layers.length&&!transitions.size)dt=0;
        evaluate(delta,dt?'substep':undefined);
      }
    }
    function makeLayer(source,options={}){
      checkPlayback(options);
      const named=typeof source==='string';
      const {id=named?source:null,loop=false,weight=1}=options;
      check(id===null||validID(id),'invalid playback id');
      check(typeof loop==='boolean','invalid loop');
      check(finite(weight)&&weight>=0,'invalid weight');
      const clip=named?animations[source]:compileClip('inline',source,options.blend);
      if(named)check(clip,'unknown clip '+source);
      const blend=options.blend??clip.blend;
      if(blend!==clip.blend){
        for(const {idx,vals} of clip.tracks){
          const key=baseKeys[idx];
          check(vals.every(x=>keyInRange(key,x,blend)),source+' out-of-range key '+key);
        }
      }
      const fadeInMs=options.fadeInMs??options.fadeMs??clip.fadeInMs??clip.fadeMs??0;
      const fadeOutMs=options.fadeOutMs??options.fadeMs??clip.fadeOutMs??clip.fadeMs??0;
      const layer={clip,id,loop,blend,fadeInMs,fadeOutMs,hold:options.hold??clip.hold??false,
        durationMs:clip.durationMs,elapsed:0,time:0,strength:weight,weight:0,
        next:null,previousShare:0,fadeOut:1,stop:null,done:false};
      updateWeight(layer);
      return layer;
    }
    function seek(source,time=0){
      check(finite(time),'invalid time');
      const layer=makeLayer(source);
      transitions.clear();
      layers.length=0;
      layers.push(layer);
      preview=true;
      evaluate(0,'reset');
      advance(clamp(time,0,layer.durationMs));
      return actor;
    }
    function clearPreview(){
      if(preview){
        preview=false;
        layers.length=0;
      }
    }
    function stopLayers(id,durationMs,replacement=null){
      for(let i=layers.length-1;i>=0;i--){
        const layer=layers[i];
        if(id!==undefined&&layer.id!==id)continue;
        preview=false;
        if(!durationMs||!layer.weight){
          layers.splice(i,1);
        }else if(replacement){
          if(!layer.next||!layer.next.weight)layer.next=replacement;
        }else{
          layer.next=null;
          layer.stop={from:layer.weight,elapsed:0,durationMs};
        }
      }
    }
    function play(source,options={}){
      const layer=makeLayer(source,options);
      clearPreview();
      if(layer.id!==null)stopLayers(layer.id,layer.fadeInMs,layer);
      layers.push(layer);
      evaluate(0);
      return actor;
    }
    function stop(id,options={}){
      check(id===undefined||validID(id),'invalid playback id');
      check(dict(options),'expected stop options');
      checkFades(options);
      stopLayers(id,options.fadeOutMs??options.fadeMs??0);
      evaluate(0);
      return actor;
    }
    function validateParams(values){
      check(dict(values),'expected parameter map');
      for(const [k,v] of Object.entries(values))
        check(own(base,k)&&finite(v)&&v>=parameters[k].min&&v<=parameters[k].max,'invalid parameter '+k);
    }
    function set(values,options={}){
      validateParams(values);
      check(dict(options),'expected set options');
      const {durationMs=0,easing='smooth'}=options;
      check(finite(durationMs)&&durationMs>=0,'invalid durationMs');
      check(easing==='smooth'||easing==='linear','invalid easing');
      clearPreview();
      for(const [key,to] of Object.entries(values)){
        const idx=indexOf.get(key),from=manualArr[idx];
        if(durationMs&&from!==to){
          transitions.set(idx,{from,to,durationMs,elapsed:0,smooth:easing==='smooth'});
        }else{
          transitions.delete(idx);
          manualArr[idx]=to;
        }
      }
      evaluate(0,'rebase');
      return actor;
    }
    function update(dt){
      check(finite(dt)&&dt>=0&&dt<=600000,'dt outside 0..600000 ms');
      if(!preview&&(layers.length||transitions.size||hasStateful))advance(dt);
      return actor;
    }
    function pathAt(id) {
      const n=byId.get(id);check(n,'unknown path '+id);deform();
      return {id:n.id,op:n.op,xy:[...n.xy.value],matrix:[...n.matrix.value],alpha:clamp(n.alpha.value[0]),
        gradient:n.gradient?[...n.gradient.value]:undefined,colors:[...n.tint.value]};
    }
    function reset(){
      transitions.clear();
      layers.length=0;
      preview=false;
      for(let i=0;i<baseCount;i++)manualArr[i]=base[baseKeys[i]];
      evaluate(0,'reset');
      return actor;
    }
    function state(overrides){
      syncParams();
      const values={...params};
      if(overrides){
        validateParams(overrides);
        Object.assign(values,overrides);
        normalize(values);
        // Recompute stateless signals without advancing springs or timers.
        for(const s of signals)if(!s.stateful)values[s.id]=staticValue(s,goalFor(s,values));
      }
      const baseValues={};
      for(let i=0;i<baseCount;i++)baseValues[baseKeys[i]]=manualArr[i];
      const active=layers.map(({id,time,durationMs,loop,blend,weight})=>({id,time,durationMs,loop,blend,weight}));
      return {playing:!preview&&(layers.length>0||transitions.size>0),base:baseValues,clips:active,parameters:values};
    }
    // Evaluate geometry from an already resolved pose. The result buffers
    // belong to this deformer and are reused on its next call.
    if(mode==='deformer')return values=>{
      for(let i=0;i<names.length;i++){
        const k=names[i],v=values[k];
        check(own(values,k)&&finite(v),'missing parameter '+k);
        valArr[i]=v;
      }
      paramsSynced=false;
      dirty=true;
      deform();
      return list;
    };
    const motion={set,play,stop,seek,update,reset,state};
    if(!motionOnly)motion.pathAt=pathAt;
    Object.defineProperty(motion,RAW,{value:{values:valArr,indexOf,get revision(){return poseRev}}});
    const actor=Object.freeze(motion);
    return reset();
  }
  return Object.freeze({
    version:'1.0.0',
    load:bundle=>build(bundle,'actor'),
    createMotion:bundle=>build(bundle,'motion'),
    createDeformer:bundle=>build(bundle,'deformer'),
    validate:bundle=>build(bundle,'validate')
  });
});
