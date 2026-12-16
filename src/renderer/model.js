// Static GPU data for validated PathRig v1 models. No sampled animation frames.
'use strict';
const PathRigGPUModel=(()=>{
  const identity=[1,0,0,1,0,0];
  const stride=7; // matrix, translation, paint header, two gradient tuples, color, bend
  const RAW=Symbol.for('PathRig.raw');
  const hexDigit=c=>c<=57?c-48:(c|32)-87;
  function writeRgba(out,o,s){
    const n=s.length;
    if(n<=5){
      out[o]=hexDigit(s.charCodeAt(1))*17;
      out[o+1]=hexDigit(s.charCodeAt(2))*17;
      out[o+2]=hexDigit(s.charCodeAt(3))*17;
      out[o+3]=n===5?hexDigit(s.charCodeAt(4))*17:255;
    }else{
      out[o]=(hexDigit(s.charCodeAt(1))<<4)|hexDigit(s.charCodeAt(2));
      out[o+1]=(hexDigit(s.charCodeAt(3))<<4)|hexDigit(s.charCodeAt(4));
      out[o+2]=(hexDigit(s.charCodeAt(5))<<4)|hexDigit(s.charCodeAt(6));
      out[o+3]=n===9?(hexDigit(s.charCodeAt(7))<<4)|hexDigit(s.charCodeAt(8)):255;
    }
  }
  function fitsInt16(values){
    if(values instanceof Int8Array||values instanceof Int16Array)return true;
    for(let i=0;i<values.length;i++){
      const v=values[i];
      if(!Number.isInteger(v)||v<-32768||v>32767)return false;
    }
    return true;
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
      const canSlice=xy&&(n>>1)<32768;
      let next=head;
      for(const [index,keys] of slot){
        const base=links.alloc(keys.length);
        const ld0=links.data,no=2*next++;
        ld0[no]=index;ld0[no+1]=base;
        for(let k=0;k<keys.length;k++){
          const at=(base+k)*2;
          if(!keys[k]){links.data[at]=-1;continue}
          const {unit,first,values}=keys[k];
          // Lossless storage of the two existing dyadic coordinate units.
          const compact=xy&&(unit===1/64||unit===1/16384)&&fitsInt16(values);
          if(compact){
            const fmt=unit===1/64?1:2;
            if(canSlice){
              const vStart=first>>1,vEnd=(first+values.length+1)>>1;
              const start=ints.alloc(vEnd-vStart);
              ints.data.set(values,2*start+(first-(vStart<<1)));
              const ld=links.data;
              ld[at]=start;ld[at+1]=fmt|(vStart<<2)|(vEnd<<17);
            }else{
              const start=ints.alloc(n>>1);
              ints.data.set(values,2*start+first);
              const ld=links.data;
              ld[at]=start;ld[at+1]=fmt;
            }
          }else if(canSlice){
            const vStart=(first>>2)<<1,vEnd=(first+values.length+1)>>1;
            const baseCoord=vStart<<1;
            const start=floats.alloc(Math.ceil((first-baseCoord+values.length)/4));
            const fd=floats.data,dst=4*start+(first-baseCoord);
            for(let j=0;j<values.length;j++)fd[dst+j]=unit*values[j];
            const ld=links.data;
            ld[at]=start;ld[at+1]=(vStart<<2)|(vEnd<<17);
          }else{
            const start=floats.alloc(Math.ceil(n/4));
            const fd=floats.data,dst=4*start+first;
            for(let j=0;j<values.length;j++)fd[dst+j]=unit*values[j];
            links.data[at]=start;
          }
        }
      }
      return [head,slot.size];
    }
    props.alloc(stride*paths.length);
    const offsets=new Array(paths.length);
    for(let id=0;id<paths.length;id++){
      const p=paths[id],g=groups.get(p.id),m=p.matrix||identity;
      const a=m[0],b=m[1],c=m[2],d=m[3],e=m[4],f=m[5],det=a*d-b*c;
      const xy=rows(g.xy,p.xy.length,true),matrix=rows(g.matrix,6);
      const pivot=g.rotation===undefined?0:1+bindings.length+bends.length+g.rotation;
      const paint=p.paint,kind=typeof paint==='string'?0:paint.type==='linear'?1:2;
      const count=kind?paint.stops.length:0;
      const gradient=rows(g.gradient,kind?paint.coords.length:0);
      const tint=rows(g.tint,4*(count||1)),alpha=rows(g.alpha,1);
      const stops=props.alloc(count*2);
      const pd=props.data;
      function meta(index,s0,s1,part,extra){
        const o=8*index+4;
        pd[o]=s0;pd[o+1]=s1;pd[o+2]=part;pd[o+3]=extra;
      }
      const start=id*stride;
      let o=8*start;
      pd[o]=a;pd[o+1]=b;pd[o+2]=c;pd[o+3]=d;
      meta(start,matrix[0],matrix[1],0,pivot);

      o=8*(start+1);
      pd[o]=e;pd[o+1]=f;pd[o+2]=xy[0];pd[o+3]=xy[1];
      meta(start+1,matrix[0],matrix[1],1,pivot);

      o=8*(start+2);
      pd[o]=p.alpha??1;pd[o+1]=kind;pd[o+2]=stops;pd[o+3]=count;
      meta(start+2,alpha[0],alpha[1],0,0);

      o=8*(start+3);
      if(kind){
        const gc=paint.coords;
        pd[o]=gc[0];pd[o+1]=gc[1];pd[o+2]=gc[2];pd[o+3]=gc[3];
      }
      meta(start+3,gradient[0],gradient[1],0,0);

      if(kind===2){
        o=8*(start+4);
        pd[o]=paint.coords[4];pd[o+1]=paint.coords[5];
        meta(start+4,gradient[0],gradient[1],1,0);
      }
      if(!kind){
        writeRgba(pd,8*(start+5),paint);
        meta(start+5,tint[0],tint[1],0,0);
      }
      for(let j=0;j<count;j++){
        const si=stops+j*2;
        writeRgba(pd,8*si,paint.stops[j][1]);
        meta(si,tint[0],tint[1],j,0);
        pd[8*(si+1)]=paint.stops[j][0];
      }
      const bend=bends[g.bend];
      let ox,oy,u,v,len;
      if(bend){
        [ox,oy]=bend.origin;u=bend.tip[0]-ox;v=bend.tip[1]-oy;len=u*u+v*v;
        o=8*(start+6);
        pd[o]=d/det;pd[o+1]=-b/det;pd[o+2]=-c/det;pd[o+3]=a/det;
        meta(start+6,bend.scale[0],bend.scale[1],bend.cross??0,bindings.length+g.bend+1);
      }
      // The unused material components store path-wide addressing data.
      // Translation.zw holds the morph link interval. Gradient1.z is the
      // first control point, from which the GPU computes the local index.
      const first=points.alloc(p.xy.length/2);
      pd[8*(start+4)+2]=first;
      offsets[id]=first;
      const pts=points.data,pxy=p.xy;
      let po=4*first;
      for(let j=0;j<pxy.length;j+=2){
        const x=pxy[j],y=pxy[j+1];
        let weight=0;
        if(bend){
          const t=Math.max(0,Math.min(1,((a*x+c*y+e-ox)*u+(b*x+d*y+f-oy)*v)/len));
          weight=t*t*(3-2*t);
        }
        pts[po]=x;pts[po+1]=y;pts[po+2]=id;pts[po+3]=weight;
        po+=4;
      }
    }
    return {offsets,...drivers(model.rig),links:links.finish(),ints:ints.finish(),
      floats:floats.finish(),props:props.finish(),points:points.finish()};
  }

  // The GPU evaluates each curve sample from its deformed controls.
  // Positions on straight segments are direct references to the original path.
  function contours(p,first){
    const m=p.matrix||identity;
    const scale=Math.max(Math.hypot(m[0],m[1]),Math.hypot(m[2],m[3]));
    const rings=[];
    const ops=p.op,q=p.xy;
    let index=0,ring;
    for(let oi=0;oi<ops.length;oi++){
      const c=ops.charCodeAt(oi);
      if(c===77){
        ring={vertices:[],closed:false};rings.push(ring);
      }else if(c===90){
        ring.closed=true;continue;
      }
      const n=c===81?2:c===67?3:1;
      if(n>1){
        let curvature=0;
        for(let k=0;k<n-1;k++){
          const j=2*(index+k);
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
    const ringCache=new Array(paths.length);
    const result=[];
    let stack=[];
    function add(id,depth,mask){
      const path=paths[id];
      let rings=ringCache[id];
      if(!rings)ringCache[id]=rings=contours(path,offsets[id]);
      result.push({id,mask,depth,width:path.width||0,rings});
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
      drivers:bindings.map(({input,gain=1,keys})=>({
        input,gain,
        keys:Float64Array.from(keys,k=>k[0]),
        empty:Uint8Array.from(keys,([,rows])=>rows.length?0:1)
      })),
      bendDrivers:bends.map(({x,y})=>({x,y})),
      pivotDrivers:rotations.map(({input,degrees,pivot})=>({input,scale:degrees*Math.PI/180,pivot}))
    };
  }
  function inputs({drivers,bendDrivers,pivotDrivers}){
    const data=new Float32Array(Math.max(1,drivers.length+bendDrivers.length+pivotDrivers.length)*4);
    const hints=new Int32Array(drivers.length);
    let cachedIndexOf=null,drvInIdx=null,drvGainIdx=null,drvGainConst=null,bendIdx=null,pivotIdx=null;
    let lastActor=null,lastRev=-1;

    function bindIndices(indexOf){
      cachedIndexOf=indexOf;
      drvInIdx=new Int32Array(drivers.length);
      drvGainIdx=new Int32Array(drivers.length);
      drvGainConst=new Float64Array(drivers.length);
      for(let d=0;d<drivers.length;d++){
        const {input,gain}=drivers[d];
        drvInIdx[d]=indexOf.get(input);
        if(typeof gain==='number'){drvGainIdx[d]=-1;drvGainConst[d]=gain;}
        else{drvGainIdx[d]=indexOf.get(gain);drvGainConst[d]=0;}
      }
      bendIdx=new Int32Array(bendDrivers.length*2);
      for(let b=0;b<bendDrivers.length;b++){
        bendIdx[b*2]=indexOf.get(bendDrivers[b].x);
        bendIdx[b*2+1]=indexOf.get(bendDrivers[b].y);
      }
      pivotIdx=new Int32Array(pivotDrivers.length);
      for(let p=0;p<pivotDrivers.length;p++)pivotIdx[p]=indexOf.get(pivotDrivers[p].input);
    }

    function writeDriver(d,x,strength,i){
      const {keys,empty}=drivers[d];
      const last=keys.length-1;
      let lo=0,hi=last;
      if(x<=keys[0])hi=0;
      else if(x>=keys[last])lo=last;
      else{
        lo=hints[d];
        if(lo<0||lo>=last||x<keys[lo]||x>=keys[lo+1]){
          lo=0;
          while(hi-lo>1){
            const mid=(hi+lo)>>1;
            if(keys[mid]<=x)lo=mid;else hi=mid;
          }
          hints[d]=lo;
        }
        hi=lo+1;
      }
      const t=hi===lo?0:(x-keys[lo])/(keys[hi]-keys[lo]);
      data[i]=lo;data[i+1]=hi;
      data[i+2]=empty&&empty[lo]?0:(1-t)*strength;
      data[i+3]=empty&&empty[hi]?0:t*strength;
    }

    function update(params){
      lastActor=null;lastRev=-1;
      let i=0;
      for(let d=0;d<drivers.length;d++){
        const {input,gain}=drivers[d];
        writeDriver(d,params[input],typeof gain==='number'?gain:params[gain],i);
        i+=4;
      }
      for(let b=0;b<bendDrivers.length;b++){
        const {x,y}=bendDrivers[b];
        data[i]=params[x];data[i+1]=params[y];i+=4;
      }
      for(let p=0;p<pivotDrivers.length;p++){
        const {input,scale,pivot}=pivotDrivers[p];
        data[i]=params[input]*scale;data[i+1]=pivot[0];data[i+2]=pivot[1];i+=4;
      }
      return data;
    }

    function updateActor(actor){
      const raw=actor&&actor[RAW];
      if(!raw)return update(actor.state().parameters);
      if(lastActor===actor&&lastRev===raw.revision)return data;
      if(cachedIndexOf!==raw.indexOf)bindIndices(raw.indexOf);
      lastActor=actor;lastRev=raw.revision;
      const vals=raw.values;
      let i=0;
      for(let d=0;d<drivers.length;d++){
        const gIdx=drvGainIdx[d];
        writeDriver(d,vals[drvInIdx[d]],gIdx<0?drvGainConst[d]:vals[gIdx],i);
        i+=4;
      }
      for(let b=0;b<bendDrivers.length;b++){
        data[i]=vals[bendIdx[b*2]];data[i+1]=vals[bendIdx[b*2+1]];i+=4;
      }
      for(let p=0;p<pivotDrivers.length;p++){
        const {scale,pivot}=pivotDrivers[p];
        data[i]=vals[pivotIdx[p]]*scale;data[i+1]=pivot[0];data[i+2]=pivot[1];i+=4;
      }
      return data;
    }

    return {data,update,updateActor};
  }
  return {channels,commands,inputs,drivers,stride,table};
})();
if(typeof module==='object')module.exports=PathRigGPUModel;
