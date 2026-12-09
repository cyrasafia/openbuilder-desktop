/**
 * 后台任务卡交互测试（design-subagent-background D2 2026-10-08 修订）：
 * 走真实 Workspace → ChatView 渲染，覆盖用户实测回归路径——
 * 展开列表 → 点行开详情（互斥替代）→ 关详情：列表**保持展开**（展开态
 * 受控挂 ChatView，卡卸载不丢状态）。
 * 附带：行键盘 Enter 开详情；行内「停止」键盘激活不被行级 keydown 劫持
 * （review：target 守卫，Enter 停止不得变开详情）；全部结束复位展开态
 * （含详情开着任务清零的窗口——复位归 ChatView）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Workspace } from "./workspace"
import { ResizeObserverStub } from "./resize-observer-stub"

vi.mock("../app", () => ({
  useI18n: () => ({
    t: {
      newTab: "新建 Tab",
      untitled: "未命名",
      closeTab: "关闭 Tab",
      close: "关闭",
      renameTab: "重命名",
      overflowTabs: "更多 Tab",
      diffTitle: "Diff",
      guideHint: "输入消息开始",
      guidePlaceholder: "问点什么…",
      send: "发送",
      inputPlaceholder: "输入…",
      forkSession: "Fork",
      commandListLoading: "加载中…",
      attachCmdBlocked: "斜杠命令不支持附件",
      guideTileDiff: "Diff",
      guideTileTerminal: "终端",
      guideTileBrowser: "网页",
      comingSoon: "敬请期待",
      bgTaskTitle: "后台任务",
      bgTaskRunning: "{count} 个运行中",
      bgTaskStop: "停止",
      bgCmdStopDiscardWarning: "停止并丢弃输出",
      bgCmdOutputDiscarded: "命令已停止，输出已丢弃",
      bgCmdOutputGone: "输出不再可用（服务器已重启或过期清理）",
      bgCmdTimedOut: "后台命令超时",
      subagentLoading: "加载中…",
      subagentNoSession: "无会话",
      focusModeEnter: "专注模式",
      focusModeExit: "退回普通模式（Esc）",
      focusPlaceholder: "输入消息…（Enter 换行，发送用按钮）",
    },
    locale: "zh" as const,
  }),
  useStore: () => storeStub,
}))

// 重组件 mock（同 workspace-rename.test.tsx——ChatView 挂载所需，本测试只关心
// 任务卡槽位；SubagentMessageList 留真，详情窗走空态文案）
vi.mock("./terminal-view", () => ({ TerminalView: () => null }))
vi.mock("./model-switcher", () => ({ ModelSwitcherBar: () => null }))
vi.mock("./find-bar", () => ({ FindBar: () => null, useFindRequester: () => ({}) }))
vi.mock("./markdown", () => ({ Markdown: () => null }))
vi.mock("./diff-view", () => ({ DiffView: () => null }))
vi.mock("./browser-tab-view", () => ({ BrowserTabView: () => null }))
vi.mock("./confirm-dialog", () => ({ ConfirmDialog: () => null }))
vi.mock("./code-view", () => ({ CodeView: () => null }))
vi.mock("./pdf-frame-view", () => ({ PdfFrameView: () => null }))
vi.mock("./open-with-dialog", () => ({ OpenWithDialog: () => null }))
/** 拖放接线用例注入的 dragProps（vi.mock 提升需经模块级变量间接引用；
 *  默认空对象 = 不接线，任务卡用例不派发 drag 事件无影响） */
