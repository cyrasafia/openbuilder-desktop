/** 持久化 store 的形状（main 进程 electron-store 风格，自写 JSON 实现） */
import type { ModelRef } from "./api-types"
import type { ScopeTabMemory } from "./scope-tab-memory"
import type { TabSessionState } from "./tab-session"

export interface StoreShape {
  /** 连接配置列表 + 激活项 */
  "connection.profiles": {
    profiles: ConnectionProfile[]
    activeId: string | null
  }
  /** 每个连接（profileId）下已打开的项目 id 列表 + 当前项目 + 当前工作区 */
  "project.state": Record<
    string,
    { opened: string[]; currentProjectId: string | null; currentWorkspaceId: string | null }
  >
  /** worktree 级 Tab 记忆（design-tab-memory）：profileKey → directory → 记忆 */
  "tabs.memory": Record<string, Record<string, ScopeTabMemory>>
  /** Tab 会话持久层（design-tab-session-restore）：profileKey → 全 kind 有序
   *  Tab 投影 + 各作用域最后激活——冷启动恢复输入（chat 实体仍由 tabs.memory 管） */
  "tabs.session": Record<string, TabSessionState>
  /** 布局状态：各栏尺寸/折叠 */
  "layout.state": {
    leftWidth: number
    rightWidth: number
    leftCollapsed: boolean
    rightCollapsed: boolean
  }
  "theme.family": "default" | "ocean"
  /** 外观模式：auto | dark | light */
  "theme.mode": "auto" | "dark" | "light"
  /** 语言：auto | zh | en */
  "locale.mode": "auto" | "zh" | "en"
  /** 全局默认 agent/模型（design-agent-model-switch D-AM-4）：profileKey → 默认值 */
  "model.defaults": Record<
    string,
    { agent?: string; model?: ModelRef }
  >
  /** 模型开关（design-model-list，spec-v0.4 #4 增补）：profileKey → providerID →
   *  关闭的 model id 列表（**例外集**语义：不在集内 = 开，缺省全开；切片空 =
   *  该服务器全开）。跟服务器（profile）走——saveProfiles 删除 profile 时清理
   *  对应切片；模型级陈旧条目惰性无效不修剪 */
  "models.disabled": Record<string, Record<string, string[]>>
  /** 消息流思考（reasoning）显隐，默认隐藏（同移动端 showThinking） */
  "chat.showThinking": boolean
  /** Open With 上次使用记忆（design-linux-open-with §1.4，2026-08-31）：MIME →
   *  最近一次选择的 appId（全局生效；未用过的 MIME 无键 = 无「上次使用」段） */
  "openWith.lastUsed": Record<string, string>
  /** 输入草稿持久层（design-compose-draft §5 磁盘层，2026-09-11 增补）：profileKey →
   *  会话草稿（sessionID → 文本）+ 引导页草稿（作用域目录 → 文本）。空对象切片 =
   *  无草稿；条目值恒非空串（空 = 删条目，同内存层语义） */
  "drafts.state": Record<string, { chat: Record<string, string>; guide: Record<string, string> }>
  /** 浏览器 Tab 最近访问（design-browser-tab §1.5，2026-09-19）：profileKey →
   *  directory → MRU URL 列表（≤5；每 Tab 只记打开后首个地址） */
  "browser.recents": Record<string, Record<string, string[]>>
}

export interface ConnectionProfile {
  id: string
  name: string
  /** attach: server 基地址，如 http://127.0.0.1:15120 */
  baseUrl: string
  /** 可选 basic auth */
  username?: string
  password?: string
  /** managed: 用本机 opencode serve 起进程（v0.1 简化：发现 + spawn） */
  mode: "attach" | "managed"
  /** managed: opencode 二进制路径（空/缺省 = 自动发现走 PATH；
   *  OPENCODE_BIN 环境变量仍优先生效）。v0.4 取代 env hack（design-managed-config §1） */
  binaryPath?: string
}

/** 自动扫描（design-auto-scan）：managed 二进制候选 */
export interface BinaryCandidate {
  path: string
  /** `opencode --version` 输出；探测失败 = null（候选仍保留） */
  version: string | null
}

/** 自动扫描（design-auto-scan）：attach server 候选（健康验证通过） */
export interface ServerCandidate {
  url: string
  version: string | null
  source: "loopback" | "mdns"
}

/** managed server 崩溃重启提示（design-managed-config §3.2）：managed:event
 *  exit/restart/restart-error 的结构化形态（restarted 清空） */
