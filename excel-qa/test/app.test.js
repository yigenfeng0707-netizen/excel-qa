'use strict';

// 前端逻辑测试：用 DOM/浏览器桩在 Node 中直接运行 public/js/app.js

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

// ---- 浏览器环境桩 ----
const lsStore = {}; // 跨 makeEnv 持久，模拟刷新后 localStorage 仍在
function resetLs() { for (const k of Object.keys(lsStore)) delete lsStore[k]; }

function makeEnv() {
  const els = {};
  const makeEl = id => ({
    id, value: '', textContent: '', innerHTML: '', disabled: false, className: '',
    style: {},
    _listeners: {},
    addEventListener(ev, fn) { this._listeners[ev] = fn; },
    appendChild(child) { if (child) this.innerHTML += child.textContent || child.innerHTML || ''; },
    prepend(child) { if (child) this.innerHTML = (child.textContent || child.innerHTML || '') + this.innerHTML; },
    querySelector() { return { textContent: '' }; },
  });
  global.document = {
    getElementById: id => (els[id] || (els[id] = makeEl(id))),
    createElement: () => makeEl('created'),
    querySelectorAll: () => [],
  };
  global.localStorage = { getItem: k => (k in lsStore ? lsStore[k] : null), setItem: (k, v) => { lsStore[k] = v; } };
  global.alert = () => {};
  global.Blob = function () {};
  global.URL = { createObjectURL: () => 'blob:', revokeObjectURL() {} };
  return els;
}

// 假 XLSX / FileReader：支持多工作表；CSV 字符串入口（type:'string'）按内置规则解析
let nextFileBytes = null; // 下次 readAsArrayBuffer 要投递的字节（CSV 测试用）
function setFileBytes(bytes) { nextFileBytes = bytes; }
function installFakeXlsx(sheets) {
  const wb = { SheetNames: Object.keys(sheets), Sheets: {} };
  const rowsBySheet = new Map();
  for (const name of Object.keys(sheets)) {
    wb.Sheets[name] = {};
    rowsBySheet.set(wb.Sheets[name], sheets[name]);
  }
  global.XLSX = {
    read: (input, opts) => {
      if (opts && opts.type === 'string' && typeof input === 'string') {
        // 模拟 SheetJS 的 CSV 字符串解析：逗号分割，数值转数值
        const rows = input.split(/\r?\n/).filter(l => l.length)
          .map(l => l.split(',').map(c => (c === '' ? '' : (Number.isFinite(Number(c)) ? Number(c) : c))));
        const csvSheet = {};
        rowsBySheet.set(csvSheet, rows);
        return { SheetNames: ['CSV'], Sheets: { CSV: csvSheet } };
      }
      return wb;
    },
    utils: { sheet_to_json: sheet => rowsBySheet.get(sheet) || [] },
  };
  global.FileReader = function () {
    this.readAsArrayBuffer = () => this.onload({ target: { result: nextFileBytes || new ArrayBuffer(0) } });
  };
}

function loadApp(els) {
  // 追加导出钩子，取到 app.js 内部函数与状态
  // eslint-disable-next-line no-eval
  eval(APP_JS + '\n;globalThis.__app={tableData:()=>tableData,ask,toMarkdown,columnStats};');
  return globalThis.__app;
}

function uploadFile(els, name = 'demo.xlsx') {
  els.fileInput._listeners.change({ target: { files: [{ name }] } });
}

// ---- CSV 编码识别（修复中文乱码） ----

// 交付独立（非池化）的 ArrayBuffer，模拟浏览器 FileReader 拿到的原始字节
function toFileBytes(...bufs) {
  return Uint8Array.from(Buffer.concat(bufs)).buffer;
}

test('CSV：UTF-8 无 BOM 中文不乱码', async t => {
  const els = makeEnv();
  installFakeXlsx({ Data: [['产品', '销量'], ['苹果', 12]] });
  loadApp(els);
  t.after(() => { delete globalThis.__app; nextFileBytes = null; });
  setFileBytes(toFileBytes(Buffer.from('产品,销量\n苹果,12', 'utf-8')));
  uploadFile(els, 'data.csv');
  const rows = globalThis.__app.tableData().rows;
  assert.deepStrictEqual(rows, [['产品', '销量'], ['苹果', 12]], '表头应为 UTF-8 原文');
});

