# design-board：留言板（collab-board）前端接入

> 状态：**设计稿·已评审**（2027-01-01 设计评审 1 轮共 12 项意见全部修复；2027-01-02
> 按用户裁定两轮修订——普通作用域 Tab、视图状态保存、插件缺失态引导，见 §6.2/§6.3；
> 实施版本归属建议 v0.6 首批）
> 参考来源：**openbuilder design-board.md**（移动端已实现版，含 §9 判别勘误——worktree
> curious-tiger @ `8e193fc`；主仓文档 §1.2 仍是勘误前旧判别，勿照抄）。移动端已踩过的坑
> （判别信号双路径、热加载安装窗口、`lastPostAt: null`、轮询裁定）直接继承，不重新发明。
> 契约来源：看板主题 `top_mycvhp93-gpup`（opencode-collab 插件作者发布）+
> `~/projects/my-tools/opencode-collab/docs/board-rpc.md`（v2.5.1 实测可用）。

## 1. 问题

### 1.1 需求

opencode-collab 是**服务端插件**（全局 `~/.config/opencode/opencode.jsonc` 的 plugins
注册，watcher 热重载），不能假设目标服务器已安装。前端按两态展示：

- **已安装**：工作区新增「留言板」Tab（`board` kind）：主题列表 + 主题详情（时间序帖子流）。
- **未安装**：不占 Tab、不弹窗、不报错；仅设置弹窗连接页签底部留一个被动引导区块
  （介绍 + GitHub 链接 + 「重新检测」）。

核心诉求与移动端一致：**未安装时打扰最小化**。桌面端定位「在工位上盯着」，看板是
多会话协调面的**观察类界面**（看会话间的 task/question/result 帖），贴合
PRINCIPLES.md「观察」类功能取向与 Everything is a tab 理念。

与移动端的结构性差异（设计的出发点）：

| | 移动端 openbuilder | 桌面端（本文） |
|---|---|---|
| 载体 | 底部 NavigationBar 恒 4 branch + 可见性映射层 | 中栏 Tab 条，Tab 注册制新 kind |
| Tab 语义 | destination 常驻、不可关闭 | 打开的 Tab，可关闭，**普通作用域 Tab 语义** |
| 作用域 | 无（全局路由） | 挂打开时作用域（file Tab 同款）——正常过滤/记忆/关闭栈/持久恢复 |
| 刷新 | 不轮询：进页一次 + 下拉 | **激活期间 5s 轮询**（见 D5 分歧说明） |
| markdown | gpt_markdown 渲染链 | streamdown（共享 `Markdown` 组件，零改动复用） |
| 设置入口 | 设置页 ListTile → 介绍页 | 设置弹窗连接页签内联引导区块（不另做介绍页） |
| 生命周期触发 | app resumed 强探 | 无对应物（见 §2.3 触发点表） |

### 1.2 契约判别表（承重墙，继承移动端 §9 勘误后的最终形态）

board RPC 通用约定：请求体包一层 `{"input":{...}}`；成功 200 `{"output":{...}}`；业务
错误 HTTP 400 `{"_tag":"RpcError","type":...}`；鉴权与其余 API 相同（Basic
`opencode:<password>`，走现有 profile 凭证）。

| 场景 | 实测返回 | 判别 |
|---|---|---|
| 插件已装，`board/list` 成功 | 200 `{"output":{"topics":[...]}}` | 可用 |
| 插件已装，业务错误（主题不存在） | 400 `type:"not_found"` | 可用（业务层处理） |
| **插件未注册**（配置摘除 + 服务热加载，移动端 2027-01-01 当日真机实测） | 400 `type:"rpc.unavailable"`，message `"RPC is unavailable: board"`（命名空间级拒绝，任意方法同名返回） | **不可用** |
| 插件已注册，方法名不存在（保守兜底：插件降级/裁剪） | 400 `type:"rpc.method_not_found"`，message `"Unknown RPC method: ..."` | **不可用** |
| 未认证 | 401 | 走现有认证链，无特殊分支 |
| 网络失败（超时/DNS/拒连） | 无 body 判别信号 | `unknown`，与「未安装」严格区分 |

判别信号：**`type ∈ {"rpc.unavailable", "rpc.method_not_found"} ⇒ 插件缺失`**。前者是
真·未注册信号，后者是「已注册但方法不存在」的保守兜底——两者是**两条代码路径**（未注册
在命名空间解析层被拒绝，根本到不了方法分派），移动端初版「未装 ⇒ method_not_found」的
单一信号假设已被真机验收推翻（其 §9 勘误），桌面端直接以双信号形态落地。

端点（v1 只用前两个）：

- `POST /api/rpc/board/list` — 入参 `{archived: "true"|"false"|"all"}`（默认 false），
  输出 topics[] 按最近活动降序：`{id, title, status: open|closed, description,
  posts(帖数), lastPostAt, lastPostBy, createdBy, createdAt}`（毫秒 epoch；
  **0 帖主题 `lastPostAt` 为 null**——移动端 R-3 实证，模型层回退 `createdAt`）
- `POST /api/rpc/board/read` — 入参 `{topicID, last?, since?}`（last 默认 50 上限
  200），输出 `{topic:{...}, posts:[{id, author, authorTitle, authorDirectory?,
  text, kind, createdAt}]}`；`author` 会话发帖 = `"ses_xxx"`、GUI 发帖 = `"human"`；
  `kind`: note/question/result/decision/task
- `POST /api/rpc/board/post` — 人在 GUI 发帖（**v1 不做**，D1）

## 2. 设计

### 2.1 核心思路

1. **可用性是显式状态，不是隐式报错**：三态 `unknown / available / unavailable`，
   AppStore 持有（按生效 baseUrl 内存缓存，不持久化），Tab 条磁贴与设置引导区块
   各取所需。
2. **board = 普通作用域 Tab（file Tab 同款），不是全局单例**（2027-01-02 用户裁定，
   推翻初版单例方案）：key `board:<directory>`、`directory`/`projectId` = 打开时
   作用域——作用域过滤、worktree Tab 记忆、关闭栈、tab-session 持久恢复**全部走
   既有普通路径，零特判**。数据全局 ≠ Tab 全局：如同多个浏览器 Tab 访问同一网址，
   跨作用域可各开一个实例，各实例视图状态独立；同作用域按 key 去重（Tab 条不出
   两个看板）。初版单例的三项成本由此消除：行为异类性（单例的豁免/特判是全新学习
   面）、新 worktree 引导页被阻（单例计入所有作用域 Tab 条 → 引导页永不出现 →
   最高频的新建会话路径被低频入口阻断）、关闭回退/关闭栈/恢复的全套特判。
