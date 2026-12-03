const $=id=>document.getElementById(id);
const LS={key:'excel_qa_cfg',load(){try{return JSON.parse(localStorage.getItem(this.key))||{}}catch(e){return{}}},save(c){localStorage.setItem(this.key,JSON.stringify(c))}};
let tableData=null;
let asking=false; // 防止提问进行中重复触发（按钮复用为「停止」时尤其重要）

const cfg=LS.load();
if(cfg.model)$('model').value=cfg.model;

function saveCfg(){LS.save({model:$('model').value})}
$('model').addEventListener('change',saveCfg);

// 启动时从服务端同步默认模型（仅当用户未保存过偏好）
// 协议守卫：file:// 直开时 /healthz 会解析成 file:///healthz 触发 CORS 报错
try{if(location.protocol!=='file:')fetch('/healthz').then(r=>r.ok?r.json():null).then(d=>{
  if(d&&d.model&&!LS.load().model)$('model').value=d.model;
}).catch(()=>{})}catch(e){}

// 问答历史持久化：按 文件 + 工作表 归档，刷新后重新上传同文件可接续
const HS={
  key:'excel_qa_history',
  load(){try{return JSON.parse(localStorage.getItem(this.key))||[]}catch(e){return[]}},
  save(list){try{localStorage.setItem(this.key,JSON.stringify(list.slice(-200)))}catch(e){}},
};

const dropZone=$('dropZone'),fileInput=$('fileInput');
dropZone.addEventListener('dragover',e=>{e.preventDefault();dropZone.classList.add('drag')});
dropZone.addEventListener('dragleave',()=>dropZone.classList.remove('drag'));
dropZone.addEventListener('drop',e=>{e.preventDefault();dropZone.classList.remove('drag');if(e.dataTransfer.files[0])handleFile(e.dataTransfer.files[0])});
fileInput.addEventListener('change',e=>{if(e.target.files[0])handleFile(e.target.files[0])});

function handleFile(file){
  const isCsv=/\.csv$/i.test(file.name);
  const parse=e=>{
    try{
      const wb=isCsv
        ? XLSX.read(e.target.result,{type:'string'})
        : XLSX.read(e.target.result,{type:'array'});
      if(!wb.SheetNames||!wb.SheetNames.length)throw new Error('没有可用的工作表');
      tableData={name:file.name,wb,sheetNames:wb.SheetNames,sheetIdx:0};
      loadSheet(0);
      renderPreview();
      renderHistory(); // 同文件的历史问答接着显示
      $('askBtn').disabled=false;
      buildSuggest();
    }catch(err){alert('解析失败：'+err.message)}
  };
  const reader=new FileReader();
  reader.onload=parse;
  if(isCsv){
    // CSV：SheetJS 按二进制解释会乱码，先自己识别编码再传字符串
    const dec=new FileReader();
    dec.onload=e=>parse({target:{result:decodeCsv(e.target.result)}});
    dec.readAsArrayBuffer(file);
    return;
  }
  reader.readAsArrayBuffer(file);
}

// CSV 编码识别：BOM → UTF-8（严格）→ GB18030（中文 Excel 导出默认编码）
function decodeCsv(buf){
  const bytes=new Uint8Array(buf);
  const strip=i=>new TextDecoder('utf-8').decode(bytes.subarray(i));
  if(bytes.length>=3&&bytes[0]===0xEF&&bytes[1]===0xBB&&bytes[2]===0xBF)return strip(3);
  try{return new TextDecoder('utf-8',{fatal:true}).decode(bytes)}catch(e){return new TextDecoder('gb18030').decode(bytes)}
}

// 切换到第 idx 个工作表并重新解析行数据；切换后问答上下文随之更新
function loadSheet(idx){
  const name=tableData.sheetNames[idx];
  const sheet=tableData.wb.Sheets[name];
  const rows=XLSX.utils.sheet_to_json(sheet,{header:1,defval:''});
  if(rows.length<1)throw new Error(`工作表「${name}」为空`);
  tableData.sheetIdx=idx;
  tableData.sheet=name;
  tableData.rows=rows;
}

