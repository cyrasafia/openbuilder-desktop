# 终端 Tab（xterm.js + server pty）— 设计文档

> 对应 spec-v0.3 #5。内嵌终端：`@xterm/xterm` + opencode server pty API。**恒深色渲染**（不随主题）；新建终端 cwd = 当前作用域目录，Tab 归作用域；**关 Tab = 杀掉 pty**（运行中二次确认）；**pty 自然退出自动关 Tab**（2026-09-22：live 终端内 Ctrl+D/exit 主动中断 → 自动关闭，同一般终端模拟器）；**断开/错误态 Ctrl+D 关 Tab**（与 Ctrl+W 同路径）。
>
> 契约来源（AGENTS.md 约定先行检索）：移动端无终端；pty 协议从 opencode 源码 + openapi 核实——REST `POST /pty`（cwd/command/args/env）、`GET /pty/shells`、`PUT /pty/{id}`（size）、`DELETE /pty/{id}`、`POST /pty/{id}/connect-token`（**须带 `x-opencode-ticket: 1` 头**，源码 pty-ticket.ts）；WS `GET /pty/{id}/connect?ticket=&cursor=`（auth 中间件对带 ticket 的 connect 路径跳过 Basic Auth，源码 isPtyConnectPath）；**PtyProtocol**（源码 protocol.ts）：出帧 = 原始终端 UTF-8 文本，**控制帧 = `0x00` 字节 + JSON `{cursor}`**（replay 后携带绝对输出游标）；入帧 = 文本/二进制直写 pty；server 以 cursor 做 replay（attach 重连回放历史输出）。legacy `/pty` 路由只暴露 running 会话（exited 即 404，源码 handlers/pty.ts 注释）。**v2 起全组换 `/api/pty` 前缀、directory 参数改 `location[directory]`**（M6b 换绑；ticket 头/WS 帧/close 分流契约核对不变，映射见 design-v2-migration.md）

## 1. 模型

### 1.1 Tab

- `TabKind` 扩 `"terminal"`；key = `terminal:<ptyID>`；directory = 创建时作用域目录（cwd）
- 创建入口：引导页「终端」按钮（解禁）→ `store.openTerminalTab()`：`POST /pty`（cwd = 作用域目录；**command 省略**——server 走 `Shell.preferred($SHELL)`，与 server 进程默认登录 shell 一致，如 fish）→ Tab 入列 + 激活。**不取 `/pty/shells` 首个 acceptable**：那是 `/etc/shells` 顺序首个（实测 /bin/sh），反而覆盖 server 正确的 $SHELL；`/pty/shells` 留待将来做 shell 选择器（源码 `pty.ts: command = input.command || Shell.preferred(...)`，`Shell.preferred` 取 `process.env.SHELL`）
- **显示环境注入（2026-09-11 增）**：createPty body 附 `env` = 主进程显示会话**白名单切片**（`pty:displayEnv` IPC → main `pickPtyDisplayEnv`：DISPLAY/WAYLAND_DISPLAY/XAUTHORITY/XDG_SESSION_TYPE/XDG_RUNTIME_DIR/XDG_CURRENT_DESKTOP/DBUS_SESSION_BUS_ADDRESS）。依据：server 侧 pty env = `...process.env`（server 进程环境，core pty.ts）完全继承，server 若自非图形上下文启动（实证：本机 opencode-serve **systemd user 服务**先于 GNOME 的 DISPLAY/WAYLAND_DISPLAY import 启动，快照永久缺显示变量），终端内 GUI 程序（`smerge .` 等）连不上显示静默失败；Electron 主进程必在图形会话内，server 合并序 **payload env 优先于 process.env**（handlers/pty.ts `{...ctx.payload.env, ...shell.env}` → core `{...process.env, ...input.env}`）故注入即回填。**仅回环 server 注入**（`isLoopbackBaseUrl`，managed 随机端口天然回环）：远程 attach 的 DISPLAY 语义属远端（ssh -X 转发的 `localhost:10.0` 会被本地值顶掉）。**已知盲区（review 2026-09-11 登记）**：`ssh -L` 端口转发的 baseUrl 也是回环——本地显示变量会注入到隧道对端的 pty（覆盖远端自身显示配置），启发式无法区分；频率低且失败形态与未注入场景一致（GUI 开不了窗），接受为 heuristic，如真机报障再议按 profile 显式开关。白名单而非全量透传：body.env 会覆盖 server 语义，只补显示必需键；空切片（无显示环境）/IPC 失败 = 不注入（终端创建不受阻）；纯浏览器 shim 恒空。运维侧正解（与本注入互补）：unit 加 `After=graphical-session.target` 或图形会话内 `systemctl --user restart`
- 标题 = `Pty.title`（server 给，如进程名）；无则 "terminal"
- **关 Tab = DELETE /pty/{id}**；**仅 live 连接态二次确认**（2026-09-02 修订，文案同关流式 chat Tab 风格；2026-09-11 确认改应用内 ConfirmDialog——`store.pendingTabClose`，见 design-keyboard-shortcuts §4）——已退出（exited）与断连退避中（disconnected，§1.2a）连接已不可用，确认"将终止进程"无意义直接关（closeTerminalTab 仍尝试 DELETE 防孤儿，404 容忍）；pty exited 后关 Tab 仅清理本地（DELETE 404 静默）
- restoreClosedTab 的 terminal 分支（spec #2）：在原 directory **新建**终端（原 pty 已销毁）
- teardown/关项目/删工作区：pty 由 server 持有，客户端只关 Tab 不删 pty？**否**——孤儿 pty 会常驻 server；关项目/删工作区/断开连接时对运行中 pty 逐个 DELETE（fire-and-forget），与"关 Tab = 杀"语义一致