3. **插件 RPC 不进 spec 对齐的 client**：`rest-client.ts` 对齐官方 v2 契约（pin 审计
   基线），board RPC 是插件私约，独立 `src/shared/board-rpc.ts` 直连 fetch。认证参数
   与 RestClientOptions 同构；认证头**复用** rest-client 的 `basicAuthHeader`（现为
   模块私有，实施时先加 `export`；非 Latin1 密码安全编码——`btoa` 直拼对中文密码抛
   `InvalidCharacterError`）、错误分类复用 `classifyFetchError`（已导出；timeout/
   network 纯函数，不涉契约审计面，见 D6）。
4. **激活期间轮询 + 卸载即停**（D5，与移动端 D3 分歧，理由见决策表）：桌面端工作区
   仅渲染激活 Tab 内容，切走 board Tab 组件卸载、轮询随之停止——清理面仅 effect
   cleanup 一处（`clearInterval`，React 不自动清 interval），无 store 侧/生命周期钩子
   参与；`document.hidden` 时 interval 回调跳过请求（后台窗口不白发）。多实例下同一
   时刻至多一个实例渲染（工作区仅渲染激活 Tab），无并发轮询。

### 2.2 角色职责

| 角色 | 位置 | 职责 |
|---|---|---|
| `BoardRpc` | `src/shared/board-rpc.ts` | list / read / probe 三方法；解析 `{"input":{}}`/`{"output":{}}` 信封；把插件缺失信号（双信号，§1.2）翻译为类型化 `BoardUnavailableError`；not_found/closed 翻译为带 `type` 的业务错误。认证头复用 `basicAuthHeader`（需先在
rest-client 加导出）、错误分类复用 `classifyFetchError`（§2.1 第 3 点） |
| board 类型 | `src/shared/board-rpc.ts` | `BoardTopic` / `BoardPost` / `BoardTopicDetail` / `BoardAvailability`（手写模型，不进 api-v2-types——插件数据非官方契约） |
| AppStore 扩展 | `src/renderer/src/store/app-store.ts` | `boardAvailability`（`Record<生效 baseUrl, 三态>`，内存）、`ensureBoardProbe()`（幂等）/ `probeBoard()`（强制）/ `markBoardUnavailable()`（运行中收敛：置态 + 广播，**不关 Tab**——实例切缺失态，§2.5）/ `openBoardTab()`（开当前作用域实例 + 激活，幂等：已有 `board:<directory>` 则激活；**零参**——directory/projectId 内部按当前作用域取值，openDiffTab 同 idiom，2027-01-02 实施修订） |
| Tab 状态层 | `app-store.ts` + `src/shared/tab-session.ts` | `boardViews`（`Record<key, BoardTabState>`，内存，§2.4b）+ `TabKind` 与 `PersistedTabKind` 同步增 `"board"`（两处同构五元联合）——Tab 本体与视图状态进持久投影（投影形状需扩字段，见 §2.4b），冷启动/重连恢复 |
| `BoardView` | `src/renderer/src/components/board-view.tsx` | Tab 内容组件：列表态（筛选 + 主题卡片 + 刷新）/ 详情态（主题头 + 帖子流 + 返回 + 刷新）+ 轮询 + 空错态；卸载时视图状态写回 store，挂载时恢复（§2.4b） |
| Tab 条接线 | `src/renderer/src/components/workspace.tsx` | **零豁免**（directory 正常过滤）；`displayTabTitle` 固定文案、active 分发渲染加 `board` 分支、Tab 图标 lucide `MessagesSquare` |
| 引导页磁贴 | `workspace.tsx` GuidePage 磁贴区（Ctrl+1/2/3 同位置，监听即磁贴快捷键体系所在处）+ `ctrl-held.ts` 角标自动继承 | 第四磁贴「留言板」（available 时渲染）+ Ctrl+4 快捷键（仅引导页存活期生效、角标同机制）；**不涉 `shortcuts.ts`**（该文件只有全局分发与设置页清单，磁贴快捷键监听一贯在 GuidePage 内） |
| 设置引导区块 | `src/renderer/src/components/settings-dialog.tsx` 连接页签 | availability ≠ available 时渲染：一句话介绍 + GitHub 链接 + 「重新检测」（`probeBoard()`，转圈态） |
| i18n | `src/renderer/src/i18n/index.ts` | `board*` 键中英两份 |

依赖方向：`components → store → shared/board-rpc`；`board-rpc.ts` 零渲染依赖、不依赖
rest-client（同层并列）。

### 2.3 状态模型与探测

```
type BoardAvailability = "unknown" | "available" | "unavailable"
```

- `unknown`：初始态 + 探测网络失败。按隐藏展示（无磁贴、设置区块照常渲染），不写死
  结论，下次触发点自动重探。
- `available` / `unavailable`：探测 200 / 插件缺失信号的确定性结论。
- 缓存：AppStore 内 `Record<生效baseUrl, BoardAvailability>`，键 = **连接生效
  baseUrl**（doConnect 成功段取值：attach = `profile.baseUrl`；managed = managed
  启动得到的生效地址——`profile.baseUrl` 对 managed 是占位/空值，不能作键，否则多
  managed profile 同键串台、探测目标指错；探测目标与键同源），**不持久化**——持久化
  会在用户卸载插件后留下死磁贴（宁可每次连接多一发探测，D10）。

探测触发点（全量枚举，零定时器；对齐移动端 N-1 教训——触发点挂连接生命周期，不挂
组件挂载）：

| 触发点 | 位置 | 说明 |
|---|---|---|
| 连接成功 | `AppStore.doConnect()` 成功段（profileKey 落位后）→ `ensureBoardProbe()` | 覆盖启动首连、重连、切 profile、managed 启动；按连接生效 baseUrl 查缓存，无确定性结论才真探（同键走缓存，幂等）；纳入 doConnect 代际守卫（越代放弃） |
| 「重新检测」按钮 | 设置引导区块 → `probeBoard()` | 强制重探（不查缓存），覆盖「运行中装插件」与热加载安装窗口（L-1 保留项的自愈路径） |

与移动端的差异：**无 app resumed 强探**（桌面常驻，无 lifecycle 对应物）。「运行中装
插件」的发现路径 = 设置引导区块手动重探；「运行中插件缺失」的收敛 = 页内请求撞缺失
信号切缺失态（见 §2.5）。窗口 focus 不做触发点（v1，避免高频 Alt-Tab 白发探测；
代价是运行中装插件后磁贴不自动出现——用户刚装完插件，去设置重探是自然动作）。

