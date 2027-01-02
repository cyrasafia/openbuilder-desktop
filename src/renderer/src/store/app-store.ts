/**
 * 应用状态层：连接 → 项目/工作区 → 会话 → 消息 → Tab。
 * 事件闸门、乐观消息、SSE 生命周期都在这里收敛。
 */
import { RestClient, ApiError, isLocationNotFoundError } from "@shared/rest-client"
import {
  BoardRpc,
  BoardUnavailableError,
  type BoardAvailability,
  type BoardTabState,
} from "@shared/board-rpc"
import type { ShellInfo, ShellOutput, V2ModelInfo } from "@shared/api-v2-types"
import {
  archivedAtOf,
  contentText as contentTextOf,
  errorMessage as errorMessageOf,
  inboxItemToUserMessage,
  isArchivedSession,
  mintMessageID,
  toInternalProject,
  toInternalSession,
} from "@shared/v2-adapter"
import { SseSubscriber, type SseStatus, type SseEventMeta } from "@shared/sse-subscriber"
import { Reconciler } from "@shared/reconciler"
import { mergeMonotoneSessionTime, mergeSessionsSnapshot } from "@shared/session-merge"
import { isSessionUnread } from "@shared/unread"
import { isImagePath, isPdfPath } from "@shared/file-kind"
import { inferFailedFromMessages, inferIdleFromMessages } from "@shared/session-status"
import { runLimited } from "@shared/run-limited"
import {
  buildFirstOpenMemory,
  deriveMemory,
  isSnapshotMissing,
  reconcileMemoryTabs,
  resolveRestoreActive,
  type ScopeTabMemory,
} from "@shared/scope-tab-memory"
import {
  deriveTabSession,
  orderTabsByTemplate,
  sanitizeTabSessionMap,
  type PersistedTab,
  type TabSessionState,
} from "@shared/tab-session"
import {
  carriedVariant,
  emptyCatalog,
  effectiveDefaultModel,
  enabledModels,
  findModel,
  getDefaults,
  normalizeModelRef,
  parseAgents,
  parseModelsV2,
  sanitizeDisabledModels,
  setDefaults,
  setDisabledModels,
  type DisabledModels,
  type ModelCatalog,
  type ModelDefaults,
} from "@shared/model-catalog"
import {
  mergeSnapshotIntoMessages,
  sortEntries,
  sortMessages,
  type ChatEntry,
  type OptimisticMessage,
} from "@shared/message-merge"
import {
  backgroundStartedNotice,
  backgroundConvertedNotice,
  mergeNotices,
  subagentSyntheticNotice,
  shellBackgroundDispatchFromPart,
  shellStartedNotice,
  shellConvertedNotice,
  shellSyntheticNotice,
  foregroundClaimedChildIds,
  activeClaimedChildIds,
  convertedBackgroundChildIds,
  withdrawForegroundStartNotices,
  type BackgroundTask,
  type SessionNotice,
} from "@shared/session-notices"
import { isAbortError } from "@shared/message-error"
import {
  buildFormAnswer,
  mergePendingSnapshot,
  normalizeForm,
  normalizePermission,
  sessionDotState,
  type PendingFieldInput,
  type PendingPermission,
  type PendingQuestion,
  type SessionDotState,
} from "@shared/pending-requests"
import { isLoopbackBaseUrl } from "@shared/loopback"
import {
  migrateLegacyGlobalState,
  migrateLegacyMemoryProjectIds,
  migrateLegacyPersistedProjectIds,
  buildProjectIdentityIndex,
  dedupeProjectsByIdentity,
  normalizeOpenedIds,
  normalizeProjectId,
  type ProjectIdentityIndex,
} from "@shared/project-entries"
import type { ReadingAnchor } from "../reading-anchor"
import type { BrowserViewState, ConnectionProfile, ManagedNotice, StoreShape } from "@shared/ipc"
import "@shared/ipc-global"
import { belowMinServerVersion, MIN_SERVER_VERSION_V2 } from "@shared/semver"
import { MAX_FILEREF_BYTES, type Attachment } from "@shared/attachment-pipeline"
import {
  applyCommandFetch,
  initialCommandCache,
  type CommandCacheState,
} from "@shared/command-cache"
import type {
  AgentInfo,
  CommandInfo,
  FileContentData,
  FileDiff,
  FileNode,
  FilePartInput,
  FileRef,
  Message,
  MessageWithParts,
  Pty,
  ModelInfo,
  ModelRef,
  OpencodeEvent,
  Part,
  Project,
  Session,
  SessionRevert,
  SessionStatusValue,
  TextPart,
  ToolPart,
  Workspace,
} from "@shared/api-types"
import { isSyntheticTextPart } from "@shared/api-types"

export type TabKind = "chat" | "file" | "diff" | "terminal" | "browser" | "board"

/** diff 的来源类型（design-diff-view §2）：单 Tab 内 segment 切换 */
export type DiffTabType = "round" | "uncommitted" | "branch"

export const DIFF_TAB_TYPES: readonly DiffTabType[] = ["round", "uncommitted", "branch"]

/** 文件监听失效去抖窗口（design-file-watcher §3.1/§3.2） */
export const FILE_WATCH_DEBOUNCE_MS = 300

/** 文件监听注册续期窗口（design-file-watcher §7.3）：server 侧监听 24 小时过期，
 *  记录满 12 小时重启监听（对账定时器搭车），监听与 file Tab 同寿 */
export const FILE_WATCH_REARM_MS = 12 * 60 * 60 * 1000

/**
 * 整树刷新转圈最短呈现（design-file-panel-context-menu §2.3 2026-11-26 增补）：
 * 本地 server 重列常在数十 ms 内落地——置位/清除同帧 emit 会被 App 订阅侧 rAF
 * 合帧成一次渲染（false 已就位），转圈一帧都画不出；过短闪现肉眼亦不可辨。
 * 落地早于最短时长时补足到最短再收标记（延迟期间 singleflight 照常占位）。
 */
export const FILE_TREE_SPINNER_MIN_MS = 500

/**
 * 整树刷新空白窗口（2026-11-26 增补「先清空再渲染」）：触发即清空现树（树区回
 * 「加载中…」占位），此窗口后才发起重列——清空帧先画出来。不清窗口直接发请求
 * 时，本地 server 数十 ms 落地会与清空 emit 撞进同一 rAF 帧被合帧吞掉，空白
 * 一帧不染、刷新手势不可见（与转圈不可见同根源）。
 */
export const FILE_TREE_REFRESH_BLANK_MS = 150

/**
 * 收标滞后拍（2026-11-26 三轮评审，R6-1 遗留窗口）：收标 emit 与最后落地 emit
 * 至少隔此拍数——两者同帧（或落入同一 rAF 合帧窗）时，组件在 refreshing=true
 * 帧上做还原/重试的机会被吞，慢 server（重列 ≥ 最短转圈）下刷新跳顶复现。
 * 50ms ≈ 3 帧，足够错开合帧窗。
 */
export const FILE_TREE_CLEAR_GAP_MS = 50

type FileWatchOperation = {
  id: number
  key: string
  kind: "watch" | "restart" | "drop"
  client: RestClient | null
  directory: string
  tab: TabEntity | null
}

/** 内容可刷新判定（design-file-watcher §7.3）：文本看内容嗅探结果，图片 / PDF 按
 *  Tab 路径扩展名——与 FileView 的渲染分发同源（server 的 MIME 头会误判，如
 *  `.ts` → `video/mp2t`）。不可预览的二进制只有占位，刷新没有可见变化，不占
 *  server 侧名额 */
function fileWatchRefreshable(path: string, fc: FileContentData): boolean {
  return fc.type === "text" || isImagePath(path) || isPdfPath(path)
}

/** 文件相对归属目录的路径（`fs/watch` 的 path 契约）。不可注册返回 null：
 *  文件在目录之外（server 的 read confinement 之外，读取本就失败），或落在
 *  `.git/` 下——事件会被 onFileWatcherEvent 的 .git 过滤丢弃，注册无意义 */
function fileWatchRelativePath(directory: string, absolutePath: string): string | null {
  if (!absolutePath.startsWith(directory + "/")) return null
  const rel = absolutePath.slice(directory.length + 1)
  return rel === ".git" || rel.startsWith(".git/") ? null : rel
}

/** 草稿磁盘写去抖窗口（design-compose-draft §5）：键入高频，磁盘写只在停顿
 *  500ms 后收尾一次；发送清空/关 Tab/目录卸载/teardown/pagehide 走即时冲刷 */
const DRAFT_FLUSH_DEBOUNCE_MS = 500

/** 面板宽度约束（design-layout §2 / design-layout-collapse） */
const PANEL_LIMITS = {
  left: { min: 200, max: 360, def: 260 },
  right: { min: 240, max: 480, def: 300 },
} as const

/**
 * 连接探活失败归类（plan-v2-protocol M1，双兼容裁定的错误指引）：
 * unsupported（200+HTML，v1 server SPA fallback）/ not-found（404）→
 * 明确「仅支持 v2」指引；auth（401）→ 提示凭据；其余透传错误消息。
 */
function connectProbeError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.kind === "unsupported" || e.kind === "not-found")
      return "服务器版本不支持：v0.5 起仅支持 opencode v2 server"
    if (e.kind === "auth") return "认证失败：v2 server 需要密码（检查服务器的用户名/密码设置）"
  }
  return e instanceof Error ? e.message : String(e)
}

/** 宽度 clamp（读入持久化值/拖拽输入共用；非法数值回退默认宽） */
function clampPanelWidth(side: "left" | "right", px: number): number {
  const l = PANEL_LIMITS[side]
  if (!Number.isFinite(px)) return l.def
  return Math.round(Math.min(l.max, Math.max(l.min, px)))
}

/** WorktreeError 且目录不可用（design-worktree-shell-rescue §3.1 判别源）：
 *  空壳（目录在、.git 丢失）与目录消失两种残留的 DELETE 400 错误体**同型**
 *  （`{_tag:"WorktreeError", data.message 前缀 "Worktree directory unavailable:"}`，
 *  活体实测 2026-11-03 happy-harbor + proud-moon 双例）——兜底清理的入口判别。
 *  message 双读经 ApiError 构造（扁平 message ?? data.message），旧形状
 *  `{name,data}` 兼容（tag 双读）。 */
function isWorktreeUnavailableError(e: unknown): boolean {
  return e instanceof ApiError && e.tag === "WorktreeError" && /unavailable/i.test(e.message)
}

/** 窗口变窄自动收放阈值（design-layout-collapse §2.6）：中栏下限 = 聊天区
 *  阅读下限 600 + 消息区 padding 48（与 app.css --chat-min 同源）——中栏将被
 *  压到阅读下限以下是收起判据，左右栏宽可调故阈值随之动态 */
const AUTO_COLLAPSE_CENTER_RESERVE = 648

/** 最近访问容量上限（design-browser-tab §1.5）：MRU 截断长度 */
const BROWSER_RECENTS_LIMIT = 5
/** 回宽放回回差（schmitt 上界 = 阈值 + 64）：窗口边缘在阈值附近拖动时不反复翻转 */
const AUTO_COLLAPSE_HYSTERESIS = 64

/** 文件树展开集空集哨兵（design-file-tree-expand-memory）：无记忆作用域投影
 *  复用同一实例，避免每次 getter 读取分配 */
const EMPTY_EXPANDED: ReadonlySet<string> = new Set()

/** drafts.state 读入校验（同 sanitizeTabSessionMap 防御口径）：坏切片/坏条目
 *  丢弃，等效无记录——store.json 可能来自旧版本/手改 */
function sanitizeDraftsState(
  raw: unknown,
): Record<string, { chat: Record<string, string>; guide: Record<string, string> }> {
  if (!raw || typeof raw !== "object") return {}
  const out: Record<string, { chat: Record<string, string>; guide: Record<string, string> }> = {}
  for (const [key, slice] of Object.entries(raw as Record<string, unknown>)) {
    if (!slice || typeof slice !== "object") continue
    const pick = (v: unknown): Record<string, string> => {
      const rec: Record<string, string> = {}
      if (!v || typeof v !== "object") return rec
      for (const [k, s] of Object.entries(v as Record<string, unknown>)) {
        if (typeof s === "string" && s) rec[k] = s
      }
      return rec
    }
    out[key] = { chat: pick((slice as { chat?: unknown }).chat), guide: pick((slice as { guide?: unknown }).guide) }
  }
  return out
}

/** 最近访问持久层校验（design-browser-tab §1.5）：profileKey → directory →
 *  URL 列表；坏切片丢弃、URL 过滤非串、截断 5 */
function sanitizeBrowserRecents(
  raw: unknown,
): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {}
  if (!raw || typeof raw !== "object") return out
  for (const [pk, dirs] of Object.entries(raw as Record<string, unknown>)) {
    if (!dirs || typeof dirs !== "object") continue
    const dirMap: Record<string, string[]> = {}
    for (const [dir, urls] of Object.entries(dirs as Record<string, unknown>)) {
      if (!Array.isArray(urls)) continue
      const list = urls.filter((u): u is string => typeof u === "string" && !!u).slice(0, BROWSER_RECENTS_LIMIT)
      if (list.length > 0) dirMap[dir] = list
    }
    if (Object.keys(dirMap).length > 0) out[pk] = dirMap
  }
  return out
}

/** FileContentData → fileContents 缓存条目（design-image-preview §2.1）。
 *  etag 随条目驻留——激活重拉的 If-None-Match 凭据（design-file-cache-revalidate §2.3） */
function fileContentEntry(fc: FileContentData): {
  content: string
  binary?: boolean
  mimeType?: string
  etag?: string
} {
  return {
    content: fc.content,
    ...(fc.type === "binary" ? { binary: true } : {}),
    ...(fc.mimeType ? { mimeType: fc.mimeType } : {}),
    ...(fc.etag ? { etag: fc.etag } : {}),
  }
}

/** fileContents 条目 → FileContentData（304 落地后 armFileWatch 的入参重建；
 *  encoding 不驻留故不带——fileWatchRefreshable 只看 type 与路径扩展
 *  （isImagePath/isPdfPath），encoding/mimeType 均不消费） */
function entryToFc(entry: {
  content: string
  binary?: boolean
  mimeType?: string
}): FileContentData {
  return {
    type: entry.binary ? "binary" : "text",
    content: entry.content,
    ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
  }
}

/** diff Tab key：每作用域单 Tab（2026-08-25 修订，原按 type 拆三 Tab） */
export function diffTabKey(directory: string): string {
  return `diff\0${directory}`
}

export function parseDiffTabKey(key: string): { directory: string } | null {
  if (!key.startsWith("diff\0")) return null
  const directory = key.slice("diff\0".length)
  // 防御：数据 key（diffDataKey）含两段 \0，误传时返回 null
  if (!directory || directory.includes("\0")) return null
  return { directory }
}

/** diff 数据缓存 key（type+directory 独立缓存，segment 切换互不丢数据） */
export function diffDataKey(type: DiffTabType, directory: string): string {
  return `diff\0${type}\0${directory}`
}

/**
 * 引用 → 发送 file part（design-file-reference §1/§2 契约）：url 必须 absolute
 * `file://`（相对被 server 静默丢弃）；mime 占位 text/plain（server 按 url 读真实
 * 内容，二进制回灌按真实类型重写）；source.text 留空（无需在正文插 @path）。
 */
export function fileRefToFilePart(ref: FileRef): FilePartInput {
  return {
    type: "file",
    mime: "text/plain",
    url: `file://${ref.absolute}`,
    filename: ref.filename,
    source: {
      type: "file",
      path: ref.path,
      text: { value: "", start: 0, end: 0 },
    },
  }
}

type FilePosition = { mode: "preview" | "source"; top: number; anchor?: ReadingAnchor }
type ChatPosition = { top: number; headId: string | null; anchor?: ReadingAnchor }

export interface TabEntity {
  kind: TabKind
  /** chat: sessionID; file: absolute path; diff: `diff\0{directory}` */
  key: string
  projectId: string
  title: string
  /** 全 kind 作用域归属（Tab 条按 directory 过滤）：chat = 会话目录；
   *  diff = 作用域目录；file = 打开时作用域目录 */
  directory?: string
  /** file Tab 锚定行号（1-based）：从 diff 跳转时携带，FileView 传给 CodeView
   *  滚动到目标行；仅首次挂载消费，不持久化（复用已开 Tab 时不覆盖已有值） */
  revealLine?: number
  /** file Tab 视图重挂载序号：「预览」等显式打开意图对已开 Tab 递增（FileView
   *  key 并入），激活中源码态同样确定性切换；不持久化 */
  viewSeq?: number
}

/** 关闭栈条目（design-keyboard-shortcuts §2）：TabEntity 快照，恢复按 kind 分流 */
export interface ClosedTabEntry {
  kind: TabKind
  key: string
  projectId: string
  directory: string
  title: string
}

export type ConnectionState = "disconnected" | "connecting" | "streaming" | "degraded"

export interface ProjectState {
  /** 左栏 entry 键 = project.id（v2 全项目统一；v1 的 `global\0<dir>` 键由
   *  migrateLegacyGlobalState 在连接期收敛，见 project-entries） */
  opened: string[]
  currentProjectId: string | null
  /** 当前作用域目录（worktree 路径；null = 项目根） */
  currentWorkspaceId: string | null
}

/** 左栏「项目行」：每项目 1 行（含 v2 伪项目行——非 git 目录；M1b 后无 global 拆分） */
export interface ProjectEntry {
  key: string
  project: Project
  /** 作用域根目录（= worktree/canonical） */
  directory: string
  name: string
}

/** worktree 删除确认的预检态（design-keyboard-shortcuts §4.1）：vcsStatus 四态，
 *  dirty 携带文件数（弹窗文案插值）。error = 预检请求失败——删除仍可确认（不阻塞）。 */
export type WorktreeDirtyCheck =
  | { state: "checking" }
  | { state: "clean" }
  | { state: "dirty"; count: number }
  | { state: "error" }

/** 左栏可遍历行（design-keyboard-shortcuts §3 Alt 预览-提交）：entry 行按 key、
 *  工作区行按 projectId + directory 定位（描述符而非下标——拖拽重排/快照刷新
 *  中列表变化不失位）；亦供侧栏渲染光标高亮 */
export type ScopeNavRow =
  | { kind: "entry"; key: string }
  | { kind: "ws"; projectId: string; directory: string }

/** 行描述符等值比较（kind + 标识字段） */
function sameNavRow(a: ScopeNavRow, b: ScopeNavRow): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === "entry") return a.key === (b as { key: string }).key
  const w = b as { projectId: string; directory: string }
  return a.projectId === w.projectId && a.directory === w.directory
}

export interface SessionRuntime {
  /** 流式中（assistant 未完成） */
  busy: boolean
}

type Listener = () => void

export class AppStore {
  // ---- 持久化状态 ----
  profiles: ConnectionProfile[] = []
  activeProfileId: string | null = null
  projectStates: Record<string, ProjectState> = {}
  /** worktree 级 Tab 记忆（design-tab-memory）：profileKey → directory → 记忆 */
  tabMemory: Record<string, Record<string, ScopeTabMemory>> = {}
  /**
   * Tab 会话持久层（design-tab-session-restore）：profileKey → 全 kind 有序投影 +
   * 各作用域最后激活。live tabs 唯一权威、本层是派生投影（同 tabMemory 模型），
   * 仅冷启动消费；teardown 外科式剔除 terminal/browser（pty 已杀/view 已 dispose
   * 不可恢复），其余与 tabMemory 同寿命
   */
  private tabSession: Record<string, TabSessionState> = {}
  /** 当前连接归属的 profile 切片键（connect 成功段落位；teardown 修剪用——切 profile
   *  时 activeProfileId 已变，不能按它定位旧切片）。null = 无连接（刷新路径） */
  private sessionProfileKey: string | null = null
  /** 冷启动恢复期 guard：persistTabSession 挂点静默，恢复段收尾统一固化一次 */
  private restoringTabs = false
  /** 会话层序列化去重缓存（无变化不落盘；teardown 修剪后置空强制下次写入） */
  private lastSessionSnapshot = ""
  themeMode: StoreShape["theme.mode"] = "auto"
  themeFamily: StoreShape["theme.family"] = "default"
  themeSaveFailed = { mode: false, family: false }
  localeMode: "auto" | "zh" | "en" = "auto"
  /** 消息流思考（reasoning）显隐——默认隐藏，切换即时生效（数据仍在 store，只是不渲染） */
  showThinking = false
  // ---- 布局状态（design-layout-collapse）：宽度/折叠态，layout.state 持久化 ----
  layoutLeftWidth = 260
  layoutRightWidth = 300
  layoutLeftCollapsed = false
  layoutRightCollapsed = false
  /** 窄窗自动收起标记（design-layout-collapse §2.6）：本栏当前折叠是否由
   *  自动收起置位（瞬态，不持久化）——回宽只放回 auto 收起的栏；手动
   *  toggle 翻转即接管本栏（清标记），窄窗下手动展开的栏不再被抢收 */
  layoutLeftAutoCollapsed = false
  layoutRightAutoCollapsed = false
  /** 上次自动收放评估的窗口宽（design-layout-collapse §2.6）：宽→窄边沿
   *  判据；null = 未评估过（首次评估按"宽"处理——重启即窄窗也收起） */
  private lastAutoEvalWidth: number | null = null

  // ---- 连接运行时 ----
  connectionState: ConnectionState = "disconnected"
  sseStatus: SseStatus = "stopped"
  reconciling = false
  /** 连接期失败（探活 / managed 启动）专用（design-layout 状态行 2026-12-22 修订）：
   *  左栏红三角只反映连接健康。操作失败（发送/归档/移动等）一律 console.warn
   *  日志，不写此槽——原全局错误汇聚语义废弃（一次瞬时失败即常亮到下次重连，
   *  与连接状态无关，误导） */
  connectionError: string | null = null
  managedBaseUrl: string | null = null
  /** 欢迎屏（design-welcome-screen §1，2026-09-05 修订）：无激活 profile（无服
   *  务器）⇔ 展开——doInit 与 saveProfiles 清空激活时置 true；连接成功并完成
   *  provider/默认模型检查后由 WelcomeScreen 关闭。无「稍后进主界面」路径：
   *  三栏主界面依赖服务器，无服务器时是空壳（用户反馈 2026-09-05） */
  welcomeOpen = false
  /** connect 串行化（review 2026-09-04）：在途标记 + 排队标记——并发 connect
   *  双 teardown/双恢复竞态的根治（restarted 事件 vs 用户 activate 等） */
  private connectInFlight = false
  private connectQueued = false
  /** 连接代际（review 第二轮）：disconnect/切 profile 与在途 doConnect 的竞态——
   *  disconnect 拆掉正在 restore 的状态后，doConnect 的后续段会把 client/tabs
   *  重新落到"已断开"状态之上。doConnect 各 await 边界校验代际，越代整段放弃 */
  private connectEpoch = 0
  /** server 版本低于最低要求（design-managed-config §2）：仅提示不阻断；
   *  结构化存版本号，文案在 UI 层 i18n；达标/无法解析 = null */
  serverVersionWarning: { version: string } | null = null
  /** 官方归档 API 可用（≥2.1.3，design-archive-official-api §1）：连接期
   *  serverInfo 判定缓存——写路径分派与 backfill 闸门共用；2.0.x 走私约回退 */
  private archiveApiReady = false
  /** managed server 崩溃重启进行中的提示（design-managed-config §3.2）：
   *  exit/restart/restart-error 事件驱动；restarted/断开清空 */
  managedNotice: ManagedNotice | null = null
  /** managed server 日志尾部 ring（design-managed-config §4）：chunk 原样累积，
   *  容量 300 超出丢头；disconnect 清空（重连/重启保留——同一条 server 生命线） */
  managedLogLines: string[] = []

  // ---- 留言板（design-board）----
  /** 可用性缓存（§2.3）：键 = 连接生效 baseUrl，内存不持久化（D10：卸载插件后
   *  残留死磁贴的代价 > 每连接一发探测的成本）；unknown/无条目 = 按隐藏展示 */
  boardAvailability: Record<string, BoardAvailability> = {}
  /** board Tab 视图状态（§2.4b）：键 = TabEntity.key = `board:<directory>`。
   *  关 Tab 不清（关闭栈恢复命中，S21）；teardown 清空（跨 profile 防串），
   *  恢复路径从持久投影回填 */
  boardViews: Record<string, BoardTabState> = {}
  /** 连接级 board RPC 实例（D6：插件私约不进 rest-client；doConnect 成功段创建、
   *  teardown 置 null。BoardView 直连轮询用——数据自治，store 不感知拉取） */
  boardRpc: BoardRpc | null = null
  /** 探测目标与缓存键同源（评审 #3）：doConnect 成功段取值——连接生效 baseUrl
   *  （attach = profile.baseUrl；managed = managedStart 返回的生效地址，profile.baseUrl
   *  对 managed 是占位/空值不能作键）+ 凭据；teardown 清空 */
  private boardTarget: { baseUrl: string; username?: string; password?: string } | null = null
  /** ensureBoardProbe 在途去重（同 baseUrl 合并——触发点连发不重复探测） */
  private boardProbeInflight = new Map<string, Promise<void>>()

  // ---- 域数据 ----
  projects: Project[] = []
  sessionsByProject = new Map<string, Map<string, Session>>()
  messagesBySession = new Map<string, Map<string, MessageWithParts>>()
  /**
   * ingestion 丢弃过合成 text part 的消息 id（sessionID → messageID 集）：
   * 空消息守卫（chatEntries）据此区分「parts 在途」（乐观清理与真实 parts
   * 到达之间的窗口，保留显示）与「全合成被滤空」（后台任务回执/compaction
   * 续跑等单合成 part 消息，必须隐藏）——parts:[] 本身无法区分二者。
   * 与 messagesBySession 同生命周期清理。
   */
  private syntheticDroppedBySession = new Map<string, Set<string>>()
  optimisticBySession = new Map<string, OptimisticMessage[]>()
  /**
   * 准入即物化的未投影记账（design-inbox-admission §3.1）：inbox user 项经
   * enqueued 物化进 messagesBySession 后、REST 快照首次见到投影前的 id 集合——
   * 窗口删除豁免 + inbox.cancelled 精确移除的判据。投影确认（mergeMessagePage
   * 页内出现）即摘除；生命周期与 messagesBySession 同（cleanupSessionState）。
   */
  private materializedInbox = new Map<string, Set<string>>()
  /**
   * 会话消息历史分页状态（design-message-history-pagination §4.2）：
   * cursor 锚定当前最旧已加载消息；不变式 `exhausted ⇒ nextCursor == null`，
   * 逆命题不成立——`nextCursor == null` 为「穷尽（exhausted）**或**可重试的
   * 失败态（error，含挂载窗口加载失败种子）」。无条目 = 尚未做过窗口加载
   * （SSE-only/断线重连后），上滚触发时种子。
   */
  sessionPages = new Map<string, { nextCursor: string | null; exhausted: boolean; loading: boolean; error: boolean }>()
  /**
   * 用户后台任务通知（design-subagent-background）：sessionID → 通知列表。
   * 独立于 messagesBySession——通知 id 是客户端 `bg-start:<childID>` 或服务端
   * `msg_…`，与消息混存会污染排序/回滚/空消息守卫/对账窗口删除。
   */
  private noticesBySession = new Map<string, SessionNotice[]>()
  /**
   * 后台 shell 运行中任务（design-shell-background）：sessionID → running
   * ShellInfo[]。数据源 = `reconcileShellTasks` 的 list 对账（`GET /api/shell`
   * 仅 running——C7）；终态收敛主径是 synthetic（C11 恒发），list 只兜底归属。
   */
  private runningShellTasks = new Map<string, ShellInfo[]>()
  /** 本端停止过的 shell id（404 空态文案二分：Discarded/Gone——决策 6） */
  private deletedShellIds = new Set<string>()
  /** 子会话索引惰性缓存（parentID → 直系子会话 id 集）；由 sessionRegistryVersion 驱动重建 */
  private childIndex = new Map<string, Set<string>>()
  private childIndexVersion = -1
  /** 会话注册表版本：任何 upsert/删除/整表替换/清空后自增，触发 childIndex 重建 */
  private sessionRegistryVersion = 0
  /**
   * 已观察的 location 版本（sessionID → 最后权威移动）。session.moved 的
   * time_updated = 事件 created；快照按该时刻拒绝把新 location 回卷成旧值。
   * 仅内存态，连接拆除或会话删除时清理。
   */
  private sessionLocationVersions = new Map<
    string,
    { updated: number; projectID: string; directory: string }
  >()
  /**
   * 会话状态（busy/idle/retry）——纯客户端内存映射，单一事实源：
   * Tab 状态点、左栏指示器、消息流 TypingSlot 都消费它（design-typing-indicator §4）。
   * idle 不落 map（缺省即 idle）；来源见 setSessionStatus（事件驱动）
   * 与 reconcileActiveSnapshot（active 对账，断线窗口收敛）。
   */
  sessionStatus = new Map<string, SessionStatusValue>()
  /** sessionID → 最近一次置位（busy/retry）时刻——active 对账的「新事件守卫」：
   * 置位晚于快照发起 ⇒ 本地状态比快照新（在途竞态），旧快照不得清除 */
  private statusSetAt = new Map<string, number>()
  /** sessionID → 状态来源目录（REST 按目录覆盖合并的权威边界） */
  private statusSources = new Map<string, string>()
  /**
   * retry 保持锁存（design-error-message §3.6）：server 在退避后的每次尝试起点都发
   * busy（processor 每轮首行 status.set(busy)），失败再回 retry——忠实投影会让状态点
   * 红绿交替闪。锁存后 busy 被扣住（投影保持 retry/红），直到出现真实流式进展
   * （内容 part 事件）或终态（idle）才解除。内存态，随 sessionStatus 生命周期。
   */
  private retryHold = new Set<string>()
  /**
   * 未读 ack 去重与退避（design-unread-marker §4.4）：sessionID → 已为哪个 idle
   * 水位发过 `POST /view`（in-flight 或已成功，防事件驱动的重复检查重发同一水位）。
   * `ackTimers` = 失败重试定时器；`ackRetryAttempt` = 退避轮次（基数 250ms、上限 5s）。
   * 纯内存，teardown / disconnect 清空。
   */
  private acknowledged = new Map<string, number>()
  private ackTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private ackRetryAttempt = new Map<string, number>()
  /** 终态补拉在途去重（design-unread-marker §4.3）：按 sessionID 合并重复请求 */
  private unreadRefetchInFlight = new Set<string>()
  // 斜杠命令注册表缓存（全局单份 per-server，目录隔离见 command-cache.ts）
  commandCache: CommandCacheState = initialCommandCache()

  // ---- agent/模型目录（design-agent-model-switch）----
  /** 目录级 agent/模型缓存（SWR：命中即渲染 + 后台重拉覆盖），teardown 清空 */
  modelCatalogs = new Map<string, ModelCatalog>()
  private modelCatalogLoading = new Map<string, Promise<void>>()
  /** 完全加载失败且无缓存的目录——工具条显示「加载失败，点击重试」 */
  private modelCatalogFailed = new Set<string>()
  /** 全局默认 agent/模型（per-profile 持久化 model.defaults） */
  defaults: Record<string, ModelDefaults> = {}
  /** 模型开关（design-model-list）：profileKey → 关闭集（per-profile 持久化
   *  models.disabled，缺省全开）。跟服务器走——不随 teardown 清空，切 profile
   *  读另一切片（与 defaults 同模式）；saveProfiles 删 profile 时清理 */
  disabledModels: Record<string, DisabledModels> = {}
  /**
   * 待处理人机交互（store 级、跨 Tab 存活，与移动端 ServerStore 同构）：
   * 权限以 sessionID 为 key（一会话最多一张在队首）、问题以问题 id 为 key（可多张排队）。
   */
  pendingPermissions = new Map<string, PendingPermission>()
  pendingQuestions = new Map<string, PendingQuestion>()
  // ---- UI 状态 ----
  tabs: TabEntity[] = []
  activeTabKey: string | null = null
  /** 后台任务详情浮层请求版本（design-subagent-background D2/D4）：ChatView 按版本消费 */
  taskDetailVersion = 0
  private pendingTaskDetail: { id: string; label: string | null } | null = null
  /**
   * 关闭栈（design-keyboard-shortcuts §2，Ctrl+Shift+T 恢复）：仅用户主动关闭入栈
   * （pushClosed 选项），上限 20 弃最旧；纯内存不持久化（重启场景由 Tab 记忆覆盖）。
   * 恢复是**作用域内**的（2026-10-12 修订）：只消费 directory = 当前作用域的条目，
   * 其他作用域条目留在栈中
   */
  closedTabs: ClosedTabEntry[] = []
  /**
   * 删除中的 worktree（非阻塞删除，design-layout §工作区行）：key = `projectId\0directory`。
   * removeWorkspace 全程置位（确认弹窗即关，左栏行进禁用/loading 态），finally 清除——
   * 成功行随 sandboxes 移除消失，失败复位行可重试。纯内存（重启后行随快照恢复真实态）。
   */
  deletingWorkspaces = new Set<string>()
  /**
   * 待确认删除的 worktree（左栏删除钮与 Alt+⌫ 同入口，design-keyboard-shortcuts
   * §1.2/§4.1）：非空 = ConfirmDialog 挂载中；确认走 removeWorkspace 非阻塞删除，
   * 取消/关闭清空。上提自 sidebar 本地状态——快捷键与按钮共用同一弹窗路径。
   */
  pendingWorktreeDelete: { directory: string; projectId: string } | null = null
  /**
   * 删除确认预检结果（design-keyboard-shortcuts §4.1，2026-10-12 修订）：
   * deleteKey → vcsStatus 检查态。预检非阻塞（对齐官方 GUI DialogDeleteWorkspace：
   * 慢/失败不挡删除，只切换弹窗状态行文案与着色）；确认恒 force=true——server 的
   * forceRequired 判别被中文 git locale 击穿（活体 2026-10-12），脏态提示不再
   * 依赖 server 错误分支，由本预检承担。取消/重开清位。
   */
  worktreeDirtyChecks = new Map<string, WorktreeDirtyCheck>()
  /**
   * 保留分支提示（design-worktree-branch-sync §2.3）：删除的 worktree 分支含
   * 未合并提交时保留，值为分支名（渲染层 i18n 插值），10s 自动清空；新提示
   * 覆盖旧的。无 toast 基建（同 connectionError 取舍），呈现于左栏工作区列表尾。
   */
  branchNotice: string | null = null
  private branchNoticeTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * 空壳 worktree 目录集（design-worktree-shell-rescue §2.1）：作用域切换时
   * runShell 探测（零建档通道）发现「目录在但 .git 丢失」的登记——会话创建
   * 闸门数据源（createSession 入口拦截，不发带 location 的 POST）。目录卸载
   * （删除完成/对账 diff/被动确证）时移除；探测为 ok/unknown 也清除（fail-open，
   * shell 端点故障不拦会话）。探测点只在切换——定时探测已否决（§2 裁定）。
   */
  brokenWorkspaces = new Set<string>()
  /** 空壳判定（会话创建闸门/UI 呈现数据源） */
  isWorkspaceBroken(directory: string): boolean {
    return this.brokenWorkspaces.has(directory)
  }
  /**
   * 待确认关闭的 Tab（tab-actions closeTabInteractive 置位，Tab 栏 X 钮与
   * Ctrl+W 同入口）：非空 = ConfirmDialog 挂载中；chat 流式中 / 终端运行中
   * 关闭需二次确认——确认走 confirmTabClose（届时重估流式/运行态，弹窗期间
   * 状态可能已变），取消走 cancelTabClose。不设重入守卫：弹窗在时 overlay
   * 闸门拦 Ctrl+W、遮罩盖住 Tab 栏，用户无从再触发。弹窗期间 Tab 被卸载路径
   * 关闭时随 closeTab 清除（防同键重建复挂）；渲染侧另按 Tab 存在性过滤
   *（清空与 emit 之间的瞬态兜底）
   */
  pendingTabClose: { tabKey: string } | null = null
  /**
   * 本端 closeChatTab 在途集合（§17 修订二，SSE 归档回环关闭抑制）：关 Tab=归档
   * 流程"先 PATCH 后 closeTab(pushClosed 入关闭栈)"，SSE 归档回环可能先到——
   * 实时收敛分支抢先关会丢 Ctrl+Shift+T 关闭栈条目，在途期间抑制、交本地收尾
   */
  private closingChatSessions = new Set<string>()
  /** 移动 POST 在途会话（防重复提交；204 后清除，不代表移动已完成） */
  private movingSessions = new Set<string>()
  /** 本端移动前源作用域的激活 Tab（§3.6 真机修订 #2 跟进，review #3）：
   *  移动总是跟随会前置激活被移动 Tab——用户移动前正看同作用域其他 Tab 时，
   *  relocate 的源作用域回填用该值，不被相邻 Tab 兜底覆盖；消费后清除，
   *  POST 失败（无 relocate）在 catch 清除 */
  private moveSourceActive = new Map<string, string | null>()
  /**
   * 拖拽中的会话 Tab 登记（design-session-tab-drag-move §2.2）：chat Tab
   * dragstart 写入、dragend/异常终了清空。dragover 阶段浏览器禁读
   * dataTransfer.getData，左栏行的合法性判定取此带外副本（同 file-ref
   * draggingFileRef 先例）。projectId/directory 取 Tab 实体；僵尸 Tab 字段
   * 空 → 任何行不匹配 = 不可拖放移动（右键菜单经 findSession 兜底不受影响）。
   */
  draggingChatTab: { sessionID: string; projectId: string; directory: string } | null = null
  /**
   * 拖放移动的目标目录（左栏行高亮，design-session-tab-drag-move §2.1）：
   * 悬停合法行设置、悬停回 Tab 条/当前目录行清空；非空 = dragend 提交移动
   * （任意释放位置，同重排序 dragend 提交语义）。仅拖拽期间非空。
   */
  sessionDropTarget: string | null = null
  settingsOpen = false
  /** 打开项目选择器（左栏 "+" 与 Alt+O 同路径；overlay 计数协调浏览器视图显隐） */
  pickerOpen = false
  /**
   * 文件树展开状态按作用域目录记忆（design-file-tree-expand-memory）：
   * key = 作用域 directory（绝对路径），value = 该作用域已展开的相对路径集
   * （目录尾随 /，与渲染 key / toggle 入参同源）。单一事实源 = 本表，
   * `fileTreeExpanded` getter 按当前作用域投影；切作用域不清理（切换回原
   * 作用域即恢复），目录卸载随 unloadWorktreeDirectory 清除。仅内存：
   * 跨重启不恢复（同 design-tab-state-memory 各状态口径）。
   */
  fileTreeExpandedMemory = new Map<string, Set<string>>()
  fileTreeNodes = new Map<string, FileNode[]>()
  /** 当前作用域的展开路径集（无记忆 = 空集，全部收起） */
  get fileTreeExpanded(): ReadonlySet<string> {
    return this.fileTreeExpandedMemory.get(this.scopeQuery.directory) ?? EMPTY_EXPANDED
  }
  /**
   * binary/mimeType：图片预览分发依据（design-image-preview §2.1）；二进制非图占位用。
   * loading/progress（design-file-load-streaming）：在途条目——content 空、
   * loading true，FileView 以加载态/进度条呈现，不进图片/PDF/文本任何分支。
   * etag（design-file-cache-revalidate §2.3）：激活重拉的 If-None-Match 凭据，
   * 随成功落地驻留（304 校验命中 = 缓存条目原样保留）。
   */
  fileContents = new Map<
    string,
    {
      content: string
      binary?: boolean
      mimeType?: string
      etag?: string
      error?: string
      loading?: boolean
      progress?: { received: number; total?: number }
    }
  >()
  /** diff 数据（design-diff-view §3）：key = diffDataKey(type, directory) */
  diffData = new Map<string, { files: FileDiff[]; error?: string; loading?: boolean }>()
  /** diff Tab 选中来源（design-diff-view §2）：key = diffTabKey(directory)；缺省 = uncommitted */
  diffSelectedTypes = new Map<string, DiffTabType>()
  /**
   * 输入草稿（design-compose-draft，移植移动端同名设计）：切 Tab/作用域时输入框
   * 卸载，未发送内容暂存于此，重挂载恢复。写入不 emit——高频键入不得触发整树
   * 重渲染，草稿仅在视图挂载时读一次，无渲染订阅。跨重启持久化经 draftsState
   * 磁盘层（§5，2026-09-11 增补：connect 播种/去抖冲刷）；生命周期与清理点见
   * design-compose-draft §3
   */
  private chatDrafts = new Map<string, string>()
  /** 引导页草稿：按作用域目录（引导页随作用域 key 隔离，见 Workspace 渲染处） */
  private guideDrafts = new Map<string, string>()
  /**
   * 草稿磁盘层（design-compose-draft §5，2026-09-11 增补）：profileKey → 持久
   * 切片。内存 map 是**当前 profile** 的投影——connect 时从切片播种、teardown
   * 前冲刷回切片再清空（切 profile/断连不丢，重启经 doInit → connect 播种恢复）。
   * 写经 500ms 去抖（键入高频）+ 关键时机即时冲刷；快照去重免重复落盘（同
   * persistTabSession 模式）
   */
  private draftsState: Record<string, { chat: Record<string, string>; guide: Record<string, string> }> = {}
  private draftFlushTimer: ReturnType<typeof setTimeout> | null = null
  private lastDraftSnapshot = ""
  /**
   * 输入引用（design-file-reference §2）：key 与草稿同构——sessionID（chat
   * composer）/ 作用域目录（引导页 composer）。纯内存（同草稿 D1）；写入 emit
   * （低频增删，chip 条需重渲染）。清理挂点同草稿 §3：关 chat Tab / 目录卸载 /
   * teardown 全清 / 发送成功；失败保留供重发（移动端 6R-A 模式）
   */
  private fileRefs = new Map<string, FileRef[]>()
  /** 会话附件（design-session-attachments §2）：key 与 fileRefs 同构；
   *  纯内存（同草稿/引用），只存 dataUrl 一份 */
  private attachments = new Map<string, Attachment[]>()
  /**
   * pty 运行时（design-terminal-tab §2，纯内存）：exited = 进程自然退出（只读态，
   * 仅 WS close code 1000 置位——异常断开不标，关闭 Tab 仍尝试 DELETE 防孤儿）。
   * cursor 记忆已移除：组件卸载即销毁 xterm buffer，重挂载是全新 Terminal，
   * connect 不带 cursor 让 server 全量回放（带 cursor 只回放其后增量——语义用
   * 反会导致切回空白，评审 H1）；同 buffer 重连场景本架构不存在。
   *
   * buffer = 已退出 pty 的序列化输出缓存（@xterm/addon-serialize）：组件卸载前
   * 若 pty 已 exited，serialize 导出 ANSI 序列存此（server attach 对 exited pty
   * 抛 ExitedError 无法回放，故需 client 侧缓存以保 Tab 切走再切回可读回滚，
   * 兑现 §1.2「Tab 保持可读回滚直至用户关闭」）。运行中 pty 不缓存——重挂载靠
   * server 全量回放恢复。
   */
  private ptyRuntimes = new Map<
    string,
    { exited: boolean; disconnected: boolean; title: string; attached?: boolean; buffer?: string }
  >()
  /**
   * 浏览器 Tab（design-browser-tab §1.3）：tabKey → viewId（main 进程
   * WebContentsView）；browserStates = main 推送的视图状态（url/title/loading/
   * 前进后退）。纯内存；teardown/关 Tab 时 dispose view
   */
  private browserViewIds = new Map<string, number>()
  browserStates = new Map<number, BrowserViewState>()
  /**
   * 最近访问（design-browser-tab §1.5，2026-09-19）：profileKey → directory →
   * MRU URL 列表（≤5，去重置顶）。**每 Tab 只记打开后首个地址**——后续导航
   * （地址栏再输/页内链接/后退）不再入列，防单次浏览刷屏；恢复路径不重排
   * （上个会话已记过）。落盘 "browser.recents"
   */
  browserRecents: Record<string, Record<string, string[]>> = {}
  /** 每 Tab 首地址已记录标记（§1.5）：新开（真实 URL）/恢复（真实 URL）置位；
   *  欢迎页 Tab（新开/恢复空白）留空——首个导航（地址栏/本地文件）记录时消费 */
  private browserVisitRecorded = new Set<string>()
  /** 全局浮层计数（design-browser-tab §1.2 z-order 对策）：>0 时隐藏全部浏览器
   * 视图（原生视图恒在 DOM 之上，设置弹窗/右键菜单等会被挡）。设置弹窗与
   * 文件树右键菜单挂/卸时 +1/-1 */
  overlayCount = 0
  /**
   * 页面内搜索唤起注册表（design-find-in-page §2.4）：tabKey → Ctrl+F 唤起回调。
   * 挂载注册/卸载注销由组件自持（Tab 注册制精神）——无注册回调的视图 Ctrl+F
   * 放行（代码视图 CM 自持搜索不注册）
   */
  private findRequesters = new Map<string, () => void>()
  /**
   * 作用域最后激活（design-tab-state-memory §2.1）：directory → 最后激活 Tab key；
   * null = 引导页。纯内存（重启无记录，冷启动激活仍走 design-tab-memory §7 记忆
   * 规则）。记录点 = 用户意图激活变更（点击/开 Tab/引导页）+ closeTab 激活回退
   *（含死会话收敛连带——回退结果即新的可见选中态）；restoreScopeTabs 激活解析
   * 本身是消费方不回写。**目录卸载路径（关项目/删工作区/关 global 目录）的清除
   * 必须放在关 Tab 循环之后**——回退钩子会重建条目，先删会被写回（重开误落引导页）
   */
  private scopeActiveKeys = new Map<string, string | null>()
  /**
   * 文件视图状态（design-tab-state-memory §2.2）：绝对路径 → {模式, 当前模式滚动偏移}。
   * 模式与偏移成对（非激活模式偏移不保留）；写入不 emit（滚动高频）
   */
  private fileViewStates = new Map<string, FilePosition>()
  /**
   * 消息流滚动位置（design-tab-state-memory §2.3）：sessionID → {scrollTop, 头部消息 id}。
   * 贴底 = 无条目（切回贴底是默认）；写入不 emit（滚动高频）
   */
  private chatScrollTops = new Map<string, ChatPosition>()
  /**
   * 专注态记忆（design-focus-mode §3.2b，2026-10-18 交互改版）：编辑面键 →
   * 在专注模式（chat = sessionID、引导页 = 作用域目录）。切 Tab/切作用域再回
   * 由视图重挂载读回复位；进入置位、退出意图即清。纯内存、不跨重启
   * （chatScrollTops 同模式）；写入不 emit（低频，相位由视图局部驱动）
   */
  private focusModes = new Map<string, boolean>()
  /**
   * TOC 状态（design-tab-state-memory §2.4）：绝对路径 → {visible 用户显式显隐
   *（缺省 = 随宽度默认），folded 折叠章节的标题文本}。折叠按文本标识——重挂载
   * 后标题元素重建，按文本匹配仍存活的章节；章节文本重复则同折叠。低频写入不 emit
   */
  private tocStates = new Map<string, { visible?: boolean; folded: string[] }>()
  /**
   * 图片视图状态（design-image-preview §2.6，2026-11-27 增补）：绝对路径 →
   * {scale 缩放系数（null = 适应窗口）, left/top 滚动容器偏移（拖动平移/滚轮锚定
   * 的落点）}。切 Tab 重挂载恢复，缩放与平移成对；写入不 emit（滚轮/滚动高频，
   * 同 fileViewStates 模式）。纯内存、不跨重启；关 Tab 清条目（重开回默认）
   */
  private imageViewStates = new Map<string, { scale: number | null; left: number; top: number }>()
  /**
   * diff 视图状态（design-tab-state-memory §2.5）：diffTabKey(directory) →
   * {foldOpen 全局折叠意图, fileOpens 逐文件开合覆盖表, scrollTop 滚动偏移}。
   * 开合单一事实源 = 默认意图 + 覆盖表（open = 覆盖值 ?? foldOpen），手动展开/
   * 折叠均可跨卸载表达。纯内存、不跨重启；写入不 emit（滚动高频 + 折叠低频
   * 同 fileViewState 模式）
   */
  private diffViewStates = new Map<
    string,
    { foldOpen: boolean; fileOpens: ReadonlyMap<string, boolean>; scrollTop: number }
  >()

  // ---- 内部 ----
  /** 唯一 REST client（v2；连接成功置位、teardown 置 null——全 store 的连接哨兵） */
  private client: RestClient | null = null
  /** 对账引擎（SSE 断连恢复后重拉快照，挂载于 connect；deps.client 即唯一 client） */
  private reconciler: Reconciler | null = null
  private listeners = new Set<Listener>()
  private snapshotHandlers: Array<() => void> = []

  subscribe = (fn: Listener) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  emit = () => {
    for (const fn of this.listeners) fn()
    // 未读 ack 单入口（design-unread-marker §4.2）：每次状态通知后检查「当前激活
    // chat Tab 是否未读」——点开即清、停留即保持（激活 Tab + 未读 ⇒ POST /view）。
    // 幂等 + 去重（acknowledged）；POST 异步 fire-and-forget，不在 emit 内阻塞。
    this.maybeAckActiveSession()
  }

  // ============ 初始化 ============

  private initPromise: Promise<void> | null = null

  /** 幂等 init（StrictMode 双调用/重复挂载防护） */
  init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.doInit()
    }
    return this.initPromise
  }

  private async doInit() {
    // 浏览器视图状态订阅（design-browser-tab §1.1：main → renderer 推送）
    window.desktop.onBrowserViewState?.((state) => {
      if (state && typeof state.viewId === "number") this.applyBrowserState(state)
    })
    // managed server 事件订阅（design-managed-config §3.2/§4：log/exit/restart*/
    // restarted——崩溃自动重启的通知与日志可观察）
    window.desktop.onManagedEvent?.((payload) => this.applyManagedEvent(payload))
    // 孤儿视图清理（design-tab-session-restore §4）：renderer 重载后旧 WebContentsView
    // 注册表在 main 存活但本端丢失映射（重载前可见的会绘制在新 DOM 之上）——起步全量
    // dispose；首启无视图为 no-op。PDF 文件 Tab 视图激活重挂载时懒建，不受影响
    window.desktop.browserViewDisposeAll?.()
    const profileData = (await window.desktop.storeGet("connection.profiles")) ?? {
      profiles: [],
      activeId: null,
    }
    this.profiles = profileData.profiles
    this.activeProfileId = profileData.activeId
    // v1→v2 global 键迁移统一在 doConnect（projects 落地后）执行（M1b）：此处
    // projects 未知无法按 worktree 匹配；旧键在迁移前对 openedEntries 不可见（无
    // 行渲染、无作用域恢复），无损
    this.projectStates = (await window.desktop.storeGet("project.state")) ?? {}
    this.tabMemory = (await window.desktop.storeGet("tabs.memory")) ?? {}
    // 会话层逐切片校验（design-tab-session-restore §2）：坏切片/坏条目丢弃，等效无记录
    this.tabSession = sanitizeTabSessionMap(await window.desktop.storeGet("tabs.session"))
    this.lastSessionSnapshot = JSON.stringify(this.tabSession)
    // 最近访问（design-browser-tab §1.5）：逐切片校验（同 tabs.session 口径）——
    // 坏切片/坏条目丢弃，URL 过滤非串、截断 5，等效无记录
    this.browserRecents = sanitizeBrowserRecents(await window.desktop.storeGet("browser.recents"))
    this.localeMode = (await window.desktop.storeGet("locale.mode")) ?? "auto"
    this.defaults = (await window.desktop.storeGet("model.defaults")) ?? {}
    // 模型开关（design-model-list）：坏切片/坏键丢弃等效无记录（逐切片校验口径）
    this.disabledModels = sanitizeDisabledModels(await window.desktop.storeGet("models.disabled"))
    this.showThinking = (await window.desktop.storeGet("chat.showThinking")) ?? false
    // 草稿磁盘层读入（design-compose-draft §5）：坏切片丢弃等效无记录；播种在
    // connect 的 teardown 之后（teardown 清内存 map，播种从本切片重建）
    this.draftsState = sanitizeDraftsState(await window.desktop.storeGet("drafts.state"))
    // 退出冲刷（§5）：关闭窗口/退出时去抖定时器不再有机会落地——pagehide/
    // beforeunload 即时冲刷一次（幂等；main 侧 will-quit 同步写兜底队列截断）
    const flushOnExit = () => {
      if (this.draftFlushTimer != null) {
        clearTimeout(this.draftFlushTimer)
        this.draftFlushTimer = null
      }
      this.flushDrafts()
    }
    window.addEventListener("pagehide", flushOnExit)
    window.addEventListener("beforeunload", flushOnExit)
    const layout = await window.desktop.storeGet("layout.state")
    if (layout) {
      // 读入 clamp：持久化值可能来自旧版本/手改 store.json，越界值收敛回约束区间，
      // 折叠态布尔归一（缺字段/非布尔值按 false）
      this.layoutLeftWidth = clampPanelWidth("left", layout.leftWidth)
      this.layoutRightWidth = clampPanelWidth("right", layout.rightWidth)
      this.layoutLeftCollapsed = !!layout.leftCollapsed
      this.layoutRightCollapsed = !!layout.rightCollapsed
    }

    if (this.activeProfileId) {
      await this.connect()
    }
    // 欢迎屏触发（design-welcome-screen §1）：启动时无激活 profile
    this.welcomeOpen = !this.activeProfileId
    this.emit()
  }

  // ============ 连接 ============

  get activeProfile(): ConnectionProfile | null {
    return this.profiles.find((p) => p.id === this.activeProfileId) ?? null
  }

  getActiveClient(): RestClient | null {
    return this.client
  }

  get baseUrl(): string | null {
    return this.managedBaseUrl ?? this.activeProfile?.baseUrl ?? null
  }

  /** 本机 server 判定（design-html-preview §3.4 路由闸门，2026-11-19 恢复预览时增）：
   *  baseUrl 回环 = 本地（.html 默认浏览器 Tab，file:// 可直读同机路径）；非回环
   *  = 远程 attach（file:// 指向远端路径，本地导航必败 → .html 默认文件 Tab 预览）。
   *  managed server 恒本机 spawn，其 baseUrl 亦回环，无需特判 */
  get isLocalServer(): boolean {
    return isLoopbackBaseUrl(this.baseUrl)
  }

  /** connect 选项：openPickerAfter = 连接成功且无已打开项目时打开项目列表
   *  的一次性标记（design-guided-add-server 修订：新增服务器连接后直达项目
   *  选择；启动重连/切换 profile 的 connect 不带，落空态引导） */
  private openPickerAfterConnect = false

  async connect(opts?: { openPickerAfter?: boolean }) {
    if (opts?.openPickerAfter) this.openPickerAfterConnect = true
    // 串行化（review 2026-09-04）：connect 并发重入（activate 的 connect 在途时
    // "restarted" 事件再入）会双 teardown/双恢复——第二次的 teardownConnection
    // 拆第一次正在 restore 的状态，恢复链对已清空容器解引用。在途时只记一次
    // 排队，完成后由队列触发重连（拿到最新 baseUrl/凭据）
    if (this.connectInFlight) {
      this.connectQueued = true
      return
    }
    this.connectInFlight = true
    try {
      await this.doConnect()
    } finally {
      this.connectInFlight = false
      if (this.connectQueued) {
        this.connectQueued = false
        void this.connect()
      }
    }
  }

  private async doConnect() {
    const profile = this.activeProfile
    if (!profile) return
    // 代际校验（review 第二轮）：disconnect/切 profile 后本段作废
    const epoch = this.connectEpoch
    const stale = () => epoch !== this.connectEpoch
    // 连接前先拆干净旧连接（SSE、域数据、Tab）——防跨 profile 状态串台
    this.teardownConnection()
    // 草稿播种（design-compose-draft §5 磁盘层）：teardown 已把内存 map 冲刷回
    // 旧 profile 切片并清空，此处从**本 profile** 的持久切片重建——切 profile
    // 各归其切片（防串，同 projectStates 键维度）、重启/断连重连恢复
    this.seedDrafts()
    this.connectionState = "connecting"
    this.connectionError = null
    // 版本提示随新连接重算（review 第二轮：断开后不再残留上一台的告警）
    this.serverVersionWarning = null
    this.archiveApiReady = false
    this.emit()

    let baseUrl = profile.baseUrl
    let username = profile.username
    let password = profile.password
    if (profile.mode === "managed") {
      const res = await window.desktop.managedStart({ binaryPath: profile.binaryPath || undefined })
      if (stale()) return
      if (!res.ok || !res.baseUrl) {
        this.connectionState = "disconnected"
        this.connectionError = res.error ?? "managed 启动失败"
        this.emit()
        return
      }
      baseUrl = res.baseUrl
      // managed 模式：主进程生成的凭据（spawn 时注入 OPENCODE_SERVER_PASSWORD）
      username = res.username ?? "opencode"
      password = res.password
      this.managedBaseUrl = baseUrl
    }

    const client = new RestClient({ baseUrl, username, password })
    // 死目录被动确证回调（todo-error-body-tag #3）：withLocation 收到
    // LocationNotFoundError 即时收敛（unload+evict），不等 60s 对账；
    // IPC 落盘等链路失败不裸抛（void 无接住方——warn 留痕同 evict 降级风格）
    client.onDeadLocation = (directory) => {
      this.handleDeadLocation(directory).catch((e) => {
        console.warn(`[worktree] 死目录被动收敛失败: ${directory}`, e)
      })
    }
    let projects: Project[]
    try {
      // v2 探活（GET /api/info，取代 v1 /global/health）：v1 server 对未知 /api 路径
      // 返回 SPA fallback（200 HTML）或 404 → ApiError unsupported/not-found →
      // 明确报错指引（双兼容裁定：v0.5 起仅支持 v2，不做协议分派）
      const info = await client.serverInfo()
      if (stale()) return
      // 版本下限校验：v2 以 GA（2.0.0）为下限，仅提示不阻断
      this.serverVersionWarning = belowMinServerVersion(info.version, MIN_SERVER_VERSION_V2)
        ? { version: info.version }
        : null
      // 官方归档写路径闸门（design-archive-official-api §1）：探活已拉 serverInfo，
      // 连接期缓存判定，写路径分派与 backfill 共用
      this.archiveApiReady = !belowMinServerVersion(info.version, "2.1.3")
      projects = (await client.listProjects()).map(toInternalProject)
    } catch (e) {
      if (stale()) return
      this.connectionState = "disconnected"
      this.connectionError = connectProbeError(e)
      this.emit()
      return
    }
    if (stale()) return

    // 全部快照成功后才暴露 client（失败路径不悬挂）
    this.client = client
    this.projects = projects
    // v1→v2 持久化键迁移（M1b，连接期一次）：global\0<dir> entry 键与
    // currentProjectId="global" 按 worktree 匹配转项目 ID（含伪项目行）；未匹配
    // （零会话目录无项目行）的键丢弃——可经选择器重开。projectStates 已整体
    // 载入内存，全部 profile 切片一并迁移。
    // 评审 2026-09-28 增补：tabs.memory/tabs.session 的 projectId="global"
    // 遗留同源归一（记忆匹配/forgetProjectMemory/sessionEntryOwned 均按
    // projectId 精确比对，遗留值会退化为首次全量打开且清理不到）
    {
      let stateChanged = false
      for (const key of Object.keys(this.projectStates)) {
        if (migrateLegacyGlobalState(this.projectStates[key]!, projects)) stateChanged = true
      }
      const memoryChanged = migrateLegacyMemoryProjectIds(this.tabMemory, projects)
      const sessionChanged = migrateLegacyPersistedProjectIds(this.tabSession, projects)
      if (stateChanged)
        void window.desktop.storeSet("project.state", this.projectStates).catch(() => {})
      if (memoryChanged)
        void window.desktop.storeSet("tabs.memory", this.tabMemory).catch(() => {})
      if (sessionChanged)
        void window.desktop.storeSet("tabs.session", this.tabSession).catch(() => {})
    }
    // 项目身份归一化（design-project-identity §3.2）：同路径多 projectID 分裂的
    // 持久化/运行时键归一到当前行。**后于 v1 迁移块**（review 2026-11-09 #1：
    // 迁移按 worktree 匹配在分裂路径上可能输出旧行 id——byDir 末行胜——归一
    // 收在其后兜底）；先于库存合并（worktreeDirs 重键后 union 才能对准当前行）
    this.normalizeProjectIdentities()
    // 连接归属切片键落位（teardown 外科修剪用它定位；见 sessionProfileKey 注释）
    this.sessionProfileKey = this.profileKey()
    // 生效凭据（managed 模式为主进程生成值）——后续 SSE 重建统一使用
    this.sseCreds = { username, password }
    // 留言板探测触发点 1（design-board §2.3/D4）：连接生命周期挂点——生效 baseUrl
    // 建连接级 RPC + 缓存键（managed 生效地址 ≠ profile.baseUrl 占位值，S17）；
    // 探测一发纳入本段代际（越代放弃），fire-and-forget 不阻塞连接
    this.boardTarget = { baseUrl, username, password }
    this.boardRpc = new BoardRpc(this.boardTarget)
    this.ensureBoardProbe()

    // 恢复期 guard 提前段位（review 2026-09-03，design-tab-session-restore §5 空 live
    // 守卫）：client 暴露后到恢复段结束前的网络窗口（发现/默认项目/快照拉取）内，
    // 用户动作（Ctrl+T / Tab 条 "+"）触发的会话层派生会以空 live 态覆写持久切片——
    // 正是 restoreTabSession 即将读取的输入。恢复段收尾统一固化
    this.restoringTabs = true
    try {
      // v2 无 global 项目（用户裁定 2026-09-28，A 方案）：非 git 目录 = 目录哈希
      // 伪项目行，项目列表本身即发现源——refreshGlobalSessions（v1 scope=project
      // 发现快照）退役；新目录出现靠 60s syncWorktrees diff + M3 的 project.updated
      // 事件接力。v1 global 特殊路径已惰化，M1b 整体删除。

      // 打开项目的快照 + 订阅
      await this.refreshAllOpenedProjects()
      if (stale()) return
      // 重连段重拉已展开目录（design-file-tree-expand-memory，review 2026-11-19 #1）：
      // teardown 的 resetFileTree 清节点时不重拉（当时作用域为空），恢复不经
      // setCurrentWorkspace、无人补拉——记忆的展开目录会一直「箭头展开但空壳」。
      // 此处 projects/projectStates 已就位，投影即恢复作用域
      this.repullExpandedDirs()
      // 启动/重连恢复作用域的空壳探测（design-worktree-shell-rescue §2.1，
      // 2026-11-03 复测补丁）：恢复不走 setCurrentWorkspace——不探测则
      // brokenWorkspaces 空集，闸门对「刷新页面（Ctrl+R）后停在空壳作用域」
      // 失效（实测 sunny-sailor）
      this.probeRestoredWorkspaceScope()
      // 启动恢复（design-tab-memory §8 + design-tab-session-restore §3）：逐作用域按记忆
      // 重建 chat Tab（不动激活）→ 会话层恢复非 chat 实体 + 模板序合并 + scopeActive
      // 播种 → 当前作用域含激活规则（规则 1.5 消费播种记录——任意 kind/引导页跨重启）。
      // 须在快照落地之后（WT-2 教训）；恢复期 guard 内不落会话盘，收尾统一固化
      {
        const slice = this.tabMemory[this.profileKey()] ?? {}
        for (const p of this.openedProjects) {
          const dirs = [...new Set([p.worktree, ...(p.sandboxes ?? [])])]
          for (const dir of dirs) {
            if (slice[dir]) this.restoreScopeTabs(dir, false)
          }
        }
        await this.restoreTabSession()
        if (stale()) return
        this.restoreScopeTabs(this.scopeDirectory(), true)
      }
    } finally {
      this.restoringTabs = false
    }
    this.persistTabSession()
    this.startSse()
    this.startWorktreeSyncTimer()
    this.startReconcileTimer()
    // 冷启动 pending 回填（离线期间产生的授权/问题请求）
    void this.backfillPending()
    this.connectionState = "streaming"
    // 新增服务器的一次性直达（design-guided-add-server 修订）：连接成功且无已
    // 打开项目时打开项目列表（用户从设置/欢迎屏新增服务器即待选项目）；已打开
    // 项目的 profile（既有用户重连/切换）不弹——空态引导足够。消费即清，失败
    // 路径（上方早退）保留标记到下次成功连接，避免半途连接丢入口
    if (this.openPickerAfterConnect) {
      this.openPickerAfterConnect = false
      if (this.openedProjects.length === 0) this.openProjectPicker()
    }
    // 连接成功清 managed 退避提示：主进程侧显式 start() 取代排队重启时不发
    // restarted 事件，notice 会残留（崩溃 → 排队 → 用户动作触发 connect 的路径）
    this.managedNotice = null
    // 注意：welcomeOpen 不在此关闭——provider/默认模型检查须在 WelcomeScreen
    // 仍挂载时进行（design-welcome-screen §5），检查完成（或失败）后由其自行关闭
    this.emit()
  }

  async disconnect() {
    // 代际递增作废在途 doConnect（review 第二轮）：其各 await 边界校验后整段放弃，
    // 不会把 client/tabs 落回已拆除的状态之上
    this.connectEpoch++
    // 排队 connect 一并作废（review 第二轮 P2）：否则 finally 冲刷会在用户明确
    // 断开后重新 spawn managed server 并重连
    this.connectQueued = false
    if (this.activeProfile?.mode === "managed") {
      await window.desktop.managedStop()
    }
    this.teardownConnection()
    this.connectionState = "disconnected"
    // managed 可观察状态随连接结束清空（design-managed-config §4）
    this.managedNotice = null
    this.managedLogLines = []
    this.serverVersionWarning = null
    this.archiveApiReady = false
    this.emit()
  }

  /** managed:event 事件应用（design-managed-config §3.2/§4）；
   *  disconnected 态整体忽略（review 第三轮 P3）：断开后迟到的 restarted 不
   *  复活连接/server，迟到的 exit/restart/log 不重写已清空的观察状态 */
  private applyManagedEvent(payload: string) {
    if (this.connectionState === "disconnected") return
    let e: { event?: string; data?: unknown }
    try {
      e = JSON.parse(payload) as { event?: string; data?: unknown }
    } catch {
      return
    }
    switch (e.event) {
      case "log":
        if (typeof e.data === "string") {
          this.managedLogLines.push(e.data)
          if (this.managedLogLines.length > 300) {
            this.managedLogLines.splice(0, this.managedLogLines.length - 300)
          }
          this.emit()
        }
        break
      case "exit": {
        const d = e.data as { code?: number | null; signal?: string | null } | undefined
        this.managedNotice = {
          kind: "exit",
          code: d?.code ?? null,
          signal: d?.signal ?? null,
        }
        this.emit()
        break
      }
      case "restart": {
        const d = e.data as { attempt?: number; delayMs?: number } | undefined
        this.managedNotice = {
          kind: "restart",
          attempt: d?.attempt ?? 0,
          delayMs: d?.delayMs ?? 0,
        }
        this.emit()
        break
      }
      case "restart-error": {
        const d = e.data as { attempt?: number; error?: string } | undefined
        this.managedNotice = {
          kind: "restart-error",
          attempt: d?.attempt ?? 0,
          error: d?.error ?? "",
        }
        this.emit()
        break
      }
      case "restarted": {
        // 重启成功：清提示；managed 连接走既有全量对账（teardown + 快照 + 恢复，
        // 新 baseUrl/凭据由 managedStart 返回值接管——child 存活时直接返回现行信息）
        this.managedNotice = null
        this.emit()
        if (this.activeProfile?.mode === "managed") {
          void this.connect()
        }
        break
      }
      default:
        break
    }
  }

  /** 拆除连接相关的一切运行时状态（SSE、域数据、Tab、managed 地址） */
  private teardownConnection() {
    // 会话层修剪输入捕获（design-tab-session-restore §6）：须在下方清空 live 态之前——
    // 有 terminal Tab / browser view = pty 将被杀 / view 将被 dispose（不可恢复）；
    // 空 live（刷新路径的新 store teardown）两者皆空 → 不动持久层。
    // browser view 计数只认 browser Tab 的注册（PDF 文件 Tab 视图同用注册表——它们
    // 属 file 条目、重连可恢复且激活懒建，不得推高 browser 修剪标记）
    const sessionKeyForPrune = this.sessionProfileKey
    const hadTerminalTabs = this.tabs.some((t) => t.kind === "terminal")
    const hadBrowserViews = this.tabs.some(
      (t) => t.kind === "browser" && this.browserViewIds.has(t.key),
    )
    this.sseSubscriber?.stop()
    this.sseSubscriber = null
    // pty 全杀（fire-and-forget）+ 运行时全清——**必须在 client 置 null 之前**
    // 执行（评审 H2：置 null 后再杀是死代码，远程 server 留孤儿进程）
    const killClient = this.client
    if (killClient) {
      for (const tab of this.tabs) {
        if (tab.kind !== "terminal" || !tab.directory) continue
        if (!this.ptyRuntimes.get(tab.key.slice("terminal:".length))?.exited) {
          void killClient.deletePty(tab.key.slice("terminal:".length), tab.directory).catch(() => {})
        }
      }
    }
    this.ptyRuntimes.clear()
    // 浏览器视图全部 dispose（main 侧注册表同步清理；teardown 后 renderer 仍可用 IPC）
    for (const viewId of this.browserViewIds.values()) window.desktop.browserViewDispose(viewId)
    this.browserViewIds.clear()
    this.browserStates.clear()
    // 首地址标记全清（§1.5 review）：tabs 已清而 URL 键跨 profile 复用，残留标记
    // 会吞掉重连后同 URL Tab 的首地址记录（recents 本身是磁盘态，不受 teardown 影响）
    this.browserVisitRecorded.clear()
    this.overlayCount = 0
    // 搜索唤起注册随连接拆除清空（design-find-in-page：组件随后全部卸载自注销，
    // 此处防御 teardown 时序下的陈旧回调引用）
    this.findRequesters.clear()
    // 未读 ack 内存态与退避定时器随连接拆除清空（design-unread-marker §4.4）
    this.clearUnreadAckState()
    // 项目选择器随连接拆除复位（overlayCount 已清零，同步标志位防重连后残留：
    // openProjectPicker 的已开短路会吃掉新一次直达）
    this.pickerOpen = false
    this.client = null
    this.managedBaseUrl = null
    // 留言板连接态随连接拆除（design-board §2.4）：RPC 实例与探测目标失效，
    // 视图状态内存清空（持久投影切片保留——切回 profile 经 restoreTabSession
    // 回填，S18；可用性缓存不清——按生效 baseUrl 跨连接复用，S6）
    this.boardRpc = null
    this.boardTarget = null
    this.boardViews = {}
    // 探测在途占位随连接作废（评审二轮 #1）：不清则同地址探测窗口内（上限 15s）
    // 快速重连时新 ensureBoardProbe 被旧占位跳过、旧探测又被代际守卫丢弃——两头
    // 落空，availability 停在 unknown 直到下次触发点
    this.boardProbeInflight.clear()
    this.projects = []
    // 身份索引随连接拆除失效（design-project-identity：残留会让归一把 id 改写
    // 到已不存在的行——空 projects 重建即 null）
    this.projectIdentity = null
    // worktree 库存随连接拆除清空（v2 权威源；重连时 refreshAllOpenedProjects
    // 重新 refresh+list 载入）
    this.worktreeDirs.clear()
    this.provisionalWorktreeDirs.clear()
    // 死目录语义化状态同拆（todo-error-body-tag）：最近删除集随连接失效（对账
    // 重载后不再依赖旧判据），在途收敛去重防御悬挂
    this.recentlyDeletedLocations.clear()
    this.deadLocationHandling.clear()
    this.sessionsByProject.clear()
    this.sessionRegistryVersion++
    this.sessionLocationVersions.clear()
    this.movingSessions.clear()
    this.childIndex.clear()
    this.childIndexVersion = -1
    this.noticesBySession.clear()
    this.runningShellTasks.clear()
    this.deletedShellIds.clear()
    this.pendingTaskDetail = null
    this.messagesBySession.clear()
    this.syntheticDroppedBySession.clear()
    this.sessionPages.clear()
    this.pendingPartsMap.clear()
    this.optimisticBySession.clear()
    this.materializedInbox.clear()
    // 引用全清（design-file-reference §2，与草稿同寿命）+ 附件（design-session-attachments §2）
    this.fileRefs.clear()
    this.attachments.clear()
    this.sessionStatus.clear()
    this.statusSetAt.clear()
    this.statusSources.clear()
    this.retryHold.clear()
    this.pendingPermissions.clear()
    this.pendingQuestions.clear()
    this.revertDrafts.clear()
    this.revertDraftConsumed.clear()
    this.manualDraftSeeds.clear()
    this.commandEchoMessages.clear()
    this.commandEchoPending.clear()
    // 草稿冲刷后清空（design-compose-draft §5 磁盘层）：内存 map 归属**连接切片键**
    // （切 profile 时 activeProfileId 已指向新 profile，不能按它定位）；冲刷过才清
    // ——同 profile 重连经 seedDrafts 原样恢复，切 profile 各归其切片。连接从未
    // 建立（sessionProfileKey == null）时 map 必空，跳过。挂起的去抖定时器一并
    // 取消——冲刷已序列化当前 map（定时器只是延迟的磁盘写，无新增信息），且
    // 清除后不再有"teardown 后迟到触发"的写路径
    if (this.draftFlushTimer != null) {
      clearTimeout(this.draftFlushTimer)
      this.draftFlushTimer = null
    }
    if (this.sessionProfileKey != null) this.flushDrafts(this.sessionProfileKey)
    this.chatDrafts.clear()
    this.guideDrafts.clear()
    this.scopeActiveKeys.clear()
    this.fileViewStates.clear()
    this.chatScrollTops.clear()
    this.focusModes.clear()
    this.tocStates.clear()
    this.imageViewStates.clear()
    this.diffViewStates.clear()
    this.tabs = []
    this.activeTabKey = null
    // 会话层外科式修剪（design-tab-session-restore §6）：pty 已杀 / view 已 dispose 的
    // 实体重连不可恢复——从持久层剔除对应 kind 条目（chat/file/diff 保留，重连恢复），
    // 指向被剔除实体的 scopeActive 悬挂指针同步清除（规则 1.5 虽会校验失效，但残留
    // 指针会被反复播种/派生回持久层，直到该作用域发生真实激活——review 二轮）。
    // 按**连接归属切片**修剪（sessionProfileKey，非 activeProfileId——切 profile 时
    // 后者已指向新 profile）；同帧无该类实体则跳过
    if (sessionKeyForPrune != null && (hadTerminalTabs || hadBrowserViews)) {
      const sess = this.tabSession[sessionKeyForPrune]
      if (sess) {
        const removedKeys = new Set(
          sess.tabs
            .filter(
              (t) =>
                (hadTerminalTabs && t.kind === "terminal") || (hadBrowserViews && t.kind === "browser"),
            )
            .map((t) => t.key),
        )
        if (removedKeys.size > 0) {
          const scopeActive = { ...sess.scopeActive }
          for (const [dir, key] of Object.entries(scopeActive)) {
            if (key != null && removedKeys.has(key)) delete scopeActive[dir]
          }
          this.tabSession[sessionKeyForPrune] = {
            tabs: sess.tabs.filter((t) => !removedKeys.has(t.key)),
            scopeActive,
          }
          this.lastSessionSnapshot = ""
          void window.desktop.storeSet("tabs.session", this.tabSession).catch(() => {})
        }
      }
    }
    this.sessionProfileKey = null
    this.diffData.clear()
    this.diffSelectedTypes.clear()
    this.commandCache = initialCommandCache()
    // 在途 fetch 无法中断；迟到的结果由 refreshCommands 的 client 身份守卫丢弃
    this.commandsInFlight.clear()
    // dispose 等待全部兑现放弃（后续 client 身份守卫丢弃），防跨连接误等
    this.clearFileWatchTimers()
    // 文件监听注册记录随连接作废（design-file-watcher §7.3）：不发取消请求（client
    // 已置 null，由 server 侧 24 小时过期回收）；能力态重置——重连的 server 可能
    // 不是同一台。在途操作只清本地索引，旧回执由 client 身份与操作代次丢弃
    this.fileWatchArmed.clear()
    this.fileWatchLatestOperation.clear()
    this.fileWatchInflight.clear()
    this.fileWatchUnsupported = false
    this.fileReloadSeqs.clear()
    this.stopWorktreeSyncTimer()
    this.stopReconcileTimer()
    this.snapshottedDirs.clear()
    // agent/模型目录：切 profile 全量重建（与命令缓存同模式）
    this.modelCatalogs.clear()
    this.modelCatalogLoading.clear()
    this.modelCatalogFailed.clear()
    this.resetFileTree()
  }

  private async refreshAllOpenedProjects() {
    // worktree 库存先行（v2 权威源，含 refresh 对账）：会话快照的目录集 =
    // worktree ∪ sandboxes（WT-1：worktree 会话只有逐目录快照可达），库存合并
    // 必须在快照拉取前完成。外层限 3 × 内层（快照目录 3）与单一 opened 并发，
    // 嵌套乘积 ≤ 6 ≈ 空闲槽（1 条 SSE 常驻后 5 槽 + 排队余量）
    await runLimited(
      this.openedProjects.filter((p) => p.vcs),
      3,
      async (p) => {
        await this.loadWorktreeInventory(p.id, { refresh: true })
      },
    )
    await runLimited(this.openedProjects, 2, (p) => this.refreshSessionsForProject(p))
  }

  /**
   * 快照中的 location 是否可覆盖本地值。移动事件与源/目标快照可能乱序：
   * 旧源快照不得在 session.moved 后把会话移回去。相同 updated 的冲突快照也
   * 服从已观察的移动事件（server 以事件 created 写 time_updated）。
   */
  private shouldApplySnapshotLocation(next: Session, local: Session | null): boolean {
    const version = this.sessionLocationVersions.get(next.id)
    if (
      version &&
      (version.directory !== next.directory || version.projectID !== next.projectID) &&
      next.time.updated <= version.updated
    ) {
      return false
    }
    return !local || next.time.updated >= local.time.updated
  }

  /**
   * 会话 location 的单一写路径（session.moved / 快照兜底）。chat Tab 只改归属，
   * 不改 key、不关 Tab，因此消息、草稿、引用与滚动状态原样保留。激活 Tab 移动时
   * 当前作用域跟随目标；后台 Tab 移动不切换用户正在查看的作用域。
   */
  private relocateSession(next: Session): boolean {
    const sessionID = next.id
    // 身份归一（design-project-identity §3.3）：session.moved/快照兜底可能携
    // 旧行 pid——归一后才不落入「targetProject 不在 openedProjects → 误关
    // Tab」分支（存量 Tab 消失路径之一）
    {
      const pid = normalizeProjectId(this.projectIdentity, next.projectID)
      if (pid !== next.projectID) next = { ...next, projectID: pid }
    }
    const key = `chat:${sessionID}`
    const local = this.findSession(sessionID)
    const tab = this.tabs.find((t) => t.kind === "chat" && t.key === key)
    if (!local && !tab) return false
    // 快照兜底也遵守 idle/viewed 单调水位。先在 relocation 入口合并，
    // 避免整对象替换后丢失本地已读 ack，再由普通快照合并二次保证。
    if (local) next = { ...next, time: mergeMonotoneSessionTime(local.time, next.time) }
    const previousDirectory = local?.directory ?? tab?.directory ?? ""
    const previousProjectID = local?.projectID ?? tab?.projectId ?? ""
    this.sessionLocationVersions.set(sessionID, {
      updated: next.time.updated,
      projectID: next.projectID,
      directory: next.directory,
    })

    const targetProject = this.openedProjects.find((p) => p.id === next.projectID)
    if (
      targetProject &&
      targetProject.worktree !== next.directory &&
      !(targetProject.sandboxes ?? []).includes(next.directory)
    ) {
      // 他端新建 worktree 后，session.moved 可能先于库存刷新到达。事件本身
      // 已证明目标存在：先纳入内部作用域集并保留 Tab/草稿锚点，等待库存对账；
      // 不得把「尚未发现」误判为「移出已打开项目」而清除运行时状态。
      targetProject.sandboxes = [...(targetProject.sandboxes ?? []), next.directory]
      this.provisionalWorktreeDirs.set(next.directory, next.projectID)
    }
    // 移出本端已打开的作用域：按目录卸载处理。重新打开目标项目时由快照恢复。
    if (!targetProject) {
      if (local) {
        this.sessionsByProject.get(local.projectID)?.delete(sessionID)
        this.sessionRegistryVersion++
      }
      if (tab) this.closeTab(key, { archive: false })
      this.cleanupSessionState(sessionID)
      this.setSessionStatus(sessionID, { type: "idle" })
      this.dropPendingForSession(sessionID)
      this.emit()
      return true
    }

    const sourceTabs = previousDirectory ? this.tabs.filter((t) => t.directory === previousDirectory) : []
    const sourcePos = sourceTabs.findIndex((t) => t.key === key)
    const sourceAfter = sourceTabs.filter((t) => t.key !== key)
    const sourceFallback = (sourcePos > 0 ? sourceAfter[sourcePos - 1] : sourceAfter[0])?.key ?? null
    const followsActive = tab != null && this.activeTabKey === key
    const repairSourceActive =
      previousDirectory !== "" && (followsActive || this.scopeActiveKeys.get(previousDirectory) === key)

    if (local && previousProjectID !== next.projectID) {
      this.sessionsByProject.get(previousProjectID)?.delete(sessionID)
    }
    let targetMap = this.sessionsByProject.get(next.projectID)
    if (!targetMap) {
      targetMap = new Map()
      this.sessionsByProject.set(next.projectID, targetMap)
    }
    targetMap.set(sessionID, next)
    this.sessionRegistryVersion++

    if (tab) {
      // 目录未变化（僵尸 Tab 同目录 relocate / 仅 projectID 变化——moveSession
      // 入口的等值守卫不覆盖 SSE 与快照路径）不重插：重排是用户可见动作，
      // 无移动不得跳位（review 2026-12-22 #2）
      const scopeChanged = tab.directory !== next.directory
      tab.directory = next.directory
      tab.projectId = next.projectID
      tab.title = next.title || next.slug || tab.title
      // 移动落位 = 目标作用域末尾（2026-12-22 真机修订 #3，design-session-move-
      // cross-project §3.6）：tabs 是跨作用域混序的全局数组，作用域视图 = filter
      // 投影——保留原槽位会落在目标视图任意位置（实测：最后一个 chat Tab 后、
      // 其他 Tab 前）。从原槽位移除后重插到目标作用域最后一个 Tab 之后，投影
      // 末位 = 被移动 Tab；对其他作用域的相对序无感（同 applyTabOrder 的全局
      // 槽位思路）
      if (scopeChanged) {
        const from = this.tabs.indexOf(tab)
        if (from >= 0) {
          this.tabs.splice(from, 1)
          let insertAt = this.tabs.length
          for (let i = this.tabs.length - 1; i >= 0; i--) {
            if (this.tabs[i]?.directory === next.directory) {
              insertAt = i + 1
              break
            }
          }
          this.tabs.splice(insertAt, 0, tab)
        }
      }
    }
    if (this.statusSources.has(sessionID)) this.statusSources.set(sessionID, next.directory)
    for (const pending of this.pendingPermissions.values()) {
      if (pending.sessionID === sessionID) pending.directory = next.directory
    }
    for (const pending of this.pendingQuestions.values()) {
      if (pending.sessionID === sessionID) pending.directory = next.directory
    }

    if (repairSourceActive) {
      // 源作用域激活回填（§3.6 真机修订 #2 跟进，review #3）：移动总是跟随
      // 的前置激活抹掉了用户原看的 Tab——本端移动记录的 pre-active 仍在源
      // 作用域（或为 null = 引导页）时优先回填；激活的是被移动 Tab 本身
      // （preserved = key）或无本端移动记录（他端移动）时相邻 Tab 兜底（原语义）
      const preserved = this.moveSourceActive.get(sessionID)
      this.moveSourceActive.delete(sessionID)
      const restored =
        preserved !== undefined &&
        preserved !== key &&
        (preserved === null || this.tabs.some((t) => t.key === preserved && t.directory === previousDirectory))
          ? preserved
          : sourceFallback
      this.scopeActiveKeys.set(previousDirectory, restored)
    }
    if (followsActive) {
      this.scopeActiveKeys.set(next.directory, key)
      const ps = this.projectStateFor()
      ps.currentProjectId = next.projectID
      ps.currentWorkspaceId = targetProject.worktree === next.directory ? null : next.directory
      this.projectStates[this.profileKey()] = ps
      this.resetFileTree()
      void this.persistProjectState().catch(() => {})
      // 空壳探测（design-worktree-shell-rescue §2.1，review 2026-11-03 #1）：会话
      // 移入工作区跟随激活 = 第三条 scope 进入路径，同覆盖不留盲区；canonical
      // 排除在 probeWorkspaceAfterSwitch 内；epoch 取当前值（随后任何切换递增
      // 即令本探测过期，latest-wins 语义成立）
      void this.probeWorkspaceAfterSwitch(targetProject, next.directory, this.switchEpoch)
    }
    if (tab) {
      if (previousDirectory && previousDirectory !== next.directory) this.syncScopeMemory(previousDirectory)
      this.syncScopeMemory(next.directory)
    }
    this.persistTabSession()
    this.emit()
    return true
  }

  /**
   * 将单目录会话快照合入项目 map（会话归属纽带 = directory，design-project-
   * identity §2.2：不按 pid 过滤，实体 projectID 归一为登记键后交
   * session-merge 分域合并）。
   * 闸门：在途快照落地时项目可能已关闭、目录可能已被删除（removeWorkspace）——
   * 过期快照直接丢弃，防止复活已卸载的 worktree 会话。
   */
  private applySessionsSnapshot(projectId: string, directory: string, sessions: Session[]) {
    // 身份归一（design-project-identity §3.3）：reconciler 按 server 原值 pid 分组
    // 可能送入旧 id——统一映射到当前行后再找项目
    projectId = normalizeProjectId(this.projectIdentity, projectId)
    const project = this.openedProjects.find((p) => p.id === projectId)
    if (!project) return
    if (directory !== project.worktree && !(project.sandboxes ?? []).includes(directory)) {
      return
    }
    // 目录吞并防御（design-project-identity §3.3）：其他项目的 canonical 目录
    // （本项目 sandbox 内嵌独立 .git 自成项目行）不经此登记——防「同目录异
    // 项目」双登记；普通 worktree 目录无独立 ProjectTable 行，不受此排除
    if (
      directory !== project.worktree &&
      this.uniqueProjects.some((u) => u.worktree === directory)
    ) {
      return
    }
    // 会话归属纽带 = directory（design-project-identity §2.2）：directory 查询的
    // 返回即该目录全集，不按 pid 过滤；实体 projectID 统一归一为登记键（旧行
    // pid 的会话归属当前行）
    const filtered = sessions.map((s) =>
      s.projectID === projectId ? s : { ...s, projectID: projectId },
    )
    // 目标目录快照是 SSE 丢失后的移动兜底。先按 updated 做 location 竞态审判，
    // 再交普通分域合并；被判定为旧源快照的条目整条跳过，防止其他字段也回卷。
    const accepted: Session[] = []
    for (const s of filtered) {
      const local = this.findSession(s.id)
      const tab = this.tabs.find((t) => t.kind === "chat" && t.key === `chat:${s.id}`)
      // 无 local/Tab 锚点也要服从已观察的移动版本。否则移出已打开项目后，
      // 迟到旧源快照会走「location 未变化」快速路径并复活旧目录会话。
      const version = this.sessionLocationVersions.get(s.id)
      if (
        version &&
        (version.directory !== s.directory || version.projectID !== s.projectID) &&
        s.time.updated <= version.updated
      ) {
        continue
      }
      const locationChanged =
        (local != null && (local.directory !== s.directory || local.projectID !== s.projectID)) ||
        (local == null && tab != null && (tab.directory !== s.directory || tab.projectId !== s.projectID))
      if (!locationChanged) {
        accepted.push(s)
        continue
      }
      if (this.shouldApplySnapshotLocation(s, local)) {
        if (this.relocateSession(s)) accepted.push(s)
      }
    }
    const local = this.sessionsByProject.get(projectId) ?? new Map<string, Session>()
    // 空快照 = 该目录会话已全部删除，逐条清除本地同目录会话——merge 层 <2 条
    // 无开区间，"整目录被清空"场景永远删不掉。安全性依据（server 源码核实）：
    // 到达此处的快照必为成功响应（失败路径 null 直接跳过）；V2Session.list 不过滤
    // archived（归档会话也在列表里，空 ≠ 全被归档）、首页空即全表空（分页按
    // created desc 截断，不会把非空目录返回成空）
    if (filtered.length === 0) {
      for (const [id, s] of local) {
        if (s.directory === directory) local.delete(id)
      }
    }
    this.sessionsByProject.set(projectId, mergeSessionsSnapshot(local, directory, accepted))
    this.sessionRegistryVersion++
    this.snapshottedDirs.add(directory)
    // 存量 marker-only 转正（design-archive-official-api §3）：fire-and-forget，
    // 幂等（转正后不再命中），失败下次对账重扫
    void this.backfillLegacyArchives(accepted)
  }

  /** backfill 在途标记（design-archive-official-api §3）：多目录快照并发到达
   *  防重入——在途批次已含各自快照的权威数据，重入跳过；遗漏者下次对账重扫 */
  private backfillArchivesInFlight = false

  /**
   * 存量 marker-only 会话转正（design-archive-official-api §3，与 openbuilder
   * 决策 5/8 同构）：组合 PATCH 一次往返完成官方置位 + marker 清除——不清标记
   * 则官方取消归档后 marker 残留，双源误判永久不可见，且移动端 backfill 会误
   * 重新归档。metadata 基底取快照权威值（REPLACE 整包，不抹他端键）。版本闸门
   * （<2.1.3 旧服务器可能剥离 archived 字段：204 但 marker 被清、官方归档未
   * 置位，会话复活无声）；单条失败吞掉，下次对账重扫。
   */
  private async backfillLegacyArchives(sessions: Session[]) {
    if (!this.archiveApiReady || !this.client || this.backfillArchivesInFlight) return
    const pending = sessions.filter((s) => {
      const at = s.metadata?.archivedAt
      return !s.time.archived && typeof at === "number" && at > 0
    })
    if (pending.length === 0) return
    this.backfillArchivesInFlight = true
    const client = this.client
    let changed = false
    try {
      for (const s of pending) {
        // 在途闸门：断连/切 profile 后丢弃（client 引用比对，同 backfillPending）
        if (this.client !== client) return
        // PATCH 前复查本地（review 2026-10-25 🟡）：快照捕获后用户可能已开 Tab
        // 取消归档（unarchive 组合清 marker）——迟到的转正 PATCH 会重新归档并经
        // SSE 回声关掉刚开的 Tab。双条件防御：Tab 打开着（含 unarchive 在途窗口）
        // 或本地 marker 已清（已收敛）都跳过；残余窗口缩至单 RTT，接受
        if (this.tabs.some((t) => t.kind === "chat" && t.key === `chat:${s.id}`)) continue
        const cur = this.findSession(s.id)
        if (!cur) continue
        const curAt = cur.metadata?.archivedAt
        if (!(typeof curAt === "number" && curAt > 0 && !cur.time.archived)) continue
        const metadata = { ...(s.metadata ?? {}) }
        delete metadata.archivedAt
        try {
          await client.updateSession(s.id, { archived: true, metadata })
          // 本地立即收敛（免等下次快照）：官方置位（乐观时间戳，SSE 事件权威
          // 值/对账校正）+ marker 清除
          const map = this.sessionsByProject.get(s.projectID)
          const local = map?.get(s.id)
          if (local) {
            map?.set(s.id, {
              ...local,
              metadata,
              time: { ...local.time, archived: local.time.archived ?? Date.now() },
            })
            changed = true
          }
        } catch (e) {
          // 单条失败吞掉：marker 未清，下次对账重扫重试
          console.warn("[archive-backfill] promote failed", s.id, e)
        }
      }
      if (changed) {
        this.sessionRegistryVersion++
        this.emit()
      }
    } finally {
      this.backfillArchivesInFlight = false
    }
  }

  private startSse() {
    const profile = this.activeProfile
    if (!profile || !this.client) return
    // 先拆旧连接（旧 profile 的订阅不得继续收事件——锁定语义）
    this.sseSubscriber?.stop()
    const username = this.sseCreds?.username ?? profile.username
    const password = this.sseCreds?.password ?? profile.password
    const sub = new SseSubscriber({
      baseUrl: this.activeBaseUrl!,
      username,
      password,
      onEvent: (dir, ev, meta) => this.handleEvent(dir, ev, meta),
      onReconnected: () => {
        this.reconciler?.request()
        // 回显标记失效（design-message-revert §3.3 修订）：pending 只在承载 POST 的
        // 原 SSE 流上有效——断连窗口内错过的回显经对账快照补载（不走 message.updated），
        // 残留 pending 会误标重连后首条真实 user 消息。清空后该回显退化为
        // 「回滚误回填展开文本」的既有接受边缘（丢回填 < 误标正常消息）
        this.commandEchoPending.clear()
        // worktree 增删补偿（design-worktree-sync §2）：断连窗口内他端创建的 worktree
        // 若 SSE 丢 worktree.ready（只发一次，重连不补发），靠此刷新补齐；删除无 SSE
        // 事件，刷新是唯一通道
        void this.syncWorktrees()
        // 命令缓存自愈：重连后重拉，让网络抖动恢复期的瞬时空被自动覆盖
        // （openbuilder design-slash-command-refresh：事件驱动重拉 + 缓存保留两层互补）
        const cmdDir = this.activeChatDirectory() ?? this.commandCache.cacheDir
        if (cmdDir) void this.refreshCommands(cmdDir)
      },
      onStatus: () => this.updateSseAggregate(),
      log: (...args) => console.debug("[sse]", ...args),
    })
    sub.start()
    this.sseSubscriber = sub
    this.updateSseAggregate()
  }

  /**
   * 打开项目目录全集（worktree ∪ sandboxes）——事件闸门、对账、状态快照的统一
   * 目录源。单全局流（design-sse-global-event）下连接与打开集合解耦：开关项目/
   * 切工作区不再触发任何连接操作，只影响此集合的过滤范围。未打开目录的事件被
   * 闸门丢弃——新目录发现靠项目列表刷新（v2/A：伪项目行）。
   */
  private openedDirectories(): string[] {
    const dirs = new Set<string>()
    for (const p of this.openedProjects) {
      dirs.add(p.worktree)
      for (const d of p.sandboxes ?? []) dirs.add(d)
    }
    return [...dirs]
  }

  private sseCreds: { username?: string; password?: string } | null = null

  private sseSubscriber: SseSubscriber | null = null

  private get activeBaseUrl(): string | null {
    return this.baseUrl
  }

  private updateSseAggregate() {
    // 单流直映：connected→streaming，reconnecting/connecting→degraded；
    // stopped（未连接/已拆除）不动 connectionState——由 connect/disconnect 主导
    this.sseStatus = this.sseSubscriber?.getStatus() ?? "stopped"
    if (this.sseStatus !== "stopped") {
      if (this.connectionState !== "connecting" && this.connectionState !== "disconnected") {
        this.connectionState = this.sseStatus === "connected" ? "streaming" : "degraded"
      }
    }
    this.emit()
  }

  // ============ 事件处理（闸门 + 应用） ============

  /**
   * 会话事件落地（v1 created/updated 与 v2 翻译层共用）：合并入 map、Tab 标题
   * 同步、归档实时收敛（D1 双源）、当前作用域被动补开。归档判定 isArchivedSession
   * （time.archived 存量 + metadata.archivedAt 私约）——v2 的他端归档经
   * session.metadata.updated 翻译为合并后 info 到达此处的 else 分支。
   */
  private applySessionEvent(info: Session, directory: string) {
    if (info.directory !== directory) return
    // 身份归一（design-project-identity §3.3）：SSE 实体可能携旧行 pid——
    // 归一后落 map，登记键与快照路径一致
    const pid = normalizeProjectId(this.projectIdentity, info.projectID)
    if (pid !== info.projectID) info = { ...info, projectID: pid }
    let map = this.sessionsByProject.get(info.projectID)
    if (!map) {
      map = new Map()
      this.sessionsByProject.set(info.projectID, map)
    }
    map.set(info.id, info)
    this.sessionRegistryVersion++
    // 同步更新已打开 chat Tab 的 title（会话重命名后 Tab 名跟随刷新）
    const tab = this.tabs.find((t) => t.kind === "chat" && t.key === `chat:${info.id}`)
    if (tab) tab.title = info.title || info.slug || ""
    // 实时收敛（§17 修订二，2026-09-02）：他端归档 → 立即关 Tab（跨作用域，
    // 同 session.deleted 处置——Tab 集 = 未归档会话投影；archive:false 纯本地
    // 移除，归档已由他端完成；激活回退/草稿清理/记忆收缩走 closeTab 既有路径）。
    // 本端关 Tab=归档流程（closeChatTab）在途时抑制——其"先 PATCH 后
    // closeTab(pushClosed 入关闭栈)"的 SSE 回环可能先到，抢先关会丢
    // Ctrl+Shift+T 关闭栈条目，交由本地路径收尾
    if (isArchivedSession(info)) {
      if (!this.closingChatSessions.has(info.id)) {
        this.closeTab(`chat:${info.id}`, { archive: false })
      }
    }
    // 实时补开（§17 修订，2026-09-02）：当前作用域未归档顶层会话无 Tab 即
    // 末尾追加（不激活不抢焦点）。口径同 visibleSessions：subagent 子会话不开；
    // 非当前作用域目录不开（经 §17 切入补开）。SSE 丢失的补偿路径不变（对账）
    else if (!info.parentID && info.directory === this.scopeDirectory()) {
      this.openChatTabPassive(info)
    }
  }

  /**
   * v2 assistant 流式事件 → v1 消息管线（M4a 翻译层）：
   * - step.started → message.updated（assistant 消息壳：agent/model）
   * - step.ended → message.updated（finish/cost/time.completed 终态）
   * - text/reasoning started/delta/ended → message.part.updated（TextPart；
   *   delta 为**片段**——按 messageID+ordinal 累积缓冲，ended 为全量权威值）
   * - tool.input.started/delta/ended + tool.called/progress/success/failed →
   *   message.part.updated（ToolPart 状态机：input 流式缓冲 → called running →
   *   success/failed 终态）
   * 部件 id 规则与 toInternalMessages 的 assistantContentToParts 一致
   * （text/reasoning = `<messageID>:c:<n>` 递增序号、tool = tool id）——
   * 流式与快照两条路径产出的部件可互相覆盖/合并。
   */
  private v2StreamBuffers = new Map<string, string>()

  private streamPartUpsert(
    directory: string,
    sessionID: string,
    part: { id: string; type: string; [k: string]: unknown },
  ) {
    this.handleEvent(directory, { type: "message.part.updated", properties: { sessionID, part } })
  }

  private applyV2StreamEvent(
    directory: string,
    ev: { type: string; properties: Record<string, unknown> },
    eventTime: number,
  ): boolean {
    const p = ev.properties
    const sessionID = String(p.sessionID ?? "")
    const messageID = String(p.assistantMessageID ?? "")
    if (!sessionID || !messageID) return false
    switch (ev.type) {
      case "session.step.started": {
        // 重试重启/多步续跑收敛（design-session-retry-recovery §3.3，同 openbuilder
        // onStepStarted）：消息已存在时只补 agent/model + 复位 finish=='tool-calls'
        // （多步中间态）——不清 error/终态 finish：终态错误由 step.failed 写入，
        // 同 mid 游离 step.started 不得洗掉（防漂移）。不存在时合成 assistant 壳
        // （message.updated 路径不变，含 pendingParts 回放）
        const existing = this.messagesBySession.get(sessionID)?.get(messageID)
        if (existing) {
          const info = { ...existing.info } as typeof existing.info
          if (p.agent != null) info.agent = p.agent
          if (p.model != null) info.model = p.model
          if (info.finish === "tool-calls") delete info.finish
          this.messagesBySession.get(sessionID)!.set(messageID, { info, parts: existing.parts })
          this.emit()
          return true
        }
        this.handleEvent(directory, {
          type: "message.updated",
          properties: {
            sessionID,
            info: {
              id: messageID,
              sessionID,
              role: "assistant",
              time: { created: eventTime },
              ...(p.agent != null ? { agent: p.agent } : {}),
              ...(p.model != null ? { model: p.model } : {}),
            },
          },
        })
        return true
      }
      case "session.step.failed": {
        // 终态错误（design-session-retry-recovery §2.2/INV-1，同 openbuilder
        // onStepFailed）：step.failed 只在不再重试时发出（与 retry.scheduled 互斥，
        // 失败步不发 step.ended）——消息级 error + finish=error 的唯一合法来源。
        // 此前未接：耗尽后错误卡缺失、流式骨架滞留、failed 终局红点不触发
        // （design-sse-event-surface 表 A，2026-10-09 修复）。消息缺失时静默丢弃
        // ——壳只会经 step.started 建立（正常序列 step.failed 必在其后）
        const conv = this.messagesBySession.get(sessionID)
        const msg = conv?.get(messageID)
        if (msg) {
          // error 兜底规范化（review nit，同 openbuilder {'message': …} 兜底）：
          // server 违约缺 error 时包一层 {message}——保证 INV-1（error 恒非空），
          // 否则消息既无错因也无骨架、静默空白
          const error =
            typeof p.error === "object" && p.error != null
              ? p.error
              : { message: String(p.error ?? "") }
          conv!.set(messageID, {
            info: {
              ...msg.info,
              error: error as typeof msg.info.error,
              finish: typeof p.finish === "string" ? p.finish : "error",
              time: { ...msg.info.time, completed: eventTime },
            } as typeof msg.info,
            parts: msg.parts,
          })
          // 直写后补 emit（review 2026-10-09，同 execution 分支 2026-10-01 先例）：
          // applyV2StreamEvent 消费即提前 return，跳过 handleEvent 尾部 emit——
          // 正常契约下 step.failed 恒有 execution.failed 收尾、重启恒有内容 part，
          // 但游离/断尾事件下错误卡/终态徽标要等下一次任意 emit（最长 60s 对账）
          this.emit()
        }
        return true
      }
      case "session.step.ended": {
        // 终态收敛：finish/cost/tokens（time.completed 用事件时间近似——
        // 精确 streamed/completed 由对账快照纠正）
        const conv = this.messagesBySession.get(sessionID)
        const msg = conv?.get(messageID)
        if (msg) {
          conv!.set(messageID, {
            info: {
              ...msg.info,
              ...(p.finish != null ? { finish: p.finish } : {}),
              ...(p.cost != null ? { cost: p.cost } : {}),
              ...(p.tokens != null ? { tokens: p.tokens } : {}),
              time: { ...msg.info.time, completed: eventTime },
            } as typeof msg.info,
            parts: msg.parts,
          })
          // 直写后补 emit（同上，review 2026-10-09）
          this.emit()
        }
        return true
      }
      case "session.text.started":
      case "session.reasoning.started": {
        const kind = ev.type.startsWith("session.reasoning") ? "reasoning" : "text"
        this.v2StreamBuffers.set(`${sessionID}\0${messageID}\0${kind}\0${p.ordinal}`, "")
        return true
      }
      case "session.text.delta":
      case "session.reasoning.delta": {
        const kind = ev.type.startsWith("session.reasoning") ? "reasoning" : "text"
        const key = `${sessionID}\0${messageID}\0${kind}\0${p.ordinal}`
        const acc = (this.v2StreamBuffers.get(key) ?? "") + String(p.delta ?? "")
        this.v2StreamBuffers.set(key, acc)
        this.streamPartUpsert(directory, sessionID, {
          id: `${messageID}:c:${p.ordinal}`,
          sessionID,
          messageID,
          type: kind,
          text: acc,
          time: { start: eventTime },
        })
        return true
      }
      case "session.text.ended":
      case "session.reasoning.ended": {
        const kind = ev.type.startsWith("session.reasoning") ? "reasoning" : "text"
        const key = `${sessionID}\0${messageID}\0${kind}\0${p.ordinal}`
        this.v2StreamBuffers.delete(key)
        this.streamPartUpsert(directory, sessionID, {
          id: `${messageID}:c:${p.ordinal}`,
          sessionID,
          messageID,
          type: kind,
          text: String(p.text ?? ""),
          time: { start: eventTime, end: eventTime },
        })
        return true
      }
      case "session.tool.input.started": {
        this.v2StreamBuffers.set(`${sessionID}\0${messageID}\0tool\0${p.id}`, "")
        this.streamPartUpsert(directory, sessionID, {
          id: String(p.id),
          sessionID,
          messageID,
          type: "tool",
          callID: String(p.id),
          tool: String(p.name ?? ""),
          state: { status: "running", input: "" },
        })
        return true
      }
      case "session.tool.input.delta":
      case "session.tool.input.ended": {
        const key = `${sessionID}\0${messageID}\0tool\0${p.id}`
        const value =
          ev.type === "session.tool.input.ended"
            ? String(p.text ?? "")
            : (this.v2StreamBuffers.get(key) ?? "") + String(p.delta ?? "")
        if (ev.type === "session.tool.input.delta") this.v2StreamBuffers.set(key, value)
        else this.v2StreamBuffers.delete(key)
        // 工具名沿袭既有 part（input.started 建立后此流不再携带 name）
        const conv = this.messagesBySession.get(sessionID)
        const existingTool = (conv?.get(messageID)?.parts.find((x) => x.id === p.id) as { tool?: string } | undefined)?.tool ?? ""
        this.streamPartUpsert(directory, sessionID, {
          id: String(p.id),
          sessionID,
          messageID,
          type: "tool",
          callID: String(p.id),
          tool: existingTool,
          state: { status: "running", input: value },
        })
        return true
      }
      case "session.tool.called":
      case "session.tool.progress":
      case "session.tool.success":
      case "session.tool.failed": {
        // 状态机终态/进行中：复用 v2-adapter 的 ToolState 映射（content/error 归一）
        const conv = this.messagesBySession.get(sessionID)
        const existing = conv?.get(messageID)?.parts.find((x) => x.id === p.id)
        const toolName =
          (existing as { tool?: string } | undefined)?.tool ?? ""
        const state =
          ev.type === "session.tool.called"
            ? { status: "running", input: p.input }
            : ev.type === "session.tool.progress"
              ? { status: "running", input: (existing as { state?: { input?: unknown } } | undefined)?.state?.input, metadata: p.metadata }
              : ev.type === "session.tool.success"
                ? {
                    status: "completed",
                    input: (existing as { state?: { input?: unknown } } | undefined)?.state?.input,
                    output: contentTextOf(p.content),
                    title: toolName,
                    ...(p.metadata != null ? { metadata: p.metadata } : {}),
                  }
                : {
                    status: "error",
                    input: (existing as { state?: { input?: unknown } } | undefined)?.state?.input,
                    error: errorMessageOf(p.error),
                    // 中止降级标记（design-error-message §3.1 修订）：打断未结算
                    // 工具的 failed 非出错——渲染层按「已停止」中性呈现
                    ...(isAbortError(p.error) ? { aborted: true } : {}),
                    // v2 事件携带 failureSnapshot（progress 并入，2026-10-08 核）：
                    // 保留认领依据——被中断的前台 subagent part 靠它维持前台认领，
                    // 不必等对账恢复（与 REST 持久化一致）
                    ...(p.metadata != null ? { metadata: p.metadata } : {}),
                  }
        this.streamPartUpsert(directory, sessionID, {
          id: String(p.id),
          sessionID,
          messageID,
          type: "tool",
          callID: String(p.id),
          tool: toolName,
          state,
          ...(p.executed != null ? { executed: p.executed } : {}),
        })
        return true
      }
      default:
        return false
    }
  }

  /**
   * v2 会话事件 → 既有语义（M3a 翻译层）：v2 拆掉 session.updated（renamed/
   * metadata.updated/permissions/viewed/...），payload 为增量字段而非完整
   * info——与本地会话合并后走 applySessionEvent；created 构造骨架（事件字段
   * 足够列表/Tab；time 以事件时间戳播种，对账纠正）；deleted payload 只有
   * sessionID（本地反查 projectID）。返回 true = 已消费（跳过 v1 表）。
   * session.moved 在目录闸门前经 relocateSession 单独处理（源/目标双路由）。
   */
  private applyV2SessionEvent(
    directory: string,
    ev: { type: string; properties: Record<string, unknown> },
    eventTime: number,
  ): boolean {
    switch (ev.type) {
      case "session.created": {
        const p = ev.properties as {
          sessionID?: string
          projectID?: string
          parentID?: string
          slug?: string
          title?: string
          agent?: string
          model?: ModelRef
          metadata?: Record<string, unknown>
        }
        // v1 形状（properties.info 而非 sessionID）不属 v2 事件——回落 v1 表
        if (!p.sessionID || !p.projectID) return false
        // 字段级合并（活体复现修复 2026-09-30）：v2 事件 payload 是增量字段
        // 而非完整 SessionInfo——本端 createSession 的 POST 响应（完整
        // SessionInfo）可能先于事件落地 map，事件骨架直接覆盖会把已写入的
        // agent/model 等字段顶掉（会话底部 model/variant 消失的根因）。事件
        // 缺失的字段从本地记录回填，事件显式携带（含 undefined 语义的
        // agent/model）以事件为准；本地无记录 = 他端/CLI 新建，骨架原样入。
        const local = this.findSession(p.sessionID)
        const child: Session = {
          id: p.sessionID,
          parentID: p.parentID ?? local?.parentID,
          projectID: p.projectID,
          directory,
          slug: p.slug ?? local?.slug,
          title: p.title ?? local?.title,
          agent: p.agent ?? local?.agent,
          model: p.model ?? local?.model,
          metadata: p.metadata ?? local?.metadata,
          // outcome/revert 同回填模式（review 2026-10-12）：事件骨架不带这两个
          // 字段，整对象覆盖会抹掉本地已有值——outcome 是冷启动 failed 红点
          // 恢复源（§3.4b，被抹后未打开会话红点回灰，待下次对账才恢复）；
          // revert 是回滚暂存态（design-sse-event-surface 层 3 同款缺口）
          outcome: local?.outcome,
          revert: local?.revert,
          time: { created: eventTime, updated: eventTime },
        }
        this.applySessionEvent(child, directory)
        // 新子会话 = 潜在后台任务：本地合成启动提示（D3；误判由 reconcileStartNotices 撤回）
        if (child.parentID) this.onChildSessionCreated(child)
        return true
      }
      case "session.deleted": {
        // v2 payload {sessionID}（无 v1 的 info）；本地反查 map 归属。
        // v1 形状（properties.info）回落 v1 表
        const sid = String(ev.properties.sessionID ?? "")
        if (!sid) return false
        const local = this.findSession(sid)
        if (local) {
          this.sessionsByProject.get(local.projectID)?.delete(sid)
          this.sessionRegistryVersion++
        }
        this.sessionLocationVersions.delete(sid)
        this.movingSessions.delete(sid)
        this.closeTab(`chat:${sid}`, { archive: false })
        this.cleanupSessionState(sid)
        this.setSessionStatus(sid, { type: "idle" })
        this.dropPendingForSession(sid)
        return true
      }
      case "session.renamed":
      case "session.metadata.updated": {
        // 增量合并到本地（未加载的会话跳过——重连对账兜底）
        const sid = String(ev.properties.sessionID ?? "")
        const local = sid ? this.findSession(sid) : null
        if (!sid || !local) return true
        const merged =
          ev.type === "session.renamed"
            ? { ...local, title: String(ev.properties.title ?? local.title ?? "") }
            : {
                ...local,
                metadata: (ev.properties.metadata as Record<string, unknown> | undefined) ?? local.metadata,
              }
        // 目录归一：以本地目录为准（信封 location 与本地不一致时防止被拒——如
        // session.moved 后信封/本地尚未收敛；无 location 的帧在闸门处已被丢弃，
        // rename/metadata 不走旁路，只有 session.viewed 上移到了闸门之前）
        this.applySessionEvent(merged, local.directory)
        return true
      }
      default:
        return false
    }
  }

  /** v1/v2 事件宽松入口（订阅器以 {type, properties} 回调；v2 翻译层在前） */
  private handleEvent(
    directory: string,
    ev: { type: string; properties: Record<string, unknown> },
    meta?: SseEventMeta,
  ) {
    // ---- worktree 生命周期（design-worktree-sync §3 修订）：目录闸门不适用——
    // 事件的目录可能尚未进本地库存。v2 GA：create/remove/refresh 变更时发
    // worktree.updated（data.projectID，**无 location**——信封 project 字段亦无，
    // 活体实测 2026-09-29）；worktree.ready/failed 是旧 experimental 面事件，
    // v2.0.18 已不发（保留分支兼容早期 v2）。统一走 syncWorktrees：
    // refresh（server 对账）+ list（库存重载，左栏即时多一行/消失行）。
    // ---- 新目录发现接力（M3，活体实测：首个会话解析出伪项目行时随发
    // project.updated）：未知项目 id = 新行——重拉项目全集；已知项目仅
    // time.active 活跃度变化，跳过（左栏排序靠快照/对账，不追实时）
    if (ev.type === "project.updated") {
      const pid = String((ev.properties as { id?: unknown }).id ?? "")
      if (pid && !this.projects.some((p) => p.id === pid)) void this.syncWorktrees()
      return
    }
    if (ev.type === "worktree.ready" || ev.type === "worktree.failed" || ev.type === "worktree.updated") {
      // v1：信封 project 字段门控（ready 时精确重拉）。v2 信封无 project 字段
      // （worktree.updated 的 data.projectID 除外）——统一走 reconcile：重拉项目
      // 全集 diff（左栏即时多一行/消失行；v2 哲学：显式对账而非事件门控）。
      // v1 的 reDiscoverInstanceCatalog（instance dispose + 命令重发现）是 v1 实例
      // 缓存专属，v2 无对应概念（M5 随 worktree 域清理）
      const projectId = ev.type === "worktree.updated"
        ? String((ev.properties as { projectID?: unknown }).projectID ?? "")
        : (meta?.project ?? "")
      // 身份归一（design-project-identity §3.5）：事件可能携旧行 pid，opened 归一
      // 后只含当前行 id——不归一会静默跳过对账（60s list-diff 兜底，但成本一行）
      const normalized = normalizeProjectId(this.projectIdentity, projectId)
      if (normalized && !this.openedProjects.some((p) => p.id === normalized)) return
      void this.syncWorktrees()
      return
    }
    // ---- session.moved（durable 旁路）：事件可路由到源与目标两个 location，
    // 信封 directory 不能作移动后的归属依据。按 payload 中的目标直接收敛；
    // 未加载且无 Tab 的会话等目标目录快照补入。
    if (ev.type === "session.moved") {
      const p = ev.properties as {
        sessionID?: unknown
        projectID?: unknown
        location?: { directory?: unknown; workspaceID?: unknown }
        subpath?: unknown
      }
      const sid = String(p.sessionID ?? "")
      // 身份归一（design-project-identity §3.5）：事件可能携旧行 pid——归一后
      // 参与版本/location 比较（与本地键空间一致）
      const projectID = normalizeProjectId(this.projectIdentity, String(p.projectID ?? ""))
      const directory = String(p.location?.directory ?? "")
      if (!sid || !projectID || !directory) return
      const local = this.findSession(sid)
      const tab = this.tabs.find((t) => t.kind === "chat" && t.key === `chat:${sid}`)
      if (!local && !tab) return
      const eventTime = meta?.created ?? Date.now()
      const version = this.sessionLocationVersions.get(sid)
      if (version && eventTime < version.updated) return
      if (
        local &&
        eventTime < local.time.updated &&
        (local.directory !== directory || local.projectID !== projectID)
      ) {
        return
      }
      if (
        local?.directory === directory &&
        local.projectID === projectID &&
        (!tab || (tab.directory === directory && tab.projectId === projectID))
      ) {
        this.sessionLocationVersions.set(sid, { updated: eventTime, projectID, directory })
        return
      }
      const base: Session =
        local ??
        ({
          id: sid,
          projectID: tab!.projectId ?? "",
          directory: tab!.directory ?? "",
          title: tab!.title,
          time: { created: eventTime, updated: eventTime },
        } satisfies Session)
      this.relocateSession({
        ...base,
        projectID,
        directory,
        workspaceID: typeof p.location?.workspaceID === "string" ? p.location.workspaceID : undefined,
        subpath: typeof p.subpath === "string" ? p.subpath : undefined,
        time: { ...base.time, updated: Math.max(base.time.updated, eventTime) },
      })
      return
    }
    // ---- execution 生命周期（design-typing-indicator §4 来源 0，官方 GUI 客户端
    // 同构；v2.0.18 活体实测 2026-10-01：一轮 run 全程只发 execution.*,全程
    // session.status/session.idle 帧数为 0——它们是 dev 后续才接线的发布者，
    // 下面两个 case 在本 pin 上不触发，作兼容保留）。**闸门旁路**：execution/
    // retry 信封无 location（server 侧 execution.ts publish 不带 location
    // options），subscriber 按「wire.location?.directory || "global"」回调，
    // 走前置闸门必被 isOpenedDirectory("global") 拦截——上移到闸门之前，
    // directory 按 sessionID 解析（statusSources 是关项目卸载键，不能缺省）；
    // 未加载会话/未打开项目跳过（60s 对账兜底）
    if (
      ev.type === "session.execution.started" ||
      ev.type === "session.execution.succeeded" ||
      ev.type === "session.execution.failed" ||
      ev.type === "session.execution.interrupted" ||
      ev.type === "session.retry.scheduled"
    ) {
      const p = ev.properties as {
        sessionID?: string
        attempt?: unknown
        at?: unknown
        error?: { type?: unknown; message?: unknown }
      }
      const sid = p.sessionID ?? ""
      const session = sid ? this.findSession(sid) : undefined
      if (!session || !this.isOpenedDirectory(session.directory)) return
      // retry attempt/next 为防御式钳制（契约 PositiveInt/NonNegativeInt；wire 违约
      // 时 attempt 兜 1 而非 0——消费方语义"第 N 次重试"不自相矛盾）
      if (ev.type === "session.retry.scheduled") {
        const attempt = typeof p.attempt === "number" && p.attempt >= 1 ? p.attempt : 1
        this.setSessionStatus(sid, {
          type: "retry",
          attempt,
          message: typeof p.error?.message === "string" ? p.error.message : "",
          next: typeof p.at === "number" && p.at >= 0 ? p.at : 0,
        }, session.directory)
      } else if (ev.type === "session.execution.started") {
        // busy 开始；retryHold 锁存中的 busy 是退避后新一轮尝试的起点事件——
        // 扣住不覆写（同 session.status busy 语义，红点稳定整个重试期）
        this.setSessionStatus(sid, { type: "busy" }, session.directory)
      } else {
        this.setSessionStatus(sid, { type: "idle" }, session.directory)
        // 未读终态补拉（design-unread-marker §4.3）：`Execution.*` 不带 idle 时间戳，
        // 且 `time_idle` 有 +1 严格前进守卫（不可用事件 created 合成）——拉单会话取
        // 权威 `time.idle`/`viewed`。interrupted+shutdown 不推进 idle，跳过。
        const shutdown =
          ev.type === "session.execution.interrupted" &&
          (ev.properties as { reason?: unknown }).reason === "shutdown"
        if (!shutdown) void this.refetchSessionMeta(sid)
      }
      // 状态已变须驱动渲染（review 2026-10-01）：早退在尾部 emit 之前——
      // session.status 路径本就无条件 emit（rAF 合帧，重复 emit 成本低）；
      // 不补 emit 则安静收尾后 dots/红点滞留到下一次任意 emit（60s 对账）
      this.emit()
      return
    }
    // ---- 回滚三段式事件（design-sse-event-surface 层 1：事件驱动权威路径）----
    // 信封 location 携带与否未活体验证（execution.* 家族实测无 location）——按
    // sessionID 反查目录过闸门（旁路模式，两种情况都正确）。staged：跨端回滚
    // 呈现（不回填草稿——跨端暂存不劫持输入框，design-message-revert §3.3）；
    // cleared：清暂存 + 输入框语义（与 unrevertSession 共用判定）；
    // committed：清暂存 + 按 to 确定性清缓存（§4.4 主路径）+ 尾部重取拉新轮次
    if (
      ev.type === "session.revert.staged" ||
      ev.type === "session.revert.cleared" ||
      ev.type === "session.revert.committed"
    ) {
      const p = ev.properties as {
        sessionID?: unknown
        revert?: { messageID?: unknown; partID?: string; snapshot?: string; files?: unknown[] }
        to?: unknown
      }
      const sid = String(p.sessionID ?? "")
      const session = sid ? this.findSession(sid) : undefined
      if (!session || !this.isOpenedDirectory(session.directory)) return
      if (ev.type === "session.revert.staged") {
        const messageID = String(p.revert?.messageID ?? "")
        if (messageID) {
          this.mergeSessionUpdate({ ...session, revert: { ...p.revert, messageID } as SessionRevert })
        }
      } else if (ev.type === "session.revert.cleared") {
        this.clearLocalRevertStaging(sid)
        this.clearRevertDraftIfConsumed(sid)
      } else {
        this.clearLocalRevertStaging(sid)
        // 提交终结回滚周期，摘除草稿记账（review 2026-10-07）：consumed 残留
        // 会让后续跨端 cleared 误置空种子、清掉用户已改写的输入；未消费的
        // 过期种子同样丢弃（防重开 Tab 时劫持输入框）。不置空种子——提交不
        // 清输入框，内容是用户的（区别于撤销语义）
        this.revertDrafts.delete(sid)
        this.revertDraftConsumed.delete(sid)
        const to = String(p.to ?? "")
        // 确定性清缓存（§4.4 主路径）：id >= to 且 created < 事件时刻。新轮次
        // 消息的 created 取自其后发布的 InboxEnqueued 事件（同 server 时钟），
        // 恒 >= committed 时刻——不在清除列；本端回执路径先行合并的新消息同此
        // 判别。无事件时刻（meta 缺失）则跳过——重取窗口删除自愈兜底
        if (to && meta?.created != null) this.purgeRevertedMessages(sid, to, meta.created)
        // 投影滞后时重取可能带回已删消息（server projector 异步落库）——窗口
        // 开区间删除在下次重取自愈（§4.4 已知竞态，接受瞬时）
        void this.refreshConversationTail(sid)
      }
      return
    }
    // ---- 未读水位（design-unread-marker §2.4）：旁路模式同 execution/revert——
    // durable 帧是否带 location 未活体确认；按 sessionID 反查目录，会话须已加载
    // 且目录已打开（等效闸门），避免信封缺 location 时被判为 "global" 丢弃。
    if (ev.type === "session.viewed") {
      const vp = ev.properties as { sessionID?: unknown; idle?: unknown }
      const sid = String(vp.sessionID ?? "")
      const local = sid ? this.findSession(sid) : null
      if (local && typeof vp.idle === "number" && this.isOpenedDirectory(local.directory)) {
        const merged = {
          ...local,
          time: mergeMonotoneSessionTime(local.time, { ...local.time, viewed: vp.idle }),
        }
        // 水位已覆盖在途 ack 的 idle 才撤销（他端按更旧水位 ack 时本端在途 POST
        // 仍需完成；上游对重复/过期 ack 是幂等 no-op，重发也无害——只避免无谓重发）
        const ackIdle = this.acknowledged.get(sid)
        if (ackIdle === undefined || vp.idle >= ackIdle) this.clearAck(sid)
        this.applySessionEvent(merged, local.directory)
        this.emit()
      }
      return
    }
    // ---- 官方归档双事件（design-archive-official-api §4，durable 旁路——同
    // session.viewed 模式：按 sessionID 反查 + isOpenedDirectory 等效闸门，对
    // 信封缺 location 的帧也正确）。已知会话置/清 time.archived（meta.created
    // 是权威归档时刻，2.1.3 活体 = time.archived 值）并镜像清 marker（双源立即
    // 收敛单源视角——服务端组合 PATCH / backfill 已清）；未知会话：归档方向忽略
    // （未加载态对账兜底），取消归档方向回源 GET 取权威模型加回
    if (ev.type === "session.archived" || ev.type === "session.unarchived") {
      const sid = String((ev.properties as { sessionID?: unknown }).sessionID ?? "")
      const local = sid ? this.findSession(sid) : null
      const archived = ev.type === "session.archived"
      if (local) {
        if (!this.isOpenedDirectory(local.directory)) return
        const metadata = { ...(local.metadata ?? {}) }
        delete metadata.archivedAt
        this.applySessionEvent(
          {
            ...local,
            metadata,
            time: { ...local.time, archived: archived ? (meta?.created ?? Date.now()) : undefined },
          },
          local.directory,
        )
        this.emit()
      } else if (!archived && sid && directory !== "global" && this.isOpenedDirectory(directory)) {
        void this.refetchUnarchivedSession(sid, directory)
      }
      return
    }
    // ---- 乐观锚清除旁路（design-optimistic-id-anchor §4.1，同 execution.*/revert.*
    // 旁路模式）：inbox 三事件的乐观消解前置到目录闸门前——按 sessionID 反查
    // 过等效闸门（信封无 location 时前置闸门判 "global" 会拦截，
    // design-sse-event-surface §4.1 陷阱警告）。不 return——事件继续流至
    // switch 内既有 case（物化/尾部重取/物化移除），重复清除幂等。
    // enqueued 仅在 conv 未加载时清（已加载走门内物化：桥接先取乐观条目的
    // refs/attachments 再清全部——门外先清会让桥接 miss 丢 chip）；
    // delivered/cancelled 与桥接无关，无条件精确清
    if (
      ev.type === "session.inbox.enqueued" ||
      ev.type === "session.inbox.delivered" ||
      ev.type === "session.inbox.cancelled"
    ) {
      const p = ev.properties as {
        sessionID?: unknown
        inboxID?: unknown
        item?: { type?: unknown }
      }
      const sid = String(p.sessionID ?? "")
      const inboxID = String(p.inboxID ?? "")
      if (sid && inboxID) {
        const session = this.findSession(sid)
        if (session && this.isOpenedDirectory(session.directory)) {
          const userItem = p.item?.type == null || p.item.type === "user"
          const bypass =
            ev.type !== "session.inbox.enqueued" || !this.messagesBySession.has(sid)
          // 命中清除即 emit（review 2026-10-11）：信封无 location 时后续 case
          // 被目录闸门以 "global" 早退、尾部 emit 不可达——撤回滞留到下一次
          // 任意 emit。兄弟旁路（execution.*/revert.*/viewed）同在 return 前
          // emit；rAF 合帧，与后续路径的重复 emit 成本可忽略
          if (userItem && bypass && this.clearOptimisticAt(sid, inboxID)) this.emit()
        }
      }
    }
    // 前置闸门（design-sse-global-event §4.2）：单流收到 server 全部目录的事件，
    // 仅打开项目的目录全集（worktree ∪ sandboxes）放行——关闭项目 = 事件忽略。
    // 此前 message.*/session.created 等依赖"订阅集合即打开集合"隐式隔离，单流后必须显式过滤
    if (!this.isOpenedDirectory(directory)) return
    // ---- v2 流式翻译层（M4a）：assistant 流式事件 → v1 part 管线 ----
    if (this.applyV2StreamEvent(directory, ev, meta?.created ?? Date.now())) return
    // ---- v2 细粒度会话事件翻译层（M3a）：见 applyV2SessionEvent ----
    if (this.applyV2SessionEvent(directory, ev, meta?.created ?? Date.now())) return
    switch (ev.type) {
      case "session.created":
      case "session.updated": {
        const info = ev.properties.info as Session
        if (!info || info.directory !== directory) return
        this.applySessionEvent(info, directory)
        break
      }
      case "session.deleted": {
        const info = ev.properties.info as Session
        if (!info) return
        // 身份归一（design-project-identity §3.3）：v1 形状回退分支（v2 走
        // findSession 已归一路径）——pid 原值可能是旧行 id，归一后删才不 miss
        this.sessionsByProject.get(normalizeProjectId(this.projectIdentity, info.projectID))?.delete(info.id)
        this.sessionRegistryVersion++
        this.sessionLocationVersions.delete(info.id)
        this.movingSessions.delete(info.id)
        // 会话不存在了：对应 Tab 直接关 + 状态卸载
        this.closeTab(`chat:${info.id}`, { archive: false })
        this.cleanupSessionState(info.id)
        this.setSessionStatus(info.id, { type: "idle" })
        this.dropPendingForSession(info.id)
        break
      }
      // ---- 待处理人机交互（M6a：v2 事件族——permission.* 同名保留、
      // question → form.created/replied/cancelled；properties 形态见移动端基线实测）----
      case "permission.asked":
      case "permission.updated": {
        const p = normalizePermission(ev.properties, directory)
        if (p) this.pendingPermissions.set(p.sessionID, p)
        break
      }
      case "permission.replied": {
        // spec：id 在 requestID 字段（additionalProperties:false，无 permissionID）
        const pid = String((ev.properties as { requestID?: unknown }).requestID ?? "")
        for (const [sid, p] of [...this.pendingPermissions]) {
          if (p.id === pid) this.pendingPermissions.delete(sid)
        }
        break
      }
      case "form.created": {
        const q = normalizeForm(ev.properties, directory)
        if (q) this.pendingQuestions.set(q.id, q)
        break
      }
      case "form.replied":
      case "form.cancelled": {
        this.pendingQuestions.delete(String((ev.properties as { id?: unknown }).id ?? ""))
        break
      }
      // ---- v2 inbox：user 消息准入（M6c 接入，取代 v1 message.updated 的 user 分支）----
      case "session.inbox.enqueued": {
        const { sessionID, inboxID, item } = ev.properties as {
          sessionID?: string
          inboxID?: string
          item?: {
            type?: string
            time?: { created?: number }
            payload?: { text?: string; description?: string; metadata?: Record<string, unknown> }
          }
        }
        if (!sessionID || !inboxID) break
        // 完成回执（D4，design-subagent-background）：synthetic + source=subagent
        // → 物化系统提示；不与 user 路径混用（不消费回显标记、不重取尾部）。
        // shell 完成回执（design-shell-background C5/C6）同构并列——source 判别
        // 互斥；到达即触发 list 对账（任务卡终态收敛）
        if (item?.type === "synthetic") {
          const created = item.time?.created ?? Date.now()
          const notice =
            subagentSyntheticNotice(inboxID, created, item.payload) ??
            shellSyntheticNotice(inboxID, created, item.payload)
          if (notice) this.upsertNotices(sessionID, [notice])
          if (notice?.shellID) this.reconcileShellTasks(sessionID)
          break
        }
        // inbox 含 user/synthetic/compaction/move 四类（移动端同过滤）——非 user
        // 项不消费命令回显标记、不触发重取（auto-compaction 入队在长命令执行期
        // 并不罕见，误消费标记会让回滚到回显消息时回填展开文本草稿）
        if (item?.type != null && item.type !== "user") break
        // 命令回显转记（design-message-revert §3.3）：sendCommand 在途标记消费，
        // 回滚到该消息时不回填草稿（展开文本非用户原文）。inboxID 与消息条目
        // 同 id 空间（^msg_，活体 + spec 双证）
        if (this.commandEchoPending.delete(sessionID)) {
          const ids = this.commandEchoMessages.get(sessionID)
          if (ids) ids.add(inboxID)
          else this.commandEchoMessages.set(sessionID, new Set([inboxID]))
        }
        // 准入即物化（design-inbox-admission §2）+ 尾部重取（M6c 他端落地）：
        // 共用已加载门（未加载会话等打开时拉取）——busy/排队窗口内投影未落地，
        // 物化以 inboxID（= 投影消息 id）先行落地 user 消息，乐观随真实 id
        // 消解（「发送中」在 server 持久接受的时刻结束）；重取合并已投影页并
        // 摘除豁免记账（幂等）
        if (this.messagesBySession.has(sessionID)) {
          this.materializeInboxUser(sessionID, inboxID, item, meta?.created ?? Date.now())
          void this.refreshConversationTail(sessionID)
        }
        break
      }
      case "session.inbox.delivered": {
        // 投递/投影落地（M6c 评审 Y3 闭环）：busy 排队的补充消息在 enqueue 时
        // 未投影（重取扑空、乐观保留），delivered 时已投影——再取一次清掉
        // 悬挂乐观（否则双气泡并存到下一条 user 才自愈）
        const { sessionID } = ev.properties as { sessionID?: string }
        if (sessionID && this.messagesBySession.has(sessionID)) {
          void this.refreshConversationTail(sessionID)
        }
        break
      }
      case "session.inbox.cancelled": {
        // 他端取消排队项（design-inbox-admission §3.4）：仅清未投影物化项
        // （集合在判）——已投影消息是历史不可撤；乐观条目不在此列（准入时
        // 已被物化替换，移动端 removeInboxMessage 同语义）
        const { sessionID, inboxID } = ev.properties as { sessionID?: string; inboxID?: string }
        if (sessionID && inboxID) this.removeMaterializedInbox(sessionID, inboxID)
        break
      }
      case "session.status": {
        // 权威状态设置（含 retry 态）；作用域目录 = 信封 directory
        // （已过前置闸门：关闭项目的迟到事件不会到达此处）
        const { sessionID, status } = ev.properties as {
          sessionID: string
          status: SessionStatusValue
        }
        if (!sessionID || !status?.type) return
        this.setSessionStatus(sessionID, status, directory)
        break
      }
      case "session.idle": {
        // 仅状态实际变化时置 idle（防 spurious idle 抖动——移动端 wasBusy/wasRetry 守卫）；
        // 无条目 = 已是缺省 idle，直接忽略（前置闸门已过滤关闭项目）
        const { sessionID } = ev.properties as { sessionID: string }
        if (!sessionID || !this.sessionStatus.has(sessionID)) return
        this.setSessionStatus(sessionID, { type: "idle" }, directory)
        break
      }
      case "message.updated": {
        // v2（M6c）：仅翻译层合成的 assistant 骨架走此路径（applyV2StreamEvent
        // step.started 的**首见**合成——已存在消息走收窄合并，不清终态，
        // design-session-retry-recovery §3.3）；v1 的 user 消息分支已由
        // session.inbox.enqueued 接管
        const { sessionID, info } = ev.properties as { sessionID: string; info: Message }
        this.ensureConversation(sessionID)
        const m = this.messagesBySession.get(sessionID)
        if (m) {
          const prev = m.get(info.id)
          if (prev) {
            m.set(info.id, { info, parts: prev.parts })
          } else {
            // part 事件先于 message.info 到达：回放缓存（设计 §3"消息到达后回放"）
            const pending = this.pendingParts(sessionID).get(info.id) ?? []
            this.pendingParts(sessionID).delete(info.id)
            m.set(info.id, { info, parts: pending })
          }
        }
        // busy/retry 不再从 message.completed 推断（中间步骤 tool-calls 完成会造成
        // dots 闪烁）：状态由 session.status/session.idle 事件权威驱动（design-typing-indicator §4）
        break
      }
      case "message.part.updated": {
        const { sessionID, part } = ev.properties as { sessionID: string; part: Part }
        // retry part 丢弃（design-session-retry-recovery §3.1/INV-1，同 openbuilder
        // 修复后）：重试期错误由会话级气泡承担（status retry → TypingSlot），
        // 消息级 error 只留 step.failed 终态——不传播、不入渲染部件列表。v2 pin
        // 未观测到发布（防御式）；若未来发布，退避窗口也只有气泡，消息无红字
        if (part.type === "retry") break
        // 合成 text part 消费（design-file-reference §5，同 openbuilder 1351f32）：
        // server 注入的引用文件内容/Read 回显等（synthetic:true）不入渲染部件列表
        // ——回显只画用户文本 + 文件 chip。快照合并侧（mergeSnapshotIntoMessages）
        // 同规则过滤，双侧一致。登记消息 id 供空消息守卫区分「在途」与「滤空」
        if (isSyntheticTextPart(part)) {
          this.noteSyntheticDropped(sessionID, part.messageID)
          break
        }
        // retry 保持解除（design-error-message §3.6）：真实流式进展（模型产出的内容
        // part）说明重试已成功——恢复 busy 投影（绿）。排除尝试起点的伴随 part
        // （step-start/snapshot）：它们每轮尝试都发，不构成进展信号，据此解除会让
        // 锁存失效、红绿交替闪回归。（step-finish/compaction 只可能晚于内容 part
        // 出现，无需排除）
        if (
          this.retryHold.has(sessionID) &&
          part.type !== "step-start" &&
          part.type !== "snapshot"
        ) {
          this.retryHold.delete(sessionID)
          this.setSessionStatus(sessionID, { type: "busy" }, directory)
        }
        this.ensureConversation(sessionID)
        const conv = this.messagesBySession.get(sessionID)
        const msg = conv?.get(part.messageID)
        if (msg) {
          const idx = msg.parts.findIndex((p) => p.id === part.id)
          if (idx >= 0) {
            msg.parts[idx] = part
          } else {
            msg.parts.push(part)
          }
          // 触发 immutable 更新
          conv!.set(part.messageID, { ...msg })
        } else if (conv) {
          // 消息 info 未到，先缓存 part（retry part 已在前置分支整体丢弃，
          // 不会到达此处）
          this.pendingParts(sessionID).set(part.messageID, [
            ...(this.pendingParts(sessionID).get(part.messageID) ?? []),
            part,
          ])
        }
        // D3 误插纠正（design-subagent-background 2026-10-08 修订）：task/subagent
        // tool part 落地即按前台认领（含 description 兜底）撤回误插的启动提示；
        // 前台 part 转 completed 而子会话仍在跑 = ③转后台，合成转后台提示
        if (part.type === "tool" && (part.tool === "task" || part.tool === "subagent")) {
          this.reconcileStartNotices(sessionID)
          this.reconcileConvertedNotices(sessionID, meta?.created ?? Date.now())
        }
        // 后台 shell 通知合成（design-shell-background）：判据即持久终值，
        // 无误插面；②派发（background:true）与③转后台（他端 background 端点）
        // 的 part success 都带 metadata:{shellID, status:"running"}
        if (part.type === "tool" && part.tool === "shell") {
          this.onShellToolPartSettled(sessionID, part, meta?.created ?? Date.now())
        }
        break
      }
      case "session.next.agent.switched": {
        // 跨客户端 agent 切换（本端切换已有乐观写，此事件幂等；TUI/CLI 切换靠这里补丁）
        const { sessionID, agent } = ev.properties as { sessionID: string; agent: string }
        if (sessionID && agent) this.patchSessionAgent(sessionID, agent)
        break
      }
      case "session.next.model.switched": {
        const { sessionID, model } = ev.properties as { sessionID: string; model: ModelRef }
        if (sessionID && model?.id && model?.providerID) this.patchSessionModel(sessionID, model)
        break
      }
      case "filesystem.changed": {
        // v2 文件监听（design-file-watcher §7.2）：本端只注册已打开的 file Tab，
        // 其他客户端注册的监听也发同一事件；server 的 .git/HEAD 监听同用此事件
        // （被相对化 + .git 过滤丢弃）。分支内无同步状态变化——重拉/重列经去抖
        // 定时器异步落地并自行 emit；故恒跳过尾部 emit（未命中已打开文件的事件
        // 是纯空转，不得触发全局重渲染——openbuilder design-frame-drop JANK-6/10）
        const { file, event } = ev.properties
        if (typeof file === "string" && typeof event === "string") {
          this.onFileWatcherEvent(directory, file, event)
        }
        return
      }
      default:
        // 未知事件透传忽略（AGENTS.md 风险对策）
        break
    }
    this.emit()
  }


  /**
   * worktree 删除检测定时器（design-worktree-sync §2）：删除无 SSE 事件，靠周期
   * listProjects() diff 检测。60s 一次（低频，用户不操作时也兜底）。SSE 断连/
   * focus/重连时额外触发一次（补偿窗口）。连接拆除时停。
   */
  private worktreeSyncTimer: ReturnType<typeof setInterval> | null = null
  private static readonly WORKTREE_SYNC_INTERVAL_MS = 60_000

  /**
   * 周期全量对账（review #1，2026-09-29）：SSE 稳定时 reconciler.request()
   * 原只有 onReconnected 一个触发点——active 对账的在途竞态误置（守卫拦不住的
   * 残余，见 reconcileActiveSnapshot 注释）与任何未知漂移源会卡到下次重连。
   * 60s 周期把存活时间钳制到一轮（与 worktree 对账同节拍；request 自带
   * 800ms debounce + 互斥，与事件触发合并）。
   */
  private reconcileTimer: ReturnType<typeof setInterval> | null = null
  private static readonly RECONCILE_INTERVAL_MS = 60_000

  private startReconcileTimer() {
    this.stopReconcileTimer()
    this.reconcileTimer = setInterval(() => {
      this.reconciler?.request()
      // 搭车续期文件监听（design-file-watcher §7.3，D-7）：不新增定时器
      this.rearmFileWatches()
    }, AppStore.RECONCILE_INTERVAL_MS)
  }

  private stopReconcileTimer() {
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer)
      this.reconcileTimer = null
    }
  }

  private startWorktreeSyncTimer() {
    this.stopWorktreeSyncTimer()
    this.worktreeSyncTimer = setInterval(() => {
      void this.syncWorktrees()
    }, AppStore.WORKTREE_SYNC_INTERVAL_MS)
  }

  private stopWorktreeSyncTimer() {
    if (this.worktreeSyncTimer) {
      clearInterval(this.worktreeSyncTimer)
      this.worktreeSyncTimer = null
    }
  }

  /** 激活 chat Tab 的 directory（命令刷新的"当前所见"目录） */
  private activeChatDirectory(): string | null {
    const tab = this.activeTab
    return tab?.kind === "chat" ? (tab.directory ?? null) : null
  }


  private pendingPartsMap = new Map<string, Map<string, Part[]>>()

  private pendingParts(sessionID: string) {
    let m = this.pendingPartsMap.get(sessionID)
    if (!m) {
      m = new Map()
      this.pendingPartsMap.set(sessionID, m)
    }
    return m
  }

  private noteSyntheticDropped(sessionID: string, messageID: string) {
    let set = this.syntheticDroppedBySession.get(sessionID)
    if (!set) {
      set = new Set()
      this.syntheticDroppedBySession.set(sessionID, set)
    }
    set.add(messageID)
  }

  /** 快照（REST 页/对账）合并前登记：含合成 text part 的消息 id——过滤本身在
   *  mergeSnapshotIntoMessages 内完成，此处仅记录空消息守卫依据 */
  private noteSyntheticInSnapshot(sessionID: string, msgs: MessageWithParts[]) {
    for (const m of msgs) {
      if (m.parts.some((p) => isSyntheticTextPart(p))) this.noteSyntheticDropped(sessionID, m.info.id)
    }
  }

  /**
   * 惰性累积容器（design-message-accumulation）：事件到达即建容器，不发 REST。
   * 门槛（第二轮 review P3-7）：有 Tab 或已有容器的会话无条件累积；
   * 其余（其他客户端驱动的会话）最多累积 MAX_LAZY 容器，超出丢弃
   * （打开时走 REST 快照，不损失数据）。
   */
  private ensureConversation(sessionID: string) {
    if (this.messagesBySession.has(sessionID)) return
    const hasTab = this.tabs.some((t) => t.kind === "chat" && t.key === `chat:${sessionID}`)
    // 子会话（subagent，design-subagent-status）无 Tab 但需在 SubagentPanel 内展示
    // 消息流——豁免容器上限，防 SSE 增量被拒导致展开后内容缺失
    const isChild = !!this.findSession(sessionID)?.parentID
    if (!hasTab && !isChild && this.messagesBySession.size >= 20) return
    this.messagesBySession.set(sessionID, new Map())
  }

  /**
   * POST /prompt 200 后的消息首页重取（回执驱动）：拾取投影 user 消息并清除
   * 对应乐观项（v2 无 message.updated user 事件，SSE 只推 assistant 侧流式）。
   * 容错：重取失败保留乐观（下次对账/翻页收敛）；精确清除按 localId 唯一
   * 匹配（同毫秒并发的 createdAt 不可区分，评审 2026-09-28）。
   */
  private async refreshMessagesAfterPrompt(
    sessionID: string,
    optimisticLocalId: string,
    optimisticCreatedAt: number,
    revertPurgeIds?: string[],
  ) {
    const client = this.client
    const session = this.findSession(sessionID)
    if (!client || !session) return
    const page = await client.listMessagesPage(sessionID, { limit: 20 }).catch(() => null)
    if (this.client !== client || !page) return
    this.mergeMessagePage(sessionID, page.entries)
    // 回滚提交的缓存清除（design-sse-event-surface §4.4）：合并后按发送前捕获
    // 的精确集合一次清净——server projector 异步落库，重取页可能仍含已删消息
    // （窗口删除依赖下次重取，这里即时收敛）；新消息不在集合，不受影响
    if (revertPurgeIds) this.removeCachedMessages(sessionID, revertPurgeIds)
    // 投影 user 消息到达 → **精确**清除该条乐观（评审 2026-09-28：全清会在
    // busy 补充发送（design-supplement-send）下误清并发在途的未确认乐观——
    // 第二条 prompt 的投影写入有延迟窗口，重取只证明自己那条落地；按 localId
    // 唯一匹配删一条，createdAt 仅作落地判定）。id 命中为主判（乐观锚 =
    // localId = 投影消息 id，design-optimistic-id-anchor §4.2）；created >=
    // 保留为锚失配防御（server 不尊重传入 id 时与层 3 快照兜底同判据）
    const projected = page.entries.some(
      (m) =>
        m.info.role === "user" &&
        (m.info.id === optimisticLocalId || m.info.time.created >= optimisticCreatedAt),
    )
    if (projected) this.clearOptimisticAt(sessionID, optimisticLocalId)
    this.emit()
  }

  /** 按 localId 精确清除单条乐观（回执驱动路径）；返回是否实际清除——
   *  旁路调用方据此补 emit（信封无 location 时后续 case 被目录闸门早退，
   *  尾部 emit 不可达，review 2026-10-11） */
  private clearOptimisticAt(sessionID: string, localId: string): boolean {
    const list = this.optimisticBySession.get(sessionID)
    if (!list) return false
    const next = list.filter((o) => o.localId !== localId)
    if (next.length === list.length) return false
    if (next.length === 0) this.optimisticBySession.delete(sessionID)
    else this.optimisticBySession.set(sessionID, next)
    return true
  }

  // ---- inbox.enqueued 驱动的尾部重取（M6c：他端 user 消息实时落地）----
  private conversationTailInflight = new Set<string>()
  private conversationTailDirty = new Set<string>()

  /**
   * 首页重取合并进已加载会话（v2 无 message.updated user 事件——本端 prompt 走
   * 回执驱动（refreshMessagesAfterPrompt），他端/命令的 user 消息靠
   * session.inbox.enqueued 触发这里）。in-flight 去抖：在途时同会话连发只记
   * dirty，完成后补一拉（防他端刷屏的请求风暴）。
   * 重取发现**新增** user 消息 → 清除该会话全部乐观（v1 message.updated user
   * 分支的对称语义：首条真实到达清全部，移动端同判——回执驱动的精确清除
   * 优先生效，这里只是 SSE 兜底路径）。
   */
  private async refreshConversationTail(sessionID: string) {
    if (this.conversationTailInflight.has(sessionID)) {
      this.conversationTailDirty.add(sessionID)
      return
    }
    const client = this.client
    if (!client) return
    this.conversationTailInflight.add(sessionID)
    try {
      const page = await client.listMessagesPage(sessionID, { limit: 20 }).catch(() => null)
      if (this.client === client && page) {
        const knownUsers = new Set(
          [...(this.messagesBySession.get(sessionID)?.values() ?? [])]
            .filter((m) => m.info.role === "user")
            .map((m) => m.info.id),
        )
        const hasNewUser = page.entries.some((m) => m.info.role === "user" && !knownUsers.has(m.info.id))
        this.mergeMessagePage(sessionID, page.entries)
        if (hasNewUser) this.clearOptimistic(sessionID)
        this.emit()
      }
    } finally {
      this.conversationTailInflight.delete(sessionID)
      if (this.conversationTailDirty.delete(sessionID)) void this.refreshConversationTail(sessionID)
    }
  }

  private clearOptimistic(sessionID: string) {
    if (this.optimisticBySession.has(sessionID)) {
      this.optimisticBySession.delete(sessionID)
    }
  }

  /** 清命令路径无锚乐观（opt_ 形状），返回是否实际清除——调用方据此补 emit。
   *  subagent 命令（/review 类）的 user 消息整体落子会话、父会话零写入
   *  （2026-10-12 v2.0.18 源码 + 活体双证），锚定「父会话新 user 消息」的
   *  消解链对它失效——换锚 server 受理信号：session.created 子会话出生 /
   *  POST 204（design-optimistic-id-anchor §4b 层 1b/层 2b）。msg_ 锚条目
   *  各有 inbox 精确消解，不受动（supplement-send 并发在途不误清） */
  private clearUnanchoredOptimistic(sessionID: string): boolean {
    const list = this.optimisticBySession.get(sessionID)
    if (!list || list.length === 0) return false
    const next = list.filter((o) => !o.localId.startsWith("opt_"))
    if (next.length === list.length) return false
    if (next.length === 0) this.optimisticBySession.delete(sessionID)
    else this.optimisticBySession.set(sessionID, next)
    return true
  }

  /**
   * 准入即物化（design-inbox-admission §3.2）：enqueued user 项以 inboxID 铸
   * 真实消息写入已加载会话，乐观清空（首条真实到达清全部，移动端同判）。
   * 已在场（回执路径先合并的投影页/SSE 重放）幂等跳过——消息已知不构成
   * 「到达」，不清乐观（在途乐观由各自准入清）。
   * 桥接：按 payload.text 匹配乐观条目（v2 text 原样落库，含纯附件零宽占位）
   * ——refs/attachments 铸 file part 随物化保留；命令回显 payload 是展开文本，
   * 匹配失败不桥接（与投影后现状一致，不新增回退）。
   */
  private materializeInboxUser(sessionID: string, inboxID: string, item: unknown, created: number) {
    const conv = this.messagesBySession.get(sessionID)
    if (!conv) return
    if (!conv.has(inboxID)) {
      const text = (item as { payload?: { text?: string } } | undefined)?.payload?.text ?? ""
      // 桥接匹配（design-optimistic-id-anchor §4.1）：锚优先——localId ===
      // inboxID 精确命中（并发在途各锚各桥，「多候选撞匹配跳过桥接」边界
      // 消失）；锚 miss 退 payload.text 归一匹配（无锚条目的最后桥接通道）：
      // 纯附件发送本地存原始空串、server 落库零宽占位（sendPrompt 的
      // text || "\u200b" 契约）——两侧归一后比较（review 2026-10-10：裸等值
      // 会让纯附件/纯引用桥接永失配，chip 降级）
      const normText = (t: string) => (t ? t : "\u200b")
      const list = this.optimisticBySession.get(sessionID) ?? []
      const anchored = list.filter((o) => o.localId === inboxID)
      const candidates =
        anchored.length > 0
          ? anchored
          : list.filter((o) => normText(o.text) === normText(text))
      // 多候选撞匹配（同文本并发在途，乱序准入下无法定归属）→ 跳过桥接：
      // 错配比缺配糟——附件会长在别人的气泡上；降级为无 chip，与「并发在途
      // 第二条无桥接」同一已接受边界（review 二轮非阻塞 1）
      const bridge = candidates.length === 1 ? candidates[0] : undefined
      const msg = inboxItemToUserMessage(sessionID, inboxID, item, created, bridge)
      if (!msg) return
      conv.set(inboxID, msg)
      // 未投影记账：窗口删除豁免 + cancelled 精确移除的判据
      const pendingInbox = this.materializedInbox.get(sessionID)
      if (pendingInbox) pendingInbox.add(inboxID)
      else this.materializedInbox.set(sessionID, new Set([inboxID]))
      // 清全部乐观仅随新鲜准入（首条真实到达清全部，移动端同判）——重复/迟到
      // 事件（消息已知）不构成「到达」，不清（在途乐观由各自准入清）
      this.clearOptimistic(sessionID)
      this.emit()
    }
  }

  /** cancelled → 移除未投影物化项（集合在判才动消息——已投影是历史不可撤） */
  private removeMaterializedInbox(sessionID: string, inboxID: string) {
    const pending = this.materializedInbox.get(sessionID)
    if (!pending?.has(inboxID)) return
    pending.delete(inboxID)
    if (pending.size === 0) this.materializedInbox.delete(sessionID)
    if (this.messagesBySession.get(sessionID)?.delete(inboxID)) this.emit()
  }

  // ============ 会话状态（design-typing-indicator §4） ============

  statusOf(sessionID: string): SessionStatusValue {
    return this.sessionStatus.get(sessionID) ?? { type: "idle" }
  }

  /** busy/retry 均视为进行中（Tab 状态点、composer 停止按钮、关 Tab 确认） */
  isSessionActive(sessionID: string): boolean {
    return this.sessionStatus.has(sessionID)
  }

  private setSessionStatus(sessionID: string, status: SessionStatusValue, directory?: string) {
    if (status.type === "idle") {
      this.sessionStatus.delete(sessionID)
      this.statusSetAt.delete(sessionID)
      this.statusSources.delete(sessionID)
      this.retryHold.delete(sessionID)
    } else {
      // retry 保持（design-error-message §3.6）：锁存中的 busy 是退避后新一轮尝试的
      // 起点事件（往往零点几秒内失败回 retry），扣住不覆写——红点稳定整个重试期
      if (status.type === "busy" && this.retryHold.has(sessionID)) return
      if (status.type === "retry") this.retryHold.add(sessionID)
      this.sessionStatus.set(sessionID, status)
      this.statusSetAt.set(sessionID, Date.now())
      if (directory) this.statusSources.set(sessionID, directory)
    }
  }

  /** 卸载目录级状态（关项目/删工作区：该目录来源的状态随会话状态一并卸载） */
  private purgeStatusForDirectories(dirs: string[]) {
    const set = new Set(dirs)
    for (const [sid, dir] of this.statusSources) {
      if (set.has(dir)) {
        this.statusSources.delete(sid)
        this.statusSetAt.delete(sid)
        this.sessionStatus.delete(sid)
        this.retryHold.delete(sid)
      }
    }
  }

  /**
   * 活跃集合对账（design-typing-indicator §4 来源 5，V2D-3 修复）：
   * `GET /api/session/active` 的全局 drain 集合 ↔ 本地 sessionStatus 双向 diff——
   * 补断连窗口丢失的 session.status/session.idle 事件（左栏卡绿/进行中显灰两类
   * 漂移的唯一权威收敛通道；消息 finish 推断只覆盖开 Tab 会话且只能清不能补）。
   * - 本地 busy/retry × active 缺席 ⇒ idle（stale busy 清除；retryHold 由
   *   setSessionStatus 一并卸载）；
   * - 本地无条目 × active 在场 ⇒ 补 busy（按 findSession 解析 directory 过
   *   isOpenedDirectory 闸门——active 是全局集合，未打开项目/未加载会话跳过）；
   * - 本地 retry × active 在场 ⇒ **保留不降级**（active 只证明在场，attempt/
   *   message 细节等下一次 retry 事件秒级带回）；
   * - 乐观 in-flight（optimisticBySession 有条目）跳过清除——prompt_async
   *   未落地前 active 可能尚未登记该会话，清了会误灭刚发的乐观 busy；
   * - null = 拉取失败，整体保留本地（同 onPendingSnapshot null 语义）。
   *
   * 在途竞态守卫（review #1，2026-09-29）：快照是 HTTP 响应生成时刻的 drain
   * 集合，SSE 事件在另一条连接独立到达——旧快照覆盖新事件会误置且无自愈事件
   * （idle/busy 均只发一次）。两个方向：
   * - **清 idle**：置位时刻（statusSetAt）晚于快照发起（fetchedAt）⇒ 状态比
   *   快照新（快照在途期间 status 事件先到），跳过——他端触发的会话恰在窗口
   *   内开始时，不熄灭刚点亮的绿点；残余（事件在窗口内到且又在快照生成前结
   *   束）由 60s 周期对账收敛；
   * - **补 busy**：本地消息以终态 assistant 结尾 ⇒ idle 事件（及其先行的
   *   completed 消息，同连接串行处理）已比快照新到达——会话恰在窗口内结束，
   *   不复活绿点。无消息数据（未开 Tab）照补——终局证据缺席时在场快照是唯一
   *   依据；「旧终态 × 新轮 drain 已建」的显灰残余同样由周期对账收敛（user
   *   消息落地后末条不再是旧终态）。
   */
  private reconcileActiveSnapshot(active: Set<string> | null, fetchedAt = 0) {
    if (!active) return
    let changed = false
    for (const sid of [...this.sessionStatus.keys()]) {
      if (active.has(sid) || this.optimisticBySession.has(sid)) continue
      if (fetchedAt > 0 && (this.statusSetAt.get(sid) ?? 0) > fetchedAt) continue
      this.setSessionStatus(sid, { type: "idle" })
      changed = true
    }
    for (const sid of active) {
      if (this.sessionStatus.has(sid)) continue
      const session = this.findSession(sid)
      if (!session || !this.isOpenedDirectory(session.directory)) continue
      const msgs = this.messagesBySession.get(sid)
      if (
        msgs &&
        inferIdleFromMessages([...msgs.values()].sort(sortMessages).map((m) => m.info))
      ) {
        continue
      }
      this.setSessionStatus(sid, { type: "busy" }, session.directory)
      changed = true
    }
    if (changed) this.emit()
  }

  /** 目录是否仍属于某个打开项目（root 或其 worktree）——在途状态快照的闸门 */
  private isOpenedDirectory(dir: string): boolean {
    return this.openedProjects.some(
      (p) => p.worktree === dir || (p.sandboxes ?? []).includes(dir),
    )
  }

  // ============ 项目/工作区 ============

  /**
   * 左栏「项目行」（entry）：每项目 1 行（含 v2 伪项目行——非 git 目录，用户
   * 裁定 A）。左栏/选择器唯一数据源——不直接消费 openedProjects。
   * 行序 = `ProjectState.opened` 打开序（2026-08-29 修订，原 server projects
   * 快照序 = 创建序弃用）：新开 entry 追加末位（openProject push 语义），关闭
   * 移除键、重开落末位，拖拽重排整体覆盖该数组（applyEntryOrder）。
   * 无法解析的键（项目快照未落地/迁移后无项目行）跳过不占位。
   */
  get openedEntries(): ProjectEntry[] {
    const ps = this.projectStates[this.profileKey()]
    if (!ps) return []
    const out: ProjectEntry[] = []
    for (const key of ps.opened) {
      const p = this.projects.find((x) => x.id === key)
      if (!p) continue
      out.push({
        key: p.id,
        project: p,
        directory: p.worktree,
        name: p.name || p.worktree.split("/").pop() || p.id,
      })
    }
    return out
  }

  /**
   * entry 行是否为当前激活作用域——selectEntry 跳过条件与行高亮共用：
   * 当前项目**且主工作区态**（worktree 态点击项目行 = 回主工作区，不得跳过）。
   */
  isEntryActive(key: string): boolean {
    const p = this.currentProject
    if (!p) return false
    return key === p.id && this.currentWorkspace == null
  }

  get openedProjects(): Project[] {
    const ps = this.projectStates[this.profileKey()]
    if (!ps) return []
    const ids = new Set(ps.opened)
    return this.projects.filter((p) => ids.has(p.id))
  }

  /**
   * 同路径多行去重视图（design-project-identity §3.4）：每 canonical 路径取
   * 当前行（created 最大，tie 取 id 字典序小者——§2.1 裁定，不依赖 server
   * 的 active 序：旧行会话活动打点会使其抖动）。输出保持 server 返回序的
   * 路径首现序。选择器候选与目录归属解析（findProjectOwningDirectory）的
   * 基底；`this.projects` 本身保持全量（§2.3，事件面旧 pid 判定依赖）。
   */
  get uniqueProjects(): Project[] {
    return dedupeProjectsByIdentity(this.projects)
  }

  get currentProject(): Project | null {
    const ps = this.projectStates[this.profileKey()]
    if (!ps?.currentProjectId) return null
    return this.projects.find((p) => p.id === ps.currentProjectId) ?? null
  }

  get currentWorkspace(): { name: string; directory: string } | null {
    const ps = this.projectStates[this.profileKey()]
    if (!ps?.currentWorkspaceId || !ps.currentProjectId) return null
    const p = this.projects.find((x) => x.id === ps.currentProjectId)
    const dir = ps.currentWorkspaceId
    if (!p) return null
    if (!p.sandboxes?.includes(dir)) return null
    return { name: dir.split("/").pop() ?? dir, directory: dir }
  }

  /**
   * 当前作用域：directory = 当前工作区路径（主工作区 = 项目根，worktree = 其路径）。
   * worktree 过滤是纯客户端行为（参考移动端 server_store.dart：s.directory == worktreeDir）；
   * 实测 `?workspace=` 参数（wrk id 体系）对 worktree API 创建的目录无效且 500，不用。
   */
  get scopeQuery(): { directory: string; workspace?: string } {
    return { directory: this.currentWorkspace?.directory ?? this.currentProject?.worktree ?? "" }
  }

  /** 当前作用域显示名（引导页 hero 等） */
  get scopeDisplayName(): string {
    const p = this.currentProject
    if (!p) return ""
    return this.currentWorkspace?.name ?? p.name ?? p.worktree.split("/").pop() ?? ""
  }

  projectStateFor(profileId = this.activeProfileId ?? "default"): ProjectState {
    return (
      this.projectStates[profileId] ?? {
        opened: [],
        currentProjectId: null,
        currentWorkspaceId: null,
      }
    )
  }

  private profileKey() {
    return this.activeProfileId ?? "default"
  }

  /**
   * 切换代际（latest-wins，2026-09-04）：每次作用域切换的同步段自增。切换的
   * 异步段（持久化/快照刷新/二段恢复）在每个 await 后校验代际，连按（Alt+↑/↓
   * 遍历）时中间切换的后台工作直接放弃——只有最终停留的作用域做完整加载；
   * 状态收敛由最终切换的持久化保证（同步段逐次改写 projectStates，末次落盘
   * 即终态）。跳过范围注意：越代的 openProject 连带跳过 refreshAllOpenedProjects
   * ——其他已打开项目少一次切换时重快照（openProject 被 setCurrentWorkspace
   * 越代时也如此）；SSE 常驻订阅 + reconciler 对账兜底，良性，见
   * design-tab-memory §16 第五轮。
   */
  private switchEpoch = 0

  /**
   * Alt 遍历预览光标（design-keyboard-shortcuts §3 修订，2026-09-06）：按住
   * Alt（mac ⌘⌥）期间左栏高亮光标行，↑/↓ 只移动光标（零切换零请求），松开
   * 修饰键提交切换——替代原 §21 连按防抖（连按中间切换按构造消除）。null =
   * 未预览；鼠标等作用域操作介入即作废（见 cancelScopePreview）
   */
  scopePreview: ScopeNavRow | null = null

  private async persistProjectState() {
    this.projectStates[this.profileKey()] = this.projectStateFor()
    await window.desktop.storeSet("project.state", this.projectStates)
  }

  /**
   * 开项目（先切换后加载）：workspaceDirectory = 直达的 worktree（跨项目点工作区行，
   * 须在该项目 sandboxes 内——幻影 currentWorkspaceId 防御，同 createWorkspace）。
   * 同步段：作用域状态立即生效并渲染——左栏高亮/中栏标题即时跟手；文件树同步清空
   * （FilePanel 侦听 workspace 变化即刻重载右栏）、SSE 重订到新 scope、有记忆的作用域
   * 即时恢复 Tab（immediate 模式：无记忆只清算激活，首次全量打开等快照落地）。
   * 异步段：持久化 + 快照刷新，落地后完整恢复（闸门：在途时用户可能已切走——
   * 代际校验见 switchEpoch，连按时中间切换整段放弃）。
   */
  async openProject(projectId: string, workspaceDirectory?: string) {
    this.cancelScopePreview() // 作用域操作介入：作废 Alt 预览（§3 修订）
    // 身份归一（design-project-identity §3.2）：关闭栈/Tab 恢复等外部路径可能
    // 送入旧 id——projects.find 会落空（旧行已不显示），统一映射到当前行
    projectId = normalizeProjectId(this.projectIdentity, projectId)
    const epoch = ++this.switchEpoch
    const ps = this.projectStateFor()
    if (!ps.opened.includes(projectId)) ps.opened.push(projectId)
    ps.currentProjectId = projectId
    const project = this.projects.find((p) => p.id === projectId)
    const validWs =
      workspaceDirectory != null && project?.sandboxes?.includes(workspaceDirectory)
        ? workspaceDirectory
        : null
    ps.currentWorkspaceId = validWs
    // 立即登记：同步段（事件闸门目录/作用域派生）即读得到新状态
    this.projectStates[this.profileKey()] = ps
    const expectedDir = this.scopeDirectory()
    this.resetFileTree()
    this.restoreScopeTabs(expectedDir, true, true)
    this.emit()
    // 空壳探测（design-worktree-shell-rescue §2.1，review 2026-11-03 #1）：跨项目
    // 直达工作区与 setCurrentWorkspace 同覆盖——「切进去」的三条 scope 进入路径
    // （本处/会话移动跟随/setCurrentWorkspace）不得留探测盲区
    if (validWs && project) void this.probeWorkspaceAfterSwitch(project, validWs, epoch)
    // SSE 连接不动（单全局流）；快照刷新在后台（latest-wins）
    await this.persistProjectState()
    if (epoch !== this.switchEpoch) return
    await this.refreshAllOpenedProjects()
    if (epoch !== this.switchEpoch) return
    if (this.currentProject?.id !== projectId || this.scopeDirectory() !== expectedDir) return
    this.restoreScopeTabs(expectedDir, true)
  }

  /** 打开左栏 entry（项目 id）并切换作用域 */
  async openEntry(key: string) {
    this.cancelScopePreview() // 作用域操作介入：作废 Alt 预览（§3 修订）
    return this.openProject(key)
  }

  /** 关闭左栏 entry（走 closeProject） */
  async closeEntry(key: string) {
    this.cancelScopePreview() // 同 openEntry
    return this.closeProject(key)
  }

  /**
   * 拖拽落位（design-layout §3）：按**松手时预览序**整体重排 opened 并落盘——
   * 所见即所得，不经 slot→目标键换算（换算依赖最后一次 dragover 的状态提交，
   * 与松手存在竞态窗口，会出现"预览已移到位、落点未生效"）。keys 去重；未覆盖
   * 的键（拖拽中列表变化的防御）按原相对顺序追加；顺序无变化 no-op 不落盘。
   */
  applyEntryOrder(keys: string[]) {
    const ps = this.projectStateFor()
    const cur = ps.opened
    const known = new Set(cur)
    const seen = new Set<string>()
    const next = keys.filter((k) => {
      if (!known.has(k) || seen.has(k)) return false
      seen.add(k)
      return true
    })
    for (const k of cur) if (!seen.has(k)) next.push(k)
    let changed = next.length !== cur.length
    if (!changed) {
      for (let i = 0; i < next.length; i++) {
        if (next[i] !== cur[i]) {
          changed = true
          break
        }
      }
    }
    if (!changed) return
    ps.opened = next
    this.projectStates[this.profileKey()] = ps
    this.emit()
    void this.persistProjectState()
  }

  /**
   * 打开/切入 global 目录 entry：目录 = 根（`/`）时按"项目根"语义（workspace
   * 置 null，作用域经 worktree 兜底到 `/`），与普通项目主工作区行一致。
   */
  /**
   * 新建项目（design-new-project）：系统目录选择器选中的文件夹 → `GET
   * /api/location?location[directory]=` 让 server 解析（resolve → upsert：git
   * 仓库 → 独立项目；非 git → 目录哈希伪项目行，用户裁定 A——统一走普通项目
   * 行），刷新项目全集后**直接打开**。失败向上抛（选择器内联呈现，弹窗不关可
   * 重试）。重复创建幂等（server upsert + opened 已含 key 仅切换）。
   * signal：选择器弹窗被关闭（Escape/遮罩）时中止——各 await 之间检查，中止后
   * 不再打开（静默返回，弹窗已卸载无错误呈现方）。
   */
  async createProjectFromDirectory(directory: string, signal?: AbortSignal): Promise<void> {
    const client = this.client
    if (!client) throw new Error("未连接服务器")
    // v2：GET /api/location?location[directory]= 让 server 解析（resolve → upsert：
    // git 仓库 → 独立项目；非 git → 目录哈希伪项目行，用户裁定 A——统一走普通
    // 项目行，v1 的 global 分支退役）
    const location = await client.resolveLocation(directory)
    if (signal?.aborted) return
    // 在途闸门：注册期间可能已断连/切 profile——不打开过期解析结果（抛错让选择器呈现，不静默）
    if (this.client !== client) throw new Error("连接已断开，请重试")
    // 失败必须上抛：projects 仍是旧列表（不含新项目）时继续打开会落进
    // "opened 指向不存在项目"的不一致态（currentProject 为 null、左栏无行，
    // 要等 60s syncWorktrees 才自愈）——评审 2026-08-30 R1
    const fresh = (await client.listProjects()).map(toInternalProject)
    if (signal?.aborted) return
    // projects 是左栏/打开流数据源，必须先含新项目再 openProject
    this.projects = fresh
    // 身份归一化先于库存合并重放（design-project-identity §3.2 接线）
    this.normalizeProjectIdentities()
    // 库存合并重放（listProjects 重映射丢失既有合并——见 mergeWorktreeDirsIntoProjects）
    this.mergeWorktreeDirsIntoProjects()
    this.emit()
    return this.openProject(location.project.id)
  }



  async closeProject(projectId: string) {
    this.cancelScopePreview() // 作用域操作介入：作废 Alt 预览（§3 修订）
    const ps = this.projectStateFor()
    ps.opened = ps.opened.filter((id) => id !== projectId)
    if (ps.currentProjectId === projectId) {
      // 回退候选 = 剩余打开项目（含伪项目行），按最近活跃（time.active，从未
      // 活动回退 updated）排序——active 语义与 server list 排序一致
      const candidates = this.projects
        .filter((p) => ps.opened.includes(p.id))
        .map((p) => ({ id: p.id, active: p.time.active || p.time.updated }))
        .sort((a, b) => b.active - a.active)
      const top = candidates[0]
      if (top) {
        ps.currentProjectId = top.id
        ps.currentWorkspaceId = null
      } else {
        ps.currentProjectId = null
        ps.currentWorkspaceId = null
      }
    }
    // 卸载该项目的会话状态（关闭 = 不展示 + 不更新）；状态随目录一并卸载（project-scoped）
    this.sessionsByProject.delete(projectId)
    this.sessionRegistryVersion++
    const project = this.projects.find((p) => p.id === projectId)
    if (project) {
      const dirs = [project.worktree, ...(project.sandboxes ?? [])]
      this.purgeStatusForDirectories(dirs)
      // 快照落地标记随目录一并卸载：重开项目时不因残留标记把"快照未落地"
      // 误判为"真实空目录"而写零 Tab 哨兵；引导页草稿同随目录卸载
      //（design-compose-draft §3）
      for (const d of dirs) {
        this.snapshottedDirs.delete(d)
        this.guideDrafts.delete(d)
        this.fileRefs.delete(d)
        this.attachments.delete(d)
        // 专注态标记同随目录卸载（design-focus-mode §3.2b，引导页按目录键）
        this.focusModes.delete(d)
        this.killPtyInDirectory(d)
        this.disposeBrowserViewsInDirectory(d)
      }
      // 引导页草稿的磁盘层随目录卸载同步（design-compose-draft §5：重启不复活）
      this.scheduleDraftPersist()
      // 该项目的 pending（授权/问题）一并卸载：目录失去订阅，replied 事件收不到，
      // 留着只会假亮；重开项目时 backfill 会按 server 权威重建
      this.dropPendingForDirectories(dirs)
    }
    // 该项目的 chat/file/diff/board Tab 随之关闭（仅关 Tab，不归档——归档只发生在显式
    // 关闭 Tab；file/diff/board 按 projectId 归属，否则成永久不可见的孤儿，2026-08-25 §18）
    for (const tab of [...this.tabs]) {
      if (tab.kind === "file" || tab.kind === "diff" || tab.kind === "terminal" || tab.kind === "browser" || tab.kind === "board") {
        if (tab.projectId === projectId) this.closeTab(tab.key)
        continue
      }
      if (tab.kind !== "chat") continue
      if (tab.projectId === projectId) {
        this.closeTab(tab.key)
        this.cleanupSessionState(tab.key.slice(5))
      } else if (project && tab.directory === project.worktree) {
        this.closeTab(tab.key)
        this.cleanupSessionState(tab.key.slice(5))
      }
    }
    // 各目录最后激活记录随项目卸载（须在关 Tab 之后——关激活 Tab 的回退钩子
    // 会 recordScopeActive 重建条目，先删会被写回，重开误落引导页/错激活）
    if (project) {
      for (const d of [project.worktree, ...(project.sandboxes ?? [])]) {
        this.scopeActiveKeys.delete(d)
      }
    }
    // 清除该项目全部 Tab 记忆（须在关 Tab 之后——closeTab 的记忆同步会重建条目，
    // 此处最终清除；按 projectId 匹配而非 sandboxes 枚举，外部删除的 worktree
    // 目录不在 sandboxes 里，按目录枚举会留孤儿条目永久残留 store.json）
    this.forgetProjectMemory(projectId)
    // 最近访问切片修剪（design-browser-tab §1.5 review）：重开 = 首开语义（同
    // tabs.memory 取舍）；双行目录对侧仍打开则保留（见 forgetBrowserRecents）
    if (project) this.forgetBrowserRecents([project.worktree, ...(project.sandboxes ?? [])])
    // 会话层整体派生（design-tab-session-restore §5）：关 Tab 循环 + scopeActive 删除
    // 之后——项目条目/激活记录随派生自然修剪（重开 = 首开语义，陈旧实体不复活）
    this.persistTabSession()
    await this.persistProjectState()
    await this.switchProjectContext()
    this.emit()
  }

  async setCurrentProject(projectId: string, workspaceDirectory?: string) {
    await this.openProject(projectId, workspaceDirectory)
  }

  /** 切工作区（先切换后加载，同 openProject）：参数是 worktree directory（null = 主工作区）。
   *  同值早退（不刷新不恢复）——需要重同步作用域时须先切走再切回 */
  async setCurrentWorkspace(directory: string | null) {
    this.cancelScopePreview() // 作用域操作介入：作废 Alt 预览（提交路径先清后切，此处为 no-op）
    const project = this.currentProject
    if (!project) return
    // 幻影 directory 防御（同 openProject）：不在 sandboxes 内的目录视为主工作区，
    // 防把幻影 currentWorkspaceId 持久化（currentWorkspace getter 会拒认、下次启动才自愈）
    const valid =
      directory != null && (project.sandboxes ?? []).includes(directory) ? directory : null
    const ps = this.projectStateFor()
    if (ps.currentWorkspaceId === valid) {
      // 同目录重切（点击当前工作区行）早退：作用域未变，但点击是显式交互
      // 时点——重探测一次刷新状态（外部破坏后的登记更新，2026-11-03 复测
      // 补丁）。递增 epoch（review 二轮 #2）：连点两次时旧探测按代际作废，
      // 后发者胜——不递增则两个并发探测同持旧 epoch，完成序与发起序脱钩
      if (valid) void this.probeWorkspaceAfterSwitch(project, valid, ++this.switchEpoch)
      return
    }
    const epoch = ++this.switchEpoch
    ps.currentWorkspaceId = valid
    const expectedDir = this.scopeDirectory()
    this.resetFileTree()
    this.restoreScopeTabs(expectedDir, true, true)
    // 新 scope 目录（worktree）的 pending 需要回填（此前无订阅通道）
    void this.backfillPending()
    this.emit()
    // 空壳探测（design-worktree-shell-rescue §2.1）：异步不阻塞切换；canonical
    // 不探测（非 worktree 删除语义，§1.4）；结果 latest-wins 经 switchEpoch + 作用域
    // 双校验（回调内）。文件树等带 location 请求与探测并行——本探测拦的是
    // 会话创建，不承诺零建档（§2.1 非零建档声明）
    if (valid) void this.probeWorkspaceAfterSwitch(project, valid, epoch)
    // 再加载：持久化 + 本项目快照刷新（WT-1：worktree 会话只有逐目录快照可达）。
    // SSE 连接不动（单全局流，闸门集合无变化——目录本就属于打开项目）；
    // latest-wins 见 switchEpoch
    await this.persistProjectState()
    if (epoch !== this.switchEpoch) return
    await this.refreshSessionsForProject(project)
    if (epoch !== this.switchEpoch) return
    if (this.currentProject?.id !== project.id || this.scopeDirectory() !== expectedDir) return
    this.restoreScopeTabs(expectedDir, true)
  }

  /** 切项目/开项目后：快照 + 文件树重置 + 恢复该作用域的 Tab 记忆（SSE 连接不动） */
  private async switchProjectContext() {
    if (!this.client) return
    await this.refreshAllOpenedProjects()
    this.resetFileTree()
    this.restoreScopeTabs(this.scopeDirectory(), true)
    // 新开项目目录的 pending（授权/问题）回填（SSE 只推 asked 一次）
    void this.backfillPending()
  }

  // ============ Tab 记忆（design-tab-memory） ============

  private memorySlice(): Record<string, ScopeTabMemory> {
    return this.tabMemory[this.profileKey()] ?? {}
  }

  /** 写入单作用域记忆并整体落盘（体量 KB 级，不做 debounce；写失败仅内存/持久暂不一致，重启回退旧记忆） */
  private setMemory(directory: string, mem: ScopeTabMemory) {
    const key = this.profileKey()
    if (!this.tabMemory[key]) this.tabMemory[key] = {}
    this.tabMemory[key][directory] = mem
    void window.desktop.storeSet("tabs.memory", this.tabMemory).catch(() => {})
  }

  /** 目录是否仍有**已打开** entry 认领（§1.5 修剪判定）：已打开项目的
   *  worktree/sandboxes 覆盖时最近访问切片须保留（findProjectOwningDirectory
   *  按服务端存在性解析，关项目后仍命中，不适用关闭/卸载路径） */
  private directoryClaimedByOpenedEntry(directory: string): boolean {
    const ps = this.projectStateFor()
    for (const id of ps.opened) {
      const p = this.projects.find((x) => x.id === id)
      if (p && (p.worktree === directory || (p.sandboxes ?? []).includes(directory))) return true
    }
    return false
  }

  /**
   * 最近访问切片修剪（design-browser-tab §1.5，review 2026-09-19）：目录卸载
   * （关项目/关 global 目录/删工作树）时删除其 MRU 切片——同 tabs.memory 的
   * "重开 = 首开语义"，防已死目录在 store.json 无限累积；双行目录对侧仍打开
   * 则保留（§1.5 无 projectId 字段，以 opened 认领查询替代 memory 的归属守卫）。
   * 调用点须在关 Tab 之后（closeTab 不触 recents，纯删除安全）
   */
  private forgetBrowserRecents(dirs: string[]) {
    const pk = this.profileKey()
    const slice = this.browserRecents[pk]
    if (!slice) return
    let changed = false
    for (const d of dirs) {
      if (slice[d] && !this.directoryClaimedByOpenedEntry(d)) {
        delete slice[d]
        changed = true
      }
    }
    if (!changed) return
    if (Object.keys(slice).length === 0) delete this.browserRecents[pk]
    void window.desktop.storeSet("browser.recents", this.browserRecents).catch(() => {})
  }

  /**
   * 目录 → 所属项目（Tab 记忆归属 / restoreScopeTabs 会话集解析）。
   * v2 下项目行含伪项目（非 git 目录 = worktree 精确匹配）；git 项目经
   * worktree/sandboxes 认领。未命中返回 null。
   * 基底 = uniqueProjects（design-project-identity §3.4）：同路径多行时取
   * 当前行——全量序（active desc）在旧行活跃反超时会命中旧行。
   */
  private findProjectOwningDirectory(directory: string): Project | null {
    return (
      this.uniqueProjects.find(
        (p) => p.worktree === directory || (p.sandboxes ?? []).includes(directory),
      ) ?? null
    )
  }

  /** live tabs → 记忆派生落盘（§5 挂点：openChatTab/closeTab/setActiveTab） */
  private syncScopeMemory(directory: string) {
    const project = this.findProjectOwningDirectory(directory)
    if (!project) return
    const prev = this.memorySlice()[directory]
    this.setMemory(
      directory,
      deriveMemory(
        project.id,
        directory,
        this.tabs,
        this.activeTabKey,
        prev?.active ?? null,
        this.scopeActiveKeys.get(directory) ?? null,
      ),
    )
  }

  /** 删除某项目的全部记忆条目（closeProject：按 projectId 匹配，含外部删除的 worktree 目录） */
  private forgetProjectMemory(projectId: string) {
    const key = this.profileKey()
    const slice = this.tabMemory[key]
    if (!slice) return
    let changed = false
    for (const dir of Object.keys(slice)) {
      if (slice[dir].projectId === projectId) {
        delete slice[dir]
        changed = true
      }
    }
    if (changed) void window.desktop.storeSet("tabs.memory", this.tabMemory).catch(() => {})
  }

  // ============ Tab 会话持久层（design-tab-session-restore） ============

  /**
   * live tabs + scopeActiveKeys → 会话投影落盘（§5 挂点：全 kind 开/关/重排/激活变更、
   * browser URL 变更、目录卸载收尾、connect 恢复段收尾）。序列化比对去重——无变化
   * 不写（多挂点同帧触发只落一次）；恢复期（restoringTabs）静默。写失败仅内存/持久
   * 暂不一致，下次变更自愈（同 tabs.memory 取舍）
   *
   * 空 live 守卫（review 2026-09-03）：断连（client == null，live 已 teardown 清空）与
   * connect 恢复期（restoringTabs）两窗口内，用户动作（Ctrl+T/Tab 条 "+" →
   * showGuidePage）触发的派生会以空投影**覆写**持久切片——teardown 外科修剪特意保留
   * 的 chat/file/diff 条目与 scopeActive 被清掉，重连/重启即无物可恢复。两窗口内
   * live tabs 恒空，静默不丢任何合法写入
   */
  private persistTabSession() {
    if (this.restoringTabs || this.client == null) return
    const key = this.profileKey()
    this.tabSession[key] = deriveTabSession(
      this.tabs,
      this.scopeActiveKeys,
      (tabKey) => {
        const viewId = this.browserViewIds.get(tabKey)
        const url = viewId != null ? this.browserStates.get(viewId)?.url : undefined
        // new:N 键兜底（review 2026-09-15）：双行目录（git worktree + global 同路径）
        // 关一行时 disposeBrowserViewsInDirectory 全量 dispose 而关 Tab 按 projectId
        // 过滤——另一行存活的 browser Tab 成僵尸（view 无、映射失）。键内标识非 URL，
        // 无兜底则 url 字段省略、重启恢复回退导航字面量 "new:N"；此时当前页已不可
        // 知，回落 about:blank（重启开空白 Tab，不导航垃圾地址）
        return url || (tabKey.startsWith("browser:new:") ? "about:blank" : undefined)
      },
      // board 视图状态随投影落盘（design-board §2.4b）：内存 boardViews 即时权威，
      // 快照去重（字符串比较）落盘
      (tabKey) => this.boardViews[tabKey],
    )
    const snapshot = JSON.stringify(this.tabSession)
    if (snapshot === this.lastSessionSnapshot) return
    this.lastSessionSnapshot = snapshot
    void window.desktop.storeSet("tabs.session", this.tabSession).catch(() => {})
  }

  /**
   * 冷启动会话恢复（§3 管线，connect 内于逐作用域记忆恢复之后、当前作用域激活
   * 恢复之前）：播种 scopeActiveKeys（规则 1.5 跨重启）+ 按 模板重建非 chat 实体 +
   * 模板序合并。chat 条目只作顺序标记（实体/校验/补开由记忆层负责，避免双权威）；
   * 条目闸门 = 目录已打开 && 目录归属与持久化 projectId 一致（worktree 同路径重建
   * 的失配语义同记忆 §3.3）
   */
  private async restoreTabSession() {
    const sess = this.tabSession[this.profileKey()]
    if (!sess) return
    const openDirs = new Set(this.openedDirectories())
    // 播种作用域最后激活：仅已打开目录（陈旧条目不得误导重开的项目/目录）
    for (const [dir, act] of Object.entries(sess.scopeActive)) {
      if (openDirs.has(dir)) this.scopeActiveKeys.set(dir, act)
    }
    const templateKeys: string[] = []
    let created = false
    for (const e of sess.tabs) {
      if (!openDirs.has(e.directory) || !this.sessionEntryOwned(e)) continue
      // chat 由记忆层恢复（或已判定死会话不恢复）；已存在的非 chat 实体只占模板位
      if (e.kind !== "chat" && !this.tabs.some((t) => t.key === e.key)) {
        const ok = await this.restoreSessionTab(e)
        if (!ok) continue
        created = true
      }
      templateKeys.push(e.key)
    }
    if (created && templateKeys.length > 0) {
      this.tabs = orderTabsByTemplate(this.tabs, templateKeys)
      this.emit()
    }
  }

  /** 模板条目的作用域归属闸门：findProjectOwningDirectory 解析（worktree/sandboxes 认领） */
  private sessionEntryOwned(e: PersistedTab): boolean {
    const owner = this.findProjectOwningDirectory(e.directory)
    return owner != null && owner.id === e.projectId
  }

  /** 单条非 chat 实体重建（§3 kind 分流）。返回 false = 不可恢复（browser 不可用等），跳过 */
  private async restoreSessionTab(e: PersistedTab): Promise<boolean> {
    switch (e.kind) {
      case "file": {
        this.tabs.push({
          kind: "file",
          key: e.key,
          projectId: e.projectId,
          title: e.title,
          directory: e.directory,
        })
        // 按 Tab 归属目录预拉（同 doFileReload 口径：跨作用域 Tab 不用当前 scopeQuery，
        // 不带 workspace）；文件已不存在 → 错误条目（FileView 错误态，同监听 unlink 路径）
        void this.loadFileContent(e.key.slice("file:".length), e.directory)
        return true
      }
      case "diff":
        this.tabs.push({
          kind: "diff",
          key: e.key,
          projectId: e.projectId,
          title: "diff",
          directory: e.directory,
        })
        return true
      case "board":
        this.tabs.push({
          kind: "board",
          key: e.key,
          projectId: e.projectId,
          title: e.title,
          directory: e.directory,
        })
        // 视图状态回填（design-board §2.4b）：内存缺省才收——内存是运行期权威
        // （本会话内已打开过 = 更新），切片是冷启动/切回时的状态源
        if (e.board && !this.boardViews[e.key]) this.boardViews[e.key] = e.board
        return true
      case "terminal": {
        // pty 运行时播种（title 供展示；挂载即 connect-token + WS 全量回放）。
        // pty 已亡（server 重启/被回收）→ 挂载走 token 404 gone 终态（已退出只读空视图）。
        // attached: true = 保守近似：恢复的 Tab 上次会话存在、通常曾 attach 过。
        // 极端窗口（新建终端 Tab 即崩溃 + 10s 内重启）下 pty 仍在 fish 启动
        // 等待期，会被误武装拦掉活查询应答——fish 超时优雅降级（仅禁用可选
        // 功能），可接受，不为此持久化精确标记（design-terminal-tab §1.2b）
        const ptyID = e.key.slice("terminal:".length)
        this.tabs.push({
          kind: "terminal",
          key: e.key,
          projectId: e.projectId,
          title: e.title,
          directory: e.directory,
        })
        this.ptyRuntimes.set(ptyID, { exited: false, disconnected: false, title: e.title, attached: true })
        return true
      }
      case "browser":
        return this.restoreBrowserTab(e)
      default:
        return false
    }
  }

  /** browser 实体重建：新建 view + 导航到持久化当前页 URL（§3；view 创建即隐藏，
   *  显隐由激活后的 syncBrowserViewVisibility 协调，bounds 由挂载 ResizeObserver 推送）。
   *  IPC 失败（catch null）跳过该条——单条降级不断开连接恢复链 */
  private async restoreBrowserTab(e: PersistedTab): Promise<boolean> {
    // new:N 键在 await 前同步占用序号（TOCTOU，review 三轮）：恢复的 create 在途
    // 时 Tab 未入 live，openNewBrowserTab 铸键看不到——先抬序号使后续铸键必大于 N，
    // 同键碰撞不可能发生（实测交错：open 续体先于本方法 push 运行，靠事后去重会
    // 泄漏被覆写映射的 view）
    const m = /^browser:new:(\d+)$/.exec(e.key)
    if (m) this.browserNewTabSeq = Math.max(this.browserNewTabSeq, Number(m[1]))
    const viewId = await window.desktop.browserViewCreate().catch(() => null)
    if (viewId == null || viewId < 0) return false
    // await 后撞键复查：URL 键竞态（openBrowserTab 与恢复同 URL 键对撞，先到者
    // 已入 live）——弃恢复的 view 复用既有 Tab，不双推同键
    if (this.tabs.some((t) => t.key === e.key)) {
      window.desktop.browserViewDispose(viewId)
      return true
    }
    // new:N 键的键内标识非 URL（url 缺失时回落空白，不导航字面量——review 2026-09-15）
    const ident = e.key.slice("browser:".length)
    const url = e.url || (ident.startsWith("new:") ? "about:blank" : ident)
    this.browserViewIds.set(e.key, viewId)
    this.browserStates.set(viewId, {
      viewId,
      url,
      title: e.title || url,
      loading: false,
      canGoBack: false,
      canGoForward: false,
    })
    this.tabs.push({
      kind: "browser",
      key: e.key,
      projectId: e.projectId,
      title: e.title || url,
      directory: e.directory,
    })
    // 欢迎页态（2026-09-18）：恢复空白（url 回落 about:blank）不导航——同新开，
    // 内容区显示 DOM 欢迎页；真实当前页照常恢复导航
    if (url !== "about:blank") {
      // 最近访问（§1.5）：恢复≠重访——上个会话已记过首地址，直接置已记录标记
      // （不重排持久化 MRU；恢复空白留待首个导航记录）
      this.browserVisitRecorded.add(e.key)
      window.desktop.browserNavigate(viewId, url)
    }
    return true
  }

  /** 无激活副作用的开 Tab（恢复路径专用，§5：不走 openChatTab 的记忆同步钩子） */
  private openChatTabSilent(session: Session) {
    const key = `chat:${session.id}`
    if (this.tabs.some((t) => t.key === key)) return
    this.tabs.push({
      kind: "chat",
      key,
      projectId: session.projectID,
      title: session.title || session.slug || "",
      directory: session.directory,
    })
  }

  /**
   * 实时补开（§17 修订，2026-09-02）：SSE session.created 新增当前作用域未归档
   * 会话时**末尾追加** Tab——不激活不抢焦点（他端新建不打断当前工作，
   * recordScopeActive 不动）；记忆即时吸收（同 §17 切入补开口径，重启/切回
   * 顺序保持）。emit 由 handleEvent 尾部统一发出。
   */
  private openChatTabPassive(session: Session) {
    const key = `chat:${session.id}`
    if (this.tabs.some((t) => t.key === key)) return
    this.tabs.push({
      kind: "chat",
      key,
      projectId: session.projectID,
      title: session.title || session.slug || "",
      directory: session.directory,
    })
    this.syncScopeMemory(session.directory)
    // 会话层落盘（design-tab-session-restore §5）：passive 不激活、不经
    // recordScopeActive，实体追加须在此挂
    this.persistTabSession()
  }

  /**
   * 切入作用域的 Tab 恢复（§6，替换原"补开最近活跃前 8"）：
   * - 无记忆 / 记忆 projectId 不符（worktree 同路径重建）→ 首次打开：
   *   全量开未归档会话（created 升序），active = 最近活跃；真实空目录也写入空记忆（§3.3）
   * - 有记忆 → 按记忆顺序补齐 live Tab（复用已开）+ 校验收缩 + 补开记忆外
   *   可见会话（§17：他端新建/外部取消归档无其他 UI 入口，不补开即不可见）
   * - 防御闸门：快照未落地（可见与全量皆空）时不动作，下次切入/重启再恢复
   * - 恢复后无 Tab 时中栏显示会话列表视图（master 40459e9 后为无 Tab 引导页语义）
   * applyActivation=false 供启动逐作用域重建（§8 不改变激活）。
   * immediate=true 供"先切换后加载"的切换即时段（openProject/setCurrentWorkspace）：
   * 内存快照可能滞后，首次打开分支不在此时做（空/滞后目录与真实状态不可区分，
   * 全量打开留给快照落地后的完整恢复），只做有记忆的即时恢复 + 激活清算
   * （补开为幂等增量：本地已有者即开，滞后漏开由完整恢复补齐）；
   * 也不在此时关闭死会话 Tab（数据滞后时保守不动，完整恢复统一收敛）。
   */
  private restoreScopeTabs(directory: string, applyActivation = true, immediate = false) {
    if (!directory) return
    const project = this.findProjectOwningDirectory(directory)
    if (!project) return
    const visible = this.sessionsInDirectory(project.id, directory)
    const all = [...(this.sessionsByProject.get(project.id)?.values() ?? [])].filter(
      (s) => s.directory === directory,
    )
    const mem = this.memorySlice()[directory]

    let next: ScopeTabMemory
    if (!mem || mem.projectId !== project.id) {
      if (immediate) {
        this.clearCrossScopeActivation(directory)
        return
      }
      // 快照未落地（从未成功）且会话为空：无法与真实空目录区分，不写零 Tab
      // 哨兵（§3.3 空记忆 = 用户已收敛到零 Tab 的承诺，误写会让该作用域永不
      // 全量打开）——下次切入重试，幂等
      if (visible.length === 0 && !this.snapshottedDirs.has(directory)) return
      next = buildFirstOpenMemory(project.id, visible)
      const byId = new Map(visible.map((s) => [s.id, s]))
      for (const id of next.tabs) {
        const s = byId.get(id)
        if (s) this.openChatTabSilent(s)
      }
    } else {
      // 防御闸门（§6）：记忆非空但本地该目录会话全空 = 快照未落地，不动作。
      // 例外：snapshottedDirs 含该目录 = 空态来自成功快照（整目录被他端清空时
      // applySessionsSnapshot 会清除本地会话，空可信）——照常收缩收敛
      if (isSnapshotMissing(mem, visible, all) && !this.snapshottedDirs.has(directory)) {
        this.clearCrossScopeActivation(directory)
        return
      }
      next = reconcileMemoryTabs(mem, visible)
      const byId = new Map(visible.map((s) => [s.id, s]))
      for (const id of next.tabs) {
        const s = byId.get(id)
        if (s) this.openChatTabSilent(s)
      }
    }

    // 死会话 Tab 收敛（§6 完整恢复段）：会话已不可见（他端归档/删除/subagent 化，
    // 未订阅目录收不到事件）的 live chat Tab 关闭。可见会话的 Tab 一律保留——
    // 记忆外的已被上方补开吸收进记忆；immediate 段数据滞后不做；
    // snapshottedDirs 闸门保证只凭可信快照关闭（失败轮保守保留旧数据，不会误关）
    if (!immediate && this.snapshottedDirs.has(directory)) {
      const visibleIds = new Set(visible.map((s) => s.id))
      for (const tab of [...this.tabs]) {
        if (tab.kind === "chat" && tab.directory === directory && !visibleIds.has(tab.key.slice(5))) {
          this.closeTab(tab.key)
        }
      }
    }

    if (applyActivation) {
      // 激活必须属于当前作用域：当前激活（任意 kind）属于本作用域 → 保持
      // （两阶段恢复异步窗口内用户已在新作用域开的 file/diff/点的 chat 不被顶替）；
      // 否则按记忆解析（§7）——切作用域后旧作用域 Tab（含 file）不得占据激活。
      // 保持分支的 chat 激活仍回写 next.active：上方死会话收敛的 closeTab 可能已
      // 经同步钩子派生了新 active，setMemory(next) 不得用陈旧解析结果覆写它
      const active = this.activeTab
      if (active != null && active.directory === directory) {
        if (active.kind === "chat") {
          const sid = active.key.slice(5)
          if (next.tabs.includes(sid)) next = { ...next, active: sid }
        }
      } else {
        // 规则 1.5（design-tab-state-memory §2.1）：运行期恢复最后选中态（任意
        // kind，含 file/diff 与引导页 null 哨兵）；记录失效（Tab 已关/死会话收敛）
        // 落规则 2；冷启动无记录（内存态）同落规则 2。命中不回写 mem.active——
        // 记忆 chat-only 语义仅约束冷启动恢复
        const last = this.scopeActiveKeyFor(directory)
        if (last === null) {
          this.activeTabKey = null
        } else if (last != null && this.tabs.some((t) => t.key === last && t.directory === directory)) {
          this.activeTabKey = last
        } else {
          const resolved = resolveRestoreActive(next)
          this.activeTabKey = resolved != null ? `chat:${resolved}` : null
          next = { ...next, active: resolved }
        }
      }
    }
    this.setMemory(directory, next)
    this.emit()
  }

  /** 激活不得指向其他作用域的 Tab（任意 kind）——Tab 条按作用域过滤不显示它，
   *  中栏却会渲染其内容（全 kind 作用域化，2026-08-25，design-tab-memory §18） */
  private clearCrossScopeActivation(directory: string) {
    const active = this.activeTab
    if (active && active.directory !== directory) {
      this.activeTabKey = null
      this.emit()
    }
  }

  /** 卸载单个会话的运行时状态（关 Tab/删会话/切项目时调用，防无界增长）。
   *  注意：sessionStatus 不在此卸载——状态生命周期是 project-scoped（左栏指示器仍
   *  消费它），只在关项目/删工作区/会话删除/拆连接时清理；idle 条目本身不落 map。 */
  private cleanupSessionState(sessionID: string) {
    this.messagesBySession.delete(sessionID)
    this.syntheticDroppedBySession.delete(sessionID)
    this.pendingPartsMap.delete(sessionID)
    this.optimisticBySession.delete(sessionID)
    this.materializedInbox.delete(sessionID)
    this.sessionPages.delete(sessionID)
    // 后台任务通知随会话运行时卸载（design-subagent-background D3：重开不补启动提示；
    // 完成提示经 REST synthetic 重建）。注意：不在此清 childIndex——关 Tab=归档不删会话
    this.noticesBySession.delete(sessionID)
    // 后台 shell 任务缓存同随会话卸载（design-shell-background：重开经
    // loadSessionMessages → reconcileShellTasks 重建；deletedShellIds 是全局
    // 资源记忆，不随单会话清）
    this.runningShellTasks.delete(sessionID)
    this.revertDrafts.delete(sessionID)
    this.revertDraftConsumed.delete(sessionID)
    this.manualDraftSeeds.delete(sessionID)
    // 命令回显标记同随会话卸载（重开 Tab 经快照重建，text 展开型回显不可再判——
    // 接受：回滚到它仅误回填展开文本，与跨端发送同暴露面）
    this.commandEchoMessages.delete(sessionID)
    // 草稿随会话运行时卸载（关 Tab/删会话/关项目/删工作区都经此，防无界增长）
    this.chatDrafts.delete(sessionID)
    this.scheduleDraftPersist()
    // 引用同随会话卸载（design-file-reference §2 清理挂点）
    this.fileRefs.delete(sessionID)
    this.attachments.delete(sessionID)
    // 消息流滚动位置同随会话卸载（design-tab-state-memory §3）；
    // 专注态标记同卸载（design-focus-mode §3.2b——关 Tab 即退出，重开不复活）
    this.chatScrollTops.delete(sessionID)
    this.focusModes.delete(sessionID)
  }

  private resetFileTree() {
    this.fileTreeNodes.clear()
    this.fileContents.clear()
    // 挂起的树刷新随树重置作废：否则定时器在切换后落地会打进新作用域
    // （loadFileNodes 的闸门只挡在途期间切走，不挡落地前切走，design-file-watcher §3.2）
    for (const timer of this.treeRefreshTimers.values()) clearTimeout(timer)
    this.treeRefreshTimers.clear()
    // 手动整树刷新的在途轮随作用域切换作废：收转圈 + 前进代次（旧轮落地不得
    // 收新作用域已开启的新轮标记，见 refreshFileTree 代次守卫）
    this.refreshingFileTree = false
    this.fileTreeRefreshSeq++
    this.repullExpandedDirs()
  }

  /**
   * 重拉当前作用域已展开目录的子节点（design-file-tree-expand-memory）：展开集
   * 跨作用域记忆不清，但节点缓存已随树重置/teardown 清空——不重拉则恢复的展开
   * 目录呈「箭头展开但空壳」且不自愈（watcher 重列要求目录已在 fileTreeNodes）。
   * 断连/无作用域时投影为空集，天然跳过。调用点：resetFileTree（切换路径）与
   * doConnect 恢复段（重连不走 resetFileTree——作用域恢复不经 setCurrentWorkspace）。
   */
  private repullExpandedDirs() {
    for (const path of this.fileTreeExpanded) void this.loadFileNodes(path)
  }

  /**
   * 拉取项目会话快照：项目根 + 各 worktree 目录**逐目录**拉取（实测
   * /session?directory=X 精确匹配，项目根快照不含 worktree 会话，切进工作区/
   * 左栏指示器都依赖 worktree 目录有自己的快照）；合并按 directory 分域。
   * 状态快照端点已随 v2 退役（M3a：状态事件驱动 + finish 推断兜底；
   * 重连对账由 Reconciler 负责）。
   * 成功落地的目录记入 snapshottedDirs（applySessionsSnapshot 统一维护，含对账
   * 路径）——restoreScopeTabs 以此区分"真实空目录"（可写空记忆哨兵）与
   * "快照未落地"（不得写零 Tab 哨兵，design-tab-memory §6）。失败的目录不合并
   * 空快照（session-merge 保守保留旧数据）；关项目/删工作区时随目录卸载标记。
   */
  private snapshottedDirs = new Set<string>()

  async refreshSessionsForProject(project: Project) {
    const client = this.client
    if (!client) return
    // 目录吞并防御（design-project-identity §3.3）：排除其他项目的 canonical
    // （本项目 sandbox 内嵌独立 .git 自成项目行）——A 的作用域不吞并 B 的会话；
    // 普通 worktree 目录无独立 ProjectTable 行，不受此排除
    const foreignCanonicals = new Set(
      this.uniqueProjects.filter((u) => u.id !== project.id).map((u) => u.worktree),
    )
    const dirs = [...new Set([project.worktree, ...(project.sandboxes ?? [])])].filter(
      (d) => d === project.worktree || !foreignCanonicals.has(d),
    )
    await runLimited(dirs, 3, async (dir) => {
      // v2：flat directory query + {data, cursor} envelope；limit 200 覆盖 v0.x 规模
      // （>200 目录的分页是 M2 决策点）。**不过滤归档**：v1 快照同构含归档会话，
      // Tab 收敛（死会话关闭）与 archivedSessions 展示段依赖其存在；展示层
      // 过滤在 scopeSessions（!time.archived）——D1 双源过滤（metadata.archivedAt）
      // 是 M2 归档写入落地时一并接线
      const page = await client
        .listSessions({ directory: dir, limit: 200 })
        .catch(() => null)
      if (page === null) return
      const sessions = page.data.map(toInternalSession)
      this.applySessionsSnapshot(project.id, dir, sessions)
      // v2 状态对账（V2D-3 修复）：/session/status 无对应端点（M3a 裁定仍成立），
      // 但 `GET /api/session/active`（drain 集合，活体 2026-09-29 发现）在
      // reconciler 的 onActiveSnapshot 提供双向 diff——断线窗口丢失的
      // session.status/idle 事件经重连对账收敛，stale busy 不再依赖交互触发
    })
  }

  /** name 省略：由 server 生成随机 slug（两端一致的默认行为）。
   *  projectId 省略 = 当前项目。指定非当前项目时在其下创建 worktree，但不切换
   *  当前项目作用域（setCurrentWorkspace 是当前项目作用域操作；非当前项目仅刷新展示，
   *  新 worktree 随 SSE 事件到达，用户切过去时即见）。 */
  async createWorkspace(projectId: string = this.currentProject?.id ?? ""): Promise<{ ok: boolean; error?: string }> {
    const project = this.projects.find((p) => p.id === projectId)
    const client = this.client
    if (!client || !project) return { ok: false, error: "no project" }
    // 非 git 项目（v2 伪项目行）：无 worktree 概念（左栏也不渲染该入口，此处兜底）
    if (!project.vcs) {
      return { ok: false, error: "non-git project has no worktree" }
    }
    const isCurrent = project.id === this.currentProject?.id
    try {
      // v2：name 省略 = server 随机 slug；父目录省略 = 项目配置/默认数据目录
      // （worktree/<projectID 前 6 字符>）。响应是裸 {directory}（无 envelope，
      // rest-client 已收敛）。创建只写 WorktreeTable 库存 + 发 worktree.updated
      const result = await client.createWorktree(project.id)
      // 重拉 projects + 该项目库存（v2 权威源）；库存目录随即 union 进内部
      // sandboxes——下方 includes 校验由此通过（幻影 currentWorkspaceId 防御）
      await this.refreshWorkspacesForProject(project)
      if (isCurrent && this.currentProject?.sandboxes?.includes(result.directory)) {
        // 默认切换到新 worktree；setCurrentWorkspace 内含会话快照/文件树重置/开作用域 Tab。
        // 须校验重拉后 sandboxes 已含新目录（重拉失败/列表滞后时 currentWorkspace getter 会拒认，
        // 先行切换会把幻影 currentWorkspaceId 持久化、下次启动才延迟生效）
        await this.setCurrentWorkspace(result.directory)
      } else {
        // 非当前项目：不切当前作用域，仅刷新展示（SSE 单全局流常驻，新 worktree 事件天然到达）
        this.emit()
      }
      // 分支挂载（design-worktree-branch-sync §2.2 + fork 基准增补
      // design-worktree-branch-fork-base §3.1）：v2 create 一律 detached，
      // 提交不可见且删除即失——挂 opencode/<name> 兜底，起点取 canonical
      // 当前分支（reflog 记 fork 来源）。置于刷新/切换之后：挂载延迟不阻塞
      // 左栏出现与作用域切换（review Finding 3）；失败降级 detached
      // （server 默认态），不阻塞创建流程
      await this.mountWorktreeBranch(client, result.directory, project.worktree)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  /** projectId 省略 = 当前项目。指定非当前项目时删除其下 worktree 并清理该项目的
   *  会话/Tab/记忆/状态，但不扰动当前作用域（文件树/作用域 Tab 恢复仅对当前项目生效）。
   *  非阻塞（design-layout §工作区行）：调用即返回删除态（deletingWorkspaces），左栏行
   *  禁用/loading，清理完成后行随 sandboxes 移除消失；失败 finally 复位可重试。 */
  async removeWorkspace(
    directory: string,
    projectId: string = this.currentProject?.id ?? "",
  ): Promise<{ ok: boolean; error?: string; keptBranch?: string }> {
    const project = this.projects.find((p) => p.id === projectId)
    const client = this.client
    if (!client || !project) return { ok: false, error: "no project" }
    const deleteKey = `${project.id}\u0000${directory}`
    // 重入防御：同行删除在途时再触发（UI 已禁用，兜底）
    if (this.deletingWorkspaces.has(deleteKey)) return { ok: false, error: "deleting" }
    const isCurrent = project.id === this.currentProject?.id
    this.deletingWorkspaces.add(deleteKey)
    try {
      // location 请求屏障（design-worktree-sync §3.5，ref §3.4 三订）：带
      // location[directory] 的请求打到死目录 = server 侧 boot location → resolve →
      // 兜底建档伪行（一发一行）。整个删除窗口挂起该目录的新 location 请求
      // （gate——作用域已切走，此时还来的只能是迟到 timer/竞态漏网），DELETE 前
      // 等在途清零（barrier）。finally 解除（失败路径同样解除）
      client.suspendLocationRequests(directory)
      // 删的是当前作用域：同步段立即跳回项目根（先切换后加载，同 setCurrentWorkspace(null)
      // 同步段）——左栏高亮/中栏标题/文件树/根 Tab 即时跟手，服务端清理在后台继续；
      // 持久化后台执行（清理失败作用域仍停在根，与现状一致：worktree 已不可信）。
      // 复位后 unloadWorktreeDirectory 的 restored 必为 false，不会二次恢复根 Tab
      const ps = this.projectStateFor()
      if (isCurrent && ps.currentWorkspaceId === directory) {
        ps.currentWorkspaceId = null
        this.projectStates[this.profileKey()] = ps
        void this.persistProjectState()
        this.resetFileTree()
        this.restoreScopeTabs(project.worktree, true, true)
        void this.backfillPending()
      }
      this.emit()
      // §3.5：先杀该目录运行中 pty（deletePty 带 location，目录存活期发无害；
      // 若留到 DELETE 后的 unload 再杀，恰好落在死目录上 = 确定性建一行——
      // killPtyInDirectory 幂等，unload 处的二次调用不会再发）
      this.killPtyInDirectory(directory)
      // 删除 worktree 前，先级联删除该目录全部会话（D2 语义，照搬 v1：服务器删
      // worktree 不级联会话，同名重建后会继承旧会话——服务器以 directory 路径
      // 关联，无 worktree 代次标识）。best-effort：单个删除失败不阻断 worktree 删除。
      // 链路必须整体 v2（评审 2026-09-28：v1 removeWorktree 在 v2 server 必失败，
      // 会话已删而 worktree 残留 = 部分执行的破坏性操作）
      const sessionMap = this.sessionsByProject.get(project.id)
      const sessionIds: string[] = []
      if (sessionMap) {
        for (const [id, s] of sessionMap) {
          if (s.directory === directory) sessionIds.push(id)
        }
      }
      await Promise.all(
        sessionIds.map((id) => client.deleteSession(id).catch(() => {})),
      )
      // force 恒 true（2026-10-12 修订，design-keyboard-shortcuts §4.1）：脏态
      // 提示由确认弹窗的 vcsStatus 预检承担（官方 GUI 模式），不再依赖 server 的
      // forceRequired 错误分支——其判别被中文 git locale 击穿（活体 2026-10-12），
      // 400 分支在这类环境永不触发
      // barrier：在途 location 请求（文件树/vcs/diff 等）落地后再删——迟到
      // 的一发即一行伪行；超时放行（best-effort，慢请求不阻塞删除）
      await client.awaitLocationIdle(directory)
      try {
        await client.deleteWorktree(project.id, directory, { force: true })
      } catch (e) {
        // 空壳/目录消失兜底（design-worktree-shell-rescue §3）：两种残留 DELETE
        // 同型 400 拒绝，用户已确认删除（免二次确认，§3.3）——双判别（错误 tag +
        // 磁盘确证/无破坏性收敛）通过则代行 rm + refresh 清理；否则原样抛出
        const rescued = await this.rescueBrokenWorktree(client, project, directory, e)
        if (!rescued) throw e
      }
      // 最近删除集登记（todo-error-body-tag #2）：目录已死确证——此后落向该目录的
      // 迟到请求失败按预期吸收（窗口 gate 已挡新请求，这里兜住 resume 后的漏网）
      this.noteLocationDeleted(directory)
      // warm location evict（design-worktree-sync §3.4，2026-10-12）：server 内存
      // 保留已打开目录的 location（idleTimeToLive=∞），每 5 分钟刷新重解析——目录
      // 已删即兜底 upsert 伪项目行（燃料 6），删行/归档会话/断客户端都断不了。
      // DELETE 成功后顺手 evict 从源头断再生；删除失败路径不调（location 保留是
      // 正确行为）。best-effort（同 mountWorktreeBranch 降级风格：warn 留痕不
      // 阻塞——端点被升级移除/改名时不静默失效）；会话已在上方级联删（D2），
      // evict 不打断活会话
      try {
        await client.evictLocation(directory)
      } catch (e) {
        // 伪行仍可 SQL/server 重启处置（ref §5.2），删除流程照常
        console.warn(`[worktree] location evict 失败（伪项目行可能再生）: ${directory}`, e)
      }
      // worktree 库存是 v2 权威源：DELETE 移除库存行，重拉库存即从左栏消失
      // （refreshWorkspacesForProject 内含 projects + 库存定向刷新）
      await this.refreshWorkspacesForProject(project)
      const restored = await this.unloadWorktreeDirectory(directory, project.id, isCurrent)
      if (restored) this.restoreScopeTabs(project.worktree, true)
      // 分支清理（design-worktree-branch-sync §2.3）：v2 DELETE 不清分支。
      // 已并入其他 ref → -D；未并入 → 保留 + branchNotice 提示（零静默丢失）
      const kept = await this.cleanupWorktreeBranch(client, project, directory)
      if (kept) this.showBranchNotice(kept)
      return { ok: true, ...(kept ? { keptBranch: kept } : {}) }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    } finally {
      this.deletingWorkspaces.delete(deleteKey)
      // 屏障解除（§3.5）：失败路径同样解除——目录未删成时恢复其 location 请求
      client.resumeLocationRequests(directory)
      // 预检态随删除流程终结清位（弹窗此时已关，防同 key 重开残留旧结果）
      this.worktreeDirtyChecks.delete(deleteKey)
      this.emit()
    }
  }

  /**
   * 空壳/目录消失兜底清理（design-worktree-shell-rescue §3.2）：DELETE 对两种
   * 残留同型拒绝（`isWorktreeUnavailableError`）。**免二次确认的安全前提 =
   * 判别收敛**，三条路径：
   * - probe `"ok"`（.git 在）→ 活 worktree，server 拒删另有原因——不清理（false，
   *   调用方原样抛出）；
   * - probe `"broken"`（shell 在目录内起且 test 失败 = 目录确证存在、.git 丢失）
   *   → runShell `rm -rf "$PWD"`（cwd 落点，路径零拼接——$PWD 由 shell 自行
   *   展开）→ refresh；rm 失败即放弃（残留目录更残缺但不误删，可重试）；
   * - probe `"unknown"`（shell 起不来：目录消失与端点故障同状，活体 500）→
   *   **不 rm**，仅 refresh（只清「目录已消失」行，无破坏性）→ 重拉库存收敛
   *   判据：行已消 = 目录消失型清理成功；行仍在 = 端点故障/真异常 → 不清理。
   * 会话已在调用方级联删（D2），处置顺序无新中间态；成功后调用方继续既有
   * 成功路径（evict/unload/分支清理）。
   */
  private async rescueBrokenWorktree(
    client: RestClient,
    project: Project,
    directory: string,
    cause: unknown,
  ): Promise<boolean> {
    // 判别前置（§3.1 第一保险）：非 WorktreeError{unavailable}（网络错/其他 400）
    // 不进入清理——探测也不发（旧 server/异常形态不浪费一次 shell）
    if (!isWorktreeUnavailableError(cause)) return false
    try {
      const health = await client.probeWorktreeHealth(directory)
      if (health === "ok") return false
      if (health === "broken") {
        // 大目录 rm 可慢，对齐 deleteWorktree 60s 量级
        const rm = await client.runShell('rm -rf "$PWD"', { cwd: directory, timeoutMs: 60000 })
        if (rm.exit !== 0) return false
      }
      await client.refreshWorktrees(project.id)
      // 收敛判据：重拉库存确认行已消。行仍在 = 目录健在（unknown + 端点故障
      // 误报）→ 放弃；**重拉失败同样放弃**（review 2026-11-03 #2——unknown 路径
      // 无 rm 无「目录死」确证，null 不得放行为成功；broken 路径 rm 虽成，假失败
      // 的代价只是可重试收敛——重试走 unknown → refresh → 行已消即成功）
      const dirs = await client.listWorktrees(project.id).catch(() => null)
      if (!dirs || dirs.some((w) => w.directory === directory)) return false
      return true
    } catch {
      return false
    }
  }

  /**
   * 作用域切换后的空壳探测（design-worktree-shell-rescue §2.1）：fire-and-forget
   * （一次 runShell ~百 ms 级，不阻塞切换）；回调经 switchEpoch + 项目/作用域
   * 双校验丢弃过期结果。broken → 登记（会话创建闸门 + UI 提示数据源）；ok /
   * unknown → 清除（fail-open：shell 端点故障不拦会话，目录消失型另有 refresh
   * diff 与被动确证通道）。探测范围限定工作区行目录（canonical 由调用方排除，
   * §1.4）；非 git 目录不在 worktree 库存，天然不探测。
   */
  private async probeWorkspaceAfterSwitch(project: Project, directory: string, epoch: number) {
    // canonical 排除（§1.4）：canonical 死亡不是 worktree 删除语义，不探测不登记
    if (directory === project.worktree) return
    const client = this.client
    if (!client) return
    try {
      const health = await client.probeWorktreeHealth(directory)
      if (epoch !== this.switchEpoch) return
      if (this.currentProject?.id !== project.id || this.scopeDirectory() !== directory) return
      if (health === "broken") this.brokenWorkspaces.add(directory)
      else this.brokenWorkspaces.delete(directory)
      this.emit()
    } catch {
      // 探测通道异常（shell 端点缺失等）——fail-open，不拦会话
    }
  }

  /**
   * 启动/重连恢复作用域的空壳探测（design-worktree-shell-rescue §2.1，
   * 2026-11-03 复测补丁）：持久化恢复不走 setCurrentWorkspace——不补此挂点
   * 则 brokenWorkspaces 空集，闸门对「刷新页面（Ctrl+R）后停在空壳作用域」
   * 失效（实测 sunny-sailor）。connect 在 refreshAllOpenedProjects（库存
   * union）之后调用——currentWorkspace getter 可解析；canonical 排除在
   * probeWorkspaceAfterSwitch 内；epoch 取当前值（随后任何切换递增即过期）。
   */
  private probeRestoredWorkspaceScope() {
    const ws = this.currentWorkspace
    const project = this.currentProject
    if (!ws || !project) return
    void this.probeWorkspaceAfterSwitch(project, ws.directory, this.switchEpoch)
  }

  /** 目录末段 = worktree 名。仅接受 server slug 字符集（[a-z0-9-]）：外部
   *  git worktree add 的目录名可含空格/元字符——未加引号拼进 shell 命令有
   *  多 token 误删（branch -D 多参逐个删）与命令替换风险，且非本端创建的
   *  worktree 不属分支管理范围——不匹配返回 null，挂载/清理均跳过（review
   *  Finding 1，2026-09-29） */
  private worktreeBranchBase(directory: string): string | null {
    const base = directory.split("/").filter(Boolean).pop() ?? ""
    return /^[a-z0-9][a-z0-9-]*$/.test(base) ? base : null
  }

  /**
   * 挂载 opencode/{worktree-name} 分支（design-worktree-branch-sync §2.2；
   * fork 基准增补 design-worktree-branch-fork-base §3.1）：`git switch -c`
   * 单命令（跨 shell 可移植），exit 0 即成。挂载起点优先 canonical 当前
   * 分支——reflog 记 `Created from <fork>`，`/api/vcs/base` 的 reflog 推断
   * （分支 diff 的 review base）由此可用；探测任一步失败 → 现状无起点命令
   * （reflog 只记 `Created from HEAD`）。失败先以 show-ref 判撞名（历史残留
   * 同名分支）→ 换 `<name>-<rand>` 后缀重试 ≤2（重试沿用同一 fork）；非撞名
   * 或 shell 通道异常（旧 v2 无 /api/shell/网络）→ 放弃，保持 detached
   * （server 默认态，console.warn 留痕）——创建本身已成功，不回滚不报错。
   */
  private async mountWorktreeBranch(
    client: RestClient,
    directory: string,
    canonical: string,
  ): Promise<void> {
    const base = this.worktreeBranchBase(directory)
    if (!base) return // 非 slug 目录（外部 worktree）：不管理
    // fork 基准（§3.1 步骤 2-4）：canonical 当前分支名（symbolic-ref 只返回
    // 本地分支名）→ 名守卫（git 输出不受信，字符集外即放弃，注入面归零——
    // 同 slug 守卫防线）→ 起点一致性校验（worktree 快照 == fork 当前 tip，
    // 防 canonical 在创建与挂载间前移/切分支时 `switch -c <new> <start>`
    // 检出 start 内容、背离服务端创建快照）。任一步不过/异常 → fork = null
    // 走现状命令——fork 探测失败只降级记录，不放弃挂载
    let fork: string | null = null
    if (canonical) {
      try {
        const head = await client.runShell("git symbolic-ref --short HEAD", {
          cwd: canonical,
          timeoutMs: 5000,
        })
        const name = head.exit === 0 ? head.output.trim() : ""
        if (/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name)) {
          const tips = await client.runShell(`git rev-parse HEAD ${name}`, {
            cwd: directory,
            timeoutMs: 5000,
          })
          // hex 行（SHA-1 40 位 / sha256 仓库 64 位）恰两行且严格相等
          // （按 hex 行过滤——rev-parse 输出混入 stderr 噪声行不受扰）；
          // exit ≠ 0（分支已删）或两行不等 → 起点过期
          const shas =
            tips.exit === 0
              ? tips.output.split("\n").filter((l) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(l.trim()))
              : []
          if (shas.length === 2 && shas[0] === shas[1]) fork = name
        }
      } catch {
        // shell 通道异常：fork 探测放弃（挂载本身仍按现状尝试）
      }
    }
    const candidates = [`opencode/${base}`]
    for (let i = 0; i < 2; i++) candidates.push(`opencode/${base}-${Math.random().toString(36).slice(2, 6)}`)
    for (const branch of candidates) {
      try {
        // 本地 server 的 git switch 是毫秒级——5s 超时已远超正常耗时。
        // fork 非空时从 canonical 当前分支拉出（reflog 记 fork 来源）
        const created = await client.runShell(`git switch -c ${branch}${fork ? ` ${fork}` : ""}`, {
          cwd: directory,
          timeoutMs: 5000,
        })
        if (created.exit === 0) return
        // 撞名才重试：分支已存在（exit 0）；其他 git 失败重试无意义
        const probe = await client.runShell(`git show-ref --verify --quiet refs/heads/${branch}`, {
          cwd: directory,
          timeoutMs: 5000,
        })
        if (probe.exit !== 0) break
      } catch {
        break // shell 通道异常：降级 detached，不重试
      }
    }
    console.warn(`[worktree] 分支挂载失败，保持 detached: ${directory}`)
  }

  /**
   * 删除后分支清理（design-worktree-branch-sync §2.3）：v2 DELETE 不清分支
   * （活体实测 E）。在项目 canonical 下操作（worktree 目录已消失，不能 -C 进去）。
   * show-ref 探存在 → `branch -D` 强制删除（无论是否已并入，-D 均可删未合并分支）。
   * -D 失败（如分支被另一 worktree 检出）→ 返回分支名（调用方提示保留）。
   * shell 通道异常 → 返回 null（宁残留不误删，也不误报「已保留」）。
   */
  private async cleanupWorktreeBranch(
    client: RestClient,
    project: { worktree: string },
    directory: string,
  ): Promise<string | null> {
    const base = this.worktreeBranchBase(directory)
    if (!base || !project.worktree) return null // 非 slug 目录（外部 worktree）：不管理
    const branch = `opencode/${base}`
    try {
      // prunable 元数据前置清理（design-worktree-shell-rescue §3.2 增补，
      // 2026-11-03 实测 eager-moon）：空壳/外部 rm 场景 canonical 侧 worktree
      // 元数据残留（gitdir 指向已删位置，worktree list 呈 prunable），分支仍
      // 被死元数据标记检出 → branch -D 必被 git 拒（误报 branchNotice）。
      // prune 只清 gitdir 失效的死条目：正常删除路径 server 已清元数据（no-op）、
      // 活 worktree 元数据不受影响——幂等无害。best-effort：失败不阻断后续
      // show-ref/branch -D 尝试（真被活 worktree 检出时 branchNotice 照旧兜底）
      try {
        await client.runShell("git worktree prune", { cwd: project.worktree, timeoutMs: 15000 })
      } catch {
        // shell 通道不可用（旧 server/网络）——维持既有降级链
      }
      const exists = await client.runShell(`git show-ref --verify --quiet refs/heads/${branch}`, {
        cwd: project.worktree,
      })
      if (exists.exit !== 0) return null // 无同名分支（外部 worktree/降级挂载）——无事可做
      const del = await client.runShell(`git branch -D ${branch}`, { cwd: project.worktree })
      // -D 失败（如同名分支恰被另一 worktree 检出，git 拒删）→ 改走保留
      // 路径，branchNotice 兜底——不静默残留（review Finding 2）
      return del.exit === 0 ? null : branch
    } catch {
      return null
    }
  }

  /** 置分支删除失败提示（10s 自动清空，新提示覆盖旧计时） */
  private showBranchNotice(branch: string) {
    if (this.branchNoticeTimer != null) clearTimeout(this.branchNoticeTimer)
    this.branchNotice = branch
    this.emit()
    this.branchNoticeTimer = setTimeout(() => {
      this.branchNotice = null
      this.branchNoticeTimer = null
      this.emit()
    }, 10000)
  }

  /** 该 worktree 是否删除中（左栏行禁用态数据源，design-layout §工作区行） */
  isWorkspaceDeleting(projectId: string, directory: string): boolean {
    return this.deletingWorkspaces.has(`${projectId}\u0000${directory}`)
  }

  /**
   * 请求删除 worktree（二次确认入口，design-keyboard-shortcuts §1.2/§4.1）：
   * 左栏删除钮与 Alt+⌫ 共用——置位 pendingWorktreeDelete 挂 ConfirmDialog，
   * 确认走 removeWorkspace、取消走 cancelWorktreeDelete。global 项目（无
   * worktree 概念）与删除中（重入）不动作——Alt+⌫ 对 global 作用域触达此处
   * 亦被兜底拒绝。挂载同时发 vcsStatus 预检（非阻塞，对齐官方 GUI）：预检
   * 结果只驱动弹窗状态行（checking→clean/dirty/error，dirty 危险色），
   * 不阻塞确认——确认恒 force=true。
   */
  requestWorktreeDelete(directory: string, projectId: string = this.currentProject?.id ?? "") {
    const project = this.projects.find((p) => p.id === projectId)
    // 非 git 项目（v2 伪项目行）无 worktree 概念（左栏不渲染子行，此处兜底）
    if (!project || !project.vcs) return
    if (this.isWorkspaceDeleting(projectId, directory)) return
    const key = `${projectId}\0${directory}`
    // 新请求重置预检（上轮结果不跨请求残留）
    this.worktreeDirtyChecks.set(key, { state: "checking" })
    this.pendingWorktreeDelete = { directory, projectId }
    this.emit()
    const client = this.client
    if (!client) {
      this.worktreeDirtyChecks.set(key, { state: "error" })
      this.emit()
      return
    }
    // 过期丢弃：预检返回时弹窗已换目标/关闭 → 不落地（防旧结果覆盖新请求态）
    void client.vcsStatus(directory).then(
      (files) => {
        if (this.pendingWorktreeDelete?.directory !== directory) return
        this.worktreeDirtyChecks.set(key, files.length ? { state: "dirty", count: files.length } : { state: "clean" })
        this.emit()
      },
      () => {
        if (this.pendingWorktreeDelete?.directory !== directory) return
        this.worktreeDirtyChecks.set(key, { state: "error" })
        this.emit()
      },
    )
  }

  /** 删除确认预检态读取（弹窗状态行数据源；undefined = 无请求，渲染层按 checking 容忍） */
  dirtyCheckFor(projectId: string, directory: string): WorktreeDirtyCheck | undefined {
    return this.worktreeDirtyChecks.get(`${projectId}\0${directory}`)
  }

  /** 取消删除确认（ConfirmDialog onClose / Esc，design-keyboard-shortcuts §4.1） */
  cancelWorktreeDelete() {
    if (!this.pendingWorktreeDelete) return
    const { projectId, directory } = this.pendingWorktreeDelete
    this.worktreeDirtyChecks.delete(`${projectId}\0${directory}`)
    this.pendingWorktreeDelete = null
    this.emit()
  }

  /**
   * Alt+C 关闭当前激活 entry（design-keyboard-shortcuts §1.2）：当前项目 entry
   * （worktree 态亦关整个项目——entry 是关闭的最小单位，与左栏行 X 钮同语义）。
   * 单 entry 不动作——对齐左栏单 entry 隐藏关闭按钮的"最后一个不关"。无二次
   * 确认：纯客户端状态、无 server 副作用，可随时重开。
   */
  closeActiveEntry() {
    const cur = this.currentProject
    if (!cur) return
    if (this.openedEntries.length <= 1) return
    void this.closeEntry(cur.id)
  }

  /**
   * 卸载一个 worktree directory 的全部本地状态（会话/Tab/记忆/状态/pty/浏览器视图）。
   * removeWorkspace 与 syncWorktrees（刷新检测他端删除）共用——后者无 API 调用，
   * 仅对 listProjects diff 出的消失目录执行此清理（design-worktree-sync §2）。
   * 返回是否复位了当前作用域（仅当前项目删当前 worktree 时为 true，调用方据此恢复根 Tab）。
   */
  private async unloadWorktreeDirectory(
    directory: string,
    projectId: string,
    isCurrent: boolean,
  ): Promise<boolean> {
    const project = this.projects.find((p) => p.id === projectId)
    this.provisionalWorktreeDirs.delete(directory)
    // 内部 sandboxes 剥离该目录（v2 库存合并的残留——union 只增不减，残留会让
    // 60s diff 对已卸载目录重复触发；server 冻结 legacy 列的回归无害：diff 基线
    // 双侧同含，不触发卸载，仅闸门放宽）
    if (project?.sandboxes?.includes(directory)) {
      project.sandboxes = project.sandboxes.filter((d) => d !== directory)
    }
    // 空壳登记随目录卸载移除（design-worktree-shell-rescue §2.1 生命周期）：
    // 删除完成/对账 diff/被动确证三条卸载路径共用此处；同名重建的新目录
    // 不命中旧登记（按 directory 字符串，重建后切换探测重新跑）
    this.brokenWorkspaces.delete(directory)
    // 卸载已删目录的会话与状态（目录已出 sandboxes，此后无快照/订阅通道覆盖它）
    const map = this.sessionsByProject.get(projectId)
    if (map) {
      for (const [id, s] of map) {
        if (s.directory === directory) map.delete(id)
      }
      this.sessionRegistryVersion++
    }
    this.purgeStatusForDirectories([directory])
    this.snapshottedDirs.delete(directory)
    // 目录已死，引导页草稿同灭（design-compose-draft §3）；
    // 专注态标记同灭（design-focus-mode §3.2b）
    this.guideDrafts.delete(directory)
    this.scheduleDraftPersist()
    this.fileRefs.delete(directory)
    this.attachments.delete(directory)
    this.focusModes.delete(directory)
    this.killPtyInDirectory(directory)
    this.disposeBrowserViewsInDirectory(directory)
    // 显式关闭该目录全部 live Tab：订阅即将拆除，chat 的 session.deleted 事件
    // 兜底存在窗口期（design-tab-memory §5）；file/diff/board 无事件兜底，随目录
    // 卸载（全 kind 作用域化，2026-08-25 §18；board 为 file 同款普通作用域 Tab，
    // design-board §2.4——漏关会成死目录孤儿 Tab），按 projectId 过滤
    for (const tab of [...this.tabs]) {
      if (
        (tab.kind === "file" || tab.kind === "diff" || tab.kind === "terminal" || tab.kind === "browser" || tab.kind === "board") &&
        tab.directory === directory &&
        tab.projectId === projectId
      ) {
        this.closeTab(tab.key)
        continue
      }
      if (tab.kind === "chat" && tab.directory === directory && tab.projectId === projectId) {
        this.closeTab(tab.key)
        this.cleanupSessionState(tab.key.slice(5))
      }
    }
    // 最后激活记录随目录卸载（须在关 Tab 之后——关激活 Tab 的回退钩子会
    // recordScopeActive 重建条目，先删会被写回，重开误落引导页/错激活）
    this.scopeActiveKeys.delete(directory)
    // 展开状态记忆随目录卸载（design-file-tree-expand-memory）：目录已死，
    // 同名重建视为新作用域从零展开
    this.fileTreeExpandedMemory.delete(directory)
    // 删除该目录记忆（目录已死；须在关 Tab 之后——closeTab 同步会重建条目），
    // 按 projectId 精确匹配
    const key = this.profileKey()
    if (this.tabMemory[key]?.[directory]?.projectId === projectId) {
      delete this.tabMemory[key][directory]
      void window.desktop.storeSet("tabs.memory", this.tabMemory).catch(() => {})
    }
    // 最近访问切片修剪（§1.5 review）：目录已死，已打开 entry 认领则保留
    this.forgetBrowserRecents([directory])
    // 会话层整体派生（design-tab-session-restore §5，同 closeProject：循环/删除之后修剪）
    this.persistTabSession()
    this.dropPendingForDirectories([directory])
    const ps = this.projectStateFor()
    // 仅当前项目删除当前 worktree 时需复位 currentWorkspaceId 并恢复根作用域；
    // 非当前项目的 worktree 不影响当前作用域（currentWorkspaceId 必不等于该目录）
    let restored = false
    if (isCurrent && ps.currentWorkspaceId === directory) {
      ps.currentWorkspaceId = null
      await this.persistProjectState()
      restored = true
    }
    if (project) await this.refreshSessionsForProject(project)
    if (isCurrent) this.resetFileTree()
    return restored
  }

  /**
   * 刷新对账检测他端/外部 worktree 增删（design-worktree-sync §2 修订）：
   * v2 权威源 = worktree 库存（WorktreeTable）。每打开的 git 项目先 refresh
   * （server 端发现外部 git worktree 增删、清理死行——rm -rf 的库存残留只有
   * 此端点能清）再 list；变更时 server 另发 worktree.updated SSE（本方法是其
   * 丢消息/断连窗口的补偿兜底：启动/focus/定时/重连触发）。
   * 删除检测 = 库存 diff（sandboxes 冻结不参与 diff 基线——它的变化只是 server
   * 侧 legacy 列的惰性漂移）；消失目录走 unloadWorktreeDirectory 清理。
   * 幂等：无变化时只重拉（同 refreshWorkspacesForProject，无害 emit）。
   */
  async syncWorktrees(): Promise<void> {
    const client = this.client
    if (!client) return
    const before = this.projects
    // 打开的 git 项目逐个 refresh + list（限流 3 与会话快照内层一致）；
    // loadWorktreeInventory 内含合并 + emit。未打开项目的库存不影响左栏展示，跳过。
    await runLimited(
      this.openedProjects.filter((p) => p.vcs),
      3,
      async (p) => {
        await this.loadWorktreeInventory(p.id, { refresh: true })
      },
    )
    // 在途闸门：diff 期间 client 可能已拆（disconnect/切 profile）
    if (this.client !== client) return
    const fresh = await client
      .listProjects()
      .then((ps) => ps.map(toInternalProject))
      .catch(() => null)
    if (!fresh || this.client !== client) return
    this.projects = fresh
    this.normalizeProjectIdentities()
    this.mergeWorktreeDirsIntoProjects()
    // diff 基线 = worktree ∪ sandboxes（before 的 sandboxes 已含上一轮库存合并），
    // 对照 = fresh sandboxes ∪ 新库存——库存行消失（他端 DELETE / refresh 清理）
    // 即卸载信号
    const toUnload: Array<{ directory: string; projectId: string; isCurrent: boolean }> = []
    for (const old of before) {
      const opened = this.openedProjects.some((p) => p.id === old.id)
      if (!opened) continue
      const next = this.projects.find((p) => p.id === old.id)
      const oldDirs = new Set([...(old.sandboxes ?? []), ...(this.worktreeDirs.get(old.id) ?? [])])
      const nextDirs = new Set([...(next?.sandboxes ?? []), ...(this.worktreeDirs.get(old.id) ?? [])])
      for (const d of oldDirs) {
        if (!nextDirs.has(d)) {
          // session.moved 先发现的新 worktree 可能撞上在途旧库存，或本轮
          // listWorktrees 失败而 listProjects 成功。库存实际确认前，不能把
          // provisional 目录当消失目录卸载；确认后由 loadWorktreeInventory 摘标。
          if (this.provisionalWorktreeDirs.get(d) === old.id) continue
          toUnload.push({
            directory: d,
            projectId: old.id,
            isCurrent: old.id === this.currentProject?.id,
          })
        }
      }
    }
    for (const { directory, projectId, isCurrent } of toUnload) {
      // 库存行消失 = 目录已死（他端 DELETE / refresh 清理）——先登记最近删除集
      // （todo-error-body-tag #3）：unload 内的 pty 清理不发死目录 deletePty（燃料），
      // 迟到请求失败按预期吸收
      this.noteLocationDeleted(directory)
      const restored = await this.unloadWorktreeDirectory(directory, projectId, isCurrent)
      if (restored) {
        const p = this.projects.find((x) => x.id === projectId)
        if (p) this.restoreScopeTabs(p.worktree, true)
      }
    }
    this.emit()
  }

  // ============ 死目录错误语义化（todo-error-body-tag #2/#3，2026-10-25） ============

  /** 最近删除集（目录 → 确证时刻）：本端删除（removeWorkspace）与被动确证
   *  （LocationNotFoundError 回执）双源登记。迟到请求落死目录的失败按预期
   *  吸收（isExpectedLocationMiss），兼作 handleDeadLocation 的幂等判据。
   *  TTL 与 server location 刷新周期（5 分钟）对齐：过期后同名重建目录不受
   *  影响——吸收只作用于错误路径，活目录请求成功不经过它。 */
  private recentlyDeletedLocations = new Map<string, number>()
  private static readonly RECENTLY_DELETED_TTL_MS = 5 * 60_000
  /** handleDeadLocation 在途去重（并发回执只收敛一次） */
  private deadLocationHandling = new Set<string>()

  /** 登记已删除目录（最近删除集；幂等，刷新时刻） */
  private noteLocationDeleted(directory: string) {
    this.pruneRecentlyDeleted()
    this.recentlyDeletedLocations.set(directory, Date.now())
  }

  private pruneRecentlyDeleted() {
    const now = Date.now()
    for (const [d, at] of this.recentlyDeletedLocations) {
      if (now - at > AppStore.RECENTLY_DELETED_TTL_MS) this.recentlyDeletedLocations.delete(d)
    }
  }

  /**
   * 死目录预期失败判别（todo-error-body-tag #2）：location 域请求的消费方错误
   * 路径静默吸收（不上错误态、不重试、不 toast）——目录已删是删除链路的预期
   * 结果而非故障。三源：
   * ① LocationNotFoundError（2.1.3 `_tag` 结构化判别，server 确证**目录**不存在
   *    ——区别于 fs 域 FileNotFound 的文件级 404，此前两类 404 无法区分），
   *    **限定工作区行目录**（deadWorktreeOwner 命中）——canonical/非 worktree
   *    目录死亡不属删除链路语义（无 unload 跟进），静默会让 Tab 永久滞留旧数据
   *    无信号，保留诚实错误态（review 2026-10-25 #1）；
   * ② 删除窗口（deletingWorkspaces 含该目录 = removeWorkspace 在途：§3.5 gate
   *    拒绝与窗口内落地的失败同归预期；窗口内失败不筛错误族——窗口亚秒级，
   *    删除失败重试/下次重拉会再暴露）；
   * ③ 最近删除集（本端删除后/被动确证后的迟到请求；旧 server 无 `_tag` 时的
   *    目录级兜底）。
   */
  private isExpectedLocationMiss(directory: string, e: unknown): boolean {
    if (isLocationNotFoundError(e)) return this.deadWorktreeOwner(directory) !== undefined
    if (this.isDirectoryDeleting(directory)) return true
    return this.isRecentlyDeleted(directory)
  }

  /** 目录是否处于本端删除窗口（removeWorkspace 在途；与 isWorkspaceDeleting 的
   *  区别：无 projectId 上下文，按 deletingWorkspaces 键尾匹配） */
  private isDirectoryDeleting(directory: string): boolean {
    const suffix = `\u0000${directory}`
    for (const key of this.deletingWorkspaces) {
      if (key.endsWith(suffix)) return true
    }
    return false
  }

  /** 最近删除集查询（先按 TTL 修剪——条目滞留不得长于真实死亡窗口，同路径
   *  重建的活目录不被旧判据误伤） */
  private isRecentlyDeleted(directory: string): boolean {
    this.pruneRecentlyDeleted()
    return this.recentlyDeletedLocations.has(directory)
  }

  /** 目录的归属项目 = 打开项目的工作区行（库存 ∪ sandboxes），排除项目
   *  canonical——canonical 死亡不是 worktree 删除语义（对账不覆盖，不越权处置） */
  private deadWorktreeOwner(directory: string): Project | undefined {
    return this.openedProjects.find(
      (p) =>
        p.worktree !== directory &&
        (this.worktreeDirs.get(p.id)?.includes(directory) || (p.sandboxes?.includes(directory) ?? false)),
    )
  }

  /**
   * 死目录被动确证收敛（todo-error-body-tag #3，rest-client onDeadLocation 回调）：
   * LocationNotFoundError（体带 location.directory）= 目录已被删除的确证——
   * 即时 unload（关 Tab/清引用）+ evict（断 warm location 刷新循环），不等
   * 60s 对账；§3.5 兜底注「他端删除接受偶发」的残留由此变成自愈收敛。
   * **红线：识别 ≠ 探测**——只消费已有请求的错误回执，不主动发 location
   * 请求探活（probe 本身即建档燃料，ref-pseudo-project-cleanup §3.4）。
   */
  private async handleDeadLocation(directory: string): Promise<void> {
    const client = this.client
    if (!client || this.deadLocationHandling.has(directory)) return
    // 本端删除窗口：removeWorkspace 拥有生命周期（suspend→…→DELETE→evict→unload
    // 顺序契约，§3.5 接线），勿抢跑；其成功路径自身 noteLocationDeleted + unload
    if (this.isDirectoryDeleting(directory)) return
    const owner = this.deadWorktreeOwner(directory)
    // 非工作区行（canonical/未知目录）：不处置、不登记（吸收判别源 ① 同口径，
    // 错误态保留诚实信号——review 2026-10-25 #1）
    if (!owner) return
    this.noteLocationDeleted(directory)
    this.deadLocationHandling.add(directory)
    try {
      // warm location evict（§3.4 同源 best-effort）：触发回执的请求已在 server
      // 侧 boot 过死目录 location（建档燃料已付），evict 断其 5 分钟刷新循环
      try {
        await client.evictLocation(directory)
      } catch (e) {
        console.warn(`[worktree] 死目录 location evict 失败: ${directory}`, e)
      }
      // 库存本地剥离（渲染源 = 库存优先）：server 行已随删除消失或由 refresh 清理，
      // 不剥离则左栏工作区行残留至下轮 syncWorktrees
      const dirs = this.worktreeDirs.get(owner.id)
      if (dirs) this.worktreeDirs.set(owner.id, dirs.filter((d) => d !== directory))
      const isCurrent = owner.id === this.currentProject?.id
      const restored = await this.unloadWorktreeDirectory(directory, owner.id, isCurrent)
      if (restored) {
        const p = this.projects.find((x) => x.id === owner.id)
        if (p) this.restoreScopeTabs(p.worktree, true)
      }
      this.emit()
    } finally {
      this.deadLocationHandling.delete(directory)
    }
  }

  // ============ worktree 库存（v2 权威源，design-worktree-sync §0 修订） ============

  /**
   * worktree 库存：projectId → GET /api/worktree 目录列表（含主 checkout 行）。
   * v2 GA 起 worktree 增删只写 server 的 WorktreeTable，`Project.sandboxes` 是
   * 冻结 legacy 列（含已删幽灵、缺新建）——库存经 loadWorktreeInventory 载入，
   * 并 union 进内部 sandboxes（事件闸门/作用域/快照/记忆全下游同构受益）。
   */
  private worktreeDirs = new Map<string, string[]>()
  /** session.moved 先于库存发现的目录（directory → projectId）。仅作事件
   *  锚点，不参与消失目录卸载；库存首次实际包含该目录时摘除临时标记。 */
  private provisionalWorktreeDirs = new Map<string, string>()

  /**
   * 项目身份索引（design-project-identity §3.2）：同路径多 projectID（加/删
   * remote 致 server 端身份分裂）的「旧 id → 当前行 id」映射。null = 无分裂
   * （常态）。随 this.projects 写点重建；持久化/运行时的 projectId 键控状态
   * 经 normalizeProjectIdentities() 归一，旧 id 对一切逻辑透明。
   */
  private projectIdentity: ProjectIdentityIndex | null = null

  /**
   * 项目身份归一化（design-project-identity §3.2）：在 this.projects 每个写点
   * 后调用。快路径：无分裂 no-op（零开销）。有分裂时一次完成——运行时态重键
   * （sessionsByProject/worktreeDirs/provisionalWorktreeDirs/sessionLocationVersions/
   * tabs.projectId）+ 持久化态归一（projectStates 全 profile 的 opened/
   * currentProjectId、tabMemory、tabSession 投影的 projectId）+ 落盘 + emit。
   * 幂等：二次运行无变更不落盘不 emit。
   */
  private normalizeProjectIdentities() {
    const index = buildProjectIdentityIndex(this.projects)
    this.projectIdentity = index
    if (!index) return
    let runtimeChanged = false
    // sessionsByProject：键重映射 + 实体 projectID 重写（同 id 实体后者胜——
    // 快照/事件对账会再收敛）
    const sessions = new Map<string, Map<string, Session>>()
    for (const [pid, map] of this.sessionsByProject) {
      const nid = normalizeProjectId(index, pid)
      const target = sessions.get(nid) ?? new Map<string, Session>()
      sessions.set(nid, target)
      for (const s of map.values()) {
        target.set(s.id, s.projectID === nid ? s : { ...s, projectID: nid })
      }
      if (nid !== pid) {
        runtimeChanged = true
        this.sessionRegistryVersion++
      }
    }
    this.sessionsByProject = sessions
    const wd = new Map<string, string[]>()
    for (const [pid, dirs] of this.worktreeDirs) wd.set(normalizeProjectId(index, pid), dirs)
    this.worktreeDirs = wd
    for (const [dir, pid] of [...this.provisionalWorktreeDirs]) {
      const nid = normalizeProjectId(index, pid)
      if (nid !== pid) this.provisionalWorktreeDirs.set(dir, nid)
    }
    for (const [sid, v] of [...this.sessionLocationVersions]) {
      const nid = normalizeProjectId(index, v.projectID)
      if (nid !== v.projectID) this.sessionLocationVersions.set(sid, { ...v, projectID: nid })
    }
    for (const tab of this.tabs) {
      const nid = normalizeProjectId(index, tab.projectId)
      if (nid !== tab.projectId) {
        tab.projectId = nid
        runtimeChanged = true
      }
    }
    // projectStates（全 profile，与 migrateLegacyGlobalState 同范围）：opened
    // 去重保位（normalizeOpenedIds 无变化返回原引用）
    let stateChanged = false
    for (const key of Object.keys(this.projectStates)) {
      const ps = this.projectStates[key]!
      const opened = normalizeOpenedIds(index, ps.opened)
      const current = ps.currentProjectId != null ? normalizeProjectId(index, ps.currentProjectId) : null
      if (opened !== ps.opened || current !== ps.currentProjectId) {
        ps.opened = opened
        ps.currentProjectId = current
        stateChanged = true
      }
    }
    let memoryChanged = false
    for (const slice of Object.values(this.tabMemory)) {
      if (!slice) continue
      for (const mem of Object.values(slice)) {
        if (!mem) continue
        const nid = normalizeProjectId(index, mem.projectId)
        if (nid !== mem.projectId) {
          mem.projectId = nid
          memoryChanged = true
        }
      }
    }
    let sessionChanged = false
    for (const slice of Object.values(this.tabSession)) {
      if (!slice?.tabs) continue
      for (const tab of slice.tabs) {
        const nid = normalizeProjectId(index, tab.projectId)
        if (nid !== tab.projectId) {
          tab.projectId = nid
          sessionChanged = true
        }
      }
    }
    if (stateChanged)
      void window.desktop.storeSet("project.state", this.projectStates).catch(() => {})
    if (memoryChanged)
      void window.desktop.storeSet("tabs.memory", this.tabMemory).catch(() => {})
    if (sessionChanged)
      void window.desktop.storeSet("tabs.session", this.tabSession).catch(() => {})
    if (runtimeChanged || stateChanged || memoryChanged || sessionChanged) this.emit()
  }

  /**
   * 拉取项目 worktree 库存并合并进内部 sandboxes。
   * opts.refresh：先 POST /api/worktree/refresh（server 端对账——发现外部
   * git worktree 增删、清理死行；外部 rm -rf 的库存残留只有此端点能清）。
   * 对账触发点：连接/打开项目/60s 定时/SSE 重连；本端 create/remove 后的
   * 定向刷新不带 refresh（server 状态已随 mutation 更新）。
   * 失败（含旧 server 无端点）返回 null 不落缓存——下游回退 sandboxes 语义。
   */
  private async loadWorktreeInventory(
    projectId: string,
    opts: { refresh?: boolean } = {},
  ): Promise<string[] | null> {
    const client = this.client
    if (!client) return null
    if (opts.refresh) {
      try {
        await client.refreshWorktrees(projectId)
      } catch {
        // best-effort：refresh 失败仍尝试 list（旧 server 无端点/瞬时失败）
      }
    }
    let dirs: string[] | null = null
    try {
      // server 返回创建逆序（新创建的在上，2.0.18 活体实测 2026-09-29，契约无显式
      // 排序保证——WorktreeDirectory 无时间戳字段，数组序是创建序唯一载体），
      // 反转为创建顺序（新建的在最后）
      dirs = (await client.listWorktrees(projectId)).map((w) => w.directory).reverse()
    } catch {
      dirs = null
    }
    // 在途闸门：拉取期间可能已断连/切 profile——不落过期库存
    if (dirs === null || this.client !== client) return null
    this.worktreeDirs.set(projectId, dirs)
    for (const directory of dirs) {
      if (this.provisionalWorktreeDirs.get(directory) === projectId) {
        this.provisionalWorktreeDirs.delete(directory)
      }
    }
    this.mergeWorktreeDirsIntoProjects()
    this.emit()
    return dirs
  }

  /**
   * 库存目录 union 进各内部项目的 sandboxes（只增不减——幽灵目录保留在
   * sandboxes 对闸门无害且不渲染；projects 每次 listProjects 重映射后须重放）。
   * toInternalProject 产新鲜对象，原位改写安全。
   */
  private mergeWorktreeDirsIntoProjects() {
    for (const p of this.projects) {
      const dirs = this.worktreeDirs.get(p.id) ?? []
      const known = new Set(p.sandboxes ?? [])
      let changed = false
      for (const d of dirs) {
        if (!known.has(d)) {
          known.add(d)
          changed = true
        }
      }
      // 项目列表刷新会重建 Project 对象。库存确认前重放事件发现的临时目录，
      // 否则 currentWorkspace 会在 syncWorktrees 的新鲜项目替换后失效并回落根目录。
      for (const [d, projectId] of this.provisionalWorktreeDirs) {
        if (projectId === p.id && !known.has(d)) {
          known.add(d)
          changed = true
        }
      }
      if (changed) p.sandboxes = [...known]
    }
  }

  private async refreshWorkspacesForProject(project: Project) {
    // 项目列表（canonical/name 等字段对账）+ 该项目 worktree 库存定向刷新
    // （v2 权威源：create/remove 后库存已更新，sandboxes 不再随之变化）
    const client = this.client
    if (!client) return
    const fresh = await client
      .listProjects()
      .then((ps) => ps.map(toInternalProject))
      .catch(() => null)
    if (fresh && this.client === client) {
      this.projects = fresh
      this.normalizeProjectIdentities()
      this.mergeWorktreeDirsIntoProjects()
      await this.loadWorktreeInventory(project.id)
    }
    this.emit()
  }

  /** 指定项目的工作区列表（name 取 directory 末段）。v2 权威源 = worktree 库存
   *  （design-worktree-sync §0 修订）：sandboxes 是冻结 legacy 列——已删目录
   *  残留（幽灵行）、新建目录缺失。库存已加载时以它为准；未加载（连接初期
   *  /端点失败）回退 sandboxes。主 checkout 行（项目 canonical）排除，防重复。 */
  workspacesOfProject(projectId: string): Array<{ name: string; directory: string }> {
    const p = this.projects.find((x) => x.id === projectId)
    if (!p) return []
    const dirs = this.worktreeDirs.get(projectId) ?? (p.sandboxes ?? [])
    return dirs
      .filter((dir) => dir !== p.worktree)
      .map((dir) => ({
        name: dir.split("/").pop() ?? dir,
        directory: dir,
      }))
  }

  get workspacesOfCurrentProject(): Array<{ name: string; directory: string }> {
    return this.currentProject ? this.workspacesOfProject(this.currentProject.id) : []
  }

  // ============ 会话 ============

  /** 当前作用域的 directory（客户端 worktree 过滤：directory 精确匹配） */
  private scopeDirectory(): string {
    return this.currentWorkspace?.directory ?? this.currentProject?.worktree ?? ""
  }

  /** 指定目录的未归档 + 非 subagent 会话（updated 降序）——左栏指示器数据源。
   *  归档判定 D1 双源（time.archived 存量 + metadata.archivedAt 私约） */
  sessionsInDirectory(projectId: string, directory: string): Session[] {
    return [...(this.sessionsByProject.get(projectId)?.values() ?? [])]
      .filter((s) => !isArchivedSession(s) && !s.parentID && s.directory === directory)
      .sort((a, b) => b.time.updated - a.time.updated)
  }

  /** 当前作用域的可见会话：未归档 + 非 subagent（parentID 为空） */
  get visibleSessions(): Session[] {
    const project = this.currentProject
    if (!project) return []
    return this.sessionsInDirectory(project.id, this.scopeDirectory())
  }

  /** 当前作用域的已归档 + 非 subagent 会话（存档时间降序——引导页列表排序依据）。
   *  D1 双源：存档时间取 archivedAtOf（time.archived ?? metadata.archivedAt ?? updated） */
  get archivedSessions(): Session[] {
    const project = this.currentProject
    if (!project) return []
    const dir = this.scopeDirectory()
    return [...(this.sessionsByProject.get(project.id)?.values() ?? [])]
      .filter((s) => !s.parentID && isArchivedSession(s) && s.directory === dir)
      .sort((a, b) => (archivedAtOf(b) ?? 0) - (archivedAtOf(a) ?? 0))
  }

  isSessionMoving(sessionID: string): boolean {
    return this.movingSessions.has(sessionID)
  }

  /** chat Tab dragstart 登记拖拽（design-session-tab-drag-move §2.2）；恒重置
   *  移动目标（上次拖拽的异常残留不自泄） */
  beginChatTabDrag(info: { sessionID: string; projectId: string; directory: string }) {
    this.draggingChatTab = info
    this.sessionDropTarget = null
    this.emit()
  }

  /** 悬停合法目标行设置移动目标（行高亮）；同值不 emit（dragover 高频）。
   *  null = 清目标（悬停回 Tab 条/当前目录行的显式"放回"手势） */
  setSessionDropTarget(directory: string | null) {
    if (this.sessionDropTarget === directory) return
    this.sessionDropTarget = directory
    this.emit()
  }

  /** dragend 提交：取走移动目标并清拖拽登记（返回 null = 无移动语义，回退
   *  重排序提交）；异常终了（源节点卸载致 dragend 失派发/组件卸载）同法清空 */
  takeSessionDropTarget(): string | null {
    const target = this.sessionDropTarget
    const had = this.draggingChatTab != null || target != null
    this.draggingChatTab = null
    this.sessionDropTarget = null
    if (had) this.emit()
    return target
  }

  cancelChatTabDrag() {
    this.takeSessionDropTarget()
  }

  /**
   * 请求移动空闲会话到同项目主工作区或现有 worktree。204 只表示 inbox 准入，
   * 不在此乐观改 location；session.moved / 快照经 relocateSession 收敛。
   */
  async moveSession(sessionID: string, directory: string): Promise<boolean> {
    const client = this.client
    const session = this.findSession(sessionID)
    if (!client || !session || this.movingSessions.has(sessionID) || this.isSessionActive(sessionID)) {
      return false
    }
    // 目标集 = 全部已打开项目的 canonical ∪ worktree 库存（2026-12-22 跨项目
    // 放宽，design-session-move-cross-project §3.5：项目行不区分 git/伪项目）；
    // 源项目须已打开（僵尸 Tab 无本地记录早退，既有守卫）
    const sourceOpened = this.openedProjects.some((p) => p.id === session.projectID)
    const validTarget =
      sourceOpened &&
      this.openedProjects.some(
        (p) =>
          p.worktree === directory || this.workspacesOfProject(p.id).some((w) => w.directory === directory),
      )
    if (!validTarget || session.directory === directory) return false
    this.movingSessions.add(sessionID)
    this.emit()
    try {
      // 移动总是跟随（2026-12-22 真机修订，design-session-move-cross-project
      // §3.6，改写原「后台移动不抢激活」）：POST 前激活被移动 Tab——
      // session.moved 到达后 relocateSession 的 followsActive 即切换作用域到
      // 目标工作区（跨项目 = 项目切换），被移动 Tab 保持激活定位。守卫拒绝
      // （上方早退）不激活；POST 失败保留激活（用户刚操作过的 Tab）。
      // 只置 activeTabKey 不走 setActiveTab 的 syncScopeMemory——被移动 Tab
      // 此刻仍在源目录，同步会把它的激活写进源作用域记忆、污染 relocate
      // 回填时的 prevActive；源作用域记忆与 scopeActiveKeys 统一由 relocate
      // 按 moveSourceActive 回填后同步。记录回填锚点后置位
      this.moveSourceActive.set(sessionID, this.activeTabKey)
      this.activeTabKey = `chat:${sessionID}`
      this.emit()
      await client.moveSession(sessionID, directory)
      return true
    } catch (e) {
      if (this.client === client) {
        console.warn("[session-move] POST 失败", sessionID, directory, e)
      }
      this.moveSourceActive.delete(sessionID)
      // POST 失败保留激活（被移动 Tab 仍在源目录）——把激活写回源作用域的
      // scopeActiveKeys 与记忆，避免「屏幕显示的 Tab」与作用域记忆/恢复失配
      // （分支审查 2026-12-22 #2：旧行为失败不改激活无此面）
      this.recordScopeActive(session.directory, `chat:${sessionID}`)
      this.syncScopeMemory(session.directory)
      this.emit()
      return false
    } finally {
      // 旧连接的迟到回执不得清除新连接同一会话的移动在途守卫。
      // teardown 已清空本连接标记；client 已更换时无需再写或 emit。
      if (this.client === client) {
        this.movingSessions.delete(sessionID)
        this.emit()
      }
    }
  }

  /**
   * 拖放移动的确认路径（design-session-tab-drag-move §2.4）：进行中会话先停止
   * 后移动——interrupt 等 run 结算后才响应（v2 awaitSettlement，同
   * revertToMessage 前置）；回执后 SSE execution.interrupted 的 idle 投影可能
   * 晚到，主动置 idle 放行 moveSession 的 active 守卫（事件随后同值幂等）。
   * interrupt 失败（断连等）放弃移动并落 console.warn 日志（2026-12-22 修订，
   * 不再进 connectionError）——保守口径同
   * moveSession 的运行中拒绝，不盲 POST。确认时重估：弹窗期间已转空闲则
   * 直接移动（不无谓 stop）。
   */
  async moveSessionConfirmed(sessionID: string, directory: string): Promise<boolean> {
    if (this.isSessionActive(sessionID)) {
      const client = this.client
      if (!client) return false
      try {
        await client.interrupt(sessionID)
      } catch (e) {
        if (this.client === client) {
          console.warn("[session-move] interrupt 失败，放弃移动", sessionID, e)
        }
        return false
      }
      this.setSessionStatus(sessionID, { type: "idle" })
      this.emit()
    }
    return this.moveSession(sessionID, directory)
  }

  /**
   * 新建会话。opts.openTab = false 供引导页使用：先建会话发首条消息，
   * 发送成功才开 Tab（失败保留草稿，重试复用同一会话，不产生空 Tab）。
   */
  async createSession(opts: { openTab?: boolean } = {}): Promise<Session | null> {
    if (!this.client || !this.currentProject) return null
    const { directory } = this.scopeQuery
    const project = this.currentProject
    // 空壳闸门（design-worktree-shell-rescue §2.1）双层：
    // ① 快路径——登记集命中（切换/恢复/重切探测的既有结果）直接拦，零 RTT；
    // ② 兜底校验（2026-11-03 复测补丁二）——登记集可能缺失（探测挂点漏覆盖/
    //    fail-open/陈旧），创建前对 worktree 行作用域实时探测一发（runShell
    //    零建档通道）：broken → 登记 + 拦（红字随 emit 出现，后续走快路径）；
    //    ok/unknown → 放行（fail-open 不误伤合法创建）。POST /session 带
    //    location body——对空壳是一发建档燃料（ref §3.4 三订），创建是显式
    //    用户动作，多一次 ~百 ms 级 RTT 换确定性拦截，代价可接受
    if (this.brokenWorkspaces.has(directory)) return null
    if (directory !== project.worktree && (project.sandboxes ?? []).includes(directory)) {
      let health: "ok" | "broken" | "unknown" = "unknown"
      try {
        // 短超时 2s（review 2026-11-03 二轮 #1）：同步等待的阻塞上界压到 ~9s，
        // 挂起时 fail-open 放行不误伤
        health = await this.client.probeWorktreeHealth(directory, { timeoutMs: 2000 })
      } catch {
        // fake client 无方法/通道异常——fail-open
      }
      if (health === "broken") {
        this.brokenWorkspaces.add(directory)
        this.emit()
        return null
      }
    }
    // catalog 未就绪（无缓存或 models 空）→ 先等一次拉取再解析默认。server 实测
    // 新 worktree 目录首次 /api/model、/api/agent 即时就绪（2026-10-07 本机三轮
    // 15–30ms，与老目录基线 22ms 无差），等待代价可忽略；1.5s 超时兜底网络长尾，
    // 超时/失败不阻塞发送——显式默认仍按原值直传（下方空列表语义）
    const pre = this.modelCatalogs.get(directory)
    if (!pre || pre.models.length === 0) {
      // ensureModelCatalog 自身 catch + finally 清 timer：防超时胜出后迟到的
      // rejection 无人接（unhandledrejection）与定时器滞留（输家 timer 对已
      // settle 的 race 虽是 no-op，仍应即弃）
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1500)
      })
      try {
        await Promise.race([this.ensureModelCatalog(directory).catch(() => {}), timeout])
      } finally {
        clearTimeout(timer)
      }
    }
    // 全局默认值（per-profile）应用到 POST /session body（D-AM-4）。
    // 有效性校验（AM-IMPL3-4）：POST /session 不校验 model（实测无效模型 200 落库，
    // 首条 prompt 才爆且无明确错误）——目录已加载时按目录解析生效默认值；
    // 未加载（如引导页首条消息先于目录拉取完成）不阻塞，按原值应用
    const def = getDefaults(this.defaults, this.profileKey())
    const catalog = this.modelCatalogs.get(directory)
    // 校验的前提 = 相应列表非空：refreshModelCatalog 单侧失败（listAgents 成功 /
    // listModels 失败）会缓存空列表目录，空列表无从校验有效性——显式默认按原值
    // 应用，不得被空列表吞掉退回服务器默认（服务器默认链不受本端控制，实测落到
    // opencode/exo-free 上游必失败；新建 worktree 首条消息必败，2026-10-07）
    const agent =
      def.agent &&
      (!catalog || catalog.agents.length === 0 || catalog.agents.some((a) => a.name === def.agent))
        ? def.agent
        : undefined
    // 模型（隐式默认）：目录已加载 → effectiveDefaultModel 校验显式默认
    // （模型失效回退首项、variant 失效只丢 variant 保模型，AM-IMPL4-1），
    // 未手动选择时取列表首项；目录未加载 → 显式默认按原值应用（无则不传，服务器默认）。
    // 模型开关（design-model-list D-ML-4）：解析在过滤后列表上进行——被关闭的
    // 默认/首项等同失效（回退首个开启模型；全部关闭 → 不带 model，服务器默认）。
    // 全关判定以源列表非空为前提：源列表空（单侧失败缓存）= 无从校验，显式默认
    // 原值直传（同 agent 的空列表语义）
    const explicitModel = normalizeModelRef(def.model)
    const model =
      catalog && catalog.models.length > 0
        ? effectiveDefaultModel(
            explicitModel,
            enabledModels(catalog.models, this.disabledModelsFor()),
          )
        : explicitModel
    try {
      const wire = await this.client.createSession({
        directory,
        ...(agent ? { agent } : {}),
        ...(model ? { model } : {}),
      })
      const session = toInternalSession(wire)
      // 身份归一（design-project-identity §3.3，review #2）：REST 收敛实体的 pid
      // 是 server 原值（陈旧缓存/新身份行未进列表的窗口内可能是旧行 id）——
      // 登记键与实体统一归一到当前行
      const pid = normalizeProjectId(this.projectIdentity, session.projectID)
      const normalized = pid === session.projectID ? session : { ...session, projectID: pid }
      const map = this.sessionsByProject.get(pid) ?? new Map()
      map.set(normalized.id, normalized)
      this.sessionsByProject.set(pid, map)
      this.sessionRegistryVersion++
      if (opts.openTab !== false) this.openChatTab(normalized)
      this.emit()
      // 返回归一后实体（review 二轮 #1）：调用方 openTab:false 路径的
      // settle(session) → openChatTab(session) 会以返回值写 tab.projectId——
      // 返回原始对象会把旧行 pid 写进新开 Tab（自愈但窗口内挂旧 id）
      return normalized
    } catch (e) {
      console.warn("[session-create] 失败", directory, e)
      return null
    }
  }

  /** REST 快照合并统一入口（mergeMessagePage / reconciler onMessagesSnapshot
   *  两条漏斗共用，design-inbox-admission §3.3）：未投影物化项豁免窗口删除
   *  ——快照 (min,max) 开区间会圈住排队消息（busy 中 assistant created 前移
   *  越过其 created）；页内已见 id = 投影确认，摘除记账恢复常规删除语义 */
  private mergeRestSnapshot(sessionID: string, msgs: MessageWithParts[]): Map<string, MessageWithParts> {
    this.noteSyntheticInSnapshot(sessionID, msgs)
    this.extractSyntheticNotices(sessionID, msgs)
    const local = this.messagesBySession.get(sessionID) ?? new Map()
    const pendingInbox = this.materializedInbox.get(sessionID)
    const merged = mergeSnapshotIntoMessages(
      local,
      msgs,
      pendingInbox && pendingInbox.size > 0 ? pendingInbox : undefined,
    )
    if (pendingInbox) {
      for (const m of msgs) pendingInbox.delete(m.info.id)
      if (pendingInbox.size === 0) this.materializedInbox.delete(sessionID)
    }
    this.messagesBySession.set(sessionID, merged)
    // 乐观终兜底（design-optimistic-id-anchor §4.3）：投影确认即清——一次
    // 落点覆盖全部漏斗（进入会话快照/60s 周期/重连对账/回执重取/尾部重取/
    // 翻页），封死「一次性事件窗口全错过 → 永久悬挂」。有锚条目（msg_ 形
    // localId）按 id 命中 merged；无锚条目（命令路径 opt_ 形状）退 created>=
    // 比对（投影出现新 user 消息即完成使命）。未命中条目不动（排队中/
    // 在途——消解交给事件与下一次漏斗）
    this.settleOptimisticOnSnapshot(sessionID, merged, msgs)
    return merged
  }

  /** 快照合并后的乐观结算（§4.3 私有 helper）：命中即精确清除，emit 由调用方统一。
   *  有锚判定只查 merged（快照页内 id 经 mergeSnapshotIntoMessages 无条件并入，
   *  页内判定被其严格包含——review 2026-10-11 删死分支）；无锚判定仍用本页
   *  （merged 含本地历史，created>= 比对会过宽误清） */
  private settleOptimisticOnSnapshot(
    sessionID: string,
    merged: Map<string, MessageWithParts>,
    page: MessageWithParts[],
  ): void {
    const list = this.optimisticBySession.get(sessionID)
    if (!list || list.length === 0) return
    const doomed = new Set<string>()
    for (const o of list) {
      if (o.localId.startsWith("msg_")) {
        if (merged.has(o.localId)) doomed.add(o.localId)
      } else if (page.some((m) => m.info.role === "user" && m.info.time.created >= o.createdAt)) {
        doomed.add(o.localId)
      }
    }
    if (doomed.size === 0) return
    const next = list.filter((o) => !doomed.has(o.localId))
    if (next.length === 0) this.optimisticBySession.delete(sessionID)
    else this.optimisticBySession.set(sessionID, next)
  }

  /** REST 页合并进会话 map（快照合并 + pending parts 回放），返回本页新增的消息条数 */
  private mergeMessagePage(sessionID: string, msgs: MessageWithParts[]) {
    const hadIds = new Set((this.messagesBySession.get(sessionID) ?? new Map()).keys())
    const merged = this.mergeRestSnapshot(sessionID, msgs)
    // 应用 pending parts
    const pending = this.pendingParts(sessionID)
    for (const [mid, parts] of pending) {
      const m = merged.get(mid)
      if (m) {
        for (const p of parts) {
          const idx = m.parts.findIndex((x) => x.id === p.id)
          if (idx >= 0) m.parts[idx] = p
          else m.parts.push(p)
        }
      }
    }
    pending.clear()
    // mergeRestSnapshot 已落 map；pending parts 就地变更（同步段无 async gap）
    // 快照合并后补撤回（review 四轮 #1，同 onMessagesSnapshot）：REST 页
    // 落地的 tool part 同样构成前台认领依据；③转后台提示缺口恢复同此；
    // 启动提示 REST 重建（覆盖窗口内未认领子会话）；shell 派发/转后台通知
    // 重建（design-shell-background，纯本地——part 判据持久）
    this.reconcileStartNotices(sessionID)
    this.rebuildStartNotices(sessionID)
    this.reconcileConvertedNotices(sessionID)
    this.rebuildShellNotices(sessionID)
    return msgs.filter((m) => !hadIds.has(m.info.id)).length
  }

  async loadSessionMessages(sessionID: string, directory: string) {
    const client = this.client
    if (!client) return
    const page = await client.listMessagesPage(sessionID, { limit: 100 }).catch(() => null)
    // 世代守卫：await 期间断开/切 profile → 迟到响应不写新连接（同 loadEarlierMessages 模式）
    if (this.client !== client) return
    if (!page) {
      // 失败且无既有状态：置 error 种子（cursor null + 未穷尽 = 可重试态）——
      // 空内容会话无法触发滚动，error 行是唯一重试入口（review P2-1）
      if (!this.sessionPages.has(sessionID)) {
        this.sessionPages.set(sessionID, {
          nextCursor: null,
          exhausted: false,
          loading: false,
          error: true,
        })
        this.emit()
      }
      return
    }
    this.mergeMessagePage(sessionID, page.entries)
    // 后台 shell list 对账（design-shell-background 决策 2 挂点：打开会话）——
    // 消息页合并后挂（通知重建在 mergeMessagePage 内），会话 directory 已在注册表
    this.reconcileShellTasks(sessionID)
    // 种子分页状态（design-message-history-pagination §4.2）：
    // - 无状态（首次成功）→ 写入；
    // - 既有状态是**纯 error 种子**（挂载失败后内容经其他通道落地，本形状唯一
    //   标识"无任何需保护的分页进度"）→ 覆盖为正常种子——防"有完整内容却常驻
    //   加载失败行、链式加载被 error 态堵死"的矛盾态（review R3-P2）；
    // - 其余（已分页深入）不写——重激活窗口的 cursor 锚点更"新"，回退会重复
    //   拉取已加载区间
    const prev = this.sessionPages.get(sessionID)
    const isErrorSeed =
      prev != null && prev.error && prev.nextCursor == null && !prev.exhausted && !prev.loading
    if (!prev || isErrorSeed) {
      this.sessionPages.set(sessionID, {
        nextCursor: page.nextCursor,
        exhausted: page.nextCursor == null,
        loading: false,
        error: false,
      })
    }
    // finish 推断（design-typing-indicator §4 来源 5）：末条 assistant 终态 ⇒ idle；
    // tool-calls/null 不触发（进行中消息在 REST 可见，D-SS-A）——兜底断线丢
    // session.idle 的场景（手动刷新/激活重拉）
    const merged = this.messagesBySession.get(sessionID)
    if (
      merged &&
      inferIdleFromMessages([...merged.values()].sort(sortMessages).map((m) => m.info))
    ) {
      this.setSessionStatus(sessionID, { type: "idle" })
    }
    this.emit()
  }

  /** 是否还能加载更早历史（UI 链式加载消费；error 态不算——失败停链，重试走显式入口） */
  canLoadEarlier(sessionID: string): boolean {
    const s = this.sessionPages.get(sessionID)
    return s != null && !s.exhausted && !s.loading && !s.error
  }

  /**
   * 上滚分页加载更早消息（design-message-history-pagination §4.2）。
   * - 无状态（挂载窗口加载失败/SSE-only）→ 先窗口加载种子 cursor；种子失败置
   *   error——本路径是挂载加载失败的唯一重试入口（error 行点击/上滑可达）；
   * - in-flight 去重；穷尽直返（error 态允许重试）；
   * - 在途落地按状态对象身份守卫：关 Tab 快速重开重建了新状态时，旧页整体丢弃；
   * - 失败置 error（UI 重试行），不判穷尽可重试。
   */
  async loadEarlierMessages(sessionID: string) {
    const client = this.client
    const session = this.findSession(sessionID)
    if (!client || !session) return
    let state = this.sessionPages.get(sessionID)
    if (!state || state.nextCursor == null) {
      // 穷尽且非 error 态：无操作（error + cursor null = 种子失败，允许重试）
      if (state && state.exhausted && !state.error) return
      if (state?.loading) return
      state = { nextCursor: null, exhausted: false, loading: true, error: false }
      this.sessionPages.set(sessionID, state)
      this.emit()
      const seed = await client.listMessagesPage(sessionID, { limit: 100 }).catch(() => null)
      if (this.sessionPages.get(sessionID) !== state) return
      state.loading = false
      if (!seed) {
        state.error = true
        this.emit()
        return
      }
      this.mergeMessagePage(sessionID, seed.entries)
      state.nextCursor = seed.nextCursor
      state.exhausted = seed.nextCursor == null
      state.error = false
      this.emit()
      if (state.exhausted) return
    }
    if (state.loading || state.exhausted) return
    const before = state.nextCursor!
    state.loading = true
    state.error = false
    this.emit()
    try {
      const page = await client.listMessagesPage(sessionID, { limit: 100, cursor: before })
      // 身份守卫：在途期间关 Tab 重开/断开重建了状态 → 旧页整体丢弃
      const cur = this.sessionPages.get(sessionID)
      if (cur !== state) return
      const added = this.mergeMessagePage(sessionID, page.entries)
      cur.loading = false
      cur.error = false
      // 无 cursor 头 = 历史穷尽；空页同理。防御违约 server（空/全重复页 + 非 null
      // cursor）触发链式死循环：本页零新增同样判穷尽停链
      cur.exhausted = page.nextCursor == null || added === 0
      // 保持不变式 exhausted ⇒ nextCursor == null（错误态除外，见字段注释）
      cur.nextCursor = cur.exhausted ? null : page.nextCursor
    } catch {
      const cur = this.sessionPages.get(sessionID)
      if (cur === state) {
        cur.loading = false
        cur.error = true
      }
    }
    this.emit()
  }

  async archiveSession(sessionID: string): Promise<boolean> {
    return this.patchSessionArchive(sessionID, Date.now())
  }

  async unarchiveSession(sessionID: string): Promise<boolean> {
    return this.patchSessionArchive(sessionID, null)
  }

  /**
   * 归档写路径（design-archive-official-api §2，版本分派）：≥2.1.3 走官方
   * `PATCH {archived}`（true 置 time.archived / false 清除；本地存 marker 时
   * 组合清——跨端约束，openbuilder design-archive-metadata 决策 9，否则移动端
   * backfill 会误重新归档）；<2.1.3 回退 D1 私约 metadata.archivedAt（REPLACE
   * 整包合并，行为与迁移前一致）。两路 PATCH 均 204 无 body，**本地乐观落地**
   * （SSE 双事件权威时间戳 / 快照对账兜底）。官方路径消解 D1 已知边界：v1 存量
   * time.archived 现可经 archived:false 清除，取消归档对此类会话持久
   */
  private async patchSessionArchive(sessionID: string, archivedAt: number | null): Promise<boolean> {
    const client = this.client
    if (!client) return false
    const session = this.findSession(sessionID)
    if (!session) return false
    try {
      let next: Session
      if (this.archiveApiReady) {
        const at = session.metadata?.archivedAt
        const hasMarker = typeof at === "number" && at > 0
        // marker 存在时组合 PATCH 清除（归档方向防双标残留；取消归档方向是决策 9
        // 硬约束）；REPLACE 语义下无 marker 时不动 metadata（不产生无谓覆盖窗口）
        const metadata = { ...(session.metadata ?? {}) }
        delete metadata.archivedAt
        await client.updateSession(
          sessionID,
          hasMarker ? { archived: archivedAt != null, metadata } : { archived: archivedAt != null },
        )
        next = {
          ...session,
          metadata: hasMarker ? metadata : session.metadata,
          time: { ...session.time, archived: archivedAt ?? undefined },
        }
      } else {
        const metadata = { ...(session.metadata ?? {}) }
        if (archivedAt == null) delete metadata.archivedAt
        else metadata.archivedAt = archivedAt
        await client.updateSession(sessionID, { metadata })
        next = { ...session, metadata }
      }
      const map = this.sessionsByProject.get(session.projectID)
      map?.set(sessionID, next)
      this.emit()
      return true
    } catch (e) {
      console.warn("[archive] PATCH 失败", sessionID, e)
      return false
    }
  }

  // 会话重命名入口 = chat Tab 双击行内编辑（design-tab-drag-rename §2，v0.3），
  // store 方法 renameSession 见下方；会话删除 UI 仍无入口（v0.1 已知取舍）

  findSession(sessionID: string): Session | null {
    for (const map of this.sessionsByProject.values()) {
      const s = map.get(sessionID)
      if (s) return s
    }
    return null
  }

  /**
   * 查找子会话（design-subagent-status §D3 降级路径）：
   * metadata.sessionId/sessionID 缺失时按 parentID 在 sessionsByProject 中匹配，
   * title 前缀消歧（server title 派生自 task description），取 created 最新。
   * 有 description 但无 title 命中时返回 null（不猜最新子会话——错配会展示
   * 另一条子会话消息流，比「子会话未就绪」更误导）。本端比 openbuilder
   * findChildSession 更严：上游无命中仍回退最新子会话，此处故意收紧。
   */
  findChildSession(parentSessionID: string, description?: string): Session | null {
    const candidates: Session[] = []
    for (const map of this.sessionsByProject.values()) {
      for (const s of map.values()) {
        if (s.parentID === parentSessionID) candidates.push(s)
      }
    }
    if (candidates.length === 0) return null
    const newestOf = (list: Session[]) =>
      [...list].sort((a, b) => (b.time.created ?? 0) - (a.time.created ?? 0))[0]
    if (!description) return newestOf(candidates)
    const matched = candidates.filter((s) => (s.title ?? "").startsWith(description))
    return matched.length > 0 ? newestOf(matched) : null
  }

  // ============ 用户后台任务（design-subagent-background） ============

  /**
   * 子会话索引惰性重建：sessionsByProject 全量扫描一次，缓存直系子会话。
   * 版本号在会话 upsert/删除/整表替换/清空时自增（sessionRegistryVersion）。
   */
  private ensureChildIndex() {
    if (this.childIndexVersion === this.sessionRegistryVersion) return
    const index = new Map<string, Set<string>>()
    for (const map of this.sessionsByProject.values()) {
      for (const s of map.values()) {
        if (!s.parentID) continue
        let set = index.get(s.parentID)
        if (!set) {
          set = new Set()
          index.set(s.parentID, set)
        }
        set.add(s.id)
      }
    }
    this.childIndex = index
    this.childIndexVersion = this.sessionRegistryVersion
  }

  /** 直系子会话（`parentID == sessionID`） */
  childSessionsOf(sessionID: string): Session[] {
    this.ensureChildIndex()
    const ids = this.childIndex.get(sessionID)
    if (!ids || ids.size === 0) return []
    const out: Session[] = []
    for (const id of ids) {
      const s = this.findSession(id)
      if (s) out.push(s)
    }
    return out
  }

  /**
   * 家族聚合状态（D6）：自身 + 全部后代子会话，retry 优先于 busy，全 idle 才 idle。
   * 只服务指示器（dotStateFor）；composer 仍看本会话 statusOf（后台任务不锁输入）。
   */
  sessionActivity(sessionID: string): "busy" | "retry" | "idle" {
    let retry = false
    let busy = false
    const visited = new Set<string>()
    const stack = [sessionID]
    while (stack.length > 0) {
      const sid = stack.pop()!
      if (visited.has(sid)) continue
      visited.add(sid)
      const type = this.sessionStatus.get(sid)?.type
      if (type === "retry") retry = true
      else if (type === "busy") busy = true
      for (const child of this.childSessionsOf(sid)) stack.push(child.id)
    }
    return retry ? "retry" : busy ? "busy" : "idle"
  }

  /** 父会话消息流里的全部 part（认领判据数据源，见 session-notices） */
  private parentParts(sessionID: string): Part[] {
    const conv = this.messagesBySession.get(sessionID)
    if (!conv) return []
    const parts: Part[] = []
    for (const m of conv.values()) parts.push(...m.parts)
    return parts
  }

  /** 同步（前台）认领集：启动通知插入闸门 + 撤回判据（2026-10-08 升格修订） */
  foregroundClaimedChildIdsFor(sessionID: string): Set<string> {
    return foregroundClaimedChildIds(this.parentParts(sessionID), this.childSessionsOf(sessionID))
  }

  /** 运行中 part 认领集：任务条排除判据（completed part 认领的后台任务不排除） */
  private activeClaimedChildIdsFor(sessionID: string): Set<string> {
    return activeClaimedChildIds(this.parentParts(sessionID), this.childSessionsOf(sessionID))
  }

  /** 运行中的后台任务（升格后三路径统一 + 后台 shell 混排，design-shell-background）：
   *  直系子会话 ∩ 家族运行中 ∩ 非前台认领，加 list 对账的 running shell */
  runningBackgroundTasks(parentSessionID: string): BackgroundTask[] {
    const children = this.childSessionsOf(parentSessionID)
    const tasks: BackgroundTask[] = []
    if (children.length > 0) {
      const foregroundIds = this.activeClaimedChildIdsFor(parentSessionID)
      for (const c of children) {
        if (this.sessionActivity(c.id) !== "idle" && !foregroundIds.has(c.id)) {
          tasks.push({ kind: "session", session: c })
        }
      }
    }
    for (const shell of this.runningShellTasks.get(parentSessionID) ?? []) {
      tasks.push({ kind: "shell", shell, parentSessionID })
    }
    return tasks
  }

  /** 会话通知（按 created 排序；chatEntries 混排消费） */
  noticesForSession(sessionID: string): SessionNotice[] {
    return this.noticesBySession.get(sessionID) ?? []
  }

  private upsertNotices(sessionID: string, incoming: SessionNotice[]) {
    const merged = mergeNotices(this.noticesBySession.get(sessionID), incoming)
    if (merged === null) return
    this.noticesBySession.set(sessionID, merged)
    this.emit()
  }

  /**
   * 子会话创建（D3，2026-10-08 升格修订）：父会话已加载/已开 Tab 时本地合成
   * 「已启动后台任务」提示。后台任务三路径（命令型 `subagent:true`、工具型
   * `background:true`、前台转后台）在此刻的可见判据：未被**前台** part 认领
   * 即插——`background:true` 的派发 part（先于 session.created 落地）不构成
   * 前台认领，路径②照插；路径③转后台前是 running 前台 part，不插（转换后
   * 由任务条呈现，不补启动提示）。SSE 缺口吞掉 tool.called 时误插，由
   * reconcileStartNotices 撤回。
   */
  private onChildSessionCreated(child: Session) {
    const parentID = child.parentID
    if (!parentID) return
    // 命令乐观消解（design-optimistic-id-anchor §4b 层 1b）：子会话出生 =
    // server 受理证据。挂在呈现闸门（parentLoaded/前台认领）之前——消解是
    // 数据语义不是呈现语义；agent 前台 subagent 与命令并发在途的误清面 =
    // 物化亚秒补位的闪烁（supplement-send 边界 4 同款，接受）
    if (this.clearUnanchoredOptimistic(parentID)) this.emit()
    const parentLoaded =
      this.messagesBySession.has(parentID) ||
      this.tabs.some((t) => t.kind === "chat" && t.key === `chat:${parentID}`)
    if (!parentLoaded) return
    if (this.foregroundClaimedChildIdsFor(parentID).has(child.id)) return
    this.upsertNotices(parentID, [backgroundStartedNotice(child)])
  }

  /** 撤回被前台认领的启动提示（SSE 缺口误插纠正；后台派生的认领不撤） */
  private reconcileStartNotices(parentSessionID: string) {
    const notices = this.noticesBySession.get(parentSessionID)
    if (!notices || !notices.some((n) => n.kind === "background-started")) return
    const kept = withdrawForegroundStartNotices(
      notices,
      this.foregroundClaimedChildIdsFor(parentSessionID),
    )
    if (kept === null) return
    this.noticesBySession.set(parentSessionID, kept)
  }

  /**
   * 转后台提示合成（③，2026-10-08 对齐裁定）：前台认领 part 已 completed 且
   * 子会话仍在跑 → 本地合成「已转后台任务」。幂等：同 id 已存在不重插（created
   * 取合成时刻，重复合成会抖动排序）。挂点与 D3 撤回一致：task/subagent part
   * 事件 + REST 页合并（缺口经对账恢复）。
   */
  private reconcileConvertedNotices(parentSessionID: string, eventTime?: number) {
    const converted = convertedBackgroundChildIds(
      this.parentParts(parentSessionID),
      this.childSessionsOf(parentSessionID),
    )
    if (converted.size === 0) return
    const notices = this.noticesBySession.get(parentSessionID) ?? []
    const incoming: SessionNotice[] = []
    for (const childID of converted) {
      if (this.sessionActivity(childID) === "idle") continue
      if (notices.some((n) => n.id === `bg-convert:${childID}`)) continue
      const child = this.findSession(childID)
      if (!child) continue
      incoming.push(backgroundConvertedNotice(child, eventTime ?? Date.now()))
    }
    if (incoming.length > 0) this.upsertNotices(parentSessionID, incoming)
  }

  /**
   * 启动提示 REST 重建（2026-10-08 重建修订——启动信号全程 REST 可得，用户
   * 契约表核定）：已加载消息覆盖窗口（窗口下界 = 最早已加载消息的 created；
   * 上不设界——尾部即当下）内的**非前台认领**子会话，逐个推送 `bg-start`
   * 权威值（created/label 取会话行 `time.created`/`title`）。live 插入的骨架
   * 值（信封时间/缺省 title）经一次对账校正到权威值，之后 mergeNotices 同 id
   * 幂等无抖动（reviewer nit 1 收敛为不变量，不依赖时间戳相等的假设）。
   * 窗口下界防翻页未及的更早历史误判：其认领 part 可能尚未加载，
   * 未认领 ≠ 后台任务；翻页下探后窗口下界下移，再行补插。
   * 恢复时序（reviewer nit 2，接受）：重启恢复 Tab 时 loadSessionMessages
   * 可能先于会话快照落地（children 未进注册表）→ 首轮不产，下一拍（60s
   * 对账/下一条消息）补——与完成提示（synthetic 抽取）同节拍。
   */
  private rebuildStartNotices(parentSessionID: string) {
    const children = this.childSessionsOf(parentSessionID)
    if (children.length === 0) return
    const conv = this.messagesBySession.get(parentSessionID)
    if (!conv || conv.size === 0) return
    let minCreated = Infinity
    for (const m of conv.values()) minCreated = Math.min(minCreated, m.info.time.created)
    if (!Number.isFinite(minCreated)) return
    const foreground = this.foregroundClaimedChildIdsFor(parentSessionID)
    const incoming: SessionNotice[] = []
    for (const child of children) {
      if (child.time.created < minCreated) continue
      if (foreground.has(child.id)) continue
      // 不查重直接推权威值：live 插入的 created/label 来自事件骨架（信封时间
      // /缺省 title），会话快照落地后经 mergeNotices 同 id 校正一次，之后幂等
      //（reviewer nit 1 收敛：不依赖「两个时间戳相等」的假设）
      incoming.push(backgroundStartedNotice(child))
    }
    if (incoming.length > 0) this.upsertNotices(parentSessionID, incoming)
  }

  /**
   * 从 REST 快照抽取完成提示（D4 重启/对账路径）。须在 mergeSnapshotIntoMessages
   * 过滤合成 part 之前调用（否则拿不到 synthetic 文本）。
   */
  private extractSyntheticNotices(sessionID: string, msgs: MessageWithParts[]) {
    const incoming: SessionNotice[] = []
    for (const m of msgs) {
      if (m.info.role !== "user") continue
      const metadata = (m.info as { metadata?: Record<string, unknown> }).metadata
      if (!metadata) continue
      const text = (m.parts.find((p) => p.type === "text") as TextPart | undefined)?.text ?? ""
      // 双源并列（design-shell-background C5/C6）：subagent 与 shell 的完成回执
      // 同构（source 判别互斥），REST 抽取共用此漏斗
      if (metadata.source === "subagent") {
        const notice = subagentSyntheticNotice(m.info.id, m.info.time.created, { text, metadata })
        if (notice) incoming.push(notice)
      } else if (metadata.source === "shell") {
        const notice = shellSyntheticNotice(m.info.id, m.info.time.created, { text, metadata })
        if (notice) incoming.push(notice)
      }
    }
    if (incoming.length > 0) this.upsertNotices(sessionID, incoming)
  }

  /* ---------- 后台 shell（design-shell-background，2026-10-20） ---------- */

  /** 该会话已完成的 shell id 集（finished 通知推导——任务卡终态过滤，防
   *  synthetic 先到而 list 仍含的竞态） */
  private finishedShellIdsFor(sessionID: string): Set<string> {
    const ids = new Set<string>()
    for (const n of this.noticesBySession.get(sessionID) ?? []) {
      if (n.kind === "background-finished" && n.shellID) ids.add(n.shellID)
    }
    return ids
  }

  /**
   * shell 派发/转后台通知合成（live 路径）：shell tool part 落地（success 事件
   * 后）即判——判据即持久终值（metadata.status === "running"），无误插面。
   * input 非对象（SSE 缺口下 input.ended 的原始 JSON 字符串）时**不插**——
   * ②③分流依赖 input.background，误判无撤回路径（review #2），缺口序交
   * REST 对账重建（快照 input 恒为 parsed 对象）。
   * 同时触发 list 对账把 shell 纳入任务卡（派发窗口 ~30ms 内 metadata 可能
   * 未及写入，reconcile 双保险）。
   */
  private onShellToolPartSettled(sessionID: string, part: Part, eventTime: number) {
    const state = (part as ToolPart).state as { input?: unknown } | undefined
    if (!state || typeof state.input !== "object" || state.input === null) return
    const dispatch = shellBackgroundDispatchFromPart(part)
    if (!dispatch) return
    this.upsertNotices(sessionID, [
      dispatch.converted
        ? shellConvertedNotice(dispatch.shellID, dispatch.command, eventTime)
        : shellStartedNotice(dispatch.shellID, dispatch.command, eventTime),
    ])
    this.reconcileShellTasks(sessionID)
  }

  /**
   * shell 派发/转后台通知 REST 重建（对账路径）：扫已加载消息的 tool parts。
   * 直推不查重（subagent 第八轮 #1 同口径）：created 取承载消息 created
   * （≈派发时刻，毫秒级偏差），live 骨架值（事件信封时间）经一次对账覆盖
   * 收敛，之后 mergeNotices 同 id 幂等。②③终态后均可重建（part 判据持久，
   * 优于 subagent——其③无持久载体）。
   */
  private rebuildShellNotices(parentSessionID: string) {
    const conv = this.messagesBySession.get(parentSessionID)
    if (!conv || conv.size === 0) return
    const incoming: SessionNotice[] = []
    for (const m of conv.values()) {
      for (const part of m.parts) {
        const dispatch = shellBackgroundDispatchFromPart(part)
        if (!dispatch) continue
        incoming.push(
          dispatch.converted
            ? shellConvertedNotice(dispatch.shellID, dispatch.command, m.info.time.created)
            : shellStartedNotice(dispatch.shellID, dispatch.command, m.info.time.created),
        )
      }
    }
    if (incoming.length > 0) this.upsertNotices(parentSessionID, incoming)
  }

  /**
   * 运行中 shell 任务对账（list 路径，决策 2 四挂点：打开会话/60s 对账/
   * synthetic 后/停止后）：`GET /api/shell` 仅 running（C7），按
   * `metadata.sessionID` 归属过滤；终态集（finished 通知）与本端停止集
   * 双过滤。fire-and-forget，失败静默（下一拍重试）。
   */
  private reconcileShellTasks(sessionID: string): void {
    const client = this.client
    if (!client) return
    const directory = this.findSession(sessionID)?.directory
    if (!directory) return
    void client
      .listShells(directory)
      .then((shells) => {
        // 世代守卫：await 期间断开/切 profile → 迟到响应不写新连接
        if (this.client !== client) return
        const finished = this.finishedShellIdsFor(sessionID)
        const next = shells.filter(
          (s) =>
            s.metadata?.sessionID === sessionID &&
            s.status === "running" &&
            !finished.has(s.id) &&
            !this.deletedShellIds.has(s.id),
        )
        const prev = this.runningShellTasks.get(sessionID)
        const sameLength = (prev?.length ?? 0) === next.length
        const unchanged = sameLength && prev!.every((p, i) => p.id === next[i].id)
        if (unchanged) return
        if (next.length === 0) this.runningShellTasks.delete(sessionID)
        else this.runningShellTasks.set(sessionID, next)
        this.emit()
      })
      .catch(() => {})
  }

  /** 停止后台 shell（任务卡「停止」）：DELETE 杀进程并删记录/输出（C7——停止
   *  即删档）。成功即记 deletedShellIds（404 空态文案二分）并本地移除；
   *  synthetic（C11 恒发）与 list 对账双保险收敛。失败静默（按钮即重试入口）。 */
  async stopBackgroundShell(sessionID: string, shellID: string): Promise<void> {
    const client = this.client
    if (!client) return
    const directory = this.findSession(sessionID)?.directory
    try {
      if (directory) await client.deleteShell(shellID, directory)
      if (this.client !== client) return
      this.deletedShellIds.add(shellID)
      const shells = this.runningShellTasks.get(sessionID)
      if (shells) {
        const next = shells.filter((s) => s.id !== shellID)
        if (next.length === 0) this.runningShellTasks.delete(sessionID)
        else this.runningShellTasks.set(sessionID, next)
      }
    } catch {
      // 失败静默：终态由 synthetic/list 兜底
    }
    this.emit()
    // 设计决策 2 第四挂点（停止后）：DELETE 成功后的 list 复核（失败时 60s 兜底）
    this.reconcileShellTasks(sessionID)
  }

  /** 本端停止过的 shell（详情窗 404 空态文案二分：Discarded/Gone——决策 6） */
  shellDeletedLocally(shellID: string): boolean {
    return this.deletedShellIds.has(shellID)
  }

  /** 详情窗取 shell 输出（薄封装：client 私有，组件经 store）。null = 记录已失
   *  （404——停止删除/server 重启/清理，空态 404 语义，决策 6）；瞬时错误
   *  （断网/5xx）rethrow——组件维持加载态，不落误导文案（review #3）。
   *  location-scoped：directory 必传（2026-10-21 活体）。 */
  async loadShellOutput(
    shellID: string,
    directory: string,
    cursor?: number,
    limit?: number,
  ): Promise<ShellOutput | null> {
    try {
      return await this.client!.getShellOutput(shellID, directory, cursor, limit)
    } catch (e) {
      if (e instanceof ApiError && e.kind === "not-found") return null
      throw e
    }
  }

  /** 详情窗取 shell 状态（终态行；null/错误语义同 loadShellOutput） */
  async loadShellInfo(shellID: string, directory: string): Promise<ShellInfo | null> {
    try {
      return await this.client!.getShell(shellID, directory)
    } catch (e) {
      if (e instanceof ApiError && e.kind === "not-found") return null
      throw e
    }
  }

  /** 打开后台任务详情浮层（任务条「查看」/ 完成提示「查看结果」）：版本号驱动 ChatView 消费。
   *  id 前缀分流（`sh_` shell / `ses` 子会话）在消费端（ChatView）——store 只透传；
   *  label 缺省时消费端兜底（子会话取 title，shell 用 id）。 */
  requestTaskDetail(id: string, label?: string) {
    this.pendingTaskDetail = { id, label: label ?? null }
    this.taskDetailVersion++
    this.emit()
  }

  /** 取走并清除待处理的详情请求（消费后不重复消费；remount 不重放旧请求） */
  consumeTaskDetailRequest(): { id: string; label: string | null } | null {
    const detail = this.pendingTaskDetail
    this.pendingTaskDetail = null
    return detail
  }

  /** 发送普通消息（design-optimistic-id-anchor：client-minted id 幂等准入，回执+重取消解乐观）。
   *  skills = skill 类斜杠命令的激活通道（design-slash-command 2026-10-12 修订）：
   *  text 仍为原始 `/cmd args`（回显/消解与普通 prompt 完全同源），server 按
   *  id 回填 skill 正文入 user 消息 payload */
  async sendPrompt(
    sessionID: string,
    text: string,
    refs?: FileRef[],
    attachments?: Attachment[],
    skills?: Array<{ id: string }>,
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.client) return { ok: false, error: "not connected" }
    const session = this.findSession(sessionID)
    if (!session) return { ok: false, error: "session not found" }
    // 超限条目（tooLarge）防御过滤（design-session-attachments §2b）：UI 已
    // 置灰拦截，此处兜底程序化调用方——占位条目不进乐观也不进 files；空守卫
    // 同按过滤后判定（纯占位 + 无文本 = empty，不发零宽空格裸消息）
    const safeRefs = (refs ?? []).filter((r) => !r.tooLarge)
    const safeAttachments = (attachments ?? []).filter((a) => !a.tooLarge)
    // 空守卫（design-file-reference §4 + design-session-attachments §2）：文本、
    // 引用、附件全空才拒绝——纯附件发送合法（移动端 3R-A）
    if (!text && safeRefs.length === 0 && safeAttachments.length === 0) {
      return { ok: false, error: "empty" }
    }
    // 乐观消息（design-optimistic-id-anchor：localId = client-minted msg_ id，
    // 随 POST id 传递——server 准入按 id 幂等；消解锚从创建起即存在，事件/
    // 快照按 id 精确清除。设计前史：POST 不可信为已送达，真实 user 消息到达
    // 即清——语义不变，清除判定升级为 id 精确）
    const optimistic: OptimisticMessage = {
      optimistic: true,
      localId: mintMessageID(),
      text,
      createdAt: Date.now(),
      ...(safeRefs.length ? { refs: safeRefs } : {}),
      ...(safeAttachments.length ? { attachments: safeAttachments } : {}),
    }
    this.optimisticBySession.set(sessionID, [
      ...(this.optimisticBySession.get(sessionID) ?? []),
      optimistic,
    ])
    this.emit()
    try {
      const files: Array<{ uri: string; name?: string }> = []
      for (const ref of safeRefs) {
        const p = fileRefToFilePart(ref)
        if (p.type === "file") files.push({ uri: p.url, name: p.filename })
      }
      // 附件（design-session-attachments §2）：data URL 内联
      for (const a of safeAttachments) {
        files.push({ uri: a.dataUrl, name: a.filename })
      }
      // 发送前捕获回滚清除目标（design-sse-event-surface 层 2）：必须在 POST
      // 前——按边界事后扫会把 await 期间落地的新消息误删（id 同样 > 边界）
      const revertPurgeIds = this.cachedRevertTargets(sessionID)
      // v2 text 必填且原样落库（fromUserMessage 直接入投影）：纯附件/纯引用
      // 发送以零宽空格占位——v1 语义是回显只有文件 chip，"." 会成为可见噪音
      // （评审 2026-09-28）。id 随请求传递（server 准入幂等按 id）
      const receipt = await this.client!.prompt(sessionID, {
        id: optimistic.localId,
        text: text || "\u200b",
        files,
        ...(skills?.length ? { skills } : {}),
      })
      // 回执校验（防御，design-optimistic-id-anchor §6 边界 1）：server 尊重
      // 传入 id 是官方客户端依赖的稳定行为；不匹配时精确消解失配，由层 3
      // 快照兜底的 created>= 判定收敛（不悬挂），warn 留痕
      if (receipt.id && receipt.id !== optimistic.localId) {
        console.warn(
          "[prompt] server 回执 id 与铸造 id 不一致",
          sessionID,
          optimistic.localId,
          receipt.id,
        )
      }
      // 回滚提交回执兜底（design-sse-event-surface 层 2）：提交权威信号是
      // session.revert.committed 事件（volatile 可丢）——POST 200 即 server 已
      // 提交（prompt 前置 cleanup），本地无条件清暂存，不依赖事件时序。缓存
      // 同步清一次（review 2026-10-07）：只挂重取之后的话，SSE 断线窗口内
      // （committed 丢失、回执是唯一收敛源）过滤已解除而旧消息仍在——已删
      // 消息复现到重取完成；重取失败（!page 早退）则清除整段丢失
      if (revertPurgeIds) {
        this.clearLocalRevertStaging(sessionID)
        this.removeCachedMessages(sessionID, revertPurgeIds)
      }
      // 回执驱动（plan M4）：v2 无 user 消息 SSE 事件——POST 200 准入后首页
      // 重取拾取投影 user 消息（真实 id），乐观清除挂在其到达。缓存清除再挂
      // 合并之后一次（幂等）：server projector 异步落库，重取页可能仍含已删
      // 消息，合并后按集合清净（§4.4）
      void this.refreshMessagesAfterPrompt(
        sessionID,
        optimistic.localId,
        optimistic.createdAt,
        revertPurgeIds ?? undefined,
      )
      // 发送成功引用/附件即清（失败保留供重发，design-file-reference §2）
      this.clearFileRefs(sessionID)
      this.clearAttachments(sessionID)
      // 乐观 busy（design-typing-indicator §4 来源 3）：不等 session.status 事件，
      // 消除首字节延迟——dots 于预留槽内立即出现。仅 idle 时写：busy 幂等可不写，
      // retry 态写入会把退避提示（attempt/message）覆写成 dots——server 每个
      // backoff 窗口只发一次 retry 事件，错误指示将持续整个退避期（design-supplement-send §3.2）
      if (this.statusOf(sessionID).type === "idle") {
        this.setSessionStatus(sessionID, { type: "busy" }, session.directory)
      }
      this.emit()
      return { ok: true }
    } catch (e) {
      // 撤回乐观 + 提示（写操作不自动重试）；失败经返回值交付，操作错误只落
      // 日志不进 connectionError（2026-12-22 修订，见 design-layout 状态行）
      const msg = e instanceof Error ? e.message : String(e)
      console.warn("[send] prompt 失败", sessionID, msg, e)
      this.optimisticBySession.set(
        sessionID,
        (this.optimisticBySession.get(sessionID) ?? []).filter((o) => o.localId !== optimistic.localId),
      )
      this.emit()
      return { ok: false, error: msg }
    }
  }

  // 会话重命名（design-tab-drag-rename §2，v0.3 恢复入口：chat Tab 双击行内编辑；
  // 删除入口仍无）。他端重命名经 session.updated 事件同步 Tab 标题（既有路径）。
  async renameSession(sessionID: string, title: string): Promise<boolean> {
    const client = this.client
    if (!client) return false
    const session = this.findSession(sessionID)
    if (!session) return false
    // 空标题防御：v2 契约 title:"" 会触发 server 生成随机标题（非拒绝）——
    // UI 已 trim+非空守卫，此处拦程序化调用方
    const trimmed = title.trim()
    if (!trimmed) return false
    try {
      // v2 PATCH 204 无返回体：本地乐观落地（title 必填回填 slug 语义由 server
      // 收敛，重连快照对账兜底）
      await client.updateSession(sessionID, { title: trimmed })
      // 回执落地时重读当前会话，只合并标题。请求在途期间 session.moved
      // 可能已改变 project/directory；不得用 await 前捕获的整对象回写旧 location。
      const current = this.findSession(sessionID)
      if (current) {
        const map = this.sessionsByProject.get(current.projectID)
        map?.set(sessionID, { ...current, title: trimmed })
      }
      // Tab 标题即时同步（SSE 回环亦可到达，此处消除本地等待）
      const tab = this.tabs.find((t) => t.key === `chat:${sessionID}`)
      if (tab) tab.title = trimmed
      this.emit()
      return true
    } catch (e) {
      console.warn("[rename] PATCH 失败", sessionID, e)
      return false
    }
  }

  /**
   * 会话 fork（design-session-tab-context-menu §2.3 修订四）：**fire-and-forget**——
   * 发起 POST 后不等结果、不开 Tab 不激活；新 Tab 由 SSE `session.created` 经
   * 实时补开（§17 修订）自然打开（末尾追加、不抢焦点，E2E 实测 0.3s）。
   * 不做 REST↔事件关联：v1 协议无来源字段，标题模式（getForkedTitle）在同名
   * 会话/并发 fork 下误报不可控，已废弃。
   * directory 优先取调用方直传（chat Tab 作用域）——本地无源会话记录的僵尸 Tab
   * 也能发起。REST 端点为同步长操作（大会话实测 24s，timeoutMs: 0，不设超时——
   * 误判失败会在 server 实际成功时误报错误）。响应到达仅做数据收敛：合并快照 +
   * 当前作用域被动补开（SSE 丢失的兜底，同一条路径，幂等）；失败落
   * console.warn 日志（2026-12-22 修订：操作错误不再进 connectionError，
   * 见 design-layout 状态行修订；无 toast 基建同文件菜单取舍）。
   */
  /** opts.directory 不参与请求（v2 fork 经 location middleware 取作用域）——
   *  仅作僵尸 Tab 守卫：本地无源会话记录且未直传时不发起（M5 评审记录） */
  forkSession(sessionID: string, opts: { messageID?: string; directory?: string } = {}): void {
    const client = this.client
    if (!client) return
    const directory = opts.directory ?? this.findSession(sessionID)?.directory
    if (!directory) return
    void client
      .forkSession(sessionID, opts)
      .then((wire) => {
        const forked = toInternalSession(wire)
        // 迟到快照不回卷（review #1）：REST 响应携带的是复制完成时刻的快照，
        // 复制窗口内对该会话的后续变更（关 Tab=归档、重命名）已先经
        // session.updated 到达本地——本地记录 time.updated 更晚时跳过合并与
        // 补开，否则会把已归档会话洗回未归档并复活刚关的 Tab
        const existing = this.findSession(forked.id)
        if (existing && existing.time.updated > forked.time.updated) return
        // 身份归一（design-project-identity §3.3，review #2）：同 createSession——
        // 登记键与实体用归一后的 pid
        const pid = normalizeProjectId(this.projectIdentity, forked.projectID)
        const normalized = pid === forked.projectID ? forked : { ...forked, projectID: pid }
        const map = this.sessionsByProject.get(pid) ?? new Map()
        map.set(normalized.id, normalized)
        this.sessionsByProject.set(pid, map)
        this.sessionRegistryVersion++
        if (normalized.directory === this.scopeDirectory()) this.openChatTabPassive(normalized)
        this.emit()
      })
      .catch((e) => {
        console.warn("[fork] 失败", sessionID, e)
      })
  }

  async abortSession(sessionID: string) {
    if (!this.client) return
    const session = this.findSession(sessionID)
    if (!session) return
    await this.client?.interrupt(sessionID).catch(() => {})
  }

  // ============ 回滚（design-message-revert） ============

  /**
   * 回滚草稿回填（官方 app revert → prompt.set(draft(messageID)) 语义）：
   * 回滚成功后把回滚点 user 消息的文本交给 ChatView 置入输入框（可编辑重发）。
   * effect 依赖版本号；take 即清，不重复消费。
   */
  private revertDrafts = new Map<string, string>()
  /**
   * 种子已被 ChatView 消费的会话（输入框正承载回填文本）。撤销回滚清输入框
   * 以此为据——跨客户端回滚（本端从未回填）或无文本回滚不得误清用户自输内容
   */
  private revertDraftConsumed = new Set<string>()
  /**
   * 手动置种（seedChatDraft）来源的会话：take 时不记 revertDraftConsumed——
   * 非「回滚回填」的输入框文本不参与撤销回滚的清输入框判定（否则置种后
   * 会话长出消息，跨客户端回滚 + 本端撤销回滚会误清用户自输内容，
   * 违反 revertDraftConsumed 自述的判定规则）
   */
  private manualDraftSeeds = new Set<string>()
  revertDraftVersion = 0

  takeRevertDraft(sessionID: string): string | null {
    const v = this.revertDrafts.get(sessionID)
    if (v == null) return null
    this.revertDrafts.delete(sessionID)
    // 空种子是「清输入框」指令，不记消费（防二次撤销误判）；手动置种非回滚
    // 回填，同样不记（见 manualDraftSeeds 注释）
    if (v && !this.manualDraftSeeds.delete(sessionID)) this.revertDraftConsumed.add(sessionID)
    return v
  }

  /**
   * 会话输入框外部置种（design-slash-command 2026-09-11 修订：引导页命令分发
   * 失败回填）。复用回滚回填的 take-once 通道（ChatView 消费 effect 不变），
   * 不新增机制；置种即 emit 驱动已挂载 ChatView 的种子 effect。仅非空文本
   * （空值无回填语义）。与回滚回填的差异（不记 consumed）见 manualDraftSeeds。
   */
  seedChatDraft(sessionID: string, text: string) {
    if (!text) return
    this.revertDrafts.set(sessionID, text)
    this.manualDraftSeeds.add(sessionID)
    this.revertDraftVersion++
    this.emit()
  }

  /**
   * 清本地回滚暂存（design-sse-event-surface 层 1/2 共用）：cleared/committed
   * 事件与发送回执两路收敛。幂等——无暂存时 no-op（不 emit）。
   */
  private clearLocalRevertStaging(sessionID: string) {
    const session = this.findSession(sessionID)
    if (!session?.revert) return
    this.mergeSessionUpdate({ ...session, revert: null })
  }

  /**
   * 撤销回滚的输入框语义（design-sse-event-surface §4.1）：仅当输入框正承载本地
   * 回填文本（种子已消费，revertDraftConsumed）时置空种子清空——跨端撤销/本端
   * 未回填不得误清用户自输内容。REST unrevert 与 cleared 事件共用（原
   * unrevertSession 内联逻辑提炼，行为不变）。
   */
  private clearRevertDraftIfConsumed(sessionID: string) {
    this.revertDrafts.delete(sessionID)
    if (this.revertDraftConsumed.has(sessionID)) {
      this.revertDraftConsumed.delete(sessionID)
      this.revertDrafts.set(sessionID, "")
      this.revertDraftVersion++
    }
  }

  /**
   * 回滚提交的确定性缓存清除（design-sse-event-surface §4.4 主路径）：删除
   * `id >= to` 的已加载消息——与 server projector 的 `seq >= boundary` 删除同
   * 语义（消息 id 升序字典序可比）。v1 message.removed 逐条删除的 v2 等价物：
   * 由边界一次算出，不经快照、无时序依赖。`beforeCreated` 下界（committed
   * 事件时刻）排除新轮次消息——其 created 取自其后发布的 InboxEnqueued 事件
   * （同 server 时钟，恒 >= committed 时刻）。顺带摘除回显/合成标记（旧
   * message.removed 同款清理）。
   */
  private purgeRevertedMessages(sessionID: string, to: string, beforeCreated: number) {
    const m = this.messagesBySession.get(sessionID)
    if (!m) return
    let removed = false
    for (const msg of m.values()) {
      if (msg.info.id >= to && msg.info.time.created < beforeCreated) {
        m.delete(msg.info.id)
        this.commandEchoMessages.get(sessionID)?.delete(msg.info.id)
        this.syntheticDroppedBySession.get(sessionID)?.delete(msg.info.id)
        removed = true
      }
    }
    if (removed) this.emit()
  }

  /**
   * 发送前捕获回滚清除目标（design-sse-event-surface 层 2 配套）：暂存中才
   * 非 null；返回当前缓存里 `id >= 边界` 的消息 id 集合（**`[]` = 暂存中但
   * 缓存无目标消息——仍须清暂存**，消费方不可按空数组短路）。**必须在 POST
   * 前捕获**——新消息（含命令回显）可能在 await 期间经 inbox 链路落地，其 id
   * 同样 > 边界，事后按边界扫会误删；精确集合无此歧义。
   */
  private cachedRevertTargets(sessionID: string): string[] | null {
    const boundary = this.findSession(sessionID)?.revert?.messageID
    if (!boundary) return null
    return [...(this.messagesBySession.get(sessionID)?.values() ?? [])]
      .filter((m) => m.info.id >= boundary)
      .map((m) => m.info.id)
  }

  /** 按精确 id 集合删除缓存消息（回执路径的回滚清除；顺带摘回显/合成标记） */
  private removeCachedMessages(sessionID: string, ids: string[]) {
    if (ids.length === 0) return
    const m = this.messagesBySession.get(sessionID)
    if (!m) return
    let removed = false
    for (const id of ids) {
      if (m.delete(id)) {
        this.commandEchoMessages.get(sessionID)?.delete(id)
        this.syntheticDroppedBySession.get(sessionID)?.delete(id)
        removed = true
      }
    }
    if (removed) this.emit()
  }

  /**
   * 回滚到指定消息（暂存）：立即还原工作区文件，消息删除延迟到下一条 prompt。
   * busy/retry 时先 abort 再回滚（官方 halt→stage）——UI 侧负责先 confirm。
   */
  async revertToMessage(
    sessionID: string,
    messageID: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const client = this.client
    if (!client) return { ok: false, error: "not connected" }
    const session = this.findSession(sessionID)
    if (!session) return { ok: false, error: "session not found" }
    // interrupt 等待 run 结算后才响应（v2 awaitSettlement），随后 stage 不会撞
    // SessionBusyError 窗口；若仍 409，是 interrupt 与他端新 prompt 的竞争
    if (this.isSessionActive(sessionID)) await this.abortSession(sessionID)
    try {
      // v2 三段式第一段：stage（files:true 同步还原工作区，v1 行为）。
      // 响应 `{data: Revert}`（无完整 Session）——revert 状态本地合成合并
      const revert = await client.revertStage(sessionID, messageID)
      this.mergeSessionUpdate({ ...session, revert } as typeof session)
      // 斜杠命令回显不回填（design-message-revert §3.3 修订）：展开文本非用户
      // 原文（参数已消费），回填是噪音
      const seed = this.isCommandEcho(sessionID, revert.messageID)
        ? null
        : this.userMessageText(sessionID, revert.messageID)
      if (seed) {
        this.revertDrafts.set(sessionID, seed)
        this.revertDraftVersion++
      }
      this.emit()
      return { ok: true }
    } catch (e) {
      const msg =
        e instanceof ApiError && e.tag === "SessionBusyError"
          ? "会话仍在进行中，请稍后再回滚"
          : e instanceof Error
            ? e.message
            : String(e)
      console.warn("[revert] stage 失败", sessionID, msg)
      return { ok: false, error: msg }
    }
  }

  /** 撤销回滚暂存：恢复文件、清 session.revert */
  async unrevertSession(sessionID: string): Promise<{ ok: boolean; error?: string }> {
    const client = this.client
    if (!client) return { ok: false, error: "not connected" }
    const session = this.findSession(sessionID)
    if (!session) return { ok: false, error: "session not found" }
    try {
      // v2 三段式第二段：clear（204 无返回体——revert 状态本地清复合并）
      await client.revertClear(sessionID)
      this.clearLocalRevertStaging(sessionID)
      // 撤销即清输入框：空种子 = 清空草稿（官方 restore→promptSession.reset 语义）。
      // 仅当输入框正承载本地回填文本（种子已消费）时清空——跨客户端回滚/无文本
      // 回滚不得误清用户自输内容（cleared 事件路径共用同一判定）
      this.clearRevertDraftIfConsumed(sessionID)
      this.emit()
      return { ok: true }
    } catch (e) {
      const msg =
        e instanceof ApiError && e.tag === "SessionBusyError"
          ? "会话仍在进行中，请稍后再操作"
          : e instanceof Error
            ? e.message
            : String(e)
      console.warn("[revert] clear 失败", sessionID, msg)
      return { ok: false, error: msg }
    }
  }

  /** 回滚点 user 消息的文本（text parts 拼接）；无文本（附件/命令回显）返回 null */
  private userMessageText(sessionID: string, messageID: string): string | null {
    const msg = this.messagesBySession.get(sessionID)?.get(messageID)
    if (!msg || msg.info.role !== "user") return null
    const texts = (msg.parts.filter((p) => p.type === "text") as TextPart[])
      .map((p) => p.text)
      .filter((t) => t.trim().length > 0)
    return texts.length > 0 ? texts.join("\n") : null
  }

  /** 斜杠命令回显判定：subtask part 自包含（跨端可判）；text 展开型只有本端发送标记 */
  private isCommandEcho(sessionID: string, messageID: string): boolean {
    const msg = this.messagesBySession.get(sessionID)?.get(messageID)
    if (!msg || msg.info.role !== "user") return false
    if (msg.parts.some((p) => p.type === "subtask")) return true
    return this.commandEchoMessages.get(sessionID)?.has(messageID) ?? false
  }

  // ============ 斜杠命令 ============

  private commandsInFlight = new Map<string, Promise<void>>()

  /**
   * 命令回显标记（design-message-revert §3.3 修订，2026-09-01）：斜杠命令撤回一律
   * 不回填草稿。subtask part 消息自包含可判（含跨端）；text 展开型回显与普通消息
   * 无结构差异，只能记本端 sendCommand 后到达的首条真实 user 消息 id。展开模板
   * 非用户原文、参数不可还原（server 只持久化展开结果），回填是噪音
   */
  private commandEchoMessages = new Map<string, Set<string>>()
  /** 已发送命令、等待回显到达的会话（message.updated 到达即转记；POST 出结果、SSE 重连均清——重连后错过回显只经快照补载，标记已失效） */
  private commandEchoPending = new Set<string>()

  get commandsRefreshing(): boolean {
    return this.commandsInFlight.size > 0
  }

  /** 缓存是否可用（同目录且非空）——命令菜单数据源 */
  commandsFor(directory: string): CommandInfo[] {
    return this.commandCache.cacheDir === directory ? this.commandCache.commands : []
  }

  get commandsDegraded(): boolean {
    return this.commandCache.degraded
  }

  /**
   * 文件名搜索（design-file-reference §3.1，@ 浮层数据源）：失败返回 null
   * （浮层显示空态/加载态，不打扰输入）；结果为相对 directory 的路径。
   */
  async searchFiles(query: string, directory: string): Promise<string[] | null> {
    if (!this.client) return null
    try {
      return await this.client.findFiles(query, directory)
    } catch {
      return null
    }
  }

  /**
   * 拉取命令注册表（空响应防护见 command-cache.ts）。
   * - 同目录 in-flight 共享同一 Promise：发送前的强制重拉会**等待**在途
   *   请求完成再匹配，而非立即读旧缓存（保证"最新注册表"语义）；
   * - 在途结果跨越 teardown（断开/切 profile）时按 client 身份守卫丢弃，
   *   防旧 server 的命令写入新连接的缓存。
   */

  async refreshCommands(directory: string | null): Promise<void> {
    const client = this.client
    if (!client || !directory) return
    const existing = this.commandsInFlight.get(directory)
    if (existing) return existing
    let p!: Promise<void>
    p = (async () => {
      let result
      try {
        result = { ok: true as const, commands: await client.listCommands(directory) }
      } catch {
        result = { ok: false as const }
      }
      if (this.client !== client) return
      this.commandCache = applyCommandFetch(this.commandCache, directory, result)
      this.emit()
    })().finally(() => {
      // 身份比对：迟到的旧请求不得误删重连后同目录的新 in-flight 条目
      if (this.commandsInFlight.get(directory) === p) this.commandsInFlight.delete(directory)
    })
    this.commandsInFlight.set(directory, p)
    return p
  }

  /** 发送斜杠命令：乐观回显原始 `/cmd args`，真实 user 消息（subtask/展开文本）到达即清。
   *  附件随 files 携带（v2 {uri, name}，同 prompt 契约；design-session-attachments §2） */
  async sendCommand(
    sessionID: string,
    command: string,
    arguments_: string,
    refs?: FileRef[],
    attachments?: Attachment[],
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.client) return { ok: false, error: "not connected" }
    const session = this.findSession(sessionID)
    if (!session) return { ok: false, error: "session not found" }
    const text = arguments_ ? `/${command} ${arguments_}` : `/${command}`
    // 超限条目防御过滤（同 sendPrompt，design-session-attachments §2b）
    const safeRefs = (refs ?? []).filter((r) => !r.tooLarge)
    const safeAttachments = (attachments ?? []).filter((a) => !a.tooLarge)
    const optimistic: OptimisticMessage = {
      optimistic: true,
      localId: `opt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      text,
      createdAt: Date.now(),
      ...(safeRefs.length ? { refs: safeRefs } : {}),
      ...(safeAttachments.length ? { attachments: safeAttachments } : {}),
    }
    this.optimisticBySession.set(sessionID, [
      ...(this.optimisticBySession.get(sessionID) ?? []),
      optimistic,
    ])
    this.emit()
    // 回显标记：SSE inbox.enqueued 转记（正常路径在 POST await 期间消费，
    // M6c：v2 事件源从 message.updated 换 inbox.enqueued）
    this.commandEchoPending.add(sessionID)
    // 发送前捕获回滚清除目标（design-sse-event-surface 层 2）：命令回显在
    // await 期间经 inbox 链路落地（同步端点实测），事后按边界扫会误删——精确
    // 集合无此歧义
    const revertPurgeIds = this.cachedRevertTargets(sessionID)
    try {
      // 斜杠命令同样携带引用/附件（移动端 6R-C；v2 files 契约同 prompt）
      const files: Array<{ uri: string; name?: string }> = [
        ...safeRefs.map((r) => ({ uri: fileRefToFilePart(r).url, name: r.filename })),
        ...safeAttachments.map((a) => ({ uri: a.dataUrl, name: a.filename })),
      ]
      await this.client.sendCommand(
        sessionID,
        command,
        arguments_,
        files.length > 0 ? files : undefined,
      )
      // 回滚提交回执兜底（design-sse-event-surface 层 2）：斜杠命令同样走
      // server prompt、同样触发提交（prompt 前置 cleanup）——POST 成功即清
      if (revertPurgeIds) {
        this.clearLocalRevertStaging(sessionID)
        this.removeCachedMessages(sessionID, revertPurgeIds)
      }
      // 命令乐观消解（design-optimistic-id-anchor §4b 层 2b）：204 = 受理
      // 证据——subagent 命令的 handler 先建子会话后 return（此时必已创建，
      // 父会话零消息、无 inbox 事件可等）。只清 opt_ 无锚形状，锚条目不动。
      // 同步触发尾部重取（review 2026-10-12：REST 必通——204 本身即 REST
      // 成功；普通命令在 SSE 断线窗口的回显缺口从「等 60s 对账」缩到重取
      // RTT，subagent 命令扑空幂等；projector 晚于重取的残余由周期对账收敛）
      if (this.clearUnanchoredOptimistic(sessionID)) this.emit()
      if (this.messagesBySession.has(sessionID)) void this.refreshConversationTail(sessionID)
      this.clearFileRefs(sessionID)
      this.clearAttachments(sessionID)
      // 同步端点返回即执行完毕：回显已在 await 期间到达并转记；SSE 断线窗口内未
      // 到达的（重连对账才补）不补标——接受该边缘（回滚到它仅误回填展开文本）
      this.commandEchoPending.delete(sessionID)
      return { ok: true }
    } catch (e) {
      // 快速真错误（400/404/断网）无回显：清标记，防误标后续普通消息
      this.commandEchoPending.delete(sessionID)
      this.optimisticBySession.set(
        sessionID,
        (this.optimisticBySession.get(sessionID) ?? []).filter((o) => o.localId !== optimistic.localId),
      )
      this.emit()
      // 操作错误只落日志（2026-12-22 修订，design-layout §6）：错误经返回值
      // 交付（调用方草稿回填承担用户可见性）
      console.warn("[command] 执行失败", sessionID, e)
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  // ============ 待处理人机交互（授权/问题） ============

  /** 会话的问题卡（插入序排队） */
  questionsForSession(sessionID: string): PendingQuestion[] {
    return [...this.pendingQuestions.values()].filter((q) => q.sessionID === sessionID)
  }

  /**
   * 会话的 subagent 子会话待处理授权（design-subagent-status §D6）：子会话无
   * ChatView，其授权/问题请求路由到父会话展示与应答（reply 走 permission
   * 自带 sessionID/directory，路由不改应答路径）。取首个命中（map 容量小，
   * 并发多 subagent 同时请求是罕见的短窗口）
   */
  childPermissionFor(sessionID: string): PendingPermission | null {
    for (const p of this.pendingPermissions.values()) {
      if (this.findSession(p.sessionID)?.parentID === sessionID) return p
    }
    return null
  }

  /** 会话的 subagent 子会话问题卡（同 childPermissionFor 路由语义） */
  childQuestionsFor(sessionID: string): PendingQuestion[] {
    return [...this.pendingQuestions.values()].filter(
      (q) => this.findSession(q.sessionID)?.parentID === sessionID,
    )
  }

  /** 会话待处理数（自身权限 ≤1 + 问题 N + 子会话待处理——父会话指示器代收子会话的 waiting） */
  pendingCountFor(sessionID: string): number {
    return (
      (this.pendingPermissions.has(sessionID) ? 1 : 0) +
      this.questionsForSession(sessionID).length +
      (this.childPermissionFor(sessionID) ? 1 : 0) +
      this.childQuestionsFor(sessionID).length
    )
  }

  /**
   * 会话状态点投影（design-agent-status-indicator + design-error-message §3/§3.4 +
   * design-subagent-background D6）：waiting > error（retry 退避）> running > failed > idle。
   * 进行中/重试取**家族聚合**（自身 + 后代子会话）——后台任务运行时父会话点亮；
   * 终局 failed 仍是本会话自身判定（不受家族影响）。
   * waiting 显示时 busy 底层事实保留不覆写。
   * 终局是派生（无缓存/锁存）且双源（§3.4b）：消息在场 = 末条消息派生（idle 且
   * 末条为非中止错误的 assistant ⇒ failed）——新 run 天然自愈（user/新 assistant
   * 消息成为新末条），无事件清除路径的一致性风险；消息不在场（冷启动/未打开）=
   * 服务端 outcome=failed（列表快照自带）。家族 busy/retry 期间跳过派生
   * （进行中状态优先，也无终局语义）。
   */
  dotStateFor(sessionID: string): SessionDotState {
    // 后台 shell 运行中点亮（design-shell-background：不动 sessionActivity——
    // 会话树语义 + 输入锁口径零波及；shell 非树成员，仅投影层并入 busy）
    const activity = this.sessionActivity(sessionID)
    const shellRunning = (this.runningShellTasks.get(sessionID)?.length ?? 0) > 0
    const status = activity !== "idle" ? activity : shellRunning ? "busy" : "idle"
    // 未读只对顶层会话判定（design-unread-marker §4.5）：子代理完成由父会话 idle 承载
    const session = this.findSession(sessionID)
    let terminalError = false
    if (status === "idle") {
      const conv = this.messagesBySession.get(sessionID)
      if (conv) {
        // 消息在场：末条消息派生优先（本端亲历事实比元数据快照新——重跑成功后
        // 陈旧 outcome 不得误红；中止排除、新 run 自愈等 §3.4 语义全部保留）
        const msgs = [...conv.values()]
        terminalError = inferFailedFromMessages(msgs.sort(sortMessages).map((m) => m.info))
      } else {
        // 消息不在场（冷启动/未打开会话）：信服务端持久化的上次 run 终局（§3.4b，
        // 对齐 openbuilder design-session-error-status 2026-10-11 修订——列表
        // 自带，零额外请求）；interrupted = 用户主动中止，不计 failed
        terminalError = session?.outcome === "failed"
      }
    }
    const unread = !!session && !session.parentID && isSessionUnread(session)
    return sessionDotState(this.pendingCountFor(sessionID), status, terminalError, unread)
  }

  // ============ 未读 ack（design-unread-marker §4.2/§4.4） ============

  /** ack 单入口（emit 尾部调用）：当前激活 chat Tab 未读 ⇒ 标记已读。 */
  private maybeAckActiveSession() {
    const key = this.activeTabKey
    if (!key || !key.startsWith("chat:")) return
    this.maybeMarkViewed(key.slice(5))
  }

  /**
   * 标记已读：仅当「顶层会话 + 未读 + 有权威 idle + 尚未为该 idle 发过 ack」时
   * POST /view。发请求前记 `acknowledged` 防重复（同 TUI）。
   */
  private maybeMarkViewed(sessionID: string) {
    if (!this.client) return
    const session = this.findSession(sessionID)
    if (!session || session.parentID) return
    if (!isSessionUnread(session)) return
    const idle = session.time.idle
    if (idle === undefined) return
    if (this.acknowledged.get(sessionID) === idle) return
    if (this.ackTimers.has(sessionID)) return
    this.acknowledged.set(sessionID, idle)
    void this.postViewed(sessionID, idle)
  }

  /** POST /view + 乐观置 viewed；失败删记录并指数退避重试（基数 250ms、上限 5s）。 */
  private async postViewed(sessionID: string, idle: number) {
    const client = this.client
    if (!client) {
      this.acknowledged.delete(sessionID)
      return
    }
    try {
      await client.markSessionViewed(sessionID, idle)
      if (this.client !== client) return
      // 乐观置位走单调 max（§4.1 合并纪律）：点即时转灰，不等 session.viewed 回环
      this.applyViewedLocally(sessionID, idle)
      this.ackRetryAttempt.delete(sessionID)
      this.emit()
    } catch {
      if (this.client !== client) return
      if (this.acknowledged.get(sessionID) !== idle) return // 已被更新的 ack 取代
      this.acknowledged.delete(sessionID)
      const attempt = this.ackRetryAttempt.get(sessionID) ?? 0
      this.ackRetryAttempt.set(sessionID, attempt + 1)
      const delay = Math.min(250 * 2 ** attempt, 5000)
      const timer = setTimeout(() => {
        this.ackTimers.delete(sessionID)
        this.maybeMarkViewed(sessionID)
      }, delay)
      this.ackTimers.set(sessionID, timer)
    }
  }

  /** 本地单调置 viewed（map 内会话）；未加载会话跳过。调用方负责 emit。 */
  private applyViewedLocally(sessionID: string, idle: number) {
    const local = this.findSession(sessionID)
    if (!local) return
    const map = this.sessionsByProject.get(local.projectID)
    if (!map) return
    map.set(sessionID, { ...local, time: mergeMonotoneSessionTime(local.time, { ...local.time, viewed: idle }) })
    this.sessionRegistryVersion++
  }

  /** 撤销某会话的 ack 记录与退避定时器（收到 session.viewed）。 */
  private clearAck(sessionID: string) {
    this.acknowledged.delete(sessionID)
    this.ackRetryAttempt.delete(sessionID)
    const timer = this.ackTimers.get(sessionID)
    if (timer) {
      clearTimeout(timer)
      this.ackTimers.delete(sessionID)
    }
  }

  /** teardown / 切 profile：清空未读 ack 内存态与退避定时器。 */
  private clearUnreadAckState() {
    for (const timer of this.ackTimers.values()) clearTimeout(timer)
    this.ackTimers.clear()
    this.acknowledged.clear()
    this.ackRetryAttempt.clear()
    this.unreadRefetchInFlight.clear()
  }

  /**
   * 终态补拉（design-unread-marker §4.3）：`GET /api/session/:id` 取权威
   * `time.idle`/`viewed`，单调 max 落库（防在途快照回退）；失败静默（60s 对账兜底）。
   * 按 sessionID 在途去重。
   */
  private async refetchSessionMeta(sessionID: string) {
    const client = this.client
    if (!client || this.unreadRefetchInFlight.has(sessionID)) return
    this.unreadRefetchInFlight.add(sessionID)
    try {
      const info = await client.getSession(sessionID).catch(() => null)
      if (!info || this.client !== client) return
      const incoming = toInternalSession(info)
      const local = this.findSession(sessionID)
      if (!local) return
      const map = this.sessionsByProject.get(local.projectID)
      if (!map) return
      // 只取权威 idle/viewed（单调 max）——**不整对象覆盖**：终态动不了 title /
      // metadata / revert / updated，整覆盖会回退本端乐观的归档
      // （time.archived 官方 / metadata.archivedAt 私约回退，design-archive-official-api）
      // 或回滚暂存（在途补拉 RTT 内的竞态，review 2026-10-11）。
      const time = { ...local.time }
      const idle = incoming.time.idle
      if (idle !== undefined && (time.idle === undefined || idle > time.idle)) time.idle = idle
      const viewed = incoming.time.viewed
      if (viewed !== undefined && (time.viewed === undefined || viewed > time.viewed)) time.viewed = viewed
      map.set(sessionID, { ...local, time })
      this.sessionRegistryVersion++
      this.emit()
    } catch {
      // 失败静默（60s 对账兜底）——也兜住 fake client 未实现 getSession 的测试环境
    } finally {
      this.unreadRefetchInFlight.delete(sessionID)
    }
  }

  /**
   * 未知会话官方取消归档的回源落地（design-archive-official-api §4）：
   * `session.unarchived` 到达但本地无该会话（快照未到的冷启动竞态窗口）——
   * GET 权威 info 经 applySessionEvent 加回（当前作用域时按 §17 被动补开）。
   * 权威目录与信封目录不一致（session.moved 边缘）丢弃——不绕闸门建未打开
   * 目录的会话。失败静默（60s 对账兜底）；断连/切 profile 丢弃（client 比对）。
   */
  private async refetchUnarchivedSession(sessionID: string, directory: string) {
    const client = this.client
    if (!client) return
    const info = await client.getSession(sessionID).catch(() => null)
    if (!info || this.client !== client || !this.isOpenedDirectory(directory)) return
    const internal = toInternalSession(info)
    if (internal.directory !== directory) return
    this.applySessionEvent(internal, directory)
    this.emit()
  }

  /**
   * 目录级 pending 回填：成功目录权威合并（失败目录跳过、保留本地）。
   * 触发：冷启动 connect / 开项目 / 切工作区；SSE 重连走 reconciler 的
   * onPendingSnapshot（同一合并函数）。
   */
  private async backfillPending() {
    const client = this.client
    if (!client) return
    const dirs = this.openedDirectories()
    let changed = false
    await runLimited(dirs, 3, async (dir) => {
      // 两类别串行：每任务在途 ≤1 条，并发上限 3（预算克制，与 reconciler 的
      // 逐目录串行同答案——SSE 常驻 5 条后 REST 池仅 ~1 空闲）。
      const permissions = await client.listPendingPermissionRequests(dir).catch(() => null)
      const questions = await client.listPendingForms(dir).catch(() => null)
      // 在途闸门（同 applySessionsSnapshot）：disconnect/切 profile 后丢弃旧连接的
      // 迟到结果，防止写回已清空的 map；目录已出打开集合（关项目/删 worktree）同理
      if (this.client !== client || !this.openedDirectories().includes(dir)) return
      // 各类别独立合并；null = 失败保留本地（同 reconcile 路径）
      changed =
        mergePendingSnapshot(
          this.pendingPermissions,
          this.pendingQuestions,
          dir,
          permissions,
          questions,
        ) || changed
    })
    if (changed) this.emit()
  }

  /** 卸载会话的全部 pending（会话删除时；归档不卸载——server 侧仍待处理，同移动端） */
  private dropPendingForSession(sessionID: string) {
    this.pendingPermissions.delete(sessionID)
    for (const q of this.questionsForSession(sessionID)) this.pendingQuestions.delete(q.id)
  }

  /** 卸载一组目录的 pending（关项目/删 worktree：目录失去订阅通道） */
  private dropPendingForDirectories(dirs: string[]) {
    const set = new Set(dirs)
    for (const [sid, p] of [...this.pendingPermissions]) {
      if (set.has(p.directory)) this.pendingPermissions.delete(sid)
    }
    for (const [qid, q] of [...this.pendingQuestions]) {
      if (set.has(q.directory)) this.pendingQuestions.delete(qid)
    }
  }

  /**
   * 回复权限卡（v2：POST /api/session/:id/permission/:requestID/reply，M6a）。
   * 200 = 成功；404 = 已被其他端处理（静默移除，同移动端决策 3）；
   * 其他错误保留卡片由 UI 提示。
   */
  async respondPermission(
    sessionID: string,
    response: "once" | "always" | "reject",
  ): Promise<{ ok: boolean; error?: string }> {
    const client = this.client
    const p = this.pendingPermissions.get(sessionID)
    if (!client || !p) return { ok: false, error: "no pending permission" }
    try {
      await client.respondPermission(sessionID, p.id, response)
      // 按 id 守卫移除（移动端 removeWhere(p.id == pid) 教训）：in-flight 期间他端
      // 应答 + agent 立即发出同会话新卡会落入同 key，无条件 delete 会误删新卡
      if (this.pendingPermissions.get(sessionID)?.id === p.id) {
        this.pendingPermissions.delete(sessionID)
      }
      this.emit()
      return { ok: true }
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        if (this.pendingPermissions.get(sessionID)?.id === p.id) {
          this.pendingPermissions.delete(sessionID)
        }
        this.emit()
        return { ok: true }
      }
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  /** 回答表单卡（v2：POST /api/session/:id/form/:formID/reply，M6a）。
   *  input 按字段下标携带 UI 原始输入，answer 构造见 buildFormAnswer；404 语义同上 */
  async replyQuestion(
    questionID: string,
    input: Record<number, PendingFieldInput>,
  ): Promise<{ ok: boolean; error?: string }> {
    const client = this.client
    const q = this.pendingQuestions.get(questionID)
    if (!client || !q) return { ok: false, error: "no pending question" }
    try {
      await client.replyForm(q.sessionID, q.id, buildFormAnswer(q, input))
      this.pendingQuestions.delete(questionID)
      this.emit()
      return { ok: true }
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        this.pendingQuestions.delete(questionID)
        this.emit()
        return { ok: true }
      }
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  /** 取消表单卡（v2：DELETE /api/session/:id/form/:formID，M6a）；404 语义同上 */
  async rejectQuestion(questionID: string): Promise<{ ok: boolean; error?: string }> {
    const client = this.client
    const q = this.pendingQuestions.get(questionID)
    if (!client || !q) return { ok: false, error: "no pending question" }
    try {
      await client.cancelForm(q.sessionID, q.id)
      this.pendingQuestions.delete(questionID)
      this.emit()
      return { ok: true }
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        this.pendingQuestions.delete(questionID)
        this.emit()
        return { ok: true }
      }
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  // ============ agent/模型目录与切换（design-agent-model-switch）===========

  /** 当前 profile 的默认值（只读快照）。 */
  defaultsFor(): ModelDefaults {
    return getDefaults(this.defaults, this.profileKey())
  }

  /** 写入默认值并持久化（设置对话框 / 引导页工具条 / 会话内手动切换隐式写入共用）。 */
  async setModelDefaults(patch: ModelDefaults): Promise<void> {
    const next = setDefaults(this.defaults, this.profileKey(), patch)
    if (next === this.defaults) return
    this.defaults = next
    await window.desktop.storeSet("model.defaults", this.defaults).catch(() => {})
    this.emit()
  }

  // ---- 模型开关（design-model-list，spec-v0.4 #4 增补）----

  /** 当前 profile 的模型关闭集（只读快照，profile 级例外集）。 */
  disabledModelsFor(): DisabledModels {
    return this.disabledModels[this.profileKey()] ?? {}
  }

  /** 设置模型开关并持久化（「模型」页签行开关）：关闭的模型从选择列表消失
   *  （picker / 生效默认解析过滤，D-ML-4；已是当前会话模型的不受影响，D-ML-3）。 */
  async setModelDisabled(providerID: string, id: string, disabled: boolean): Promise<void> {
    const next = setDisabledModels(this.disabledModels, this.profileKey(), providerID, [id], disabled)
    if (next === this.disabledModels) return
    this.disabledModels = next
    await window.desktop.storeSet("models.disabled", this.disabledModels).catch(() => {})
    this.emit()
  }

  /** 批量设置某 provider 的模型开关（「模型」页签组级「全部开启/关闭」）：
   *  与单模型开关同一纯函数写路径（单次落盘/emit）；开启只移除传入 id，
   *  其他目录/陈旧条目保留（design-model-list §3）。 */
  async setProviderModelsDisabled(
    providerID: string,
    ids: string[],
    disabled: boolean,
  ): Promise<void> {
    const next = setDisabledModels(
      this.disabledModels,
      this.profileKey(),
      providerID,
      ids,
      disabled,
    )
    if (next === this.disabledModels) return
    this.disabledModels = next
    await window.desktop.storeSet("models.disabled", this.disabledModels).catch(() => {})
    this.emit()
  }

  /**
   * 目录级 agent/模型缓存（SWR）：命中即返回缓存，未命中返回空 catalog，
   * 同时触发后台拉取（in-flight 去重 + client 身份守卫）。
   * popover 打开时再调一次以刷新（后台覆盖，失败保留缓存）。
   */
  modelCatalogFor(directory: string): ModelCatalog {
    return this.modelCatalogs.get(directory) ?? emptyCatalog
  }

  refreshModelCatalog(directory: string | null): Promise<void> {
    const client = this.client
    if (!client || !directory) return Promise.resolve()
    const existing = this.modelCatalogLoading.get(directory)
    if (existing) return existing
    let p!: Promise<void>
    p = (async () => {
      let agents: AgentInfo[] | null = null
      let models: V2ModelInfo[] | null = null
      try {
        ;[agents, models] = await Promise.all([
          client.listAgents(directory).catch(() => null),
          client.listModels(directory).catch(() => null),
        ])
      } catch {
        // 两个请求均保留 null（失败即按失败处理）
      }
      // client 身份守卫：迟到于 teardown 的旧 fetch 不写新连接
      if (this.client !== client) return
      const prev = this.modelCatalogs.get(directory)
      if (agents === null && models === null) {
        // 失败保留好缓存（设计错误表"目录加载失败"）；
        // 完全失败且无缓存 → 记入失败态，工具条显示重试
        if (!prev) this.modelCatalogFailed.add(directory)
      } else {
        this.modelCatalogFailed.delete(directory)
        // 按数据源分别保留：单源失败不覆盖该源的好缓存
        const catalog: ModelCatalog = {
          agents: agents !== null ? parseAgents(agents) : (prev?.agents ?? []),
          models: models !== null ? parseModelsV2(models) : (prev?.models ?? []),
        }
        this.modelCatalogs.set(directory, catalog)
      }
      this.emit()
    })().finally(() => {
      if (this.modelCatalogLoading.get(directory) === p) this.modelCatalogLoading.delete(directory)
    })
    this.modelCatalogLoading.set(directory, p)
    return p
  }

  /** 目录是否处于"加载失败且无缓存"态——工具条重试入口的判断依据。 */
  modelCatalogFailedFor(directory: string): boolean {
    return this.modelCatalogFailed.has(directory)
  }

  /** 拉取目录数据（首次挂载工具条用：缓存命中、models 非空且非失败态才跳过）。
   * models 空的缓存视为未就绪、须重拉：refreshModelCatalog 单侧失败（listAgents
   * 成功 / listModels 失败）会缓存空 models 目录——旧逻辑 has() 即跳过，空列表
   * 就此锁死，createSession 的显式默认校验与首项回退全部失效（2026-10-07 新建
   * worktree 首条消息必败根因）。重拉有 in-flight 去重，失败不风暴。 */
  async ensureModelCatalog(directory: string): Promise<void> {
    const cached = this.modelCatalogs.get(directory)
    if (cached && cached.models.length > 0 && !this.modelCatalogFailed.has(directory)) return
    await this.refreshModelCatalog(directory)
  }

  /** 切换会话 agent（v2 client，M6a）：POST 204 → 乐观写本地记录；失败不改本地。 */
  async switchSessionAgent(sessionID: string, agent: string): Promise<boolean> {
    const client = this.client
    if (!client) return false
    try {
      await client.switchAgent(sessionID, agent)
      this.patchSessionAgent(sessionID, agent)
      return true
    } catch (e) {
      console.warn("[model-switch] agent 切换失败", sessionID, agent, e)
      return false
    }
  }

  /**
   * 切换会话 model（v2 client，M6a）：POST 204 → 乐观写本地记录。
   * variant 携带规则（carriedVariant）：切到另一模型时同名 variant 沿用，否则省略。
   * 隐式默认（D-AM-4 修订）：手动切换即最后一次选择 → 成功后同步写全局默认值。
   */
  async switchSessionModel(
    sessionID: string,
    providerID: string,
    id: string,
    variant?: string,
  ): Promise<boolean> {
    const client = this.client
    if (!client) return false
    const session = this.findSession(sessionID)
    // 切模型时若未显式传 variant，按携带规则推导（仅当新模型有同名 variant 才沿用）
    let model: ModelRef
    let carryVariant = variant
    if (carryVariant === undefined && session) {
      const catalog = this.modelCatalogFor(session.directory)
      const target = findModel(catalog.models, providerID, id)
      if (target) carryVariant = carriedVariant(session.model?.variant, target)
    }
    if (carryVariant) model = { id, providerID, variant: carryVariant }
    else model = { id, providerID }
    try {
      await client.switchModel(sessionID, model)
      this.patchSessionModel(sessionID, model)
      await this.setModelDefaults({ model })
      return true
    } catch (e) {
      console.warn("[model-switch] model 切换失败", sessionID, model, e)
      return false
    }
  }

  /**
   * 切换会话思考强度（variant）。variant=undefined 表示「默认」（省略字段清掉已设值）。
   * 隐式默认（D-AM-4 修订）：同 switchSessionModel，成功后同步写全局默认值。
   */
  async switchSessionVariant(
    sessionID: string,
    providerID: string,
    id: string,
    variant: string | undefined,
  ): Promise<boolean> {
    const client = this.client
    if (!client) return false
    const model: ModelRef = variant ? { id, providerID, variant } : { id, providerID }
    try {
      await client.switchModel(sessionID, model)
      this.patchSessionModel(sessionID, model)
      await this.setModelDefaults({ model })
      return true
    } catch (e) {
      console.warn("[model-switch] variant 切换失败", sessionID, model, e)
      return false
    }
  }

  /**
   * 乐观/事件补丁共用的写路径（幂等）：更新 sessionsByProject 中该会话的 agent 字段。
   * 闸门同 session.updated：会话须仍存在（关项目/删会话的迟到事件/迟到写直接丢弃）。
   */
  private patchSessionAgent(sessionID: string, agent: string) {
    const session = this.findSession(sessionID)
    if (!session) return
    if (session.agent === agent) return
    const updated: Session = { ...session, agent }
    this.mergeSessionUpdate(updated)
  }

  private patchSessionModel(sessionID: string, model: ModelRef) {
    const session = this.findSession(sessionID)
    if (!session) return
    const prevModel = session.model
    if (
      prevModel &&
      prevModel.id === model.id &&
      prevModel.providerID === model.providerID &&
      prevModel.variant === model.variant
    )
      return
    const updated: Session = { ...session, model }
    this.mergeSessionUpdate(updated)
  }

  /** 将更新后的 session 合并回 sessionsByProject 并触发 emit（与 session.updated 事件同路径）。 */
  private mergeSessionUpdate(updated: Session) {
    const map = this.sessionsByProject.get(updated.projectID)
    if (map) map.set(updated.id, updated)
    this.emit()
  }

  // ============ Tab ============

  /** 打开 chat Tab = 取消归档（与"关闭 Tab = 归档"对称；D1 双源识别） */
  openChatTab(session: Session) {
    if (isArchivedSession(session)) {
      void this.unarchiveSession(session.id).then(() => {
        // 归档事件/响应到达后 Tab 标题等状态自然刷新
      })
    }
    const key = `chat:${session.id}`
    const existing = this.tabs.find((t) => t.key === key)
    if (!existing) {
      this.tabs.push({
        kind: "chat",
        key,
        projectId: session.projectID,
        title: session.title || session.slug || "",
        directory: session.directory,
      })
    } else {
      existing.title = session.title || session.slug || ""
    }
    this.activeTabKey = key
    // Tab 记忆同步（§5 挂点）：新 Tab 追加尾部 + active 更新
    if (session.directory) this.syncScopeMemory(session.directory)
    // 任意 kind 最后激活记录（design-tab-state-memory §2.1 挂点：开即激活）
    this.recordScopeActive(session.directory, key)
    this.emit()
  }

  /** file Tab 作用域化（§18）：directory = 打开时作用域；复用已开同路径 Tab 时
   *  归属当前作用域（directory + projectId 一并更新，使关项目/关 global entry 的
   *  projectId 守卫可靠——双行目录下同文件可从两个作用域打开，显式重开 = 要在当前作用域看） */
  openFileTab(absolutePath: string, revealLine?: number, opts?: { remountView?: boolean }) {
    const key = `file:${absolutePath}`
    const existing = this.tabs.find((t) => t.key === key)
    if (!existing) {
      const name = absolutePath.split("/").pop() ?? absolutePath
      this.tabs.push({
        kind: "file",
        key,
        projectId: this.currentProject?.id ?? "",
        title: name,
        directory: this.scopeDirectory(),
        revealLine,
      })
      void this.loadFileContent(absolutePath)
    } else {
      existing.directory = this.scopeDirectory()
      existing.projectId = this.currentProject?.id ?? ""
      // 从 diff 跳转携带 revealLine 时更新锚定行（重新激活后 FileView 消费）；
      // undefined = 无锚点（侧栏/关闭栈恢复等），清除残留避免过时行号强制源码模式
      existing.revealLine = revealLine
      // 显式打开意图（文件树「预览」）：已开 Tab 递增重挂载序号——FileView 的
      // mode 是挂载期一次性初始化，激活中覆写 store 模式吸收不到，key 变更强制
      // 重挂载重读（design-html-preview §3.4）
      if (opts?.remountView) existing.viewSeq = (existing.viewSeq ?? 0) + 1
    }
    this.activeTabKey = key
    // 任意 kind 最后激活记录（design-tab-state-memory §2.1 挂点：开即激活；
    // 复用已开 Tab 时 directory 已归属当前作用域，与之同步记录）
    this.recordScopeActive(this.scopeDirectory(), key)
    this.emit()
  }

  /** file Tab 行锚定一次性消费（FileView 挂载/锚点更新后调用清残留）：
   *  锚定行是「从 diff 跳转」的瞬时意图，常驻 TabEntity 会让切 Tab 往返被
   *  过时行号反复强制源码模式（FileView 模式初始化）+ 重滚锚定行（CodeView），
   *  压掉 store 保存的浏览模式（design-tab-state-memory §2.2） */
  consumeFileReveal(absolutePath: string) {
    const tab = this.tabs.find((t) => t.key === `file:${absolutePath}`)
    if (!tab || tab.revealLine == null) return
    tab.revealLine = undefined
    this.emit()
  }

  // ============ 终端 Tab（design-terminal-tab） ============

  /** pty 运行时读（TerminalView 挂载判断已退出态；无条目 = 全新） */
  ptyRuntimeFor(
    ptyID: string,
  ): { exited: boolean; disconnected: boolean; title: string; attached?: boolean; buffer?: string } | null {
    return this.ptyRuntimes.get(ptyID) ?? null
  }

  /**
   * 首次 attach 标记（回放幽灵应答闸门首连豁免，design-terminal-tab §1.2b）：
   * WS 首次建连即置 true。此后重挂载/重连的回放是历史查询语境，闸门武装；
   * 全新 pty 首连的回放是 fish 活查询（fish 等应答），闸门不武装。无 UI
   * 派生不 emit。
   */
  markPtyAttached(ptyID: string) {
    const rt = this.ptyRuntimes.get(ptyID)
    if (rt && !rt.exited) rt.attached = true
  }

  /** 自然退出标记（WS close code 1000/4404、token 404；emit 驱动叠加态渲染） */
  markPtyExited(ptyID: string) {
    const rt = this.ptyRuntimes.get(ptyID)
    if (rt && !rt.exited) {
      rt.exited = true
      this.emit()
    }
  }

  /**
   * 断连标记（§1.2a）：异常断开进入退避重连置 true、重连成功（WS onopen）置
   * false。无 UI 派生不 emit——唯一消费方 closeTabInteractive 的关闭确认
   * 判定：断连态关 Tab 免二次确认（连接已不可用，确认无意义）。
   */
  markPtyDisconnected(ptyID: string, disconnected: boolean) {
    const rt = this.ptyRuntimes.get(ptyID)
    if (rt && !rt.exited) rt.disconnected = disconnected
  }

  /**
   * 缓存已退出 pty 的序列化输出（TerminalView 卸载前调用）。
   * 重挂载时 TerminalView 读此还原 buffer（不建 WS——server attach 抛 ExitedError）。
   */
  cachePtyBuffer(ptyID: string, buffer: string) {
    const rt = this.ptyRuntimes.get(ptyID)
    // 空串不覆盖：重挂载后切走的 serialize 可能返回空（fit/resize 时序），
    // 覆盖会丢失首次缓存的好内容
    if (rt && rt.exited && buffer) rt.buffer = buffer
  }

  /**
   * 新建终端 Tab：command 省略——server 走 Shell.preferred($SHELL)，与
   * server 进程的默认登录 shell 一致（如 fish）；cwd = 当前作用域目录；Tab
   * 归作用域（directory 过滤通用）。失败落 console.warn 日志（2026-12-22 修订：
   * 操作错误不进 connectionError，见 design-layout 状态行；引导页按钮不额外提示）。
   *
   * command 省略 = server 用默认 $SHELL（v2 无 /pty/shells 端点；
   * shell 选择器留待将来按 /api/config/shell 另行设计）。
   */
  async openTerminalTab(): Promise<boolean> {
    if (!this.client || !this.scopeDirectory()) {
      console.warn("[terminal] 无法创建：未连接或无作用域")
      return false
    }
    // 入口同步捕获（M1）：await 期间作用域可能已切走——directory/projectId 用
    // 捕获值（Tab 归属创建时作用域），激活只在仍在该作用域时抢；client 同步捕获
    // （显示环境 IPC 的 await 会放大窗口：teardown 置 null 后 this.client.createPty
    // 抛 TypeError 落 catch 变晦涩错误日志——review 2026-09-11）
    const client = this.client
    const directory = this.scopeDirectory()
    const projectId = this.currentProject?.id ?? ""
    try {
      const pty = await client.createPty(directory, {
        cwd: directory,
        env: await this.ptyDisplayEnvForServer(),
      })
      this.ptyRuntimes.set(pty.id, { exited: false, disconnected: false, title: pty.title ?? "terminal", attached: false })
      const key = `terminal:${pty.id}`
      this.tabs.push({
        kind: "terminal",
        key,
        projectId,
        title: pty.title ?? "terminal",
        directory,
      })
      // 在途切走作用域：Tab 照开（归 directory 作用域）但不抢激活、不记 scopeActive
      if (this.scopeDirectory() === directory) {
        this.activeTabKey = key
        this.recordScopeActive(directory, key)
      } else {
        // 不经 recordScopeActive 的路径补挂（design-tab-session-restore §5）
        this.persistTabSession()
      }
      this.emit()
      return true
    } catch (e) {
      console.warn("[terminal] createPty 失败", directory, e)
      return false
    }
  }

  /**
   * pty 显示环境注入（design-terminal-tab §1.1 显示环境注入，2026-09-11）：
   * server 侧 pty 完全继承 server 进程 env，server 若自非图形上下文启动
   * （实证：systemd user 服务先于图形会话变量导入，快照缺 DISPLAY/
   * WAYLAND_DISPLAY），终端内 GUI 程序（smerge 等）静默失败开不了窗。
   * Electron 主进程必在图形会话内——取其 env 白名单切片随 createPty
   * body.env 回填（server 合并序 payload env 优先，core pty.ts）。
   * **仅回环 server 注入**：远程 attach 的 DISPLAY 语义属远端（如 ssh -X
   * 转发 localhost:10.0），本地值覆盖反而破坏远端 GUI 启动。
   * IPC 失败/空切片 = undefined（不注入，保持现行为，终端创建不受阻）。
   */
  private async ptyDisplayEnvForServer(): Promise<Record<string, string> | undefined> {
    if (!isLoopbackBaseUrl(this.baseUrl)) return undefined
    try {
      const env = await window.desktop.ptyDisplayEnv?.()
      return env && Object.keys(env).length > 0 ? env : undefined
    } catch {
      return undefined
    }
  }

  /**
   * WS 连接 URL 组装（design-terminal-tab §1.2；v2 契约 M6b 活体核对）：
   * connect-token（POST + 专用头）→
   * ws://…/api/pty/{id}/connect?ticket=&location[directory]=&cursor=。cursor
   * 省略 = 全量回放（重挂载全新 Terminal 的语义）；携带 = 断线重连增量续传
   * （server 只回放 cursor 之后的输出，0x00 控制帧回新锚点 {cursor:N}——JSON）。
   * 返回三态：{url} 组装成功；{gone:true} = token 请求 404（pty 已不在
   * server——PtyNotFoundError，调用方应标终态不再重试）；null = 瞬态失败
   * （网络/未连接/无 Tab directory，可退避重试）。
   * close 分流（v2 实测）：1000 = live 内自然退出（exit/Ctrl+D）；4404
   * "session exited" = 连接时 pty 已退出——terminal-view 的既有分流不变。
   */
  async ptyConnectUrl(
    ptyID: string,
    cursor?: number,
  ): Promise<{ url: string } | { gone: true } | null> {
    if (!this.client) return null
    const directory = this.tabs.find((t) => t.key === `terminal:${ptyID}`)?.directory
    if (!directory) return null
    try {
      const ticket = await this.client.ptyConnectToken(ptyID, directory)
      const qs = new URLSearchParams({ ticket: ticket.ticket, "location[directory]": directory })
      if (cursor !== undefined) qs.set("cursor", String(cursor))
      return {
        url: `${this.client.ptyWsOrigin()}/api/pty/${encodeURIComponent(ptyID)}/connect?${qs.toString()}`,
      }
    } catch (e) {
      if (e instanceof ApiError && e.kind === "not-found") return { gone: true }
      return null
    }
  }

  /** pty resize 上报（TerminalView 节流调用；失败静默——尺寸下次再同步） */
  reportPtySize(ptyID: string, rows: number, cols: number) {
    if (!this.client) return
    const directory = this.tabs.find((t) => t.key === `terminal:${ptyID}`)?.directory
    if (!directory) return
    void this.client.updatePtySize(ptyID, directory, { rows, cols }).catch(() => {})
  }

  /**
   * 关终端 Tab = 杀 pty（design-terminal-tab §1.1）：DELETE（404 = 已退出被
   * 路由回收，视为成功）；入关闭栈（Ctrl+Shift+T 恢复 = 原目录新建）。
   */
  async closeTerminalTab(ptyID: string): Promise<void> {
    const key = `terminal:${ptyID}`
    const tab = this.tabs.find((t) => t.key === key)
    const directory = tab?.directory
    if (this.client && directory && !this.ptyRuntimes.get(ptyID)?.exited) {
      try {
        await this.client.deletePty(ptyID, directory)
      } catch {
        // 404（已退出）/ 网络失败：本地 Tab 照关（server 侧孤儿由其自身回收）
      }
    }
    this.ptyRuntimes.delete(ptyID)
    this.closeTab(key, { pushClosed: true })
  }

  /** 目录卸载（关项目/删工作区/teardown）时杀该目录运行中 pty（fire-and-forget，防孤儿）。
   *  预杀后**置 exited 而非删条目**（§3.5 评审修订）：条目保留使三处消费方都走
   *  「已退出跳过 DELETE」的既有状态判定——① unload 处的二次 kill 不重发；
   *  ② WS close 1000 自动关 Tab（closeTerminalTab 守卫 `!exited`）不重发——
   *  若删条目，「缺失」会被守卫误判为「存活」而重发 deletePty；removeWorkspace
   *  预杀后 Tab 仍在（unload 才关），server 杀 pty 回 1000 触发自动关 Tab，
   *  晚于 DELETE worktree 即打中死目录（deletePty 带 location，一发一行，
   *  ref §3.4）；③ 条目由 closeTab 的 terminal 钩子兜底删除（unload 关 Tab
   *  即清，无泄漏） */
  private killPtyInDirectory(directory: string) {
    if (!this.client) return
    // 死目录不发 deletePty（todo-error-body-tag #3）：带 location 的清理请求落在
    // 死目录上 = 确定性兜底建档（§3.5 兜底注的偶发燃料——server 侧孤儿 pty 由
    // 其重启回收，代价远小于伪项目行）。本端删除窗口不受影响：recentlyDeleted
    // 在 DELETE 成功后才登记，removeWorkspace 预杀时目录仍存活（§3.5 顺序契约）
    const dead = this.isRecentlyDeleted(directory)
    for (const tab of this.tabs) {
      if (tab.kind !== "terminal" || tab.directory !== directory) continue
      const id = tab.key.slice("terminal:".length)
      const rt = this.ptyRuntimes.get(id)
      if (rt && !rt.exited) {
        if (!dead) void this.client.deletePty(id, directory).catch(() => {})
        rt.exited = true
      }
    }
  }

  // ============ 浏览器 Tab（design-browser-tab） ============

  /** 文件 Tab 的 PDF 视图注册（design-pdf-preview：懒建后挂 Tab key，关 Tab 统一
   *  dispose）。注册即跑一次显隐协调——main 侧新建 view 默认可见，若此时有
   *  浮层/Tab 已切走而注册不 emit，sync 的 effect 依赖不会触发，视图会绘制在
   *  浮层之上（评审 M1） */
  registerFileTabView(tabKey: string, viewId: number) {
    this.browserViewIds.set(tabKey, viewId)
    this.syncBrowserViewVisibility()
  }

  /** 视图状态事件入口（main 推送；tab 标题取页面 title——仅浏览器 Tab，
   *  PDF 文件 Tab 标题恒文件名，不被 PDFium 的 title 覆写，评审 N3） */
  applyBrowserState(state: BrowserViewState) {
    const prev = this.browserStates.get(state.viewId)
    // 空 url 推送不回退已知 url/title（2026-09-15 重启恢复卡死修复）：agg.url 只在
    // did-navigate/did-fail-load 落值，首次导航在途（did-start-loading）与失败后它恒 ""，
    // 整包覆写会把恢复种入的 url/title 清成空——Tab 闪落 untitled、地址栏变空白，
    // 且恢复段收尾的会话派生把磁盘 url 字段抹掉（下次重启无地址可恢复）。保留
    // 上一份非空值，did-navigate/失败回填到达即接管
    if (!state.url && prev?.url) state = { ...state, url: prev.url, title: state.title || prev.title }
    this.browserStates.set(state.viewId, state)
    let sessionDirty = false
    for (const [key, viewId] of this.browserViewIds) {
      if (viewId === state.viewId) {
        const tab = this.tabs.find((t) => t.key === key)
        if (tab && tab.kind === "browser") {
          const nextTitle = state.title || state.url
          // 会话层落盘判定（design-tab-session-restore §5）：当前页 URL/标题变更跟随
          // （恢复时导航到当前页）；loading 等瞬态不触发。空 URL 推送不算变更——
          // 新建/恢复视图首导航前 did-start-loading 的 agg.url 恒 ""，此刻派生会把
          // 刚持久化的 url 字段丢掉（review 二轮 2026-09-03）；后续 did-navigate /
          // did-stop-loading 携带真实 URL 再落盘
          sessionDirty = !!state.url && (prev?.url !== state.url || tab.title !== nextTitle)
          tab.title = nextTitle
        }
        break
      }
    }
    this.emit()
    // url 变化重跑显隐协调（2026-09-18）：欢迎页边界（about:blank ↔ 真实 URL）
    // 翻转时原生视图须随之显/隐——loading 等瞬态不触发
    if (prev?.url !== state.url) this.syncBrowserViewVisibility()
    if (sessionDirty) this.persistTabSession()
  }

  browserViewIdFor(tabKey: string): number | null {
    return this.browserViewIds.get(tabKey) ?? null
  }

  /**
   * 打开（或复用）浏览器 Tab：key = 初始 URL（稳定标识）；Electron 不可用
   * （browser shim，view-create 返回 -1）时返回 false——.html 点击回退文件 Tab。
   */
  /** openBrowserTab 在途去重（评审 M2）：IPC 往返窗口内重复调用只建一个 view */
  private browserOpenInFlight = new Map<string, Promise<boolean>>()

  async openBrowserTab(url: string): Promise<boolean> {
    const key = `browser:${url}`
    const inFlight = this.browserOpenInFlight.get(key)
    if (inFlight) return inFlight
    const p = this.doOpenBrowserTab(key, url).finally(() => this.browserOpenInFlight.delete(key))
    this.browserOpenInFlight.set(key, p)
    return p
  }

  /** 新开空白浏览器 Tab 的序号（键唯一性：跨重启与恢复的 browser:new:N 条目共存） */
  private browserNewTabSeq = 0

  /** 新开浏览器 Tab 待聚焦地址栏的键（2026-09-18）：仅 doOpenBrowserTab 新建路径
   *  登记（复用既有 Tab = 切换语义、恢复路径不登记）——**单槽**（连开后开覆写先
   *  开，Ctrl+3 连按只留最后一个）；BrowserTabView 挂载一次性消费；激活移出待
   *  聚焦 Tab 即作废（invalidateBrowserOpenFocusUnless），防"新开后未及挂载即被
   *  顶替、首次切入误抢焦点"（review 2026-09-18） */
  private browserOpenFocusKey: string | null = null

  /** 消费"新开 Tab 聚焦地址栏"标记：仅新建 Tab 首次挂载返回 true（之后/切换 false） */
  consumeBrowserOpenFocus(tabKey: string): boolean {
    if (this.browserOpenFocusKey !== tabKey) return false
    this.browserOpenFocusKey = null
    return true
  }

  /** 待聚焦标记闸门（Workspace 激活变化时调用）：激活非待聚焦 Tab 即作废——
   *  正常新开流中子组件挂载先于父 effect 消费标记，闸门空转不误伤 */
  invalidateBrowserOpenFocusUnless(activeKey: string | null): void {
    if (this.browserOpenFocusKey !== null && this.browserOpenFocusKey !== activeKey) {
      this.browserOpenFocusKey = null
    }
  }

  /**
   * 新开空白浏览器 Tab（引导页磁贴 / Ctrl+3 入口）：每次调用新开一个，**不经
   * URL 键去重**——openBrowserTab 的复用语义只适用于"打开指定地址"（文件树
   * .html / 关闭栈按 URL 重开）；新开入口键 = `browser:new:N`（唯一），URL 态
   * = about:blank，持久化时 url 恒 ≠ 键内标识 → url 字段必落盘，重启恢复按它
   * 导航（2026-09-15 修订：原入口复用 browser:about:blank 键，开过一次后再按
   * 磁贴/快捷键只会切回旧 Tab，无法开第二个网页 Tab）
   */
  async openNewBrowserTab(): Promise<boolean> {
    let key = ""
    do {
      key = `browser:new:${++this.browserNewTabSeq}`
    } while (this.tabs.some((t) => t.key === key))
    return this.doOpenBrowserTab(key, "about:blank")
  }

  private async doOpenBrowserTab(key: string, url: string): Promise<boolean> {
    const existing = this.tabs.find((t) => t.key === key)
    if (existing) {
      if (existing.directory !== this.scopeDirectory()) {
        existing.directory = this.scopeDirectory()
        existing.projectId = this.currentProject?.id ?? ""
      }
      this.activeTabKey = key
      this.recordScopeActive(this.scopeDirectory(), key)
      this.emit()
      return true
    }
    const viewId = await window.desktop.browserViewCreate()
    if (viewId == null || viewId < 0) return false
    // await 后撞键复查（TOCTOU，review 三轮 2026-09-15）：恢复段逐条 await create 后
    // 才 push Tab，窗口内 openNewBrowserTab/openBrowserTab 可铸出同键（重复 React
    // key + browserViewIds 覆盖致 view 泄漏）——撞键弃新 view 激活既有 Tab（不重指
    // directory：竞态对面是恢复中的 Tab，归属自己的目录）
    if (this.tabs.some((t) => t.key === key)) {
      window.desktop.browserViewDispose(viewId)
      this.activeTabKey = key
      this.recordScopeActive(this.scopeDirectory(), key)
      this.emit()
      return true
    }
    this.browserViewIds.set(key, viewId)
    // 新开 Tab 聚焦地址栏（2026-09-18）：仅新建路径登记待聚焦标记（单槽覆写）——
    // 上方既有 Tab 分支与恢复路径（restoreBrowserTab）是切换/恢复语义，不登记
    this.browserOpenFocusKey = key
    this.browserStates.set(viewId, {
      viewId,
      url,
      title: url,
      loading: false,
      canGoBack: false,
      canGoForward: false,
    })
    this.tabs.push({
      kind: "browser",
      key,
      projectId: this.currentProject?.id ?? "",
      title: url,
      directory: this.scopeDirectory(),
    })
    this.activeTabKey = key
    this.recordScopeActive(this.scopeDirectory(), key)
    this.emit()
    // 欢迎页态（2026-09-18）：about:blank 不导航——webContents 本就空白，新开
    // Tab 内容区显示 DOM 欢迎页（原生视图由显隐协调隐藏）；真实 URL 照常导航
    if (url !== "about:blank") {
      // 最近访问（§1.5）：初始导航即该 Tab 首地址（欢迎页 Tab 留待首个导航）
      this.recordBrowserVisit(key, url)
      window.desktop.browserNavigate(viewId, url)
    }
    return true
  }

  /** 关闭浏览器 Tab：dispose view + 关 Tab 入关闭栈（条目记当前页 URL，恢复按它重开） */
  closeBrowserTab(tabKey: string) {
    const viewId = this.browserViewIds.get(tabKey)
    const state = viewId != null ? this.browserStates.get(viewId) : null
    if (viewId != null) {
      window.desktop.browserViewDispose(viewId)
      this.browserViewIds.delete(tabKey)
      this.browserStates.delete(viewId)
    }
    // 关闭栈条目 URL = 当前页（restoreClosedTab 按 title 重开）。无条件写：
    // 未导航的 Tab title 是页面标题（applyBrowserState 持续覆写），不作恢复 URL
    const tab = this.tabs.find((t) => t.key === tabKey)
    if (tab && state?.url) tab.title = state.url
    this.closeTab(tabKey, { pushClosed: true })
  }

  /**
   * 最近访问记录（design-browser-tab §1.5，2026-09-19）：**每 Tab 只记打开后
   * 首个地址**——三源汇聚于此（doOpenBrowserTab 初始导航 / 地址栏 Enter /
   * 打开本地文件）；同 Tab 后续调用 no-op（页内链接不经过 renderer，天然不
   * 入列）。MRU 语义：重复 URL 去重置顶、超 5 截断；无变化不落盘。作用域 =
   * Tab 归属 directory（跨作用域混排的 Tab 记入自己目录），持久化
   * profileKey → directory 双层
   */
  recordBrowserVisit(tabKey: string, url: string): void {
    if (!url || url === "about:blank" || this.browserVisitRecorded.has(tabKey)) return
    const tab = this.tabs.find((t) => t.key === tabKey)
    if (!tab?.directory) return
    this.browserVisitRecorded.add(tabKey)
    const dirs = (this.browserRecents[this.profileKey()] ??= {})
    const list = dirs[tab.directory] ?? []
    const next = [url, ...list.filter((u) => u !== url)].slice(0, BROWSER_RECENTS_LIMIT)
    if (next.length === list.length && next.every((u, i) => u === list[i])) return
    dirs[tab.directory] = next
    void window.desktop.storeSet("browser.recents", this.browserRecents).catch(() => {})
  }

  /** Tab 归属目录的最近访问（欢迎页展示，§1.5）：副本防外部突变 */
  browserRecentsOf(tabKey: string): string[] {
    const tab = this.tabs.find((t) => t.key === tabKey)
    if (!tab?.directory) return []
    return [...(this.browserRecents[this.profileKey()]?.[tab.directory] ?? [])]
  }

  /** 浮层计数（z-order 对策，§1.2） */
  pushOverlay() {
    this.overlayCount++
    this.emit()
  }

  popOverlay() {
    this.overlayCount = Math.max(0, this.overlayCount - 1)
    this.emit()
  }

  /** 页面内搜索唤起注册（design-find-in-page §2.4）：组件挂载时注册、卸载注销 */
  registerFindRequester(tabKey: string, fn: () => void) {
    this.findRequesters.set(tabKey, fn)
  }

  unregisterFindRequester(tabKey: string) {
    this.findRequesters.delete(tabKey)
  }

  findRequesterFor(tabKey: string): (() => void) | null {
    return this.findRequesters.get(tabKey) ?? null
  }

  /** 激活视图显隐（Tab 切换协调：激活显示，其余隐藏；PDF 文件 Tab 视图同规则）。
   *  欢迎页态（2026-09-18）：激活浏览器 Tab 停留 about:blank（新开未导航/恢复
   *  空白）时原生视图隐藏——内容区是 DOM 欢迎页而非 web 内容；url 变化（离开
   *  欢迎页/导航回 about:blank）经 applyBrowserState 重跑本协调 */
  syncBrowserViewVisibility() {
    const active = this.activeTab
    const welcome = !!active && active.kind === "browser" && this.isBrowserWelcome(active.key)
    for (const [key, viewId] of this.browserViewIds) {
      const show = !welcome && this.overlayCount === 0 && active?.key === key && active.directory === this.scopeDirectory()
      if (show) window.desktop.browserViewShow(viewId)
      else window.desktop.browserViewHide(viewId)
    }
  }

  /** 浏览器 Tab 欢迎页态（design-browser-tab §1.3，2026-09-18）：url 停留
   *  about:blank——新开未导航、恢复空白、关闭栈重开空白；导航（did-navigate/
   *  失败回填）即离开欢迎态 */
  isBrowserWelcome(tabKey: string): boolean {
    const viewId = this.browserViewIds.get(tabKey)
    return viewId != null && this.browserStates.get(viewId)?.url === "about:blank"
  }

  /** 目录卸载（关项目/删工作区/teardown）时随关 Tab dispose（closeTab 分支兜底） */
  private disposeBrowserViewsInDirectory(directory: string) {
    for (const [key, viewId] of [...this.browserViewIds]) {
      const tab = this.tabs.find((t) => t.key === key)
      if (tab?.directory === directory) {
        window.desktop.browserViewDispose(viewId)
        this.browserViewIds.delete(key)
        this.browserStates.delete(viewId)
      }
    }
  }
  /**
   * 打开（或复用）当前作用域的 diff Tab 并触发加载（design-diff-view §3）。
   * 每作用域单 Tab；来源类型 = 既有选中（复用时保留用户选择），缺省 uncommitted。
   */
  openDiffTab() {
    const directory = this.scopeDirectory()
    const project = this.currentProject
    if (!directory || !project) return
    const key = diffTabKey(directory)
    const existing = this.tabs.find((t) => t.key === key)
    if (!existing) {
      this.tabs.push({
        kind: "diff",
        key,
        projectId: project.id,
        title: "diff",
        directory,
      })
    }
    this.activeTabKey = key
    void this.loadDiffTab(this.diffTypeFor(key), directory)
    // 任意 kind 最后激活记录（design-tab-state-memory §2.1 挂点：开即激活）
    this.recordScopeActive(directory, key)
    this.emit()
  }

  /** diff Tab 选中来源（design-diff-view §2；缺省 uncommitted，同移动端 DiffListScreen 默认） */
  diffTypeFor(tabKey: string): DiffTabType {
    return this.diffSelectedTypes.get(tabKey) ?? "uncommitted"
  }

  /** segment 切换：更新选中 + 加载该来源数据（缓存作首帧；重复点击不动作，同移动端） */
  switchDiffType(tabKey: string, type: DiffTabType) {
    const parsed = parseDiffTabKey(tabKey)
    // 守卫比对有效选中（含缺省兜底）：新 Tab 无条目时 get 为 undefined，直接比对会漏
    if (!parsed || this.diffTypeFor(tabKey) === type) return
    this.diffSelectedTypes.set(tabKey, type)
    void this.loadDiffTab(type, parsed.directory)
    this.emit()
  }

  /**
   * 加载 diff 数据（激活即重拉，同 FileView 语义）：
   * - round：作用域最近会话的最后一条 user 消息（无会话/无 user 消息 = 空态）；
   * - uncommitted/branch：GET /vcs/diff 对应 mode（非 git 目录 server 报错 → 错误态）。
   */
  async loadDiffTab(type: DiffTabType, directory: string) {
    const client = this.client
    if (!client) return
    const tabKey = diffTabKey(directory)
    const key = diffDataKey(type, directory)
    const prev = this.diffData.get(key)
    this.diffData.set(key, { files: prev?.files ?? [], loading: true })
    this.emit()
    let files: FileDiff[] | null = null
    let error: string | undefined
    try {
      if (type === "round") {
        // 作用域最近会话（updated 降序；sessionsInDirectory 已过滤归档/subagent）
        const session = this.sessionsInDirectory(
          this.currentProject?.id ?? "",
          directory,
        )[0]
        if (session) {
          const page = await client
            .listMessagesPage(session.id, { limit: 100 })
            .catch(() => null)
          const lastUser = [...(page?.entries ?? [])]
            .reverse()
            .find((m) => m.info.role === "user")
          files =
            lastUser != null
              ? await client.listSessionDiff(session.id, lastUser.info.id)
              : []
        } else {
          files = []
        }
      } else {
        // branch 模式先解析 review base（design-worktree-branch-fork-base §3.2）：
        // 服务端 diff 的 `??` 兜底是 defaultBranch（origin/HEAD 死 ref → 503
        // `No merge base available`），reflog 推断只被 /api/vcs/base 暴露、
        // 不在 diff 链路上——先查再显式传。vcsBase null（不可推断/异常静默）
        // → 不传，落服务端 defaultBranch（现状行为）；死目录 404 上抛走下方
        // isExpectedLocationMiss 吸收（vcsBase 只吞非 LocationNotFoundError）。
        // uncommitted（mode=working）无 base 语义，不查
        const base = type === "branch" ? (await client.vcsBase(directory))?.ref : undefined
        files = await client.listVcsDiff(
          directory,
          type === "uncommitted" ? "git" : "branch",
          base !== undefined ? { base } : {},
        )
      }
    } catch (e) {
      // 死目录预期失败静默吸收（todo-error-body-tag #2）：不上错误态、保留旧数据
      // ——目录已删是删除链路的预期结果（Tab 随 unload 即将关闭/作用域即将复位）
      if (this.isExpectedLocationMiss(directory, e)) {
        files = prev?.files ?? []
      } else {
        error = e instanceof Error ? e.message : String(e)
      }
    }
    // 守卫：在途期间 Tab 可能已关闭/连接已拆（与项目其余 async 路径一致）
    if (this.client !== client || !this.tabs.some((t) => t.key === tabKey)) return
    this.diffData.set(key, { files: files ?? [], error })
    this.emit()
  }

  /**
   * 加载文件内容（design-file-load-streaming）：
   * - **singleflight**：openFileTab 与 FileView 挂载 effect 各调一次（首开双拉），
   *   在途按 absolutePath 合并——大文件双下载双转换是原卡顿主因之一；
   * - 在途落 {loading} 条目（content 空）驱动进度 UI，进度上报 100ms 节流
   *   （emit 高频无益，App 层 rAF 合帧之外再削一层）；
   * - 落地守卫：client 换代（重连/teardown）丢弃，不入缓存。
   * directory 显式传入（Tab 会话恢复——跨作用域 file Tab 的归属目录，同 doFileReload
   *  的口径不带 workspace）；缺省 = 当前作用域（openFileTab 时 Tab 归属即当前作用域）
   */
  async loadFileContent(absolutePath: string, directory?: string) {
    const client = this.client
    if (!client) return
    const inflight = this.fileLoadInflight.get(absolutePath)
    // 仅同代在途合并：旧 client 代的任务结果必被守卫丢弃，合并会把新请求
    // 吞进死任务（重连窗口内切回 Tab 的场景，review 2026-10-12 #2）
    if (inflight && inflight.client === client) return inflight.task
    const task = this.doLoadFileContent(client, directory ?? this.scopeQuery.directory, absolutePath)
    this.fileLoadInflight.set(absolutePath, { client, task })
    try {
      await task
    } finally {
      // 身份守卫：期间被换代任务覆写/清空时不误删新条目
      if (this.fileLoadInflight.get(absolutePath)?.task === task) {
        this.fileLoadInflight.delete(absolutePath)
      }
    }
  }

  private async doLoadFileContent(
    client: RestClient,
    dir: string,
    absolutePath: string,
  ): Promise<void> {
    // 重拉保留旧内容（review 2026-10-12 #1，design-file-load-streaming §2.2 修订）：
    // 「激活即重拉」挂载即触发，若在途条目清掉已有 content/binary，FileView 会
    // 闪断成加载占位、内容容器卸载——滚动恢复（design-tab-state-memory §2.2）
    // 与锚定在首 commit 已消费，重挂载后即丢失。故仅首开（无条目/error 条目）
    // 落占位；重拉在途静默（旧内容持续呈现），进度反馈只在首开可见。
    const prev = this.fileContents.get(absolutePath)
    // 条件重拉凭据（design-file-cache-revalidate §2.3）：非 error 条目且带 etag
    // 才发 If-None-Match——首开/失效恢复/旧条目（无 etag）走全量拉取同旧
    const prevUsable = prev && !prev.error && prev.etag ? prev : undefined
    const entry = {
      ...(prev && !prev.error ? prev : { content: "" }),
      loading: true as const,
    }
    this.fileContents.set(absolutePath, entry)
    this.emit()
    // 换代丢弃时的条目回滚：仅当缓存仍持本任务写入的在途条目（teardown 已清 /
    // 新代任务已覆写则不动，防复活与抢夺）
    const rollback = () => {
      if (this.fileContents.get(absolutePath) !== entry) return
      if (prev && !prev.error) this.fileContents.set(absolutePath, prev)
      else this.fileContents.delete(absolutePath)
    }
    try {
      const fc = await client.readFileContent(dir, absolutePath, {
        onProgress: (received, total) => this.onFileLoadProgress(absolutePath, received, total),
        ...(prevUsable ? { ifNoneMatch: prevUsable.etag } : {}),
      })
      if (this.client !== client) return rollback()
      if ("notModified" in fc) {
        // 迟到的 304 竞态守卫（评审 minor 1，镜像 rollback 身份守卫）：条件重拉
        // 在途期间 watch 重拉 200 可能已替换条目（两套 inflight 独立并发交错）——
        // 盲覆写会让陈旧内容复活，直接丢弃本回执；prevUsable 缺失（协议违规的
        // 无条件 304）同理不落地（评审 nit 3：不变量本地显式判断，不信任对端）
        if (!prevUsable || this.fileContents.get(absolutePath) !== entry) return rollback()
        // 304（design-file-cache-revalidate §2.3）：内容未变——条目原样落回，
        // content 字符串引用不变 → CSV 解析缓存继续命中（切 Tab 即时渲染）；
        // 图片视图记忆不动；watch 照常武装（幂等续期，兜底链路完整保留）
        this.fileContents.set(absolutePath, prevUsable)
        const tab304 = this.tabs.find((t) => t.kind === "file" && t.key === `file:${absolutePath}`)
        if (tab304) this.armFileWatch(tab304, entryToFc(prevUsable), dir, false)
        return
      }
      this.fileContents.set(absolutePath, fileContentEntry(fc))
      // 内容真变化 = 新图：图片视图记忆作废（design-image-preview §2.6，同
      // doFileReload 挂点）。error 恢复经激活重拉落地时（watch 不可用/未武装
      // 场景恢复重拉只在挂载时发生）ImagePreview 是全新挂载——prevSrc 守卫
      // 无从触发，须在此单点清；error 期间无渲染，陈旧缩放不知何图所写
      if (prev && (prev.error || fc.content !== prev.content)) {
        this.imageViewStates.delete(absolutePath)
      }
      // 文件 Tab 内容加载成功 → 注册监听（design-file-watcher §7.3）；无 file Tab
      // 的加载（markdown 相对图片）不注册。prev 是 error 条目 = 从失效态恢复 → 重启监听
      const tab = this.tabs.find((t) => t.kind === "file" && t.key === `file:${absolutePath}`)
      if (tab) this.armFileWatch(tab, fc, dir, !!prev?.error)
    } catch (e) {
      if (this.client !== client) return rollback()
      // 死目录预期失败静默吸收（todo-error-body-tag #2）：回滚在途条目保留旧内容，
      // 不落错误态（FileView 随 unload 即将关闭）
      if (this.isExpectedLocationMiss(dir, e)) return rollback()
      this.fileContents.set(absolutePath, {
        content: "",
        error: e instanceof Error ? e.message : String(e),
      })
    } finally {
      this.fileLoadProgressAt.delete(absolutePath)
      this.emit()
    }
  }

  /** 进度上报（design-file-load-streaming）：100ms 节流；条目仍在途才更新
   *  （展开保留既有字段——重拉在途的旧 content/binary 不被进度覆写清掉） */
  private onFileLoadProgress(absolutePath: string, received: number, total: number | undefined) {
    const now = Date.now()
    if (now - (this.fileLoadProgressAt.get(absolutePath) ?? 0) < 100) return
    this.fileLoadProgressAt.set(absolutePath, now)
    const cur = this.fileContents.get(absolutePath)
    if (!cur?.loading) return
    this.fileContents.set(absolutePath, { ...cur, progress: { received, total } })
    this.emit()
  }

  /**
   * md 相对路径图片拉取（design-markdown-preview §2.8，2026-10-12 起委托
   * loadFileContent——同缓存同 singleflight 同进度语义）：非 error 缓存命中即
   * 跳过（loading 条目也命中——在途中）；**error 条目不短路**：瞬时失败（如
   * agent 尚未写出图片）在组件重挂载（重开 Tab / 切回预览态）时即重试；error
   * 落地不会触发组件 effect 重跑（依赖不变），无重试风暴。不跟随 file watch
   * （监听仅覆盖打开的 file Tab）。
   */
  ensureFileImage(absolutePath: string): void {
    const client = this.client
    const cached = this.fileContents.get(absolutePath)
    if (!client || (cached && !cached.error)) return
    void this.loadFileContent(absolutePath)
  }

  /** 关闭 chat Tab = 归档（design-layout 锁定语义），并卸载会话运行时状态 */
  async closeChatTab(sessionID: string, opts: { streaming: boolean }): Promise<boolean> {
    // 在途标记（§17 修订二）：archive PATCH 的 SSE 回环（实时收敛）先到时
    // 抑制其关 Tab，保住此处的 pushClosed 关闭栈条目；finally 必清
    this.closingChatSessions.add(sessionID)
    try {
      if (opts.streaming) {
        await this.abortSession(sessionID)
      }
      // 会话已不存在（如被其他客户端删除）：视为成功关闭
      if (!this.findSession(sessionID)) {
        this.closeTab(`chat:${sessionID}`, { archive: false, pushClosed: true })
        this.cleanupSessionState(sessionID)
        return true
      }
      const ok = await this.archiveSession(sessionID)
      if (ok) {
        this.closeTab(`chat:${sessionID}`, { archive: false, pushClosed: true })
        this.cleanupSessionState(sessionID)
      }
      return ok
    } finally {
      this.closingChatSessions.delete(sessionID)
    }
  }

  closeTab(key: string, _opts: { archive?: boolean; pushClosed?: boolean } = {}) {
    const idx = this.tabs.findIndex((t) => t.key === key)
    if (idx < 0) return
    const closed = this.tabs[idx]
    // 关 Tab 确认弹窗挂着的 Tab 被卸载路径关闭（SSE 归档/session.deleted/关项目
    // 等）：随关清 pending——渲染侧存在性过滤只遮不清，同键 Tab 重建（chat 取消
    // 归档/Ctrl+Shift+T）时会复挂残留弹窗。确认路径（confirmTabClose）先清
    // pending 再关，此处恒 no-op
    if (this.pendingTabClose?.tabKey === key) this.pendingTabClose = null
    // 用户主动关闭 → 记入关闭栈（design-keyboard-shortcuts §2，Ctrl+Shift+T 恢复）。
    // 卸载路径（关项目/删工作区/死会话收敛/session.deleted）不传 pushClosed
    if (_opts.pushClosed) this.pushClosedTab(closed)
    // 激活回退须在 splice 之前算（splice 后 findIndex 恒得 -1，会恒落候选取样首位
    // 而非相邻）：同作用域候选取样中闭 Tab 的下标 → 左邻优先、无则右邻、再无则 null。
    // 全 kind 作用域化（2026-08-25 §18）：不能激活到隐藏的跨作用域 Tab
    let fallbackKey: string | null = null
    if (this.activeTabKey === key) {
      const scopeDir = closed.directory ?? null
      const sameScope =
        scopeDir != null ? this.tabs.filter((t) => t.directory === scopeDir) : this.tabs
      const pos = sameScope.findIndex((t) => t.key === key)
      // splice 后左邻下标不变（pos-1）；右邻 = before[pos]（闭 Tab 移除后右移补位）
      const after = sameScope.filter((t) => t.key !== key)
      fallbackKey =
        (pos > 0 ? after[pos - 1] : after[pos])?.key ?? null
    }
    this.tabs.splice(idx, 1)
    // diff Tab 关闭即卸载数据与选中（无归档语义；重开走 loadDiffTab）
    if (closed.kind === "diff") {
      for (const ty of DIFF_TAB_TYPES) this.diffData.delete(diffDataKey(ty, closed.directory ?? ""))
      this.diffSelectedTypes.delete(key)
      this.diffViewStates.delete(key)
    }
    // chat 草稿随 Tab 关闭终结（关 Tab = 归档决断，重开不复活旧草稿；死会话收敛
    // 路径只经 closeTab 不经 cleanupSessionState，须在此清，design-compose-draft §3）
    if (closed.kind === "chat") {
      this.chatDrafts.delete(closed.key.slice(5))
      this.scheduleDraftPersist()
    }
    // 引用随 Tab 关闭终结（同草稿"关闭 = 决断"；死会话收敛只经 closeTab 须在此清）
    if (closed.kind === "chat") {
      this.fileRefs.delete(closed.key.slice(5))
      this.attachments.delete(closed.key.slice(5))
    }
    // 视图状态随 Tab 关闭终结（同草稿"关闭 = 决断"语义，design-tab-state-memory §3）：
    // chat 滚动位置、文件模式/滚动、专注态标记（design-focus-mode §3.2b——关 Tab
    // 即退出，重开不复活）。死会话收敛只经 closeTab，须在此清
    if (closed.kind === "chat") {
      this.chatScrollTops.delete(closed.key.slice(5))
      this.focusModes.delete(closed.key.slice(5))
    }
    // pty 运行时随 Tab 关闭终结（用户路径经 closeTerminalTab 已清，此处兜底卸载路径）
    if (closed.kind === "terminal") this.ptyRuntimes.delete(closed.key.slice("terminal:".length))
    // 最近访问首地址标记随 Tab 关闭终结（design-browser-tab §1.5 review：用户路径
    // 经 closeBrowserTab 已清，此处兜底卸载路径——关项目/删工作区/teardown 只走
    // closeTab 或直接清 tabs；URL 键会复用，残留标记会吞掉重开 Tab 的首地址记录）
    if (closed.kind === "browser") this.browserVisitRecorded.delete(closed.key)
    // 视图随 Tab 关闭 dispose（浏览器 Tab 用户路径经 closeBrowserTab 已清；
    // PDF 文件 Tab（design-pdf-preview）与卸载路径在此兜底——按注册表命中）
    {
      const viewId = this.browserViewIds.get(closed.key)
      if (viewId != null) {
        window.desktop.browserViewDispose(viewId)
        this.browserViewIds.delete(closed.key)
        this.browserStates.delete(viewId)
      }
    }
    if (closed.kind === "file") {
      this.fileViewStates.delete(closed.key.slice(5))
      this.imageViewStates.delete(closed.key.slice(5))
      this.tocStates.delete(closed.key.slice(5))
      // 监听随 Tab 关闭取消（design-file-watcher §7.3，best-effort）；重拉序号一并清
      this.dropFileWatch(closed.key)
      this.fileReloadSeqs.delete(closed.key.slice(5))
    }
    if (this.activeTabKey === key) {
      this.activeTabKey = fallbackKey
      // 回退结果即新的最后选中态（design-tab-state-memory §2.1 挂点；
      // 无相邻 = null 哨兵 = 引导页）
      this.recordScopeActive(closed.directory ?? "", fallbackKey)
    }
    // Tab 记忆同步（§5 挂点）：chat Tab 关闭 → 从所属目录记忆移除（active 按回退结果派生）
    if (closed.kind === "chat" && closed.directory) this.syncScopeMemory(closed.directory)
    // 会话层落盘（design-tab-session-restore §5）：实体移除（关背景 Tab 无激活变更，
    // 不经 recordScopeActive，须在此挂）
    this.persistTabSession()
    this.emit()
  }

  /** 请求关闭 Tab（二次确认入口，closeTabInteractive）：chat 流式中 / 终端
   *  运行中的关闭置位 pendingTabClose 挂 ConfirmDialog，确认走
   *  confirmTabClose、取消走 cancelTabClose（原生 confirm → 应用内弹窗） */
  requestTabCloseConfirm(tabKey: string) {
    this.pendingTabClose = { tabKey }
    this.emit()
  }

  /** 取消关闭确认（ConfirmDialog onClose / Esc，design-keyboard-shortcuts §4.1） */
  cancelTabClose() {
    if (!this.pendingTabClose) return
    this.pendingTabClose = null
    this.emit()
  }

  /** 确认关闭（ConfirmDialog onConfirm）：届时重估状态——弹窗期间流式可能已
   *  结束（abort 仅在仍 active 时执行）、pty 可能已退出；Tab 已不存在 = no-op */
  confirmTabClose() {
    const pending = this.pendingTabClose
    if (!pending) return
    this.pendingTabClose = null
    this.emit()
    const tab = this.tabs.find((t) => t.key === pending.tabKey)
    if (!tab) return
    if (tab.kind === "chat") {
      const sessionID = tab.key.slice(5)
      void this.closeChatTab(sessionID, { streaming: this.isSessionActive(sessionID) })
    } else if (tab.kind === "terminal") {
      void this.closeTerminalTab(tab.key.slice("terminal:".length))
    }
  }

  setActiveTab(key: string) {
    this.activeTabKey = key
    // Tab 记忆同步（§5 挂点）：激活 chat Tab → 更新所属目录 active；file Tab 不改写
    const tab = this.tabs.find((t) => t.key === key)
    if (tab?.kind === "chat" && tab.directory) this.syncScopeMemory(tab.directory)
    // 任意 kind 最后激活记录（design-tab-state-memory §2.1 挂点；全 kind——
    // 记忆 active 的 chat-only 仅约束冷启动，运行期切回恢复任意 kind）
    if (tab?.directory) this.recordScopeActive(tab.directory, key)
    this.emit()
  }

  /**
   * Tab 条内拖拽重排序（design-tab-drag-rename §1，2026-08-29 修订为实时预览 +
   * 所见即所得，参考 design-project-drag-reorder）：按**松手时预览 DOM 序**整体
   * 重排——keys = 当前作用域可见 Tab 的目标顺序。作用于全局 tabs 数组（作用域
   * 视图是投影）：可见 Tab 的槽位按 keys 序**逐槽回填**，非可见 Tab 槽位与跨
   * 作用域 Tab 的相对顺序不受影响；不经 slot→目标键换算（换算依赖最后一次
   * dragover 的状态提交，与松手存在竞态窗口——项目行实测同坑）。keys 去重、
   * 未知键忽略（拖拽中列表变化的防御）；顺序无变化早退（不发 emit）。
   * chat 顺序经记忆派生落盘（design-tab-memory §3.2 预留的顺序语义兑现，
   * 仅重排含 chat Tab 时同步——纯 file/diff 重排派生结果不变）：可见 Tab
   * 同属一个作用域目录，一次 syncScopeMemory 覆盖该作用域 chat 序。
   */
  applyTabOrder(keys: string[]) {
    const known = new Map(this.tabs.map((t) => [t.key, t] as const))
    const seen = new Set<string>()
    const desired: TabEntity[] = []
    for (const k of keys) {
      if (seen.has(k)) continue
      seen.add(k)
      const tab = known.get(k)
      if (tab) desired.push(tab)
    }
    if (desired.length === 0) return
    let i = 0
    const next = this.tabs.map((t) => (seen.has(t.key) ? desired[i++]! : t))
    let changed = false
    for (let j = 0; j < next.length; j++) {
      if (next[j] !== this.tabs[j]) {
        changed = true
        break
      }
    }
    if (!changed) return
    this.tabs = next
    // chat 顺序经记忆派生落盘（design-tab-memory §3.2 预留的顺序语义兑现）：
    // 仅重排含 chat Tab 时同步（write discipline 同旧 moveTab——纯 file/diff
    // 重排的派生结果不变，不产生冗余落盘）；可见 Tab 同属一个作用域目录，
    // 一次 syncScopeMemory 覆盖该作用域 chat 序
    const chatTab = desired.find((t) => t.kind === "chat")
    if (chatTab?.directory) this.syncScopeMemory(chatTab.directory)
    // 会话层落盘（design-tab-session-restore §5）：全 kind 混排顺序变更（纯 file/diff
    // 重排不经记忆同步，须在此挂）
    this.persistTabSession()
    this.emit()
  }

  /** Tab 栏 "+"：清空激活进入新 Tab 引导页（无激活 Tab 的默认视图，design-layout §4） */
  showGuidePage() {
    this.activeTabKey = null
    // 引导页也是"最后选中态"（null 哨兵，design-tab-state-memory §2.1）：
    // 切走再切回仍落引导页，而非被记忆 chat 激活顶替
    this.recordScopeActive(this.scopeDirectory(), null)
    this.emit()
  }

  get activeTab(): TabEntity | null {
    return this.tabs.find((t) => t.key === this.activeTabKey) ?? null
  }

  // ============ 留言板（design-board） ============

  /** 当前连接的可用性（BoardView 缺失态覆盖与设置引导区块的共同判据）：
   *  无连接目标 = attach profile 回退键（断连后「重新检测」的缓存即时可见）或
   *  unknown（按隐藏展示） */
  get boardAvailabilityNow(): BoardAvailability {
    const key = this.boardTarget?.baseUrl ?? this.attachProbeTarget()?.baseUrl
    return (key != null ? this.boardAvailability[key] : undefined) ?? "unknown"
  }

  /** board Tab 视图状态读（BoardView 挂载初始化；§2.4b 四条恢复路径同一份状态源） */
  boardViewFor(tabKey: string): BoardTabState | undefined {
    return this.boardViews[tabKey]
  }

  /** board Tab 视图状态写（§2.4b：滚动节流与卸载回写共用）：写内存 + 会话层派生
   *  （字符串快照去重落盘）。写入不 emit——视图状态不驱动他人渲染，高频滚动
   *  不触发整树重渲染 */
  setBoardView(tabKey: string, state: BoardTabState) {
    this.boardViews[tabKey] = state
    this.persistTabSession()
  }

  /**
   * 打开（或激活）当前作用域的留言板 Tab（§2.4，普通作用域语义——file Tab 同款）：
   * key `board:<directory>`、directory/projectId = 打开时作用域。同作用域按 key 去重
   * （Tab 条不出两个看板）；跨作用域各自独立实例（浏览器多 Tab 同网址类比，D2）。
   * 幂等：已有 `board:<directory>` 则仅激活。
   */
  openBoardTab() {
    const directory = this.scopeDirectory()
    const project = this.currentProject
    if (!directory || !project) return
    const key = `board:${directory}`
    if (!this.tabs.some((t) => t.key === key)) {
      this.tabs.push({
        kind: "board",
        key,
        projectId: project.id,
        // 展示标题经 displayTabTitle 固定文案映射（diff 先例），机器值不落 store
        title: "",
        directory,
      })
    }
    this.activeTabKey = key
    // 任意 kind 最后激活记录（design-tab-state-memory §2.1 挂点：开即激活）
    this.recordScopeActive(directory, key)
    this.emit()
  }

  /**
   * 探测触发点 1（D4）：doConnect 成功段调用——触发点挂连接生命周期，不挂组件
   * 挂载（N-1 教训）。幂等：缓存有确定性结论（available/unavailable）不重探
   * （S6 切回走缓存）；同 baseUrl 在途合并；unknown/无缓存才真探。
   */
  ensureBoardProbe() {
    const target = this.boardTarget
    if (!target) return
    const cached = this.boardAvailability[target.baseUrl]
    if (cached === "available" || cached === "unavailable") return
    if (this.boardProbeInflight.has(target.baseUrl)) return
    const p = this.runBoardProbe(target)
    this.boardProbeInflight.set(target.baseUrl, p)
    // 身份校验删除（评审二轮 #1）：同 baseUrl 并发探测时（teardown 清表后新探测
    // 已入表、旧探测后到），旧探测的收尾不得删掉新探测的占位
    void p.catch(() => {}).finally(() => {
      if (this.boardProbeInflight.get(target.baseUrl) === p) this.boardProbeInflight.delete(target.baseUrl)
    })
  }

  /**
   * 探测触发点 2（D4）：强制重探（不查缓存）——设置「重新检测」/缺失态恢复按钮。
   * 覆盖「运行中装插件」与热加载安装窗口（L-1 自愈路径）。无连接目标时回落
   * attach profile 直探（managed 占位地址不可探，探测目标与缓存键同源原则不破）。
   */
  probeBoard(): Promise<void> {
    const target = this.boardTarget ?? this.attachProbeTarget()
    if (!target) return Promise.resolve()
    return this.runBoardProbe(target)
  }

  /** 断连态的 attach 直探目标（managed 占位 baseUrl 不可探返回 null）——
   *  probeBoard 回退与 boardAvailabilityNow 显示键共用，键同源不串 */
  private attachProbeTarget(): { baseUrl: string; username?: string; password?: string } | null {
    const p = this.activeProfile
    return p && p.mode === "attach"
      ? { baseUrl: p.baseUrl, username: p.username, password: p.password }
      : null
  }

  /** 探测执行（结果归类 + 代际守卫）：200 → available；缺失信号 → unavailable；
   *  网络失败 → unknown（不写死结论，下次触发点自动重探，§2.3）。越代放弃 */
  private async runBoardProbe(target: { baseUrl: string; username?: string; password?: string }) {
    const epoch = this.connectEpoch
    const rpc = new BoardRpc(target)
    let next: BoardAvailability
    try {
      await rpc.probe()
      next = "available"
    } catch (e) {
      next = e instanceof BoardUnavailableError ? "unavailable" : "unknown"
    }
    if (epoch !== this.connectEpoch) return
    this.boardAvailability[target.baseUrl] = next
    this.emit()
  }

  /**
   * 运行中插件缺失收敛（§2.5，D11）：页内请求撞缺失信号 → 置缓存 + 广播。
   * **不关 Tab**——插件消失是环境变化不是用户动作，各实例按
   * boardAvailabilityNow 切「插件缺失态」覆盖，轮询随 availability 依赖停表，
   * 视图状态原地保留（重探翻 available 原地恢复）。
   */
  markBoardUnavailable() {
    const key = this.boardTarget?.baseUrl
    if (key == null || this.boardAvailability[key] === "unavailable") return
    this.boardAvailability[key] = "unavailable"
    this.emit()
  }

  // ============ 快捷键（design-keyboard-shortcuts） ============

  private pushClosedTab(tab: TabEntity) {
    this.closedTabs.push({
      kind: tab.kind,
      key: tab.key,
      projectId: tab.projectId,
      directory: tab.directory ?? "",
      title: tab.title,
    })
    if (this.closedTabs.length > 20) this.closedTabs.shift()
  }

  /**
   * Ctrl+Shift+T 恢复**当前作用域内**上一个关闭的 Tab（2026-10-12 修订：
   * 作用域内恢复，不跨项目/worktree——原 §2.1 ensureScopeFor 跨作用域切换
   * 语义废弃，理由见 design-keyboard-shortcuts §2 修订）。自栈顶向下找第一个
   * directory = 当前作用域的条目：其他作用域的条目**跳过保留**（切回该作用
   * 域后仍可恢复）；当前作用域内不可恢复的条目（会话已删）弹出丢弃，继续
   * 找下一项。
   */
  restoreClosedTab() {
    const scope = this.scopeDirectory()
    for (let i = this.closedTabs.length - 1; i >= 0; i--) {
      const entry = this.closedTabs[i]!
      // 跨作用域条目（其他项目/worktree）不恢复、不切换作用域，留在栈中
      if (entry.directory !== scope) continue
      if (entry.kind === "chat") {
        const session = this.findSession(entry.key.slice(5))
        if (!session) {
          this.closedTabs.splice(i, 1)
          continue
        }
        this.closedTabs.splice(i, 1)
        this.openChatTab(session)
        return
      }
      this.closedTabs.splice(i, 1)
      if (entry.kind === "file") {
        this.openFileTab(entry.key.slice(5))
        return
      }
      if (entry.kind === "diff") {
        this.openDiffTab()
        return
      }
      if (entry.kind === "board") {
        // 恢复 = 开/激活当前作用域实例（key 含 directory；作用域内恢复条目 directory
        // 已 = 当前作用域，openBoardTab 按当前作用域铸键命中同键）。视图状态按
        // boardViews 命中（§2.4b——关闭不清视图状态，S21）
        this.openBoardTab()
        return
      }
      if (entry.kind === "terminal") {
        // 终端恢复 = 原 directory 新建 pty（原 pty 已随关 Tab 销毁，spec #2）；
        // 条目 directory 已 = 当前作用域（作用域内恢复），openTerminalTab 用
        // 当前作用域
        void this.openTerminalTab()
        return
      }
      if (entry.kind === "browser") {
        // 浏览器恢复 = 按关闭时当前页 URL 重开（title 字段承载，closeBrowserTab 写入）。
        // 僵尸 Tab（view 已失）关闭时 title 残留页面标题非 URL——白名单校验不过回落
        // 键内标识（URL 键 = 初始地址，new:N 键 = 空白），不导航页面标题文本。
        // 白名单 = navigate() 的产物集（http(s)/file/about），通用 scheme 正则会放行
        // 「EPFL: Home」类带冒号标题（review 四轮 2026-09-15）
        const ident = entry.key.slice("browser:".length)
        const reopen = /^(https?|file|about):/.test(entry.title)
          ? entry.title
          : ident.startsWith("new:")
            ? "about:blank"
            : ident
        void this.openBrowserTab(reopen)
        return
      }
    }
  }

  /** Ctrl+Tab / Ctrl+PgDn：作用域内可见 Tab 循环切换（无激活时取首/末） */
  cycleTab(dir: 1 | -1) {
    const visible = this.tabs.filter((t) => t.directory === this.scopeDirectory())
    if (visible.length === 0) return
    const idx = visible.findIndex((t) => t.key === this.activeTabKey)
    const next =
      idx < 0
        ? dir === 1
          ? 0
          : visible.length - 1
        : (idx + dir + visible.length) % visible.length
    this.setActiveTab(visible[next]!.key)
  }

  /**
   * Alt+↑/↓（mac ⌘⌥↑/↓）作用域遍历——预览-提交模型（design-keyboard-shortcuts
   * §3 修订，2026-09-06）：按下修饰键 `beginScopePreview()` 光标落在当前行；
   * ↑/↓ `moveScopePreview(dir)` 只移动光标——零切换零请求（无文件树重置/
   * Tab 恢复/快照，§21 连按防抖的问题按构造消除）；松开修饰键
   * `commitScopePreview()` 一次切换到光标行（激活复用侧栏点击语义）。
   * 平铺序列 = openedEntries 行 +（普通项目）其 worktree 行，±1 循环。
   */
  beginScopePreview() {
    if (this.scopePreview != null) return
    this.scopePreview = this.currentScopeRow()
    if (this.scopePreview != null) this.emit()
  }

  /** 移动预览光标（不切换）：从预览行起步；预览未落（Alt 先于 begin 丢失/
   *  鼠标介入作废后）退回当前行；当前行也瞬态消失按虚拟边界起步——dir=1 落
   *  首行、dir=-1 落末行（与原 jumpScopeBy 单步语义一致） */
  moveScopePreview(dir: 1 | -1) {
    const rows = this.scopeNavRows()
    if (rows.length === 0) return
    const preview = this.scopePreview
    let idx = preview ? rows.findIndex((r) => sameNavRow(r, preview)) : -1
    if (idx < 0) {
      const cur = this.currentScopeRow()
      idx = cur ? rows.findIndex((r) => sameNavRow(r, cur)) : -1
    }
    const from = idx < 0 ? (dir > 0 ? rows.length - 1 : 0) : idx
    this.scopePreview = rows[(from + dir + rows.length) % rows.length]!
    this.emit()
  }

  /** 提交预览（松开修饰键）：光标行仍存在且 ≠ 当前行才切换；清预览。
   *  未预览 / 未移动（光标 = 当前行）/ 行已消失（关项目/删工作区竞态）均
   *  no-op——当前行瞬态消失（虚拟边界起步）不算：光标行有效即用户明确所指 */
  commitScopePreview() {
    const target = this.scopePreview
    if (!target) return
    this.scopePreview = null
    const rows = this.scopeNavRows()
    const cur = this.currentScopeRow()
    if ((cur != null && sameNavRow(target, cur)) || !rows.some((r) => sameNavRow(r, target))) {
      this.emit()
      return
    }
    this.activateScopeRow(target)
  }

  /** 作废 Alt 预览（不切换）：鼠标等其他作用域操作介入（入口先于切换调用）与
   *  窗口失焦（Alt+Tab 被合成器抢走后 keyup 不再来，不清会残留高亮） */
  cancelScopePreview() {
    if (this.scopePreview == null) return
    this.scopePreview = null
    this.emit()
  }

  /** 平铺可遍历行（左栏显示顺序）：entry 行 + 其工作区行（伪项目无 sandboxes
   *  自然无子行）；删除中（清理中）的工作区行排除——与左栏点击禁用同口径
   *  （design-layout §工作区行），当前作用域不受影响（删当前作用域时
   *  removeWorkspace 同步段已跳回项目根） */
  private scopeNavRows(): ScopeNavRow[] {
    const rows: ScopeNavRow[] = []
    for (const e of this.openedEntries) {
      rows.push({ kind: "entry", key: e.key })
      for (const w of this.workspacesOfProject(e.project.id)) {
        if (this.isWorkspaceDeleting(e.project.id, w.directory)) continue
        rows.push({ kind: "ws", projectId: e.project.id, directory: w.directory })
      }
    }
    return rows
  }

  /** 当前作用域对应的行：worktree 激活命中工作区行（projectId + directory 双
   *  匹配），否则激活 entry 行；均未命中（瞬态）= null */
  private currentScopeRow(): ScopeNavRow | null {
    const rows = this.scopeNavRows()
    const cur = this.currentProject
    if (cur && this.currentWorkspace) {
      const ws = rows.find(
        (r) => r.kind === "ws" && r.projectId === cur.id && r.directory === this.currentWorkspace?.directory,
      )
      if (ws) return ws
    }
    return rows.find((r) => r.kind === "entry" && this.isEntryActive(r.key)) ?? null
  }

  /** 激活行（复用侧栏点击语义）：entry → openEntry；工作区行 → 当前项目
   *  setCurrentWorkspace，跨项目 setCurrentProject（一步直达） */
  private activateScopeRow(target: ScopeNavRow) {
    if (target.kind === "entry") {
      if (!this.isEntryActive(target.key)) void this.openEntry(target.key)
    } else if (target.projectId === this.currentProject?.id) {
      void this.setCurrentWorkspace(target.directory)
    } else {
      void this.setCurrentProject(target.projectId, target.directory)
    }
  }

  // ============ 输入草稿（design-compose-draft） ============

  /** chat 草稿读（无条目 = 空串）：ChatView 挂载初始化取回，恢复切走前未发送内容 */
  chatDraftFor(sessionID: string): string {
    return this.chatDrafts.get(sessionID) ?? ""
  }

  /** chat 草稿写：空文本 = 删条目（发送成功即清）。不 emit（见 chatDrafts 注释）；
   *  磁盘层经去抖收尾（§5） */
  setChatDraft(sessionID: string, text: string) {
    if (text) this.chatDrafts.set(sessionID, text)
    else this.chatDrafts.delete(sessionID)
    this.scheduleDraftPersist()
  }

  /** 引导页草稿读（无条目 = 空串）：GuidePage 挂载初始化取回，按作用域目录 */
  guideDraftFor(directory: string): string {
    return this.guideDrafts.get(directory) ?? ""
  }

  /** 引导页草稿写：空文本 = 删条目。不 emit（见 chatDrafts 注释）；磁盘层去抖（§5） */
  setGuideDraft(directory: string, text: string) {
    if (text) this.guideDrafts.set(directory, text)
    else this.guideDrafts.delete(directory)
    this.scheduleDraftPersist()
  }

  /** 草稿内存条目直删后的磁盘同步（§5 清理语义：关 Tab/目录卸载与内存同灭，
   *  重启不复活）。清理点是低频单发动作，仍走去抖（与键入共用收尾窗口） */
  private scheduleDraftPersist() {
    if (this.draftFlushTimer != null) clearTimeout(this.draftFlushTimer)
    this.draftFlushTimer = setTimeout(() => {
      this.draftFlushTimer = null
      this.flushDrafts()
    }, DRAFT_FLUSH_DEBOUNCE_MS)
  }

  /**
   * 草稿磁盘冲刷（§5）：当前内存 map 序列化为本 profile 的切片落 store.json。
   * 快照去重：序列无变化不写（同 persistTabSession 模式）。teardown 后（client
   * 已拆、播种前）的迟到定时器不得把空 map 写成空切片覆盖磁盘——client 为空
   * 且 map 为空时跳过（teardown 已在清空前冲刷过，此处无新信息）
   */
  private flushDrafts(profileKey?: string) {
    if (this.client == null && this.chatDrafts.size === 0 && this.guideDrafts.size === 0) return
    const key = profileKey ?? this.profileKey()
    const record = {
      ...this.draftsState,
      [key]: { chat: Object.fromEntries(this.chatDrafts), guide: Object.fromEntries(this.guideDrafts) },
    }
    const snapshot = JSON.stringify(record)
    if (snapshot === this.lastDraftSnapshot) return
    this.lastDraftSnapshot = snapshot
    this.draftsState = record
    void window.desktop.storeSet("drafts.state", record).catch(() => {})
  }

  /** connect 起步从本 profile 持久切片播种内存 map（§5：teardown 清空后重建；
   *  快照基线同步重置——播种内容与磁盘等值，不触发落盘） */
  private seedDrafts() {
    const slice = this.draftsState[this.profileKey()]
    if (slice) {
      for (const [id, text] of Object.entries(slice.chat)) this.chatDrafts.set(id, text)
      for (const [dir, text] of Object.entries(slice.guide)) this.guideDrafts.set(dir, text)
    }
    this.lastDraftSnapshot = JSON.stringify(this.draftsState)
  }

  // ============ 输入引用（design-file-reference §2） ============

  /** 引用读（无条目 = 空数组）：composer 挂载初始化 + chip 条渲染 */
  fileRefsFor(key: string): FileRef[] {
    return this.fileRefs.get(key) ?? []
  }

  /** 引用写：按 absolute 去重（同文件重复引用无意义）；emit 驱动 chip 条。
   *  文件引用异步预检体积（design-session-attachments §2b）：fstat 超
   *  MAX_FILEREF_BYTES 标 tooLarge（占位红 chip + 发送置灰）；stat 失败/
   *  null（浏览器 shim）不预检，发送侧 server 400 兜底。fire-and-forget：
   *  晚到标记误标重加的同路径 ref 仍是正确结果（文件没变还是超限）；mark
   *  时已删/已标则 no-op。catch 吞 IPC 通道异常（main 热重载窗口等——
   *  同 storeSet 惯例，防 unhandled rejection）。 */
  addFileRef(key: string, ref: FileRef) {
    const list = this.fileRefs.get(key) ?? []
    if (list.some((r) => r.absolute === ref.absolute)) return
    this.fileRefs.set(key, [...list, ref])
    this.emit()
    if (!ref.isDir) void this.prefillFileRefSize(key, ref.absolute).catch(() => {})
  }

  /** fstat 预检回标（addFileRef 内部调用）：超限置 tooLarge + emit。目标
   *  已删或已标时 no-op（map 恒产新数组，先判存在才动——review 2026-10-12） */
  private async prefillFileRefSize(key: string, absolute: string) {
    const size = await window.desktop.fsStatSize(absolute)
    if (size == null || size <= MAX_FILEREF_BYTES) return
    const list = this.fileRefs.get(key)
    if (!list?.some((r) => r.absolute === absolute && !r.tooLarge)) return
    this.fileRefs.set(key, list.map((r) => (r.absolute === absolute ? { ...r, tooLarge: true } : r)))
    this.emit()
  }

  removeFileRef(key: string, absolute: string) {
    const list = this.fileRefs.get(key)
    if (!list) return
    const next = list.filter((r) => r.absolute !== absolute)
    if (next.length === 0) this.fileRefs.delete(key)
    else this.fileRefs.set(key, next)
    this.emit()
  }

  clearFileRefs(key: string) {
    if (this.fileRefs.delete(key)) this.emit()
  }

  // ============ 会话附件（design-session-attachments §2） ============

  /** 附件读（无条目 = 空数组）；key 与引用/草稿同构（sessionID / 作用域目录） */
  attachmentsFor(key: string): Attachment[] {
    return this.attachments.get(key) ?? []
  }

  /** 附件写（追加；不去重——同名文件可能是不同内容，id 区分） */
  addAttachments(key: string, list: Attachment[]) {
    if (list.length === 0) return
    this.attachments.set(key, [...(this.attachments.get(key) ?? []), ...list])
    this.emit()
  }

  removeAttachment(key: string, id: string) {
    const list = this.attachments.get(key)
    if (!list) return
    const next = list.filter((a) => a.id !== id)
    if (next.length === 0) this.attachments.delete(key)
    else this.attachments.set(key, next)
    this.emit()
  }

  clearAttachments(key: string) {
    if (this.attachments.delete(key)) this.emit()
  }

  // ============ Tab 状态记忆（design-tab-state-memory） ============

  /** 作用域最后激活读：无记录 = undefined（冷启动/未记录 → 走 §7 记忆规则）；
   *  null = 引导页 */
  scopeActiveKeyFor(directory: string): string | null | undefined {
    return this.scopeActiveKeys.get(directory)
  }

  /** 记录用户意图的激活变更（挂点见 scopeActiveKeys 注释；恢复路径不得调用）。
   *  会话层落盘挂点（design-tab-session-restore §5）：全 kind 激活变更的公共漏斗
   *  （open*Tab 开即激活 / setActiveTab / closeTab 回退 / showGuidePage 都经此） */
  private recordScopeActive(directory: string, key: string | null) {
    if (directory) this.scopeActiveKeys.set(directory, key)
    this.persistTabSession()
  }

  /** 文件视图状态读（挂载初始化取模式 + 待恢复偏移） */
  fileViewStateFor(path: string): FilePosition | null {
    return this.fileViewStates.get(path) ?? null
  }

  /** 文件视图状态写：模式与当前模式偏移成对。不 emit（滚动高频，见字段注释） */
  setFileViewState(path: string, state: FilePosition) {
    this.fileViewStates.set(path, state)
  }

  /** 消息流滚动位置读（无条目 = 贴底默认） */
  chatScrollFor(sessionID: string): ChatPosition | null {
    return this.chatScrollTops.get(sessionID) ?? null
  }

  /** 消息流滚动位置写：null = 删条目（贴底）。不 emit（滚动高频，见字段注释） */
  setChatScroll(sessionID: string, value: ChatPosition | null) {
    if (value) this.chatScrollTops.set(sessionID, value)
    else this.chatScrollTops.delete(sessionID)
  }

  /** 专注态读（design-focus-mode §3.2b）：无条目 = 普通模式 */
  focusModeFor(key: string): boolean {
    return this.focusModes.get(key) ?? false
  }

  /** 专注态写：false = 删条目。不 emit（见字段注释） */
  setFocusMode(key: string, on: boolean) {
    if (on) this.focusModes.set(key, true)
    else this.focusModes.delete(key)
  }

  /** TOC 状态读（挂载恢复显隐选择 + 章节折叠） */
  tocStateFor(path: string): { visible?: boolean; folded: string[] } | null {
    return this.tocStates.get(path) ?? null
  }

  /** TOC 显隐用户选择写（与既有折叠条目合并；不 emit，见字段注释） */
  setTocVisible(path: string, visible: boolean) {
    const cur = this.tocStates.get(path)
    this.tocStates.set(path, { visible, folded: cur?.folded ?? [] })
  }

  /** TOC 章节折叠写（折叠标题文本列表；与既有显隐选择合并） */
  setTocFolded(path: string, folded: string[]) {
    const cur = this.tocStates.get(path)
    this.tocStates.set(path, { visible: cur?.visible, folded })
  }

  /** 图片视图状态读（挂载恢复缩放 + 待恢复平移偏移；无条目 = 默认适应窗口） */
  imageViewStateFor(path: string): { scale: number | null; left: number; top: number } | null {
    return this.imageViewStates.get(path) ?? null
  }

  /** 图片视图状态写：缩放与偏移成对。不 emit（滚轮/滚动高频，见字段注释） */
  setImageViewState(path: string, state: { scale: number | null; left: number; top: number }) {
    this.imageViewStates.set(path, state)
  }

  /** diff 视图状态读（无条目 = 缺省全展开 + 顶部） */
  diffViewStateFor(tabKey: string): { foldOpen: boolean; fileOpens: ReadonlyMap<string, boolean>; scrollTop: number } | null {
    return this.diffViewStates.get(tabKey) ?? null
  }

  /** diff 视图状态写。不 emit（滚动高频 + 折叠低频同 fileViewState 模式） */
  setDiffViewState(
    tabKey: string,
    state: { foldOpen: boolean; fileOpens: ReadonlyMap<string, boolean>; scrollTop: number },
  ) {
    this.diffViewStates.set(tabKey, state)
  }

  // ============ 文件树 ============

  async loadFileNodes(dirPath: string) {
    const client = this.client
    const directory = this.scopeQuery.directory
    if (!client || !directory) return
    const nodes = await client.listFiles(directory, dirPath).catch(() => null)
    // 闸门：在途请求落地时作用域可能已切走——旧目录节点不得污染新作用域文件树
    if (nodes && this.scopeQuery.directory === directory) {
      this.fileTreeNodes.set(dirPath, nodes)
      this.emit()
    }
  }

  toggleFileNode(path: string) {
    const dir = this.scopeQuery.directory
    if (!dir) return
    let set = this.fileTreeExpandedMemory.get(dir)
    if (!set) this.fileTreeExpandedMemory.set(dir, (set = new Set()))
    if (set.has(path)) {
      set.delete(path)
    } else {
      set.add(path)
      void this.loadFileNodes(path)
    }
    this.emit()
  }

  /**
   * 手动刷新整个文件树（标题栏刷新钮/右键菜单「刷新」，design-file-panel-context-menu
   * §2.3 2026-11-25 增补）：重列当前作用域**全部已加载目录**——根（"."）恒在
   * 重列集合内，并上 fileTreeNodes 的 key（本作用域曾展开过的子目录：key 只随
   * resetFileTree 整体清空，目录收起后保留，重列无害），逐 key 走 loadFileNodes
   * 即整树重拉；懒加载语义不变（未展开目录不预取），展开记忆不动
   * （design-file-tree-expand-memory）。根恒在的理由：loadFileNodes 吞错，根
   * 首载失败时 "." 不入 key 集、树区常驻「加载中…」且不自愈——刷新兼首载重试
   * （review 一轮 #1）；首载在途时刷新多发一次根请求，结果一致无害。
   * 落地闸门（loadFileNodes 内作用域守卫）自带切换/重连防御；调用方不经去抖
   * （scheduleTreeRefresh 是 watcher 事件合并，用户动作即时执行）。
   *
   * 在途转圈（2026-11-26 增补）：refreshingFileTree 置位驱动标题栏钮旋转，全部
   * 子请求落地清除（loadFileNodes 吞错必 resolve，成功/失败皆算完成）——转圈
   * 即真实获取进度，成功落地逐 key emit 重渲列表。**先清空再渲染**：触发即清
   * 空现树（树区回「加载中…」占位；展开记忆不动），FILE_TREE_REFRESH_BLANK_MS
   * 后才发起重列——清空帧先画出来，否则落地过快与清空 emit 同帧被 rAF 合帧
   * 吞掉，看不出刷新发生过（dev 联调实测）。**失败回填**（同日 review M1）：
   * 触发前快照节点，落地后缺失的 key 从快照补回——loadFileNodes 吞错不写入，
   * 远程 server 超时/5xx 下若不回填，根失败树区常驻「加载中…」不自愈、子目录
   * 失败呈「…」空壳（watcher 补拉闸门要求 key 已在 fileTreeNodes，丢了没人
   * 救），回填立即 emit。**最短呈现**：落地不足 FILE_TREE_SPINNER_MIN_MS 补足
   * 到最短再收。singleflight：在途（空白+重列+补足全程）期间重复触发不另起
   * 轮次（当轮在推进 = 合并进当轮；数据已落地的补足尾段点击被忽略，标记收后
   * 即可再刷）；切作用域经 resetFileTree 作废在途轮，代次守卫约束空白发起、
   * 落地、补足收标三处定时器。
   */
  refreshingFileTree = false
  private fileTreeRefreshSeq = 0

  refreshFileTree() {
    if (this.refreshingFileTree) return
    const keys = new Set([".", ...this.fileTreeNodes.keys()])
    const prev = new Map(this.fileTreeNodes) // 失败回填快照（清空前取）
    this.refreshingFileTree = true
    const seq = ++this.fileTreeRefreshSeq
    const startedAt = Date.now()
    // 先清空再渲染：现树立即撤下（展开记忆不动，key 集已快照进 keys）
    this.fileTreeNodes.clear()
    this.emit()
    const settle = () => {
      // 旧轮落地不清新轮标记：切作用域作废（resetFileTree 前进代次）与新刷新
      // 开启的轮次都使代次前进，代次不符 = 本轮已被取代，不得回填/收标记
      if (seq !== this.fileTreeRefreshSeq) return
      // 失败回填：重列失败的 key 不写入（loadFileNodes 吞错），从快照补回上次
      // 内容并立即渲染（不等转圈收）——树保持可用，watcher 补拉闸门可再武装
      let backfilled = false
      for (const [path, nodes] of prev) {
        if (!this.fileTreeNodes.has(path)) {
          this.fileTreeNodes.set(path, nodes)
          backfilled = true
        }
      }
      if (backfilled) this.emit()
      const clear = () => {
        // 补足窗口内切作用域/开新轮 → 代次前进，定时器同样不得收标记
        if (seq !== this.fileTreeRefreshSeq) return
        this.refreshingFileTree = false
        this.emit()
      }
      const rest = FILE_TREE_SPINNER_MIN_MS - (Date.now() - startedAt)
      // 收标至少滞后最后落地一拍（FILE_TREE_CLEAR_GAP_MS）：同拍 emit 被 rAF 合帧
      // 成一次渲染时，组件在 refreshing=true 帧的还原/重试被吞、跳顶复现（三轮
      // 评审 R6-1 遗留窗口，慢 server 重列 ≥ 最短转圈即触发）
      setTimeout(clear, Math.max(rest, FILE_TREE_CLEAR_GAP_MS))
    }
    // 空白窗口后才发起重列（发起前再查代次：窗口内切作用域 = 本轮作废，不发）
    setTimeout(() => {
      if (seq !== this.fileTreeRefreshSeq) return
      void Promise.all([...keys].map((path) => this.loadFileNodes(path)))
        // 防御：当前 loadFileNodes 吞错不可达 reject，但标记悬挂会锁死 singleflight
        // （转圈永转、后续点击全无效）——链路加空 catch 不赌将来不变
        .catch(() => {})
        .then(settle)
    }, FILE_TREE_REFRESH_BLANK_MS)
  }

  // ============ 文件监听失效（design-file-watcher） ============

  private fileReloadTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private fileReloadInflight = new Set<string>()
  private fileReloadDirty = new Set<string>()
  /** 文件内容加载在途（design-file-load-streaming）：key = absolutePath；
   *  值带 client 代别——换代后不合并（旧任务结果必被守卫丢弃） */
  private fileLoadInflight = new Map<string, { client: RestClient; task: Promise<void> }>()
  /** 进度上报节流时间戳（loadFileContent 在途条目按 path） */
  private fileLoadProgressAt = new Map<string, number>()
  private treeRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /**
   * 文件监听能力态（design-file-watcher §7.4，连接期缓存）：注册返回 404 且无
   * `_tag`（server 低于 v2.2.0，无此路由）或 503 且带 ServiceUnavailableError
   * （server 关闭文件监听）时置位——本次连接不再注册，teardown 重置
   */
  private fileWatchUnsupported = false
  /** 已注册监听的 file Tab：键 = Tab key；值 = 注册时的归属目录与时刻（续期判据）。
   *  `at: 0` = 注册失败待重试（对账每分钟重试） */
  private fileWatchArmed = new Map<string, { directory: string; at: number }>()
  /** 每个 Tab 最新监听操作的代次。旧回执不得改写新操作的状态 */
  private fileWatchLatestOperation = new Map<string, FileWatchOperation>()
  /** 每个 Tab 最新在途/排队操作。相同 client 的操作串行，避免迟到的 DELETE
   *  取消后续 POST；同目标重复注册合并，慢请求不会被对账重复发起 */
  private fileWatchInflight = new Map<
    string,
    { operation: FileWatchOperation; task: Promise<void> }
  >()
  private fileWatchOperationSeq = 0
  /** 监听重拉序号（file → 最近一次监听重拉的全局序号）：PDF 等不经 fileContents
   *  渲染的视图据此重载（§7.5）。全局单调计数，条目随 teardown 清空 */
  private fileReloadSeqs = new Map<string, number>()
  private fileReloadSeq = 0

  /** 监听重拉序号读取（PdfFrameView 消费）：undefined = 本次连接内无监听重拉 */
  fileReloadSeqFor(absolutePath: string): number | undefined {
    return this.fileReloadSeqs.get(absolutePath)
  }

  /**
   * `filesystem.changed` 统一入口（官方 app invalidateFromWatcher 同语义；v2 事件源
   * 见 design-file-watcher §7.2，v1 名 `file.watcher.updated` 已随契约删除）：
   * 内容失效 = 已打开文件 Tab 重拉；树失效 = 已加载目录重列。
   */
  private onFileWatcherEvent(directory: string, file: string, kind: string) {
    if (!file.startsWith("/")) return
    if (kind !== "add" && kind !== "change" && kind !== "unlink") return
    // 相对化：file 必须位于事件信封目录之内。之外的帧实测只有 git 元数据（服务端把
    // git 目录监听挂到 worktree location，index/refs 帧 file 在主仓 .git 内）——丢弃
    let rel: string
    if (file === directory) rel = ""
    else if (file.startsWith(directory + "/")) rel = file.slice(directory.length + 1)
    else return
    // .git 内（相对化判定，官方 app 同规则）：不得按绝对路径组件过滤——worktree
    // 可能物理位于项目 .git/ 之下（旧约定），绝对路径判定会误杀其全部事件
    if (rel === ".git" || rel.startsWith(".git/")) return

    // 内容失效：有已打开文件 Tab 才重拉（无 Tab 缓存不可见，重开必重拉）
    if (this.tabs.some((t) => t.kind === "file" && t.key === `file:${file}`)) {
      this.scheduleFileReload(file)
    }
    // 树失效：仅当前作用域（树只承载当前作用域；归属只认信封目录，不用路径前缀——
    // worktree 物理上可能在项目根内，scope=项目根时不得误刷）
    if (directory !== this.scopeQuery.directory) return
    if (kind === "change") {
      // 目录自身（已加载目录节点）重列；文件变化不改树形，不触发父目录重列
      const dirKey = rel === "" ? "." : rel + "/"
      if (this.fileTreeNodes.has(dirKey)) this.scheduleTreeRefresh(dirKey)
      return
    }
    // add/unlink：父目录已加载才重列（惰性树语义不变）
    const slash = rel.lastIndexOf("/")
    const parentKey = slash === -1 ? "." : rel.slice(0, slash) + "/"
    if (this.fileTreeNodes.has(parentKey)) this.scheduleTreeRefresh(parentKey)
  }

  /** 每路径去抖：burst（agent 连续写、git checkout）合并为一次重拉 */
  private scheduleFileReload(file: string) {
    const timer = this.fileReloadTimers.get(file)
    if (timer != null) clearTimeout(timer)
    this.fileReloadTimers.set(
      file,
      setTimeout(() => {
        this.fileReloadTimers.delete(file)
        void this.doFileReload(file)
      }, FILE_WATCH_DEBOUNCE_MS),
    )
  }

  /**
   * 监听重拉文件内容：singleflight + dirty 再武装——在途期间新事件只置 dirty，
   * 在途完成后补排一次，保证 fetch 期间落地的后续修改不丢。
   * 落地守卫同其余 async 路径：client 身份 + Tab 仍存在。
   * unlink 走同一路径：/file/content 报错 → 缓存落 error 条目 → FileView 错误态。
   */
  private async doFileReload(file: string) {
    if (this.fileReloadInflight.has(file)) {
      this.fileReloadDirty.add(file)
      return
    }
    const client = this.client
    const tab = this.tabs.find((t) => t.kind === "file" && t.key === `file:${file}`)
    if (!client || !tab || !tab.directory) return
    const prev = this.fileContents.get(file)
    this.fileReloadInflight.add(file)
    try {
      // directory = Tab 打开时作用域（非当前 scopeQuery）：Tab 跨作用域混排，
      // 事件到达时当前作用域可能已不是该 Tab 的
      const fc = await client.readFileContent(tab.directory, file, {
        ...(prev && !prev.error && prev.etag ? { ifNoneMatch: prev.etag } : {}),
      })
      if ("notModified" in fc) {
        // 304（design-file-cache-revalidate §2.4）：内容与缓存一致——watch 事件
        // 是去抖窗口内的竞态回执（或重复通知），条目/序号/watch 一律不动
        return
      }
      if (this.client !== client || !this.tabs.some((t) => t.key === `file:${file}`)) return
      this.fileContents.set(file, fileContentEntry(fc))
      // 内容真变化 = 新图：图片视图记忆（缩放/平移）作废（design-image-preview
      // §2.6）。监听重拉可在 Tab 非激活期间完成——切回挂载直读已是新内容，
      // ImagePreview 的 prevSrc 守卫无从触发（挂载时 src 即新值），须在此单点清；
      // prev 为 error 条目的恢复同样可能换图（error 期间无渲染，陈旧缩放不知
      // 何图所写），一并作废
      if (prev && (prev.error || fc.content !== prev.content)) this.imageViewStates.delete(file)
      // 监听重拉落地 → 序号前进：PDF 等不经 fileContents 渲染的视图据此重载
      // （design-file-watcher §7.5）；顺带补注册（记录缺失/归属目录变了/已满续期
      // 窗口/从失效态恢复）
      this.fileReloadSeqs.set(file, ++this.fileReloadSeq)
      this.armFileWatch(tab, fc, tab.directory, !!prev?.error)
      this.emit()
    } catch (e) {
      if (this.client !== client || !this.tabs.some((t) => t.key === `file:${file}`)) return
      // 死目录预期失败静默吸收（todo-error-body-tag #2）：保留旧内容不落错误态
      if (tab.directory && this.isExpectedLocationMiss(tab.directory, e)) return
      this.fileContents.set(file, {
        content: "",
        error: e instanceof Error ? e.message : String(e),
      })
      this.emit()
    } finally {
      this.fileReloadInflight.delete(file)
      if (this.fileReloadDirty.delete(file)) this.scheduleFileReload(file)
    }
  }

  /** 每目录键去抖：整目录波动（git checkout）合并为一次重列 */
  private scheduleTreeRefresh(dirKey: string) {
    const timer = this.treeRefreshTimers.get(dirKey)
    if (timer != null) clearTimeout(timer)
    this.treeRefreshTimers.set(
      dirKey,
      setTimeout(() => {
        this.treeRefreshTimers.delete(dirKey)
        void this.loadFileNodes(dirKey)
      }, FILE_WATCH_DEBOUNCE_MS),
    )
  }

  /** teardown 清理：连接拆除后不得再有监听重拉/树刷新落地 */
  private clearFileWatchTimers() {
    for (const timer of this.fileReloadTimers.values()) clearTimeout(timer)
    this.fileReloadTimers.clear()
    for (const timer of this.treeRefreshTimers.values()) clearTimeout(timer)
    this.treeRefreshTimers.clear()
    this.fileReloadInflight.clear()
    this.fileReloadDirty.clear()
  }

  // ---- 监听注册（design-file-watcher §7.3/§7.4）：v2 无全树监听，已打开文件的
  // 变化事件须本端逐文件向 server 注册（POST /api/experimental/fs/watch） ----

  /**
   * 串行执行同一 Tab 的监听操作。相同目标的 watch/restart 合并；restart 可顶替
   * watch。不同目标先等前一个同 client 操作收尾，避免迟到的 DELETE 取消新 POST。
   * 操作 id 是落地判据：关 Tab、归属变更、恢复重启都会使旧回执失效。
   */
  private runFileWatchOperation(
    key: string,
    kind: FileWatchOperation["kind"],
    directory: string,
    tab: TabEntity | null,
    run: (operation: FileWatchOperation) => Promise<void>,
  ): Promise<void> {
    const client = this.client
    const previous = this.fileWatchInflight.get(key)
    const prev = previous?.operation
    if (
      previous && tab && prev && prev.client === client && prev.directory === directory && prev.tab === tab &&
      (prev.kind === kind || (kind === "watch" && prev.kind === "restart"))
    ) {
      return previous.task
    }
    const operation: FileWatchOperation = {
      id: ++this.fileWatchOperationSeq,
      key,
      kind,
      client,
      directory,
      tab,
    }
    this.fileWatchLatestOperation.set(key, operation)
    const task = (async () => {
      if (previous && prev && prev.client === client) await previous.task.catch(() => {})
      await run(operation)
    })()
    this.fileWatchInflight.set(key, { operation, task })
    const settled = () => {
      if (this.fileWatchInflight.get(key)?.operation.id === operation.id) {
        this.fileWatchInflight.delete(key)
      }
      // drop 是最末代次时，连同代次记录清理；已有关闭后的新操作则不动
      if (kind === "drop" && this.fileWatchLatestOperation.get(key)?.id === operation.id) {
        this.fileWatchLatestOperation.delete(key)
      }
    }
    void task.then(settled, settled)
    return task
  }

  private fileWatchOperationCurrent(operation: FileWatchOperation): boolean {
    return this.client === operation.client &&
      this.fileWatchLatestOperation.get(operation.key)?.id === operation.id
  }

  private fileWatchTabCurrent(operation: FileWatchOperation): boolean {
    const tab = operation.tab
    return !!tab && this.tabs.find((t) => t.key === operation.key) === tab &&
      tab.directory === operation.directory
  }

  private clearFileWatchRecord(operation: FileWatchOperation): void {
    if (this.fileWatchArmed.get(operation.key)?.directory === operation.directory) {
      this.fileWatchArmed.delete(operation.key)
    }
  }

  /**
   * 注册文件监听：调用点 = 文件内容成功加载之后（doLoadFileContent / doFileReload
   * 的成功点）——此时才知内容类型（可刷新类型才注册），且天然排除无 file Tab 的
   * 加载（markdown 相对图片）。归属目录变了先取消旧目录的监听。`directory` =
   * 本次加载所用目录，须等于 Tab 归属目录（复用已开 Tab 改写归属后，旧目录的在途
   * 加载落地不注册）。
   * `recovered` = 本次加载前缓存是 error 条目（文件曾被删/目录曾死）。此时同目录
   * 的记录也须重启：server 监听的是**父目录**，父目录删除后重建监听即死，而记录
   * 未满续期窗口（§7.3，活体实证）。
   */
  private armFileWatch(tab: TabEntity, fc: FileContentData, directory: string, recovered: boolean): void {
    if (this.fileWatchUnsupported || tab.directory !== directory) return
    if (!fileWatchRefreshable(tab.key.slice("file:".length), fc)) {
      // 文本变成不可预览的二进制：既有监听不再有价值，随本次成功重拉取消
      this.dropFileWatch(tab.key)
      return
    }
    if (fileWatchRelativePath(directory, tab.key.slice("file:".length)) === null) {
      this.dropFileWatch(tab.key)
      return
    }
    const armed = this.fileWatchArmed.get(tab.key)
    if (armed && armed.directory !== directory) this.dropFileWatch(tab.key)
    if (armed?.directory === directory) {
      if (recovered || (armed.at > 0 && Date.now() - armed.at >= FILE_WATCH_REARM_MS)) {
        void this.restartFileWatch(tab, directory)
      } else if (armed.at === 0) {
        void this.requestFileWatch(tab, directory)
      }
      // 同目录成功记录：续期窗口内不重复
      return
    }
    void this.requestFileWatch(tab, directory)
  }

  /** 发注册请求；同目标的在途/排队请求合并 */
  private requestFileWatch(tab: TabEntity, directory: string): Promise<void> {
    const rel = fileWatchRelativePath(directory, tab.key.slice("file:".length))
    if (!this.client || rel === null) return Promise.resolve()
    return this.runFileWatchOperation(tab.key, "watch", directory, tab, (operation) =>
      this.performRequestFileWatch(operation, rel),
    )
  }

  /**
   * 执行注册并落记录。错误分族（§7.4）：
   * - 「无此路由（404 且无 `_tag`）/ server 关闭文件监听（503 且带
   *   ServiceUnavailableError）」→ 置能力态，本次连接不再注册；
   * - 文件不存在 / 目录已死 → 无可监听对象，清掉本操作的待重试记录；
   * - 其余（网络错误、400 等）→ 记为待重试（`at: 0`），对账每分钟重试。
   * 旧代次与旧 client 的回执不改本地状态。旧 POST 若实际成功，且没有同目标的新
   * 操作接管，则立即取消 server 侧监听。
   */
  private async performRequestFileWatch(operation: FileWatchOperation, rel: string): Promise<void> {
    const client = operation.client
    const tab = operation.tab
    if (!client || !tab || this.fileWatchUnsupported || !this.fileWatchOperationCurrent(operation) ||
        !this.fileWatchTabCurrent(operation)) return
    try {
      await client.watchFile(operation.directory, rel)
    } catch (e) {
      if (!this.fileWatchOperationCurrent(operation)) return
      if (!this.fileWatchTabCurrent(operation)) {
        this.clearFileWatchRecord(operation)
        return
      }
      if (e instanceof ApiError) {
        const unsupported = e.status === 404
          ? e.tag === undefined // 未知路由无错误体；已知路由的错误必带 _tag
          : e.status === 503 && e.tag === "ServiceUnavailableError" // 代理/网关的 503 不算
        if (unsupported) {
          this.clearFileWatchRecord(operation)
          this.fileWatchUnsupported = true
          return
        }
        if (e.tag === "FileNotFoundError" || e.tag === "LocationNotFoundError") {
          this.clearFileWatchRecord(operation)
          return
        }
      }
      this.fileWatchArmed.set(operation.key, { directory: operation.directory, at: 0 })
      return
    }
    // 换代：旧 server 的监听留到 24 小时过期，不向新连接发旧目录的取消
    if (this.client !== client) return
    if (!this.fileWatchOperationCurrent(operation)) {
      const latest = this.fileWatchLatestOperation.get(operation.key)
      const replacedBySameWatch = latest && latest.kind !== "drop" &&
        latest.client === client && latest.directory === operation.directory
      // 同目标的新操作会接管；否则这次迟到的成功必须取消，避免遗留监听
      if (!replacedBySameWatch) await this.sendUnwatchFile(client, operation.directory, rel)
      return
    }
    if (!this.fileWatchTabCurrent(operation)) {
      this.clearFileWatchRecord(operation)
      await this.sendUnwatchFile(client, operation.directory, rel)
      return
    }
    this.fileWatchArmed.set(operation.key, { directory: operation.directory, at: Date.now() })
  }

  /**
   * 重启监听（§7.3）：server 对已存在的记录只延长过期、**不重启监听**——监听已死
   * （父目录删除后重建）或记录满续期窗口时，须先 DELETE 再 POST。两步之间的极短
   * 窗口可能漏事件，由激活即重拉兜底。
   */
  private restartFileWatch(tab: TabEntity, directory: string): Promise<void> {
    const rel = fileWatchRelativePath(directory, tab.key.slice("file:".length))
    if (!this.client || rel === null) return Promise.resolve()
    return this.runFileWatchOperation(tab.key, "restart", directory, tab, async (operation) => {
      if (!operation.client || !this.fileWatchOperationCurrent(operation) ||
          !this.fileWatchTabCurrent(operation)) return
      this.clearFileWatchRecord(operation)
      await this.sendUnwatchFile(operation.client, directory, rel)
      await this.performRequestFileWatch(operation, rel)
    })
  }

  /** 取消注册并取消监听：关 Tab / 归属目录变更 / 内容已不可刷新。即使注册仍在途，
   *  也推进代次，使旧回执不能落记录；旧 POST 迟到成功时自行取消 */
  private dropFileWatch(tabKey: string): void {
    const armed = this.fileWatchArmed.get(tabKey)
    const tracked = this.fileWatchLatestOperation.has(tabKey)
    if (!armed && !tracked) return
    this.fileWatchArmed.delete(tabKey)
    const rel = armed
      ? fileWatchRelativePath(armed.directory, tabKey.slice("file:".length))
      : null
    void this.runFileWatchOperation(tabKey, "drop", armed?.directory ?? "", null, async (operation) => {
      if (operation.client && armed && rel !== null) {
        await this.sendUnwatchFile(operation.client, armed.directory, rel)
      }
    })
  }

  /** 取消请求 best-effort：失败忽略（删除窗口闸门拒绝、死目录、网络错误都属预期） */
  private async sendUnwatchFile(client: RestClient, directory: string, rel: string): Promise<void> {
    try {
      await client.unwatchFile(directory, rel)
    } catch {
      // best-effort
    }
  }

  /**
   * 对账定时器搭车续期（§7.3，D-7）：记录满续期窗口 → **重启**监听（DELETE + POST，
   * 单纯重新 POST 只延长过期）；待重试记录（`at: 0`）→ 直接重试注册。Tab 已关或
   * 归属目录已变的记录取消——后者的新目录监听由下次加载成功注册。
   */
  private rearmFileWatches(): void {
    if (this.fileWatchUnsupported) return
    const now = Date.now()
    // 快照遍历：重启会改记录表
    for (const [key, armed] of [...this.fileWatchArmed]) {
      const tab = this.tabs.find((t) => t.key === key)
      if (!tab || tab.directory !== armed.directory) {
        this.dropFileWatch(key)
        continue
      }
      if (armed.at === 0) void this.requestFileWatch(tab, armed.directory)
      else if (now - armed.at >= FILE_WATCH_REARM_MS) void this.restartFileWatch(tab, armed.directory)
    }
  }

  // ============ 设置 ============

  /** 设置弹窗打开时请求聚焦的页签（一次性提示，closeSettings 后回落 connection；
   *  provider/默认模型引导直达已随欢迎屏检查移除（design-welcome-screen §4，
   *  2026-09-06），现存调用方仅 connection（无项目空态）与无参 */
  settingsInitialTab: "connection" | "providers" | "appearance" | "defaults" = "connection"

  openSettings(tab?: "connection" | "providers" | "appearance" | "defaults") {
    if (tab) this.settingsInitialTab = tab
    this.settingsOpen = true
    this.pushOverlay()
  }

  closeSettings() {
    this.settingsOpen = false
    this.settingsInitialTab = "connection"
    this.popOverlay()
  }

  // ============ 欢迎屏（design-welcome-screen） ============

  closeWelcome() {
    this.welcomeOpen = false
    this.emit()
  }

  openProjectPicker() {
    if (this.pickerOpen) return
    this.pickerOpen = true
    this.pushOverlay()
  }

  closeProjectPicker() {
    this.pickerOpen = false
    this.popOverlay()
  }

  async saveProfiles(profiles: ConnectionProfile[], activeId: string | null) {
    // 模型开关切片清理（design-model-list D-ML-6）：开关跟服务器走，删除服务器
    // 即回收其 models.disabled 条目（profile 删除唯一入口 = 列表「删除」钮 → 本方法）。
    // model.defaults / project.state 等既有键的同类清理仍留待统一 profile 清理（见
    // design-agent-model-switch 第四轮「未处理」，本键先行是新键无历史包袱）
    let disabledChanged = false
    for (const prev of this.profiles) {
      if (profiles.some((p) => p.id === prev.id)) continue
      if (this.disabledModels[prev.id]) {
        const { [prev.id]: _omit, ...rest } = this.disabledModels
        void _omit
        this.disabledModels = rest
        disabledChanged = true
      }
    }
    this.profiles = profiles
    this.activeProfileId = activeId
    // 激活 profile 清空（删光/取消激活）= 无服务器 ⇒ 回欢迎页（同一 emit 内
    // 切换渲染分支，三栏空壳不闪现）
    if (!activeId) this.welcomeOpen = true
    await window.desktop.storeSet("connection.profiles", { profiles, activeId })
    if (disabledChanged) {
      await window.desktop.storeSet("models.disabled", this.disabledModels).catch(() => {})
    }
    this.emit()
  }

  // 首次渲染前读取。与连接初始化解耦，坏值只影响本项，不回写旧配置。
  async loadTheme() {
    const mode = await window.desktop.storeGet("theme.mode").catch(() => null)
    const family = await window.desktop.storeGet("theme.family").catch(() => null)
    this.themeMode = mode === "light" || mode === "dark" ? mode : "auto"
    this.themeFamily = family === "ocean" ? family : "default"
  }

  setThemeMode(mode: StoreShape["theme.mode"]) {
    this.themeMode = mode
    return this.saveTheme("mode", window.desktop.storeSet("theme.mode", mode))
  }

  setThemeFamily(family: StoreShape["theme.family"]) {
    this.themeFamily = family
    return this.saveTheme("family", window.desktop.storeSet("theme.family", family))
  }

  // main 串行写盘。失败仍保留本次选择，只提示对应项最近一次写入的结果。
  private themeWrites = { mode: 0, family: 0 }
  private async saveTheme(key: "mode" | "family", write: Promise<void>) {
    const revision = ++this.themeWrites[key]
    this.themeSaveFailed[key] = false
    this.emit()
    try {
      await write
    } catch {
      if (revision !== this.themeWrites[key]) return
      this.themeSaveFailed[key] = true
      this.emit()
    }
  }

  async setLocaleMode(mode: "auto" | "zh" | "en") {
    this.localeMode = mode
    await window.desktop.storeSet("locale.mode", mode)
    this.emit()
  }

  async setShowThinking(value: boolean) {
    this.showThinking = value
    await window.desktop.storeSet("chat.showThinking", value)
    this.emit()
  }

  // ============ 布局（design-layout-collapse） ============

  toggleLeftPanel() {
    this.layoutLeftCollapsed = !this.layoutLeftCollapsed
    // 手动翻转清除 auto 标记：用户接管本栏，回宽不再自动放回
    this.layoutLeftAutoCollapsed = false
    this.emit()
    this.persistLayout()
  }

  toggleRightPanel() {
    this.layoutRightCollapsed = !this.layoutRightCollapsed
    this.layoutRightAutoCollapsed = false
    this.emit()
    this.persistLayout()
  }

  /** 拖拽逐帧调宽：clamp 后写内存 + emit，不落盘（写放大防护，pointerup 走 persistLayout） */
  setPanelWidth(side: "left" | "right", px: number) {
    const v = clampPanelWidth(side, px)
    if (side === "left") {
      if (v === this.layoutLeftWidth) return
      this.layoutLeftWidth = v
    } else {
      if (v === this.layoutRightWidth) return
      this.layoutRightWidth = v
    }
    this.emit()
  }

  /** 布局整体落盘（toggle 即时 / 拖拽 pointerup 时）；失败静默（重启回退旧值，同 tabs.memory 取舍）。
   *  落盘口径 = 用户意图：折叠态过滤 auto 标记（collapsed && !autoCollapsed）——
   *  auto 收起是瞬态挤压缓解，不固化（否则窄窗下一次 toggle/拖宽顺带落盘会把
   *  临时收起写成持久偏好）；重启后按意图还原，窄窗再由 Shell 初评收起 */
  persistLayout() {
    void window.desktop
      .storeSet("layout.state", {
        leftWidth: this.layoutLeftWidth,
        rightWidth: this.layoutRightWidth,
        leftCollapsed: this.layoutLeftCollapsed && !this.layoutLeftAutoCollapsed,
        rightCollapsed: this.layoutRightCollapsed && !this.layoutRightAutoCollapsed,
      })
      .catch(() => {})
  }

  /** 窗口宽度变化驱动的自动收放（design-layout-collapse §2.6，边沿触发 +
   *  回差）：中栏下限 648 = 聊天区阅读下限 600 + padding 48（与 app.css
   *  --chat-min 同源）。
   *
   *  收起只在**宽→窄边沿**（上次评估时未挤、本次挤）发生：收起是一次性
   *  缓解，此后窗口在窄区间内继续 resize（含用户手动展开后拖动）不再重
   *  评——若每次 resize 都按"当前状态是否挤"重评，用户窄窗下手动展开的
   *  栏会被下一个小幅 resize 立即抢收回去，展开形同虚设。收起**两栏同时**
   *  （两栏合计才挤压中栏，单收其一不解决挤压且顺序无从选择；手动收起
   *  的栏不动、不置 auto）。放回按"放回后将展开的栏"合计计算阈值并加
   *  回差 64（若按当前已收起态算，收起后阈值缩小，窗口未真正回宽即放回、
   *  再收起，振荡）；只放回 auto 收起的栏（手动收起的尊重用户）。
   *
   *  auto 标记瞬态区分来源，手动 toggle 即接管。自动收放只写内存（emit
   *  不 persistLayout）：持久化口径是用户意图（见 persistLayout），重启窄窗
   *  由 Shell 初评再收 */
  applyAutoCollapse(windowWidth: number) {
    // 隐藏/未布局窗口（innerWidth 0）非真实几何信号，跳过（resize 事件再评）
    if (windowWidth <= 0) return
    const prev = this.lastAutoEvalWidth
    this.lastAutoEvalWidth = windowWidth
    const leftOpen = !this.layoutLeftCollapsed
    const rightOpen = !this.layoutRightCollapsed
    // 收起边沿：上次评估未挤 + 本次挤（首次评估 prev=null 视作未挤）
    const wasWide = prev == null || prev >= this.autoCollapseThreshold()
    if (!wasWide && windowWidth < this.autoCollapseThreshold()) return
    if (windowWidth < this.autoCollapseThreshold()) {
      if (!leftOpen && !rightOpen) return
      if (leftOpen) {
        this.layoutLeftCollapsed = true
        this.layoutLeftAutoCollapsed = true
      }
      if (rightOpen) {
        this.layoutRightCollapsed = true
        this.layoutRightAutoCollapsed = true
      }
      this.emit()
      return
    }
    // 放回：按"放回后将展开的栏"算阈值 + 回差；只放回 auto 收起的栏
    const leftRestore = this.layoutLeftAutoCollapsed
    const rightRestore = this.layoutRightAutoCollapsed
    if (!leftRestore && !rightRestore) return
    const restoreThreshold =
      (leftRestore || leftOpen ? this.layoutLeftWidth : 0) +
      (rightRestore || rightOpen ? this.layoutRightWidth : 0) +
      AUTO_COLLAPSE_CENTER_RESERVE +
      AUTO_COLLAPSE_HYSTERESIS
    if (windowWidth >= restoreThreshold) {
      if (leftRestore) {
        this.layoutLeftCollapsed = false
        this.layoutLeftAutoCollapsed = false
      }
      if (rightRestore) {
        this.layoutRightCollapsed = false
        this.layoutRightAutoCollapsed = false
      }
      this.emit()
    }
  }

  /** 当前布局下中栏开始被挤的窗口宽（展开栏合计 + 中栏下限） */
  private autoCollapseThreshold() {
    return (
      (this.layoutLeftCollapsed ? 0 : this.layoutLeftWidth) +
      (this.layoutRightCollapsed ? 0 : this.layoutRightWidth) +
      AUTO_COLLAPSE_CENTER_RESERVE
    )
  }

  // ============ 对账挂载 ============

  mountReconciler() {
    this.reconciler = new Reconciler({
      client: () => this.client,
      // 对账目录源 = 打开项目全集（与事件闸门同源；单全局流下无"订阅集"概念）
      getOpenedDirectories: () => this.openedDirectories(),
      getActiveSessions: () =>
        this.tabs
          .filter((t) => t.kind === "chat")
          .map((t) => ({ sessionID: t.key.slice(5), directory: t.directory! })),
      onSessionsSnapshot: (dir, sessions) => {
        // 按项目合并（不清空重置，按 directory 分域）；同一 dir 可能含多项目会话。
        // 身份归一（design-project-identity §3.3）：server 原值 pid 可能是旧行
        // id——归一分组，applySessionsSnapshot 内再归一一次（双防线）
        const byProject = new Map<string, Session[]>()
        for (const s of sessions) {
          const pid = normalizeProjectId(this.projectIdentity, s.projectID)
          const list = byProject.get(pid) ?? []
          list.push(s.projectID === pid ? s : { ...s, projectID: pid })
          byProject.set(pid, list)
        }
        for (const [pid, list] of byProject) {
          this.applySessionsSnapshot(pid, dir, list)
        }
        // v2 状态对账（V2D-3 修复，2026-09-29）：`GET /api/session/active` 全局
        // drain 集合双向 diff（M3a「无 /session/status 端点」裁定按当期契约正确，
        // active 端点系活体重新发现——完整 status 端点未随 2.0.18 发布）。
        // stale busy 清理不再依赖消息 finish 推断（仅覆盖开 Tab 会话）
      },
      onActiveSnapshot: (active, fetchedAt) => this.reconcileActiveSnapshot(active, fetchedAt),
      onMessagesSnapshot: (sessionID, msgs) => {
        // 两条 REST 合并漏斗之一（60s 周期/重连对账）：与 mergeMessagePage
        // 同经 mergeRestSnapshot——未投影物化项豁免 + 投影摘除（review 2026-10-10：
        // 漏传豁免会让 busy 排队消息被窗口删除复发，本提交核心场景被对账击穿）
        const merged = this.mergeRestSnapshot(sessionID, msgs)
        // 快照合并后补撤回（review 四轮 #1）：断线窗口丢 tool part 事件、
        // 重连仅经 REST 落地时，事件侧钩子不会触发——此处兜底；③转后台
        // 提示的缺口恢复、启动提示的 REST 重建同此；shell 通知重建 +
        // list 对账（design-shell-background 决策 2 挂点：60s/重连）
        this.reconcileStartNotices(sessionID)
        this.rebuildStartNotices(sessionID)
        this.reconcileConvertedNotices(sessionID)
        this.rebuildShellNotices(sessionID)
        this.reconcileShellTasks(sessionID)
        // 对账回填成功：清同形状 error 种子（挂载失败种子 vs 已回填内容的矛盾态，
        // review R3-P2）——回到无状态，重激活/上滚走正常种子
        const prev = this.sessionPages.get(sessionID)
        if (prev && prev.error && prev.nextCursor == null && !prev.exhausted && !prev.loading) {
          this.sessionPages.delete(sessionID)
        }
        // finish 推断兜底（断线期间完成的会话不再卡 busy）
        if (inferIdleFromMessages([...merged.values()].sort(sortMessages).map((m) => m.info))) {
          this.setSessionStatus(sessionID, { type: "idle" })
        }
      },
      onPendingSnapshot: (dir, permissions, questions) => {
        // 在途闸门：连接已拆或目录已出打开集合（in-flight reconcile 跨越了 teardown/
        // 关项目）时丢弃，防止写回已清空的 map
        if (!this.client || !this.openedDirectories().includes(dir)) return
        // 各类别独立合并；null = 该目录该类别抓取失败，保留本地
        mergePendingSnapshot(this.pendingPermissions, this.pendingQuestions, dir, permissions, questions)
      },
      onReconcileStateChange: (active) => {
        this.reconciling = active
        this.emit()
      },
      log: (...args) => console.debug("[reconcile]", ...args),
    })
  }

  /** 窗口 focus：kick 退避（design-sse-reconnect-recovery 的 resume 语义） */
  kickReconnect() {
    this.sseSubscriber?.reconnectNow()
  }

  // ============ 派生 ============

  chatEntries(sessionID: string): ChatEntry[] {
    // 空 user 消息剔除（同 openbuilder _isEmptyUser）：合成 text part 被过滤后
    // 无任何可渲染内容（非空 text / file / subtask）的 user 消息不进渲染列表，
    // 防空气泡（后台任务回执/compaction 续跑等纯合成消息）。parts 为空的歧义
    // 用 syntheticDroppedBySession 消解：见过合成 part = 已滤空 → 隐藏；未见过 =
    // 事件在途（message.updated 先于 part 事件）→ 保留（与乐观清理时序衔接：
    // 乐观已清、真实消息 parts 未到的窗口期仍显示）
    const synthDropped = this.syntheticDroppedBySession.get(sessionID)
    const msgs = [...(this.messagesBySession.get(sessionID)?.values() ?? [])].filter(
      (m) =>
        m.info.role !== "user" ||
        hasRenderableUserParts(m.parts) ||
        (m.parts.length === 0 && !synthDropped?.has(m.info.id)),
    )
    const optimistic = this.optimisticBySession.get(sessionID) ?? []
    const notices = this.noticesBySession.get(sessionID) ?? []
    const entries: ChatEntry[] = [
      ...msgs.map((data): ChatEntry => ({ kind: "message", data })),
      ...optimistic.map((data): ChatEntry => ({ kind: "optimistic", data })),
      ...notices.map((data): ChatEntry => ({ kind: "notice", data })),
    ]
    return sortEntries(entries)
  }
}

/** user 消息可渲染判定——与 MessageBlock user 分支渲染面一致（text 中的合成
 * part 已在 ingestion 过滤，此处再排除空文本；file 含无 source 的附件回灌） */
function hasRenderableUserParts(parts: Part[]): boolean {
  return parts.some(
    (p) =>
      (p.type === "text" && !isSyntheticTextPart(p) && ((p as TextPart).text ?? "").trim().length > 0) ||
      p.type === "file" ||
      p.type === "subtask",
  )
}
