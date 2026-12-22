/**
 * 左栏行 = 会话 Tab 拖放移动目标（design-session-tab-drag-move §2.3）测试：
 * - 合法性判定：非会话当前目录 + 移动 POST 不在途（2026-12-22 跨项目放宽，
 *   design-session-move-cross-project §3.4——同项目条件删除，任意已打开项目
 *   行皆合法，行属已打开项目由渲染保证）；合法行 preventDefault + 设目标，
 *   会话当前目录行 = 清目标（"放回原处"手势）；
 * - 在途：不受理也不清（目标粘滞——任意位置放手都移动）；
 * - 目标行高亮类（.drop-target）随 store.sessionDropTarget 渲染。
 * sidebar 主体历来不单测（AppStore 全量驱动），本文件为其首个聚焦用例：
 * 行级 dragover 合法性是移动安全网（错误移动 = 数据动作），值得桩测。
 */
import { cleanup, createEvent, fireEvent, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Sidebar } from "./sidebar"
import type { Project } from "@shared/api-types"

/** 测试内动态替换的 store 桩（vi.mock 提升导致闭包需经变量间接） */
let storeStub: Record<string, unknown>

vi.mock("../app", () => ({
  useI18n: () => ({
    t: {
      projectsTitle: "项目",
      openProject: "打开项目",
      newWorkspace: "新建工作区",
      deleteWorkspace: "删除工作树",
      closeProject: "关闭项目",
      deletingWorkspace: "正在清理…",
      sessionIndicatorTitle: "会话 {count}，进行中 {busy}，重试 {error}，失败 {failed}，待输入 {waiting}，未读 {unread}",
      settings: "设置",
      statusStreaming: "已连接",
      statusDegraded: "重连中",
      statusOffline: "未连接",
    },
    locale: "zh" as const,
  }),
  useStore: () => storeStub,
}))

const ROOT = "/repo"
const WT1 = "/repo/.git/opencode-worktrees/wt1"
const OTHER = "/other"
const OTHER_WT = "/other/.git/opencode-worktrees/owt"

const proj1: Project = {
  id: "p1",
  worktree: ROOT,
  vcs: "git",
  time: { created: 0, updated: 0 },
  sandboxes: [WT1],
}
const proj2: Project = {
  id: "p2",
  worktree: OTHER,
  vcs: "git",
  time: { created: 0, updated: 0 },
  sandboxes: [OTHER_WT],
}

function makeStore(overrides: Record<string, unknown> = {}) {
  return {
    layoutLeftCollapsed: false,
    // ServerStatus
    connectionState: "streaming",
    activeProfile: null,
    baseUrl: "",
    connectionError: "",
    serverVersionWarning: null,
    managedNotice: null,
    openSettings: vi.fn(),
    // ProjectTree
    openedEntries: [
      { key: "p1", name: "repo", directory: ROOT, project: proj1 },
      { key: "p2", name: "other", directory: OTHER, project: proj2 },
    ],
    currentProject: proj1,
    scopePreview: null,
    applyEntryOrder: vi.fn(),
    isEntryActive: vi.fn(() => false),
    workspacesOfProject: vi.fn((projectId: string) =>
      projectId === "p1"
        ? [{ name: "wt1", directory: WT1 }]
        : projectId === "p2"
          ? [{ name: "owt", directory: OTHER_WT }]
          : [],
    ),
    sessionsInDirectory: vi.fn(() => []),
    isWorkspaceDeleting: vi.fn(() => false),
    currentWorkspace: null,
    createWorkspace: vi.fn(),
    closeEntry: vi.fn(),
    requestWorktreeDelete: vi.fn(),
    openEntry: vi.fn(),
    setCurrentProject: vi.fn(),
    setCurrentWorkspace: vi.fn(),
    openProjectPicker: vi.fn(),
    branchNotice: null,
    pickerOpen: false,
    pendingWorktreeDelete: null,
    dirtyCheckFor: vi.fn(() => undefined),
    cancelWorktreeDelete: vi.fn(),
    // 拖放移动（design-session-tab-drag-move）：findSession 缺省 null =
    // 僵尸 Tab 回退快照（dragScopeOf 语义）
    draggingChatTab: null as { sessionID: string; projectId: string; directory: string } | null,
    sessionDropTarget: null as string | null,
    isSessionMoving: vi.fn(() => false),
    setSessionDropTarget: vi.fn(),
    findSession: vi.fn(() => null),
    ...overrides,
  }
}

/** 拖拽中的会话（目录缺省 = 主工作区 ROOT） */
const dragging = (directory = ROOT) => ({ sessionID: "s1", projectId: "p1", directory })