### 1.2 连接（TerminalView 组件）

- 挂载（v2 路径，M6b 换绑）：`POST /api/pty/{id}/connect-token?location[directory]=…`（头 `x-opencode-ticket: 1`，**必须 POST**——GET 无此路由会落 server web UI 的 SPA fallback 返回 HTML，实测）→ `new WebSocket(wsBase + /api/pty/{id}/connect?ticket=…&location[directory]=<作用域目录>&cursor=…)`；wsBase = baseUrl http(s) → ws(s) 换 scheme。**connect 必须带 directory**（pty 路由按 directory 实例路由，缺参落到 server cwd 实例 → 404，实测）
- **cursor 语义分两用**（§1.2a，2026-09-02 修订）：首连/重挂载**不带 cursor**——组件卸载即销毁 xterm buffer，重挂载是全新 Terminal，server 语义 cursor=N 只回放 N 之后增量（传记忆 cursor 重挂载恒空白，评审 H1），cursor 省略 = 全量回放（server 保留 2MB buffer）；**同组件内断线重连携带 cursor**——增量续传只补缺失输出
- 出帧处理：文本帧直写 `term.write` 并累计 cursor（server `session.cursor += chunk.length` 同口径）；二进制帧 = 0x00 控制帧（{cursor}）解析为续传锚点不写屏。meta 帧前的回放帧经带回调的 write 计数——**回放幽灵应答闸门**（§1.2b）
- **Origin 剥离（打包形态实测）**：server 对 connect-token 与 connect 两端点校验 Origin allowlist（v2 cors.ts `isAllowedRequestOrigin`：无 Origin 放行、localhost/127.0.0.1/官方 scheme 放行、其余 403——两端点活体实测 403），浏览器 WS 必发 Origin——打包（file://）→ 403；main 进程 `session.webRequest.onBeforeSendHeaders` 对 ws/wss **删 Origin 头**（server 视同无 Origin 放行，实测 101；dev 的 localhost 本就在 allowlist，删除无副作用）。renderer fetch 无此问题（file:// fetch 不发 Origin，实测 200）。**回归登记（2026-09-29）**：M6b 把 WS 路径 `/pty/` 换 `/api/pty/`，过滤器仍锚 `ws://*/pty/*`——Chromium URL 模式 path 段从开头匹配，`/api/pty/…` 不命中 → Origin 不再剥离 → 打包形态 token 与 WS 握手双 403（本机 2.0.18 活体复现：无 Origin 200/101，`Origin: file://` 403/403）、终端无限退避重连；dev 形态 localhost Origin 在 allowlist 内不受影响（M6b 活体核对在 dev/无 Origin 环境做，故漏过）。修复 = 过滤器 v1/v2 双路径锚定（`/pty/*` 与 `/api/pty/*` 并列，v1 已退役但保留无害）
- 入帧：`term.onData` → `ws.send`（文本）
- 断开/卸载：close WS；重挂载凭全量回放恢复。WS close 终态判定（**2026-09-22 修订：主动/被动分流**）：**code 1000** = pty 自然退出（server onEnd 主动关）——live 终端内 Ctrl+D/`exit` 的**主动中断** → 标 exited + **自动关 Tab**（同一般终端模拟器；先标 exited 令 closeTerminalTab 跳过 DELETE——pty 已亡，评审 M2 的 404 容忍收敛为不发；closeTab 顺带清 pendingTabClose，兜底确认弹窗在途时 Tab 已关的场景；关栈 Ctrl+Shift+T 原目录新建）；**code 4404** = session 不在 server（legacy 路由 not-found/exited 同码）= **被动关闭** → 仅标 exited 呈只读终止态（关闭 Tab 不再 DELETE，legacy 路由已 404；评审 M2）；**其余 code** = 异常断开 → 进入 §1.2a 自动重连（不标 exited，关闭 Tab 仍 DELETE 防孤儿）。已退出 pty 重挂载不建 WS。**边界**：切走/退避重连期间自然退出（无 WS 在连）客户端无法与 server 回收区分——重挂载/重试落 token 404 / 4404 被动路径呈终止态（不自动关）

