/**
 * 引导页快捷键测试（design-keyboard-shortcuts §1，2026-09-06 增）：
 * Ctrl+1/2/3 开 diff/终端/网页 Tab（与磁贴点击同路径同禁用态），监听随引导页
 * 挂载/卸载（仅引导页生效）；Ctrl 按住期间磁贴显示数字角标，禁用磁贴不显示。
 * 角标跟踪是模块级单例（ctrl-held.ts）——Ctrl 按住期间挂载（Ctrl+T 开引导页
 * 场景）初始态照常显示。
 * 引导页斜杠命令测试（design-slash-command 2026-09-08 修订）：输入 / 出菜单
 * （按需拉取 + 前缀过滤 + Enter 补全/Esc 关闭），发送命中命令走 sendCommand、
 * 未注册按字面 prompt、发送前强制重拉。
 */
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Workspace } from "./workspace"
import { ResizeObserverStub } from "./resize-observer-stub"

vi.mock("../app", () => ({
  useI18n: () => ({
    t: {
      newTab: "新建 Tab",
      guideHint: "输入消息开始",
      guidePlaceholder: "问点什么…",
      send: "发送",
      untitled: "未命名",
      archivedSessions: "已归档会话",
      loadMore: "加载更多",
      diffTitle: "Diff",
      openTerminal: "终端",
      openBrowser: "网页",
      comingSoon: "敬请期待",
      closeTab: "关闭",
      renameTab: "重命名",
      forkSession: "Fork",
      commandListLoading: "加载中…",
      attachCmdBlocked: "斜杠命令不支持附件",
      workspaceBrokenBlocked: "工作区已损坏（git 元数据丢失）——请在左栏删除该工作区后重建",
      inputPlaceholder: "输入…",
      focusModeEnter: "专注模式",
      focusModeExit: "退回普通模式（Esc）",
      focusPlaceholder: "输入消息…（Enter 换行，发送用按钮）",
    },
    locale: "zh" as const,
  }),
  useStore: () => storeStub,
}))
// 引导页 composer 的重组件 mock 掉（本测试只关心磁贴快捷键/角标）
vi.mock("./model-switcher", () => ({ ModelSwitcherBar: () => null }))
/** 拖放接线用例注入的 dragProps（vi.mock 提升需经模块级变量间接引用；
 *  默认空对象 = 不接线，磁贴/斜杠用例不派发 drag 事件无影响） */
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
    pickerButton: null,
    pasteProps: {},
    fileDragProps: attachDragProps,
    notify: () => {},
  }),
  userImageParts: () => [],
}))

/** 测试内动态替换的 store 桩（vi.mock 提升导致闭包需经变量间接） */
let storeStub: Record<string, unknown>

/** 斜杠用例的命令注册表（makeStore 覆盖 commandsFor 可变；source 标记
 *  skill 分流——listCommands 合并 /api/skill 时写入，rest-client 契约） */
let guideCommands: Array<{ name: string; description?: string; source?: string }>

function makeStore(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    openedProjects: [{ id: "p1", directory: "/repo/a" }],
    tabs: [],
    activeTab: null,
    activeTabKey: null,
    overlayCount: 0,
    scopeQuery: { directory: "/repo/a" },
    syncBrowserViewVisibility: vi.fn(),
    invalidateBrowserOpenFocusUnless: vi.fn(),
    getActiveClient: vi.fn(() => ({})),
    guideDraftFor: vi.fn(() => ""),
    setGuideDraft: vi.fn(),
    archivedSessions: [],
    scopeDisplayName: "a",
    fileRefsFor: vi.fn(() => []),
    attachmentsFor: vi.fn(() => []),
    addFileRef: vi.fn(),
    addAttachments: vi.fn(),
    clearFileRefs: vi.fn(),
    clearAttachments: vi.fn(),
    createSession: vi.fn(),
    // 空壳闸门（design-worktree-shell-rescue §2.1）：默认健康（不拦发送）
    isWorkspaceBroken: vi.fn(() => false),
    sendPrompt: vi.fn(async () => ({ ok: true })),
    sendCommand: vi.fn(async () => ({ ok: true })),
    seedChatDraft: vi.fn(),
    openChatTab: vi.fn(),
    openDiffTab: vi.fn(),
    openTerminalTab: vi.fn(async () => true),
    openNewBrowserTab: vi.fn(async () => true),
    activeProfile: { name: "local" },
    commandsFor: vi.fn(() => guideCommands),
    refreshCommands: vi.fn(async () => {}),
    commandsDegraded: false,
    commandsRefreshing: false,
    // ChatView 挂载所需（专注态记忆用例切激活 chat Tab，bg-task 测试同源字段）
    dotStateFor: vi.fn(() => null),
    isBrowserWelcome: vi.fn(() => false),
    setActiveTab: vi.fn(),
    sessionPages: new Map(),
    chatDraftFor: vi.fn(() => ""),
    setChatDraft: vi.fn(),
    chatEntries: vi.fn(() => []),
    statusOf: vi.fn(() => "idle"),
    runningBackgroundTasks: vi.fn(() => []),
    taskDetailVersion: 0,
    consumeTaskDetailRequest: vi.fn(() => null),
    findSession: vi.fn(() => null),
    chatScrollFor: vi.fn(() => null),
    setChatScroll: vi.fn(),
    canLoadEarlier: vi.fn(() => false),
    loadEarlierMessages: vi.fn(),
    loadSessionMessages: vi.fn(),
    revertDraftVersion: 0,
    takeRevertDraft: vi.fn(() => null),
    abortSession: vi.fn(async () => {}),
    pendingPermissions: new Map(),
    childPermissionFor: vi.fn(() => null),
    questionsForSession: vi.fn(() => []),
    childQuestionsFor: vi.fn(() => []),
    // 专注态记忆（design-focus-mode §3.2b）
    focusModeFor: vi.fn(() => false),
    setFocusMode: vi.fn(),
    ...overrides,
  }
}

