import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type ImgHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type WheelEvent,
} from "react"
import {
  AppWindow,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ChevronsRight,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  CircleStop,
  CircleX,
  CornerUpRight,
  ExternalLink,
  FileDiff,
  FolderGit2,
  Globe,
  ListTree,
  LoaderCircle,
  Maximize2,
  MessagesSquare,
  Plus,
  Rocket,
  RotateCcw,
  ShieldAlert,
  SquareTerminal,
  X,
} from "lucide-react"
import { useI18n, useStore } from "../app"
import { format, relativeTime } from "../i18n"
import type { Catalog } from "../i18n"
import { BoardView } from "./board-view"
import { filterRevertedEntries, type ChatEntry } from "@shared/message-merge"
import { extractErrorMessage, extractRetryMessage, isAbortError } from "@shared/message-error"
import { fileUrlOf } from "@shared/file-url"
import { csvDefaultDelimiter, isCsvPath, isPdfPath } from "@shared/file-kind"
import { toolChildSessionId, type BackgroundTask, type SessionNotice } from "@shared/session-notices"
import type {
  CommandInfo,
  Part,
  Session,
  SessionStatusValue,
  SubtaskPart,
  ToolPart,
} from "@shared/api-types"
import type { PendingPermission, PendingQuestion, SessionDotState } from "@shared/pending-requests"
import {
  CUSTOM_OPTION_VALUE,
  externalDirectoryPath,
  formVisibleSteps,
  permissionCommand,
} from "@shared/pending-requests"
import { SessionDot } from "./session-dot"
import { Markdown } from "./markdown"
import { decodeFileHref, messageFileLinks, resolveProjectPath } from "./message-autolink"
import type { StreamdownProps } from "streamdown"
import { defaultRemarkPlugins } from "streamdown"
import { splitFrontMatter } from "./markdown-frontmatter"
import {
  IMAGE_MIME_BY_EXT,
  isImagePath,
  markdownRewrittenImagePath,
  relativeImageRewrite,
} from "./markdown-image"
import { createPortal, flushSync } from "react-dom"
import { ModelSwitcherBar } from "./model-switcher"
import { CodeView } from "./code-view"
import { buildHtmlPreviewDocument } from "./html-preview"
import { CsvTableView } from "./csv-table"
import { openSearchPanel } from "@codemirror/search"
import type { EditorView } from "@codemirror/view"
import { collectHeadings, MdToc, type TocHeading } from "./md-toc"
import { FindBar, useFindRequester } from "./find-bar"
import { DiffView } from "./diff-view"
import { PdfFrameView } from "./pdf-frame-view"
import { OpenWithDialog } from "./open-with-dialog"
import { captureReading, restoreReading } from "../reading-anchor"
import { parseDiffTabKey, type AppStore, type TabEntity } from "../store/app-store"
import { closeTabInteractive } from "./tab-actions"
import { ConfirmDialog } from "./confirm-dialog"
import { TerminalView } from "./terminal-view"
import { BrowserTabView } from "./browser-tab-view"
import { FileRefChips, useFileRefInput, userFileChipItems } from "./file-ref"
import { AttachmentChips, AttachmentThumb, useAttachmentInput, userImageParts } from "./attachments"
import { useCtrlHeld } from "./ctrl-held"
import { useSelectionRestore } from "./selection-restore"
import {
  FocusComposer,
  focusSurfaceFadeClass,
  type FocusPhase,
  type FocusSelection,
} from "./focus-composer"

/** .tab 最小宽（px）——与 app.css `.tab` 的 min-width 同值，改一处须同步另一处 */
const TAB_MIN_W = 96
/** 溢出态常驻钮总宽（px）——「+」新建（lucide Plus，32 + 4 间距）+ overflow 钮
 *  （lucide ChevronsRight，32 + 4），与 app.css `.icon-btn.tabbar-new` /
 *  `.icon-btn.tabbar-overflow` 尺寸同源 */
const TABBAR_CHROME_W = 72

type StoreLike = ReturnType<typeof useStore>

/** Tab 展示标题（Tab 条与溢出菜单共用单一来源）：diff/board 固定文案（机器值不落
 *  store，i18n 映射）、浏览器欢迎页态本地化（store title 保持机器值，仅展示层映射）、
 *  其余 title 回退「未命名」 */
function displayTabTitle(tab: TabEntity, store: StoreLike, t: Catalog): string {
  return tab.kind === "diff"
    ? t.diffTitle
    : tab.kind === "board"
      ? t.boardTitle
      : tab.kind === "browser" && store.isBrowserWelcome(tab.key)
        ? t.browserWelcomeTitle
        : tab.title || t.untitled
}

/** 会话状态点（Tab 条与溢出菜单共用）：dotStateFor 直返——session-* 类映射收拢
 *  在共享 SessionDot 组件的 Record 穷尽映射（原三元链对新增状态静默回落灰点，
 *  unread 设计 §5.2 坑由此消除）；非 chat Tab 返回 null（无会话语义不显示） */
function tabDotState(tab: TabEntity, store: StoreLike): SessionDotState | null {
  return tab.kind === "chat" ? store.dotStateFor(tab.key.slice(5)) : null
}

/** 会话视图根的拖放接线（design-file-reference §3.3 修订 2026-12-08）：接收面 =
 *  视图根——中间栏会话面（消息流/空白/composer）任意位置松手即引用/入附件，
 *  不再要求拖到输入框附近。ChatView / 引导页共用；composer 自身不挂——嵌套
 *  双挂会让 drop 冒泡双路处理（附件 ingest 双入库），接线只在视图根一处。
 *  专注期 dragover/drop 早退不接收（design-focus-mode §6.2：chips 为隐藏面，
 *  落位零效果）；dragleave 只清占位 chip、无接收语义，不设相位守卫（专注期
 *  不可能在拖拽进行中翻转——原生拖拽期间页面收不到键盘输入） */
function viewDragProps(
  refInput: ReturnType<typeof useFileRefInput>,
  attachInput: ReturnType<typeof useAttachmentInput>,
  focusPhase: FocusPhase,
) {
  return {
    onDragOver: (e: DragEvent<HTMLDivElement>) => {
      if (focusPhase !== "off") return
      refInput.dragProps.onDragOver(e)
      attachInput.fileDragProps.onDragOver(e)
    },
    onDrop: (e: DragEvent<HTMLDivElement>) => {
      if (focusPhase !== "off") return
      refInput.dragProps.onDrop(e)
      attachInput.fileDragProps.onDrop(e)
    },
    onDragLeave: refInput.dragProps.onDragLeave,
  }
}

