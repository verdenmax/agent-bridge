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
    // The numerator, denominator and line must scale with their glyphs.
    const fraction=body.querySelector(".katex-display .mfrac");
    const metrics=()=>fraction.getBoundingClientRect().height/parseFloat(getComputedStyle(fraction).fontSize);
    const before=metrics();
    host.style.webkitTextSizeAdjust="175%";
    if(!before||Math.abs(metrics()/before-1)>.12)throw Error("large text compressed the fraction");
    host.style.webkitTextSizeAdjust="";
    wide.scrollLeft=35;
    const more=text+"\n~~~tex\n$x$\n~~~\n`\\(k\\)` 价格 $10 到 $20。\\$5 \\(\\unknown{x}\\)";
    assistantRow(row,{role:"assistant"},more+"\n\\(\\href{https://example.org}{x}\\)",thread);
    if(!wide.isConnected||!wide.scrollLeft||body.querySelectorAll("math").length!==4||
       !body.textContent.includes("\\unknown")||body.querySelector("a,img,.fileLink")||
       !row.message.text.startsWith(more))throw Error("lost reading position, raw source or literal text");
    const step="1. 展开：$$"+"x+".repeat(50)+"1$$";
    host.replaceChildren(live);
    syncAssistantStream(live,step);
    const scrolled=live.querySelector("ol .katex-display");
    scrolled.scrollLeft=35;
    syncAssistantStream(live,step+"\n2. 验算 $x=0$。");
    if(!scrolled.isConnected||!scrolled.scrollLeft||live.querySelectorAll("li math").length!==2)
      throw Error("ordered list lost the preceding equation");
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
    if(scrolled.tabIndex!==0)throw Error("wide formula skipped in keyboard navigation");
    scrolled.focus({preventScroll:true});
    const settle=replyReading(live,live.replySource,true);
    const reply=assistantRow(null,{role:"assistant"},live.replySource,thread);
    host.replaceChildren(reply);
    settle?.(reply.querySelector(".bubble"));
    if(document.activeElement!==reply.querySelector(".katex-display"))throw Error("published formula lost focus");
    host.replaceChildren(live);
    syncAssistantStream(live,"3."+step.slice(2));
    if(live.querySelector("ol").start!==3)throw Error("ordered list kept a stale start");
    const spread="|指标|公式|\n|--|--|\n|$A$|$$"+"x+".repeat(50)+"1$$|";
    syncAssistantStream(live,spread);
    const table=live.querySelector(".markdownTable");
    table.scrollLeft=48;
    const restore=replyReading(live,spread,true);
    const published=assistantRow(null,{role:"assistant"},spread,thread);
    host.replaceChildren(published);
    restore?.(published.querySelector(".bubble"));
    if(!published.querySelector(".markdownTable")?.scrollLeft)
      throw Error("a table containing a wide equation lost its horizontal position");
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
    const incomplete=assistantRow(null,{role:"assistant"},"尚未收到 \\(\\text{[示例](src/raw.md)}",thread);
    if(incomplete.querySelector(".fileLink,.replyFiles"))throw Error("unfinished inline math leaked a file");
    const numbered=assistantRow(null,{role:"assistant"},'1. $$\n\\text{[示例](src/raw.md)}\n$$\n'+
      '2. 结合公式 $$\n|x|=1\n$$\n3. 正常 [下载](src/result.md)。',thread);
    host.replaceChildren(numbered);
    if(numbered.querySelectorAll('ol li math').length!==2||numbered.querySelectorAll('.fileLink').length!==1||
        !numbered.querySelector('li:last-child .fileLink'))throw Error("ordered display confused files or later items");
    const intro="**Q-learning** 取 $x$ 和 `max`：\\[\n\\text{示例 [路径](src/raw.md)}";
    const waiting=assistantRow(null,{role:"assistant"},intro,thread);
    host.replaceChildren(waiting);
    const variable=waiting.querySelector("math");
    if(!variable||waiting.querySelector("strong")?.textContent!=="Q-learning"||
       waiting.querySelector("code")?.textContent!=="max"||!waiting.textContent.includes("[路径](src/raw.md)")||
       waiting.querySelector(".fileLink,.replyFiles"))throw Error("unfinished display leaked a file or lost its introduction");
    const complete=intro+"\n\\]，证毕。\n- **第二项：** $$\ny=1\n$$\n"+
      "> 根据 \\(z\\) 得：\\[\n> z=0\n> \\]\n"+
      "`示例：$$`\n**列**：$$|示例\n--|--\n一|`示例：\\[`\n~~~tex\n**原样**：$$\nz\n$$\n~~~";
    assistantRow(waiting,{role:"assistant"},complete,thread);
    if(variable!==waiting.querySelector("math")||waiting.querySelectorAll(".katex-display").length!==3||
       !waiting.querySelector("li strong")||!waiting.querySelector("li math")||
       waiting.querySelectorAll("blockquote math").length!==2||!waiting.textContent.includes("证毕。")||
       waiting.querySelectorAll("td").length!==2||!waiting.querySelector("td code")||
       !waiting.querySelector(".snippet pre")?.textContent.includes("**原样**：$$")||
       waiting.querySelector(".fileLink,.replyFiles"))throw Error("display consumed leading Markdown or a literal example");
    const adjacent=assistantRow(null,{role:"assistant"},"|项目|价格|参数|\n|--|--|--|\n"+
      "|[书|纸](https://example.org)|$5|$\\beta$|\n|画|$9|$\\text{[图](src/raw.md)}$|\n"+
      "按 $P(A|B)$，参见 [样本](src/example.md)，在区间 [0,1] 上：\\[\n"+
      "f(x)=\\text{[源](src/raw.md)}\n\\]\n定价 $10/件，若$\\beta=1$。",thread);
    host.replaceChildren(adjacent);
    if(adjacent.querySelectorAll("td").length!==6||adjacent.querySelectorAll("math").length!==5||
       !adjacent.querySelector(".katex-display")||adjacent.querySelectorAll(".fileLink").length!==1||
       adjacent.querySelector(".fileLink")?.title!=="src/example.md"||!adjacent.textContent.includes("定价 $10/件，若"))
      throw Error("a price, reference or table swallowed the following equation");
    const partial="选取 |x| 比较：$$\n\\text{[例](src/raw.md)}\n$$\n"+
      "grep x|sort|head $$\n费用 $5，参考 [费率](src/price.md)，检查 $HOME 和 `$f(x)`。\n"+
      "计算可得 $f(x) = \\text{[样本](src/raw.md)}";
    const example=assistantRow(null,{role:"assistant"},partial,thread);
    host.replaceChildren(example);
    if(!example.querySelector(".katex-display")||example.querySelectorAll(".fileLink").length!==1||
       example.querySelector(".fileLink")?.title!=="src/price.md"||!example.textContent.includes("$HOME")||
       example.querySelector("code")?.textContent!=="$f(x)"||!example.textContent.includes("[样本](src/raw.md)"))
      throw Error("a partial expression exposed a file or hid a price, code or shell variable");
    assistantRow(example,{role:"assistant"},partial+"$",thread);
    if(example.querySelectorAll("math").length!==2||example.querySelectorAll(".fileLink").length!==1)
      throw Error("an unfinished equation did not settle");
    const update="初值 $z$，更新式 $x_{t+1} = "+inside;
    host.replaceChildren(live);
    syncAssistantStream(live,update);
    if(!live.textContent.endsWith(inside)||live.querySelector(".fileLink,.replyFiles"))
      throw Error("temporary math interpreted a sample as a file");
    const draft=assistantRow(null,{role:"assistant"},update,thread);
    host.replaceChildren(draft);
    if(!draft.textContent.includes(inside)||draft.querySelector(".fileLink,.replyFiles"))
      throw Error("publishing unfinished math exposed a sample file");
    assistantRow(draft,{role:"assistant"},update+"$，参见 [结果](src/result.md)。",thread);
    if(draft.querySelectorAll("math").length!==2||draft.querySelectorAll(".fileLink").length!==1||
       draft.querySelector(".fileLink").title!=="src/result.md")throw Error("closing math lost the actual file");
    const rates=assistantRow(null,{role:"assistant"},
      "预算 $5.00（不含税），折扣按$-\\alpha$计算。\n|套餐|价格|计算|\n|--|--|--|\n"+
      "|A|$5 |$(1-x)$|\n|B|$0.05/1K|$(x+1)$|\n|C|$10 USD|$|x|$|\n"+
      "|D|$P(A|B) = "+inside.slice(0,-1)+"|[详情](src/info.md)|\n"+
      "|E|$P(A|B) = "+inside+"|$-x$|\n|F|$|x+"+inside+"|$|$-y$|",thread);
    host.replaceChildren(rates);
    const sources=[...rates.querySelectorAll("bridge-formula")].map(n=>n.source);
    if(sources.join(" ")!=="$-\\alpha$ $(1-x)$ $(x+1)$ $|x|$ $-x$ $|x+"+inside+"|$ $-y$"||
       [...rates.querySelectorAll("tr")].some(tr=>tr.children.length!==3)||rates.querySelectorAll(".fileLink").length!==1||
       rates.querySelector(".fileLink").title!=="src/info.md")
      throw Error("mixed rates and probabilities changed columns, formulas or links");
    const heading=assistantRow(null,{role:"assistant"},"## **分数**：\\[\n\\frac{1}{2}\n\\]\n下一段",thread);
    host.replaceChildren(heading);
    if(!heading.querySelector("h3 mfrac")||heading.querySelector("h3 strong")?.textContent!=="分数"||
       !heading.querySelector(".bubble")?.textContent.endsWith("下一段"))throw Error("display lost its heading");
    const stars=assistantRow(null,{role:"assistant"},"**最优解 $x^*$**，再取 **最小值 $x^*+1$**。\n保留 **/*.md 和 **/*.py。",thread);
    host.replaceChildren(stars);
    if(stars.querySelectorAll("strong math").length!==2||!stars.textContent.includes("保留 **/*.md 和 **/*.py。"))
      throw Error("a star in TeX broke the surrounding emphasis");
    const limits=assistantRow(null,{role:"assistant"},"在 [0,1) 上：\\[\n\\text{[例](src/raw.md)}\n\\]\n"+
      "|区间|价格|文件|结果|\n|--|--|--|--|\n|[0,1)|$5|[单价](src/price.md)|$(x+1)y$|\n"+
      "|[1,2)|$12.00|[明细](src\\total.csv)|$-\\alpha$|\n"+
      "|[2,3)|$5/天|src\\daily.md|$-\\alpha$|\n"+
      "|[3,4)|$2|\\alpha|$|无|$P(A|B)$|\n"+
      "在 [2,3) 内参考 [资料](src/ref.md)，$2|x|$。\n"+
      "[0,1) 与 [说明](src/raw.md)](https://example.org) 和 `[0,1) [说明](src/raw.md)`",thread);
    host.replaceChildren(limits);
    const paths=[...limits.querySelectorAll(".fileLink")].map(l=>l.title);
    if(limits.querySelectorAll("td").length!==16||limits.querySelectorAll("math").length!==7||
       !limits.querySelector(".katex-display")||paths.join(" ")!=="src/price.md src/total.csv src/daily.md src/ref.md"||
       !limits.textContent.includes("$12.00"))throw Error("half-open interval or price hid a link or exposed TeX");
    const routes=assistantRow(null,{role:"assistant"},
      String.raw`[主页](src\app\(admin)\page.tsx) 和 .\src\app\[id]\page.tsx，见 [说明](docs/help.md)，取 \(x+1\)。`+"\n"+
      String.raw`app\(home)\page.tsx、app\[id]\page.tsx，公式\(f(x)\times (1+x)\)。`+"\n"+
      String.raw`[含括号](docs/help\(1\).md) 和 [带空格](<src\app\(admin)\page A.tsx>)`+
      "\n转义示例：\\\\[\n正常 $x$",{engine:"codex",project:"C:/demo"});
    host.replaceChildren(routes);
    const targets=[...routes.querySelectorAll(".fileLink")].map(link=>link.title);
    if(targets.join("|")!=="src/app/(admin)/page.tsx|src/app/[id]/page.tsx|docs/help.md|app/(home)/page.tsx|app/[id]/page.tsx|docs/help(1).md|src/app/(admin)/page A.tsx"||
       routes.querySelectorAll("math").length!==3)throw Error("path or escaped delimiter consumed a link or formula");
    const labeled=assistantRow(null,{role:"assistant"},"$$"+"x+".repeat(50)+"1\\tag{12}$$",thread);
    host.replaceChildren(labeled);
    const tag=labeled.querySelector(".katex-tag");
    if(!tag||tag.getBoundingClientRect().left<=tag.previousElementSibling.getBoundingClientRect().right)
      throw Error("the equation number overlaps its final term");
  }finally{host.remove();}
  return true;
})()
