# 主界面布局设计

> **v2 迁移注记（2026-09-29）**：归档字段改 `metadata.archivedAt` 私约（D1，`PATCH time.archived` 无 REST 写入路径）；worktree 创建/删除换 `/api/worktree`；列表数据源实况 = `GET /api/project` 的 `Project.sandboxes` 投影（D2 原案的 `/api/worktree?projectID=` 直连未实施，列 v0.6 优化）；global 项目行已退役（D6，非 git 目录 = 普通项目行）。详见 design-v2-migration.md。


对应 spec-v0.1。布局框架的最终依据，后续交互设计不得与本文冲突；修订需更新本文。

## 1. 总体结构

```
┌────────────────────────────────────────────────────────────────┐
│ 标题栏（Linux 自定义头部：拖拽区 + 窗口控制；其余平台系统装饰）      │
├──────────┬─────────────────────────────────────┬───────────────┤
│ 左栏      │ 工作区 (Workspace)                   │ 右栏           │
│ 项目+会话  │  ┌─ Tab 栏（会话 Tab ｜ 文件 Tab）──┐ │ 文件树          │
│          │  │                                  │ │               │
│ ▼ 项目    │  │  会话: 聊天视图 / 文件: 纯文本视图  │ │ ▸ src/         │
│   proj-a │  │                                  │ │ ▸ docs/        │
│   proj-b │  │                                  │ │   README.md    │
│ ──────   │  │                                  │ │   main.ts      │
│ 会话列表  │  │                                  │ │               │
│  (当前项目)│  └──────────────────────────────────┘ │               │
│          │  ┌─ 输入区（会话 Tab 激活时）─────────┐ │               │
│          │  │ [输入框………………] [发送]            │ │               │
│          │  └──────────────────────────────────┘ │               │
│ ● 实时 ⚙ │                                      │               │
└──────────┴─────────────────────────────────────┴───────────────┘
```

> 上方 ASCII 示意图内的 `▼`/`▸`/`●`/`⚙` 等只是纸面画法，**不得照字面渲染 Unicode 字形**——
> 实际图标一律 lucide（文件树折叠 chevron = `ChevronDown`/`ChevronRight` 12px、状态点/齿轮见
> DESIGN.md 图标章与「服务器状态行」）。2026-09-08 补注：初版实现曾误把示意图的 `▸` 当规格落地。

- 三栏：**左 = 项目列表（+当前项目会话列表）**，**中 = 工作区**，**右 = 文件树**
- 设置弹窗（连接配置等）不占布局，模态呈现
- **标题栏（2026-08-24 增补）**：Linux 用自定义头部——main 侧 `frame: false`（GNOME/Wayland 下 CSD 本就应用自绘），renderer 侧 `title-bar.tsx`：整体为拖拽区（`-webkit-app-region: drag`，双击最大化/还原用 Electron 原生行为，不另挂 dblclick），右侧**最小化/最大化还原/关闭**三按钮（IPC `win:*`，关闭按钮 hover 用 error/on-error token）；高度 36px（`--titlebar-h`），配色全走主题 token，跟随 `data-theme` 深/浅切换；按 `desktop.platform === "linux"` 门控渲染，macOS/Windows 及纯浏览器 shim 沿用系统装饰/不渲染；2026-08-26 修订：应用标题定为「OpenBuilder」（去掉 desktop、规范大小写，含窗口标题/index.html/i18n appTitle/打包 desktop entry Name），标题栏内**整栏水平居中**展示（绝对定位铺满标题栏、`pointer-events: none` 放行右侧按钮点击，控制钮右贴边）

## 2. 尺寸与约束

| 栏 | 初始宽 | 最小宽 | 最大宽 | 可折叠 | 说明 |
|---|---|---|---|---|---|
| 左栏 | 260px | 200px | 360px | ✓ | 折叠后完全不展示（2026-08-27 修订，原"仅留项目图标条 48px"弃用）；开关在标题栏，见 [design-layout-collapse.md](design-layout-collapse.md)；窗口变窄自动收起/回宽放回（2026-09-16 增补，见其 §2.6） |
| 工作区 | 自适应（flex） | 无（0） | — | ✗ | ~~800px 硬约束~~（已取消，2026-08-23）：窗口可任意缩窄 |
| 右栏 | 300px | 240px | 480px | ✓ | 折叠后完全不展示；开关在标题栏（2026-08-27 修订，原"工具栏按钮唤回"弃用）；自动收放同左栏（2026-09-16 增补） |

