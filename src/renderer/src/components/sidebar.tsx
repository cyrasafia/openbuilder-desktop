import { useEffect, useRef, useState, type CSSProperties, type DragEvent as ReactDragEvent } from "react"
import { flushSync } from "react-dom"
import { FolderGit2, FolderPlus, LoaderCircle, Plus, Settings, Trash2, TriangleAlert, X } from "lucide-react"
import { useI18n, useStore } from "../app"
import { ConfirmDialog } from "./confirm-dialog"
import { relativeTime, type Catalog } from "../i18n"
import type { Project, Session } from "@shared/api-types"
import type { SessionDotState } from "@shared/pending-requests"
import type { WorktreeDirtyCheck } from "../store/app-store"
import { SessionDot } from "./session-dot"
import { MIN_SERVER_VERSION_V2 } from "@shared/semver"
import { managedNoticeText } from "./managed-notice"
import { PanelResizeHandle } from "./panel-resize"

/** server icon.color 命名色 → --avatar-* token（与 openbuilder ProjectAvatar.namedColor 同源，mint 与 green 同色） */
const NAMED_AVATAR_COLORS: Record<string, string> = {
  mint: "var(--avatar-green)",
  green: "var(--avatar-green)",
  pink: "var(--avatar-pink)",
  blue: "var(--avatar-blue)",
  orange: "var(--avatar-orange)",
  purple: "var(--avatar-purple)",
  yellow: "var(--avatar-yellow)",
  red: "var(--avatar-red)",
  cyan: "var(--avatar-cyan)",
}

/** 哈希回退调色板（openbuilder _palette 同源同序，9 色不含 red），保证同名项目跨端同色 */
const AVATAR_PALETTE = [
  "var(--avatar-green)",
  "var(--avatar-blue)",
  "var(--avatar-orange)",
  "var(--avatar-purple)",
  "var(--avatar-pink)",
  "var(--avatar-mint)",
  "var(--avatar-yellow)",
  "var(--avatar-cyan)",
  "var(--avatar-violet)",
]

function avatarColor(name: string, named?: string): string {
  const hit = named ? NAMED_AVATAR_COLORS[named] : undefined
  if (hit) return hit
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) & 0x7fffffff
  return AVATAR_PALETTE[h % AVATAR_PALETTE.length]!
}

/** 图片源白名单（openbuilder 同款）：仅 data:/http(s):，其余 scheme 忽略走首字母 */
function avatarImageSrc(icon?: Project["icon"]): string | undefined {
  const src = icon?.override || icon?.url
  if (!src) return undefined
  return src.startsWith("data:") || src.startsWith("http://") || src.startsWith("https://") ? src : undefined
}

/**
 * 项目头像（参考 openbuilder ProjectAvatar，按桌面密度缩至 26px）：
 * 图片（`icon.override` > `icon.url`，data:/https:）覆盖于瓷片上，加载失败回退；
 * 无图 = 项目名首字母；色 = `icon.color` 命名色，缺失按名哈希（与移动端同色）。
 * 色框/淡染底仅字母瓷片有（同移动端 foregroundDecoration 仅 img==null），图片态裸图。
 */
function ProjectAvatar({ name, icon }: { name: string; icon?: Project["icon"] }) {
  const imgSrc = avatarImageSrc(icon)
  return (
    <span
      className={"project-avatar" + (imgSrc ? " has-img" : "")}
      style={{ "--avatar-color": avatarColor(name, icon?.color) } as CSSProperties}
      aria-hidden
    >
      {imgSrc && (
        <img
          className="project-avatar-img"
          src={imgSrc}
          alt=""
          onError={(e) => {
            // 失败回退字母瓷片：藏图并撤 has-img，恢复色框/淡染底
            const img = e.currentTarget
            img.style.display = "none"
            img.parentElement?.classList.remove("has-img")
          }}
        />
      )}
      {/* 有图时藏字母（openbuilder `img ?? Text` 同语义）：透明底 PNG 不透出底下字母 */}
      <span className="project-avatar-letter">{(Array.from(name.trim())[0] ?? "?").toUpperCase()}</span>
    </span>
  )
}

export function Sidebar() {
  const store = useStore()
  const { t } = useI18n()

  return (
    // 折叠 = display:none（design-layout-collapse §2.3）：组件仍挂载，文件树状态不因收起丢失。
    // Shell 仅在 welcomeOpen=false（有激活 profile）时渲染（2026-09-05 欢迎屏修订），
    // 无 profile 空态不会出现在左栏
    <aside className={"sidebar" + (store.layoutLeftCollapsed ? " collapsed" : "")}>
      <ProjectTree />

      {/* 服务器状态 + 设置行：置底常驻，不随项目区状态变化 */}
      <div className="sidebar-footer">
        <ServerStatus />
        <button className="icon-btn" title={t.settings} onClick={() => store.openSettings()}>
          <Settings size={12} aria-hidden />
        </button>
      </div>
      {/* 内缘调宽手柄（折叠时随面板 display:none 一并消失） */}
      {!store.layoutLeftCollapsed && <PanelResizeHandle side="left" />}
    </aside>
  )
}