export function Workspace() {
  const store = useStore()
  const { t } = useI18n()
  // Tab 条只显示当前作用域的 Tab（全 kind 按 directory 匹配，2026-08-25 §18：
  // chat = 会话目录、diff = 作用域目录、file = 打开时作用域目录）
  const scopeDir = store.scopeQuery.directory
  const tabs = store.tabs.filter((tab) => tab.directory === scopeDir)
  const active = store.activeTab

  // 浏览器视图显隐协调（design-browser-tab §1.2）：激活 Tab + 无浮层才显示；
  // Tab 切换/作用域切换/设置弹窗与右键菜单（overlayCount）变化时重算
  useEffect(() => {
    store.syncBrowserViewVisibility()
  }, [store.activeTabKey, store.overlayCount, scopeDir, store])

  // 新开浏览器 Tab 待聚焦标记的作废闸门（design-browser-tab §1.3，2026-09-18）：
  // 任何激活路径（点 Tab/作用域切换/关闭回退等）最终都经 emit → 本 effect——激活
  // 移出待聚焦 Tab 即作废，防"新开后未及挂载即被顶替、首次切入误抢焦点"（review
  // 2026-09-18）；正常新开流：子组件 BrowserTabView 挂载 effect 先于本父 effect
  // 消费标记（React 子先于父），闸门空转不误伤
  useEffect(() => {
    store.invalidateBrowserOpenFocusUnless(store.activeTabKey)
  }, [store.activeTabKey, store])
  // 拖拽重排序（design-tab-drag-rename §1，2026-08-29 修订为实时预览式，参考
  // design-project-drag-reorder）：dragKey = 拖拽中 Tab；dragSlot = 目标插入位
  // （以"移除拖拽项后的作用域数组"为坐标系，0..base.length）。拖动中 Tab 条
  // 即时重排：拖拽项在目标位渲染占位样式，源位间隙闭合。提交挂 dragend（源
  // 元素上恒触发——drop 只在松手于合法落区内才发，Tab 条外/快速拖动越界松手
  // 时浏览器直接取消只发 dragend），按松手时预览 DOM 序整体重排（所见即所得，
  // 不经 slot 换算——换算与最后一次 dragover 的 setState 有竞态窗口）。
  // 注：原生拖拽期间页面收不到键盘事件，无 Esc 取消路径（同左栏项目行取舍）
  const [dragKey, setDragKey] = useState<string | null>(null)
  const [dragSlot, setDragSlot] = useState<number | null>(null)
  const tabbarRef = useRef<HTMLDivElement | null>(null)
  // 拖放移动的二次确认（design-session-tab-drag-move §2.4）：dragend 提交时
  // 会话进行中 → 挂 ConfirmDialog（确认 = moveSessionConfirmed 先停后移；
  // 取消 = 不停不移）。快照入 state，弹窗期间 Tab 被关由渲染守卫卸载
  const [pendingMove, setPendingMove] = useState<{ sessionID: string; directory: string } | null>(null)
  // 行内重命名（design-tab-drag-rename §2）：仅 chat Tab，双击进入
  const [renaming, setRenaming] = useState<{ key: string; value: string } | null>(null)
  // Tab 右键菜单（design-session-tab-context-menu §2.1）：仅 chat Tab 提供
  // 重命名/fork；file/diff/terminal/browser Tab 无会话语义，右键仅屏蔽浏览器默认菜单。
  // 菜单目标 = 被右键的 Tab（快照入 state——菜单存活期内 Tab 列表/标题变化不重定目标）
  const [menu, setMenu] = useState<{ x: number; y: number; tab: TabEntity } | null>(null)

  // ---- Tab 条溢出布局（design-tab-overflow，2026-09-22 三修终案）----
  // 溢出菜单开合锚点（快照坐标入 state，同右键菜单惯例）；菜单内容随渲染
  // 保持实时（关 Tab 即时收缩列表），溢出集为空时菜单不渲染（自然关闭）。
  // overflow 钮（ChevronsRight）元素 ref 传给菜单做锚点豁免（review 2026-09-22：菜单的 capture 级
  // 外部 mousedown 会先于钮的 click 关闭菜单、click 的 toggle 又重开——锚点
  // 豁免让 mousedown 放行、click 走 toggle，同 model-switcher Popover 先例）
  const [overflowMenu, setOverflowMenu] = useState<{ x: number; y: number } | null>(null)
  const overflowBtnRef = useRef<HTMLButtonElement | null>(null)

  // 壳层分支（openedProjects 空）会卸载/重挂 tabbar DOM，监听类 effect 依赖
  // hasProjects 翻转重挂，防闭包持已卸载旧节点
  const hasProjects = store.openedProjects.length > 0
  // 容器宽度经 ResizeObserver 维护（窗口缩放/侧栏收展响应）；0 = 未测得，
  // 视为无溢出（Infinity 容量）防挂载首帧闪空条
  const [barWidth, setBarWidth] = useState(0)
  useEffect(() => {
    const el = tabbarRef.current
    if (!el || !hasProjects) return
    const ro = new ResizeObserver(() => setBarWidth(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [hasProjects])

  const endDrag = () => {
    setDragKey(null)
    setDragSlot(null)
  }
  /** 插入位几何计算（design-tab-drag-rename §1，dragover 与 dragend 兜底共用，
   *  项目行判定水平化）：clientX 对 .tab rects——左/右 25% 边缘带换位，中间
   *  50% 滞回带保持当前插入位（null）——预览换位后 Tab 移位，滞回带吸收移位量
   *  防抖。光标不在任何 Tab 内（Tab 间空隙）= 最近边界；末位 Tab 右半以远全部
   *  区域（含条尾）= 末位（base.length）；占位 Tab 跳过 = 悬停占位维持。
   *  命中元素经 key 反查其在 base 的真实下标（review 2026-09-22：原
   *  「i < slot ? i : i-1」位置算术只对连续前缀成立——溢出切片后可见集
   *  非连续（保位项穿插/中段项移除），DOM 序 ≠ base 序，位置算术会落错槽
   *  甚至静默 no-op；保位/溢出未激活的常规路径下两法等价） */
  function tabSlotAt(clientX: number): number | null {
    const els = tabbarRef.current?.querySelectorAll<HTMLElement>(".tab")
    if (!els) return null
    const EDGE_BAND = 0.25
    const baseIndexOf = new Map(base.map((tb, i) => [tb.key, i] as const))
    let next: number | null = null
    let hit = false
    for (let i = 0; i < els.length; i++) {
      const rect = els[i]!.getBoundingClientRect()
      if (els[i]!.dataset.tabKey === dragKey) {
        // 悬停占位 Tab = 维持当前插入位
        if (clientX >= rect.left && clientX <= rect.right) hit = true
        continue
      }
      // 可见非拖拽项必属 base（占位项已 continue），查无属不可达防御
      const baseIdx = baseIndexOf.get(els[i]!.dataset.tabKey ?? "")
      if (baseIdx == null) continue
      if (clientX < rect.left) {
        // Tab 间空隙/首 Tab 左侧：最近边界 = 插到该 Tab 前
        next = baseIdx
        hit = true
        break
      }
      if (clientX <= rect.right) {
        hit = true
        if (clientX < rect.left + rect.width * EDGE_BAND) next = baseIdx
        else if (clientX > rect.right - rect.width * EDGE_BAND) next = baseIdx + 1
        break
      }
    }
    if (!hit) return base.length
    return next
  }

  /** dragend 提交：按松手时预览 DOM 序整体重排（所见即所得）——读 tabbar 容器
   *  内 .tab 的 data-tab-key 顺序调 applyTabOrder，不经 slot 换算。
   *  移动分支（design-session-tab-drag-move §2.1）：拖放目标非空 = 预览是
   *  "移动"，任意释放位置都提交移动（dragend 恒触发，同重排序提交语义）；
   *  进行中会话先挂二次确认。登记与 dragend 源一致性校验（纵深加固，
   *  review）：非本 Tab 的 dragend 不消费异常残留的登记/目标，照常重排序。
   *  重排序分支（§1 修订）：条内松手先按松手坐标重算插入位并 flush 预览——
   *  预览经 dragover 节拍（350ms±200ms）更新，快甩松手早于下一拍时预览滞后
   *  一拍，按最后预览提交会落错位；重算后落位 = 松手位置所见。条外松手沿用
   *  最后预览（与 dragover 作用域一致）；无坐标（falsy）不重算 */
  const handleDragEnd = (e: DragEvent<HTMLDivElement>) => {
    const drag = store.draggingChatTab
    const moveDir = drag ? store.takeSessionDropTarget() : null
    if (drag && moveDir && moveDir !== drag.directory && dragKey === `chat:${drag.sessionID}`) {
      if (store.isSessionActive(drag.sessionID)) {
        setPendingMove({ sessionID: drag.sessionID, directory: moveDir })
      } else {
        void store.moveSession(drag.sessionID, moveDir)
      }
      endDrag()
      return
    }
    if (dragKey && tabbarRef.current) {
      const { clientX: x, clientY: y } = e
      const rect = tabbarRef.current.getBoundingClientRect()
      if ((x || y) && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        const next = tabSlotAt(x)
        if (next != null) flushSync(() => setDragSlot(next))
      }
    }
    if (tabbarRef.current) {
      const keys = [...tabbarRef.current.querySelectorAll<HTMLElement>(".tab")]
        .map((el) => el.dataset.tabKey)
        .filter((k): k is string => k != null)
      if (keys.length > 0) store.applyTabOrder(keys)
    }
    endDrag()
  }
  // 拖拽中 Tab 被移除的兜底（review 发现）：他端删会话经 SSE closeTab 卸载源
  // .tab 节点后 dragend 不再派发，残留 dragKey 会让容器 dragover 对后续无关
  // 拖拽误 preventDefault（显示 move 落点光标）——dragKey 失效即清拖拽态；
  // 预览侧另有 dragIdx 守卫（拖拽中回原序），两道防线互不依赖。
  // chat Tab 拖放移动登记（store.draggingChatTab）随同一守卫清空（design-session-tab-drag-move §2.2）
  useEffect(() => {
    if (dragKey && !tabs.some((tb) => tb.key === dragKey)) {
      if (store.draggingChatTab != null) store.cancelChatTabDrag()
      setDragKey(null)
      setDragSlot(null)
    }
  }, [dragKey, tabs])

  // 拖拽中 Workspace 整体卸载（openedProjects 清空切壳层）同致 dragend 失派发：
  // unmount 清 store 拖拽登记（残留 sessionDropTarget 会让左栏行滞留高亮）
  useEffect(
    () => () => {
      if (store.draggingChatTab != null) store.cancelChatTabDrag()
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store],
  )

  // 移动目标与插入位预览互斥（design-session-tab-drag-move §2.1，review 修订）：
  // 目标行高亮期间清 dragSlot——Tab 条回原序（拖拽项占位回源位），预览单一
  // 指向"移动"；悬停回 Tab 条时 dragover 重设插入位（互斥另一向，行内实现）
  useEffect(() => {
    if (store.sessionDropTarget != null && dragSlot != null) setDragSlot(null)
  }, [store.sessionDropTarget, dragSlot])

  // 重命名编辑会话保存/恢复（selection-restore，2026-09-30）：失焦不提交
  // （IME 切换的瞬时 blur→focus 反弹不退出编辑态），回焦恢复光标续编辑；
  // 提交收敛于 Enter/Escape/换目标三条显式路径
  const renameSel = useSelectionRestore()
  // 重命名目标 Tab 被外部关闭（SSE 删会话/收敛）时清悬挂的 renaming（同
  // dragKey 失效守卫模式）。判定用**未过滤的 store.tabs**：作用域过滤数组
  // 会把"切作用域看一眼"误判为 Tab 已关——草稿静默丢弃（切回原作用域本
  // 可恢复编辑，2026-09-30 review 发现）；真关闭时补 renameSel.clear()，
  // 与 Enter/Escape 提交路径的状态清理对齐（残留快照与未来标题恰好等值
  // 的 Tab 会发生光标串台）。依赖 tabs（作用域数组）仅为触发时机——作用域
  // 切换/scopeDir 变化都会产生新数组引用，真关闭的 SSE emit 同样如此
  useEffect(() => {
    if (renaming && !store.tabs.some((tb) => tb.key === renaming.key)) {
      renameSel.clear()
      setRenaming(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renaming, tabs])
  const commitRename = (tab: { kind: string; key: string; title: string }) => {
    // 任何路径的提交都结束编辑会话（下次聚焦走全选默认）
    renameSel.clear()
    if (!renaming || renaming.key !== tab.key) return
    const value = renaming.value.trim()
    setRenaming(null)
    if (tab.kind === "chat" && value && value !== tab.title) {
      void store.renameSession(tab.key.slice(5), value)
    }
  }

  // 预览序：base = 移除拖拽项的作用域数组；slot 缺省 = 原位（dragIdx 在 base
  // 中即原位）。dragIdx 守卫：拖拽中 Tab 被关（快照/会话删除）不崩溃回原序
  const dragIdx = dragKey ? tabs.findIndex((tb) => tb.key === dragKey) : -1
  const base = dragIdx >= 0 ? tabs.filter((_, i) => i !== dragIdx) : tabs
  const slot = dragKey && dragSlot != null ? Math.max(0, Math.min(dragSlot, base.length)) : dragIdx
  const previewTabs =
    dragKey && dragIdx >= 0 && slot !== dragIdx
      ? [...base.slice(0, slot), tabs[dragIdx]!, ...base.slice(slot)]
      : tabs

  // ---- 溢出切片（design-tab-overflow §2）：作用域预览序上的可见前缀 + 保位集 ----
  // 容量 = 纯公式：溢出态每个 Tab 恰为 TAB_MIN_W（border-box），capacity =
  // floor((barWidth - 常驻钮宽)/TAB_MIN_W)；barWidth 未测得（0）= 视为无限容量。
  // 保位集 = 激活（激活 Tab 恒可见，保 DOM 相对序不重排 store）+ 拖拽中项（预览
  // 重排把它推出当前前缀时占位保源节点不卸载，否则 dragend 失派发残留 dragKey
  // ——「拖拽中 Tab 被移除」守卫只覆盖 store 侧移除）。保位判定按**定点迭代
  // 收敛**（review 2026-09-22：原按 `idx >= capacity` 一刀切，激活先保位后前缀
  // 缩一位，恰落 capacity-1 的拖拽项漏保被卸载卡死拖拽；后加入的保位项会再把
  // 前缀缩一位、可能把刚落在旧前缀边缘的先序保位项挤出——两轮即收敛，保位项
  // 至多 2 个且每轮只增不删）；可见总数恒 = capacity（保位几个、前缀就少几个）
  const capacity = barWidth > 0 ? Math.floor((barWidth - TABBAR_CHROME_W) / TAB_MIN_W) : Infinity
  const keepIdx = new Set<number>()
  const activeIdx = previewTabs.findIndex((tb) => tb.key === store.activeTabKey)
  const dragPreviewIdx = dragKey ? previewTabs.findIndex((tb) => tb.key === dragKey) : -1
  const mustKeep = [activeIdx, dragPreviewIdx].filter((i) => i >= 0)
  let keepGrew = true
  while (keepGrew) {
    keepGrew = false
    for (const idx of mustKeep) {
      // 不入保位集时该项仅当 i < 当前前缀（capacity - 已保位数）才可见
      if (!keepIdx.has(idx) && idx >= capacity - keepIdx.size) {
        keepIdx.add(idx)
        keepGrew = true
      }
    }
  }
  const prefix = capacity - keepIdx.size
  const visibleTabs =
    previewTabs.length > capacity
      ? previewTabs.filter((_, i) => i < prefix || keepIdx.has(i))
      : previewTabs
  const overflowTabs = visibleTabs === previewTabs ? [] : previewTabs.filter((tb) => !visibleTabs.includes(tb))

  // 溢出清空时复位菜单开合态（review 2026-09-22 二轮）：菜单经渲染守卫卸载
  // （行内 × 关掉最后一个溢出 Tab / 他端 SSE 关闭 / 窗口放宽容量增大）时任何
  // 关闭回调都不经走——残留态会在溢出复现时**自发重挂**菜单（过期锚点 + 抢
  // 焦点 + 压浮层），且 overflow 钮 toggle 方向反转（首点变关）；复位保证开合恒为
  // 用户显式动作
  useEffect(() => {
    if (overflowMenu && overflowTabs.length === 0) setOverflowMenu(null)
  }, [overflowMenu, overflowTabs.length])

  // 无项目空状态（design-layout §4 末）：未打开任何项目时中栏只有「打开项目」
  // 引导（左栏树为空、右栏无文件树）；无激活 profile（无服务器）时 Shell 不渲染
  // （2026-09-05 欢迎屏修订），此分支只见于「有 profile 但连接未建立」——引导
  // 打开设置（连接页签），同 sidebar 空态惯例
  if (store.openedProjects.length === 0) {
    return (
      <main className="workspace">
        <div className="workspace-empty">
          <FolderGit2 size={28} aria-hidden />
          <div className="workspace-empty-hint">{t.noProjectOpenHint}</div>
          {store.getActiveClient() ? (
            <button className="btn-primary" onClick={() => store.openProjectPicker()}>
              {t.openProject}
            </button>
          ) : (
            <button className="btn-primary" onClick={() => store.openSettings("connection")}>
              {t.openSettings}
            </button>
          )}
        </div>
      </main>
    )
  }

  // 「移动到」目标组（design-session-move-cross-project §3.3）：全部已打开
  // 项目按项目分组——当前项目组最前，其余按 openedEntries 左栏行序
  // （openedProjects 是 server 快照序，非用户所见序）；组内首项 = 主工作区、
  // 后列 worktree 库存；会话当前目录项排除，组内目标全被排除时整组跳过
  let menuMoveGroups: Array<{
    key: string
    project: string
    targets: Array<{ name: string; directory: string }>
  }> = []
  if (menu) {
    // 渲染前提 = 源项目已打开（与 moveSession 的 sourceOpened 守卫同口径，
    // design-session-move-cross-project §3.3）：僵尸 Tab（源项目已关闭/快照
    // 间隙）目标项可点但守卫静默 no-op——「点了没反应」不如隐藏整段。
    // 重命名/Fork 不受影响（各自有目录解析兜底）
    const menuSession = store.findSession(menu.tab.key.slice(5))
    const sourceOpened =
      menuSession != null && store.openedProjects.some((p) => p.id === menuSession.projectID)
    if (sourceOpened) {
      const entries = store.openedEntries
      const currentIdx = entries.findIndex((e) => e.key === menu.tab.projectId)
      const ordered =
        currentIdx > 0
          ? [entries[currentIdx]!, ...entries.slice(0, currentIdx), ...entries.slice(currentIdx + 1)]
          : entries
      menuMoveGroups = ordered
        .map((e) => ({
          key: e.key,
          project: e.name,
          targets: [
            { name: t.mainWorkspace, directory: e.project.worktree },
            ...store.workspacesOfProject(e.key),
          ].filter((target) => target.directory !== menu.tab.directory),
        }))
        .filter((group) => group.targets.length > 0)
    }
  }

  return (
    <main className="workspace">
      <div
        ref={tabbarRef}
        className="tabbar"
        // 拖放移动手势标记（design-session-tab-drag-move §2.6 修订）：chat 拖拽
        // 进行中把 Tab 条标记为 "self"（悬停回 Tab 条 = 放回排序手势）——
        // dragend 落点兜底按此重放 disarm 判定（行内 dragover 漏拍时补齐）
        data-move-gesture={store.draggingChatTab ? "self" : undefined}
        onDragOver={(ev) => {
          if (!dragKey) return
          // 悬停回 Tab 条 = 显式"放回排序"手势（design-session-tab-drag-move
          // §2.1）：清移动目标，预览切回插入位；无拖放登记（非 chat 拖拽/桩）时跳过
          if (store.sessionDropTarget != null) store.setSessionDropTarget(null)
          // 容器整体为合法落区（含 Tab 间空隙、条尾空白/"+"按钮、占位 Tab）：
          // dragover preventDefault 让预览插入位在整条区域连续生效
          ev.preventDefault()
          ev.dataTransfer.dropEffect = "move"
          const next = tabSlotAt(ev.clientX)
          if (next != null) setDragSlot((prev) => (prev === next ? prev : next))
        }}
        onDrop={(ev) => {
          // 提交统一在 dragend（恒触发，任何释放位置都按预览序提交）；
          // 此处仅 preventDefault 屏蔽浏览器对拖拽数据的默认处理
          ev.preventDefault()
        }}
      >
        {visibleTabs.map((tab) => {
          // 会话状态点常显（含 idle，design-error-message §3.3 修订）：
          // running/error 呼吸光晕、waiting/failed/idle 静态，统一 12px 盒几何
          // （session-* 变体类）与其他指示纵向对齐；非 chat Tab 无会话语义不显示
          // （映射与溢出菜单共用 tabDotState，单一来源防漂移）
          const dot = tabDotState(tab, store)
          const isRenamingThis = renaming?.key === tab.key
          return (
          <div
            key={tab.key}
            data-tab-key={tab.key}
            className={
              "tab" +
              (tab.key === store.activeTabKey ? " active" : "") +
              (tab.key === dragKey ? " dragging" : "")
            }
            draggable={!isRenamingThis}
            onClick={() => store.setActiveTab(tab.key)}
            onDoubleClick={() => {
              // 重命名仅 chat Tab（= 会话重命名）。切到另一 Tab 编辑时先提交旧的，
              // 未提交内容不静默丢弃；同一 Tab 再双击不重置已输入值
              if (tab.kind === "chat") {
                if (renaming && renaming.key !== tab.key) {
                  const prev = store.tabs.find((x) => x.key === renaming.key)
                  if (prev) commitRename(prev)
                }
                if (renaming?.key !== tab.key) {
                  setRenaming({ key: tab.key, value: tab.title })
                }
              }
            }}
            onDragStart={(e) => {
              setDragKey(tab.key)
              setDragSlot(null)
              // 自定义 MIME：避免内部 key 以 text/plain 拖入可编辑区被默认插入
              e.dataTransfer.setData("application/x-openbuilder-tab", tab.key)
              e.dataTransfer.effectAllowed = "move"
              // chat Tab 额外登记拖放移动（design-session-tab-drag-move §2.2）：
              // dragover 阶段 getData 禁读，左栏行合法性判定取此带外副本
              if (tab.kind === "chat") {
                store.beginChatTabDrag({
                  sessionID: tab.key.slice(5),
                  projectId: tab.projectId ?? "",
                  directory: tab.directory ?? "",
                })
              }
            }}
            onDragEnd={handleDragEnd}
            onContextMenu={(e) => {
              // 菜单仅 chat Tab（design-session-tab-context-menu §2.1）：其余 kind
              // 阻止默认菜单即可（不弹空菜单）；重命名态（输入框）不劫持右键
              e.preventDefault()
              e.stopPropagation()
              if (tab.kind !== "chat" || isRenamingThis) return
              setMenu({ x: e.clientX, y: e.clientY, tab })
            }}
          >
            {dot && <SessionDot state={dot} />}
            {isRenamingThis ? (
              // 行内重命名输入框：Enter/失焦提交、Esc 取消；隔离点击与拖拽。
              // 键盘事件不 blanket stopPropagation——全局快捷键（Ctrl+W/Tab 等）
              // 在重命名中仍可用（同 ChatView 输入区约定）
              <input
                className="tab-label-input"
                value={renaming!.value}
                autoFocus
                aria-label={t.renameTab}
                title={t.renameTab}
                onFocus={(e) => {
                  // 同一编辑会话（value 未变）恢复光标续编辑；新会话走全选默认
                  if (!renameSel.restore(e.currentTarget)) e.currentTarget.select()
                }}
                onChange={(e) => setRenaming({ key: tab.key, value: e.target.value })}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  // IME 组合中（fcitx5 上屏/取消候选）不触发提交/取消
                  if (e.nativeEvent.isComposing) return
                  if (e.key === "Enter") {
                    e.preventDefault()
                    commitRename(tab)
                  } else if (e.key === "Escape") {
                    e.preventDefault()
                    // Escape = 放弃编辑会话（清保存，下次聚焦走全选默认）
                    renameSel.clear()
                    setRenaming(null)
                  }
                }}
                onBlur={(e) => {
                  // 失焦不提交：保存选区，回焦恢复续编辑（selection-restore）
                  renameSel.save(e.currentTarget)
                }}
              />
             ) : (
               // 展示标题映射收编 displayTabTitle（与溢出菜单共用；浏览器欢迎页态
               // 仅展示层本地化，store title 保持 about:blank 机器值，2026-09-18）
               <span className="tab-label">{displayTabTitle(tab, store, t)}</span>
             )}
            <button
              className="icon-btn tab-close"
              title={t.closeTab}
              onClick={(e) => {
                e.stopPropagation()
                // 用户主动关闭统一路径（design-keyboard-shortcuts §4）：
                // chat 流式确认 + 入关闭栈；与 Ctrl+W 同语义
                closeTabInteractive(store, tab)
              }}
            >
              <X size={14} aria-hidden />
            </button>
          </div>
          )
        })}
        {/* 溢出菜单入口（design-tab-overflow §3）：常驻于「+」前、永不挤出视野；
            仅存在溢出 Tab 时显示。锚点取钮位快照（菜单存活期内列表变化不重定锚，
            同右键菜单惯例）；再点同钮 = 关闭 */}
        {overflowTabs.length > 0 && (
          <button
            ref={overflowBtnRef}
            className="icon-btn tabbar-overflow"
            title={t.overflowTabs}
            aria-haspopup="menu"
            aria-expanded={overflowMenu != null}
            onClick={(e) => {
              const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
              setOverflowMenu((prev) =>
                prev ? null : { x: rect.left, y: rect.bottom + 4 },
              )
            }}
          >
            <ChevronsRight size={14} aria-hidden />
          </button>
        )}
        <button
          className="icon-btn tabbar-new"
          title={t.newTab}
          onClick={() => store.showGuidePage()}
        >
          <Plus size={14} aria-hidden />
        </button>
      </div>

      <div className="workspace-body">
        {/* 无激活 Tab = 新 Tab 引导页（新建项目/工作区、Tab 栏 +、作用域无 Tab）。
            key 按作用域目录隔离：草稿按作用域存取（design-compose-draft §2），
            切作用域重挂载，避免旧作用域草稿/pendingSession 残留串用 */}
        {!active && <GuidePage key={scopeDir} />}
        {/* key 隔离：防止 chat→chat 切换时复用 fiber 导致草稿/pinned ref 跨会话残留 */}
        {active?.kind === "chat" && <ChatView key={active.key} sessionID={active.key.slice(5)} />}
        {active?.kind === "file" && (
          /* key 隔离：file Tab 切换时防 mode（预览/源码）等局部 state 跨文件残留（同 ChatView） */
          <FileView key={`${active.key}#${active.viewSeq ?? 0}`} absolutePath={active.key.slice(5)} revealLine={active.revealLine} />
        )}
        {active?.kind === "diff" &&
          (() => {
            const diff = parseDiffTabKey(active.key)
            return diff ? <DiffView key={active.key} tabKey={active.key} directory={diff.directory} /> : null
          })()}
        {active?.kind === "terminal" && (
          /* key 隔离：pty Tab 切换时重挂载（WS 卸载重连 + cursor replay） */
          <TerminalView key={active.key} ptyID={active.key.slice("terminal:".length)} />
        )}
        {active?.kind === "board" && (
          /* key 隔离：board Tab 切换时重挂载（轮询重启 + 视图状态恢复，§2.4b） */
          <BoardView key={active.key} directory={active.key.slice("board:".length)} />
        )}
        {active?.kind === "browser" &&
          (() => {
            const viewId = store.browserViewIdFor(active.key)
            return viewId != null ? (
              <BrowserTabView key={active.key} tabKey={active.key} viewId={viewId} />
            ) : null
          })()}
      </div>

      {menu && (
        <TabContextMenu
          x={menu.x}
          y={menu.y}
          tab={menu.tab}
          moveGroups={menuMoveGroups}
          onMove={(directory) => {
            void store.moveSession(menu.tab.key.slice(5), directory)
          }}
          onRename={() => {
            // 镜像双击路径（onDoubleClick）：换目标编辑先提交旧的——失焦不
            // 提交（blur 只 save selection-restore 快照）后，右键菜单是
            // 唯一不经 commitRename 的 setRenaming 入口，缺这步会静默丢弃
            // 进行中的草稿；提交同时 clear 快照，防标题等值时光标串台
            if (renaming && renaming.key !== menu.tab.key) {
              const prev = store.tabs.find((x) => x.key === renaming.key)
              if (prev) commitRename(prev)
            }
            // 复用双击重命名路径：以 Tab 当前标题进编辑态（提交经 commitRename）
            setRenaming({ key: menu.tab.key, value: menu.tab.title })
          }}
          onFork={() =>
            store.forkSession(menu.tab.key.slice(5), {
              // directory 直传（Tab 作用域）：本地会话记录缺失（快照间隙/僵尸 Tab）
              // 也能发起（design-session-tab-context-menu §2.3 修订四）
              directory: menu.tab.directory,
            })
          }
          onClose={() => setMenu(null)}
        />
      )}

      {/* 溢出菜单（design-tab-overflow §3）：列表随渲染保持实时（关 Tab 即收缩，
          溢出清空则整体卸载）；选中即激活并收起，项内 × 走统一关闭路径且菜单保持
          开放（可连续关闭） */}
      {overflowMenu && overflowTabs.length > 0 && (
        <TabOverflowMenu
          x={overflowMenu.x}
          y={overflowMenu.y}
          anchorRef={overflowBtnRef}
          tabs={overflowTabs}
          onPick={(tab) => {
            store.setActiveTab(tab.key)
            setOverflowMenu(null)
          }}
          onClose={() => setOverflowMenu(null)}
        />
      )}

      {/* 关 Tab 二次确认（closeTabInteractive 置位，2026-09-11 替换原生 confirm）：
          Tab 已不存在（弹窗期间被 SSE/他端关闭）或 kind 无确认语义时不渲染，
          stale pending 由下一次请求覆写；确认时重估流式/运行态（store 侧） */}
      {store.pendingTabClose &&
        (() => {
          const tab = store.tabs.find((x) => x.key === store.pendingTabClose!.tabKey)
          if (!tab || (tab.kind !== "chat" && tab.kind !== "terminal")) return null
          const chat = tab.kind === "chat"
          return (
            <ConfirmDialog
              title={chat ? t.confirmCloseStreamingTabTitle : t.confirmCloseTerminalTitle}
              message={chat ? t.confirmCloseStreamingTab : t.confirmCloseTerminal}
              confirmLabel={t.confirm}
              cancelLabel={t.cancel}
              danger
              onConfirm={() => store.confirmTabClose()}
              onClose={() => store.cancelTabClose()}
            />
          )
        })()}
      {/* 拖放移动进行中会话的二次确认（design-session-tab-drag-move §2.4）：
          dragend 提交时置位。Tab 已不存在（弹窗期间被 SSE/他端关闭）时不渲染
          （同 pendingTabClose 渲染守卫模式）；确认走 moveSessionConfirmed
          （先停后移，Promise loading 态承载 interrupt 耗时），取消即终了 */}
      {pendingMove &&
        store.tabs.some((x) => x.key === `chat:${pendingMove.sessionID}`) && (
          <ConfirmDialog
            title={t.confirmMoveActiveSessionTitle}
            message={t.confirmMoveActiveSession}
            confirmLabel={t.confirm}
            cancelLabel={t.cancel}
            loadingLabel={t.movingSession}
            danger
            onConfirm={async () => {
              await store.moveSessionConfirmed(pendingMove.sessionID, pendingMove.directory)
            }}
            onClose={() => setPendingMove(null)}
          />
        )}
    </main>
  )
}

/** Tab 右键菜单（design-session-tab-context-menu §2.1）：重命名 / fork / 移动，
 *  仅 chat Tab 触发（其余 kind 在 onContextMenu 处早退）。移动目标按项目分组
 *  列全部已打开项目（2026-12-22 跨项目放宽，design-session-move-cross-project
 *  §3.3）；运行中或移动 POST 在途时禁用目标项。
 *  复用 FileContextMenu 模式（首帧隐藏测量钳制 + capture 四触发关闭 + 浮层计数）。 */
function TabContextMenu({
  x,
  y,
  tab,
  moveGroups,
  onMove,
  onRename,
  onFork,
  onClose,
}: {
  x: number
  y: number
  tab: TabEntity
  moveGroups: Array<{ key: string; project: string; targets: Array<{ name: string; directory: string }> }>
  onMove: (directory: string) => void
  onRename: () => void
  onFork: () => void
  onClose: () => void
}) {
  const store = useStore()
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  // 「移动到」二级子菜单（2026-12-22 真机修订，design-session-move-cross-project
  // §3.3）：一级父项 hover/点击展开，二级 = 分组目标列表 + 超长滚动
  const [moveOpen, setMoveOpen] = useState(false)
  const moveAnchorRef = useRef<HTMLDivElement>(null)
  const submenuRef = useRef<HTMLDivElement>(null)
  const [subPos, setSubPos] = useState<{ left: number; top: number } | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  /** hover/点击展开：仅首次展开重置定位（重开首帧隐藏测量，防旧坐标闪现）。
   *  已展开时不得重置——moveOpen 未变则定位 effect 不重跑，重置会让子菜单
   *  卡在 visibility:hidden（review 2026-12-22 #1） */
  const openMove = () => {
    if (!moveOpen) setSubPos(null)
    setMoveOpen(true)
  }

  // 二级子菜单定位：首帧隐藏测量钳制（同主菜单模式）——默认右侧对齐父项，
  // 右缘溢出向左翻，垂直钳制视口内
  useLayoutEffect(() => {
    if (!moveOpen) return
    const anchor = moveAnchorRef.current
    const sub = submenuRef.current
    if (!anchor || !sub) return
    const a = anchor.getBoundingClientRect()
    const w = sub.offsetWidth
    const h = sub.offsetHeight
    const margin = 4
    let left = a.right - 2
    if (left + w > window.innerWidth - margin) left = Math.max(margin, a.left - w + 2)
    const top = Math.min(Math.max(margin, a.top - 4), Math.max(margin, window.innerHeight - h - margin))
    setSubPos({ left, top })
  }, [moveOpen])

  // 首帧隐藏渲染供测量，再钳制到视口内定位（同 Popover 无闪烁模式）
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    setPos({
      left: Math.max(4, Math.min(x, window.innerWidth - el.offsetWidth - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - el.offsetHeight - 4)),
    })
    requestAnimationFrame(() => ref.current?.querySelector<HTMLButtonElement>("button")?.focus())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 浮层计数（design-browser-tab §1.2 z-order）：菜单存在期间隐藏浏览器视图
  useEffect(() => {
    store.pushOverlay()
    return () => store.popOverlay()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 外部 mousedown / Esc / 滚动 / 失焦关闭（capture 阶段；回调走 ref 免重订阅）。
  // 注：window 监听器参数是 DOM 事件——本文件顶部 React 类型名遮蔽全局，
  // 用 globalThis. 限定（同文件既有 React KeyboardEvent/WheelEvent 用法不受扰）
  useEffect(() => {
    const outside = (target: EventTarget | null) => !ref.current?.contains(target as Node)
    const onDown = (e: globalThis.MouseEvent) => {
      if (outside(e.target)) onCloseRef.current()
    }
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        onCloseRef.current()
      }
    }
    const onWheel = (e: globalThis.WheelEvent) => {
      if (outside(e.target)) onCloseRef.current()
    }
    const onBlur = () => onCloseRef.current()
    window.addEventListener("mousedown", onDown, true)
    window.addEventListener("keydown", onKey, true)
    window.addEventListener("wheel", onWheel, true)
    window.addEventListener("blur", onBlur)
    return () => {
      window.removeEventListener("mousedown", onDown, true)
      window.removeEventListener("keydown", onKey, true)
      window.removeEventListener("wheel", onWheel, true)
      window.removeEventListener("blur", onBlur)
    }
  }, [])

  const run = (action: () => void) => {
    onClose()
    action()
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
    e.preventDefault()
    const items = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])
    if (items.length === 0) return
    const idx = items.indexOf(document.activeElement as HTMLButtonElement)
    const next =
      e.key === "ArrowDown" ? (idx + 1) % items.length : idx <= 0 ? items.length - 1 : idx - 1
    items[next].focus()
  }

  return createPortal(
    <div
      ref={ref}
      className="popover context-menu"
      style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: "hidden" }}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={onKeyDown}
    >
      <button
        className="context-menu-item"
        onMouseEnter={() => setMoveOpen(false)}
        onClick={() => run(onRename)}
      >
        {t.renameTab}
      </button>
      <button
        className="context-menu-item"
        onMouseEnter={() => setMoveOpen(false)}
        onClick={() => run(onFork)}
      >
        {t.forkSession}
      </button>
      {moveGroups.length > 0 && (
        <>
          <div className="context-menu-separator" />
          <div className="context-menu-entry" ref={moveAnchorRef} onMouseEnter={openMove}>
            <button
              className="context-menu-item context-menu-parent"
              aria-expanded={moveOpen}
              aria-haspopup="true"
              onClick={openMove}
            >
              {t.moveSession}
              <ChevronRight className="context-menu-caret" size={14} aria-hidden />
            </button>
            {moveOpen && (
              <div
                ref={submenuRef}
                className="popover context-menu context-menu-submenu"
                style={
                  subPos ? { left: subPos.left, top: subPos.top } : { left: 0, top: 0, visibility: "hidden" }
                }
                onContextMenu={(e) => e.preventDefault()}
              >
                {moveGroups.map((group) => (
                  <div key={group.key}>
                    <div className="context-menu-sublabel">{group.project}</div>
                    {group.targets.map((target) => {
                      const sessionID = tab.key.slice(5)
                      const busy = store.isSessionActive(sessionID)
                      const moving = store.isSessionMoving(sessionID)
                      return (
                        <button
                          key={target.directory}
                          className="context-menu-item context-menu-target"
                          disabled={busy || moving}
                          title={busy ? t.moveSessionBusy : target.directory}
                          onClick={() => run(() => onMove(target.directory))}
                        >
                          {target.name}
                        </button>
                      )
                    })}
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>,
    document.body,
  )
}

/** Tab 溢出菜单（design-tab-overflow §3）：溢出 Tab 列表——选中即激活并收起；
 *  行内 × 走 closeTabInteractive 统一关闭路径（chat 流式确认/入关闭栈）且菜单
 *  保持开放（可连续关闭），列表随渲染实时（父级溢出集变化即重投影，溢出清空
 *  时父级卸载本菜单）。复用 TabContextMenu 模式（首帧隐藏测量钳制 + capture
 *  四触发关闭 + 浮层计数）；键盘 ↑/↓ 仅遍历激活钮（× 钮鼠标域） */
function TabOverflowMenu({
  x,
  y,
  anchorRef,
  tabs,
  onPick,
  onClose,
}: {
  x: number
  y: number
  /** overflow 入口钮（ChevronsRight）：外部 mousedown 关闭时豁免锚点（capture 先于 click 关掉再被
   *  click 的 toggle 重开，见 model-switcher Popover 同款处理） */
  anchorRef: RefObject<HTMLButtonElement | null>
  tabs: TabEntity[]
  onPick: (tab: TabEntity) => void
  onClose: () => void
}) {
  const store = useStore()
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // 首帧隐藏渲染供测量，再钳制到视口内定位（同 Popover 无闪烁模式）；列表
  // 增长可能超高——钳制后仍超高时由 CSS max-height + 纵向滚动兜底
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    setPos({
      left: Math.max(4, Math.min(x, window.innerWidth - el.offsetWidth - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - el.offsetHeight - 4)),
    })
    requestAnimationFrame(() =>
      ref.current?.querySelector<HTMLButtonElement>(".tab-overflow-item")?.focus(),
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 浮层计数（design-browser-tab §1.2 z-order）：菜单存在期间隐藏浏览器视图
  useEffect(() => {
    store.pushOverlay()
    return () => store.popOverlay()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 外部 mousedown / Esc / 滚动 / 失焦关闭（capture 阶段；回调走 ref 免重订阅）。
  // overflow 锚点钮豁免：mousedown 放行（若关闭，紧随的 click 会 toggle 重开——
  // 「再点同钮 = 关闭」由钮的 click toggle 承担）
  useEffect(() => {
    const outside = (target: EventTarget | null) => !ref.current?.contains(target as Node)
    const onDown = (e: globalThis.MouseEvent) => {
      if (anchorRef.current?.contains(e.target as Node)) return
      if (outside(e.target)) onCloseRef.current()
    }
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        onCloseRef.current()
      }
    }
    const onWheel = (e: globalThis.WheelEvent) => {
      if (outside(e.target)) onCloseRef.current()
    }
    const onBlur = () => onCloseRef.current()
    window.addEventListener("mousedown", onDown, true)
    window.addEventListener("keydown", onKey, true)
    window.addEventListener("wheel", onWheel, true)
    window.addEventListener("blur", onBlur)
    return () => {
      window.removeEventListener("mousedown", onDown, true)
      window.removeEventListener("keydown", onKey, true)
      window.removeEventListener("wheel", onWheel, true)
      window.removeEventListener("blur", onBlur)
    }
  }, [])

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
    e.preventDefault()
    const items = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>(".tab-overflow-item") ?? [])
    if (items.length === 0) return
    const idx = items.indexOf(document.activeElement as HTMLButtonElement)
    const next =
      e.key === "ArrowDown" ? (idx + 1) % items.length : idx <= 0 ? items.length - 1 : idx - 1
    items[next].focus()
  }

  return createPortal(
    <div
      ref={ref}
      className="popover context-menu tab-overflow-menu"
      style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: "hidden" }}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={onKeyDown}
    >
      {tabs.map((tab) => {
        const dot = tabDotState(tab, store)
        const active = tab.key === store.activeTabKey
        return (
          <div key={tab.key} className={"tab-overflow-row" + (active ? " active" : "")}>
            <button
              className="context-menu-item tab-overflow-item"
              onClick={() => onPick(tab)}
              title={displayTabTitle(tab, store, t)}
            >
              {dot && <SessionDot state={dot} />}
              <span className="tab-overflow-label">{displayTabTitle(tab, store, t)}</span>
            </button>
            <button
              className="icon-btn tab-overflow-close"
              title={t.closeTab}
              onClick={(e) => {
                // 菜单保持开放（连续关闭）；统一关闭路径（chat 流式确认弹窗
                // 由父级 pendingTabClose 渲染，非 chat 直关）
                e.stopPropagation()
                closeTabInteractive(store, tab)
              }}
            >
              <X size={14} aria-hidden />
            </button>
          </div>
        )
      })}
    </div>,
    document.body,
  )
}

/** 存档期大小：初始加载与「加载更多」步长 */
const ARCHIVE_PAGE_SIZE = 5

/** 斜杠命令 token/args 解析（ChatView/GuidePage 共用，单一来源防漂移）。
 *  命令名与参数以任意空白分隔（空格/换行/Tab——Shift+Enter 多行参数可达）。 */
function parseSlash(text: string): { token: string; args: string } {
  const rest = text.slice(1)
  const sep = rest.search(/\s/)
  return {
    token: (sep === -1 ? rest : rest.slice(0, sep)).toLowerCase(),
    args: sep === -1 ? "" : rest.slice(sep + 1).trim(),
  }
}

/**
 * 专注面板底缘 inset 实测（design-focus-mode §3.2 变形语义，2026-10-19）：
 * 面板底缘 = 发送行（锚元素）上缘 − 6px（与会话页 composer 行距同值的呼吸
 * 间隙），inset = 视图底 − 锚上缘 + 6。两视图同构：会话页锚原
 * composer-actions（列尾锚定，上缘随 ms-bar 换行/增删而动）、引导页锚
 * 专注发送行 .focus-sendbar（五轮，视图底部流内行）。非静态值——active
 * 上升沿（进入 / §3.2b 复位挂载）与窗口 resize 实测；active 落下沿清回
 * null（每次进入以当刻几何重测，面板挂载闸门 inset !== null 保证 FLIP
 * 自然盒量测在最终几何上）。
 * ResizeObserver（active 期间观察锚盒）：**锚盒尺寸变化即重测**——ms-bar
 * 换行（模型名跨阈值、thinking pill 增删）使发送行高变、上缘动，RO 抓高
 * 度变化（review 三轮 #1：观察输入盒抓不到纯位移，锚必须在发送行上）；
 * 专注期切模型是可交互路径（§6.3 三轮起），换行失锚由 RO 恢复（帧级延迟，
 * 一帧闪接受）。RO 不报纯位移——位移必伴随 resize（列宽锚定），listener 兜。
 * 负值 clamp 0：几何退化（面板底缘贴视图底）但挂载闸门放行——Esc/发送等
 * 退出路径完整（review minor 1：静默不设值会让面板永不挂载、专注态无出口）
 */
function useFocusBottomInset(
  viewRef: RefObject<HTMLDivElement | null>,
  anchorRef: RefObject<HTMLDivElement | null>,
  active: boolean,
): number | null {
  const [inset, setInset] = useState<number | null>(null)
  const measure = useCallback(() => {
    const view = viewRef.current
    const anchor = anchorRef.current
    if (!view || !anchor) return
    setInset(Math.max(0, view.getBoundingClientRect().bottom - anchor.getBoundingClientRect().top + 6))
  }, [viewRef, anchorRef])
  useLayoutEffect(() => {
    if (active) measure()
    else setInset(null)
  }, [active, measure])
  useEffect(() => {
    if (!active) return
    const onResize = () => measure()
    window.addEventListener("resize", onResize)
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => measure())
      if (anchorRef.current) ro.observe(anchorRef.current)
    }
    return () => {
      window.removeEventListener("resize", onResize)
      ro?.disconnect()
    }
  }, [active, measure, anchorRef])
  return inset
}

/**
 * 新 Tab 引导页：无激活 Tab 时的默认视图（design-layout §4）。
 * 输入消息发送 = 新建会话 + 发送首条消息（Tab 自动打开激活，引导页退出）；
 * 输入区固定纵向居中（不受存档列表影响），下方依次为操作区与已归档会话
 * （初始 5 条 + 加载更多），点击恢复（取消归档并开 Tab）。
 */
function GuidePage() {
  const store = useStore()
  const { t, locale } = useI18n()
  // 草稿按作用域目录暂存（design-compose-draft）：挂载初始化从 store 读回；
  // 每次变化同步 store（写入不 emit，高频键入不触发整树重渲染）。发送成功在
  // handler 内显式清 store（同 commit 卸载丢待定 effect，见 send 注释）；
  // 发送失败草稿保留（本地 + store 一致）
  const directory = store.scopeQuery.directory
  const [draft, setDraft] = useState(() => store.guideDraftFor(directory))
  const [sending, setSending] = useState(false)
  // 再入闩（同步，先于任何 await）：sending 是 state，守卫 `await refreshCommands`
  // 在途时第二次 Enter 拿到的仍是旧闭包值 false，会并发走到 createSession——
  // 建出两个会话、发两遍。ref 写入即生效，不依赖 React flush 时序（review 修复）
  const sendingRef = useRef(false)
  useEffect(() => {
    store.setGuideDraft(directory, draft)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, directory])
  // 已创建待发送的会话：发送失败保留草稿，重试复用（不重复建会话、不产生空 Tab）
  const pendingSession = useRef<Session | null>(null)
  // 存档会话分页：初始 5 条、每次「加载更多」+5，全部加载后隐藏按钮。
  // 挂载即重置（组件按作用域 key 隔离，切作用域回到初始页大小）
  const [archivedLimit, setArchivedLimit] = useState(ARCHIVE_PAGE_SIZE)
  const archivedAll = store.archivedSessions
  const archived = archivedAll.slice(0, archivedLimit)
  const hasMoreArchived = archivedAll.length > archivedLimit
  // global 拆分：作用域名 = 目录末段（根目录显示 "global"）——store 统一派生
  const scopeName = store.scopeDisplayName
  // 文件引用输入接线（design-file-reference §3）：引用按作用域目录键存（与草稿同构）
  const guideTaRef = useRef<HTMLTextAreaElement>(null)
  // 编辑会话保存/恢复（selection-restore，2026-09-30）：失焦保存光标，回焦
  // 恢复续编辑（IME 切换的瞬时 blur→focus 反弹自然覆盖）；无保存（首次
  // 聚焦）才走默认（光标置末尾）
  const guideSel = useSelectionRestore()

  // ---- 专注模式（design-focus-mode）：四相位 + FLIP origin/选区快照。
  // 初值经专注态记忆读回（§3.2b，2026-10-18 交互改版）：切作用域再回直接
  // 复位专注稳态（无开启动画、光标置文末）；进入置标记、退出意图即清 ----
  const [focusPhase, setFocusPhase] = useState<FocusPhase>(() =>
    store.focusModeFor(directory) ? "on" : "off",
  )
  const [focusOrigin, setFocusOrigin] = useState<DOMRect | null>(null)
  const [focusSelection, setFocusSelection] = useState<FocusSelection | null>(null)
  const guideComposerInputRef = useRef<HTMLDivElement>(null)
  /** 面板底缘 inset（§3.2 变形语义）：引导页输入盒在页面中部（32vh 定位），
   *  无静态底缘值——实测视图底到输入盒底的距离，面板底缘与之重合；
   *  调用在 refs/chips 之后（watchKey 签名，review 二轮 non-blocking 1） */
  const guideViewRef = useRef<HTMLDivElement>(null)
  /** 退出选区恢复旁路（review major 1，同 ChatView） */
  const focusExitSel = useRef<FocusSelection | null>(null)

  /** 专注会话代际（review 二轮 #1）：同 ChatView */
  const focusGenRef = useRef(0)

  const enterFocus = () => {
    if (focusPhase !== "off") return
    focusGenRef.current++
    store.setFocusMode(directory, true)
    setFocusOrigin(guideComposerInputRef.current?.getBoundingClientRect() ?? null)
    const ta = guideTaRef.current
    setFocusSelection(ta ? { start: ta.selectionStart, end: ta.selectionEnd } : null)
    setFocusPhase("opening")
  }

  /** 退出意图（Esc/按钮）：置 closing + 清专注标记。闭包直读 focusPhase——
   *  调用方须经最新闭包（FocusComposer 的 requestCloseRef 每渲染刷新，
   *  同 ChatView review 二轮 non-blocking 2 留痕） */
  const requestFocusClose = () => {
    if (focusPhase !== "opening" && focusPhase !== "on") return
    store.setFocusMode(directory, false)
    setFocusPhase("closing")
  }

  const handleFocusClosed = (sel: FocusSelection) => {
    setFocusPhase((p) => (p === "closing" ? "off" : p))
    focusExitSel.current = sel
    // rAF 等普通模式 DOM 稳定；focus() 同步派发 onFocus → 旁路分支恢复选区
    requestAnimationFrame(() => guideTaRef.current?.focus())
  }

  /** 发送后无条件退回普通模式（D7）；成功路径 openChatTab 使引导页整个卸载，
   * 面板随之消失（setState 对已卸载组件是 no-op，无需显式退出；专注标记在
   * 卸载前已清——否则切回复位会带着空草稿进专注态）。
   * 代际守卫（review 二轮 #1）：同 ChatView */
  const sendFromFocus = async () => {
    const gen = focusGenRef.current
    await send()
    if (focusGenRef.current !== gen) return
    store.setFocusMode(directory, false)
    setFocusPhase((p) => (p === "opening" || p === "on" ? "closing" : p))
  }

  const refInput = useFileRefInput({
    refKey: directory,
    directory,
    zoneRef: guideViewRef,
    onRemoveAtToken: (start, end) => {
      setDraft((d) => d.slice(0, start) + d.slice(end))
      requestAnimationFrame(() => guideTaRef.current?.setSelectionRange(start, start))
    },
  })
  const guideRefs = store.fileRefsFor(directory)
  // 会话附件输入接线（design-session-attachments §3）：粘贴/拖拽/按钮 → 管线 → store
  const attachInput = useAttachmentInput(directory)
  /** 专注发送行（§3.2 五轮）：面板整屏延展后原 composer 行（页面中部）被盖，
   *  发送/切换钉到视图底部——面板底缘锚其上缘（useFocusBottomInset） */
  const focusSendbarRef = useRef<HTMLDivElement>(null)
  const focusInset = useFocusBottomInset(guideViewRef, focusSendbarRef, focusPhase !== "off")

  // 引导页快捷键（design-keyboard-shortcuts §1，2026-09-06 增）：Ctrl+1/2/3 =
  // 磁贴三入口（diff/终端/网页），与磁贴点击同路径、同禁用态；监听挂组件内随
  // 引导页挂载/卸载——天然仅引导页生效，不经全局 useShortcuts 分发。Ctrl 按住
  // 期间磁贴显示数字角标（Cmd 等价，macOS 开发态惯例）——跟踪在 useCtrlHeld
  // 的模块级单例（2026-09-06 修复：Ctrl+T 开引导页时组件在 keydown 后才挂载，
  // 按住的 Ctrl 不再派发事件，组件内监听拿不到初始态，角标不显示）
  const ctrlHeld = useCtrlHeld()
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      // IME 组合中（fcitx5 上屏）/ 已被内层消费的事件不触发（同 useShortcuts 约定）
      if (e.isComposing || e.defaultPrevented) return
      // repeat 守卫：按住不放不重复开（终端每次调用都新建 pty）；Shift/Alt 组合
      // 不属本快捷键（按 code 匹配数字键，布局无关）
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.repeat) return
      if (e.code === "Digit1") {
        e.preventDefault()
        store.openDiffTab()
      } else if (e.code === "Digit2" && store.activeProfile) {
        e.preventDefault()
        void store.openTerminalTab()
      } else if (
        e.code === "Digit3" &&
        store.activeProfile &&
        window.desktop.platform !== "browser"
      ) {
        e.preventDefault()
        void store.openNewBrowserTab()
      } else if (e.code === "Digit4" && store.boardAvailabilityNow === "available") {
        // 留言板（design-board §2.6）：磁贴 available 时才渲染，快捷键同门控——
        // unavailable/unknown 无效果（S15）
        e.preventDefault()
        store.openBoardTab()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store])

  // ---- 斜杠命令菜单（design-slash-command 2026-09-08 修订：引导页同构支持）----
  // 会话尚未创建，注册表按作用域目录拉取（createSession 也用 scopeQuery.directory，
  // 两者恒同目录——pendingSession 的会话目录即当前作用域目录）
  const [cmdDismissed, setCmdDismissed] = useState(false)
  const [selIndex, setSelIndex] = useState(0)
  const cmdMode = draft.startsWith("/") && !/\s/.test(draft.slice(1)) && !cmdDismissed
  const commands = store.commandsFor(directory)
  const matches = cmdMode
    ? commands.filter((c) => ("/" + c.name).toLowerCase().startsWith(draft.toLowerCase()))
    : []
  const sel = Math.min(selIndex, Math.max(0, matches.length - 1))
  const cmdRefreshTriggeredRef = useRef(false)

  // 进入命令模式按需拉取（同 ChatView：未拉过或上次降级才拉）
  useEffect(() => {
    if (!cmdMode) {
      cmdRefreshTriggeredRef.current = false
      return
    }
    if (!cmdRefreshTriggeredRef.current || store.commandsDegraded) {
      cmdRefreshTriggeredRef.current = true
      void store.refreshCommands(directory)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cmdMode, directory])

  const pickCommand = (c: CommandInfo) => {
    setDraft(`/${c.name} `)
    setSelIndex(0)
    setCmdDismissed(false)
  }

  const send = async () => {
    const text = draft.trim()
    // 空壳闸门（design-worktree-shell-rescue §2.1）：作用域目录已登记损坏——
    // 拦截首条消息（引导页 send = 会话创建入口，store.createSession 另有
    // 双保险静默闸门）。提示不走 4 秒 notify——阻断是持续态，用常驻红字
    // （attach-error，composer 内）+ 发送置灰，与 tooLarge 同式；草稿保留，
    // 删除工作区（卸载清登记）后可重发
    if (store.isWorkspaceBroken(directory)) return
    // 空守卫：文本/引用/附件全空才拒绝（纯附件发送合法，design-session-attachments §2）
    const refs = store.fileRefsFor(directory)
    const attachments = store.attachmentsFor(directory)
    if ((!text && refs.length === 0 && attachments.length === 0) || sendingRef.current) return
    // 超限占位守卫（design-session-attachments §2b）：按钮已置灰，此处拦 Enter
    if (refs.some((r) => r.tooLarge) || attachments.some((a) => a.tooLarge)) return
    // 闩与 state 同步置起，先于下方任何 await（守卫的 refreshCommands 在途时
    // 第二次 Enter 不得再入，见 sendingRef 注释）；出口统一在 finally 清
    sendingRef.current = true
    setSending(true)
    /** 发送落地：清引导页草稿/引用/附件并开 Tab 激活。store 侧显式清——
     *  开 Tab 后引导页同 commit 卸载，React 丢弃卸载组件的待定 effect，
     *  同步 effect 的 setGuideDraft("") 不会执行（不清则旧草稿残留，关 Tab
     *  回引导页会复活已发送文本）；引用同因（sendPrompt/sendCommand 只清
     *  session 键，directory 键在此显式清） */
    const settle = (session: Session) => {
      setDraft("")
      store.setGuideDraft(directory, "")
      store.clearFileRefs(directory)
      store.clearAttachments(directory)
      store.openChatTab(session)
      pendingSession.current = null
    }
    try {
      // 斜杠命令 + 附件守卫（同 ChatView，design-session-attachments review
      // P2-2）：命中注册命令的 /cmd 是否消费 data URL 附件未经验证——阻止并
      // 提示，文本/附件全部保留（去掉 / 前缀或清空附件后可发）；skill 命中
      // 放行（走 prompt 契约，同 ChatView 2026-10-12 修订）
      if (text.startsWith("/") && attachments.length > 0) {
        await store.refreshCommands(directory)
        const { token } = parseSlash(text)
        const matched = store.commandsFor(directory).some(
          (c) => c.name.toLowerCase() === token && c.source !== "skill",
        )
        if (matched) {
          attachInput.notify(t.attachCmdBlocked)
          return
        }
      }
      if (!pendingSession.current) {
        // openTab:false——首条消息落地即开 Tab 激活（见下方命令/prompt 两路径）
        const session = await store.createSession({ openTab: false })
        if (!session) return
        pendingSession.current = session
      }
      const session = pendingSession.current
      const { command, res } = await sendSlash(text, refs, attachments)
      if (command) {
        // 命中命令 = 同步长端点（server 执行完整循环才响应，rest-client sendCommand
        // 注释）——不等响应即落地开 Tab：乐观回显已同步入 store，SSE 流由挂起的
        // ChatView 承接渲染；若等响应再开 Tab，命令执行期间（秒~分钟级）一直停留
        // 在引导页、失败则永不切换（2026-09-11 修复）
        settle(session)
        const r = await res
        if (!r.ok) {
          // POST 只用于失败善后：文本/引用/附件全部回填进新会话（引导页
          // directory 键已被 settle 清空，重键到 sessionID 供 ChatView 消费，
          // 同 ChatView 发送失败「setDraft(text) + 引用保留 store 供重发」语义）；
          // 重试在该会话内复用 ChatView 的 sendSlash
          store.seedChatDraft(session.id, text)
          for (const ref of refs) store.addFileRef(session.id, ref)
          if (attachments.length > 0) store.addAttachments(session.id, attachments)
        }
      } else {
        // prompt（含未注册 /xxx 字面降级）：异步端点即时返回，等响应按结果
        // 落地；失败草稿保留在输入框（错误只落 store 日志，不进左栏状态行——
        // 2026-12-22 修订），重试复用同一会话（pendingSession 不清）
        const r = await res
        if (r.ok) settle(session)
      }
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  /** 发送分流：非斜杠/未注册 = 字面 prompt；斜杠命中 skill = prompt + skills
   *  附件（异步端点，语义同普通发送——见 ChatView sendSlash 注释）；斜杠命中
   *  普通 command = /command 端点（服务端展开模板）。返回 { command, res }：
   *  command 端点是同步长端点，调用方不得等 res 再开 Tab（见 send 内注释）——
   *  分发（乐观回显同步入 store）后立即消费。发送前强制重拉注册表（最新
   *  命令集）；会话已建，注册表与匹配仍按作用域目录（新会话目录 =
   *  scopeQuery.directory，createSession 契约） */
  const sendSlash = async (
    text: string,
    refs: ReturnType<typeof store.fileRefsFor>,
    attachments: ReturnType<typeof store.attachmentsFor>,
  ): Promise<{ command: boolean; res: Promise<{ ok: boolean; error?: string }> }> => {
    const session = pendingSession.current!
    if (!text.startsWith("/"))
      return { command: false, res: store.sendPrompt(session.id, text, refs, attachments) }
    await store.refreshCommands(directory)
    const { token, args } = parseSlash(text)
    const matched = store.commandsFor(directory).find((c) => c.name.toLowerCase() === token)
    if (!matched)
      return { command: false, res: store.sendPrompt(session.id, text, refs, attachments) }
    if (matched.source === "skill")
      return {
        command: false,
        res: store.sendPrompt(session.id, text, refs, attachments, [{ id: matched.name }]),
      }
    return {
      command: true,
      res: store.sendCommand(session.id, matched.name, args, refs, attachments),
    }
  }

  /** 发送行内容（单一来源，两处渲染）：原 composer 行（普通模式 / 专注期被
   *  面板覆盖）+ 专注发送行 .focus-sendbar（§3.2 五轮，视图底部）——ms-bar
   *  dim（§6.3）对两处同样生效，可达的只有 sendbar */
  const renderSendRow = () => (
    <>
      {/* pendingSession 时切会话绑定；会话记录从 store 重读（乐观补丁是新对象，
          ref 持有的是创建时快照——AM-FIX-2：UI 不依赖父组件传参快照）。
          目录用该会话自身的：引导页已按作用域 key 隔离（design-compose-draft §2），
          挂载期内作用域不变、二者恒等，保留会话目录作防御（原 AM-IMPL3-3
          跨作用域存活场景随 key 隔离消失） */}
      <ModelSwitcherBar
        directory={pendingSession.current?.directory ?? store.scopeQuery.directory}
        mode={pendingSession.current ? "session" : "defaults"}
        session={
          pendingSession.current
            ? (store.findSession(pendingSession.current.id) ?? pendingSession.current)
            : undefined
        }
        disabled={sending}
      />
      <button
        className="btn-primary"
        disabled={
          (!draft.trim() && guideRefs.length === 0 && store.attachmentsFor(directory).length === 0) ||
          sending ||
          // 超限占位置灰（design-session-attachments §2b）：删除占位后恢复；
          // 空壳阻断置灰（design-worktree-shell-rescue §2.1）同式——删除
          // 工作区（卸载清登记）后恢复
          guideRefs.some((r) => r.tooLarge) ||
          store.attachmentsFor(directory).some((a) => a.tooLarge) ||
          store.isWorkspaceBroken(directory)
        }
        // 专注模式复用本按钮发送（§3.2 变形语义：面板内无发送钮）：
        // 走 sendFromFocus（发送后无条件退回普通模式，D7）
        onClick={() => (focusPhase === "off" ? void send() : void sendFromFocus())}
      >
        {t.send}
      </button>
    </>
  )

  return (
    <div
      ref={guideViewRef}
      className={
        "guide-view" +
        // 专注模式抑制类（§6.2/§6.3）：chips/附件钮/切换条渐隐（同 ChatView）
        (focusPhase === "opening" || focusPhase === "on" ? " focus-suppressing" : "")
      }
      // 拖放接收面 = 视图根：接线与专注守卫见 viewDragProps（ChatView 同构）
      {...viewDragProps(refInput, attachInput, focusPhase)}
    >
      {/* 滚动内层（design-focus-mode §3.2，2026-10-18 交互改版）：滚动从
          .guide-view 下沉至此——外层成为专注面板的定位容器（relative +
          overflow hidden），面板不随存档列表滚动、恒覆盖可视区 */}
      <div className="guide-scroll">
        {/* 居中层 = 会话区 + 操作区（顶部 32vh 定值空白使其大致居中） */}
        <div className="guide-main">
          <div className="guide-session">
            <div className="hero">{scopeName}</div>
            <div className="guide-hint">{t.guideHint}</div>
            <div className="guide-composer">
              {/* 斜杠命令菜单（design-slash-command 2026-09-08 修订）：锚定/交互同
                  ChatView（.guide-composer 已有 position:relative 锚，design-file-reference H1） */}
              {cmdMode && (
                <CommandHints
                  matches={matches}
                  loading={store.commandsRefreshing && commands.length === 0}
                  selIndex={sel}
                  onPick={pickCommand}
                />
              )}
              {refInput.chips}
              {attachInput.chips}
              {/* 空壳阻断常驻红字（design-worktree-shell-rescue §2.1）：与
                  tooLarge 红字同式（attach-error，错误源同寿命——登记在即
                  显示，删除工作区后随卸载消失）；专注抑制面经
                  .guide-composer .form-note 过渡组一并隐 */}
              {store.isWorkspaceBroken(directory) && (
                <div className="form-note attach-error">{t.workspaceBrokenBlocked}</div>
              )}
              <div className="composer-input" ref={guideComposerInputRef}>
                {attachInput.pickerButton}
                <textarea
                  ref={guideTaRef}
                  onPaste={attachInput.pasteProps.onPaste}
                  value={draft}
                  placeholder={t.guidePlaceholder}
                  rows={1}
                  autoFocus
                  onFocus={(e) => {
                    // 同一编辑会话（value 未变）恢复光标续编辑；无保存（首次
                    // 聚焦）光标置于末尾而非开头（有草稿时，原 autoFocus 语义）
                    const el = e.currentTarget
                    // 专注模式退出恢复（design-focus-mode §5，review major 1）：
                    // 优先于 selection-restore——其默认分支的 rAF 置末尾会覆盖退出选区
                    if (focusExitSel.current) {
                      const s = focusExitSel.current
                      focusExitSel.current = null
                      el.setSelectionRange(s.start, s.end)
                      return
                    }
                    if (guideSel.restore(el)) return
                    requestAnimationFrame(() => {
                      const len = el.value.length
                      el.setSelectionRange(len, len)
                    })
                  }}
                  onBlur={(e) => guideSel.save(e.currentTarget)}
                  onChange={(e) => {
                    setDraft(e.target.value)
                    setCmdDismissed(false)
                    setSelIndex(0)
                    refInput.onTextChange(e.target.value, e.target.selectionStart)
                  }}
                  onKeyUp={(e) => {
                    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
                    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
                      refInput.onTextChange(e.currentTarget.value, e.currentTarget.selectionStart)
                    }
                  }}
                  onKeyDown={(e) => {
                    // IME 组合中（如 fcitx5 上屏）不触发发送
                    if (e.nativeEvent.isComposing) return
                    // @ 浮层键盘交互优先（消费则终止）
                    if (refInput.onKeyDown(e)) return
                    // 命令菜单打开且有匹配：↑/↓ 移动、Enter/Tab 选中补全、Esc 关闭
                    // （同 ChatView；修饰键组合是全局快捷键域，不在此拦截）
                    if (cmdMode && matches.length > 0) {
                      const noMod = !e.ctrlKey && !e.metaKey && !e.altKey
                      if (noMod && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                        e.preventDefault()
                        const len = matches.length
                        setSelIndex(e.key === "ArrowDown" ? (sel + 1) % len : (sel - 1 + len) % len)
                        return
                      }
                      if (
                        (noMod && e.key === "Tab") ||
                        (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey)
                      ) {
                        e.preventDefault()
                        pickCommand(matches[sel])
                        return
                      }
                      if (e.key === "Escape") {
                        e.preventDefault()
                        setCmdDismissed(true)
                        return
                      }
                    }
                    if (e.key === "Enter") {
                      // 修饰键组合（Ctrl/Shift/Alt/Meta）= 换行；裸 Enter = 发送（与聊天输入区一致）
                      if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
                      e.preventDefault()
                      void send()
                    }
                  }}
                />
                {/* 专注模式入口（design-focus-mode §3.1）：同 ChatView */}
                <button
                  type="button"
                  className="icon-btn focus-enter"
                  title={t.focusModeEnter}
                  aria-label={t.focusModeEnter}
                  onClick={enterFocus}
                >
                  <Maximize2 size={16} aria-hidden />
                </button>
              </div>
              {refInput.picker}
              {/* 发送行内容单一来源（renderSendRow）：普通模式原位；专注期本行
                  被面板覆盖、由底部 .focus-sendbar 承接（§3.2 五轮） */}
              <div className="composer-actions">{renderSendRow()}</div>
            </div>
          </div>
          {/* 操作区（design-diff-view §4.4 / design-layout §4）：diff 单入口（页内
              segment 切换三种来源）；.btn-tile 磁贴等宽 96px、5:4，icon 在上、
              名称在磁贴内 icon 下方（DESIGN.md §按钮）。快捷键角标：Ctrl 按住期间
              显示对应数字（§1 Ctrl+1/2/3），禁用磁贴不显示（快捷键同样不动作） */}
          <div className="guide-actions">
            <button type="button" className="btn-tile" onClick={() => store.openDiffTab()}>
              {ctrlHeld && (
                <span className="btn-tile-badge" aria-hidden>
                  1
                </span>
              )}
              <FileDiff size={20} aria-hidden />
              <span className="btn-tile-label">{t.diffTitle}</span>
            </button>
            <button
              type="button"
              className="btn-tile"
              onClick={() => void store.openTerminalTab()}
              disabled={!store.activeProfile}
            >
              {ctrlHeld && store.activeProfile && (
                <span className="btn-tile-badge" aria-hidden>
                  2
                </span>
              )}
              <SquareTerminal size={20} aria-hidden />
              <span className="btn-tile-label">{t.openTerminal}</span>
            </button>
            <button
              type="button"
              className="btn-tile"
              disabled={!store.activeProfile || window.desktop.platform === "browser"}
              title={window.desktop.platform === "browser" ? t.comingSoon : undefined}
              onClick={() => void store.openNewBrowserTab()}
            >
              {ctrlHeld &&
                store.activeProfile &&
                window.desktop.platform !== "browser" && (
                  <span className="btn-tile-badge" aria-hidden>
                    3
                  </span>
                )}
              <Globe size={20} aria-hidden />
              <span className="btn-tile-label">{t.openBrowser}</span>
            </button>
            {/* 第四磁贴「留言板」（design-board §2.6）：available 时才渲染——
                unavailable/unknown 不渲染（最小打扰，对齐移动端 D4「不占 Tab」）；
                现有三磁贴恒渲染（禁用时也渲染按钮），磁贴区数量 available 时 4 个、
                否则 3 个，布局自适应 */}
            {store.boardAvailabilityNow === "available" && (
              <button type="button" className="btn-tile" onClick={() => store.openBoardTab()}>
                {ctrlHeld && (
                  <span className="btn-tile-badge" aria-hidden>
                    4
                  </span>
                )}
                <MessagesSquare size={20} aria-hidden />
                <span className="btn-tile-label">{t.boardTitle}</span>
              </button>
            )}
          </div>
        </div>
        {/* 存档区：随页面向下扩展，不挤占上方 */}
        {archived.length > 0 && (
          <div className="guide-archived">
            <div className="guide-archived-header">
              <span>{t.archivedSessions}</span>
            </div>
            {archived.map((s) => (
              <div key={s.id} className="guide-card" onClick={() => store.openChatTab(s)}>
                <div className="guide-card-title">{s.title || s.slug || t.untitled}</div>
                  <div className="guide-card-meta">
                    <span>{relativeTime(locale, s.time.archived ?? s.time.updated)}</span>
                  </div>
              </div>
            ))}
            {hasMoreArchived && (
              <button
                type="button"
                className="guide-load-more"
                onClick={() => setArchivedLimit((n) => n + ARCHIVE_PAGE_SIZE)}
              >
                {t.loadMore}
              </button>
            )}
          </div>
        )}
      </div>
      {/* 专注发送行（§3.2 五轮）：视图底部流内行（guide-scroll 收缩腾位），
          与面板同栅格对齐左右缘——ms-bar（dim §6.3）+ 原发送钮（相位分流，
          renderSendRow 单一来源）；两段式渐变类随相位（closing 渐出后卸载）。
          渲染无 inset 闸门：面板底缘锚本行上缘，须先挂载供实测 */}
      {focusPhase !== "off" && (
        <div
          ref={focusSendbarRef}
          className={"focus-sendbar " + (focusPhase === "closing" ? "focus-fade-out" : "focus-fade-in")}
        >
          {renderSendRow()}
        </div>
      )}
      {/* 专注模式面板（design-focus-mode §3.2，2026-10-19 变形改版）：视图根的
          绝对定位子元素（Tab 栏/左右栏外——切走再回经 §3.2b 记忆复位仍专注）；
          五轮：整屏延展（上 16px 边距 → 底缘钉专注发送行上缘，磁贴/存档被盖）；
          inset 闸门：未实测不挂载（FLIP 自然盒量测须在最终几何上执行） */}
      {focusPhase !== "off" && focusInset !== null && (
        <FocusComposer
          phase={focusPhase}
          value={draft}
          onChange={setDraft}
          origin={focusOrigin}
          getOriginRect={() => guideComposerInputRef.current?.getBoundingClientRect() ?? null}
          initialSelection={focusSelection}
          onOpened={() => setFocusPhase((p) => (p === "opening" ? "on" : p))}
          onClosed={handleFocusClosed}
          onRequestClose={requestFocusClose}
          placeholder={t.focusPlaceholder}
          exitTitle={t.focusModeExit}
          bottomInset={focusInset}
          ariaLabel={t.focusModeEnter}
        />
      )}
    </div>
  )
}

function ChatView({ sessionID }: { sessionID: string }) {
  const store = useStore()
  const { t } = useI18n()
  // 草稿按会话暂存（design-compose-draft）：挂载初始化从 store 读回，恢复切走前
  // 未发送内容；每次变化同步 store（写入不 emit，高频键入不触发整树重渲染）
  const [draft, setDraft] = useState(() => store.chatDraftFor(sessionID))
  useEffect(() => {
    store.setChatDraft(sessionID, draft)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, sessionID])
  const entries = store.chatEntries(sessionID)
  const status = store.statusOf(sessionID)
  const busy = status.type !== "idle"
  // 用户后台任务（design-subagent-background D1 + design-shell-background）：
  // 运行中的命令型子会话 + 后台 shell → 常驻任务条
  const backgroundTasks = store.runningBackgroundTasks(sessionID)
  // 任务详情窗（D2/D4，2026-10-08 修订）：任务行点击或完成提示「查看结果」触发；
  // 与任务卡互斥渲染（详情替代任务列表，同槽位切换）。shell 详情 = 输出流
  // （design-shell-background：id 前缀分流——`sh_` 输出窗 / 子会话消息流）
  const [taskDetail, setTaskDetail] = useState<TaskDetailView | null>(null)
  // 任务列表展开态（受控，挂 ChatView 而非卡内，2026-10-08 裁定）：详情窗开合
  // 会替代/恢复任务卡（组件随之卸载/重挂载），展开态活在卡外才能跨详情保留——
  // 展开中点行查看、关闭详情后列表仍展开
  const [taskListOpen, setTaskListOpen] = useState(false)
  // 全部结束后复位展开态（review 四轮 #2；2026-10-08 归 ChatView）：卡片消失期间
  // 残留展开态，下一个任务启动时直接展开——收起语义归位。必须挂 ChatView 而非
  // 卡内：详情开着任务清零时卡已卸载，卡内 effect 够不着（review 指出漏网路径）
  useEffect(() => {
    if (backgroundTasks.length === 0) setTaskListOpen(false)
  }, [backgroundTasks.length])
  const lastTaskDetailVersion = useRef(0)
  useEffect(() => {
    if (store.taskDetailVersion === lastTaskDetailVersion.current) return
    lastTaskDetailVersion.current = store.taskDetailVersion
    const detail = store.consumeTaskDetailRequest()
    if (!detail) return
    if (detail.id.startsWith("sh_")) {
      setTaskDetail({ kind: "shell", shellID: detail.id, label: detail.label ?? detail.id })
    } else {
      setTaskDetail({
        kind: "session",
        childID: detail.id,
        label: store.findSession(detail.id)?.title || detail.label || detail.id,
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store.taskDetailVersion, sessionID])
  // 回滚暂存态（design-message-revert）：回滚点起消息从消息流隐藏（对齐官方
  // timeline visibleUserMessages 过滤），撤销回滚恢复显示；发送即提交删除。
  // 乐观消息恒显（未达 server，不构成回滚对象）
  const revertMessageID = store.findSession(sessionID)?.revert?.messageID ?? null
  const visibleEntries = filterRevertedEntries(entries, revertMessageID)
  const revertedCount = entries.length - visibleEntries.length
  const scrollRef = useRef<HTMLDivElement>(null)
  // 滚动位置记忆（design-tab-state-memory §2.3）：有条目 = 切走时处于上滚阅读态，
  // 初始不贴底、待恢复；无条目 = 贴底默认。捕获经 onScroll 更新
  // scrollCapture，卸载 cleanup 落 store（贴底则删条目）
  const savedScroll = store.chatScrollFor(sessionID)
  const pinnedToBottom = useRef(savedScroll == null)
  const prevScrollTop = useRef(0)
  const scrollCapture = useRef(savedScroll)
  const scrollRestore = useRef(savedScroll)
  const lastEntryCount = useRef(0)
  // 上滚分页视口锚定（design-message-history-pagination §4.3）：触发时记录
  // scrollHeight/scrollTop + 头部基准（最旧消息 id）；layout effect 只在**头部
  // 真实增长**（更早页落地）时消费补差——loading 指示行出现、底部流式增长等
  // 中间渲染不消费，避免 anchor 被提前花掉或按头部公式反向误补（review P1）
  const anchorRef = useRef<{ height: number; top: number; headId: string | null } | null>(null)

  /** entries 头部基准：最旧 message id（乐观恒排尾部，不构成头部） */
  const headIdOf = (list: ChatEntry[]): string | null =>
    list[0]?.kind === "message" ? list[0].data.info.id : null

  // 激活即重拉（design-layout §5：切回 Tab 时重拉；快照与 SSE 状态合并不丢数据）
  useEffect(() => {
    const session = store.findSession(sessionID)
    if (session) {
      void store.loadSessionMessages(sessionID, session.directory)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionID])

  // 回滚草稿回填（design-message-revert §3.3）：回滚点 user 消息文本置入输入框，可编辑重发
  useEffect(() => {
    const seed = store.takeRevertDraft(sessionID)
    if (seed != null) setDraft(seed)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store.revertDraftVersion, sessionID])

  // 文件引用输入接线（design-file-reference §3）：chip 条 + @ 浮层 + drop 接收；
  // 引用按 sessionID 键存（与草稿同构）。选中引用后移除 @词 区间并把光标
  // 回退到该位置（受控赋值会把光标甩到末尾）
  const composerTaRef = useRef<HTMLTextAreaElement>(null)
  // 同 GuidePage：失焦保存光标、回焦恢复（selection-restore），首次聚焦置末尾
  const composerSel = useSelectionRestore()

  // ---- 专注模式（design-focus-mode）：四相位 + FLIP origin/选区快照。
  // 初值经专注态记忆读回（§3.2b，2026-10-18 交互改版）：切 Tab 再回直接复位
  // 专注稳态（无开启动画、光标置文末）；进入置标记、退出意图即清 ----
  const [focusPhase, setFocusPhase] = useState<FocusPhase>(() =>
    store.focusModeFor(sessionID) ? "on" : "off",
  )
  const [focusOrigin, setFocusOrigin] = useState<DOMRect | null>(null)
  const [focusSelection, setFocusSelection] = useState<FocusSelection | null>(null)
  const composerInputRef = useRef<HTMLDivElement>(null)
  /** 发送行（§3.2 五轮统一锚）：面板底缘 = 本行上缘 − 6（与输入盒底缘等价，
   *  但锚在换行源上——RO 观察本行可抓 ms-bar 换行的高度变化，review 三轮 #1） */
  const composerActionsRef = useRef<HTMLDivElement>(null)
  /** 面板底缘 inset（§3.2 变形语义）：实测视图底到发送行上缘的距离 */
  const chatViewRef = useRef<HTMLDivElement>(null)
  const focusInset = useFocusBottomInset(chatViewRef, composerActionsRef, focusPhase !== "off")
  /** 专注模式退出的选区恢复旁路（review major 1）：onFocus 的
   * selection-restore 默认分支（rAF 光标置末尾）会覆盖退出选区——本 ref
   * 非空时 onFocus 优先消费（同步 setSelectionRange，无 rAF 竞态） */
  const focusExitSel = useRef<FocusSelection | null>(null)

  /** 专注会话代际（review 二轮 #1）：进入专注 +1——发送在途期间用户退出
   * 重进（新代际）时，旧 sendFromFocus 的收口不得强制关闭新会话 */
  const focusGenRef = useRef(0)

  const enterFocus = () => {
    if (focusPhase !== "off") return
    focusGenRef.current++
    store.setFocusMode(sessionID, true)
    setFocusOrigin(composerInputRef.current?.getBoundingClientRect() ?? null)
    const ta = composerTaRef.current
    setFocusSelection(ta ? { start: ta.selectionStart, end: ta.selectionEnd } : null)
    setFocusPhase("opening")
  }

  /** 退出意图（Esc/按钮）：置 closing + 清专注标记。闭包直读 focusPhase 而非
   *  函数式 setState——调用方须经最新闭包（FocusComposer 的 requestCloseRef
   *  每渲染刷新）；不经 ref 的旧引用会静默绕过守卫而非报错（review 二轮
   *  non-blocking 2 留痕，新增调用方须走 ref 模式） */
  const requestFocusClose = () => {
    if (focusPhase !== "opening" && focusPhase !== "on") return
    store.setFocusMode(sessionID, false)
    setFocusPhase("closing")
  }

  const handleFocusClosed = (sel: FocusSelection) => {
    setFocusPhase((p) => (p === "closing" ? "off" : p))
    focusExitSel.current = sel
    // rAF 等普通模式 DOM 稳定；focus() 同步派发 onFocus → 旁路分支恢复选区
    requestAnimationFrame(() => composerTaRef.current?.focus())
  }

  /** 发送后无条件退回普通模式（D7）：反馈面（成功气泡/失败错误）都在普通视图。
   * 代际守卫（review 二轮 #1）：在途期间退出重进（代际已换）不收口新会话 */
  const sendFromFocus = async () => {
    const gen = focusGenRef.current
    await send()
    if (focusGenRef.current !== gen) return
    store.setFocusMode(sessionID, false)
    setFocusPhase((p) => (p === "opening" || p === "on" ? "closing" : p))
  }

  const refInput = useFileRefInput({
    refKey: sessionID,
    directory: store.findSession(sessionID)?.directory ?? null,
    zoneRef: chatViewRef,
    onRemoveAtToken: (start, end) => {
      setDraft((d) => d.slice(0, start) + d.slice(end))
      requestAnimationFrame(() => composerTaRef.current?.setSelectionRange(start, start))
    },
  })
  // 会话附件输入接线（design-session-attachments §3）：粘贴/拖拽/按钮 → 管线 → store
  const attachInput = useAttachmentInput(sessionID)

  // 滚动位置落 store（design-tab-state-memory §2.3）：卸载即切走——贴底删条目
  //（切回贴底是正确默认），否则存最后捕获值。cleanup 必随卸载执行，捕获在
  // ref（不依赖 cleanup 闭包新鲜度）。闸门：Tab 仍在 = 切走保存；Tab 已关
  //（关闭/删除/收敛——条目已随 closeTab 清除）则不写，防复活已清条目
  useLayoutEffect(() => {
    const view = scrollRef.current
    return () => {
      if (!store.tabs.some((t) => t.key === `chat:${sessionID}`)) return
      if (pinnedToBottom.current) store.setChatScroll(sessionID, null)
      else if (scrollCapture.current && view) {
        store.setChatScroll(sessionID, { ...scrollCapture.current, anchor: captureReading(view) })
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionID])

  // 跨客户端回滚覆盖窗口（design-message-revert §3.4）：他端暂存的回滚点可能早于
  // 本端已加载窗口（全部已加载消息被隐藏、计数偏小）——持续拉更早页直到窗口覆盖
  // 回滚点或历史穷尽（loadEarlierMessages 自带 loading/exhausted/error 守卫）
  useEffect(() => {
    if (!revertMessageID) return
    const covered = entries.some(
      (e) => e.kind === "message" && e.data.info.id < revertMessageID,
    )
    if (!covered) void store.loadEarlierMessages(sessionID)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revertMessageID, entries, sessionID])

  const scrollToBottom = (behavior: ScrollBehavior = "auto") => {
    const el = scrollRef.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior })
  }

  /**
   * 上滚分页触发（store 侧守卫为权威：in-flight/exhausted/error 语义全在
   * loadEarlierMessages，UI 不重复判定——无状态 = 种子路径，挂载加载失败的
   * 唯一重试入口，review P2）
   */
  const maybeLoadEarlier = () => {
    const el = scrollRef.current
    if (el)
      anchorRef.current = {
        height: el.scrollHeight,
        top: el.scrollTop,
        headId: headIdOf(visibleEntries),
      }
    void store.loadEarlierMessages(sessionID)
  }

  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    // 仅"吸附"（带滞回，§7.14）：scrollTop 增加（向下接近底部）且距底 <8px 才
    // 恢复跟随。不在此清除 pinned——scroll 事件无法区分用户滚动与程序滚动/smooth
    // 动画：动画进行中每帧距底 >阈值，若据此清 pinned，流式更新会被误判"用户上滚"
    // 而停止跟随，且 smooth 目标是过期 scrollHeight、动画终点仍距底 >阈值，
    // 没有任何事件把 pinned 置回 → 跟随死锁（§7.9）。
    // 滞回两要素：①方向——上滚手势期间每个 scroll 事件方向都是"向上"（scrollTop
    // 减少），永不吸附，手势被完整保留；仅收紧阈值不够，触控板 scroll 高频小增量，
    // 手势首批事件距底仍 <8px 会立刻吃回。②8px 回底阈值——解除后悬停在距底
    // 8~40px 不再视作"在底部"，向下回滚越过 8px 即吸附（滚轮一档过量被钳制在底，
    // 末事件 gap=0 必吸附）。
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    if (el.scrollTop > prevScrollTop.current && gap < 8) pinnedToBottom.current = true
    prevScrollTop.current = el.scrollTop
    // 触顶翻页：pinned 期间不触发（发送后 smooth 回底动画起点可能距顶很近，
    // 会误触一次分页 + 锚定补差与回底动画互相拉扯）
    if (!pinnedToBottom.current && el.scrollTop <= 64) maybeLoadEarlier()
    // 滚动位置捕获：廉数值读取；卸载时按贴底与否决定删条目/落 store（§2.3）
    scrollCapture.current = { top: el.scrollTop, headId: headIdOf(visibleEntries) }
  }

  // 解除跟随只认用户主动上滚（wheel deltaY<0 + 键盘上滚键）。滚动条已隐藏（app.css），
  // wheel/触控板与键盘是用户上滚入口；Chromium 已归一化自然滚动方向，deltaY<0 恒为"向上看历史"。
  // 两类误触排除：ctrlKey=缩放手势（Ctrl+wheel 放大/触控板 pinch-out）；
  // 内容未溢出时上滚是视觉 no-op——若此时清 pinned，流式增长越过容器后无
  // scroll 事件可再吸附（scrollTop 未变），跟随将停摆到用户手动滚底
  const onWheel = (e: WheelEvent) => {
    if (e.ctrlKey) return
    const el = scrollRef.current
    if (e.deltaY < 0 && el && el.scrollHeight - el.clientHeight > 0) pinnedToBottom.current = false
  }

  // 键盘上滚解除（§7.14 修订）：§7.9 "列表不可聚焦，无键盘滚动" 的前提不成立——
  // tabIndex=-1 只是不入 Tab 序列，点击仍会聚焦容器（Chromium 行为），聚焦后
  // ArrowUp 等滚动容器且只产生 scroll 事件（无 wheel），pinned 不清则任何
  // entries 变化都被 useLayoutEffect 拉回底部。上滚键：ArrowUp/PageUp/Home/
  // Shift+Space；ctrl/meta/alt 组合是快捷键非滚动，不解除；溢出守卫同 wheel。
  const onKeyScroll = (e: KeyboardEvent) => {
    // 只认容器自身聚焦的按键：焦点在可滚后代（代码块 pre 自带 overflow:auto、
    // chip 按钮等）时，按键滚动的是内层元素、外层不产生 scroll 事件——若仍清
    // pinned，跟随会静默停摆到下次向下输入（§7.9 溢出守卫防的同型问题）
    if (e.target !== e.currentTarget) return
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const up =
      e.key === "ArrowUp" ||
      e.key === "PageUp" ||
      e.key === "Home" ||
      (e.key === " " && e.shiftKey)
    if (!up) return
    const el = scrollRef.current
    if (el && el.scrollHeight - el.clientHeight > 0) pinnedToBottom.current = false
  }

  // Ctrl+A 选区限界：非可编辑聚焦（点击消息区空白 → 容器聚焦）时浏览器默认
  // "select all" 选中整页文本（左栏/标题栏/composer 全在内）。焦点在消息区
  //（容器自身或其不可编辑后代——chip 按钮等，按键冒泡至此）时改选
  // message-list-inner 全内容；composer 在本层之外，textarea 内 Ctrl+A 全选
  // 草稿的默认行为不受影响。按 code 匹配（非拉丁布局 Ctrl+A 的 key 非拉丁
  // 字符，shortcuts.ts KeyB 先例）；AltGr（ctrl+alt 同按，欧陆布局打字）与
  // Shift 组合（非选择加速键，别处可绑定）不劫持。例外：聚焦的可滚动后代
  //（代码块 md-pre/表格 md-table-wrap/subagent-body，均 tabIndex=-1 + overflow）
  // Chromium 原生就把 Ctrl+A 限在其内容内（select-all 作用域）——放行原生
  // 行为，保留"全选单个代码块再复制"的键盘路径（复制按钮 tabIndex=-1 不可
  // 键盘达，这是唯一路径）。授权卡存在且展开期间，PermissionCard 在 window
  // capture 层先行消费 Ctrl+A（stopPropagation，§1.1b 2026-10-07 修订）——
  // 本层不达；卡收起/无卡时本语义照常
  const onKeySelectAll = (e: KeyboardEvent) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return
    if (e.code !== "KeyA") return
    const t = e.target as HTMLElement
    if (t.isContentEditable || t.closest("textarea,input")) return
    if (t !== e.currentTarget && t.hasAttribute("tabindex")) {
      const st = getComputedStyle(t)
      if (st.overflowX !== "visible" || st.overflowY !== "visible") return
    }
    const inner = scrollRef.current?.querySelector(":scope > .message-list-inner")
    if (!inner) return
    e.preventDefault()
    const sel = window.getSelection()
    if (!sel) return
    const range = document.createRange()
    range.selectNodeContents(inner)
    sel.removeAllRanges()
    sel.addRange(range)
  }

  // useLayoutEffect：DOM 变更后、绘制前同步置底，首帧即到底、无滚动动画
  // 依赖 visibleEntries（非 entries）：回滚暂存隐藏尾部消息也要触发贴底重定位
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    // 滚动位置恢复（design-tab-state-memory §2.3）：entries 落地且头部未变 →
    // 定位切走时的 scrollTop（底部增长不影响绝对偏移）；头部变化（远端窗口漂移）
    // → 放弃恢复回落贴底，不错位。恢复后 pinned=false，prepend 走既有锚定补差
    const pending = scrollRestore.current
    if (pending) {
      if (visibleEntries.length > 0) {
        scrollRestore.current = null
        if (headIdOf(visibleEntries) === pending.headId) {
          el.scrollTop = Math.min(pending.top, el.scrollHeight - el.clientHeight)
          restoreReading(el, pending.anchor)
        } else {
          pinnedToBottom.current = true
        }
      }
    }
    const anchor = anchorRef.current
    if (anchor && !pinnedToBottom.current) {
      const head = headIdOf(visibleEntries)
      if (head !== anchor.headId) {
        anchorRef.current = null
        if (visibleEntries.length > lastEntryCount.current) {
          // 头部真实增长（分页/种子窗口落地——两个来源，见设计 §4.3）：
          // prepend 增量按 scrollHeight 差补回，视口内容不动；随后**重新武装**
          // anchor——种子路径同调用内窗口+before 两次落地，第二次 prepend 也要补偿
          el.scrollTop = el.scrollHeight - anchor.height + anchor.top
          anchorRef.current = { height: el.scrollHeight, top: el.scrollTop, headId: head }
        }
        // 头部 shrink（远端 message.removed 删了最旧消息）：陈旧 anchor 作废丢弃
      }
    } else if (pinnedToBottom.current) {
      // 已回底：任何 armed anchor 过时作废（后续 prepend 由贴底逻辑接管）
      anchorRef.current = null
      // 0→N（含首次加载与切回 Tab 重拉快照）用 auto 瞬时定位——溢出态初始 scrollTop=0
      // 在顶部，auto 在绘制前同步跳底，用户看不到顶部帧；smooth 则是可见的整屏滚动
      // 动画（§7.8 症状回归）。lastEntryCount>0 排除 0→N，之后新条目（N→N+1）才
      // smooth 跟随，同条目流式更新（N→N）即时贴底。回滚隐藏尾部 = 条数减少，
      // 走 auto 即时贴底（无动画）
      const grew = lastEntryCount.current > 0 && visibleEntries.length > lastEntryCount.current
      scrollToBottom(grew ? "smooth" : "auto")
    }
    lastEntryCount.current = visibleEntries.length
    // 链式加载：内容不足以溢出视口（用户无从滚动）且还能加载更早历史 → 再拉一页
    // （失败停链——error 守卫在 canLoadEarlier 内，design §4.3）
    if (el.scrollHeight <= el.clientHeight && store.canLoadEarlier(sessionID)) {
      maybeLoadEarlier()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleEntries])

  const send = async () => {
    const text = draft.trim()
    // 引用/附件（design-file-reference §4 + design-session-attachments §2）：
    // 空守卫 = 文本、引用、附件全空才拒绝（纯附件合法）
    const refs = store.fileRefsFor(sessionID)
    const attachments = store.attachmentsFor(sessionID)
    if (!text && refs.length === 0 && attachments.length === 0) return
    // 超限占位守卫（design-session-attachments §2b）：按钮已置灰，此处拦
    // Enter 键路径——占位在场 = 发送必失败（server 400 / base64 超限），不发
    if (refs.some((r) => r.tooLarge) || attachments.some((a) => a.tooLarge)) return
    // 斜杠命令 + 附件守卫（design-session-attachments review P2-2，移动端 AT-5
    // 同型）：命中注册命令的 /cmd 是否消费 data URL 附件未经验证——阻止并提示，
    // 文本/附件全部保留（去掉 / 前缀或清空附件后可发；未注册 /xxx 按字面
    // prompt 走，附件合法）。**skill 命中放行**（design-slash-command
    // 2026-10-12 修订）：skill 走 prompt 契约，files 消费与普通 prompt 同源
    // （2.0.18 活体验证 skills+files 同发 200）
    if (text.startsWith("/") && attachments.length > 0) {
      const slashDir = store.findSession(sessionID)?.directory ?? null
      await store.refreshCommands(slashDir)
      const { token } = parseSlash(text)
      const matched = (slashDir ? store.commandsFor(slashDir) : []).some(
        (c) => c.name.toLowerCase() === token && c.source !== "skill",
      )
      if (matched) {
        attachInput.notify(t.attachCmdBlocked)
        return
      }
    }
    // busy 不拦（design-supplement-send）：进行中发送 = 补充消息，server 在
    // 当前 run 内吸收（不打断、不排队），乐观气泡按时间序排活跃流式下方
    // store 侧显式清（不依赖同步 effect，与引导页发送成功路径同构；失败回填
    // 经 setDraft(text) 再落 store；引用失败保留在 store 供重发）
    setDraft("")
    store.setChatDraft(sessionID, "")
    setCmdDismissed(false)
    pinnedToBottom.current = true
    scrollToBottom("smooth")
    const res = text.startsWith("/")
      ? await sendSlash(text, refs, attachments)
      : await store.sendPrompt(sessionID, text, refs, attachments)
    // 失败回填草稿：文本不丢（乐观消息已在 store 侧撤回）
    if (!res.ok) setDraft(text)
  }

  /**
   * 斜杠命令分流：发送前强制重拉注册表（最新命令集），命中才走
   * POST /session/:id/command（服务端展开）；未注册的 /xxx 按字面文本
   * 走 prompt（服务端不会展开模板）。**skill 命中走 prompt + skills 附件**
   * （design-slash-command 2026-10-12 修订）：v2 `/command` 端点只查 command
   * 注册表，skill 必须经 prompt 的 skills 字段激活（server 按 id 回填正文），
   * 移动端 conversation_screen 同构；text/refs/attachments 与普通 prompt 同源。
   */
  const sendSlash = async (
    text: string,
    refs: ReturnType<typeof store.fileRefsFor>,
    attachments: ReturnType<typeof store.attachmentsFor>,
  ): Promise<{ ok: boolean; error?: string }> => {
    const slashDir = store.findSession(sessionID)?.directory ?? null
    await store.refreshCommands(slashDir)
    const { token, args } = parseSlash(text)
    const matched = (slashDir ? store.commandsFor(slashDir) : []).find(
      (c) => c.name.toLowerCase() === token,
    )
    // 未注册命令按字面文本走 prompt（引用/附件 parts 同样携带）；命中 skill
    // 走 prompt + skills（异步端点，乐观/消解与普通 prompt 同机制）；命中普通
    // command 走 /command 端点（parts 契约同）
    if (!matched) return store.sendPrompt(sessionID, text, refs, attachments)
    if (matched.source === "skill")
      return store.sendPrompt(sessionID, text, refs, attachments, [{ id: matched.name }])
    return store.sendCommand(sessionID, matched.name, args, refs, attachments)
  }

  // ---- 斜杠命令菜单（参考 openbuilder conversation_screen _CommandHints）----
  // 命令模式：以 / 开头且其后无任何空白（命令名不含空白）；Esc 关闭（改草稿后重开）
  const [cmdDismissed, setCmdDismissed] = useState(false)
  const [selIndex, setSelIndex] = useState(0)
  const cmdMode = draft.startsWith("/") && !/\s/.test(draft.slice(1)) && !cmdDismissed
  const directory = store.findSession(sessionID)?.directory ?? ""
  const commands = store.commandsFor(directory)
  const matches = cmdMode
    ? commands.filter((c) => ("/" + c.name).toLowerCase().startsWith(draft.toLowerCase()))
    : []
  const sel = Math.min(selIndex, Math.max(0, matches.length - 1))
  const cmdRefreshTriggeredRef = useRef(false)

  // 进入命令模式按需拉取：未拉过或上次降级才拉（不在每次键入时打服务器）
  useEffect(() => {
    if (!cmdMode) {
      cmdRefreshTriggeredRef.current = false
      return
    }
    if (!cmdRefreshTriggeredRef.current || store.commandsDegraded) {
      cmdRefreshTriggeredRef.current = true
      void store.refreshCommands(directory)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cmdMode, directory])

  const pickCommand = (c: CommandInfo) => {
    setDraft(`/${c.name} `)
    setSelIndex(0)
    setCmdDismissed(false)
  }

  return (
    <div
      ref={chatViewRef}
      className={
        "chat-view" +
        // 专注模式抑制类（§6.2/§6.3）：chips/附件钮/切换条渐隐——元素恒挂载，
        // 类移除（closing/off）即渐显（单类双向，§6.4）
        (focusPhase === "opening" || focusPhase === "on" ? " focus-suppressing" : "")
      }
      // 拖放接收面 = 视图根：接线与专注守卫见 viewDragProps（§3.3 修订 2026-12-08）
      {...viewDragProps(refInput, attachInput, focusPhase)}
    >
      {/* 全宽滚动层：空白处滚轮可滚（限宽在内层，见 app.css .message-list 注释）。
          tabIndex=-1：Chromium 把滚动容器纳入焦点序列（Shift+Tab 会给整层画环，
          实证见 2026-08-24 会话），移出后键盘焦点直达输入框/Tab 条 */}
      <div
        className="message-list scroll"
        ref={scrollRef}
        tabIndex={-1}
        onScroll={onScroll}
        onWheel={onWheel}
        onKeyDown={(e) => {
          onKeySelectAll(e)
          onKeyScroll(e)
        }}
      >
        <div className="message-list-inner">
          <HistoryRow sessionID={sessionID} onRetry={maybeLoadEarlier} />
          {visibleEntries.map((entry) =>
            entry.kind === "notice" ? (
              <NoticeRow key={chatEntryKey(entry)} notice={entry.data} />
            ) : (
              <MessageBlock key={chatEntryKey(entry)} entry={entry} />
            ),
          )}
          {/* 常驻固定高槽位（INV-1）：显隐只动槽内内容，消息流总高度不变（design-typing-indicator §3） */}
          <TypingSlot status={status} />
        </div>
      </div>
      {/* 后台任务槽位（design-subagent-background D1/D2，2026-10-08 修订）：
          分隔线上方、与授权/问题卡同域（原 composer 顶行在分隔线下方）。
          详情窗与任务卡互斥渲染：查看窗口替代任务列表，不同时存在。
          专注模式抑制（design-focus-mode §6.1/§6.4）：稳态（on）不渲染（卸载
          灭 §1.1b 快捷键监听）；opening 渐隐保留、closing 挂载即渐显（两段式） */}
      {focusPhase !== "on" && (taskDetail || backgroundTasks.length > 0) && (
        <div
          className={
            focusSurfaceFadeClass(focusPhase) === ""
              ? "bg-task-slot"
              : `bg-task-slot ${focusSurfaceFadeClass(focusPhase)}`
          }
        >
          {taskDetail ? (
            taskDetail.kind === "shell" ? (
              <ShellOutputPanel
                shellID={taskDetail.shellID}
                directory={store.findSession(sessionID)?.directory ?? ""}
                label={taskDetail.label}
                onClose={() => setTaskDetail(null)}
              />
            ) : (
              <TaskDetailPanel
                childID={taskDetail.childID}
                label={taskDetail.label}
                onClose={() => setTaskDetail(null)}
              />
            )
          ) : (
            <BackgroundTaskBar
              tasks={backgroundTasks}
              open={taskListOpen}
              onOpenChange={setTaskListOpen}
              onOpenDetail={(task) =>
                setTaskDetail(
                  task.kind === "shell"
                    ? { kind: "shell", shellID: task.shell.id, label: task.shell.command || task.shell.id }
                    : {
                        kind: "session",
                        childID: task.session.id,
                        label: task.session.title || task.session.id,
                      },
                )
              }
            />
          )}
        </div>
      )}
      {/* 待处理卡闸门同 bg-task-slot（§6.1/§6.4）：稳态卸载、开合窗渐隐/渐显 */}
      {focusPhase !== "on" && (
        <ChatFooter sessionID={sessionID} fadeClass={focusSurfaceFadeClass(focusPhase)} />
      )}
      <div className="composer">
        {/* 回滚暂存条（design-message-revert §3.4）：composer 内常驻一行，撤销入口 */}
        {revertMessageID && <RevertBar sessionID={sessionID} count={revertedCount} busy={busy} />}
        {cmdMode && (
          <CommandHints
            matches={matches}
            loading={store.commandsRefreshing && commands.length === 0}
            selIndex={sel}
            onPick={pickCommand}
          />
        )}
        {/* @ 引用浮层（design-file-reference §3.1）：同 CommandHints 锚定 */}
        {refInput.picker}
        {/* 引用 chip 条（design-file-reference §5）+ 附件条（design-session-attachments §4） */}
        {refInput.chips}
        {attachInput.chips}
        <div className="composer-input" ref={composerInputRef}>
          {attachInput.pickerButton}
          <textarea
            ref={composerTaRef}
            onPaste={attachInput.pasteProps.onPaste}
            value={draft}
            placeholder={t.inputPlaceholder}
            rows={1}
            autoFocus
            onFocus={(e) => {
              // 同一编辑会话（value 未变）恢复光标续编辑；无保存（首次
              // 聚焦）光标置于末尾而非开头（有草稿时，原 autoFocus 语义）
              const el = e.currentTarget
              // 专注模式退出恢复（design-focus-mode §5，review major 1）：
              // 优先于 selection-restore——其默认分支的 rAF 置末尾会覆盖退出选区
              if (focusExitSel.current) {
                const s = focusExitSel.current
                focusExitSel.current = null
                el.setSelectionRange(s.start, s.end)
                return
              }
              if (composerSel.restore(el)) return
              requestAnimationFrame(() => {
                const len = el.value.length
                el.setSelectionRange(len, len)
              })
            }}
            onBlur={(e) => composerSel.save(e.currentTarget)}
            onChange={(e) => {
              setDraft(e.target.value)
              setCmdDismissed(false)
              setSelIndex(0)
              // @ 引用检测（光标处 @词 → 触发搜索浮层）
              refInput.onTextChange(e.target.value, e.target.selectionStart)
            }}
            onKeyUp={(e) => {
              // Esc 关闭后光标移回 @词 内重开浮层（无修饰键的移动类按键；
              // Esc 自身不重开——onKeyDown 已消费）
              if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
              if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
                refInput.onTextChange(e.currentTarget.value, e.currentTarget.selectionStart)
              }
            }}
            onKeyDown={(e) => {
              // IME 组合中（如 fcitx5 上屏）不触发发送与菜单选中
              if (e.nativeEvent.isComposing) return
              // @ 浮层键盘交互优先（↑/↓/Enter/Tab/Esc；消费则终止）
              if (refInput.onKeyDown(e)) return
              // 命令菜单打开且有匹配：↑/↓ 移动、Enter/Tab 选中补全、Esc 关闭。
              // 修饰键组合（Ctrl/Meta/Alt）是全局快捷键域（Ctrl+Tab 切 Tab、
              // Alt+↑/↓ 遍历作用域），不在此拦截（design-keyboard-shortcuts）
              if (cmdMode && matches.length > 0) {
                const noMod = !e.ctrlKey && !e.metaKey && !e.altKey
                if (noMod && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                  e.preventDefault()
                  const len = matches.length
                  setSelIndex(e.key === "ArrowDown" ? (sel + 1) % len : (sel - 1 + len) % len)
                  return
                }
                if (
                  (noMod && e.key === "Tab") ||
                  (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey)
                ) {
                  e.preventDefault()
                  pickCommand(matches[sel])
                  return
                }
                if (e.key === "Escape") {
                  e.preventDefault()
                  setCmdDismissed(true)
                  return
                }
              }
              if (e.key === "Enter") {
                // 修饰键组合（Ctrl/Shift/Alt/Meta）= 换行；裸 Enter = 发送
                if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
                e.preventDefault()
                void send()
              }
            }}
          />
          {/* 专注模式入口（design-focus-mode §3.1）：尾部后缀钮，锚定首行同 attach-pick */}
          <button
            type="button"
            className="icon-btn focus-enter"
            title={t.focusModeEnter}
            aria-label={t.focusModeEnter}
            onClick={enterFocus}
          >
            <Maximize2 size={16} aria-hidden />
          </button>
        </div>
        <div className="composer-actions" ref={composerActionsRef}>
          {/* busy 不禁切换：服务端 next 语义（下一条消息生效）是预期行为（设计"不做的事"） */}
          <ModelSwitcherBar
            directory={store.findSession(sessionID)?.directory ?? ""}
            mode="session"
            session={store.findSession(sessionID)}
          />
          {/* busy 时停止常驻可达（移动端 showStop 输入即隐藏——桌面空间足够，
              保留停止入口：补充输入中途仍可直接终止 run，无需清空草稿）；
              发送按钮在 busy 时仅于有草稿或引用时出现（纯引用可发送） */}
          {busy && (
            <button className="btn-danger" onClick={() => void store.abortSession(sessionID)}>
              {t.abort}
            </button>
          )}
          {(!busy || draft.trim() || store.fileRefsFor(sessionID).length > 0 || store.attachmentsFor(sessionID).length > 0) && (
            <button
              className="btn-primary"
              disabled={
                (!draft.trim() &&
                  store.fileRefsFor(sessionID).length === 0 &&
                  store.attachmentsFor(sessionID).length === 0) ||
                // 超限占位置灰（design-session-attachments §2b）：删除占位后恢复
                store.fileRefsFor(sessionID).some((r) => r.tooLarge) ||
                store.attachmentsFor(sessionID).some((a) => a.tooLarge)
              }
              // 专注模式复用本按钮发送（§3.2 变形语义：面板内无发送钮）：
              // 走 sendFromFocus（发送后无条件退回普通模式，D7；引用/附件
              // 照常计入——不可见但生效，§6.2）
              onClick={() => (focusPhase === "off" ? void send() : void sendFromFocus())}
            >
              {t.send}
            </button>
          )}
        </div>
      </div>
      {/* 专注模式面板（design-focus-mode §3.2，2026-10-19 变形改版）：视图根的
          绝对定位子元素（Tab 栏/左右栏外——切走再回经 §3.2b 记忆复位仍专注）；
          底缘钉在输入盒底缘（bottomInset 实测），原发送行原位保留在面板下方；
          inset 闸门：未实测不挂载（FLIP 自然盒量测须在最终几何上执行） */}
      {focusPhase !== "off" && focusInset !== null && (
        <FocusComposer
          phase={focusPhase}
          value={draft}
          onChange={setDraft}
          origin={focusOrigin}
          getOriginRect={() => composerInputRef.current?.getBoundingClientRect() ?? null}
          initialSelection={focusSelection}
          onOpened={() => setFocusPhase((p) => (p === "opening" ? "on" : p))}
          onClosed={handleFocusClosed}
          onRequestClose={requestFocusClose}
          placeholder={t.focusPlaceholder}
          exitTitle={t.focusModeExit}
          bottomInset={focusInset}
          ariaLabel={t.focusModeEnter}
        />
      )}
    </div>
  )
}

/**
 * 回滚暂存条（design-message-revert §3.4）：session.revert 存在时出现于
 * composer 顶部；「撤销回滚」= unrevert（恢复文件、清暂存）。发送下一条
 * 消息即提交回滚（server 删消息、清暂存），条随之消失。
 */
function RevertBar({ sessionID, count, busy }: { sessionID: string; count: number; busy: boolean }) {
  const store = useStore()
  const { t } = useI18n()
  const [undoing, setUndoing] = useState(false)

  const undo = async () => {
    if (undoing) return
    setUndoing(true)
    await store.unrevertSession(sessionID)
    setUndoing(false)
  }

  return (
    <div className="revert-bar" role="status">
      <RotateCcw className="revert-bar-icon" size={14} aria-hidden />
      <span className="revert-bar-text">{format(t.revertBarHint, { count })}</span>
      <button className="btn-tonal revert-bar-undo" disabled={busy || undoing} onClick={() => void undo()}>
        {t.unrevert}
      </button>
    </div>
  )
}

/** 斜杠命令菜单：输入 / 触发，前缀过滤，↑/↓ + Enter/Tab 补全（桌面交互） */
function CommandHints({
  matches,
  loading,
  selIndex,
  onPick,
}: {
  matches: CommandInfo[]
  loading: boolean
  selIndex: number
  onPick: (c: CommandInfo) => void
}) {
  const { t } = useI18n()
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    // 键盘移动时保持选中项可见
    listRef.current
      ?.querySelector<HTMLElement>(".command-row.selected")
      ?.scrollIntoView({ block: "nearest" })
  }, [selIndex, matches.length])

  if (matches.length === 0) {
    // 仅加载中提示（无匹配时静默，同 openbuilder _CommandHints）
    if (!loading) return null
    return (
      <div className="command-hints-slot">
        <div className="command-hints">
          <div className="command-empty">{t.commandListLoading}</div>
        </div>
      </div>
    )
  }

  return (
    <div className="command-hints-slot">
      {/* tabIndex=-1：滚动容器不入焦点序列（同 .message-list），命令行按钮保持可达 */}
      <div className="command-hints scroll" ref={listRef} tabIndex={-1}>
        {matches.map((c, i) => (
          <button
            key={c.name}
            className={"command-row" + (i === selIndex ? " selected" : "")}
            // mousedown：先于 textarea blur，补全后焦点留在输入框
            onMouseDown={(e) => {
              e.preventDefault()
              onPick(c)
            }}
          >
            <span className="command-name mono">/{c.name}</span>
            {c.description && <span className="command-desc">{c.description}</span>}
          </button>
        ))}
      </div>
    </div>
  )
}