- 默认主题消息区/输入区**动态宽度 [600, 800]px（不含 padding）**、相对工作区居中；工作区更宽时两侧留白，窗口较窄时收到 600（阅读行宽约束，与 Tab 类型无关，仅 chat 视图；2026-08-23 修订，原固定 600px）。消息列表滚动但**不显示滚动条**
- ~~`react-resizable-panels`~~（v0.1 未用组件库，CSS grid + 变量实现；~~拖拽调宽留 v0.2~~ 已于 v0.3 落地，见 [design-layout-collapse.md](design-layout-collapse.md)）
- 窗口 `minWidth = 680px`（600px 消息区 + 余量），`minHeight = 480px`
- ~~布局状态（各栏宽度/折叠态/窗口尺寸）持久化（localStorage），重启还原（v0.2）~~（v0.3 已落地：`layout.state` IPC 键，宽度和折叠态；窗口尺寸不记，见 design-layout-collapse.md）

## 3. 左栏：项目 → 工作区（两级树）

左栏为两级树，**仅项目与工作区**（会话列表已移至中栏，2026-08-23 修订；2026-08-23 二次修订：中栏默认视图由会话列表改为新 Tab 引导页，归档会话恢复经引导页，见 §4）；工作区从属项目、**全部展开展示**（每个打开项目都列出其 worktree）。

