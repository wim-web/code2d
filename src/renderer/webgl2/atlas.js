'use strict';

// Bound both absolute position and span for every legal pose. Adjacent keys
// interpolate, so the largest excursion per binding suffices. Sum over
// bindings and include the full bend range. The current tight screen bounds
// are evaluated separately on the GPU. No position readback is required.
function pathRigBounds(model){
 const {art:{paths},rig}=model;
 const bounds=new Map(Object.entries(rig.parameters).map(([i,p])=>[i,Math.max(Math.abs(p.min),Math.abs(p.max))]));
 for(const s of rig.signals||[]){
   const sum=s.inputs.map((k,j)=>bounds.get(k)*Math.abs(s.weights?.[j]??1));
   const range=(s.op==='sum'?sum.reduce((a,b)=>a+b):s.op==='product'?sum.reduce((a,b)=>a*b):Infinity)+Math.abs(s.offset??0);
   bounds.set(s.id,Number.isFinite(s.min)&&Number.isFinite(s.max)?Math.max(Math.abs(s.min),Math.abs(s.max)):range);
 }
 const ext=paths.map(({xy,width=0,matrix=[1,0,0,1,0,0]})=>{
   const min=[Infinity,Infinity],max=[-Infinity,-Infinity];
   for(let j=0;j<xy.length;j++){
     min[j%2]=Math.min(min[j%2],xy[j]-width/2);
     max[j%2]=Math.max(max[j%2],xy[j]+width/2);
   }
   return {min,max,span:max.map((x,i)=>x-min[i]),dm:[0,0,0,0,0,0],matrix}
 });
 const index=new Map(paths.map((p,i)=>[p.id,i]));
 for(const {gain=1,keys}of rig.bindings||[]){
   const G=typeof gain==='string'?bounds.get(gain):Math.abs(gain);
   const layer=new Map();
   for(const [,rows]of keys)for(const [id,k,d,f=0,u=1]of rows){
     if(k!=='xy'&&k!=='matrix')continue;
     const i=index.get(id);
     if(!layer.has(i))layer.set(i,new Float64Array(10));
     const add=layer.get(i);
     if(k==='xy'){
       const full=f===0&&d.length===paths[i].xy.length;
       let xlo=full?Infinity:0,ylo=xlo,xhi=-xlo,yhi=xhi;
       for(let j=0;j<d.length;j++){
        const v=Math.fround(d[j]*u);
        if((j+f)%2){ylo=Math.min(ylo,v);yhi=Math.max(yhi,v)}
        else{xlo=Math.min(xlo,v);xhi=Math.max(xhi,v)}
       }
       add[0]=Math.max(add[0],G*Math.max(-xlo,xhi));add[1]=Math.max(add[1],G*Math.max(-ylo,yhi));
       add[2]=Math.max(add[2],G*(xhi-xlo));add[3]=Math.max(add[3],G*(yhi-ylo));
     }else{
       for(let j=0;j<d.length;j++)add[4+j+f]=Math.max(add[4+j+f],G*Math.abs(Math.fround(d[j]*u)));
     }
   }
   for(const [i,add] of layer){
     const {span,min,max,dm}=ext[i];
     for(let j=0;j<2;j++){min[j]-=add[j];max[j]+=add[j];span[j]+=add[j+2];}
     for(let j=0;j<6;j++)dm[j]+=add[j+4];
   }
 }
 for(const bend of rig.bends||[])for(let id of bend.targets){
   const i=index.get(id),{matrix:[a,b,c,d],span,min,max}=ext[i],det=Math.abs(a*d-b*c),[x,y]=bend.scale;
   const limit=[(Math.abs(d*x)+Math.abs(c*y))/det,(Math.abs(b*x)+Math.abs(a*y))/det];
   for(let j=0;j<2;j++){span[j]+=limit[j];min[j]-=limit[j];max[j]+=limit[j]}
 }
 for(const r of rig.rotations||[])for(let id of r.targets)ext[index.get(id)].rotate=true;
 return ext.map(({matrix:m,span,min,max,dm,rotate})=>{
   const w=(Math.abs(m[0])+dm[0])*span[0]+(Math.abs(m[2])+dm[2])*span[1];
   const h=(Math.abs(m[1])+dm[1])*span[0]+(Math.abs(m[3])+dm[3])*span[1];
   const bound=[];
   for(let j=0;j<2;j++){
     let l=m[4+j]-dm[4+j],r=m[4+j]+dm[4+j];
     for(let k=0;k<2;k++){
       const a=m[j+2*k],d=dm[j+2*k],terms=[(a-d)*min[k],(a-d)*max[k],(a+d)*min[k],(a+d)*max[k]];
       l+=Math.min(...terms);r+=Math.max(...terms)
     }
     bound.push(l,r);
   }
   // An unbounded spring gain cannot be culled. Reserve a full viewport.
   if(![w,h,...bound].every(Number.isFinite))return [Infinity,Infinity,-Infinity,Infinity,-Infinity,Infinity];
   return rotate?[w+h,w+h,-Infinity,Infinity,-Infinity,Infinity]:[w,h,...bound];
 });
}

