# 会话移动目标集放宽到跨项目 — 设计文档

> 2026-12-22 增补。修订 design-session-tab-context-menu §2.5 与
> design-session-tab-drag-move §2.3 的目标集决策：会话移动目标从「同项目
> 主工作区 + worktree」放宽到「任意已打开项目的主工作区 + worktree」。
> 完成语义（204 准入 / `session.moved` 收敛 / relocateSession 单一写路径 /
> 竞态防护）零增量，沿用 design-session-tab-context-menu §2.5。
>
> 参考先例（按 AGENTS.md 约定检索 `../openbuilder/docs/design-*.md`）：移动端
> 无会话移动功能（grep session/move、session.moved 零命中），无先例可借鉴。

## 1. 问题

- 首版目标集限同项目是保守口径（design-session-tab-context-menu §2.5，
  沿官方 GUI `SessionWorkspaceMenu`），不是服务端约束。会话建错项目、想把
  会话归入另一项目时，只能删除重建。
- 能力不对称：Tab 全集跨项目保留（切项目/工作区不关不归档，design-layout
  2026-08-23 修订——「混排」指 Tab 收集层；呈现作用域隔离，Tab 条只显示当前
  作用域）；激活会话跟随目标作用域也已实现跨项目落位（relocateSession 置
  `currentProjectId`），唯独移动入口限同项目——会话无法归入另一项目。
- **事实修正**：design-session-tab-drag-move §3「不做的事」记载
  「server move 也限同 project」有误——服务端从未限制（§2 源码核查）。
  原决策是沿官方 GUI 口径的主动保守，误记成了服务端约束。

## 2. 服务端事实（2026-12-22 核查，契约 pin 2.4.1）

- 契约：`POST /api/session/{sessionID}/move`，body 仅 `{directory}`（必填）+
  `delivery`（可选，省略由 server 默认 `steer`）。
- 实现核查（`../opencode/packages/core/src/session/move.ts`）：校验仅四条——
  目标目录存在（`DestinationNotFoundError`）、是目录（`DestinationNotDirectoryError`）、
  目标 location 可初始化（`DestinationUnavailableError`）、会话存在
  （`SessionNotFoundError`）。**无「同项目」「必须是 worktree 库存行」检查**。
- 目标路径相对会话当前目录解析（`~/` 展开）；`projects.resolve(directory)`
  对任意目录生效——非 git 目录也落伪项目行（v2 已知机制）。
- 移动后 `projectID + location.directory + subpath` 由 `session.moved` 下发，
  跨项目时 projectID 直接换新；运行中会话走 inbox admission，在执行边界投递。
- 结论：服务端允许跨项目移动，客户端限制是本端首版取舍。

## 3. 设计

### 3.1 目标集决策（改写原「不做跨项目选择」）

**目标 = 全部已打开项目的「主工作区（canonical worktree）+ worktree 库存」，
排除会话当前目录。** 三条依据：

1. **左栏所见即目标**：拖放合法性锚点是左栏行，左栏只渲染已打开项目
   （关闭项目 = 不展示）。目标集超出左栏可见范围即破坏 §2.1 所见即所得
   语义（目标显示期间放手即移动）。
2. **两入口同目标集约定不破**：右键菜单与拖放共用目标集（既有约定），
   菜单不单独扩到未打开项目——分叉造成心智负担。
3. **移动到未打开项目体验突兀且低频**：按关闭项目卸载语义 Tab 立即不可见，
   重开才见。真实需求先打开项目再移即可（Keep Lean）。

### 3.2 目标集边界（原「不做任意路径输入」的收窄口径）

目标集数据源 = 已打开项目 canonical（主工作区）+ `workspacesOfProject`
（WorktreeTable 库存优先）。**目标集外的路径一律不接受**——未打开项目
（含未打开伪项目行）与任意其他目录不进目标集，延续原「不做任意路径输入」
决策，本次只放宽「跨项目选择」这一条。

已打开项目行**不区分 git 与伪项目**：v2 中非 git 目录以普通项目行进左栏
（design-layout），会话在其作用域内创建/使用是正常状态；移动过去 server
resolve 到既有项目行，无新建档副作用。「服务端伪项目建档 + 左栏冒新项目行」
仅在移动到**目标集外路径**时触发（resolve 对陌生目录新建伪项目行），故排除
对象收窄为目标集外路径，不含已打开伪项目。

### 3.3 右键菜单：两级子菜单 + 按项目分组

> **2026-12-22 真机修订（两级菜单）**：首版「顶层 label + 平铺分组」在多项目下
> 观感层级混乱（sublabel 与目标项交替、无边界信号），菜单随项目数线性变长。
> 改两级：「移动到」升为一级父项（右向箭头，hover/点击展开），分组目标列表
> 移入二级子菜单并加超长滚动。原 §4「菜单超长滚动 / 项目子菜单嵌套」两条
> 不做项随修订删除。

