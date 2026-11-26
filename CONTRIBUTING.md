# 贡献指南

感谢愿意帮忙。这个项目是单人维护的自托管工具，合并标准以「不增加安全性风险、不破坏已有能力」为先。

## 本地开发

```bash
npm install
npm run dev        # 同时起 Hub（8787）与前端（5173）
```

单独起：

```bash
npm run dev:server   # 只起 Hub
npm run dev:web      # 只起 Vite
```

## 提交前请自查

```bash
npx tsc --noEmit     # 必须 0 错误（项目是 strict 模式）
npm run build        # 前端能正常构建
npm run test:phase0  # 涉及 Hub / 运行生命周期时至少跑这个
```

- 全部代码是 TypeScript（`strict: true`），前端为 React 19 + Zustand + Tailwind v4；
- 保持现有风格：函数式、早返回、注释写「为什么」而不是「做什么」；
- 新增接口要同时考虑：鉴权（`requireUserOrigin`）、事件广播、审计日志；
- **不要**在代码里加遥测、外发请求或第三方 CDN 依赖。

## 测试

仓库里 `scripts/*.mjs` 是端到端测试，全部使用临时数据目录与独立端口，不会碰生产库：

| 命令 | 覆盖 |
|---|---|
| `npm run test:phase0` | 房间、消息、运行、Run 令牌、审计 |
| `npm run test:auth` | Host、CORS、Tailscale 身份、限速 |
| `npm run test:events` | 全局事件流、回放、分页 |
| `npm run test:bridge` | Bridge 重连与断线清理 |
| `npm run test:memory` | 记忆 CRUD、抽取、混合召回 |
| `npm run test:proposal` | 提案、信任、回执 |
| `npm run test:proactive` | 主动性引擎 |
| `npm run test:stats` | 统计与报告 |
| `npm run test:ui` / `test:mobile-ui` | 浏览器 UI（需要本机 Edge） |

## 提交 PR

- 一个 PR 做一件事，附带「为什么」的说明与验证方式；
- 提交信息建议用 `feat:` / `fix:` / `docs:` / `chore:` 前缀；
- 涉及权限、鉴权、命令执行的改动，请在描述里说明安全影响。

## 许可证

本项目采用 PolyForm Noncommercial 1.0.0（见 [LICENSE](LICENSE)）。提交贡献即表示同意你的贡献以同一许可证发布。