/**
 * 会话底部待处理面板：一次渲染一张卡（授权优先于问题，同移动端 _FooterPanel——
 * 权限通常阻塞执行），队列 >1 时计数提示。卡片按 id 键控（review-73dcfa6：
 * 队列推进时复用组件 State 导致选中/提交态残留的教训）。
 * 任务卡（design-task-list）是第三类：有待处理人机交互时不渲染（授权/问题卡
 * 需用户动作，不得被遮挡或推高），全部完成也不渲染（todosActive 闸门）。
 */
function ChatFooter({ sessionID, fadeClass = "" }: { sessionID: string; fadeClass?: string }) {
  const store = useStore()
  // 子会话（subagent）待处理路由（design-subagent-status §D6）：授权/问题请求
  // 挂在子会话 ID 上，子会话无 ChatView——并入父会话底部面板展示（应答走
  // 请求自带 sessionID，不改路径）。授权优先于问题（同移动端 _FooterPanel，
  // 仅显示优先，计数含被授权卡遮蔽的问题——原语义不变）
  const permission = store.pendingPermissions.get(sessionID) ?? store.childPermissionFor(sessionID)
  const questions = [...store.questionsForSession(sessionID), ...store.childQuestionsFor(sessionID)]
  const question = permission ? null : (questions[0] ?? null)
  const queueTotal = (permission ? 1 : 0) + questions.length
  if (queueTotal === 0) return null
  return (
    <div className={fadeClass ? `chat-footer ${fadeClass}` : "chat-footer"}>
      {permission && (
        <PermissionCard key={permission.id} permission={permission} queueTotal={queueTotal} />
      )}
      {question && <QuestionCard key={question.id} question={question} queueTotal={queueTotal} />}
    </div>
  )
}