- 结构：一级父项「移动到」（`aria-expanded`/`aria-haspopup` + caret 图标）；
  二级子菜单 = 分组目标列表——每项目一个组标题（项目名，`.context-menu-sublabel`
  弱化样式，与一级菜单项同缩进），组内首项 = 主工作区（文案沿用
  `mainWorkspace`），后列 worktree 名（目标项缩进一级——真机修订：原组标题
  反向缩进比目标更深，父子层级颠倒）；二级 `max-height: min(60vh, 340px)` +
  `overflow-y: auto` + `overscroll-behavior: contain`。
- 展开：hover 父项即展开（桌面惯例），点击同路径；悬停其他一级项收起；Esc/
  外部点击/失焦关闭整菜单。子菜单 DOM 嵌套在菜单容器内——既有关闭监听的
  `outside(target)` 判定天然覆盖，二级滚动不误触「滚动关闭」。
- 定位：首帧隐藏测量钳制（同主菜单模式）——默认右侧对齐父项，右缘溢出向左翻，
  垂直钳制视口内；重开重置定位防旧坐标闪现。
- 键盘：↑/↓ 经既有 `querySelectorAll("button:not(:disabled)")` 全容器遍历
  （二级展开时目标项入列）；Esc 关闭整菜单。
- 排序：当前项目组最前，其余按 `openedEntries`（`ps.opened` 打开序 = 左栏
  行序；`openedProjects` 是 server 快照序，非用户所见序）。
- 撞名消歧：不同项目同名 worktree 由组标题区分（项文案仍取目录 basename）。
- 过滤：会话当前目录项排除（既有；锚点 = 菜单打开时刻的 `tab.directory` 快照，
  菜单存活期内他端移动的错位由提交侧等值守卫兜底——既有取舍，跨项目放大暴露
  面，接受）；组内目标全被排除时整组跳过；目标集为空不渲染分组（既有）。
- 渲染前提：源项目已打开（`findSession` 有记录且其 projectID ∈ openedProjects）
  ——与 `moveSession` 守卫同口径。僵尸 Tab（源项目已关闭/快照间隙）隐藏移动段，
  避免「目标可点但守卫静默 no-op」；重命名/Fork 不受影响（各有目录解析兜底）。
- 禁用口径不变：运行中会话与移动 POST 在途禁用目标项（跨项目同口径）。

### 3.4 拖放：删除「同项目」合法性条件

- 行级判定（drag-move §2.3 四条）改为三条：chat 拖拽中、移动 POST 不在途、
  行目录 ≠ 会话实时当前目录——「行属会话同项目」删除。「他项目行」从非法
  区变合法区；行属已打开项目由渲染保证（未打开项目不渲染行，无需显式判定）。
- 粘滞语义不变：悬停合法行设目标（粘滞），悬停回 Tab 条/当前目录行清目标，
  放手在任意位置按最后目标提交。
- §2.6 手势标记同步：`moveGestureOf` 删同项目条件——他项目合法行现标
  目标目录，会话当前目录行（含他项目行）标 `"self"`（放回原处）；dragend
  落点兜底重放判定随之覆盖跨项目。
- `dragScopeOf`（实时归属坐标）不变。

### 3.5 守卫（store `moveSession`）

- `validTarget` 放宽：目标 ∈ ⋃ openedProjects（canonical ∪ worktree 库存）。
  实现为对每个已打开项目复用既有判定（canonical 等值或 `workspacesOfProject`
  命中），不引入新数据源。
- 源项目须已打开（既有：僵尸 Tab 无本地记录早退）；当前目录等值守卫、
  在途防重、运行中拒绝全部不变。

### 3.6 落位与作用域（零增量，语义点明）

`relocateSession` 无需改动，既有路径已覆盖跨项目：

> **2026-12-22 真机修订（移动总是跟随）**：原「后台 Tab 移动不切作用域、不抢
> 激活」在真机上表现为移动后台会话后 Tab 静默消失（作用域隔离隐藏），无处定位。
> 改为**移动总是跟随**：`moveSession` 在 POST 前激活被移动 Tab（守卫拒绝不激活，
> POST 失败保留激活），`session.moved` 到达时 followsActive 成立 → 切换作用域
> 到目标工作区 + 被移动 Tab 定位激活。
> **review 2026-12-22 细化**：① 前置激活只置 `activeTabKey`，不走
> `setActiveTab` 的记忆同步——被移动 Tab 此刻仍在源目录，同步会把它的激活
> 写进源作用域记忆、污染回填；② 激活前记录源作用域原激活（`moveSourceActive`），
> relocate 回填时优先恢复用户原看的 Tab；激活的是被移动 Tab 本身或他端移动
> （无记录）才回退相邻 Tab（原语义）；③ `deriveMemory` 增可选
> `scopeActiveKey`（运行时 scopeActiveKeys 优先于持久化 prevActive）——
> 记忆与运行时作用域激活一致，冷启动恢复不再回引导页。

- projectID 迁移：`previousProjectID !== next.projectID` 时旧项目 Map 删除、
  新项目 Map 登记（app-store 已实现）；