- **项目行**（一级，2026-08-24 修订：加强样式与 worktree 行区分）：**仅显示"打开"状态的项目**；**点击项目本身 = 选择该项目的当前作用域**——高亮当前选中行；行 = 头像 + 两行文本：头像 26px 圆角（server `icon.override` > `icon.url` 图片（data:/https:，加载失败回退）> 项目名首字母；色 = `icon.color` 命名色 > 名称哈希，与 openbuilder `ProjectAvatar` 跨端同色；色框/淡染底仅字母瓷片有，自定义图片态裸图——2026-08-24，同移动端 foregroundDecoration 仅无图应用）+ 名称（600）+ 路径（`ui-xs` `outline`，行内截断、title 全量），自适应行高与单行 26px 的 worktree 行形成层级对比；"打开项目"选择器行同款；当前项目行内可关闭项目；2026-08-25 修订：hover 行内操作按钮改为**全行显示**——关闭（×）对任意已打开项目/global 目录可用（`closeEntry` 按 key 工作、纯客户端状态无副作用），新建工作区（+）对任意普通项目可用（`createWorkspace(projectId)` 在该非当前项目下创建 worktree 但不切当前作用域，新 worktree 随 SSE 事件到达、切过去即见）；2026-08-29 修订：行内操作按钮改为**单个绝对定位带背景 overlay**（`.row-actions`：右缘 4px + 内衬 2px，左侧 40px 渐变淡出区由透明渐入行底色 + 右侧实底胶囊，渐变终点色 = 行当前 hover 底色：非选中 `surfaceContainerHigh` / 选中行取选中底 color-mix），不占行内流式空间——原隐藏按钮占流式空间把路径截短，且浮层指示器宽于按钮区时压到路径文本；渐变区让行尾文本渐隐而非硬切；2026-08-24 修订：行三态改纯背景色（未选中透明 / hover `surfaceContainerHigh` / 选中 `surfaceContainerHighest` 叠 4% `onSurface` 微加深），弃用左侧 2px `primary` 竖线——中性底不与行内四色指示器争色，深/浅主题均适用；文件树与"打开项目"选择器行共享 `.tree-row` 一并生效，规格见 DESIGN.md
- **行序与拖拽排序**（2026-08-29 增补）：行序 = **打开顺序**（`ProjectState.opened` 数组序，按 profile 持久化、重启保留），非 server 项目快照的创建序——新打开项目/global 目录一律**追加末位**，关闭移除键、重开落末位。项目行可**拖拽重排**（HTML5 DnD，**实时预览式**：拖动中列表即时重排——拖拽项在目标插入位渲染为占位样式（虚线框 + 降不透明度，压过行三态背景、隐藏行内操作钮），源位间隙闭合，**提交挂 `dragend`**（源元素上恒触发——drop 只在松手于合法落区内才发，左栏外/快速拖动越界松手时浏览器直接取消只发 dragend）：按**松手时预览 DOM 序整体重排** opened 数组并落盘 `project.state`（所见即所得——直接读列表 DOM 序提交，不经 slot→目标键换算；顺序无变化 no-op 不落盘；**任何方式结束拖拽均提交**——原生拖拽期间页面收不到键盘事件，Esc 原生取消与栏外松手在 dragend 层不可区分，取消语义同样提交预览序，2026-08-29 修订，原"Esc keydown 置位跳过提交"方案在该环境下不生效弃用）；插入位按光标 Y 在容器级统一几何计算（**边缘带判定**：光标落入某行上/下 25% 区域 = 换位插其前/后，中间 50% 滞回带维持当前插入位防抖——2026-08-29 修订，原中线 50% 判定换位行程过长体感迟钝；行下标换算回"移除拖拽项后的数组"坐标系，避免行移位抖动回跳）；**容器整体为合法落区**（含 worktree 行、行间空隙、列表空白、占位行——任何 dragover 都 preventDefault，保证松手必触发 drop，预览与落点一致），**首个中线以下无命中（末行中线以下全部区域）= 末位**；**worktree 行不参与拖拽**——二级行随所属项目组整体移动（拖项目行即拖其全部 worktree），global 目录行与普通项目行平权参与。数据源 `openedEntries` 由 opened 键序直接投影（2026-08-29 修订，原按 server projects 快照序迭代 = 创建序弃用）。方案演进与踩坑详见 [design-project-drag-reorder.md](design-project-drag-reorder.md)
- **global 项目按 directory 拆分**（2026-08-24 增补）：server 把所有非 git 目录的会话归入 `id==="global"` 的项目（worktree 为 `/`），其会话散布在任意目录（家目录、/tmp、文档目录……），单一"global"行无法表达作用域。左栏将 global 拆为**每个会话目录一行**，行语义与视觉均与普通项目行一致（顶级、点击切作用域、头像 + 名称/路径两行、可独立打开/关闭、无子行——global 非 git 无 worktree、无新建工作区入口）：
  - 行数据源 = 会话快照按 `Session.directory` 聚合（发现查询 `GET /session?scope=project&directory=/` 一次取全量，连接时与选择器打开时刷新——未打开 entry 的目录事件被事件闸门丢弃，新目录只能靠快照发现）；显示名 = 目录末段，根目录 `/` 显示 "global"（同 openbuilder `projectDisplayOf`）；头像无 icon 走名称哈希色
  - 打开/关闭按目录独立持久化（entry 键 `global\0<directory>`，普通项目 = project.id）；关闭 = 卸载该目录会话/状态/Tab/记忆，其余 global 目录不受影响；作用域切换先切换后加载（同 openProject）
  - 发现快照排序 = 目录内会话最大 `updated` 降序（选择器候选/关闭回退用）；**左栏行序跟随打开顺序**（见上"行序与拖拽排序"，2026-08-29 修订，原左栏 global 行独立按活跃度降序弃用）；已打开但会话全部归档的目录保留行（updated=0 兜底，否则行消失无法导航）
  - 已知局限：目录活跃度随归档下沉（未做 openbuilder 式单调活动表）；显示名可能同名（title 提示全路径区分）