/** platform 可变（browser shim 用例切 "browser" 验证禁用态） */
let platform = "linux"

/** 原生 window 派发需包 act，角标断言前 React 状态才会 flush */
function press(init: KeyboardEventInit): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", { cancelable: true, ...init })
  act(() => {
    window.dispatchEvent(ev)
  })
  return ev
}

function releaseCtrl() {
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Control" }))
  })
}

function blurWindow() {
  act(() => {
    window.dispatchEvent(new Event("blur"))
  })
}

function badges(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".btn-tile-badge"))
}

beforeEach(() => {
  storeStub = makeStore()
  guideCommands = []
  refDragProps = {}
  attachDragProps = {}
  platform = "linux"
  // CommandHints 选中行跟随 scrollIntoView（jsdom 未实现，file-view.test 同例）
  Element.prototype.scrollIntoView = vi.fn()
  // Tab 条溢出布局的容器测宽（jsdom 缺失 ResizeObserver，同 file-panel 惯例；
  // 不 fire = 宽度 0 = 视为无限容量，引导页用例无溢出切片）
  vi.stubGlobal("ResizeObserver", ResizeObserverStub)
  ResizeObserverStub.reset()
  const cur = (window as unknown as { desktop?: Record<string, unknown> }).desktop
  ;(window as unknown as { desktop: unknown }).desktop = {
    ...(cur ?? {}),
    get platform() {
      return platform
    },
  }
})

// 角标跟踪是模块级单例：用例间残留（如按住未松）会让后续断言角标缺席的用例
// 假失败——afterEach 归零（native 派发需包 act）
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Control" }))
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta" }))
    window.dispatchEvent(new Event("blur"))
  })
})

describe("引导页快捷键（design-keyboard-shortcuts §1，2026-09-06 增）", () => {
  it("Ctrl+1/2/3 分别开 diff/终端/网页 Tab（preventDefault）", () => {
    render(<Workspace />)
    const ev1 = press({ key: "1", code: "Digit1", ctrlKey: true })
    expect(ev1.defaultPrevented).toBe(true)
    expect(storeStub.openDiffTab).toHaveBeenCalledTimes(1)
    const ev2 = press({ key: "2", code: "Digit2", ctrlKey: true })
    expect(ev2.defaultPrevented).toBe(true)
    expect(storeStub.openTerminalTab).toHaveBeenCalledTimes(1)
    const ev3 = press({ key: "3", code: "Digit3", ctrlKey: true })
    expect(ev3.defaultPrevented).toBe(true)
    expect(storeStub.openNewBrowserTab).toHaveBeenCalledTimes(1)
  })

  it("Shift/Alt 组合与按住重复不触发", () => {
    render(<Workspace />)
    const evs = [
      press({ key: "1", code: "Digit1", ctrlKey: true, shiftKey: true }),
      press({ key: "2", code: "Digit2", ctrlKey: true, altKey: true }),
      press({ key: "3", code: "Digit3", ctrlKey: true, repeat: true }),
    ]
    expect(evs.every((ev) => !ev.defaultPrevented)).toBe(true)
    expect(storeStub.openDiffTab).not.toHaveBeenCalled()
    expect(storeStub.openTerminalTab).not.toHaveBeenCalled()
    expect(storeStub.openNewBrowserTab).not.toHaveBeenCalled()
  })

  it("无激活 profile：Ctrl+2/3 不动作（同磁贴禁用态），Ctrl+1 照常", () => {
    storeStub = makeStore({ activeProfile: null })
    render(<Workspace />)
    press({ key: "1", code: "Digit1", ctrlKey: true })
    press({ key: "2", code: "Digit2", ctrlKey: true })
    press({ key: "3", code: "Digit3", ctrlKey: true })
    expect(storeStub.openDiffTab).toHaveBeenCalledTimes(1)
    expect(storeStub.openTerminalTab).not.toHaveBeenCalled()
    expect(storeStub.openNewBrowserTab).not.toHaveBeenCalled()
  })

  it("browser 平台（无 Electron）：Ctrl+3 不动作", () => {
    platform = "browser"
    render(<Workspace />)
    press({ key: "3", code: "Digit3", ctrlKey: true })
    expect(storeStub.openNewBrowserTab).not.toHaveBeenCalled()
  })

  it("Ctrl 按住显示数字角标，松开消失", () => {
    render(<Workspace />)
    press({ key: "Control", ctrlKey: true })
    expect(badges().map((el) => el.textContent)).toEqual(["1", "2", "3"])
    releaseCtrl()
    expect(badges()).toHaveLength(0)
  })

  it("Ctrl 按住期间挂载（Ctrl+T 开引导页场景）角标照常显示（2026-09-06 修复）", () => {
    // Ctrl+T：keydown 先于引导页挂载发生——按住 Ctrl 期间组件才挂载，
    // 组件内监听拿不到初始态（修复前角标不显示，靠 ctrl-held 单例跟踪）
    press({ key: "Control", ctrlKey: true })
    render(<Workspace />)
    expect(badges().map((el) => el.textContent)).toEqual(["1", "2", "3"])
    releaseCtrl()
    expect(badges()).toHaveLength(0)
  })

  it("窗口失焦清角标（失焦后 keyup 不再派发）", () => {
    render(<Workspace />)
    press({ key: "Control", ctrlKey: true })
    expect(badges()).toHaveLength(3)
    blurWindow()
    expect(badges()).toHaveLength(0)
  })

  it("禁用磁贴不显示角标（无 profile 时仅 diff 角标）", () => {
    storeStub = makeStore({ activeProfile: null })
    render(<Workspace />)
    press({ key: "Control", ctrlKey: true })
    expect(badges().map((el) => el.textContent)).toEqual(["1"])
  })

  it("卸载后不再监听（仅引导页生效）", () => {
    const { unmount } = render(<Workspace />)
    unmount()
    press({ key: "1", code: "Digit1", ctrlKey: true })
    expect(storeStub.openDiffTab).not.toHaveBeenCalled()
  })
})