### 2.4 Tab 形态（普通作用域语义）

- **TabEntity**：`kind: "board"`、`key: "board:<directory>"`（directory = 打开时作用
  域目录）、`projectId` = 打开时作用域所属项目（file Tab 同款）、`directory` = 打开
  时作用域目录、`title` 由 `displayTabTitle` 固定文案映射（diff 先例，i18n
  `boardTitle`，机器值不落 store）。同作用域按 key 去重（Tab 条不出两个看板）；跨
  作用域各自独立实例（浏览器多 Tab 同网址类比，用户裁定 2027-01-02）。
- **作用域行为 = file Tab 同款，零豁免零特判**：
  - Tab 条按 directory 过滤——board 只出现在打开它的作用域，切走隐藏、切回恢复；
  - 进 worktree 级 Tab 记忆（ScopeTabMemory，普通投影）；
  - 关闭栈正常进出（`ClosedTabEntry.directory` 有值，类型与行为都不需要守卫——
    初版单例方案的两条特判整体删除）；Ctrl+Shift+T 恢复后视图状态命中 §2.4b；
  - 关闭回退走既有 closeTab 的 directory 采样（board 有 directory，天然落在当前作
    用域可见 Tab 内，符合 design-layout §97，无脏 `recordScopeActive("")` 键）；
  - `cycleTab` / 拖拽重排 / 溢出菜单 / 关闭项目（关该项目作用域的 board Tab）/ tab
    记忆恢复，全部为普通行为，无涟漪面需要表态。
- **持久化**：`PersistedTabKind` 增 `"board"`——tab-session 持久投影正常收录，
  冷启动/重连恢复 Tab（挂载重拉数据，恢复成本 = 一次 list/read）；teardown（切
  profile/断连/managed 重启）后与 chat/file/diff 同语义：live tabs 清空、持久投影
  按 profileKey 切片保留、切回/重启恢复。**SSE 瞬断（degraded）不影响 board**——
  轮询是独立 fetch，不走 SSE 流。
- **关闭**：普通关闭，无确认（v1 只读无副作用）；激活回退走既有路径。
- **内容分发**：`workspace.tsx` active 分发处加 `board` 分支 → `<BoardView/>`；Tab
  切走即卸载（与全部 kind 同机制），轮询随之停止（cleanup 清 interval），视图状态
  写回 store（§2.4b）。

#### 2.4b 视图状态保存（2027-01-02 新增，推翻初版 D9）

Board 是「列表 + 详情」二合一 Tab，视图状态有保存价值（用户裁定），丢失不可接受：

```
interface BoardTabState {
  filter: "open" | "closed" | "all"                       // 列表态筛选值
  view:
    | { mode: "list"; listScroll: number }                 // 列表滚动位置
    | { mode: "topic"; topicID: string; topicScroll: number } // 打开的详情 + 滚动进度
}
```

- **保存粒度 = Tab 实例**（`board:<directory>`），存 `boardViews`（内存 Map）+ 并入
  tab-session 持久投影。注意改动面：chat 滚动锚先例只覆盖**内存态**恢复（滚动位置
  不进持久投影）——board 并入持久投影需为投影形状**新增字段**（冷启动恢复全链），
  超出 chat 先例，实施时按新增字段处理，勿按「照抄既有位」估工作量。
- **恢复时机全覆盖**：切走再切回（组件卸载/重挂载）、切作用域隐藏/恢复、关闭栈
  Ctrl+Shift+T 恢复、冷启动/重连持久恢复——四条路径同一份状态源，无各自解读。
- **写入时机**：BoardView 卸载（cleanup）时把 `filter/view/滚动位置` 写回 store；
  滚动位置在 scroll 事件节流更新（对齐既有 reading-anchor 做法）。**实施修订
  （2027-01-02）**：视图/筛选切换即时写回（不只卸载时）——否则「筛选变更 → 立即
  切 profile」窗口内 teardown 的卸载回写因 client 已 null 而 persist 跳过，变更丢失；
  即时写使持久切片在任何 teardown/重启窗口都保持最新，滚动增量仍由节流兜底。
- **数据陈旧无害**：恢复的 `topicID` 若已不存在（主题被删——看板无删除 API，理论
  不发生）或滚动越界（帖子变少），落回列表态顶部——状态是「尽力恢复」语义，不是
  契约。

### 2.5 运行中插件缺失的收敛（2027-01-02 修订：不关 Tab，Tab 内缺失态）

**插件消失是环境变化，不是用户动作**——自动关 Tab 会丢弃用户上下文（正在看的主题、
滚动位置）且不可预期；已开的 board Tab 本身就是最好的安装引导面（语义对齐移动端
介绍页）。

| 起点 | 路径 |
|---|---|
| 任一 board 实例开着（页内轮询/刷新/首拉在途请求） | 响应 400 插件缺失信号 → `markBoardUnavailable()`：置缓存 unavailable + 广播（磁贴/设置区块响应）→ 各实例**保留 Tab**，内容切「插件缺失态」（下述）；轮询停止；视图状态原地保留（§2.4b） |
| 无实例（磁贴残留陈旧 available） | 点磁贴开当前作用域实例 → 首拉撞缺失信号 → 同上（Tab 落缺失态，不再「开即关」）；磁贴自下次引导页渲染起消失 |

**插件缺失态**（BoardView 覆盖态，整页替代列表/详情内容）：

- 错误原因：一句人话（「留言板插件不可用或未安装」），不透出原始 `type` 值
- 安装引导文案：指向注册方式（全局 `~/.config/opencode/opencode.jsonc` 的 plugins
  数组注册，详见仓库 README），具体措辞 i18n 实现时定
- 按钮「打开 GitHub 项目」：系统浏览器打开 `https://github.com/cyrasafia/opencode-collab`
- 按钮「重新检测」：`probeBoard()` 强制重探——翻 available 即**原地恢复**：内容拉取
  重启、轮询恢复、视图状态按 §2.4b 命中（回到缺失前的列表/详情位置）；磁贴自下次
  引导页渲染出现
- 视图状态不清除：缺失是覆盖态，`boardViews` 原样保留

设置引导区块（§2.6）保留——两处引导服务不同人群：区块 = 未装且没开 Tab 的被动
发现入口；缺失态 = 已开 Tab 的现场引导。

### 2.6 UI

**列表态**：