/**
 * 服务器连接状态（左栏底部，与设置同行）：SSE/对账状态点 + 文案，点击打开设置；
 * connectionError 以 TriangleAlert 内联 + 悬浮提示可见——**只反映连接期失败**
 * （探活/managed 启动，2026-12-22 修订见 design-layout §6）；操作失败走
 * console.warn 日志，不进此指示。服务器版本不再展示。
 */
function ServerStatus() {
  const store = useStore()
  const { t } = useI18n()

  const state =
    store.connectionState === "streaming"
      ? "streaming"
      : store.connectionState === "degraded"
        ? "degraded"
        : store.connectionState === "connecting"
          ? "degraded"
          : "offline"

  const label =
    state === "streaming"
      ? t.statusStreaming
      : state === "degraded"
        ? t.statusDegraded
        : t.statusOffline

  const dotClass =
    state === "streaming" ? "running" : state === "degraded" ? "pending" : "error"

  const title = [
    store.activeProfile?.name,
    store.baseUrl,
    store.connectionError,
    // 版本下限提示与 managed 崩溃重启提示（design-managed-config §2/§3.2）
    store.serverVersionWarning
      ? t.serverVersionWarn
          .replace("{version}", store.serverVersionWarning.version)
          .replace(/\{min\}/g, MIN_SERVER_VERSION_V2)
      : null,
    store.managedNotice ? managedNoticeText(store.managedNotice, t) : null,
  ]
    .filter(Boolean)
    .join("\n")

  return (
    <button className="status-cluster" title={title} onClick={() => store.openSettings()}>
      {/* 基础 6px 裸点（非 session-* 族）：SVG 圆点（分数 DPR 防变形，见 app.css 状态点段） */}
      <span className={"status-dot " + dotClass}>
        <svg viewBox="0 0 6 6" aria-hidden="true">
          <circle cx="3" cy="3" r="3" />
        </svg>
      </span>
      <span>{label}</span>
      {store.connectionError && <TriangleAlert className="status-error" size={12} aria-hidden />}
    </button>
  )
}

/**
 * 项目/工作区两级树（有活跃 profile 时的左栏主体）。
 * 每项目 1 个顶级 entry 行（M1b 后无 global 拆分——v2 伪项目行与非 git 目录
 * 统一走普通项目行，见 design-v2-migration D 系列/plan-v2-protocol）：行视觉
 * 一致（头像 + 名称/路径两行），git 项目带 worktree 子行、伪项目无子行。
 * 项目行可拖拽排序（行序 = 打开序，松手按预览 DOM 序调 store.applyEntryOrder
 * 整体重排；实时预览式——拖动中列表即时重排、拖拽项在目标位渲染占位样式；
 * worktree 行不入拖拽、随项目组移动）。
 */
/**
 * worktree 删除确认的状态行文案（design-keyboard-shortcuts §4.1，2026-10-12
 * 修订）：预检四态 checking/clean/dirty/error → i18n 文案；dirty 插值 {count}
 * 文件数。undefined（无检查记录）不渲染状态行——渲染容忍，理论上不出现
 * （requestWorktreeDelete 即置 checking）。
 */
function worktreeCheckHint(t: Catalog, check: WorktreeDirtyCheck | undefined): string | undefined {
  if (!check) return undefined
  switch (check.state) {
    case "checking":
      return t.workspaceCheckPending
    case "clean":
      return t.workspaceCheckClean
    case "dirty":
      return t.workspaceCheckDirty.replace("{count}", String(check.count))
    case "error":
      return t.workspaceCheckFailed
  }
}

/**
 * 拖放移动的合法性判定坐标（design-session-tab-drag-move §2.3，review 二轮）：
 * dragstart 快照在拖拽手势内他端 `session.moved` 竞态下会过期——「当前目录」
 * 判定改按 findSession 实时值（Map 查询成本可忽略），无本地记录
 * （僵尸 Tab）回退快照（空字段本就匹配不到任何行）。提交侧守卫不受影响：
 * moveSession 全量复检，本判定只管高亮与目标设置。2026-12-22 跨项目放宽
 * （design-session-move-cross-project §3.4）：同项目条件删除，消费方只用
 * directory；projectId 保留在坐标结构中（design 裁定结构不变）。
 */
function dragScopeOf(
  store: { findSession: (id: string) => { projectID?: string; directory?: string } | null },
  drag: { sessionID: string; projectId: string; directory: string },
): { projectId: string; directory: string } {
  const live = store.findSession(drag.sessionID)
  return {
    projectId: live?.projectID ?? drag.projectId,
    directory: live?.directory ?? drag.directory,
  }
}