describe("引导页斜杠命令（design-slash-command 2026-09-08 修订）", () => {
  /** 引导页输入框（autoFocus 的 textarea） */
  function guideTextarea(): HTMLTextAreaElement {
    const el = document.querySelector<HTMLTextAreaElement>(".guide-composer textarea")
    if (!el) throw new Error("guide textarea not found")
    return el
  }

  /** 键入文本（change 事件走 React 受控更新） */
  function type(text: string) {
    const el = guideTextarea()
    act(() => {
      fireEvent.change(el, { target: { value: text } })
    })
  }

  /** 菜单行文本（/name + description 拼接，无菜单返回 []） */
  function menuRows(): string[] {
    return Array.from(document.querySelectorAll<HTMLButtonElement>(".command-row")).map(
      (el) => el.textContent ?? "",
    )
  }

  /** 按下引导页输入框键（keydown 派发） */
  function key(k: string, init: KeyboardEventInit = {}) {
    const el = guideTextarea()
    const ev = new KeyboardEvent("keydown", { key: k, cancelable: true, bubbles: true, ...init })
    act(() => {
      el.dispatchEvent(ev)
    })
    return ev
  }

  /** 建会话桩（发送路径依赖） */
  function sessionStub() {
    return { id: "s1", directory: "/repo/a", title: "", time: { created: "", updated: "" } }
  }

  it("空壳阻断（design-worktree-shell-rescue §2.1）：常驻红字（attach-error 标准错误样式）+ 发送置灰，Enter 不建会话", async () => {
    const created = vi.fn()
    storeStub = makeStore({ isWorkspaceBroken: () => true, createSession: created })
    render(<Workspace />)
    type("hello")
    // 常驻红字：错误源同寿命（登记在即显示），非 4 秒 notice
    expect(document.querySelector(".form-note.attach-error")?.textContent).toContain(
      "工作区已损坏",
    )
    // 发送按钮置灰（与 tooLarge 占位同式）
    const btn = Array.from(document.querySelectorAll<HTMLButtonElement>("button.btn-primary")).find(
      (b) => b.textContent === "发送",
    )
    expect(btn?.disabled).toBe(true)
    // Enter 亦不建会话（闸门 UI 层；store.createSession 另有静默双保险）
    key("Enter")
    await new Promise((r) => setTimeout(r, 0))
    expect(created).not.toHaveBeenCalled()
  })

  it("输入 / 触发按需拉取并展示菜单（前缀过滤）", () => {
    guideCommands = [
      { name: "review", description: "评审" },
      { name: "init", description: "初始化" },
    ]
    render(<Workspace />)
    type("/")
    expect(storeStub.refreshCommands).toHaveBeenCalledWith("/repo/a")
    expect(menuRows()).toEqual(["/review评审", "/init初始化"])
    type("/rev")
    expect(menuRows()).toEqual(["/review评审"])
  })

  it("Enter 补全选中命令（菜单开时不发送），补全后菜单关闭", () => {
    guideCommands = [{ name: "review" }]
    render(<Workspace />)
    type("/rev")
    const ev = key("Enter")
    expect(ev.defaultPrevented).toBe(true)
    expect(guideTextarea().value).toBe("/review ")
    expect(menuRows()).toHaveLength(0)
    expect(storeStub.createSession).not.toHaveBeenCalled()
  })

  it("↑/↓ 循环移动选中，Tab 同补全，Esc 关闭菜单（改草稿重开）", () => {
    guideCommands = [{ name: "review" }, { name: "init" }]
    render(<Workspace />)
    type("/")
    key("ArrowDown")
    key("ArrowDown")
    // 两项循环：↓ → 第二项，↓ → 回第一项
    expect(
      document.querySelectorAll(".command-row")[0].classList.contains("selected"),
    ).toBe(true)
    key("ArrowUp")
    expect(
      document.querySelectorAll(".command-row")[1].classList.contains("selected"),
    ).toBe(true)
    key("Tab")
    expect(guideTextarea().value).toBe("/init ")
    expect(menuRows()).toHaveLength(0)
    // Esc 关闭后改草稿重开
    type("/")
    key("Escape")
    expect(menuRows()).toHaveLength(0)
    type("/i")
    expect(menuRows()).toHaveLength(1)
  })

  it("发送命中命令：建会话 → 发送前强制重拉 → sendCommand（含参数）", async () => {
    guideCommands = [{ name: "review" }]
    const session = sessionStub()
    ;(storeStub.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(session)
    ;(storeStub.sendCommand as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true })
    render(<Workspace />)
    type("/review --help")
    // 菜单模式外（含空白）直接 Enter 发送
    key("Enter")
    await act(async () => {
      await vi.waitFor(() => expect(storeStub.sendCommand).toHaveBeenCalled())
    })
    expect(storeStub.createSession).toHaveBeenCalledWith({ openTab: false })
    // 发送前强制重拉（决策 3）：直接键入完整命令（未经菜单模式）时发送路径
    // 拉取是唯一一次；先经菜单再补参数发送则是第二次（store 侧 in-flight 共享
    // 语义此处不重复断言，app-store 已覆盖）
    expect(storeStub.refreshCommands).toHaveBeenCalledWith("/repo/a")
    expect(storeStub.sendCommand).toHaveBeenCalledWith("s1", "review", "--help", [], [])
    expect(storeStub.sendPrompt).not.toHaveBeenCalled()
  })

  it("先经菜单（按需拉取过）再发送：发送前仍强制重拉（in-flight 等待语义入口）", async () => {
    guideCommands = [{ name: "review" }]
    const session = sessionStub()
    ;(storeStub.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(session)
    ;(storeStub.sendCommand as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true })
    render(<Workspace />)
    type("/rev")
    expect(storeStub.refreshCommands).toHaveBeenCalledTimes(1) // 菜单按需拉取
    key("Enter") // 补全为 /review （菜单开时 Enter = 补全不发送）
    expect(guideTextarea().value).toBe("/review ")
    type("/review --help")
    key("Enter") // 菜单关（含空白）后 Enter = 发送
    await act(async () => {
      await vi.waitFor(() => expect(storeStub.sendCommand).toHaveBeenCalled())
    })
    // 发送前强制重拉：菜单拉取之外发送路径再拉一次
    expect((storeStub.refreshCommands as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(storeStub.sendCommand).toHaveBeenCalledWith("s1", "review", "--help", [], [])
  })

  it("发送未注册 /xxx：按字面 prompt 发送（决策 4 降级）", async () => {
    guideCommands = [{ name: "review" }]
    const session = sessionStub()
    ;(storeStub.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(session)
    render(<Workspace />)
    type("/不存在")
    key("Enter")
    await act(async () => {
      await vi.waitFor(() => expect(storeStub.sendPrompt).toHaveBeenCalled())
    })
    expect(storeStub.sendCommand).not.toHaveBeenCalled()
    expect(storeStub.sendPrompt).toHaveBeenCalledWith("s1", "/不存在", [], [])
  })

  it("命中命令不等 sendCommand 响应即开 Tab（同步长端点，2026-09-11 修复）", async () => {
    guideCommands = [{ name: "review" }]
    const session = sessionStub()
    ;(storeStub.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(session)
    // 悬挂的 command 响应（同步端点分钟级在途的等价物）：Tab 必须先开
    let resolveCmd!: (v: { ok: boolean }) => void
    const pending = new Promise<{ ok: boolean }>((r) => {
      resolveCmd = r
    })
    ;(storeStub.sendCommand as ReturnType<typeof vi.fn>).mockReturnValue(pending)
    render(<Workspace />)
    type("/review --help")
    key("Enter")
    // 响应在途即已落地：开 Tab + 清引导页草稿（store 侧显式清；lastCalled——
    // 挂载草稿同步 effect 与键入都会写 setGuideDraft，非 last 断言恒真）
    await act(async () => {
      await vi.waitFor(() => expect(storeStub.openChatTab).toHaveBeenCalled())
    })
    expect(storeStub.sendCommand).toHaveBeenCalledWith("s1", "review", "--help", [], [])
    expect(storeStub.openChatTab).toHaveBeenCalledWith(session)
    expect(storeStub.setGuideDraft).toHaveBeenLastCalledWith("/repo/a", "")
    expect(storeStub.clearFileRefs).toHaveBeenCalledWith("/repo/a")
    expect(storeStub.clearAttachments).toHaveBeenCalledWith("/repo/a")
    // 响应成功到达：无回填
    await act(async () => {
      resolveCmd({ ok: true })
      await pending
    })
    expect(storeStub.seedChatDraft).not.toHaveBeenCalled()
  })

  it("命令分发失败：文本/引用/附件回填进新会话（seedChatDraft + 重键，同 ChatView 失败回填语义）", async () => {
    // 附件 + 命中命令本会被引导页守卫拦下——用「守卫时未注册、发送时已注册」的
    // 注册表竞态构造 dispatch 携带附件的路径（两次 refreshCommands 间命令出现）
    let refreshCalls = 0
    ;(storeStub.refreshCommands as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      refreshCalls++
      guideCommands = refreshCalls >= 2 ? [{ name: "review" }] : []
    })
    const session = sessionStub()
    const ref = { absolute: "/repo/a/src/a.ts", display: "src/a.ts" }
    const attach = {
      id: "a1",
      mime: "image/png",
      filename: "x.png",
      dataUrl: "data:image/png;base64,AAAA",
    }
    ;(storeStub.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(session)
    ;(storeStub.sendCommand as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false })
    ;(storeStub.fileRefsFor as ReturnType<typeof vi.fn>).mockReturnValue([ref])
    ;(storeStub.attachmentsFor as ReturnType<typeof vi.fn>).mockReturnValue([attach])
    render(<Workspace />)
    type("/review --help")
    key("Enter")
    await act(async () => {
      await vi.waitFor(() => expect(storeStub.seedChatDraft).toHaveBeenCalled())
    })
    // Tab 已开（分发即落地），失败仅回填新会话：文本 + 引用/附件重键到 sessionID
    expect(storeStub.openChatTab).toHaveBeenCalledWith(session)
    expect(storeStub.seedChatDraft).toHaveBeenCalledWith("s1", "/review --help")
    expect(storeStub.addFileRef).toHaveBeenCalledWith("s1", ref)
    expect(storeStub.addAttachments).toHaveBeenCalledWith("s1", [attach])
  })

  it("附件守卫在途连按 Enter 不再入：只建一个会话、只发一次（review 修复回归）", async () => {
    const session = sessionStub()
    ;(storeStub.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(session)
    ;(storeStub.sendPrompt as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true })
    ;(storeStub.attachmentsFor as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "a1", mime: "image/png", filename: "x.png", dataUrl: "data:image/png;base64,AAAA" },
    ])
    // 守卫的 refreshCommands 悬挂一个宏任务：两次同步 Enter 都落在 await 窗口内
    //（修复前 sending 仍是 state false，第二次会并发走到 createSession）
    ;(storeStub.refreshCommands as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise<void>((r) => setTimeout(r, 0)),
    )
    render(<Workspace />)
    type("/不存在")
    key("Enter")
    key("Enter")
    await act(async () => {
      await vi.waitFor(() => expect(storeStub.sendPrompt).toHaveBeenCalled())
    })
    expect(storeStub.createSession).toHaveBeenCalledTimes(1)
    expect(storeStub.sendPrompt).toHaveBeenCalledTimes(1)
    expect(storeStub.openChatTab).toHaveBeenCalledTimes(1)
  })

  it("纯附件 + 非命令 /xxx 不拦，字面发送合法（守卫只在命中时拦）", async () => {
    guideCommands = [{ name: "review" }]
    const session = sessionStub()
    ;(storeStub.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(session)
    ;(storeStub.sendPrompt as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true })
    ;(storeStub.attachmentsFor as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "a1", mime: "image/png", filename: "x.png", dataUrl: "data:image/png;base64,AAAA" },
    ])
    render(<Workspace />)
    type("/不存在")
    key("Enter")
    await act(async () => {
      await vi.waitFor(() => expect(storeStub.sendPrompt).toHaveBeenCalled())
    })
    // 命中命令 + 附件的阻断路径（attachCmdBlocked 提示）在 ChatView 同构，
    // 此处只验非命令字面发送不拦
    expect(storeStub.sendCommand).not.toHaveBeenCalled()
  })

  it("命中 skill：走 sendPrompt + skills 附件（/command 不认 skill，2026-10-12 修复）", async () => {
    guideCommands = [{ name: "codeup-mr", source: "skill" }]
    const session = sessionStub()
    ;(storeStub.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(session)
    ;(storeStub.sendPrompt as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true })
    render(<Workspace />)
    type("/codeup-mr 标题")
    key("Enter")
    await act(async () => {
      await vi.waitFor(() => expect(storeStub.sendPrompt).toHaveBeenCalled())
    })
    // skill 分流：prompt 端点 + skills=[{id}]（text 原始文本），不碰 /command
    expect(storeStub.sendPrompt).toHaveBeenCalledWith("s1", "/codeup-mr 标题", [], [], [
      { id: "codeup-mr" },
    ])
    expect(storeStub.sendCommand).not.toHaveBeenCalled()
  })

  it("skill + 附件：守卫放行（prompt 契约附件已验证），非 skill 命中仍拦", async () => {
    guideCommands = [
      { name: "review" },
      { name: "codeup-mr", source: "skill" },
    ]
    const session = sessionStub()
    ;(storeStub.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(session)
    ;(storeStub.sendPrompt as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true })
    const attach = { id: "a1", mime: "image/png", filename: "x.png", dataUrl: "data:image/png;base64,AAAA" }
    ;(storeStub.attachmentsFor as ReturnType<typeof vi.fn>).mockReturnValue([attach])
    render(<Workspace />)
    // skill 命中 + 附件：放行发送（附件随 prompt files 消费）；带参数绕开
    // 菜单补全模式（决策 7：无空白草稿 Enter = 补全不发送）
    type("/codeup-mr 备注")
    key("Enter")
    await act(async () => {
      await vi.waitFor(() => expect(storeStub.sendPrompt).toHaveBeenCalled())
    })
    expect(storeStub.sendPrompt).toHaveBeenCalledWith("s1", "/codeup-mr 备注", [], [attach], [
      { id: "codeup-mr" },
    ])
    expect(storeStub.sendCommand).not.toHaveBeenCalled()
  })

  it("普通 command 命中 + 附件仍拦（守卫只对 skill 放行）", async () => {
    guideCommands = [{ name: "review" }]
    const session = sessionStub()
    ;(storeStub.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(session)
    ;(storeStub.attachmentsFor as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "a1", mime: "image/png", filename: "x.png", dataUrl: "data:image/png;base64,AAAA" },
    ])
    render(<Workspace />)
    type("/review --help")
    key("Enter")
    // 守卫拦下：不建会话、不发送（attachCmdBlocked 提示通道在 ChatView 同构覆盖）
    await act(async () => {
      await vi.waitFor(() => expect(storeStub.refreshCommands).toHaveBeenCalled())
    })
    expect(storeStub.createSession).not.toHaveBeenCalled()
    expect(storeStub.sendCommand).not.toHaveBeenCalled()
    expect(storeStub.sendPrompt).not.toHaveBeenCalled()
  })
})