- **呈现语义按 design-layout 作用域隔离**：Tab key 不变、状态保留；激活
  Tab 移动 = 当前作用域跟随目标——跨项目时 `followsActive` 置
  `currentProjectId`/`currentWorkspaceId` 即项目切换，含空壳探测第三条
  scope 进入路径（design-worktree-shell-rescue §2.1）；**后台 Tab 移动同样
  跟随**（真机修订：POST 前激活，事件到达时切换）；
- 移出已打开项目（目标未打开）的卸载 + 快照恢复路径不变——本次目标集限
  已打开项目，该路径仅在移动在途期间目标项目被关闭的竞态下触发；
- **移动落位 = 目标作用域末尾（真机修订 #3）**：tabs 是跨作用域混序的全局
  数组，作用域视图 = filter 投影——保留原槽位会落在目标视图任意位置（实测：
  最后一个 chat Tab 后、其他 Tab 前）。relocateSession 从原槽位移除后重插到
  目标作用域最后一个 Tab（不限 kind）之后；仅目录变化（真移动）时执行——
  moveSession 入口等值守卫不覆盖 SSE/快照路径（僵尸 Tab 同目录 relocate /
  仅 projectID 变化），无移动不跳位；对其他作用域相对序无感。tab 记忆
  随显示序同步（deriveMemory 按数组序推导）；
- provisional 目录、location 版本拒回卷、迟到重命名只合并标题、旧连接回执
  不清新连接守卫——四层竞态防护原样生效。

已知边界：某 worktree 目录内嵌 `.git` 自成项目行时（design-project-identity
的吞并目录），该目录可能同时出现在两个项目的目标集。移动归属以
`session.moved` 的 projectID 为准（server resolve 结果），客户端不做预判；
目标快照路径的吞并防御（applySessionsSnapshot §3.3）由 relocateSession
事件路径优先覆盖。

### 3.7 进行中会话确认

跨项目目标同走 `moveSessionConfirmed`（先 interrupt 后移动），无增量。

## 4. 不做的事

| 项 | 原因 |
|---|---|
| 未打开项目作目标 | 左栏不可见破坏所见即所得；Tab 立即不可见体验突兀；先打开再移即可 |
| 目标集外路径作目标（未打开项目、任意目录） | server resolve 对陌生目录新建伪项目行 + 左栏冒新项目行；延续原「不做任意路径输入」 |
| 移动时新建 worktree | 延续原口径；目标集仍是库存行 |
| 拖放移出左栏范围（浮动目标 UI） | 同 §3.1 依据 1，超出左栏语义 |

## 5. 涉及文件

| 文件 | 变更 |
|---|---|
| `src/renderer/src/store/app-store.ts` | `moveSession` validTarget 放宽（遍历 openedProjects）+ POST 前激活与 `moveSourceActive` 回填锚点（真机修订 #2）；`relocateSession` 落位重插 + 源作用域回填消费（真机修订 #2/#3） |
| `src/shared/scope-tab-memory.ts` | `deriveMemory` 增可选 `scopeActiveKey`（运行时作用域激活优先于持久化 prev，真机修订 #2） |
| `src/renderer/src/components/workspace.tsx` | `menuMoveGroups` 按项目分组 + 渲染前提（源项目已打开）；`TabContextMenu` 两级子菜单（父项 + 二级滚动列表） |
| `src/renderer/src/components/sidebar.tsx` | 行 dragover 与 `moveGestureOf` 删同项目条件 |
| `src/renderer/src/styles/app.css` | `.context-menu-sublabel` 组标题（弱化，与菜单项同缩进）、`.context-menu-parent`/`.context-menu-caret`/`.context-menu-submenu`（滚动容器，组内目标缩进一级） |
| 测试 | store：跨项目目标接受、目标集外与未打开项目行拒绝、源项目未打开早退、混序落位末位、源作用域回填与记忆一致；UI：两级菜单（展开/滚动容器/hover 收起/再点击不卡隐藏态/键盘遍历/僵尸 Tab 隐藏段）、跨项目行 dragover 高亮与手势标记 |

## 6. 验收

- 右键「移动到」两级菜单：hover/点击展开二级、二级分组列表超长滚动
  （`.context-menu-submenu`）、悬停其他一级项收起、右缘溢出左翻；按项目分组
  列全部已打开项目的目标——当前项目组最前、组标题消歧、当前目录项与空组
  不出现；运行中/在途禁用不变
- 拖 chat Tab 悬停他项目行（项目行/worktree 行）高亮，放手移动成功；
  悬停会话当前目录行（含他项目行）= 放回原处；粘滞与 §2.6 兜底行为同既有
- 守卫：未打开项目目录、任意非库存路径提交被拒（no-op）；源僵尸 Tab 早退
- 移动到其他项目后：`session.moved` 落位 projectID 换新，Tab key/消息/草稿
  保留；**移动总是跟随（真机修订）**——作用域切换到目标工作区（跨项目 =
  项目切换，含空壳探测），被移动 Tab 定位激活；**落位 = 目标工作区 Tab 条
  末位（真机修订 #3）**，混序全局数组亦然，tab 记忆顺序随显示序
- 进行中会话跨项目拖放走先停后移确认，行为同同项目
- `npm run test` / `typecheck` / `build` 全绿