- **会话状态指示器**（项目行 + 工作区行右侧，2026-08-23 增补；2026-08-24 修订：运行点动效改为光晕呼吸）：展示该行作用域（项目行 = 主工作区/global 目录行 = 该目录，工作区行 = 该 worktree）未归档、非 subagent 会话的状态，与中栏会话列表同源（`sessionsInDirectory`，busy 判定同 `busySessions`）；≤4 个逐会话状态点（**琥珀静态点 = 待输入（授权/问题，2026-08-24 增，优先级最高，waiting > running > idle，见 design-pending-cards.md）**；**运行中 = 双层圆点光晕呼吸**：稳定中心点 + 外圈 scale 0.75→1.15 / opacity 0.2→0.55、1200ms easeInOut 往复，同移动端效果，参考 openbuilder `design-agent-status-indicator.md` §动效设计；`prefers-reduced-motion` 时静态双层；灰点 = 空闲，最近活跃靠左；**蓝点 = 未读**（服务端水位 `time.idle`/`viewed` 未清，design-unread-marker；2026-10-11 起随聚合 chip 重设计一并入 chip）；Tab 栏 chat Tab 前的状态点同款（waiting 琥珀/运行光晕）），>4 个收起为按状态聚合的计数 chip（**2026-10-11 重设计，design-indicator-aggregate-chip**：chip = 状态圆点领头（12px 盒与逐点态同款、**inline SVG circle**——分数 DPR 下 border-radius 圆点按位置相位光栅化变形为扁/竖椭圆，SVG 路径相位不敏感，呼吸/弱化免费继承）+ 中性数字，状态色只落在圆点上，数字/容器全状态同一套中性样式，原「同色字压同色淡染底」四变体族（浅色琥珀字 2.35:1 等对比不足 + 深色灰 chip 几乎读不出 + 与逐点态语义断裂）整体删除；容器 = **反色填充**（胶囊取行态对侧色：未选中行填选中灰 `.tree-row.active` 同式、选中行填行底色 container-low）——边界对比恒等于选中信号步幅（深 1.56:1 / 浅 1.26:1，两行态对称），无描边；数字 1px 光学下移（Chromium 文字基线吸附整数设备像素，分数 DPR 亚像素文字位移无效，1.25 档残余 −0.33 为引擎下限）；六态计数各为 0 时省略，渲染序对齐移动端 2026-10-11 裁定 running → error → failed → waiting → unread → idle（生命周期自左向右），chip 数字之和 = 会话总数；2026-08-24 初版为「状态色字 + 同色淡染底」，替代更旧"总数 + 前置状态点"方案）；指示器为**行内流式元素**（2026-08-29 修订，弃用靠右浮层：浮层宽于操作钮区时（聚合 chip）压到路径文本；现位于名称/路径行尾 `flex-shrink:0`，文本在其前省略不重叠），行 hover 时隐藏（visibility 保占位、文本不回流）让位给操作 overlay；未拉快照目录的行以最近快照为准（单全局流下无订阅概念）。左栏底部连接状态点（`.status-dot.running`）不参与呼吸，保持静态实心；指示点统一 12px 盒，实心点经 ::after 居中入盒：waiting 琥珀 / idle 灰统一 6px（同运行光晕中心点，即全应用通用实心点径；2026-08-25 二次修订，首次统一 8px 后仍与 running 中心 6px 两档，现全量归一到 6px；idle 弱化仅靠 0.55 透明度承载），最右点贴行 padding 右缘（原"点中心线稳定在右缘 12px、操作钮图标对齐该中心线"随按钮改 overlay 弃用，2026-08-29）；worktree 删除钮为 lucide `trash-2` 16px、项目行新建工作区钮为 `folder-plus` 16px
- **工作区行**（二级，跟随项目展示）：每个打开项目下平铺其 worktree 列表（数据源 `Project.sandboxes`，global 项目无）；**"主工作区"即项目行本身**（不单列；global 根目录 `/` 行同理）；worktree 行：图标（16px 线性，lucide `folder-git-2`）+ 名称 + 分支，名称文本与项目名文本左对齐（2026-08-24 修订，行 padding-left 16；原"行整体相对项目名缩进 16px"弃用）；点击切换作用域——**先切换后加载**（2026-08-24 增补：点击后左栏高亮/中栏标题/右栏文件树即时跟手，会话快照与作用域 Tab 恢复后台加载后补齐，见 [design-tab-memory.md](design-tab-memory.md) §6/§16）；跨项目点工作区行 = 开项目并直达该工作区（单次切换）；**创建**（`POST /experimental/worktree`，名称可空=随机 slug；当前项目创建成功后默认切换到新 worktree，2026-08-23 增补）/ **删除**（`DELETE /experimental/worktree`，二次确认；删除当前 worktree 后自动切回主工作区；2026-08-29 修订：删除改为**非阻塞**——确认后弹窗即关，该行进入禁用样式不可点击（`.ws-row.deleting`：opacity 0.45 + `pointer-events:none`），右缘 loading 指示器常显（替代 hover 才显的删除钮/指示点），删除态数据源 `store.deletingWorkspaces`（`removeWorkspace` 全程置位、finally 复位，失败行恢复可点），清理完成后行随 sandboxes 移除消失；**删的是当前作用域时确认即跳回项目根**——同步段复位 `currentWorkspaceId` + 文件树重置 + 根 Tab 恢复（先切换后加载，同 `setCurrentWorkspace(null)` 同步段），服务端清理后台继续）；2026-08-25 修订：创建/删除按钮 hover **全行显示**，非当前项目的 worktree 亦可删除（`removeWorkspace(directory, projectId)` 清理该项目的会话/Tab/记忆/状态，但不扰动当前作用域——文件树/作用域 Tab 恢复仅对当前项目生效）；2026-08-29 修订：删除钮同项目行改为带背景 overlay（见项目行同日修订）
- **项目状态模型**：打开 ∪ 关闭 = 项目全集（`GET /project`）∪ global 会话目录（发现快照）。**打开/关闭是纯客户端状态**，本地持久化（按 profile 维度），server 无此概念：
  - **打开**：左栏展示 + **实时更新**——事件流（会话增删改、消息、状态）应用于该项目，排序/活跃时间随之刷新
  - **关闭**：不展示 + **不更新**——其事件一律忽略（非仅 UI 隐藏），本地不维护其状态；重新打开时走 REST 快照（项目会话列表全量重拉）恢复
  - 事件分发即以打开集合为闸门：`session.*`/`message.*` 事件按 directory 放行（单全局流收全量，打开集合外的目录直接丢弃，见 [design-sse-global-event.md](v1/design-sse-global-event.md) §4.2）
  - 打开：从"打开项目"选择器（列全集减已打开：普通项目 + global 目录，按最近活跃排序）中选取；v0.1 打开动作即设为当前项目/作用域；**2026-10-14 修订：选择器与下行关闭回退的「最近活跃」数据源实装为 v2 `Project.time.active`**（会话事件活动打点、server 侧 60s 节流；从未活动（0/缺省）回退 `time.updated`），选择器行内相对时间同源显示——此前实装误用 `time.updated`（元数据写入时刻：改名/图标/sandboxes 变更才刷新），长期在用的项目沉在中部、排序与实际使用脱节（server `Project.list` 本身即按 `time_active` 降序返回）
  - 关闭：左栏移除；其会话/文件树状态随之卸载，该项目（global = 该目录）chat Tab 关闭（不归档）；若是当前作用域则切到最近活跃的打开项目/global 目录（无则空态）；server 侧数据不动
  - 首次连接（2026-09-06 修订，原"默认打开 current + 最近活跃 1 个"废弃）：**不自动打开任何项目**。连接成功后落中栏空态引导（「打开项目」按钮）；新增服务器流（设置页/欢迎屏建档即连）带 `openPickerAfter` 一次性标记——连接成功且无已打开项目时直接弹出项目选择器（见 [design-guided-add-server.md](design-guided-add-server.md) §2.2 修订）；既有 profile 重连/切换不弹，落空态引导
