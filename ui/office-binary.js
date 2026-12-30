//! Guide: docs/components/files.md
"use strict";
// Read-only 97–2003 fallback. Follow the current document's index, never scan
// the container for printable strings (deleted revisions and embedded files).
const binaryOffice=(()=>{
  function check(ok){if(!ok)throw Error("OFFICE_FORMAT");}
  const wide=new TextDecoder("utf-16le"),latin=new TextDecoder("windows-1252");
  function view(bytes){
    const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    return {u16:p=>v.getUint16(p,true),u32:p=>v.getUint32(p,true)};
  }
  function container(data){
    const {u16,u32}=view(data),end=0xfffffffe;
    check(u32(0)===0xe011cfd0&&u32(4)===0xe11ab1a1&&u16(28)===65534);
    check([9,12].includes(u16(30))&&u16(32)===6&&u32(56)===4096);
    const size=2**u16(30),count=data.length/size-1;
    function sector(n){check(n<count);return data.subarray((n+1)*size,(n+2)*size);}
    const fat=[],needed=u32(44);
    check(Number.isInteger(count)&&needed>0&&needed<=Math.ceil((count+1)*4/size));
    for(let i=0;i<109&&fat.length<needed;i++)fat.push(sector(u32(76+i*4)));
    for(let n=u32(68);fat.length<needed;){
      const ids=view(sector(n));
      for(let i=0;i<size-4&&fat.length<needed;i+=4)fat.push(sector(ids.u32(i)));
      n=ids.u32(size-4);
    }
    const tables=fat.map(view);
    let mini,small;
    function stream(n,length,short=false){
      const width=short?64:size;
      check(length<=data.length);
      const seen=new Set(),parts=[];
      while(n!==end&&parts.length*width<length){
        check(!seen.has(n));seen.add(n);
        const part=short?small.subarray(n*64,n*64+64):sector(n);
        check(part.byteLength===width);parts.push(part);
        n=short?mini.u32(n*4):tables[Math.floor(4*n/size)].u32(4*n%size);
      }
      const out=new Uint8Array(parts.length*width);
      for(let i=0;i<parts.length;i++)out.set(parts[i],i*width);
      return out.subarray(0,length);
    }
    const dir=stream(u32(48),data.length),index=view(dir);
    check(dir[66]===5);
    const items=new Map(),seen=new Set(),pending=[index.u32(76)];
    while(pending.length){
      const n=pending.pop();
      if(n===0xffffffff)continue;
      check(!seen.has(n)&&seen.size<4096);seen.add(n);
      const at=n*128,len=index.u16(at+64);
      pending.push(index.u32(at+68),index.u32(at+72));
      if(dir[at+66]!==2)continue;
      check(len>=2&&len<=64&&!(len%2));
      const key=wide.decode(dir.subarray(at,at+len-2));
      check(!items.has(key));items.set(key,at);
    }
    return name=>{
      const at=items.get(name);check(at>0);
      const length=index.u32(at+120);
      if(length<4096&&!mini){
        small=stream(index.u32(116),index.u32(120));
        mini=view(stream(u32(60),u32(64)*size));
      }
      const bytes=stream(index.u32(at+116),length,length<4096);
      check(bytes.length===length);return bytes;
    };
  }
  function word(get){
    const data=get("WordDocument"),fib=view(data),flags=fib.u16(10);
    check(fib.u16(0)===0xa5ec&&!(flags&0x8100));
    const length=fib.u32(76),table=get(flags&512?"1Table":"0Table"),v=view(table);
    let at=fib.u32(418);
    const stop=at+fib.u32(422);
    while(at<stop&&table[at]===1)at+=3+v.u16(at+1);
    check(table[at]===2&&length<=2*1024*1024);
    const count=(v.u32(at+1)-4)/12;
    at+=5;
    check(Number.isInteger(count)&&count>0&&count<=32768&&at+count*12+4<=stop&&stop<=table.length);
    const parts=[];
    for(let i=0;i<count;i++){
      const from=v.u32(at+i*4),to=Math.min(length,v.u32(at+i*4+4));
      if(from>=length)break;
      const fc=v.u32(at+(count+1)*4+i*8+2),compressed=fc&0x40000000;
      const start=(fc&0x3fffffff)/(compressed?2:1),end=start+(to-from)*(compressed?1:2);
      check(to>=from&&Number.isInteger(start)&&end<=data.length);
      parts.push((compressed?latin:wide).decode(data.subarray(start,end)));
    }
    const result=parts.join("").replace(/\x13[^\x13\x14\x15]*[\x14\x15]/g,"")
      .replace(/[\r\v\f]/g,"\n").replace(/\x07/g,"\t").replace(/[\x00-\x08\x0e-\x1f]/g,"").trim();
    check(result);return result;
  }
  function slides(get){
    const user=view(get("Current User")),data=get("PowerPoint Document"),v=view(data);
    check(user.u32(12)===0xe391c05f);
    const objects=new Map(),edits=new Set();
    let remaining=100000,documentId;
    function record(start,limit=data.length){
      check(--remaining>0);
      const end=start+8+v.u32(start+4);
      check(end<=limit);
      return {type:v.u16(start+2),flags:v.u16(start),body:start+8,end};
    }
    for(let at=user.u32(16);at;at=v.u32(at+16)){
      const edit=record(at);
      check(edits.size<128&&!edits.has(at)&&edit.type===4085&&edit.end>=at+28);
      edits.add(at);documentId??=v.u32(at+24);
      const dir=record(v.u32(at+20));
      check(dir.type===6002||dir.type===6001);
      for(let i=dir.body;i<dir.end;){
        const id=v.u32(i)&0xfffff,count=v.u32(i)>>>20;
        i+=4;check(count>0&&i+count*4<=dir.end&&(remaining-=count)>0);
        for(let j=0;j<count;j++,i+=4)if(!objects.has(id+j))objects.set(id+j,v.u32(i));
      }
    }
    function object(id,type){
      check(objects.has(id));
      const r=record(objects.get(id));check(r.type===type);return r;
    }
    function each(parent,visit){
      for(let i=parent.body;i<parent.end;){
        const child=record(i,parent.end);
        visit(child);i=child.end;
      }
    }
    let budget=2*1024*1024;
    const pages=[];
    function add(page,r){
      if(r.type!==4000&&r.type!==4008)return;
      check((budget-=r.end-r.body)>=0);
      const bytes=data.subarray(r.body,r.end);
      let text="";
      if(r.type===4000)text=wide.decode(bytes);
      else for(let i=0;i<bytes.length;i+=4096)text+=String.fromCharCode(...bytes.subarray(i,i+4096));
      text=text.replace(/[\r\v]/g,"\n").trim();
      if(text)page.lines.add(text);
    }
    each(object(documentId,1000),r=>{
      if(r.type!==4080||(r.flags>>4)!==0)return;
      each(r,item=>{
        if(item.type===1011){
          check(pages.length<1024&&item.end>=item.body+4);
          pages.push({id:v.u32(item.body),lines:new Set()});
        }else if(pages.length)add(pages.at(-1),item);
      });
    });
    check(pages.length);
    return pages.map(page=>{
      function walk(r,depth){
        check(depth<32);
        each(r,item=>{
          if((item.flags&15)===15||item.type===0xf00d)walk(item,depth+1);
          else add(page,item);
        });
      }
      walk(object(page.id,1006),0);
      return [...page.lines].join("\n");
    });
  }
  function read(data,name){
    check(data.byteLength<=16*1024*1024);
    const get=container(new Uint8Array(data));
    return /\.doc$/i.test(name)?word(get):slides(get);
  }
  return {read};
})();
