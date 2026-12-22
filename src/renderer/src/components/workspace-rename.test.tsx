/**
 * Tab 行内重命名测试（design-tab-drag-rename + design-input-selection-restore
 * 2026-09-30 修订）：失焦不提交（blur 只保存选区快照）后，提交收敛于
 * Enter/Escape/换目标三条显式路径——本文件覆盖换目标与守卫两处提交/清理：
 * - 右键菜单换目标重命名：先 commitRename 提交旧目标（镜像双击路径，否则
 *   旧草稿被 setRenaming 静默覆盖丢弃——2026-09-30 review 发现）
 * - 悬挂守卫：目标 Tab 被 SSE 关闭（store.tabs 不再含该 key）时清 renaming
 *   + 选区快照；**切作用域**（目标 Tab 仍在 store.tabs、仅不在当前作用域
 *   过滤数组）不清——草稿保留，切回可续编（守卫判定集合必须用未过滤
 *   store.tabs 的原因）
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Workspace } from "./workspace"
import { ResizeObserverStub } from "./resize-observer-stub"

vi.mock("../app", () => ({
  useI18n: () => ({
    t: {
      newTab: "新建 Tab",
      untitled: "未命名",
      closeTab: "关闭",
      renameTab: "重命名",
      overflowTabs: "更多 Tab",
      diffTitle: "Diff",
      guideHint: "输入消息开始",
      guidePlaceholder: "问点什么…",
      send: "发送",
      inputPlaceholder: "输入…",
      forkSession: "Fork",
      moveSession: "移动到",
      moveSessionBusy: "会话进行中，完成后可移动",
      mainWorkspace: "主工作区",
      commandListLoading: "加载中…",
      attachCmdBlocked: "斜杠命令不支持附件",
      guideTileDiff: "Diff",
      guideTileTerminal: "终端",
      guideTileBrowser: "网页",
      comingSoon: "敬请期待",
    },
    locale: "zh" as const,
  }),
  useStore: () => storeStub,
}))
// 重组件 mock 掉（本测试只关心 Tab 条与重命名输入框）
vi.mock("./terminal-view", () => ({ TerminalView: () => null }))
vi.mock("./model-switcher", () => ({ ModelSwitcherBar: () => null }))
// chat Tab 会挂载 ChatView（工作区右侧内容区）——重命名流不涉及，mock 其
// 内部依赖即可让 ChatView 挂载成功
vi.mock("./find-bar", () => ({ FindBar: () => null, useFindRequester: () => ({}) }))
vi.mock("./markdown", () => ({ Markdown: () => null }))
vi.mock("./diff-view", () => ({ DiffView: () => null }))
vi.mock("./browser-tab-view", () => ({ BrowserTabView: () => null }))
vi.mock("./confirm-dialog", () => ({ ConfirmDialog: () => null }))
vi.mock("./code-view", () => ({ CodeView: () => null }))
vi.mock("./pdf-frame-view", () => ({ PdfFrameView: () => null }))
vi.mock("./open-with-dialog", () => ({ OpenWithDialog: () => null }))
vi.mock("./file-ref", () => ({
  FileRefChips: () => null,
  useFileRefInput: () => ({
    chips: null,
    picker: null,
    pickerButton: null,
    dragProps: {},
    onKeyDown: () => false,
    onTextChange: () => {},
  }),
  userFileChipItems: () => [],
}))
vi.mock("./attachments", () => ({
  AttachmentChips: () => null,
  AttachmentThumb: () => null,
  useAttachmentInput: () => ({
    chips: null,
    pickerButton: null,
    pasteProps: {},
    fileDragProps: {},
    notify: () => {},
  }),
  userImageParts: () => [],
}))

let storeStub: Record<string, unknown>

// jsdom 无滚动布局 API（ChatView 挂载即 scrollTo）——stub 最小实现
Element.prototype.scrollTo = Element.prototype.scrollTo ?? (() => {})
Object.defineProperty(Element.prototype, "scrollHeight", {
  configurable: true,
  get() {
    return 0
  },
})
Object.defineProperty(Element.prototype, "scrollTop", {
  configurable: true,
  get() {
    return 0
  },
  set() {},
})

const DIR_A = "/repo/a"
const DIR_B = "/repo/b"

function chatTab(key: string, title: string, directory: string) {
  return { key, kind: "chat", projectId: "p1", title, directory }
}

function makeStore(tabs: ReturnType<typeof chatTab>[], scopeDir = DIR_A) {
  const renameSession = vi.fn(async () => true)
  const projects = [
    { id: "p1", directory: DIR_A, worktree: DIR_A, sandboxes: [DIR_B] },
    { id: "p2", directory: DIR_B, worktree: DIR_B, sandboxes: [] },
  ]
  return {
    store: null as unknown,
    openedProjects: projects,
    // 「移动到」目标分组数据源（design-session-move-cross-project §3.3）：
    // openedEntries 行序 = 左栏打开序（组排序依据）
    openedEntries: [
      { key: "p1", name: "repo", directory: DIR_A, project: projects[0] },
      { key: "p2", name: "other", directory: DIR_B, project: projects[1] },
    ],
    tabs,
    activeTab: tabs[0] ?? null,
    activeTabKey: tabs[0]?.key ?? null,
    overlayCount: 0,
    scopeQuery: { directory: scopeDir },
    scopeDisplayName: "a",
    syncBrowserViewVisibility: vi.fn(),
    invalidateBrowserOpenFocusUnless: vi.fn(),
    setActiveTab: vi.fn(),
    pushOverlay: vi.fn(),
    popOverlay: vi.fn(),
    dotStateFor: vi.fn(() => null),
    isBrowserWelcome: vi.fn(() => false),
    renameSession,
    workspacesOfProject: vi.fn((projectId: string) =>
      projectId === "p1" ? [{ name: "b", directory: DIR_B }] : [],
    ),
    isSessionActive: vi.fn(() => false),
    isSessionMoving: vi.fn(() => false),
    moveSession: vi.fn(async () => true),
    // 移动段渲染前提（design-session-move-cross-project §3.3）：源项目已打开
    // ——findSession 须返回带 projectID 的记录（僵尸 Tab = null 时移动段隐藏）
    findSession: vi.fn(() => ({ projectID: "p1" })),
    // ChatView 挂载所需（chat Tab 激活时右侧内容区渲染；重命名流不涉及，
    // 给空值桩让挂载成功）
    chatDraftFor: vi.fn(() => ""),
    setChatDraft: vi.fn(),
    chatEntries: vi.fn(() => []),
    statusOf: vi.fn(() => "idle"),
    runningBackgroundTasks: vi.fn(() => []),
    taskDetailVersion: 0,
    consumeTaskDetailRequest: vi.fn(() => null),
    chatScrollFor: vi.fn(() => null),
    setChatScroll: vi.fn(),
    // 专注态记忆（design-focus-mode §3.2b，2026-10-18 交互改版）
    focusModeFor: vi.fn(() => false),
    setFocusMode: vi.fn(),
    canLoadEarlier: vi.fn(() => false),
    loadEarlierMessages: vi.fn(),
    loadSessionMessages: vi.fn(),
    revertDraftVersion: 0,
    takeRevertDraft: vi.fn(() => null),
    current: null,
    commandsFor: vi.fn(() => []),
    commandsDegraded: false,
    commandsRefreshing: false,
    refreshCommands: vi.fn(async () => {}),
    sendPrompt: vi.fn(async () => ({ ok: true })),
    sendCommand: vi.fn(async () => ({ ok: true })),
    fileRefsFor: vi.fn(() => []),
    attachmentsFor: vi.fn(() => []),
    sessionPages: new Map(),
    pendingPermissions: new Map(),
    childPermissionFor: vi.fn(() => null),
    questionsForSession: vi.fn(() => []),
    childQuestionsFor: vi.fn(() => []),
  }
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub)
  ResizeObserverStub.reset()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/** 双击 Tab 进入重命名编辑态（Tab div 无 title 属性，按文本找 label 再冒泡到 .tab） */
