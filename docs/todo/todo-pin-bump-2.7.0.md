# opencode pin 升级 2.4.1 → 2.7.0 审计（todo-pin-bump-2.7.0）

> 状态：待办（暂不做，实施时另开分支）。来源：2027-01-02 发现本机二进制已升至 v2.7.0（pin 仍 2.4.1，2026-11-25），会话内完成发布说明调研，实施前落此存档。

## 背景

- 本机 `opencode --version` = v2.7.0；项目 pin = 2.4.1（`../openbuilder/opencode_openapi_v2.json`）。
- 区间版本：2.5.0 / 2.5.1（2026-12-09）、2.6.0–2.6.7（2026-12-17 ~ 12-22）、2.7.0（2026-12-29）。2.4.2–2.4.5 仅小修复。
- 调研方法：GitHub Releases（anomalyco/opencode）逐版本 Highlights 与 Upgrade notes，未做 openapi.json 逐行 diff（那是实施时第一步）。

## 调研结论（发布说明层面）

### 与本端相关，实施时必须核对

1. **Git project ID 归一化（2.7.0，#75880/#77079）**：大小写混用 remote、无用户 SCP remote 共用一个 project ID；会话/自动化/已存权限自动迁移。本端按 projectID 持久化项目条目（project-entries），必须验证存量 ID 是否被改写、迁移路径是否平滑。
2. **experimental 旗标忽略（2.7.0）**：`subagent_join`/`codemode_shell_timeout`/`opencode_api`/`compaction_jobs`/`litellm_gateways` 转正恒开；`no_project` 移除（改 Desktop Home 目录设置）。配置残留 `experimental.<flag>` 直接忽略，`false` 退出失效。本端若在生成/文档中引用这些旗标需清理。
3. **配对与鉴权（2.6.0）**：`opencode_session` cookie 废除；`GET /auth/connect/:code` 重定向 `/#pair=<code>`，API 客户端用 `Accept: application/json` + Basic 换 token，强制 `config.username`。本端 Basic 直连 API 不受影响，但需活体确认。
4. **工具输出中段截断（2.6.4，#65524/#72657）**：长工具输出默认中间截断（保头尾），统一标记格式（含省略区间与全文落盘位置）。消息/工具渲染侧会见到新标记。

### 传输层机会（非破坏，可选跟进）

- HTTP keep-alive 5s → 60s（2.6.4，#72716）：空闲连接不再频繁重建，利好 SSE 长连。
- `/api/event` 按帧 gzip（2.6.4，#72717）：客户端显式请求才启用，可选接入。
- 目录类 GET 弱 ETag + 304（2.6.4，#72725）：`/api/config`、`/api/project`、`/api/location` 等至 2 MiB，CORS 暴露 ETag/Vary。60s 对账可改条件请求。
- SSE 单事件上限 64 MiB + 尾部 body 排空复用连接（2.7.0，#76687/#76914）。

### 记录在案，本端不受影响

- `GET /api/plugin/gui` 改返回本地路径而非代码（2.6.0 破坏），2.6.6 加 `include=files`/`revision` 参数——本端不消费该端点。
- 自动压缩阈值对齐官方（Claude 1M ≈367k 触发、GPT-6.1+ 500k 封顶，2.6.0）；压缩检查点保留子代理与后台任务（2.7.0）；子代理默认嵌套两层——只影响会话内容流。
- 独立 `webfetch` 工具移除，改 Code Mode `fetch()`；新增 `opencode_api` 权限（`opencode://` 协议 fetch）——agent 侧行为。
- 会话/worktree 工具加权限检查（2.7.0，session.create 查 `external_directory`）——agent 侧。

### 未见破坏的契约

本端消费的 `/api/session`（含 archived 语义）、`/api/worktree`、`/api/shell`、`/api/vcs/*`、`/api/debug/location`、SSE 事件面在区间内未见破坏性变更记录。2.6.3 另确认「V1 迁移项目启动时保留」（#72171）。

### 上游自身方向（仅背景）

2.6.0 上游自家桌面端弃 Electron 改 Rune（Rust）；GUI 插件迁 Psychoscript；导航/侧栏重构。另发布 opencode-native（Rust TUI 预览）。均与本瘦客户端无接口交集。

## 审计项（实施时逐项）

1. 拉 v2.4.1 与 v2.7.0 两份 `packages/protocol/openapi.json` 做 diff，逐版本核对（沿用 ref-pin-bump-2.4.1.md 的方法与表格结构）。
2. project ID 归一化活体验证：对大小写混用 remote 的仓库对比升级前后 `GET /api/project` 的 ID 与本端持久化条目的匹配。
3. `_tag` 判别错误体（`LocationNotFoundError` 等）在 2.7.0 下的形态复核（design-worktree-sync §3.6 依赖）。
4. ≥2.2.6 死目录不建档行为在 2.7.0 复核（AGENTS.md 2026-11-25 补注已证 2.4.1，需确认仍成立）。
5. ETag/304 与 gzip 是否接入对账与 SSE，另行评估（不阻塞 pin 升级）。

## 约束

- pin 文件在 `../openbuilder`（移动端仓库，默认只读）。改 pin 须就本次改动单独征得用户同意（AGENTS.md 硬约束），桌面端与移动端同升。
- 版本分派逻辑（`archiveApiReady` 等）维持 2.1.3 下限不变，除非另立决策淘汰旧 server。
