// Static GPU data for validated PathRig v1 models. No sampled animation frames.
'use strict';
const PathRigGLModel=(()=>{
  const identity=[1,0,0,1,0,0];
  const stride=7; // matrix, translation, paint header, two gradient tuples, color, bend
  function rgba(s){
    s=s.slice(1);
    if(s.length<5)s=[...s].map(x=>x+x).join('');
    if(s.length===6)s+='ff';
    return s.match(/../g).map(x=>parseInt(x,16));
  }
  function table(Type,lanes){
    let used=0,data=new Type(1024*lanes);
    return {
      alloc(n){
        const offset=used;
        used+=n*lanes;
        if(used>data.length){
          const larger=new Type(Math.max(used,data.length*2));
          larger.set(data);data=larger;
        }
        return offset/lanes;
      },
      get data(){return data},
      finish(){return data.slice(0,used)}
    };
  }

  // A row stores a pointer for each key of a binding. Only its two active
  // endpoints are read on GPU. A missing or partial key contributes zeros.
  function channels(model){
    const {paths}=model.art,{bindings=[],bends=[],rotations=[]}=model.rig;
    const links=table(Int32Array,2),ints=table(Int16Array,2),floats=table(Float32Array,4);
    const props=table(Float32Array,8),points=table(Float32Array,4);
    const groups=new Map(paths.map(p=>[p.id,{}]));
    bindings.forEach(({keys},binding)=>{
      keys.forEach(([,rows],key)=>{
        for(const [id,name,values,first=0,unit=1] of rows){
          const slots=groups.get(id),slot=slots[name]??=new Map();
          let keysForTarget=slot.get(binding);
          if(!keysForTarget)slot.set(binding,keysForTarget=new Array(keys.length));
          if(keysForTarget[key])throw Error('Multiple delta rows for '+id+'.'+name);
          keysForTarget[key]={values,first,unit};
        }
      });
    });
    bends.forEach(({targets},index)=>{
      for(const id of targets){
        const g=groups.get(id);
        if(g.bend!==undefined)throw Error('Multiple bends on '+id);
        g.bend=index;
      }
    });
    rotations.forEach(({targets},index)=>{
      for(const id of targets){
        const g=groups.get(id);
        if(g.rotation!==undefined)throw Error('Multiple rotations on '+id);
        g.rotation=index;
      }
    });
    function rows(slot,n,xy=false){
      if(!slot)return [0,0];
      const head=links.alloc(slot.size);
      let next=head;
      for(const [index,keys] of slot){
        const base=links.alloc(keys.length);
        links.data.set([index,base],2*next++);
        for(let k=0;k<keys.length;k++){
          const at=(base+k)*2;
          if(!keys[k]){links.data[at]=-1;continue}
          const {unit,first,values}=keys[k];
          // Lossless storage of the two existing dyadic coordinate units.
          const compact=xy&&(unit===1/64||unit===1/16384)&&
            (values instanceof Int8Array||values instanceof Int16Array||
              values.every(v=>Number.isInteger(v)&&v>=-32768&&v<=32767));
          if(compact){
            const start=ints.alloc(n/2);
            ints.data.set(values,2*start+first);
            links.data[at]=start;links.data[at+1]=unit===1/64?1:2;
          }else{
            const start=floats.alloc(Math.ceil(n/4));
            for(let j=0;j<values.length;j++)floats.data[4*start+first+j]=unit*values[j];
            links.data[at]=start;
          }
        }
      }
      return [head,slot.size];
    }
    props.alloc(stride*paths.length);
    const offsets=[];
    for(let id=0;id<paths.length;id++){
      const p=paths[id],g=groups.get(p.id),m=p.matrix||identity;
      const [a,b,c,d,e,f]=m,det=a*d-b*c;
      const xy=rows(g.xy,p.xy.length,true),matrix=rows(g.matrix,6);
      const pivot=g.rotation===undefined?0:1+bindings.length+bends.length+g.rotation;
      const paint=p.paint,kind=typeof paint==='string'?0:paint.type==='linear'?1:2;
      const count=kind?paint.stops.length:0;
      const gradient=rows(g.gradient,kind?paint.coords.length:0);
      const tint=rows(g.tint,4*(count||1)),alpha=rows(g.alpha,1);
      const stops=props.alloc(count*2);
      function property(index,values,slot=[0,0],part=0,extra=0){
        props.data.set(values,8*index);
        props.data.set([slot[0],slot[1],part,extra],8*index+4);
      }
      const start=id*stride;
      property(start,m.slice(0,4),matrix,0,pivot);
      property(start+1,[e,f,...xy],matrix,1,pivot);
      property(start+2,[p.alpha??1,kind,stops,count],alpha);
      property(start+3,kind?paint.coords.slice(0,4):[],gradient);
      if(kind===2)property(start+4,paint.coords.slice(4),gradient,1);
      if(!kind)property(start+5,rgba(paint),tint);
      for(let j=0;j<count;j++){
        property(stops+j*2,rgba(paint.stops[j][1]),tint,j);
        property(stops+j*2+1,[paint.stops[j][0]]);
      }
      const bend=bends[g.bend];
      let ox,oy,u,v,len;
      if(bend){
        [ox,oy]=bend.origin;u=bend.tip[0]-ox;v=bend.tip[1]-oy;len=u*u+v*v;
        property(start+6,[d/det,-b/det,-c/det,a/det],
          [bend.scale[0],bend.scale[1]],bend.cross??0,bindings.length+g.bend+1);
      }
      // The unused material components store path-wide addressing data.
      // Translation.zw holds the morph link interval. Gradient1.z is the
      // first control point, from which the GPU computes the local index.
      const first=points.alloc(p.xy.length/2);
      props.data[8*(start+4)+2]=first;
      offsets.push(first);
      for(let j=0;j<p.xy.length;j+=2){
        const x=p.xy[j],y=p.xy[j+1];
        let weight=0;
        if(bend){
          const t=Math.max(0,Math.min(1,((a*x+c*y+e-ox)*u+(b*x+d*y+f-oy)*v)/len));
          weight=t*t*(3-2*t);
        }
        points.data.set([x,y,id,weight],4*(first+j/2));
      }
    }
    return {offsets,...drivers(model.rig),links:links.finish(),ints:ints.finish(),
      floats:floats.finish(),props:props.finish(),points:points.finish()};
  }

  // The vertex shader evaluates each curve sample from its deformed controls.
  // Positions on straight segments are direct references to the original path.
  function contours(p,first){
    const [a,b,c,d]=p.matrix||identity;
    const scale=Math.max(Math.hypot(a,b),Math.hypot(c,d));
    const rings=[];
    let index=0,ring;
    for(const op of p.op){
      if(op==='M'){
        ring={vertices:[],closed:false};rings.push(ring);
      }else if(op==='Z'){
        ring.closed=true;continue;
      }
      const n=op==='Q'?2:op==='C'?3:1;
      if(n>1){
        let curvature=0;
        for(let k=0;k<n-1;k++){
          const j=2*(index+k),q=p.xy;
          curvature=Math.max(curvature,Math.hypot(q[j-2]-2*q[j]+q[j+2],q[j-1]-2*q[j+1]+q[j+3]));
        }
        // Chord error bound n(n-1)*max(second difference)/(8*steps^2)
        // at rest, with additional samples for motion and camera close-ups.
        const steps=Math.max(6,Math.min(256,Math.ceil(Math.sqrt(n*(n-1)*scale*curvature/.16))));
        for(let j=1;j<steps;j++)ring.vertices.push([first+index-1,n+j/steps]);
      }
      index+=n;
      ring.vertices.push([first+index-1,0]);
    }
    return rings;
  }

  function commands(paths,offsets){
    const ids=new Map(paths.map((p,i)=>[p.id,i]));
    const result=[];
    let stack=[];
    function add(id,depth,mask){
      const path=paths[id];
      result.push({id,mask,depth,width:path.width||0,rings:contours(path,offsets[id])});
    }
    for(let id=0;id<paths.length;id++){
      const p=paths[id];
      if(p.mask)continue;
      const clips=p.clips??[];
      if(clips.length>3)throw Error('More than three clip levels');
      let n=0;
      while(n<clips.length&&clips[n]===stack[n])n++;
      for(;n<clips.length;n++)add(ids.get(clips[n]),n,true);
      add(id,clips.length,false);
      stack=clips;
    }
    return result;
  }

  // Uniform input is proportional to the number of drivers, never the number
  // of paths, morph keys, or control points.
  function drivers({bindings=[],bends=[],rotations=[]}){
    return {
      drivers:bindings.map(({input,gain=1,keys})=>({input,gain,keys:keys.map(k=>k[0]),empty:keys.map(([,rows])=>!rows.length)})),
      bendDrivers:bends.map(({x,y})=>({x,y})),
      pivotDrivers:rotations.map(({input,degrees,pivot})=>({input,scale:degrees*Math.PI/180,pivot}))
    };
  }
  function inputs({drivers,bendDrivers,pivotDrivers}){
    const data=new Float32Array(Math.max(1,drivers.length+bendDrivers.length+pivotDrivers.length)*4);
    function update(params){
      let i=0;
      for(const {input,gain,keys,empty} of drivers){
        const x=params[input],strength=typeof gain==='number'?gain:params[gain];
        let lo=0,hi=keys.length-1;
        if(x<=keys[0])hi=0;
        else if(x>=keys[hi])lo=hi;
        else while(hi-lo>1){
          const mid=(hi+lo)>>1;
          if(keys[mid]<=x)lo=mid;else hi=mid;
        }
        const t=hi===lo?0:(x-keys[lo])/(keys[hi]-keys[lo]);
        data[i++]=lo;data[i++]=hi;
        data[i++]=empty&&empty[lo]?0:(1-t)*strength;
        data[i++]=empty&&empty[hi]?0:t*strength;
      }
      for(const {x,y} of bendDrivers){
        data[i]=params[x];data[i+1]=params[y];i+=4;
      }
      for(const {input,scale,pivot} of pivotDrivers){
        data[i]=params[input]*scale;data[i+1]=pivot[0];data[i+2]=pivot[1];i+=4;
      }
      return data;
    }
    return {data,update};
  }
  return {channels,commands,inputs,drivers,stride,table};
})();
if(typeof module==='object')module.exports=PathRigGLModel;