/**
 * 专注模式集成（design-focus-mode，2026-10-18 增；同日交互改版随改）：入口
 * 点击 → 面板挂载 + 视图根抑制类（§6.2/§6.3）+ CM 承接草稿（§5 状态单源）；
 * Esc 退出 → 面板卸载、抑制类移除、草稿保留；专注态记忆（§3.2b）切走再回
 * 复位仍专注。jsdom 无布局 → FLIP 分支跳过、相位回调走 300ms 兜底（waitFor
 * 真实定时器）；Range 几何 API 缺失由 stub 补（CM 选区量测，focus-composer.test
 * 同例）。ChatView 的卡片闸门（focusPhase !== "on"）无 ChatView 级渲染 harness，
 * 留联调（场景表 #15/#21）。
 */
describe("专注模式（design-focus-mode）", () => {
  beforeEach(() => {
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () => [] as unknown as DOMRectList
    }
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = () =>
        ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect
    }
    // 记忆用例会挂载 ChatView（切激活 chat Tab）：jsdom 缺 scrollTo（bg-task 同例）
    Element.prototype.scrollTo = Element.prototype.scrollTo ?? (() => {})
  })

  it("入口点击 → 面板挂载 + 根抑制类 + CM 承接草稿", () => {
    render(<Workspace />)
    const ta = document.querySelector<HTMLTextAreaElement>(".composer-input textarea")
    expect(ta).not.toBeNull()
    fireEvent.change(ta!, { target: { value: "# 草稿标题" } })
    fireEvent.click(document.querySelector<HTMLButtonElement>(".focus-enter")!)
    expect(document.querySelector(".focus-composer")).not.toBeNull()
    const root = document.querySelector(".guide-view")
    expect(root?.classList.contains("focus-suppressing")).toBe(true)
    const cm = document.querySelector<HTMLElement>(".focus-editor-host .cm-content")
    expect(cm?.textContent).toContain("草稿标题")
  })

  it("Esc 退出 → 面板卸载、抑制类移除、草稿保留", async () => {
    render(<Workspace />)
    const ta = document.querySelector<HTMLTextAreaElement>(".composer-input textarea")
    fireEvent.change(ta!, { target: { value: "保留我" } })
    fireEvent.click(document.querySelector<HTMLButtonElement>(".focus-enter")!)
    fireEvent.keyDown(document.querySelector<HTMLElement>(".focus-editor-host .cm-content")!, {
      key: "Escape",
    })
    // closing 相位 300ms 兜底定时器 → onClosed → 卸载（真实定时器等待）
    await waitFor(() => {
      expect(document.querySelector(".focus-composer")).toBeNull()
    })
    expect(document.querySelector(".guide-view")?.classList.contains("focus-suppressing")).toBe(
      false,
    )
    const taAfter = document.querySelector<HTMLTextAreaElement>(".composer-input textarea")
    expect(taAfter?.value).toBe("保留我")
  })

  it("专注模式 Enter 换行不发送（D4，走 CM keymap）", () => {
    render(<Workspace />)
    fireEvent.change(document.querySelector<HTMLTextAreaElement>(".composer-input textarea")!, {
      target: { value: "abc" },
    })
    fireEvent.click(document.querySelector<HTMLButtonElement>(".focus-enter")!)
    const cm = document.querySelector<HTMLElement>(".focus-editor-host .cm-content")!
    fireEvent.keyDown(cm, { key: "Enter" })
    // onChange 回流 draft：textarea 同步为含换行文本；无发送调用
    expect(
      document.querySelector<HTMLTextAreaElement>(".composer-input textarea")?.value,
    ).toContain("\n")
    expect(storeStub.sendPrompt).not.toHaveBeenCalled()
    expect(storeStub.createSession).not.toHaveBeenCalled()
  })

  it("专注模式复用原发送按钮（§3.2 变形语义）：面板内无发送钮，点底部发送行发送并退回", async () => {
    // 有状态 focus 桩（断言发送后退回清标记）；createSession 返回会话供 settle
    const focusMemo = new Set<string>()
    storeStub = makeStore({
      focusModeFor: vi.fn((k: string) => focusMemo.has(k)),
      setFocusMode: vi.fn((k: string, on: boolean) => {
        if (on) focusMemo.add(k)
        else focusMemo.delete(k)
      }),
      createSession: vi.fn(async () => ({ id: "s1", title: "T", directory: "/repo/a" })),
    })
    render(<Workspace />)
    fireEvent.change(document.querySelector<HTMLTextAreaElement>(".composer-input textarea")!, {
      target: { value: "专注内发送" },
    })
    fireEvent.click(document.querySelector<HTMLButtonElement>(".focus-enter")!)
    // 面板内无发送按钮（发送不进面板）；底部专注发送行挂载（§3.2 五轮）
    expect(document.querySelector(".focus-composer .btn-primary")).toBeNull()
    expect(document.querySelector(".focus-sendbar")).not.toBeNull()

    // 底部发送行的发送钮（renderSendRow 单一来源，与原行同条件/分流）：
    // 走 sendFromFocus
    const send = document.querySelector<HTMLButtonElement>(".focus-sendbar .btn-primary")!
    expect(send.disabled).toBe(false)
    fireEvent.click(send)

    await waitFor(() => expect(storeStub.createSession).toHaveBeenCalledTimes(1))
    expect(storeStub.sendPrompt).toHaveBeenCalledWith(
      "s1",
      "专注内发送",
      expect.anything(),
      expect.anything(),
    )
    // 发送后无条件退回普通模式（D7）：closing 兜底定时器后面板/发送行卸载 + 标记清
    await waitFor(() => {
      expect(document.querySelector(".focus-composer")).toBeNull()
    })
    expect(document.querySelector(".focus-sendbar")).toBeNull()
    expect(focusMemo.has("/repo/a")).toBe(false)
  })

  /** 元素级 rect stub 共享 helper（jsdom 无布局）：给指定 top/bottom 造全 0 宽高 rect */
  function stubRect(edge: { top?: number; bottom?: number }): DOMRect {
    return {
      width: 0,
      height: 0,
      top: edge.top ?? 0,
      left: 0,
      right: 0,
      bottom: edge.bottom ?? 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as unknown as DOMRect
  }

  it("底缘实测落点（§3.2 五轮）：面板 inline bottom = 视图底 − 发送行上缘 + 6", () => {
    // 元素级 rect stub：guide-view 底 600 / focus-sendbar 上缘 564 → inset 42
    // （564 = 600 − 8 底 padding − 28 钮高）。其余元素（面板自身 FLIP 量测/
    // CM 内部）回落原生（jsdom 全 0——FLIP 分支自动跳过，同本 describe 口径）
    const orig = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const cls = (this as HTMLElement).classList
      if (cls?.contains("guide-view")) return stubRect({ bottom: 600 })
      if (cls?.contains("focus-sendbar")) return stubRect({ top: 564, bottom: 592 })
      return orig.call(this)
    }
    try {
      render(<Workspace />)
      fireEvent.click(document.querySelector<HTMLButtonElement>(".focus-enter")!)
      const panel = document.querySelector<HTMLElement>(".focus-composer")!
      expect(panel.style.bottom).toBe("42px")
    } finally {
      Element.prototype.getBoundingClientRect = orig
    }
  })

  it("底缘不随输入盒动（§3.2 五轮）：chips 增删推动输入盒，面板底缘锚发送行不变", () => {
    const orig = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const cls = (this as HTMLElement).classList
      if (cls?.contains("guide-view")) return stubRect({ bottom: 600 })
      if (cls?.contains("focus-sendbar")) return stubRect({ top: 564, bottom: 592 })
      return orig.call(this)
    }
    try {
      const { rerender } = render(<Workspace />)
      fireEvent.click(document.querySelector<HTMLButtonElement>(".focus-enter")!)
      expect(document.querySelector<HTMLElement>(".focus-composer")!.style.bottom).toBe("42px")

      // 专注期右键加引用 chip（直写 store，生效但不可见 §6.2）：输入盒被推动，
      // 但面板底缘锚 .focus-sendbar（视图底部流内行，不随内容动）——保持 42px
      storeStub.fileRefsFor = vi.fn(() => [{ path: "/a.ts", tooLarge: false }])
      rerender(<Workspace />)
      expect(document.querySelector<HTMLElement>(".focus-composer")!.style.bottom).toBe("42px")
    } finally {
      Element.prototype.getBoundingClientRect = orig
    }
  })

  it("专注态记忆（§3.2b）：切走（激活 chat Tab）再回引导页，复位仍专注；退出清标记", async () => {
    // 有状态 focus 桩：模拟内存 Map（setFocusMode 写、focusModeFor 读）；
    // 引导页草稿同做有状态桩（重挂载读回路径，真实 store 同构）
    const focusMemo = new Set<string>()
    const drafts = new Map<string, string>()
    const focusStubs = () => ({
      focusModeFor: vi.fn((k: string) => focusMemo.has(k)),
      setFocusMode: vi.fn((k: string, on: boolean) => {
        if (on) focusMemo.add(k)
        else focusMemo.delete(k)
      }),
      guideDraftFor: vi.fn((k: string) => drafts.get(k) ?? ""),
      setGuideDraft: vi.fn((k: string, v: string) => {
        if (v) drafts.set(k, v)
        else drafts.delete(k)
      }),
    })
    storeStub = makeStore(focusStubs())
    const { rerender } = render(<Workspace />)
    fireEvent.change(document.querySelector<HTMLTextAreaElement>(".composer-input textarea")!, {
      target: { value: "跨切换保留" },
    })
    fireEvent.click(document.querySelector<HTMLButtonElement>(".focus-enter")!)
    expect(document.querySelector(".focus-composer")).not.toBeNull()

    // 切走：激活 chat Tab → 引导页卸载（Tab 栏/作用域外交互照常，§3.2）
    const chatTab = { key: "chat:s1", kind: "chat", title: "T", directory: "/repo/a" }
    storeStub = makeStore({
      tabs: [chatTab],
      activeTab: chatTab,
      activeTabKey: "chat:s1",
      ...focusStubs(),
    })
    rerender(<Workspace />)
    expect(document.querySelector(".focus-composer")).toBeNull()

    // 切回：无激活 Tab → 引导页重挂载，直接复位专注稳态（无开启动画）+ 草稿承接
    storeStub = makeStore(focusStubs())
    rerender(<Workspace />)
    expect(focusMemo.has("/repo/a")).toBe(true)
    expect(document.querySelector(".focus-composer")).not.toBeNull()
    expect(
      document.querySelector<HTMLElement>(".focus-editor-host .cm-content")?.textContent,
    ).toContain("跨切换保留")

    // Esc 退出 → 退出意图即清标记（再回是普通模式）
    fireEvent.keyDown(document.querySelector<HTMLElement>(".focus-editor-host .cm-content")!, {
      key: "Escape",
    })
    await waitFor(() => {
      expect(document.querySelector(".focus-composer")).toBeNull()
    })
    expect(focusMemo.has("/repo/a")).toBe(false)
    storeStub = makeStore(focusStubs())
    rerender(<Workspace />)
    expect(document.querySelector(".focus-composer")).toBeNull()
  })
})

