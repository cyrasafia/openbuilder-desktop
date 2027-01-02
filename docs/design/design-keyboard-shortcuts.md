# 快捷键体系 — 设计文档

> 主体（Ctrl 系 Tab/面板/编辑域、§1.1 引导页磁贴、§2 关闭栈、§3 作用域遍历）对应 spec-v0.3 #2。**2026-09-06 重构对应 spec-v0.4 #7：修饰键域划分——Alt 系 = 项目/worktree 管理专域**（打开/关闭项目、新建/删除 worktree、作用域遍历全部归 Alt 系，Alt 系也仅用于此域；打开项目自 Ctrl+O 迁移至 Alt+O）。此前版本沉淀：Tab 新建/关闭/切换、关闭栈恢复（Ctrl+Shift+T）、作用域遍历（2026-09-04 绑裸 Alt+↑/↓，2026-09-06 再修预览-提交模型 §3）、面板开关（Ctrl+B 系）、引导页磁贴（Ctrl+1/2/3，§1.1）。改动面：renderer 分发 + 确认弹窗键（§4.1）+ main 浏览器视图转发过滤 + 终端 dead 释放（§0.2）。**spec-v0.3 不随重构修订**（Ctrl+O 行为随 v0.3 发布，v0.4 替换）。**2026-10-12 修订：Ctrl+Shift+T 改为作用域内恢复（§2/§2.1），不再跨项目/worktree 切换**（用户决策——跨作用域隐式切换反直觉）。
>
> 参考先例：按 AGENTS.md 约定检索 `../openbuilder/docs/design-*.md`——移动端无硬件键盘快捷键体系（TUI 无从借鉴），无同类设计（2026-09-04/09-06 两轮核查一致）。

## 0. 修饰键域划分与 Alt 系核查（2026-09-06 重构）

### 0.1 原则

- **Ctrl 系 = Tab/面板/编辑域**：Tab 新建/关闭/恢复/切换、面板开关（Ctrl+B / Ctrl+Alt+B）、code-view 搜索（Ctrl+F）、终端复制粘贴——维持现状不动；**页面内搜索（2026-09-09 增，[design-find-in-page](design-find-in-page.md)）**：Ctrl+F 分发新增激活 Tab 注册回调分支——markdown 预览态/浏览器 Tab/PDF 经 store 注册表唤起共用查找条，源码态/代码文件亦注册（同日修订：CM 未聚焦正文时经回调 openSearchPanel 唤起，已聚焦时 keymap 先消费），其余视图放行；浏览器/PDF 视图持焦时经既有 browser:shortcut 转发同分发
- **Alt 系 = 项目/worktree 域，强关联且互斥**：该域动作全部用 Alt 系（mac ⌘⌥ 前缀），Alt 系不再给其他域用——用户心智"按住 Alt 就在操作左栏的项目/工作区"
- mac 全系 ⌘⌥ 前缀：裸 ⌥+字母产特殊字符（⌥O=ø、⌥C=ç、⌥N=死键 ˜），⌘ 同按则不产字符；⌘⌥ 与 VoiceOver（⌃⌥）不撞
- **修订原 §1 注**："裸 Alt 组合仅方向键进分发、Alt+字母仍页面/输入框自用"——进分发的 Alt 组合从"仅方向键"扩为"方向键 + 项目/worktree 域四键（O/C/N/⌫）"，其余 Alt+字母仍页面/输入框自用不变

### 0.2 键位核查结论（2026-09-06）

**系统级**：

- GNOME/KDE（Wayland 主环境）：合成器不占裸 Alt+字母（Alt 系全局只占 Tab/F 系——Alt+Tab/Alt+F4/Alt+F2）；Alt+↑/↓ 收不到的教训仅限 **Ctrl+Alt+方向键**（工作区切换），字母无此问题
- macOS：⌘⌥O/C/N 无系统绑定（⌥⌘C/V "复制/粘贴样式"是 TextEdit 应用内行为，非系统级）；**⌘⌥D 是系统级"显示/隐藏 Dock"**（系统设置→桌面与 Dock）——删除键弃 D 改 **⌘⌥⌫**（⌫ 自带删除语义，Finder ⌘⌫ 移废纸篓同心智；⌘⌥⌫ 无系统占用）；⌘⌥↑/↓ 已在用
- **Ctrl+O 迁移后放行安全**：Electron 默认菜单（app 未 `setApplicationMenu` 时的 appMenu/fileMenu/editMenu/viewMenu/windowMenu role 集）核查——`fileMenu` role 仅 Close/Quit，**无 Open File / Ctrl+O 加速键**，Ctrl+W 式"放行命中默认菜单"风险不重演

**应用内**：

- 分发表无冲突：既有绑定全 Ctrl 系 + Alt+方向键；各弹窗的 window 捕获监听只拦 Esc/Enter/Tab/方向键，无 Alt+字母拦截
- **按 code 匹配**（KeyO/KeyC/KeyN/Backspace，KeyB 先例）：mac ⌘⌥O 的 key 是 "ø"（Option 产特殊字符），key 不可靠，code 布局无关
- 判定：非 mac `alt && !ctrl && !meta`——Linux AltGr（ISO Level3，欧陆/东欧布局产字符键）上报 ctrl+alt 同按，被 `!ctrl` 排除，**AltGr+字母打字不受劫持**；mac `ctrl(⌘ 经 metaKey 等价) && alt`（⌃⌥letter 亦命中——与 ⌘⌥↑/↓ 现状一致，接受并记录）
- 聊天输入框：Linux Chromium 裸 Alt+字母不产字符、mac ⌘⌥+字母不产字符，劫持无损打字；退格系打字习惯（mac ⌥⌫ 删词 / ⌘⌫ 删行）不命中——⌘⌥⌫ 三键同按无打字习惯，Chromium 文本域亦无该组合惯用绑定
- **终端 Tab（live）**：xterm 抢先消费 Alt+字母/Alt+⌫ 作 ESC 前缀发 pty（readline M-c/M-n/M-DEL 等键位保住），快捷键在 live 终端内不生效——与 Ctrl+T/W/B 同语义，属预期而非缺陷；**dead 终端**（无 OPEN 的 WS）经 deadRelease 释放给应用快捷键——释放集从"Ctrl/⌘ 系 + 裸 Alt+↑/↓"扩至含 Alt 域四键（terminal-view.tsx，同 §1.4 语义）
- **浏览器 Tab**：before-input-event 转发过滤（browser-views.ts）从"Ctrl/⌘ + 裸 Alt+↑/↓"扩为含裸 Alt 域四键（mac ⌘⌥ 系本就走 control||meta 转发）；注意 Linux Chromium 网页 accesskey 修饰键即 Alt+字母，转发+消费会覆盖页面 accesskey（罕见使用，接受并记录）
- fcitx5：`isComposing` 守卫已有（分发入口），Alt 组合非 IME 域
- Electron 默认菜单无 Alt+字母加速键/助记键（labels 无 `&` 前缀，autoHideMenuBar 下亦无 mnemonics 触发路径）