### 1.2a 断线自动重连（2026-09-02 新增，修订原 §3"不做 WS 断线自动重试"）

> 原决策"断线显示已断开态、重开即新终端"弃用。依据：① server pty 与 WS 连接解耦，断线不杀进程，attach 契约原生支持 cursor 续传（pty.ts attach：cursor=N 只回放 N 之后，0x00 控制帧回新锚点）——增量续传零重复写屏；② 退避/kick 语义直接复用 SSE 订阅器已验证的方案（来源 openbuilder design-sse-reconnect-recovery），不新发明轮子。

- **触发**：WS close code ∉ {1000, 4404}；或 connect-token 获取瞬态失败（网络错误/未连接——`ptyConnectUrl` 返回 null）
- **退避**：1→2→4→8→16→30s 封顶无限重试（与 SSE 订阅器同序列），重连成功清零。终态不重试：token 404（pty 已被回收/server 重启内存态丢失，`ptyConnectUrl` 返回 {gone:true}）→ 标 exited；不写入错误行——cursor 续传只补 server 侧输出，本地写屏内容会永久留在 scrollback
- **续传**：0x00 控制帧 {cursor} 为锚点，其后 live 帧按字符串长度累计（与 server 同口径，UTF-16 code units）；重连 URL 带 `cursor=` 只补缺失输出到同一 xterm 实例。**无锚点断开**（meta 帧到达前断开）：`term.reset()` 清屏 + 不带 cursor 全量回放——防已写屏内容与重放重复
- **focus kick**：窗口 focus 时若在退避睡眠中，立即重试并重置退避（openbuilder resume 语义——断网恢复/系统挂起后不等满 30s 稳态）；建连尝试在途时不打扰
- 呈现：重连中叠加「连接已断开，重连中…」通栏 banner（中性灰，进行中非终态——区别已退出琥珀/已断开红）；重连成功即消失。「已断开」红色叠加降级为兜底态（仅 runtime 缺失等退化场景可达）
- **断连标记**：进入退避（异常断开/token 瞬态失败）`markPtyDisconnected(id, true)`、重连成功 onopen 置 false——唯一消费方 closeTabInteractive：断连态关 Tab 免二次确认（§1.1）；无 UI 派生不 emit
- 卸载：清重连定时器（teardown 关项目等路径先杀 pty 再关 Tab，无僵尸重连循环）
- SSE（app 级）重连不连带重建 pty WS——两者独立退避，各自恢复
- exited 呈现（**2026-09-22 修订：仅被动关闭**——4404 / token 404；code 1000 主动中断已改为自动关 Tab，见 §1.2）→ 终端区叠加「已退出」态（终态提示行，通栏 banner 警示色——已退出琥珀、已断开红），只读；Tab 保持（可读回滚）直至用户关闭——Ctrl+D / Ctrl+W / Tab 栏 X 均可关（exited 免确认，Ctrl+D 见 §1.4）
- **已退出 Tab 回滚保留（buffer 缓存）**：组件卸载即销毁 xterm buffer，但已退出 pty 的 server attach 抛 ExitedError 无法回放——卸载前用 `@xterm/addon-serialize` 导出 ANSI 序列缓存到 `ptyRuntimes[id].buffer`；重挂载时若有缓存则 `term.write(buffer)` 还原（不建 WS），兑现「Tab 保持可读回滚」。运行中 pty 不缓存（重挂载靠 server 全量回放）。**bufferReady 守卫**：xterm `write` 是异步队列，重挂载后立即切走时回调未触发、serialize 返回空——故 `cachePtyBuffer` 空串不覆盖（保留首次好缓存），且 cleanup 在 `bufferReady=true`（write 回调触发 / WS close）后才 serialize
- **resize**：ResizeObserver → `fitAddon.proposeDimensions()` → `term.resize` + `PUT /pty/{id}` `{size:{rows,cols}}`（节流 200ms）；连接未建立时只 resize 本地；**已退出 pty 跳过上报**（server 404，防 ResizeObserver 在 exited 后仍触发报错）
- **自动聚焦**：`term.open(host)` 后立即 `term.focus()`——Tab 切换走 key 隔离重挂载，打开/切回 terminal 即获焦，无需点击；`.terminal-view` `onMouseDown` 兜底（点击终端任意区域重新聚焦）
- 复用浏览器 shim：终端纯 renderer + server WS，无 IPC 依赖——shim 下同样可用（jsdom 测试不建真 WS）