- 无项目/未连接时：此栏主体显示引导态（去设置配置服务器）；底部服务器状态行仍在（见 §6）

## 4. 中栏：工作区

多类型 Tab 容器，扩展型设计：Tab 类型注册制，每类 Tab 声明 `kind`、图标、标题解析、内容组件与生命周期（挂载/卸载/激活）。v0.1 落地前两类，其余类型在架构文档"未来扩展"中已预研：

| Tab 类型 | 内容 | 版本 |
|---|---|---|
| `chat` 会话 Tab | 聊天视图（消息流 + 底部输入区）；标题 = 会话标题（无标题时取首条消息摘要），流式进行中显示动态指示 | v0.1 || `file` 文件 Tab | 文件树点击文件 → 新开（或复用同文件）纯文本视图；标题 = 文件名；无 dirty 态（只读） | v0.1 |
| `diff` | 作用域改动详情（上一轮/未提交/分支三来源，单 Tab + 页内 segment 切换），见 [design-diff-view.md](design-diff-view.md) | v0.2（已落地） |
| `terminal` | xterm.js + pty 会话（server pty API），恒深色、关 Tab = 杀 pty（[design-terminal-tab.md](v2/design-terminal-tab.md)，v0.3 已落地） | v0.3 |
| `browser` | WebContentsView 内嵌浏览器 Tab（工具条/本地文件/HTML 预览迁移，[design-browser-tab.md](design-browser-tab.md)，v0.3 已落地） | v0.3 |
| `editor` | CodeMirror 6 编辑器 | v0.3+ |

