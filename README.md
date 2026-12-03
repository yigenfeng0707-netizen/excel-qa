# Excel 智能问答

上传 Excel 表格，用大白话提问，AI 直接给答案。

> 🎉 **[在线 Demo（魔搭创空间）](https://www.modelscope.cn/studios/gsym236998/excel-qa)** — 公开可用，Key 与算力由服务端配置。
>
> 应用本体在 [`excel-qa/`](excel-qa/README.md) 子目录：一体化 Node 服务（零 npm 依赖），静态托管 + API 转发。

## 快速开始

```bash
cd excel-qa
cp .env.example .env       # 填入 API_KEY
docker compose up -d        # 打开 http://localhost:8787
```

或不用 Docker（Node ≥ 18）：

```bash
cd excel-qa
API_KEY=sk-xxxxxxxx npm start
```

API Key 由服务端环境变量统一管理，终端用户无需也不接触 Key；`TARGET` 可指向任意
OpenAI 兼容上游（默认 DashScope，Demo 用阶跃星辰），`MODEL` 为默认模型。

## 开发

```bash
cd excel-qa
npm test          # node --test，零依赖（含真实 HTTP 集成测试）
```

推送到 `main` 后，GitHub Actions 会自动跑完整测试与 Docker 构建校验，全过后
自动同步代码到魔搭创空间并触发部署（见 `.github/workflows/ci.yml` 的 deploy job）。

仓库根目录另存两份调研笔记（`research_report_*.md`）与 `docs/superpowers/plans/` 升级计划，
属于开发过程材料，不参与运行。