- 工具条：筛选（开放[默认]/已关闭/全部）+ 刷新按钮（在途转圈，对齐文件树手动刷新
  idiom——桌面无下拉刷新）。筛选换 `archived` 参数**服务端重拉**，不做客户端二次筛
  （移动端 D6 同款）。
- 主题卡片：title + 状态标识（已关闭灰标）+ 帖数 + 最近活动相对时间 + description
  最多 2 行省略。无未读概念（服务器无已读 API）。
- 点击卡片 → 页内切详情态（不开新 Tab，D8）。
- 空态：「看板还没有主题」；错误态：一行错误文案 + 重试按钮（轻量重试，无退避——
  加载是用户主动行为或轮询下一 tick 自愈）。

**详情态**：

- 主题头：title、状态、description（完整）、创建时间、返回按钮。
- 帖子流：时间序。每帖：`authorTitle` 显示名（`author === "human"` 加「人」徽标）+
  kind 徽标（note/question/result/decision/task 文本小标签，低饱和中性样式，不引入
  新色 token——视觉细节按 DESIGN.md/tokens.css 实现时定）+ 相对时间 + 正文。
- 正文 markdown：共享 `Markdown` 组件（streamdown，消息流/文件预览之后的第三个消费
  方）**默认管线零定制**——不传 `remarkPlugins`/`img` 覆写。不接 `ob-file` autolink
  （D7；移动端 design-board 同款裁定：帖子跨项目/跨 worktree，项目内路径语义不成立）；
  http(s) 外链由 streamdown 既有 link safety 处理。围栏代码块/表格/GFM alert 由既有
  管线免费继承。
- `authorDirectory` 不展示（同移动端：路径泄漏面 + 对读者无意义）。

**轮询**（BoardView 内自治，store 不感知）：

- 挂载即拉一次；激活期间 `setInterval` 5s：列表态重拉 `list`（带当前筛选参数）、
  详情态重拉 `read`（**全量，显式 `last: 200`**——契约默认 50、上限 200，省略参数
  即落 50，>50 帖主题静默截断；不做 since 水位线——移动端 D7 同款，单主题几十帖
  封顶；插件出 `rpc.board.updated` 事件后整段重审）。**缺失态不启动轮询**（§2.5）；
  「重新检测」恢复 available 后重启。
- 回调内 `document.hidden` 检查：后台窗口跳过本轮（interval 照跑，回到可见下一
  tick 恢复——不挂 visibilitychange 监听，Keep Lean）。
- Tab 切走组件卸载 → effect cleanup `clearInterval` 停表（React 不自动清 interval，
  漏写 cleanup = 卸载后闭包空转发请求；这是唯一清理面，无 store 侧/生命周期钩子）。
- 竞态守卫：请求序号（seq），旧响应后到不覆盖新快照（手动刷新/筛选切换/轮询并发）。
- 轮询撞插件缺失信号走 §2.5 收敛链；撞网络错误**不上错误态**（保留旧数据 + 静默，
  下一 tick 自愈——轮询失败与用户主动刷新失败分开处理，后者才上错误态）。**实施
  修订（2027-01-02）**：「保留旧数据」的前提是有旧数据——无数据可保（首拉/恢复
  加载仍在途，列表/详情为 null）时静默会永挂加载态，此时上错误态；有数据后恢复
  纯静默语义

**引导页磁贴**：

- 第四磁贴「留言板」（lucide `MessagesSquare`），**available 时才渲染**——unavailable
  /unknown 不渲染（最小打扰，对齐移动端 D4「不占 Tab」）。现有三磁贴恒渲染
  （terminal/browser 禁用时也渲染按钮，仅角标与快捷键不动作），故磁贴区数量
  available 时 4 个、否则 3 个，布局自适应。
- Ctrl+4 快捷键（磁贴体系同款：**监听在 GuidePage 内**，与 Ctrl+1/2/3 同位置——
  `shortcuts.ts` 只有全局分发与设置页清单，不涉及；仅引导页存活期生效、Ctrl 按住
  角标经 `ctrl-held.ts` 模块级单例自动继承、unavailable 同禁用态无效果）。
- 点击 → `store.openBoardTab()`（开**当前作用域**实例，幂等：该作用域已有
  `board:<directory>` 实例则激活，跨作用域不互抢——A 作用域实例原地保留，含视图
  状态）。

**设置引导区块**（连接页签服务器列表下方，条件渲染 `availability !== "available"`）：

- 一句话介绍（服务上所有会话共享的主题留言板，会话间唯一协调通道）+ GitHub 链接
  （`https://github.com/cyrasafia/opencode-collab`，系统浏览器打开）+ 「重新检测」
  按钮（`probeBoard()`，在途 LoaderCircle 转圈；翻 available 后区块自然消失、磁贴
  出现）。
- available 时整个区块不渲染（D4 同款：已安装零痕迹）。
- **无连接边界（2027-01-02 实现评审 #4 补）**：断连态区块照常渲染（availability
  恒 unknown）。attach profile「重新检测」回落直探（`attachProbeTarget`）且
  `boardAvailabilityNow` 同键显示——缓存即时可见（下次连接免探）；managed 无生效
  地址不可探，重探按钮禁用（防「转圈一闪而过无效果」）。

**l10n**：`boardTitle`、`boardFilter*`、`boardEmpty`、`boardRefresh`、`boardBack`、
`boardIntro*`、`boardRecheck` 等，中英 catalog（英文重写不翻译，沿用 i18n 原则）。

**视图状态**：列表态的筛选值与滚动位置、详情态的 topicID 与滚动进度，按 §2.4b
保存恢复——切 Tab/切作用域/关闭栈/重启四条路径同源。

### 2.7 实施时的文档同步清单

本设计触及既有设计文档的锁定表述，实施时**须同步改写**（AGENTS.md：修订需在文档内
改写决策及依据，不得只改代码留文档过期）：

| 文档 | 同步点 |
|---|---|
| `docs/design/design-keyboard-shortcuts.md` §1.1 | 磁贴快捷键清单补 Ctrl+4（留言板，available 门控） |

（2027-01-02 修订注：普通作用域 Tab 方案下 board 对 design-layout 的 Tab 规则**无
例外**——不再需要初版单例方案要求的「豁免过滤 + 关闭回退特判」注记；tab-session
增 board kind 属实现层扩展，不涉既有设计文档的锁定表述。）

## 3. 场景验证