describe("拖放接收面 = 引导页视图根（design-file-reference §3.3 修订 2026-12-08）", () => {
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

  it("消息区/composer 外松手也接线：dragover/drop 冒泡至 .guide-view 根统一处理", () => {
    const spies = injectDragSpies()
    render(<Workspace />)
    // dragover 在 composer 内（嵌套子元素）→ 冒泡到根，接线仍在（不双路处理：
    // composer 自身不挂，根是唯一接点）
    const composer = document.querySelector(".guide-composer")!
    const dt = { types: ["application/x-openbuilder-fileref"], getData: () => "" }
    fireEvent.dragOver(composer, { dataTransfer: dt })
    expect(spies.refOver).toHaveBeenCalledTimes(1)
    // drop 在视图根空白（guide-session 区，composer 外）→ 同一接点收到
    fireEvent.drop(document.querySelector(".guide-session")!, { dataTransfer: dt })
    expect(spies.refDrop).toHaveBeenCalledTimes(1)
    // 两路 hook 均接线（MIME 过滤在 hook 内部——附件路对同事件同样收到）
    expect(spies.attachOver).toHaveBeenCalledTimes(1)
    expect(spies.attachDrop).toHaveBeenCalledTimes(1)
    // dragleave 同接点
    fireEvent.dragLeave(composer, { dataTransfer: dt })
    expect(spies.refLeave).toHaveBeenCalledTimes(1)
  })

  it("专注期视图根不接收（design-focus-mode §6.2）：dragover/drop 早退零效果", () => {
    const spies = injectDragSpies()
    // 专注态记忆置位 → focusPhase 初值 "on"（引导页专注用例同源基建）
    const focusMemo = new Set<string>()
    focusMemo.add("/repo/a")
    storeStub = makeStore({
      focusModeFor: vi.fn((k: string) => focusMemo.has(k)),
      setFocusMode: vi.fn((k: string, on: boolean) => {
        if (on) focusMemo.add(k)
        else focusMemo.delete(k)
      }),
    })
    render(<Workspace />)
    const dt = { types: ["application/x-openbuilder-fileref"], getData: () => "" }
    const root = document.querySelector(".guide-view")!
    // 返回 true = 未被 preventDefault——早退零效果（不接收，交默认行为）
    expect(fireEvent.dragOver(root, { dataTransfer: dt })).toBe(true)
    expect(fireEvent.drop(root, { dataTransfer: dt })).toBe(true)
    expect(spies.refOver).not.toHaveBeenCalled()
    expect(spies.refDrop).not.toHaveBeenCalled()
    expect(spies.attachOver).not.toHaveBeenCalled()
    expect(spies.attachDrop).not.toHaveBeenCalled()
  })
})
