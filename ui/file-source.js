"use strict";
// A file preview is pinned to one host version. The cache retains bytes, never
// a grant: each independent read checks today's permission before using a hit.
const fileSnapshots=(()=>{
  const entries=new Map();
  let used=0;
  function discard(key){
    const item=entries.get(key);
    if(item){used-=item.bytes;entries.delete(key);}
  }
  function clear(){entries.clear();used=0;}
  function remember(key,stamp,size,start,blob){
    if(!blob.size||blob.size>filePreview.fileLimit)return;
    const old=entries.get(key);
    const entry=old?.stamp===stamp&&old.size===size?old:{stamp,size,bytes:0,ranges:new Map()};
    discard(key);
    // Keep adjoining fragments together, e.g. the excerpt and the rest
    // of an image. Preserve any wider interval already in the cache.
    for(const [pos,part] of entry.ranges){
      const end=start+blob.size,until=pos+part.size;
      if(pos>end||until<start)continue;
      entry.ranges.delete(pos);entry.bytes-=part.size;
      if(pos<=start&&until>=end){start=pos;blob=part;break;}
      if(until>end)blob=new Blob([blob,part.slice(end-pos)]);
      if(pos<start){blob=new Blob([part.slice(0,start-pos),blob]);start=pos;}
    }
    if(entry.ranges.size<64){
      entry.ranges.set(start,blob);entry.bytes+=blob.size;
    }
    entries.set(key,entry);used+=entry.bytes;
    while(entries.size>48||used>filePreview.fileLimit)discard(entries.keys().next().value);
  }
  function source(f,request,zipHeader){
    const key=JSON.stringify(f.path?["file",f.fileSession,f.root,f.project,f.path]:["attachment",f.session,f.id]);
    let total,stamp;
    async function read(start,length,live,progress=()=>{},detectZip=false,cap){
      const ranges=!!catalog?.file_policy?.ranges;
      if(!live())throw Error("CANCELLED");
      if(f.path&&!ranges&&length!==undefined)throw Error("请更新电脑端后再按需浏览 ZIP。");
      if(f.path&&!ranges&&cap)return null;
      const recovery={};
      async function get(offset,count){
        if(!live())throw Error("CANCELLED");
        const p=await request(offset,count,stamp,live,recovery);
        if(!live())throw Error("CANCELLED");
        const bytes=Uint8Array.from(atob(p.data),c=>c.charCodeAt(0));
        stamp??=p.version;total??=p.size;
        if(!stamp||p.version!==stamp||p.offset!==offset||p.size!==total||!Number.isSafeInteger(total)||
          total<0||total>filePreview.fileLimit||offset+bytes.length>total||bytes.length>count||
          (!bytes.length&&offset<total&&count!==0)||(f.id&&(stamp!==f.id||total!==f.size)))throw Error("FILE_CHANGED");
        if(p.next!==(offset+bytes.length<total?offset+bytes.length:null))throw Error("BAD_FRAME");
        return bytes;
      }
      let offset=start;
      const parts=[];
      // A zero-byte host response checks the file handle or the attachment's
      // issued ID. Never fall back to cached data on denial, timeout or error.
      const cached=ranges&&entries.get(key);
      const hit=cached&&[...cached.ranges].some(([pos,part])=>pos<=start&&start<pos+part.size);
      if(length===0||hit){
        await get(0,0);
        if(length===0)return new Blob();
        if(cached.stamp===stamp&&cached.size===total){
          for(const [pos,blob] of cached.ranges){
            if(pos>start||pos+blob.size<=start)continue;
            const end=Math.min(pos+blob.size,cap??total,length===undefined?total:start+length);
            if(end>offset){
              parts[0]=start===pos&&end-pos===blob.size?blob:blob.slice(start-pos,end-pos);
              offset=end;
            }
          }
        }else if(entries.get(key)===cached)discard(key);
      }
      // Probe unlabelled ZIPs without requesting the whole archive.
      if(detectZip&&ranges&&!start){
        if(!offset){
          const bytes=await get(0,4);
          parts.push(bytes);offset=bytes.length;
          if(zipHeader(bytes))return null;
        }else if(zipHeader(new Uint8Array(await parts[0].slice(0,4).arrayBuffer())))return null;
      }
      const end=()=>length!==undefined?start+length:cap===undefined?total:Math.min(cap,total??cap);
      while(total===undefined||offset<end()){
        if(total!==undefined&&end()>total)throw Error("FILE_CHANGED");
        const count=length!==undefined||cap!==undefined?end()-offset:undefined;
        const bytes=await get(offset,count);
        if(end()>total||offset+bytes.length>end())throw Error("FILE_CHANGED");
        if(detectZip&&!offset&&zipHeader(bytes))return null;
        parts.push(bytes);offset+=bytes.length;
        progress(offset-start,end()-start);
      }
      if(!live())throw Error("CANCELLED");
      if(end()>total)throw Error("FILE_CHANGED");
      const blob=parts.length===1&&parts[0] instanceof Blob?parts[0]:new Blob(parts);
      if(ranges)remember(key,stamp,total,start,blob);
      return blob;
    }
    return {read,prefix:(cap,live)=>read(0,undefined,live,undefined,false,cap),get size(){return total;}};
  }
  return {source,clear};
})();