const DT = () => ({ dropEffect: "", types: [] as string[] })

beforeEach(() => {
  storeStub = makeStore()
})

afterEach(() => {
  cleanup()
})

/** worktree 行（title 属性在内层 .tree-label 上——行 div 无 title） */
function wsRow(directory: string) {
  const label = document.querySelector<HTMLElement>(`.ws-row .tree-label[title="${directory}"]`)
  const row = label?.closest<HTMLElement>(".ws-row")
  if (!row) throw new Error(`ws-row not found: ${directory}`)
  return row
}

/** 项目行（data-entry-key 在 .project-group 容器上） */
function projectRow(entryKey: string) {
  const row = document.querySelector<HTMLElement>(
    `.project-group[data-entry-key="${entryKey}"] > .tree-row.project-row`,
  )
  if (!row) throw new Error(`project-row not found: ${entryKey}`)
  return row
}

describe("左栏行 = 拖放移动目标（合法性判定）", () => {
  it("同项目 worktree 行合法：preventDefault + 设目标", () => {
    storeStub = makeStore({ draggingChatTab: dragging() })
    render(<Sidebar />)
    const row = wsRow(WT1)

    // fireEvent 返回 false = 事件被 preventDefault（行成合法落区）
    expect(fireEvent.dragOver(row, { dataTransfer: DT() })).toBe(false)
    expect(storeStub.setSessionDropTarget).toHaveBeenCalledWith(WT1)
  })

  it("项目行（主工作区）合法：会话在 worktree 中时可移回", () => {
    storeStub = makeStore({ draggingChatTab: dragging(WT1) })
    render(<Sidebar />)
    const row = projectRow("p1")

    expect(fireEvent.dragOver(row, { dataTransfer: DT() })).toBe(false)
    expect(storeStub.setSessionDropTarget).toHaveBeenCalledWith(ROOT)
  })

  it("悬停会话当前目录行 = 放回原处手势：清目标、不受理", () => {
    storeStub = makeStore({ draggingChatTab: dragging() })
    render(<Sidebar />)
    const row = projectRow("p1")

    expect(fireEvent.dragOver(row, { dataTransfer: DT() })).toBe(true)
    expect(storeStub.setSessionDropTarget).toHaveBeenCalledWith(null)
    expect(storeStub.setSessionDropTarget).toHaveBeenCalledTimes(1)
  })

  it("他项目行合法（跨项目放宽）：preventDefault + 设目标", () => {
    storeStub = makeStore({ draggingChatTab: dragging() })
    render(<Sidebar />)
    const row = projectRow("p2")

    expect(fireEvent.dragOver(row, { dataTransfer: DT() })).toBe(false)
    expect(storeStub.setSessionDropTarget).toHaveBeenCalledWith(OTHER)
  })

  it("他项目 worktree 行合法（跨项目放宽）：同路径同语义", () => {
    storeStub = makeStore({ draggingChatTab: dragging() })
    render(<Sidebar />)

    expect(fireEvent.dragOver(wsRow(OTHER_WT), { dataTransfer: DT() })).toBe(false)
    expect(storeStub.setSessionDropTarget).toHaveBeenCalledWith(OTHER_WT)
  })

  it("移动 POST 在途不受理；无拖拽登记（项目行自身拖拽排序等）互不干扰", () => {
    storeStub = makeStore({ draggingChatTab: dragging(), isSessionMoving: vi.fn(() => true) })
    render(<Sidebar />)
    expect(fireEvent.dragOver(wsRow(WT1), { dataTransfer: DT() })).toBe(true)
    expect(storeStub.setSessionDropTarget).not.toHaveBeenCalled()

    // 项目行拖拽排序进行中（无 chat 拖拽登记）：行级 dragover 早退
    storeStub = makeStore({ draggingChatTab: null })
    cleanup()
    render(<Sidebar />)
    expect(fireEvent.dragOver(wsRow(WT1), { dataTransfer: DT() })).toBe(true)
    expect(storeStub.setSessionDropTarget).not.toHaveBeenCalled()
  })

  it("目标行高亮：.drop-target 随 sessionDropTarget 渲染，其余行不高亮", () => {
    storeStub = makeStore({ draggingChatTab: dragging(), sessionDropTarget: WT1 })
    render(<Sidebar />)

    expect(wsRow(WT1).classList.contains("drop-target")).toBe(true)
    expect(projectRow("p1").classList.contains("drop-target")).toBe(false)
  })

  it("跨项目目标高亮：他项目行同判定路径", () => {
    storeStub = makeStore({ draggingChatTab: dragging(), sessionDropTarget: OTHER })
    render(<Sidebar />)

    expect(projectRow("p2").classList.contains("drop-target")).toBe(true)
    expect(wsRow(WT1).classList.contains("drop-target")).toBe(false)
  })

  it("远端移动竞态：判定按会话实时目录——快照里的旧目录行不再误判为当前目录", () => {
    // 拖拽中他端把会话从 ROOT 移到 WT1：快照 directory 仍是 ROOT，实时目录 WT1。
    // 此时 ROOT 行（主工作区）是合法目标，不得按快照误清目标
    storeStub = makeStore({
      draggingChatTab: dragging(), // 快照 directory = ROOT
      findSession: vi.fn(() => ({ projectID: "p1", directory: WT1 })),
    })
    render(<Sidebar />)

    expect(fireEvent.dragOver(projectRow("p1"), { dataTransfer: DT() })).toBe(false)
    expect(storeStub.setSessionDropTarget).toHaveBeenCalledWith(ROOT)
    // 实时当前目录行（WT1）才走"放回原处"清目标
    expect(fireEvent.dragOver(wsRow(WT1), { dataTransfer: DT() })).toBe(true)
    expect(storeStub.setSessionDropTarget).toHaveBeenLastCalledWith(null)
  })
})

