// A portrait model is { id, rig, createPainter, atlas? }. Presets and
// per-instance clocks never write into the supplied data. Safe for two instances.
const PortraitEngine = Object.freeze({
 create(model,motions) {
  'use strict';
  if(!model?.id||typeof model.createPainter!=='function')throw TypeError('Invalid portrait model');
  if(!motions?.gestures)throw TypeError('Missing gesture library');
  const compile=PortraitKernel;
  const kernel=compile(model.rig);
  const artist=model.createPainter(model.rig,kernel);
  const scores=motions.gestures;
  for(const [key,score] of Object.entries(scores)){
   const rows=score?.keys;
   if(!Array.isArray(rows)||rows.length<2||rows[0][0]!==0||
     rows.some((r,i)=>r.length!==5||!r.every(Number.isFinite)||(i&&rows[i-1][0]>=r[0])))
    throw TypeError('Invalid gesture: '+key);
  }
  // Sampling is deterministic and independent of the DOM and transport.
  function sampleMotion(name,ms,intensity=1){
   if(!Object.hasOwn(scores,name)||!Number.isFinite(ms)||!Number.isFinite(intensity))
    throw TypeError('Invalid motion sample');
   const [turn,pitch,tilt,breath]=kernel.gestureAt(scores[name].keys,ms,undefined,kernel.clamp(intensity));
   return {turn,pitch,tilt,breath};
  }
  function sampleMouth(name,ms){
   if(!Object.hasOwn(model.rig.mouth.clips,name)||!Number.isFinite(ms))throw TypeError('Invalid mouth sample');
   return kernel.mouthAt(name,ms);
  }
  function expressionTrack(command){
   const p={...command,gaze:command?.gaze?{...command.gaze}:undefined};
   if(!['neutral','smile','notice','surprise','sleepy'].includes(p.expression)||
      (p.strength!=null&&(!Number.isFinite(p.strength)||p.strength<0||p.strength>1))||
      (p.holdMs!=null&&(!Number.isFinite(p.holdMs)||p.holdMs<0||p.holdMs>2600))||
      (p.gaze&&Object.values(p.gaze).some(x=>!Number.isFinite(x)||Math.abs(x)>1)))
    throw TypeError('Invalid expression track');
   const neutral=kernel.expressionTarget({expression:'neutral',strength:0,stay:true});
   const tape=kernel.buildExpression(p,neutral,neutral);
   return Object.freeze({durationMs:tape.total,sample(ms){
    if(!Number.isFinite(ms))throw TypeError('Invalid time');
    const frame=kernel.sampleExpression(tape,kernel.bound(ms,0,tape.total));
    return {...frame,weights:[...frame.weights],gaze:[...frame.gaze],inflection:[...frame.inflection],eye:{...frame.eye}};
   }});
  }
  return Object.freeze({model,motions,compile,kernel,artist,sampleMotion,sampleMouth,expressionTrack});
 }
});
