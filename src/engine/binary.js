// PRB1: little-endian metadata length, UTF-8 model metadata, signed delta streams.
// Each binding row stores [element count, signed element width] in place of deltas.
'use strict';
const PathRigBinary=(()=>{
  const types={1:Int8Array,2:Int16Array,4:Int32Array};
  const utf8Fatal=new TextDecoder('utf-8',{fatal:true});
  const utf8=new TextDecoder();
  function decode(buffer){
    const data=buffer instanceof Uint8Array?buffer:new Uint8Array(buffer);
    const len=data.length;
    const header=new DataView(data.buffer,data.byteOffset,len);
    const bad=()=>{throw Error('Invalid PRB1 data')};
    if(len<8||header.getUint32(0)!==0x50524231)bad();
    let pos=8+header.getUint32(4,true);
    if(pos>len)bad();
    const model=JSON.parse(utf8Fatal.decode(data.subarray(8,pos)));
    for(const binding of model.rig.bindings)for(const [,rows] of binding.keys)for(const row of rows){
      const [count,width]=row[2];
      const Type=types[width];
      if(!Type||!Number.isSafeInteger(count)||count<1||count>len-pos)bad();
      const values=new Type(count);
      let p0=0,p1=0;
      for(let i=0;i<count;i++){
        if(pos>=len)bad();
        const first=data[pos++];
        // Most residuals fit in one or two bytes. Keep those cases in integer
        // arithmetic, and retain up to 33 bits for differences of Int32s.
        let diff=(first>>1)^-(first&1);
        if(first&128){
          if(pos>=len)bad();
          const b1=data[pos++];
          if(!(b1&128)){
            const u=(first&127)|(b1<<7);
            diff=(u>>>1)^-(u&1);
          }else{
            let n=(first&127)+((b1&127)<<7),mul=16384,b;
            do{
              if(pos>=len||mul>2**28)bad();
              b=data[pos++];n+=(b&127)*mul;mul*=128;
            }while(b&128);
            diff=n%2?-(n+1)/2:n/2;
          }
        }
        const v=diff+(i&1?p1:p0);
        values[i]=v;
        if(values[i]!==v)bad();
        if(i&1)p1=v;else p0=v;
      }
      row[2]=values;
    }
    if(pos!==len)bad();
    return model;
  }
  function read(raw){
    if(raw.byteLength>=4&&new DataView(raw).getUint32(0)===0x50524231)return decode(raw);
    return JSON.parse(utf8.decode(raw));
  }
  async function inflate(file){
    if(file instanceof ArrayBuffer)return file;
    const magic=new Uint8Array(await file.slice(0,2).arrayBuffer());
    return magic[0]===31&&magic[1]===139?
      await new Response(file.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer():
      await file.arrayBuffer();
  }
  async function readFile(file){return read(await inflate(file))}
  // Keep packed geometry after GPU upload. Decode on the first CPU access.
  function parkGeometry(model,bytes){
    if(bytes.byteLength<4||new DataView(bytes).getUint32(0)!==0x50524231)return;
    function install(object,key,value){
      Object.defineProperty(object,key,{value,writable:true,enumerable:true,configurable:true});
    }
    function restore(){
      const full=decode(bytes);
      install(model.art,'paths',full.art.paths);
      install(model.rig,'bindings',full.rig.bindings);
    }
    for(const [object,key] of [[model.art,'paths'],[model.rig,'bindings']]){
      Object.defineProperty(object,key,{configurable:true,enumerable:true,
        get(){restore();return object[key]},
        set(value){restore();object[key]=value}
      });
    }
  }
  return {decode,inflate,read,readFile,parkGeometry};
})();
if(typeof module==='object')module.exports=PathRigBinary;
