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
        if(!refused){
          readingBlock(this.firstElementChild);
          return;
        }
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
  const pathCell=/\|\s*[^|\s]*[\\/][^|\\/\s]*\.\w+\s*\|/;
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
    // In "$5 |$(x+1)$" a single trailing pipe ends the price cell.
    // Paired bars in $2|x|$ and braced TeX commands stay inside the math.
    if(open==="$"&&/^(?:\d|[A-Z_]\w*(?=[\s|，。、；：！？]))/.test(body)&&!/\\[A-Za-z]+\s*\{/.test(body)){
      const next=text[stop+1];
      if(body.indexOf("|")===body.length-1&&!body.endsWith("\\|"))return;
      if(next&&!/[\s，。、；：！？]/.test(next)){
        // Prose or a file can intervene before the next equation, even
        // across columns. Preserve Windows paths as well as labelled links.
        const prose=body.includes("](")||!body.includes("|")&&/[\p{Script=Han}，。、；：！？]/u.test(body);
        const cells=body.endsWith("|")&&(next!=="|"&&!body.includes("\\")||pathCell.test(body));
        if((prose||cells)&&(close(text,stop+1,"$")>stop+1||unfinished(text,stop,"$")))return;
      }
    }
    return text.slice(at,stop+end.length);
  }
  function inline(text,at,open){
    const source=sourceAt(text,at,open);
    if(source)return formula(source,open);
  }
  function unfinished(text,at,open){
    if(!delimiters.has(open))return;
    const start=at+open.length;
    const explicit=open.startsWith("\\")||text[start]==="\\";
    if(!explicit&&(open!=="$"||/\s/.test(text[start])||/[\w$]/.test(text[at-1]||"")))return;
    // Match a braced command on its own or after an operator. Include its
    // argument only when closed, so a later table cell can still own a link.
    const command=/^([\w,.+*/^{}()[\]|\\=<> \t-]*)\\[A-Za-z]+\s*\{(?:[^}$\n]*\})?/;
    const prefix=command.exec(text.slice(start,start+limit));
    const left=prefix?.[1].trimEnd();
    if(prefix&&(!left||!/\]\(|\\[(\[]/.test(left)&&/(?:[-+*/=<>]|\\[A-Za-z]+)$/.test(left)))return open+prefix[0];
    if(explicit)return open;
  }
  function cellSource(text,at,open){
    const source=sourceAt(text,at,open);
    if(!source)return unfinished(text,at,open);
    // A delimiter across a separator can open the next cell's equation.
    if(open==="$"?!source.endsWith("|$"):!source.includes("|"+open))return source;
    const prefix=unfinished(text,at,open);
    if(!prefix||prefix===open)return source;
    const tail=source.slice(prefix.length,-open.length);
    if(prefix.endsWith("{")||tail.includes("](")||pathCell.test(tail)||open!=="$")return prefix;
    // Preserve paired bars, ignoring those inside P(A|B), E[X|Y] and \text{...}.
    const outer=source.replace(/\([^()]*\)|\[[^\[\]]*\]|\{[^{}]*\}/g,"");
    return (outer.match(/\|/g)||[]).length%2?prefix:source;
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
  return {inline,block,sourceAt,unfinished,cellSource};
})();