/** 权限类型 → 可读标题（移动端 l10n_ext.dart permissionTitle 同源映射） */
function permissionTitle(t: Catalog, p: PendingPermission): string {
  switch (p.type) {
    case "external_directory":
      return t.permissionExternalDir
    case "bash":
      return t.permissionExecute
    default:
      return p.type || t.permissionRequest
  }
}

/**
 * 待处理卡片快捷键入口守卫（design-keyboard-shortcuts §1.1b）：与引导页磁贴
 * （§1.1）同约定——IME 组合中/已被内层消费/Shift/Alt 组合/按住重复不触发，
 * mac ⌘ 经 metaKey 等价。卡片级守卫（收起/回复中/overlay）由各卡 handler 自查。
 */
function isCardShortcutEvent(e: globalThis.KeyboardEvent): boolean {
  return (
    !e.isComposing &&
    !e.defaultPrevented &&
    !e.altKey &&
    !e.shiftKey &&
    !e.repeat &&
    (e.ctrlKey || e.metaKey)
  )
}

export function PermissionCard({
  permission,
  queueTotal,
}: {
  permission: PendingPermission
  queueTotal: number
}) {
  const store = useStore()
  const { t } = useI18n()
  const [replying, setReplying] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const title = permissionTitle(t, permission)
  const detail =
    permissionCommand(permission) ??
    (permission.patterns.length > 0 ? permission.patterns.join("\n") : null) ??
    externalDirectoryPath(permission)

  const respond = async (response: "once" | "always" | "reject") => {
    setReplying(true)
    setError(null)
    const res = await store.respondPermission(permission.sessionID, response)
    if (!res.ok) {
      setError(res.error ?? t.replyFailed)
      setReplying(false)
    }
    // 成功：卡片随 store 移除而卸载，不回设状态
  }

  // 快捷键（design-keyboard-shortcuts §1.1b，2026-09-28 增；同日键位改字母；
  // 2026-10-07 修订：A/Y 撤销文本域让行，卡存在且展开期间焦点无关恒为卡动作）
  // ：Ctrl+N = 拒绝、Ctrl+A = 总是允许、Ctrl+Y = 允许一次（首字母语义），与
  // 按钮点击同路径、同禁用态（回复中/收起/overlay 遮挡不动作）。修订依据：
  // 卡弹出时注意力优先处理它，此期间想全选草稿/redo 而无视卡的概率极低；
  // 角标显示本就无条件（ctrl-held 物理按住跟踪），行为应与视觉提示对齐。
  // 让行守卫 isEditableTarget 随修订删除（md-pre 代码块缝隙一并消失）。监听
  // 挂 window **capture** 层——先于 React 根委托：消息区 onKeySelectAll 在
  // 处理器内同步落选区，bubble 层事后 preventDefault 撤不掉已发生的选中，
  // 必须 capture 先行 + stopPropagation 短路内层（onKeySelectAll/composer）
  // 才能做到"卡存活期 A/Y 恒为卡动作"。effect 不带依赖数组（每渲染重挂）：
  // 闭包恒新，replying/collapsed 守卫不 stale（state 闭包过期会让"回复中不
  // 动作"失效）。按 code 匹配 Key*（布局无关，KeyB 先例）
  const ctrlHeld = useCtrlHeld()
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (!isCardShortcutEvent(e) || collapsed || replying || store.overlayCount > 0) return
      // 三键焦点无关恒动作（§1.1b 2026-10-07 修订，含文本域聚焦）：capture
      // 层消费后 stopPropagation 短路内层（消息区 onKeySelectAll 同步落选区
      // 不可事后撤销、composer 亦不再收到），preventDefault 抑制原生全选/redo
      const consume = (response: "reject" | "always" | "once") => {
        e.preventDefault()
        e.stopPropagation()
        void respond(response)
      }
      // 拒绝 = Ctrl+N
      if (e.code === "KeyN") {
        consume("reject")
        return
      }
      // 总是允许 = Ctrl+A（原文本域让行撤销——Windows redo 主键 Ctrl+Y 同理）
      if (e.code === "KeyA") {
        consume("always")
        return
      }
      // 允许一次 = Ctrl+Y（Windows 文本框 redo 语义在卡存活期让位）
      if (e.code === "KeyY") {
        consume("once")
      }
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => {
      window.removeEventListener("keydown", onKeyDown, true)
    }
  })

  return (
    <div className="pending-card permission">
      <button className="pending-card-header" onClick={() => setCollapsed(!collapsed)}>
        <ShieldAlert className="pending-card-icon" size={16} aria-hidden />
        <span className="pending-card-title">{t.permissionRequest}</span>
        <span className="pending-card-sub">{title}</span>
        {queueTotal > 1 && (
          <span className="pending-queue">{format(t.pendingQueue, { total: queueTotal })}</span>
        )}
        {collapsed ? (
          <ChevronRight className="pending-card-chevron" size={16} aria-hidden />
        ) : (
          <ChevronDown className="pending-card-chevron" size={16} aria-hidden />
        )}
      </button>
      {!collapsed && (
        <div className="pending-card-body">
          {detail && <pre className="pending-card-detail mono">{detail}</pre>}
          <div className="pending-card-actions">
            <button className="btn-danger" disabled={replying} onClick={() => void respond("reject")}>
              {ctrlHeld && !replying && (
                <span className="pending-key-badge" aria-hidden>
                  N
                </span>
              )}
              {t.reject}
            </button>
            <button className="btn-tonal" disabled={replying} onClick={() => void respond("always")}>
              {ctrlHeld && !replying && (
                <span className="pending-key-badge" aria-hidden>
                  A
                </span>
              )}
              {t.permissionAlwaysAllow}
            </button>
            <button className="btn-primary" disabled={replying} onClick={() => void respond("once")}>
              {ctrlHeld && !replying && (
                <span className="pending-key-badge" aria-hidden>
                  Y
                </span>
              )}
              {t.permissionAllowOnce}
            </button>
          </div>
          {error && <div className="pending-card-error">{error}</div>}
        </div>
      )}
    </div>
  )
}