function renderPreview(){
  const{rows,name,sheet,sheetNames,sheetIdx}=tableData;
  const header=rows[0],body=rows.slice(1,11);
  const info=$('fileInfo');
  const selector=sheetNames.length>1
    ? `<select id="sheetSel" title="切换工作表">${sheetNames.map((n,i)=>`<option value="${i}"${i===sheetIdx?' selected':''}>${escapeHtml(n)}</option>`).join('')}</select>`
    : `<span>📋 工作表：${escapeHtml(sheet)}</span>`;
  info.innerHTML=`<span>📄 ${escapeHtml(name)}</span>${selector}<span>🔢 ${rows.length-1} 行 × ${header.length} 列</span>`;
  const sel=$('sheetSel');
  if(sel)sel.addEventListener('change',()=>{
    try{
      loadSheet(Number(sel.value));
      renderPreview();
      renderHistory();
      buildSuggest();
      const ans=$('answer');ans.style.display='none';ans.textContent='';
    }catch(err){alert('切换工作表失败：'+err.message)}
  });
  let html='<table><thead><tr>'+header.map(h=>`<th>${escapeHtml(h??'')}</th>`).join('')+'</tr></thead><tbody>';
  html+=body.map(r=>'<tr>'+header.map((_,i)=>`<td>${escapeHtml(r[i]??'')}</td>`).join('')+'</tr>').join('');
  if(rows.length>11)html+=`<tr><td colspan="${header.length}" style="text-align:center;color:#9ca3af">… 共 ${rows.length-1} 行，仅预览前 10 行</td></tr>`;
  html+='</tbody></table>';
  const wrap=$('previewWrap');
  wrap.innerHTML=html;wrap.style.display='block';
}

function buildSuggest(){
  const header=tableData.rows[0]||[];
  const numCol=header.find((h,i)=>tableData.rows.slice(1,30).some(r=>typeof r[i]==='number'||/^-?\d+(\.\d+)?$/.test(r[i])));
  const items=[];
  if(numCol){items.push(`按${numCol}从高到低排前5`);items.push(`${numCol}的总和是多少`);items.push(`${numCol}的平均值是多少`)}
  items.push(`这张表有哪些字段，分别是什么意思`);
  items.push(`帮我总结这份数据的关键信息`);
  const box=$('suggest');box.innerHTML='';
  items.slice(0,4).forEach(t=>{const b=document.createElement('button');b.textContent=t;b.onclick=()=>{$('question').value=t;ask()};box.appendChild(b)});
}

// 全表列统计：数值列给最值/总和/均值/非空数与 top-3 行，文本列给不同值数量。
// 目的：即使样例行被截断，模型的统计与排名类回答也能基于全数据。
function columnStats(rows){
  const header=rows[0],body=rows.slice(1);
  const types=header.map((h,i)=>{
    const vals=body.map(r=>r[i]).filter(v=>v!==''&&v!=null);
    const nums=vals.map(v=>typeof v==='number'?v:Number(v)).filter(n=>Number.isFinite(n));
    return nums.length>0&&nums.length>=vals.length*0.8?'num':'text';
  });
  const labelCol=types.findIndex(t=>t==='text'); // 用第一个文本列做极值标签
  return header.map((h,i)=>{
    const cell=`| ${String(h).replace(/\|/g,'\\|')} |`;
    const nonEmpty=body.filter(r=>r[i]!==''&&r[i]!=null);
    if(types[i]!=='num'){
      const distinct=new Set(nonEmpty.map(r=>String(r[i]))).size;
      return `${cell} 文本 | ${nonEmpty.length}/${body.length} | ${distinct} 个不同值 |`;
    }
    const rowsWith=nonEmpty.map(r=>[typeof r[i]==='number'?r[i]:Number(r[i]),r]).filter(([n])=>Number.isFinite(n));
    const nums=rowsWith.map(([n])=>n);
    const sum=nums.reduce((a,b)=>a+b,0);
    // top-3 极值：降序取前三，标签取 labelCol（缺省回退行号）
    const top=[...rowsWith].sort((a,b)=>b[0]-a[0]).slice(0,3)
      .map(([n,r])=>`${labelCol>=0&&r[labelCol]!==''&&r[labelCol]!=null?String(r[labelCol]):'(第'+(body.indexOf(r)+1)+'行)'}(${n})`).join('，');
    return `${cell} 数值 | ${nums.length}/${body.length} | 最小 ${Math.min(...nums)} · 最大 ${Math.max(...nums)} · 总和 ${Math.round(sum*100)/100} · 平均 ${Math.round(sum/nums.length*100)/100} · 最高:${top} |`;
  }).join('\n');
}

