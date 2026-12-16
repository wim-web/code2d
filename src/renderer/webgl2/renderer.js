// GPU-resident renderer. The host supplies signal values and the camera.
// Both renderers consume the same GPU-computed control points and materials.
'use strict';
function PathRigGL(canvas,model,options={}){
  const {width,height,paths}=model.art;
  const {stride}=PathRigGLModel;
  const g=canvas.getContext('webgl2',{depth:false,stencil:false,antialias:false,
    alpha:true,premultipliedAlpha:true,preserveDrawingBuffer:!!options.preserve});
  if(!g)throw Error('WebGL2 unavailable');
  const release=[],stats={staticBytes:0,targetBytes:0,frames:0,drawCalls:0};
  const max=g.getParameter(g.MAX_TEXTURE_SIZE);
  const floatTargets=!!g.getExtension('EXT_color_buffer_float');
  const data=PathRigGLModel.channels(model);
  const offsets=data.offsets;
  const input=PathRigGLModel.inputs(data);
  stats.driverBytes=input.data.byteLength;
  if(stats.driverBytes>g.getParameter(g.MAX_UNIFORM_BLOCK_SIZE))throw Error('Driver table too large');
  function create(type){
    const item=g['create'+type]();
    if(!item)throw Error('WebGL allocation failed: '+type);
    release.push(()=>g['delete'+type](item));
    return item;
  }
  function dispose(){while(release.length)release.pop()()}
  function check(label){
    const err=g.getError();
    if(err!==g.NO_ERROR||g.isContextLost())throw Error('WebGL '+label+' (0x'+err.toString(16)+')');
  }
  const precision='precision highp float;\nprecision highp int;\n';
  function program(vertex,fragment,samplers={}){
    const p=create('Program');
    function attach(type,src){
      const shader=g.createShader(type);
      g.shaderSource(shader,'#version 300 es\n'+src);
      g.compileShader(shader);
      if(!g.getShaderParameter(shader,g.COMPILE_STATUS)){
        const log=g.getShaderInfoLog(shader);g.deleteShader(shader);throw Error(log);
      }
      g.attachShader(p,shader);g.deleteShader(shader);
    }
    attach(g.VERTEX_SHADER,precision+vertex);
    attach(g.FRAGMENT_SHADER,fragment.startsWith('#extension')?fragment:precision+fragment);
    g.linkProgram(p);
    if(!g.getProgramParameter(p,g.LINK_STATUS))throw Error(g.getProgramInfoLog(p));
    g.useProgram(p);
    for(const [name,unit] of Object.entries(samplers))g.uniform1i(g.getUniformLocation(p,name),unit);
    const block=g.getUniformBlockIndex(p,'Drivers');
    if(block!==g.INVALID_INDEX)g.uniformBlockBinding(p,block,0);
    return p;
  }
  function vertexArray(array,sizes,indices){
    const vao=create('VertexArray');
    g.bindVertexArray(vao);
    const bytes=sizes.reduce((a,b)=>a+b)*4;
    g.bindBuffer(g.ARRAY_BUFFER,create('Buffer'));
    g.bufferData(g.ARRAY_BUFFER,array,g.STATIC_DRAW);stats.staticBytes+=array.byteLength;
    let pos=0;
    sizes.forEach((n,loc)=>{
      g.enableVertexAttribArray(loc);
      g.vertexAttribPointer(loc,n,g.FLOAT,false,bytes,pos);
      pos+=n*4;
    });
    if(indices){
      g.bindBuffer(g.ELEMENT_ARRAY_BUFFER,create('Buffer'));
      g.bufferData(g.ELEMENT_ARRAY_BUFFER,indices,g.STATIC_DRAW);stats.staticBytes+=indices.byteLength;
    }
    return vao;
  }
  function texture(unit,internal,w,h){
    if(w>max||h>max)throw Error('Texture exceeds WebGL2 limits');
    const tex=create('Texture');
    g.activeTexture(g.TEXTURE0+unit);g.bindTexture(g.TEXTURE_2D,tex);
    g.texStorage2D(g.TEXTURE_2D,1,internal,w,h);
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MIN_FILTER,g.NEAREST);
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MAG_FILTER,g.NEAREST);
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_WRAP_S,g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_WRAP_T,g.CLAMP_TO_EDGE);
    return tex;
  }
  function upload(unit,internal,format,type,array,lanes){
    const w=2048,h=Math.max(1,Math.ceil(array.length/lanes/w));
    texture(unit,internal,w,h);
    const full=Math.floor(array.length/lanes/w);
    if(full)g.texSubImage2D(g.TEXTURE_2D,0,0,0,w,full,format,type,array);
    const last=array.length/lanes-full*w;
    if(last)g.texSubImage2D(g.TEXTURE_2D,0,0,full,last,1,format,type,array,full*w*lanes);
    stats.staticBytes+=w*h*lanes*array.BYTES_PER_ELEMENT;
  }
  const readGLSL=`
    uniform highp ${floatTargets?'sampler2D':'usampler2D'} materials;
    uniform highp ${floatTargets?'sampler2D':'usampler2D'} controls;
    const int stride=${stride};
    ivec2 at(int i){return ivec2(i&1023,i>>10);}
    vec4 prop(int i){return ${floatTargets?'':'uintBitsToFloat'}(texelFetch(materials,at(i),0));}
    vec4 point(int i){return ${floatTargets?'':'uintBitsToFloat'}(texelFetch(controls,at(i),0));}
    vec2 transform(vec4 m,vec2 v){return mat2(m.xy,m.zw)*v;}
  `;
  const morphGLSL=`
    layout(location=0) in vec4 rest;
    layout(location=1) in vec4 descriptor;
    vec4 info;
    layout(std140) uniform Drivers {vec4 drive[${input.data.length/4}];};
    uniform highp isampler2D links;
    uniform highp isampler2D packedXY;
    uniform highp sampler2D deltas;
    uniform vec2 targetScale;
    flat out vec4 value;
    ivec2 uv(int i){return ivec2(i&2047,i>>11);}
    ivec2 entry(int i){return texelFetch(links,uv(i),0).rg;}
    vec4 delta(int index,bool xy){
      ivec2 p=entry(index);
      if(p.x<0)return vec4(0);
      int offset=int(info.z);
      if(p.y!=0){
        ivec2 d=texelFetch(packedXY,uv(p.x+offset),0).rg;
        return vec4(vec2(d)*(p.y==1?1./64.:1./16384.),0,0);
      }
      vec4 d=texelFetch(deltas,uv(p.x+(xy?offset/2:offset)),0);
      return xy?vec4((offset&1)==0?d.xy:d.zw,0,0):d;
    }
    vec4 morph(bool xy){
      vec4 sum=vec4(0);
      for(int i=0;i<int(info.y);i++){
        ivec2 link=entry(int(info.x)+i);
        vec4 driver=drive[link.x];
        if(driver.z!=0.)sum+=driver.z*delta(link.y+int(driver.x),xy);
        if(driver.w!=0.)sum+=driver.w*delta(link.y+int(driver.y),xy);
      }
      return rest+sum;
    }
    void emit(vec4 v){
      gl_Position=vec4((vec2(at(gl_VertexID))+.5)*targetScale-1.,0.,1.);
      gl_PointSize=1.;
      value=v;
    }
  `;
  const propertiesGLSL=`
    void main(){
      info=descriptor;
      if(gl_VertexID<${paths.length*stride}&&gl_VertexID%stride==6){
        vec2 offset=vec2(0);
        if(info.w>0.){
          vec2 v=drive[int(info.w)-1].xy;
          vec2 b=info.xy*tanh(vec2(1.43,1.35)*(v+info.z*vec2(v.y,-v.x)));
          offset=transform(rest,b);
        }
        emit(vec4(offset,0,0));
      }else{
        vec4 v=morph(false);
        if(info.w>0.){
          vec4 driver=drive[int(info.w)-1];
          float c=cos(driver.x),s=sin(driver.x);
          mat2 turn=mat2(c,s,-s,c);
          if(info.z==0.)v=vec4(turn*v.xy,turn*v.zw);
          else v.xy=driver.yz+turn*(v.xy-driver.yz);
        }
        emit(v);
      }
    }
  `;
  const pointsGLSL=`
    void main(){
      int base=int(rest.z)*stride;
      vec4 translation=prop(base+1);
      info=vec4(translation.zw,float(gl_VertexID)-prop(base+4).z,0);
      vec2 p=morph(true).xy;
      if(rest.w!=0.)p+=rest.w*prop(base+6).xy;
      vec2 world=transform(prop(base),p)+translation.xy;
      emit(vec4(world,p));
    }
  `;
  const outputGLSL=`
    flat in vec4 value;
    out ${floatTargets?'vec4':'uvec4'} outputData;
    void main(){outputData=${floatTargets?'value':'floatBitsToUint(value)'};}
  `;
  function pass(array,unit,code,geometry=false,rgOnly=false){
    const n=array.length/(geometry?4:8),w=1024,h=Math.ceil(n/w);
    const internal=rgOnly?(floatTargets?g.RG32F:g.RG32UI):(floatTargets?g.RGBA32F:g.RGBA32UI);
    const tex=texture(unit,internal,w,h);
    stats.targetBytes+=w*h*(rgOnly?8:16);
    const fb=create('Framebuffer');
    g.bindFramebuffer(g.FRAMEBUFFER,fb);
    g.framebufferTexture2D(g.FRAMEBUFFER,g.COLOR_ATTACHMENT0,g.TEXTURE_2D,tex,0);
    if(g.checkFramebufferStatus(g.FRAMEBUFFER)!==g.FRAMEBUFFER_COMPLETE)throw Error('GPU data target incomplete');
    const vao=vertexArray(array,geometry?[4]:[4,4]);
    const outGLSL=rgOnly?`
      flat in vec4 value;
      out ${floatTargets?'vec2':'uvec2'} outputData;
      void main(){outputData=${floatTargets?'value.xy':'floatBitsToUint(value.xy)'};}
    `:outputGLSL;
    const shader=program(readGLSL+morphGLSL+code,outGLSL,{links:0,packedXY:1,deltas:2,materials:3});
    g.uniform2f(g.getUniformLocation(shader,'targetScale'),2/w,2/h);
    function run(){
      g.bindFramebuffer(g.FRAMEBUFFER,fb);
      g.viewport(0,0,w,h);
      g.useProgram(shader);g.bindVertexArray(vao);
      g.drawArrays(g.POINTS,0,n);
    }
    let full=null;
    function inspect(){
      if(rgOnly){
        if(!full){
          const fTex=texture(8,floatTargets?g.RGBA32F:g.RGBA32UI,w,h);
          const fFb=create('Framebuffer');
          g.bindFramebuffer(g.FRAMEBUFFER,fFb);
          g.framebufferTexture2D(g.FRAMEBUFFER,g.COLOR_ATTACHMENT0,g.TEXTURE_2D,fTex,0);
          const fShader=program(readGLSL+morphGLSL+code,outputGLSL,{links:0,packedXY:1,deltas:2,materials:3});
          g.uniform2f(g.getUniformLocation(fShader,'targetScale'),2/w,2/h);
          full={fb:fFb,shader:fShader};
        }
        g.bindFramebuffer(g.FRAMEBUFFER,full.fb);
        g.viewport(0,0,w,h);
        g.useProgram(full.shader);g.bindVertexArray(vao);
        g.drawArrays(g.POINTS,0,n);
      }
      const out=floatTargets?new Float32Array(w*h*4):new Uint32Array(w*h*4);
      g.bindFramebuffer(g.FRAMEBUFFER,rgOnly?full.fb:fb);
      g.readPixels(0,0,w,h,floatTargets?g.RGBA:g.RGBA_INTEGER,floatTargets?g.FLOAT:g.UNSIGNED_INT,out);
      g.bindFramebuffer(g.FRAMEBUFFER,null);check('inspection');
      return new Float32Array(out.buffer,0,n*4);
    }
    return {run,inspect,rgOnly};
  }

  const sampleGLSL=`
    // The descriptor for a straight vertex points directly to its control.
    // For curves, the second field encodes the degree plus 0 < t < 1.
    vec4 evaluate(vec2 ref){
      int i=int(ref.x);
      vec4 a=point(i);
      if(ref.y==0.)return a;
      float t=fract(ref.y),s=1.-t;
      vec4 b=point(i+1),c=point(i+2);
      if(ref.y<3.)return s*s*a+2.*s*t*b+t*t*c;
      return s*s*s*a+3.*s*t*(s*b+t*c)+t*t*t*point(i+3);
    }
  `;
  const paintGLSL=`
    // Gradient positions are in path-local space.
    vec4 colorAt(int base,vec4 header,vec2 p){
      vec4 color;
      if(header.y==0.)color=floor(prop(base+5)+.5);
      else{
        vec4 q=prop(base+3);
        vec2 x=p-q.xy;
        float t=0.;
        if(header.y==1.){
          vec2 v=q.zw-q.xy;
          float len=dot(v,v);
          if(len==0.)return vec4(0.);
          t=dot(x,v)/len;
        }else{
          vec2 end=prop(base+4).xy;
          vec2 v=vec2(q.w,end.x)-q.xy;
          float r=max(q.z,0.),dr=max(end.y,0.)-r;
          float a=dot(v,v)-dr*dr,b=dot(x,v)+r*dr,c=dot(x,x)-r*r;
          float disc=b*b-a*c;
          if(disc<0.)return vec4(0.);
          if(abs(a)<1e-12){
            if(b==0.)return vec4(0.);
            t=c/(2.*b);
          }else{
            float d=sqrt(disc),lo=(b-d)/a,hi=(b+d)/a;
            t=max(lo,hi);
            if(r+dr*t<0.)t=min(lo,hi);
          }
          if(r+dr*t<0.)return vec4(0.);
        }
        int index=int(header.z);
        color=floor(prop(index)+.5);
        float start=prop(index+1).x;
        for(int i=1;i<int(header.w);i++){
          vec4 next=floor(prop(index+2*i)+.5);
          float end=prop(index+2*i+1).x;
          if(t<end){
            color=mix(color,next,clamp((t-start)/max(end-start,1e-12),0.,1.));
            break;
          }
          start=end;color=next;
        }
      }
      color=clamp(color,0.,255.)/255.;
      color.a*=clamp(header.x,0.,1.);
      return vec4(color.rgb*color.a,color.a);
    }
  `;
  let renderer,properties,controls,ubo;
  const pointCount=data.points.length/4,pathCount=paths.length;
  const helpers={g,onDispose:f=>release.push(f),create,program,texture,vertexArray,readGLSL,sampleGLSL,paintGLSL,stats,precision,check};
  try{
    ubo=create('Buffer');
    g.bindBufferBase(g.UNIFORM_BUFFER,0,ubo);
    g.bufferData(g.UNIFORM_BUFFER,stats.driverBytes,g.DYNAMIC_DRAW);
    upload(0,g.RG32I,g.RG_INTEGER,g.INT,data.links,2);
    upload(1,g.RG16I,g.RG_INTEGER,g.SHORT,data.ints,2);
    upload(2,g.RGBA32F,g.RGBA,g.FLOAT,data.floats,4);
    properties=pass(data.props,3,propertiesGLSL);
    const commands=PathRigGLModel.commands(paths,data.offsets);
    const backends={pls:PathRigPLS,atlas:PathRigAtlas,stencil:stencilRenderer};
    const forced=Object.hasOwn(backends,options.backend);
    const wantStencil=forced&&options.backend==='stencil';
    // Allocate controls before backend setup so backend fixedBytes includes it.
    // PLS and Atlas only read deformed world XY (RG32F = half VRAM & bandwidth).
    controls=pass(data.points,4,pointsGLSL,true,!wantStencil);
    for(const name of forced?[options.backend]:Object.keys(backends)){
      if(name==='stencil'&&controls.rgOnly){
        // Reallocate full RGBA32F controls only if falling back to stencil.
        controls=pass(data.points,4,pointsGLSL,true,false);
      }
      const mark=release.length,before={...stats};
      try{
        renderer=backends[name](helpers,commands,model,offsets);
        if(renderer){check(name+' setup');break}
      }catch(error){
        if(forced||name==='stencil'||g.isContextLost())throw error;
        while(release.length>mark)release.pop()();
        Object.assign(stats,before);
        console.warn('PathRig skipped '+name,error);
      }
    }
    if(!renderer)throw Error('Unavailable WebGL renderer '+options.backend);
    check('setup');
  }catch(e){dispose();throw e}
  function deform(drivers){
    g.disable(g.STENCIL_TEST);g.disable(g.BLEND);
    g.colorMask(true,true,true,true);
    g.bindBuffer(g.UNIFORM_BUFFER,ubo);
    g.bufferSubData(g.UNIFORM_BUFFER,0,drivers);
    properties.run();controls.run();
  }
  function drawInputs(drivers,view=[0,0,width,height]){
    const W=canvas.width,H=canvas.height,s=Math.min(W/view[2],H/view[3]);
    const tx=(W-view[2]*s)/2-view[0]*s,ty=(H-view[3]*s)/2-view[1]*s;
    deform(drivers);
    stats.drawCalls=2+renderer.draw(W,H,s,tx,ty);
    stats.frames++;
  }
  function draw(actor,view){drawInputs(input.update(actor.state().parameters),view)}
  function inspect(params){
    deform(input.update(params));
    return {materials:properties.inspect(),points:controls.inspect(),offsets};
  }
  function pixels(){
    const w=canvas.width,h=canvas.height,out=new Uint8ClampedArray(w*h*4),raw=new Uint8Array(out.length);
    g.bindFramebuffer(g.FRAMEBUFFER,null);
    g.readPixels(0,0,w,h,g.RGBA,g.UNSIGNED_BYTE,raw);
    check('readPixels');
    for(let y=0;y<h;y++)out.set(raw.subarray(y*w*4,(y+1)*w*4),(h-y-1)*w*4);
    for(let j=0;j<out.length;j+=4)if(out[j+3]&&out[j+3]!==255){
      for(let k=j;k<j+3;k++)out[k]=out[k]*255/out[j+3];
    }
    return out;
  }
  // No dynamic vertex buffer, CPU path extraction or pixel readback in draw().
  return {draw,drawInputs,inspect,pixels,dispose,stats};
}