- Tab 规则：可关闭；同 kind 内按打开顺序，不同 kind 混排（注册制下统一顺序 + kind 图标区分）；切换用 Ctrl+PgUp/PgDn（快捷键体系 v0.2 再统一）
- Tab 标识稳定：chat = sessionID、file = 文件路径、diff = 作用域目录、terminal = ptyID、browser = URL；重复打开同标识复用已开 Tab 并激活
- **chat Tab 与 session 生命周期绑定（对称语义）**：
  - 新建 chat Tab = 新建 session（`POST /session`），Tab 即 session 的工作区化身
  - **关闭 chat Tab = 归档 session**（`PATCH time.archived`）——Tab 关闭不提供"仅关闭不归档"的路径，交互语义唯一
  - **打开 chat Tab = 取消归档**（`PATCH time.archived=0`）——含从会话列表/归档区点击打开（2026-08-23 修订，原"可选取消归档"）
  - 流式进行中关闭 Tab：先 abort（`POST /session/{id}/abort`）再归档，需二次确认
- 生命周期约束：关闭 Tab 即卸载其订阅/状态；非 chat Tab 重开无状态恢复成本，chat Tab 重开走 REST 消息快照 + 增量
- **Tab 跨项目混排（2026-08-23 修订，原"切项目 = Tab 全关 + 归档"）**：
  - **切换项目/工作区不关闭、不归档任何 Tab**——已有 chat Tab 保留（后台作用域的事件仍正常累积）
  - **Tab 条按作用域过滤显示**：只显示当前作用域的 Tab——全 kind 按 `directory` 匹配（chat = 会话目录、diff = 作用域目录、file = 打开时作用域目录；2026-08-25 修订，原"全部 file Tab"全局显示，见 design-tab-memory §18）；其他作用域的 Tab 隐藏（不关闭），切回时恢复显示——Tab 全集跨项目保留，呈现作用域隔离
  - 打开/切换项目（含工作区）时按 **worktree 级 Tab 记忆**恢复（2026-08-24 修订，原"自动打开最近活跃前 8"）：首次打开的作用域全量开未归档会话（created 升序），有记忆的作用域按记忆恢复 Tab 与顺序，并补开记忆外可见会话（他端新建等，2026-08-24 增补见 [design-tab-memory.md](design-tab-memory.md) §17）；关闭项目清除该项目记忆；作用域无 Tab 则显示会话列表视图。详见 [design-tab-memory.md](design-tab-memory.md)
  - 关闭 Tab 后的激活回退：只在当前作用域可见 Tab 内选择（不会激活到隐藏 Tab）
  - **关闭项目**：关闭该项目所属的 chat Tab（不归档）及目录归属的 file/diff Tab（2026-08-25 修订，原仅 chat；file/diff 作用域化后不随项目关闭即成永久不可见孤儿）
  - ~~file Tab 不受作用域切换影响~~（2026-08-25 修订：file Tab 作用域化，随作用域切换隐藏/恢复、激活随之清算，见 [design-tab-memory.md](design-tab-memory.md) §18）
