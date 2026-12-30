//! Guide: docs/components/files.md
"use strict";
// Read only parts in the selected snapshot. Never resolve a relationship as
// a browser URL, embed an Office viewer, execute fields or run macros.
const officePreview=(()=>{
  const supported=/\.(?:docx?|pptx?)$/i,legacy=/\.(?:doc|ppt)$/i;
  const children=(node,kind)=>Array.from(node?.children||[]).filter(n=>n.localName===kind);
  const find=(node,kind)=>node?.getElementsByTagNameNS("*",kind)[0];
  const attr=(node,key)=>Array.from(node?.attributes||[]).find(a=>a.localName===key)?.value;
  const missing=()=>Error("OFFICE_FORMAT");
  const relPath=file=>file.replace(/([^/]+)$/,"_rels/$1.rels");
  async function links(reader,file,kind){
    const path=relPath(file);
    if(!reader.lookup(path))return new Map();
    const xml=await reader.xml(path,"Relationships"),map=new Map();
    for(const rel of children(xml.documentElement,"Relationship")){
      if((attr(rel,"TargetMode")||"Internal")!=="Internal"||!attr(rel,"Type")?.endsWith("/"+kind))continue;
      const target=attr(rel,"Target")||"",id=attr(rel,"Id");
      if(!id||!target||/[:\\?#\u0000-\u001f]/.test(target))continue;
      const parts=target.startsWith("/")?[]:file.split("/").slice(0,-1);
      for(const part of target.split("/")){
        if(part===".."){if(!parts.length)throw missing();parts.pop();}
        else if(part&&part!==".")parts.push(part);
      }
      if(map.has(id))throw missing();
      map.set(id,parts.join("/"));
    }
    return map;
  }

  // A single page owns all its image URLs. Switching pages releases them.
  function pictures(reader,file,signal){
    const pending=[];
    function add(parent,drawing){
      const id=attr(find(drawing,"blip"),"embed");
      if(!id)return;
      const slot=el("span","[图片]","officeImage");
      parent.append(slot);pending.push({slot,id});
    }
    async function load(){
      if(!pending.length)return;
      const images=await links(reader,file,"image");
      let remaining=8*1024*1024;
      const urls=new Map();
      signal.addEventListener("abort",()=>{for(const url of urls.values())URL.revokeObjectURL(url);},{once:true});
      for(const {slot,id} of pending.slice(0,24)){
        if(signal.aborted)return;
        const path=images.get(id);
        if(!path?.startsWith(file.split("/")[0]+"/media/"))continue;
        const member=reader.lookup(path);
        if(!member?.size||member.size>4*1024*1024)continue;
        if(!urls.has(path)){
          if(member.size>remaining)continue;
          remaining-=member.size;
          const blob=await reader.read(member);
          const header=new Uint8Array(await blob.slice(0,12).arrayBuffer());
          const mime=header[0]===137&&header[1]===80&&header[2]===78&&header[3]===71?"image/png":
            header[0]===255&&header[1]===216&&header[2]===255?"image/jpeg":"";
          if(signal.aborted)return;
          if(!mime)continue;
          urls.set(path,URL.createObjectURL(blob.slice(0,blob.size,mime)));
        }
        const image=el("img");image.alt="文档图片";image.decoding="async";
        image.src=urls.get(path);slot.replaceChildren(image);
      }
    }
    return {add,load};
  }

  async function word(reader,signal,brief){
    const file="word/document.xml",doc=await reader.xml(file,"document");
    const ns=doc.documentElement.namespaceURI,body=find(doc,"body");
    if(!body||!["http://schemas.openxmlformats.org/wordprocessingml/2006/main",
      "http://purl.oclc.org/ooxml/wordprocessingml/main"].includes(ns))throw missing();
    const parts=[],images=pictures(reader,file,signal);
    const node=el("article",null,"fileMarkdown wordText");
    function walk(source,parent,depth){
      if(depth>96)throw missing();
      if(source.namespaceURI!==ns)return;
      const tag=source.localName;
      let block;
      switch(tag){
        case "del":case "moveFrom":case "object":case "pict":case "rPr":case "pPr":return;
        case "drawing":if(!brief)images.add(parent,source);return;
        case "tbl":block=el("table");break;
        case "tr":block=el("tr");break;
        case "tc":block=el("td");break;
        case "p":{
          const properties=children(source,"pPr")[0];
          const style=attr(find(properties,"pStyle"),"val")||"";
          block=el(/^(?:title|heading1|标题1)$/i.test(style)?"h2":/^(?:heading|标题)\d/i.test(style)?"h3":"p");
          if(find(properties,"numPr"))block.classList.add("wordBullet");
          break;
        }
        case "r":{
          const props=children(source,"rPr")[0];
          const enabled=key=>{const flag=find(props,key);return flag&&!/^(0|false|off)$/.test(attr(flag,"val"));};
          if(enabled("vanish")||enabled("webHidden"))return;
          if(enabled("b"))block=el("strong");
          if(enabled("i")){
            const italic=el("em");
            if(block){parent.append(block);parent=block;}
            block=italic;
          }
          break;
        }
        case "t":case "tab":case "br":case "cr":{
          const text=tag==="t"?source.textContent:tag==="tab"?"\t":"\n";
          parts.push(text);parent.append(text);return;
        }
      }
      if(block)parent.append(block);
      for(const child of source.children)walk(child,block||parent,depth+1);
      if(tag==="p"){parts.push("\n");parent.append("\n");}
      if(tag==="tc"&&source.nextElementSibling){
        if(parts.at(-1)==="\n")parts.pop();
        parts.push("\t");
      }
    }
    walk(body,node,0);
    const text=parts.join("").trim();
    if(!text&&!node.querySelector(".officeImage"))throw missing();
    return {node,text,images};
  }

  // Slide numbers are positions in sldIdLst, not numeric suffixes on filenames.
  async function slides(pkg){
    const file="ppt/presentation.xml",doc=await pkg.xml(file,"presentation");
    const paths=await links(pkg,file,"slide");
    const ids=children(find(doc,"sldIdLst"),"sldId");
    if(!ids.length||ids.length>1024)throw missing();
    const pages=ids.map(id=>{
      const rid=Array.from(id.attributes).find(a=>a.localName==="id"&&a.namespaceURI)?.value;
      const target=paths.get(rid);
      if(!/^ppt\/slides\/[^/]+\.xml$/i.test(target))throw missing();
      return target;
    });
    const size=find(doc,"sldSz"),w=Number(attr(size,"cx"))||12192000,h=Number(attr(size,"cy"))||6858000;
    if(!(w>0&&h>0&&w/h>=0.4&&w/h<=4))throw missing();
    return {count:pages.length,async page(n,signal,brief=false,initial=false){
      const reader=pkg.reader(signal,initial),file=pages[n],doc=await reader.xml(file,"sld");
      const shapes=find(doc,"spTree");
      if(!shapes)throw missing();
      const images=pictures(reader,file,signal),parts=[],node=el("div",null,"slidePaper");
      node.style.setProperty("--slide-ratio",w/h);
      const color=n=>{
        const value=attr(find(n,"srgbClr"),"val");
        if(/^[0-9a-f]{6}$/i.test(value))return "#"+value;
      };
      node.style.backgroundColor=color(find(doc,"bg"))||"#fff";
      const elements=Array.from(shapes.getElementsByTagNameNS("*","*")).filter(e=>["pic","sp","graphicFrame"].includes(e.localName));
      if(elements.length>768)throw missing();
      let line=0;
      for(const shape of elements){
        const pic=shape.localName==="pic";
        const paragraphs=Array.from(shape.getElementsByTagNameNS("*","p"));
        const text=paragraphs.map(p=>Array.from(p.getElementsByTagNameNS("*","t"),t=>t.textContent).join("")).join("\n").trim();
        if(text)parts.push(text);
        if(brief)continue;
        const xfrm=find(shape,"xfrm"),off=find(xfrm,"off"),ext=find(xfrm,"ext");
        const fill=color(children(find(shape,"spPr"),"solidFill")[0]);
        if(!pic&&!text&&!fill)continue;
        const box=el("div",null,"slideShape");
        if(fill)box.style.backgroundColor=fill;
        const title=/^(title|ctrTitle)$/.test(attr(find(shape,"ph"),"type"));
        const num=(a,k)=>Number(attr(a,k));
        const left=num(off,"x")/w,top=num(off,"y")/h,cx=num(ext,"cx")/w,cy=num(ext,"cy")/h;
        if([left,top,cx,cy].every(v=>Number.isFinite(v)&&Math.abs(v)<=5)&&cx>0&&cy>0){
          Object.assign(box.style,{left:left*100+"%",top:top*100+"%",width:cx*100+"%",height:cy*100+"%"});
        }else{
          const y=title?6:Math.max(22,line);
          Object.assign(box.style,{left:"6%",top:y+"%",width:"88%",height:title?"16%":Math.max(12,94-y)+"%"});
          line=y+Math.max(14,paragraphs.length*7);
        }
        if(pic)images.add(box,shape);
        else for(const p of paragraphs){
          const style=find(p,"rPr")||find(p,"defRPr");
          const size=Number(attr(style,"sz"))*127/w*100|| (title?4.4:2.6);
          const row=el("div",Array.from(p.getElementsByTagNameNS("*","t"),t=>t.textContent).join(""));
          row.style.fontSize=Math.min(14,Math.max(.6,size))+"cqw";
          if(title||attr(style,"b")==="1")row.style.fontWeight="bold";
          const ink=color(style);
          if(ink)row.style.color=ink;
          const align=attr(find(p,"pPr"),"algn");
          if(align==="ctr"||align==="r")row.style.textAlign=align==="ctr"?"center":"right";
          box.append(row);
        }
        node.append(box);
      }
      return {node,text:parts.join("\n"),images};
    }};
  }

  async function open(source,name,signal,brief=false){
    if(legacy.test(name)){
      if(!(source instanceof Blob)||source.size>16*1024*1024)throw missing();
      const content=binaryOffice.read(await source.arrayBuffer(),name);
      if(typeof content==="string")return {node:el("article",content,"fileMarkdown wordText"),text:content};
      return {count:content.length,async page(n){return {text:content[n],node:null};}};
    }
    const pkg=await archivePreview.office(source,signal);
    return /\.docx$/i.test(name)?word(pkg,signal,brief):slides(pkg);
  }
  async function excerpt(source,name,signal){
    const doc=await open(source,name,signal,true);
    return doc.page?(await doc.page(0,signal,true,true)).text:doc.text;
  }
  async function mount({view,source,name,archive,signal,copy,openHint,report,showPages,followParagraph}){
    const wait=el("p","正在读取文档…","previewWait");
    wait.setAttribute("role","status");view.append(wait);
    let doc;
    const fail=e=>{
      if(signal.aborted)return;
      const interrupted=connectionInterrupted(e);
      const reason=e.message==="FILE_CHANGED"||e.message==="DENIED"||interrupted?failure(e):
        (legacy.test(name)?"无法提取旧版 Office 文本。支持未加密的常用 97–2003 文档，最大 16 MiB。":"无法预览此文档或内容超过预览上限。")+openHint;
      if(view.contains(document.activeElement))$("fileClose").focus({preventScroll:true});
      view.replaceChildren(el("p",reason,"unavailable"));
      if(interrupted&&archive){
        view.append(button("重试","border",archive.reopen));
        archive.offerCopy(view);
      }
    };
    if(source?.pages){
      wait.textContent="正在生成页面…";
      try{
        const pages=await source.pages(signal);
        if(signal.aborted)return;
        wait.remove();
        return showPages(pages);
      }catch(e){
        if(signal.aborted)return;
        if(e.message!=="OFFICE_UNAVAILABLE"){fail(e);return;}
        wait.textContent="正在读取简化视图…";
      }
    }
    try{
      if(legacy.test(name)&&source?.smallFile)source=await source.smallFile(16*1024*1024,()=>!signal.aborted);
      doc=await open(archive?.opening||source?.group?.()||source,name,signal);
    }catch(e){fail(e);return;}
    if(signal.aborted)return;
    wait.remove();
    if(!doc.page){
      doc.node.tabIndex=0;doc.node.setAttribute("aria-label","Word 正文");
      view.append(el("small",legacy.test(name)?"旧版 Word · 正文文本":"Word · 简化排版","workbookHint"),doc.node);
      if(!legacy.test(name))followParagraph(doc.node);
      if(doc.text)copy("复制正文",()=>doc.text);
      try{await doc.images?.load();}catch(e){if(!signal.aborted)report(failure(e),e);}
      return;
    }
    const bar=el("div",null,"pdfBar"),select=el("select",null,"slideNumber");
    const holder=el("section",null,"slideViewer"),mode=button("文字","quiet previewToggle",()=>{
      reading=!reading;show();
    },{keepFocus:true});
    const prev=button("‹","quiet",()=>go(index-1),{keepFocus:true});
    const next=button("›","quiet",()=>go(index+1),{keepFocus:true});
    prev.setAttribute("aria-label","上一页");next.setAttribute("aria-label","下一页");
    select.setAttribute("aria-label","幻灯片页码");
    for(let i=0;i<doc.count;i++)select.add(new Option((i+1)+" / "+doc.count,String(i)));
    select.onchange=()=>go(Number(select.value));
    const pages=pickers.field(select);
    if(mobile)pages.trigger.classList.add("slideNumber");
    bar.append(prev,pages.node,next,el("small",legacy.test(name)?"仅文字":"简化排版"));
    view.append(bar,holder);
    let index=0,active,current,clearError,reading=legacy.test(name);
    if(!reading)$("previewTools").prepend(mode);
    signal.addEventListener("abort",()=>active?.abort(),{once:true});
    function show(){
      if(!current)return;
      mode.textContent=reading?"幻灯片":"文字";
      const page=reading?el("article",current.text||"本页没有可提取的文字。","fileMarkdown wordText"):current.node;
      page.tabIndex=0;page.setAttribute("aria-label","第 "+(index+1)+" 张幻灯片");
      holder.replaceChildren(page);
    }
    async function go(n,initial=false){
      if(signal.aborted||n<0||n>=doc.count)return;
      active?.abort();clearError?.();
      // Keep keyboard navigation in the page controls when Retry disappears
      // or an arrow becomes disabled at the first or last slide.
      const focus=document.activeElement;
      if(holder.contains(focus)||focus===prev&&n===0||focus===next&&n===doc.count-1)
        pages.trigger.focus({preventScroll:true});
      const ctl=active=new AbortController();
      index=n;current=null;select.value=String(n);pages.sync();prev.disabled=n===0;next.disabled=n===doc.count-1;
      mode.disabled=true;copy("复制本页文字");holder.replaceChildren(wait);
      try{
        const page=await doc.page(n,ctl.signal,false,initial);
        if(ctl.signal.aborted)return;
        current=page;mode.disabled=false;show();
        if(page.text)copy("复制本页文字",()=>page.text);
        await page.images?.load();
      }catch(e){
        if(ctl.signal.aborted)return;
        if(e.message==="FILE_CHANGED"||e.message==="DENIED"){current=null;copy("");mode.remove();fail(e);return;}
        if(current){clearError=report(failure(e),e);return;}
        const interrupted=connectionInterrupted(e);
        holder.replaceChildren(el("p",interrupted?failure(e):"此页暂时无法预览。","unavailable"),button("重试","border",()=>go(n)));
        if(interrupted)archive?.offerCopy(holder);
      }
    }
    await go(0,true);
  }
  return {supported,legacy,excerpt,mount};
})();
