'use strict';
// Shared analytic antialiasing. An edge contributes the signed area between
// the curve and a line through its contour. The line cancels on closure.
function PathRigEdges(h,commands,model,offsets,atlas){
  const {g,create,readGLSL,sampleGLSL,stats}=h;
  const edges=PathRigGLModel.table(Float32Array,14);
  let maskId=0;
  const ranges=[];
  // Masks are numbered in draw order. All descendants of a mask lie
  // in one contiguous interval, even if a mask is reopened elsewhere.
  // Store three coverage values and the most recent ID in one RGBA8 plane.
  const clips=[0],lastChild=new Uint32Array(128);
  for(const {id,mask,depth,rings,width} of commands){
    const firstEdge=edges.alloc(0);
    const tag=depth+(clips[depth]<<2)+(mask?(++maskId<<9):0);
    if(mask){
      clips[depth+1]=maskId;
      for(let i=1;i<=depth+1;i++)lastChild[clips[i]]=maskId;
    }
    const {xy,matrix=[1,0,0,1]}=model.art.paths[id];
    for(const {vertices,closed} of rings){
      // An anchor close to the middle reduces the area swept by thin paths.
      const first=offsets[id],last=vertices.at(-1)[0];
      const lo=[Infinity,Infinity],hi=[-Infinity,-Infinity];
      const coord=(k,axis)=>xy[(k-first)*2]*matrix[axis]+xy[(k-first)*2+1]*matrix[axis+2];
      for(let k=vertices[0][0];k<=last;k++)for(let axis=0;axis<2;axis++){
        const v=coord(k,axis);
        lo[axis]=Math.min(lo[axis],v);hi[axis]=Math.max(hi[axis],v);
      }
      const axis=hi[0]-lo[0]<hi[1]-lo[1]?0:1,mid=(lo[axis]+hi[axis])/2;
      let anchor=vertices[0][0];
      for(let k=anchor+1;k<=last;k++)
        if(Math.abs(coord(k,axis)-mid)<Math.abs(coord(anchor,axis)-mid))anchor=k;
      const n=vertices.length;
      // One instance covers four adjacent edges. Keep every vertex; pad
      // the final group with zero-length edges that contribute no area.
      const end=closed||!width?n:n-1,step=width?1:4;
      for(let j=0;j<end;j+=step){
        const at=edges.alloc(1)*14;
        for(let k=0;k<=4;k++){
          const pair=vertices[Math.min(j+k,j+step,end)%n];
          edges.data[at+2*k]=pair[0];edges.data[at+2*k+1]=pair[1];
        }
        edges.data.set([axis?-1-anchor:anchor,width,id+1,tag],at+10);
      }
    }
    ranges.push({id,depth,mask,line:!!width,firstEdge,lastEdge:edges.alloc(0)});
  }
  // The sentinel covers every pixel and commits its last pending path.
  edges.alloc(1);
  const count=edges.alloc(0);
  const vao=create('VertexArray');g.bindVertexArray(vao);
  const buffer=create('Buffer');
  g.bindBuffer(g.ARRAY_BUFFER,buffer);
  g.bufferData(g.ARRAY_BUFFER,edges.finish(),g.STATIC_DRAW);stats.staticBytes+=56*count;
  for(let i=0;i<4;i++){
    g.enableVertexAttribArray(i);g.vertexAttribPointer(i,i===2?2:4,g.FLOAT,false,56,i===3?40:16*i);
    g.vertexAttribDivisor(i,1);
  }
  const common=`
    uniform vec4 camera; // scale, tx, ty, height in device pixels
    vec2 project(vec2 p){
      vec2 v=p*camera.x+camera.yz;
      return vec2(v.x,camera.w-v.y);
    }
  `;
  const vs=readGLSL+sampleGLSL+common+`
    layout(location=0) in vec4 pair01;
    layout(location=1) in vec4 pair23;
    layout(location=2) in vec2 last;
    layout(location=3) in vec4 meta;
    uniform vec2 clipScale;
    ${atlas?`
      uniform highp usampler2D boxes;
      uniform highp usampler2D tiles;
      uniform vec2 maskSlot;
      flat out vec2 displacement;
    `:''}
    flat out vec4 xs;
    flat out vec4 ys;
    flat out vec2 tail;
    flat out vec2 sweep;
    flat out uint command;
    void main(){
      vec2 corner=vec2(gl_VertexID&1,gl_VertexID>>1);
      command=uint(meta.z)|(uint(meta.w)<<16);
      if(command==0u){
        xs=ys=vec4(0);tail=sweep=vec2(0);
        gl_Position=vec4(2.*corner-1.,0,1);
        return;
      }
      int pathIdx=int(meta.z)-1;
      if((uint(meta.w)>>9)==0u&&prop(pathIdx*stride+2).x<=.00001){
        gl_Position=vec4(2.,2.,0.,1.);
        return;
      }
      vec2 a=project(evaluate(pair01.xy).xy),b=project(evaluate(pair01.zw).xy);
      vec2 lo,hi;
      if(meta.y>0.){
        float r=.5*meta.y;
        vec4 m=prop(pathIdx*stride);
        vec2 pad=camera.x*r*vec2(length(m.xz),length(m.yw))+.5;
        lo=min(a,b)-pad;hi=max(a,b)+pad;
        sweep=vec2(r,2.);
        xs=vec4(a,b);ys=vec4(0);tail=vec2(0);
      }else{
        vec2 c=project(evaluate(pair23.xy).xy),d=project(evaluate(pair23.zw).xy);
        vec2 e=project(evaluate(last).xy);
        bool flip=meta.x<0.;
        vec2 p=project(point(int(flip?-1.-meta.x:meta.x)).xy);
        float anchor=round(flip?p.y:p.x);
        // Swapping axes reverses orientation. Reverse the order too, so
        // independently oriented contours of one path use the same winding.
        if(flip){
          xs=vec4(e.y,d.y,c.y,b.y);ys=vec4(e.x,d.x,c.x,b.x);tail=a.yx;
        }else{
          xs=vec4(a.x,b.x,c.x,d.x);ys=vec4(a.y,b.y,c.y,d.y);tail=e;
        }
        lo=min(min(min(a,b),min(c,d)),e);hi=max(max(max(a,b),max(c,d)),e);
        if(flip){lo.y=min(lo.y,anchor);hi.y=max(hi.y,anchor);}
        else{lo.x=min(lo.x,anchor);hi.x=max(hi.x,anchor);}
        sweep=vec2(anchor,flip?1.:0.);
      }
      ${atlas?`
        displacement=vec2(0.);
        ivec2 loc=at(pathIdx);
        vec4 box=vec4(texelFetch(boxes,loc,0));
        vec4 tile=vec4(texelFetch(tiles,loc,0));
        if(maskSlot.x>=0.)tile=vec4(maskSlot,box.zw-box.xy);
        if(box.z<=box.x||box.w<=box.y||tile.z<=0.||tile.w<=0.){
          gl_Position=vec4(2.,2.,0.,1.);
          return;
        }
        displacement=box.xy-tile.xy;
        vec2 pos=mix(floor(lo),ceil(hi),corner);
        pos=clamp(pos,box.xy,min(box.zw,box.xy+tile.zw))-displacement;
      `:`
        vec2 vp=vec2(2./clipScale.x,camera.w);
        if(hi.x<=0.||lo.x>=vp.x||hi.y<=0.||lo.y>=vp.y){
          gl_Position=vec4(2.,2.,0.,1.);
          return;
        }
        vec2 pos=mix(max(floor(lo),vec2(0.)),min(ceil(hi),vp),corner);
      `}
      gl_Position=vec4(pos*clipScale-1.,0,1);
    }
  `;
  const coverage=`
    flat in vec4 xs;
    flat in vec4 ys;
    flat in vec2 tail;
    flat in vec2 sweep;
    flat in uint command;
    // Integrate the four edges over the current pixel row. The common
    // vertical line at sweep.x cancels when the entire contour is summed.
    float area(vec2 pixel){
      vec2 p=(sweep.y==1.?pixel.yx:pixel)-.5;
      vec4 dx=vec4(xs.yzw,tail.x)-xs,dy=vec4(ys.yzw,tail.y)-ys;
      vec4 inv=sign(dy)/max(abs(dy),vec4(1e-20));
      vec4 t0=clamp((p.y-ys)*inv,0.,1.),t1=clamp((p.y+1.-ys)*inv,0.,1.);
      vec4 x0=xs-p.x+dx*t0,x1=xs-p.x+dx*t1;
      vec4 l=min(x0,x1),r=max(x0,x1),len=r-l;
      vec4 a=clamp(l,0.,1.),b=clamp(r,0.,1.);
      vec4 integral=.5*(b-a)*(b+a)+clamp(r-1.,vec4(0),len);
      vec4 avg=mix(.5*(a+b),integral/max(len,vec4(.0001)),greaterThan(len,vec4(.0001)));
      return dot(avg-step(p.x+.5,sweep.x),abs(t1-t0)*dy);
    }
    vec2 inverseTransform(vec4 m,vec2 v){
      return mat2(m.w,-m.y,-m.z,m.x)*v/(m.x*m.w-m.y*m.z);
    }
    float stroke(vec2 pixel){
      int base=(int(command&65535u)-1)*stride;
      vec4 m=prop(base);
      vec2 scale=vec2(1.,-1.)/camera.x;
      vec2 d=inverseTransform(m,(xs.zw-xs.xy)*scale);
      vec2 p=inverseTransform(m,(pixel-xs.xy)*scale);
      vec2 q=p-d*clamp(dot(p,d)/max(1e-20,dot(d,d)),0.,1.);
      float r=length(q);
      vec2 normal=r>0.?q/r:vec2(1,0);
      float units=length(inverseTransform(m.xzyw,normal))/camera.x;
      return clamp(.5+(sweep.x-r)/units,0.,1.);
    }
  `;
  return {vs,common,coverage,vao,buffer,count,ranges,lastChild};
}