export type ManagedNotice =
  | { kind: "exit"; code: number | null; signal: string | null }
  | { kind: "restart"; attempt: number; delayMs: number }
  | { kind: "restart-error"; attempt: number; error: string }

/** 运行平台：main 进程 process.platform 的字面量集；纯浏览器 shim 为 "browser" */
export type DesktopPlatform = "linux" | "darwin" | "win32" | "browser"

/** 浏览器 Tab 视图状态（design-browser-tab §1.1，main 聚合事件推送） */
export interface BrowserViewState {
  viewId: number
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
}

/** 浏览器视图 bounds（contentView 坐标系，DIP；design-browser-tab §1.1） */
export interface BrowserViewRect {
  x: number
  y: number
  width: number
  height: number
}

/** 页面内搜索结果推送（design-find-in-page §2.2；main → renderer，finalUpdate 末帧） */
export interface BrowserFindState {
  viewId: number
  /** findInPage 返回的请求 id（browser:find-request 同步回传）：旧请求迟到帧守卫 */
  requestId: number
  /** 当前匹配序号（1-based） */
  active: number
  /** 匹配总数 */
  matches: number
}

/** IPC 通道类型（preload ↔ main） */
export interface DesktopApi {
  platform: DesktopPlatform
  storeGet<K extends keyof StoreShape>(key: K): Promise<StoreShape[K] | null>
  storeSet<K extends keyof StoreShape>(key: K, value: StoreShape[K]): Promise<void>
  managedStart(opts?: { binaryPath?: string }): Promise<{
    ok: boolean
    error?: string
    baseUrl?: string
    username?: string
    password?: string
    version?: string
  }>
  managedStop(): Promise<void>
  onManagedEvent(cb: (payload: string) => void): () => void
  /** managed 二进制路径手选（design-managed-config §1）：系统文件选择器 */
  openBinaryPicker(): Promise<string | null>
  /** 会话附件文件选择（design-session-attachments §3）：多选，main 侧读字节
   *  返回（renderer 无法从路径构造 File）；>128MB 预检拒绝进 rejected；取消 = 全空 */
  openFilesPicker(): Promise<{
    accepted: Array<{ name: string; type: string | null; bytes: Uint8Array }>
    rejected: Array<{ name: string; reason: string }>
  }>
  /** 引用体积预检（design-session-attachments §2b）：fstat 文件大小（字节）；
   * 目录/stat 失败 = null（不预检，发送侧 server 兜底）。renderer 无本地
   * stat 通道，经 IPC 走 main */
  fsStatSize(path: string): Promise<number | null>
  /** 自动扫描（design-auto-scan）：managed 二进制候选（PATH + 常见安装落点） */
  scanBinaries(): Promise<BinaryCandidate[]>
  /** 自动扫描（design-auto-scan）：attach server 候选（loopback 默认端口 + mDNS；
   *  单次收束，含健康验证与版本） */
  scanServers(): Promise<ServerCandidate[]>
  openPathPicker(): Promise<string | null>
  /** 选 HTML 文件（浏览器 Tab「打开本地文件」，design-browser-tab §1.3） */
  openHtmlFilePicker(): Promise<string | null>
  getAppVersion(): Promise<string>
  /** 终端 pty 显示环境（design-terminal-tab §1.1 显示环境注入）：主进程 env 的
   *  显示会话白名单切片（DISPLAY/WAYLAND_DISPLAY/XAUTHORITY/XDG 系/DBUS）。
   *  创建回环 server 的 pty 时随 createPty body.env 注入——server 侧 pty 完全
   *  继承 server 进程 env，server 若自非图形上下文启动（systemd user 服务）则
   *  终端内 GUI 程序无法开窗；主进程必在图形会话内，以此回填 */
  ptyDisplayEnv(): Promise<Record<string, string>>
  /** 系统默认方式打开文件/目录（shell.openPath）；resolve ""=成功，否则错误信息 */
  shellOpenPath(path: string): Promise<string>
  /** 系统浏览器打开 URL（浏览器 Tab 工具条，design-browser-tab §1.3）：仅接受
   *  http/https/file（about: 无意义拒收）；Linux/darwin 自管 spawn 净化 env
   *  （同 shellOpenPath 分支注记），win32 shell.openExternal */
  shellOpenExternal(url: string): Promise<string>
  /** 系统「打开方式」（design-file-panel-context-menu §2.4）：win32 = OpenAs_RunDLL 对话框，
   *  darwin = 系统应用选择器；linux 无系统对话框，渲染层不提供入口。同返回错误信息约定 */
  shellOpenWith(path: string): Promise<string>
  /** 浏览器 Tab（design-browser-tab §1.1）：WebContentsView 生命周期与导航 */
  browserViewCreate(): Promise<number>
  browserViewBounds(viewId: number, rect: BrowserViewRect): void
  browserViewShow(viewId: number): void
  browserViewHide(viewId: number): void
  browserViewDispose(viewId: number): void
  /** 全量 dispose（design-tab-session-restore §4）：renderer 重载后旧视图注册表
   *  在 main 存活但 renderer 丢失映射——doInit 起步清孤儿（含 PDF 文件 Tab 视图） */
  browserViewDisposeAll(): void
  browserNavigate(viewId: number, url: string): void
  browserGoBack(viewId: number): void
  browserGoForward(viewId: number): void
  browserReload(viewId: number): void
  browserStop(viewId: number): void
  /** 页面内搜索（design-find-in-page §2.2）：browser:find-request 同步回传
   *  requestId（旧请求守卫）；结果经 onBrowserFindState 推送（末帧） */
  browserFindStart(viewId: number, text: string, opts: { forward: boolean; findNext: boolean }): void
  /** 清除搜索高亮（stopFindInPage clearSelection；关闭查找条/清空输入时） */
  browserFindStop(viewId: number): void
  /** 唤起查找条时收回键盘焦点到主窗口（浏览器/PDF 原生视图持焦场景——跨
   *  webContents 焦点转移只能从 main 侧发起；design-find-in-page §2.2） */
  browserFocusMain(): void
  /** findInPage 请求 id 同步回传（main → renderer；请求发起当帧）——renderer 端
   *  useWebContentsFind 比对 requestId 丢弃旧请求迟到帧 */
  onBrowserFindRequest(cb: (payload: { viewId: number; requestId: number }) => void): () => void
  /** 搜索结果推送（main → renderer），返回取消订阅 */
  onBrowserFindState(cb: (state: BrowserFindState) => void): () => void
  /** 视图状态推送（main → renderer），返回取消订阅 */
  onBrowserViewState(cb: (state: BrowserViewState) => void): () => void
  /** 浏览器视图内快捷键转发（main → renderer；页面聚焦时 window keydown 不可达，评审 M5）。
   *  code = 物理键（macOS ⌘⇧[/] 切 Tab 按 code 匹配，US 布局 shift+[ 的 key 是 "{"）；
   *  up = keyUp 转发（仅 Alt/Meta/Control 修饰键——作用域遍历预览的提交，§3 修订），
   *  keyDown 恒 false；isAutoRepeat = 按住连发（Alt 域键 repeat 不触发，§1.2） */
  onBrowserShortcut(cb: (input: { key: string; code: string; control: boolean; meta: boolean; shift: boolean; alt: boolean; up: boolean; isAutoRepeat: boolean }) => void): () => void
  /** 顶层窗口失焦推送（main → renderer；浏览器视图持焦时 renderer 的 window 已
   *  blur 态、应用失活无 DOM blur——作废 Alt 遍历预览的 cancel 信号，§3 修订） */
  onBrowserWindowBlur(cb: () => void): () => void
  /** Linux「打开方式」应用枚举（design-linux-open-with §1.1；仅 linux 有意义）。
   *  **全量应用**（2026-08-31 修订，不再按 MIME 过滤）：matches = MimeType 命中
   *  目标 MIME（祖先闭包）；已按「匹配组在前、其余组后，组内字母序」排序。
   *  lastUsed = 用户对该 MIME 的上次选择标记（§1.4 记忆；至多一个 true）。
   *  icon = 图标 data URL（png/svg；null = 渲染层首字母瓷片兜底） */
  shellListOpenWithApps(path: string): Promise<
    { id: string; name: string; icon: string | null; matches: boolean; lastUsed?: boolean }[]
  >
  /** Linux 按枚举结果中的应用启动（design-linux-open-with §1.2；appId 须来自
   *  最近一次枚举——main 侧白名单校验）。返回错误信息（""=成功） */
  shellOpenWithApp(path: string, appId: string): Promise<string>
  /** Linux 自定义头部窗口控制（title-bar.tsx；仅 frameless 窗口有意义） */
  winMinimize(): void
  winToggleMaximize(): void
  winClose(): void
  winIsMaximized(): Promise<boolean>
  /** 最大化/还原状态推送（main → renderer），返回取消订阅 */
  onWindowMaximized(cb: (maximized: boolean) => void): () => void
}