function startRename(tabTitle: string) {
  const label = screen.getByText(tabTitle)
  const tab = label.closest(".tab") as HTMLElement
  fireEvent.doubleClick(tab)
  return screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement
}

describe("Tab 行内重命名（失焦不提交的语义收敛）", () => {
  it("右键菜单换目标重命名：先提交旧目标草稿（镜像双击路径），再进入新目标编辑", async () => {
    const tabs = [chatTab("chat:s1", "标题A", DIR_A), chatTab("chat:s2", "标题B", DIR_A)]
    storeStub = makeStore(tabs)
    const { rerender } = render(<Workspace />)
    const input = startRename("标题A")
    fireEvent.change(input, { target: { value: "草稿新名" } })

    // 右键 Tab B → 重命名（右键菜单渲染于 portal，走 ContextMenu 组件内部按钮）
    const tabB = screen.getByText("标题B")
    fireEvent.contextMenu(tabB.closest(".tab") as HTMLElement)
    const renameItem = await screen.findByText("重命名")
    fireEvent.click(renameItem)
    await act(() => {})

    // 旧目标草稿经 commitRename 提交（未被静默丢弃），新目标进入编辑态
    const store = storeStub as unknown as { renameSession: ReturnType<typeof vi.fn> }
    expect(store.renameSession).toHaveBeenCalledWith("s1", "草稿新名")
    const input2 = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement
    expect(input2.value).toBe("标题B")
    // 新目标全选（新会话默认）
    expect(input2.selectionStart).toBe(0)
    expect(input2.selectionEnd).toBe("标题B".length)
  })

  it("双击换目标重命名（镜像对照）：同样先提交旧目标", async () => {
    const tabs = [chatTab("chat:s1", "标题A", DIR_A), chatTab("chat:s2", "标题B", DIR_A)]
    storeStub = makeStore(tabs)
    render(<Workspace />)
    const input = startRename("标题A")
    fireEvent.change(input, { target: { value: "草稿新名" } })

    // 双击 Tab B（对另一 Tab 双击）——切换激活 + 换目标重命名
    fireEvent.doubleClick((screen.getByText("标题B").closest(".tab") as HTMLElement))
    await act(() => {})

    const store = storeStub as unknown as { renameSession: ReturnType<typeof vi.fn> }
    expect(store.renameSession).toHaveBeenCalledWith("s1", "草稿新名")
    const input2 = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement
    expect(input2.value).toBe("标题B")
  })

  it("悬挂守卫：目标 Tab 被外部关闭（store.tabs 移除）→ 清 renaming 与选区快照", async () => {
    const tabs = [chatTab("chat:s1", "标题A", DIR_A)]
    storeStub = makeStore(tabs)
    const { rerender } = render(<Workspace />)
    const input = startRename("标题A")
    fireEvent.change(input, { target: { value: "草稿新名" } })
    fireEvent.blur(input) // 保存快照（未提交——新语义）

    // SSE 删会话：store.tabs 移除目标（桩测试经 rerender 模拟 emit 后重渲染；
    // 真实数据流 = SSE emit → useSyncExternalStore… 此桩体系为 Context 直读）
    storeStub = { ...storeStub, tabs: [] }
    rerender(<Workspace />)
    await act(async () => {})

    expect(screen.queryByRole("textbox", { name: "重命名" })).toBeNull()
    const store = storeStub as unknown as { renameSession: ReturnType<typeof vi.fn> }
    expect(store.renameSession).not.toHaveBeenCalled()
  })

  it("切作用域不清 renaming（守卫判定集合 = 未过滤 store.tabs）：草稿保留", async () => {
    const tabs = [chatTab("chat:s1", "标题A", DIR_A), chatTab("chat:s2", "标题B", DIR_B)]
    storeStub = makeStore(tabs, DIR_A)
    const { rerender } = render(<Workspace />)
    const input = startRename("标题A")
    fireEvent.change(input, { target: { value: "草稿新名" } })

    // 切换作用域到 B：scopeQuery.directory 变化 → 过滤后的 tabs 不含目标，
    // 但未过滤 store.tabs 仍含——守卫不得触发
    storeStub = { ...storeStub, scopeQuery: { directory: DIR_B } }
    rerender(<Workspace />)
    await act(async () => {})

    const store = storeStub as unknown as { renameSession: ReturnType<typeof vi.fn> }
    expect(store.renameSession).not.toHaveBeenCalled()
    // 作用域 B 的 Tab 条不渲染 A 的输入框（A 的 Tab 不在 B 作用域），
    // renaming 状态保留待切回续编——此处仅断言未提交未清除
  })

  it("切回原作用域恢复编辑状态（草稿+光标，selection-restore 跨作用域往返）", async () => {
    const tabs = [chatTab("chat:s1", "标题A", DIR_A)]
    storeStub = makeStore(tabs, DIR_A)
    const { rerender } = render(<Workspace />)
    const input = startRename("标题A")
    fireEvent.change(input, { target: { value: "草稿新名" } })
    input.setSelectionRange(2, 2)
    fireEvent.blur(input)

    // 切走（B 作用域）再切回（A）：重挂载编辑输入框，草稿与光标恢复
    storeStub = { ...storeStub, scopeQuery: { directory: DIR_B } }
    rerender(<Workspace />)
    await act(async () => {})
    storeStub = { ...storeStub, scopeQuery: { directory: DIR_A } }
    rerender(<Workspace />)
    await act(async () => {})

    const input2 = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement
    expect(input2.value).toBe("草稿新名")
    expect(input2.selectionStart).toBe(2)
    expect(input2.selectionEnd).toBe(2)
  })
})