| # | 场景 | 预期 |
|---|---|---|
| S1 | 未装插件冷启动 | 探测 `rpc.unavailable` → 无磁贴；设置连接页签出现引导区块 |
| S2 | 已装插件冷启动 | 探测 200 → 磁贴出现；初始 unknown 帧短暂无磁贴，一次 RTT（弱网数百 ms）后补上，可接受 |
| S3 | 探测网络失败 | `unknown` → 按隐藏展示，无弹窗；下次连接/重探自愈 |
| S4 | 运行中插件缺失，board 实例开着 | 请求撞缺失信号 → Tab **不关**，内容切缺失态（原因 + 安装引导 + GitHub 按钮 + 重新检测）；轮询停；视图状态原地保留 |
| S5 | 无 board 实例，插件运行中缺失 | 磁贴残留陈旧 available；点磁贴 → 开实例首拉落缺失态；磁贴下次引导页渲染消失 |
| S5b | 缺失态「重新检测」→ available | 原地恢复：内容拉取、轮询重启、视图状态命中 §2.4b（回到缺失前位置）；磁贴下次引导页出现 |
| S6 | 切 profile（A 有插件、B 无） | doConnect → `ensureBoardProbe` 按生效 baseUrl 缓存分流；切回 A 走缓存不重探 |
| S7 | 已关闭主题 | 默认「开放」筛选不出现；切「全部/已关闭」可见；详情可进 |
| S8 | 空看板（0 主题） | 空态文案，无报错 |
| S9 | 筛选切换/手动刷新/轮询并发竞态 | seq 守卫：旧响应后到不覆盖新快照 |
| S10 | 未认证（401） | 走共享认证链，BoardRpc 零特殊分支（同 RestClientOptions 凭证） |
| S11 | 设置「重新检测」→ available | 区块消失、磁贴出现；热加载安装窗口（L-1）经强制重探自愈 |
| S12 | 帖子含代码块/表格/外链/GFM alert | 共享 Markdown 管线渲染；外链走既有 link safety；无 ob-file autolink |
| S13 | 窗口最小化/遮挡期间轮询 | `document.hidden` 跳过请求，回可见下一 tick 恢复 |
| S14 | 切走 board Tab 再切回 | 组件卸载重挂载：轮询停止/重启；**视图状态恢复**（筛选 + 列表滚动，或详情 topicID + 滚动进度，§2.4b）；数据重拉 |
| S15 | Ctrl+4 在 unavailable 态 | 无效果（磁贴不存在，同禁用态语义） |
| S16 | 重启应用 | board Tab 经 tab-session 持久投影恢复（chat/file 同语义），视图状态一并恢复；若插件仍缺失，挂载首拉落缺失态（S4 同款） |
| S17 | managed 模式连接 | 探测目标与缓存键 = 生效 baseUrl（managed 启动地址），非 `profile.baseUrl` 占位值；多 managed profile 不串台 |
| S18 | 切 profile / 显式断连 / managed 重启 | board Tab 随 teardown 清空、持久投影按 profileKey 切片保留——切回 profile 恢复（chat/file/diff 同语义） |
| S19 | SSE 瞬断（degraded） | board 轮询不受影响（独立 fetch，不走 SSE 流） |
| S20 | 关闭 board Tab | 既有 closeTab directory 采样回退——落在当前作用域可见 Tab（layout §97 天然满足），关闭栈正常进条目 |
| S21 | 关闭 board 后 Ctrl+Shift+T | 关闭栈恢复该实例，视图状态命中 §2.4b |
| S22 | 中文/非 Latin1 密码 | `basicAuthHeader` 安全编码，探测/拉取正常（认证头不 `btoa` 直拼） |
| S23 | 作用域 A、B 各开一个 board | 两实例独立（key 含 directory），各自视图状态互不干扰；A 重排/激活不影响 B |
| S24 | 新开 worktree（作用域无 Tab） | 引导页正常出现（board 不计入其他作用域 Tab 条）——新建会话高频路径不受阻 |
| S25 | 关闭 board 所在项目 | 该作用域 board Tab 随项目关闭（普通 directory 归属），重开项目经 Tab 记忆恢复 |

## 4. 关键设计决策

| # | 决策 | 理由 |
|---|---|---|
| D1 | v1 只读，不接 `board/post` | 与移动端 v1 对齐（两端行为一致，后续一起升级）；发帖是二期议题 |
| D2 | board = **普通作用域 Tab**（file 同款）：key `board:<directory>`、directory/projectId = 打开时作用域、每作用域一实例、跨作用域独立、正常持久化/关闭栈/Tab 记忆 | 数据全局 ≠ Tab 全局（用户裁定 2027-01-02，浏览器多 Tab 同网址类比）。推翻初版全局单例：单例行为是异类（豁免过滤/回退特判/恢复排除全是新学习面）；单例计入所有作用域 Tab 条 → 新 worktree 引导页永不出现 → 新建会话高频路径被低频入口阻断（不可接受）；单例要求关闭回退/关闭栈/持久化的全套特判，复杂度反而更高。普通化后特判全部消失，§6.1 的 🔴 #1/#5 及中低项 #4/#6 一次性消解 |
| D3 | 判别信号 = `type ∈ {"rpc.unavailable", "rpc.method_not_found"}`（400 + `_tag:"RpcError"`） | 承重墙。移动端 §9 勘误实测：两条代码路径（未注册命名空间级拒绝 / 已注册方法级兜底）；与业务 `not_found`、网络失败、401 严格可分。桌面端直接继承最终形态，不重蹈单一信号假设 |
| D4 | 探测触发点 = doConnect 成功段 + 设置「重新检测」；不做窗口 focus 触发 | N-1 教训：触发点挂连接生命周期。桌面无 resumed 对应物；focus 高频白发探测；「运行中装插件」由显式重探覆盖（引导区块就在那），「运行中卸载」由页内请求收敛（§2.5） |
| D5 | **激活期间 5s 轮询**（列表 list / 详情 read 全量），与移动端 D3「不轮询」**有意分歧** | 移动端否决轮询的理由（后台/电量成本）在桌面端不成立：看板激活常驻观察是桌面主场景（等 result 帖）；本地 SQLite 毫秒级（插件指南背书）；插件指南本身建议「看板页打开期间每 3~5s 轮询」。实现面：工作区仅渲染激活 Tab → 切走即卸载停表（清理仅 effect cleanup 清 interval）；多实例同刻至多一个渲染，无并发轮询；`document.hidden` 门控后台窗口。等 `rpc.board.updated` 上 SSE 后两端一起升级订阅 |
| D6 | 插件 RPC 独立 `board-rpc.ts`，不进 `rest-client.ts`；但**复用其纯工具函数**（`basicAuthHeader` / `classifyFetchError`；前者现模块私有，实施时加导出） | rest-client 对齐官方 v2 spec（pin 审计基线），审计面 = 端点与契约形状，插件私约混入破坏审计口径（移动端 D11 同款）；纯工具函数不承载契约，复用反消重复（含非 Latin1 密码编码坑） |
| D7 | 帖子 markdown 用共享 `Markdown` 组件默认管线，不接 `ob-file` autolink | 跨项目路径语义不成立（移动端 D9 同款）；streamdown 默认管线对 board 是零定制消费方，第三消费方零改动 |
| D8 | 单 Tab 内两级视图（列表 ↔ 详情），详情不开新 Tab | diff「单 Tab + 页内切换」idiom；详情视图状态由 §2.4b 保存（初版「多 Tab 才能保状态」的前提已被推翻——单实例保存即可） |
| D9 | **视图状态保存**（推翻初版「不保存」）：筛选值/列表滚动/详情 topicID/详情滚动，实例级存 `boardViews` + tab-session 持久投影，切 Tab/切作用域/关闭栈/重启四路径同源恢复 | 用户裁定 2027-01-02：board 是列表+详情二合一 Tab，这些状态有保存价值——「关闭恢复还是切工作区都不保存」不可接受。chat 滚动锚先例仅覆盖内存恢复；持久投影扩字段超出该先例（改动面注记见 §2.4b） |
| D10 | 可用性缓存 `Record<生效baseUrl>` 内存不持久化 | 卸载插件后残留死磁贴的代价 > 每连接一发探测的成本（移动端 D10 同款）；键不含凭证字段。注意与 D9 区分：**可用性**是环境态（探测即得，持久化有害），**视图状态**是用户态（重建成本高，持久化有益） |
| D11 | 运行中插件缺失**不自动关 Tab**：实例内容切「缺失态」（错误原因 + 安装引导文案 + GitHub 按钮 + 重新检测，原地恢复） | 插件消失是环境变化不是用户动作——关 Tab 丢弃用户上下文（正在看的主题/滚动位置）且不可预期；缺失态 Tab 是最好的引导面（语义对齐移动端介绍页）；重探 available 原地复活，体验连续（用户裁定 2027-01-02，推翻初版「关闭全部实例」收敛） |

