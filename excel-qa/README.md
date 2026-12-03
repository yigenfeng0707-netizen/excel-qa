# Excel 智能问答 · 大白话查数据

上传 Excel 表格，用大白话提问，AI 直接给答案——不用懂任何公式。

## 功能

- 📤 上传 `.xlsx / .xls / .csv`，自动解析并预览前 10 行
- 📑 多工作表文件可在文件信息栏下拉切换，问答上下文随之更新
- 💬 大白话提问（排序 / 求和 / 求平均 / 字段解释 / 数据总结），回答流式逐字输出
- 💡 根据表头自动生成快捷问题建议
- 📜 问答历史按文件/工作表持久化（刷新不丢），一键导出 Markdown
- 🔒 API Key 存于服务端环境变量，终端用户无需也不接触 Key

## 快速开始

### 方式一：Docker（推荐生产部署）

```bash
cd excel-qa
cp .env.example .env
# 编辑 .env 填入 API_KEY
docker compose up -d
```

打开 http://localhost:8787 即可。容器带健康检查（`/healthz`）与 `unless-stopped` 重启策略。

### 方式二：Node 直接运行

依赖 Node.js ≥ 18，无需安装任何 npm 包：

```bash
cd excel-qa
API_KEY=sk-xxxxxxxx npm start
```

## 环境变量

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `API_KEY` | ✅ | — | 服务端 API Key；未配置时 `/api` 返回 503 |
| `TARGET` | | `https://dashscope.aliyuncs.com/compatible-mode/v1` | 任意 OpenAI 兼容上游 |
| `MODEL` | | `qwen-max` | 前端未指定模型时的默认值 |
| `PORT` | | `8787` | 监听端口 |
| `HOST` | | `0.0.0.0` | 监听地址；纯本机调试可设 `127.0.0.1` |
| `MAX_BODY_MB` | | `2` | 单次请求体上限，超出返回 413 |
| `RATE_LIMIT` | | `60` | 每 IP 每分钟请求数，超出返回 429 |
| `FRAME_ANCESTORS` | | `'self'` | CSP `frame-ancestors` 允许嵌入的来源；部署在魔搭创空间等平台 iframe 中需设为 `'self' https://www.modelscope.cn`，否则显示「拒绝了我们的连接请求」 |

Key 获取：[百炼控制台](https://bailian.console.aliyun.com) → API-KEY → 创建。

## 架构

```
浏览器（public/ 静态页面）
  ↓ 同源 /api/chat/completions
Node 一体化服务（server/server.js，零 npm 依赖）
  ├── 静态托管 public/（含路径穿越防护）
  ├── GET  /healthz            健康检查 + 版本
  ├── POST /api/chat/completions 注入服务端 Key 转发上游（SSE 流式透传）
  ├── 每 IP 固定窗口限流 + 请求体上限 + 上游 30s 超时
  └── JSON 行访问日志（不记录 Key 与请求体），SIGTERM 优雅关闭
```

## 开发与测试

```bash
cd excel-qa
npm test          # node --test（零依赖，含真实 HTTP 集成测试）
npm start         # 启动服务
```

- `test/server.test.js`：真实启动服务（随机端口）+ 本地 stub 上游，覆盖静态托管、healthz、Key 注入、默认模型、SSE 透传、413/429/502/503、优雅错误协议
- `test/app.test.js`：DOM/浏览器桩下直接运行 `public/js/app.js`，覆盖多工作表切换、toMarkdown 字符预算、SSE 分块解析与整包降级

## 目录结构

```
excel-qa/
├── public/            # 前端静态资源（index.html / css / js / vendor 内自托管 SheetJS）
├── server/server.js   # 一体化 Node 服务
├── test/              # 零依赖测试（node --test）
├── Dockerfile         # node:22-alpine，非 root 运行
├── docker-compose.yml # 一条命令部署，含健康检查
├── .env.example       # 环境变量模板
├── package.json       # start / test 脚本，零运行时依赖
└── README.md
```

## 常见问题

- **提示「未配置 API Key（503）」**：部署者需设置环境变量 `API_KEY` 后重启服务。
- **跨域(CORS)报错**：一体化部署后前端与 API 同源，不存在此问题；开发期分离调试时服务端已开放 OPTIONS 预检。
- **大数据表**：样例行有约 8000 字符预算，超出时仅展示前 N 行，但会附上基于全部行的「全表统计」（各列最值/总和/均值/非空数、不同值数量），统计类问题不受截断影响。
- **回答不准确**：只发送部分样例行时模型会说明「基于展示的样例数据」，请按需切换工作表或缩小表格范围。

## License

MIT