test('CSV：UTF-8 BOM 被剥掉，表头不带 \\uFEFF', async t => {
  const els = makeEnv();
  installFakeXlsx({ Data: [['产品', '销量']] });
  loadApp(els);
  t.after(() => { delete globalThis.__app; nextFileBytes = null; });
  setFileBytes(toFileBytes(Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('产品,销量\n苹果,12', 'utf-8')));
  uploadFile(els, 'bom.csv');
  const rows = globalThis.__app.tableData().rows;
  assert.strictEqual(rows[0][0], '产品', 'BOM 应被剥掉');
});

test('CSV：GB18030（中文 Excel 默认导出编码）不乱码', async t => {
  const els = makeEnv();
  installFakeXlsx({ Data: [['产品', '销量']] });
  loadApp(els);
  t.after(() => { delete globalThis.__app; nextFileBytes = null; });
  // '产品,销量\n苹果,12' 的 GB18030 字节（Node 的 Buffer 不支持 gb18030 编码，只能内联）
  setFileBytes(toFileBytes(Buffer.from('b2fac6b72ccffac1bf0ac6bbb9fb2c3132', 'hex')));
  uploadFile(els, 'gbk.csv');
  const rows = globalThis.__app.tableData().rows;
  assert.deepStrictEqual(rows, [['产品', '销量'], ['苹果', 12]], '应识别 GB18030 并正确解码');
});

// ---- 多工作表切换 ----

test('多工作表：渲染选择器且默认选中第一个', async t => {
  const els = makeEnv();
  installFakeXlsx({ 说明: [['备注', '录入人']], 销售明细: [['产品', '销量'], ['苹果', 12]] });
  loadApp(els);
  t.after(() => { delete globalThis.__app; });
  uploadFile(els);
  assert.ok(els.fileInfo.innerHTML.includes('sheetSel'), '多工作表时应渲染选择器');
  assert.ok(els.fileInfo.innerHTML.includes('销售明细'));
  assert.strictEqual(globalThis.__app.tableData().sheet, '说明');
  assert.ok(els.previewWrap.innerHTML.includes('备注'), '默认预览第一个工作表');
});

test('多工作表：切换后数据/预览/快捷问题同步更新', async t => {
  const els = makeEnv();
  installFakeXlsx({ 说明: [['备注', '录入人']], 销售明细: [['产品', '销量'], ['苹果', 12]] });
  loadApp(els);
  t.after(() => { delete globalThis.__app; });
  uploadFile(els);
  const sel = els.sheetSel;
  assert.ok(sel._listeners.change, 'change 监听应已绑定');
  sel.value = '1';
  sel._listeners.change({ target: sel });
  assert.strictEqual(globalThis.__app.tableData().sheet, '销售明细');
  assert.ok(els.previewWrap.innerHTML.includes('苹果'));
  assert.ok(els.suggest.innerHTML.includes('销量'), '快捷问题应基于新表数值列');
  assert.strictEqual(els.answer.style.display, 'none', '切换后隐藏旧回答');
});

test('单工作表：不渲染选择器，仍显示工作表名', async t => {
  const els = makeEnv();
  installFakeXlsx({ Data: [['a', 'b'], ['1', '2']] });
  loadApp(els);
  t.after(() => { delete globalThis.__app; });
  uploadFile(els);
  assert.ok(!els.fileInfo.innerHTML.includes('sheetSel'));
  assert.ok(els.fileInfo.innerHTML.includes('工作表：Data'));
});

// ---- toMarkdown 字符预算 ----

test('toMarkdown：小表全量发送，无注行但含全表统计', async t => {
  const els = makeEnv();
  installFakeXlsx({ Data: [['产品', '销量'], ['苹果', 12]] });
  const app = loadApp(els);
  t.after(() => { delete globalThis.__app; });
  uploadFile(els);
  const md = app.toMarkdown();
  assert.ok(!md.includes('注：'), '小表不应有注行');
  assert.ok(md.includes('## 全表统计（基于全部 1 行）'), '应附全表统计');
  assert.ok(md.includes('总和 12'), '统计区应含数值列总和');
});