- 输入区仅在会话 Tab 存在；多行输入、**Enter 发送**（Ctrl/Shift/Alt/Meta+Enter 换行；2026-08-23 修订，原约定 Ctrl+Enter 发送）
- **输入草稿暂存**（2026-08-26 增）：切 Tab/工作区保存未发送内容、切回恢复；按会话（会话 Tab）/按作用域目录（引导页）存取，纯内存不跨重启；发送成功即清、关 Tab 即清。见 [design-compose-draft.md](design-compose-draft.md)
- **待处理卡片区**（消息流与输入区之间，2026-08-24 增）：agent 请求人工介入（授权/问题）时显示应答卡片，一次一张（授权优先）、队列计数；宽度对齐消息区 [600, 800]px；设计细节见 [design-pending-cards.md](v2/design-pending-cards.md)。Tab 状态点增加 waiting 态（琥珀，优先于运行光晕点）
- 默认视图（无激活 Tab）＝ **新 Tab 引导页**（2026-08-23 修订，原"作用域会话列表"）：
  - 居中大输入框：输入消息发送即 **新建会话 + 发送首条消息**——首条消息发送成功才开 Tab 并激活（引导页退出）；失败保留草稿、重试复用同一会话（不产生空 Tab；复用限引导页存活期内——切 Tab/作用域重挂载后重试按新会话发送，孤儿会话由 Tab 记忆恢复补开吸收，2026-08-26 修订，见 [design-compose-draft.md](design-compose-draft.md) §2.4），错误经左栏状态行可见；Enter 语义与聊天输入区一致（裸 Enter 发送、修饰键+Enter 换行、IME 组合中不触发）
  - **Tab 入口行**（2026-08-25 增补；2026-08-29 修订：操作区整体移至输入框下方，页面纵向顺序 = 输入框 > 操作区 > 存档会话；按钮改为等宽 5:4 图标磁贴（96px 宽）、名称在磁贴内 icon 下方，「改动」英文名 Changes→Diff）：单个「改动」入口（开作用域唯一 diff Tab，三种改动来源在页内 segment 切换，见 [design-diff-view.md](design-diff-view.md)）；终端/网页 Tab 入口以禁用态预留（`terminal` v0.2、`browser` v0.3+），三者同行平级；**磁贴快捷键（2026-09-06 增）**：Ctrl+1/2/3 分别开 diff/终端/网页 Tab（与磁贴点击同路径同禁用态，仅引导页存活期生效），Ctrl 按住期间磁贴右上角显示数字角标（禁用磁贴不显示），见 [design-keyboard-shortcuts.md](design-keyboard-shortcuts.md) §1.1
  - **三区布局**（2026-08-29 三次修订）：会话区（worktree 标题+输入框+模型选择）+ 操作区为居中层——顶部留 32vh 定值空白（30%~40% 带内）使其大致居中；存档区在流内紧随其后（「点击恢复」提示已并入 guideHint 文案，标题区不再重复）；三区等间距 40px（大于区内间距，保证相邻区分隔感）。「加载更多」只向下增加滚动高度，定值 margin 不随内容收缩，不挤占上方
  - 输入框下方 **已归档会话列表**（当前作用域；2026-08-29 修订：按存档时间由近到远排序；初始仅加载 5 条，点击底部「加载更多」每次追加 5 条，全部加载后按钮隐藏）：点击 = 取消归档并开 Tab（与"打开 Tab = 取消归档"对称语义一致）
  - 触发时机：新建项目/工作区后（作用域无 Tab）、Tab 栏 **"+"**（2026-08-23 修订，原直接新建会话）、作用域无任何 Tab
  - **无项目空状态（2026-09-05 增；同日修订对齐欢迎屏语义）**：未打开任何项目（`openedProjects` 为空）时——左栏仅剩标题行与底部状态/设置行（树区无行）、右栏保留「文件」标题行、树区无内容（2026-09-06 修订，原"不显示文件树与任何文案"弃用——与左栏空态保留标题行对称，无作用域根目录故不挂右键菜单），中栏不渲染 Tab 条与引导页，改为居中空状态：图标 + 一句提示 + 「打开项目」按钮（打开项目选择器）；无激活 client（有 profile 但连接未建立）时按钮替换为「打开设置」（连接页签，同 sidebar 空态惯例）——无 profile（无服务器）时 Shell 不渲染（design-welcome-screen §1 修订），不出现该空状态。判定以 `openedProjects.length === 0` 为准（含 global 目录 entry 全关的情形），不用 `!currentProject`（后者含"opened 指向不存在项目"的自愈中间态）
- 已知取舍：会话"重命名/删除"UI 暂无入口（随 v0.2 chat 视图头部补齐）；未归档会话仅经作用域切换的自动开 Tab（上限 8）可达，超出部分暂无列表入口

## 5. 右栏：文件树

- project-scoped：树根 = 当前项目；切换项目时整树重置重拉（与工作区联动，见 §4）
- 数据：`GET /file?path=…` 懒加载逐层展开；**展开态按作用域目录记忆**（2026-11-19 修订：原「按项目记忆」在 v1「global 按 directory 拆分」语境下含混、且从未实现；v2 中 worktree 即完整目录作用域，树按作用域重根，故记忆键 = 作用域 directory，切回恢复、子节点重拉，见 [design-file-tree-expand-memory.md](design-file-tree-expand-memory.md)）
- 交互：点击文件 → 工作区开文件 Tab；目录单击展开/折叠
- 排序：目录优先、字母序；dotfiles 直接展示（2026-08-27 修订，原"默认隐藏可切"）；gitignore 项同展示但弱化区分（同日二次修订，原"ignored 过滤"——outline 色 + 斜体，参考 openbuilder `file_list_screen.dart` 同款语义；ignored 由 server 按根 `.gitignore`/`.ignore` 规则标记，规则不存在则恒 false，故无需客户端另行检测 git init）
- **文件监听实时更新**（2026-08-25 增）：消费 `file.watcher.updated` SSE 事件，已加载目录随 add/unlink 实时重列；已打开文件 Tab 内容随磁盘变化实时重拉（含中栏文件视图），见 [design-file-watcher.md](design-file-watcher.md)。**v2 现状（2026-11-25）**：事件源是 `filesystem.changed`；已打开文件 Tab 的内容自动刷新已恢复（逐文件向 server 注册监听，design-file-watcher §7）；文件树的新增/删除刷新仍不可得（server 无目录监听）
- v0.1 不做：拖放、搜索、右键操作（新建/重命名/删除）
- 顶部：路径面包屑（截断中间段）

