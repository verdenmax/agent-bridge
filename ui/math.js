//! Guide: docs/components/clients.md
"use strict";
// Parse delimiters in the Markdown tokenizer, never by scanning the finished DOM.
// Typeset only on insertion. A discarded streaming diff costs no KaTeX work and
// an existing formula keeps its horizontal reading position.
const replyMath=(()=>{
  const limit=8192;
  const delimiters=new Map([["\\(","\\)"],["\\[","\\]"],["$$","$$"],["$","$"]]);
  customElements.define("bridge-formula",class extends HTMLElement{
    connectedCallback(){
      if(this.firstElementChild||!window.katex)return;
      const {tex,display}=this;
      let refused=false;
      try{
        window.katex.render(tex,this,{
          displayMode:display,throwOnError:true,strict:"ignore",maxExpand:500,maxSize:20,
          trust:()=>{refused=true;return false;}
        });
        if(!refused)return;
      }catch{/* Unsupported TeX remains readable, including its delimiters. */}
      this.textContent=this.source;
    }
  });
  function formula(source,open){
    const node=document.createElement("bridge-formula");
    node.source=node.textContent=source;
    node.tex=source.slice(open.length,-open.length).trim();
    node.display=open==="\\["||open==="$$";
    return node;
  }
  // Count escapes so the second backslash in a matrix row cannot close a block.
  function close(text,from,end){
    for(let i=from;i<text.length&&i-from<=limit;i++){
      if(text.startsWith(end,i))return i;
      if(text[i]==="\\")i++;
    }
    return -1;
  }
  function sourceAt(text,at,open){
    const end=delimiters.get(open);
    if(!end)return;
    const start=at+open.length;
    if(open==="$"&&(/\s/.test(text[start])||/[\w$]/.test(text[at-1]||"")))return;
    const stop=close(text,start,end);
    if(stop<=start)return;
    const body=text.slice(start,stop);
    if(!body.trim())return;
    // Currency ranges, shell variables and literal examples are not TeX.
    if(open==="$"&&/^\d[\d,.]*[，。；：、！？]/.test(body))return;
    if(open==="$"&&(/\s$/.test(body)||/[\w$]/.test(text[stop+1]||"")||body.includes("`")))return;
    // A price and an equation may be separated by complete cells. A
    // closing pipe in $2|x|$ is also legal, so require a later expression
    // and preserve a TeX command or the following column separator.
    if(open==="$"&&/^\d/.test(body)){
      const next=text[stop+1];
      if(next==="\\"&&/[|，。、；：！？]/.test(body))return;
      const price=body.match(/^\d[\d,.]*(?:\/\p{L}+)?\|/u)?.[0];
      if(price===body)return;
      if(price&&body.endsWith("|")&&next&&!/[\s，。、；：！？]/.test(next)){
        // Native path separators in a file column, with or without a
        // Markdown label, are independent of the expression that follows.
        const file=/\|\s*(?:!?\[[^\]\n]*\]\([^\n]*\)|[^|\s]*\\[^|\s]*\.\w+)\s*\|/.test(body);
        if((file||next!=="|"&&!body.includes("\\"))&&close(text,stop+1,"$")>stop+1)return;
      }
    }
    return text.slice(at,stop+end.length);
  }
  function inline(text,at,open){
    const source=sourceAt(text,at,open);
    if(source)return formula(source,open);
  }
  function unfinished(text,at,open){
    if(open==="\\("||open==="\\[")return true;
    if(!open.startsWith("$"))return false;
    const start=at+open.length;
    if(text[start]==="\\")return true;
    // A bare price or shell variable must not swallow a later link. For
    // $f(x)=\text{... require both an expression and a braced command.
    return open==="$"&&!/[\w$]/.test(text[at-1]||"")&&
      /^[A-Za-z](?:\([\w,\s.+*/^-]*\)|[_^]\w+)?\s*[-+*/=<>]\s*\\[A-Za-z]+\s*\{/.test(text.slice(start,start+limit));
  }
  function introduction(line){
    if(/^\s*(?:\\\[|\$\$)/.test(line)||!/(?:\\\[|\$\$)/.test(line))return "";
    // Keep the original Markdown for inline rendering. A colon in code or a
    // preceding equation is literal, and a table cell cannot start a block.
    const parts=/``[^\n]*?``|`[^`\n]+`|`+|\\[\\$(\[|]|\$\$?|\||\[|[:：](?:\*\*)?\s*(?=\\\[|\$\$)/g;
    const end=line.trimEnd().length;
    let match;
    while((match=parts.exec(line))){
      const [token]=match;
      if(/^[:：]/.test(token))return line.slice(0,parts.lastIndex);
      if(token==="["){
        const last=messageFiles.referenceEnd(line,match.index);
        if(last>=0)parts.lastIndex=last+1;
        continue;
      }
      if(token==="|"){
        // Allow |x| and ||x|| in prose without consuming a shell pipeline.
        const bars=/(\|{1,2})[\w.^()+*/-]+\1(?![\w|])/y;
        bars.lastIndex=match.index;
        if(/[\w|]/.test(line[match.index-1]||"")||!bars.test(line))break;
        parts.lastIndex=bars.lastIndex;
        continue;
      }
      if(/^`+$/.test(token))break;
      if((token==="$$"||token==="\\[")&&/\s/.test(line[match.index-1])&&parts.lastIndex===end)
        return line.slice(0,match.index);
      const source=sourceAt(line,match.index,token);
      if(source)parts.lastIndex=match.index+source.length;
    }
    return "";
  }
  function block(lines,i,line){
    const prefix=introduction(line);
    const first=line.slice(prefix.length).trimStart(),open=first.match(/^(\\\[|\$\$)/)?.[0];
    if(!open)return;
    const end=delimiters.get(open);
    if(close(first,open.length,end)>=0)return;
    let size=first.length,last=i;
    for(let j=i+1;j<lines.length&&(size+=lines[j].length+1)<=limit;j++){
      const line=lines[j];
      if(/^\s*(?:~~~|```|\\\[)/.test(line))break;
      const stop=close(line,0,end);
      if(stop<0){
        if(line.trim()&&last===j-1)last=j;
        continue;
      }
      const suffix=line.slice(stop+end.length);
      if(open==="$$"&&stop===0&&suffix.includes("$$"))break;
      const source=[first,...lines.slice(i+1,j),line.slice(0,stop+end.length)].join("\n");
      return {prefix,node:formula(source,open),last:j,suffix};
    }
    // An unfinished display must not turn example paths into live file
    // previews. Keep only this paragraph literal, so later prose still works.
    const raw=[first,...lines.slice(i+1,last+1)].join("\n");
    return {prefix,node:document.createTextNode(raw),last,suffix:""};
  }
  return {inline,block,sourceAt,unfinished};
})();