/**
 * 输入中提示常驻槽位（design-typing-indicator §3）：
 * - 高度恒定 28px + overflow hidden——busy ⇄ idle 切换零布局变化（INV-1）；
 * - idle 时兼作消息流底部呼吸留白；空会话时同样无害；
 * - 显隐只走 opacity/visibility（150ms），布局属性不参与动画；
 * - retry 在同槽位呈现（旋转图标 + 单行截断文案，高度 ≤ H）。
 */
function TypingSlot({ status }: { status: SessionStatusValue }) {
  const { t } = useI18n()
  const busy = status.type === "busy"
  const retry = status.type === "retry"
  // retry message 清洗（design-error-message §3.1）：provider 原文可内嵌 JSON body，
  // 展示层提取人读字段（store 数据保持忠实）
  const retryText = retry
    ? status.message
      ? format(t.retryingMessage, { message: extractRetryMessage(status.message) })
      : t.retrying
    : ""
  return (
    <div
      className="typing-slot"
      role="status"
      aria-label={busy ? t.generating : retry ? retryText : undefined}
    >
      <span className={"typing-dots" + (busy ? " on" : "")} aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span className={"typing-retry" + (retry ? " on" : "")}>
        <LoaderCircle className="typing-spinner" size={16} aria-hidden="true" />
        <span className="typing-retry-text">{retryText}</span>
      </span>
    </div>
  )
}

/**
 * 表单卡（v2 form 体系，M6a；原 v1 question 卡）。fields 步进式作答：
 * - select/multiselect/boolean 选项式（boolean 由 UI 合成是/否两项，value
 *   "true"/"false" 经 buildFormAnswer 还原布尔）；custom:true 字段末尾追加
 *   「其他（自定义答案）」哨兵行（CUSTOM_OPTION_VALUE），选中展开输入框——
 *   select 以输入文本为答案、multiselect 追加到选中数组（2026-10-29 增，
 *   对齐移动端 todo-form-card-v2-parity T1 / _FormCard）；
 * - text/number 输入式（占位提示，number 输入模式；可空提交，空数值兜底 0）；
 * - hidden/external 不进步进（T5，2026-10-29 增，对齐移动端 T2/T3 三层
 *   方案）：可见步 = formVisibleSteps（hidden+required+default 空降级可见
 *   步）；全 hidden/external 卡（ack-only）渲染单步确认文案——含 external
 *   优先授权提示——提交即由 buildFormAnswer 补键/ack（external → true、
 *   hidden+required → 类型化 default、其余省键）。
 */
export function QuestionCard({
  question,
  queueTotal,
}: {
  question: PendingQuestion
  queueTotal: number
}) {
  const store = useStore()
  const { t } = useI18n()
  const [selected, setSelected] = useState<Record<number, string[]>>({})
  const [texts, setTexts] = useState<Record<number, string>>({})
  // 「其他（自定义答案）」展开文本（选项式 custom 字段，选中哨兵行时输入）
  const [customTexts, setCustomTexts] = useState<Record<number, string>>({})
  const [step, setStep] = useState(0)
  const [replying, setReplying] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // T5：可见步按 formVisibleSteps 过滤（步进/门控/计数全部基于它），
  // ackOnly = 全 hidden/external 的确认步卡；步进钳制：同 id 载荷重新
  // 归一化后步数变短的防御（纯 hardening），防止越界
  const steps = formVisibleSteps(question)
  const ackOnly = steps.length === 0
  const totalSub = steps.length
  const stepIdx = Math.min(step, Math.max(0, totalSub - 1))
  // 输入状态与 buildFormAnswer 的 input 键均按字段原下标键控（fi），
  // 步进序列（steps）与字段序列解耦——降级步进出/载荷变化不串位
  const fi = ackOnly ? 0 : steps[stepIdx]
  const f = question.fields[fi]
  const sel = selected[fi] ?? []
  const isInput = f.kind === "text" || f.kind === "number"
  // 前进门控（review-question-cards Q-7：当前步未答不得前进）：选项步未选恒禁；
  // 输入步 required 非空、可选可空（比 v1 一刀切非空更准，M6a 评审修复）；
  // 选中「其他」须自定义文本非空（移动端 todo-form-card-v2-parity T1 同语义）；
  // ack-only 卡无输入步，恒可提交（补键语义不受 UI 输入影响）
  const stepAnswered = ackOnly
    ? true
    : isInput
      ? !f.required || (texts[fi] ?? "").trim() !== ""
      : sel.length > 0 &&
        (!sel.includes(CUSTOM_OPTION_VALUE) || (customTexts[fi] ?? "").trim() !== "")
  const isLast = stepIdx >= totalSub - 1
  // 选项式字段的可点选项（boolean 合成；select/multiselect 归一化层已映射 value）；
  // custom 字段末尾追加「其他」哨兵行（boolean/text/number 无 custom 契约面）
  const customAllowed = f.kind === "select" || f.kind === "multiselect"
  const options =
    f.kind === "boolean"
      ? [
          { value: "true", label: t.formYes, description: "" },
          { value: "false", label: t.formNo, description: "" },
        ]
      : f.custom && customAllowed
        ? [
            ...f.options,
            { value: CUSTOM_OPTION_VALUE, label: t.formCustomAnswer, description: "" },
          ]
        : f.options
  const customPicked = !isInput && sel.includes(CUSTOM_OPTION_VALUE)
  // ack-only 确认文案：含 external 优先授权提示（混合卡 external 不在首位时
  // 口径一致——移动端 any(external) 同判定）
  const ackNotice = question.fields.some((x) => x.kind === "external")
    ? t.formExternalNotice
    : t.formAutoNotice

  const toggle = (value: string) => {
    if (replying) return
    const i = fi
    setSelected((prev) => {
      const cur = prev[i] ?? []
      const next = cur.includes(value)
        ? cur.filter((x) => x !== value)
        : f.kind === "multiselect"
          ? [...cur, value]
          : [value]
      return { ...prev, [i]: next }
    })
  }

  const finish = async (action: "reply" | "reject") => {
    setReplying(true)
    setError(null)
    const input = Object.fromEntries(
      question.fields.map((_, i) => [
        i,
        { selected: selected[i] ?? [], text: texts[i] ?? "", customText: customTexts[i] ?? "" },
      ]),
    )
    const res =
      action === "reject"
        ? await store.rejectQuestion(question.id)
        : await store.replyQuestion(question.id, input)
    if (!res.ok) {
      setError(res.error ?? t.replyFailed)
      setReplying(false)
    }
  }

  // 快捷键（design-keyboard-shortcuts §1.1b，2026-09-28 增）：Ctrl+1..9 = 切换
  // 选中选项（与点击同 toggle 语义；第 10+ 项无快捷键；v2 输入步无选项，放行）、
  // Ctrl+0 = 拒绝、Ctrl+Enter = 下一步/末步提交（当前步未答不动作，同按钮禁用
  // 态——输入步 required 空同样不动作）。作用域/守卫/effect 无依赖数组（闭包
  // 恒新）——同 PermissionCard 注释，不赘述。Ctrl+Enter 经 window 冒泡层
  // preventDefault 抑制输入框换行插入（§1.1b 取舍；对 v2 文本输入步，卡内存续
  // 期内该键归提交语义）
  const ctrlHeld = useCtrlHeld()
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (!isCardShortcutEvent(e) || collapsed || replying || store.overlayCount > 0) return
      // 选项 = Ctrl+1..9（按 code 匹配，布局无关）；未映射序号不消费（放行无语义）；
      // 输入步（text/number）无选项可切，放行
      const digit = /^Digit([1-9])$/.exec(e.code)
      if (digit) {
        if (isInput) return
        const opt = options[Number(digit[1]) - 1]
        if (opt) {
          e.preventDefault()
          toggle(opt.value)
        }
        return
      }
      // 拒绝 = Ctrl+0（Chromium zoomReset 加速键被消费抑制，§1.1b 核查）
      if (e.code === "Digit0") {
        e.preventDefault()
        void finish("reject")
        return
      }
      // 下一步/提交 = Ctrl+Enter（key 匹配覆盖 NumpadEnter；未答不动作同禁用态）
      if (e.key === "Enter") {
        if (!stepAnswered) return
        e.preventDefault()
        if (isLast) void finish("reply")
        else setStep(stepIdx + 1)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
    }
  })

  return (
    <div className="pending-card question">
      <button className="pending-card-header" onClick={() => setCollapsed(!collapsed)}>
        <CircleHelp className="pending-card-icon" size={16} aria-hidden />
        <span className="pending-card-title">{question.title || f.question}</span>
        {totalSub > 1 && (
          <span className="pending-queue">
            {stepIdx + 1}/{totalSub}
          </span>
        )}
        {queueTotal > 1 && (
          <span className="pending-queue">{format(t.pendingQueue, { total: queueTotal })}</span>
        )}
        {collapsed ? (
          <ChevronRight className="pending-card-chevron" size={16} aria-hidden />
        ) : (
          <ChevronDown className="pending-card-chevron" size={16} aria-hidden />
        )}
      </button>
      {!collapsed && (
        <div className="pending-card-body">
          {ackOnly ? (
            /* 全 hidden/external 卡（T5）：单步确认文案，无输入/选项——
               提交即补全部键（external ack / required hidden typed default /
               其余省键），不做浏览器授权入口（external 是 MCP OAuth 授权流，
               ack 让工具用已有凭据继续，优于会话卡死——移动端同裁定） */
            <div className="pending-question-text">{ackNotice}</div>
          ) : (
            <>
              <div className="pending-question-text">{f.question}</div>
              {f.description && <div className="pending-question-desc">{f.description}</div>}
              {isInput ? (
                <input
                  className="pending-input"
                  type="text"
                  inputMode={f.kind === "number" ? "decimal" : undefined}
                  placeholder={f.placeholder || (f.kind === "number" ? "0" : undefined)}
                  value={texts[fi] ?? ""}
                  disabled={replying}
                  onChange={(e) => setTexts((prev) => ({ ...prev, [fi]: e.target.value }))}
                />
              ) : (
                <div className="pending-options">
                  {options.map((opt, i) => {
                    const active = sel.includes(opt.value)
                    const isCustomRow = opt.value === CUSTOM_OPTION_VALUE
                    // 「其他」行 = div tile（input 不可嵌 button）：toggle 按钮（mark ±
                    // 标题）+ 选中态输入框**替代标题**（反馈终案：无预留空白，行内
                    // 替换；placeholder 用标题文案）——tile 高度/选中视觉与普通行
                    // 完全同构，零布局影响
                    if (isCustomRow) {
                      return (
                        <div className="pending-option-wrap" key={opt.value}>
                          <div className={"pending-option custom" + (active ? " active" : "") + (customPicked ? " open" : "")}>
                            {ctrlHeld && !replying && i < 9 && (
                              <span className="pending-key-badge" aria-hidden>
                                {i + 1}
                              </span>
                            )}
                            <button
                              className="pending-option-toggle"
                              disabled={replying}
                              onClick={() => toggle(opt.value)}
                            >
                              <span
                                className={
                                  "pending-option-mark " +
                                  (f.kind === "multiselect" ? "checkbox" : "radio") +
                                  (active ? " on" : "")
                                }
                                aria-hidden
                              />
                              {!customPicked && <span className="pending-option-label">{opt.label}</span>}
                            </button>
                            {customPicked && (
                              <input
                                className="pending-input pending-custom-input"
                                type="text"
                                autoFocus
                                aria-label={t.formCustomAnswer}
                                placeholder={t.formCustomAnswer}
                                value={customTexts[fi] ?? ""}
                                disabled={replying}
                                onChange={(e) =>
                                  setCustomTexts((prev) => ({ ...prev, [fi]: e.target.value }))
                                }
                              />
                            )}
                          </div>
                        </div>
                      )
                    }
                    return (
                      <div className="pending-option-wrap" key={opt.value}>
                        <button
                          className={"pending-option" + (active ? " active" : "")}
                          disabled={replying}
                          onClick={() => toggle(opt.value)}
                        >
                          {ctrlHeld && !replying && i < 9 && (
                            <span className="pending-key-badge" aria-hidden>
                              {i + 1}
                            </span>
                          )}
                          {/* 主行 = mark + 标题（行内 flex 居中，两轮反馈裁定：恒块
                              居中不佳、顶对首行有偏差，最终 mark 与标题行居中）；
                              副标题独立成行缩进对齐标题文字（见 app.css） */}
                          <span className="pending-option-main">
                            <span
                              className={
                                "pending-option-mark " +
                                (f.kind === "multiselect" ? "checkbox" : "radio") +
                                (active ? " on" : "")
                              }
                              aria-hidden
                            />
                            <span className="pending-option-label">{opt.label}</span>
                          </span>
                          {opt.description && <span className="pending-option-desc">{opt.description}</span>}
                        </button>
                      </div>
                    )
                  })}
                </div>
              )}
            </>
          )}
          <div className="pending-card-actions">
            <button className="btn-danger" disabled={replying} onClick={() => void finish("reject")}>
              {ctrlHeld && !replying && (
                <span className="pending-key-badge" aria-hidden>
                  0
                </span>
              )}
              {t.reject}
            </button>
            {isLast ? (
              <button
                className="btn-primary"
                disabled={replying || !stepAnswered}
                onClick={() => void finish("reply")}
              >
                {ctrlHeld && !replying && stepAnswered && (
                  <span className="pending-key-badge enter" aria-hidden>
                    ↵
                  </span>
                )}
                {t.questionSubmit}
              </button>
            ) : (
              <button
                className="btn-primary"
                disabled={replying || !stepAnswered}
                onClick={() => setStep(stepIdx + 1)}
              >
                {ctrlHeld && !replying && stepAnswered && (
                  <span className="pending-key-badge enter" aria-hidden>
                    ↵
                  </span>
                )}
                {t.questionNext}
              </button>
            )}
          </div>
          {error && <div className="pending-card-error">{error}</div>}
        </div>
      )}
    </div>
  )
}

/**
 * 上滚翻页顶部指示行（design-message-history-pagination §4.3）：
 * loading → spinner + 文案；error → 可点击重试（继续上滑同样触发）；穷尽不渲染。
 */
function HistoryRow({ sessionID, onRetry }: { sessionID: string; onRetry: () => void }) {
  const store = useStore()
  const { t } = useI18n()
  const hs = store.sessionPages.get(sessionID)
  if (hs?.loading) {
    return (
      <div className="history-row" role="status">
        <LoaderCircle className="history-spinner" size={14} aria-hidden />
        <span>{t.loadingEarlier}</span>
      </div>
    )
  }
  if (hs && !hs.loading && hs.error) {
    return (
      <button type="button" className="history-row error" onClick={onRetry}>
        {t.loadEarlierFailed}
      </button>
    )
  }
  return null
}
/**
 * 高用户消息折叠（design-user-message-collapse；参考 openbuilder 同名设计）：
 * 自然高度超过约 20 行正文 → 默认收起，点击气泡任意处展开/收起。
 * 内容层（.bubble-content）永不加高度约束、恒自然高度，外层气泡 max-height 裁切——
 * 测高口径与收起态无关，无判定振荡（移动端用双 map 分账解决，此处双层 DOM 结构性消解）。
 */
const COLLAPSE_LINES = 20
const COLLAPSE_MIN_GAIN = 24

export function UserBubble({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const contentRef = useRef<HTMLDivElement>(null)
  const [collapsible, setCollapsible] = useState(false)
  const [expanded, setExpanded] = useState(false)

  useLayoutEffect(() => {
    const el = contentRef.current
    if (!el) return
    const measure = () => {
      // 行高以正文 markdown 计算样式为准（14px × 1.6），jsdom/缺样式回落同值
      const md = el.querySelector(".markdown-body")
      const cs = getComputedStyle(md ?? el)
      const fs = parseFloat(cs.fontSize)
      const lh = parseFloat(cs.lineHeight)
      const lineHeight = Number.isFinite(lh) ? lh : Number.isFinite(fs) ? fs * 1.6 : 22.4
      setCollapsible(el.offsetHeight > COLLAPSE_LINES * lineHeight + COLLAPSE_MIN_GAIN)
    }
    measure()
    // 窗口宽度变化 → 文本重排 → 高度变化，重判定（跨门槛双向都走）
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const collapsed = collapsible && !expanded
  return (
    <div
      className={"bubble" + (collapsible ? " user-collapse" : "") + (collapsed ? " collapsed" : "")}
      title={collapsible ? (collapsed ? t.bubbleExpand : t.bubbleCollapse) : undefined}
      onClick={(e) => {
        if (!collapsible) return
        // 链接（系统浏览器打开）/按钮（代码块复制）点击与文本选择不触发切换
        // （选区限定气泡内——别处的残留选区不拦截本气泡点击）
        const target = e.target as HTMLElement
        if (target.closest("a,button")) return
        const sel = window.getSelection()
        if (sel && !sel.isCollapsed && contentRef.current?.contains(sel.anchorNode)) return
        setExpanded(!expanded)
      }}
    >
      <div className="bubble-content" ref={contentRef}>
        {children}
      </div>
      {collapsible &&
        (collapsed ? (
          <div className="bubble-collapse-hint" aria-hidden>
            <ChevronDown size={16} />
          </div>
        ) : (
          <div className="bubble-expand-hint" aria-hidden>
            <ChevronUp size={14} />
          </div>
        ))}
    </div>
  )
}

export function MessageBlock({ entry }: { entry: ChatEntry }) {
  const { t } = useI18n()
  const store = useStore()
  const [reverting, setReverting] = useState(false)
  // busy 回滚二次确认（2026-09-11 替换原生 confirm 为应用内 ConfirmDialog，
  // design-message-revert §3.4）：确认后 revertToMessage 内部仍会重估并先停再滚
  const [confirmRevertBusy, setConfirmRevertBusy] = useState(false)

  /* 文件路径自动链接（design-message-autolink §2.7/§2.8）：会话目录驱动的 mdast
   * 转链插件 + ob-file 点击路由。hooks 先于 kind 早退（optimistic 回显/notice 无
   * sessionID → 不转链）。引用稳定性：directory 会话内恒定 → 插件数组与回调引用
   * 稳定 → streamdown 块级 memo 不失效（插件元组进 processor 缓存 key 同
   * FileView relativeImageRewrite 模式） */
  const sessionID = entry.kind === "message" ? entry.data.info.sessionID : null
  const sessionDir = sessionID ? store.findSession(sessionID)?.directory : undefined
  const fileLinkPlugins = useMemo<StreamdownProps["remarkPlugins"]>(
    () =>
      sessionDir
        ? [...Object.values(defaultRemarkPlugins), [messageFileLinks, { directory: sessionDir }]]
        : undefined,
    [sessionDir],
  )
  const onFileLink = useCallback(
    (href: string) => {
      // 点击层与解析层同源归属校验（评审修订 3）：手写 `[x](ob-file:…)` 链接
      // （assistant 输出可受 prompt injection 影响）同走此回调——resolveProjectPath
      // 对项目外/逃逸/无 directory 一律拒绝；插件产出的 href 恒过校验
      const decoded = decodeFileHref(href)
      if (!decoded) return
      const abs = resolveProjectPath(decoded.path, sessionDir ?? "")
      if (!abs) return
      if (decoded.line != null) {
        // 行号链接维持 revealLine 语义（design-message-autolink §2.6）：revealLine
        // != null 强制源码模式滚到行——html 不例外，按连接分派会丢行号
        store.openFileTab(abs, decoded.line)
        return
      }
      openSessionFile(store, abs)
    },
    [store, sessionDir],
  )

  if (entry.kind === "optimistic") {
    return (
      <div className="msg user">
        <div className="bubble">
          {/* 引用 chip（design-file-reference §5）：乐观消息携带 refs，SSE 真实
              user 消息到达后经 file part 渲染同款（乐观→真实替换不闪烁） */}
          {entry.data.text && <Markdown softLineBreak>{entry.data.text}</Markdown>}
          {entry.data.refs && entry.data.refs.length > 0 && (
            <FileRefChips
              items={entry.data.refs.map((r) => ({
                key: r.absolute,
                path: r.path,
                absolute: r.absolute,
                isDir: r.isDir,
                title: r.absolute,
              }))}
              onOpen={(item) => openSessionFile(store, item.absolute!)}
            />
          )}
          {/* 乐观附件（design-session-attachments §4，review P2-1 修订）：形态
              镜像权威消息——非图片进只读 chip、图片走缩略图（不进 chip 条、无
              删除钮），乐观→权威切换不跳变 */}
          {entry.data.attachments && entry.data.attachments.length > 0 && (
            <>
              <AttachmentChips
                items={entry.data.attachments.filter((a) => !a.isImage)}
                readOnly
              />
              <div className="bubble-images">
                {entry.data.attachments
                  .filter((a) => a.isImage)
                  .map((a) => (
                    <AttachmentThumb key={a.id} url={a.dataUrl} filename={a.filename} />
                  ))}
              </div>
            </>
          )}
          <div className="bubble-pending">{t.sending}</div>
        </div>
      </div>
    )
  }

  if (entry.kind !== "message") return null
  const { info, parts } = entry.data
  const texts = parts.filter((p) => p.type === "text") as Array<{
    id: string
    text: string
  }>
  // 斜杠命令回显：subtask part（展开 prompt 在 prompt 字段，text 恒空）
  const subtasks = parts.filter((p) => p.type === "subtask") as SubtaskPart[]
  // 思考默认隐藏（设置开关控制，同移动端 showThinking；数据保留，仅不渲染）
  const reasonings = store.showThinking ? parts.filter((p) => p.type === "reasoning") : []
  const tools = parts.filter((p) => p.type === "tool") as ToolPart[]
  // 中止/报错分流（2026-10-09 修订，推翻 design-error-message §3.7「中止同样
  // 入卡」）：中止（isAbortError，v2 wire `type:"aborted"`，活体核验见该文档 §2）
  // 是用户主动停止/会话关闭，非出错——呈低强调系统提示行，错误卡只留真错误
  const failure = info.role === "assistant" ? info.error ?? null : null
  const aborted = failure != null && isAbortError(failure)
  // user 气泡 chip（design-file-reference §5）：引用回灌（source 型，可点）+
  // 二进制/图片附件回灌（无 source，server 以 data: 附件替换原 part，仅文件名）
  // ——构造收敛在 userFileChipItems（file-ref.tsx，纯函数）；
  // sessionDir 已上移至 hooks 区（自动链接插件共用，design-message-autolink）
  // 子会话（subagent）内禁用回滚（design-subagent-status §D2）
  const isChildSession = !!store.findSession(info.sessionID)?.parentID
  const refChipItems = info.role === "user" ? userFileChipItems(parts, sessionDir) : []
  // 图片附件（design-session-attachments §4）：无 source + data: url + image mime →
  // 缩略图（点击放大）；userFileChipItems 侧已排除这些 part（不重复画 chip）
  const imageParts = info.role === "user" ? userImageParts(parts) : []

  if (info.role === "user") {
    // 回滚到此消息（design-message-revert §3.4）：busy 时确认后先停止再回滚
    const revertHere = async () => {
      if (reverting) return
      if (store.isSessionActive(info.sessionID)) {
        setConfirmRevertBusy(true)
        return
      }
      setReverting(true)
      await store.revertToMessage(info.sessionID, info.id)
      setReverting(false)
    }
    return (
      <>
      <div className="msg user">
        {/* 动作行先于气泡（flex 顺序）：紧贴气泡左侧、纵向居中；常驻占位 hover 显形。
            斜杠命令回显（subtask/展开 text）有入口（2026-09-01 修订，design-message-revert
            §3.4）；纯附件（无 text 无 subtask）不显示——回滚 API 按 messageID 工作，与 part 无关 */}
        {(texts.length > 0 || subtasks.length > 0) && !isChildSession && (
          <div className="msg-actions">
            <button
              className="icon-btn msg-action"
              title={t.revertToHere}
              aria-label={t.revertToHere}
              disabled={reverting}
              onClick={() => void revertHere()}
            >
              {reverting ? <LoaderCircle size={14} aria-hidden /> : <RotateCcw size={14} aria-hidden />}
            </button>
          </div>
        )}
        <UserBubble>
          {texts.map((p) => (
            <Markdown key={p.id} softLineBreak remarkPlugins={fileLinkPlugins} onFileLink={onFileLink}>
              {p.text}
            </Markdown>
          ))}
          {refChipItems.length > 0 && (
            <FileRefChips
              items={refChipItems}
              onOpen={(item) => openSessionFile(store, item.absolute!)}
            />
          )}
          {imageParts.length > 0 && (
            <div className="bubble-images">
              {imageParts.map((img) => (
                <AttachmentThumb key={img.id} url={img.url} filename={img.filename} />
              ))}
            </div>
          )}
          {subtasks.map((p) => {
            // 标签行 + 正文合并为单一 Markdown（openbuilder 二次评审结论：
            // 单独画标签观感像 chip，与正文样式不一致）
            const body = p.prompt || p.text || p.description || ""
            return (
              <div key={p.id} className="bubble-subtask">
                <Markdown softLineBreak remarkPlugins={fileLinkPlugins} onFileLink={onFileLink}>
                  {body ? `**subtask: ${p.command}**\n\n${body}` : `**subtask: ${p.command}**`}
                </Markdown>
              </div>
            )
          })}
        </UserBubble>
      </div>
      {confirmRevertBusy && (
        <ConfirmDialog
          title={t.revertToHere}
          message={t.confirmRevertBusy}
          confirmLabel={t.confirm}
          cancelLabel={t.cancel}
          danger
          onConfirm={() => {
            // 弹窗即关（同步 onConfirm），进度由消息动作钮的 reverting 态承载
            //（同工作区删除模式）；revertToMessage 内部仍重估 busy——弹窗期间
            // 流式结束则不再多余 abort
            setReverting(true)
            void store
              .revertToMessage(info.sessionID, info.id)
              .finally(() => setReverting(false))
          }}
          onClose={() => setConfirmRevertBusy(false)}
        />
      )}
      </>
    )
  }

  return (
    <div className="msg assistant">
      {reasonings.map((p) => (
        <ReasoningChip key={p.id} part={p} />
      ))}
      {tools.map((p) => (
        p.tool === "task" || p.tool === "subagent" ? (
          <SubagentPanel key={p.id} part={p} parentSessionID={info.sessionID} />
        ) : (
          <ToolChip key={p.id} part={p} />
        )
      ))}
      {texts.map((p) => (
        <div key={p.id} className="assistant-text">
          <Markdown remarkPlugins={fileLinkPlugins} onFileLink={onFileLink}>
            {p.text}
          </Markdown>
        </div>
      ))}
      {aborted && (
        <div className="system-notice interrupted" role="status">
          {/* 中止呈系统提示行（2026-10-09 修订）：低强调、不示警；文案固定本地化，
              server 原始 message（"Session interrupted by user" 等）不展示 */}
          <span className="system-notice-icon">
            <CircleStop size={14} aria-hidden />
          </span>
          <span className="system-notice-text">{t.abortedNotice}</span>
        </div>
      )}
      {failure != null && !aborted && (
        <div className="error-card">
          {/* NamedError 形态解析 + 内嵌 JSON 清洗（design-error-message §3.1）：
              样式（红卡）已承载出错语义，正文只显示错误信息本身 */}
          {extractErrorMessage(failure)}
        </div>
      )}
    </div>
  )
}

function ReasoningChip({ part }: { part: Part }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const text = (part as { text?: string }).text ?? ""
  return (
    <div className={"chip" + (open ? " open" : "")}>
      <button className="chip-header" tabIndex={-1} onClick={() => setOpen(!open)}>
        {open ? (
          <ChevronDown className="chip-chevron" size={12} aria-hidden />
        ) : (
          <ChevronRight className="chip-chevron" size={12} aria-hidden />
        )}
        <span className="chip-label">{t.thinking}</span>
      </button>
      {open && (
        <div className="chip-body reasoning">
          <Markdown>{text}</Markdown>
        </div>
      )}
    </div>
  )
}

/**
 * 从 tool input 中提取第一个有意义的字段作为摘要副标题。
 * 参考官方 session-ui basic-tool.tsx:label() 的实现。
 */
function toolSummary(input: unknown): string {
  if (!input || typeof input !== "object") return ""
  const keys = ["description", "query", "url", "filePath", "path", "pattern", "name", "command"]
  for (const key of keys) {
    const value = (input as Record<string, unknown>)[key]
    if (typeof value === "string" && value.length > 0) return value
  }
  return ""
}

function ToolChip({ part }: { part: ToolPart }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const state = part.state
  const status = state.status
  // v2 协议无有意义的 title，参考官方实现从 input 提取摘要。
  // 中止（aborted 标记，design-error-message §3.1 修订）显示「已停止」
  // 而非 server 英文原文（"Tool execution interrupted: …"）
  const summary =
    status === "completed"
      ? toolSummary(state.input)
      : status === "error"
        ? state.aborted
          ? t.abortedNotice
          : state.error.slice(0, 120)
        : ""

  return (
    <div className={"chip" + (open ? " open" : "")}>
      <button className="chip-header" tabIndex={-1} onClick={() => setOpen(!open)}>
        {open ? (
          <ChevronDown className="chip-chevron" size={12} aria-hidden />
        ) : (
          <ChevronRight className="chip-chevron" size={12} aria-hidden />
        )}
        <span className="chip-label">{part.tool}</span>
        {summary && <span className="chip-summary">{summary}</span>}
      </button>
      {open && (
        <div className="chip-body">
          <div className="code-block-label">{t.inputLabel}</div>
          <pre className="code-block" tabIndex={-1}>{JSON.stringify(state.input, null, 2)}</pre>
          <div className="code-block-label">{t.outputLabel}</div>
          <pre className="code-block" tabIndex={-1}>
            {status === "completed"
              ? state.output
              : status === "error"
                ? state.aborted
                  ? t.abortedNotice
                  : state.error
                : "…"}
          </pre>
        </div>
      )}
    </div>
  )
}

/**
 * 子会话末条 assistant 的非中止报错文案（design-subagent-status §D6，无则 null）。
 * 中止（isAbortError——v2 wire `type:"aborted"`，v1 防御键 MessageAbortedError）
 * = 用户主动停止，不算报错——与 dotStateFor 的 inferFailedFromMessages 同口径。
 * task part 卡 running 时这是 subagent 实际报错的唯一来源
 */
function childSessionError(entries: ChatEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.kind !== "message" || e.data.info.role !== "assistant") continue
    const err = e.data.info.error
    if (err && !isAbortError(err)) return extractErrorMessage(err)
    return null
  }
  return null
}

/** ChatEntry 稳定 key（message/optimistic/notice 三 kind 共用） */
function chatEntryKey(entry: ChatEntry): string {
  if (entry.kind === "message") return entry.data.info.id
  if (entry.kind === "optimistic") return entry.data.localId
  return `notice:${entry.data.id}`
}

/**
 * 子会话消息流嵌入块（design-subagent-status §D5 + design-subagent-background D2）：
 * 独立滚动、滚动条隐藏、贴底跟随；SubagentPanel 展开态与后台任务详情窗共用。
 * `active=false` 时重置贴底，再激活恢复默认贴底。
 */
export function SubagentMessageList({
  childSessionId,
  entries,
  active,
}: {
  childSessionId: string | null
  entries: ChatEntry[]
  active: boolean
}) {
  const { t } = useI18n()
  const bodyRef = useRef<HTMLDivElement>(null)
  const bodyPinned = useRef(true)
  const bodyPrevTop = useRef(0)

  useEffect(() => {
    if (!active) {
      bodyPinned.current = true
      bodyPrevTop.current = 0
    }
  }, [active])

  useLayoutEffect(() => {
    if (!active) return
    const el = bodyRef.current
    if (!el) return
    // auto 瞬时贴底（同 ChatView 流式更新路径）；面板上限 400px，动画增益有限
    if (bodyPinned.current) el.scrollTop = el.scrollHeight
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, entries])

  const onBodyScroll = () => {
    const el = bodyRef.current
    if (!el) return
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    if (el.scrollTop > bodyPrevTop.current && gap < 8) bodyPinned.current = true
    bodyPrevTop.current = el.scrollTop
  }

  const onBodyWheel = (e: WheelEvent) => {
    // 不冒泡：面板内滚轮不得触发主消息流的上滚解跟（ChatView onWheel）
    e.stopPropagation()
    if (e.ctrlKey) return
    const el = bodyRef.current
    if (e.deltaY < 0 && el && el.scrollHeight - el.clientHeight > 0) bodyPinned.current = false
  }

  // 键盘上滚解除（同 ChatView onKeyScroll）：只认 body 自身聚焦的按键
  const onBodyKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const up =
      e.key === "ArrowUp" ||
      e.key === "PageUp" ||
      e.key === "Home" ||
      (e.key === " " && e.shiftKey)
    if (!up) return
    const el = bodyRef.current
    if (el && el.scrollHeight - el.clientHeight > 0) bodyPinned.current = false
  }

  return (
    <div
      className="subagent-body"
      ref={bodyRef}
      tabIndex={-1}
      onScroll={onBodyScroll}
      onWheel={onBodyWheel}
      onKeyDown={onBodyKeyDown}
    >
      {!childSessionId ? (
        <div className="subagent-empty">{t.subagentNoSession}</div>
      ) : entries.length === 0 ? (
        <div className="subagent-empty">{t.subagentLoading}</div>
      ) : (
        entries.map((entry) =>
          entry.kind === "notice" ? (
            <NoticeRow key={chatEntryKey(entry)} notice={entry.data} />
          ) : (
            <MessageBlock key={chatEntryKey(entry)} entry={entry} />
          ),
        )
      )}
    </div>
  )
}