let refDragProps: Record<string, unknown> = {}
let attachDragProps: Record<string, unknown> = {}
vi.mock("./file-ref", () => ({
  FileRefChips: () => null,
  useFileRefInput: () => ({
    chips: null,
    picker: null,
    pickerButton: null,
    dragProps: refDragProps,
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
    picker: null,
    pickerButton: null,
    pasteProps: {},
    fileDragProps: attachDragProps,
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

function makeStore(taskIds: string[]) {
  return {
    openedProjects: [{ id: "p1", directory: DIR_A }],
    tabs: [{ key: "chat:s1", kind: "chat", title: "标题A", directory: DIR_A }],
    activeTab: { key: "chat:s1", kind: "chat", title: "标题A", directory: DIR_A },
    activeTabKey: "chat:s1",
    overlayCount: 0,
    scopeQuery: { directory: DIR_A },
    scopeDisplayName: "a",
    syncBrowserViewVisibility: vi.fn(),
    invalidateBrowserOpenFocusUnless: vi.fn(),
    setActiveTab: vi.fn(),
    pushOverlay: vi.fn(),
    popOverlay: vi.fn(),
    dotStateFor: vi.fn(() => null),
    isBrowserWelcome: vi.fn(() => false),
    chatDraftFor: vi.fn(() => ""),
    setChatDraft: vi.fn(),
    chatEntries: vi.fn(() => []),
    statusOf: vi.fn(() => "idle"),
    runningBackgroundTasks: vi.fn(() =>
      taskIds.map((id) => ({
        kind: "session" as const,
        session: {
          id,
          title: "评审任务",
          agent: "review",
          time: { created: Date.now() },
        },
      })),
    ),
    taskDetailVersion: 0,
    consumeTaskDetailRequest: vi.fn(() => null),
    // 后台 shell（design-shell-background）
    stopBackgroundShell: vi.fn(async () => {}),
    shellDeletedLocally: vi.fn(() => false),
    loadShellOutput: vi.fn(async () => ({ output: "hello\n", cursor: 6, size: 6, truncated: false })),
    loadShellInfo: vi.fn(async () => null),
    findSession: vi.fn((id: string) =>
      taskIds.includes(id) ? { id, title: "评审任务", directory: DIR_A } : null,
    ),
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
    commandsFor: vi.fn(() => []),
    commandsDegraded: false,
    commandsRefreshing: false,
    refreshCommands: vi.fn(async () => {}),
    sendPrompt: vi.fn(async () => ({ ok: true })),
    sendCommand: vi.fn(async () => ({ ok: true })),
    abortSession: vi.fn(async () => {}),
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
  refDragProps = {}
  attachDragProps = {}
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("后台任务卡（展开态跨详情保留 + 键盘路径）", () => {
  it("ChatView 命中 skill：走 sendPrompt + skills 附件（/command 不认 skill，2026-10-12 修复）", async () => {
    storeStub = makeStore([])
    // sendSlash 的注册表目录来源（findSession → directory）；命令表含 skill 条目
    ;(storeStub.findSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: "s1",
      title: "标题A",
      directory: DIR_A,
    })
    ;(storeStub.commandsFor as ReturnType<typeof vi.fn>).mockReturnValue([
      { name: "codeup-mr", source: "skill" },
    ])
    render(<Workspace />)
    const ta = screen.getByPlaceholderText("输入…")
    fireEvent.change(ta, { target: { value: "/codeup-mr 标题" } })
    fireEvent.keyDown(ta, { key: "Enter" })
    await act(async () => {
      await vi.waitFor(() => expect(storeStub.sendPrompt).toHaveBeenCalled())
    })
    // skill 分流：prompt 端点 + skills=[{id}]（text 原始），不碰 /command
    expect(storeStub.sendPrompt).toHaveBeenCalledWith("s1", "/codeup-mr 标题", [], [], [
      { id: "codeup-mr" },
    ])
    expect(storeStub.sendCommand).not.toHaveBeenCalled()
  })

  it("展开 → 点行开详情 → 关详情：列表保持展开（用户实测回归路径）", () => {
    storeStub = makeStore(["child-1"])
    render(<Workspace />)

    // 默认收起：卡头可见、任务行不可见
    expect(screen.getByText("后台任务")).toBeTruthy()
    expect(screen.queryByText("评审任务")).toBeNull()

    // 展开列表
    fireEvent.click(screen.getByText("后台任务"))
    expect(screen.getByText("评审任务")).toBeTruthy()

    // 点行：详情窗替代任务卡
    fireEvent.click(screen.getByText("评审任务"))
    expect(screen.getByRole("region", { name: "评审任务" })).toBeTruthy()
    expect(screen.queryByText("后台任务")).toBeNull()

    // 关闭详情（×）
    fireEvent.click(screen.getByRole("button", { name: "关闭" }))

    // 列表保持展开：卡头与任务行同屏（回归断言——关闭不得回收起态）
    expect(screen.getByText("后台任务")).toBeTruthy()
    expect(screen.getByText("评审任务")).toBeTruthy()
  })

  it("行键盘 Enter 开详情（删「查看」钮后键盘路径保留）", () => {
    storeStub = makeStore(["child-1"])
    render(<Workspace />)
    fireEvent.click(screen.getByText("后台任务"))
    const row = screen.getByText("评审任务").closest("[role='button']") as HTMLElement
    fireEvent.keyDown(row, { key: "Enter" })
    expect(screen.getByRole("region", { name: "评审任务" })).toBeTruthy()
  })

  it("行内「停止」：键盘 Enter 不被行劫持开详情（target 守卫），点击中断子会话", async () => {
    storeStub = makeStore(["child-1"])
    render(<Workspace />)
    fireEvent.click(screen.getByText("后台任务"))
    const stop = screen.getByRole("button", { name: "停止" })
    // 修复前：行级 keydown 对 Enter preventDefault + 开详情——键盘停止变开详情。
    // jsdom 不派发按钮激活 click，这里直接断言 keydown 不开详情（守卫生效）
    fireEvent.keyDown(stop, { key: "Enter" })
    expect(screen.queryByRole("region", { name: "评审任务" })).toBeNull()
    // 点击路径：中断该子会话、详情不开（click stopPropagation）
    fireEvent.click(stop)
    await act(() => {})
    const store = storeStub as unknown as { abortSession: ReturnType<typeof vi.fn> }
    expect(store.abortSession).toHaveBeenCalledWith("child-1")
    expect(screen.queryByRole("region", { name: "评审任务" })).toBeNull()
  })

  it("详情开着任务清零：复位展开态，关详情后新任务卡以收起态出现", () => {
    storeStub = makeStore(["child-1"])
    const { rerender } = render(<Workspace />)
    fireEvent.click(screen.getByText("后台任务"))
    fireEvent.click(screen.getByText("评审任务"))
    expect(screen.getByRole("region", { name: "评审任务" })).toBeTruthy()

    // 详情开着时任务全部完成（卡已卸载，卡内复位 effect 够不着）
    const store = storeStub as unknown as {
      runningBackgroundTasks: ReturnType<typeof vi.fn>
    }
    store.runningBackgroundTasks.mockReturnValue([])
    rerender(<Workspace />)

    // 关详情（任务数 0，槽位随详情关闭整体消失）
    fireEvent.click(screen.getByRole("button", { name: "关闭" }))
    expect(screen.queryByRole("region", { name: "评审任务" })).toBeNull()

    // 同会话再启新任务：新卡必须收起（残留展开态已复位）
    store.runningBackgroundTasks.mockReturnValue([
      {
        kind: "session" as const,
        session: { id: "child-2", title: "新任务", agent: "review", time: { created: Date.now() } },
      },
    ])
    rerender(<Workspace />)
    expect(screen.getByText("后台任务")).toBeTruthy()
    expect(screen.queryByText("新任务")).toBeNull()
  })

  it("专注态记忆（design-focus-mode §3.2b）：切 Tab 再回仍专注、退出清标记", async () => {
    // jsdom 缺 Range 几何 API（CM 选区量测），focus-composer.test 同例 stub
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () => [] as unknown as DOMRectList
    }
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = () =>
        ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect
    }
    // 有状态桩：focus 记忆（内存 Map）+ 草稿（挂载读回路径）——模拟真实 store
    const focusMemo = new Set<string>()
    const drafts = new Map<string, string>()
    const applyFocus = () => {
      storeStub.focusModeFor = vi.fn((k: string) => focusMemo.has(k))
      storeStub.setFocusMode = vi.fn((k: string, on: boolean) => {
        if (on) focusMemo.add(k)
        else focusMemo.delete(k)
      })
      storeStub.chatDraftFor = vi.fn((k: string) => drafts.get(k) ?? "")
      storeStub.setChatDraft = vi.fn((k: string, v: string) => {
        if (v) drafts.set(k, v)
        else drafts.delete(k)
      })
    }
    storeStub = makeStore([])
    applyFocus()
    const { rerender } = render(<Workspace />)
    fireEvent.change(screen.getByPlaceholderText("输入…"), { target: { value: "切走保留" } })
    fireEvent.click(document.querySelector<HTMLButtonElement>(".focus-enter")!)
    expect(document.querySelector(".focus-composer")).not.toBeNull()

    // 切到另一 chat Tab：s1 视图卸载（专注标记与草稿留存 store，§3.2b）
    const t1 = { key: "chat:s1", kind: "chat", title: "A", directory: DIR_A }
    const t2 = { key: "chat:s2", kind: "chat", title: "B", directory: DIR_A }
    storeStub = makeStore([])
    applyFocus()
    storeStub.tabs = [t1, t2]
    storeStub.activeTab = t2
    storeStub.activeTabKey = "chat:s2"
    rerender(<Workspace />)
    expect(document.querySelector(".focus-composer")).toBeNull()

    // 切回 s1：重挂载直接复位专注稳态（无开启动画）+ 草稿承接
    storeStub.activeTab = t1
    storeStub.activeTabKey = "chat:s1"
    rerender(<Workspace />)
    expect(focusMemo.has("s1")).toBe(true)
    expect(document.querySelector(".focus-composer")).not.toBeNull()
    expect(
      document.querySelector<HTMLElement>(".focus-editor-host .cm-content")?.textContent,
    ).toContain("切走保留")

    // Esc 退出 → 面板卸载 + 标记清（再切走回复位是普通模式）
    fireEvent.keyDown(document.querySelector<HTMLElement>(".focus-editor-host .cm-content")!, {
      key: "Escape",
    })
    await waitFor(() => {
      expect(document.querySelector(".focus-composer")).toBeNull()
    })
    expect(focusMemo.has("s1")).toBe(false)
  })
})

describe("后台 shell 任务卡（design-shell-background）", () => {
  function shellStore() {
    const s = makeStore([])
    ;(s.runningBackgroundTasks as unknown as ReturnType<typeof vi.fn>).mockReturnValue([
      {
        kind: "shell" as const,
        shell: {
          id: "sh_1",
          status: "running",
          command: "npm run dev",
          metadata: { sessionID: "s1" },
          time: { started: Date.now() },
        },
        parentSessionID: "s1",
      },
    ])
    return s
  }

  it("shell 任务行：命令 label、停止钮「停止并丢弃输出」title、点击走 stopBackgroundShell", async () => {
    storeStub = shellStore()
    render(<Workspace />)
    fireEvent.click(screen.getByText("后台任务"))
    expect(screen.getByText("npm run dev")).toBeTruthy()
    const stop = screen.getByTitle("停止并丢弃输出")
    fireEvent.click(stop)
    await act(async () => {})
    expect(storeStub.stopBackgroundShell).toHaveBeenCalledWith("s1", "sh_1")
    // 子会话停止通道不被触碰
    expect(storeStub.abortSession).not.toHaveBeenCalled()
  })

  it("点 shell 行开输出窗：等宽输出渲染 + 空态按因二分（本端停止 → 丢弃文案）", async () => {
    storeStub = shellStore()
    render(<Workspace />)
    fireEvent.click(screen.getByText("后台任务"))
    fireEvent.click(screen.getByText("npm run dev"))
    // 输出窗以命令为 aria-label（两段式首拉后渲染输出文本）
    expect(await screen.findByText("hello")).toBeTruthy()
    expect(screen.getByRole("region", { name: "npm run dev" })).toBeTruthy()

    // 关闭后换 404 空态（本端停止过）：Discarded 文案
    fireEvent.click(screen.getByRole("button", { name: "关闭" }))
    ;(storeStub.loadShellOutput as ReturnType<typeof vi.fn>).mockResolvedValue(null)
    ;(storeStub.shellDeletedLocally as ReturnType<typeof vi.fn>).mockReturnValue(true)
    fireEvent.click(screen.getByText("npm run dev"))
    expect(await screen.findByText("命令已停止，输出已丢弃")).toBeTruthy()
  })
})

describe("后台 shell 输出窗（review 修订：phase 竞态 + Gone 空态）", () => {
  function shellStore() {
    const s = makeStore([])
    ;(s.runningBackgroundTasks as unknown as ReturnType<typeof vi.fn>).mockReturnValue([
      {
        kind: "shell" as const,
        shell: {
          id: "sh_1",
          status: "running",
          command: "npm run dev",
          metadata: { sessionID: "s1" },
          time: { started: Date.now() },
        },
        parentSessionID: "s1",
      },
    ])
    return s
  }

  it("info 先回 running、output 后回：phase 不被 done 覆盖（增量轮询可启动）", async () => {
    storeStub = shellStore()
    let release!: (v: { output: string; cursor: number; size: number; truncated: boolean }) => void
    ;(storeStub.loadShellOutput as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    )
    ;(storeStub.loadShellInfo as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "sh_1", status: "running" })
    render(<Workspace />)
    fireEvent.click(screen.getByText("后台任务"))
    fireEvent.click(screen.getByText("npm run dev"))
    // 状态闭包先回 running（spinner 行出现——findBy 自带 act flush，裸
    // vi.waitFor 不触发 React re-render）
    expect(await screen.findByText("加载中…", { selector: ".shell-output-status-text" })).toBeTruthy()
    // 输出闭包后回（release）：输出落地后 running 态保持（修复前：被输出
    // 闭包的 done 覆盖 → spinner 消失）
    await act(async () => {
      release({ output: "hello", cursor: 5, size: 5, truncated: false })
      // macrotask 边界 flush 闭包的全部后续 microtask（applyOutput → setText）
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(await screen.findByText("hello")).toBeTruthy()
    expect(screen.getByText("加载中…", { selector: ".shell-output-status-text" })).toBeTruthy()
  })

  it("404 空态按因二分：非本端停止 → Gone（服务器重启/过期清理）文案", async () => {
    storeStub = shellStore()
    ;(storeStub.loadShellOutput as ReturnType<typeof vi.fn>).mockResolvedValue(null)
    ;(storeStub.shellDeletedLocally as ReturnType<typeof vi.fn>).mockReturnValue(false)
    render(<Workspace />)
    fireEvent.click(screen.getByText("后台任务"))
    fireEvent.click(screen.getByText("npm run dev"))
    expect(await screen.findByText("输出不再可用（服务器已重启或过期清理）")).toBeTruthy()
  })
})

describe("拖放接收面 = 会话视图根（design-file-reference §3.3 修订 2026-12-08）", () => {
  /** 视图根接线用例的 dragProps 间谍（beforeEach 已重置为空对象） */
  function injectDragSpies() {
    const refOver = vi.fn()
    const refDrop = vi.fn()
    const refLeave = vi.fn()
    const attachOver = vi.fn()
    const attachDrop = vi.fn()
    refDragProps = { onDragOver: refOver, onDrop: refDrop, onDragLeave: refLeave }
    attachDragProps = { onDragOver: attachOver, onDrop: attachDrop }
    return { refOver, refDrop, refLeave, attachOver, attachDrop }
  }

  it("消息流区域 dragover/drop 即接线（不再要求拖到输入框附近），composer 内松手冒泡同接点", () => {
    const spies = injectDragSpies()
    storeStub = makeStore([])
    render(<Workspace />)
    const dt = { types: ["application/x-openbuilder-fileref"], getData: () => "" }
    // 悬停/松手在消息流（composer 外）→ 冒泡到 .chat-view 根接线
    const list = document.querySelector(".message-list")!
    fireEvent.dragOver(list, { dataTransfer: dt })
    expect(spies.refOver).toHaveBeenCalledTimes(1)
    fireEvent.drop(list, { dataTransfer: dt })
    expect(spies.refDrop).toHaveBeenCalledTimes(1)
    // 两路 hook 均接线（MIME 过滤在 hook 内部——附件路对同事件同样收到）
    expect(spies.attachOver).toHaveBeenCalledTimes(1)
    expect(spies.attachDrop).toHaveBeenCalledTimes(1)
    // composer 内松手：composer 不再自挂（防嵌套双路双入库），仍经根收到
    const composer = document.querySelector(".composer")!
    fireEvent.drop(composer, { dataTransfer: dt })
    expect(spies.refDrop).toHaveBeenCalledTimes(2)
    expect(spies.attachDrop).toHaveBeenCalledTimes(2)
    // dragleave 同接点
    fireEvent.dragLeave(list, { dataTransfer: dt })
    expect(spies.refLeave).toHaveBeenCalledTimes(1)
  })

  it("专注期视图根不接收（design-focus-mode §6.2）：dragover/drop 早退零效果", () => {
    const spies = injectDragSpies()
    storeStub = makeStore([])
    // 专注态记忆置位 → ChatView focusPhase 初值 "on"（design-focus-mode §3.2b）
    ;(storeStub.focusModeFor as ReturnType<typeof vi.fn>).mockReturnValue(true)
    render(<Workspace />)
    const dt = { types: ["application/x-openbuilder-fileref"], getData: () => "" }
    const root = document.querySelector(".chat-view")!
    // 返回 true = 未被 preventDefault——早退零效果（不接收，交默认行为）
    expect(fireEvent.dragOver(root, { dataTransfer: dt })).toBe(true)
    expect(fireEvent.drop(root, { dataTransfer: dt })).toBe(true)
    expect(spies.refOver).not.toHaveBeenCalled()
    expect(spies.refDrop).not.toHaveBeenCalled()
    expect(spies.attachOver).not.toHaveBeenCalled()
    expect(spies.attachDrop).not.toHaveBeenCalled()
  })
})