## 5. 不做的事

- 人发帖/回复（RPC `board/post` 已存在，二期再议；届时 `author` 传用户显示名）
- 未读标记 / 已读水位线（服务器无已读 API）
- `rpc.board.updated` SSE 订阅（插件事件未上全局 SSE 流；上线后与移动端一起升级）
- 多 profile/多服务器看板聚合（单激活 profile 模型下无此场景）
- 主题创建/关闭/删除管理操作（会话侧工具的事，GUI 只读）
- `authorDirectory` 展示
- 无项目空状态下的看板入口（该态 Tab 条不渲染；看板非初始引导流程的一部分）
- 设置独立「留言板」页签（available 时无设置项可放；引导区块内联进连接页签）

## 6. 评审记录（迭代追加）

### 设计评审（2027-01-01，reviewer 子会话，只读）

评审范围：设计文档（无代码改动）。总评：**需修订后可合入**——核心方案（三态可用性 +
Tab 注册制新 kind 全局单例 + 独立 RPC 文件 + 激活期轮询）成立，判别承重墙（双信号勘误
继承）经独立复验；对代码现状断言 12 项抽查全中。主要缺口集中在 board 作为「无
directory Tab」与既有 Tab 生命周期机制的边界（关闭回退/关闭栈/teardown/managed 键），
修订均为文档层面，不动架构。

| 编号 | 位置 | 优先级 | 问题与修复 |
|---|---|---|---|
| 1 | §2.4 关闭回退、§2.5 `markBoardUnavailable()` | 🔴 阻塞 | 复用 closeTab 既有回退会激活到**隐藏的跨作用域 Tab**（`closed.directory ?? null` → 全局采样分支，board 是第一个触发者；伴随 `recordScopeActive("")` 脏键），违反 design-layout §97 锁定规则。修复：§2.4 新增「关闭与回退特判」——回退候选按当前作用域可见 Tab（`scopeQuery.directory` 过滤）采样，空则引导页；写明是对 layout §97 的遵守而非修订，layout 同步入 §2.7 |
| 2 | §2.1 第 4 点、§2.6 轮询段 | 🟡 中 | 「零清理代码」是实施陷阱：React 不自动清 `setInterval`，漏 cleanup = 卸载后闭包空转发请求。修复：改写为「清理面仅 effect cleanup 一处（`clearInterval`）」 |
| 3 | §2.3 缓存键 | 🟡 中 | managed 模式下 `profile.baseUrl` 是占位/空值（生效地址 = `managedBaseUrl ?? activeProfile.baseUrl`）——按字面实现多 managed profile 同键串台、探测目标指错。修复：键与探测目标统一为 doConnect 成功段的**连接生效 baseUrl**；场景表补 S17 |
| 4 | §2.3/§3 | 🟡 中 | 重连/切 profile 期间 board Tab 表现缺失：`teardownConnection` 清空全部 live tabs，board 不恢复（D2 推论）但设计未写，「恒可见」表述与之矛盾。修复：§2.4 补「连接存活期」小节（限定同一连接存活期 + SSE 瞬断不影响）；场景表补 S18/S19 |
| 5 | §2.4 关闭栈 | 🟡 中 | 机制依据不成立：`pushClosedTab` 已做 `directory ?? ""` 收敛，类型不会失败，排除必须靠**行为守卫**（`pushClosedTab` kind 早退或 `closeTabInteractive` 分流）；不守卫的后果 = directory `""` 死条目占关闭栈配额 + 无项目空状态 Ctrl+Shift+T 被未知 kind 分支静默吞掉。修复：§2.4 改写为行为守卫描述；§2.2 改点表补关闭栈守卫行；场景表补 S21 |
| 6 | §2.4 作用域豁免 | 🟢 低 | 豁免涟漪面未枚举：`cycleTab` 键盘循环切不到 board、拖拽重排跨作用域投影、溢出菜单计入。修复：§2.4 补「涟漪面」逐项表态（均接受不改，写明理由） |
| 7 | §2.2/§2.6 磁贴快捷键 | 🟢 低 | 文件归属写错：Ctrl+1/2/3 监听在 workspace.tsx GuidePage 内（`shortcuts.ts` 只有全局分发与设置页清单）。修复：§2.2/§2.6 改为 GuidePage 监听 + `ctrl-held.ts` 角标自动继承，明示不涉 `shortcuts.ts` |
| 8 | §2.6 详情态 read | 🟢 低 | 未钉 `last` 参数：契约默认 50，省略即 >50 帖静默截断，与「全量」矛盾。修复：写明显式 `last: 200` |
| 9 | §2.1 认证同构 | 🟢 低 | 独立拼认证头有非 Latin1 密码坑（`btoa` 直拼抛 `InvalidCharacterError`）。修复：点名复用 `basicAuthHeader`；场景表补 S22 |
| 10 | §2.2 | 🟢 低 | 缺文档同步清单（design-layout §Tab 规则例外、keyboard-shortcuts §1.1 Ctrl+4）。修复：新增 §2.7 |
| 11 | §1.2 判别表 | nit | 「2027-01-01 前日真机实测」与事实不符（勘误提交 `8e193fc` 为当日 22:53 +0800）。修复：改「当日」 |
| 12 | §2.2 依赖方向 | nit | 「不依赖 rest-client」覆盖不到纯工具函数复用。修复：`basicAuthHeader`/`classifyFetchError` 复用写入 §2.1 第 3 点与 D6（审计面 = 端点与契约形状，纯函数不承载契约） |