/**
 * subagent 工作状态面板（design-subagent-status）：
 * task 工具的专用渲染——替代 ToolChip，在主消息流中内嵌子会话消息流。
 * 收起态 = agent 名 + 状态图标 + 描述摘要；展开态 = 独立滚动（滚动条隐藏）的
 * 子会话消息列表，宽度与消息区一致。子会话内回滚已屏蔽（MessageBlock isChildSession）。
 */
export function SubagentPanel({ part, parentSessionID }: { part: ToolPart; parentSessionID: string }) {
  const { t } = useI18n()
  const store = useStore()
  const [open, setOpen] = useState(false)
  const state = part.state
  const status = state.status

  // 子会话 ID 来源（design-subagent-status §D3）：
  // 1. tool.state.metadata.sessionId / sessionID（双键；v2 `subagent` 实测大写）
  //    或续跑 input.sessionID（progress metadata 不持久化时的权威认据）
  // 2. 降级：工具 input 已解析（called 之后）才按 parentID + description 匹配
  //    title 前缀；不命中返回 null——宁可显示未就绪，不展示别的子会话。
  //    流式输入窗口（input 仍是字符串）不做启发式，避免贴错同回合另一条子会话
  const authoritativeSessionId = toolChildSessionId(part)
  const rawInput = (state as { input?: unknown }).input
  const input =
    rawInput != null && typeof rawInput === "object"
      ? (rawInput as { description?: string; agent?: string; subagent_type?: string })
      : undefined
  const description = typeof input?.description === "string" ? input.description : ""
  // 标题键：v2 `subagent` 用 agent，旧 `task` 用 subagent_type（双键兼容）
  const subagentType =
    typeof input?.agent === "string"
      ? input.agent
      : typeof input?.subagent_type === "string"
        ? input.subagent_type
        : ""

  const childSession = authoritativeSessionId
    ? store.findSession(authoritativeSessionId)
    : input
      ? store.findChildSession(parentSessionID, description || undefined)
      : null
  const childSessionId = authoritativeSessionId ?? childSession?.id

  // 子会话消息列表（SSE 惰性累积；展开/停止补拉后含 REST 快照）
  const childEntries = childSessionId ? store.chatEntries(childSessionId) : []

  // 子会话报错上浮（§D6）：subagent 的实际报错只落在子会话末条 assistant 的
  // error 上（task part 可能同停止投影一样永卡 running 不回写）。报错优先于
  // running/stopped 展示（子会话报错即终局）；中止（isAbortError——v2 wire
  // `type:"aborted"`）是用户主动停止，不算报错——保持已停止样式
  // （inferFailedFromMessages 同口径）。
  // 子会话活跃（busy/retry）期间挂起提取——retry 退避窗口里失败尝试的末条
  // assistant 恒带 error，不门控会在 ✗/转圈间按重试轮次闪动（dotStateFor
  // 的「busy/retry 期间跳过终局派生」同口径）；活跃期结束后终局自现
  const childActive = childSessionId != null && store.isSessionActive(childSessionId)
  const childErrorText = childActive ? null : childSessionError(childEntries)

  // 状态图标 + 摘要。停止投影（D4 修订）：server 对中断的 task part 可能永远
  // 不写终态（实测卡 status:"running"、父消息 completed 恒 null——同
  // message-merge.ts 半截消息注释的 server 行为），part 的 pending/running
  // 只有在父会话或子会话仍活跃（busy/retry）时才可信；两侧均 idle = 中断/僵死
  // 残留 → 按「已停止」渲染（✗ 图标），不再转圈。冷启动/重连对账的瞬时无状态
  // 窗口里活跃会话可能暂缺条目（statusOf 缺省 idle），快照合并后即恢复转圈
  const partRunning = status === "pending" || status === "running"
  // 中止的 error part（aborted 标记，design-error-message §3.1 修订 2026-10-09）
  // 按停止投影：打断未结算的 subagent 工具失败非出错，与消息级中止同口径。
  // partAborted 是 server 已结算的终态，不受 !sessionActive 停止证据门控
  // （该门控是给 partRunning 卡死残留设计的）——否则同会话后续新回合（父
  // busy）会把中止面板翻成绿✓「已完成」（review 2026-10-09 阻塞项修复）
  const partAborted = status === "error" && state.aborted === true
  const sessionActive =
    store.isSessionActive(parentSessionID) ||
    (childSessionId != null && store.isSessionActive(childSessionId))
  const errored = (status === "error" && !partAborted) || childErrorText != null
  const running = partRunning && sessionActive && !errored
  const stopped = (partAborted || (partRunning && !sessionActive)) && !errored
  const agentLabel = subagentType
    ? subagentType.charAt(0).toUpperCase() + subagentType.slice(1)
    : t.assistant
  const summary =
    status === "completed"
      ? (("title" in state ? state.title : "") || description || "")
      : status === "error"
        ? partAborted
          ? description || t.abortedNotice
          : "error" in state
            ? state.error.slice(0, 120)
            : ""
        : childErrorText != null
          ? childErrorText.slice(0, 120)
          : description || ""

  // 首次展开加载子会话消息：SSE 增量已累积时跳过 REST（避免冗余拉取 +
  // loadSessionMessages 的 idle 副作用对运行中子会话的误判，review #1）。
  // 记录已加载 id 而非布尔（review R2-#1）：childSessionId 漂移（启发式命中
  // 在先 → metadata.sessionId 到达切换）时对新 id 重新触发 REST；收起即重置——
  // 面板无错误态渲染，再展开是 REST 失败后的唯一重试入口
  const loadedIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (!open) {
      loadedIdRef.current = null
      return
    }
    if (!childSessionId || loadedIdRef.current === childSessionId) return
    loadedIdRef.current = childSessionId
    if (store.chatEntries(childSessionId).length > 0) return
    const dir = childSession?.directory
      ?? store.findSession(parentSessionID)?.directory
      ?? ""
    if (dir) void store.loadSessionMessages(childSessionId, dir)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, childSessionId])

  // 停止态补拉（§D6）：冷开旧会话时子会话消息未经 SSE 累积，收起态无报错
  // 文本来源——stopped 且无内容时按子会话 id 一次性 REST 拉取（独立 ref，
  // 不与展开路径互斥/互扰；拉取后 childErrorText/摘要自然上浮）
  const idleLoadedIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (!stopped || !childSessionId || idleLoadedIdRef.current === childSessionId) return
    idleLoadedIdRef.current = childSessionId
    if (store.chatEntries(childSessionId).length > 0) return
    const dir = childSession?.directory
      ?? store.findSession(parentSessionID)?.directory
      ?? ""
    if (dir) void store.loadSessionMessages(childSessionId, dir)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopped, childSessionId])

  return (
    <div className={"subagent-panel" + (open ? " open" : "")}>
      <button
        className="subagent-header"
        tabIndex={-1}
        onClick={() => setOpen(!open)}
        title={open ? t.subagentCollapse : t.subagentExpand}
      >
        {open ? (
          <ChevronDown className="chip-chevron" size={12} aria-hidden />
        ) : (
          <ChevronRight className="chip-chevron" size={12} aria-hidden />
        )}
        <span
          className="subagent-status-icon"
          aria-label={
            running
              ? t.subagentRunning
              : errored
                ? t.subagentError
                : stopped
                  ? t.subagentStopped
                  : t.subagentCompleted
          }
        >
          {running ? (
            <LoaderCircle size={14} className="spin" aria-hidden />
          ) : errored || stopped ? (
            <CircleX size={14} aria-hidden />
          ) : (
            <CircleCheck size={14} aria-hidden />
          )}
        </span>
        <span className="subagent-agent-label">{agentLabel}</span>
        {summary && <span className="chip-summary">{summary}</span>}
      </button>
      {open && (
        <SubagentMessageList
          childSessionId={childSessionId ?? null}
          entries={childEntries}
          active={open}
        />
      )}
    </div>
  )
}

/** 毫秒 → 紧凑时长（后台任务行/详情用）：45s / 3m12s / 1h02m */
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total < 60) return `${total}s`
  const m = Math.floor(total / 60)
  const s = total % 60
  if (m < 60) return `${m}m${String(s).padStart(2, "0")}s`
  const h = Math.floor(m / 60)
  return `${h}h${String(m % 60).padStart(2, "0")}m`
}

/**
 * 系统提示行（design-subagent-background D5 + design-shell-background）：低强调
 * 行式 notice，承载后台任务启动/转后台/完成。可选 trailing「查看」（childID/
 * shellID 任一存在时）。shell 文案独立键组 bgCmd*（「后台命令」与「后台任务」
 * 一词一义）；超时细分呈现（缺口 #1）：completed ∧ timedOut → TimedOut 文案 +
 * CircleAlert 第四分支。
 */
export function NoticeRow({ notice }: { notice: SessionNotice }) {
  const store = useStore()
  const { t } = useI18n()
  const isShell = !!notice.shellID
  let icon = <Rocket size={14} aria-hidden />
  let text: string
  if (notice.kind === "background-started") {
    text = format(isShell ? t.bgCmdStarted : t.bgTaskStarted, { label: notice.label })
  } else if (notice.kind === "background-converted") {
    icon = <CornerUpRight size={14} aria-hidden />
    text = format(isShell ? t.bgCmdConverted : t.bgTaskConverted, { label: notice.label })
  } else {
    switch (notice.state) {
      case "error":
        icon = <CircleX size={14} aria-hidden />
        text = format(isShell ? t.bgCmdFailed : t.bgTaskFailed, { label: notice.label })
        break
      case "cancelled":
        icon = <CircleStop size={14} aria-hidden />
        text = format(isShell ? t.bgCmdCancelled : t.bgTaskCancelled, { label: notice.label })
        break
      default:
        if (isShell && notice.timedOut) {
          // 超时终态（缺口 #1）：state 是 completed + metadata.timeout:true——
          // 直接归「完成」会误导
          icon = <CircleAlert size={14} aria-hidden />
          text = format(t.bgCmdTimedOut, { label: notice.label })
        } else {
          icon = <CircleCheck size={14} aria-hidden />
          text = format(isShell ? t.bgCmdCompleted : t.bgTaskCompleted, { label: notice.label })
        }
    }
  }
  const detailID = notice.shellID ?? notice.childID
  return (
    <div className={"system-notice " + notice.kind} role="status">
      <span className="system-notice-icon">{icon}</span>
      <span className="system-notice-text">{text}</span>
      {detailID && (
        <button
          className="system-notice-action"
          onClick={() => store.requestTaskDetail(detailID, notice.label)}
        >
          {t.bgTaskView}
        </button>
      )}
    </div>
  )
}

/**
 * 常驻后台任务卡（design-subagent-background D1/D2 + design-shell-background）：
 * 分隔线上方 `.bg-task-slot` 槽位（2026-10-08 修订，原 composer 顶行）。无运行中
 * 任务返回 null（全部完成后自动消失）。通栏折叠卡（2026-10-07 修订：复用
 * .pending-card 结构，同授权/问题卡；默认收起），展开体在卡内列出任务：整行点击
 * 「查看」（嵌入详情，与任务卡互斥渲染）、行尾「停止」（子会话 interrupt /
 * shell DELETE——后者停止即删档，title 预告），stopPropagation 防误触发行点击。
 * 任务行不带图标（与卡头部 Rocket 重复，2026-10-08 裁定）。
 */