### 1.2b 回放幽灵应答闸门（2026-09-23 新增）

> 现象：阅读态（`git log` 的 less / `more` 等 pager 在前台）切走再切回终端 Tab，屏上多出一串可见乱码（`ESC]11;rgb:…`、`ESC[?1;2c`、`ESC[行;列R`），且随每次往返累积增多。

- **因果链（实测定位，2026-09-23）**：fish 每条 prompt 发终端查询三件套（`OSC 11;?` 背景色 / `CSI 6n` CPR / `CSI 0c` DA1——输出流一部分），累积在 server 2MB 回放缓冲；重挂载不带 cursor 的**全量回放**把这些历史查询重放进新 xterm，xterm 解析时自动应答（DA1 → `ESC[?1;2c`；OSC 11 → `ESC]11;rgb:1616/1b1b/1616` = 主题背景色序列化，xterm 6.0.0 该应答仅在 `open()` 后经 `_themeService` 生效；CPR → `ESC[行;列R`，行号 = 回放解析进行到该查询时光标实时位置）。应答经 `onData → ws.send` 注入 pty **形同用户键入**；前台 pager 收到的是按帧分离的应答字节（每个 onData 一帧、server 逐帧 `process.write`），无法重组为转义序列 → 逐键当命令键回显（less 把 ESC 键拼写成 "ESC" 文本、逐键 `ESC[K` 擦写、`r`/`R` 字节触发重绘）；回显又进 server buffer → 下次回放复现、逐次累积
- **闸门**：meta 帧前的输出帧 = 回放（server 契约 replay → meta → live），经**带回调的 `term.write` 计数**（`gate.pending`）；`onData` 时 `pending > 0` 且匹配应答模式（`isTerminalQueryResponse`）即丢弃不转发。不漏拦依据：xterm 解析在写回调前同步完成——最后一块回放的应答发出时计数仍 >0；live 帧在回放之后排队，处理时计数已归零，其查询的应答不受影响。重连续传（带 cursor）的补发回放同样过闸门（server 契约同序）
- **首连豁免（2026-09-30 修复）**：新建 pty 的 server 在 WS 建立前即 spawn shell——fish 启动的 DA1/CPR/OSC 11 **活查询**（fish 阻塞等待应答中）在客户端连上前就进了回放缓冲。首连回放里是活查询而非历史查询，闸门的风险前提（历史查询打到前台 pager）不存在，拦截却使 fish 等应答 10s 超时打 PDA 警告（`man fish-terminal-compatibility`）。故闸门仅在 pty **曾被 attach 过**时武装：`ptyRuntimes[id].attached` 标记——`openTerminalTab` 创建置 `false`、WS 首次 `onopen` 经 `markPtyAttached` 置 `true`、重启恢复路径（restoreTerminalTab）置 `true`（上次会话 attach 过）。重挂载/重连（曾 attach）照常拦截——那才是历史查询语境
- **live 期必须放行**：fish prompt 握手依赖即时应答（实测无应答 fish 启动阻塞等待）——闸门只覆盖回放窗口，不作全局过滤
- **误杀面≈0**：完整应答转义序列（ESC 打头 + 转义收尾的 `^…$` 匹配）无法逐键物理敲出；粘贴经 bracketed-paste 包裹（`CSI 200~…201~`）不匹配。模式集：CSI `[?>=]?…c`（DA1/DA2/DA3）、CSI `[?]…R`（CPR/DECXCPR）、CSI `[?]…$y`（DECRPM）、CSI `…n`（DSR，`CSI 5n` 应答 `ESC[0n`）、DCS `…ST`（DECRQSS/XTGETTCAP 状态应答，如 `ESC P1$r0m ESC\`；XTWINOPS 18 应答需 windowOptions、本应用未开实测不产生）、OSC `4/10/11/12;rgb:…`（颜色报告，含 BEL/ST 终止）——评审 2026-09-23 补 DSR/DCS 两类
- **生命周期**：gate 对象按 `connect()` 运行重建（`replayGateRef` 持当前对象）——卸载/重连后残留的迟到写回调递减的是旧对象，不污染新一轮（StrictMode 双挂载同构防污染）
- 若未来 xterm 应答形态扩展（如 kitty 键盘协议 `CSI ?…u`），模式集在 `TERMINAL_RESPONSE_PATTERNS` 追加即可

### 1.3 恒深色

- xterm theme 固定深色板（对齐终端惯例：背景 #1e1e2e 系、前景浅灰）；容器 `.terminal-view` 固定深底——**不接 data-theme**，浅色主题下终端仍深色（spec 明确）

### 1.4 复制/粘贴

- **快捷键**（2026-09-03 修订：按平台区分修饰键）：`Ctrl+Shift+C` 复制选区到剪贴板、`Ctrl+Shift+V` 粘贴剪贴板到 pty（linux/win32/浏览器开发态——裸 `Ctrl+C` 是 SIGINT 不可占用，故需 Shift 区分）；**macOS 依系统习惯用 `⌘C`/`⌘V`**（`window.desktop.platform === "darwin"`，修饰键判定 `metaKey && !ctrlKey`；mac 下不再拦截 Ctrl+Shift+C/V，Control 系组合归终端/PTY）。经 `term.attachCustomKeyEventHandler` 拦截：命中组合键时 `ev.preventDefault()` + `return false`（吞掉 xterm 默认处理），其余键 `return true` 放行。复制键**无选区时不拦截**——保留终端对该组合键的默认处理（用户自定义 shell 键绑定等）。
- **live 态 Tab 切换释放（2026-09-10 修订，推翻原"Ctrl 系全归 pty"无例外语）**：非 mac 的 `Ctrl+Tab` / `Ctrl+Shift+Tab` 在 live 态也 `return false` 释放给应用切 Tab。依据：xterm 对 Tab 类按键**忽略 ctrl 修饰**——Ctrl+Tab 发 `\t`、Ctrl+Shift+Tab 发 `CSI Z`，与裸 Tab / Shift+Tab 发出的字节完全相同（CLI 无法感知 ctrl 是否按下），且无主流 CLI 绑定 Ctrl+Tab（shell 补全用裸 Tab；zsh 补全菜单反向遍历 `bindkey '^[[Z'` 的实际键位是 Shift+Tab，仍透传不受影响）——释放零损失。边界：仅非 mac（mac 无 Ctrl+Tab 系绑定，切 Tab 走 ⌘⌥←/→ 惯例键，shortcuts §1——释放只丢 Tab 键入无收益；mac 终端内 ⌘ 系组合仍归 pty、切 Tab 不可用的已有限制维持）；排除 alt/meta（Ctrl+Alt+Tab 非 dispatch 的 Tab 分支——`!alt` 守卫，不放行才不留"释放了却切不了 Tab"的空洞）。**Ctrl+W 维持归 pty（用户决策 2026-09-10）**：readline `backward-kill-word`（0x17，bash/zsh 高频删词）、vim 窗口命令前缀（C-w s/v/w/o/h…）、nano 搜索、emacs kill-region 都依赖它；且关终端 Tab 即销毁 pty（Ctrl+Shift+T 只能原 cwd 新建，进程现场全丢），误按代价过高——业界同例：GNOME Terminal/Konsole 不绑 Ctrl+W，Windows Terminal 关标签用 Ctrl+Shift+W，VS Code 集成终端聚焦时 Ctrl+W 留给 shell。Ctrl+PgUp/PgDn（同族切 Tab 键）一并维持归 pty
- **断开态不拦截应用快捷键**（2026-09-04 修订）：live 态终端聚焦时 Ctrl/⌘ 系组合归 pty（xterm 对这类键 preventDefault+stopPropagation 且监听挂 textarea capture——全局分发 shortcuts.ts 收不到事件，Ctrl+W 等被吞，是既定语义；**Tab 切换系例外——live 态也释放，见上条 2026-09-10 修订**）；但**无 OPEN 的 WS 时**（连接中/重连中/已退出/已断开）按键无处可去（onData 只发 OPEN 态），拦截只剩副作用——customKeyEventHandler 对带 Ctrl/⌘ 的组合与裸 Alt+↑/↓（非 mac 作用域遍历，shortcuts §3）`return false` 释放给应用快捷键（Ctrl+W 关 Tab、Ctrl+Tab / **Ctrl+Shift+Tab** 切 Tab、Ctrl+B 面板开关等生效——含 Shift 的组合也释放；关 Tab 免确认判定 §1.1 早备）。唯二例外是复制/粘贴组合（C/V）——断开态仍走拦截（可复制回滚选区）。无修饰键仍归 xterm（键盘滚动等默认行为保留）。**Alt 遍历预览-提交（2026-09-06，shortcuts §3 修订）**：裸 Alt keydown/keyup 本就冒泡（xterm 不消费纯修饰键，live/断开皆然）——live 态 Alt+↑/↓ 归 pty，光标显示但不移动、松开 no-op，属预期；断开态 Alt+↑/↓ 经 deadRelease 释放，预览-提交完整可用。
- **右键菜单**：`.terminal-view` `onContextMenu` 阻止 xterm 默认（其内置无菜单），弹出复制/粘贴菜单。复用 `FileContextMenu` 模式（首帧隐藏测量钳制到视口 + capture 阶段 mousedown/Escape/wheel/blur 四触发关闭 + `pushOverlay` z-order 计数 + 键盘 ↑↓ 导航）。
  - 复制项按选区有无启用/禁用（`term.hasSelection()`，菜单打开瞬间快照）
  - 粘贴读 `navigator.clipboard.readText()` → `term.paste(text)`（xterm paste 走其 bracketed-paste 模式，安全）
- 已退出态终端仍可复制（只读 buffer 仍可选区）；粘贴到已退出 pty 无害（WS 已断，`ws.send` 不执行——onData 仍挂但 readyState 非 OPEN）
- **断开/错误态 Ctrl+D 关 Tab（2026-09-22 增）**：无 OPEN WS（连接中/重连中/已退出/已断开）时 EOF 无处可发——customKeyEventHandler 拦截裸 Ctrl+D（ctrl 修饰、排除 shift/alt/meta——修饰组合非 EOF 语义；按 `code === "KeyD"` 匹配并辅以 `key === "d"/"D"` 字面双保险，本文件复制/粘贴同款、KeyW 布局无关先例）走 `closeTabInteractive`（与 Ctrl+W / Tab 栏 X **单一关闭语义**，design-keyboard-shortcuts §4）：exited/disconnected 免确认直关、纯连接中（首连 token 在途）按 running 走确认。**live 态不拦**——Ctrl+D 是 EOF（0x04）归 pty，shell 收 EOF 退出 → WS close 1000 → §1.2 自动关 Tab，故 live 态按 Ctrl+D 即「退出 shell 并关 Tab」的完整闭环。**Ctrl+W 各态行为维持不变**（live 归 pty 是 2026-09-10 用户决策；断开态释放给应用关 Tab——两条关闭入口并存）

## 2. store 侧

```ts
ptyRuntimes = new Map<string, { exited: boolean; disconnected: boolean; title: string; buffer?: string }>()  // 纯内存（cursor 锚点在组件内，见 §1.2a）
```

- `openTerminalTab()`（async）：create（不带 command） → Tab + runtime + emit；失败 `console.warn` 日志（2026-12-22 修订：操作错误不进 connectionError，见 design-layout §6）。**入口同步捕获 directory/projectId**（await 期间切作用域：Tab 照开归原目录但不抢激活——防 projectId/directory 错配孤儿与跨作用域激活错位，评审 M1）
- `ptyRuntimeFor(id)` 读；`markPtyExited` 写（emit——驱动"已退出"叠加态）；`markPtyDisconnected` 写断连标记（不 emit，§1.2a——closeTabInteractive 关闭确认判定消费）
- `ptyConnectUrl(id, cursor?)` 三态返回：`{url}`（cursor 携带 = 续传连接）、`{gone:true}`（token 404，调用方标终态）、`null`（瞬态失败，可退避重试）
- `closeTerminalTab(key)`：确认（UI 侧）→ `DELETE /pty/{id}`（404 静默）→ closeTab（terminal 分支：runtime 清理 + WS 由组件卸载自断）+ 入关闭栈
- teardown/closeProject/removeWorkspace：遍历该作用域 running terminal Tab → DELETE（fire-and-forget）。**teardown 全杀必须在 client 置 null 之前**（置 null 后杀是死代码，评审 H2）

## 3. 不做的事

- 终端分屏/多路复用、字体设置、主题定制（恒深色）
- pty 持久会话恢复（**server 重启后** pty 内存态全丢，token 404 → 已退出终态，重开即新终端——重连只覆盖 server 侧会话仍存的场景）；terminal Tab 不参与 Tab 记忆，与 file Tab 同取舍
- ~~WS 断线自动重试（server 重启等场景显示已断开态，重开即新终端）~~ → **2026-09-02 修订为 §1.2a 自动重连**（cursor 续传 + SSE 同款退避）；弃用依据见 §1.2a 引注
- scrollback 配置（xterm 默认 1000 行）

## 4. 涉及文件

| 文件 | 变更 |
|---|---|
| `src/shared/api-types.ts` | `Pty` / `PtyShell` / `PtyTicket` 类型 |
| `src/shared/rest-client.ts` | `listShells/createPty/updatePtySize/deletePty/ptyConnectToken`（后两者错误静默约定；connect-token 带 `x-opencode-ticket: 1` 头） |
| `src/renderer/src/store/app-store.ts` | TabKind 扩 terminal；openTerminalTab/ptyRuntimes/closeTerminalTab/restoreClosedTab terminal 分支/ptyConnectUrl（cursor 参数 + 三态返回）/cycleTab 无需改（directory 过滤通用）/卸载路径 DELETE |
| `src/renderer/src/components/terminal-view.tsx` | xterm 终端组件（WS 生命周期/fit/深色/自动聚焦/已退出 buffer 缓存 serialize 还原/复制粘贴快捷键+右键菜单/断开态释放 Ctrl/⌘ 组合给应用快捷键（§1.4）/§1.2a 断线自动重连：cursor 锚点追踪 + 退避 + focus kick/1000 主动中断自动关 Tab（§1.2，2026-09-22）+ 断开/错误态 Ctrl+D 关 Tab（§1.4）/**回放幽灵应答闸门：isTerminalQueryResponse 模式 + 写队列计数（§1.2b，2026-09-23）**） |
| `src/renderer/src/components/workspace.tsx` | Tab 内容分发 terminal 分支；引导页终端入口解禁；关闭走 closeTabInteractive（terminal 确认文案） |
| `src/renderer/src/components/tab-actions.ts` | terminal 关闭确认 + closeTerminalTab |
| `src/renderer/src/styles/app.css` | `.terminal-view`（深色固定 + 已退出/已断开/重连中叠加态） |
| `src/renderer/src/i18n/index.ts` | confirmCloseTerminal / terminalExited / terminalDisconnected / terminalReconnecting / terminalCopy / terminalPaste 等 |
| 测试 | store（创建/关闭/恢复/卸载 DELETE/teardown 杀序/ptyConnectUrl 三态）；rest-client pty 端点 URL/头/方法断言；TerminalView 用注入 WS 假类测生命周期（open/write/控制帧锚点/close code 三分：**1000 主动中断自动关 Tab**·4404 被动终态叠加·其余重连/退避重连带 cursor/无锚点 reset/gone 终态/focus kick/卸载清定时器/断开态 Ctrl 系释放与复制不受影响/**live·dead 态 Ctrl+D 分流与 dead 态关闭**·**回放闸门：未排空丢弃幽灵应答/用户键入照发/排空后 live 应答放行/重连续传同受闸门/首连豁免（attached=false 活查询应答放行 + markPtyAttached 落位）/豁免翻转闭环（首连豁免→onopen 置位→重连武装拦截）+ isTerminalQueryResponse 模式表（§1.2b）**） |

## 5. 验收（对齐 spec #5）

- 新建终端落在当前作用域目录；输入/输出/中文正常；resize 同步 pty
- 切走再切回：经全量回放恢复内容；重启应用 terminal Tab 不恢复（不做记忆）
- **断线自动重连（§1.2a）**：断开 server 网络（pty 进程仍活）→ 重连中 banner，网络恢复后（或窗口 focus kick）自动续传恢复输出，无重复内容；杀掉 server（token 404）→ 已退出终态不再重试
- **主动/被动退出分流（2026-09-22）**：pty 内 Ctrl+D/`exit`（WS 在连）→ Tab **自动关闭**（终端模拟器惯例；关闭栈 Ctrl+Shift+T 原目录新建）；切走期间退出/server 重启（token 404 / close 4404 被动关闭）→ 呈「已退出」只读叠加，此时 **Ctrl+D / Ctrl+W / Tab 栏 X 直接关闭**（免确认）；live 态 Ctrl+W 仍归 pty（readline/vim 键位不受影响）
- 关 Tab 后 `GET /pty` 无该会话；运行中关闭有确认
- **回放幽灵应答闸门（§1.2b，2026-09-23）**：阅读态（pager 在前台）反复切走切回终端 Tab 无乱码注入、不随往返累积；live 期 shell prompt 查询应答正常放行（终端即开即用，fish 启动不阻塞）；**首连豁免（2026-09-30）**：新建终端即开即用，fish 启动查询应答不被闸门拦截（无 PDA 10s 超时警告）
- 浅色主题下终端恒深色；`npm run test` / `typecheck` / `build` 全绿
- **打包形态（file://）实测记录（2026-08-27，server 1.18.20）**：CDP 驱动 out/ 构建真窗口——创建 pty / connect-token(POST) / WS（Origin 剥离后 101）/ xterm 渲染 / 无断开叠加，全链路通过