describe("drop 缺席兜底（dragend 落点重放判定，design-session-tab-drag-move §2.6 修订）", () => {
  const WT2 = "/repo/.git/opencode-worktrees/wt2"

  /** jsdom 原始 elementFromPoint（未实现 = undefined）——逐例还原直接赋值桩 */
  const originalFromPoint = document.elementFromPoint

  /** dragend 事件构建：RTL fireEvent.dragEnd 不透传 clientX/clientY——经
   *  createEvent 构建后 defineProperty 注入（事件实例原型访问器可被遮蔽，
   *  file-ref 兜底用例同款绕法） */
  function fireDragEnd(target: Element, coords: { x?: number; y?: number }) {
    const ev = createEvent.dragEnd(target, {})
    Object.defineProperty(ev, "clientX", { value: coords.x })
    Object.defineProperty(ev, "clientY", { value: coords.y })
    fireEvent(target, ev)
  }

  afterEach(() => {
    document.elementFromPoint = originalFromPoint
  })

  it("行级手势标记渲染期计算：合法行 = 目录、当前目录行 = self、无拖拽 = 无", () => {
    storeStub = makeStore({ draggingChatTab: dragging() })
    render(<Sidebar />)
    expect(wsRow(WT1).dataset.moveGesture).toBe(WT1)
    expect(projectRow("p1").dataset.moveGesture).toBe("self")
    // 他项目合法行 = 目录标记（跨项目放宽，design-session-move-cross-project §3.4）
    expect(projectRow("p2").dataset.moveGesture).toBe(OTHER)
    expect(wsRow(OTHER_WT).dataset.moveGesture).toBe(OTHER_WT)

    // 无拖拽登记（项目行自身拖拽排序等）：全部行无标记
    cleanup()
    storeStub = makeStore({ draggingChatTab: null })
    render(<Sidebar />)
    expect(wsRow(WT1).dataset.moveGesture).toBeUndefined()
    expect(projectRow("p1").dataset.moveGesture).toBeUndefined()
  })

  it("快甩松手命中合法行 → 补 arm（行 dragover 未拍、目标未设）", () => {
    storeStub = makeStore({ draggingChatTab: dragging() })
    render(<Sidebar />)
    const row = wsRow(WT1)
    document.elementFromPoint = () => row
    fireDragEnd(row, { x: 30, y: 30 })
    expect(storeStub.setSessionDropTarget).toHaveBeenCalledWith(WT1)
  })

  it("命中当前目录行 → 补 disarm（放回原处手势重放）", () => {
    storeStub = makeStore({ draggingChatTab: dragging(), sessionDropTarget: WT1 })
    render(<Sidebar />)
    const row = projectRow("p1")
    document.elementFromPoint = () => row
    fireDragEnd(row, { x: 30, y: 30 })
    expect(storeStub.setSessionDropTarget).toHaveBeenCalledWith(null)
  })

  it("松手位置命中的合法行与已 arm 目标不同 → 按松手位置覆盖", () => {
    storeStub = makeStore({
      draggingChatTab: dragging(),
      sessionDropTarget: WT1,
      workspacesOfProject: vi.fn((projectId: string) =>
        projectId === "p1" ? [{ name: "wt1", directory: WT1 }, { name: "wt2", directory: WT2 }] : [],
      ),
    })
    render(<Sidebar />)
    const row2 = wsRow(WT2)
    document.elementFromPoint = () => row2
    fireDragEnd(row2, { x: 30, y: 30 })
    expect(storeStub.setSessionDropTarget).toHaveBeenCalledWith(WT2)
  })

  it("落点不在任何行（快速甩出列表外）→ 保持现状（粘滞语义）", () => {
    storeStub = makeStore({ draggingChatTab: dragging(), sessionDropTarget: WT1 })
    render(<Sidebar />)
    document.elementFromPoint = () => document.createElement("div")
    fireDragEnd(wsRow(WT1), { x: 30, y: 30 })
    expect(storeStub.setSessionDropTarget).not.toHaveBeenCalled()
  })

  it("移动 POST 在途 → 跳过兜底", () => {
    storeStub = makeStore({ draggingChatTab: dragging(), isSessionMoving: vi.fn(() => true) })
    render(<Sidebar />)
    document.elementFromPoint = () => wsRow(WT1)
    fireDragEnd(wsRow(WT1), { x: 30, y: 30 })
    expect(storeStub.setSessionDropTarget).not.toHaveBeenCalled()
  })

  it("无坐标（falsy）不判位", () => {
    storeStub = makeStore({ draggingChatTab: dragging() })
    render(<Sidebar />)
    const fromPoint = vi.fn(() => wsRow(WT1))
    document.elementFromPoint = fromPoint as unknown as typeof document.elementFromPoint
    fireDragEnd(wsRow(WT1), {})
    expect(fromPoint).not.toHaveBeenCalled()
    expect(storeStub.setSessionDropTarget).not.toHaveBeenCalled()
  })

  it("capture 级先于源侧 dragend 清登记——登记被源清仍可补 arm", () => {
    storeStub = makeStore({ draggingChatTab: dragging() })
    render(<Sidebar />)
    const row = wsRow(WT1)
    document.elementFromPoint = () => row
    // 模拟源 Tab 的 React onDragEnd（bubble 委托）：清登记；capture 先于其运行
    const clear = () => {
      storeStub.draggingChatTab = null
    }
    row.addEventListener("dragend", clear)
    try {
      fireDragEnd(row, { x: 30, y: 30 })
    } finally {
      row.removeEventListener("dragend", clear)
    }
    expect(storeStub.setSessionDropTarget).toHaveBeenCalledWith(WT1)
  })
})

