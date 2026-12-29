//! Guide: docs/components/clients.md
// Same contract for the paired phone and desktop, with the real packaged assets.
(async () => {
  const host=document.createElement("div"),thread={engine:"codex",project:"/sample"};
  host.style.width="280px";
  document.body.append(host);
  try{
    const live=document.createElement("pre");
    host.append(live);
    const start="最小 **\\(k\\)**。\n\\[\n\\frac{\\sum_{i=1}^{k}s_i}\n{\\sum_{i=1}^{n}s_i}\\geq 0.99";
    syncAssistantStream(live,start);
    const first=live.querySelector("math");
    if(!first||!live.textContent.endsWith("0.99"))throw Error("incomplete equation lost");
    const text=start+"\n\\]\n取 $T=s_k$。\n$$"+"x+".repeat(50)+"1$$";
    syncAssistantStream(live,text);
    if(first!==live.querySelector("math")||!live.querySelector("mfrac"))throw Error("stream math redraw");
    const row=assistantRow(null,{role:"assistant"},text,thread);
    host.replaceChildren(row);
    await document.fonts.load("16px KaTeX_Main","x");
    const body=row.querySelector(".bubble"),wide=body.querySelectorAll(".katex-display")[1];
    if(body.querySelectorAll("math").length!==4||!body.querySelector("mfrac")||
       ![...document.fonts].some(f=>f.family==="KaTeX_Main"&&f.status==="loaded"))
      throw Error("offline math or fonts missing");
    if(!wide||wide.scrollWidth<=wide.clientWidth||body.scrollWidth>body.clientWidth+1)throw Error("wide formula escaped");
    wide.scrollLeft=35;
    const more=text+"\n~~~tex\n$x$\n~~~\n`\\(k\\)` 价格 $10 到 $20。\\$5 \\(\\unknown{x}\\)";
    assistantRow(row,{role:"assistant"},more+"\n\\(\\href{https://example.org}{x}\\)",thread);
    if(!wide.isConnected||!wide.scrollLeft||body.querySelectorAll("math").length!==4||
       !body.textContent.includes("\\unknown")||body.querySelector("a,img,.fileLink")||
       !row.message.text.startsWith(more))throw Error("lost reading position, raw source or literal text");
    const mixed="单价 $5，数量$x$，cd $HOME/dir/$USER\n"+
      "|运算|示例|\n|--|--|\n|$P(A|B)$|$2 + \\text{ src/t.md }$|\n"+
      "得：\\[\nx=1\n\\]，证毕。\n下一段\n- $$\ny=1\n$$\n\\[\n\\text{[示例](src/raw.md)}";
    const result=assistantRow(null,{role:"assistant"},mixed,thread);
    host.replaceChildren(result);
    if(result.querySelectorAll("math").length!==5||result.querySelectorAll("td").length!==2||
       !result.querySelector("li math")||!result.textContent.includes("[示例](src/raw.md)")||
       !result.textContent.includes("单价 $5，数量")||!result.textContent.includes("$HOME/dir/$USER")||
       !result.textContent.includes("证毕。\n下一段")||result.querySelector(".fileLink,.replyFiles"))
      throw Error("formula boundaries changed inline text, table columns or file actions");
    const inside="\\text{[示例](src/raw.md)}";
    const tagged=assistantRow(null,{role:"assistant"},
      "单价 $5，折扣率$\\alpha$，最终为 $4。\n**目标**：\\[\n"+inside+"\n\\]\n1. $$\n"+inside+"\n$$\n2. **完成**",thread);
    host.replaceChildren(tagged);
    if(tagged.querySelectorAll("math").length!==3||tagged.querySelector(".fileLink,.replyFiles")||
       !tagged.textContent.includes("单价 $5，折扣率")||!tagged.querySelector("ol li math"))
      throw Error("formula in a labelled block or numbered list parsed as a file");
  }finally{host.remove();}
  return true;
})()
