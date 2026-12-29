// Exercise each OS bridge with disposable, independent cache namespaces.
(async()=>{
  const peer=()=>Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,"0")).join("");
  const a=peer(),b=peer(),payload="缓存 🍃".repeat(15000);
  const store=(id,op,slot,data)=>native({action:"historyCache",peer:id,op,slot,data});
  try{
    await store(a,"write",47,payload);
    await store(a,"write",-1,"index");
    if(await store(a,"read",47)!==payload||await store(a,"read",-1)!=="index")return "page mismatch";
    if(await store(b,"read",47)!==null)return "computer isolation";
    for(const [id,slot] of [[a,48],["../outside",1]]){
      let refused=false;
      try{await store(id,"read",slot);}catch{refused=true;}
      if(!refused)return "invalid slot";
    }
    await store(a,"clear");
    return await store(a,"read",47)===null&&await store(a,"read",-1)===null;
  }finally{await store(a,"clear");}
})()
