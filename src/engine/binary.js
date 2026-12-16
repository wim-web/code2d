// PRB1: little-endian metadata length, UTF-8 model metadata, signed delta streams.
// Each binding row stores [element count, signed element width] in place of deltas.
'use strict';
const PathRigBinary=(()=>{
  const types={1:Int8Array,2:Int16Array,4:Int32Array};
  function decode(buffer){
    const data=buffer instanceof Uint8Array?buffer:new Uint8Array(buffer);
    const header=new DataView(data.buffer,data.byteOffset,data.byteLength);
    const bad=()=>{throw Error('Invalid PRB1 data')};
    if(data.length<8||header.getUint32(0)!==0x50524231)bad();
    let pos=8+header.getUint32(4,true);
    if(pos>data.length)bad();
    const model=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(8,pos)));
    for(const binding of model.rig.bindings)for(const [,rows] of binding.keys)for(const row of rows){
      const [count,width]=row[2];
      if(!Number.isSafeInteger(count)||count<1||count>data.length-pos||![1,2,4].includes(width))bad();
      const values=new types[width](count);
      for(let i=0;i<count;i++){
        if(pos>=data.length)bad();
        const first=data[pos++];
        // Most residuals fit in one byte. Keep that case in integer
        // arithmetic, and retain up to 33 bits for differences of Int32s.
        let diff=(first>>1)^-(first&1);
        if(first&128){
          let n=first&127,mul=128,b;
          do{
            if(pos>=data.length||mul>2**28)bad();
            b=data[pos++];n+=(b&127)*mul;mul*=128;
          }while(b&128);
          diff=n%2?-(n+1)/2:n/2;
        }
        const v=diff+(i>=2?values[i-2]:0);
        values[i]=v;
        if(values[i]!==v)bad();
      }
      row[2]=values;
    }
    if(pos!==data.length)bad();
    return model;
  }
  function read(raw){
    if(raw.byteLength>=4&&new DataView(raw).getUint32(0)===0x50524231)return decode(raw);
    return JSON.parse(new TextDecoder().decode(raw));
  }
  async function inflate(file){
    if(file instanceof ArrayBuffer)return file;
    const magic=new Uint8Array(await file.slice(0,2).arrayBuffer());
    return magic[0]===31&&magic[1]===139?
      await new Response(file.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer():
      await file.arrayBuffer();
  }
  async function readFile(file){return read(await inflate(file))}
  // The preview only needs parameters and timing after GPU upload. Keep one
  // compact copy so synchronous authoring, Canvas fallback and getBundle()
  // can still access the complete geometry without another network request.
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