function toMarkdown(){
  const{rows}=tableData;
  const header=rows[0],body=rows.slice(1);
  const BUDGET=8000; // 发送给模型的字符预算，兼顾覆盖率与输入 token 成本
  const md=[`| ${header.join(' | ')} |`,`| ${header.map(()=>'---').join(' | ')} |`];
  let used=md.join('\n').length,kept=0;
  for(const r of body){
    const line=`| ${header.map((_,i)=>String(r[i]??'').replace(/\|/g,'\\|')).join(' | ')} |`;
    if(used+line.length+1>BUDGET)break;
    md.push(line);used+=line.length+1;kept++;
  }
  const stats=columnStats(rows);
  let out=md.join('\n');
  if(body.length>kept)out+=`\n\n（注：表格共 ${body.length} 行，为节省篇幅仅展示前 ${kept} 行样例；下方的「全表统计」基于全部 ${body.length} 行计算，统计类问题请以它为准）`;
  out+=`\n\n## 全表统计（基于全部 ${body.length} 行）\n| 列 | 类型 | 非空 | 统计 |\n| --- | --- | --- | --- |\n${stats}`;
  return out;
}

async function ask(){
  if(asking)return;
  const q=$('question').value.trim();
  if(!q)return;
  if(!tableData){alert('请先上传 Excel 文件');return}
  asking=true;
  saveCfg();
  const btn=$('askBtn'),ans=$('answer');
  // 请求期间把按钮临时变成「停止」：点击中止；30 秒收不到数据也自动中止
  const controller=new AbortController();
  const IDLE_MS=30000;
  let idleTimer=null,aborted=false;
  const resetIdle=()=>{clearTimeout(idleTimer);idleTimer=setTimeout(()=>{aborted=true;controller.abort()},IDLE_MS)};
  const stopIdle=()=>{clearTimeout(idleTimer);idleTimer=null};
  const setBtn=()=>{btn.disabled=false;btn.textContent='停止';btn.onclick=()=>{aborted=true;controller.abort()}};
  setBtn();
  ans.style.display='block';ans.className='answer';ans.textContent='';
  const sys=`你是一名数据分析助手。用户会给你一份表格数据（Markdown 格式）和一个问题。
规则：
1. 只能基于提供的表格数据回答，不要编造数据。
2. 如果数据不足以回答，明确说"根据现有数据无法回答"并说明缺什么。
3. 回答简洁、直接，先给结论，必要时附具体数值。
4. 涉及排序/统计时，列出具体结果。
5. 表格末尾附有「全表统计」区（基于全部行计算）：求和/平均值/最值/计数类问题一律以它为准；"哪个最高/排前几"的问题用每列标注的「最高」行（标签(值)），不要只靠样例行重新排序。
6. 如果只展示了部分样例行，其它细节问题基于样例作答并说明"基于展示的样例数据"。`;
  const userMsg=`表格数据：\n${toMarkdown()}\n\n问题：${q}`;
  const render=reply=>{ans.innerHTML=`<div class="meta">问：${escapeHtml(q)}</div>${escapeHtml(reply)}`};
  let reply='';
  try{
    resetIdle();
    const res=await fetch('/api/chat/completions',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({model:$('model').value.trim(),messages:[{role:'system',content:sys},{role:'user',content:userMsg}],temperature:0.3,stream:true}),
      signal:controller.signal
    });
    if(!res.ok){
      let msg=`HTTP ${res.status}`;
      try{const j=await res.json();if(j&&j.error&&j.error.message)msg=j.error.message}catch(e){}
      throw new Error(msg);
    }
    if(res.body&&res.body.getReader){
      // 流式：逐块解析 SSE 的 data: 行，边收边渲染
      const reader=res.body.getReader(),dec=new TextDecoder();
      let buf='';
      const feed=text=>{
        buf+=text;
        const lines=buf.split('\n');buf=lines.pop()||'';
        for(const line of lines){
          const t=line.trim();
          if(!t.startsWith('data:'))continue;
          const d=t.slice(5).trim();
          if(d==='[DONE]')continue;
          try{reply+=JSON.parse(d).choices?.[0]?.delta?.content||'';render(reply)}catch(e){}
        }
      };
      for(;;){
        const{done,value}=await reader.read();
        if(done)break;
        resetIdle();
        feed(dec.decode(value,{stream:true}));
      }
      stopIdle();
      feed(dec.decode());
      if(!reply){ // 上游可能未按流式返回，整包兜底
        if(buf.trim()){
          const data=JSON.parse(buf);
          reply=data.choices?.[0]?.message?.content||'(空回复)';
        }else reply='(空回复)';
      }
    }else{
      const data=await res.json();
      reply=data.choices?.[0]?.message?.content||'(空回复)';
    }
    render(reply);
    addHistory(q,reply);
  }catch(err){
    stopIdle();
    if(err.name==='AbortError'){
      // 中止/超时：保留已收到的部分回答
      ans.className='answer';
      render(reply?reply+'（已中断）':'（已中断，未收到数据）');
      if(reply)addHistory(q,reply+'（已中断）');
    }else{
      ans.className='answer err';
      ans.innerHTML=`<div class="meta">问：${escapeHtml(q)}</div>❌ 请求失败：${escapeHtml(err.message)}\n\n常见原因：① 管理员未配置 API Key（503）② 模型名不对（试试 qwen-max / qwen-plus / qwen3-max）③ 上游服务故障，稍后重试`;
    }
  }finally{asking=false;btn.disabled=false;btn.textContent='提问';btn.onclick=null}
}