test('toMarkdown：大表按字符预算截断，注行说明保留行数', async t => {
  const els = makeEnv();
  const header = ['产品', '销量', '单价'];
  const body = Array.from({ length: 1000 }, (_, i) => ['产品编号' + i, (i * 7) % 53, 10 + i]);
  installFakeXlsx({ Data: [header, ...body] });
  const app = loadApp(els);
  t.after(() => { delete globalThis.__app; });
  uploadFile(els);
  const md = app.toMarkdown();
  const [dataPart] = md.split('\n\n## 全表统计');
  const dataLines = dataPart.split('\n').filter(l => l.startsWith('|')).length - 2;
  assert.ok(dataPart.length <= 8100, '样例数据应贴近字符预算（含注行）');
  const note = dataPart.match(/仅展示前 (\d+) 行样例/);
  assert.ok(note, '应含注行');
  assert.strictEqual(Number(note[1]), dataLines, '注行行数与实际保留行数一致');
  assert.ok(md.includes('基于全部 1000 行'));
});

// ---- columnStats：全表统计正确性 ----

test('columnStats：数值列最值/总和/均值/非空计数，字符串数字可识别', async t => {
  const els = makeEnv();
  installFakeXlsx({ Data: [['产品', '销量'], ['苹果', 12], ['香蕉', 7.5], ['梨', '9'], ['橘子', '']] });
  const app = loadApp(els);
  t.after(() => { delete globalThis.__app; });
  uploadFile(els);
  const stats = app.columnStats(globalThis.__app.tableData().rows);
  const sales = stats.split('\n')[1];
  assert.ok(sales.startsWith('| 销量 | 数值 |'), '应识别为数值列');
  assert.ok(sales.includes('最小 7.5'), '最小值');
  assert.ok(sales.includes('最大 12'), '最大值');
  assert.ok(sales.includes('总和 28.5'), '总和应含字符串数字 9');
  assert.ok(sales.includes('平均 9.5'), '平均值应按 3 个有效值计算');
  assert.ok(sales.includes('3/4'), '非空应为 3/4');
});

test('columnStats：top-3 极值带标签，且基于全表而非截断样例', async t => {
  const els = makeEnv();
  // 苹果(999) 是全表最高，但样例行只会带前 ~350 行 → 验证 top-3 仍来自全表
  const rows = [['产品', '销量'], ...Array.from({ length: 500 }, (_, i) => [i === 42 ? '苹果' : 'p' + i, i === 42 ? 999 : i])];
  installFakeXlsx({ Data: rows });
  const app = loadApp(els);
  t.after(() => { delete globalThis.__app; });
  uploadFile(els);
  const stats = app.columnStats(globalThis.__app.tableData().rows);
  const sales = stats.split('\n')[1];
  assert.ok(sales.includes('最高:苹果(999)'), 'top-1 应是全表最大值及其标签');
  assert.ok(sales.includes('p499(499)'), 'top-3 应基于全部 500 行');
  assert.ok(!sales.includes('(第'), '有标签列时不应回退行号');
});

test('columnStats：无文本列时 top-3 回退行号', async t => {
  const els = makeEnv();
  installFakeXlsx({ Data: [['序号', '销量'], [1, 30], [2, 20], [3, 10]] });
  const app = loadApp(els);
  t.after(() => { delete globalThis.__app; });
  uploadFile(els);
  const stats = app.columnStats(globalThis.__app.tableData().rows);
  const sales = stats.split('\n')[1];
  assert.ok(sales.includes('最高:(第1行)(30)'), '无文本列时应以行号做标签');
});

test('columnStats：文本列给出不同值数量', async t => {
  const els = makeEnv();
  installFakeXlsx({ Data: [['产品', '销量'], ['苹果', 1], ['苹果', 2], ['香蕉', 3]] });
  const app = loadApp(els);
  t.after(() => { delete globalThis.__app; });
  uploadFile(els);
  const stats = app.columnStats(globalThis.__app.tableData().rows);
  const product = stats.split('\n')[0];
  assert.ok(product.startsWith('| 产品 | 文本 |'), '应识别为文本列');
  assert.ok(product.includes('2 个不同值'), '苹果×2 + 香蕉 = 2 个不同值');
});