describe("chat Tab 移动菜单（2026-12-22 两级子菜单 + 跨项目分组，design-session-move-cross-project §3.3）", () => {
  it("按项目分组：当前项目组最前、当前目录项排除，点击同项目目标移动", async () => {
    storeStub = makeStore([chatTab("chat:s1", "标题A", DIR_A)])
    render(<Workspace />)
    fireEvent.contextMenu(screen.getByText("标题A").closest(".tab") as HTMLElement)
    // 两级菜单：先展开二级（点击父项）
    fireEvent.click(await screen.findByRole("button", { name: "移动到" }))

    await screen.findByText("repo")
    // 当前目录项（DIR_A 主工作区）排除：p1 组 = [b]；p2 组 = [主工作区(DIR_B)]
    // 组序：当前项目组（repo）最前，其余按 openedEntries 左栏行序（other）
    const repo = screen.getByText("repo")
    const other = screen.getByText("other")
    expect(repo.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "b" }))
    const store = storeStub as unknown as { moveSession: ReturnType<typeof vi.fn> }
    expect(store.moveSession).toHaveBeenCalledWith("s1", DIR_B)
  })

  it("二级为滚动容器：.context-menu-submenu 挂载且父项带展开态", async () => {
    storeStub = makeStore([chatTab("chat:s1", "标题A", DIR_A)])
    render(<Workspace />)
    fireEvent.contextMenu(screen.getByText("标题A").closest(".tab") as HTMLElement)
    fireEvent.click(await screen.findByRole("button", { name: "移动到" }))

    const sub = document.querySelector(".context-menu-submenu") as HTMLElement
    expect(sub).not.toBeNull()
    expect(sub.classList.contains("popover")).toBe(true)
    expect((screen.getByRole("button", { name: "移动到" }) as HTMLButtonElement).ariaExpanded).toBe("true")
    // 选目标后整菜单关闭，子菜单随之卸载
    fireEvent.click(screen.getByRole("button", { name: "b" }))
    expect(document.querySelector(".context-menu-submenu")).toBeNull()
  })

  it("hover 父项展开二级，悬停其他一级项收起", async () => {
    storeStub = makeStore([chatTab("chat:s1", "标题A", DIR_A)])
    render(<Workspace />)
    fireEvent.contextMenu(screen.getByText("标题A").closest(".tab") as HTMLElement)
    await screen.findByText("重命名")

    fireEvent.mouseEnter(screen.getByText("移动到").closest(".context-menu-entry") as HTMLElement)
    expect(document.querySelector(".context-menu-submenu")).not.toBeNull()
    fireEvent.mouseEnter(screen.getByText("重命名"))
    expect(document.querySelector(".context-menu-submenu")).toBeNull()
  })

  it("子菜单展开后再次点击父项仍可见（不卡隐藏态，review #1）", async () => {
    storeStub = makeStore([chatTab("chat:s1", "标题A", DIR_A)])
    render(<Workspace />)
    fireEvent.contextMenu(screen.getByText("标题A").closest(".tab") as HTMLElement)
    const parent = await screen.findByRole("button", { name: "移动到" })
    fireEvent.mouseEnter(parent.closest(".context-menu-entry") as HTMLElement)
    expect(document.querySelector(".context-menu-submenu")).not.toBeNull()

    // hover 已展开再点击：不重置定位（moveOpen 未变，effect 不重跑）——
    // 子菜单保持可见（曾复现为 visibility:hidden 卡死态）
    fireEvent.click(parent)
    const sub = document.querySelector(".context-menu-submenu") as HTMLElement
    expect(sub).not.toBeNull()
    expect(sub.style.visibility).not.toBe("hidden")
  })

  it("↑/↓ 全容器遍历：父项 ArrowDown 进入二级目标项", async () => {
    storeStub = makeStore([chatTab("chat:s1", "标题A", DIR_A)])
    render(<Workspace />)
    fireEvent.contextMenu(screen.getByText("标题A").closest(".tab") as HTMLElement)
    const parent = await screen.findByRole("button", { name: "移动到" })
    fireEvent.click(parent)

    // DOM 序：重命名 / Fork / 移动到（父项）/ 二级目标（b、主工作区）
    parent.focus()
    fireEvent.keyDown(parent, { key: "ArrowDown" })
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "b" }))
  })

  it("跨项目目标：他项目组列其主工作区，点击后移动", async () => {
    storeStub = makeStore([chatTab("chat:s1", "标题A", DIR_A)])
    render(<Workspace />)
    fireEvent.contextMenu(screen.getByText("标题A").closest(".tab") as HTMLElement)
    fireEvent.click(await screen.findByRole("button", { name: "移动到" }))

    // 主工作区按钮 = p2 canonical DIR_B（p1 的 DIR_A 主工作区被当前目录排除）
    fireEvent.click(await screen.findByRole("button", { name: "主工作区" }))
    const store = storeStub as unknown as { moveSession: ReturnType<typeof vi.fn> }
    expect(store.moveSession).toHaveBeenCalledWith("s1", DIR_B)
    expect(screen.queryByText("移动到")).toBeNull()
  })

  it("组内目标全被当前目录排除时整组跳过", async () => {
    // 会话目录 = DIR_B：p1 组 = [主工作区(DIR_A)]（worktree b 被排除），
    // p2 组 = [主工作区(DIR_B) 被排除] → 空组不渲染
    storeStub = makeStore([chatTab("chat:s1", "标题A", DIR_B)], DIR_B)
    render(<Workspace />)
    fireEvent.contextMenu(screen.getByText("标题A").closest(".tab") as HTMLElement)
    fireEvent.click(await screen.findByRole("button", { name: "移动到" }))

    await screen.findByText("移动到")
    expect(screen.queryByText("repo")).not.toBeNull()
    expect(screen.queryByText("other")).toBeNull()
  })

  it("源项目未打开（僵尸 Tab）隐藏移动段——与 moveSession 守卫同口径", async () => {
    storeStub = makeStore([chatTab("chat:s1", "标题A", DIR_A)])
    ;(storeStub.findSession as ReturnType<typeof vi.fn>).mockReturnValue(null)
    render(<Workspace />)
    fireEvent.contextMenu(screen.getByText("标题A").closest(".tab") as HTMLElement)

    await screen.findByText("重命名") // 菜单本身照常弹出（重命名/Fork 不受影响）
    expect(screen.queryByText("移动到")).toBeNull()
  })

  it("运行中会话禁用移动目标", async () => {
    storeStub = makeStore([chatTab("chat:s1", "标题A", DIR_A)])
    const store = storeStub as unknown as {
      isSessionActive: ReturnType<typeof vi.fn>
      moveSession: ReturnType<typeof vi.fn>
    }
    store.isSessionActive.mockReturnValue(true)
    render(<Workspace />)
    fireEvent.contextMenu(screen.getByText("标题A").closest(".tab") as HTMLElement)
    fireEvent.click(await screen.findByRole("button", { name: "移动到" }))

    const target = await screen.findByRole("button", { name: "b" })
    expect((target as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(target)
    expect(store.moveSession).not.toHaveBeenCalled()
  })
})