describe("项目行重排序：dragend 松手位置重算插入位（design-project-drag-reorder §修订）", () => {
  /** dragend 事件构建（同上：RTL 不透传坐标） */
  function fireDragEnd(target: Element, coords: { x?: number; y?: number }) {
    const ev = createEvent.dragEnd(target, {})
    Object.defineProperty(ev, "clientX", { value: coords.x })
    Object.defineProperty(ev, "clientY", { value: coords.y })
    fireEvent(target, ev)
  }

  /** dragStart 的 dataTransfer：行 dragstart 会 setData/effectAllowed（文件树行
   *  同款），本文件 DT() 仅够 dragover 用 */
  const startDT = () => ({ setData: vi.fn(), effectAllowed: "", dropEffect: "", types: [] as string[] })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("列表内松手按坐标重算插入位（无 dragover 预览）→ 落位与松手位置一致", () => {
    storeStub = makeStore({})
    render(<Sidebar />)
    // 行几何：树 [0,300]×[0,400]；p1 行 [0,100]、p2 行 [100,200]（y 轴堆叠，jsdom 无布局全量桩）
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("tree"))
        return { left: 0, top: 0, right: 300, bottom: 400, width: 300, height: 400 } as DOMRect
      const key = this.closest(".project-group")?.getAttribute("data-entry-key")
      if (key === "p1") return { left: 0, top: 0, right: 300, bottom: 100, width: 300, height: 100 } as DOMRect
      if (key === "p2") return { left: 0, top: 100, right: 300, bottom: 200, width: 300, height: 100 } as DOMRect
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } as DOMRect
    })
    const row = projectRow("p1")
    fireEvent.dragStart(row, { dataTransfer: startDT() })
    // 无 dragover（节拍滞后）→ 预览滞留原序；松手在 p2 底缘外带（y=190 →
    // baseIdx+1 = 1）：dragend 重算 slot=1 → flush 预览 [p2, p1] → 按预览 DOM 序提交
    fireDragEnd(row, { x: 50, y: 190 })
    expect(storeStub.applyEntryOrder).toHaveBeenCalledWith(["p2", "p1"])
  })
})