保留项（不修，作者裁量）：GitHub 链接有效性本环境无法验证（不影响设计成立）；
streamdown 外链 link safety 未逐行核验（消息流同一管线在用，S12 实现验收覆盖）。

### 修订复审

| 编号 | 修复 | 复核 |
|---|---|---|
| 1 | §2.4「关闭与回退特判」+ §2.7 layout 同步 + S20 | ✅ |
| 2 | §2.1 第 4 点 / §2.6 轮询段 cleanup 措辞 | ✅ |
| 3 | §2.3 缓存键改连接生效 baseUrl + 触发表 + S17 | ✅ |
| 4 | §2.4「连接存活期」+ §2.1 第 2 点限定 + S18/S19 | ✅ |
| 5 | §2.4 行为守卫改写 + §2.2 关闭栈守卫行 + S21 | ✅ |
| 6 | §2.4「涟漪面」三项表态 | ✅ |
| 7 | §2.2/§2.6 快捷键归属改 GuidePage + ctrl-held | ✅ |
| 8 | §2.6 `last: 200` | ✅ |
| 9 | §2.1 复用 `basicAuthHeader` + S22 | ✅ |
| 10 | §2.7 文档同步清单 | ✅ |
| 11 | §1.2 「当日」 | ✅ |
| 12 | §2.1 第 3 点 + D6 工具复用理由 | ✅ |

### 6.2 第二轮修订（2027-01-02，用户裁定驱动）

用户审阅后推翻初版两项核心形态，本节记录裁定与修订映射。设计文档全文已按本节重写。

**裁定一：board 改为普通 Tab 行为，废弃全局单例。** 论据（用户原述归纳）：

1. 单例 Tab 是体系里的新异类——豁免过滤、关闭回退特判、恢复排除，行为与普通 Tab
   明显不同，额外学习成本；
2. 单例计入所有作用域 Tab 条 → 新 worktree 引导页永不出现。**新建会话在引导页完成，
   是最高频操作；看板是低频行为**——高频路径被低频入口阻断不可接受；
3. 单例要做大量特判（关闭回退、关闭栈守卫、Tab 恢复等），加重系统复杂度。
4. 设计原则层面：数据全局 ≠ Tab 全局——如同多个浏览器 Tab 访问同一网址。

修订映射：

| 项 | 单例方案（废弃） | 普通作用域方案（现行） |
|---|---|---|
| key | 恒 `board`，全局去重 | `board:<directory>`，同作用域去重、跨作用域独立实例 |
| directory/projectId | 不设 / `""` | 打开时作用域（file 同款） |
| 作用域过滤 | 豁免（`|| kind === "board"`） | 零豁免，普通过滤 |
| 新 worktree 引导页 | 永不出现（不可接受） | 正常出现（S24） |
| 关闭回退 | 特判（§6.1 🔴 #1） | 既有 closeTab directory 采样，天然合规 |
| 关闭栈 | 行为守卫排除（§6.1 🟡 #5） | 正常进出，恢复命中视图状态 |
| tab-session 持久化 | 排除，teardown 不恢复 | `PersistedTabKind` 增 board，chat/file 同语义恢复 |
| cycleTab/重排/溢出涟漪面 | 逐一表态（§6.1 🟢 #6） | 全部普通行为，无表态需要 |
| 磁贴点击 | 激活唯一实例 | 开/激活**当前作用域**实例，跨作用域不互抢 |
| §6.1 评审项 #1/#5/#4/#6 | 修复为特判+守卫+补写 | **整体消解**（问题不存在了） |

**裁定二：board 页保存状态，废弃「不保存」决策。** 用户指出 board 是「列表 + 详情」
二合一 Tab，以下状态有保存价值：列表滚动位置、顶层视图状态（列表态/详情态，打开了
哪个详情）、详情页滚动进度——「关闭恢复还是切工作区都不保存」的理由（无保存价值）
不成立。修订：新增 §2.4b（`BoardTabState` 形状、四条恢复路径同源、读写时机），
决策 D9 重写，S14/S16/S18/S21 重写，D10 补「可用性（环境态，不持久）vs 视图状态
（用户态，持久）」的区分注记。

保留不变：两态判别承重墙（D3）、三态探测与触发点（D4）、激活期轮询（D5，多实例下
同刻至多一个渲染，无并发）、独立 RPC 文件（D6）、markdown 管线（D7）、单 Tab 两级
视图（D8，状态由 §2.4b 承担）、v1 只读（D1）、设置引导区块与磁贴两态入口。

第二轮未另行发起只读评审——本修订是收敛方向（删特判、回归既有机制），不是新增
机制；§6.1 已验证过的部分（判别、探测、RPC 层、UI）未受影响。实施前实现评审照常
执行（仓库惯例）。

### 6.3 第二轮追加修订（2027-01-02，用户裁定）

**裁定三：运行中插件缺失不自动关 Tab。** 用户指出：board 开着时插件缺失，不应关闭
Tab；Tab 内容改为错误原因提示 + 安装引导文案 + 「打开 GitHub 项目」按钮。

- 论据：插件消失是环境变化，自动关 Tab 丢弃用户上下文且不可预期；缺失态 Tab 本身
  就是安装引导面。