## 1. 快捷键表

| 键 | 动作 |
|---|---|
| Ctrl+T | 新建 Tab = `showGuidePage()`（与 Tab 栏 "+" 同路径） |
| **Alt+O（mac ⌘⌥O）** | 打开项目选择器（与左栏 "+" 同路径 = `openProjectPicker()`；**2026-09-06 自 Ctrl+O 迁移**，Ctrl+O 释放放行，§0.2；picker 开着时重复按下仅消费不动作——现由 §1.2 overlay 闸门统一实现，"防 overlay 计数失衡"语义不变） |
| **Alt+C（mac ⌘⌥C）** | 关闭**当前激活 entry**（普通项目或 global 目录，§1.2） |
| **Alt+N（mac ⌘⌥N）** | 当前项目下**新建 worktree**（§1.2） |
| **Alt+⌫（mac ⌘⌥⌫）** | 删除**当前作用域 worktree**，二次确认（§1.2 + §4.1；键位选型见 §0.2——⌘⌥D 系统占用弃用） |
| Ctrl+W | 关闭激活 Tab；**无激活 Tab 时仅消费不动作**（放行会命中默认菜单关窗，见下注）；chat Tab 流式中 / 终端运行中先二次确认——应用内 ConfirmDialog（`store.pendingTabClose`，**2026-09-11 替换原生 confirm**），chat 确认后 abort+归档；**overlay 遮挡时仅消费不动作**（§1.2 闸门，非阻塞弹窗化后必拦）——与 Tab 栏关闭按钮**同一代码路径**（§4 tab-actions） |
| Ctrl+Shift+T | 恢复当前作用域内上一个关闭的 Tab（§2 关闭栈；不跨项目/worktree——2026-10-12 修订） |
| **F5（仅非 mac，2026-09-19 增）** | 刷新激活浏览器 Tab（与浏览器 Tab 工具条刷新钮同路径：`browserViewIdFor` → `browserReload`）；仅 browser kind 动作，其余视图/无 viewId 放行（未映射组合语义）；**页面 F5 语义（review 2026-09-19 澄清）**：按键不吞、页面仍收到 F5，但应用侧刷新无条件触发——页面 `preventDefault` 无法抑制（before-input-event 转发/分发先于页面意愿可知，与 Chrome 页面可拦 F5 相反，接受的取舍）；**overlay 遮挡时仅消费不动作**（§1.2 闸门）；无修饰键限定——Ctrl+F5 硬刷新 / Shift+F5 不做（Keep Lean）；**mac 不绑**：⌘R 惯例且已可用——未消费的 ⌘R 回流 Electron 默认菜单 reload 加速键作用于聚焦 webContents（视图持焦刷视图、主窗持焦刷主窗 renderer）。浏览器视图持焦时经转发入同一分发（转发过滤扩裸 F5，非 mac；转发不消费按键，见 design-browser-tab §1.2）；主窗 renderer 持焦时 window keydown 入口 gate 对裸 F5 单键放行进分发 |
| Ctrl+1 / Ctrl+2 / Ctrl+3（**仅引导页**，2026-09-06 增，§1.1） | 分别开 diff / 终端 / 网页 Tab（与引导页磁贴点击同路径、同禁用态）；Ctrl 按住期间磁贴右上角显示对应数字角标 |
| Ctrl+4（**仅引导页**，2027-01-02 增，§1.1） | 开当前作用域留言板 Tab（design-board §2.6；与磁贴点击同路径，幂等）；**available 门控**——插件不可用/未知时磁贴不渲染、快捷键不动作（S15）；角标同机制 |
| Ctrl+N / Ctrl+A / Ctrl+Y（**仅会话页授权卡**，2026-09-28 增，§1.1b） | 拒绝 / 总是允许 / 允许一次（与卡片按钮同路径同禁用态；**卡存在且展开期间三键焦点无关恒为卡动作**——2026-10-07 修订撤销 A/Y 文本域让行，§1.1b）；Ctrl 按住期间按钮显示键位角标 |
| Ctrl+1..9 / Ctrl+0 / Ctrl+Enter（**仅会话页问题卡**，2026-09-28 增，§1.1b） | 切换选中选项 / 拒绝 / 下一步（末步提交）；角标同上（Enter 显示 "↵"） |
| Ctrl+Tab / Ctrl+PageDown | 下一个可见 Tab（作用域内循环；Shift 反转方向；**仅非 macOS**）。终端聚焦时 Ctrl+Tab 亦生效（2026-09-10 修订，见 §5 终端注）；Ctrl+PgUp/PgDn 在终端内仍归 pty |
| Ctrl+Shift+Tab / Ctrl+PageUp | 上一个可见 Tab（循环；Shift+PgUp/PgDn 同样反转；**仅非 macOS**）。终端聚焦时 Ctrl+Shift+Tab 亦生效（同上） |
| ⌘⌥→ / ⌘⌥←（macOS） | 下/上一个可见 Tab（2026-09-03 修订：macOS 浏览器惯例主键；⌘Tab/⌘⇧Tab 是系统应用切换器，永远到不了应用） |
| ⌘⇧] / ⌘⇧[（macOS） | 下/上一个可见 Tab（浏览器惯例别名；**按 code 匹配** `BracketRight`/`BracketLeft`——US 布局 shift+[ 的 key 是 `"{"`，code 布局无关。浏览器视图转发载荷因此增加 `code` 字段） |
| Alt+↓ / Alt+↑（mac ⌘⌥↓ / ⌘⌥↑） | 左栏项目/工作区行**预览-提交**遍历（§3，循环）：按下修饰键左栏显光标，↑/↓ 只移动光标不切换，松开修饰键一次切换到光标行；鼠标点击切换行为不变。2026-09-06 修订（原逐按立即切换），同日归入 Alt 域（§0.1）。键位沿革：2026-09-04 替换原 `Ctrl+Alt+↑/↓`——GNOME/KDE 合成器抢作工作区切换（Wayland 下应用收不到，gsettings `switch-to-workspace-up/down` 实测），`Ctrl+Alt+Shift+↑/↓` 亦被 GNOME `move-to-workspace` 占用；mac 不用裸 ⌥↑/↓（NSText 段落首/尾移动惯例，劫持破坏输入框打字），维持 ⌘⌥↑/↓ |
| Ctrl+B（mac ⌘B） | 收起/展开**左栏**（翻转，与标题栏开关同路径 `toggleLeftPanel()`；2026-09-04 修订替换原 Ctrl+[） |
| Ctrl+Alt+B（mac ⌥⌘B） | 收起/展开**右栏**（翻转，`toggleRightPanel()`；替换原 Ctrl+]） |

- 注册：Shell 内 `useShortcuts()`，window keydown（bubble）；`e.isComposing` 守卫（fcitx5）；已 preventDefault 的事件不再处理
- **无激活 Tab 的 Ctrl+W 也消费**（2026-08-29 修订，推翻原"无加速键冲突"断言）：Electron 默认菜单并未因 autoHideMenuBar 消失，其 role:close 的 Ctrl+W 加速键对 **renderer 未消费**的按键生效（Chromium 对 renderer 未处理的键回调 `HandleKeyboardEvent` 触发加速键）——实测无 Tab 时 Ctrl+W 直接把窗口关掉。故 dispatch 对无激活 Tab 的 Ctrl+W 返回"已消费"（preventDefault、不动作）；其余未映射组合仍放行。Ctrl+数字跳转不做（用户决策，系统/输入法易冲突）。**浏览器/PDF 视图持焦时同一漏洞（2026-09-19 修复）**：renderer 的 window keydown 不可达、preventDefault 失效——view 的 before-input-event 转发只驱动关 Tab 动作不消费按键，未消费键回流命中 Window>Close 加速键，Ctrl+W 伴随整窗关闭（本地 file:// 页面实测复现）。修复在 view 的 before-input-event 吞 Ctrl/⌘+W（design-browser-tab §1.2，判定抽 `src/main/tab-close-shortcut.ts`），与"无激活 Tab 也吞"同为"禁用而非放行"语义；**同日 review 修订：dispatch 的 W 分支改按 code `KeyW` 匹配 + key 字面双保险（KeyB 先例）**——原仅按 key 匹配，非拉丁布局（俄语等物理 KeyW 上报本地字符）时主窗口路径同样不消费、放行回流同一加速键关窗
- 修饰键判定以 ctrlKey 为准（macOS 开发态 Cmd 亦生效——metaKey 等价 Ctrl，成本零）；Alt 系进分发的组合 = 方向键 + O/C/N/⌫（§0.1 修订），其余 Alt+字母仍页面/输入框自用；Alt+↑/↓ 与 AltGr 的组合风险仅限"AltGr+方向键产生字符"的场景，不存在（方向键非字符键）
- **macOS 切 Tab 仅惯例键**（2026-09-03 修订 + 2026-09-04 用户决策，`window.desktop.platform === "darwin"`）：darwin 只绑 ⌘⌥←/→ 与 ⌘⇧[/]，**Ctrl+Tab / ⌘PgUp/PgDn 不绑定**——mac 下切 Tab 不留非惯例组合；linux 上 Ctrl+Alt+←/→ 是 GNOME/KDE 工作区切换（不可占用），Ctrl+Shift+[/] 维持原放行语义；macOS 上 ⌘⌥↑/↓（作用域遍历）与 ⌘⌥←/→（切 Tab）按轴分工，与浏览器惯例一致
- **面板开关键冲突核查结论**（2026-09-04 修订：全平台统一 VS Code 系 `Ctrl+B` / `Ctrl+Alt+B`，替换原 `Ctrl+[/]`——mac ⌘[ 是浏览器后退惯例且 BrowserView 内与面板开关双触发，⌘B/⌥⌘B 无此冲突；原"欧陆 AltGr 产生 `[` 上报 ctrl+alt"的误触顾虑对新键不成立，B 无常见 AltGr 字符映射，VS Code 同绑定先例）：Electron 默认菜单加速键无 `B` 系（无 Ctrl+W 式放行风险）；Chromium 在 Linux/Win/mac 均无 Ctrl+B/⌘B 绑定（富文本编辑器的加粗是页面内行为）；**按 code `KeyB` 匹配**——mac ⌥B 的 key 是 `"∫"`（Option 产特殊字符），key 不可靠，code 布局无关；code-view 只装 searchKeymap 无 defaultKeymap，无 Mod-B 冲突。**终端 Tab 聚焦时 xterm 在 textarea capture 监听器内 `cancel(e, force)` → preventDefault+stopPropagation 抢先消费 Ctrl+B（STX 0x02 归 pty，readline backward-char）**，事件到不了 window 分发——快捷键在终端内不生效，与 Ctrl+T/W 同行为，属预期而非缺陷，且保住了终端用户习惯。**例外——Tab 切换系（2026-09-10 修订，design-terminal-tab §1.4）**：非 mac 的 Ctrl+Tab / Ctrl+Shift+Tab 在终端聚焦时**释放生效**（xterm 对 Tab 类忽略 ctrl 修饰——Ctrl+Tab 发 `\t`、Ctrl+Shift+Tab 发 `CSI Z`，与裸 Tab / Shift+Tab 字节相同，CLI 无法感知，且无主流 CLI 绑定 Ctrl+Tab，释放零损失；排除 Ctrl+Alt+Tab——非本表 Tab 分支）；Ctrl+W（readline backward-kill-word、vim 窗口前缀、nano 搜索、emacs kill-region，且关终端 Tab 即销毁 pty 误按代价过高）、Ctrl+T/B 及 Ctrl+PgUp/PgDn 维持归 pty；mac 无 Ctrl+Tab 系绑定，不涉及

### 1.1 引导页磁贴快捷键（2026-09-06 增）

- **作用域 = 引导页存活期**：监听（window keydown/keyup/blur）挂 `GuidePage` 组件内，随页面挂载/卸载——**不经全局 `useShortcuts` 分发**（Ctrl+数字对全局仍是未映射组合，§5"跳 Tab 不做"决策不变；此为引导页局部开入口动作，非按序号切 Tab）
- **动作与磁贴一致**：Ctrl+1 → `openDiffTab()`、Ctrl+2 → `openTerminalTab()`、Ctrl+3 → `openNewBrowserTab()`（每次新开空白网页 Tab，不去重——2026-09-15 修订，原 `openBrowserTab("about:blank")` 复用首 Tab 见 design-browser-tab §1.3），与磁贴点击同路径、**同禁用态**（无 activeProfile 时 2/3 不动作；browser shim 平台 3 不动作）。**2027-01-02 增 Ctrl+4 → `openBoardTab()`**（design-board §2.6）：开/激活当前作用域留言板 Tab（幂等）；门控 = `boardAvailabilityNow === "available"`（磁贴 available 时才渲染，unavailable/unknown 快捷键同样不动作，S15）
- **角标提示**：Ctrl（或 macOS Cmd，metaKey 等价惯例）按住期间三个磁贴右上角显示数字角标（`.btn-tile-badge`）；禁用磁贴不显示（快捷键同样不动作）。keyup Control/Meta 或窗口失焦清（失焦后 keyup 不再派发，不清会残留）。**按住态跟踪在模块级单例**（`ctrl-held.ts` 的 `useCtrlHeld`，2026-09-06 修复）：Ctrl+T 开引导页时页面在 keydown **之后**才挂载，按住的修饰键不再派发 keydown（无自动重复），组件内监听拿不到"已按住"初始态、角标不显示——跟踪器监听随模块加载常驻（keydown 用 capture，先于内层消费方，保持物理按住语义），`useCtrlHeld` 挂载时 lazy 读初始值 + 订阅后续变化
- **守卫**：`isComposing` 不触发（fcitx5）；已 preventDefault 的事件不处理（同全局 useShortcuts 约定，防未来内层组件消费后双触发）；Shift/Alt 组合不触发；`repeat` 不触发（终端每次调用新建 pty，按住不放不得连开）；按 code `Digit1/2/3/4` 匹配（布局无关）；消费即 preventDefault
- **键冲突核查**：Chromium 对 renderer 未消费的 Ctrl+数字无默认行为（Linux 桌面快捷键是合成器层，应用收不到不构成劫持）；输入区聚焦时 Ctrl+数字无文本语义，劫持无损

### 1.1b 会话页待处理卡片快捷键（2026-09-28 增）

> 用户需求：授权/问题卡可键盘应答，Ctrl 按住显键位提示（同引导页磁贴的角标 idiom）。移动端无硬件键盘，无同类先例（头部既有核查结论复用）。

- **作用域 = 待处理卡存活期**：监听（window keydown）挂 `PermissionCard` / `QuestionCard` 组件内，随卡片挂载/卸载；卡片仅在 ChatView（激活 chat Tab）内渲染——`{active?.kind === "chat" && <ChatView/>}` 条件渲染，切走即卸载，**天然仅会话页生效**，不经全局 useShortcuts 分发（同 §1.1 引导页磁贴先例）。授权/问题卡互斥渲染（授权优先），同屏至多一个监听。**专注模式抑制期间不渲染不响应（2026-10-18 增）**：专注稳态 ChatFooter/bg-task-slot 不渲染（design-focus-mode §6.1——卸载灭监听，防编辑键 Ctrl+A/Ctrl+Enter 被"恒为卡动作"劫持），"卡存在且展开"隐含"未被专注模式抑制"；开合动画窗（opening/closing ≤300ms）内监听随挂载短暂存活，接受的低概率窗口（design-focus-mode §6.4）
- **键位（与按钮点击同路径、同禁用态）**：
  - 授权卡：**Ctrl+N = 拒绝、Ctrl+A = 总是允许、Ctrl+Y = 允许一次**（动作首字母语义，NO/YES/ALWAYS 一般习惯；2026-09-28 同日自 Ctrl+1/2/3 改字母——用户决策，为语义与习惯而非让位数字域：两卡互斥渲染（授权优先），本无键位冲突）
  - 问题卡（v2 form 体系，M6a 起字段六型）：**Ctrl+1..9 = 切换选中选项**（radio 单选替换 / checkbox 增删，与点击同 toggle 语义；第 10+ 项无快捷键；**custom 字段末尾「其他」哨兵行与既有选项同权参与序号顺延——2026-10-29 增，T1**；**text/number 输入步无选项可切，放行**——2026-09-29 rebase 适配 v2 form 增）、**Ctrl+0 = 拒绝**（0 = 否定语义，与选项数字域相邻）、**Ctrl+Enter = 下一步/提交**（当前步未答不动作，同按钮禁用态——选项步未选恒禁、输入步 required 空禁/可空不禁；**选中「其他」自定义文本空同样不动作**；多字段步进；NumpadEnter 经 `e.key==="Enter"` 一并覆盖）
- **角标提示**：Ctrl（mac ⌘，metaKey 等价）按住期间按钮/选项行**右上角**显示键位角标（`.pending-key-badge`，同 §1.1 磁贴角标 idiom；Enter 显示 "↵"）——按住态跟踪复用 §1.1 的 ctrl-held 模块级单例（挂载晚于 keydown 的初始态问题已解）。回复中（replying，按钮禁用）/卡片收起不渲染（快捷键同样不动作，同引导页"禁用磁贴不显示角标"）。**字形纵向居中（2026-09-28 二修，review 反馈"文字相对角标边框靠上"）**：键位字符用 `--font-mono`（同 `.sc-kbd` 键位 chip 惯例）——headless Electron 像素实测（8× 放大 0.125px 分辨率、真实级联、dpr 1/1.25/1.5/2、X11/Wayland、zh-CN lang 均一致）：sans（system-ui）下 "1" 因字形自带旗+底脚 ink 高 9px（其余字形 8px），居中偏上 0.5px（上白隙 1px/下 2px，2:1 可感知）；mono 数字/字母 ink 高度均一，全字形居中偏差 0.00px。居中机制维持 flex + line-height:1（text-box-trim 实测在 flex 匿名项上无效、block 布局变体全部更差）。**例外 ↵（.enter 修饰类）**：mono 字体下该符号偏低 1.5–1.75px，保留 sans（偏差 ≤0.5px）。期间走过一次弯路：把角标改为宿主右缘垂直居中 + 选项行 20px 留位（用户否决——右上角放置本就符合预期），已回退
- **守卫**：`isComposing` 不触发（fcitx5）；已 preventDefault 的事件不处理（授权卡 2026-10-07 改 capture 层后正常时序下无更早内层，守卫保留为先注册 capture 监听的安全网；问题卡 bubble 层语义仍为内层消费优先）；Shift/Alt 组合不触发；repeat 不触发（checkbox 连按连切、重复提交）；**overlay 遮挡（overlayCount>0）不动作**（Alt 域/Ctrl+W 同闸门语义——ConfirmDialog 的 Enter=确认自带 stopPropagation 先于 window，闸门是遮罩下无动作的双保险）；卡片收起（collapsed）不动作（按钮不可见，角标亦不显示）
- **effect 不带依赖数组**（每次渲染重挂）：监听闭包恒新——`replying`/`collapsed`/`step` 等守卫不 stale（§1.1 修复教训的泛化：state 闭包过期会让"回复中不动作"守卫失效）
- **键冲突核查**：
  - **授权卡字母系（按 code 匹配 KeyN/KeyA/KeyY，布局无关）**：
    - **A/Y 恒为卡动作，撤销文本域让行（2026-10-07 修订，用户决策）**：卡存在且展开期间不管焦点在哪（composer 草稿/消息区/代码块 md-pre/卡片按钮/Tab 栏输入），Ctrl+A/Y 均为卡动作。依据：卡弹出时注意力上需优先处理它，此期间想全选草稿/redo 而无视卡的概率极低；角标显示本就无条件（ctrl-held 物理按住跟踪，不感知焦点），行为应与视觉提示对齐。原三层分层（消息区 onKeySelectAll 先行消费 / 文本域 isEditableTarget 让行 / 其余聚焦动作，2026-09-28）随修订整体废弃——焦点条件判定有缝隙（onKeySelectAll 对 md-pre 代码块例外放行不 preventDefault，卡在 bubble 层经 defaultPrevented 守卫缺口误接，"有时无法避让"即此），恒动作语义无此问题；`isEditableTarget` 删除
    - **监听挂 window capture 层（修订同日）**：消费时 `preventDefault` + `stopPropagation`——消息区 `onKeySelectAll` 在处理器内**同步落选区**（removeAllRanges/addRange，非默认动作），bubble 层事后 preventDefault 撤不掉已发生的选中，必须 capture 先行短路内层（onKeySelectAll/composer 均不复发）才能做到"恒为卡动作"；preventDefault 同时抑制原生全选/redo。卡收起/回复中/overlay 时不消费，既有全选/redo 语义照常
    - **N 无文本语义**（应用内无绑定——分发表 Alt+N 是另一和弦；§0.2 审计默认菜单 fileMenu 仅 Close/Quit，Linux 实测默认菜单无 Ctrl+N 加速键），输入框聚焦（会话页常态）照常动作
    - mac ⌘Y 无系统级绑定（Finder Quick Look 是应用内行为）
    - live 终端/浏览器 Tab：监听随 ChatView 卸载，不涉及（快捷键仅会话页，含盲应答不做）
  - **Ctrl+Enter 收窄输入框换行惯例**：聊天输入"修饰键+Enter = 换行"在问题卡存活期对 Ctrl+Enter 例外（window 冒泡层 preventDefault 抑制换行插入、触发提交）——Shift+Enter 换行不变。取舍：卡存活期的快捷应答价值高于罕见换行组合（Enter 发送、Shift+Enter 换行是文档化键位，Ctrl+Enter 非宣传键）
  - **Ctrl+0**：Chromium/Electron 默认菜单 zoomReset 加速键——卡存活期被消费（preventDefault 后加速键不触发，同 Ctrl+W"禁用而非放行"语义）；无卡时维持默认（缩放语义不劫持）
  - Ctrl+数字在文本域无字符产出（§1.1 已核查），输入框聚焦（会话页常态）时劫持无损打字
- **子会话（subagent）路由**：授权/问题请求挂子会话 ID 时并入父会话底部面板（design-subagent-status §D6），快捷键对呈现中的卡同样生效（动作走请求自带 sessionID，不改路径）

### 1.2 Alt 系 = 项目/worktree 域（2026-09-06 增）

**overlay 闸门（统一）**：`store.overlayCount > 0`（任意弹窗遮挡：项目选择器/设置/确认/图片放大等）时 Alt+O/C/N/⌫ **仅消费不动作**——统一复现原"picker 已开仅消费"语义（openProjectPicker 的已开短路仍在 action 内，双保险防 overlay 计数失衡），并把遮罩下触发作用域变更/破坏性动作的竞态一并关死（快捷键在弹窗底下改项目作用域，用户看不见却已生效）；Alt+↑/↓ 维持不闸（纯作用域移动、非破坏性，2026-09-04 既有行为，不改）

- **Alt+O**：`openProjectPicker()`——与左栏 "+" 同路径，无新语义
- **Alt+C**：关闭**当前激活 entry**——激活 entry 推导：普通项目 `currentProject.id`、global 项目 `global\0<当前作用域目录>`（与 §3 平铺序列的当前行判定同源）；普通项目走 `closeEntry(projectId)`（= closeProject：清该项目 Tab/记忆/运行中 pty，纯客户端状态无 server 副作用，重开走 REST 快照——AGENTS 锁定语义），global 目录走 `closeEntry("global\0<dir>")`；**单 entry 不动作**（与左栏单 entry 隐藏关闭按钮的"最后一个不关"语义对齐，判定与左栏 entries 视图同源）；无二次确认（非破坏性，可随时重开）
- **Alt+N**：`createWorkspace(当前项目)`——name 省略由 server 生成随机 slug，成功后默认切换到新 worktree（isCurrent 路径，左栏 "+" 按钮同 action）；global 项目/未连接不动作（createWorkspace 内置兜底返回）；无二次确认（非破坏性）
- **Alt+⌫**：目标 = **当前作用域的 worktree**（`currentWorkspace != null` 时才有目标；项目根作用域/global/未连接不动作；目标删除中 `isWorkspaceDeleting` 不动作——重入兜底）；经 store `requestWorktreeDelete()` 弹确认弹窗（§4.1），确认后走 `removeWorkspace` 非阻塞删除（与左栏工作区行删除钮同一 action、同一"行禁用 + loading"展示）
- 分发实现：code 匹配 KeyO/KeyC/KeyN/Backspace；非 mac `alt && !ctrl && !meta`，mac `ctrl && alt`（§0.2 判定依据）；`useShortcuts` 入口守卫从 altArrow 扩为 altCombo（四键 + 方向键）；IME `isComposing` 守卫不变

## 2. 关闭栈与恢复

```ts
interface ClosedTabEntry { kind: TabKind; key: string; projectId: string; directory: string; title: string }
private closedTabs: ClosedTabEntry[] = []   // push 尾 / pop 尾，上限 20（满则弃最旧）
```

- **入栈 = 仅用户主动关闭**：`closeChatTab` 成功路径（归档成功 / 会话已消失）与 `closeTab(key, { pushClosed: true })`（非 chat 的 UI/快捷键路径）。卸载路径（关项目/删工作区/死会话收敛/session.deleted）不传 pushClosed，不入栈——恢复一个所属项目已关闭的 Tab 没有落点
- **恢复**（`restoreClosedTab()`，**2026-10-12 修订：作用域内恢复**）：自栈顶向下找第一个 `directory` = 当前作用域的条目恢复，直到成功或栈中再无当前作用域条目。**不跨项目/worktree 切换**——原跨作用域落点判定（§2.1 旧版 ensureScopeFor）废弃：Ctrl+Shift+T 的心智是「作用域内撤销关闭」，隐式切走项目/worktree 反直觉（切作用域是显式动作，Alt+↑/↓ 或左栏点击）。跨作用域条目**跳过保留**在栈中（切回该作用域后仍可按序恢复）；当前作用域内不可恢复的条目（会话已删）弹出丢弃：
  - `chat`：会话存在 → `openChatTab`（自带取消归档，与"打开 Tab = 取消归档"锁定语义对称）；会话已删除 → 弹出丢弃继续
  - `file` / `diff`：`openFileTab(path)` / `openDiffTab()`（diff 每作用域单 Tab，openDiffTab 复用）
  - `terminal`：当前作用域新建 pty（原 pty 已随关 Tab 销毁，spec #2）
  - `browser`：按关闭时当前页 URL 重开
- 纯内存不持久化（重启场景由 Tab 记忆覆盖）

### 2.1 作用域匹配与栈保留（2026-10-12 修订）

原「跨作用域恢复的落点判定（ensureScopeFor）」整体废弃——恢复不再触发任何作用域切换（`setCurrentWorkspace` / `openEntry` / `setCurrentProject` 均不经此路径）。现行为：

1. 匹配 = 条目 `directory` 与当前作用域 `scopeDirectory()`（项目根或 worktree）**精确相等**；同项目跨 worktree 的条目同样不匹配（跨项目/worktree 均不恢复）
2. 不匹配条目**留在栈中**不弹出：切回该作用域（显式切换）后 Ctrl+Shift+T 可继续恢复该作用域的关闭序列；栈上限 20 全局共享，跨作用域残留条目随新关闭被挤出
3. 已删会话/已关项目的条目不再主动清扫（只在成为当前作用域条目且不可恢复时丢弃）——所属作用域无法再激活时静默残留至挤出，无害（纯内存、有上限）

## 3. Alt+↑/↓（mac ⌘⌥↑/↓）作用域遍历——预览-提交模型

> 键位沿革：2026-09-04 原 `Ctrl+Alt+↑/↓` 在 GNOME/KDE 被合成器抢作工作区切换（Wayland 下应用收不到 keydown，等价绑定不存在），`Ctrl+Alt+Shift+↑/↓` 亦被 GNOME `move-to-workspace` 占用——改绑裸 `Alt+↑/↓`（GNOME/KDE/Chromium/CodeMirror/fcitx5 均无占用；live 终端照旧归 pty 属既定语义，断开终端经 deadRelease 释放，见 design-terminal-tab §1.4）；mac 维持 `⌘⌥↑/↓`（裸 ⌥↑/↓ 是 NSText 段落移动惯例）。浏览器 Tab 聚焦时的转发过滤（browser-views.ts）相应从"仅 Ctrl/⌘"扩为"Ctrl/⌘ + 裸 Alt+↑/↓"。2026-09-06 归入 Alt 域（§0.1）。
>
> 2026-09-06 修订（预览-提交，用户决策）：按下修饰键左栏即时显示光标，↑/↓ 只移动光标**不切换**，松开修饰键才一次切换到光标行——替代原"逐按立即切换 + design-tab-memory §21 连按防抖"。中间作用域按构造消除（预览期零切换零请求，连 §20 的 latest-wins 断路都不需要），且光标提供明确的"将切换到哪"预览；§21 机制（`SCOPE_CYCLE_WINDOW_MS` 防抖窗口）随之移除。鼠标点击切换行为不变。

- **状态机**（store `scopePreview`；行**描述符**而非下标——拖拽重排/快照刷新中列表变化不失位）：
  - **begin**（按下修饰键）：`beginScopePreview()` 光标落当前行；已在预览中 no-op（第二个 Alt 键 keydown 不复位光标）。非 mac 进入条件 = 裸 Alt keydown 且无 Ctrl/⌘（Ctrl+Alt+B 等组合不显光标）；mac = ⌘⌥ 弦凑齐（任一后到修饰键的 keydown 触发，用户按压顺序不定）。当前行瞬态消失（作用域行刚消失）时光标不落（null，无高亮），首步 move 按虚拟边界起步
  - **move**（Alt+↑/↓，经 §1 分发表）：`moveScopePreview(dir)` 只移动光标并 emit——**零切换零请求**（无文件树重置/Tab 恢复/快照）。从预览行起步；预览未落退回当前行；两者皆失按虚拟边界起步（dir=1 落首行、dir=-1 落末行，与原单步语义一致）。未 begin 直接 move 亦合法（等价 begin+move，浏览器视图转发丢 begin 时兜底）
  - **commit**（松开修饰键）：`commitScopePreview()` 一次切换到光标行并清预览。no-op 条件：未预览 / 未移动（光标 = 当前行）/ 光标行已消失（关项目/删工作区竞态）；当前行瞬态消失**不算**（光标行有效即用户明确所指）。激活复用侧栏点击语义：entry → `openEntry`；工作区行 → 当前项目 `setCurrentWorkspace`、跨项目 `setCurrentProject`（一步直达）
  - **cancel**：鼠标等其他作用域操作介入（`openEntry`/`openProject`/`setCurrentWorkspace`/`closeEntry`/`closeProject` 入口先 `cancelScopePreview()`）作废预览不切换；窗口失焦同样作废——Alt+Tab/⌘Tab 被合成器抢走后 keyup 不再来，不清高亮残留
- **提交键**：非 mac = Alt keyup；mac = ⌘ 或 ⌥ 任一 keyup（弦解散即提交）。commit 入口恒开，store 侧无预览时 no-op
- **平铺序列** = 左栏显示顺序：每个 `openedEntries` 行 +（普通项目）其 `workspacesOfProject` 行；删除中（`deletingWorkspaces`，清理中行禁用，design-layout §工作区行）的工作区行排除——与左栏点击禁用同口径，光标不落、提交不达（行进入删除态后光标行消失走既有 no-op 分支）；序列空 no-op
- **侧栏渲染**：光标行 `.tree-row.scope-cursor`（highest + 8% primary 淡染——"待提交"信号，与 hover（high）、active（highest + 4% on-surface）区分；仍背景单信号无描边环，2026-08-24 idiom），`scrollIntoView({block:"nearest"})` 跟随移出视口的光标
- **监听挂点**：`useShortcuts` 内 window keydown（begin）/ keyup（commit）/ blur（cancel），与分发同 effect。浏览器 Tab 聚焦时的转发（browser-views.ts）相应扩展：keyDown 增裸 Alt、新增 keyUp 转发（仅 Alt/Meta/Control），载荷加 `up` 字段区分；**顶层窗口失焦经 main 补发**（`browser:window-blur`）——视图持焦时 renderer 的 window 已是 blur 态，应用失活（Alt+Tab 被合成器抢走、keyup 不再来）无 DOM blur 事件可听，cancel 信号缺失会残留高亮。不用视图自身 webContents 的 blur——焦点回宿主 UI（点侧栏）时也触发，该路径宿主 keyup 监听正常接管，cancel 会误杀按住中的预览
- **已知边界**：live 终端内 Alt+↑/↓ 归 pty（既定语义，design-terminal-tab §1.4）——裸 Alt keydown/keyup 本就冒泡，光标显示但不移动、松开 no-op，属预期；mac ⌥⌘B（右栏开关）与遍历弦同修饰组合，按住期间光标短暂可见（B keyup 不触发提交，无害瞬态）

## 4. 用户关闭路径的收敛（tab-actions）

`closeTabInteractive(store, tab)`（模块 `src/renderer/src/components/tab-actions.ts`）：chat 流式中 / 终端运行中置位 `store.pendingTabClose` 挂**应用内 ConfirmDialog**（**2026-09-11 替换原生 confirm**——原生阻塞式改非阻塞后，Ctrl+W 由 §1.2 overlay 闸门协调、Tab 栏 X 钮被遮罩盖住，二者均无重入风险；确认回调 `confirmTabClose` **届时重估**流式/运行态再关——弹窗期间流式可能已结束、pty 可能已退出，Tab 已被关则 no-op；取消 `cancelTabClose`）；其余直接关闭（chat 非流式 `closeChatTab`、终端非运行 `closeTerminalTab`、browser/file/diff `closeTab(key, { pushClosed: true })`）。Tab 栏关闭按钮与 Ctrl+W 共用，语义单一来源（原 Tab 栏内联逻辑迁出）；**终端断开/错误态的 Ctrl+D 亦经此单一路径**（2026-09-22 增，design-terminal-tab §1.4——live 态 Ctrl+D 是 EOF 归 pty，不经此）。

### 4.1 确认弹窗键：Enter 确认 / Esc 取消（2026-09-06 增）

> 用户决策 2026-09-06：删除 worktree 的二次确认（Alt+⌫ 入口）增加键盘操作——回车确认、Esc 取消。实现为 **ConfirmDialog 通用增强**，受益面覆盖全部确认弹窗（删除 worktree、设置页 provider key 删除；2026-09-11 起关流式 chat Tab、关运行中终端 Tab、回滚 busy 确认加入——原生 `confirm()` 全部替换为 ConfirmDialog，仓库内不再有系统确认弹窗），键位一致。

- **Enter = 确认**（调 handleConfirm）、**Esc = 取消**（既有行为）；`loading` 中两者均不动作（防重复提交/误关）
- Enter 需 **preventDefault + stopPropagation**：打开即聚焦的是取消钮（danger 弹窗的安全默认，同 OpenWithDialog 的 focus-on-mount），原生行为下 Enter 会点击聚焦钮 = 取消——dialog 容器 onKeyDown 先行拦截改道确认；stopPropagation 防嵌套宿主弹窗（设置的 provider 删除确认嵌在设置弹窗内，Esc 既有同处理）
- 侧栏工作区删除确认的状态从 sidebar 组件本地 `pendingDelete` **上提 store**（`pendingWorktreeDelete` + `requestWorktreeDelete/cancelWorktreeDelete`）——左栏删除钮与 Alt+⌫ 快捷键共用同一弹窗状态与路径，防两份入口漂移
- **脏态预检替代 forceRequired 二次弹窗**（2026-10-12 修订，参考官方 GUI `DialogDeleteWorkspace`）：原 M5 方案（首发 `force=false`，吃 400 WorktreeError{forceRequired} 后同一弹窗切"强制删除"文案再确认）被**上游缺陷击穿**——server 判别 `forceRequired` 的正则只匹配英文 git stderr，中文 locale 恒 false（活体核实），二次弹窗永不触发。改为：`requestWorktreeDelete` 挂弹窗同时**非阻塞预检** `GET /api/vcs/status?location[directory]=`（实测 p50 < 100ms，300 脏文件 88ms），结果只驱动弹窗状态行（checking→clean/dirty/error 四态文案，dirty 危险色 + 插值文件数），**不阻塞确认**；确认即删除，**恒 `force=true`**。预检返回时弹窗已换目标/关闭则丢弃（防旧结果闪态）；取消/删除终结清位

## 5. 不做的事

- Ctrl+数字跳转 Tab（按序号切 Tab；用户决策不做，系统/输入法易冲突）——与 §1.1 引导页 Ctrl+1/2/3 开入口不冲突：后者是引导页局部动作且页面存活期绑定，不引入全局 Ctrl+数字语义
- ~~Ctrl+B（用户决策不做）~~（2026-09-04 反转原决策：全平台统一 VS Code 系面板开关键 Ctrl+B / Ctrl+Alt+B，见 §1 修订）
- MRU 切换顺序（Ctrl+Tab 用线性循环；浏览器 MRU 依赖"最近使用"栈，复杂度不值）
- 快捷键自定义/冲突检测 UI
- 关闭栈持久化
- 设置页快捷键列表的逐视图穷举（只收用户可感知的局部键：Enter 系/搜索/终端复制粘贴/Esc，见 §8；各弹窗内 ↑/↓/Enter 选择属通用 UI 惯例不列——§4.1 的确认弹窗 Enter/Esc 属用户明确决策的键位，在「输入与视图」组随 Esc 行标注）
- **Ctrl+O 不保留为别名**（2026-09-06 用户决策：迁移即移除，打开项目唯一键位 Alt+O，防双键位语义漂移；放行安全性核查见 §0.2）
- **Alt+D 弃用**（mac ⌘⌥D 是系统"显示/隐藏 Dock"，§0.2——删除键定 ⌘⌥⌫）

## 6. 涉及文件

| 文件 | 变更 |
|---|---|
| `src/renderer/src/store/app-store.ts` | `closedTabs` + `restoreClosedTab`（作用域内恢复，2026-10-12 修订——原 `ensureScopeFor` 移除）；`closeTab` pushClosed 选项；`closeChatTab` 入栈；`cycleTab(dir)`；`scopePreview` + begin/move/commit/cancelScopePreview + `scopeNavRows`/`currentScopeRow`/`activateScopeRow`（§3 修订，原 `cycleScopeEntry` 移除）；Alt 域（§1.2/§4.1）：`pendingWorktreeDelete` + `requestWorktreeDelete`（vcsStatus 预检，2026-10-12）/`cancelWorktreeDelete` + `closeActiveEntry`（激活 entry 推导/单 entry 判定，与左栏 entries 视图同源） |
| `src/renderer/src/components/shortcuts.ts` | `useShortcuts()`（window keydown 分发表 + keyup/blur 预览-提交监听）；dispatch 增 Alt 域四键（code 匹配/平台判定/overlay 闸门/repeat 守卫）+ 移除 Ctrl+O；入口守卫 altArrow → altCombo；SHORTCUT_GROUPS 更新（§8） |
| `src/renderer/src/components/tab-actions.ts` | 新：`closeTabInteractive` |
| `src/renderer/src/components/sidebar.tsx` | 光标行 `.scope-cursor` + `data-scope-cursor`（scrollIntoView 跟随）；工作区删除确认上提 store（删除钮与 Alt+⌫ 同路径，§4.1） |
| `src/renderer/src/components/confirm-dialog.tsx` | Enter 确认（loading 守卫 + preventDefault/stopPropagation，§4.1） |
| `src/main/browser-views.ts` / `src/shared/ipc.ts` / `src/preload/index.ts` | 转发扩展（2026-09-06）：keyDown 增裸 Alt（Alt+↑/↓ 与 Alt 域四键 O/C/N/⌫，载荷含 `isAutoRepeat`）、新增 Alt/Meta/Control keyUp（载荷 `up` 字段）、顶层失焦 `browser:window-blur` 补发 |
| `src/renderer/src/components/terminal-view.tsx` | deadRelease 释放集扩 Alt 域四键（live 终端仍归 pty，§0.2；copy/paste 例外须带 Ctrl/⌘ 修饰——裸 Alt+C 不被 KeyC 误吞） |
| `src/renderer/src/i18n/index.ts` | §8 行 action 复用 `scOpenProject` / `closeProject` / `newWorkspace` / `deleteWorkspace` / `scCycleScope`（缺则补） |
| `src/renderer/src/app.tsx` | Shell 挂 `useShortcuts()` |
| `src/renderer/src/components/workspace.tsx` | Tab 关闭按钮改经 tab-actions；§1.1 引导页磁贴快捷键 + 角标（Ctrl+1/2/3 监听在 GuidePage 内；Ctrl 按住态跟踪在 ctrl-held.ts 单例）；**§1.1b（2026-09-28）PermissionCard/QuestionCard 卡内 keydown 监听 + `.pending-key-badge` 角标（export 供测试）** |
| `src/renderer/src/components/ctrl-held.ts` | Ctrl 按住态模块级单例跟踪 + `useCtrlHeld`（2026-09-06 修复：挂载晚于 keydown 的初始态） |
| `src/renderer/src/styles/app.css` | `.tree-row.scope-cursor`（§3 修订）；§1.1 `.btn-tile` relative + `.btn-tile-badge` |
| `docs/spec/spec-v0.4.md` | 新增 #7（Alt 系重构范围行）+ 验收口径行；#6 设置页快捷键列表行同步 Alt 系键位（spec-v0.3 不回溯修订——Ctrl+O 随 v0.3 发布，v0.4 替换） |
| 测试 | store（关闭栈入/弹/作用域内恢复与跨作用域跳过保留/上限、cycleTab 循环、scopePreview 预览-提交/环游/no-op/作废/虚拟边界、Alt 域 requestWorktreeDelete/closeActiveEntry）；shortcuts（分发表 + begin/commit/cancel + 转发 up + Alt 域四键/overlay 闸门/code 匹配/AltGr 排除/Ctrl+O 移除/Ctrl+W 流式挂 pendingTabClose + overlay 闸门）；confirm-dialog（Enter/Esc）；terminal-view（live 归 pty/dead 释放/copy 例外修饰守卫）；workspace-guide（§1.1 分发/禁用态/角标/卸载）；**workspace-pending-shortcuts（§1.1b：两卡键位分发/守卫（Shift/Alt/repeat/IME/已消费/回复中/收起/overlay/A 与 Y 焦点无关恒动作——capture 短路内层）/角标含 ↵ 与 0/卸载）** |

## 7. 验收

- spec-v0.3 #2 验收行全过：Ctrl+T/W/Tab/Shift+Tab/PgUp/PgDn、Ctrl+Shift+T 依次恢复（chat 取消归档、已删会话跳过）、Alt+↑/↓（mac ⌘⌥↑/↓）预览-提交（按下显光标、↑/↓ 循环移动不切换、松开一次切到光标行；未移动/光标行消失 no-op；鼠标介入作废、点击切换不变）
- Alt+O/C/N/⌫ 全链路（v0.4 #7）：聊天输入/引导页/文件/diff 视图聚焦时动作正确；**live 终端内不生效**（xterm 消费属预期）、**dead 终端生效**（deadRelease 释放）；**浏览器 Tab 内生效**（before-input-event 转发）
- Alt+⌫：项目根作用域/global/未连接不动作；确认弹窗 **Enter 确认**（非阻塞删除、左栏行禁用 + loading，同按钮路径）、**Esc 取消**；loading 中两键无效
- Alt+C：关闭激活 entry（含 global 目录 entry）；单 entry 不动作；弹窗遮挡时 Alt+O/C/N/⌫ 仅消费不动作
- Alt+N：当前项目新建（随机 slug）并切换到新 worktree；global 不动作
- Ctrl+O 放行无副作用（Electron 默认菜单无该加速键，§0.2）
- §1.1：引导页 Ctrl+1/2/3 开 diff/终端/网页 Tab（禁用态不动作）；Ctrl 按住三磁贴显数字角标、松开/失焦消失；离开引导页后按键无动作
- §1.1b：会话页授权卡 Ctrl+N/A/Y → 拒绝/总是允许/允许一次（preventDefault，与按钮点击同响应；**卡存在且展开期间三键焦点无关恒动作**——2026-10-07 修订撤销 A/Y 文本域让行，capture 层 stopPropagation 短路内层）；问题卡 Ctrl+1..9 切换选项（radio 排他/checkbox 增删；v2 form 输入步放行）、Ctrl+0 拒绝、Ctrl+Enter 下一步/末步提交（当前步未答不动作）；回复中/收起/overlay 遮挡不动作；Ctrl 按住按钮与选项显角标（禁用/收起不显，Enter 显示 "↵"）、松开/失焦消失；离开会话页（切 Tab/关 Tab）按键无动作；输入框聚焦时三键照常动作（全选/redo 语义在卡存活期让位，卡收起/无卡即恢复）
- `npm run test` / `typecheck` / `build` 全绿

## 8. 设置页快捷键列表（2026-09-06）

> 可发现性补齐：快捷键体系已成型但无应用内入口，新用户无从得知。设置弹窗「快捷键」页签（现有四页签后追加）。移动端无硬件键盘（头部已述），无同类先例可参考。

- **数据源单一**：渲染数据 `SHORTCUT_GROUPS` 定义在 `shortcuts.ts`（与 `dispatch` 同文件维护，防表-码漂移）；行结构 `{ keys, macKeys?, action(i18n key), only?: "mac" | "non-mac" }`，" / " 分隔的等效键拆独立 chip
- **平台分支渲染**：`window.desktop.platform === "darwin"` 时显示 `macKeys`（缺省回退 `keys`）；`only` 行互斥——mac 切 Tab 惯例键（⌘⌥←/→、⌘⇧[/]）与非 mac Ctrl+Tab/PgUp/PgDn 系各只在本平台展示，与 §1 分发表绑定语义一致
- **范围**：全局组 = §1 表全量（2026-09-06 更新：Ctrl+O 行改 Alt+O / ⌘⌥O，新增 Alt+C 关闭项目、Alt+N 新建工作区、Alt+⌫ 删除工作树行）；「输入与视图」组收分发之外的局部键——Enter/Shift+Enter（聊天输入）、Ctrl+F（code-view CodeMirror searchKeymap + 页面内查找条 design-find-in-page，2026-09-09 起两行分列：文件内查找/页面内查找 + 查找条 Enter/Shift+Enter 行）、终端复制/粘贴（Linux Ctrl+Shift+C/V、mac ⌘C/⌘V，键位随平台展示）、Esc（关闭弹窗/菜单，含确认弹窗取消——§4.1 的 Enter 确认随 Enter 行标注）；**待处理卡片两行（2026-09-28 增，§1.1b：授权卡 Ctrl+N/A/Y、问题卡 Ctrl+1–9 / Ctrl+0 / Ctrl+Enter，action 键 `scPermCard`/`scQuestionCard`）**
- 设置页签本地类型为 store `settingsInitialTab` 的超集（store 不加宽——无 shortcuts 直达调用方）
- 样式：`.sc-row`（动作左、键位 chip 右）+ `.sc-kbd`（mono chip），组间 gap 呼吸，token 全复用（DESIGN.md 无新增 token）