function ProjectTree() {
  const store = useStore()
  const { t } = useI18n()
  // 工作区删除确认在 store（pendingWorktreeDelete，design-keyboard-shortcuts
  // §4.1）：左栏删除钮与 Alt+⌫ 快捷键共用同一弹窗状态与路径，防两份入口漂移
  // 项目行拖拽排序（design-layout §3）：实时预览式——dragKey = 拖拽中的 entry 键，
  // dragSlot = 目标插入位（以"移除拖拽项后的数组"为坐标系，0..base.length）。
  // 拖动中列表即时重排：拖拽项在目标位渲染占位样式，源位间隙闭合。提交挂
  // dragend（源元素上恒触发——drop 只在松手于合法落区内才发，左栏外/快速
  // 拖动越界松手时浏览器直接取消只发 dragend），按松手时预览 DOM 序整体重排。
  // 注：原生拖拽期间页面收不到键盘事件（Chromium 嵌套拖拽循环吞掉输入），
  // Esc 原生取消与栏外松手在 dragend 层不可区分，故取消语义同样提交预览序。
  const [dragKey, setDragKey] = useState<string | null>(null)
  const [dragSlot, setDragSlot] = useState<number | null>(null)
  const treeRef = useRef<HTMLDivElement | null>(null)

  /** 插入位几何计算（design-layout §3，dragover 与 dragend 兜底共用）：clientY
   *  对 .project-row rects——光标落入某行的上/下 25% 区域 = 换位（插其前/后），
   *  中间 50% 滞回带保持当前插入位（null）——相比中线判定（50% 行程才翻转）
   *  换位行程减半，滞回带防抖。光标不在任何行内（行间空隙）= 最近边界；
   *  末行以下全部区域 = 末位（base.length）；占位行跳过 = 悬停占位维持 */
  function treeSlotAt(clientY: number): number | null {
    const rows = treeRef.current?.querySelectorAll<HTMLElement>(".tree-row.project-row")
    if (!rows) return null
    const EDGE_BAND = 0.25
    let next: number | null = null
    let hit = false
    for (let i = 0; i < rows.length; i++) {
      const rect = rows[i]!.getBoundingClientRect()
      if (previewEntries[i]?.key === dragKey) {
        // 悬停占位行 = 维持当前插入位
        if (clientY >= rect.top && clientY <= rect.bottom) hit = true
        continue
      }
      if (clientY < rect.top) {
        // 行间空隙/首行上方：最近边界 = 插到该行前
        next = i < slot ? i : i - 1
        hit = true
        break
      }
      if (clientY <= rect.bottom) {
        hit = true
        const baseIdx = i < slot ? i : i - 1
        if (clientY < rect.top + rect.height * EDGE_BAND) next = baseIdx
        else if (clientY > rect.bottom - rect.height * EDGE_BAND) next = baseIdx + 1
        break
      }
    }
    if (!hit) return base.length
    return next
  }

  const endDrag = () => {
    setDragKey(null)
    setDragSlot(null)
  }
  /** dragend 提交：按松手时预览 DOM 序整体重排（所见即所得）——读 tree 容器
   *  内 .project-group 的 data-entry-key 顺序调 applyEntryOrder，不经 slot 换算。
   *  （§修订）列表内松手先按松手坐标重算插入位并 flush 预览——预览经 dragover
   *  节拍（350ms±200ms）更新，快甩松手早于下一拍时预览滞后一拍，按最后预览
   *  提交会落错位；重算后落位 = 松手位置所见。列表外松手沿用最后预览（与
   *  dragover 作用域一致）；无坐标（falsy）不重算 */
  const handleDragEnd = (e: ReactDragEvent<HTMLDivElement>) => {
    if (dragKey && treeRef.current) {
      const { clientX: x, clientY: y } = e
      const rect = treeRef.current.getBoundingClientRect()
      if ((x || y) && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        const next = treeSlotAt(y)
        if (next != null) flushSync(() => setDragSlot(next))
      }
    }
    if (treeRef.current) {
      const keys = [...treeRef.current.querySelectorAll<HTMLElement>(".project-group")]
        .map((el) => el.dataset.entryKey)
        .filter((k): k is string => k != null)
      if (keys.length > 0) store.applyEntryOrder(keys)
    }
    endDrag()
  }

  const entries = store.openedEntries
  const current = store.currentProject
  const preview = store.scopePreview

  // Alt 预览光标滚入视野（design-keyboard-shortcuts §3 修订）：长列表光标移出
  // 视口时跟随；scrollIntoView 在 jsdom 缺失——可选调用（ProjectPicker 同例）
  useEffect(() => {
    treeRef.current?.querySelector<HTMLElement>("[data-scope-cursor]")?.scrollIntoView?.({ block: "nearest" })
  }, [preview])

  // 预览序：base = 移除拖拽项；slot 缺省 = 原位（dragIdx 在 base 中即原位）
  const dragIdx = dragKey ? entries.findIndex((e) => e.key === dragKey) : -1
  const base = dragIdx >= 0 ? entries.filter((_, i) => i !== dragIdx) : entries
  const slot = dragKey && dragSlot != null ? Math.max(0, Math.min(dragSlot, base.length)) : dragIdx
  const previewEntries =
    dragKey && dragIdx >= 0 && slot >= 0 && slot !== dragIdx
      ? [...base.slice(0, slot), entries[dragIdx]!, ...base.slice(slot)]
      : entries

  // 会话拖放移动的行级手势标记（design-session-tab-drag-move §2.6 修订；
  // 2026-12-22 跨项目放宽，design-session-move-cross-project §3.4）：渲染期
  // 算好每行对当前拖拽的手势——合法目标行 = 目录（任意已打开项目行皆可，
  // 行属已打开项目由渲染保证）；会话当前目录行 = "self"（放回原处手势）；
  // 无关行（移动在途/无拖拽）= 无标记。判定与行 dragover 同源（dragScopeOf
  // 实时值），随 store emit 重算
  const chatDrag = store.draggingChatTab
  const chatDragScope = chatDrag ? dragScopeOf(store, chatDrag) : null
  const moveGestureOf = (directory: string): string | undefined => {
    if (!chatDrag || !chatDragScope || store.isSessionMoving(chatDrag.sessionID)) return undefined
    return directory === chatDragScope.directory ? "self" : directory
  }

  // drop 缺席兜底（design-session-tab-drag-move §2.6 修订）：HTML 拖放处理模型按
  // 节拍循环（350ms±200ms）派发 dragover——快速甩入目标行立刻松手时，行 dragover
  // 未运行、目标未 arm，dragend 提交落空（表现为快甩不移动、悬停一拍才移动）。
  // dragend 恒触发且携松手坐标：按松手位置重放行级判定——命中合法行补 arm
  // （覆盖滞后的旧 arm），命中当前目录行补 disarm，未命中保持现状（粘滞语义）。
  // capture 级先于源 Tab 的 React onDragEnd 提交（file-ref 兜底同款不变量）；
  // elementFromPoint 存在性守卫（jsdom 未实现）；无坐标（falsy）不判位
  useEffect(() => {
    const onDragEnd = (e: DragEvent) => {
      const drag = store.draggingChatTab
      if (!drag || store.isSessionMoving(drag.sessionID)) return
      const { clientX: x, clientY: y } = e
      if (!x && !y) return
      if (typeof document.elementFromPoint !== "function") return
      const gesture = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-move-gesture]")?.dataset
        .moveGesture
      if (gesture === "self") store.setSessionDropTarget(null)
      else if (gesture && gesture !== store.sessionDropTarget) store.setSessionDropTarget(gesture)
    }
    window.addEventListener("dragend", onDragEnd, true)
    return () => window.removeEventListener("dragend", onDragEnd, true)
  }, [store])

  /** 选 entry 行（主工作区入口，worktree 态点击 = 回主工作区——openProject 内含切回） */
  const selectEntry = (key: string) => {
    if (store.isEntryActive(key)) return
    void store.openEntry(key)
  }

  /** 选工作区（项目内 worktree）；跨项目点击 = 开项目并直达该工作区（单次切换） */
  const selectWorkspace = (projectId: string, directory: string) => {
    if (projectId === current?.id) {
      if (store.currentWorkspace?.directory !== directory) void store.setCurrentWorkspace(directory)
      return
    }
    void store.setCurrentProject(projectId, directory)
  }

  return (
    <>
      <div className="sidebar-heading">
        <span>{t.projectsTitle}</span>
        <button
          className="icon-btn"
          title={t.openProject}
          onClick={() => store.openProjectPicker()}
        >
          <Plus size={12} aria-hidden />
        </button>
      </div>

      <div
        ref={treeRef}
        className="tree scroll"
        onDragOver={(ev) => {
          if (!dragKey) return
          // 容器整体为合法落区（含 worktree 行/行间空隙/列表空白/占位行）：
          // dragover preventDefault 让预览插入位在整个列表区域连续生效
          ev.preventDefault()
          ev.dataTransfer.dropEffect = "move"
          const next = treeSlotAt(ev.clientY)
          if (next != null) setDragSlot((prev) => (prev === next ? prev : next))
        }}
        onDrop={(ev) => {
          // 提交统一在 dragend（恒触发，任何释放位置都按预览序提交）；
          // 此处仅 preventDefault 屏蔽浏览器对拖拽数据的默认处理
          ev.preventDefault()
        }}
      >
        {previewEntries.map((e) => {
          // 项目行 = 主工作区入口（伪项目无 worktree 时 workspaces 自然为空）
          const isActive = store.isEntryActive(e.key)
          const isCurrentProject = e.project.id === current?.id
          const workspaces = store.workspacesOfProject(e.project.id)
          // Alt 预览光标（design-keyboard-shortcuts §3 修订）：entry 行按 key 命中
          const cursor = preview?.kind === "entry" && preview.key === e.key
          return (
            <div key={e.key} className="project-group" data-entry-key={e.key}>
              <div
                className={
                  "tree-row project-row" +
                  (isActive ? " active" : "") +
                  (cursor ? " scope-cursor" : "") +
                  (e.key === dragKey ? " dragging" : "") +
                  (store.sessionDropTarget === e.project.worktree ? " drop-target" : "")
                }
                data-scope-cursor={cursor ? "" : undefined}
                data-move-gesture={moveGestureOf(e.project.worktree)}
                draggable
                onClick={() => selectEntry(e.key)}
                onDragStart={(ev) => {
                  setDragKey(e.key)
                  setDragSlot(null)
                  // 自定义 MIME：内部键不以 text/plain 外泄（同 Tab 条拖拽约定）
                  ev.dataTransfer.setData("application/x-openbuilder-entry", e.key)
                  ev.dataTransfer.effectAllowed = "move"
                }}
                onDragEnd={handleDragEnd}
                onDragOver={(ev) => {
                  // 会话 Tab 拖放移动（design-session-tab-drag-move §2.3）：
                  // 项目行 = 主工作区目标（同右键菜单目标集）。合法性判定取
                  // store 带外登记（dragover 阶段 getData 禁读）+ 会话实时归属；
                  // 2026-12-22 跨项目放宽：任意已打开项目的行皆合法（同项目
                  // 条件删除）；移动 POST 在途不受理；悬停会话当前目录行 =
                  // 显式"放回原处"手势，清目标
                  const drag = store.draggingChatTab
                  if (!drag || store.isSessionMoving(drag.sessionID)) return
                  const scope = dragScopeOf(store, drag)
                  if (e.project.worktree === scope.directory) {
                    store.setSessionDropTarget(null)
                    return
                  }
                  ev.preventDefault()
                  ev.dataTransfer.dropEffect = "move"
                  store.setSessionDropTarget(e.project.worktree)
                }}
                onDrop={(ev) => {
                  // 提交统一在源 Tab 的 dragend（恒触发）；仅屏蔽默认处理（同 Tab 条）
                  ev.preventDefault()
                }}
              >
                <ProjectAvatar name={e.name} icon={e.project.icon} />
                <span className="project-main" title={e.directory}>
                  <span className="project-name">{e.name}</span>
                  <span className="project-path">{e.directory}</span>
                </span>
                {/* 指示器行内流式（名称/路径行尾），文本提前省略不与其重叠 */}
                <SessionIndicator sessions={store.sessionsInDirectory(e.project.id, e.directory)} />
                {/* 操作按钮 = 单个绝对定位带背景 overlay（hover 全行显示），不占行内流式空间，
                    名称/路径不再被隐藏按钮截断。工作区新增仅 git 项目（伪项目非 git 无
                    worktree），非当前项目点击不切当前项目、仅在其下创建 worktree
                    （createWorkspace 接 projectId）；关闭按钮任意已打开项目均可（closeEntry
                    按 key 工作，纯客户端状态，无副作用），单项目时无意义隐藏 */}
                {(
                  <div className="row-actions">
                    {e.project.vcs && (
                      <button
                        className="icon-btn row-action"
                        title={t.newWorkspace}
                        onClick={(ev) => {
                          ev.stopPropagation()
                          // 不弹窗：name 省略，由 server 生成随机 slug
                          void store.createWorkspace(e.project.id)
                        }}
                      >
                        <FolderPlus size={16} aria-hidden />
                      </button>
                    )}
                    {entries.length > 1 && (
                      <button
                        className="icon-btn row-action"
                        title={t.closeProject}
                        onClick={(ev) => {
                          ev.stopPropagation()
                          void store.closeEntry(e.key)
                        }}
                      >
                        <X size={16} aria-hidden />
                      </button>
                    )}
                  </div>
                )}
              </div>
              {/* 工作区跟随项目，全部展示（仅当前项目可新增/删除；伪项目无子行） */}
              {workspaces.map((w) => {
                // 删除中（非阻塞删除，design-layout §工作区行）：整行禁用样式、
                // 不可点击，右缘 loading 常显（替代 hover 才显的删除钮/指示点）
                const deleting = store.isWorkspaceDeleting(e.project.id, w.directory)
                // Alt 预览光标：工作区行按 projectId + directory 双匹配
                const wsCursor =
                  preview?.kind === "ws" && preview.projectId === e.project.id && preview.directory === w.directory
                return (
                  <div
                    key={w.directory}
                    className={
                      "tree-row ws-row" +
                      (deleting ? " deleting" : "") +
                      (isCurrentProject && store.currentWorkspace?.directory === w.directory ? " active" : "") +
                      (wsCursor ? " scope-cursor" : "") +
                      (store.sessionDropTarget === w.directory ? " drop-target" : "")
                    }
                    data-scope-cursor={wsCursor ? "" : undefined}
                    data-move-gesture={moveGestureOf(w.directory)}
                    onClick={() => {
                      if (deleting) return
                      selectWorkspace(e.project.id, w.directory)
                    }}
                    onDragOver={(ev) => {
                      // 会话 Tab 拖放移动（design-session-tab-drag-move §2.3）：
                      // worktree 行目标；合法性同项目行——2026-12-22 跨项目放宽，
                      // 他项目 worktree 行亦合法（deleting 行被 pointer-events:none
                      // 挡在 dragover 之前，无需另判）
                      const drag = store.draggingChatTab
                      if (!drag || store.isSessionMoving(drag.sessionID)) return
                      const scope = dragScopeOf(store, drag)
                      if (w.directory === scope.directory) {
                        store.setSessionDropTarget(null)
                        return
                      }
                      ev.preventDefault()
                      ev.dataTransfer.dropEffect = "move"
                      store.setSessionDropTarget(w.directory)
                    }}
                    onDrop={(ev) => {
                      // 提交统一在源 Tab 的 dragend（恒触发）；仅屏蔽默认处理
                      ev.preventDefault()
                    }}
                  >
                    <FolderGit2 className="ws-icon" size={16} aria-hidden />
                    <span className="tree-label" title={w.directory}>
                      {w.name}
                    </span>
                    {deleting ? (
                      <LoaderCircle className="typing-spinner ws-deleting" size={14} aria-label={t.deletingWorkspace} />
                    ) : (
                      <>
                        {/* 指示器行内流式（label 行尾），文本提前省略不与其重叠 */}
                        <SessionIndicator sessions={store.sessionsInDirectory(e.project.id, w.directory)} />
                        {/* 删除按钮 = 绝对定位带背景 overlay（hover 全行显示），不占行内流式
                            空间；非当前项目点击不切当前项目、仅删除该 worktree 并清理其
                            项目会话/Tab/记忆（removeWorkspace 接 projectId） */}
                        <div className="row-actions">
                          <button
                            className="icon-btn row-action"
                            title={t.deleteWorkspace}
                            onClick={(ev) => {
                              ev.stopPropagation()
                              store.requestWorktreeDelete(w.directory, e.project.id)
                            }}
                          >
                            <Trash2 size={16} aria-hidden />
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )
              })}
            </div>
          )
        })}
      </div>

      {/* 分支删除失败提示（design-worktree-branch-sync §2.3）：-D 失败（如分支
          被另一 worktree 检出）时提示用户分支未删除，10s 自动消失 */}
      {store.branchNotice && (
        <div className="branch-notice" title={store.branchNotice}>
          {t.branchDeleteFailedNotice.replace("{branch}", store.branchNotice)}
        </div>
      )}

      {store.pickerOpen && <ProjectPicker onClose={() => store.closeProjectPicker()} />}

      {store.pendingWorktreeDelete && (
        <ConfirmDialog
          title={t.confirmDeleteWorkspace}
          message={t.confirmDeleteWorkspaceMsg}
          hint={worktreeCheckHint(
            t,
            store.dirtyCheckFor(store.pendingWorktreeDelete.projectId, store.pendingWorktreeDelete.directory),
          )}
          hintTone={
            store.dirtyCheckFor(store.pendingWorktreeDelete.projectId, store.pendingWorktreeDelete.directory)
              ?.state === "dirty"
              ? "danger"
              : "default"
          }
          confirmLabel={t.confirm}
          cancelLabel={t.cancel}
          danger
          onConfirm={() => {
            // 非阻塞删除（design-layout §工作区行）：弹窗即关，删除态由
            // store.deletingWorkspaces 驱动左栏行禁用/loading，完成或失败
            // 复位由 removeWorkspace finally 兜底
            const pending = store.pendingWorktreeDelete
            if (pending) void store.removeWorkspace(pending.directory, pending.projectId)
          }}
          onClose={() => store.cancelWorktreeDelete()}
        />
      )}
    </>
  )
}

/**
 * 会话状态指示器（项目/工作区行右侧）：该作用域未归档、非 subagent 会话的状态。
 * 状态投影同移动端 design-agent-status-indicator + design-error-message §3：
 * waiting（待输入，琥珀静态）优先于 error（retry 退避重试，红光晕呼吸）优先于
 * running（busy 运行绿光晕呼吸）——消费 dotStateFor，sessionStatus 单一事实源；
 * 会话点统一走共享 SessionDot 组件（12px 盒 SVG 圆点，分数 DPR 防变形）。
 * ≤4 个逐会话状态点；>4 个按状态聚合计数 chip（2026-10-11 重设计，
 * design-indicator-aggregate-chip）：chip = SessionDot 状态圆点领头 + 中性数字
 * （1px 光学下移，见 .session-count-num），容器反色填充（未选中行填选中灰 /
 * 选中行填行底色）；未读 chip 一并纳入，chip 数字之和 = 会话总数。行内流式元素
 * （名称/路径行尾，flex-shrink:0），文本在其前省略不重叠；行 hover 时隐藏
 * （visibility 保占位）让位给操作 overlay。
 */
/** 导出仅为测试（sidebar 主体经 AppStore 全量驱动，不单测） */
export function SessionIndicator({ sessions }: { sessions: Session[] }) {
  const store = useStore()
  const { t } = useI18n()
  if (sessions.length === 0) return null
  let busyCount = 0
  let waitingCount = 0
  let errorCount = 0
  let failedCount = 0
  let unreadCount = 0
  const dots = sessions.map((s) => store.dotStateFor(s.id))
  for (const d of dots) {
    if (d === "waiting") waitingCount++
    else if (d === "error") errorCount++
    else if (d === "failed") failedCount++
    else if (d === "running") busyCount++
    else if (d === "unread") unreadCount++
  }
  const idleCount = sessions.length - busyCount - waitingCount - errorCount - failedCount - unreadCount
  // chip 渲染序（对齐移动端 2026-10-11 裁定，openbuilder design-unread-marker §5.1）：
  // 生命周期自左向右——running/error 呼吸态（自发迁移源）居左，经 failed/waiting
  // 至 unread/idle 收尾；为 0 的态省略，序与 title 列举一致
  const chipCounts: Array<[SessionDotState, number]> = [
    ["running", busyCount],
    ["error", errorCount],
    ["failed", failedCount],
    ["waiting", waitingCount],
    ["unread", unreadCount],
    ["idle", idleCount],
  ]
  const title = t.sessionIndicatorTitle
    .replace("{count}", String(sessions.length))
    .replace("{busy}", String(busyCount))
    .replace("{error}", String(errorCount))
    .replace("{failed}", String(failedCount))
    .replace("{waiting}", String(waitingCount))
    .replace("{unread}", String(unreadCount))
  return (
    <span className="session-indicator" title={title}>
      {sessions.length > 4 ? (
        chipCounts.map(([d, n]) =>
          n > 0 ? (
            <span key={d} className="session-count">
              <SessionDot state={d} />
              <span className="session-count-num">{n}</span>
            </span>
          ) : null,
        )
      ) : (
        sessions.map((s, i) => <SessionDot key={s.id} state={dots[i]} />)
      )}
    </span>
  )
}

interface PickerCandidate {
  key: string
  name: string
  path: string
  /** 「最近使用」时刻：time.active（活动打点）；active 0/缺省回退 updated（防御——现役 server 不会出现 0） */
  active: number
  icon?: Project["icon"]
}

export function ProjectPicker({ onClose }: { onClose: () => void }) {
  const store = useStore()
  const { t, locale } = useI18n()
  const [query, setQuery] = useState("")
  const [sel, setSel] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  // 新建项目流（design-new-project）：系统目录选择器 busy/错误态——错误内联不关弹窗可重试
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  // 在途创建的中止器（评审 R3）：弹窗被 Escape/遮罩关闭（卸载）即 abort，
  // 在途 resolve 完成后不再打开/切换作用域
  const createAbortRef = useRef<AbortController | null>(null)
  useEffect(() => () => createAbortRef.current?.abort(), [])

  // 打开即刷新发现源（M1a v2/A 语义）：v1 时代此处刷 global 发现快照
  // （scope=project 全量，新目录首个会话被闸门丢弃只能靠快照发现）；v2 下
  // 发现源 = 项目列表本身（非 git 目录 = 伪项目行），refresh 对应换成
  // syncWorktrees（重拉 listProjects——他端新目录即刻可见，不等 60s 定时器）
  useEffect(() => {
    void store.syncWorktrees()
    searchRef.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const opened = new Set(store.openedEntries.map((e) => e.key))
  // v2/A：选择器候选 = 全部项目行（含伪项目——非 git 目录），v1 global 行已退役。
  // 基底 = uniqueProjects（design-project-identity §3.4）：同路径多 projectID
  // （身份分裂）每路径只列当前行——不归一会「发布管理平台」式双行。
  // 时间显示/排序用 time.active（会话事件打点，server list 同序——对「最近在用」
  // 敏感）；updated 只反映元数据写入，会造成旧项目沉在顶部（2026-10-14 改）。
  // active 0/缺省回退 updated：现役 server 插入即打点（2.0.18 迁移回填存量），
  // 实际不会出现，此处为未校验 JSON/异常 server 的防御。
  const candidates: PickerCandidate[] = [
    ...store.uniqueProjects
      .filter((p) => !opened.has(p.id))
      .map((p) => ({
        key: p.id,
        name: p.name || p.worktree.split("/").pop() || p.id,
        path: p.worktree,
        active: p.time.active || p.time.updated,
        icon: p.icon,
      })),
  ].sort((a, b) => b.active - a.active)

  const kw = query.trim().toLowerCase()
  const visible = kw
    ? candidates.filter((c) => c.name.toLowerCase().includes(kw) || c.path.toLowerCase().includes(kw))
    : candidates
  const selClamped = Math.min(sel, Math.max(0, visible.length - 1))

  // 选中行可见（键盘 ↑↓）；scrollIntoView 在 jsdom 缺失——可选调用（open-with-dialog 同例）
  useEffect(() => {
    listRef.current?.querySelectorAll<HTMLElement>(".project-row")[selClamped]?.scrollIntoView?.({
      block: "nearest",
    })
  }, [selClamped, visible.length])

  /** 新建项目（design-new-project §4.3）：系统文件管理器选文件夹 → 注册/解析 → 直接打开。
   *  取消（null）= 无操作留在选择器；失败错误内联，弹窗不关可重试；成功关弹窗。
   *  弹窗在途被关闭 → abort，各 await 之间检查后静默返回（评审 R3） */
  const createProject = async () => {
    if (creating) return
    setCreating(true)
    setCreateError(null)
    const ac = new AbortController()
    createAbortRef.current = ac
    try {
      const dir = await window.desktop.openPathPicker()
      if (!dir || ac.signal.aborted) return
      await store.createProjectFromDirectory(dir, ac.signal)
      if (!ac.signal.aborted) onClose()
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : String(e))
    } finally {
      setCreating(false)
      if (createAbortRef.current === ac) createAbortRef.current = null
    }
  }

  return (
    <div className="dialog-mask" onClick={onClose}>
      <div
        className="dialog dialog-project"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // dialog 层 Escape（输入框 keydown 冒泡至此也覆盖）；
          // IME 组合中的 Escape 是取消候选词，不能顺手关弹窗
          if (e.nativeEvent.isComposing) return
          if (e.key === "Escape") onClose()
        }}
      >
        <div className="dialog-title dialog-title-row">
          <span>{t.openProject}</span>
          <button className="icon-btn" title={t.close} onClick={onClose}>
            <X size={14} aria-hidden />
          </button>
        </div>
        <input
          ref={searchRef}
          className="dialog-search"
          placeholder={t.projectSearchPlaceholder}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setSel(0)
          }}
          onKeyDown={(e) => {
            // IME 组合中的 Enter（fcitx5 确认候选词）不上屏误开项目，
            // 守卫惯例对齐 workspace.tsx / shortcuts.ts；Escape 由 dialog 层处理
            if (e.nativeEvent.isComposing) return
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault()
              const len = visible.length
              if (len === 0) return
              setSel(e.key === "ArrowDown" ? (selClamped + 1) % len : (selClamped - 1 + len) % len)
            } else if (e.key === "Enter") {
              e.preventDefault()
              const pick = visible[selClamped]
              if (pick) {
                void store.openEntry(pick.key)
                onClose()
              }
            }
          }}
        />
        <div className="dialog-body scroll" ref={listRef}>
          {visible.length === 0 && (
            <div className="tree-empty">{candidates.length === 0 ? t.empty : t.noProjectMatch}</div>
          )}
          {visible.map((c, i) => (
            <div
              key={c.key}
              className={"tree-row project-row" + (i === selClamped ? " selected" : "")}
              onMouseEnter={() => setSel(i)}
              onClick={() => {
                void store.openEntry(c.key)
                onClose()
              }}
            >
              <ProjectAvatar name={c.name} icon={c.icon} />
              <span className="project-main" title={c.path}>
                <span className="project-name">{c.name}</span>
                <span className="project-path">{c.path}</span>
              </span>
              <span className="tree-meta">{relativeTime(locale, c.active)}</span>
            </div>
          ))}
        </div>

        {/* 新建项目动作行（design-new-project §4.3）：错误左对齐内联，右侧动作钮。
            不进搜索框键盘流（↑↓/Enter 只作用于候选列表），Tab 可达 */}
        <div className="dialog-footer">
          {createError && (
            <span className="dialog-footer-error" title={createError}>
              {createError}
            </span>
          )}
          <button className="btn-tonal btn-new-project" disabled={creating} onClick={() => void createProject()}>
            {creating ? (
              <LoaderCircle className="typing-spinner" size={14} aria-hidden />
            ) : (
              <FolderPlus size={14} aria-hidden />
            )}
            <span>{creating ? t.newProjectCreating : t.newProject}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
