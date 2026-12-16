// Portable portrait rig v1. No DOM, WebGL or knowledge of a particular character.
// This named function is also installed once in each 2D worker. Keep it closed.
const PortraitKernel = function compilePortraitRig(data) {
 'use strict';
 const mix=(a,b,t)=>a+(b-a)*t;
 const clamp=v=>Math.max(0,Math.min(1,v)),ease=t=>(t=clamp(t),t*t*(3-2*t));
 const bound=(x,lo=-1,hi=1)=>Math.min(hi,Math.max(lo,x));
 const check=(v,where)=>{if(!v)throw new TypeError('Invalid rig: '+where)};
 const vector=(a,n)=>Array.isArray(a)&&a.length===n&&a.every(Number.isFinite);
 const unit=n=>Number.isFinite(n)&&n>=0&&n<=1;
 check(data?.schema===1,'schema');
 check(unit(data.jaw?.openFollow),'jaw.openFollow (0..1)');
 check(unit(data.mouth?.alertLimit)&&data.mouth.alertLimit>0,'mouth.alertLimit (0..1]');
 const {mouth,hair,motion,stage,expression:face}=data;
 const {library:mouthLibrary,alertLimit,clips}=mouth;
 check(stage?.size===1254,'schema 1 uses a 1254-unit square');
 check(vector(mouth.response,8)&&vector(mouth.damping,8),'mouth.response/damping');
 for(const key of ['smile','sleep','wow','wide'])check(vector(mouthLibrary.expressions[key],10),'mouth.library.expressions.'+key);
 for(const [key,points] of Object.entries({neutral:mouthLibrary.neutralAnchors,...mouthLibrary.quiet}))
  check(points.length===6&&points.every(p=>vector(p,2)),'mouth.library.'+key);
 for(const key of ['study','round','open','slide','seal']){
  const c=clips[key],b=c?.beats;
  check(b?.length>=2&&b[0][0]===0&&c.attack>0&&c.release>0&&vector(c.fit,5),'mouth.clips.'+key);
  check(b.every((row,i)=>vector(row,key==='study'?9:11)&&(!i||row[0]>b[i-1][0]))&&
   b.at(-1)[0]%2===0&&b.at(-1)[0]<=60000,'mouth.clips.'+key+'.beats');
 }
 for(const [name,guide] of Object.entries(hair.cuts)){
  const [x,y,X,Y,w,,,,,parent]=guide;
  check(vector(guide.slice(0,9),9)&&(x!==X||y!==Y)&&w>0,'hair.cuts.'+name);
  check(!parent||Object.hasOwn(hair.cuts,parent)||Object.hasOwn(hair.branches,parent),'hair.cuts.'+name+'.parent');
 }
 for(const [name,branch] of Object.entries(hair.branches))
  check(branch.children.length===3&&branch.children.every(k=>Object.hasOwn(hair.cuts,k)),'hair.branches.'+name);
 for(const [name,[w,d,parent]] of Object.entries(hair.modes))
  check(w>0&&d>0&&(!parent||Object.hasOwn(hair.modes,parent)),'hair.modes.'+name);
 const gains=['turn','pitch','tilt','breath'].map(k=>motion.gain[k]);
 check(vector(gains,4),'motion.gain');
 function gestureAt(keys,t,from=[0,0,0,0],intensity=1,reduced=false){
  let i=1;while(i<keys.length-1&&t>keys[i][0])++i;
  const b=keys[i-1],c=keys[i],p=ease((t-b[0])/(c[0]-b[0]));
  const fade=ease(t/142);
  const sample=n=>mix(from[n],mix(b[n+1],c[n+1],p)*intensity*(reduced?(n<2?.62:.55):1)*gains[n],fade);
  return [sample(0),sample(1),sample(2),sample(3)];
 }
 const [gx,hx,mx]=motion.orbital.x,[gy,hy,my]=motion.orbital.y;
 const orbitalX=(g,x)=>bound(gx*g-hx*x,-mx,mx);
 const orbitalY=(g,y)=>bound(gy*g-hy*y,-my,my);
function response(span){
 const samples=[0];
 let x=0,v=0;
 for(let t=1;t<=span+330;t++){
  const target=ease(t/span);
  v+=(target-x)*.031*.031-.016*v;
  x+=v;
  samples.push((x-target)*(1-ease((t-span-211)/119)));
 }
 return t=>{
  if(!(t>0&&t<span+330))return 0;
  const i=Math.floor(t);return mix(samples[i],samples[i+1],t-i);
 };
}
// Travel excites the existing iris as a single elastic body. Positions are
// measured in the eye socket (after gaze compensation), not client pixels.
// The quadrupole below is the directional part of the strain; the pressure
// term changes the size of the cross about its own registered centre.
function followElasticity(){
 const {skin:pad,iris}=motion;
 const axis=(x=0)=>({x,v:0});
 const catchX=axis(),catchY=axis(),cross=axis(),shapeX=axis(),shapeXY=axis();
 const pressureX=axis(),pressureY=axis(),local=axis();
 const states=[catchX,catchY,cross,shapeX,shapeXY,pressureX,pressureY,local];
 const eye={dx:0,dy:0,xx:0,xy:0,p:0};
 const skin={pressX:0,pressY:0};
 let qx=0,qy=0,lastRoll=0,lastAperture=1;
 function clear(x=0,y=0,u=0,v=0,aperture=1,pressure=0){
  qx=u; qy=v;
  for(const a of states)a.x=a.v=a.flow=a.slow=0;
  catchX.x=qx;catchY.x=qy;
  eye.dx=eye.dy=eye.xx=eye.xy=eye.p=0;
  lastRoll=skin.pressX=skin.pressY=0;
  local.x=skin.local=pressure;lastAperture=aperture;
 }
 function spring(a,to,w,z,h){
  a.v+=h*(w*w*(to-a.x)-2*z*w*a.v);a.x+=h*a.v;
  return a.x;
 }
 // Skin has a compressing front and a slower recovery, not the underdamped
 // spring that makes the iris rebound. Both steps are monotone under a
 // constant load: the displaced pad flows back without crossing neutral.
 function dough(a,to,press,returning,h){
  const compressing=to*a.x>=0&&Math.abs(to)>Math.abs(a.x);
  a.x+=(to-a.x)*h/(h+(compressing?press:returning));
  if(!to&&Math.abs(a.x)<.00055)a.x=0;
  return a.x;
 }
 function stress(a,s,h,w=iris.strain[0],z=iris.strain[1]){
  a.flow+=h*.058*(s-a.flow);
  a.slow+=h*.015*(a.flow-a.slow);
  return spring(a,1.38*a.flow-1.2*a.slow,w,z,h);
 }
 function step(x,y,vx,vy,u,v,h,aperture=1,pressure=0,roll=0){
  const dx=(u-qx)/h,dy=(v-qy)/h;
  qx=u;qy=v;
  const norm=dx*dx+dy*dy,rate=Math.sqrt(norm);
  // The fast-minus-slow envelope in stress() changes sign at braking.
  // Let a deliberate short drag excite it, but reject subpixel jitter.
  const drive=rate/(rate+.082)*ease(rate/.038);
  const power=drive/(norm+.00006);
  const pull=spring(catchX,u,iris.follow[0],iris.follow[1],h)-u,fall=spring(catchY,v,iris.follow[0],iris.follow[1],h)-v;
  eye.dx=bound(.32*pull,-iris.max[0],iris.max[0]);eye.dy=bound(.32*fall,-iris.max[1],iris.max[1]);
  const lidRate=(aperture-lastAperture)/h;lastAperture=aperture;
  // Aperture changes excite a radial term, never horizontal gaze drift.
  const lidImpulse=bound(270*lidRate,-.85,.85);
  eye.p=stress(cross,drive+lidImpulse,h,iris.cross[0],iris.cross[1]);
  skin.local=dough(local,pressure,pad.pad[0],pad.pad[1],h);
  eye.xx=stress(shapeX,(dx*dx-dy*dy)*power,h);
  eye.xy=stress(shapeXY,2*dx*dy*power,h);
  const rollRate=(roll-lastRoll)/h;lastRoll=roll;
  const sx=vx+.79*rollRate,sy=vy;
  const ax=Math.abs(sx),ay=Math.abs(sy);
  // One press per axis. A static target has no load, and recovery is a
  // monotone return: no delayed opposite lobe, spring or wave in the skin.
  const horizontal=sx/(ax+.0029)*ease((ax-.00021)/.0016);
  const vertical=sy/(ay+.0026)*ease((ay-.00018)/.0015);
  skin.pressX=dough(pressureX,horizontal,pad.x[0],pad.x[1],h);
  skin.pressY=dough(pressureY,vertical,pad.y[0],pad.y[1],h);
  return Math.max(Math.abs(eye.dx),Math.abs(eye.dy),Math.abs(eye.xx)*9,Math.abs(eye.xy)*9,Math.abs(eye.p)*10,
   Math.abs(skin.pressX)*13,Math.abs(skin.pressY)*12)<.039&&
   states.every(a=>Math.abs(a.v)<.00062&&Math.abs(a.flow)+Math.abs(a.slow)<.002);
 }
 clear();
 // Copy scalar spring state only, so mid-motion changes conserve momentum.
 const stride=states.length*4+4;
 function save(a,i){
  a[i++]=qx;a[i++]=qy;a[i++]=lastAperture;a[i++]=lastRoll;
  for(const v of states){a[i++]=v.x;a[i++]=v.v;a[i++]=v.flow;a[i++]=v.slow}
 }
 function restore(a,i){
  qx=a[i++];qy=a[i++];lastAperture=a[i++];lastRoll=a[i++];
  for(const v of states){v.x=a[i++];v.v=a[i++];v.flow=a[i++];v.slow=a[i++]}
 }
 return {eye,skin,step,clear,stride,save,restore};
}
function openingStrain(t){
 const p=t-34;
 return p<=0||p>=642?0:-1.36*Math.exp(-p/337)*Math.sin(Math.PI*p/194)*(1-ease((p-429)/213));
}
// Lateral motion has its own path, distinct from a blink. The two tracks
// approximate a measured lead-in, a quicker catch and a quiet brake. Values
// are progress, then local velocity with respect to normalized track time.
function pathSample(points,u){
 if(u<=0)return 0;if(u>=1)return 1;
 const n=points.length-1,i=Math.floor(u*n),t=u*n-i;
 const [p,v]=points[i],[q,w]=points[i+1];
 return mix(p,q,ease(t))+t*(1-t)*((1-t)*v-t*w)/n;
}
// Track travel and elastic strain independently. A gentle catch carries the
// entire iris. Its shape is driven by speed, then released by deceleration.
// 1 ms time base so 0.25×, autoplay and different displays get the same pose.
function carrier(x=0){
 return {last:x,x,speed:0,flow:0,energy:0,strain:0,rate:0};
}
function carryStep(m,x,dt,gripped=false){
 const vx=(x-m.last)/dt;
 m.last=x;
 m.speed+=dt*((x-m.x)*.0029-.071*m.speed);m.x+=m.speed*dt;
 const energy=Math.min(1,Math.abs(vx)*134);
 m.flow+=dt*.050*(energy-m.flow);
 m.energy+=dt*.025*(m.flow-m.energy);
 const brake=Math.max(0,m.energy-m.flow);
 const drive=(-(gripped ? .23 : .56)*m.flow*m.flow+(gripped ? .38 : 1.12)*brake)*(m.weight??1);
 m.rate+=dt*(.00076*(drive-m.strain)-.0175*m.rate);
 m.strain+=dt*m.rate;
}
 // A pose is computed from actual articulation, not just an expression name.
 const frontLanes=[[11,'open'],[12,'seal'],[13,'slide'],[14,'study'],[16,'smile'],[17,'wow'],[18,'sleep']].map(([i,k])=>[i,mouthLibrary.front[k]]);
 function mouthArtState(q,clip,mood,acc,seal=0,opening=0){
  const [smile,wow,sleep]=mood,total=smile+wow+sleep,v=total*(1-clip);
  if(!v)return {shape:q,strength:clip};
  const blend=clip+v,weight=clip/blend;
  const [lift,join,late,open,warm]=acc;
  const {smile:happy,wow:startled,sleep:tired}=mouthLibrary.expressions;
  // A startle grows out of the existing small rounded mouth; its opening
  // follows the alertness of the face, not a second transport clock.
  const broad=mouthLibrary.expressions.wide;
  const response=[-1.05*lift+.91*open,4.45*open-2.33*join,-.52*late,-.77*lift,0,
    .49*join-.57*open,.14*warm-.20*join,.42*late-.30*lift,0,0];
  const shape=Array(23);
  for(let i=0;i<10;i++){
   const live=((happy[i]+response[i])*smile+mix(startled[i],broad[i],opening)*wow+tired[i]*sleep)/total;
   shape[i]=(1-weight)*live+(q[i]||0)*weight;
  }
  shape[10]=1;
  for(let i=11;i<16;i++)shape[i]=(q[i]||0)*weight;
  shape[16]=smile*(1-weight)/total;shape[17]=wow*(1-weight)/total;shape[18]=sleep*(1-weight)/total;
  shape[19]=lift;shape[20]=join;shape[21]=late;shape[22]=open;
  if(seal){shape[1]=mix(shape[1],Math.min(shape[1],.78),seal);shape[23]=seal}
  return {shape,strength:blend};
 }
 // Measure the ceiling in rig coordinates once. Derive it from the same
 // expression library as the animation, including its jaw and cheek drive.
 const lipCeiling=(()=>{
  const a=alertLimit,open=ease((a-.63)/.37);
  const {shape}=mouthArtState([],0,[0,a,0],[0,0,0,0,0],0,open);
  const t=clamp((shape[1]-4.4)*a/46),hinge=.19*t+.81*ease(t);
  return {shape,hinge,lift:(face.jaw[0]*a+face.jaw[2]*open)*3.3+(4.8+1.65)*hinge};
 })();
 function compileTracks(){
 const {response,damping}=mouth;
 const studyKeys=clips.study.beats;
 // Cache only scalar samples, on first use, never a rendered mouth.
 function compile(beats,end){
 const a=beats[0].slice(1),u=a.map(()=>0),track=[a.slice()];
 for(let t=2,i=1;t<=end;t+=2){
  while(t>beats[i][0])i++;
  const p=beats[i-1],q=beats[i],f=ease((t-p[0])/(q[0]-p[0]));
  for(let k=0;k<a.length;k++){
   const w=.001*response[Math.min(k,7)],goal=mix(p[k+1],q[k+1],f);
   u[k]+=2*(w*w*(goal-a[k])-2*damping[Math.min(k,7)]*w*u[k]);
   a[k]+=2*u[k];
  }
  track.push(a.slice());
 }
 return track;
 }
 // Use the quiet smile's two corners for lateral reach, independent of
 // surprise's vertical ceiling. Scale the authored width *excursion*, not
 // the rendered mouth. The cheek solver and clip handovers get this too.
 const restSpan=studyKeys[0][1],[grinL,grinR]=mouthLibrary.quiet.smile;
 const smileReach=grinR[0]-grinL[0]-restSpan;
 const reachFor=(clip,fraction)=>fraction*smileReach/
  (Math.max(...clips[clip].beats.map(key=>key[1]))-restSpan);
 const speechFit=Object.create(null),tracks=new Map();
 for(const [key,phrase] of Object.entries(clips)){
  const [fraction,...rest]=phrase.fit;
  const reach=phrase.relativeToSmile?reachFor(key,fraction):fraction;
  check(Number.isFinite(reach),'mouth.clips.'+key+'.fit');
  speechFit[key]=[reach,...rest];
 }
 function fitSyllable(q,selected){
  const [reach,gap,corner,ridge,soft]=speechFit[selected],voice=ease((q[1]-.8)/9);
  const dx=q[0]-restSpan;
  // Do not turn the small, pursed beats of the long study into pinches.
  const spread=selected==='study'?mix(.28,reach,ease(dx/6)):reach;
  q[0]=restSpan+dx*spread-(selected==='round'?3.6*voice:0);
  q[1]=Math.max(.05,q[1]*mix(1,gap,voice));
  q[2]=studyKeys[0][3]+(q[2]-studyKeys[0][3])*corner;
  q[3]=studyKeys[0][4]+(q[3]-studyKeys[0][4])*corner;
  q[4]=mix(q[4],1,soft*voice);
  q[5]=studyKeys[0][6]+(q[5]-studyKeys[0][6])*ridge;
  q[6]*=1-.28*voice;
 }
 function sample(selected,t,phaseLead=0){
  const sheet=clips[selected],end=sheet.beats.at(-1)[0];
  if(!tracks.has(selected))tracks.set(selected,compile(sheet.beats,end));
  const track=tracks.get(selected);
  const time=bound(t,0,end);
  const weight=ease(time/sheet.attack)*(1-ease((time-(end-sheet.release))/sheet.release));
  const phase=Math.min(end,time+phaseLead*(1-ease(time/430)));
  const i=Math.min(track.length-2,Math.floor(phase/2)),f=phase/2-i;
  const shape=track[i].map((v,k)=>mix(v,track[i+1][k],f));
  fitSyllable(shape,selected);
  if(selected==='study')shape.push(.65,.43);
  // Continuous articulation lanes; handovers carry these along with the lips.
  shape.push(1,+(selected==='open'),+(selected==='seal'),+(selected==='slide'),+(selected==='study'),ease((phase-455)/140));
  return {time,shape,weight};
 }
 return sample;
 }
 const mouthAt=compileTracks();
 function jawAt(jawYield,restJaw,support){
  const gain=data.jaw.openFollow;
  return {
   stroke:restJaw+gain*(jawYield-restJaw),open:gain*support.open,
   lag:gain*support.jawFollow,knead:data.jaw.knead*gain*support.knead
  };
 }
 const reaction=([joy,alert,rest],seal)=>{
  const open=ease((alert-.63)/.37)*(1-seal);
  const lid=1-face.lids[0]*joy+face.lids[1]*alert-face.lids[2]*rest;
  const pad=face.cheek[0]*joy+face.cheek[1]*alert-face.cheek[2]*rest-face.cheek[3]*open;
  const relax=face.jaw[1]*rest;
  return {lid,pad,open,jaw:(face.jaw[0]*alert+relax)*(1-seal)+face.jaw[2]*open,restJaw:relax*(1-seal),
   form:face.form[0]*alert-face.form[1]*joy-face.form[2]*rest};
 };
 // Compile an expression tape once. Binding to gaze, status/transport and DOM
 // events is left to the host. The same sampler is used by the standalone API.
 const direction={neutral:[0,0,0],smile:[1,0,0],notice:[0,face.notice,0],surprise:[0,alertLimit,0],sleepy:[0,0,1]};
 const emptyEye=()=>({dx:0,dy:0,xx:0,xy:0,p:0});
 const zero=[0,0,0,0,0];
 function expressionTarget(p,origin=[0,0]){
  const [offset,gazeY]=origin;
  const strength=p.strength??(p.stay?1:.82);
  const weights=direction[p.expression].map(x=>x*strength);
  const seal=p.mouth==='closed'?1:(p.expression==='smile'&&p.mouth!=='natural'?ease(strength/face.smileSeal):0);
  const gaze=p.gaze?[p.gaze.x??offset,p.gaze.y??gazeY]:origin;
  return {weights,seal,gaze,gazeMix:p.gaze?1:0,eye:emptyEye(),inflection:zero,...reaction(weights,seal)};
 }
 function sample(r,t){
  const i=Math.min(r.frames.length-1,Math.floor(t/4)),a=r.frames[i],b=r.frames[i+1];
  const u=t/4-i;
  if(!b||!u)return a;
  const eye={};for(const k in a.eye)eye[k]=mix(a.eye[k],b.eye[k],u);
  const v={eye};
  for(const k of ['seal','gazeMix','lid','pad','open','jaw','restJaw','form'])v[k]=mix(a[k],b[k],u);
  for(const k of ['weights','gaze','inflection'])v[k]=a[k].map((x,i)=>mix(x,b[k][i],u));
  return v;
 }
 function buildExpression(p,from,back,{stop=false,key=null,source,drag=false,run=null,overrideGaze=false,origin=[0,0]}={}){
  const to=stop?back:expressionTarget(p,origin);
  const distance=Math.hypot(...from.weights.map((w,i)=>to.weights[i]-w));
  // All expressions share the same dynamics. Greater alertness responds
  // faster, heavy lids take longer, scrubbing shortens the pursuit.
  const tempo=1-.38*Math.max(0,to.weights[1]-from.weights[1])+.30*to.weights[2];
  const attack=stop?244:drag?118:Math.round((262+118*distance)*tempo);
  const hold=stop||p.stay?0:(p.holdMs??390),release=stop||p.stay?0:376;
  const tail=p.stay&&!stop?310:0,total=attack+hold+release+tail;
  const clock=followElasticity(),steps=Math.ceil(total/4);
  const tape=new Float64Array((steps+1)*clock.stride);
  if(!from.gazeMix||overrideGaze)from={...from,gaze:origin,gazeMix:0};
  if(!back.gazeMix)back={...back,gaze:origin};
  const moving=run&&(run.playing||run.t<run.total);
  const lastSample=moving?sample(run,Math.max(0,run.t-8)):null;
  const inherited=moving?Math.min(8,run.t):0;
  clock.clear(0,0,face.gaze[0]*from.gaze[0],face.gaze[1]*from.gaze[1],from.lid,from.pad);
  if(moving&&!overrideGaze)clock.restore(run.tape,Math.round(run.t/4)*clock.stride);
  const frames=[from];clock.save(tape,0);
  let lastJoy=from.weights[0];
  for(let i=1;i<=steps;i++){
   const t=i*4;
   const out=t>=attack+hold&&release>0;
   const a=out?to:from,b=out?back:to;
   const u=clamp(out?(t-attack-hold)/release:t/attack);
   const m=ease(u),glance=ease(u*1.35),close=ease(u*(out?1:1.65));
   const carry=!inherited||out?0:(t/inherited)*(1-ease(t/78))*(1-m);
   const w=a.weights.map((v,k)=>clamp(mix(v,b.weights[k],m)+(carry?(v-lastSample.weights[k])*carry:0)));
   // A rapid re-target carries velocity, but never a larger startle.
   w[1]=Math.min(w[1],alertLimit);
   const sum=w[0]+w[1]+w[2];if(sum>1)for(let j=0;j<3;j++)w[j]/=sum;
   const seal=mix(a.seal,b.seal,close);
   const gaze=a.gaze.map((v,k)=>mix(v,b.gaze[k],glance));
   const gazeMix=mix(a.gazeMix,b.gazeMix,glance);
   const phys=reaction(w,seal);
   clock.step(0,0,0,0,face.gaze[0]*gaze[0],face.gaze[1]*gaze[1],4,phys.lid,phys.pad);
   clock.save(tape,i*clock.stride);
   const settle=ease((t-total+108)/108),end=p.stay&&!stop?to:back;
   const eye={};
   for(const k in clock.eye){
    const live=moving&&!overrideGaze?clock.eye[k]:clock.eye[k]+from.eye[k]*(1-ease(t/135));
    eye[k]=mix(live,end.eye[k],settle);
   }
   const pad=mix(clock.skin.local,end.pad,settle);
   const energy=clamp((w[0]-lastJoy)*65);
   const accents=frames[i-1].inflection;
   const inflection=accents.map((v,k)=>mix(mix(v,energy*face.accent[k],face.rates[k]),0,settle));
   lastJoy=w[0];
   frames.push({...phys,weights:w,seal,gaze,gazeMix,eye,pad,inflection});
  }
  return {p,key,frames,tape,t:0,total,attack,source,stop,playing:false};
 }
// A loose chain from the base of the neck into the sternum, then the cloth.
// Times here are in animation milliseconds. Rest has no idle component.
function shoulderGuides(){
 const axes=Object.create(null),values={};
 let error=0;
 function spring(k,target,h){
  const [w,damping]=data.bust.springs[k];
  const a=axes[k]||(axes[k]={x:0,v:0});
  a.v+=h*(w*w*(target-a.x)-2*w*damping*a.v);
  a.x+=a.v*h;
  error=Math.max(error,Math.abs(target-a.x),Math.abs(a.v)/w);
  return values[k]=a.x;
 }
 function clear(){
  for(const k in axes)values[k]=axes[k].x=axes[k].v=0;
 }
 function step(x,y,slope,air,h){
  error=0;
  const turn=spring('turn',x,h);
  const lean=spring('lean',y,h);
  const roll=spring('roll',slope,h);
  const rib=spring('rib',air,h);
  spring('shoulder',roll,h);
  spring('fall',roll,h);
  spring('fold',turn,h);
  spring('drape',lean-rib,h);
  spring('tips',turn,h);
  if(error>.00165)return false;
  const fixed={turn:x,lean:y,roll:slope,rib:air,shoulder:slope,fall:slope,fold:x,drape:y-air,tips:x};
  for(const k in fixed){values[k]=axes[k].x=fixed[k];axes[k].v=0}
  return true;
 }
 return {step,values,clear};
}
 function bustGuides(reduced){
  const forms=data.bust.keyforms;
 let live=null,exit=null;
 function clear(){live=exit=null}
 function step(score,h){
  const keys=score&&score.intensity>0&&forms[score.key];
  if(keys){
   const t=score.t;
   if(!score.bustStart)score.bustStart=live||[0,0,0,0,0];
   const start=score.bustStart,fade=ease(t/192),size=(reduced.matches?.55:1)*score.intensity;
   let i=1;while(i<keys.length-1&&t>keys[i][0])i++;
   const a=keys[i-1],b=keys[i],u=ease((t-a[0])/(b[0]-a[0]));
   live=[mix(start[0],score.intensity,fade)];
   for(let j=1;j<=4;j++)live.push(mix(start[j],size*mix(a[j],b[j],u),fade));
   exit=null;
  }else if(live){
   // When a pointer, a tap or another action takes over, the old roll
   // spring is still loaded. Let it relax behind this pose before fading
   // the support out, so that the shoulder does not jump a second time.
   if(!exit)exit={t:0,from:live,hold:score?.key===''?320:52};
   const t=exit.t+=h;
   if(t>=exit.hold+326){clear();return}
   const lift=1-ease((t-exit.hold)/326);
   live=exit.from.map((v,i)=>v*(i?1-ease(t/295):lift));
  }
 }
 return {step,clear,get frame(){return live},get fading(){return !!exit}};
}
function hairGuides(){
 const {modes}=hair;
 const values={};
 function reset(x=0,y=0){for(const k in modes)values[k]={x,y,u:0,v:0}}
 reset();
 function step(x,y,dt){
  let gap=0;
  for(const k in modes){
   const a=values[k],[w,m,parent]=modes[k],tip=parent&&values[parent];
   const ix=tip?tip.x:x,iy=tip?tip.y:y;
   for(let r=dt;r>0;r-=4){
    const d=Math.min(4,r);
    a.u+=d*(w*w*(ix-a.x)-2*w*m*a.u);a.x+=d*a.u;
    a.v+=d*(w*w*(iy-a.y)-2*w*m*a.v);a.y+=d*a.v;
   }
   gap=Math.max(gap,Math.abs(x-a.x),Math.abs(y-a.y),Math.abs(a.u)/w,Math.abs(a.v)/w);
  }
  return gap<.0022;
 }
 return {reset,step,values};
}
// Two-stage guides for bangs, ears and cheek curls. A lead joint at
// each root moves first; the weighted tip catches up afterwards.

// Separate material guides for the painted locks. The legacy broad guides
// carry the crown and depth. These only add local bending and release; no
// cursor or free-running clock, and no independent movement of a lock's ink.
 function makeStrands(){
 const {cuts,centerX,radius,guard:mask,edge,settle}=hair;
 const [top,topSpan]=mask.top,[bottom,bottomSpan]=mask.bottom;
 const branches=Object.assign(Object.create(null),hair.branches);
 const guides=Object.create(null);
 const rows=Object.entries(cuts).map(([name,[x,y,X,Y,frequency,z,ax,ay,cross,parent]])=>{
  const u=X-x,v=Y-y,len=u*u+v*v,w=frequency*.001;
  return guides[name]={x,y,u:u/len,v:v/len,w,z,ax,ay,cross,parent,side:(x-centerX)/radius};
 });
 function reset(x=0,y=0,r=0){
  for(const g of rows){
   g.midX=g.endX=x+.54*r;g.midY=g.endY=y+.42*r*g.side;
   g.mx=g.my=g.dx=g.dy=g.vx=g.vy=g.wx=g.wy=0;
  }
 }
 reset();
 function step(x,y,r,h){
  for(const g of rows){
   const tx=x+.54*r,ty=y+.42*r*g.side,k=g.w*1.67,w=g.w;
   // The middle and free end retain separate velocities through a reversal.
   g.vx+=h*(k*k*(tx-g.midX)-1.58*k*g.vx);g.midX+=h*g.vx;
   g.vy+=h*(k*k*(ty-g.midY)-1.58*k*g.vy);g.midY+=h*g.vy;
   g.wx+=h*(w*w*(g.midX-g.endX)-2*g.z*w*g.wx);g.endX+=h*g.wx;
   g.wy+=h*(w*w*(g.midY-g.endY)-2*g.z*w*g.wy);g.endY+=h*g.wy;
   const u=g.midX-tx,v=g.midY-ty,a=g.endX-g.midX+.53*u,b=g.endY-g.midY+.53*v;
   g.dx=g.ax*Math.tanh(1.43*(a+g.cross*b));g.dy=g.ay*Math.tanh(1.35*(b-g.cross*a));
   g.mx=.64*g.ax*Math.tanh(1.9*(u+g.cross*v))-.27*g.dx;
   g.my=.64*g.ay*Math.tanh(1.8*(v-g.cross*u))-.27*g.dy;
  }
 }
 function bend(g,x,y,p,a){
  const t=(x-g.x)*g.u+(y-g.y)*g.v;
  if(t<=0||a<=0)return;
  if(t>=1){p[0]+=a*g.dx;p[1]+=a*g.dy;return}
  const tip=a*t*t*(3-2*t),bow=a*16*t*t*(1-t)*(1-t);
  p[0]+=tip*g.dx+bow*g.mx;p[1]+=tip*g.dy+bow*g.my;
 }
 function apply(name,x,y,p){
  // Preserve the small iris/cross clearance at the two lash crossings,
  // and take vertical slack out before a long lock meets the crop.
  const guard=1-mask.strength*(1-ease((Math.abs(Math.abs(x-mask.center)-mask.offset)-mask.radius)/mask.falloff))*ease((y-top)/topSpan)*(1-ease((y-bottom)/bottomSpan));
  const a=guard*ease((Math.min(x,stage.size-x)-edge[0])/edge[1]),py=p[1];
  const g=guides[name],parent=g&&g.parent;
  const branch=branches[parent||name];
  if(branch){
   // The geometric partition belongs to the drawing. All parts of a
   // ribbon use the same smooth weights, including clipping and fill.
   const d=branch.divide,u=branch.upperX,v=branch.upperY,locks=branch.children;
   const right=ease((x-d[0]-d[1]*(y-d[2]))/d[3]);
   const upper=ease((x-u[0])/u[1])*ease((v[0]*(x-v[1])+v[2]-y)/v[3]);
   bend(guides[locks[0]],x,y,p,a*(1-right));
   bend(guides[locks[1]],x,y,p,a*right*(1-upper));
   bend(guides[locks[2]],x,y,p,a*right*upper);
  }else if(parent){
   const base=guides[parent];
   if(base.parent)bend(guides[base.parent],x,y,p,a);
   bend(base,x,y,p,a);
  }
  if(g)bend(g,x,y,p,a);
  if(y>settle[0])p[1]=mix(p[1],py,ease((y-settle[0])/settle[1]));
 }
 function pack(){
  const data=new Float64Array(4*rows.length);let k=0;
  for(const g of rows){
   data[k++]=g.dx;data[k++]=g.dy;data[k++]=g.mx;data[k++]=g.my;
  }
  return data;
 }
 function unpack(data){
  let k=0;for(const g of rows){g.dx=data[k++];g.dy=data[k++];g.mx=data[k++];g.my=data[k++]}
 }
 return {step,reset,apply,pack,unpack};
 }
 // A cache belongs to the instance, never to a shared model or a global context.
 function inkTools(){
function surface(w,h){
 if(typeof document==='undefined')return new OffscreenCanvas(w,h);const node=document.createElement('canvas');node.width=w;node.height=h;return node;
}
const geometry=new Map();
// Sample original Béziers, not a bitmap. Sampled points follow the moving lash line
// rather than scaling the whole eye. Only M/L/Q/C/Z absolute commands are used here.
function flatten(d){
 if(geometry.has(d))return geometry.get(d);
 const a=d.match(/[MLQCZ]|-?\d*\.?\d+/g), out=[];
 let i=0,x=0,y=0,k;
 while(i<a.length){
  if(/^[MLQCZ]$/.test(a[i]))k=a[i++];
  if(k==='Z'){out.push(null);continue}
  if(k==='M'){x=+a[i++];y=+a[i++];out.push([x,y,true]);k='L';continue}
  const p=k==='L'?x:+a[i++],q=k==='L'?y:+a[i++],r=k==='C'?+a[i++]:p,s=k==='C'?+a[i++]:q,u=+a[i++],v=+a[i++];
  const count=Math.ceil((Math.hypot(p-x,q-y)+Math.hypot(r-p,s-q)+Math.hypot(u-r,v-s))/7)+1;
  for(let j=1;j<=count;j++){
   const t=j/count,z=1-t;
   const val=(a,b,c,d)=>k==='L'?mix(a,d,t):k==='Q'?z*z*a+2*z*t*b+t*t*d:z*z*z*a+3*t*z*z*b+3*z*t*t*c+t*t*t*d;
   out.push([val(x,p,r,u),val(y,q,s,v)]);
  }
  x=u;y=v;
 }
 geometry.set(d,out);return out;
}
const inkLibrary=new Map();
function ribbon(d,width,grain=0,taper=1){
 let bank=inkLibrary.get(d);
 if(bank){for(const item of bank)if(item[0]===width&&item[1]===grain&&item[2]===taper)return item[3]}
 else inkLibrary.set(d,bank=[]);
 const q=flatten(d),n=q.length-1,contour=[],returning=[];
 const salt=q[0][0]*.09+q[0][1]*.12+width*.61;
 const arc=[0];
 for(let i=1;i<=n;i++)arc[i]=arc[i-1]+Math.hypot(q[i][0]-q[i-1][0],q[i][1]-q[i-1][1]);
 const length=arc[n]||1;
 for(let i=0;i<=n;i++){
  const p=q[i],a=q[Math.max(0,i-1)],b=q[Math.min(n,i+1)],len=Math.hypot(b[1]-a[1],b[0]-a[0])||1;
  const xi=(a[1]-b[1])/len,yi=(b[0]-a[0])/len,t=arc[i]/length,k=arc[i];
  const pressure=mix(1,.05+.95*Math.pow(Math.sin(Math.PI*t),.56),taper);
  const flutter=.37*Math.sin(k*.411+salt)+.34*Math.sin(k*.174+salt*1.7)+.48*Math.sin(k*.057-salt);
  const size=width*.5*pressure*(1+grain*flutter*.48+.10*Math.sin(t*8+salt));
  const travel=grain*(.32*Math.sin(k*.38-salt)+.29*Math.sin(k*.11+salt*.91));
  contour.push([p[0]+xi*(size+travel),p[1]+yi*(size+travel)]);
  returning.push([p[0]+xi*(travel-size),p[1]+yi*(travel-size)]);
 }
 const shape=contour.concat(returning.reverse());
 bank.push([width,grain,taper,shape]);return shape;
}
const vCommands=new Map();
function drawingCommands(d){
 if(vCommands.has(d))return vCommands.get(d);
 const items=d.match(/[MLQCZ]|-?\d*\.?\d+/g),cmds=[];
 let k,i=0;
 while(i<items.length){
  if(/^[MLQCZ]$/.test(items[i]))k=items[i++];
  if(k==='Z'){cmds.push([k]);k='M';continue}
  const q=[k],count=k==='Q'?4:k==='C'?6:2;
  for(let j=0;j<count;j++)q.push(+items[i++]);
  cmds.push(q);if(k==='M')k='L';
 }
 vCommands.set(d,cmds);return cmds;
}
// A nib follows arc length; a Bézier's remote control point should not
// drift away from that ink when a cheek turns. Subdivide exactly, then
// move the local segments and the ink through the same control field.
// Store only immutable Bézier/ribbon geometry, never painted pixels.
const restInk=[new WeakMap(),new WeakMap()];
const bendCache=new Map();
const inkBottom=new WeakMap(),inkBounds=new WeakMap();
function bentCommands(d){
 let parts=bendCache.get(d);if(parts)return parts;
 parts=[];let x=0,y=0,sx=0,sy=0;
 function split(P){
  let len=0;for(let i=2;i<P.length;i+=2)len+=Math.hypot(P[i]-P[i-2],P[i+1]-P[i-1]);
  if(len<=38){
   parts.push([P.length===4?'L':P.length===6?'Q':'C',...P.slice(2)]);return;
  }
  let f=[P[0],P[1]],b=[P[P.length-2],P[P.length-1]];
  while(P.length>2){
   const half=[];for(let i=0;i<P.length-2;i++)half.push((P[i]+P[i+2])*.5);
   f.push(half[0],half[1]);b.unshift(half[half.length-2],half[half.length-1]);P=half;
  }
  split(f);split(b);
 }
 for(const q of drawingCommands(d)){
  if(q[0]==='M'){x=sx=q[1];y=sy=q[2];parts.push(q)}
  else if(q[0]==='Z'){if(x!==sx||y!==sy)split([x,y,sx,sy]);parts.push(q);x=sx;y=sy}
  else{split([x,y,...q.slice(1)]);x=q[q.length-2];y=q[q.length-1]}
 }
 bendCache.set(d,parts);return parts;
}
  return {surface,flatten,ribbon,drawingCommands,restInk,inkBottom,inkBounds,bentCommands};
 }
 return Object.freeze({mix,clamp,ease,bound,orbitalX,orbitalY,gestureAt,followElasticity,
   response,openingStrain,pathSample,carrier,carryStep,shoulderGuides,bustGuides,hairGuides,
   mouthAt,mouthArtState,lipCeiling,frontLanes,reaction,jawAt,makeStrands,inkTools,
   expressionTarget,buildExpression,sampleExpression:sample});
};