// Alternative to coherent PLS: several paths accumulate coverage in disjoint
// rectangles of a scratch texture. Composite their quads in painter order.
function PathRigAtlas(h,commands,model,offsets){
  const {g,create,program,vertexArray,texture,readGLSL,paintGLSL,stats,check}=h;
  if(!(g.getExtension('EXT_color_buffer_float')||g.getExtension('EXT_color_buffer_half_float')))return null;
  // Five 16-bit layout entries per path, including up to three masks.
  if(model.art.paths.length*5>65535||g.getParameter(g.MAX_TEXTURE_SIZE)<4096)return null;
  const bounds=pathRigBounds(model);
  const {vs,coverage,common,buffer,ranges}=PathRigEdges(h,commands,model,offsets,true);
  const n=bounds.length,rows=Math.ceil(n/1024);
  const boxes=texture(5,g.RGBA16UI,1024,rows);
  const layoutRows=Math.ceil(5*n/1024);
  const tiles=texture(6,g.RGBA16UI,1024,layoutRows);
  const layout=new Uint16Array(4096*layoutRows);
  const boxFB=create('Framebuffer'),atlasFB=create('Framebuffer');
  g.bindFramebuffer(g.FRAMEBUFFER,boxFB);
  g.framebufferTexture2D(g.FRAMEBUFFER,g.COLOR_ATTACHMENT0,g.TEXTURE_2D,boxes,0);
  const vertices=new Float32Array(4*n);
  for(let i=0;i<n;i++)vertices.set([offsets[i],model.art.paths[i].xy.length/2,model.art.paths[i].width??0,model.art.paths[i].mask?1:0],4*i);
  const boxVAO=vertexArray(vertices,[4]);
  const boxShader=program(readGLSL+common+`
    layout(location=0) in vec4 path;
    uniform vec2 size;
    flat out uvec4 bounds;
    void main(){
      int id=gl_VertexID,start=int(path.x);
      if(path.w==0.&&prop(id*stride+2).x<=.00001){
        bounds=uvec4(0u);
      }else{
        vec2 lo=size,hi=vec2(0);
        for(int j=0;j<int(path.y);j++){
          vec2 p=project(point(start+j).xy);
          lo=min(lo,p);hi=max(hi,p);
        }
        vec2 pad=vec2(.01);
        if(path.z>0.){
          vec4 m=prop(id*stride);
          pad+=.5*path.z*camera.x*vec2(length(m.xz),length(m.yw))+.5;
        }
        bounds=uvec4(clamp(floor(lo-pad),vec2(0),size),clamp(ceil(hi+pad),vec2(0),size));
      }
      gl_Position=vec4((vec2(at(id))+.5)*vec2(2./1024.,2./${rows}.)-1.,0.,1.);
      gl_PointSize=1.;
    }
  `,`
    flat in uvec4 bounds;
    layout(location=0) out uvec4 box;
    void main(){box=bounds;}
  `,{controls:4,materials:3});
  const paint=program(vs,readGLSL+common+coverage+`
    flat in vec2 displacement;
    out vec4 result;
    void main(){
      vec2 p=gl_FragCoord.xy+displacement;
      result=vec4(sweep.y==2.?stroke(p):area(p),0,0,0);
    }
  `,{materials:3,controls:4,boxes:5,tiles:6});
  const cover=program(readGLSL+`
    uniform highp usampler2D boxes,tiles;
    uniform vec2 clipScale;
    uniform int start;
    flat out int base;
    flat out ivec2 offset;
    void main(){
      int i=gl_InstanceID+start;
      vec4 tile=vec4(texelFetch(tiles,at(i),0));
      vec4 box=vec4(texelFetch(boxes,at(i),0));
      base=i*stride;
      if(tile.z<=0.||tile.w<=0.||box.z<=box.x||box.w<=box.y||prop(base+2).x<=.00001){
        offset=ivec2(0);
        gl_Position=vec4(2.,2.,0.,1.);
        return;
      }
      offset=ivec2(tile.xy-box.xy);
      vec2 pos=box.xy+vec2(gl_VertexID&1,gl_VertexID>>1)*min(box.zw-box.xy,tile.zw);
      gl_Position=vec4(pos*clipScale-1.,0,1);
    }
  `,readGLSL+paintGLSL+common+`
    uniform highp sampler2D atlas;
    uniform highp usampler2D boxes,tiles;
    flat in int base;
    flat in ivec2 offset;
    out vec4 pixel;
    void main(){
      ivec2 xy=ivec2(gl_FragCoord.xy);
      float alpha=min(1.,abs(texelFetch(atlas,xy+offset,0).r));
      if(alpha<=.00001)discard;
      uvec3 clips=texelFetch(tiles,at(${n}+base/stride),0).xyz;
      for(int i=0;i<3;i++){
        if(clips[i]==0u)break;
        ivec4 slot=ivec4(texelFetch(tiles,at(int(clips[i])),0));
        ivec4 box=ivec4(texelFetch(boxes,at(slot.z),0));
        if(any(lessThan(xy,box.xy))||any(greaterThanEqual(xy,box.zw)))discard;
        alpha*=min(1.,abs(texelFetch(atlas,xy+slot.xy-box.xy,0).r));
      }
      if(alpha<=.00001)discard;
      vec4 header=prop(base+2);
      if(header.x<=.00001)discard;
      vec2 local=vec2(0.);
      if(header.y!=0.){
        vec2 world=(vec2(gl_FragCoord.x,camera.w-gl_FragCoord.y)-camera.yz)/camera.x;
        vec4 m=prop(base);
        local=mat2(m.w,-m.y,-m.z,m.x)*(world-prop(base+1).xy)/(m.x*m.w-m.y*m.z);
      }
      pixel=colorAt(base,header,local)*alpha;
    }
  `,{materials:3,boxes:5,tiles:6,atlas:7});
  const cameras=[boxShader,paint,cover].map(p=>g.getUniformLocation(p,'camera'));
  const size=g.getUniformLocation(boxShader,'size');
  const maskSlot=g.getUniformLocation(paint,'maskSlot'),mapScale=g.getUniformLocation(paint,'clipScale');
  const screenScale=g.getUniformLocation(cover,'clipScale');
  const base=g.getUniformLocation(cover,'start');
  const fixedBytes=stats.targetBytes+8*1024*(rows+layoutRows);
  let atlas,w=0,height=0,extent=0,previous=null;
  const pages=[];
  function clearPages(){
    while(pages.length)for(const run of pages.pop().runs)g.deleteVertexArray(run.vao);
  }
  h.onDispose(()=>{clearPages();g.deleteTexture(atlas)});
  function resize(W,H){
    g.deleteTexture(atlas);
    w=W;height=H;
    // Larger scratch atlas drastically cuts page flushes & FBO switches on zoom.
    extent=Math.min(g.getParameter(g.MAX_TEXTURE_SIZE),Math.max(4096,2*W,2*H));
    if(extent<Math.max(2*W,2*H))throw Error('Atlas too large');
    g.activeTexture(g.TEXTURE7);
    atlas=g.createTexture();g.bindTexture(g.TEXTURE_2D,atlas);
    g.texStorage2D(g.TEXTURE_2D,1,g.R16F,extent,extent);
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MIN_FILTER,g.NEAREST);
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MAG_FILTER,g.NEAREST);
    g.bindFramebuffer(g.FRAMEBUFFER,atlasFB);
    g.framebufferTexture2D(g.FRAMEBUFFER,g.COLOR_ATTACHMENT0,g.TEXTURE_2D,atlas,0);
    if(g.checkFramebufferStatus(g.FRAMEBUFFER)!==g.FRAMEBUFFER_COMPLETE)throw Error('Atlas target incomplete');
    stats.targetBytes=fixedBytes+2*extent**2;
  }
  // Repack only when the camera or viewport changes. A page contains a
  // consecutive range of paints and a single copy of each required mask.
  // The texture is at least two viewports wide and high, so one shape and
  // all three masks are guaranteed to fit on a fresh page.
  function pack(s,x,y){
    clearPages();layout.fill(0);
    const sizes=bounds.map(([width,h,l,right,t,bottom])=>{
      const sw=Math.min(w,Math.ceil(right*s+x)+2)-Math.max(0,Math.floor(l*s+x)-2);
      const sh=Math.min(height,Math.ceil(bottom*s+y)+2)-Math.max(0,Math.floor(t*s+y)-2);
      return [Math.min(sw,Math.ceil(width*s)+3),Math.min(sh,Math.ceil(h*s)+3)];
    });
    let maskBase=n*2,page,tx,ty,row;
    function begin(id){
      page={runs:[],first:id,slots:new Map(),usedW:0,usedH:0};
      pages.push(page);tx=ty=row=0;
    }
    function run(r,slotX=-1,slotY=-1){
      const prev=page.runs.at(-1);
      if(prev&&slotX<0&&prev.slotX<0&&prev.line===r.line&&prev.end===r.firstEdge){
        prev.end=r.lastEdge;return;
      }
      const item=g.createVertexArray();g.bindVertexArray(item);
      for(let j=0;j<4;j++){
        g.enableVertexAttribArray(j);
        g.vertexAttribPointer(j,j===2?2:4,g.FLOAT,false,56,r.firstEdge*56+(j===3?40:16*j));
        g.vertexAttribDivisor(j,1);
      }
      page.runs.push({vao:item,first:r.firstEdge,end:r.lastEdge,line:r.line,slotX,slotY});
    }
    function place(r,stack){
      const offsets=[];
      for(const shape of [...stack,r]){
        if(page.slots.has(shape.id))continue;
        const [width,h]=sizes[shape.id];
        if(tx+width>extent){tx=0;ty+=row;row=0}
        if(ty+h>extent)return false;
        offsets.push([shape,tx,ty,width,h]);tx+=width;row=Math.max(row,h);
      }
      for(const [shape,l,t,width,h] of offsets){
        page.usedW=Math.max(page.usedW,l+width);
        page.usedH=Math.max(page.usedH,t+h);
        if(shape.mask){
          page.slots.set(shape.id,maskBase);
          layout.set([l,t,shape.id,0],maskBase++*4);
          run(shape,l,t);
        }else{
          layout.set([l,t,width,h],shape.id*4);
          layout.set(stack.map(m=>page.slots.get(m.id)),(n+shape.id)*4);
          run(shape);
        }
      }
      page.count=r.id-page.first+1;
      return true;
    }
    g.bindBuffer(g.ARRAY_BUFFER,buffer);
    const stack=[];
    for(const r of ranges){
      stack.length=r.depth;
      if(r.mask){stack.push(r);continue}
      if(sizes[r.id].some(v=>v<=0)||stack.some(m=>sizes[m.id].some(v=>v<=0)))continue;
      if(!page)begin(r.id);
      if(!place(r,stack)){
        begin(r.id);
        if(!place(r,stack))throw Error('Failed to pack atlas');
      }
    }
    g.activeTexture(g.TEXTURE6);g.bindTexture(g.TEXTURE_2D,tiles);
    g.texSubImage2D(g.TEXTURE_2D,0,0,0,1024,layoutRows,g.RGBA_INTEGER,g.UNSIGNED_SHORT,layout);
  }
  stats.backend='atlas';
  g.disable(g.DITHER);
  function draw(W,H,s,x,y){
    const changed=!previous||w!==W||height!==H||s!==previous[0]||x!==previous[1]||y!==previous[2];
    if(changed){
      if(w!==W||height!==H)resize(W,H);
      pack(s,x,y);
      previous=[s,x,y];
      for(const [i,program]of [boxShader,paint,cover].entries()){
        g.useProgram(program);
        g.uniform4f(cameras[i],s,x,y,H);
      }
      g.uniform2f(screenScale,2/W,2/H);
      g.useProgram(paint);g.uniform2f(mapScale,2/extent,2/extent);
    }
    g.useProgram(boxShader);g.bindVertexArray(boxVAO);
    g.uniform2f(size,W,H);
    g.bindFramebuffer(g.FRAMEBUFFER,boxFB);
    g.viewport(0,0,1024,rows);
    g.drawArrays(g.POINTS,0,n);
    g.bindFramebuffer(g.FRAMEBUFFER,null);g.clear(g.COLOR_BUFFER_BIT);
    g.enable(g.BLEND);
    let calls=1;
    for(const page of pages){
      g.useProgram(paint);
      g.bindFramebuffer(g.FRAMEBUFFER,atlasFB);
      g.viewport(0,0,extent,extent);
      g.enable(g.SCISSOR_TEST);
      g.scissor(0,0,page.usedW,page.usedH);
      g.clear(g.COLOR_BUFFER_BIT);
      g.disable(g.SCISSOR_TEST);
      g.blendFunc(g.ONE,g.ONE);
      for(const run of page.runs){
        g.bindVertexArray(run.vao);
        g.blendEquation(run.line?g.MAX:g.FUNC_ADD);
        g.uniform2f(maskSlot,run.slotX,run.slotY);
        g.drawArraysInstanced(g.TRIANGLE_STRIP,0,4,run.end-run.first);calls++;
      }
      g.bindFramebuffer(g.FRAMEBUFFER,null);g.viewport(0,0,W,H);
      g.useProgram(cover);g.bindVertexArray(null);
      g.blendEquation(g.FUNC_ADD);g.blendFunc(g.ONE,g.ONE_MINUS_SRC_ALPHA);
      g.uniform1i(base,page.first);
      g.drawArraysInstanced(g.TRIANGLE_STRIP,0,4,page.count);calls++;
    }
    g.bindFramebuffer(g.FRAMEBUFFER,atlasFB);
    g.invalidateFramebuffer(g.FRAMEBUFFER,[g.COLOR_ATTACHMENT0]);
    g.bindFramebuffer(g.FRAMEBUFFER,null);
    if(changed)check('atlas render');
    return calls;
  }
  return {draw};
}