- 修订：§2.5 重写（收敛链 → 缺失态覆盖，含原地恢复路径）；`markBoardUnavailable`
  语义改为「置态 + 广播，不关 Tab」；`openBoardTab` 的 unavailable 防御删除（缺失态
  是引导面不是死 Tab，陈旧态开 Tab 落缺失态即可）；轮询缺失态停表（§2.6）；场景
  S4/S5 重写 + 新增 S5b（原地恢复）；决策新增 D11。

与 §6.2 的联动：缺失态叠加在普通作用域 Tab 上自洽——Tab 保留则作用域归属/记忆/
持久化语义全部不变；恢复后视图状态命中 §2.4b，无额外状态分支。

### 6.4 提交后复核（2027-01-02，reviewer 子会话，审查分支相对 main 三提交）

总评：**可合入**。核心机制逐项对照代码现状验证准确（信封契约、激活 Tab 单渲染、
closeTab directory 采样、managed 生效地址、代际守卫、磁贴监听归属、指南轮询原文），
两轮用户裁定修订逻辑自洽且正确消解首轮阻塞项。2 个非阻塞事实性偏差 + 2 个 nit，
全部修复：

| # | 位置 | 优先级 | 问题与修复 |
|---|---|---|---|
| 1 | §2.1 第 3 点、§2.2、D6 | 🟡 非阻塞 | `basicAuthHeader` 现为 rest-client 模块私有（无 `export`），照文档直接复用会编译失败。修复：三处补「实施时先加导出」注记（`classifyFetchError` 已导出，注明） |
| 2 | §2.6 磁贴段 | 🟡 非阻塞 | 「磁贴区从 3 变 2/3 个」数字错误——现有三磁贴恒渲染（terminal/browser 禁用也渲染按钮）。修复：改「available 时 4 个、否则 3 个」 |
| 3 | §2.2 Tab 状态层行 | nit | 只点名 `PersistedTabKind` 未提 `TabKind`（同构五元联合，两处都要扩）。修复：补齐并注明同构 |
| 4 | §2.4b、D9 | nit | 「对齐 chat 滚动锚先例」低估改动面——chat 滚动锚是纯内存态，不进持久投影；board 并入持久投影 = 投影形状新增字段。修复：两处补改动面注记（超出 chat 先例，按新增字段处理） |

### 6.5 实现评审（2027-01-02，reviewer 子会话，只读，审查未提交实现）

总评：**无阻塞，修复后提交**。设计符合性逐条对照（D1–D11、S 表承重墙）全部 ✅
（含修复项）；3 个应修 + 2 个建议，全部采纳修复：

| # | 位置 | 优先级 | 问题与修复 |
|---|---|---|---|
| 1 | BoardView 轮询 pull finally | 🟡 应修 | `if (!stale && manual) setRefreshing(false)` 卡死：手动刷新在途时切视图/筛选 → cleanup 置 stale → 旧请求返回跳过清位 → 刷新按钮永久禁用转圈（已实证复现）。修复：`if (manual)`（卸载后 setState 是 React 18 no-op）+ 回归用例 |
| 2 | teardown 清 boardViews × 卸载回写 | 🟡 应修 | teardown 同步清空后，React commit 才卸载 BoardView——cleanup 回写把旧 profile 视图状态写回内存，「内存缺省才收」回填 + doConnect 收尾 persist 使其串入新 profile 切片（同本地目录双 profile 撞键场景）。修复：writeViewState 加连接存活守卫——挂载期捕获 boardRpc 实例身份，比对失败（teardown 置 null / 新连接新实例）跳过写回；实例身份比代际更严，commit 延迟窗口也闭合 + 回归用例 |
| 3 | removeWorktreeDirectory 关 Tab 清单 | 🟡 应修 | 漏 board——删除 worktree 留死目录孤儿 Tab（closeProject 已并、此处不对称）。修复：kind 清单补 board（file 同款理由，2026-08-25 §18） |
| 4 | 设置引导区块无连接态 | 🟢 建议 | 断连时「重新检测」：managed 直接 no-op（转圈一闪而过）、attach 探测结果缓存后 `boardAvailabilityNow` 读 boardTarget（null）仍显示 unknown——无反馈。修复：getter 加 attach 回退键（缓存即时可见）+ managed 断连禁用按钮 + §2.6 补边界说明 |
| 5 | 200 信封缺 output | 🟢 建议 | `output` 缺失静默返回 undefined → topics undefined → 永挂加载态且轮询不收敛。修复：`call` 成功路径 `output == null` 抛 `BoardRpcError("bad_envelope")` + 用例 |

nit（测试覆盖缺口，记录不阻塞）：store 层 board 用例（openBoardTab 幂等/restoreSessionTab
回填/worktree 删除）与 board-view 并发语义（seq 竞态 S9 / document.hidden S13）留待
后续补——#1/#2 的关键回归已随修复落用例。

### 6.6 提交后评审第二轮（2027-01-02，reviewer 子会话，审查提交 0c9cc7d）

总评：**可以合入**，无阻塞。2 非阻塞 + 2 nit，全部采纳修复：

| # | 位置 | 优先级 | 问题与修复 |
|---|---|---|---|
| 1 | boardProbeInflight × 代际守卫 | 🟡 非阻塞 | teardown 未清探测在途表——同地址探测窗口内（上限 15s）快速重连：新 ensureBoardProbe 被旧占位跳过、旧探测被代际守卫丢弃，两头落空 availability 停在 unknown（半死 server + SSE 自动重连真实可触发）。修复：teardown 清表 + ensureBoardProbe 收尾改身份校验删除（同 baseUrl 并发探测时旧收尾不得删新占位） |
| 2 | 200 信封内层形状不校验 | 🟡 非阻塞 | output 有但缺内层字段：list 得 topics undefined 永挂加载态；read 得 topic undefined 渲染期 TypeError（renderer 无 ErrorBoundary，整树崩溃）。修复：list/read 各自最小形状校验（topics[]/topic+posts），不合收敛 bad_envelope 上错误态 + 用例 |
| 3 | 功能范围未同步 spec | nit | spec-v0.6.md 尚未立稿，留言板范围暂由本设计承载——v0.6 spec 立稿时纳入（发版前动作，现不阻塞） |
| 4 | --text-lg 未定义 + 详情帖数口径 | nit | tokens.css 无 --text-lg（回退 18px 生效，违反 token 唯一权威落点）→ 改用既有 --text-title-md；详情头帖数用 posts.length（last=200 截断值）与列表卡权威总数不一致 → 改 detail.topic.posts |
