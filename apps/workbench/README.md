# 积木AI工作台 · 清单版（JimuBots Workbench）

独立、轻量、前后端闭环运行的 **「积木AI工作台 · 清单版」**（仅清单版工作台，不包含思维导图与决策导图）。

## 核心特性

1. **独立后端服务（`server/`）**
   - 基于 `fastify@5.12.7` 构建，默认监听 `127.0.0.1:30184`（`trustProxy: false`），不与 `30086` / `30186` 端口冲突且避免防火墙弹窗。
   - **原子落盘**：读写 `<--data>/control-plane-tasks.json`，采用同目录 `.tmp.*` 临时文件 + `fs.renameSync` 原子替换，100% 兼容现役控制面数据结构（含 `checkIns`/`checkins`、`events`、`lockTags`、`quadrant`、`lists`、`lastHeartbeatAt`）。
   - **409 占坑防撞锁**：当任务切入或保持 `running` 且 `lockTags` 与另一条非垃圾桶 `running` 任务冲突时返回 HTTP `409` 及结构化持有者冲突明细。
   - **SEC-01 / SEC-03 防线**：本机回环免令牌，远端请求强校验 `Authorization: Bearer <token>`（`crypto.timingSafeEqual`）；静态资源路径与 `--data` 目录严禁 `..` 穿越。
   - **只读导入副本**：支持通过 CLI `--import <jsonPath>` 或网页「导入 JSON」只读导入现有 `control-plane-tasks.json` 副本，绝不修改源文件。

2. **深色默认三栏前端（`web/`）**
   - 基于 `React 19.3.0 + Ant Design 6.6.5`（默认深色主题 `theme.darkAlgorithm`，右上角支持一键切换深/浅主题）+ `react-markdown@10.1.0` + `remark-gfm@4.0.1`。
   - **左栏（智能视图 + 四象限 + 清单导航）**：全部任务、⏳ 待拍板（高亮红/橙徽标计数）、⚡ 执行中、📋 可直接干、🧊 已阻塞/暂缓、✅ 已完成、Q1~Q4 四象限、自定义清单分组与活跃占坑锁概览。
   - **中栏（极速录入 + 清单卡片流）**：顶部全局搜索与优先级筛选、回车即建快捷任务栏（支持 `#标签` 解析、优先级/状态/清单/负责人）、任务卡片流（含待拍板等待时长 `已等 X.Xh`、占坑锁徽章、快速勾选完成与习惯打卡按钮）。
   - **右栏（详情面板 + 方案简报 + 时间线）**：属性实时下拉编辑、Markdown 方案简报预览（支持 GFM 表格/代码块/任务清单）与编辑切换、时间线正/倒序流展示与备注/心跳事件追加。

3. **原生打包（`Build_Web.ts`）**
   - 使用 Bun 原生 `Bun.build` 打包至 `dist/web/`，内置 `antd` 与 `@ant-design/icons` 子路径树摇重写，零 Vite/Webpack 新依赖，纯离线本地秒开。

## 目录结构

```text
apps/workbench/
├── Build_Web.ts        # Bun.build 前端打包脚本
├── eslint.config.mjs   # 复用 JimuBots JM001~JM012 规则的 ESLint 配置
├── tsconfig.json       # 服务端与测试 TypeScript 配置
├── tsconfig.web.json   # 前端浏览器与 React JSX TypeScript 配置
├── server/
│   ├── Main.ts         # CLI 启动入口（version / serve）
│   ├── Security.ts     # SEC-01 鉴权与 SEC-03 路径守卫
│   ├── Server.ts       # Fastify 5 REST API 与 dist/web 静态托管
│   ├── TaskStore.ts    # control-plane-tasks.json 原子存储与 409 锁校验
│   └── Types.ts        # 兼容现役 control-plane-tasks.json 的强类型定义
├── web/
│   ├── index.html      # 前端 HTML 入口
│   ├── Main.tsx        # React 19 + AntD 6 三栏清单界面
│   ├── Api.ts          # REST API 客户端
│   ├── Types.ts        # 前端类型契约
│   ├── WorkbenchUtils.ts # 纯函数筛选、四象限、等待时长与打卡计算
│   └── Workbench.css   # 深/浅双主题样式表
└── tests/
    └── Workbench.test.ts # 端到端自动化测试
```

## 常用命令

以下命令在仓库根目录 `jimubots/` 或 `apps/workbench/` 下运行：

```bash
# 1. 构建前端静态产物（输出到 apps/workbench/dist/web/）
bun apps/workbench/Build_Web.ts

# 2. 启动独立工作台服务（默认 127.0.0.1:30184，数据落盘到 jimubotsData/control-plane-tasks.json）
bun apps/workbench/server/Main.ts serve --data jimubotsData --host 127.0.0.1 --port 30184

# 可选：携带远端访问令牌与只读导入副本
bun apps/workbench/server/Main.ts serve --data jimubotsData --port 30184 --token my-secret --import /path/to/copy.json

# 3. 查看版本
bun apps/workbench/server/Main.ts version

# 4. 运行自动化测试
bun test apps/workbench/tests/Workbench.test.ts

# 5. 类型检查与 JM001~JM012 规则检查
node node_modules/typescript/bin/tsc --noEmit -p apps/workbench/tsconfig.json
node node_modules/typescript/bin/tsc --noEmit -p apps/workbench/tsconfig.web.json
(cd apps/workbench && node ../../node_modules/eslint/bin/eslint.js "server/**/*.ts" "web/**/*.{ts,tsx}" "tests/**/*.ts" "Build_Web.ts" "eslint.config.mjs")
```

## REST API 一览

- `GET /api/workbench/health`：健康检查与账本修订号
- `GET /api/workbench/tasks`：查询任务列表（支持 `status`、`list`、`quadrant`、`priority`、`tag`、`q`），返回 `tasks`、`counts`、`lists`、`activeLocks`、`pendingWaitMsById`
- `POST /api/workbench/tasks`：新建任务卡（撞锁返回 `409`）
- `PATCH /api/workbench/tasks/:id`：局部更新任务卡（撞锁返回 `409`）
- `POST /api/workbench/tasks/:id/events`：追加时间线事件并刷新心跳时间戳
- `POST /api/workbench/tasks/:id/checkin`：切换习惯打卡日期（默认当天）
- `DELETE /api/workbench/tasks/:id`：永久删除任务卡
- `POST /api/workbench/lists`：新建自定义清单分组
- `POST /api/workbench/import`：导入 JSON 快照副本（只写自有数据目录）
