//! Guide: docs/components/files.md
"use strict";
// All ranges belong to one local File or one host version. Paths are labels only.
const archivePreview=(()=>{
  const maxEntries=2048;
  const invalid=()=>Error("ZIP 目录或文件数据损坏，无法预览。");
  async function bytes(source,start,length,signal){
    const part=await source.read(start,length,()=>!signal.aborted);
    if(part.size!==length)throw invalid();
    if(signal.aborted)throw Error("CANCELLED");
    try{return new DataView(await part.arrayBuffer());}
    catch{throw Error("FILE_CHANGED");}
  }
  function prepend(prefix,tail,length=tail.byteLength){
    const joined=new Uint8Array(prefix.byteLength+length);
    joined.set(new Uint8Array(prefix.buffer,prefix.byteOffset,prefix.byteLength));
    joined.set(new Uint8Array(tail.buffer,tail.byteOffset,length),prefix.byteLength);
    return new DataView(joined.buffer);
  }
  const u16=(view,at)=>view.getUint16(at,true),u32=(view,at)=>view.getUint32(at,true);
  const utf8=new TextDecoder("utf-8",{fatal:true});
  function filename(raw,flags){
    try{return utf8.decode(raw);}
    catch{
      if(flags&0x800)return "";
      try{return new TextDecoder("gb18030",{fatal:true}).decode(raw);}catch{return "";}
    }
  }
  const streamName=/\.(?:tar|gz|tgz|bz2|tbz2?|xz|txz|zst|zstd|tzst)$/i;
  // One folder model for ZIP, host-indexed streams and local picker files.
  function tree(skipped=0){
    const index={root:{name:"",children:new Map()},skipped};
    let nodes=0;
    function add(decoded,folder,info){
      const path=decoded.replaceAll("\\","/").replace(/^(?:\.\/)+/,"");
      if(decoded&&!path)return;
      const parts=path.replace(/\/$/,"").split("/");
      if(parts.length>24||parts.some(s=>!s||s==="."||s===".."||/[:\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(s))){
        index.skipped++;return;
      }
      let parent=index.root;
      for(const [j,name] of parts.entries()){
        const dir=j<parts.length-1||folder;
        let child=parent.children.get(name);
        if(child&&(!dir||!child.children)){index.skipped++;break;}
        if(!child){
          if(++nodes>4096)throw Error("压缩包目录层级过多。");
          child=dir?{name,parent,children:new Map()}:{name,...info};
          parent.children.set(name,child);
        }
        parent=child;
      }
    }
    return {index,add};
  }

  async function streams({source,stream},signal){
    if(!source.member)return localStream(source,stream,signal);
    const manifest=await source.member(0,signal);
    if(manifest.size>2*1024*1024)throw Error("ARCHIVE_LIMIT");
    const {items,skipped}=JSON.parse(utf8.decode(await manifest.arrayBuffer()));
    if(!Array.isArray(items)||items.length>maxEntries)throw Error("BAD_ARCHIVE");
    const files=tree(skipped);
    for(const {path,folder,entry,size} of items){
      if(typeof path!=="string"||!folder&&(!Number.isSafeInteger(entry)||entry<1||
        !Number.isSafeInteger(size)||size<0))throw Error("BAD_ARCHIVE");
      files.add(path,folder,{entry,size});
    }
    return files.index;
  }

  // Picker files never leave the device. For a local TAR only read headers
  // and slice the chosen body. GZIP must first be streamed to a bounded Blob.
  async function localStream(source,name,signal){
    if(!/\.(?:gz|tgz|tar)$/i.test(name))throw Error("请联网从电脑打开此压缩包。");
    const files=tree(),live=()=>!signal.aborted;
    let blob=await source.read(0,source.size,live);
    if(!/\.tar$/i.test(name)){
      const reader=blob.stream().pipeThrough(new DecompressionStream("gzip")).getReader();
      const cancel=()=>reader.cancel().catch(()=>{});
      signal.addEventListener("abort",cancel,{once:true});
      const parts=[];
      let size=0;
      try{
        while(live()){
          const {done,value}=await reader.read();
          if(done)break;
          if((size+=value.length)>96*1024*1024){cancel();throw Error("ARCHIVE_LIMIT");}
          parts.push(value);
        }
      }finally{signal.removeEventListener("abort",cancel);}
      blob=new Blob(parts);
      if(!/\.(?:tar\.gz|tgz)$/i.test(name)){
        files.add(name.slice(0,-3)||"内容",false,{blob,size});
        return files.index;
      }
    }
    for(let at=0,count=0;live();){
      const header=new Uint8Array(await blob.slice(at,at+512).arrayBuffer());
      if(header.length!==512)throw Error("BAD_ARCHIVE");
      if(!header.some(Boolean))break;
      if(++count>maxEntries)throw Error("ARCHIVE_LIMIT");
      function field(i,n){
        const raw=header.subarray(i,i+n),zero=raw.indexOf(0);
        return filename(zero<0?raw:raw.subarray(0,zero),0);
      }
      const sum=header.reduce((s,b,i)=>s+(i>=148&&i<156?32:b),0);
      const size=parseInt(field(124,12),8),type=header[156],prefix=field(345,155);
      at+=512;
      if(sum!==parseInt(field(148,8),8)||!Number.isSafeInteger(size)||size<0||at+size>blob.size)
        throw Error("BAD_ARCHIVE");
      if(type===120||type===76)throw Error("扩展 TAR 目录请从电脑端打开。");
      if([0,48,53].includes(type)){
        const path=(prefix?prefix+"/":"")+field(0,100);
        files.add(path,type===53,{blob:blob.slice(at,at+size),size});
      }else files.index.skipped++;
      at+=Math.ceil(size/512)*512;
    }
    return files.index;
  }

  async function directory(source,signal){
    // A normal archive ends in exactly 22 bytes. Only a ZIP comment
    // requires a backwards search, bounded by its 16-bit length.
    if(source.size<22)throw invalid();
    let tail=await bytes(source,source.size-22,22,signal),end=0;
    const found=()=>u32(tail,end)===0x06054b50&&end+22+u16(tail,end+20)===tail.byteLength;
    // Grow the search window for comments. A short comment should not
    // turn a small ZIP into a full download. Never fetch a tail byte twice.
    for(const window of [64,512,4096,65557]){
      if(end>=0&&found())break;
      const n=Math.min(source.size,window),extra=n-tail.byteLength;
      if(!extra)throw invalid();
      const prefix=await bytes(source,source.size-n,extra,signal);
      tail=prepend(prefix,tail);
      end=n-22;
      while(end>=0&&!found())end--;
    }
    if(end<0)throw invalid();
    const count=u16(tail,end+10),length=u32(tail,end+12),at=u32(tail,end+16);
    if(u32(tail,end+4)||count!==u16(tail,end+8)||count===65535||at===0xffffffff||length===0xffffffff)
      throw Error("暂不支持分卷或 ZIP64 格式。");
    if(count>maxEntries||length>2*1024*1024)throw Error("压缩包目录太大，最多预览 2048 项。");
    if(at+length!==source.size-tail.byteLength+end)throw invalid();
    let index;
    if(length<=end)index=new DataView(tail.buffer,end-length,length);
    else{
      const prefix=await bytes(source,at,length-end,signal);
      index=end?prepend(prefix,tail,end):prefix;
    }
    const files=tree();
    let cursor=0;
    for(let i=0;i<count;i++){
      const row=cursor;
      if(row+46>length||u32(index,row)!==0x02014b50||u16(index,row+34))throw invalid();
      const n=u16(index,row+28),flags=u16(index,row+8),mode=u16(index,row+40)&0xf000;
      cursor+=46+n+u16(index,row+30)+u16(index,row+32);
      if(cursor>length)throw invalid();
      if(n>1024||mode&&mode!==0x4000&&mode!==0x8000){files.index.skipped++;continue;}
      const raw=new Uint8Array(index.buffer,index.byteOffset+row+46,n);
      // bsdtar includes "./" for the root. Keep raw names for local header checks.
      const decoded=filename(raw,flags).replaceAll("\\","/");
      files.add(decoded,decoded.endsWith("/")||mode===0x4000,{raw,flags,limit:at,
        crc:u32(index,row+16),packed:u32(index,row+20),size:u32(index,row+24),
        method:u16(index,row+10),offset:u32(index,row+42)});
    }
    if(cursor!==length)throw invalid();
    // A local file picker can reopen the path for the final download.
    // Retain the bounded directory and end record for that comparison.
    source.expectRange?.(at,index);
    source.expectRange?.(source.size-tail.byteLength,tail);
    return files.index;
  }

  const crcTable=Uint32Array.from({length:256},(_,x)=>{
    for(let i=0;i<8;i++)x=(x>>>1)^(x&1?0xedb88320:0);
    return x;
  });
  // A selected ZIP member and each related image are independent reads.
  function selected(input,file,signal){
    return extract(file.entry||file.blob?input:input.group?.()||input,file,signal);
  }
  async function extract(input,file,signal){
    if(file.size>filePreview.fileLimit)throw Error("单个文件解压后不能超过 64 MiB。");
    if(file.entry||file.blob){
      const blob=file.blob||await input.member(file.entry,signal);
      if(blob.size!==file.size)throw Error("FILE_CHANGED");
      return blob;
    }
    const {offset,limit,flags,method,raw,size,packed,crc}=file;
    if(flags&0x41||method===99)throw Error("无法预览加密文件。");
    if(method!==0&&method!==8)throw Error("暂不支持这个文件的压缩方式。");
    if(offset+30+raw.length>limit)throw invalid();
    const header=await bytes(input,offset,30+raw.length,signal);
    const start=offset+30+raw.length+u16(header,28);
    if(start+packed>limit||u32(header,0)!==0x04034b50||u16(header,6)!==flags||
       u16(header,8)!==method||u16(header,26)!==raw.length||raw.some((b,i)=>header.getUint8(30+i)!==b))throw invalid();
    if(!method&&packed!==size)throw invalid();
    if(signal.aborted)throw Error("CANCELLED");
    const cached=await input.cachedRange?.(start,packed,()=>!signal.aborted);
    if(cached)input={read:(at,n)=>cached.slice(at-start,at-start+n)};
    // Pull only this member, with backpressure through the decompressor.
    // Preserve transport errors separately from invalid deflate data.
    let decoder;
    if(method===8){
      try{decoder=new DecompressionStream("deflate-raw");}
      catch{throw Error("此设备不支持解压 DEFLATE 文件。");}
    }
    let pos=start,readError;
    const end=start+packed;
    let source=new ReadableStream({
      async pull(controller){
        if(pos===end)return controller.close();
        try{
          const length=Math.min(192*1024,end-pos);
          const part=await bytes(input,pos,length,signal);
          pos+=length;
          controller.enqueue(new Uint8Array(part.buffer));
        }catch(e){readError=e;controller.error(e);}
      }
    });
    if(decoder)source=source.pipeThrough(decoder);
    const reader=source.getReader(),parts=[];
    const stop=()=>reader.cancel().catch(()=>{});
    signal.addEventListener("abort",stop,{once:true});
    let actual=0,sum=-1,yieldAt=1024*1024;
    try{
      for(;;){
        const {done,value}=await reader.read();
        if(done)break;
        if((actual+=value.length)>size)throw invalid();
        for(let i=0;i<value.length;i++)sum=crcTable[(sum^value[i])&255]^(sum>>>8);
        parts.push(value);
        // Buffered reads can resolve back to back. Let a pending Back or
        // Close run between blocks of a large file even on a slow device.
        if(actual>=yieldAt&&actual<size){
          await new Promise(resolve=>setTimeout(resolve,0));
          if(signal.aborted)throw Error("CANCELLED");
          yieldAt=actual+1024*1024;
        }
      }
      if(actual!==size||(~sum>>>0)!==crc)throw invalid();
      return new Blob(parts);
    }catch{stop();throw readError||invalid();}
    finally{signal.removeEventListener("abort",stop);}
  }

  // A part name is resolved only within the verified ZIP. The slide reader
  // can reuse the index while starting a fresh byte budget for each page.
  async function office(source,signal){
    const input=source instanceof Blob?{size:source.size,read:(at,n)=>source.slice(at,at+n)}:source;
    const index=await directory(input,signal);
    if(index.skipped)throw invalid();
    const lookup=path=>path.split("/").reduce((part,key)=>part?.children?.get(key),index.root);
    function reader(signal,initial=false){
      const parts=initial?input:input.group?.()||input;
      let remaining=1024*1024;
      async function xml(path,tag){
        const member=lookup(path);
        if(!member?.size||member.size>512*1024||(remaining-=member.size)<0)throw invalid();
        const data=await extract(parts,member,signal),text=utf8.decode(await data.arrayBuffer());
        // No DTD, entity declarations or stylesheet instructions. Keep the
        // parsed tree bounded even for archives with many tiny, empty cells.
        if(signal.aborted||!text.trimEnd().endsWith(">")||/<\?|<!(?:DOCTYPE|ENTITY)/i.test(text.replace(/^<\?xml\s[^?]*\?>/,""))||
           (text.match(/</g)||[]).length>16000)throw invalid();
        const doc=new DOMParser().parseFromString(text,"application/xml");
        if(doc.documentElement.localName!==tag||doc.querySelector("parsererror"))throw invalid();
        return doc;
      }
      return {xml,lookup,read:member=>extract(parts,member,signal)};
    }
    return {index,reader,...reader(signal,true)};
  }

  // Resolve the first visible sheet through its relationship, never a URL or another host path.
  const sheetLimit={rows:100,columns:24,chars:512};
  async function worksheet(blob,signal,brief=true){
    if(signal.aborted||blob.size>filePreview.cardLimit)throw invalid();
    const {index,xml}=await office(blob,signal);
    const all=(node,tag)=>node.getElementsByTagNameNS("*",tag);
    const book=await xml("xl/workbook.xml","workbook");
    const rels=await xml("xl/_rels/workbook.xml.rels","Relationships");
    const links=new Map(Array.from(all(rels,"Relationship"),r=>[r.getAttribute("Id"),r]));
    let target,name;
    for(const sheet of all(book,"sheet")){
      if((sheet.getAttribute("state")||"visible")!=="visible")continue;
      const id=Array.from(sheet.attributes).find(a=>a.localName==="id")?.value;
      const rel=id&&links.get(id);
      if(!rel)throw invalid();
      if(rel.getAttribute("Type")?.endsWith("/chartsheet"))continue;
      if((rel.getAttribute("TargetMode")||"Internal")!=="Internal")throw invalid();
      target=rel.getAttribute("Target")?.replace(/^\/xl\//,"");
      if(!/^worksheets\/[\w.-]+\.xml$/.test(target))throw invalid();
      name=sheet.getAttribute("name")?.slice(0,64);
      break;
    }
    if(!target)return null;
    const sheetData=await xml("xl/"+target,"worksheet");
    const hidden=node=>["1","true"].includes(node.getAttribute("hidden"));
    const omit=new Uint8Array(16385),columns=[];
    for(const col of all(sheetData,"col")){
      if(hidden(col))omit.fill(1,Number(col.getAttribute("min")),Number(col.getAttribute("max"))+1);
    }
    const limit=brief?{rows:3,columns:3,chars:80}:sheetLimit;
    for(let i=1;i<omit.length&&columns.length<limit.columns;i++)if(!omit[i])columns.push(i);
    // Only direct text and formatted runs count. Decode reused strings once,
    // and cap each displayed value before it can be repeated across the grid.
    const child=(node,tag)=>Array.from(node.children).find(e=>e.localName===tag);
    const strings=node=>Array.from(node?.children||[],e=>
      e.localName==="t"?e.textContent:e.localName==="r"?child(e,"t")?.textContent:"").join("");
    let shared,clipped=false;
    const rows=[];
    for(const row of all(sheetData,"row")){
      if(hidden(row)||row.parentNode.localName!=="sheetData")continue;
      const values=[];
      let column=0;
      for(const cell of row.children){
        if(cell.localName!=="c")continue;
        const ref=cell.getAttribute("r")?.match(/^([A-Z]{1,3})\d+$/);
        if(!ref&&cell.hasAttribute("r"))throw invalid();
        column=ref?Array.from(ref[1]).reduce((n,c)=>26*n+c.charCodeAt(0)-64,0):column+1;
        if(omit[column])continue;
        const position=columns.indexOf(column);
        if(position<0){clipped=true;continue;}
        // Use only literal or previously cached values. Never evaluate formulas.
        const type=cell.getAttribute("t");
        let value=type==="inlineStr"?strings(child(cell,"is")):child(cell,"v")?.textContent||"";
        if(type==="s"&&value){
          shared??=Array.from(all(await xml("xl/sharedStrings.xml","sst"),"si"),strings);
          if(!/^\d+$/.test(value)||Number(value)>=shared.length)throw invalid();
          value=shared[Number(value)];
        }
        if(value.length>limit.chars){
          clipped=true;
          value=value.slice(0,limit.chars).replace(/[\ud800-\udbff]$/,"")+"…";
        }
        if(value)values[position]=value;
      }
      if(values.length)rows.push(values);
      if(brief&&rows.length===limit.rows)break;
      if(rows.length>limit.rows){clipped=true;rows.pop();break;}
    }
    const width=Math.max(0,...rows.map(row=>row.length));
    return {name,index,clipped,rows:rows.map(row=>Array.from({length:width},(_,i)=>row[i]??""))};
  }

  async function mount({view,signal,copy,report,archive,openHint,intro}){
    // Downloading the same stale version will fail too. Only recommend
    // another reader when we can still open the original archive.
    const explain=e=>failure(e)+(connectionInterrupted(e)||
      ["FILE_CHANGED","DENIED","FILE_EXPIRED","FILE_TOO_LARGE"].includes(e.message)?"":openHint);
    const list=el("section",null,"archiveList"),hint=el("p","正在读取目录…","archiveHint");
    view.append(list);list.append(hint);
    let index=archive.index;
    try{index??=await (archive.stream?streams(archive,signal):directory(archive.opening||archive.source,signal));}
    catch(e){
      if(signal.aborted)return;
      hint.textContent=explain(e);
      archive.invalidate?.(e);
      if(connectionInterrupted(e)){
        list.append(button("重试","border",archive.reopen));
        archive.offerCopy?.(list);
      }
      return;
    }
    if(signal.aborted)return;
    if(intro)view.insertBefore(intro,list);
    const {root,skipped}=index;
    const order=new Intl.Collator("zh",{numeric:true});
    let current=archive.folder||root,reading,clearError;
    const cancelRead=()=>{reading?.abort();reading=null;};
    signal.addEventListener("abort",()=>{
      cancelRead();clearError?.();
      archive.up=null;
      // Switching to the sheet discards measured heights for wrapped names.
      if(archive.worksheet){
        archive.folder=current;archive.focus=null;
        archive.visit={...viewport.location(),width:list.clientWidth,height:list.clientHeight};
      }
    },{once:true});
    // Keep a visible selection reachable on rotation. A deliberate scroll
    // away from the focused file must not drag the reader back to it.
    let width,height,pin,viewport;
    const resized=()=>width!==list.clientWidth||height!==list.clientHeight;
    function remember(){
      if(resized())return;
      const row=document.activeElement;
      pin=null;
      if(!list.contains(row)||!row.matches(".archiveRow"))return;
      const box=list.getBoundingClientRect(),rect=row.getBoundingClientRect();
      if(rect.bottom>box.top+48&&rect.top<box.bottom)pin=row;
    }
    const resize=new ResizeObserver(()=>{
      viewport?.paint();
      if(pin&&resized()&&pin===document.activeElement)pin.scrollIntoView({block:"nearest"});
      width=list.clientWidth;height=list.clientHeight;remember();
    });
    resize.observe(list);
    list.addEventListener("scroll",()=>{viewport?.paint();remember();},{signal,passive:true});
    list.addEventListener("focusin",remember,{signal});
    signal.addEventListener("abort",()=>resize.disconnect(),{once:true});
    function draw(folder,focus,visit=focus&&folder.visit){
      // The next row (or Download) may move under the first click.
      if(current!==folder)++sheetPage;
      cancelRead();clearError?.();current=folder;list.replaceChildren();
      // Keep macOS sidecars available after the ordinary files and folders.
      const auxiliary=entry=>entry.children?folder===root&&entry.name==="__MACOSX":
        entry.name===".DS_Store"||entry.name.startsWith("._")&&folder.children.has(entry.name.slice(2));
      const entries=Array.from(folder.children.values()).sort((a,b)=>
        Number(auxiliary(a))-Number(auxiliary(b))||Number(!!b.children)-Number(!!a.children)||order.compare(a.name,b.name));
      const label=entry=>entry.name+(entry.children?"/":"");
      copy("复制目录",entries.length?()=>entries.map(label).join("\n"):null);
      const paths=[];
      for(let p=folder;p.parent;p=p.parent)paths.unshift(p.name);
      const bar=el("div",null,"archiveBar");
      if(folder.parent){
        const up=button("","quiet",()=>draw(folder.parent,folder));
        up.setAttribute("aria-label","上一级目录");up.append(icon("back"));bar.append(up);
      }
      const path=el("b");
      path.title=paths.join(" / ")||"压缩包目录";
      path.append(el("bdi",path.title));
      bar.append(path,el("small",entries.length+" 项"));
      list.append(bar);
      if(folder===root&&skipped)list.append(el("p","已略过 "+skipped+" 个路径过长、不安全、重复或无法识别的条目。","archiveHint"));
      else if(!entries.length)list.append(el("p","此目录为空","archiveHint"));
      const rows=el("div",null,"archiveRows");list.append(rows);
      function item(entry){
        const row=button("","quiet archiveRow",async()=>{
          if(signal.aborted)return;
          if(entry.children){folder.visit=viewport.location(entry.name);draw(entry);return;}
          cancelRead();
          const request=reading=new AbortController();
          clearError?.();row.setAttribute("aria-busy","true");
          try{
            // A cancelled range read may still be on the wire. Unlock the
            // old row immediately so it can be selected again.
            const cancelled=new Promise(done=>request.signal.addEventListener("abort",done,{once:true}));
            // Keep the directory and Back action available until even the
            // member's type is known. Avoid an intermediate loading dialog.
            async function prepare(){
              const member=await selected(archive.source,entry,request.signal);
              if(!request.signal.aborted)return {member,kind:await archive.inspect(member)};
            }
            const ready=await Promise.race([prepare(),cancelled]);
            if(!request.signal.aborted)archive.show(entry.name,ready.member,ready.kind,{
              index,worksheet:archive.worksheet,folder:current,focus:entry,visit:viewport.location(entry.name),path:[...paths,entry.name].join("/")
            });
          }catch(e){
            if(!request.signal.aborted)
              clearError=report(explain(e),e);
          }finally{
            if(reading===request)reading=null;
            row.removeAttribute("aria-busy");
          }
        },{keepFocus:true});
        row.append(icon(entry.children?"folder":"document"),el("span",entry.name),
          entry.children?icon("chevron"):el("small",archive.size(entry.size)));
        row.fileItem=entry;
        return row;
      }
      viewport=directoryWindow(list,rows,item,48);
      // A cached index renders before the footer is attached. Place the
      // selected item once the final viewport size is known.
      const mount=()=>{
        if(signal.aborted||!rows.isConnected)return;
        viewport.set(entries,visit?.top??0,focus?.name??visit?.name,visit?.inset??48,!!focus);
        // A sheet toggle need not reveal the whole row on a short screen.
        if(!focus&&visit?.name&&visit.width===list.clientWidth&&visit.height===list.clientHeight)
          list.scrollTop+=viewport.insetOf(visit.name)-visit.inset;
        if(!focus&&!visit&&folder!==root)bar.querySelector("button")?.focus({preventScroll:true});
      };
      if(focus)queueMicrotask(mount);else mount();
    }
    archive.up=()=>{
      if(!current.parent)return false;
      draw(current.parent,current);
      return true;
    };
    draw(current,archive.focus,archive.visit);
  }
  function related(source,index,parts,limit,signal){
    const member=parts.reduce((folder,name)=>folder?.children?.get(name),index.root);
    if(member?.size&&member.size<=limit)return selected(source,member,signal);
  }
  return {mount,worksheet,sheetLimit,office,streamName,related};
})();
