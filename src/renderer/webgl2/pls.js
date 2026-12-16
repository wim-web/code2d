// Fast WebGL2 path for coherent pixel-local storage (PLS). Each invocation
// contributes the signed area between an edge and a common vertical line.
// The line cancels around a closed contour. A change of path resolves the
// previous winding once, so translucent self-overlaps cannot double-blend.
'use strict';
function PathRigPLS(h,commands,model,offsets){
  const {g,create,program,readGLSL,paintGLSL,precision,stats,check}=h;
  const ext=g.getExtension('WEBGL_shader_pixel_local_storage');
  if(!ext?.isCoherent()||g.getParameter(ext.MAX_PIXEL_LOCAL_STORAGE_PLANES_WEBGL)<4)return null;
  if(model.art.paths.length>65535||commands.filter(c=>c.mask).length>127)return null;
  const {vs,common,coverage,vao,count,lastChild}=PathRigEdges(h,commands,model,offsets,false);
  const fs='#extension GL_ANGLE_shader_pixel_local_storage : require\n'+precision+readGLSL+paintGLSL+common+`
    layout(binding=0,rgba8) uniform highp pixelLocalANGLE dest;
    layout(binding=1,r32ui) uniform highp upixelLocalANGLE pending;
    layout(binding=2,r32f) uniform highp pixelLocalANGLE winding;
    layout(binding=3,rgba8) uniform highp pixelLocalANGLE clipAlpha;
    uniform uvec4 lastChild[32];
    ${coverage}
    void commit(uint previous,float amount,vec2 pixel){
      int base=(int(previous&65535u)-1)*stride;
      uint tag=previous>>16;
      int depth=int(tag&3u);
      uint parent=(tag>>2)&127u,mask=tag>>9;
      float coverage=min(abs(amount),1.);
      if(depth!=0){
        vec4 values=pixelLocalLoadANGLE(clipAlpha);
        uint id=uint(values.w*255.+.5);
        if(id<parent||id>lastChild[parent>>2][parent&3u])return;
        coverage*=values[depth-1];
      }
      if(mask!=0u){
        vec4 values=pixelLocalLoadANGLE(clipAlpha);
        values[depth]=coverage;
        values.w=float(mask)/255.;
        pixelLocalStoreANGLE(clipAlpha,values);
      }else{
        vec4 header=prop(base+2);
        if(header.x<=.00001)return;
        vec2 local=vec2(0.);
        if(header.y!=0.){
          vec2 world=(vec2(pixel.x,camera.w-pixel.y)-camera.yz)/camera.x;
          local=inverseTransform(prop(base),world-prop(base+1).xy);
        }
        vec4 src=colorAt(base,header,local)*coverage;
        pixelLocalStoreANGLE(dest,src+pixelLocalLoadANGLE(dest)*(1.-src.a));
      }
    }
    void main(){
      vec2 pixel=gl_FragCoord.xy;
      bool line=sweep.y==2.;
      float contribution=line?stroke(pixel):area(pixel);
      if(contribution!=0.||command==0u){
        uint previous=pixelLocalLoadANGLE(pending).r;
        float value=pixelLocalLoadANGLE(winding).r;
        if(previous!=command){
          if(previous!=0u&&abs(value)>.00001)commit(previous,value,pixel);
          pixelLocalStoreANGLE(pending,uvec4(command));
          value=0.;
        }
        value=line?max(value,contribution):value+contribution;
        pixelLocalStoreANGLE(winding,vec4(value));
      }
    }
  `;
  const raster=program(vs,fs,{materials:3,controls:4});
  g.uniform4uiv(g.getUniformLocation(raster,'lastChild'),lastChild);
  const camera=g.getUniformLocation(raster,'camera'),scale=g.getUniformLocation(raster,'clipScale');
  const copy=program(`
    void main(){gl_Position=vec4(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.,0,1);}
  `,`
    uniform highp sampler2D image;
    out vec4 pixel;
    void main(){pixel=texelFetch(image,ivec2(gl_FragCoord.xy),0);}
  `,{image:5});
  const fb=create('Framebuffer');
  const formats=[g.RGBA8,g.R32UI,g.R32F,g.RGBA8];
  const load=formats.map(()=>ext.LOAD_OP_ZERO_WEBGL);
  const store=[ext.STORE_OP_STORE_WEBGL,g.DONT_CARE,g.DONT_CARE,g.DONT_CARE];
  const planes=[];
  const fixedBytes=stats.targetBytes;
  let width=0,height=0;
  function resize(w,h){
    g.activeTexture(g.TEXTURE5);
    for(let i=formats.length-1;i>=0;i--){
      if(planes[i])g.deleteTexture(planes[i]);
      const tex=g.createTexture();
      planes[i]=tex;
      g.bindTexture(g.TEXTURE_2D,tex);
      g.texStorage2D(g.TEXTURE_2D,1,formats[i],w,h);
      g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MIN_FILTER,g.NEAREST);
      g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MAG_FILTER,g.NEAREST);
      ext.framebufferTexturePixelLocalStorageWEBGL(i,tex,0,0,0);
    }
    width=w;height=h;stats.targetBytes=fixedBytes+w*h*formats.length*4;
    check('pixel-local storage allocation');
  }
  h.onDispose(()=>planes.forEach(tex=>g.deleteTexture(tex)));
  stats.backend='pls';g.disable(g.DITHER);
  function draw(w,h,s,x,y){
    g.bindFramebuffer(g.FRAMEBUFFER,fb);
    const changed=width!==w||height!==h;
    if(changed)resize(w,h);
    g.viewport(0,0,w,h);
    g.useProgram(raster);g.bindVertexArray(vao);
    g.uniform4f(camera,s,x,y,h);g.uniform2f(scale,2/w,2/h);
    ext.beginPixelLocalStorageWEBGL(load);
    if(changed)check('begin PLS');
    g.drawArraysInstanced(g.TRIANGLE_STRIP,0,4,count);
    if(changed)check('raster PLS');
    ext.endPixelLocalStorageWEBGL(store);
    if(changed)check('end PLS');
    g.bindFramebuffer(g.FRAMEBUFFER,null);
    g.useProgram(copy);g.bindVertexArray(null);g.drawArrays(g.TRIANGLES,0,3);
    if(changed)check('pixel-local storage drawing');
    return 2;
  }
  return {draw};
}