## 6. 服务器状态行（左栏底部）

2026-08-24 修订：原三栏下方全宽状态栏取消，服务器状态收入左栏底部，与设置齿轮同行（状态在左、设置在右）。

- **置底常驻**：不随项目区状态变化——无 profile（引导态）/无项目/有项目均固定在左栏最底，项目树区滚动不影响此行
- 状态点 + 文案（`streaming` / `degraded（重连中）` / `offline` / `对账中`，对账中 = running 点闪烁）；点击打开设置弹窗，悬浮提示含 profile 名 / URL / connectionError（有错误时内联 lucide `TriangleAlert` 12px `status.error`，2026-09-08 订正——原文 `⚠` 字形，实现自 2026-08-29 图标 lucide 化起即为该组件，见 DESIGN.md 服务器状态行）
- **connectionError 只反映连接期失败（2026-12-22 修订）**：三角/悬浮提示仅覆盖探活与 managed 启动失败；操作失败（发送、归档/关 Tab、重命名、fork、移动、回滚、切 agent/模型、开终端等）一律 `console.warn` 日志，**不再写 `connectionError`**。原「全局操作错误汇聚」语义废弃——依据：`connectionError` 只在重连时清零，任何一次瞬时失败（如 REST 15s 超时）即三角常亮到下次重连，用户将其读作「服务器异常」而实际连接正常（2026-12-22 活体反馈）；连接健康本已由状态点表达（degraded/offline），操作错误混入同一指示只会制造误报。操作错误的用户可见性由各操作自身承担（发送失败草稿保留、移动失败 Tab 不动等），不再额外通知
  - **评审记录（2026-12-22）**：写点收敛核对通过（`doConnect` 内三处：清零/managed/探活）；被去 emit 的 catch 均无状态变更（乐观写全部位于 await 成功之后），sendPrompt 失败 emit 保留（乐观撤回需传播）；connectionError 三个消费方（欢迎屏/连接弹窗/设置挂起流）全在连接流，不受影响。静默化信号清单确认：fork 无新 Tab、切换失败值不变、开终端无 Tab、移动失败 Tab 留源、关 Tab 失败 Tab 不关、发送失败草稿回填——与裁定一致。已知保留项：revert 409 友好文案仅存返回值（当前调用方丢弃，死交付可接受）；revertStage `data:null` 无显式空值检查为既有缺口（该形态下 `.messageID` 解引用抛错落 catch → `{ok:false}`，「不得静默 ok」行为仍成立）
- **服务器版本不再展示**（原状态栏右侧版本信息取消；设置弹窗"测试连接"仍可见版本）
- 对账进行中显式可见（spec §对账策略 5 的可观察性要求，不变）
- 原"右侧当前 agent/model + 应用版本"规划随状态栏一并取消，v0.2 需要时另行设计入口

## 7. 设置弹窗

- 触发：左栏底部齿轮 / 服务器状态行 / 首次启动无配置时自动
- 内容（v0.1）：连接 profile 列表（新建/编辑/删除/激活）；managed 模式开关（发现本机 opencode → spawn）
- 弹窗期间主界面继续跑事件流；切换激活 profile = 全量重对账（回到 snapshot 态）

## 8. 主题与视觉基线

- 视觉规范见根目录 `DESIGN.md`（配色/i18n 沿用移动端 openbuilder，排版密度按桌面习惯重新设计）；深浅色跟随系统 + 手动切换，默认和海洋各有明暗两套色板（`tokens.css` 单点定义）
- 本文只锁结构与尺寸约束，视觉细节以 DESIGN.md 为准
- 海洋沿用默认主题的自动收栏阈值和 800px 内容上限。窄窗下，聊天、输入、待处理卡和 Markdown 预览可随中栏收窄。长文段落另限 40em，代码块、表格和 Diff 保留可用宽度。
- 切换界面主题时，贴底会话继续跟随。阅读历史或 Markdown 时按可见段落补偿重排。同一界面主题内切 Tab 仍按原像素偏移恢复。
