// Exercise each OS bridge with disposable, independent cache namespaces.
(async()=>{
  const peer=()=>Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,"0")).join("");
  const a=peer(),b=peer(),payload="缓存 🍃".repeat(15000);
  const store=(id,op,slot,data)=>native({action:"historyCache",peer:id,op,slot,data});
  const files=(peer,op,slot=-1,token,data,keep)=>native({action:"fileCache",peer,op,slot,token,data,keep});
  try{
    // Legacy body, first expanded slot, last body and both ends of the
    // index area share one encrypted namespace, separate from attachments.
    const slots=[47,48,1023,-2,-129];
    for(const slot of slots)await store(a,"write",slot,payload+slot);
    await store(a,"write",-1,"index");
    for(const slot of slots){
      if(await store(a,"read",slot)!==payload+slot)return "page mismatch";
      if(await store(b,"read",slot)!==null)return "computer isolation";
    }
    const token=a.slice(0,32),part=btoa("\0\xff\x88".repeat(65536));
    await files(a,"write",-1,null,"copies");
    await files(a,"write",341,token,part);
    await files(a,"prune",-1,null,null,[token]);
    if(await files(a,"read",341,token)!==part||await files(b,"read",341,token)!==null)return "received copy";
    if(await store(a,"read",-1)!=="index")return "index collision";
    await files(a,"prune",-1,null,null,[]);
    if(await files(a,"read",341,token)!==null||await files(a,"read")!=="copies")return "eviction";
    for(const [id,slot] of [[a,1024],[a,-130],["../outside",1]]){
      let refused=false;
      try{await store(id,"read",slot);}catch{refused=true;}
      if(!refused)return "invalid slot";
    }
    await store(a,"clear");
    for(const slot of [...slots,-1])if(await store(a,"read",slot)!==null)return "clear failed";
    return true;
  }finally{await store(a,"clear");await files(a,"clear");}
})()
