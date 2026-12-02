# Excel 智能问答

上传 Excel 表格，用大白话提问，AI 直接给答案。

> 应用本体在 [`excel-qa/`](excel-qa/README.md) 子目录：一体化 Node 服务（零 npm 依赖），静态托管 + API 转发。

## 快速开始

```bash
cd excel-qa
cp .env.example .env       # 填入 DASHSCOPE_API_KEY
docker compose up -d        # 打开 http://localhost:8787
```

或不用 Docker（Node ≥ 18）：

```bash
cd excel-qa
DASHSCOPE_API_KEY=sk-xxxxxxxx npm start
```

API Key 由服务端环境变量统一管理，终端用户无需也不接触 Key；模型默认 `qwen-max`，
`TARGET` 可指向任意 OpenAI 兼容上游。

## 开发

```bash
cd excel-qa
npm test          # node --test，零依赖（含真实 HTTP 集成测试）
```

仓库根目录另存两份调研笔记（`research_report_*.md`）与 `docs/superpowers/plans/` 升级计划，
属于开发过程材料，不参与运行。