function addHistory(q,a){
  HS.save([...HS.load(),{f:tableData.name,s:tableData.sheet,q,a,t:Date.now()}]);
  renderHistory();
}
// 按当前 文件 + 工作表 渲染历史；旧记录无 sheet 标记时按文件归入
function renderHistory(){
  const h=$('history');
  h.innerHTML='';
  if(!tableData)return;
  const entries=HS.load().filter(e=>e.f===tableData.name&&(e.s===tableData.sheet||!e.s)).reverse();
  for(const e of entries){
    const item=document.createElement('div');item.className='item';
    const time=new Date(e.t).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
    item.innerHTML=`<div class="q">Q：${escapeHtml(e.q)} <span style="color:#9ca3af;font-weight:400">· ${time}</span></div><div class="a">${escapeHtml(e.a)}</div>`;
    h.appendChild(item);
  }
}
function exportHistory(){
  const items=[...document.querySelectorAll('#history .item')].map(el=>{
    const q=el.querySelector('.q').textContent.replace(/^Q：/,'');
    const a=el.querySelector('.a').textContent;
    return `## 问：${q}\n\n${a}`;
  });
  if(!items.length){alert('暂无问答记录，先完成一次提问吧');return}
  const md=`# Excel 问答记录\n\n> 文件：${tableData?tableData.name:''} · 导出时间：${new Date().toLocaleString()}\n\n${items.join('\n\n---\n\n')}`;
  const blob=new Blob([md],{type:'text/markdown;charset=utf-8'});
  const a=document.createElement('a');
  a.href=URL.createObjectURL(blob);
  a.download='excel-qa-history.md';
  a.click();
  URL.revokeObjectURL(a.href);
}
function escapeHtml(s){return String(s).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]))}

$('exportBtn').addEventListener('click',exportHistory);
$('askBtn').addEventListener('click',ask);
$('question').addEventListener('keydown',e=>{if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)){e.preventDefault();ask()}});