// Portable WebGL2. Reserve the high three bits for the clip stack. Count
// front/back winding in the low bits, then consume each covered sample once.
function stencilRenderer({g,create,program,texture,vertexArray,readGLSL,sampleGLSL,paintGLSL,stats},commands){
  // Allocate MSAA only on the portable stencil path. The analytic renderer
  // computes its own pixel coverage and requires neither MSAA nor depth.
  const fb=create('Framebuffer'),color=create('Renderbuffer'),stencil=create('Renderbuffer');
  const samples=Math.min(4,g.getParameter(g.MAX_SAMPLES));
  let width=0,height=0;
  const fixedBytes=stats.targetBytes;
  function resize(w,h){
    for(const [buf,format,target] of [[color,g.RGBA8,g.COLOR_ATTACHMENT0],[stencil,g.DEPTH24_STENCIL8,g.DEPTH_STENCIL_ATTACHMENT]]){
      g.bindRenderbuffer(g.RENDERBUFFER,buf);
      g.renderbufferStorageMultisample(g.RENDERBUFFER,samples,format,w,h);
      g.framebufferRenderbuffer(g.FRAMEBUFFER,target,g.RENDERBUFFER,buf);
    }
    if(g.checkFramebufferStatus(g.FRAMEBUFFER)!==g.FRAMEBUFFER_COMPLETE)throw Error('MSAA target incomplete');
    width=w;height=h;stats.targetBytes=fixedBytes+samples*w*h*8;
  }
  const vs=readGLSL+sampleGLSL+`
    layout(location=0) in vec4 vertex;
    layout(location=1) in vec4 edge;
    uniform vec4 camera;
    flat out int base;
    out vec2 local;
    void main(){
      base=int(vertex.z)*stride;
      vec4 p=evaluate(vertex.xy);
      local=p.zw;
      if(vertex.w!=0.){
        vec2 v=evaluate(edge.xy).zw-local;
        vec2 axis=dot(v,v)>0.?normalize(v):vec2(1.,0.);
        vec2 offset=mat2(axis,vec2(-axis.y,axis.x))*edge.zw;
        local+=offset;
        p.xy+=transform(prop(base),offset);
      }
      gl_Position=vec4(camera.xy*p.xy+camera.zw,0,1);
    }
  `;
  const fs=readGLSL+paintGLSL+`
    flat in int base;
    in vec2 local;
    out vec4 pixel;
    void main(){
      vec4 h=prop(base+2);
      pixel=h.x<=.00001?vec4(0):colorAt(base,h,local);
    }
  `;
  const shader=program(vs,fs,{materials:3,controls:4});
  const camera=g.getUniformLocation(shader,'camera');
  const {table}=PathRigGLModel;
  const vertices=table(Float32Array,4),stroke=table(Float32Array,8);
  const indices=table(Uint32Array,1),strokeIndices=table(Uint32Array,1);
  const jobs=[];
  // A balanced signed triangulation cancels internal diagonals under any
  // deformation, and limits overdraw relative to a long triangle fan.
  function triangles(dst,first,last){
    if(last-first<2)return;
    const mid=(first+last)>>1;
    const i=dst.alloc(3);
    dst.data[i]=first;dst.data[i+1]=mid;dst.data[i+2]=last;
    triangles(dst,first,mid);triangles(dst,mid,last);
  }
  function capsule(id,start,end,r){
    const n=16,first=stroke.alloc(2*(n+1));
    for(let j=0;j<=n;j++){
      const t=Math.PI*(j/n+.5),x=r*Math.cos(t),y=r*Math.sin(t);
      stroke.data.set([...start,id,1,...end,x,y],(first+j)*8);
      stroke.data.set([...end,id,1,...start,x,y],(first+n+1+j)*8);
    }
    triangles(strokeIndices,first,first+2*n+1);
  }
  for(const {id,mask,depth,width,rings} of commands){
    const dst=width?strokeIndices:indices;
    const start=dst.alloc(0);
    for(const ring of rings){
      const v=ring.vertices;
      if(width){
        for(let i=1;i<v.length;i++)capsule(id,v[i-1],v[i],width/2);
        if(ring.closed)capsule(id,v.at(-1),v[0],width/2);
      }else{
        const first=vertices.alloc(v.length);
        for(let j=0;j<v.length;j++)vertices.data.set([v[j][0],v[j][1],id,0],(first+j)*4);
        triangles(indices,first,first+v.length-1);
      }
    }
    jobs.push({width,parents:((1<<depth)-1)<<5,bit:mask?32<<depth:0,
      count:dst.alloc(0)-start,offset:start*4});
  }
  const fills=vertexArray(vertices.finish(),[4],indices.finish());
  const strokes=stroke.alloc(0)?vertexArray(stroke.finish(),[4,4],strokeIndices.finish()):null;
  stats.backend='stencil';
  function draw(w,h,scale,x,y){
    g.bindFramebuffer(g.FRAMEBUFFER,fb);g.viewport(0,0,w,h);
    if(width!==w||height!==h)resize(w,h);
    g.stencilMask(255);g.clear(g.COLOR_BUFFER_BIT|g.STENCIL_BUFFER_BIT);
    g.useProgram(shader);
    g.uniform4f(camera,scale*2/w,-scale*2/h,2*x/w-1,1-2*y/h);
    g.enable(g.BLEND);g.blendFunc(g.ONE,g.ONE_MINUS_SRC_ALPHA);
    g.enable(g.STENCIL_TEST);
    let current;
    for(const {width,parents,bit,count,offset} of jobs){
      const vao=width?strokes:fills;
      if(current!==vao){g.bindVertexArray(vao);current=vao}
      if(bit){g.stencilMask(bit);g.clear(g.STENCIL_BUFFER_BIT)}
      g.colorMask(false,false,false,false);
      g.stencilMask(31);g.stencilFunc(g.EQUAL,parents|1,parents);
      if(width)g.stencilOp(g.KEEP,g.KEEP,g.REPLACE);
      else{
        g.stencilOpSeparate(g.FRONT,g.KEEP,g.KEEP,g.INCR_WRAP);
        g.stencilOpSeparate(g.BACK,g.KEEP,g.KEEP,g.DECR_WRAP);
      }
      g.drawElements(g.TRIANGLES,count,g.UNSIGNED_INT,offset);
      g.stencilMask(31|bit);
      g.stencilFunc(g.NOTEQUAL,bit,31);
      g.stencilOp(g.KEEP,g.KEEP,g.REPLACE);
      if(!bit)g.colorMask(true,true,true,true);
      g.drawElements(g.TRIANGLES,count,g.UNSIGNED_INT,offset);
    }
    g.bindFramebuffer(g.DRAW_FRAMEBUFFER,null);
    g.blitFramebuffer(0,0,w,h,0,0,w,h,g.COLOR_BUFFER_BIT,g.NEAREST);
    g.invalidateFramebuffer(g.READ_FRAMEBUFFER,[g.COLOR_ATTACHMENT0,g.DEPTH_STENCIL_ATTACHMENT]);
    g.bindFramebuffer(g.READ_FRAMEBUFFER,null);
    return 2*jobs.length;
  }
  return {draw};
}
