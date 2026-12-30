//! Guide: docs/components/files.md
"use strict";
// A file preview is pinned to one host version. The cache retains bytes, never
// a grant: each independent read checks today's permission before using a hit.
const fileSnapshots=(()=>{
  const entries=new Map(),pending=new Map(),pictures=new Map();
  let used=0,epoch=0;
  function discard(key){
    const item=entries.get(key);
    if(!item)return;
    pictures.delete(item.ranges.get(0));
    pictures.delete(item.card);
    used-=item.bytes;entries.delete(key);
  }
  function clear(){epoch++;entries.clear();pending.clear();pictures.clear();used=0;}
  // An excerpt can come from a prefix or selected Office parts. Its lifetime
  // follows the resident snapshot, never a path or a particular DOM tree.
  function card(f,reader){
    const entry=entries.get(identity(f));
    if(entry&&entry.stamp===reader.version&&entry.size===reader.size)return entry.card??={variants:new Map()};
  }
  // Layout can reuse a ratio while a fresh read verifies the snapshot.
  // Never return a cached image or text to the caller before authorization.
  const pictureRatio=f=>entries.get(identity(f))?.card?.ratio;
  // A picture belongs either to an independent card or to a full viewer.
  // Never move a live picture to another presentation of the same file.
  function takePicture(key){
    const img=pictures.get(key);
    pictures.delete(key);
    return img;
  }
  function keepPicture(key,img){
    const pixels=i=>i.naturalWidth*i.naturalHeight;
    const limit=16*1024*1024;
    if(!key||!img.complete||!pixels(img)||pixels(img)>limit)return;
    if(![...entries.values()].some(e=>e.card===key||e.size===key.size&&e.ranges.get(0)===key))return;
    pictures.delete(key);
    pictures.set(key,img);
    let total=0;
    for(const picture of pictures.values())total+=pixels(picture);
    while(pictures.size>4||total>limit){
      const first=pictures.keys().next().value;
      total-=pixels(pictures.get(first));
      pictures.delete(first);
    }
  }
  function waitFor(owner,live){
    // The previous row can disappear while its RPC is still on the wire.
    // Check liveness only while two consumers are contending for a file.
    return new Promise(resolve=>{
      const timer=setInterval(()=>{if(!live()||!owner.live())finish();},120);
      function finish(){clearInterval(timer);resolve();}
      owner.transfer.then(finish,finish);
    });
  }
  function decode(data){
    if(Uint8Array.fromBase64)return Uint8Array.fromBase64(data);
    const raw=atob(data),bytes=new Uint8Array(raw.length);
    for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
    return bytes;
  }
  function remember(key,stamp,size,start,blob){
    if(!blob.size||blob.size>filePreview.fileLimit)return;
    const old=entries.get(key);
    const entry=old?.stamp===stamp&&old.size===size?old:{stamp,size,bytes:0,ranges:new Map()};
    if(old===entry){
      // Promote a hit without evicting its decoded image.
      used-=entry.bytes;entries.delete(key);
    }else discard(key);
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
    if(entry.ranges.size>=64){
      const first=entry.ranges.keys().next().value;
      entry.bytes-=entry.ranges.get(first).size;entry.ranges.delete(first);
    }
    entry.ranges.set(start,blob);entry.bytes+=blob.size;
    entries.set(key,entry);used+=entry.bytes;
    while(entries.size>48||used>filePreview.fileLimit)discard(entries.keys().next().value);
    if(start===0&&blob.size===size)return blob;
  }
  // A saved row belongs to one mounted device and one immutable generation.
  // Object keys cannot collide with an online reader's string identity.
  async function localCopy(row,valid,load){
    const before=epoch;
    const entry=valid()&&entries.get(row);
    const cached=entry?.stamp===row.stamp&&entry?.ranges.get(0);
    const blob=cached||await load();
    if(before===epoch&&valid()&&blob.size===row.size)
      return remember(row,row.stamp,row.size,0,blob)||blob;
    return blob;
  }
  const identity=f=>JSON.stringify(f.path?["file",f.fileSession,f.root,f.project,f.path]:["attachment",f.session,f.id]);
  function projectOf(key){
    try{
      const parts=JSON.parse(key);
      if(parts[0]==="file"&&typeof parts[3]==="string")return parts[3];
    }catch{} // The display label is optional in earlier indexes.
  }
  function source(f,request,member){
    // Prefix and tail belong to one reader, including across a manual clear.
    // A decoded stream must never replace its archive in the offline store.
    const key=member?JSON.stringify(["member",identity(f),...member]):identity(f);
    const save=!member&&mobile&&offlineFiles.writer(f,key);
    let total,stamp;
    // A visible excerpt, a second mention and a tap can race for the same
    // bytes. Join only the transfer, never a caller's permission or failure.
    async function read(start,length,live,...options){
      const owner={live};
      while(pending.get(key)?.live()){
        await waitFor(pending.get(key),live);
        if(!live())throw Error("CANCELLED");
      }
      if(!live())throw Error("CANCELLED");
      // A reader closed mid-transfer can still be awaiting its last RPC.
      // Save only the chunks it already verified before replacing it.
      pending.get(key)?.checkpoint?.();
      owner.transfer=fill(start,length,owner,...options);
      pending.set(key,owner);
      try{return await owner.transfer;}
      catch(e){
        if(!["DENIED","FILE_EXPIRED","FILE_CHANGED","BAD_FRAME"].includes(e.message))owner.checkpoint?.();
        throw e;
      }finally{if(pending.get(key)===owner)pending.delete(key);}
    }
    const hasRanges=()=>!!catalog?.file_policy?.ranges||!!(f.id&&catalog?.attachment_ranges);
    async function fill(start,length,owner,progress=()=>{},probe,{cap,whole=false,checked}={}){
      const {live}=owner,ranges=hasRanges();
      if(f.path&&!ranges&&length!==undefined)throw Error("请更新电脑端后再按需浏览 ZIP。");
      if(!ranges&&cap&&!whole)return null;
      const recovery={};
      async function get(offset,count){
        if(!live())throw Error("CANCELLED");
        const p=await request(offset,count,stamp,live,recovery);
        if(!live())throw Error("CANCELLED");
        const bytes=decode(p.data);
        stamp??=p.version;total??=p.size;
        if(!stamp||p.version!==stamp||p.offset!==offset||p.size!==total||!Number.isSafeInteger(total)||
          total<0||total>filePreview.fileLimit||offset+bytes.length>total||bytes.length>count||
          (!bytes.length&&offset<total&&count!==0)||(f.id&&(stamp!==f.id||total!==f.size)))throw Error("FILE_CHANGED");
        if(p.next!==(offset+bytes.length<total?offset+bytes.length:null))throw Error("BAD_FRAME");
        return bytes;
      }
      let offset=start;
      const parts=[];
      const assemble=()=>parts.length===1&&parts[0] instanceof Blob?parts[0]:new Blob(parts);
      // Assemble at most once, not after every chunk. Cleared grants and
      // superseded transfers cannot repopulate the cache on late completion.
      if(ranges)owner.checkpoint=()=>{
        if(offset>start&&pending.get(key)===owner)remember(key,stamp,total,start,assemble());
      };
      let cached=ranges&&entries.get(key);
      const goal=length===undefined?(ranges?cap:undefined):start+length;
      if(length===0){
        await get(0,0);
        return new Blob();
      }
      // A saved copy may fill the range only after the host confirms its
      // current version. Partial previews must not load a large file from disk.
      const local=!member&&mobile&&ranges&&await offlineFiles.saved(key);
      const last=local&&Math.min(goal??local.size,local.size);
      const verify=local&&last>start&&!(cached&&[...cached.ranges].some(
        ([pos,part])=>pos<=start&&pos+part.size>=last));
      // A previous successful host read applies to this operation only.
      // Both memory and disk still require the same size and pinned version.
      const same=checked&&online&&catalog?.files&&checked.epoch===epoch&&
        checked.connection===fileConnection&&checked.grant===catalog.grant_revision&&
        checked.policy===catalog.file_policy?.revision;
      if(verify){
        if(!same)await get(0,0);
        if(local.stamp===stamp&&local.size===total&&(!whole||total<=cap)){
          const span=await offlineFiles.verified(local,live,start,last,!!checked);
          if(!live())throw Error("CANCELLED");
          if(span){
            const {at,blob}=span;
            cached={stamp,size:total,ranges:new Map([[at,blob]])};
            if((at!==start||blob.size!==last-start)&&pending.get(key)===owner)
              remember(key,stamp,total,at,blob);
          }
        }
      }
      // If the beginning is missing, the first gap read doubles as the
      // permission and version check. Never use a hit after a failed request.
      const spans=cached?[...cached.ranges]
        .filter(([pos,part])=>pos+part.size>start&&(goal===undefined||pos<goal))
        .sort(([a],[b])=>a-b):[];
      if(!verify&&((whole&&ranges)||(!same&&spans.length&&spans[0][0]<=offset)))await get(0,0);
      if(whole&&total>cap)return null;
      const end=()=>total===undefined?goal:Math.min(goal??total,total);
      let sniff=probe&&!start;
      const header=12; // Longest supported signature, including WebP.
      while(total===undefined||offset<end()){
        if(!live())throw Error("CANCELLED");
        if(total!==undefined){
          if(length!==undefined&&goal>total)throw Error("FILE_CHANGED");
          if(spans.length&&(cached.stamp!==stamp||cached.size!==total)){
            spans.length=0;
            if(entries.get(key)===cached)discard(key);
          }
        }
        const [pos,blob]=spans[0]||[];
        if(pos<=offset){
          const until=Math.min(end(),pos+blob.size);
          parts.push(pos===offset&&pos+blob.size===until?blob:blob.slice(offset-pos,until-pos));
          spans.shift();offset=until;
        }else{
          const until=Math.min(sniff&&ranges?header:Infinity,pos??Infinity,goal??Infinity);
          const bytes=await get(offset,Number.isFinite(until)?until-offset:undefined);
          if(whole&&total>cap)return null;
          parts.push(bytes);offset+=bytes.length;
        }
        if(sniff&&(offset>=header||offset===total)){
          const head=new Blob(parts).slice(0,header);
          if(probe(new Uint8Array(await head.arrayBuffer()),total)){
            // An explicit export can continue from these checked bytes.
            owner.checkpoint?.();
            return null;
          }
          sniff=false;
        }
        progress(offset-start,end()-start);
      }
      if(!live())throw Error("CANCELLED");
      if(start>total||length!==undefined&&goal>total)throw Error("FILE_CHANGED");
      const blob=assemble();
      if(pending.get(key)===owner){
        const complete=ranges&&remember(key,stamp,total,start,blob);
        if(save&&(complete||!start&&blob.size===total))save(stamp,complete||blob);
      }
      return blob;
    }
    // Give an already buffered ZIP member one checked Blob. Cold reads
    // still stream with backpressure instead of buffering the whole member.
    function cachedRange(start,length,live,load=read){
      const entry=entries.get(key);
      if(length&&entry&&stamp===entry.stamp&&[...entry.ranges].some(([pos,b])=>
        pos<=start&&pos+b.size>=start+length))return load(start,length,live);
    }
    // Each initial directory/document read, page or selected member owns
    // a separate range reader. Never put this state on a shared file source.
    function group(){
      let checked;
      async function part(start,length,live,progress,probe){
        const before={epoch,connection:fileConnection,grant:catalog?.grant_revision,
          policy:catalog?.file_policy?.revision};
        const previous=checked;
        checked=null;
        const blob=await read(start,length,live,progress,probe,{checked:previous});
        checked=before;
        return blob;
      }
      return {read:part,cachedRange:(at,n,live)=>cachedRange(at,n,live,part),
        group,get size(){return total;}};
    }
    return {read,cachedRange,group,prefix:(cap,live)=>read(0,undefined,live,undefined,false,{cap}),
      smallFile:(cap,live,progress)=>read(0,undefined,live,progress,false,{cap,whole:true}),
      get size(){return total;},get version(){return stamp;}};
  }
  function copySession(key){
    try{
      const [type,session]=JSON.parse(key);
      if((type==="file"||type==="attachment")&&typeof session==="string")return session;
    }catch{/* Older copies can still be shown without a session label. */}
  }
  return {source,clear,key:identity,decode,copySession,projectOf,
    card,pictureRatio,takePicture,keepPicture,localCopy,discard};
})();