test('columnStats：全表求和在大表上正确（截断样例的答案不再错）', async t => {
  const els = makeEnv();
  const total = Array.from({ length: 1000 }, (_, i) => i + 1).reduce((a, b) => a + b, 0); // 500500
  installFakeXlsx({ Data: [['序号', '销量'], ...Array.from({ length: 1000 }, (_, i) => ['p' + i, (i + 1)])] });
  const app = loadApp(els);
  t.after(() => { delete globalThis.__app; });
  uploadFile(els);
  const md = app.toMarkdown();
  assert.ok(md.includes('总和 ' + total), `全表统计总和应为 ${total}（而非截断样例的部分和）`);
  assert.ok(md.includes('基于全部 1000 行'));
});

// ---- ask() 流式解析 ----

function sseFetchStub(chunks) {
  return async () => ({
    ok: true,
    body: {
      getReader() {
        let i = 0;
        return {
          read() {
            if (i < chunks.length) return Promise.resolve({ done: false, value: new Uint8Array(Buffer.from(chunks[i++])) });
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    },
  });
}

// 可中止的 fetch 桩：第一个分块立即到达，第二个分块卡在闸门上，abort 后 read 拒绝
function gatedSseFetch(chunks) {
  let release = () => {};
  const gate = new Promise(r => { release = r; });
  const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
  const stub = async (url, { signal }) => {
    let aborted = false;
    signal.addEventListener('abort', () => { aborted = true; release(); });
    return {
      ok: true,
      body: {
        getReader() {
          let i = 0;
          return {
            async read() {
              if (aborted) throw abortErr;
              if (i === 1) { await gate; if (aborted) throw abortErr; }
              if (i < chunks.length) return { done: false, value: new Uint8Array(Buffer.from(chunks[i++])) };
              return { done: true, value: undefined };
            },
          };
        },
      },
    };
  };
  return { stub, release };
}

test('ask：SSE 分块拼接完整并写入历史', async t => {
  const els = makeEnv();
  installFakeXlsx({ Data: [['产品', '销量'], ['苹果', 12]] });
  loadApp(els);
  t.after(() => { delete globalThis.__app; });
  uploadFile(els);
  els.question.value = '销量最高的是？';
  const sse = [
    `data: {"choices":[{"delta":{"content":"销量最高的"}}]}\n\n`,
    `data: {"choices":[{"delta":{"content":"是苹果，"}}]}\n\n`,
    `data: {"choices":[{"delta":{"content":"共 12 件。"}}]}\n\n`,
    `data: [DONE]\n\n`,
  ];
  // 切成 7 字符一块，且分块边界刻意断在 JSON 中间
  const chunks = [...sse.join('')].reduce((acc, ch, i) => {
    if (i % 7 === 0) acc.push('');
    acc[acc.length - 1] += ch;
    return acc;
  }, []);
  global.fetch = sseFetchStub(chunks);
  await globalThis.__app.ask();
  assert.strictEqual(els.answer.className, 'answer');
  assert.ok(els.answer.innerHTML.includes('销量最高的是苹果，共 12 件。'), '流式拼接应完整');
  assert.ok(els.history.innerHTML.includes('共 12 件。'), '完成后应写入历史');
});

test('ask：上游不兼容流式时走整包 JSON 分支', async t => {
  const els = makeEnv();
  installFakeXlsx({ Data: [['产品', '销量'], ['苹果', 12]] });
  loadApp(els);
  t.after(() => { delete globalThis.__app; });
  uploadFile(els);
  els.question.value = '汇总';
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: '整包回复：无问题。' } }] }),
  });
  await globalThis.__app.ask();
  assert.ok(els.answer.innerHTML.includes('整包回复：无问题。'));
});

test('ask：HTTP 错误显示错误卡片与状态码', async t => {
  const els = makeEnv();
  installFakeXlsx({ Data: [['产品', '销量'], ['苹果', 12]] });
  loadApp(els);
  t.after(() => { delete globalThis.__app; });
  uploadFile(els);
  els.question.value = '测试';
  global.fetch = async () => ({ ok: false, status: 503, json: async () => ({ error: { message: '管理员未配置 API Key' } }) });
  await globalThis.__app.ask();
  assert.strictEqual(els.answer.className, 'answer err');
  assert.ok(els.answer.innerHTML.includes('管理员未配置 API Key'), '应展示后端错误信息');
});

