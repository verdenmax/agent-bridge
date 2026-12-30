//! Guide: docs/components/files.md
"use strict";
// Parse in inert template contents. Build a fresh static tree, never import an
// input node, resource address, event handler or CSS rule into the console.
const htmlPreview=(()=>{
  const tags=new Set(("article section main header footer nav aside div span h1 h2 h3 h4 h5 h6 p hr br "+
    "b i u s del ins strong em small sub sup mark pre code kbd samp var blockquote cite q time address "+
    "figure figcaption ol ul li dl dt dd table caption thead tbody tfoot tr th td colgroup col details summary").split(" "));
  const skip=new Set(("script noscript template link meta base title iframe object embed video audio canvas "+
    "input textarea select option button portal frame frameset fencedframe").split(" "));
  const properties=("color background-color font-family font-size font-weight font-style line-height letter-spacing "+
    "text-align text-decoration-line text-decoration-color text-transform white-space vertical-align word-break "+
    "overflow-wrap display width height max-width max-height box-sizing border-collapse border-spacing "+
    "flex-direction flex-wrap justify-content align-items align-self flex-grow flex-shrink row-gap column-gap "+
    "list-style-type opacity visibility").split(" ");
  for(const side of ["top","left","right","bottom"]){
    properties.push("padding-"+side,"margin-"+side);
    for(const key of ["color","style","width"])properties.push("border-"+side+"-"+key);
  }
  for(const corner of ["top-left","top-right","bottom-left","bottom-right"])
    properties.push("border-"+corner+"-radius");
  function declarations(from,to){
    for(const key of properties){
      const value=from.getPropertyValue(key);
      if(!value||value.length>144||/[\\{};@]|(?:url|var|env|attr|image|paint|calc|expression)\s*\(/i.test(value))continue;
      if(value.includes("(")&&!/^rgba?\([\d., %/]+\)$/i.test(value))continue;
      if(key==="display"&&!/^(none|inline|inline-block|block|flex|inline-flex|table|table-cell|table-row|list-item)$/.test(value))continue;
      if(/(?:\d{5}|\d[eE][+-]?\d)/.test(value))continue;
      to.setProperty(key,value,from.getPropertyPriority(key));
    }
  }
  function stylesheet(root,styles){
    if(!styles.length||!CSSStyleSheet.prototype.replaceSync||!("adoptedStyleSheets" in root))return;
    const source=new CSSStyleSheet(),output=new CSSStyleSheet();
    // Only simple tag, class and ID selectors. No imports, nesting, pseudo
    // selectors, attribute selectors, animations or references to the host.
    source.replaceSync(styles.join("\n"));
    let count=0;
    for(const rule of source.cssRules){
      if(rule.type!==1||rule.selectorText.length>256)continue;
      for(const part of rule.selectorText.split(",")){
        const selector=part.trim();
        if(!/^[\p{L}\p{M}\p{N}_.#-]+(?:\s+[\p{L}\p{M}\p{N}_.#-]+){0,3}$/u.test(selector)||++count>256)continue;
        try{
          // Links and images are inert placeholders. Keep the original tag
          // selectors distinct without changing their CSS specificity.
          const mapped=selector.replace(/(^|\s)(a|img|span)(?=[.#\s]|$)/gi,(_,space,tag)=>
            space+(tag.toLowerCase()==="span"?"span:where(:not([data-tag]))":
              "span:where([data-tag="+tag.toLowerCase()+"])"));
          const at=output.insertRule(mapped+"{}",output.cssRules.length);
          declarations(rule.style,output.cssRules[at].style);
        }catch{} // Unsupported selectors do not prevent reading the rest.
      }
    }
    return output;
  }
  // Observe placeholders only in the open reader, never in message excerpts.
  // Only bytes from the authorized loader or inline raster data reach an img.
  function pictures(reader,slots,load,signal,changed){
    const pending=[],seen=new Map(),urls=[],interrupted=new Set();
    let running=false,remaining=12*1024*1024;
    const identity=raw=>load?.key&&!/^data:/i.test(raw)?load.key(raw):raw;
    const observer=new IntersectionObserver(entries=>{
      for(const item of entries)if(item.isIntersecting){
        observer.unobserve(item.target);pending.push(item.target);
      }
      pump();
    },{root:reader,rootMargin:"160px"});
    // Only interrupted references rejoin the visibility queue. Rechecking a
    // repeated image still uses a single authorized read in this document.
    function reconnect(){
      for(const [slot,raw] of slots)if(interrupted.has(identity(raw)))observer.observe(slot);
      interrupted.clear();
    }
    signal.addEventListener("abort",()=>{
      observer.disconnect();pending.length=0;
      for(const url of urls)URL.revokeObjectURL(url);
    },{once:true});
    async function resolve(raw){
      const limit=Math.min(4*1024*1024,remaining);
      if(!limit)return;
      let blob;
      const data=/^data:image\/(?:png|jpeg|webp|gif);base64,/i.exec(raw);
      if(data){
        if(raw.length>limit*4/3+100)return;
        blob=new Blob([fileSnapshots.decode(raw.slice(data[0].length))]);
      }else blob=await load?.(raw,limit,signal);
      if(signal.aborted||!blob?.size||blob.size>limit)return;
      remaining-=blob.size;
      const h=new Uint8Array(await blob.slice(0,12).arrayBuffer());
      const type=h[0]===137&&h[1]===80&&h[2]===78&&h[3]===71?"png":
        h[0]===255&&h[1]===216&&h[2]===255?"jpeg":
        h[0]===71&&h[1]===73&&h[2]===70?"gif":
        String.fromCharCode(...h.slice(0,4),...h.slice(8,12))==="RIFFWEBP"?"webp":null;
      if(signal.aborted||!type)return;
      const url=URL.createObjectURL(blob.slice(0,blob.size,"image/"+type));
      urls.push(url);return url;
    }
    async function pump(){
      if(running)return;
      running=true;
      try{
        while(pending.length&&!signal.aborted){
          const slot=pending.shift(),raw=slots.get(slot);
          // Switching to source can detach the reader while a sibling loads.
          if(!slot.isConnected){observer.observe(slot);continue;}
          const key=identity(raw);
          if(!key||interrupted.has(key)||!slot.getClientRects().length||getComputedStyle(slot).visibility==="hidden")continue;
          if(!seen.has(key)){
            const started=fileConnection;
            try{seen.set(key,await resolve(raw));}
            catch(e){
              if(!signal.aborted&&connectionInterrupted(e)){
                interrupted.add(key);
                if(online&&started!==fileConnection)reconnect();
              }else seen.set(key,null);
              continue;
            }
          }
          const url=seen.get(key);
          if(!url||signal.aborted)continue;
          const img=el("img");img.decoding="async";img.alt=slot.textContent;
          img.style.cssText="max-width:100%;height:auto;vertical-align:middle";
          img.src=url;
          try{await img.decode();}catch{continue;}
          if(!signal.aborted){slot.replaceChildren(img);changed();}
        }
      }finally{running=false;}
    }
    for(const slot of slots.keys())observer.observe(slot);
    return reconnect;
  }
  function render(text,load,signal){
    // A template fragment discards the opening body tag. Parse in an HTML
    // context in the template's inert owner document to retain its attributes.
    const inert=document.createElement("template").content.ownerDocument;
    if(inert.defaultView)throw Error("UNAVAILABLE");
    const source=inert.createElement("html");
    source.innerHTML=text;
    const original=source.querySelector(":scope > body");
    if(!original)throw Error("EMPTY");
    const reader=el("section",null,"fileHtml"),root=reader.attachShadow({mode:"open"});
    const body=document.createElement("body"),styles=[],slots=new Map();
    let nodes=0,styleSize=0;
    const scratch=document.createElement("div").style;
    function attributes(node,clean){
      if(node.localName==="img"||node.localName==="a")clean.dataset.tag=node.localName;
      for(const key of ["class","id","dir","lang"]){
        const value=node.getAttribute(key);
        if(value&&value.length<=256)clean.setAttribute(key,value);
      }
      if(node.hasAttribute("style")){
        // A strict host policy can leave a parsed style attribute empty.
        // Parse on an unattached declaration, then copy only allowed values.
        scratch.cssText=node.getAttribute("style");
        declarations(scratch,clean.style);
      }
    }
    function append(parent,children,depth){
      if(depth>64)throw Error("LIMIT");
      for(const node of children){
        if(++nodes>12000)throw Error("LIMIT");
        if(node.nodeType===Node.TEXT_NODE){parent.append(node.data);continue;}
        if(node.nodeType!==Node.ELEMENT_NODE||node.namespaceURI!=="http://www.w3.org/1999/xhtml")continue;
        const tag=node.localName;
        if(skip.has(tag)||node.hasAttribute("hidden"))continue;
        if(tag==="style"){
          if((styleSize+=node.textContent.length)<=65536)styles.push(node.textContent);
          continue;
        }
        if(tag==="img"){
          const description=el("span","〔"+(node.getAttribute("alt")||"图片")+"〕");
          attributes(node,description);parent.append(description);
          const raw=node.getAttribute("src")?.trim();
          if(signal&&raw&&slots.size<48)slots.set(description,raw);
          continue;
        }
        const clean=document.createElement(tags.has(tag)?tag:"span");
        if(tag==="td"||tag==="th")for(const key of ["colspan","rowspan"]){
          const count=Number(node.getAttribute(key));
          if(Number.isInteger(count)&&count>1&&count<=32)clean.setAttribute(key,String(count));
        }
        if(tag==="ol"){
          if(node.hasAttribute("start"))clean.start=node.start;
          clean.reversed=node.reversed;
          if(/^[1AaIi]$/.test(node.type))clean.type=node.type;
        }
        if(tag==="li"&&node.hasAttribute("value"))clean.value=node.value;
        if(tag==="details"&&node.hasAttribute("open"))clean.open=true;
        if(tag==="a")clean.style.textDecoration="underline";
        attributes(node,clean);
        append(clean,node.childNodes,depth+1);parent.append(clean);
      }
    }
    const head=source.querySelector(":scope > head");
    if(head)append(body,head.childNodes,0);
    attributes(original,body);
    if(!original.hasAttribute("hidden"))append(body,original.childNodes,0);
    // Simple html and html body rules need the original element hierarchy.
    const page=document.createElement("html");
    page.append(body);root.append(page);
    const sheet=stylesheet(root,styles);
    reader.setAttribute("role","region");
    return {reader,attached(changed){
      // WebKit can defer adopted rules on a detached shadow tree until after
      // the first text measurement, enabling Copy for an empty document.
      if(sheet)root.adoptedStyleSheets=[sheet];
      // innerText includes transparent text. Check the winning declaration,
      // since a later rule can restore opacity before the page is shown.
      const selectors=['[style*="opacity:"]'];
      if(sheet)for(const rule of sheet.cssRules)
        if(parseFloat(rule.style.opacity)<=0)selectors.push(rule.selectorText);
      const transparent=[...root.querySelectorAll(selectors.join(","))]
        .filter(node=>getComputedStyle(node).opacity==="0");
      for(const node of transparent)node.style.setProperty("display","none","important");
      // Carry an opaque page color into the margins and over wide lines.
      for(const node of [page,body]){
        const color=getComputedStyle(node).backgroundColor;
        if(color.startsWith("rgb(")){reader.style.backgroundColor=color;break;}
      }
      if(slots.size&&signal&&!signal.aborted)return pictures(reader,slots,load,signal,changed);
    }};
  }
  return {render};
})();