export function BackgroundTaskBar({
  tasks,
  open,
  onOpenChange,
  onOpenDetail,
}: {
  tasks: BackgroundTask[]
  /** 展开态受控（挂 ChatView，2026-10-08 裁定）：详情窗开合会替代/恢复任务卡
      （组件随之卸载/重挂载），展开态活在卡外才能跨详情保留——展开中点行查看、
      关闭详情后列表仍展开 */
  open: boolean
  onOpenChange: (open: boolean) => void
  onOpenDetail: (task: BackgroundTask) => void
}) {
  const store = useStore()
  const { t } = useI18n()
  const [stopping, setStopping] = useState<string | null>(null)
  // 展开期间 1s ticker 刷新已运行时长（关闭即停）。展开态复位归 ChatView
  // （受控态，含详情开着任务清零的窗口——卡内 effect 够不着）
  const [, tick] = useState(0)
  useEffect(() => {
    if (!open) return
    const id = window.setInterval(() => tick((n) => n + 1), 1000)
    return () => window.clearInterval(id)
  }, [open])

  if (tasks.length === 0) return null

  const stop = async (task: BackgroundTask) => {
    const key = task.kind === "shell" ? task.shell.id : task.session.id
    if (stopping) return
    setStopping(key)
    if (task.kind === "shell") await store.stopBackgroundShell(task.parentSessionID, task.shell.id)
    else await store.abortSession(task.session.id)
    setStopping(null)
  }

  const now = Date.now()
  return (
    <div className="pending-card bg-task">
      <button
        className="pending-card-header"
        onClick={() => onOpenChange(!open)}
        aria-expanded={open}
      >
        <Rocket className="pending-card-icon" size={16} aria-hidden />
        <span className="pending-card-title">{t.bgTaskTitle}</span>
        <span className="pending-card-sub">
          {format(t.bgTaskRunning, { count: tasks.length })}
        </span>
        {open ? (
          <ChevronDown className="pending-card-chevron" size={16} aria-hidden />
        ) : (
          <ChevronRight className="pending-card-chevron" size={16} aria-hidden />
        )}
      </button>
      {open && (
        <div className="pending-card-body">
          {tasks.map((task) => {
            const key = task.kind === "shell" ? task.shell.id : task.session.id
            const label =
              task.kind === "shell" ? task.shell.command || task.shell.id : task.session.title || task.session.id
            const started = task.kind === "shell" ? task.shell.time?.started : task.session.time.created
            const sub =
              task.kind === "shell"
                ? ""
                : task.session.agent
                  ? `${task.session.agent} · `
                  : ""
            const stopTitle =
              task.kind === "shell" ? t.bgCmdStopDiscardWarning : t.bgTaskStop
            return (
              <div
                className="bg-task-row"
                key={key}
                role="button"
                tabIndex={0}
                onClick={() => onOpenDetail(task)}
                onKeyDown={(e) => {
                  // 事件来自内层「停止」钮（keydown 冒泡）不劫持——Enter/Space 是
                  // 钮的激活键，行级 preventDefault 会吞掉激活，停止变开详情
                  //（review：键盘路径回归）
                  if (e.target !== e.currentTarget) return
                  // IME 组合中不触发（同 composer Enter 守卫）；Space 兼滚动页惯例
                  if (e.nativeEvent.isComposing) return
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault()
                    onOpenDetail(task)
                  }
                }}
              >
                <div className="bg-task-row-meta">
                  <span className="bg-task-row-label">{label}</span>
                  <span className="bg-task-row-sub">
                    {sub}
                    {formatDuration(now - (started ?? now))}
                  </span>
                </div>
                <button
                  className="icon-btn bg-task-row-action danger"
                  title={stopTitle}
                  aria-label={stopTitle}
                  disabled={stopping === key}
                  onClick={(e) => {
                    e.stopPropagation()
                    void stop(task)
                  }}
                >
                  {stopping === key ? (
                    <LoaderCircle size={14} className="spin" aria-hidden />
                  ) : (
                    <CircleStop size={14} aria-hidden />
                  )}
                </button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/**
 * 后台任务详情窗视图模型（design-shell-background）：子会话消息流 / shell
 * 输出流二选一——id 前缀分流（`sh_` / `ses`）在 ChatView 消费端。
 */
type TaskDetailView =
  | { kind: "session"; childID: string; label: string }
  | { kind: "shell"; shellID: string; label: string }

/** 后台 shell 输出展示上限（字节口径近似——决策 7：首拉与运行期缓冲同一上限） */
const SHELL_OUTPUT_TAIL_LIMIT = 1024 * 1024

/** shell 详情窗终态行文案（exit / killed by 信号 / 无信号 killed / 超时） */
function shellTerminalLine(sh: { status: string; exit?: number; signal?: string }, t: Catalog): string {
  if (sh.status === "timeout") return t.bgCmdTimedOut
  if (sh.signal) return format(t.bgCmdKilledBy, { signal: sh.signal })
  if (sh.status === "killed") return t.bgCmdKilled
  return format(t.bgCmdExitCode, { code: sh.exit ?? 0 })
}

/**
 * 后台 shell 输出详情窗（design-shell-background）：`.bg-task-slot` 槽位内与
 * 任务卡互斥渲染（同 TaskDetailPanel）。等宽纯文本（不引 xterm——决策 4），
 * 两段式取数（首段 64KB 探 size → 补齐全量/转尾部 1MB 重拉，review #1），
 * 运行中 2s 增量（缓冲超限丢头部保尾部，review #2），404 空态按因二分
 * （决策 6：deletedShellIds 判别 Discarded/Gone）。
 */
function ShellOutputPanel({
  shellID,
  directory,
  label,
  onClose,
}: {
  shellID: string
  /** shell 所属目录（location-scoped 端点必传——2026-10-21 活体） */
  directory: string
  label: string
  onClose: () => void
}) {
  const store = useStore()
  const { t } = useI18n()
  const [text, setText] = useState("")
  const [omitted, setOmitted] = useState(0)
  const [phase, setPhase] = useState<"loading" | "running" | "done" | "unavailable">("loading")
  const [terminal, setTerminal] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const pinnedRef = useRef(true)
  const cursorRef = useRef(0)
  // text 的 ref 镜像：增量拍在 updater 外算截断（StrictMode updater 双调用会把
  // omitted 双计——review nit #5），纯函数 setText 消费
  const textRef = useRef("")
  const applyOutput = (chunk: string) => {
    const next = textRef.current + chunk
    if (next.length > SHELL_OUTPUT_TAIL_LIMIT) {
      const dropped = next.length - SHELL_OUTPUT_TAIL_LIMIT
      setOmitted((o) => o + dropped)
      textRef.current = next.slice(dropped)
    } else {
      textRef.current = next
    }
    setText(textRef.current)
  }

  // 打开即拉：两段式首拉（探 size → 补齐/转尾部）
  useEffect(() => {
    let cancelled = false
    setPhase("loading")
    setText("")
    textRef.current = ""
    setOmitted(0)
    setTerminal(null)
    pinnedRef.current = true
    cursorRef.current = 0
    void (async () => {
      let first: Awaited<ReturnType<typeof store.loadShellOutput>> = null
      try {
        // 首段探测（默认 64KB）——响应带回 size（Shell.Info 无此字段，review #1）
        first = await store.loadShellOutput(shellID, directory)
      } catch {
        return // 瞬时错误（非 404）：维持加载态，重开重试（review #3）
      }
      if (cancelled) return
      if (!first) {
        setPhase("unavailable")
        return
      }
      if (first.size > SHELL_OUTPUT_TAIL_LIMIT) {
        // 转尾部重拉（丢头部；omitted 按字节口径——server cursor 权威）
        let tail: Awaited<ReturnType<typeof store.loadShellOutput>> = null
        try {
          tail = await store.loadShellOutput(shellID, directory, first.size - SHELL_OUTPUT_TAIL_LIMIT, SHELL_OUTPUT_TAIL_LIMIT)
        } catch {
          return
        }
        if (cancelled) return
        if (!tail) {
          setPhase("unavailable")
          return
        }
        applyOutput(tail.output)
        setOmitted(first.size - SHELL_OUTPUT_TAIL_LIMIT)
        cursorRef.current = tail.cursor
      } else {
        // 补齐全量（64KB/次翻页至 size）；cursor 无进展即断（server 读流
        // 出错返回 0 字节——防死循环，review nit #4）
        applyOutput(first.output)
        let cursor = first.cursor
        while (cursor < first.size && !cancelled) {
          let page: Awaited<ReturnType<typeof store.loadShellOutput>> = null
          try {
            page = await store.loadShellOutput(shellID, directory, cursor)
          } catch {
            return
          }
          if (!page || page.cursor <= cursor) break
          applyOutput(page.output)
          cursor = page.cursor
        }
        if (cancelled) return
        cursorRef.current = cursor
      }
      // 状态闭包可能已置 running——不覆写（phase 竞态，review blocking #1）
      setPhase((p) => (p === "running" ? "running" : "done"))
    })()
    // 终态行（running 时由增量节拍接管）
    void (async () => {
      let sh: Awaited<ReturnType<typeof store.loadShellInfo>> = null
      try {
        sh = await store.loadShellInfo(shellID, directory)
      } catch {
        return
      }
      if (cancelled || !sh) return
      if (sh.status === "running") {
        setPhase("running")
        setTerminal(null)
      } else {
        setTerminal(shellTerminalLine(sh, t))
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shellID, directory])

  // 运行中增量：2s 拉余量 + 刷状态；终态即停（下一拍自然跳过）
  useEffect(() => {
    if (phase !== "running") return
    const id = window.setInterval(() => {
      void (async () => {
        try {
          const sh = await store.loadShellInfo(shellID, directory)
          const page = await store.loadShellOutput(shellID, directory, cursorRef.current)
          if (!page) return
          if (page.output) applyOutput(page.output)
          cursorRef.current = page.cursor
          if (sh && sh.status !== "running") {
            setPhase("done")
            setTerminal(shellTerminalLine(sh, t))
          }
        } catch {
          // 单次失败静默：下一拍重试（终态由 synthetic/list 兜底）
        }
      })()
    }, 2000)
    return () => window.clearInterval(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, shellID, directory])

  // 自动滚底（用户上滚则停驻）
  useEffect(() => {
    const el = scrollRef.current
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight
  }, [text])

  // Esc 关闭（同 TaskDetailPanel：焦点在 composer，挂 window；overlayCount 让位）
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return
      if (store.overlayCount > 0) return
      onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClose])

  return (
    <div className="task-detail shell-output" role="region" aria-label={label}>
      <div className="task-detail-header">
        <SquareTerminal className="bg-task-icon" size={14} aria-hidden />
        <span className="task-detail-title">{label}</span>
        <button className="icon-btn" title={t.close} aria-label={t.close} onClick={onClose}>
          <X size={14} aria-hidden />
        </button>
      </div>
      {phase === "unavailable" ? (
        <div className="subagent-empty">
          {store.shellDeletedLocally(shellID) ? t.bgCmdOutputDiscarded : t.bgCmdOutputGone}
        </div>
      ) : (
        <>
          {/* 终态行固定区（header 下、滚动体外——长输出不随滚动离开视口）；
              running = spinner 行（设计：详情窗头部状态行） */}
          <div className="shell-output-status">
            {phase === "running" ? (
              <>
                <LoaderCircle size={12} className="spin" aria-hidden />
                <span className="shell-output-status-text">{t.subagentLoading}</span>
              </>
            ) : (
              terminal && <span className="shell-output-status-text">{terminal}</span>
            )}
          </div>
          <div
            className="shell-output-body"
            ref={scrollRef}
            onScroll={(e) => {
              const el = e.currentTarget
              pinnedRef.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 8
            }}
          >
            {omitted > 0 && (
              <div className="shell-output-notice">{format(t.bgCmdOutputTailOnly, { bytes: omitted })}</div>
            )}
            {phase === "loading" ? (
              <div className="shell-output-loading">{t.subagentLoading}</div>
            ) : (
              <pre className="shell-output-text">{text}</pre>
            )}
          </div>
        </>
      )}
    </div>
  )
}

/**
 * 后台任务详情窗（design-subagent-background D2/D4，2026-10-08 修订）：嵌入
 * `.bg-task-slot` 槽位（分隔线上方，与任务卡互斥渲染——查看窗口替代任务列表，
 * 关闭后回到任务卡）。内嵌子会话消息流（SubagentMessageList，独立滚动），
 * 不开独立 Tab/路由。任务结束后仍可用（完成提示「查看结果」按 childID 打开，
 * 此时可无任务卡，详情窗独立呈现）。
 */
function TaskDetailPanel({
  childID,
  label,
  onClose,
}: {
  childID: string
  label: string
  onClose: () => void
}) {
  const store = useStore()
  const { t } = useI18n()
  const childSession = store.findSession(childID)
  const entries = store.chatEntries(childID)
  const loadedRef = useRef<string | null>(null)
  // 加载探测是否已完成（review 四轮 #3）：childID 无法解析出会话且无目录可拉时，
  // 不让详情窗停在永久「加载中」——落一条空态。会话存在而 REST 失败仍走加载态
  //（SubagentPanel 同款：重开是重试入口，不设错误态）
  const [probed, setProbed] = useState(false)
  useEffect(() => {
    setProbed(false)
    if (loadedRef.current === childID) {
      setProbed(true)
      return
    }
    loadedRef.current = childID
    if (entries.length > 0) {
      setProbed(true)
      return
    }
    const dir = childSession?.directory ?? ""
    if (dir) void store.loadSessionMessages(childID, dir)
    setProbed(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [childID])
  // Esc 关闭（review 三轮 #5）：焦点通常在 composer 而非详情窗内，挂 window；
  // overlayCount > 0 = 上层还有确认弹窗等，Esc 让位（scDismiss 语义）
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return
      if (store.overlayCount > 0) return
      onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  })
  return (
    <div className="task-detail" role="region" aria-label={label}>
      <div className="task-detail-header">
        <Rocket className="bg-task-icon" size={14} aria-hidden />
        <span className="task-detail-title">{label}</span>
        <button className="icon-btn" title={t.close} aria-label={t.close} onClick={onClose}>
          <X size={14} aria-hidden />
        </button>
      </div>
      {probed && !childSession && entries.length === 0 ? (
        <div className="subagent-empty">{t.subagentNoSession}</div>
      ) : (
        <SubagentMessageList childSessionId={childID} entries={entries} active />
      )}
    </div>
  )
}

/**
 * markdown 文件判定（design-markdown-preview §2.1）：basename 取最后一个**非前导**
 * 点的后缀，大小写不敏感。`.md`/`.markdown` 命中；`.mdx` 不识别；无扩展名与
 * 点文件（前导点，如名字恰为 `.md` 的文件）不命中。
 */
function isMarkdownPath(path: string): boolean {
  const base = path.split("/").pop() ?? ""
  const dot = base.lastIndexOf(".")
  if (dot <= 0) return false
  const ext = base.slice(dot + 1).toLowerCase()
  return ext === "md" || ext === "markdown"
}

/**
 * 会话记录内文件打开分派（design-html-preview §3.4 打开路由的会话侧延伸，
 * 2026-11-20 增）：html 与文件树点击同默认——本地 server `file://` 可直读同机
 * 路径 → 浏览器 Tab（shim 失败回退文件 Tab）；远程 attach 默认文件 Tab（预览
 * 态——`file://` 指向远端路径，本地导航必败）；非 html 维持文件 Tab。
 * 消息 ob-file 链接（无行号）与 user 气泡引用 chip 共用此路径。
 */
function openSessionFile(store: AppStore, absolutePath: string): void {
  if (isHtmlPath(absolutePath) && store.isLocalServer) {
    void store.openBrowserTab(fileUrlOf(absolutePath)).then((ok) => {
      if (!ok) store.openFileTab(absolutePath)
    })
    return
  }
  store.openFileTab(absolutePath)
}

/**
 * html 文件判定（design-html-preview §3.2 恢复，2026-11-19）：与 isMarkdownPath
 * 同解析规则，`.html`/`.htm` 命中；`.xhtml` 不识别。
 */
function isHtmlPath(path: string): boolean {
  const base = path.split("/").pop() ?? ""
  const dot = base.lastIndexOf(".")
  if (dot <= 0) return false
  const ext = base.slice(dot + 1).toLowerCase()
  return ext === "html" || ext === "htm"
}


/* TOC 悬浮窗布局常量——与 app.css .md-toc 定位公式同源，改 CSS 须同步此处 */
const TOC_W = 240 // --toc-w
const TOC_GAP = 16 // --toc-gap
const TOC_MIN_LEFT = 12 // CSS left: max(12px, …) 左缘兜底
const FILE_MD_MIN = 600 // --file-md-min（内容区下限为硬约束）
const FILE_MD_MAX = 800 // --file-md-max

/** 按 CSS 定位公式推演悬浮窗是否遮挡内容区（右缘越过内容区左缘）。
 * 内容区居中，宽 = clamp(600, 可见宽, 800)，左缘 = (可见宽 − 内容宽)/2
 * （内容宽超可见宽时左缘为负，内容横向溢出，判定仍成立）；
 * 窗左缘 = max(12, 内容左缘 − 窗宽 − 间距)。
 * 遮挡时 TOC 默认收起（工具条按钮可显式展开）（design-markdown-preview §2.4）。 */
function tocOccludesContent(paneW: number): boolean {
  if (paneW <= 0) return false // 未测得宽度：默认显示（测量落地后按实际判定）
  const contentW = Math.max(FILE_MD_MIN, Math.min(paneW, FILE_MD_MAX))
  const contentLeft = (paneW - contentW) / 2
  const tocLeft = Math.max(TOC_MIN_LEFT, contentLeft - TOC_W - TOC_GAP)
  return tocLeft + TOC_W > contentLeft
}

/**
 * ~~图片文件判定与 mime 映射~~ 已迁 `markdown-image.ts`（design-markdown-preview
 * §2.8：文件 Tab 图片分发与 md 相对图片扩展名闸门共用同一集合，单一来源）。
 */

/* ---------- markdown 预览态页面内搜索（design-find-in-page §2.3） ----------
 * TreeWalker 扫描 .file-md 文本节点收集命中区间（大小写不敏感 indexOf），
 * CSS Custom Highlighting 渲染高亮（零 DOM 变更，不侵入 streamdown 块级
 * memo 托管树）；当前匹配单独 registry 深色。jsdom/旧环境无 CSS.highlights
 * 时降级为无高亮（扫描仍驱动计数与滚动定位）。 */
export interface MdFindRange {
  range: Range
  text: string
  node: Text
  start: number
}

/** 扫描 root 内全部命中（导出供测试）。跳过 script/style（防御性）与复制按钮文案（UI 控件不参与内容查找）。 */
export function scanFindMatches(root: ParentNode, query: string): MdFindRange[] {
  if (!query) return []
  const needle = query.toLowerCase()
  const out: MdFindRange[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement
      if (!parent) return NodeFilter.FILTER_ACCEPT
      if (parent.tagName === "SCRIPT" || parent.tagName === "STYLE") return NodeFilter.FILTER_REJECT
      if (parent.closest(".md-copy")) return NodeFilter.FILTER_REJECT
      return NodeFilter.FILTER_ACCEPT
    },
  })
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const text = node.data.toLowerCase()
    let idx = text.indexOf(needle)
    while (idx !== -1) {
      const range = document.createRange()
      range.setStart(node, idx)
      range.setEnd(node, idx + needle.length)
      out.push({ range, text: node.data.slice(idx, idx + needle.length), node, start: idx })
      idx = text.indexOf(needle, idx + needle.length)
    }
  }
  return out
}

/** CSS Custom Highlighting 登记（无 API 降级 no-op）。返回清理函数。 */
const MD_FIND_HIGHLIGHT = "md-find"
const MD_FIND_ACTIVE_HIGHLIGHT = "md-find-active"

function applyFindHighlights(matches: MdFindRange[], activeIdx: number): () => void {
  const registry = (window as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS
  const highlights = registry?.highlights
  if (!highlights) return () => {}
  type HighlightLike = { add(range: Range): void }
  const HighlightClass = (window as unknown as { Highlight?: new () => HighlightLike }).Highlight
  if (typeof HighlightClass !== "function") return () => {}
  // 逐个 add 而非展开传参构造：spread 实参受 V8 上限（~65k）约束，大文件
  // 高频词命中数可越界抛 RangeError（2026-09-09 二轮复审 #3）
  const make = (ranges: Range[]) => {
    const h = new HighlightClass()
    for (const r of ranges) h.add(r)
    return h
  }
  highlights.set(MD_FIND_HIGHLIGHT, make(matches.map((m) => m.range)))
  highlights.set(
    MD_FIND_ACTIVE_HIGHLIGHT,
    activeIdx >= 0 && activeIdx < matches.length ? make([matches[activeIdx].range]) : make([]),
  )
  return () => {
    highlights.delete(MD_FIND_HIGHLIGHT)
    highlights.delete(MD_FIND_ACTIVE_HIGHLIGHT)
  }
}

/** 滚动定位当前匹配：Range rect 相对滚动层手动对齐（block:center）。
 *  相对布局未建立（jsdom rect 全 0）或 Range 无 rect API 时 no-op。 */
function scrollMatchIntoView(range: Range, scroller: HTMLElement | null) {
  if (!scroller || typeof range.getBoundingClientRect !== "function") return
  const rect = range.getBoundingClientRect()
  if (rect.top === 0 && rect.height === 0) return
  const scrollerRect = scroller.getBoundingClientRect()
  const target = scroller.scrollTop + (rect.top - scrollerRect.top) - (scroller.clientHeight - rect.height) / 2
  scroller.scrollTop = Math.max(0, target)
}

/**
 * markdown 预览态查找状态机（design-find-in-page §2.3/§2.4）：状态全部局部
 * （瞬时任务态——关闭即清，切走重挂载重搜）；Ctrl+F 经 useFindRequester
 * 注册唤起（仅预览态且内容落地时可搜，其余态放行给 CM/全局）。
 *
 * scanKey（mode + content 引用派生）变化 = 预览 DOM 被替换（模式切换 /
 * file watch 重拉）——Range 全部失联，立即清态并（仍开着时）对新 DOM 重扫
 * （防僵尸：切回预览自动恢复搜索，见 review 2026-09-09）。首扫完成前
 * matches 为 null（pending——不闪 0/0 描红，同浏览器侧 in-flight 语义）。
 */
function useMdFind(
  rootRef: RefObject<HTMLDivElement | null>,
  scrollerRef: RefObject<HTMLDivElement | null>,
  /** 变化即代表预览 DOM 重建（「预览态 + 内容」联合键）；null = 无预览体 */
  scanKey: string | null,
) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [active, setActive] = useState(0)
  // null = 未扫描（pending）；数值 = 匹配数
  const [matchCount, setMatchCount] = useState<number | null>(null)
  // 重聚焦请求计数（FindBar focusRequest prop）
  const [focusRequest, setFocusRequest] = useState(0)
  const matchesRef = useRef<MdFindRange[]>([])
  // active 镜像（review 三轮 #4）：clamp/跳转在事件与 effect 体内计算需要
  // 「当前值」——setState updater 必须纯（不得在里面 mutate refs/调
  // CSS.highlights），镜像 ref 承担读取侧
  const activeRef = useRef(0)
  const prevCleanupRef = useRef<(() => void) | null>(null)

  const clearMatches = useCallback(() => {
    prevCleanupRef.current?.()
    prevCleanupRef.current = null
    matchesRef.current = []
    activeRef.current = 0
    setMatchCount(null)
    setActive(0)
  }, [])

  // 预览 DOM 重建（scanKey 变化，模式切换/内容重拉）：立即清失联 Range/
  // 高亮/计数（重扫由主 effect 的 scanKey 依赖承担）。原为渲染期比对
  // （mutate refs 不纯，review 三轮 #4），移入 effect——先于主 effect 声明
  // 保证同次 commit 内清态先于重扫排程
  useEffect(() => {
    clearMatches()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanKey])

  // 主动跳转和正文重扫都要定位，即使序号没变。仅切换复制控件时只更新高亮。
  const selectMatch = useCallback((next: number, locate: boolean) => {
    activeRef.current = next
    prevCleanupRef.current?.()
    prevCleanupRef.current = applyFindHighlights(matchesRef.current, next)
    setActive(next)
    const match = matchesRef.current[next]
    if (locate && match) scrollMatchIntoView(match.range, scrollerRef.current)
  }, [scrollerRef])

  // 扫描 + 高亮：query / scanKey 变化即重扫（防抖 150ms）；关闭/清空即清。
  // streamdown 首帧可能未完成（内部延迟渲染，
  // 同 TOC 扫描的 MutationObserver 先例）：+150ms 扫描后观察 DOM 变更补扫
  // ——不因「已有命中」跳过/断开（部分命中同样可能少计：迟渲染块内还有
  // 命中，review 二轮 #4 原稿只覆盖零命中，2026-09-09 二轮复审 #1 修订）。
  // 观察器随 effect 清理（词变/scanKey 变/关闭）断开，DOM 静止时零成本；
  // 微任务合帧：同帧多次变更只扫一次
  useEffect(() => {
    const root = rootRef.current
    if (!open || !root || !scanKey || query.length === 0) {
      clearMatches()
      return
    }
    let mo: MutationObserver | null = null
    let scheduled = false
    let contentChanged = false
    const scan = (locate = true): void => {
      matchesRef.current = scanFindMatches(root, query)
      setMatchCount(matchesRef.current.length)
      // clamp + 高亮重设在 effect 体内完成（updater 保持纯；review 三轮 #4）
      const next = Math.min(activeRef.current, Math.max(0, matchesRef.current.length - 1))
      selectMatch(next, locate)
    }
    const handle = setTimeout(() => {
      scan()
      mo = new MutationObserver((changes) => {
        // 复制按钮文案不参与内容查找（scanFindMatches 已排除 .md-copy），其变更直接忽略。
        const copyOnly = changes.every(({ target }) =>
          target instanceof Element && target.closest(".md-copy"),
        )
        if (copyOnly) return
        contentChanged = true
        if (scheduled) return
        scheduled = true
        queueMicrotask(() => {
          scheduled = false
          scan(contentChanged)
          contentChanged = false
        })
      })
      mo.observe(root, { childList: true, subtree: true })
    }, 150)
    return () => {
      clearTimeout(handle)
      mo?.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query, scanKey, selectMatch])

  // 卸载清理高亮（React 不托管 CSS.highlights）
  useEffect(() => {
    return () => {
      prevCleanupRef.current?.()
      prevCleanupRef.current = null
    }
  }, [])

  const jump = useCallback((dir: 1 | -1) => {
    const total = matchesRef.current.length
    if (total === 0) return
    // 事件体内经镜像计算（updater 保持纯；review 三轮 #4）
    const next = (activeRef.current + dir + total) % total
    selectMatch(next, true)
  }, [selectMatch])

  const openFind = useCallback(() => {
    setOpen(true)
    // 已开时重按 Ctrl+F → 重聚焦重选（FindBar focusRequest prop）
    setFocusRequest((n) => n + 1)
  }, [])

  const close = useCallback(() => {
    clearMatches()
    setOpen(false)
    setQuery("")
  }, [clearMatches])

  // 查找条开着但预览体消失（切源码/loading/error）：直接关闭——
  // 源码态 CM 自持搜索，开着无内容可搜
  useEffect(() => {
    if (open && scanKey == null) close()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, scanKey])

  return {
    open,
    openFind,
    query,
    onValueChange: setQuery,
    active,
    focusRequest,
    // null = pending/空闲（FindBar 显示 idle 占位不描红）；0 = 确认无匹配
    matches: open && query.length > 0 ? matchCount : null,
    next: () => jump(1),
    prev: () => jump(-1),
    close,
  }
}

/**
 * 字节数人类可读格式（design-file-load-streaming 进度文案）：二进制单位
 * （KiB/MiB/GiB/TiB），一位小数；< 1024 直出 B。
 */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ["KiB", "MiB", "GiB", "TiB"]
  let v = n
  let u = -1
  do {
    v /= 1024
    u++
  } while (v >= 1024 && u < units.length - 1)
  return `${v.toFixed(1)} ${units[u]}`
}

/**
 * 图片 data URL 构建（design-image-preview §2.3）：渲染依据是服务端返回的
 * type/mimeType（扩展名只决定分支入口）——位图须 binary + image/*（mimeType
 * 缺省按扩展名兜底）；svg 为 text 源码（服务端对 svg 不返 mimeType）。
 * 不满足返回 null → 回落文本/二进制占位分支。
 */
function imageSrcFor(
  path: string,
  cached: { content: string; binary?: boolean; mimeType?: string },
): string | null {
  const base = path.split("/").pop() ?? ""
  const ext = base.slice(base.lastIndexOf(".") + 1).toLowerCase()
  if (ext === "svg") {
    // <img> 中的 SVG 不执行脚本（规范行为），无需 html 预览那套沙箱
    if (cached.binary) return null
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(cached.content)}`
  }
  if (!cached.binary) return null
  const mime =
    cached.mimeType && cached.mimeType.startsWith("image/")
      ? cached.mimeType
      : IMAGE_MIME_BY_EXT[ext]
  if (!mime) return null
  return `data:${mime};base64,${cached.content}`
}

/**
 * md 相对路径图片（design-markdown-preview §2.8）：FileView 预览态经 Markdown
 * 的 img 覆写 prop 注入（模块级常量——components 引用恒稳，streamdown 块级
 * memo 不失效）。相对 src 已由 remark 阶段 relativeImageRewrite 预重写为 `/`
 * 绝对路径（经 rehype-harden 透传，可能百分号编码），此处 markdownRewrittenImagePath
 * 识别并解码；**更新环必须自持**——块级 memo 下 store emit 引发的父层重渲染
 * 到不了块内组件实例，useSyncExternalStore 直订 fileContents 条目（快照 = 缓存
 * 对象引用，set 换引用即重渲染）；挂载 effect 触发 store.ensureFileImage
 * （singleflight）。非重写形态（外链/data/相对字面残留）字面透传 `<img>`。
 */
type MdImageProps = ImgHTMLAttributes<HTMLImageElement> & { node?: unknown }

function MarkdownImage({ node: _node, src, alt, ...rest }: MdImageProps) {
  const store = useStore()
  const { t } = useI18n()
  const target = useMemo(
    () => (typeof src === "string" ? markdownRewrittenImagePath(src) : null),
    [src],
  )
  // 直订缓存条目（App 层 rAF emit 合帧不影响此通路——监听器被同步调用）
  const entry = useSyncExternalStore(
    store.subscribe,
    () => (target == null ? null : store.fileContents.get(target) ?? null),
  )
  useEffect(() => {
    if (target != null) store.ensureFileImage(target)
  }, [target, store])
  if (target == null) return <img src={src} alt={alt} {...rest} />
  const label = (typeof alt === "string" ? alt : "").trim() || target.split("/").pop() || ""
  // 在途且无内容（首开，design-file-load-streaming）：维持 pending 占位，不得用
  // 空 content 产 data URL（破图闪现）；重拉在途有旧内容则照常渲染
  if (!entry || (entry.loading && !entry.content)) {
    return <span className="md-img-pending">{label}</span>
  }
  const url = imageSrcFor(target, entry)
  if (entry.error || !url) {
    return (
      <span className="md-img-failed" title={entry.error ?? undefined}>
        {label ? `${label} · ` : ""}
        {t.mdImageFailed}
      </span>
    )
  }
  return <img src={url} alt={alt} {...rest} />
}

/**
 * 滚轮缩放步进与边界（design-image-preview §2.4）。scale 相对原始尺寸（1 = 1:1），
 * 指数步进使滚轮手感对称（放大 1.22× 后再缩小 1/1.22× 回到原位）。
 */
export const IMAGE_MIN_SCALE = 0.05
export const IMAGE_MAX_SCALE = 16

/** deltaMode===1（Firefox 行模式）折算为像素量级 */
export function normalizeWheelDeltaY(deltaY: number, deltaMode: number): number {
  return deltaMode === 1 ? deltaY * 16 : deltaY
}

export function wheelScaleFactor(deltaY: number): number {
  return Math.exp(-deltaY * 0.002)
}

export function clampImageScale(scale: number): number {
  return Math.min(IMAGE_MAX_SCALE, Math.max(IMAGE_MIN_SCALE, scale))
}

/**
 * 图片预览体（design-image-preview §2.3/§2.4）：适应窗口（默认）↔ 滚轮连续缩放
 *（光标锚定）↔ 按住拖动平移 ↔ 点击快捷切换 适应/1:1。解码失败（img error 事件）
 * 落错误文案，内容重拉（src 变化）重置全部状态。不用 key 重置：src 是兆字节级
 * data URL，不宜作 React key。
 * 缩放与平移按路径记忆（design-image-preview §2.6）：切 Tab 重挂载恢复
 *（挂载初始化 scale + nat 落地后一次性应用偏移）；内容更换（src 变化）重置并
 * 清记忆——陈旧缩放不得跨内容复活。
 */
function ImagePreview({ path, src, title, zoomLabel, failedText }: {
  path: string
  src: string
  title: string
  zoomLabel: string
  failedText: string
}) {
  const store = useStore()
  // scale: null = 适应窗口（CSS max 约束）；数值 = 相对原始尺寸的缩放系数。
  // 切 Tab 重挂载从 store 恢复（design-image-preview §2.6）
  const savedView = store.imageViewStateFor(path)
  const [scale, setScale] = useState<number | null>(savedView?.scale ?? null)
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null)
  const [failed, setFailed] = useState(false)
  const [dragging, setDragging] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const scaleRef = useRef<number | null>(null)
  scaleRef.current = scale
  // 切 Tab 重挂载的平移恢复：nat 落地（显式尺寸已布局）后一次性应用；适应窗口
  //（scale=null）无溢出，偏移恒 0 不恢复。消费后置 null（StrictMode 双跑/重复
  // 触发不再重灌）
  const pendingRestore = useRef<{ left: number; top: number } | null>(
    savedView && savedView.scale != null ? { left: savedView.left, top: savedView.top } : null,
  )
  // 光标锚点：新尺寸落地后（[scale] layout effect）按实测位置换算滚动；
  // 点击切换则落地后滚动居中（新内容尺寸布局后才可算）
  const pendingAnchor = useRef<{
    fx: number
    fy: number
    clientX: number
    clientY: number
  } | null>(null)
  const pendingCenter = useRef(false)
  // 拖动判定：位移超阈值才算拖动，其后的 click 抑制（不误触缩放切换）
  const didDrag = useRef(false)
  const dragStart = useRef<{ x: number; y: number; left: number; top: number } | null>(null)

  // 视图状态捕获（design-image-preview §2.6）：缩放 + 偏移成对写 store（不 emit）。
  // onScroll 覆盖拖动平移；layout effect 覆盖滚轮锚定/点击居中/挂载恢复
  //（无溢出时不产生 scroll 事件，须显式记）
  const captureViewState = useCallback(() => {
    const c = containerRef.current
    if (!c) return
    store.setImageViewState(path, {
      scale: scaleRef.current,
      left: c.scrollLeft,
      top: c.scrollTop,
    })
  }, [store, path])

  const prevSrc = useRef(src)
  useEffect(() => {
    // 仅 src 真变化时重置（挂载首跑不得清掉恢复的缩放态）
    if (prevSrc.current === src) return
    prevSrc.current = src
    setFailed(false)
    setScale(null)
    setNat(null)
    setDragging(false)
    didDrag.current = false
    dragStart.current = null
    pendingAnchor.current = null
    pendingCenter.current = false
    // 内容更换 = 新图：记忆条目一并回默认（陈旧缩放不得跨内容复活）
    pendingRestore.current = null
    store.setImageViewState(path, { scale: null, left: 0, top: 0 })
  }, [src, path, store])

  // 滚轮监听须原生注册且 passive: false——React 根监听器对 wheel 是 passive，
  // preventDefault 无效，容器会跟着滚。
  // 挂在回调 ref 而非 useEffect：注册/清理与节点生命周期绑定（节点挂载即注册、
  // 卸载即清理），不依赖 effect 的调度时序与依赖数组。初次打开要经过
  // 加载态→预览体 的分支切换（容器节点由不同渲染路径先后产出），此前
  // useEffect([failed]) 一次性读取 ref 挂载，与节点实际生命周期脱钩——
  // 一旦监听不在当前可见节点上，滚轮就落回默认滚动而非缩放。
  const handleWheel = useCallback((ev: Event) => {
    // 本文件从 react 导入了 WheelEvent 类型（合成事件），原生类型须走 globalThis
    const e = ev as globalThis.WheelEvent
    const c = containerRef.current
    const img = imgRef.current
    if (!c || !img) return
    e.preventDefault()
    const natW = img.naturalWidth
    if (!natW) return
    const dy = normalizeWheelDeltaY(e.deltaY, e.deltaMode)
    const imgRect = img.getBoundingClientRect()
    // 适应窗口态起点 = 当前渲染宽 / 原始宽（直接量渲染结果，不重算容器几何）
    const cur = scaleRef.current ?? (imgRect.width / natW || 1)
    const next = clampImageScale(cur * wheelScaleFactor(dy))
    if (next === cur) return
    // 写穿 ref：wheel 是连续事件（React 19 非离散事件不逐事件刷新渲染），
    // 同一批渲染内到达的多个事件都从 scaleRef 取当前值，不回写则 N 刻塌缩为 1 步
    scaleRef.current = next
    // 锚点 = 光标在图内的分数位置 + 光标视口坐标，新布局落地后按实测换算
    // （不能按 ratio 匀缩内容坐标：按钮 16px 恒定 padding 不参与缩放，
    // 匀缩假设每刻漂移 16(ratio-1) 且复利累积；居中偏移同样被测量吸收）
    pendingAnchor.current = {
      fx: imgRect.width ? (e.clientX - imgRect.left) / imgRect.width : 0,
      fy: imgRect.height ? (e.clientY - imgRect.top) / imgRect.height : 0,
      clientX: e.clientX,
      clientY: e.clientY,
    }
    // 滚轮意图覆盖残留的点击居中意图（竞态下后者可能未被消费而滞留）
    pendingCenter.current = false
    setScale(next)
  }, [])
  const attachContainer = useCallback(
    (node: HTMLDivElement | null) => {
      containerRef.current = node
      if (!node) return
      node.addEventListener("wheel", handleWheel, { passive: false })
      return () => node.removeEventListener("wheel", handleWheel)
    },
    [handleWheel],
  )

  // nat 竞态兜底：img 的 load 事件可能绕过 React onLoad（启动后首个图片 Tab
  // 实测复现：complete=true、naturalWidth 已就位而 nat 永远不落 → 缩放渲染门槛
  // 永不满足，滚轮 preventDefault 生效却无视觉变化；重开 Tab 时序变化才自愈）。
  // 不依赖 onLoad：任何一次渲染发现 img 已 complete 即补登记
  useLayoutEffect(() => {
    if (nat) return
    const img = imgRef.current
    // 与 onLoad 路径同口径：宽高都须就位（防退化 0 尺寸落地）
    if (img && img.complete && img.naturalWidth && img.naturalHeight) {
      setNat({ w: img.naturalWidth, h: img.naturalHeight })
    }
  })

  // 新尺寸落地后应用滚动：滚轮锚定优先，其次点击切换居中，再次切 Tab 挂载的
  // 平移恢复（design-image-preview §2.6）。
  // useLayoutEffect（绘制前）：避免每个滚轮刻先以旧滚动位置绘制一帧再跳变。
  // deps 带 nat 且以 nat 为消费门槛：竞态下首个滚轮刻 scale 先落、nat 未落，
  // 该帧还是适应窗口布局（无滚动余地）——此时不消费锚点，等 nat 落地重跑再对
  // 真实放大布局换算，否则首刻锚定失效（光标下的点跑到左上角）。
  // 末尾统一捕获视图状态：滚轮/点击缩放在无溢出时不产生 scroll 事件，
  // 依赖 onScroll 会漏记缩放态
  useLayoutEffect(() => {
    const c = containerRef.current
    const img = imgRef.current
    if (!c) return
    const p = pendingAnchor.current
    if (p && img) {
      if (!nat) return
      pendingAnchor.current = null
      // 新布局实测：光标下的图像点保持不动（padding/居中偏移被测量吸收）
      const imgRect = img.getBoundingClientRect()
      const cRect = c.getBoundingClientRect()
      c.scrollLeft =
        imgRect.left - cRect.left + c.scrollLeft + p.fx * imgRect.width - (p.clientX - cRect.left)
      c.scrollTop =
        imgRect.top - cRect.top + c.scrollTop + p.fy * imgRect.height - (p.clientY - cRect.top)
    } else if (pendingCenter.current) {
      if (!nat) return
      pendingCenter.current = false
      c.scrollLeft = Math.max(0, (c.scrollWidth - c.clientWidth) / 2)
      c.scrollTop = Math.max(0, (c.scrollHeight - c.clientHeight) / 2)
    } else {
      const pr = pendingRestore.current
      if (pr) {
        // 恢复同以 nat 为门槛：nat 未落时还是适应窗口布局，设值会被 clamp 为 0
        if (!nat) return
        pendingRestore.current = null
        c.scrollLeft = pr.left
        c.scrollTop = pr.top
      }
    }
    captureViewState()
  }, [scale, nat, captureViewState])

  if (failed)
    return (
      <div className="file-view image-view">
        <div className="file-state file-error">{failedText}</div>
      </div>
    )

  const zoomed = scale !== null
  // 显式尺寸（及解除 fit max 约束的 zoomed class）以 nat 落地为前提：Chromium
  // 头部嗅探使 naturalWidth 先于 load 事件可用，滚轮可能先设 scale——此时若已挂
  // zoomed class（max:none）而无显式尺寸，会以 1:1 原始尺寸闪一窗口期
  const sized = zoomed && nat !== null
  // 显式 width/height（不用 transform——其不参与布局，滚动容器拿不到放大后的
  // 滚动范围）；覆写 max 约束，否则适应窗口态的 100% 上限会压住放大尺寸
  const imgStyle = sized
    ? {
        width: `${nat!.w * scale}px`,
        height: `${nat!.h * scale}px`,
        maxWidth: "none",
        maxHeight: "none",
      }
    : undefined

  return (
    <div
      className="file-view image-view"
      ref={attachContainer}
      onScroll={captureViewState}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        const c = containerRef.current
        if (!c) return
        didDrag.current = false
        dragStart.current = { x: e.clientX, y: e.clientY, left: c.scrollLeft, top: c.scrollTop }
        try {
          c.setPointerCapture(e.pointerId)
        } catch {
          /* jsdom 等环境未实现指针捕获：move 仍走容器监听，功能不退化 */
        }
      }}
      onPointerMove={(e) => {
        const s = dragStart.current
        const c = containerRef.current
        if (!s || !c) return
        const dx = e.clientX - s.x
        const dy = e.clientY - s.y
        if (!didDrag.current && Math.hypot(dx, dy) > 3) {
          didDrag.current = true
          setDragging(true)
        }
        if (didDrag.current) {
          c.scrollLeft = s.left - dx
          c.scrollTop = s.top - dy
        }
      }}
      onPointerUp={(e) => {
        dragStart.current = null
        setDragging(false)
        const c = containerRef.current
        if (c?.hasPointerCapture?.(e.pointerId)) c.releasePointerCapture(e.pointerId)
      }}
      onPointerCancel={() => {
        dragStart.current = null
        setDragging(false)
      }}
      // 切换监听必须在容器上：setPointerCapture 把 pointerup 派生的 click 重定向
      // 到捕获元素（容器），button 自身的 onClick 在真实 Chromium 永不触发
      // （jsdom 不实现指针捕获、合成 click 直达目标，测试绕过了该行为）。
      // button 的键盘 click 冒泡到容器，两条路径在此统一
      onClick={() => {
        if (didDrag.current) {
          didDrag.current = false
          return
        }
        // 点击意图覆盖残留的滚轮锚点（竞态下后者可能未被消费而滞留）
        pendingAnchor.current = null
        pendingCenter.current = true
        setScale(zoomed ? null : 1)
      }}
    >
      <button
        type="button"
        className={"image-zoom" + (sized ? " zoomed" : "") + (dragging ? " dragging" : "")}
        aria-pressed={zoomed}
        aria-label={zoomLabel}
      >
        <img
          ref={imgRef}
          src={src}
          alt={title}
          draggable={false}
          style={imgStyle}
          onLoad={(e) => {
            const el = e.currentTarget
            if (el.naturalWidth && el.naturalHeight) {
              setNat({ w: el.naturalWidth, h: el.naturalHeight })
            }
          }}
          onError={() => setFailed(true)}
        />
      </button>
    </div>
  )
}

/**
 * 文件 Tab 视图。所有分支统一骨架（design-file-view-actions §2.1）：常驻操作条
 * （open / open with 入口，与文件树右键菜单动作同源）+ 内容层；markdown 另有
 * TOC 钮（左）与预览/源码分段（右）。图片（design-image-preview）：img data URL
 * 渲染 + 点击缩放，缩放与平移按路径跨切换记忆（§2.6）。预览文件（design-markdown-preview）：
 * `.md`/`.markdown` 渲染
 * markdown（内容区动态宽度 [600, 800] 居中，TOC 悬浮窗挂内容区左侧）；
 * 模式/滚动/TOC 状态挂载时从 store 按路径恢复（切走保存、切回恢复，
 * design-tab-state-memory §2.2/§2.4），仅换文件（key 隔离重挂载无条目）回默认。
 * `.html`/`.htm` 预览恢复（design-html-preview §3.2，2026-11-19）：sandboxed iframe
 * （全沙箱 + CSP 注入），预览/源码二态与 markdown 共用工具条；
 * 其余文件走代码视图（行号+语法高亮，design-code-view）；
 * 非图二进制占位提示（不把 base64 当文本）。
 */
export function FileView({ absolutePath, revealLine }: { absolutePath: string; revealLine?: number }) {
  const store = useStore()
  const { t, locale } = useI18n()
  const cached = store.fileContents.get(absolutePath)
  const isMarkdown = isMarkdownPath(absolutePath)
  const isHtml = isHtmlPath(absolutePath)
  const isCsv = isCsvPath(absolutePath)
  const isImage = isImagePath(absolutePath)
  const isPdf = isPdfPath(absolutePath)
  // CSV 表格预览（design-csv-preview §2.4）：纳入 previewable 复用二态骨架
  // （默认预览态 + 工具条分段 + 模式按路径记忆）
  const previewable = isMarkdown || isHtml || isCsv
  // CSP 注入是 O(n) 扫描 + 拼接，只在内容变化时重算（SSE emit 重渲染不重复付出，
  // 同 imageSrc/mdFrontMatter 决策）
  const htmlDoc = useMemo(
    () => (isHtml && cached ? buildHtmlPreviewDocument(cached.content) : ""),
    [isHtml, cached?.content],
    // eslint-disable-next-line react-hooks/exhaustive-deps
  )
  // 在途占位判定（design-file-load-streaming §2.3，review 2026-10-12 #1 修订）：
  // 仅「无可用渲染态」的加载条目（首开——无 content 且非 binary）走加载分支；
  // 重拉在途保留旧 content / binary（PDF 闸门/占位）静默呈现——内容容器不
  // 卸载，滚动恢复与锚定不闪断（design-tab-state-memory §2.2）
  const showLoading = !!cached?.loading && !cached.content && !cached.binary
  // 文件视图状态记忆（design-tab-state-memory §2.2）：挂载从 store 恢复模式 +
  // 滚动偏移（一次性待恢复）；捕获 = 容器/CM 滚动上报 + 模式切换归零
  const savedView = store.fileViewStateFor(absolutePath)
  // 从 diff 跳转携带 revealLine 时强制源码模式（行锚定仅对 CodeView 有意义）
  const [mode, setMode] = useState<"preview" | "source">(
    revealLine != null ? "source" : savedView?.mode ?? "preview",
  )
  // revealLine 一次性消费（挂载或锚点更新即清 TabEntity 残留）：锚定是
  // 「从 diff 跳转」的瞬时意图，常驻会让切 Tab 往返被过时行号反复强制源码
  // 模式 + 重滚，压掉 store 保存的浏览模式（design-tab-state-memory §2.2）。
  // 消费须等内容落地（cached 无错误且非在途——loading 条目期间清会让晚挂载
  // 的 CodeView 拿不到锚定行）；落地 commit 先挂 CodeView（prop 仍锚定值），
  // 效果随后清 entity，滚动送达
  useEffect(() => {
    if (revealLine != null && cached && !cached.error && !showLoading) {
      store.consumeFileReveal(absolutePath)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealLine, cached])
  const fileScrollRef = useRef<HTMLDivElement>(null)
  const pendingScroll = useRef(savedView && savedView.top > 0 ? savedView.top : null)
  const savedAnchor = useRef(savedView?.anchor)
  useLayoutEffect(() => {
    if (!isMarkdown || mode !== "preview" || showLoading) return
    const view = fileScrollRef.current
    return () => {
      if (!view?.scrollTop || !store.tabs?.some(t => t.key === `file:${absolutePath}`)) return
      const position = store.fileViewStateFor(absolutePath)
      if (position?.mode === "preview" && position.top > 0) {
        store.setFileViewState(absolutePath, { ...position, anchor: captureReading(view) })
      }
    }
  }, [absolutePath, isMarkdown, mode, showLoading, store])
  // 「打开方式」弹窗目标路径（design-file-view-actions §2.2）：linux 平台经操作条
  // 入口打开应用内自建选择器；null = 关闭。win32/darwin 点击即走系统对话框不开弹窗
  const [openWith, setOpenWith] = useState<string | null>(null)
  // TOC 大纲（design-markdown-preview §2.4）：预览体 DOM 扫描 h1–h6
  const mdRef = useRef<HTMLDivElement | null>(null)
  const [tocHeadings, setTocHeadings] = useState<TocHeading[]>([])
  // TOC 显隐 = 宽度默认态（宽显窄隐）+ 用户显式选择覆盖（工具条按钮）
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const [paneWidth, setPaneWidth] = useState(0)
  // null = 未手动操作，随宽度默认；布尔 = 用户显式选择（不再随宽度回摆）。
  // 显式选择按文件记忆（design-tab-state-memory §2.4），挂载恢复
  const savedToc = store.tocStateFor(absolutePath)
  const [tocUserMode, setTocUserMode] = useState<boolean | null>(savedToc?.visible ?? null)
  // 章节折叠态由 FileView 持有：悬浮窗收起时 MdToc 卸载，折叠态跨显隐保留，
  // 仅内容更换（标题集合变化）时重置（§2.4）；另按文件记忆，切走再回恢复
  const [tocFolded, setTocFolded] = useState<ReadonlySet<HTMLElement>>(new Set())
  // 标题集首次落地恢复折叠记忆（文本标识匹配仍存活章节），其后标题集更换重置。
  // ref 记已初始化的标题数组：StrictMode 双跑/重复触发不得把恢复结果再重置
  const tocFoldInitFor = useRef<TocHeading[] | null>(null)
  useEffect(() => {
    if (tocFoldInitFor.current === tocHeadings) return
    if (tocHeadings.length === 0) {
      setTocFolded(new Set())
      return // 不消耗恢复机会：等真实标题落地（扫描可能晚于首帧）
    }
    const first = tocFoldInitFor.current === null
    tocFoldInitFor.current = tocHeadings
    if (first && savedToc && savedToc.folded.length > 0) {
      const texts = new Set(savedToc.folded)
      setTocFolded(new Set(tocHeadings.filter((h) => texts.has(h.text)).map((h) => h.el)))
    } else {
      setTocFolded(new Set())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tocHeadings])
  useLayoutEffect(() => {
    const el = wrapRef.current
    if (!el) return
    setPaneWidth(el.clientWidth) // 同步首测（RO 回调是异步的，否则窄屏先闪显一帧）
    const ro = new ResizeObserver(() => setPaneWidth(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // 图片 data URL 是兆字节级拼接，同此决策：agent 流式期间 emit 频繁，
  // 不可每次渲染重建（store 订阅在 App 层，FileView 非 memo）
  const imageSrc = useMemo(
    () => (isImage && cached && !cached.error ? imageSrcFor(absolutePath, cached) : null),
    [isImage, absolutePath, cached?.content, cached?.binary, cached?.mimeType],
    // eslint-disable-next-line react-hooks/exhaustive-deps
  )
  // front matter 拆分（design-markdown-preview §2.5）：O(行数) 扫描 + 卡片条目
  // 提取，同 htmlDoc/imageSrc 决策——SSE emit 重渲染不重复付出。null = 未检出
  const mdFrontMatter = useMemo(
    () => (isMarkdown && cached && !cached.error ? splitFrontMatter(cached.content) : null),
    [isMarkdown, cached?.content, cached?.error],
    // eslint-disable-next-line react-hooks/exhaustive-deps
  )
  // 相对路径图片（design-markdown-preview §2.8）：remark 阶段预重写（相对 src
  // → `/` 绝对路径，须在 streamdown 默认 rehype 管线（harden）之前）+ img 覆写
  // 认重写形态。插件按 `[plugin, {baseDir}]` 元组挂载（options 进 streamdown
  // processor 缓存 key，不同基准目录不撞车——见 markdown-image.ts 注释）；
  // 数组按路径 memo 保持引用稳定
  const mdRemarkPlugins = useMemo<StreamdownProps["remarkPlugins"]>(() => {
    if (!isMarkdown) return undefined
    const slash = absolutePath.lastIndexOf("/")
    const baseDir = slash > 0 ? absolutePath.slice(0, slash) : "/"
    return [...Object.values(defaultRemarkPlugins), [relativeImageRewrite, { baseDir }]]
  }, [isMarkdown, absolutePath])

  // 激活即重拉（缓存仅作首帧显示）
  useEffect(() => {
    void store.loadFileContent(absolutePath)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [absolutePath])

  // 标题扫描：预览体落地后收集；若渲染尚未完成（streamdown 内部延迟），
  // 观察 DOM 变更补扫一次。源码/加载/错误态无预览体 → 清空（TOC 不渲染）
  useEffect(() => {
    const el = mdRef.current
    if (!el) {
      setTocHeadings([])
      return
    }
    const first = collectHeadings(el)
    if (first.length > 0) {
      setTocHeadings(first)
      return
    }
    let scheduled = false
    const mo = new MutationObserver(() => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        const found = collectHeadings(el)
        if (found.length > 0) {
          setTocHeadings(found)
          mo.disconnect()
        }
      })
    })
    mo.observe(el, { childList: true, subtree: true })
    return () => mo.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, cached?.content, cached?.error])

  // 页面内搜索注册（design-find-in-page §2.4；2026-09-09 修订扩至代码态）：
  // markdown 预览态 = FindBar（DOM 扫描）；markdown 源码态/代码文件 = CM 搜索
  // 面板——**未聚焦正文时 Ctrl+F 也能唤起**（openSearchPanel；CM 已聚焦时
  // keymap 先消费、事件到不了分发，两路互不干扰）。注册表键 = Tab key；
  // **PDF/图片/二进制不注册**（PDF 文件 Tab 下本组件与 PdfFrameView 共用
  // `file:` 键，父组件后注册会覆盖子组件的 findInPage 回调；图片/占位无
  // 页面内搜索语义）。
  // scanKey = 「预览态 + 内容引用」联合键：变化（模式切换/file watch 重拉）
  // 即代表预览 DOM 重建，useMdFind 清失联 Range 并重扫（review 2026-09-09）。
  // memo 同 mdFrontMatter/imageSrc 决策（上方注释）：FileView 非 memo，SSE
  // emit 高频重渲染下不重复付出 O(内容长) 字符串拼接（review 二轮 #2）
  const fileTabKey = `file:${absolutePath}`
  // 占位在途（showLoading）同未落地：不注册任何 find（design-file-load-streaming）；
  // 重拉在途（有内容）find 照常——Ctrl+F 作用于旧内容，同旧版行为
  const mdPreviewLive = !!(
    isMarkdown &&
    previewable &&
    cached &&
    !cached.error &&
    !showLoading &&
    mode === "preview" &&
    !cached.binary
  )
  // CodeView 渲染中的渲染期镜像（内容分支条件的子集）：md/html 源码态，或
  // 非图片/PDF 的文本文件内容落地（图片文本回退的边角不注册——Ctrl+F
  // 聚焦后仍可走 CM keymap）。html 预览态不注册：沙箱 iframe opaque
  // origin 触不到内容 DOM，DOM 扫描与 CM 面板都无从下手
  const codeViewLive = !!(
    cached &&
    !cached.error &&
    !showLoading &&
    !cached.binary &&
    (previewable ? mode === "source" : !isPdf && !isImage)
  )
  const mdFindScanKey = useMemo(
    () => (mdPreviewLive ? `preview:${cached?.content ?? ""}` : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mdPreviewLive, cached?.content],
  )
  const mdFind = useMdFind(mdRef, fileScrollRef, mdFindScanKey)
  // CM EditorView 生命周期（CodeView onViewReady）：源码/代码态 Ctrl+F 经它开面板
  const cmViewRef = useRef<EditorView | null>(null)
  const openFindForTab = useCallback(() => {
    if (mdPreviewLive) {
      mdFind.openFind()
    } else if (cmViewRef.current) {
      openSearchPanel(cmViewRef.current)
    }
  }, [mdPreviewLive, mdFind.openFind])
  useFindRequester(fileTabKey, isMarkdown || codeViewLive, mdPreviewLive || codeViewLive, openFindForTab)

  // 滚动偏移一次性恢复（§2.2）：预览 = 内容落地后设滚动层；源码 = 经
  // CodeView initialScrollTop prop 在同 commit 消费（rAF 布局落定后应用）。
  // 内容未落地（loading/error）→ 等待，不清待恢复标记。
  // 2026-09-08 起无条件执行（design-file-view-actions §2.1）：原位于图片/PDF
  // 分支早退之后，仅文本文件注册——依赖「路径按实例恒定」才不违 Hook 规则；
  // 分支改统一骨架（下方 content 解析）后不再依赖该前提，图片/PDF 分支
  // fileScrollRef 未挂载为 null、无恢复条目，效果为纯 no-op
  useLayoutEffect(() => {
    if (pendingScroll.current == null) return
    if (!cached || cached.error || showLoading) return
    if (mode === "preview") {
      const el = fileScrollRef.current
      if (el) {
        el.scrollTop = pendingScroll.current
        restoreReading(el, savedAnchor.current)
      }
    }
    pendingScroll.current = null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, cached?.content, cached?.error])

  // 内容分支解析（design-file-view-actions §2.1）：所有分支共用 wrap + 操作条
  // 骨架（无早退），各分支标记/结构与原早退路径逐一等价——仅图片/PDF 加载态
  // 容器类简化（image-view/pdf-view 于加载态无样式意义，统一走文本分支占位）
  let content: ReactNode
  if (showLoading) {
    // 加载在途（design-file-load-streaming）：仅首开（无可用渲染态）呈现——
    // 空 content 会误触图片 data URL/PDF binary 闸门。进度条仅 total 已知
    // （Content-Length）时呈现；无 total 只报已收字节。
    const p = cached.progress
    content = (
      <div className="file-view">
        <div className="file-state file-loading">
          <span>{t.loading}</span>
          {p && p.total != null && p.total > 0 ? (
            <>
              <div
                className="file-progress"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={p.total}
                aria-valuenow={p.received}
              >
                <div style={{ width: `${Math.min(100, (p.received / p.total) * 100)}%` }} />
              </div>
              <span className="file-progress-bytes">
                {formatBytes(p.received)} / {formatBytes(p.total)}
              </span>
            </>
          ) : p ? (
            <span className="file-progress-bytes">{formatBytes(p.received)}</span>
          ) : null}
        </div>
      </div>
    )
  } else if (isImage && cached && !cached.error && imageSrc) {
    // 图片分支（design-image-preview §2.2）：扩展名决定入口，渲染按服务端
    // type/mimeType 兜底——不满足（如 .png 实为文本）继续走下方文本/二进制分支。
    // ImagePreview 自持滚动容器（滚轮锚定/拖动平移都要操作其 scroll 位置）
    content = (
      <ImagePreview
        path={absolutePath}
        src={imageSrc}
        title={absolutePath.split("/").pop() ?? absolutePath}
        zoomLabel={t.imageZoomToggle}
        failedText={t.imageDecodeFailed}
      />
    )
  } else if (isPdf && cached && !cached.error) {
    // PDF 分支（design-pdf-preview §1 终态）：先经 /file/content 判可用性
    // （非二进制走占位），渲染 = 专用 WebContentsView（PDFium 顶层接管）
    content = cached.binary ? (
      <PdfFrameView tabKey={`file:${absolutePath}`} absolutePath={absolutePath} />
    ) : (
      <div className="file-view pdf-view">
        <div className="file-state file-binary">{t.binaryUnsupported}</div>
      </div>
    )
  } else if (previewable && cached && !cached.error && cached.binary) {
    // md/html 被嗅探为二进制（内容含 NUL 等）：预览/源码两态都是同一占位
    content = (
      <div className="file-view">
        <div className="file-state file-binary">{t.binaryUnsupported}</div>
      </div>
    )
  } else if (previewable) {
    // markdown 二态：loading/error 在滚动层内呈现（操作条常驻由外层骨架保证，
    // 内容落地/重试成功不弹入）。
    // onScroll 捕获仅预览态有效：源码态 CM 内滚（经 CodeView onScrollTop 上报）
    // ——捕获写入不 emit（§2.2）
    content = (
      <div
        className={"file-view" + (isHtml ? " html-view" : isCsv ? " csv-view" : " code-view")}
        ref={fileScrollRef}
        onScroll={(e) => store.setFileViewState(absolutePath, { mode, top: e.currentTarget.scrollTop })}
      >
        {!cached && <div className="file-state">{t.loading}</div>}
        {cached?.error && <div className="file-state file-error">{cached.error}</div>}
        {cached && !cached.error && mode === "preview" && isMarkdown && (
          // 内容区动态宽度 [600, 800] 相对全窗居中（§2.4）；滚动层全宽 →
          // 滚动条贴窗口右缘；TOC 悬浮窗在滚动层之外（.file-view-wrap 绝对定位）
          <div className="file-md" ref={mdRef}>
            {/* front matter 元数据卡（§2.5）：仅顶层标量条目成卡；纯嵌套容器时
                无卡但正文仍已剥离；卡在 markdown-body 之外（不受 vendor 排版） */}
            {mdFrontMatter?.frontMatter && (
              <dl className="md-frontmatter">
                {mdFrontMatter.frontMatter.map((e, idx) => (
                  <Fragment key={`${e.key}:${idx}`}>
                    <dt className="md-fm-key">{e.key}</dt>
                    <dd className="md-fm-val">{e.value}</dd>
                  </Fragment>
                ))}
              </dl>
            )}
            <Markdown img={MarkdownImage} remarkPlugins={mdRemarkPlugins}>
              {mdFrontMatter ? mdFrontMatter.body : cached.content}
            </Markdown>
          </div>
        )}
        {cached && !cached.error && mode === "preview" && isHtml && (
          <iframe
            className="html-preview"
            title={absolutePath.split("/").pop() ?? absolutePath}
            // 全沙箱：禁脚本 / opaque origin（触不到父页面与 preload 桥）/ 禁顶层
            // 导航与弹窗；CSP 注入屏蔽外链资源（design-html-preview §2）
            sandbox=""
            referrerPolicy="no-referrer"
            srcDoc={htmlDoc}
          />
        )}
        {cached && !cached.error && mode === "preview" && isCsv && (
          // CSV 表格预览（design-csv-preview §2.4）：组件自管滚动（外层不滚，
          // fileScrollRef 在此为 no-op 宿主），滚动恢复/上报同 CodeView 契约
          <CsvTableView
            content={cached.content}
            defaultDelimiter={csvDefaultDelimiter(absolutePath)}
            cacheKey={absolutePath}
            initialScrollTop={pendingScroll.current ?? undefined}
            onScrollTop={(top) => store.setFileViewState(absolutePath, { mode, top })}
          />
        )}
        {cached && !cached.error && mode === "source" && (
          <CodeView
            key={locale}
            path={absolutePath}
            content={cached.content}
            locale={locale}
            initialScrollTop={pendingScroll.current ?? undefined}
            revealLine={revealLine}
            onScrollTop={(top) => store.setFileViewState(absolutePath, { mode, top })}
            onViewReady={(v) => (cmViewRef.current = v)}
          />
        )}
      </div>
    )
  } else if (!cached) {
    content = <div className="file-view">{t.loading}</div>
  } else if (cached.error) {
    content = <div className="file-view error">{cached.error}</div>
  } else if (cached.binary) {
    // 非图二进制：占位提示，不把 base64 当文本灌进代码视图（design-image-preview §2.5）
    content = (
      <div className="file-view">
        <div className="file-state file-binary">{t.binaryUnsupported}</div>
      </div>
    )
  } else {
    content = (
      <div className="file-view code-view">
        {/* key 并入 locale：搜索面板短语随语言设置即时重建（CM phrases 是创建期 facet） */}
        <CodeView
          key={locale}
          path={absolutePath}
          content={cached.content}
          locale={locale}
          initialScrollTop={pendingScroll.current ?? undefined}
          revealLine={revealLine}
          onScrollTop={(top) => store.setFileViewState(absolutePath, { mode: "source", top })}
          onViewReady={(v) => (cmViewRef.current = v)}
        />
      </div>
    )
  }

  // TOC 可用 = markdown 且已扫出标题（加载/错误/源码态标题被清空，天然为 false）；
  // 悬浮窗可能遮挡内容区 → 默认收起（工具条按钮可显式展开，悬浮覆盖内容区）
  const hasToc = isMarkdown && tocHeadings.length > 0
  const tocOccluded = tocOccludesContent(paneWidth)
  const tocVisible = hasToc && (tocUserMode ?? !tocOccluded)

  // 「打开方式」可见性（同文件树右键菜单，design-file-panel-context-menu §2.4）：
  // win32/darwin 系统对话框、linux 自建选择器；纯浏览器 shim 无系统通道不显示
  const showOpenWith =
    window.desktop.platform === "win32" ||
    window.desktop.platform === "darwin" ||
    window.desktop.platform === "linux"

  return (
    <div className={"file-view-wrap" + (mdFind.open ? " find-open" : "")} ref={wrapRef}>
      {/* 操作条（design-file-view-actions §2.1/§2.2）：所有文件视图常驻（加载/
          错误/占位态不弹入，防 ~32px 布局跳动，沿 markdown 工具条常驻决策）——
          文件名（左，flex:1 截断）+ open / open with 动作与文件树右键菜单同源；
          markdown 另有 TOC 钮（随文件名之后）与预览/源码分段（右缘） */}
      <div className="file-toolbar">
        {/* 文件名：basename 展示、title 全路径；flex:1 在左缘与右侧动作组间伸缩截断 */}
        <span className="file-toolbar-name" title={absolutePath}>
          {absolutePath.split("/").pop() ?? absolutePath}
        </span>
        {hasToc && (
          <button
            type="button"
            className="icon-btn file-toolbar-toc"
            title={tocVisible ? t.tocCollapse : t.tocExpand}
            aria-label={tocVisible ? t.tocCollapse : t.tocExpand}
            aria-pressed={tocVisible}
            onClick={() => {
              const next = !tocVisible
              setTocUserMode(next)
              // 显式选择落 store（切走再回恢复，§2.4）
              store.setTocVisible(absolutePath, next)
            }}
          >
            <ListTree size={16} aria-hidden />
          </button>
        )}
        <button
          type="button"
          className="icon-btn"
          title={t.fileOpen}
          aria-label={t.fileOpen}
          onClick={() => void window.desktop.shellOpenPath(absolutePath)}
        >
          <ExternalLink size={16} aria-hidden />
        </button>
        {showOpenWith && (
          <button
            type="button"
            className="icon-btn"
            title={t.fileOpenWith}
            aria-label={t.fileOpenWith}
            onClick={() => {
              // linux 走应用内自建选择器（design-linux-open-with）；
              // win32/darwin 系统对话框（同右键菜单 §2.4）
              if (window.desktop.platform === "linux") setOpenWith(absolutePath)
              else void window.desktop.shellOpenWith(absolutePath)
            }}
          >
            <AppWindow size={16} aria-hidden />
          </button>
        )}
        {previewable && (
          <div className="ms-segmented" role="group" aria-label={t.viewModeLabel}>
            <button
              type="button"
              aria-pressed={mode === "preview"}
              className={"ms-seg" + (mode === "preview" ? " active" : "")}
              onClick={() => {
                setMode("preview")
                // 模式切换归零偏移：非激活模式偏移不保留（两模式坐标系不可换算，§2.2）。
                // 待恢复偏移同弃——内容未落地时切换，残留值会在落地后错灌入新模式
                pendingScroll.current = null
                store.setFileViewState(absolutePath, { mode: "preview", top: 0 })
              }}
            >
              {t.previewMode}
            </button>
            <button
              type="button"
              aria-pressed={mode === "source"}
              className={"ms-seg" + (mode === "source" ? " active" : "")}
              onClick={() => {
                setMode("source")
                // 同预览钮：待恢复偏移同弃（防内容未落地时切换、落地后错灌旧偏移）
                pendingScroll.current = null
                store.setFileViewState(absolutePath, { mode: "source", top: 0 })
              }}
            >
              {t.sourceMode}
            </button>
          </div>
        )}
      </div>
      {content}
      {/* 页面内搜索条（design-find-in-page §2.4）：markdown 预览态，统一居底
          （内容滚动层下方——与代码视图 CM 搜索面板同位，2026-09-09） */}
      {mdFind.open && (
        <FindBar
          value={mdFind.query}
          onValueChange={mdFind.onValueChange}
          active={mdFind.matches != null && mdFind.matches > 0 ? mdFind.active + 1 : 0}
          matches={mdFind.matches}
          focusRequest={mdFind.focusRequest}
          onPrev={mdFind.prev}
          onNext={mdFind.next}
          onClose={mdFind.close}
        />
      )}
      {/* TOC 悬浮窗：滚动层之外绝对定位（常驻可见），遮挡内容区时默认收起（§2.4） */}
      {tocVisible && (
        <MdToc
          headings={tocHeadings}
          folded={tocFolded}
          onFold={(el) => {
            const next = new Set(tocFolded)
            if (next.has(el)) next.delete(el)
            else next.add(el)
            setTocFolded(next)
            // 折叠态落 store（文本标识，切走再回恢复，§2.4）
            store.setTocFolded(
              absolutePath,
              tocHeadings.filter((h) => next.has(h.el)).map((h) => h.text),
            )
          }}
        />
      )}
      {openWith && (
        <OpenWithDialog
          path={openWith}
          onLaunch={(appId) => {
            void window.desktop.shellOpenWithApp(openWith, appId)
          }}
          onClose={() => setOpenWith(null)}
        />
      )}
    </div>
  )
}