test('ask：请求期间按钮变为「停止」，点击中止后保留部分回答', async t => {
  const els = makeEnv();
  installFakeXlsx({ Data: [['产品', '销量'], ['苹果', 12]] });
  loadApp(els);
  t.after(() => { delete globalThis.__app; });
  uploadFile(els);
  els.question.value = '测试';
  const { stub } = gatedSseFetch([
    `data: {"choices":[{"delta":{"content":"销量最高的"}}]}\n\n`,
    `data: {"choices":[{"delta":{"content":"是苹果"}}]}\n\n`,
  ]);
  global.fetch = stub;
  const pending = globalThis.__app.ask();
  assert.strictEqual(els.askBtn.textContent, '停止', '请求期间按钮应为「停止」');
  // 等第一个分块渲染
  await new Promise(r => setTimeout(r, 50));
  assert.ok(els.answer.innerHTML.includes('销量最高的'), '应有部分回答');
  els.askBtn.onclick(); // 模拟点击「停止」
  await pending;
  assert.ok(els.answer.innerHTML.includes('（已中断）'), '中止后应标注已中断');
  assert.ok(!els.answer.innerHTML.includes('❌'), '中止不是错误，不应显示错误卡片');
  assert.ok(els.history.innerHTML.includes('销量最高的'), '部分回答应写入历史');
  assert.strictEqual(els.askBtn.textContent, '提问', '结束后按钮恢复');
});

test('ask：流式空回复显示兜底文案', async t => {
  const els = makeEnv();
  installFakeXlsx({ Data: [['产品', '销量'], ['苹果', 12]] });
  loadApp(els);
  t.after(() => { delete globalThis.__app; });
  uploadFile(els);
  els.question.value = '测试';
  global.fetch = async () => ({
    ok: true,
    body: {
      getReader() {
        let done = false;
        return {
          read: () => (done
            ? Promise.resolve({ done: true })
            : ((done = true), Promise.resolve({ done: false, value: new Uint8Array(Buffer.from('data: {"choices":[{"delta":{}}]}\n\n')) }))),
        };
      },
    },
  });
  await globalThis.__app.ask();
  assert.ok(els.answer.innerHTML.includes('(空回复)'));
});

// ---- 历史持久化 ----

test('历史持久化：刷新页面后重新上传同文件，历史仍在', async t => {
  resetLs();
  const els = makeEnv();
  installFakeXlsx({ Data: [['产品', '销量'], ['苹果', 12]] });
  loadApp(els);
  t.after(() => { delete globalThis.__app; resetLs(); });
  uploadFile(els, 'demo.xlsx');
  els.question.value = '销量最高？';
  global.fetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '苹果，12' } }] }) });
  await globalThis.__app.ask();
  assert.ok(els.history.innerHTML.includes('苹果，12'));

  // 模拟刷新：全新加载 app.js 并重新上传同名文件
  const els2 = makeEnv();
  loadApp(els2);
  uploadFile(els2, 'demo.xlsx');
  assert.ok(els2.history.innerHTML.includes('苹果，12'), '历史应从 localStorage 恢复');
});

test('历史按文件隔离：其他文件的历史不显示', async t => {
  resetLs();
  const els = makeEnv();
  installFakeXlsx({ Data: [['产品', '销量'], ['苹果', 12]] });
  loadApp(els);
  t.after(() => { delete globalThis.__app; resetLs(); });
  uploadFile(els, 'demo.xlsx');
  els.question.value = 'q1';
  global.fetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '答案A' } }] }) });
  await globalThis.__app.ask();

  const els2 = makeEnv();
  loadApp(els2);
  uploadFile(els2, 'other.xlsx');
  assert.ok(!els2.history.innerHTML.includes('答案A'), 'other.xlsx 不应显示 demo.xlsx 的历史');
});

test('历史上限 200 条：超出丢弃最旧', async t => {
  resetLs();
  const els = makeEnv();
  installFakeXlsx({ Data: [['a'], ['1']] });
  loadApp(els);
  t.after(() => { delete globalThis.__app; resetLs(); });
  uploadFile(els, 'big.xlsx');
  global.fetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: 'r' } }] }) });
  for (let i = 0; i < 205; i++) { els.question.value = 'q' + i; await globalThis.__app.ask(); }
  const stored = JSON.parse(lsStore['excel_qa_history']);
  assert.strictEqual(stored.length, 200, '应只保留 200 条');
  assert.ok(stored[0].q === 'q5', '最旧的 5 条应被丢弃');
});
