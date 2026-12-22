/**
 * AppStore 切换链路测试（design-tab-memory §6/§16 先切换后加载 + 死会话收敛；
 * design-agent-model-switch 隐式默认模型链路）：只测 store 纯状态机——注入 fake client
 * 与项目/会话/记忆夹具，SSE 不启动（activeProfileId 为空时 startSse 直接返回），
 * 快照落点用手动 deferred 控制。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { waitFor } from "@testing-library/react"
import { AppStore, diffTabKey, diffDataKey, FILE_TREE_REFRESH_BLANK_MS, FILE_TREE_SPINNER_MIN_MS, FILE_WATCH_DEBOUNCE_MS, FILE_WATCH_REARM_MS } from "./app-store"
import type { Attachment } from "@shared/attachment-pipeline"
import { ApiError, RestClient } from "@shared/rest-client"
import { toInternalMessages } from "@shared/v2-adapter"
import { SseSubscriber } from "@shared/sse-subscriber"
import type { ModelCatalog } from "@shared/model-catalog"
import type { V2ModelInfo, ShellInfo } from "@shared/api-v2-types"
import type {
  AgentInfo,
  FileContentData,
  FileDiff,
  FileDisplayPart,
  FileNode,
  MessageWithParts,
  ModelRef,
  Part,
  Project,
  Pty,
  PtyTicket,
  Session,
} from "@shared/api-types"

const ROOT = "/repo"
const WT1 = "/repo/.git/opencode-worktrees/wt1"
const WT2 = "/repo/.git/opencode-worktrees/wt2"

vi.spyOn(SseSubscriber.prototype, "start").mockImplementation(() => {})
vi.spyOn(SseSubscriber.prototype, "stop").mockImplementation(() => {})

function project(): Project {
  return { id: "proj1", worktree: ROOT, vcs: "git", time: { created: 0, updated: 0 }, sandboxes: [WT1, WT2] }
}

/** v1 形状 fixture → v2 wire 形状（ProjectInfo）：覆盖 clientV2.listProjects mock 时使用。
 *  active 缺省回退 updated（贴近 server 首建档时三时刻同源的实况） */
function wireProject(p: Project) {
  return {
    ...p,
    canonical: p.worktree,
    sandboxes: p.sandboxes ?? [],
    time: { created: p.time.created, updated: p.time.updated, active: p.time.active ?? p.time.updated },
  }
}

function session(id: string, directory: string, time: Session["time"]): Session {
  return { id, projectID: "proj1", directory, title: id, time }
}

/** 手动决断的快照：deferred.resolve 前在途，resolve 后 refresh 链放行 */
interface Deferred<T> {
  promise: Promise<T>
  resolve: (v: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

  /** 唯一 v2 client fake（M6d 合一：原 clientV2 字段已并入 client） */
  function clientV2Of() {
    return (store as unknown as { client: Record<string, unknown> }).client
  }

function sessionsOf(...list: Session[]): Map<string, Session> {
  return new Map(list.map((s) => [s.id, s]))
}

/** 直建会话消息容器（M6c：v2 下 user 骨架经 inbox 重取、assistant 经流式翻译
 *  到达——小 fixture 直灌比走两条链路更聚焦用例目标） */
function seedMessages(sid: string, ...msgs: MessageWithParts[]) {
  store.messagesBySession.set(sid, new Map(msgs.map((m) => [m.info.id, m])))
}

let store: AppStore
let snapshots: Map<string, Promise<Session[]> | Session[]>
/** 项目列表唯一数据源（v1 形状）：v1/v2 两个 fake client 共读（v2 侧归一 wire 形状） */
let projectList: Project[]
const browserCalls: string[] = []

beforeEach(() => {
  ;(window as unknown as { desktop: unknown }).desktop = {
    storeGet: async () => null,
    storeSet: async () => {},
    browserViewCreate: vi.fn(async () => 1),
    browserViewBounds: vi.fn(),
    browserViewShow: vi.fn(),
    browserViewHide: vi.fn(),
    browserViewDispose: vi.fn(),
    browserNavigate: vi.fn(),
    browserGoBack: vi.fn(),
    browserGoForward: vi.fn(),
    browserReload: vi.fn(),
    browserStop: vi.fn(),
    browserFindStart: vi.fn(),
    browserFindStop: vi.fn(),
    browserFocusMain: vi.fn(),
    onBrowserFindRequest: () => () => {},
    onBrowserFindState: () => () => {},
    onBrowserViewState: () => () => {},
    // 引用体积预检（design-session-attachments §2b）：null = 不预检
    fsStatSize: vi.fn(async () => null),
  }
  browserCalls.length = 0
  snapshots = new Map()
  projectList = [project()]
  store = new AppStore()
  // 唯一 v2 client fake（M6d 合一）：listSessions 响应 {data, cursor} envelope，
  // data 为 wire 形状（location.directory），适配层在 store 侧；listProjects 从
  // v1 形状数据源（projectList）归一为 v2 wire 形状（canonical ← worktree）
  ;(store as unknown as { client: unknown }).client = {
    listSessions: async (input: { directory?: string }) => {
      const v = input.directory === undefined ? [] : snapshots.get(input.directory)
      const list = v === undefined ? [] : await v
      return {
        data: list.map((s) => ({ ...s, location: { directory: s.directory } })),
        cursor: {},
      }
    },
    listProjects: async () => projectList.map(wireProject),
    resolveLocation: async (directory?: string) => ({
      directory: directory ?? ROOT,
      project: { id: "proj1", directory: directory ?? ROOT, canonical: directory ?? ROOT },
    }),
    serverInfo: async () => ({ version: "2.0.18", pid: 1, urls: [], paths: { tmp: "/tmp" } }),
    // M2 会话域：create（wire 形状经 toInternalSession 收敛）、update（204
    // 无返回体——本地乐观落地在 store 侧）、delete（级联删）
    createSession: async (input: { directory: string; title?: string; agent?: string; model?: unknown }) => ({
      id: `ses_${input.title ?? "new"}`,
      projectID: "proj1",
      agent: input.agent,
      model: input.model,
      title: input.title,
      time: { created: 1, updated: 1 },
      location: { directory: input.directory },
    }),
    updateSession: async () => {},
    deleteSession: async () => {},
    moveSession: async () => {},
    // 未读（design-unread-marker）：单会话补拉 + 标记已读；用例按需覆盖
    getSession: async (sid: string) => ({
      id: sid,
      projectID: "proj1",
      time: { created: 1, updated: 1 },
      location: { directory: ROOT },
    }),
    markSessionViewed: async () => {},
    deleteWorktree: async () => {},
    // location evict（design-worktree-sync §3.4）：默认成功，用例按需覆盖/侦听
    evictLocation: async () => {},
    // location 请求屏障（design-worktree-sync §3.5）：默认无操作，用例按需侦听顺序
    suspendLocationRequests: () => {},
    resumeLocationRequests: () => {},
    awaitLocationIdle: async () => {},
    // 删除预检（design-keyboard-shortcuts §4.1）：默认干净，用例按需覆盖
    vcsStatus: async () => [],
    // M4a 消息域：typed union 已在真 client 收敛，fake 直接产内部形状
    listMessagesPage: async (
      _sid: string,
      _opts: { limit?: number; cursor?: string } = {},
    ): Promise<{ entries: MessageWithParts[]; nextCursor: string | null }> => ({ entries: [], nextCursor: null }),
    prompt: async () => ({ id: "" }),
    interrupt: async () => {},
    // 后台 shell（design-shell-background）：默认无运行中 shell，用例按需覆盖
    listShells: async (_directory: string): Promise<ShellInfo[]> => [],
    getShellOutput: async () => ({ output: "", cursor: 0, size: 0, truncated: false }),
    getShell: async (id: string): Promise<ShellInfo> => ({ id, status: "exited" }),
    deleteShell: async () => {},
    createWorktree: async (_pid: string, _opts: { name?: string } = {}) => ({
      directory: `/wt-${Math.random().toString(36).slice(2, 6)}`,
    }),
    revertStage: async (_sid: string, messageID: string) => ({ messageID }),
    revertClear: async () => {},
    forkSession: async (sid: string) => ({
      id: sid === "s1" ? "s2" : "s3",
      projectID: "proj1",
      time: { created: 1, updated: 1 },
      location: { directory: ROOT },
    }),
    // M6a 待办人机交互：默认无待办（用例按需覆盖 respondPermission/replyForm/cancelForm）
    respondPermission: async () => {},
    replyForm: async () => {},
    cancelForm: async () => {},
    switchAgent: async () => {},
    switchModel: async () => {},
    // M6c pending 回填：默认无待办（permission/form 快照）
    listPendingPermissionRequests: async () => [],
    listPendingForms: async () => [],
    // M6b 文件/diff/pty/目录：默认空结果（失败用例按需挂 spy）
    listAgents: async () => [] as AgentInfo[],
    listModels: async () => [] as V2ModelInfo[],
    listFiles: async () => [] as FileNode[],
    readFileContent: async () => ({ type: "text", content: "" }) as FileContentData,
    findFiles: async () => [] as string[],
    listVcsDiff: async () => [] as FileDiff[],
    // review base 解析（design-worktree-branch-fork-base §3.2）：默认 null
    // （不可推断 → 不传 base，落服务端 defaultBranch——现状行为）
    vcsBase: async () => null,
    listSessionDiff: async () => [] as FileDiff[],
    createPty: async () => ({ id: "pty_1", command: "", cwd: ROOT, status: "running", pid: 1 }) as Pty,
    updatePtySize: async () => ({ id: "pty_1", command: "", cwd: ROOT, status: "running", pid: 1 }) as Pty,
    deletePty: async () => {},
    ptyConnectToken: async () => ({ ticket: "t", expires_in: 60 }) as PtyTicket,
  }
  store.projects = [project()]
  store.projectStates = {
    default: { opened: ["proj1"], currentProjectId: "proj1", currentWorkspaceId: null },
  }
})

// 草稿去抖定时器跨用例清理（design-compose-draft §5）：set*Draft/清理点武装的
// 500ms 真实定时器若残留，会在后续用例体内触发并把杂散 drafts.state 写进当时
// 的 storeSet 捕获（不调 disconnect 的用例不经过 teardown 的取消挂点）
afterEach(() => {
  const timer = (store as unknown as { draftFlushTimer: ReturnType<typeof setTimeout> | null })
    .draftFlushTimer
  if (timer != null) clearTimeout(timer)
})

describe("先切换后加载：setCurrentWorkspace", () => {
  it("同步段立即生效：作用域/文件树/记忆 Tab 即时切换，快照在途不阻塞", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    store.sessionsByProject.set("proj1", sessionsOf(s1, s2))
    store.tabMemory = {
      default: {
        [ROOT]: { projectId: "proj1", tabs: ["s1"], active: "s1" },
        [WT1]: { projectId: "proj1", tabs: ["s2"], active: "s2" },
      },
    }
    store.fileTreeNodes.set(".", [])
    const d1 = deferred<Session[]>()
    snapshots.set(ROOT, [s1])
    snapshots.set(WT1, d1.promise)
    snapshots.set(WT2, [])

    const p = store.setCurrentWorkspace(WT1)
    // 同步段（未 await）：作用域已切换、文件树已重置、记忆 Tab 已恢复激活
    expect(store.currentWorkspace?.directory).toBe(WT1)
    expect(store.projectStates.default.currentWorkspaceId).toBe(WT1)
    expect(store.fileTreeNodes.size).toBe(0)
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s2"])
    expect(store.activeTabKey).toBe("chat:s2")

    d1.resolve([s2])
    await p
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s2"])
  })

  it("首次全量打开只在快照落地后（immediate 段不写记忆不开 Tab）", async () => {
    const s3 = session("s3", WT2, { created: 3, updated: 3 })
    const d2 = deferred<Session[]>()
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, d2.promise)

    const p = store.setCurrentWorkspace(WT2)
    expect(store.currentWorkspace?.directory).toBe(WT2)
    expect(store.tabs).toHaveLength(0)
    expect(store.tabMemory.default?.[WT2]).toBeUndefined()

    d2.resolve([s3])
    await p
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s3"])
    expect(store.activeTabKey).toBe("chat:s3")
    expect(store.tabMemory.default?.[WT2]).toEqual({ projectId: "proj1", tabs: ["s3"], active: "s3" })
  })

  it("异步段过期闸门：快照在途时已切走，旧作用域不恢复不写记忆", async () => {
    const s3 = session("s3", WT2, { created: 3, updated: 3 })
    const d2 = deferred<Session[]>()
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, d2.promise)

    const p2switch = store.setCurrentWorkspace(WT2)
    // WT2 快照在途时切回主工作区（root 快照立即返回）
    snapshots.set(ROOT, [])
    const pRoot = store.setCurrentWorkspace(null)
    d2.resolve([s3])
    await Promise.all([p2switch, pRoot])

    expect(store.currentWorkspace).toBeNull()
    expect(store.tabs.filter((t) => t.directory === WT2)).toHaveLength(0)
    expect(store.tabMemory.default?.[WT2]).toBeUndefined()
  })

  it("连按 latest-wins（switchEpoch）：中间切换的异步段整段放弃——快照刷新不发起，最终态收敛", async () => {
    const listCalls: string[] = []
    // v2 侧快照路径（M1 换绑 refreshSessionsForProject；M6d 合一后直接覆盖）
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    cv2.listSessions = async (input: { directory?: string }) => {
      listCalls.push(input.directory ?? "")
      const v = input.directory === undefined ? [] : snapshots.get(input.directory)
      const list = v === undefined ? [] : await v
      return { data: list.map((s) => ({ ...s, location: { directory: s.directory } })), cursor: {} }
    }
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])

    // 连按两下（第一下不 await 即切第二下）：中间切换的 refresh 不发起
    const p1 = store.setCurrentWorkspace(WT1)
    const p2 = store.setCurrentWorkspace(WT2)
    await Promise.all([p1, p2])

    expect(store.currentWorkspace?.directory).toBe(WT2)
    // 只剩最终切换那一轮快照（本作用域 = 本项目全部目录 ROOT/WT1/WT2 各一次）
    expect(listCalls.slice().sort()).toEqual([ROOT, WT1, WT2].sort())
    expect(store.projectStates.default.currentWorkspaceId).toBe(WT2)
  })

  it("连按 latest-wins 跨函数共享代际：openProject 被 setCurrentWorkspace 越代 → refreshAllOpenedProjects 整轮放弃，仅最终作用域拉快照", async () => {
    const OTHER = "/other"
    const WT9 = "/other/wt9"
    const proj2: Project = { id: "proj2", worktree: OTHER, time: { created: 0, updated: 0 }, sandboxes: [WT9] }
    const listCalls: string[] = []
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      listSessions: async (dir: string) => {
        listCalls.push(dir)
        return snapshots.get(dir) ?? []
      },
      listSessionStatus: async () => ({}),
      listProjects: async () => [project(), proj2],
      listPendingPermissions: async () => [],
      listPendingQuestions: async () => [],
    })
    // v2 侧快照路径（M1 换绑）：同口径记录 + 数据源补 proj2
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    cv2.listSessions = async (input: { directory?: string }) => {
      listCalls.push(input.directory ?? "")
      const v = input.directory === undefined ? [] : snapshots.get(input.directory)
      const list = v === undefined ? [] : await v
      return { data: list.map((s) => ({ ...s, location: { directory: s.directory } })), cursor: {} }
    }
    cv2.listProjects = async () => [wireProject(project()), wireProject(proj2)]
    store.projects = [project(), proj2]
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
    snapshots.set(OTHER, [])
    snapshots.set(WT9, [])

    // 跨项目行 → 紧接其工作区行（侧栏点击/activateScopeRow 一步直达语义）：openProject
    // 的 refreshAllOpenedProjects（全 opened 项目）被 setCurrentWorkspace 越代
    const p1 = store.openProject("proj2")
    const p2 = store.setCurrentWorkspace(WT9)
    await Promise.all([p1, p2])

    expect(store.currentWorkspace?.directory).toBe(WT9)
    // 只剩最终切换那一轮（setCurrentWorkspace 本项目 = OTHER/WT9 各一次）；
    // proj1 的 ROOT/WT1/WT2 不出现在任何一轮（openProject 的全量轮已放弃）
    expect(listCalls.slice().sort()).toEqual([OTHER, WT9].sort())
  })

  it("记忆外可见会话补开（§17，kind-engine 场景）：切走期间他端新建，切回即补开、active 保持", async () => {
    const s1 = session("s1", WT1, { created: 1, updated: 1 })
    const s2 = session("s2", WT1, { created: 2, updated: 20 }) // 切走期间他端新建
    // 事件在非当前作用域期间到达（实时补开只覆盖当前作用域，§17 修订 2026-09-02）：
    // 仅合并进 sessionsByProject 不开 Tab；切入时由 §17 补开
    store.sessionsByProject.set("proj1", sessionsOf(s1, s2))
    store.tabMemory = { default: { [WT1]: { projectId: "proj1", tabs: ["s1"], active: "s1" } } }
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [s1, s2])
    snapshots.set(WT2, [])

    const p = store.setCurrentWorkspace(WT1)
    // 同步段即补开（本地已有新会话）：记忆序在前、新会话 created 升序靠右
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s1", "chat:s2"])
    expect(store.activeTabKey).toBe("chat:s1")
    await p
    expect(store.tabMemory.default?.[WT1]).toEqual({
      projectId: "proj1",
      tabs: ["s1", "s2"],
      active: "s1",
    })
  })

  it("快照滞后补开：同步段本地无记录（防御闸门不动作），完整恢复落地后补齐", async () => {
    const s1 = session("s1", WT1, { created: 1, updated: 1 })
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    store.tabMemory = { default: { [WT1]: { projectId: "proj1", tabs: ["s1"], active: "s1" } } }
    const d1 = deferred<Session[]>()
    snapshots.set(ROOT, [])
    snapshots.set(WT1, d1.promise)
    snapshots.set(WT2, [])

    const p = store.setCurrentWorkspace(WT1)
    // 同步段：本地快照全空 → isSnapshotMissing 闸门触发，不开不收缩
    expect(store.tabs).toHaveLength(0)
    d1.resolve([s1, s2])
    await p
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s1", "chat:s2"])
    expect(store.activeTabKey).toBe("chat:s1")
    expect(store.tabMemory.default?.[WT1]).toEqual({
      projectId: "proj1",
      tabs: ["s1", "s2"],
      active: "s1",
    })
  })

  it("零 Tab 哨兵作用域的他端新会话：切回补开（唯一可达入口）", async () => {
    const s5 = session("s5", WT2, { created: 5, updated: 5 })
    store.tabMemory = { default: { [WT2]: { projectId: "proj1", tabs: [], active: null } } }
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [s5])

    await store.setCurrentWorkspace(WT2)
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s5"])
    expect(store.activeTabKey).toBe("chat:s5") // §7 末位回退
    expect(store.tabMemory.default?.[WT2]).toEqual({ projectId: "proj1", tabs: ["s5"], active: "s5" })
  })

  it("死会话 Tab 收敛：快照证实已归档的记忆 Tab 关闭；记忆外可见会话补开并入记忆", async () => {
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    const s4 = session("s4", WT1, { created: 4, updated: 4 })
    store.sessionsByProject.set("proj1", sessionsOf(s2, s4))
    store.tabMemory = { default: { [WT1]: { projectId: "proj1", tabs: ["s2"], active: "s2" } } }
    const s2Archived = session("s2", WT1, { created: 2, updated: 5, archived: 5 })
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [s2Archived, s4])
    snapshots.set(WT2, [])

    await store.setCurrentWorkspace(WT1)
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s4"])
    expect(store.activeTabKey).toBe("chat:s4")
    expect(store.tabMemory.default?.[WT1]).toEqual({ projectId: "proj1", tabs: ["s4"], active: "s4" })
  })

  it("幻影 directory 防御：不在 sandboxes 内的目录视为主工作区", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    store.sessionsByProject.set("proj1", sessionsOf(s1, s2))
    store.tabMemory = {
      default: {
        [ROOT]: { projectId: "proj1", tabs: ["s1"], active: "s1" },
        [WT1]: { projectId: "proj1", tabs: ["s2"], active: "s2" },
      },
    }
    snapshots.set(ROOT, [s1])
    snapshots.set(WT1, [s2])
    snapshots.set(WT2, [])
    await store.setCurrentWorkspace(WT1)
    expect(store.projectStates.default.currentWorkspaceId).toBe(WT1)

    // 在有效 worktree 上传入幻影目录：落回主工作区（非同值早退，防御分支真实执行）
    await store.setCurrentWorkspace("/ghost")
    expect(store.currentWorkspace).toBeNull()
    expect(store.projectStates.default.currentWorkspaceId).toBeNull()
    expect(store.scopeQuery.directory).toBe(ROOT)
    expect(store.activeTabKey).toBe("chat:s1")
  })

  it("整目录被他端清空：空快照清除本地死会话，Tab 随之收敛", async () => {
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    store.sessionsByProject.set("proj1", sessionsOf(s2))
    store.tabMemory = { default: { [WT1]: { projectId: "proj1", tabs: ["s2"], active: "s2" } } }
    snapshots.set(ROOT, [])
    // WT1 会话已被他端全部删除：成功快照返回空（merge 层 <2 条无开区间，靠 store 清空）
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])

    await store.setCurrentWorkspace(WT1)
    expect(store.tabs).toHaveLength(0)
    expect(store.activeTabKey).toBeNull()
    expect(store.tabMemory.default?.[WT1]).toEqual({ projectId: "proj1", tabs: [], active: null })
  })
})

describe("文件树展开状态跨作用域记忆（design-file-tree-expand-memory）", () => {
  function clientRef(): Record<string, unknown> {
    return (store as unknown as { client: Record<string, unknown> }).client
  }

  function fileNode(path: string, type: "file" | "directory" = "directory"): FileNode {
    return {
      name: path.replace(/\/$/, "").split("/").pop() ?? path,
      path,
      absolute: `${ROOT}/${path.replace(/\/$/, "")}`,
      type,
      ignored: false,
    }
  }

  it("toggle 写透当前作用域记忆：展开入集、折叠出集", () => {
    store.toggleFileNode("src/")
    expect(store.fileTreeExpanded.has("src/")).toBe(true)
    expect(store.fileTreeExpandedMemory.get(ROOT)?.has("src/")).toBe(true)

    store.toggleFileNode("src/")
    expect(store.fileTreeExpanded.has("src/")).toBe(false)
    expect(store.fileTreeExpandedMemory.get(ROOT)?.has("src/")).toBe(false)
  })

  it("切换工作区后切回：展开集恢复，已展开目录子节点重拉", async () => {
    const listFiles = vi.fn(async () => [fileNode("src/a.ts", "file")])
    clientRef().listFiles = listFiles
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])

    store.toggleFileNode("src/")
    expect(store.fileTreeExpanded.has("src/")).toBe(true)

    await store.setCurrentWorkspace(WT1)
    // 切到无记忆的新工作区 = 全收起；重置不再清展开集
    expect(store.fileTreeExpanded.size).toBe(0)
    expect(store.fileTreeExpandedMemory.get(ROOT)?.has("src/")).toBe(true)

    // 清掉 toggle 阶段的调用记录：切回后的 (ROOT, "src/") 只能来自 resetFileTree 重拉
    listFiles.mockClear()
    await store.setCurrentWorkspace(null)
    // 切回项目根：展开集恢复 + resetFileTree 重拉已展开目录子节点
    expect(store.fileTreeExpanded.has("src/")).toBe(true)
    expect(listFiles).toHaveBeenCalledWith(ROOT, "src/")
  })

  it("断连 → 重连：记忆保留，恢复段重拉已展开目录子节点", async () => {
    store.projectStates = {
      p1: { opened: ["proj1"], currentProjectId: "proj1", currentWorkspaceId: null },
    }
    store.profiles = [{ id: "p1", name: "a", baseUrl: "http://127.0.0.1:1", mode: "attach" }]
    store.activeProfileId = "p1"
    store.toggleFileNode("src/")
    expect(store.fileTreeExpandedMemory.get(ROOT)?.has("src/")).toBe(true)

    // 断连（teardown）：projects 清 → 投影空集，节点清空且重拉跳过；记忆保留
    ;(store as unknown as { teardownConnection: () => void }).teardownConnection()
    expect(store.fileTreeNodes.size).toBe(0)
    expect(store.fileTreeExpandedMemory.get(ROOT)?.has("src/")).toBe(true)

    // 重连：connect 恢复段（projects 就位、不经 setCurrentWorkspace）须补拉。
    // doConnect 内部 new RestClient——原型级 mock 才能命中
    ;(window as unknown as { desktop: unknown }).desktop = {
      ...(window as unknown as { desktop: Record<string, unknown> }).desktop,
      onManagedEvent: () => () => {},
    }
    const listFiles = vi.spyOn(RestClient.prototype, "listFiles").mockResolvedValue([
      fileNode("src/a.ts", "file"),
    ])
    vi.spyOn(RestClient.prototype, "serverInfo").mockResolvedValue({
      version: "2.0.18",
      pid: 1,
      urls: [],
      paths: { tmp: "/tmp" },
    })
    vi.spyOn(RestClient.prototype, "listProjects").mockResolvedValue([wireProject(project())])
    vi.spyOn(RestClient.prototype, "listSessions").mockResolvedValue({ data: [], cursor: {} })

    try {
      await store.connect()
      expect(store.connectionState).toBe("streaming")
      // 恢复段重拉：展开目录子节点回到 fileTreeNodes（否则「箭头展开但空壳」且不自愈）
      expect(listFiles).toHaveBeenCalledWith(ROOT, "src/")
      expect(store.fileTreeNodes.has("src/")).toBe(true)
    } finally {
      await store.disconnect()
    }
  })

  it("无作用域时 toggle 不写记忆；断连后记忆保留", () => {
    ;(store as unknown as { projects: Project[] }).projects = []
    store.toggleFileNode("src/")
    expect(store.fileTreeExpandedMemory.size).toBe(0)

    store.fileTreeExpandedMemory.set(ROOT, new Set(["src/"]))
    ;(store as unknown as { projects: Project[] }).projects = [project()]
    // teardownConnection：projects 已清 → 投影空集；记忆不清（重连恢复）
    ;(
      store as unknown as { teardownConnection: () => void }
    ).teardownConnection()
    expect(store.fileTreeExpanded.has("src/")).toBe(false)
    expect(store.fileTreeExpandedMemory.get(ROOT)?.has("src/")).toBe(true)
  })

  it("refreshFileTree：全部已加载目录逐 key 重列；展开记忆不动", async () => {
    const listFiles = vi.fn(async () => [fileNode("src/a.ts", "file")])
    clientRef().listFiles = listFiles
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])

    // 已加载集合直接播种（"." 由 FilePanel 挂载时装、"src/" 由展开时装——store 纯
    // 状态机测试不经组件）；展开记忆经 toggle 写入
    store.fileTreeNodes.set(".", [fileNode("README.md", "file")])
    store.fileTreeNodes.set("src/", [])
    store.toggleFileNode("src/")
    listFiles.mockClear()

    store.refreshFileTree()
    await waitFor(() => expect(listFiles).toHaveBeenCalledTimes(2))
    expect(listFiles).toHaveBeenCalledWith(ROOT, ".")
    expect(listFiles).toHaveBeenCalledWith(ROOT, "src/")
    // 刷新只重列节点，不动展开集
    expect(store.fileTreeExpanded.has("src/")).toBe(true)
    expect(store.fileTreeExpandedMemory.get(ROOT)?.has("src/")).toBe(true)
  })

  it("refreshFileTree：根首载失败后仍重列根（刷新兼首载重试，review 一轮 #1）", async () => {
    let fail = true
    const listFiles = vi.fn(async () => {
      if (fail) throw new Error("list failed")
      return [fileNode("README.md", "file")]
    })
    clientRef().listFiles = listFiles
    // 根首载失败：loadFileNodes 吞错，"." 不入 fileTreeNodes（树区常驻「加载中…」且不自愈）
    await store.loadFileNodes(".")
    expect(store.fileTreeNodes.has(".")).toBe(false)
    fail = false
    listFiles.mockClear()

    store.refreshFileTree()
    await waitFor(() => expect(store.fileTreeNodes.has(".")).toBe(true))
    expect(listFiles).toHaveBeenCalledTimes(1)
    expect(listFiles).toHaveBeenCalledWith(ROOT, ".")
  })

  it("worktree 目录卸载：展开记忆随目录清除", async () => {
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    store.sessionsByProject.set("proj1", sessionsOf(s2))
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [s2])
    snapshots.set(WT2, [])
    projectList = [{ ...project(), sandboxes: [WT2] }]
    await store.setCurrentWorkspace(WT1)
    store.toggleFileNode("src/")
    expect(store.fileTreeExpandedMemory.get(WT1)?.has("src/")).toBe(true)

    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(true)
    expect(store.fileTreeExpandedMemory.has(WT1)).toBe(false)
  })
})

// 刷新动效时序统一 fake timers（review M2 + 迁移 todo）：真实定时器 + sleep(50)
// 负向断言在慢 CI 下有窗口被越过抖掉的风险；fake timers 确定性推进时钟，能精确
// 卡位守卫/补足的变异点。先例 = 文件监听 describe（beforeEach/afterEach 装拆）
describe("文件树刷新动效时序（fake timers，design-file-panel-context-menu §2.3）", () => {
  function clientRef(): Record<string, unknown> {
    return (store as unknown as { client: Record<string, unknown> }).client
  }

  function fileNode(path: string, type: "file" | "directory" = "file"): FileNode {
    return {
      name: path.replace(/\/$/, "").split("/").pop() ?? path,
      path,
      absolute: `${ROOT}/${path.replace(/\/$/, "")}`,
      type,
      ignored: false,
    }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
  })
  afterEach(() => vi.useRealTimers())

  it("空白窗口 + 转圈最短呈现：窗口内不发请求；落地不闪收，补足到最短再收", async () => {
    const listFiles = vi.fn(async () => [] as FileNode[])
    clientRef().listFiles = listFiles
    store.fileTreeNodes.set(".", [])

    store.refreshFileTree()
    expect(store.refreshingFileTree).toBe(true)
    // 字面量钉窗口长度（review R6-2）：advance 常量本身钉不住——BLANK 取 0/100 时
    // 下列断言照样绿；149/1 才把「窗口 ≥150 且在 150 发起」钉死
    await vi.advanceTimersByTimeAsync(149)
    expect(listFiles).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    // 窗口后发起；子请求即刻落地——标记不得随落地即收：置位/清除同帧 emit 会被
    // App 侧 rAF 合帧成一次渲染（false 已就位），转圈一帧画不出（dev 实测不可见）
    expect(listFiles).toHaveBeenCalledTimes(1)
    expect(listFiles).toHaveBeenCalledWith(ROOT, ".")
    expect(store.refreshingFileTree).toBe(true)
    // 补足同理用字面量差值钉住（BLANK+SPINNER 总时长）
    await vi.advanceTimersByTimeAsync(349)
    expect(store.refreshingFileTree).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(store.refreshingFileTree).toBe(false)
  })

  it("在途合并 / 切作用域作废 / 旧轮落地不误清新轮（代次守卫三处定时器）", async () => {
    // 根请求按次序取 deferred（第 1 轮 roots[0]、第 2 轮 roots[1]）；子目录共享 dSrc
    const rootRounds = [deferred<FileNode[]>(), deferred<FileNode[]>()]
    const dSrc = deferred<FileNode[]>()
    let rootCall = 0
    const listFiles = vi.fn(async (_dir: string, path: string) =>
      path === "." ? rootRounds[rootCall++].promise : dSrc.promise,
    )
    clientRef().listFiles = listFiles
    store.fileTreeNodes.set(".", [])
    store.fileTreeNodes.set("src/", [])

    // 第 1 轮：置位；窗口后发起（根+子目录）；在途重复触发不另起轮次
    store.refreshFileTree()
    expect(store.refreshingFileTree).toBe(true)
    store.refreshFileTree()
    await vi.advanceTimersByTimeAsync(FILE_TREE_REFRESH_BLANK_MS) // T=150 发起
    expect(listFiles).toHaveBeenCalledTimes(2)

    // 切作用域：在途轮作废（转圈收 + 代次前进）
    await store.setCurrentWorkspace(WT1)
    expect(store.refreshingFileTree).toBe(false)
    listFiles.mockClear()

    // 第 2 轮（T=150，新作用域树已清 → 仅根）：旧轮全部子请求在新轮在途时落地
    store.refreshFileTree()
    rootRounds[0].resolve([])
    dSrc.resolve([])
    await vi.advanceTimersByTimeAsync(0) // 冲刷：旧轮 settle——代次守卫早退，无回填无收标
    expect(store.refreshingFileTree).toBe(true)
    // 守卫缺失时旧轮 settle 会把旧快照回填进新轮刚清空的树——断言树仍空（杀入口守卫变异）
    expect(store.fileTreeNodes.size).toBe(0)
    await vi.advanceTimersByTimeAsync(FILE_TREE_REFRESH_BLANK_MS) // T=300：新轮发起 → roots[1]
    expect(listFiles).toHaveBeenCalledTimes(1)
    expect(listFiles).toHaveBeenCalledWith(WT1, ".")
    rootRounds[1].resolve([])
    await vi.advanceTimersByTimeAsync(0) // 新轮 settle：rest = 500-150 > 0 → 补足定时器 @T=650
    // 杀补足删除变异（删补足则此处已 false）；入口守卫变异由 T=649 断言杀——
    // 守卫缺失时旧轮 settle 会排补足定时器 @T=500，此刻已误清新轮标记
    expect(store.refreshingFileTree).toBe(true)
    await vi.advanceTimersByTimeAsync(FILE_TREE_SPINNER_MIN_MS - FILE_TREE_REFRESH_BLANK_MS - 1) // T=649
    expect(store.refreshingFileTree).toBe(true)
    await vi.advanceTimersByTimeAsync(1) // T=650：新轮补足收
    expect(store.refreshingFileTree).toBe(false)
  })

  it("先清空再渲染：触发即清树（展开记忆不动），窗口后重列落地回填渲染", async () => {
    const listFiles = vi.fn(async () => [fileNode("src/a.ts")])
    clientRef().listFiles = listFiles
    store.fileTreeNodes.set(".", [fileNode("README.md")])
    store.fileTreeNodes.set("src/", [])
    // 展开记忆直写（不经 toggleFileNode：其触发的首拉是即时请求，会污染窗口断言）
    store.fileTreeExpandedMemory.set(ROOT, new Set(["src/"]))

    store.refreshFileTree()
    // 现树立即撤下；展开记忆不动；窗口内不发请求（清空帧先画，否则被 rAF 合帧吞掉）
    expect(store.fileTreeNodes.size).toBe(0)
    expect(store.fileTreeExpandedMemory.get(ROOT)?.has("src/")).toBe(true)
    expect(store.refreshingFileTree).toBe(true)
    // 字面量钉窗口长度（review R6-2，同「转圈最短呈现」用例）
    await vi.advanceTimersByTimeAsync(149)
    expect(listFiles).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(listFiles).toHaveBeenCalledTimes(2)
    expect(listFiles).toHaveBeenCalledWith(ROOT, ".")
    expect(listFiles).toHaveBeenCalledWith(ROOT, "src/")
    // 总时长字面量钉住（150 空白 + 350 补足 = 500）
    await vi.advanceTimersByTimeAsync(349)
    expect(store.refreshingFileTree).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    // 全部成功：新内容在位，无回填，转圈收
    expect(store.fileTreeNodes.has(".")).toBe(true)
    expect(store.refreshingFileTree).toBe(false)
  })

  it("刷新失败回填（review M1）：全部重列失败回填快照——树不空、watcher 闸门可再武装", async () => {
    clientRef().listFiles = vi.fn(async () => {
      throw new Error("boom")
    })
    store.fileTreeNodes.set(".", [fileNode("README.md")])
    store.fileTreeNodes.set("src/", [fileNode("src/a.ts")])

    // 回填必须 emit（review n-b）：序列 = 触发（标记真）→ 回填（标记仍真）→ 收标。
    // 删回填后 emit 的变异在此红（序列退化为 [true, false]）。
    // 订阅须在触发前挂（触发 emit 同步发生，后挂漏记）；advance 推到 T=500 收标
    const emittedFlags: boolean[] = []
    const unsubscribe = store.subscribe(() => emittedFlags.push(store.refreshingFileTree))
    store.refreshFileTree()
    expect(store.fileTreeNodes.size).toBe(0) // 清空发生
    await vi.advanceTimersByTimeAsync(150) // 字面量钉窗口（review R6-2）
    await vi.advanceTimersByTimeAsync(350) // T=500：补足收
    unsubscribe()
    expect(emittedFlags).toEqual([true, true, false])
    // loadFileNodes 吞错不写入 → 快照回填：两个 key 都回来（不回填则根常驻
    // 「加载中…」不自愈、子目录呈「…」空壳，watcher 闸门丢 key 没人救）
    expect(store.fileTreeNodes.has(".")).toBe(true)
    expect(store.fileTreeNodes.has("src/")).toBe(true)
    expect(store.refreshingFileTree).toBe(false)
  })

  it("刷新失败回填：部分失败——成功 key 用新内容，失败 key 回填上次内容", async () => {
    const listFiles = vi.fn(async (_dir: string, path: string) => {
      if (path === "src/") throw new Error("boom")
      return [fileNode("README-new.md")]
    })
    clientRef().listFiles = listFiles
    store.fileTreeNodes.set(".", [fileNode("README-old.md")])
    store.fileTreeNodes.set("src/", [fileNode("src/a.ts")])

    store.refreshFileTree()
    await vi.advanceTimersByTimeAsync(FILE_TREE_REFRESH_BLANK_MS + FILE_TREE_SPINNER_MIN_MS)
    expect(store.fileTreeNodes.get(".")?.map((n) => n.name)).toEqual(["README-new.md"])
    expect(store.fileTreeNodes.get("src/")?.map((n) => n.name)).toEqual(["a.ts"])
    expect(store.refreshingFileTree).toBe(false)
  })

  it("慢轮（落地晚于最短转圈）：收标滞后最后落地一拍，组件内容帧不被合帧吞", async () => {
    const d = deferred<FileNode[]>()
    clientRef().listFiles = vi.fn(async () => d.promise)
    store.fileTreeNodes.set(".", [])

    store.refreshFileTree()
    await vi.advanceTimersByTimeAsync(150) // T=150：发起，请求在途
    await vi.advanceTimersByTimeAsync(400) // T=550：早已过最短转圈点（rest ≤ 0）
    d.resolve([])
    await vi.advanceTimersByTimeAsync(0) // 落地 + settle 同步段
    // 收标不得与落地同拍（rAF 合帧会吞掉组件在 refreshing=true 帧的还原/重试，
    // 三轮评审遗留窗口）——须滞后 FILE_TREE_CLEAR_GAP_MS。
    // 字面量 49/1 钉下界（review n-f）：GAP 取 10 或 1 时 49ms 处断言即红
    expect(store.refreshingFileTree).toBe(true)
    await vi.advanceTimersByTimeAsync(49)
    expect(store.refreshingFileTree).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(store.refreshingFileTree).toBe(false)
  })

  it("空白窗口内切作用域：本轮作废，重列不发请求", async () => {
    const listFiles = vi.fn(async () => [] as FileNode[])
    clientRef().listFiles = listFiles
    store.fileTreeNodes.set(".", [])

    store.refreshFileTree()
    // 字面量钉窗口（review R6-2）：切作用域前先推进 149ms 并断言未发——BLANK 取
    // 0/100 时「窗口内切作用域」的作废路径根本走不到，断言失去意义
    await vi.advanceTimersByTimeAsync(149)
    expect(listFiles).not.toHaveBeenCalled()
    await store.setCurrentWorkspace(WT1)
    // 越过空白窗口 + 补足窗口：go 的代次守卫拦下，不发请求；转圈已随 resetFileTree 收
    await vi.advanceTimersByTimeAsync(500)
    expect(listFiles).not.toHaveBeenCalled()
    expect(store.refreshingFileTree).toBe(false)
  })
})

describe("非聊天 Tab 作用域化（design-tab-memory §18）", () => {
  it("file Tab 激活时切 worktree：激活随新作用域走；file Tab 不关闭（隐藏），切回恢复可见并恢复激活（规则 1.5）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    store.sessionsByProject.set("proj1", sessionsOf(s1, s2))
    store.tabMemory = {
      default: {
        [ROOT]: { projectId: "proj1", tabs: ["s1"], active: "s1" },
        [WT1]: { projectId: "proj1", tabs: ["s2"], active: "s2" },
      },
    }
    snapshots.set(ROOT, [s1])
    snapshots.set(WT1, [s2])
    snapshots.set(WT2, [])

    store.openFileTab("/repo/README.md")
    expect(store.activeTabKey).toBe("file:/repo/README.md")
    expect(store.tabs.find((t) => t.key === "file:/repo/README.md")?.directory).toBe(ROOT)

    // 切到 WT1：激活随作用域走（WT1 记忆 chat Tab）；file Tab 保留、directory 仍为 ROOT
    await store.setCurrentWorkspace(WT1)
    expect(store.activeTabKey).toBe("chat:s2")
    expect(store.tabs.find((t) => t.key === "file:/repo/README.md")?.directory).toBe(ROOT)

    // 切回主工作区：file Tab 恢复可见（切换不关不归档）且恢复激活——运行期最后
    // 选中态任意 kind（规则 1.5，design-tab-state-memory §2.1；2026-08-26 修订，
    // 原"回退记忆 chat Tab"见 design-tab-memory §7）
    await store.setCurrentWorkspace(null)
    expect(store.tabs.some((t) => t.key === "file:/repo/README.md")).toBe(true)
    expect(store.activeTabKey).toBe("file:/repo/README.md")
  })

  it("切到无记忆作用域：闸门激活清算覆盖 file Tab（不再跨作用域保留激活）", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
    store.openFileTab("/repo/a.md")
    expect(store.activeTabKey).toBe("file:/repo/a.md")

    await store.setCurrentWorkspace(WT1)
    expect(store.activeTabKey).toBeNull()
    expect(store.tabs.some((t) => t.key === "file:/repo/a.md")).toBe(true)
  })

  it("关 file Tab：激活回退限同作用域（不落到先开的其他作用域 Tab）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    store.sessionsByProject.set("proj1", sessionsOf(s1, s2))
    store.tabMemory = {
      default: {
        [ROOT]: { projectId: "proj1", tabs: ["s1"], active: "s1" },
        [WT1]: { projectId: "proj1", tabs: ["s2"], active: "s2" },
      },
    }
    snapshots.set(ROOT, [s1])
    snapshots.set(WT1, [s2])
    snapshots.set(WT2, [])

    await store.setCurrentWorkspace(WT1) // WT1 先开：全局 Tab 序 chat:s2 在前
    await store.setCurrentWorkspace(null)
    store.openFileTab(ROOT + "/a.md")
    expect(store.activeTabKey).toBe(`file:${ROOT}/a.md`)

    store.closeTab(`file:${ROOT}/a.md`)
    expect(store.activeTabKey).toBe("chat:s1")
  })

  it("关 Tab 激活回退取相邻（左邻优先），而非恒落候选取样首位", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.tabMemory = { default: { [ROOT]: { projectId: "proj1", tabs: ["s1"], active: "s1" } } }
    snapshots.set(ROOT, [s1])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])

    await store.setCurrentWorkspace(WT1) // 先切走再切回，触发 restoreScopeTabs 开 chat:s1
    await store.setCurrentWorkspace(null)
    store.openFileTab(ROOT + "/a.md")
    store.openFileTab(ROOT + "/b.md")
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s1", `file:${ROOT}/a.md`, `file:${ROOT}/b.md`])

    // 关中间的 a.md：左邻 = chat:s1（不取右邻 b.md）
    store.setActiveTab(`file:${ROOT}/a.md`)
    store.closeTab(`file:${ROOT}/a.md`)
    expect(store.activeTabKey).toBe("chat:s1")

    // 关最左 chat:s1：右邻 = file b.md（pos=0 分支取右邻）
    store.setActiveTab("chat:s1")
    store.closeTab("chat:s1")
    expect(store.activeTabKey).toBe(`file:${ROOT}/b.md`)
  })

  it("closeProject 随项目目录关闭 file Tab（其他项目 file Tab 不受影响）", async () => {
    const p2: Project = { id: "proj2", worktree: "/other", time: { created: 0, updated: 0 }, sandboxes: [] }
    store.projects = [project(), p2]
    store.projectStates.default.opened = ["proj1", "proj2"]
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
    snapshots.set("/other", [])

    store.openFileTab(ROOT + "/README.md")
    expect(store.tabs.find((t) => t.kind === "file")?.directory).toBe(ROOT)
    await store.openProject("proj2")
    store.openFileTab("/other/x.md")
    expect(store.tabs.filter((t) => t.kind === "file")).toHaveLength(2)

    await store.closeProject("proj1")
    expect(store.tabs.map((t) => t.key)).toEqual(["file:/other/x.md"])
    expect(store.activeTabKey).toBe("file:/other/x.md")
  })

  it("closeProject 关当前项目：回退候选取最近活跃（time.active 优先于 updated）", async () => {
    // stale 元数据最新（updated 最大）但活动最旧；fresh 相反——按 updated 排
    // 会误选 stale（旧行为），按 active 才落 fresh
    const stale: Project = {
      id: "stale",
      worktree: "/stale",
      time: { created: 1, updated: 900, active: 10 },
      sandboxes: [],
    }
    const fresh: Project = {
      id: "fresh",
      worktree: "/fresh",
      time: { created: 1, updated: 2, active: 800 },
      sandboxes: [],
    }
    store.projects = [project(), stale, fresh]
    store.projectStates.default.opened = ["proj1", "stale", "fresh"]

    await store.closeProject("proj1")
    expect(store.currentProject?.id).toBe("fresh")
  })

  it("removeWorkspace 随 worktree 关闭 file Tab（无事件兜底的 kind 不残留孤儿）", async () => {
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    store.sessionsByProject.set("proj1", sessionsOf(s2))
    store.tabMemory = { default: { [WT1]: { projectId: "proj1", tabs: ["s2"], active: "s2" } } }
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [s2])
    snapshots.set(WT2, [])
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    cv2.deleteWorktree = async () => {}
    projectList = [{ ...project(), sandboxes: [WT2] }]

    await store.setCurrentWorkspace(WT1)
    store.openFileTab(WT1 + "/a.md")
    expect(store.tabs.some((t) => t.key === `file:${WT1}/a.md`)).toBe(true)

    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(true)
    expect(store.tabs.some((t) => t.directory === WT1)).toBe(false)
  })

  it("removeWorkspace 非阻塞删除态：在途 isWorkspaceDeleting 置位（左栏行禁用/loading），成功后复位、行随 sandboxes 消失", async () => {
    const client = (store as unknown as { client: Record<string, unknown> }).client
    snapshots.set(ROOT, [])
    snapshots.set(WT2, [])
    let resolveRemove!: () => void
    ;(store as unknown as { client: Record<string, unknown> }).client.deleteWorktree =
      () => new Promise<void>((r) => (resolveRemove = r))
    projectList = [{ ...project(), sandboxes: [WT2] }]
    store.projectStates.default.currentWorkspaceId = WT1

    const pending = store.removeWorkspace(WT1)
    // 同步段（未 await）：删除态已置位、重入被拒；删当前 worktree 作用域立即跳回项目根
    // （先切换后加载，不等服务端清理完成）
    expect(store.isWorkspaceDeleting("proj1", WT1)).toBe(true)
    expect(await store.removeWorkspace(WT1)).toEqual({ ok: false, error: "deleting" })
    expect(store.isWorkspaceDeleting("proj1", WT1)).toBe(true)
    expect(store.projectStates.default.currentWorkspaceId).toBeNull()
    expect(store.scopeQuery.directory).toBe(ROOT)

    // §3.5 屏障在 DELETE 前多一跳 awaitLocationIdle：让微任务跑完、
    // deleteWorktree 已被调用（resolveRemove 已赋值）再解除
    await new Promise((r) => setTimeout(r, 0))
    resolveRemove()
    const res = await pending
    expect(res.ok).toBe(true)
    expect(store.isWorkspaceDeleting("proj1", WT1)).toBe(false)
    expect(store.workspacesOfProject("proj1").some((w) => w.directory === WT1)).toBe(false)
    expect(store.projectStates.default.currentWorkspaceId).toBeNull()
  })

  it("removeWorkspace 删除失败：删除态复位（行恢复可点），worktree 仍在列表", async () => {
    const cv2f = (store as unknown as { client: Record<string, unknown> }).client
    cv2f.deleteWorktree = async () => {
      throw new Error("git worktree remove failed")
    }

    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(false)
    expect(store.isWorkspaceDeleting("proj1", WT1)).toBe(false)
    expect(store.workspacesOfProject("proj1").some((w) => w.directory === WT1)).toBe(true)
  })

  it("removeWorkspace 恒 force=true（§4.1 2026-10-12 修订）：不再依赖 server forceRequired 分支", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT2, [])
    let seenForce: boolean | undefined
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    cv2.deleteWorktree = async (
      _pid: string,
      _dir: string,
      opts: { force?: boolean } = {},
    ) => {
      seenForce = opts.force
    }
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: WT2, strategy: "git" }]
    projectList = [{ ...project(), sandboxes: [WT2] }]
    await store.syncWorktrees()

    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(true)
    expect(seenForce).toBe(true)
  })

  // ===== 空壳兜底与会话创建闸门（design-worktree-shell-rescue）=====

  /** 活体实测形状（2026-11-03 happy-harbor/proud-moon）：空壳与目录消失 DELETE 同型 */
  function worktreeUnavailableError(): ApiError {
    return new ApiError(400, "unknown", `HTTP 400: Worktree directory unavailable: ${WT1}`, {
      _tag: "WorktreeError",
      name: "WorktreeError",
      data: { message: `Worktree directory unavailable: ${WT1}`, forceRequired: null },
    })
  }

  it("空壳兜底（§3.2）：同型 400 + probe broken → runShell rm（cwd 落点零拼接）+ refresh 代行清理，免二次确认", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    const shellCalls: Array<{ command: string; cwd?: string }> = []
    let refreshed = false
    cv2.deleteWorktree = async () => {
      throw worktreeUnavailableError()
    }
    cv2.probeWorktreeHealth = async () => "broken"
    cv2.runShell = async (command: string, opts: { cwd?: string } = {}) => {
      shellCalls.push({ command, cwd: opts.cwd })
      return { exit: 0, output: "" }
    }
    cv2.refreshWorktrees = async () => {
      refreshed = true
    }
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: WT2, strategy: "git" }]
    projectList = [{ ...project(), sandboxes: [WT2] }]

    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(true)
    // rm 首发且经 cwd 落点（$PWD 由 shell 展开，路径零拼接——§1.2 注入面归零）
    expect(shellCalls[0]).toEqual({ command: 'rm -rf "$PWD"', cwd: WT1 })
    expect(refreshed).toBe(true)
    // prunable 元数据前置清理（2026-11-03 eager-moon 实测）：prune 在分支
    // 处理前发出，清掉 canonical 侧死元数据 → 分支不再被标记检出 → 无误报
    // branchNotice（keptBranch 恒 null）
    expect(shellCalls.map((c) => c.command)).toContain("git worktree prune")
    expect(res.keptBranch).toBeUndefined()
    expect(store.branchNotice).toBeNull()
  })

  it("分支清理 prune 后仍被活 worktree 检出 → branchNotice 保留（零静默丢失语义不变）", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    cv2.runShell = async (command: string) => ({
      // prune/show-ref 过，branch -D 被 git 拒（活 worktree 检出）
      exit: command.startsWith("git branch -D") ? 1 : 0,
      output: "",
    })
    cv2.deleteWorktree = async () => {}
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: WT2, strategy: "git" }]
    projectList = [{ ...project(), sandboxes: [WT2] }]

    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(true)
    expect(res.keptBranch).toBe("opencode/wt1")
    expect(store.branchNotice).toBe("opencode/wt1")
  })

  it("空壳兜底不误伤（§3.1 双判别）：probe ok（活 worktree）→ 不清理，原样失败", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    let rmCalled = false
    let refreshed = false
    cv2.deleteWorktree = async () => {
      throw worktreeUnavailableError()
    }
    cv2.probeWorktreeHealth = async () => "ok"
    cv2.runShell = async () => {
      rmCalled = true
      return { exit: 0, output: "" }
    }
    cv2.refreshWorktrees = async () => {
      refreshed = true
    }

    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(false)
    expect(res.error).toContain("unavailable")
    expect(rmCalled).toBe(false)
    expect(refreshed).toBe(false)
    expect(store.workspacesOfProject("proj1").some((w) => w.directory === WT1)).toBe(true)
  })

  it("unknown 收敛判据（§3.2）：refresh 后库存行仍在（端点故障误报/真异常）→ 放弃，无 rm", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    let rmCalled = false
    cv2.deleteWorktree = async () => {
      throw worktreeUnavailableError()
    }
    cv2.probeWorktreeHealth = async () => "unknown"
    cv2.runShell = async () => {
      rmCalled = true
      return { exit: 0, output: "" }
    }
    cv2.refreshWorktrees = async () => {}
    // 重拉仍含 WT1 = 目录健在（目录消失与端点故障同状 unknown，行在即放弃）
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: WT1 }, { directory: WT2 }]

    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(false)
    expect(rmCalled).toBe(false)
  })

  it("目录消失型兜底（§3.2）：unknown + refresh 后行已消 → 无 rm 清理成功", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    const commands: string[] = []
    let refreshed = false
    cv2.deleteWorktree = async () => {
      throw worktreeUnavailableError()
    }
    cv2.probeWorktreeHealth = async () => "unknown"
    cv2.runShell = async (command: string) => {
      commands.push(command)
      return { exit: 0, output: "" }
    }
    cv2.refreshWorktrees = async () => {
      refreshed = true
    }
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: WT2, strategy: "git" }]
    projectList = [{ ...project(), sandboxes: [WT2] }]

    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(true)
    // 无 rm（目录消失无对象；commands 里只可能有分支清理的 show-ref/branch -D）
    expect(commands).not.toContain('rm -rf "$PWD"')
    expect(refreshed).toBe(true)
  })

  it("非 WorktreeError 失败（网络等）→ 不探测直接呈现错误（§3.1 tag 判别前置）", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    let probed = false
    cv2.deleteWorktree = async () => {
      throw new Error("git worktree remove failed")
    }
    cv2.probeWorktreeHealth = async () => {
      probed = true
      return "broken"
    }

    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(false)
    expect(probed).toBe(false)
  })

  it("rm 失败（exit ≠ 0）→ 放弃兜底，原样失败可重试（§3.2）", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    cv2.deleteWorktree = async () => {
      throw worktreeUnavailableError()
    }
    cv2.probeWorktreeHealth = async () => "broken"
    cv2.runShell = async () => ({ exit: 1, output: "Device or resource busy" })
    cv2.refreshWorktrees = async () => {}

    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(false)
    expect(res.error).toContain("unavailable")
  })

  it("切换探测（§2.1）：broken 登记 + createSession 闸门拦截（不发 POST），ok 清除", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    let health: "ok" | "broken" | "unknown" = "broken"
    cv2.probeWorktreeHealth = async () => health
    let created = false
    cv2.createSession = async () => {
      created = true
      throw new Error("不应到达")
    }

    await store.setCurrentWorkspace(WT1)
    await new Promise((r) => setTimeout(r, 0))
    expect(store.isWorkspaceBroken(WT1)).toBe(true)

    // 闸门：createSession 静默 null，不发带 location 的 POST（省建档燃料）
    store.projectStates.default.currentWorkspaceId = WT1
    expect(await store.createSession()).toBeNull()
    expect(created).toBe(false)

    // 探测转 ok（外部修复/重建后切换）→ 登记清除、会话创建恢复
    health = "ok"
    await store.setCurrentWorkspace(ROOT)
    await store.setCurrentWorkspace(WT1)
    await new Promise((r) => setTimeout(r, 0))
    expect(store.isWorkspaceBroken(WT1)).toBe(false)
  })

  it("切换探测范围（§1.4）：canonical 不探测；探测异常 fail-open 不登记", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    const probed: string[] = []
    cv2.probeWorktreeHealth = async (d: string) => {
      probed.push(d)
      return "broken"
    }
    // canonical 入 sandboxes（作用域可切到根）——canonical 死亡非 worktree 语义，不探测
    store.projects = [{ ...project(), sandboxes: [ROOT, WT1, WT2] }]
    await store.setCurrentWorkspace(ROOT)
    await new Promise((r) => setTimeout(r, 0))
    expect(probed).toEqual([])

    // 探测方法缺失（旧 fake/端点异常）→ fail-open：不登记、不拦会话
    // （catalog 预置非空 models——跳过 createSession 的 1.5s catalog 等待）
    delete cv2.probeWorktreeHealth
    store.modelCatalogs.set(WT1, { agents: [], models: [{ id: "m1" } as never] })
    await store.setCurrentWorkspace(WT1)
    await new Promise((r) => setTimeout(r, 0))
    expect(store.isWorkspaceBroken(WT1)).toBe(false)
    expect(await store.createSession({ openTab: false })).not.toBeNull()
  })

  it("登记生命周期（§2.1）：删除完成（unloadWorktreeDirectory）即移除，重建同名不误拦", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    snapshots.set(ROOT, [])
    cv2.probeWorktreeHealth = async () => "broken"
    cv2.deleteWorktree = async () => {}
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: WT2, strategy: "git" }]
    projectList = [{ ...project(), sandboxes: [WT2] }]
    store.brokenWorkspaces.add(WT1)

    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(true)
    expect(store.isWorkspaceBroken(WT1)).toBe(false)
  })

  it("作用域进入三路径（review 2026-11-03 #1）：跨项目直达工作区（openProject）同样探测登记", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    cv2.probeWorktreeHealth = async () => "broken"

    await store.openProject("proj1", WT1)
    await new Promise((r) => setTimeout(r, 0))
    expect(store.isWorkspaceBroken(WT1)).toBe(true)
  })

  it("启动恢复探测（2026-11-03 复测补丁）：恢复作用域不走 setCurrentWorkspace——probeRestoredWorkspaceScope 登记，闸门不失效", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    let probed = ""
    cv2.probeWorktreeHealth = async (d: string) => {
      probed = d
      return "broken"
    }
    // 持久化恢复态：停在 WT1 作用域（Ctrl+R 后的场景）。connect 全链路在单测
    // 环境不可行（doConnect 自建真实 RestClient）——恢复挂点已抽为单一私有
    // 方法，此处直测（connect 在 refreshAllOpenedProjects 后调用它）
    store.projectStates.default.currentWorkspaceId = WT1
    ;(store as unknown as { probeRestoredWorkspaceScope: () => void }).probeRestoredWorkspaceScope()
    await new Promise((r) => setTimeout(r, 0))
    expect(probed).toBe(WT1)
    expect(store.isWorkspaceBroken(WT1)).toBe(true)
    // 闸门生效：会话创建被拦（快路径）
    expect(await store.createSession({ openTab: false })).toBeNull()
  })

  it("createSession 兜底校验（2026-11-03 复测补丁二）：登记集未命中时实时探测——broken 现场登记并拦，不发 POST", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    store.modelCatalogs.set(WT1, { agents: [], models: [{ id: "m1" } as never] })
    let created = false
    cv2.createSession = async () => {
      created = true
      throw new Error("不应到达")
    }
    // 登记集为空（模拟探测挂点漏覆盖/陈旧）——兜底实时探测拦下
    cv2.probeWorktreeHealth = async () => "broken"
    store.projectStates.default.currentWorkspaceId = WT1
    expect(await store.createSession({ openTab: false })).toBeNull()
    expect(created).toBe(false)
    // 现场登记后红字数据源就位；后续走快路径
    expect(store.isWorkspaceBroken(WT1)).toBe(true)
  })

  it("createSession 兜底校验 fail-open：ok / unknown / 探测方法缺失均放行，canonical 与非 worktree 目录不探测", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    store.modelCatalogs.set(WT1, { agents: [], models: [{ id: "m1" } as never] })
    store.modelCatalogs.set(ROOT, { agents: [], models: [{ id: "m1" } as never] })

    // ok：放行（会话正常创建）
    store.projectStates.default.currentWorkspaceId = WT1
    cv2.probeWorktreeHealth = async () => "ok"
    expect(await store.createSession({ openTab: false })).not.toBeNull()

    // unknown：放行（目录消失与端点故障同状，不误拦）
    cv2.probeWorktreeHealth = async () => "unknown"
    expect(await store.createSession({ openTab: false })).not.toBeNull()

    // 探测方法缺失（旧 fake/端点异常）：不抛、放行
    delete cv2.probeWorktreeHealth
    expect(await store.createSession({ openTab: false })).not.toBeNull()

    // canonical 作用域（项目根）：不探测（canonical 排除）——探测方法缺失也不影响
    store.projectStates.default.currentWorkspaceId = null
    expect(await store.createSession({ openTab: false })).not.toBeNull()
  })

  it("同目录重切早退探测（2026-11-03 复测补丁）：点击当前工作区行 = 交互时点，登记随最新探测刷新", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    let health: "ok" | "broken" | "unknown" = "broken"
    let probes = 0
    cv2.probeWorktreeHealth = async () => {
      probes += 1
      return health
    }

    await store.setCurrentWorkspace(WT1)
    await new Promise((r) => setTimeout(r, 0))
    expect(store.isWorkspaceBroken(WT1)).toBe(true)

    // 外部修复 .git 后重切同一行（早退路径）：探测重跑、登记清除
    health = "ok"
    await store.setCurrentWorkspace(WT1)
    await new Promise((r) => setTimeout(r, 0))
    expect(probes).toBe(2)
    expect(store.isWorkspaceBroken(WT1)).toBe(false)
  })

  it("收敛判据重拉失败同判放弃（review 2026-11-03 #2）：unknown + listWorktrees 失败 → 原样失败，不走成功链", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    cv2.deleteWorktree = async () => {
      throw worktreeUnavailableError()
    }
    cv2.probeWorktreeHealth = async () => "unknown"
    cv2.runShell = async () => ({ exit: 0, output: "" })
    cv2.refreshWorktrees = async () => {}
    cv2.listWorktrees = async () => {
      throw new Error("network down")
    }
    let evicted = false
    cv2.evictLocation = async () => {
      evicted = true
    }

    const res = await store.removeWorkspace(WT1)
    // 诚实失败：不 evict / 不登记最近删除集 / 行保留（成功链整段不走）
    expect(res.ok).toBe(false)
    expect(evicted).toBe(false)
    expect(
      (store as unknown as { recentlyDeletedLocations: Map<string, number> }).recentlyDeletedLocations.has(WT1),
    ).toBe(false)
    expect(store.workspacesOfProject("proj1").some((w) => w.directory === WT1)).toBe(true)
  })

  it("requestWorktreeDelete 预检流转（§4.1）：checking → dirty/clean/error，弹窗态联动", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    store.projects = [project()]
    const files = [{ file: "a.txt", additions: 1, deletions: 0, status: "modified" as const }]
    let resolveStatus!: (f: typeof files | []) => void
    cv2.vcsStatus = () => new Promise((r) => (resolveStatus = r))

    store.requestWorktreeDelete(WT1)
    expect(store.pendingWorktreeDelete).toEqual({ directory: WT1, projectId: "proj1" })
    expect(store.dirtyCheckFor("proj1", WT1)).toEqual({ state: "checking" })

    resolveStatus(files)
    await new Promise((r) => setTimeout(r, 0))
    expect(store.dirtyCheckFor("proj1", WT1)).toEqual({ state: "dirty", count: 1 })

    // 重开重置预检：clean 落地
    store.requestWorktreeDelete(WT1)
    expect(store.dirtyCheckFor("proj1", WT1)).toEqual({ state: "checking" })
    resolveStatus([])
    await new Promise((r) => setTimeout(r, 0))
    expect(store.dirtyCheckFor("proj1", WT1)).toEqual({ state: "clean" })

    // 预检失败：error 态（不阻塞确认）
    cv2.vcsStatus = async () => {
      throw new Error("vcs unavailable")
    }
    store.requestWorktreeDelete(WT1)
    await new Promise((r) => setTimeout(r, 0))
    expect(store.dirtyCheckFor("proj1", WT1)).toEqual({ state: "error" })

    // 取消：弹窗与预检态一并清位
    store.cancelWorktreeDelete()
    expect(store.pendingWorktreeDelete).toBeNull()
    expect(store.dirtyCheckFor("proj1", WT1)).toBeUndefined()
  })

  it("requestWorktreeDelete 过期预检丢弃：弹窗关闭/换目标后旧结果不落地", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    store.projects = [project()]
    const files = [{ file: "b.txt", additions: 0, deletions: 2, status: "modified" as const }]
    let resolveStatus!: (f: typeof files | []) => void
    cv2.vcsStatus = () => new Promise((r) => (resolveStatus = r))

    store.requestWorktreeDelete(WT1)
    store.cancelWorktreeDelete()
    resolveStatus(files)
    await new Promise((r) => setTimeout(r, 0))
    // 弹窗已关：迟到的预检结果不得写入（防下次重开闪旧态）
    expect(store.dirtyCheckFor("proj1", WT1)).toBeUndefined()
    expect(store.pendingWorktreeDelete).toBeNull()
  })

  it("openFileTab revealLine：携带时设置，无锚点调用时清除残留", () => {
    snapshots.set(ROOT, [])
    store.openFileTab(ROOT + "/a.md", 42)
    const tab = store.tabs.find((t) => t.key === `file:${ROOT}/a.md`)!
    expect(tab.revealLine).toBe(42)

    // 复用已开 Tab 且不传 revealLine → 清除残留（防过时行号强制源码模式）
    store.openFileTab(ROOT + "/a.md")
    expect(store.tabs.find((t) => t.key === `file:${ROOT}/a.md`)?.revealLine).toBeUndefined()
  })

  it("consumeFileReveal：清锚定残留（FileView 一次性消费），无锚点不动作", () => {
    snapshots.set(ROOT, [])
    let emits = 0
    const unsub = store.subscribe(() => {
      emits++
    })
    store.openFileTab(ROOT + "/b.md", 42)
    store.consumeFileReveal(ROOT + "/b.md")
    expect(store.tabs.find((t) => t.key === `file:${ROOT}/b.md`)?.revealLine).toBeUndefined()
    expect(emits).toBeGreaterThan(0)
    // 无锚点重复消费：不动作（不再 emit）
    const before = emits
    store.consumeFileReveal(ROOT + "/b.md")
    expect(emits).toBe(before)
    unsub()
  })
})

describe("先切换后加载：openProject 直达工作区", () => {
  it("跨项目直达 worktree 单次切换；幻影 worktree 落回主工作区", async () => {
    const p2: Project = {
      id: "proj2",
      worktree: "/other",
      time: { created: 0, updated: 0 },
      sandboxes: ["/other/wt9"],
    }
    store.projects = [project(), p2]
    snapshots.set("/other", [])
    snapshots.set("/other/wt9", [])

    await store.openProject("proj2", "/other/wt9")
    expect(store.currentProject?.id).toBe("proj2")
    expect(store.projectStates.default.currentWorkspaceId).toBe("/other/wt9")
    expect(store.scopeQuery.directory).toBe("/other/wt9")

    await store.openProject("proj2", "/phantom")
    expect(store.projectStates.default.currentWorkspaceId).toBeNull()
    expect(store.scopeQuery.directory).toBe("/other")
  })
})

describe("worktree 事件（M3a v2 语义：reconcile 取代 dispose 链）", () => {
  const WT3 = "/repo/.git/opencode-worktrees/wt3"

  function dispatch(dir: string, ev: { type: string; properties: unknown }, meta?: { project?: string }) {
    ;(store as unknown as { handleEvent: (d: string, e: unknown, m?: unknown) => void }).handleEvent(dir, ev, meta)
  }

  it("worktree.ready（v2 无信封 project 字段）：syncWorktrees 重拉项目全集", async () => {
    projectList = [{ ...project(), sandboxes: [WT1, WT2, WT3] }]
    dispatch(WT3, { type: "worktree.ready", properties: { name: "wt3" } })
    await vi.waitFor(() =>
      expect(store.workspacesOfProject("proj1").some((w) => w.directory === WT3)).toBe(true),
    )
  })

  it("worktree.updated（data.projectID）：已打开项目重拉；未打开跳过", async () => {
    projectList = [{ ...project(), sandboxes: [WT1, WT2, WT3] }]
    dispatch(WT3, { type: "worktree.updated", properties: { projectID: "proj1" } })
    await vi.waitFor(() =>
      expect(store.workspacesOfProject("proj1").some((w) => w.directory === WT3)).toBe(true),
    )
    projectList = [{ ...project(), sandboxes: [WT1, WT2] }]
    dispatch(WT3, { type: "worktree.updated", properties: { projectID: "unknown" } })
    await new Promise((r) => setTimeout(r, 10))
    // 未打开项目 = 跳过：不重拉（WT3 保持旧值——陈旧列表，重开时刷新）
    expect(store.workspacesOfProject("proj1").some((w) => w.directory === WT3)).toBe(true)
  })
})

describe("worktree 库存（v2 权威源，2026-09-29：sandboxes 冻结）", () => {
  /** v2 GA 事实：create/remove 只写 WorktreeTable（GET /api/worktree），
   *  Project.sandboxes 是冻结 legacy 列——含已删幽灵、缺新建。默认 fake 无
   *  listWorktrees（= 旧 server 无端点，回退 sandboxes）；本组用例显式挂载。 */
  function fakeClient() {
    return (store as unknown as { client: Record<string, unknown> }).client
  }

  it("库存为准渲染：幽灵不渲染、仅库存有的新建可见，库存 union 进 sandboxes", async () => {
    const WT3 = "/repo/.git/opencode-worktrees/wt3"
    const GHOST = "/repo/.git/opencode-worktrees/ghost"
    // sandboxes 冻结态：残留幽灵 GHOST、缺他端新建 WT3
    projectList = [{ ...project(), sandboxes: [WT1, WT2, GHOST] }]
    const cv2 = fakeClient()
    // server 返回创建逆序（新创建的在上）
    cv2.listWorktrees = async () => [
      { directory: ROOT },
      { directory: WT3, strategy: "git" },
      { directory: WT2, strategy: "git" },
      { directory: WT1, strategy: "git" },
    ]
    await store.syncWorktrees()
    const dirs = store.workspacesOfProject("proj1").map((w) => w.directory)
    // 客户端反转为创建顺序（新建的在最后）
    expect(dirs).toEqual([WT1, WT2, WT3])
    // 库存目录 union 进内部 sandboxes：事件闸门/作用域/快照目录集受益
    const sandboxes = store.projects.find((p) => p.id === "proj1")?.sandboxes
    expect(sandboxes).toContain(WT3)
    expect(sandboxes).toContain(GHOST) // 幽灵保留（闸门无害，仅不渲染）
  })

  it("createWorkspace：裸 {directory} 响应解析 + 库存刷新后默认切换到新 worktree", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
    const NEW = "/data/worktree/abc123/wt-new"
    const cv2 = fakeClient()
    // 2.0.18 活体：响应是裸对象（旧代码按 {data:...} envelope 解析 → directory
    // undefined → TypeError → UI 报创建失败）
    cv2.createWorktree = async () => ({ directory: NEW })
    cv2.listWorktrees = async () => [
      { directory: ROOT },
      { directory: WT1, strategy: "git" },
      { directory: WT2, strategy: "git" },
      { directory: NEW, strategy: "git" },
    ]
    const res = await store.createWorkspace()
    expect(res.ok).toBe(true)
    // 库存含新目录 → 合并进 sandboxes → 幻影防御通过 → 切换生效
    expect(store.currentWorkspace?.directory).toBe(NEW)
    expect(store.workspacesOfProject("proj1").some((w) => w.directory === NEW)).toBe(true)
  })

  it("他端删除走库存 diff（sandboxes 冻结不变）——卸载消失目录的会话/Tab；pty 清理不发死目录 deletePty（todo-error-body-tag #3）", async () => {
    // v2 GA 后创建的 worktree 只进库存（sandboxes 从无它）——他端 DELETE 移除库存行
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    store.sessionsByProject.set("proj1", sessionsOf(s2))
    store.tabMemory = { default: { [WT1]: { projectId: "proj1", tabs: ["s2"], active: "s2" } } }
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [s2])
    snapshots.set(WT2, [])
    projectList = [{ ...project(), sandboxes: [WT2] }]
    const cv2 = fakeClient()
    cv2.refreshWorktrees = async () => {}
    const ptyDeletes: string[] = []
    cv2.deletePty = async (id: string, d: string) => {
      ptyDeletes.push(`${id}:${d}`)
    }
    let dropped = false
    cv2.listWorktrees = async () =>
      dropped
        ? [{ directory: ROOT }, { directory: WT2, strategy: "git" }]
        : [{ directory: ROOT }, { directory: WT1, strategy: "git" }, { directory: WT2, strategy: "git" }]
    // 首轮：库存载入 + 合并（setCurrentWorkspace 的幻影防御依赖合并后的 sandboxes）
    await store.syncWorktrees()
    await store.setCurrentWorkspace(WT1)
    expect(store.tabs.some((t) => t.key === "chat:s2")).toBe(true)
    // 活目录终端（卸载前在 WT1 开着 live pty）
    store.tabs.push({ kind: "terminal", key: "terminal:pty_b", projectId: "proj1", directory: WT1, title: "t" })
    ;(store as unknown as { ptyRuntimes: Map<string, { exited: boolean }> }).ptyRuntimes.set("pty_b", {
      exited: false,
    })
    // 他端删除：库存行消失（sandboxes/projectList 不变）
    dropped = true
    await store.syncWorktrees()
    expect(store.workspacesOfProject("proj1").some((w) => w.directory === WT1)).toBe(false)
    expect(store.tabs.some((t) => t.directory === WT1)).toBe(false)
    // 卸载后内部 sandboxes 剥离（防 60s diff 重复卸载）
    expect(store.projects.find((p) => p.id === "proj1")?.sandboxes).not.toContain(WT1)
    // 库存行消失 = 目录已死：unload 内 pty 清理跳过 server deletePty（燃料防御）
    expect(ptyDeletes).toEqual([])
  })

  it("removeWorkspace：库存行随 DELETE 消失（v2 权威源刷新，非 sandboxes）", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT2, [])
    const wtOnly = new Set([WT1])
    const cv2 = fakeClient()
    cv2.deleteWorktree = async () => {}
    cv2.listWorktrees = async () =>
      wtOnly.has(WT1)
        ? [{ directory: ROOT }, { directory: WT1, strategy: "git" }, { directory: WT2, strategy: "git" }]
        : [{ directory: ROOT }, { directory: WT2, strategy: "git" }]
    projectList = [{ ...project(), sandboxes: [WT1, WT2] }]
    await store.syncWorktrees()
    expect(store.workspacesOfProject("proj1").some((w) => w.directory === WT1)).toBe(true)
    wtOnly.delete(WT1)
    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(true)
    expect(store.workspacesOfProject("proj1").some((w) => w.directory === WT1)).toBe(false)
  })

  it("removeWorkspace location evict（design-worktree-sync §3.4）：DELETE 成功后必调 evictLocation（目录参数）", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT2, [])
    const evicted: string[] = []
    const cv2 = fakeClient()
    cv2.deleteWorktree = async () => {}
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: WT2, strategy: "git" }]
    cv2.evictLocation = async (dir: string) => {
      evicted.push(dir)
    }
    projectList = [{ ...project(), sandboxes: [WT1, WT2] }]
    await store.syncWorktrees()
    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(true)
    // 断燃料 6：warm location 被逐出，server 5 分钟刷新不再重解析死目录
    expect(evicted).toEqual([WT1])
  })

  it("removeWorkspace 删除失败不 evict：location 保留是正确行为（worktree 未删）", async () => {
    const evicted: string[] = []
    const cv2 = fakeClient()
    cv2.deleteWorktree = async () => {
      throw new Error("git worktree remove failed")
    }
    cv2.evictLocation = async (dir: string) => {
      evicted.push(dir)
    }
    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(false)
    expect(evicted).toEqual([])
  })

  it("removeWorkspace location 屏障（design-worktree-sync §3.5）：suspend 先行、awaitIdle 紧贴 DELETE、finally resume", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT2, [])
    const calls: string[] = []
    const cv2 = fakeClient()
    cv2.deleteWorktree = async (_p: string, d: string) => {
      calls.push(`delete:${d}`)
    }
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: WT2, strategy: "git" }]
    cv2.suspendLocationRequests = (d: string) => calls.push(`suspend:${d}`)
    cv2.resumeLocationRequests = (d: string) => calls.push(`resume:${d}`)
    cv2.awaitLocationIdle = async (d: string) => {
      calls.push(`idle:${d}`)
    }
    projectList = [{ ...project(), sandboxes: [WT1, WT2] }]
    await store.syncWorktrees()
    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(true)
    // 顺序契约：挂起先于一切 await；idle 紧贴 DELETE 之前；resume 收尾（finally）
    expect(calls[0]).toBe(`suspend:${WT1}`)
    expect(calls.indexOf(`idle:${WT1}`)).toBeLessThan(calls.indexOf(`delete:${WT1}`))
    expect(calls[calls.length - 1]).toBe(`resume:${WT1}`)
  })

  it("removeWorkspace 删除失败也 resume（屏障不悬挂——目录未删成须恢复请求）", async () => {
    const calls: string[] = []
    const cv2 = fakeClient()
    cv2.deleteWorktree = async () => {
      throw new Error("git worktree remove failed")
    }
    cv2.suspendLocationRequests = (d: string) => calls.push(`suspend:${d}`)
    cv2.resumeLocationRequests = (d: string) => calls.push(`resume:${d}`)
    cv2.awaitLocationIdle = async (d: string) => {
      calls.push(`idle:${d}`)
    }
    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(false)
    expect(calls).toEqual([`suspend:${WT1}`, `idle:${WT1}`, `resume:${WT1}`])
  })

  it("removeWorkspace evict 失败不阻塞删除：端点被升级移除/网络失败（best-effort 降级兼容）", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT2, [])
    const cv2 = fakeClient()
    cv2.deleteWorktree = async () => {}
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: WT2, strategy: "git" }]
    // server 升级移除/改名 /api/debug/location → 404/405；网络失败同路径
    cv2.evictLocation = async () => {
      throw new Error("debug endpoint gone")
    }
    projectList = [{ ...project(), sandboxes: [WT1, WT2] }]
    await store.syncWorktrees()
    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(true)
    expect(store.workspacesOfProject("proj1").some((w) => w.directory === WT1)).toBe(false)
  })

  it("createWorkspace 分支挂载（design-worktree-branch-fork-base §3.1）：从 canonical 当前分支拉出，reflog 记 fork 来源", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
    const NEW = "/data/worktree/abc123/wt-new"
    const cv2 = fakeClient()
    cv2.createWorktree = async () => ({ directory: NEW })
    cv2.listWorktrees = async () => [
      { directory: ROOT },
      { directory: WT1, strategy: "git" },
      { directory: WT2, strategy: "git" },
      { directory: NEW, strategy: "git" },
    ]
    const shells: Array<{ command: string; cwd?: string }> = []
    cv2.runShell = async (command: string, opts: { cwd?: string } = {}) => {
      shells.push({ command, ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}) })
      if (command === "git symbolic-ref --short HEAD") return { exit: 0, output: "main\n" }
      if (command === "git rev-parse HEAD main")
        return { exit: 0, output: `${"a".repeat(40)}\n${"a".repeat(40)}\n` }
      return { exit: 0, output: "切换到一个新分支" }
    }
    const res = await store.createWorkspace()
    expect(res.ok).toBe(true)
    // 三步：fork 基准（cwd=canonical）→ 起点一致性校验（cwd=worktree，两行
    // SHA 严格相等）→ switch -c <branch> <fork>（reflog 记 Created from main）
    expect(shells).toEqual([
      { command: "git symbolic-ref --short HEAD", cwd: ROOT },
      { command: "git rev-parse HEAD main", cwd: NEW },
      { command: "git switch -c opencode/wt-new main", cwd: NEW },
    ])
  })

  it("createWorkspace fork 探测降级：canonical detached（symbolic-ref exit ≠ 0）→ 现状无起点命令", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
    const NEW = "/data/worktree/abc123/wt-new"
    const cv2 = fakeClient()
    cv2.createWorktree = async () => ({ directory: NEW })
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: NEW, strategy: "git" }]
    const shells: Array<{ command: string; cwd?: string }> = []
    cv2.runShell = async (command: string, opts: { cwd?: string } = {}) => {
      shells.push({ command, ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}) })
      if (command === "git symbolic-ref --short HEAD")
        return { exit: 1, output: "fatal: ref HEAD is not a symbolic ref" }
      return { exit: 0, output: "切换到一个新分支" }
    }
    const res = await store.createWorkspace()
    expect(res.ok).toBe(true)
    // fork 探测失败只降级记录，不放弃挂载：不发 rev-parse，switch 无起点
    expect(shells).toEqual([
      { command: "git symbolic-ref --short HEAD", cwd: ROOT },
      { command: "git switch -c opencode/wt-new", cwd: NEW },
    ])
  })

  it("createWorkspace fork 探测降级：base 名守卫不过（git 输出含空格）→ 不发 rev-parse，无起点挂载", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
    const NEW = "/data/worktree/abc123/wt-new"
    const cv2 = fakeClient()
    cv2.createWorktree = async () => ({ directory: NEW })
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: NEW, strategy: "git" }]
    const shells: Array<{ command: string; cwd?: string }> = []
    cv2.runShell = async (command: string, opts: { cwd?: string } = {}) => {
      shells.push({ command, ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}) })
      if (command === "git symbolic-ref --short HEAD") return { exit: 0, output: "bad name\n" }
      return { exit: 0, output: "切换到一个新分支" }
    }
    await store.createWorkspace()
    expect(shells).toEqual([
      { command: "git symbolic-ref --short HEAD", cwd: ROOT },
      { command: "git switch -c opencode/wt-new", cwd: NEW },
    ])
  })

  it("createWorkspace fork 探测降级：起点不一致（canonical 前移，rev-parse 两行不等）→ 无起点挂载", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
    const NEW = "/data/worktree/abc123/wt-new"
    const cv2 = fakeClient()
    cv2.createWorktree = async () => ({ directory: NEW })
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: NEW, strategy: "git" }]
    const shells: Array<{ command: string; cwd?: string }> = []
    cv2.runShell = async (command: string, opts: { cwd?: string } = {}) => {
      shells.push({ command, ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}) })
      if (command === "git symbolic-ref --short HEAD") return { exit: 0, output: "main\n" }
      if (command === "git rev-parse HEAD main")
        // worktree 快照（HEAD）≠ base 当前 tip：canonical 在创建与挂载间前移
        return { exit: 0, output: `${"a".repeat(40)}\n${"b".repeat(40)}\n` }
      return { exit: 0, output: "切换到一个新分支" }
    }
    await store.createWorkspace()
    expect(shells).toEqual([
      { command: "git symbolic-ref --short HEAD", cwd: ROOT },
      { command: "git rev-parse HEAD main", cwd: NEW },
      { command: "git switch -c opencode/wt-new", cwd: NEW },
    ])
  })

  it("createWorkspace fork 探测降级：rev-parse exit ≠ 0（base 分支已删）→ 无起点挂载", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
    const NEW = "/data/worktree/abc123/wt-new"
    const cv2 = fakeClient()
    cv2.createWorktree = async () => ({ directory: NEW })
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: NEW, strategy: "git" }]
    const shells: Array<{ command: string; cwd?: string }> = []
    cv2.runShell = async (command: string, opts: { cwd?: string } = {}) => {
      shells.push({ command, ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}) })
      if (command === "git symbolic-ref --short HEAD") return { exit: 0, output: "main\n" }
      if (command === "git rev-parse HEAD main")
        return { exit: 1, output: `fatal: ambiguous argument 'main'` }
      return { exit: 0, output: "切换到一个新分支" }
    }
    await store.createWorkspace()
    expect(shells).toEqual([
      { command: "git symbolic-ref --short HEAD", cwd: ROOT },
      { command: "git rev-parse HEAD main", cwd: NEW },
      { command: "git switch -c opencode/wt-new", cwd: NEW },
    ])
  })

  it("createWorkspace fork 探测降级：canonical 缺失 → 不发 symbolic-ref，无起点挂载", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
    const NEW = "/data/worktree/abc123/wt-new"
    const cv2 = fakeClient()
    cv2.createWorktree = async () => ({ directory: NEW })
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: NEW, strategy: "git" }]
    store.projects = [{ ...project(), worktree: "" }]
    const shells: Array<{ command: string; cwd?: string }> = []
    cv2.runShell = async (command: string, opts: { cwd?: string } = {}) => {
      shells.push({ command, ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}) })
      return { exit: 0, output: "切换到一个新分支" }
    }
    await store.createWorkspace()
    expect(shells).toEqual([{ command: "git switch -c opencode/wt-new", cwd: NEW }])
  })

  it("createWorkspace 撞名重试：同名残留分支 → <name>-<rand> 后缀（重试沿用同一 fork 基准）", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
    const NEW = "/data/worktree/abc123/wt-new"
    const cv2 = fakeClient()
    cv2.createWorktree = async () => ({ directory: NEW })
    cv2.listWorktrees = async () => [
      { directory: ROOT },
      { directory: NEW, strategy: "git" },
    ]
    const switches: string[] = []
    cv2.runShell = async (command: string) => {
      if (command === "git symbolic-ref --short HEAD") return { exit: 0, output: "main\n" }
      if (command === "git rev-parse HEAD main")
        return { exit: 0, output: `${"a".repeat(40)}\n${"a".repeat(40)}\n` }
      if (command.startsWith("git switch -c ")) {
        switches.push(command)
        return switches.length === 1
          ? { exit: 1, output: "fatal: a branch named ... already exists" }
          : { exit: 0, output: "切换到一个新分支" }
      }
      // show-ref 探测：exit 0 = 分支已存在（撞名成立才值得重试）
      return { exit: 0, output: "" }
    }
    const res = await store.createWorkspace()
    expect(res.ok).toBe(true)
    expect(switches[0]).toBe("git switch -c opencode/wt-new main")
    expect(switches).toHaveLength(2)
    // rand 换的是分支名不是起点（fork 基准沿用）
    expect(switches[1]).toMatch(/^git switch -c opencode\/wt-new-[a-z0-9]{1,4} main$/)
  })

  it("createWorkspace 挂载降级：/api/shell 异常不阻塞创建（保持 detached）", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
    const NEW = "/data/worktree/abc123/wt-new"
    const cv2 = fakeClient()
    cv2.createWorktree = async () => ({ directory: NEW })
    cv2.listWorktrees = async () => [
      { directory: ROOT },
      { directory: WT1, strategy: "git" },
      { directory: WT2, strategy: "git" },
      { directory: NEW, strategy: "git" },
    ]
    // 旧 v2 无 /api/shell / 网络异常：fork 探测与挂载全失败降级，创建流程照常完成
    cv2.runShell = async () => {
      throw new Error("shell endpoint unavailable")
    }
    const res = await store.createWorkspace()
    expect(res.ok).toBe(true)
    expect(store.currentWorkspace?.directory).toBe(NEW)
  })

  it("removeWorkspace 分支清理（§2.3）：直接 -D 删除分支（无论是否已并入）", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT2, [])
    const cv2 = fakeClient()
    cv2.deleteWorktree = async () => {}
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: WT2, strategy: "git" }]
    projectList = [{ ...project(), sandboxes: [WT1, WT2] }]
    const shells: Array<{ command: string; cwd?: string }> = []
    cv2.runShell = async (command: string, opts: { cwd?: string } = {}) => {
      shells.push({ command, ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}) })
      return { exit: 0, output: "" }
    }
    await store.syncWorktrees()
    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(true)
    expect(res.keptBranch).toBeUndefined()
    // canonical 下直接删分支（worktree 目录已删，不能 -C 进去）
    expect(shells.some((s) => s.command === "git branch -D opencode/wt1" && s.cwd === ROOT)).toBe(true)
    // 第二个 worktree 也直接删
    const res2 = await store.removeWorkspace(WT2)
    expect(res2.ok).toBe(true)
    expect(res2.keptBranch).toBeUndefined()
    expect(shells.some((s) => s.command === "git branch -D opencode/wt2" && s.cwd === ROOT)).toBe(true)
  })

  it("removeWorkspace 无同名分支（外部 worktree/降级挂载）：不做分支处理", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT2, [])
    const cv2 = fakeClient()
    cv2.deleteWorktree = async () => {}
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: WT2, strategy: "git" }]
    projectList = [{ ...project(), sandboxes: [WT1, WT2] }]
    const commands: string[] = []
    cv2.runShell = async (command: string) => {
      commands.push(command)
      // show-ref exit 1 = 分支不存在
      return { exit: 1, output: "" }
    }
    await store.syncWorktrees()
    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(true)
    expect(res.keptBranch).toBeUndefined()
    expect(store.branchNotice).toBeNull()
    // prune（prunable 元数据前置清理，2026-11-03）+ 一次存在性探测，无
    // for-each-ref / branch -D
    expect(commands).toEqual([
      "git worktree prune",
      `git show-ref --verify --quiet refs/heads/opencode/wt1`,
    ])
  })

  it("非 slug 目录名跳过分支管理（review Finding 1）：挂载与清理均不发 shell", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT2, [])
    const cv2 = fakeClient()
    cv2.deleteWorktree = async () => {}
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: WT2, strategy: "git" }]
    projectList = [{ ...project(), sandboxes: [WT1, WT2] }]
    const shells: string[] = []
    cv2.runShell = async (command: string) => {
      shells.push(command)
      return { exit: 0, output: "" }
    }
    await store.syncWorktrees()
    // 清理：外部 worktree 目录名含空格/大写（库存可见、UI 可删）→ 不发 shell
    const res = await store.removeWorkspace("/repo/.git/opencode-worktrees/My Dir")
    expect(res.ok).toBe(true)
    expect(res.keptBranch).toBeUndefined()
    // 挂载：server 返回非 slug 名（大写）→ 不发 shell，创建流程照常完成
    const NEW = "/data/worktree/abc123/NotSlug"
    cv2.createWorktree = async () => ({ directory: NEW })
    const res2 = await store.createWorkspace()
    expect(res2.ok).toBe(true)
    expect(shells).toEqual([])
  })

  it("removeWorkspace -D 失败走保留路径（review Finding 2）：keptBranch + 提示兜底", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT2, [])
    const cv2 = fakeClient()
    cv2.deleteWorktree = async () => {}
    cv2.listWorktrees = async () => [{ directory: ROOT }, { directory: WT2, strategy: "git" }]
    projectList = [{ ...project(), sandboxes: [WT1, WT2] }]
    cv2.runShell = async (command: string) => {
      if (command.includes("show-ref")) return { exit: 0, output: "" }
      // branch -D 失败（如分支被另一 worktree 检出）
      return { exit: 1, output: "error: cannot delete branch checked out" }
    }
    await store.syncWorktrees()
    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(true)
    expect(res.keptBranch).toBe("opencode/wt1")
    expect(store.branchNotice).toBe("opencode/wt1")
  })
})

describe("死目录错误语义化（todo-error-body-tag：_tag 判别 / 静默吸收 / 被动确证）", () => {
  function fakeClient() {
    return (store as unknown as { client: Record<string, unknown> }).client
  }

  /** LocationNotFoundError 真实形状（2.1.3 扁平 _tag 体，活体 2026-10-25） */
  function locationNotFound(directory: string): ApiError {
    return new ApiError(404, "not-found", `HTTP 404: Location not found: ${directory}`, {
      _tag: "LocationNotFoundError",
      location: { directory },
      message: `Location not found: ${directory}`,
    })
  }

  function pushDiffTab(directory: string) {
    store.tabs.push({ kind: "diff", key: diffTabKey(directory), projectId: "proj1", directory, title: "diff" })
  }

  it("loadDiffTab：LocationNotFoundError 静默吸收（无错误态、旧数据保留）；文件级 404 照旧上错误态", async () => {
    const cv2 = fakeClient()
    pushDiffTab(WT1)
    const files = [
      { file: "a.ts", patch: "", additions: 0, deletions: 0, status: "modified" },
    ] as FileDiff[]
    cv2.listVcsDiff = async () => files
    await store.loadDiffTab("uncommitted", WT1)
    expect(store.diffData.get(diffDataKey("uncommitted", WT1))).toMatchObject({ files, error: undefined })
    // 死目录 404（_tag 判别）：吸收——旧 files 保留、不落 error（Tab 随 unload 关闭）
    cv2.listVcsDiff = async () => {
      throw locationNotFound(WT1)
    }
    await store.loadDiffTab("uncommitted", WT1)
    const absorbed = store.diffData.get(diffDataKey("uncommitted", WT1))
    expect(absorbed?.error).toBeUndefined()
    expect(absorbed?.files).toEqual(files)
    // 文件级 404（FileNotFound，无 LocationNotFound tag）：不在吸收面，照旧错误态
    cv2.listVcsDiff = async () => {
      throw new ApiError(404, "not-found", "HTTP 404: File not found", { _tag: "FileNotFoundError" })
    }
    await store.loadDiffTab("uncommitted", WT1)
    expect(store.diffData.get(diffDataKey("uncommitted", WT1))?.error).toBeTruthy()
  })

  it("吸收判别三源：删除窗口/最近删除集内的任意失败也吸收（旧 server 无 _tag 的兜底）", async () => {
    const cv2 = fakeClient()
    pushDiffTab(WT2)
    cv2.listVcsDiff = async () => {
      throw new ApiError(500, "server", "HTTP 500")
    }
    const priv = store as unknown as {
      deletingWorkspaces: Set<string>
      noteLocationDeleted: (d: string) => void
      recentlyDeletedLocations: Map<string, number>
    }
    // ① 删除窗口（removeWorkspace 在途）：gate 拒绝/窗口内落地的失败同归预期
    priv.deletingWorkspaces.add(`proj1\u0000${WT2}`)
    await store.loadDiffTab("uncommitted", WT2)
    expect(store.diffData.get(diffDataKey("uncommitted", WT2))?.error).toBeUndefined()
    // ② 最近删除集（本端删除后迟到请求）
    priv.deletingWorkspaces.clear()
    priv.noteLocationDeleted(WT2)
    await store.loadDiffTab("uncommitted", WT2)
    expect(store.diffData.get(diffDataKey("uncommitted", WT2))?.error).toBeUndefined()
    // ③ 无死目录上下文的普通失败：不吸收
    priv.recentlyDeletedLocations.clear()
    await store.loadDiffTab("uncommitted", WT2)
    expect(store.diffData.get(diffDataKey("uncommitted", WT2))?.error).toBe("HTTP 500")
  })

  it("loadFileContent：LocationNotFoundError 吸收回滚（首开不落错误态）；普通网络错误照旧", async () => {
    const cv2 = fakeClient()
    cv2.readFileContent = async () => {
      throw locationNotFound(WT1)
    }
    await store.loadFileContent(`${WT1}/a.ts`, WT1)
    // 首开无旧条目：回滚 = 删除在途条目（不落 error）
    expect(store.fileContents.has(`${WT1}/a.ts`)).toBe(false)
    cv2.readFileContent = async () => {
      throw new ApiError(0, "network", "无法连接服务器")
    }
    await store.loadFileContent(`${WT1}/a.ts`, WT1)
    expect(store.fileContents.get(`${WT1}/a.ts`)?.error).toBeTruthy()
  })

  it("handleDeadLocation（被动确证 #3）：删除窗口不抢跑；确证即 evict + 库存剥离 + 卸载（pty 不发死目录 deletePty）；重复回执幂等", async () => {
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    store.sessionsByProject.set("proj1", sessionsOf(s2))
    store.tabs.push({ kind: "file", key: `file:${WT1}/a.ts`, projectId: "proj1", directory: WT1, title: "a.ts" })
    store.tabs.push({ kind: "terminal", key: "terminal:pty_a", projectId: "proj1", directory: WT1, title: "t" })
    ;(store as unknown as { ptyRuntimes: Map<string, { exited: boolean }> }).ptyRuntimes.set("pty_a", {
      exited: false,
    })
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [s2])
    snapshots.set(WT2, [])
    const cv2 = fakeClient()
    const evicts: string[] = []
    cv2.evictLocation = async (d: string) => {
      evicts.push(d)
    }
    const ptyDeletes: string[] = []
    cv2.deletePty = async (id: string, d: string) => {
      ptyDeletes.push(`${id}:${d}`)
    }
    cv2.refreshWorktrees = async () => {}
    cv2.listWorktrees = async () => [
      { directory: ROOT },
      { directory: WT1, strategy: "git" },
      { directory: WT2, strategy: "git" },
    ]
    projectList = [{ ...project(), sandboxes: [WT1, WT2] }]
    await store.syncWorktrees()
    expect(store.workspacesOfProject("proj1").some((w) => w.directory === WT1)).toBe(true)
    const priv = store as unknown as { deletingWorkspaces: Set<string> }
    // 本端删除窗口：removeWorkspace 拥有生命周期，被动回执不抢跑
    priv.deletingWorkspaces.add(`proj1\u0000${WT1}`)
    await (store as unknown as { handleDeadLocation: (d: string) => Promise<void> }).handleDeadLocation(WT1)
    expect(evicts).toEqual([])
    expect(store.tabs.some((t) => t.directory === WT1)).toBe(true)
    // 确证收敛：evict + 库存剥离 + unload（关 Tab/剥会话/sandboxes）；unload 内的
    // pty 清理不发死目录 deletePty（location 请求 = 确定性兜底建档，燃料防御）
    priv.deletingWorkspaces.clear()
    await (store as unknown as { handleDeadLocation: (d: string) => Promise<void> }).handleDeadLocation(WT1)
    expect(evicts).toEqual([WT1])
    expect(ptyDeletes).toEqual([])
    expect(store.workspacesOfProject("proj1").some((w) => w.directory === WT1)).toBe(false)
    expect(store.tabs.some((t) => t.directory === WT1)).toBe(false)
    expect(store.sessionsByProject.get("proj1")?.has("s2")).toBe(false)
    expect(store.projects.find((p) => p.id === "proj1")?.sandboxes).not.toContain(WT1)
    // 重复回执：无 owner 即 no-op（不重复 evict）
    await (store as unknown as { handleDeadLocation: (d: string) => Promise<void> }).handleDeadLocation(WT1)
    expect(evicts).toEqual([WT1])
  })

  it("handleDeadLocation：canonical 死亡不处置（非 worktree 删除语义，不越权 evict）", async () => {
    const cv2 = fakeClient()
    const evicts: string[] = []
    cv2.evictLocation = async (d: string) => {
      evicts.push(d)
    }
    await (store as unknown as { handleDeadLocation: (d: string) => Promise<void> }).handleDeadLocation(ROOT)
    expect(evicts).toEqual([])
    expect(store.projects).toHaveLength(1)
    // 吸收判别源 ① 同口径：canonical 的 LocationNotFoundError 不吸收（无 unload
    // 跟进，静默会让 Tab 滞留旧数据无信号——review 2026-10-25 #1）
    store.tabs.push({ kind: "diff", key: diffTabKey(ROOT), projectId: "proj1", directory: ROOT, title: "diff" })
    cv2.listVcsDiff = async () => {
      throw new ApiError(404, "not-found", `HTTP 404: Location not found: ${ROOT}`, {
        _tag: "LocationNotFoundError",
        location: { directory: ROOT },
        message: `Location not found: ${ROOT}`,
      })
    }
    await store.loadDiffTab("uncommitted", ROOT)
    expect(store.diffData.get(diffDataKey("uncommitted", ROOT))?.error).toBeTruthy()
  })

  it("handleDeadLocation 并发回执去重：evict 在途期第二笔回执不双跑（deadLocationHandling 承重）", async () => {
    const cv2 = fakeClient()
    let release!: () => void
    const held = new Promise<void>((r) => {
      release = r
    })
    let evicts = 0
    cv2.evictLocation = async () => {
      evicts++
      await held
    }
    const handle = () =>
      (store as unknown as { handleDeadLocation: (d: string) => Promise<void> }).handleDeadLocation(WT1)
    const p1 = handle()
    // 第一笔在 evict 在途（deadLocationHandling 持 WT1）：第二笔同步早退
    const p2 = handle()
    release()
    await Promise.all([p1, p2])
    expect(evicts).toBe(1)
  })
})

describe("busy 补充发送（design-supplement-send / design-inbox-admission）", () => {
  /** 直驱 handleEvent（SSE 已 mock off）：事件信封 { type, properties } */
  function dispatch(ev: { type: string; properties: unknown }) {
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent(ROOT, ev)
  }

  /** 经真实事件路径置 busy（session.status 信封目录 = ROOT） */
  function setBusy() {
    dispatch({
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "busy" } },
    })
  }

  /** 经真实事件路径置 retry（带退避提示，补充发送不得覆写） */
  function setRetry() {
    dispatch({
      type: "session.status",
      properties: {
        sessionID: "s1",
        status: { type: "retry", attempt: 2, message: "rate limited" },
      },
    })
  }

  it("busy 补充发送：enqueued 准入即物化（乐观即时清、窗口删除豁免），delivered 投影合并", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const clientV2 = clientV2Of()
    clientV2.prompt = async () => ({ id: "" })
    // 会话 busy + 既有消息（v1 事件 seed 改直建容器——v2 下 user/assistant 骨架
    // 分别走 inbox 重取与流式翻译，本用例聚焦乐观语义不经这两条链路）
    setBusy()
    seedMessages(
      "s1",
      { info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } }, parts: [] },
      { info: { id: "msg_a1", sessionID: "s1", role: "assistant", time: { created: 200 } }, parts: [] },
    )

    const res = await store.sendPrompt("s1", "补充：顺带统计词数")
    expect(res.ok).toBe(true)
    expect(store.statusOf("s1").type).toBe("busy")
    // 排序：流式 assistant 之下追加乐观补充（锚定 maxCreated+1）
    const entries = store.chatEntries("s1")
    expect(entries.map((e) => (e.kind === "message" ? e.data.info.id : e.kind === "optimistic" ? "opt" : e.data.id))).toEqual([
      "msg_u1",
      "msg_a1",
      "opt",
    ])

    // busy 中重取：快照不含 msg_u2、in-flight assistant created 前移（retry 重启
    // step，200→300）圈住物化 created（250）——窗口删除须豁免（§3.3 回归）
    clientV2.listMessagesPage = async () => ({
      entries: [
        { info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } }, parts: [] },
        { info: { id: "msg_a1", sessionID: "s1", role: "assistant", time: { created: 300 } }, parts: [] },
      ],
      nextCursor: null,
    })
    // 真实补充 user（busy 排队，未投影）经 v2 inbox 准入（design-inbox-admission）：
    // 同步物化 + 清乐观——不依赖投影/重取
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown, meta?: unknown) => void }).handleEvent(
      ROOT,
      {
        type: "session.inbox.enqueued",
        properties: {
          sessionID: "s1",
          inboxID: "msg_u2",
          item: { type: "user", payload: { text: "补充：顺带统计词数" }, delivery: "steer" },
        },
      },
      { created: 250 },
    )
    {
      const after = store.chatEntries("s1")
      expect(after.map((e) => (e.kind === "message" ? e.data.info.id : e.kind))).toEqual([
        "msg_u1",
        "msg_a1",
        "msg_u2",
      ])
      expect(store.chatEntries("s1").every((e) => e.kind !== "optimistic")).toBe(true)
    }
    // 尾部重取合并（快照窗口 (100,300) 含 250）：物化项不被窗口删除
    await vi.waitFor(() => {
      const after = store.chatEntries("s1")
      const a1 = after.find((e) => e.kind === "message" && e.data.info.id === "msg_a1")
      expect((a1 as { data: MessageWithParts }).data.info.time.created).toBe(300)
      expect(after.some((e) => e.kind === "message" && e.data.info.id === "msg_u2")).toBe(true)
    })

    // delivered：投影落地（页含 msg_u2，REST 权威 created 251）→ 合并 + 豁免解除
    clientV2.listMessagesPage = async () => ({
      entries: [
        { info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } }, parts: [] },
        { info: { id: "msg_a1", sessionID: "s1", role: "assistant", time: { created: 300 } }, parts: [] },
        { info: { id: "msg_u2", sessionID: "s1", role: "user", time: { created: 251 } }, parts: [] },
      ],
      nextCursor: null,
    })
    dispatch({
      type: "session.inbox.delivered",
      properties: { sessionID: "s1" },
    })
    await vi.waitFor(() => {
      const u2 = store.chatEntries("s1").find((e) => e.kind === "message" && e.data.info.id === "msg_u2")
      expect((u2 as { data: MessageWithParts }).data.info.time.created).toBe(251)
    })
  })

  it("多条乐观并存：首条真实（enqueued 准入）清全部（移动端同语义，短暂闪烁可接受）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const clientV2 = clientV2Of()
    clientV2.prompt = async () => ({ id: "" })
    seedMessages("s1")
    setBusy()

    await store.sendPrompt("s1", "补充一")
    await store.sendPrompt("s1", "补充二")
    expect(store.chatEntries("s1").filter((e) => e.kind === "optimistic")).toHaveLength(2)
    expect(store.chatEntries("s1").map((e) => (e.kind === "optimistic" ? e.data.text : null))).toEqual([
      "补充一",
      "补充二",
    ])

    // 首条准入（enqueued 物化）：清全部乐观——第二条的物化在其到达时无桥接
    //（乐观已清，design-inbox-admission §3.2 已知边界，同移动端）
    dispatch({
      type: "session.inbox.enqueued",
      properties: {
        sessionID: "s1",
        inboxID: "msg_u1",
        item: { type: "user", payload: { text: "补充一" }, delivery: "steer" },
      },
    })
    const entries = store.chatEntries("s1")
    expect(entries.every((e) => e.kind === "message")).toBe(true)
    expect(entries.map((e) => (e.kind === "message" ? e.data.info.id : null))).toEqual(["msg_u1"])
    // 第二条随后准入：照常物化（无乐观可清）
    dispatch({
      type: "session.inbox.enqueued",
      properties: {
        sessionID: "s1",
        inboxID: "msg_u2",
        item: { type: "user", payload: { text: "补充二" }, delivery: "steer" },
      },
    })
    expect(store.chatEntries("s1").filter((e) => e.kind === "message")).toHaveLength(2)
  })

  it("准入物化桥接：refs/attachments 铸 file part 随物化保留（chip/缩略图不闪失）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const clientV2 = clientV2Of()
    clientV2.prompt = async () => ({ id: "" })
    setBusy()
    seedMessages("s1")

    await store.sendPrompt(
      "s1",
      "看下这个",
      [{ path: "src/a.ts", absolute: "/repo/src/a.ts", filename: "a.ts", isDir: false }],
      [{ id: "att_1", mime: "image/png", filename: "shot.png", dataUrl: "data:image/png;base64,AAAA", isImage: true }],
    )
    // 准入：payload.text 匹配乐观条目 → refs/attachments 铸 file part
    dispatch({
      type: "session.inbox.enqueued",
      properties: {
        sessionID: "s1",
        inboxID: "msg_u1",
        item: { type: "user", payload: { text: "看下这个" }, delivery: "steer" },
      },
    })
    const entries = store.chatEntries("s1")
    expect(entries).toHaveLength(1)
    const parts = (entries[0] as { data: MessageWithParts }).data.parts
    // text + 引用回灌型（source.type=file，chip 可点）+ 附件回灌型（data: url）
    expect(parts.map((p) => p.type)).toEqual(["text", "file", "file"])
    const refPart = parts[1] as FileDisplayPart
    expect(refPart.source?.type).toBe("file")
    expect((refPart.source as { path?: string }).path).toBe("src/a.ts")
    expect(refPart.url).toBe("file:///repo/src/a.ts")
    const attachPart = parts[2] as FileDisplayPart
    expect(attachPart.url).toBe("data:image/png;base64,AAAA")
    expect(attachPart.mime).toBe("image/png")
    expect(attachPart.source).toBeUndefined()
    expect(store.chatEntries("s1").every((e) => e.kind !== "optimistic")).toBe(true)
  })

  // 2026-10-12 修复回归（引导页流附件消失）：无 inbox 物化桥接兜底的路径（引导页
  // 发送 / 冷加载），附件存活完全依赖投影页转换——wire files 丢失即整组消失
  it("投影页 user files 铸 file part 随合并保留：乐观按 id 锚消解后附件不丢（引导页流）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const clientV2 = clientV2Of()
    let mintedId = "unset"
    clientV2.prompt = async (_sid: string, input: { id?: string }) => {
      mintedId = input.id ?? "unset"
      return { id: mintedId }
    }
    // 投影页走真适配器（wire 形状直出——toInternalMessages 丢 files 的回归在此变红）
    clientV2.listMessagesPage = async () => ({
      entries: toInternalMessages("s1", [
        {
          id: mintedId,
          time: { created: 200 },
          type: "user",
          text: "\u200b",
          files: [{ data: "AAAA", mime: "image/png", source: { type: "inline" }, name: "dot.png" }],
        },
      ]),
      nextCursor: null,
    })

    const res = await store.sendPrompt("s1", "", [], [
      { id: "att_1", mime: "image/png", filename: "dot.png", dataUrl: "data:image/png;base64,AAAA", isImage: true },
    ])
    expect(res.ok).toBe(true)
    // 乐观消解（id 锚命中投影）后，合并消息携带 file part（chip/缩略图数据源）
    await vi.waitFor(() => expect(store.chatEntries("s1").every((e) => e.kind !== "optimistic")).toBe(true))
    const msg = store.chatEntries("s1").find((e) => e.kind === "message") as unknown as {
      data: MessageWithParts
    }
    expect(msg.data.info.id).toBe(mintedId)
    expect(
      msg.data.parts.some((p) => p.type === "file" && p.url === "data:image/png;base64,AAAA" && !("source" in p)),
    ).toBe(true)
  })

  it("sendPrompt skills 透传：skill 类斜杠命令经 prompt 激活（2026-10-12 修复回归）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const clientV2 = clientV2Of()
    let seenInput: { text?: string; files?: unknown[]; skills?: Array<{ id: string }> } = {}
    clientV2.prompt = async (
      _sid: string,
      input: { id?: string; text: string; files?: unknown[]; skills?: Array<{ id: string }> },
    ) => {
      seenInput = input
      return { id: input.id ?? "" }
    }
    const res = await store.sendPrompt("s1", "/codeup-mr 标题", [], [], [{ id: "codeup-mr" }])
    expect(res.ok).toBe(true)
    // text 原样（回显/消解与普通 prompt 同源）；skills 最简 {id} 形态透传
    expect(seenInput.text).toBe("/codeup-mr 标题")
    expect(seenInput.skills).toEqual([{ id: "codeup-mr" }])
  })

  it("inbox.cancelled：未投影物化项移除；投影确认后不删（历史不可撤）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const clientV2 = clientV2Of()
    clientV2.prompt = async () => ({ id: "" })
    setBusy()
    seedMessages(
      "s1",
      { info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } }, parts: [] },
    )

    await store.sendPrompt("s1", "排队中被他端取消")
    dispatch({
      type: "session.inbox.enqueued",
      properties: {
        sessionID: "s1",
        inboxID: "msg_u2",
        item: { type: "user", payload: { text: "排队中被他端取消" }, delivery: "queue" },
      },
    })
    expect(store.chatEntries("s1").some((e) => e.kind === "message" && e.data.info.id === "msg_u2")).toBe(true)
    // 他端取消排队项：物化消息移除（乐观已在准入时清，无草稿回填）
    dispatch({
      type: "session.inbox.cancelled",
      properties: { sessionID: "s1", inboxID: "msg_u2" },
    })
    expect(store.chatEntries("s1").some((e) => e.kind === "message" && e.data.info.id === "msg_u2")).toBe(false)
    expect(store.chatEntries("s1").map((e) => e.kind)).toEqual(["message"])

    // 已投影路径：enqueued → delivered（页含该 id，投影确认 + 豁免解除）→ cancelled 不删
    dispatch({
      type: "session.inbox.enqueued",
      properties: {
        sessionID: "s1",
        inboxID: "msg_u3",
        item: { type: "user", payload: { text: "已投递" }, delivery: "steer" },
      },
    })
    clientV2.listMessagesPage = async () => ({
      entries: [
        { info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } }, parts: [] },
        { info: { id: "msg_u3", sessionID: "s1", role: "user", time: { created: 300 } }, parts: [] },
      ],
      nextCursor: null,
    })
    dispatch({ type: "session.inbox.delivered", properties: { sessionID: "s1" } })
    await vi.waitFor(() => {
      const u3 = store.chatEntries("s1").find((e) => e.kind === "message" && e.data.info.id === "msg_u3")
      // REST 权威 created（300）落地 = 投影合并完成（豁免记账随之摘除）
      expect((u3 as { data: MessageWithParts }).data.info.time.created).toBe(300)
    })
    dispatch({
      type: "session.inbox.cancelled",
      properties: { sessionID: "s1", inboxID: "msg_u3" },
    })
    expect(store.chatEntries("s1").some((e) => e.kind === "message" && e.data.info.id === "msg_u3")).toBe(true)
  })

  it("对账漏斗同判（review 2026-10-10 阻塞项回归）：onMessagesSnapshot 窗口圈住未投影物化项不删", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const clientV2 = clientV2Of()
    clientV2.prompt = async () => ({ id: "" })
    setBusy()
    seedMessages(
      "s1",
      { info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } }, parts: [] },
    )

    await store.sendPrompt("s1", "retry 退避窗口中的补充")
    // 准入（created=250）物化；对账快照不含该 id 且 assistant created 前移（300）
    // 圈住窗口 (100,300) —— 60s 周期/重连对账（onMessagesSnapshot）不得删它
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown, meta?: unknown) => void }).handleEvent(
      ROOT,
      {
        type: "session.inbox.enqueued",
        properties: {
          sessionID: "s1",
          inboxID: "msg_q",
          item: { type: "user", payload: { text: "retry 退避窗口中的补充" }, delivery: "steer" },
        },
      },
      { created: 250 },
    )
    store.mountReconciler()
    const deps = (
      (store as unknown as { reconciler: { d: unknown } }).reconciler as {
        d: { onMessagesSnapshot: (sid: string, msgs: MessageWithParts[]) => void }
      }
    ).d
    deps.onMessagesSnapshot("s1", [
      { info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } }, parts: [] },
      { info: { id: "msg_a1", sessionID: "s1", role: "assistant", time: { created: 300 } }, parts: [] },
    ])
    expect(store.chatEntries("s1").some((e) => e.kind === "message" && e.data.info.id === "msg_q")).toBe(true)
    // 对账页含该 id（投影确认）：REST 权威 info 合并（created 251）+ 豁免记账
    // 摘除（摘除由 created 覆盖间接证明；cancelled 的已投影不删语义由
    // inbox.cancelled 用例经 delivered/mergeMessagePage 路径覆盖）
    deps.onMessagesSnapshot("s1", [
      { info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } }, parts: [] },
      { info: { id: "msg_a1", sessionID: "s1", role: "assistant", time: { created: 300 } }, parts: [] },
      { info: { id: "msg_q", sessionID: "s1", role: "user", time: { created: 251 } }, parts: [] },
    ])
    const uq = store.chatEntries("s1").find((e) => e.kind === "message" && e.data.info.id === "msg_q")
    expect((uq as { data: MessageWithParts }).data.info.time.created).toBe(251)
  })

  it("纯附件发送桥接（review 2026-10-10 非阻塞项）：零宽占位归一后命中（text=\"\" vs \"\\u200b\"）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const clientV2 = clientV2Of()
    clientV2.prompt = async () => ({ id: "" })
    setBusy()
    seedMessages("s1")

    // 本地 optimistic.text = ""（原始输入）；server 落库 "\u200b"（sendPrompt 占位契约）
    await store.sendPrompt(
      "s1",
      "",
      [{ path: "src/a.ts", absolute: "/repo/src/a.ts", filename: "a.ts", isDir: false }],
      [{ id: "att_1", mime: "image/png", filename: "shot.png", dataUrl: "data:image/png;base64,AAAA", isImage: true }],
    )
    dispatch({
      type: "session.inbox.enqueued",
      properties: {
        sessionID: "s1",
        inboxID: "msg_u1",
        item: { type: "user", payload: { text: "\u200b", files: [] }, delivery: "steer" },
      },
    })
    const entries = store.chatEntries("s1")
    expect(entries).toHaveLength(1)
    const parts = (entries[0] as { data: MessageWithParts }).data.parts
    // 桥接命中：refs/attachments 铸 file part（零宽占位 text part 亦随物化）
    expect(parts.map((p) => p.type)).toEqual(["text", "file", "file"])
    expect((parts[0] as { text?: string }).text).toBe("\u200b")
    const refPart = parts[1] as FileDisplayPart
    expect(refPart.source?.type).toBe("file")
    expect(refPart.url).toBe("file:///repo/src/a.ts")
    const attachPart = parts[2] as FileDisplayPart
    expect(attachPart.url).toBe("data:image/png;base64,AAAA")
  })

  it("同文本并发在途（多候选撞匹配）：跳过桥接——错配比缺配糟（review 二轮非阻塞 1）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const clientV2 = clientV2Of()
    clientV2.prompt = async () => ({ id: "" })
    setBusy()
    seedMessages("s1")

    // 两条空文本（纯附件）乐观并发在途（design-supplement-send 并发已放开）
    await store.sendPrompt(
      "s1",
      "",
      [{ path: "src/a.ts", absolute: "/repo/src/a.ts", filename: "a.ts", isDir: false }],
    )
    await store.sendPrompt(
      "s1",
      "",
      [{ path: "src/b.ts", absolute: "/repo/src/b.ts", filename: "b.ts", isDir: false }],
    )
    // 乱序准入（第二条先到）：归一后双候选撞匹配 → 不桥接任何一方的 refs
    //（附件不长到别人的气泡上），走 payload files 兜底（此处空）
    dispatch({
      type: "session.inbox.enqueued",
      properties: {
        sessionID: "s1",
        inboxID: "msg_u2",
        item: { type: "user", payload: { text: "\u200b" }, delivery: "steer" },
      },
    })
    const entries = store.chatEntries("s1")
    expect(entries).toHaveLength(1)
    const parts = (entries[0] as { data: MessageWithParts }).data.parts
    expect(parts.map((p) => p.type)).toEqual(["text"])
    // 单候选场景不受影响（前置用例已锁定），此处再验收敛：首条准入清全部
    // 乐观后，第二条准入无候选 → 兜底照常
    expect(store.chatEntries("s1").every((e) => e.kind !== "optimistic")).toBe(true)
  })

  it("retry 中补充发送：乐观 busy 不覆写 retry（退避提示保持整个 backoff 窗口）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const client = (store as unknown as { client: Record<string, unknown> }).client
    clientV2Of().prompt = async () => ({ id: "" })
    setRetry()

    const res = await store.sendPrompt("s1", "补充")
    expect(res.ok).toBe(true)
    expect(store.statusOf("s1")).toEqual({ type: "retry", attempt: 2, message: "rate limited" })
  })
})

describe("乐观 ID 锚（design-optimistic-id-anchor）", () => {
  const dispatch = (ev: { type: string; properties: unknown }, meta?: unknown) => {
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown, meta?: unknown) => void }).handleEvent(
      ROOT,
      ev,
      meta,
    )
  }

  /** 重取失败（SSE 断线窗口）→ conv 不建立：事件旁路成为唯一消解通道 */
  function setupUnloadedSession() {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    clientV2Of().prompt = async (_sid: string, input: { id?: string }) => ({ id: input.id ?? "" })
    clientV2Of().listMessagesPage = async () => {
      throw new Error("net down")
    }
    return s1
  }

  it("sendPrompt：localId 为 msg_ 形状锚，随请求体 id 传递（server 准入幂等）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const sent: { id?: string } = {}
    clientV2Of().prompt = async (_sid: string, input: { id?: string; text: string }) => {
      sent.id = input.id
      return { id: input.id ?? "" }
    }
    const res = await store.sendPrompt("s1", "hi")
    expect(res.ok).toBe(true)
    const optimistic = store.optimisticBySession.get("s1")![0]!
    expect(optimistic.localId.startsWith("msg_")).toBe(true)
    expect(sent.id).toBe(optimistic.localId)
  })

  it("回归（新会话悬挂）：conv 未加载时 enqueued 事件按 inboxID 精确清——不再永久悬挂", async () => {
    setupUnloadedSession()
    const res = await store.sendPrompt("s1", "参考移动端实现……")
    expect(res.ok).toBe(true)
    const anchor = store.optimisticBySession.get("s1")![0]!.localId
    // 重取失败早退：conv 未建立，物化路径不可达——旁路清除不需要 conv
    expect(store.messagesBySession.has("s1")).toBe(false)
    dispatch(
      {
        type: "session.inbox.enqueued",
        properties: {
          sessionID: "s1",
          inboxID: anchor,
          item: { type: "user", payload: { text: "参考移动端实现……" }, delivery: "steer" },
        },
      },
      { created: 250 },
    )
    expect(store.optimisticBySession.has("s1")).toBe(false)
  })

  it("delivered（conv 未加载）：inboxID 精确清——hasNewUser 失效场景（快照先合并真实 id）由锚闭环", async () => {
    setupUnloadedSession()
    const res = await store.sendPrompt("s1", "补充")
    expect(res.ok).toBe(true)
    const anchor = store.optimisticBySession.get("s1")![0]!.localId
    dispatch({
      type: "session.inbox.delivered",
      properties: { sessionID: "s1", inboxID: anchor },
    })
    expect(store.optimisticBySession.has("s1")).toBe(false)
  })

  it("inbox.cancelled：锚命中乐观撤回（他端取消排队 = 发送失败语义）；无锚条目不受动", async () => {
    setupUnloadedSession()
    const res = await store.sendPrompt("s1", "排队中")
    expect(res.ok).toBe(true)
    const anchor = store.optimisticBySession.get("s1")![0]!.localId
    // 无锚条目并存（命令路径形状，无 server id 锚可命中）
    store.optimisticBySession.set("s1", [
      ...store.optimisticBySession.get("s1")!,
      { optimistic: true, localId: "opt_1", text: "/cmd args", createdAt: 1 },
    ])
    dispatch({
      type: "session.inbox.cancelled",
      properties: { sessionID: "s1", inboxID: anchor },
    })
    const remaining = store.optimisticBySession.get("s1")!
    expect(remaining.map((o) => o.localId)).toEqual(["opt_1"])
  })

  it("物化桥接锚优先：localId === inboxID 命中（payload.text 被 server 改写也桥接）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    clientV2Of().prompt = async (_sid: string, input: { id?: string }) => ({ id: input.id ?? "" })
    seedMessages("s1", {
      info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } },
      parts: [],
    })
    const fileRef = { path: "a.ts", absolute: `${ROOT}/a.ts`, filename: "a.ts", isDir: false }
    store.addFileRef("s1", fileRef)
    const res = await store.sendPrompt("s1", "原始输入", store.fileRefsFor("s1"))
    expect(res.ok).toBe(true)
    const anchor = store.optimisticBySession.get("s1")![0]!.localId
    dispatch(
      {
        type: "session.inbox.enqueued",
        properties: {
          sessionID: "s1",
          inboxID: anchor,
          // server 改写 text（锚匹配优先于 text 归一匹配的证明）
          item: { type: "user", payload: { text: "server 改写后的文本" }, delivery: "steer" },
        },
      },
      { created: 250 },
    )
    // 物化消息以 inboxID 入列 + refs 铸 file part（chip 保留）
    const materialized = store.chatEntries("s1").find(
      (e) => e.kind === "message" && e.data.info.id === anchor,
    )
    expect(materialized).toBeTruthy()
    const parts = (materialized as { data: { parts: Array<{ type: string }> } }).data.parts
    expect(parts.some((p) => p.type === "file")).toBe(true)
    expect(store.optimisticBySession.has("s1")).toBe(false)
  })

  it("终兜底（层 3 快照结算）：锚入页即清；无锚 created>= 即清；排队中不动", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    seedMessages("s1", {
      info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 50 } },
      parts: [],
    })
    // 手动构造「一次性事件窗口全错过」的残留态（design §1 根因链终态）
    store.optimisticBySession.set("s1", [
      { optimistic: true, localId: "msg_x1", text: "已投影", createdAt: 140 },
      { optimistic: true, localId: "msg_x2", text: "排队中", createdAt: 145 },
      { optimistic: true, localId: "opt_1", text: "/cmd args", createdAt: 100 },
    ])
    clientV2Of().listMessagesPage = async () => ({
      entries: [
        { info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 50 } }, parts: [] },
        { info: { id: "msg_x1", sessionID: "s1", role: "user", time: { created: 150 } }, parts: [] },
      ],
      nextCursor: null,
    })
    await store.loadEarlierMessages("s1")
    // 锚入页（投影确认）清；排队锚不动（等待事件/下次漏斗）；无锚 created>= 命中清
    expect(store.optimisticBySession.get("s1")!.map((o) => o.localId)).toEqual(["msg_x2"])
  })

  it("subagent 命令（层 1）：session.created 子会话出生即清 opt_ 命令乐观——锚条目与 bg-start 通知各就各位", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    seedMessages("s1", {
      info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } },
      parts: [],
    })
    const run = deferred<void>()
    clientV2Of().sendCommand = () => run.promise
    const p = store.sendCommand("s1", "review", "143d0c7")
    await Promise.resolve()
    // 并存在途锚乐观（busy 补充发送的普通消息，msg_ 形状）——不受命令消解动
    store.optimisticBySession.set("s1", [
      ...store.optimisticBySession.get("s1")!,
      { optimistic: true, localId: "msg_anchor1", text: "补充", createdAt: 150 },
    ])
    // v2 事实（2026-10-12 源码 + 活体双证）：subagent 命令的 user 消息整体
    // 落子会话、父会话零写入——消解信号 = 子会话出生（session.created）
    dispatch({
      type: "session.created",
      properties: { sessionID: "ses_child1", projectID: "proj1", parentID: "s1", title: "审查改动" },
    })
    expect(store.optimisticBySession.get("s1")!.map((o) => o.localId)).toEqual(["msg_anchor1"])
    // bg-start 通知接管呈现（conv 已加载 → 插入），与乐观消解同源同刻
    expect(store.chatEntries("s1").some((e) => e.kind === "notice")).toBe(true)
    run.resolve()
    await p
    // 层 2b（204 兜底）幂等：无 opt_ 可清，锚条目保留
    expect(store.optimisticBySession.get("s1")!.map((o) => o.localId)).toEqual(["msg_anchor1"])
  })

  it("subagent 命令（层 1）：父会话未加载/未开 Tab 仍消解——乐观语义不依赖呈现门", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const run = deferred<void>()
    clientV2Of().sendCommand = () => run.promise
    const p = store.sendCommand("s1", "review", "")
    await Promise.resolve()
    expect(store.messagesBySession.has("s1")).toBe(false)
    dispatch({
      type: "session.created",
      properties: { sessionID: "ses_child2", projectID: "proj1", parentID: "s1", title: "审查改动" },
    })
    expect(store.optimisticBySession.has("s1")).toBe(false)
    run.resolve()
    await p
  })
})

describe("合成 text part 过滤（design-file-reference §5，引用回显只画用户文本 + 文件 chip）", () => {
  function dispatch(ev: { type: string; properties: unknown }) {
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent(ROOT, ev)
  }

  function userUpdated(id: string, created: number) {
    dispatch({
      type: "message.updated",
      properties: { sessionID: "s1", info: { id, sessionID: "s1", role: "user", time: { created } } },
    })
  }

  function partUpdated(part: Record<string, unknown>) {
    dispatch({ type: "message.part.updated", properties: { sessionID: "s1", part } })
  }

  beforeEach(() => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
  })

  it("SSE：synthetic text part（Read 回显/文件内容）不入 parts，用户文本与引用 file part 正常入", () => {
    userUpdated("msg_u1", 100)
    partUpdated({ id: "prt_u", sessionID: "s1", messageID: "msg_u1", type: "text", text: "看下这个文件" })
    partUpdated({
      id: "prt_s1",
      sessionID: "s1",
      messageID: "msg_u1",
      type: "text",
      text: 'Called the Read tool with the following input: {"filePath":"/repo/a.ts"}',
      synthetic: true,
    })
    partUpdated({
      id: "prt_s2",
      sessionID: "s1",
      messageID: "msg_u1",
      type: "text",
      text: "<path>/repo/a.ts</path>\n<content>…文件内容…</content>",
      synthetic: true,
    })
    partUpdated({
      id: "prt_f1",
      sessionID: "s1",
      messageID: "msg_u1",
      type: "file",
      mime: "text/plain",
      url: "file:///repo/a.ts",
      filename: "a.ts",
      source: { type: "file", path: "a.ts", text: { value: "", start: 0, end: 0 } },
    })
    const entries = store.chatEntries("s1")
    expect(entries).toHaveLength(1)
    expect(entries[0]!.kind).toBe("message")
    const parts = (entries[0] as { data: MessageWithParts }).data.parts
    expect(parts.map((p) => p.id)).toEqual(["prt_u", "prt_f1"])
  })

  it("part 先于 message.updated 到达：pendingParts 缓存同样过滤，回放不含合成 part", () => {
    partUpdated({ id: "prt_s1", sessionID: "s1", messageID: "msg_u1", type: "text", text: "内容", synthetic: true })
    partUpdated({ id: "prt_u", sessionID: "s1", messageID: "msg_u1", type: "text", text: "正文" })
    userUpdated("msg_u1", 100)
    const entries = store.chatEntries("s1")
    const parts = (entries[0] as { data: MessageWithParts }).data.parts
    expect(parts.map((p) => p.id)).toEqual(["prt_u"])
  })

  it("纯合成 user 消息（真实载荷：单合成 text part，无 tool part）不进渲染列表", () => {
    // server injectBackgroundResult（tool/task.ts）：user 消息仅一个 synthetic
    // text part（"Background task completed: …"）——滤空后 parts:[]，守卫须隐藏
    userUpdated("msg_u1", 100)
    expect(store.chatEntries("s1").map((e) => (e.kind === "message" ? e.data.info.id : e.kind))).toEqual(["msg_u1"])
    partUpdated({
      id: "prt_s1",
      sessionID: "s1",
      messageID: "msg_u1",
      type: "text",
      text: "Background task completed: build docs",
      synthetic: true,
    })
    expect(store.chatEntries("s1")).toHaveLength(0)
  })

  it("compaction 续跑消息（单合成 text part）同样隐藏", () => {
    userUpdated("msg_u1", 100)
    partUpdated({
      id: "prt_s1",
      sessionID: "s1",
      messageID: "msg_u1",
      type: "text",
      text: "Continue if you have next steps…",
      synthetic: true,
    })
    expect(store.chatEntries("s1")).toHaveLength(0)
  })

  it("真实 parts 后到（在途窗口）：合成 part 到达前 parts:[] 保留显示", () => {
    // 正常发送流：message.updated 先到（parts:[]，无合成登记）→ 保留；
    // 随后用户文本 part 到达 → 持续可见
    userUpdated("msg_u1", 100)
    expect(store.chatEntries("s1").map((e) => (e.kind === "message" ? e.data.info.id : e.kind))).toEqual(["msg_u1"])
    partUpdated({ id: "prt_u", sessionID: "s1", messageID: "msg_u1", type: "text", text: "正文" })
    expect(store.chatEntries("s1").map((e) => (e.kind === "message" ? e.data.info.id : e.kind))).toEqual(["msg_u1"])
  })

  it("快照路径（loadSessionMessages）：全合成消息登记并隐藏，混合消息正常", async () => {
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      listMessagesPage: async () => ({
        entries: [
          {
            info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } },
            parts: [
              { id: "prt_s1", sessionID: "s1", messageID: "msg_u1", type: "text", text: "Background task completed", synthetic: true },
            ],
          },
          {
            info: { id: "msg_u2", sessionID: "s1", role: "user", time: { created: 200 } },
            parts: [
              { id: "prt_u2", sessionID: "s1", messageID: "msg_u2", type: "text", text: "看下这个文件" },
              { id: "prt_s2", sessionID: "s1", messageID: "msg_u2", type: "text", text: "<content>…</content>", synthetic: true },
              {
                id: "prt_f2",
                sessionID: "s1",
                messageID: "msg_u2",
                type: "file",
                mime: "text/plain",
                url: "file:///repo/a.ts",
                filename: "a.ts",
                source: { type: "file", path: "a.ts", text: { value: "", start: 0, end: 0 } },
              },
            ],
          },
        ],
        nextCursor: null,
      }),
    })
    await store.loadSessionMessages("s1", ROOT)
    const ids = store.chatEntries("s1").map((e) => (e.kind === "message" ? e.data.info.id : e.kind))
    expect(ids).toEqual(["msg_u2"])
    const parts = (store.chatEntries("s1")[0] as { data: MessageWithParts }).data.parts
    expect(parts.map((p) => p.id)).toEqual(["prt_u2", "prt_f2"])
  })

  it("纯引用发送（无用户文本）：file part 保持可渲染，消息不剔除", () => {
    userUpdated("msg_u1", 100)
    partUpdated({
      id: "prt_s1",
      sessionID: "s1",
      messageID: "msg_u1",
      type: "text",
      text: "Called the Read tool...",
      synthetic: true,
    })
    partUpdated({
      id: "prt_f1",
      sessionID: "s1",
      messageID: "msg_u1",
      type: "file",
      mime: "image/png",
      url: "data:image/png;base64,AA==",
      filename: "logo.png",
      synthetic: true,
    })
    const entries = store.chatEntries("s1")
    expect(entries).toHaveLength(1)
    expect((entries[0] as { data: MessageWithParts }).data.parts.map((p) => p.id)).toEqual(["prt_f1"])
  })
})

describe("斜杠命令发送（design-slash-command SC-4：同步端点无限等待）", () => {
  function dispatch(ev: { type: string; properties: unknown }) {
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent(ROOT, ev)
  }

  it("长时执行在途：乐观保留不误判失败，完成后 ok:true；204 受理即清命令乐观（层 2），enqueued 物化照常", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    seedMessages("s1")
    const clientV2 = clientV2Of()
    const run = deferred<void>()
    const sent: unknown[] = []
    clientV2.sendCommand = (...args: unknown[]) => {
      sent.push(...args)
      return run.promise
    }

    const p = store.sendCommand("s1", "review", "--help")
    await Promise.resolve()
    const entries = store.chatEntries("s1")
    expect(entries.map((e) => (e.kind === "optimistic" ? e.data.text : null))).toEqual([
      "/review --help",
    ])

    run.resolve()
    const res = await p
    expect(res.ok).toBe(true)
    // 第 4 参 = 引用 files（v2 {uri,name}；无引用时 undefined，design-file-reference §4）
    expect(sent).toEqual(["s1", "review", "--help", undefined])
    // 层 2b（design-optimistic-id-anchor §4b）：204 = 受理证据，命令乐观即清
    // ——subagent 命令父会话零消息、无 inbox 事件可等；普通命令此处幂等
    expect(store.chatEntries("s1").some((e) => e.kind === "optimistic")).toBe(false)

    // 回显经 v2 inbox 链路落地（展开为 subtask part 的消息形态由重取页携带）
    clientV2.listMessagesPage = async () => ({
      entries: [
        {
          info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } },
          parts: [{ id: "prt_1", type: "subtask", command: "review", prompt: "展开正文" }],
        },
      ],
      nextCursor: null,
    })
    dispatch({
      type: "session.inbox.enqueued",
      properties: { sessionID: "s1", inboxID: "msg_u1" },
    })
    await vi.waitFor(() => expect(store.chatEntries("s1").every((e) => e.kind === "message")).toBe(true))
  })

  it("真实失败（秒回的 400 类错误）：撤回乐观 + ok:false，由调用方回填草稿", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    clientV2Of().sendCommand = async () => {
      throw new ApiError(400, "unknown", "HTTP 400")
    }

    const res = await store.sendCommand("s1", "no-such", "")
    expect(res.ok).toBe(false)
    expect(store.chatEntries("s1")).toHaveLength(0)
  })

  it("层 2b 断线兜底：SSE 无事件（REST 通）时 204 后尾部重取并入真实回显，缺口不待 60s 对账", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    seedMessages("s1")
    const run = deferred<void>()
    clientV2Of().sendCommand = () => run.promise
    // 204 到达时回显已投影（普通命令：204 = 执行完成）；SSE 断线——enqueued
    // 不 dispatch，重取是唯一并入通道
    clientV2Of().listMessagesPage = async () => ({
      entries: [
        { info: { id: "msg_u9", sessionID: "s1", role: "user", time: { created: 900 } }, parts: [] },
      ],
      nextCursor: null,
    })
    const p = store.sendCommand("s1", "init", "--foo")
    await Promise.resolve()
    run.resolve()
    await p
    // 204 清 opt_ + 尾部重取并入真实回显（review 2026-10-12：缺口 = 重取
    // RTT，非 60s 对账周期）
    await vi.waitFor(() =>
      expect(store.chatEntries("s1").some((e) => e.kind === "message" && e.data.info.id === "msg_u9")).toBe(true),
    )
    expect(store.chatEntries("s1").some((e) => e.kind === "optimistic")).toBe(false)
  })
})

describe("消息历史上滚翻页（design-message-history-pagination）", () => {
  function msg(id: string, created: number) {
    return { info: { id, sessionID: "s1", role: "user", time: { created } }, parts: [] }
  }

  /** 顺序页夹具：每次 listMessagesPage 调用按序消费；耗尽后复用最后一页。
   *  注入目标 = clientV2（M4a 换绑；opts.cursor 即 v1 before） */
  function seedPageClient(pages: Array<{ entries: ReturnType<typeof msg>[]; nextCursor: string | null }>) {
    const calls: Array<{ limit?: number; cursor?: string }> = []
    return {
      calls,
      client: {
        listMessagesPage: async (_sid: string, opts: { limit?: number; cursor?: string } = {}) => {
          calls.push(opts)
          return pages[Math.min(calls.length - 1, pages.length - 1)]
        },
      },
    }
  }

  function seedSession() {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    return s1
  }

  it("窗口加载种子 cursor；上滚分页 before 推进；无 cursor 头判穷尽后不再请求", async () => {
    seedSession()
    const { client, calls } = seedPageClient([
      { entries: [msg("m8", 8), msg("m9", 9), msg("m10", 10)], nextCursor: "c8" },
      { entries: [msg("m5", 5), msg("m6", 6), msg("m7", 7)], nextCursor: "c5" },
      { entries: [msg("m1", 1)], nextCursor: null },
      { entries: [], nextCursor: null },
    ])
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, client)

    await store.loadSessionMessages("s1", ROOT)
    expect(store.sessionPages.get("s1")).toEqual({
      nextCursor: "c8",
      exhausted: false,
      loading: false,
      error: false,
    })

    await store.loadEarlierMessages("s1")
    expect(calls[1]).toEqual({ limit: 100, cursor: "c8" })
    expect(store.sessionPages.get("s1")?.nextCursor).toBe("c5")
    expect(store.chatEntries("s1").map((e) => (e.kind === "message" ? e.data.info.id : e.kind))).toEqual([
      "m5",
      "m6",
      "m7",
      "m8",
      "m9",
      "m10",
    ])

    await store.loadEarlierMessages("s1")
    expect(store.sessionPages.get("s1")?.exhausted).toBe(true)
    expect(store.sessionPages.get("s1")?.nextCursor).toBeNull()
    expect(store.chatEntries("s1")).toHaveLength(7)

    // 穷尽后 no-op：不产生新请求
    await store.loadEarlierMessages("s1")
    expect(calls).toHaveLength(3)
  })

  it("无状态种子路径：loadEarlierMessages 先窗口加载种子再分页；种子失败置 error 可重试", async () => {
    seedSession()
    let fail = false
    const calls: Array<{ limit?: number; before?: string }> = []
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      listMessagesPage: async (_sid: string, opts: { limit?: number; cursor?: string }) => {
        calls.push(opts)
        if (fail) throw new Error("boom")
        if (opts.cursor) return { entries: [msg("m1", 1)], nextCursor: null }
        return { entries: [msg("m8", 8)], nextCursor: "c8" }
      },
    })

    // 种子失败（模拟挂载窗口加载失败后的上滚重试）
    fail = true
    await store.loadEarlierMessages("s1")
    expect(store.sessionPages.get("s1")).toEqual({
      nextCursor: null,
      exhausted: false,
      loading: false,
      error: true,
    })

    // 重试：种子成功 → 同一调用继续分页（before 落地）
    fail = false
    await store.loadEarlierMessages("s1")
    expect(calls).toEqual([
      { limit: 100 }, // 失败的种子
      { limit: 100 }, // 重试种子
      { limit: 100, cursor: "c8" }, // 同调用内继续分页
    ])
    expect(store.sessionPages.get("s1")).toEqual({
      nextCursor: null,
      exhausted: true,
      loading: false,
      error: false,
    })
    expect(store.chatEntries("s1")).toHaveLength(2)
  })

  it("挂载窗口加载失败置 error 种子：空会话的 error 行可达（无滚动也可重试）", async () => {
    seedSession()
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      listMessagesPage: async () => {
        throw new Error("boom")
      },
    })
    await store.loadSessionMessages("s1", ROOT)
    // 失败种子：cursor null + 未穷尽 = 可重试态
    expect(store.sessionPages.get("s1")).toEqual({
      nextCursor: null,
      exhausted: false,
      loading: false,
      error: true,
    })

    // 网络恢复后点 error 行（= loadEarlierMessages 种子重试）：成功后正常分页
    const d = deferred<{ entries: ReturnType<typeof msg>[]; nextCursor: string | null }>()
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      listMessagesPage: async (_sid: string, opts: { cursor?: string }) => {
        if (opts.cursor) return d.promise
        return { entries: [msg("m8", 8)], nextCursor: "c8" }
      },
    })
    const p = store.loadEarlierMessages("s1")
    expect(store.sessionPages.get("s1")?.loading).toBe(true)
    d.resolve({ entries: [msg("m1", 1)], nextCursor: null })
    await p
    expect(store.sessionPages.get("s1")).toEqual({
      nextCursor: null,
      exhausted: true,
      loading: false,
      error: false,
    })
    expect(store.chatEntries("s1")).toHaveLength(2)
  })

  it("error 种子不残留：重激活成功覆盖（review R3-P2 路径 A）", async () => {
    seedSession()
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      listMessagesPage: async () => {
        throw new Error("boom")
      },
    })
    await store.loadSessionMessages("s1", ROOT)
    expect(store.sessionPages.get("s1")?.error).toBe(true)

    // 切回 Tab 重挂载重拉成功 → error 种子被覆盖为正常种子（不残留失败行）
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      listMessagesPage: async () => ({ entries: [msg("m8", 8)], nextCursor: "c8" }),
    })
    await store.loadSessionMessages("s1", ROOT)
    expect(store.sessionPages.get("s1")).toEqual({
      nextCursor: "c8",
      exhausted: false,
      loading: false,
      error: false,
    })
  })

  it("error 种子不残留：对账回填清除（review R3-P2 路径 B）", async () => {
    seedSession()
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      listMessagesPage: async () => {
        throw new Error("boom")
      },
    })
    await store.loadSessionMessages("s1", ROOT)
    expect(store.sessionPages.get("s1")?.error).toBe(true)

    // SSE 重连对账回填（直驱 mountReconciler 的真实 onMessagesSnapshot 挂点）
    store.mountReconciler()
    const deps = (
      (store as unknown as { reconciler: { d: unknown } }).reconciler as {
        d: { onMessagesSnapshot: (sid: string, msgs: ReturnType<typeof msg>[]) => void }
      }
    ).d
    deps.onMessagesSnapshot("s1", [msg("m8", 8)])
    expect(store.sessionPages.has("s1")).toBe(false)
    expect(store.chatEntries("s1")).toHaveLength(1)
  })

  it("分页失败置 error 不穷尽；重试成功清 error 并推进", async () => {
    seedSession()
    let fail = false
    const calls: Array<{ limit?: number; before?: string }> = []
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      listMessagesPage: async (_sid: string, opts: { limit?: number; cursor?: string }) => {
        calls.push(opts)
        if (fail) throw new Error("boom")
        if (opts.cursor) return { entries: [msg("m1", 1)], nextCursor: null }
        return { entries: [msg("m8", 8)], nextCursor: "c8" }
      },
    })

    await store.loadSessionMessages("s1", ROOT)
    fail = true
    await store.loadEarlierMessages("s1")
    expect(store.sessionPages.get("s1")).toEqual({
      nextCursor: "c8",
      exhausted: false,
      loading: false,
      error: true,
    })
    expect(store.canLoadEarlier("s1")).toBe(false)

    fail = false
    await store.loadEarlierMessages("s1")
    expect(store.sessionPages.get("s1")).toEqual({
      nextCursor: null,
      exhausted: true,
      loading: false,
      error: false,
    })
    expect(store.chatEntries("s1")).toHaveLength(2)
  })

  it("in-flight 去重：分页在途时再次触发不重复请求", async () => {
    seedSession()
    const calls: Array<{ limit?: number; before?: string }> = []
    const d = deferred<{ entries: ReturnType<typeof msg>[]; nextCursor: string | null }>()
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      listMessagesPage: async (_sid: string, opts: { limit?: number; cursor?: string }) => {
        calls.push(opts)
        if (opts.cursor) return d.promise
        return { entries: [msg("m8", 8)], nextCursor: "c8" }
      },
    })

    await store.loadSessionMessages("s1", ROOT)
    const p1 = store.loadEarlierMessages("s1")
    const p2 = store.loadEarlierMessages("s1")
    await p2
    expect(calls).toHaveLength(2) // 窗口 1 次 + before 1 次（第二次触发被 loading 守卫挡下）
    d.resolve({ entries: [msg("m5", 5)], nextCursor: null })
    await p1
    expect(calls).toHaveLength(2)
  })

  it("在途竞态：关 Tab 清状态后重开（新状态对象），旧页落地整体丢弃", async () => {
    seedSession()
    const calls: Array<{ limit?: number; cursor?: string }> = []
    const d = deferred<{ entries: ReturnType<typeof msg>[]; nextCursor: string | null }>()
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      listMessagesPage: async (_sid: string, opts: { limit?: number; cursor?: string }) => {
        calls.push(opts)
        if (opts.cursor) return d.promise
        return { entries: [msg("m8", 8)], nextCursor: "c8" }
      },
    })

    await store.loadSessionMessages("s1", ROOT)
    const p = store.loadEarlierMessages("s1")
    // 在途期间关 Tab + 重开（挂载窗口加载重建状态）
    ;(store as unknown as { cleanupSessionState: (id: string) => void }).cleanupSessionState("s1")
    await store.loadSessionMessages("s1", ROOT)
    const freshState = store.sessionPages.get("s1")
    expect(freshState?.nextCursor).toBe("c8")
    expect(freshState?.loading).toBe(false)

    d.resolve({ entries: [msg("m5", 5)], nextCursor: "c5" })
    await p
    // 旧页被身份守卫丢弃：新状态未推进、无 loading 残留；消息未合并
    expect(store.sessionPages.get("s1")).toBe(freshState)
    expect(store.chatEntries("s1").map((e) => (e.kind === "message" ? e.data.info.id : e.kind))).toEqual([
      "m8",
    ])
    expect(calls).toHaveLength(3)
  })

  it("违约 server 防御：空页/全重复页 + 非 null cursor → 零新增判穷尽停链", async () => {
    seedSession()
    const { client } = seedPageClient([
      { entries: [msg("m8", 8)], nextCursor: "c8" },
      // 全重复页（本地已有 m8）+ cursor 仍在：链式条件若只看 cursor 会死循环
      { entries: [msg("m8", 8)], nextCursor: "c8" },
      { entries: [], nextCursor: null },
    ])
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, client)

    await store.loadSessionMessages("s1", ROOT)
    await store.loadEarlierMessages("s1")
    expect(store.sessionPages.get("s1")?.exhausted).toBe(true)
    expect(store.sessionPages.get("s1")?.nextCursor).toBeNull()
  })

  it("重激活窗口重拉不回退已深入的 cursor；更早消息不被窗口区间删除", async () => {
    seedSession()
    const { client, calls } = seedPageClient([
      { entries: [msg("m8", 8), msg("m9", 9), msg("m10", 10)], nextCursor: "c8" },
      { entries: [msg("m5", 5), msg("m6", 6), msg("m7", 7)], nextCursor: "c5" },
      // 重激活的窗口响应（服务端可能又长了）：cursor 锚点更新（c9），但不得覆盖 c5
      { entries: [msg("m9", 9), msg("m10", 10), msg("m11", 11)], nextCursor: "c9" },
    ])
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, client)

    await store.loadSessionMessages("s1", ROOT)
    await store.loadEarlierMessages("s1")
    expect(store.sessionPages.get("s1")?.nextCursor).toBe("c5")

    await store.loadSessionMessages("s1", ROOT)
    expect(calls[2]).toEqual({ limit: 100 })
    expect(store.sessionPages.get("s1")?.nextCursor).toBe("c5")
    // 更早累积消息（m5..m7）在窗口删除区间 (9, 11) 之外，全部保留
    expect(store.chatEntries("s1").map((e) => (e.kind === "message" ? e.data.info.id : e.kind))).toEqual([
      "m5",
      "m6",
      "m7",
      "m8",
      "m9",
      "m10",
      "m11",
    ])
  })

  it("关 Tab 清理分页状态（cleanupSessionState）", async () => {
    seedSession()
    const { client } = seedPageClient([
      { entries: [msg("m8", 8)], nextCursor: "c8" },
    ])
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, client)
    await store.loadSessionMessages("s1", ROOT)
    expect(store.sessionPages.has("s1")).toBe(true)
    ;(store as unknown as { cleanupSessionState: (id: string) => void }).cleanupSessionState("s1")
    expect(store.sessionPages.has("s1")).toBe(false)
  })
})

describe("隐式默认模型（D-AM-4 修订）", () => {
  const catalog: ModelCatalog = {
    agents: [],
    models: [
      { id: "glm-5.3", providerID: "zai", name: "GLM 5.3", variants: ["low", "high", "max"] },
      { id: "glm-4", providerID: "zai", name: "GLM 4", variants: ["low", "high"] },
      { id: "glm-air", providerID: "zai", name: "GLM Air", variants: [] },
    ],
  }

  function seedSwitchClient(
    posted: ModelRef[],
    fail = false,
  ): { switchModel: (id: string, model: ModelRef) => Promise<void> } {
    return {
      switchModel: async (_id, model) => {
        if (fail) throw new Error("boom")
        posted.push(model)
      },
    }
  }

  it("会话内切模型成功 → 全局默认隐式写入（含携带 variant）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    s1.model = { id: "glm-5.3", providerID: "zai", variant: "high" }
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.modelCatalogs.set(ROOT, catalog)
    const posted: ModelRef[] = []
    ;(store as unknown as { client: Record<string, unknown> }).client = seedSwitchClient(posted)

    expect(await store.switchSessionModel("s1", "zai", "glm-4")).toBe(true)
    expect(posted).toEqual([{ id: "glm-4", providerID: "zai", variant: "high" }])
    // 最后一次手动选择 = 全局默认（per-profile 持久化通道）
    expect(store.defaultsFor().model).toEqual({ id: "glm-4", providerID: "zai", variant: "high" })
  })

  it("新模型无同名 variant → 默认值省略 variant（携带规则）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    s1.model = { id: "glm-5.3", providerID: "zai", variant: "high" }
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.modelCatalogs.set(ROOT, catalog)
    ;(store as unknown as { client: Record<string, unknown> }).client = seedSwitchClient([])

    await store.switchSessionModel("s1", "zai", "glm-air")
    expect(store.defaultsFor().model).toEqual({ id: "glm-air", providerID: "zai" })
  })

  it("切模型失败 → 默认值不写", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.modelCatalogs.set(ROOT, catalog)
    ;(store as unknown as { client: Record<string, unknown> }).client = seedSwitchClient([], true)

    expect(await store.switchSessionModel("s1", "zai", "glm-4")).toBe(false)
    expect(store.defaultsFor().model).toBeUndefined()
  })

  it("切思考强度成功 → 默认值同步 variant（undefined = 清除）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    s1.model = { id: "glm-5.3", providerID: "zai" }
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.modelCatalogs.set(ROOT, catalog)
    ;(store as unknown as { client: Record<string, unknown> }).client = seedSwitchClient([])

    await store.switchSessionVariant("s1", "zai", "glm-5.3", "max")
    expect(store.defaultsFor().model).toEqual({ id: "glm-5.3", providerID: "zai", variant: "max" })

    await store.switchSessionVariant("s1", "zai", "glm-5.3", undefined)
    expect(store.defaultsFor().model).toEqual({ id: "glm-5.3", providerID: "zai" })
  })

  it("无显式默认且目录已加载 → 新会话应用列表首项", async () => {
    store.modelCatalogs.set(ROOT, catalog)
    let body: { agent?: string; model?: ModelRef } = {}
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    cv2.createSession = async (input: { directory: string; agent?: string; model?: ModelRef }) => {
      body = input
      return {
        id: "new1",
        projectID: "proj1",
        agent: input.agent,
        model: input.model,
        title: "new1",
        time: { created: 9, updated: 9 },
        location: { directory: input.directory },
      }
    }

    await store.createSession()
    expect(body.model).toEqual({ id: "glm-5.3", providerID: "zai" })
  })

  it("显式默认有效 → 新会话按原值应用；失效 variant 只丢 variant；失效模型回退首项", async () => {
    store.modelCatalogs.set(ROOT, catalog)
    const bodies: Array<{ agent?: string; model?: ModelRef }> = []
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    cv2.createSession = async (input: { directory: string; agent?: string; model?: ModelRef }) => {
      bodies.push(input)
      return {
        id: `new${bodies.length}`,
        projectID: "proj1",
        agent: input.agent,
        model: input.model,
        time: { created: 9, updated: 9 },
        location: { directory: input.directory },
      }
    }

    store.defaults = {
      default: { model: { id: "glm-4", providerID: "zai", variant: "high" } },
    }
    await store.createSession({ openTab: false })
    store.defaults = {
      default: { model: { id: "glm-4", providerID: "zai", variant: "gone" } },
    }
    await store.createSession({ openTab: false })
    store.defaults = { default: { model: { id: "gone", providerID: "zai" } } }
    await store.createSession({ openTab: false })

    expect(bodies[0].model).toEqual({ id: "glm-4", providerID: "zai", variant: "high" })
    expect(bodies[1].model).toEqual({ id: "glm-4", providerID: "zai" })
    expect(bodies[2].model).toEqual({ id: "glm-5.3", providerID: "zai" })
  })

  it("目录未加载且无显式默认 → 不带 model（服务器默认）", async () => {
    let body: { agent?: string; model?: ModelRef } = {}
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      createSession: async (
        _d: string,
        _w: unknown,
        _t: unknown,
        opts: { agent?: string; model?: ModelRef } = {},
      ) => {
        body = opts
        return session("new1", ROOT, { created: 9, updated: 9 })
      },
    })

    await store.createSession({ openTab: false })
    expect(body.model).toBeUndefined()
  })

  it("session.created 事件骨架不覆盖 POST 响应的 agent/model（活体复现 2026-09-30）", async () => {
    // 场景：引导页发首条消息。createSession POST 响应（v2 SessionInfo，含
    // agent/model）经 toInternalSession 写入 map；随后 SSE session.created
    // 骨架（time 以事件时间播种）到达——活体 2.0.18 实测事件 data 携带
    // agent/model（带 model 创建时），但 v2 事件字段是增量形状且 time 为
    // 事件时间。原实现 applySessionEvent 直接 map.set 整体覆盖，若事件
    // 竞态先到/字段缺失（如他端不带 model 创建），POST 写入的完整记录被
    // 骨架顶掉 → 会话底部 model/variant 消失（bug 现象）。
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      createSession: async (input: {
        directory: string
        agent?: string
        model?: ModelRef
      }) =>
        ({
          id: "live1",
          projectID: "proj1",
          agent: input.agent,
          model: input.model,
          time: { created: 100, updated: 100 },
          location: { directory: input.directory },
        }) as never,
    })
    store.defaults = {
      default: { agent: "build", model: { id: "glm-5.3", providerID: "zai", variant: "high" } },
    }

    const created = await store.createSession({ openTab: false })
    expect(created?.model).toEqual({ id: "glm-5.3", providerID: "zai", variant: "high" })

    // SSE session.created 到达（活体形状：无 agent/model 字段的骨架——
    // 对应他端/CLI 不带 model 创建、或字段缺失的事件）
    ;(store as unknown as { handleEvent: (d: string, ev: unknown) => void }).handleEvent(ROOT, {
      type: "session.created",
      properties: {
        sessionID: "live1",
        projectID: "proj1",
        slug: "quiet-knight",
        location: { directory: ROOT },
        subpath: "",
        version: "2.0.18",
      },
    })

    // 修复断言：事件骨架不得覆盖 POST 已写入的 agent/model
    const after = store.findSession("live1")
    expect(after?.model).toEqual({ id: "glm-5.3", providerID: "zai", variant: "high" })
    expect(after?.agent).toBe("build")
  })
})

// ============ 模型开关（design-model-list，spec-v0.4 #4 增补） ============

describe("模型开关（design-model-list）", () => {
  const models = [
    { id: "glm-5.3", providerID: "zai", name: "GLM 5.3", variants: [] },
    { id: "glm-4", providerID: "zai", name: "GLM 4", variants: [] },
    { id: "glm-air", providerID: "zai", name: "GLM Air", variants: [] },
  ]

  /** 本用例私有 storeSet 捕获（beforeEach 每用例重建 window.desktop，安全覆写） */
  function captureSets(): Array<[string, unknown]> {
    const sets: Array<[string, unknown]> = []
    ;(window as unknown as { desktop: Record<string, unknown> }).desktop = {
      ...((window as unknown as { desktop: Record<string, unknown> }).desktop ?? {}),
      storeSet: async (key: string, value: unknown) => {
        sets.push([key, value])
      },
    }
    return sets
  }

  it("setModelDisabled 写入 + 持久化 models.disabled；开回来切片回收", async () => {
    const sets = captureSets()
    await store.setModelDisabled("zai", "glm-air", true)
    expect(store.disabledModelsFor()).toEqual({ zai: ["glm-air"] })
    expect(sets.at(-1)).toEqual(["models.disabled", { default: { zai: ["glm-air"] } }])

    await store.setModelDisabled("zai", "glm-4", true)
    expect(store.disabledModelsFor()).toEqual({ zai: ["glm-air", "glm-4"] })

    await store.setModelDisabled("zai", "glm-air", false)
    await store.setModelDisabled("zai", "glm-4", false)
    expect(store.disabledModelsFor()).toEqual({})
    expect(sets.at(-1)).toEqual(["models.disabled", {}])
  })

  it("setProviderModelsDisabled（组级全部开/关）：单次写入全组；开启只清传入项", async () => {
    const sets = captureSets()
    // 全部关闭 zai 三模型 = 单次落盘
    await store.setProviderModelsDisabled("zai", ["glm-5.3", "glm-4", "glm-air"], true)
    expect(store.disabledModelsFor()).toEqual({ zai: ["glm-5.3", "glm-4", "glm-air"] })
    expect(sets.filter(([k]) => k === "models.disabled")).toHaveLength(1)

    // 全部开启：stale 条目（不在传入 ids）保留
    store.disabledModels = { default: { zai: ["glm-5.3", "stale"] } }
    await store.setProviderModelsDisabled("zai", ["glm-5.3"], false)
    expect(store.disabledModelsFor()).toEqual({ zai: ["stale"] })

    // 开启移空 → 切片回收（空对象落盘）
    await store.setProviderModelsDisabled("zai", ["stale"], false)
    expect(store.disabledModelsFor()).toEqual({})
    expect(sets.at(-1)).toEqual(["models.disabled", {}])
  })

  it("saveProfiles 删除服务器 → 清理其 models.disabled 切片（保留其他服务器）；无删除不触发清理写", async () => {
    const sets = captureSets()
    store.profiles = [
      { id: "p1", name: "a", baseUrl: "http://a", mode: "attach" },
      { id: "p2", name: "b", baseUrl: "http://b", mode: "attach" },
    ]
    store.activeProfileId = "p1"
    store.disabledModels = { p1: { zai: ["glm-air"] }, p2: { deepseek: ["x"] } }

    await store.saveProfiles([{ id: "p2", name: "b", baseUrl: "http://b", mode: "attach" }], "p2")
    expect(store.disabledModels).toEqual({ p2: { deepseek: ["x"] } })
    expect(sets.filter(([k]) => k === "models.disabled").at(-1)).toEqual([
      "models.disabled",
      { p2: { deepseek: ["x"] } },
    ])

    const callsBefore = sets.length
    await store.saveProfiles([{ id: "p2", name: "b", baseUrl: "http://b", mode: "attach" }], "p2")
    expect(store.disabledModels).toEqual({ p2: { deepseek: ["x"] } })
    expect(sets.slice(callsBefore).some(([k]) => k === "models.disabled")).toBe(false)
  })

  it("createSession：显式默认被关闭 → 回退首个开启模型；首项被关 → 下一开启项；全部关闭 → 服务器默认", async () => {
    store.modelCatalogs.set(ROOT, { agents: [], models })
    const bodies: Array<{ agent?: string; model?: ModelRef }> = []
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    cv2.createSession = async (input: { directory: string; agent?: string; model?: ModelRef }) => {
      bodies.push(input)
      return {
        id: `new${bodies.length}`,
        projectID: "proj1",
        agent: input.agent,
        model: input.model,
        time: { created: 9, updated: 9 },
        location: { directory: input.directory },
      }
    }

    store.defaults = { default: { model: { id: "glm-air", providerID: "zai" } } }
    store.disabledModels = { default: { zai: ["glm-air"] } }
    await store.createSession({ openTab: false })
    expect(bodies[0]!.model).toEqual({ id: "glm-5.3", providerID: "zai" })

    store.defaults = {}
    store.disabledModels = { default: { zai: ["glm-5.3"] } }
    await store.createSession({ openTab: false })
    expect(bodies[1]!.model).toEqual({ id: "glm-4", providerID: "zai" })

    store.disabledModels = { default: { zai: ["glm-5.3", "glm-4", "glm-air"] } }
    await store.createSession({ openTab: false })
    expect(bodies[2]!.model).toBeUndefined()
  })

  it("createSession：单侧失败缓存的空列表目录 → 显式默认原值直传，不被空列表吞掉", async () => {
    // 场景（2026-10-07 新建 worktree 首条消息必败根因）：refreshModelCatalog
    // 单侧失败（listAgents 成功 / listModels 失败）缓存空 models 目录——旧逻辑
    // effectiveDefaultModel(x, []) 返回 undefined，显式默认被静默丢弃、POST 不带
    // model，server 端 defaultModel() 兜底选中不可用模型
    store.modelCatalogs.set(ROOT, { agents: [], models: [] })
    const bodies: Array<{ agent?: string; model?: ModelRef }> = []
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    cv2.createSession = async (input: { directory: string; agent?: string; model?: ModelRef }) => {
      bodies.push(input)
      return {
        id: `new${bodies.length}`,
        projectID: "proj1",
        agent: input.agent,
        model: input.model,
        time: { created: 9, updated: 9 },
        location: { directory: input.directory },
      }
    }

    store.disabledModels = {}
    store.defaults = { default: { model: { id: "glm-5.3", providerID: "zai" }, agent: "build" } }
    await store.createSession({ openTab: false })
    // 空列表无从校验 = 显式默认/agent 按原值应用（同 catalog 未加载分支语义）
    expect(bodies[0]!.model).toEqual({ id: "glm-5.3", providerID: "zai" })
    expect(bodies[0]!.agent).toBe("build")

    // 对照：源列表非空 + 用户全关（意图明确）→ 仍不带 model（服务器默认，现状保留）
    store.modelCatalogs.set(ROOT, {
      agents: [],
      models: [{ id: "glm-5.3", providerID: "zai", name: "GLM", variants: [] }],
    })
    store.disabledModels = { default: { zai: ["glm-5.3"] } }
    await store.createSession({ openTab: false })
    expect(bodies[1]!.model).toBeUndefined()
  })

  it("createSession：catalog 未就绪时等待拉取，就绪后按列表解析显式默认", async () => {
    // 等待逻辑（2026-10-07）：新 worktree 首条消息时 catalog 多数在途/空——
    // 等一次 ensureModelCatalog（实测拉取 ~20ms），成功后 effectiveDefaultModel
    // 正常校验显式默认（含 variant 失效丢弃），而非空列表直传
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    cv2.listAgents = async () => [] as AgentInfo[]
    cv2.listModels = async () =>
      [
        { id: "glm-5.3", providerID: "zai", name: "GLM", variants: [] },
        { id: "glm-4", providerID: "zai", name: "GLM4", variants: [] },
      ] as V2ModelInfo[]
    const bodies: Array<{ agent?: string; model?: ModelRef }> = []
    cv2.createSession = async (input: { directory: string; agent?: string; model?: ModelRef }) => {
      bodies.push(input)
      return {
        id: `new${bodies.length}`,
        projectID: "proj1",
        agent: input.agent,
        model: input.model,
        time: { created: 9, updated: 9 },
        location: { directory: input.directory },
      }
    }

    // 无缓存 → 触发等待拉取 → 就绪后列表内显式默认命中
    store.modelCatalogs.delete(ROOT)
    store.defaults = { default: { model: { id: "glm-5.3", providerID: "zai" } } }
    await store.createSession({ openTab: false })
    expect(store.modelCatalogs.get(ROOT)?.models.length).toBe(2)
    expect(bodies[0]!.model).toEqual({ id: "glm-5.3", providerID: "zai" })

    // 拉取持续失败（两请求都抛错）→ 等待立即结束（失败态），显式默认原值直传
    cv2.listModels = async () => {
      throw new Error("boom")
    }
    cv2.listAgents = async () => {
      throw new Error("boom")
    }
    store.modelCatalogs.delete(ROOT)
    ;(store as unknown as { modelCatalogFailed: Set<string> }).modelCatalogFailed.clear()
    await store.createSession({ openTab: false })
    expect(bodies[1]!.model).toEqual({ id: "glm-5.3", providerID: "zai" })
  })

  it("ensureModelCatalog：models 空的缓存视为未就绪须重拉（单侧失败缓存自愈）", async () => {
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    let pulls = 0
    cv2.listAgents = async () => [] as AgentInfo[]
    cv2.listModels = async () => {
      pulls++
      return [{ id: "glm-5.3", providerID: "zai", name: "GLM" } as V2ModelInfo]
    }
    // 单侧失败形状：agents 空 + models 空（refreshModelCatalog catch(null) 路径产物）
    store.modelCatalogs.set(ROOT, { agents: [], models: [] })
    await store.ensureModelCatalog(ROOT)
    expect(pulls).toBe(1)
    expect(store.modelCatalogs.get(ROOT)?.models.length).toBe(1)

    // models 非空缓存 → 跳过（SWR 不重复拉）
    await store.ensureModelCatalog(ROOT)
    expect(pulls).toBe(1)
  })
})

describe("diff Tab：每作用域单 Tab + segment 切换（design-diff-view §2/§3）", () => {
  /** 在既有 fake client 上挂 listVcsDiff spy */
  function vcsClient() {
    const listVcsDiff = vi.fn(async (_dir: string, _mode: "git" | "branch") => [])
    const client = (store as unknown as { client: Record<string, unknown> }).client
    client.listVcsDiff = listVcsDiff
    return listVcsDiff
  }

  it("openDiffTab 开单 Tab：缺省选中 uncommitted 并按其加载", async () => {
    const listVcsDiff = vcsClient()
    store.openDiffTab()
    expect(store.tabs.map((t) => t.key)).toEqual([diffTabKey(ROOT)])
    expect(store.diffTypeFor(diffTabKey(ROOT))).toBe("uncommitted")
    await vi.waitFor(() => expect(listVcsDiff).toHaveBeenCalledWith(ROOT, "git", {}))
  })

  it("重复点击缺省选中不重拉（守卫比对有效选中，含兜底值）", async () => {
    const listVcsDiff = vcsClient()
    store.openDiffTab()
    await vi.waitFor(() => expect(listVcsDiff).toHaveBeenCalledTimes(1))
    store.switchDiffType(diffTabKey(ROOT), "uncommitted")
    expect(listVcsDiff).toHaveBeenCalledTimes(1)
  })

  it("切换 segment：更新选中并加载该来源；再点当前选中不重拉", async () => {
    const listVcsDiff = vcsClient()
    store.openDiffTab()
    await vi.waitFor(() => expect(listVcsDiff).toHaveBeenCalledTimes(1))
    store.switchDiffType(diffTabKey(ROOT), "branch")
    expect(store.diffTypeFor(diffTabKey(ROOT))).toBe("branch")
    await vi.waitFor(() => expect(listVcsDiff).toHaveBeenCalledTimes(2))
    expect(listVcsDiff).toHaveBeenLastCalledWith(ROOT, "branch", {})
    store.switchDiffType(diffTabKey(ROOT), "branch")
    expect(listVcsDiff).toHaveBeenCalledTimes(2)
  })

  it("关闭 Tab 卸载三来源缓存与选中：重开回到缺省", async () => {
    const listVcsDiff = vcsClient()
    const key = diffTabKey(ROOT)
    store.openDiffTab()
    await vi.waitFor(() => expect(listVcsDiff).toHaveBeenCalledTimes(1))
    store.switchDiffType(key, "branch")
    await vi.waitFor(() => expect(listVcsDiff).toHaveBeenCalledTimes(2))
    store.closeTab(key)
    expect(store.tabs).toHaveLength(0)
    expect(store.diffSelectedTypes.has(key)).toBe(false)
    expect(store.diffData.size).toBe(0)
    // 重开：选中回缺省并重新加载（不复用旧缓存）
    store.openDiffTab()
    expect(store.diffTypeFor(key)).toBe("uncommitted")
    await vi.waitFor(() => expect(listVcsDiff).toHaveBeenCalledTimes(3))
  })

  it("branch 模式先 vcsBase 解析再显式传 base（fork 来源，design-worktree-branch-fork-base §3.2）", async () => {
    const listVcsDiff = vcsClient()
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    const bases: string[] = []
    cv2.vcsBase = async (dir: string) => {
      bases.push(dir)
      return { name: "iterate", ref: "refs/heads/iterate", source: "reflog" }
    }
    const key = diffTabKey(ROOT)
    store.openDiffTab()
    store.switchDiffType(key, "branch")
    await vi.waitFor(() => expect(listVcsDiff).toHaveBeenCalledTimes(2))
    // vcsBase 以作用域目录解析；base 全名透传（不落服务端 defaultBranch 兜底）
    expect(bases).toEqual([ROOT])
    expect(listVcsDiff).toHaveBeenLastCalledWith(ROOT, "branch", { base: "refs/heads/iterate" })
  })

  it("branch 模式 vcsBase null（不可推断：503/data:null）→ 不传 base（现状行为）；uncommitted 不查 base", async () => {
    const listVcsDiff = vcsClient()
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    const bases: string[] = []
    cv2.vcsBase = async (dir: string) => {
      bases.push(dir)
      return null
    }
    const key = diffTabKey(ROOT)
    store.openDiffTab()
    await vi.waitFor(() => expect(listVcsDiff).toHaveBeenCalledTimes(1))
    // uncommitted（mode=working）无 base 语义：不查 vcsBase
    expect(bases).toEqual([])
    store.switchDiffType(key, "branch")
    await vi.waitFor(() => expect(listVcsDiff).toHaveBeenCalledTimes(2))
    expect(bases).toEqual([ROOT])
    expect(listVcsDiff).toHaveBeenLastCalledWith(ROOT, "branch", {})
  })

  it("branch 模式 vcsBase 死目录 404 上抛：isExpectedLocationMiss 吸收（无错误态、不发 diff）", async () => {
    const listVcsDiff = vcsClient()
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    cv2.vcsBase = async () => {
      throw new ApiError(404, "not-found", `HTTP 404: Location not found: ${WT1}`, {
        _tag: "LocationNotFoundError",
        location: { directory: WT1 },
        message: `Location not found: ${WT1}`,
      })
    }
    store.tabs.push({ kind: "diff", key: diffTabKey(WT1), projectId: "proj1", directory: WT1, title: "diff" })
    await store.loadDiffTab("branch", WT1)
    // 死目录确证（vcsBase 只吞非 LocationNotFoundError）→ 静默吸收：无错误态、listVcsDiff 未发
    expect(store.diffData.get(diffDataKey("branch", WT1))?.error).toBeUndefined()
    expect(listVcsDiff).not.toHaveBeenCalled()
  })
})

describe("文件监听（design-file-watcher）", () => {
  function dispatch(dir: string, ev: { type: string; properties: unknown }) {
    ;(store as unknown as { handleEvent: (d: string, e: unknown) => void }).handleEvent(dir, ev)
  }

  /** v2 文件监听事件（design-file-watcher §7.2）：载荷 {file, event} */
  function watcherEvent(dir: string, file: string, event: string) {
    dispatch(dir, { type: "filesystem.changed", properties: { file, event } })
  }

  /** readFileContent mock 返回值：FileContentData 文本条目 */
  function fc(content: string) {
    return { type: "text" as const, content }
  }

  /** file Tab 夹具：直接入列（避免 openFileTab 的首拉副作用），缓存置 v1 */
  function fileTab(path: string, directory = ROOT) {
    store.tabs.push({
      kind: "file",
      key: `file:${path}`,
      projectId: "proj1",
      title: path.split("/").pop() ?? path,
      directory,
    })
    store.fileContents.set(path, { content: "v1" })
  }

  function clientRef(): Record<string, unknown> {
    return (store as unknown as { client: Record<string, unknown> }).client
  }

  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("change 已打开文件 Tab：去抖后按 Tab 作用域重拉刷新内容", async () => {
    fileTab(ROOT + "/src/a.ts")
    const readFileContent = vi.fn(async () => fc("v2"))
    clientRef().readFileContent = readFileContent

    watcherEvent(ROOT, ROOT + "/src/a.ts", "change")
    expect(readFileContent).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    expect(readFileContent).toHaveBeenCalledWith(ROOT, ROOT + "/src/a.ts", {})
    expect(store.fileContents.get(ROOT + "/src/a.ts")).toEqual({ content: "v2" })
  })

  it("二进制图片重拉：缓存条目保留 binary/mimeType（图片预览分发依据）", async () => {
    fileTab(ROOT + "/a.png")
    clientRef().readFileContent = vi.fn(async () => ({
      type: "binary" as const,
      content: "QUJD",
      encoding: "base64" as const,
      mimeType: "image/png",
    }))
    watcherEvent(ROOT, ROOT + "/a.png", "change")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    expect(store.fileContents.get(ROOT + "/a.png")).toEqual({
      content: "QUJD",
      binary: true,
      mimeType: "image/png",
    })
  })

  it("图片内容真变化：图片视图记忆作废（非激活期间重拉完成，切回不复活陈旧缩放，design-image-preview §2.6）", async () => {
    fileTab(ROOT + "/a.png")
    store.setImageViewState(ROOT + "/a.png", { scale: 3, left: 120, top: 80 })
    clientRef().readFileContent = vi.fn(async () => ({
      type: "binary" as const,
      content: "WFla",
      encoding: "base64" as const,
      mimeType: "image/png",
    }))
    watcherEvent(ROOT, ROOT + "/a.png", "change")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    expect(store.imageViewStateFor(ROOT + "/a.png")).toBeNull()

    // 重拉同值（内容未变）：条目保留
    store.setImageViewState(ROOT + "/a.png", { scale: 2, left: 10, top: 20 })
    watcherEvent(ROOT, ROOT + "/a.png", "change")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    expect(store.imageViewStateFor(ROOT + "/a.png")).toEqual({ scale: 2, left: 10, top: 20 })

    // error 条目恢复（error → 内容落地）：可能换图，一并作废
    store.fileContents.set(ROOT + "/a.png", { content: "", error: "HTTP 500" })
    store.setImageViewState(ROOT + "/a.png", { scale: 4, left: 0, top: 0 })
    watcherEvent(ROOT, ROOT + "/a.png", "change")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    expect(store.imageViewStateFor(ROOT + "/a.png")).toBeNull()
  })

  it("去抖窗口内多次事件合并为一次重拉", async () => {
    fileTab(ROOT + "/a.ts")
    const readFileContent = vi.fn(async () => fc("v2"))
    clientRef().readFileContent = readFileContent

    watcherEvent(ROOT, ROOT + "/a.ts", "change")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS - 1)
    watcherEvent(ROOT, ROOT + "/a.ts", "change")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    expect(readFileContent).toHaveBeenCalledTimes(1)
  })

  it("在途期间落地的后续修改不丢：singleflight + dirty 再武装", async () => {
    fileTab(ROOT + "/a.ts")
    let resolveFirst!: (v: ReturnType<typeof fc>) => void
    const first = new Promise<ReturnType<typeof fc>>((r) => {
      resolveFirst = r
    })
    const readFileContent = vi.fn().mockReturnValueOnce(first).mockResolvedValue(fc("v3"))
    clientRef().readFileContent = readFileContent

    watcherEvent(ROOT, ROOT + "/a.ts", "change")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS) // 首次 fetch 在途
    expect(readFileContent).toHaveBeenCalledTimes(1)
    watcherEvent(ROOT, ROOT + "/a.ts", "change") // 在途 → 只置 dirty 不并发
    resolveFirst(fc("v2"))
    await vi.advanceTimersByTimeAsync(0) // 首次落地 + dirty 再武装
    expect(store.fileContents.get(ROOT + "/a.ts")).toEqual({ content: "v2" })
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS) // 补排的重拉
    expect(readFileContent).toHaveBeenCalledTimes(2)
    expect(store.fileContents.get(ROOT + "/a.ts")).toEqual({ content: "v3" })
  })

  it("无 Tab 的文件不重拉（缓存不可见，重开必重拉）", async () => {
    const readFileContent = vi.fn(async () => fc("v2"))
    clientRef().readFileContent = readFileContent
    watcherEvent(ROOT, ROOT + "/ghost.ts", "change")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    expect(readFileContent).not.toHaveBeenCalled()
  })

  it("v1 遗留名 file.watcher.updated 不再处理（v2 server 从不发布，§7.2）", async () => {
    fileTab(ROOT + "/a.ts")
    const readFileContent = vi.fn(async () => fc("v2"))
    clientRef().readFileContent = readFileContent
    dispatch(ROOT, { type: "file.watcher.updated", properties: { file: ROOT + "/a.ts", event: "change" } })
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    expect(readFileContent).not.toHaveBeenCalled()
  })

  it("事件分支不发 emit（§7.5）：未命中是纯空转；命中后待重拉落地才 emit", async () => {
    const notified = vi.fn()
    const unsub = store.subscribe(notified)
    try {
      watcherEvent(ROOT, ROOT + "/ghost.ts", "change")
      watcherEvent(ROOT, ROOT + "/.git/HEAD", "change") // server 切分支检测帧
      expect(notified).not.toHaveBeenCalled()

      fileTab(ROOT + "/a.ts")
      clientRef().readFileContent = vi.fn(async () => fc("v2"))
      watcherEvent(ROOT, ROOT + "/a.ts", "change")
      expect(notified).not.toHaveBeenCalled() // 去抖窗口内无同步状态变化
      await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
      expect(notified).toHaveBeenCalled() // 重拉落地自行 emit
    } finally {
      unsub()
    }
  })

  it("unlink 走同一重拉路径：读取失败落 error 条目（FileView 错误态）", async () => {
    fileTab(ROOT + "/gone.ts")
    clientRef().readFileContent = vi.fn(async () => {
      throw new ApiError(404, "not-found", "file not found")
    })
    watcherEvent(ROOT, ROOT + "/gone.ts", "unlink")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    expect(store.fileContents.get(ROOT + "/gone.ts")?.error).toBeTruthy()
  })

  it("worktree 物理位于 .git/ 之下不误杀：相对化判定只滤信封目录内的 .git", async () => {
    store.projectStates.default.currentWorkspaceId = WT1 // 作用域 = WT1
    fileTab(WT1 + "/a.ts", WT1)
    const readFileContent = vi.fn(async () => fc("v2"))
    clientRef().readFileContent = readFileContent

    // .git 内事件（相对作用域以 .git/ 开头）仍被滤
    watcherEvent(WT1, WT1 + "/.git/index", "change")
    // worktree 内正常文件（绝对路径含 /.git/ 但相对化后不在 .git 内）放行
    watcherEvent(WT1, WT1 + "/a.ts", "change")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    expect(readFileContent).toHaveBeenCalledTimes(1)
    expect(readFileContent).toHaveBeenCalledWith(WT1, WT1 + "/a.ts", {})
  })

  it("file 不在信封目录内（git 元数据帧）丢弃", async () => {
    store.fileTreeNodes.set(".", [])
    const listFiles = vi.fn(async () => [])
    clientRef().listFiles = listFiles
    watcherEvent(WT1, ROOT + "/.git/worktrees/wt1/index.lock", "add")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    expect(listFiles).not.toHaveBeenCalled()
  })

  it("add/unlink 重列已加载父目录；未加载父目录不触发", async () => {
    store.fileTreeNodes.set(".", [])
    store.fileTreeNodes.set("src/", [])
    const listFiles = vi.fn(async () => [])
    clientRef().listFiles = listFiles

    watcherEvent(ROOT, ROOT + "/src/new.ts", "add")
    watcherEvent(ROOT, ROOT + "/deep/new.ts", "add") // deep/ 未加载
    watcherEvent(ROOT, ROOT + "/top.ts", "unlink") // 父 = 根（"."）
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    expect(listFiles).toHaveBeenCalledTimes(2)
    expect(listFiles).toHaveBeenCalledWith(ROOT, "src/")
    expect(listFiles).toHaveBeenCalledWith(ROOT, ".")
  })

  it("change 已加载目录节点重列自身；文件 change 不触发树刷新", async () => {
    store.fileTreeNodes.set(".", [])
    store.fileTreeNodes.set("src/", [])
    const listFiles = vi.fn(async () => [])
    clientRef().listFiles = listFiles

    watcherEvent(ROOT, ROOT + "/src", "change")
    watcherEvent(ROOT, ROOT + "/src/a.ts", "change")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    expect(listFiles).toHaveBeenCalledTimes(1)
    expect(listFiles).toHaveBeenCalledWith(ROOT, "src/")
  })

  it("树重置（切作用域）作废挂起的树刷新：定时器不打进新作用域", async () => {
    store.fileTreeNodes.set(".", [])
    store.fileTreeNodes.set("src/", [])
    const listFiles = vi.fn(async () => [])
    clientRef().listFiles = listFiles
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])

    watcherEvent(ROOT, ROOT + "/src/new.ts", "add")
    await store.setCurrentWorkspace(WT1) // resetFileTree 清树 + 挂起树刷新
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    expect(listFiles).not.toHaveBeenCalled()
    expect(store.fileTreeNodes.size).toBe(0)
  })

  it("事件信封目录 ≠ 当前作用域：树不刷新（内容重拉不受影响，见上）", async () => {
    store.fileTreeNodes.set(".", [])
    const listFiles = vi.fn(async () => [])
    clientRef().listFiles = listFiles

    watcherEvent(WT1, WT1 + "/x.ts", "add") // 当前作用域 = ROOT
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    expect(listFiles).not.toHaveBeenCalled()
  })
})

// 文件监听注册（design-file-watcher §7.3/§7.4）：v2 无全树监听，已打开文件 Tab
// 在内容加载成功后向 server 逐文件注册（watchFile），关闭时取消（unwatchFile）
describe("文件监听注册（design-file-watcher §7.3/§7.4）", () => {
  function fileTab(path: string, directory = ROOT) {
    store.tabs.push({
      kind: "file",
      key: `file:${path}`,
      projectId: "proj1",
      title: path.split("/").pop() ?? path,
      directory,
    })
  }

  function clientRef(): Record<string, unknown> {
    return (store as unknown as { client: Record<string, unknown> }).client
  }

  /** 装上 watchFile / unwatchFile / readFileContent 桩，返回各 mock */
  function stubs(content: (path: string) => FileContentData = () => ({ type: "text", content: "v2" })) {
    const watchFile = vi.fn(async (_directory: string, _path: string) => {})
    const unwatchFile = vi.fn(async (_directory: string, _path: string) => {})
    const readFileContent = vi.fn(async (_dir: string, path: string) => content(path))
    Object.assign(clientRef(), { watchFile, unwatchFile, readFileContent })
    return { watchFile, unwatchFile, readFileContent }
  }

  const flush = () => vi.advanceTimersByTimeAsync(0)
  const rearm = () => (store as unknown as { rearmFileWatches: () => void }).rearmFileWatches()
  const teardown = () => (store as unknown as { teardownConnection: () => void }).teardownConnection()
  const fileEvent = (file: string, event: string) =>
    (store as unknown as { handleEvent: (d: string, e: unknown) => void }).handleEvent(ROOT, {
      type: "filesystem.changed",
      properties: { file, event },
    })

  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("内容加载成功后注册：path = 相对 Tab 归属目录的文件路径", async () => {
    fileTab(ROOT + "/src/a.ts")
    const { watchFile } = stubs()
    await store.loadFileContent(ROOT + "/src/a.ts", ROOT)
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(1)
    expect(watchFile).toHaveBeenCalledWith(ROOT, "src/a.ts")
  })

  it("可刷新类型才注册：文本 / 图片 / PDF；不可预览二进制不占名额", async () => {
    for (const p of ["/a.ts", "/a.png", "/doc.pdf", "/bin.dat"]) fileTab(ROOT + p)
    const { watchFile } = stubs((path) =>
      path.endsWith(".png")
        ? { type: "binary", content: "QUJD", encoding: "base64", mimeType: "image/png" }
        : path.endsWith(".pdf")
          ? { type: "binary", content: "", mimeType: "application/pdf" }
          : path.endsWith(".dat")
            ? { type: "binary", content: "", mimeType: "application/octet-stream" }
            : { type: "text", content: "x" },
    )
    for (const p of ["/a.ts", "/a.png", "/doc.pdf", "/bin.dat"]) await store.loadFileContent(ROOT + p, ROOT)
    await flush()
    expect(watchFile.mock.calls.map((c) => c[1]).sort()).toEqual(["a.png", "a.ts", "doc.pdf"])
  })

  it("无 file Tab 的加载（markdown 相对图片）不注册；加载失败不注册", async () => {
    fileTab(ROOT + "/gone.ts")
    const { watchFile } = stubs()
    await store.loadFileContent(ROOT + "/img.png", ROOT)
    clientRef().readFileContent = vi.fn(async () => {
      throw new ApiError(404, "not-found", "file not found")
    })
    await store.loadFileContent(ROOT + "/gone.ts", ROOT)
    await flush()
    expect(watchFile).not.toHaveBeenCalled()
  })

  it("续期窗口内重复加载不重复注册", async () => {
    fileTab(ROOT + "/a.ts")
    const { watchFile } = stubs()
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(1)
  })

  it("监听重拉成功：序号前进并补注册；重拉失败不前进序号", async () => {
    fileTab(ROOT + "/a.ts")
    const { watchFile } = stubs()
    fileEvent(ROOT + "/a.ts", "change")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    await flush()
    expect(store.fileReloadSeqFor(ROOT + "/a.ts")).toBe(1)
    expect(watchFile).toHaveBeenCalledWith(ROOT, "a.ts")

    clientRef().readFileContent = vi.fn(async () => {
      throw new ApiError(404, "not-found", "gone")
    })
    fileEvent(ROOT + "/a.ts", "unlink")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    await flush()
    expect(store.fileReloadSeqFor(ROOT + "/a.ts")).toBe(1)
    expect(watchFile).toHaveBeenCalledTimes(1)
  })

  it("能力态：404 无 _tag（server 无此路由）→ 本次连接停用；重连后重置", async () => {
    fileTab(ROOT + "/a.ts")
    fileTab(ROOT + "/b.ts")
    const { watchFile } = stubs()
    watchFile.mockRejectedValue(new ApiError(404, "not-found", "HTTP 404"))
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    await store.loadFileContent(ROOT + "/b.ts", ROOT)
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(1) // a 失败后停用，b 不再尝试

    // 重连：连接拆除重置能力态（新 server 可能支持）
    teardown()
    const fresh = {
      watchFile: vi.fn(async () => {}),
      readFileContent: vi.fn(async () => ({ type: "text" as const, content: "v2" })),
    }
    ;(store as unknown as { client: unknown }).client = fresh
    fileTab(ROOT + "/c.ts")
    await store.loadFileContent(ROOT + "/c.ts", ROOT)
    await flush()
    expect(fresh.watchFile).toHaveBeenCalledTimes(1)
  })

  it("能力态：503（server 关闭文件监听）→ 本次连接停用", async () => {
    fileTab(ROOT + "/a.ts")
    fileTab(ROOT + "/b.ts")
    const { watchFile } = stubs()
    watchFile.mockRejectedValue(
      new ApiError(503, "server", "HTTP 503", { _tag: "ServiceUnavailableError", message: "disabled" }),
    )
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    await store.loadFileContent(ROOT + "/b.ts", ROOT)
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(1)
  })

  it("能力态：FileNotFoundError / LocationNotFoundError / 网络错误是个别失败，不改能力态", async () => {
    for (const p of ["/a.ts", "/b.ts", "/c.ts", "/d.ts"]) fileTab(ROOT + p)
    const { watchFile } = stubs()
    watchFile
      .mockRejectedValueOnce(
        new ApiError(404, "not-found", "HTTP 404", { _tag: "FileNotFoundError", message: "no file" }),
      )
      .mockRejectedValueOnce(
        new ApiError(404, "not-found", "HTTP 404", {
          _tag: "LocationNotFoundError",
          location: { directory: ROOT },
          message: "no dir",
        }),
      )
      .mockRejectedValueOnce(new ApiError(0, "network", "无法连接服务器"))
    for (const p of ["/a.ts", "/b.ts", "/c.ts", "/d.ts"]) await store.loadFileContent(ROOT + p, ROOT)
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(4)
  })

  it("关闭 Tab 取消监听；未注册的 Tab 关闭不发请求", async () => {
    fileTab(ROOT + "/a.ts")
    fileTab(ROOT + "/b.ts")
    const { unwatchFile } = stubs()
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    store.closeTab(`file:${ROOT}/b.ts`)
    expect(unwatchFile).not.toHaveBeenCalled()
    store.closeTab(`file:${ROOT}/a.ts`)
    expect(unwatchFile).toHaveBeenCalledTimes(1)
    expect(unwatchFile).toHaveBeenCalledWith(ROOT, "a.ts")
  })

  it("连接拆除只清记录、不发取消请求（server 侧 24 小时过期回收）", async () => {
    fileTab(ROOT + "/a.ts")
    const { unwatchFile } = stubs()
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    fileEvent(ROOT + "/a.ts", "change")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    await flush()
    expect(store.fileReloadSeqFor(ROOT + "/a.ts")).toBe(1)

    teardown()
    expect(unwatchFile).not.toHaveBeenCalled()
    expect(store.fileReloadSeqFor(ROOT + "/a.ts")).toBeUndefined()
  })

  it("对账续期：满续期窗口重启监听（先取消再注册）；Tab 已关的记录取消", async () => {
    fileTab(ROOT + "/a.ts")
    fileTab(ROOT + "/b.ts")
    const { watchFile, unwatchFile } = stubs()
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await store.loadFileContent(ROOT + "/b.ts", ROOT)
    await flush()
    rearm()
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(2) // 未满窗口：不重启
    expect(unwatchFile).not.toHaveBeenCalled()

    store.closeTab(`file:${ROOT}/b.ts`)
    expect(unwatchFile).toHaveBeenCalledTimes(1) // 关 b：取消 b
    await vi.advanceTimersByTimeAsync(FILE_WATCH_REARM_MS + 1000)
    rearm()
    await flush()
    // server 对已存在的记录只延长过期、不重启监听 → 续期必须 DELETE + POST
    expect(unwatchFile).toHaveBeenCalledTimes(2)
    expect(unwatchFile).toHaveBeenLastCalledWith(ROOT, "a.ts")
    expect(watchFile).toHaveBeenCalledTimes(3) // 仅 a 重启
    expect(watchFile).toHaveBeenLastCalledWith(ROOT, "a.ts")
    expect(unwatchFile.mock.invocationCallOrder[1]!).toBeLessThan(watchFile.mock.invocationCallOrder[2]!)
  })

  it("Tab 归属目录变更：旧目录的监听取消，新目录在加载成功后注册", async () => {
    const parent = ROOT + "/pkg"
    const child = parent + "/wt"
    fileTab(child + "/a.ts", parent) // 首次归属 = 上层目录
    const { watchFile, unwatchFile } = stubs()
    await store.loadFileContent(child + "/a.ts", parent)
    await flush()
    expect(watchFile).toHaveBeenCalledWith(parent, "wt/a.ts")

    // 复用已开 Tab 从子目录作用域重开（openFileTab 改写归属），随后激活重拉
    store.tabs.find((t) => t.key === `file:${child}/a.ts`)!.directory = child
    await store.loadFileContent(child + "/a.ts", child)
    await flush()
    expect(unwatchFile).toHaveBeenCalledWith(parent, "wt/a.ts")
    expect(watchFile).toHaveBeenLastCalledWith(child, "a.ts")
  })

  it("Tab 归属目录变更时旧注册在途：串行收尾，旧失败不覆盖新目录记录", async () => {
    const parent = ROOT + "/pkg"
    const child = parent + "/wt"
    fileTab(child + "/a.ts", parent)
    const { watchFile, unwatchFile } = stubs()
    let rejectOld!: (e: unknown) => void
    watchFile.mockReturnValueOnce(new Promise<void>((_r, j) => (rejectOld = j)))
    await store.loadFileContent(child + "/a.ts", parent)
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(1)

    const tab = store.tabs.find((t) => t.key === `file:${child}/a.ts`)!
    tab.directory = child
    await store.loadFileContent(child + "/a.ts", child)
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(1) // 新目录 POST 等旧操作收尾

    rejectOld(new ApiError(0, "network", "无法连接服务器"))
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(2)
    expect(watchFile).toHaveBeenLastCalledWith(child, "a.ts")
    rearm()
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(2) // 旧目录失败没有留下 at: 0 记录
    expect(unwatchFile).not.toHaveBeenCalled()
  })

  // 条件重拉（design-file-cache-revalidate §2.3/§2.4，2026-12-04）：激活重拉带
  // If-None-Match；304 = 内容未变，缓存条目原样保留（切 Tab 即时渲染的关键）
  it("激活重拉：缓存条目带 etag → 请求带 If-None-Match；304 缓存条目引用原样", async () => {
    fileTab(ROOT + "/a.ts")
    const cached = { content: "v1", etag: 'W/"e1"' }
    store.fileContents.set(ROOT + "/a.ts", cached)
    const { watchFile } = stubs()
    const readFileContent = vi.fn(
      async (_dir: string, _path: string, _opts?: { onProgress?: unknown; ifNoneMatch?: string }) =>
        ({ notModified: true as const }),
    )
    clientRef().readFileContent = readFileContent
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    // 凭据透传
    expect(readFileContent.mock.calls[0]![2]).toEqual({
      onProgress: expect.any(Function),
      ifNoneMatch: 'W/"e1"',
    })
    // 条目引用原样（loading 覆写已清）——content 字符串引用不变 → 解析缓存命中
    expect(store.fileContents.get(ROOT + "/a.ts")).toBe(cached)
    // watch 兜底链路完整保留（幂等续期）
    expect(watchFile).toHaveBeenCalledWith(ROOT, "a.ts")
  })

  it("激活重拉 200：条目替换且 etag 更新（后续激活重拉凭据就位）", async () => {
    fileTab(ROOT + "/a.ts")
    store.fileContents.set(ROOT + "/a.ts", { content: "v1", etag: 'W/"old"' })
    const { watchFile } = stubs()
    clientRef().readFileContent = vi.fn(async () => ({ type: "text" as const, content: "v2", etag: 'W/"new"' }))
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    expect(store.fileContents.get(ROOT + "/a.ts")).toEqual({ content: "v2", etag: 'W/"new"' })
    expect(watchFile).toHaveBeenCalled()
  })

  it("无 etag 条目（首开/旧数据）：全量拉取不带 If-None-Match", async () => {
    fileTab(ROOT + "/a.ts")
    const { watchFile } = stubs()
    const readFileContent = vi.fn(
      async (_dir: string, _path: string, _opts?: { onProgress?: unknown; ifNoneMatch?: string }) =>
        ({ type: "text" as const, content: "v2" }),
    )
    clientRef().readFileContent = readFileContent
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    expect(readFileContent.mock.calls[0]![2]).toEqual({ onProgress: expect.any(Function) })
    expect(watchFile).toHaveBeenCalled()
  })

  it("监听重拉 304：去抖竞态回执 no-op——条目与序号都不动", async () => {
    fileTab(ROOT + "/a.ts")
    store.fileContents.set(ROOT + "/a.ts", { content: "v1", etag: 'W/"e1"' })
    stubs()
    clientRef().readFileContent = vi.fn(async () => ({ notModified: true as const }))
    fileEvent(ROOT + "/a.ts", "change")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    await flush()
    expect(store.fileContents.get(ROOT + "/a.ts")).toEqual({ content: "v1", etag: 'W/"e1"' })
    expect(store.fileReloadSeqFor(ROOT + "/a.ts")).toBeUndefined()
  })

  it("注册在途期间连接换代：旧连接的注册不落到新连接的记录上", async () => {
    fileTab(ROOT + "/a.ts")
    const { watchFile } = stubs()
    let resolve!: () => void
    watchFile.mockReturnValueOnce(new Promise<void>((r) => (resolve = r)))
    void store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(1)

    ;(store as unknown as { client: unknown }).client = { ...clientRef() } // 换代
    resolve()
    await flush()
    await vi.advanceTimersByTimeAsync(FILE_WATCH_REARM_MS + 1000)
    rearm() // 无记录 → 不续期
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(1)
  })

  it("注册在途期间连接换代后失败：旧连接的失败不污染新连接的能力态", async () => {
    fileTab(ROOT + "/a.ts")
    const { watchFile } = stubs()
    let reject!: (e: unknown) => void
    watchFile.mockReturnValueOnce(new Promise<void>((_r, j) => (reject = j)))
    void store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()

    const fresh = {
      watchFile: vi.fn(async (_directory: string, _path: string) => {}),
      readFileContent: vi.fn(async () => ({ type: "text" as const, content: "v2" })),
    }
    ;(store as unknown as { client: unknown }).client = fresh // 换代
    reject(new ApiError(404, "not-found", "HTTP 404")) // 旧 server：无此路由
    await flush()

    fileTab(ROOT + "/b.ts")
    await store.loadFileContent(ROOT + "/b.ts", ROOT)
    await flush()
    expect(fresh.watchFile).toHaveBeenCalledTimes(1) // 新连接照常注册
  })

  it("`.git/` 下的文件不注册（事件会被 .git 过滤丢弃，注册无意义）", async () => {
    fileTab(ROOT + "/.git/config")
    fileTab(WT1 + "/a.ts") // WT1 物理位于 ROOT/.git/ 之下
    const { watchFile } = stubs()
    await store.loadFileContent(ROOT + "/.git/config", ROOT)
    await store.loadFileContent(WT1 + "/a.ts", ROOT)
    await flush()
    expect(watchFile).not.toHaveBeenCalled()
  })

  it("扩展名与渲染分发同源：server MIME 误判的图片仍注册", async () => {
    fileTab(ROOT + "/a.png")
    // server MIME 误判（本仓库先例：.ts → video/mp2t）；FileView 按扩展名分发为图片
    const { watchFile } = stubs(() => ({ type: "binary", content: "", mimeType: "application/octet-stream" }))
    await store.loadFileContent(ROOT + "/a.png", ROOT)
    await flush()
    expect(watchFile).toHaveBeenCalledWith(ROOT, "a.png")
  })

  it("能力态：无 _tag 的 503（代理/网关）不算 server 关闭，下次加载照常注册", async () => {
    fileTab(ROOT + "/a.ts")
    fileTab(ROOT + "/b.ts")
    const { watchFile } = stubs()
    watchFile.mockRejectedValueOnce(new ApiError(503, "server", "HTTP 503"))
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    await store.loadFileContent(ROOT + "/b.ts", ROOT)
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(2)
  })

  it("注册瞬时失败：记为待重试，对账下一轮重试；成功后进入续期窗口", async () => {
    fileTab(ROOT + "/a.ts")
    const { watchFile, unwatchFile } = stubs()
    watchFile.mockRejectedValueOnce(new ApiError(0, "network", "无法连接服务器"))
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(1)

    rearm()
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(2) // 未满续期窗口也重试（失败待重试记录）
    expect(unwatchFile).not.toHaveBeenCalled() // 无既有监听：直接 POST，不先取消

    rearm()
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(2) // 成功后进入续期窗口，不重复
  })

  it("待重试请求在途：对账不重复发起；落地成功后进入续期窗口", async () => {
    fileTab(ROOT + "/a.ts")
    const { watchFile } = stubs()
    watchFile.mockRejectedValueOnce(new ApiError(0, "network", "无法连接服务器"))
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()

    let resolve!: () => void
    watchFile.mockReturnValueOnce(new Promise<void>((r) => (resolve = r)))
    rearm()
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(2)
    rearm()
    rearm()
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(2) // 同一慢请求合并，不随对账累积

    resolve()
    await flush()
    rearm()
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(2)
  })

  it("文件不存在 / 目录已死：清除既有待重试记录，不再周期重试", async () => {
    fileTab(ROOT + "/a.ts")
    const { watchFile } = stubs()
    watchFile.mockRejectedValueOnce(new ApiError(0, "network", "无法连接服务器"))
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    watchFile.mockRejectedValueOnce(
      new ApiError(404, "not-found", "HTTP 404", { _tag: "FileNotFoundError", message: "no file" }),
    )
    rearm()
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(2)
    rearm()
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(2)
  })

  it("从 error 条目恢复成功：立即重启监听（记录未满续期窗口也重启）", async () => {
    fileTab(ROOT + "/a.ts")
    const { watchFile, unwatchFile, readFileContent } = stubs()
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(1)

    // 文件被删 → 监听重拉落 error 条目
    readFileContent.mockRejectedValueOnce(
      new ApiError(404, "not-found", "HTTP 404", { _tag: "FileNotFoundError", message: "gone" }),
    )
    fileEvent(ROOT + "/a.ts", "unlink")
    await vi.advanceTimersByTimeAsync(FILE_WATCH_DEBOUNCE_MS)
    await flush()
    expect(store.fileContents.get(ROOT + "/a.ts")?.error).toBeTruthy()

    // 恢复后重拉成功 → 重启监听：父目录删除后重建会让 server 侧监听死亡，
    // 而单纯重新 POST 只延长过期（活体实证）
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    expect(unwatchFile).toHaveBeenCalledTimes(1)
    expect(unwatchFile).toHaveBeenCalledWith(ROOT, "a.ts")
    expect(watchFile).toHaveBeenCalledTimes(2)
  })

  it("文本重拉后变成不可预览二进制：取消既有监听，不再占 server 名额", async () => {
    fileTab(ROOT + "/a.dat")
    let binary = false
    const { watchFile, unwatchFile } = stubs(() => binary
      ? { type: "binary", content: "", mimeType: "application/octet-stream" }
      : { type: "text", content: "text" })
    await store.loadFileContent(ROOT + "/a.dat", ROOT)
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(1)

    binary = true
    await store.loadFileContent(ROOT + "/a.dat", ROOT)
    await flush()
    expect(unwatchFile).toHaveBeenCalledWith(ROOT, "a.dat")
    rearm()
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(1)
  })

  it("注册在途期间关 Tab：落地时取消监听、不落记录", async () => {
    fileTab(ROOT + "/a.ts")
    const { watchFile, unwatchFile } = stubs()
    let resolve!: () => void
    watchFile.mockReturnValueOnce(new Promise<void>((r) => (resolve = r)))
    void store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    store.closeTab(`file:${ROOT}/a.ts`) // 尚无记录：此时不发取消
    expect(unwatchFile).not.toHaveBeenCalled()
    resolve()
    await flush()
    expect(unwatchFile).toHaveBeenCalledTimes(1) // 落地发现 Tab 已关 → 取消 server 侧监听
    expect(unwatchFile).toHaveBeenCalledWith(ROOT, "a.ts")
    rearm()
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(1) // 未落记录
  })

  it("续期取消在途时关闭再重开同路径：旧重启不落地，新 Tab 在取消后注册", async () => {
    fileTab(ROOT + "/a.ts")
    const { watchFile, unwatchFile } = stubs()
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    let resolveDelete!: () => void
    unwatchFile.mockReturnValueOnce(new Promise<void>((r) => (resolveDelete = r)))
    await vi.advanceTimersByTimeAsync(FILE_WATCH_REARM_MS + 1000)
    rearm()
    await flush()
    expect(unwatchFile).toHaveBeenCalledTimes(1)

    store.closeTab(`file:${ROOT}/a.ts`)
    fileTab(ROOT + "/a.ts") // 新实体，同 key 同目录
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(1) // 等旧 DELETE 收尾

    resolveDelete()
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(2) // 只有新 Tab 的 POST，旧重启已失效
    expect(watchFile).toHaveBeenLastCalledWith(ROOT, "a.ts")
    expect(unwatchFile).toHaveBeenCalledTimes(1)
    expect(unwatchFile.mock.invocationCallOrder[0]!).toBeLessThan(watchFile.mock.invocationCallOrder[1]!)
  })

  it("对账定时器每分钟搭车续期（接线）", async () => {
    fileTab(ROOT + "/a.ts")
    const { watchFile } = stubs()
    await store.loadFileContent(ROOT + "/a.ts", ROOT)
    await flush()
    ;(store as unknown as { startReconcileTimer: () => void }).startReconcileTimer()
    await vi.advanceTimersByTimeAsync(FILE_WATCH_REARM_MS + 60_000)
    await flush()
    expect(watchFile).toHaveBeenCalledTimes(2) // 定时器触发重启，且只重启一次
    ;(store as unknown as { stopReconcileTimer: () => void }).stopReconcileTimer()
  })
})

// md 相对路径图片（design-markdown-preview §2.8）：singleflight 拉取落 fileContents
// （与文件 Tab 图片同缓存）；作用域取当前 scopeQuery
describe("markdown 相对图片（design-markdown-preview §2.8）", () => {
  function clientRef(): Record<string, unknown> {
    return (store as unknown as { client: Record<string, unknown> }).client
  }

  it("ensureFileImage：在途/已缓存不重复拉取；成功落 binary/mimeType 条目", async () => {
    const readFileContent = vi.fn(async () => ({
      type: "binary" as const,
      content: "QUJD",
      encoding: "base64" as const,
      mimeType: "image/png",
    }))
    clientRef().readFileContent = readFileContent

    store.ensureFileImage(ROOT + "/img/a.png")
    store.ensureFileImage(ROOT + "/img/a.png") // 在途 → 合并为一次请求
    expect(readFileContent).toHaveBeenCalledTimes(1)
    // loadFileContent 委托后带 onProgress 第三参（design-file-load-streaming）
    expect(readFileContent).toHaveBeenCalledWith(
      ROOT,
      ROOT + "/img/a.png",
      expect.objectContaining({ onProgress: expect.any(Function) }),
    )

    await vi.waitFor(() =>
      expect(store.fileContents.get(ROOT + "/img/a.png")).toEqual({
        content: "QUJD",
        binary: true,
        mimeType: "image/png",
      }),
    )
    store.ensureFileImage(ROOT + "/img/a.png") // 已缓存 → 不再拉
    expect(readFileContent).toHaveBeenCalledTimes(1)
  })

  it("失败落 error 条目（组件侧占位呈现，不静默）；error 不短路——重挂载即重试", async () => {
    clientRef().readFileContent = vi.fn(async () => {
      throw new Error("ENOENT")
    })
    store.ensureFileImage(ROOT + "/gone.png")
    await vi.waitFor(() =>
      expect(store.fileContents.get(ROOT + "/gone.png")?.error).toBe("ENOENT"),
    )
    // error 条目不短路（瞬时失败如 agent 未写出图片，重开 Tab 即重试）
    clientRef().readFileContent = vi.fn(async () => ({
      type: "binary" as const,
      content: "QUJD",
      encoding: "base64" as const,
      mimeType: "image/png",
    }))
    store.ensureFileImage(ROOT + "/gone.png")
    await vi.waitFor(() =>
      expect(store.fileContents.get(ROOT + "/gone.png")).toEqual({
        content: "QUJD",
        binary: true,
        mimeType: "image/png",
      }),
    )
  })
})

// 文件内容加载（design-file-load-streaming，2026-10-12）：singleflight + 在途
// loading 条目 + 进度节流；ensureFileImage 已委托 loadFileContent（同语义）
describe("文件内容加载（design-file-load-streaming）", () => {
  function clientRef(): Record<string, unknown> {
    return (store as unknown as { client: Record<string, unknown> }).client
  }

  it("singleflight：在途双调只发一次请求；在途条目 = {loading}；完成后解除可再拉", async () => {
    const d = deferred<FileContentData>()
    const readFileContent = vi.fn(() => d.promise)
    clientRef().readFileContent = readFileContent

    void store.loadFileContent(ROOT + "/a.ts")
    void store.loadFileContent(ROOT + "/a.ts") // 在途 → 合并（首开双拉场景）
    expect(readFileContent).toHaveBeenCalledTimes(1)
    expect(store.fileContents.get(ROOT + "/a.ts")).toEqual({ content: "", loading: true })

    d.resolve({ type: "text", content: "v1" })
    await vi.waitFor(() =>
      expect(store.fileContents.get(ROOT + "/a.ts")).toEqual({ content: "v1" }),
    )
    void store.loadFileContent(ROOT + "/a.ts") // 完成落地 → singleflight 解除
    expect(readFileContent).toHaveBeenCalledTimes(2)
  })

  // review 2026-10-12 #1：激活即重拉不得清掉已有内容——重拉在途保留旧
  // content/binary 静默呈现（FileView 内容分支不卸载，滚动/锚定不闪断）
  it("重拉在途保留旧内容（loading 条目携带 content/binary）；完成后替换", async () => {
    const d = deferred<FileContentData>()
    clientRef().readFileContent = vi.fn(() => d.promise)
    store.fileContents.set(ROOT + "/a.ts", { content: "v1" })

    void store.loadFileContent(ROOT + "/a.ts")
    expect(store.fileContents.get(ROOT + "/a.ts")).toEqual({ content: "v1", loading: true })

    d.resolve({ type: "text", content: "v2" })
    await vi.waitFor(() =>
      expect(store.fileContents.get(ROOT + "/a.ts")).toEqual({ content: "v2" }),
    )
  })

  it("error 条目重试从占位开始（不保留 error 也不保留空内容残值）", async () => {
    store.fileContents.set(ROOT + "/bad.ts", { content: "", error: "boom" })
    const d = deferred<FileContentData>()
    clientRef().readFileContent = vi.fn(() => d.promise)
    void store.loadFileContent(ROOT + "/bad.ts")
    expect(store.fileContents.get(ROOT + "/bad.ts")).toEqual({ content: "", loading: true })
    d.resolve({ type: "text", content: "ok" })
    await vi.waitFor(() =>
      expect(store.fileContents.get(ROOT + "/bad.ts")).toEqual({ content: "ok" }),
    )
  })

  // review 2026-10-12 #2：client 换代后旧代在途任务不得吞并新请求，落地回滚
  it("换代：旧代在途不合并新请求；旧代落地被守卫丢弃并回滚条目", async () => {
    const d = deferred<FileContentData>()
    const oldRef = clientRef()
    oldRef.readFileContent = vi.fn(() => d.promise)
    store.fileContents.set(ROOT + "/a.ts", { content: "v1" })
    void store.loadFileContent(ROOT + "/a.ts") // 旧代在途

    // 换代（重连）：注入新 client 对象
    const newClient = { ...oldRef, readFileContent: vi.fn(async () => ({ type: "text" as const, content: "v3" })) }
    ;(store as unknown as { client: unknown }).client = newClient
    void store.loadFileContent(ROOT + "/a.ts") // 不得吞进旧代死任务
    expect(newClient.readFileContent).toHaveBeenCalledTimes(1)

    // 旧代随后落地：守卫丢弃 + 回滚（不覆盖新代条目/不复活自身占位）
    d.resolve({ type: "text", content: "stale" })
    await vi.waitFor(() =>
      expect(store.fileContents.get(ROOT + "/a.ts")).toEqual({ content: "v3" }),
    )
    expect(oldRef.readFileContent).toHaveBeenCalledTimes(1)
  })

  it("换代且回滚：无新任务接手时恢复覆写前条目；首开占位则删除", async () => {
    // 已有内容 → 回滚恢复
    const d1 = deferred<FileContentData>()
    clientRef().readFileContent = vi.fn(() => d1.promise)
    store.fileContents.set(ROOT + "/a.ts", { content: "v1" })
    void store.loadFileContent(ROOT + "/a.ts")
    const newClient1 = { ...clientRef(), readFileContent: vi.fn(async (): Promise<FileContentData> => ({ type: "text", content: "x" })) }
    ;(store as unknown as { client: unknown }).client = newClient1
    d1.resolve({ type: "text", content: "stale" })
    await vi.waitFor(() =>
      expect(store.fileContents.get(ROOT + "/a.ts")).toEqual({ content: "v1" }),
    )

    // 首开占位（无 prev）→ 回滚删除条目
    const d2 = deferred<FileContentData>()
    newClient1.readFileContent = vi.fn(() => d2.promise)
    void store.loadFileContent(ROOT + "/fresh.ts")
    const newClient2 = { ...newClient1, readFileContent: vi.fn(async () => ({ type: "text" as const, content: "y" })) }
    ;(store as unknown as { client: unknown }).client = newClient2
    d2.resolve({ type: "text", content: "stale" })
    await vi.waitFor(() => expect(store.fileContents.has(ROOT + "/fresh.ts")).toBe(false))
  })

  it("进度上报更新 loading 条目（100ms 节流）；完成后替换为内容条目", async () => {
    let push!: (received: number, total: number | undefined) => void
    let resolveLoad!: (v: FileContentData) => void
    const readFileContent = vi.fn(
      (
        _dir: string,
        _path: string,
        opts?: { onProgress?: (received: number, total: number | undefined) => void },
      ) =>
        new Promise<FileContentData>((resolve) => {
          push = (received, total) => opts?.onProgress?.(received, total)
          resolveLoad = resolve
        }),
    )
    clientRef().readFileContent = readFileContent
    vi.useFakeTimers()
    try {
      const task = store.loadFileContent(ROOT + "/big.bin")
      push(1000, 4000) // 首报恒过
      expect(store.fileContents.get(ROOT + "/big.bin")).toEqual({
        content: "",
        loading: true,
        progress: { received: 1000, total: 4000 },
      })
      push(2000, 4000) // 100ms 内 → 节流丢弃
      expect(store.fileContents.get(ROOT + "/big.bin")?.progress).toEqual({
        received: 1000,
        total: 4000,
      })
      vi.advanceTimersByTime(150)
      push(3000, 4000) // 窗口外 → 落地
      expect(store.fileContents.get(ROOT + "/big.bin")?.progress).toEqual({
        received: 3000,
        total: 4000,
      })
      resolveLoad({ type: "text", content: "done" })
      await task
      expect(store.fileContents.get(ROOT + "/big.bin")).toEqual({ content: "done" })
    } finally {
      vi.useRealTimers()
    }
  })

  it("失败落 error 条目（同旧语义）；error 后 ensureFileImage 可重试", async () => {
    clientRef().readFileContent = vi.fn(async () => {
      throw new ApiError(0, "unknown", "boom")
    })
    await store.loadFileContent(ROOT + "/bad.ts")
    expect(store.fileContents.get(ROOT + "/bad.ts")?.error).toContain("boom")
    // error 条目不短路：ensureFileImage 重试成功
    clientRef().readFileContent = vi.fn(async () => ({ type: "text", content: "ok" }))
    store.ensureFileImage(ROOT + "/bad.ts")
    await vi.waitFor(() => expect(store.fileContents.get(ROOT + "/bad.ts")).toEqual({ content: "ok" }))
  })
})

// 回滚到指定消息（design-message-revert §3.3）：暂存合并 + 草稿回填 + 撤销；
// busy 先 abort 再回滚（官方 halt→stage）；409 经返回值 error 交付（操作错误
// 不进 connectionError，2026-12-22 修订——见 design-layout 状态行）
describe("回滚到指定消息（design-message-revert）", () => {
  function seedSession(): Session {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    return s1
  }

  /** 注入已加载的 user 消息（text part），供草稿回填取值 */
  function seedUserMessage(text: string) {
    const parts: Part[] = [
      { id: "prt_1", sessionID: "s1", messageID: "msg_u1", type: "text", text } as Part,
    ]
    store.messagesBySession.set(
      "s1",
      new Map([
        [
          "msg_u1",
          {
            info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 1 } },
            parts,
          },
        ],
      ]),
    )
  }

  it("revertToMessage：合并返回 Session 的 revert 字段 + 回填草稿", async () => {
    seedSession()
    seedUserMessage("帮我写个函数")
    const client = (store as unknown as { client: Record<string, unknown> }).client
    clientV2Of().revertStage = async () => ({ messageID: "msg_u1" })

    const res = await store.revertToMessage("s1", "msg_u1")
    expect(res.ok).toBe(true)
    expect(store.findSession("s1")?.revert?.messageID).toBe("msg_u1")
    // 草稿回填：回滚点 user 消息文本；take 即清，二次取空
    expect(store.takeRevertDraft("s1")).toBe("帮我写个函数")
    expect(store.takeRevertDraft("s1")).toBeNull()
  })

  it("revertToMessage 无 text part（subtask 命令回显）：不回填草稿", async () => {
    seedSession()
    store.messagesBySession.set(
      "s1",
      new Map([
        [
          "msg_u1",
          {
            info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 1 } },
            parts: [
              { id: "prt_1", sessionID: "s1", messageID: "msg_u1", type: "subtask", command: "init" } as Part,
            ],
          },
        ],
      ]),
    )
    const client = (store as unknown as { client: Record<string, unknown> }).client
    clientV2Of().revertStage = async () => ({ messageID: "msg_u1" })

    const res = await store.revertToMessage("s1", "msg_u1")
    expect(res.ok).toBe(true)
    expect(store.takeRevertDraft("s1")).toBeNull()
  })

  it("revertToMessage text 展开型命令回显（sendCommand 标记）：不回填草稿", async () => {
    seedSession()
    seedMessages("s1")
    const clientV2 = clientV2Of()
    // 同步端点：回显（v2 inbox.enqueued → 尾部重取）在 POST await 期间到达
    const run = deferred<void>()
    clientV2.sendCommand = () => run.promise

    const p = store.sendCommand("s1", "init", "--foo")
    // 展开为 text part 的命令回显消息（skill/非 subtask；展开模板非用户原文）
    // 经 inbox 链路重取落地
    clientV2.listMessagesPage = async () => ({
      entries: [
        {
          info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } },
          parts: [{ id: "prt_1", sessionID: "s1", messageID: "msg_u1", type: "text", text: "展开的模板全文" }],
        },
      ],
      nextCursor: null,
    })
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent(ROOT, {
      type: "session.inbox.enqueued",
      properties: { sessionID: "s1", inboxID: "msg_u1" },
    })
    await vi.waitFor(() =>
      expect(store.chatEntries("s1").some((e) => e.kind === "message" && e.data.info.id === "msg_u1")).toBe(true),
    )
    run.resolve()
    expect(await p).toEqual({ ok: true })
    // 回显已加载且有 text（排除「消息未加载导致空回填」的假阳性）
    expect(store.chatEntries("s1")).toEqual([
      {
        kind: "message",
        data: expect.objectContaining({
          info: expect.objectContaining({ id: "msg_u1", role: "user" }),
          parts: [expect.objectContaining({ type: "text", text: "展开的模板全文" })],
        }),
      },
    ])

    clientV2Of().revertStage = async () => ({ messageID: "msg_u1" })
    const res = await store.revertToMessage("s1", "msg_u1")
    expect(res.ok).toBe(true)
    expect(store.takeRevertDraft("s1")).toBeNull()
  })

  it("sendCommand 失败：回显标记清除，后续普通消息回滚仍回填", async () => {
    seedSession()
    seedMessages("s1")
    const clientV2 = clientV2Of()
    clientV2.sendCommand = async () => {
      throw new ApiError(400, "unknown", "HTTP 400")
    }
    const res = await store.sendCommand("s1", "no-such", "")
    expect(res.ok).toBe(false)

    // 失败后用户手输的普通消息（inbox 链路落地）不得被残留标记误判为命令回显
    clientV2.listMessagesPage = async () => ({
      entries: [
        {
          info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } },
          parts: [{ id: "prt_1", sessionID: "s1", messageID: "msg_u1", type: "text", text: "手输的普通消息" }],
        },
      ],
      nextCursor: null,
    })
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent(ROOT, {
      type: "session.inbox.enqueued",
      properties: { sessionID: "s1", inboxID: "msg_u1" },
    })
    await vi.waitFor(() =>
      expect(store.chatEntries("s1").some((e) => e.kind === "message" && e.data.info.id === "msg_u1")).toBe(true),
    )
    clientV2.revertStage = async () => ({ messageID: "msg_u1" })
    await store.revertToMessage("s1", "msg_u1")
    expect(store.takeRevertDraft("s1")).toBe("手输的普通消息")
  })

  it("busy 中 revertToMessage：先 abort 再 revert（官方 halt→stage）", async () => {
    seedSession()
    const calls: string[] = []
    const client = (store as unknown as { client: Record<string, unknown> }).client
    clientV2Of().interrupt = async () => {
      calls.push("interrupt")
    }
    clientV2Of().revertStage = async () => {
      calls.push("revert")
      return { messageID: "msg_u1" }
    }
    // 经真实事件路径置 busy
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent(ROOT, {
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "busy" } },
    })

    const res = await store.revertToMessage("s1", "msg_u1")
    expect(res.ok).toBe(true)
    expect(calls).toEqual(["interrupt", "revert"])
  })

  it("revertToMessage 409 SessionBusyError（M5 评审修复）：命中友好文案；普通 409 透传", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    seedSession()
    // v2 typed error 扁平 _tag 体（2026-10-25 活体口径）：409 + {_tag, sessionID, message}
    clientV2Of().revertStage = async () => {
      throw new ApiError(409, "unknown", "HTTP 409: session is busy", {
        _tag: "SessionBusyError",
        sessionID: "s1",
        message: "session is busy",
      })
    }
    const res = await store.revertToMessage("s1", "msg_u1")
    expect(res.ok).toBe(false)
    expect(res.error).toContain("会话仍在进行中")
    // 2.1.3 WorktreeError 家族 {_tag, name, data} 并存形状：tag 双读（_tag 优先）
    clientV2Of().revertStage = async () => {
      throw new ApiError(409, "unknown", "HTTP 409: session is busy", {
        _tag: "SessionBusyError",
        name: "SessionBusyError",
        data: { sessionID: "s1", message: "session is busy" },
      })
    }
    const resTagged = await store.revertToMessage("s1", "msg_u1")
    expect(resTagged.ok).toBe(false)
    expect(resTagged.error).toContain("会话仍在进行中")
    // 非 SessionBusyError 的同状态错误：透传原始消息
    clientV2Of().revertStage = async () => {
      throw new ApiError(409, "unknown", "HTTP 409: other")
    }
    const res2 = await store.revertToMessage("s1", "msg_u1")
    expect(res2.ok).toBe(false)
    expect(res2.error).not.toContain("会话仍在进行中")
    // 操作错误不进 connectionError（2026-12-22 修订）：只落日志
    expect(store.connectionError).toBeNull()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it("unrevertSession：合并返回 Session（revert 清空）+ 已回填会话空种子清空输入框", async () => {
    const s1 = seedSession()
    store.sessionsByProject.set("proj1", sessionsOf({ ...s1, revert: { messageID: "msg_u1" } }))
    // 回填种子已被 ChatView 消费（输入框正承载回填文本）
    ;(store as unknown as { revertDrafts: Map<string, string> }).revertDrafts.set("s1", "回滚回填的草稿")
    expect(store.takeRevertDraft("s1")).toBe("回滚回填的草稿")
    const client = (store as unknown as { client: Record<string, unknown> }).client
    clientV2Of().revertClear = async () => {}

    const res = await store.unrevertSession("s1")
    expect(res.ok).toBe(true)
    expect(store.findSession("s1")?.revert).toBeNull()
    // 空种子 = 清输入框（官方 restore→promptSession.reset 语义）
    expect(store.takeRevertDraft("s1")).toBe("")
  })

  it("unrevertSession 跨客户端暂存（本端未回填）：不清空用户自输内容", async () => {
    const s1 = seedSession()
    store.sessionsByProject.set("proj1", sessionsOf({ ...s1, revert: { messageID: "msg_u1" } }))
    const client = (store as unknown as { client: Record<string, unknown> }).client
    clientV2Of().revertClear = async () => {}

    const res = await store.unrevertSession("s1")
    expect(res.ok).toBe(true)
    expect(store.takeRevertDraft("s1")).toBeNull()
  })

  it("seedChatDraft 手动置种：不参与撤销回滚清输入框（误清回归，2026-09-11）", async () => {
    const s1 = seedSession()
    store.sessionsByProject.set("proj1", sessionsOf({ ...s1, revert: { messageID: "msg_u1" } }))
    // 引导页命令分发失败的手动置种已被 ChatView 消费（输入框承载回填文本）
    store.seedChatDraft("s1", "/review --help")
    expect(store.takeRevertDraft("s1")).toBe("/review --help")
    const client = (store as unknown as { client: Record<string, unknown> }).client
    clientV2Of().revertClear = async () => {}

    const res = await store.unrevertSession("s1")
    expect(res.ok).toBe(true)
    // 手动置种非回滚回填：撤销回滚不得据此清空用户自输内容
    expect(store.takeRevertDraft("s1")).toBeNull()
  })

  it("unrevertSession 无暂存回滚：不置种子（不误清用户输入）", async () => {
    seedSession()
    const client = (store as unknown as { client: Record<string, unknown> }).client
    client.unrevertSession = async () => session("s1", ROOT, { created: 1, updated: 3 })

    const res = await store.unrevertSession("s1")
    expect(res.ok).toBe(true)
    expect(store.takeRevertDraft("s1")).toBeNull()
  })

  it("revertToMessage 消息不存在（v2：stage 404 MessageNotFoundError）：ok:false 且不回填", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    seedSession()
    seedUserMessage("帮我写个函数")
    clientV2Of().revertStage = async () => {
      throw new ApiError(404, "not-found", "HTTP 404")
    }

    const res = await store.revertToMessage("s1", "msg_u1")
    expect(res.ok).toBe(false)
    expect(res.error).toBeTruthy()
    expect(store.connectionError).toBeNull()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
    expect(store.findSession("s1")?.revert).toBeUndefined()
    expect(store.takeRevertDraft("s1")).toBeNull()
  })
})

// 回滚 v2 事件收敛（design-sse-event-surface）：staged/cleared/committed 三事件 +
// 发送回执兜底。v2 拆掉 session.updated 全量广播后漏接 committed，本地回滚态
// 残留会把新消息按 id >= 边界整轮隐藏（2026-10-07 活体 bug 的根因）
describe("回滚 v2 事件收敛（design-sse-event-surface）", () => {
  function seedSessionWithRevert(): Session {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf({ ...s1, revert: { messageID: "msg_u2" } }))
    return s1
  }

  /** msg_u1（保留）→ msg_u2（回滚点）→ msg_u9（回滚目标）；created 单调 */
  function seedConversation() {
    seedMessages(
      "s1",
      {
        info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 10 } },
        parts: [{ id: "prt_1", sessionID: "s1", messageID: "msg_u1", type: "text", text: "第一条" } as Part],
      },
      {
        info: { id: "msg_u2", sessionID: "s1", role: "user", time: { created: 20 } },
        parts: [{ id: "prt_2", sessionID: "s1", messageID: "msg_u2", type: "text", text: "回滚点" } as Part],
      },
      {
        info: { id: "msg_u9", sessionID: "s1", role: "assistant", time: { created: 30, completed: 35 } },
        parts: [{ id: "prt_9", sessionID: "s1", messageID: "msg_u9", type: "text", text: "回复" } as Part],
      },
    )
  }

  function dispatch(ev: unknown, meta?: unknown) {
    ;(store as unknown as { handleEvent: (d: string, e: unknown, m?: unknown) => void }).handleEvent(ROOT, ev, meta)
  }

  it("session.revert.staged：跨端暂存呈现（合并 revert，不回填草稿）", () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    dispatch({
      type: "session.revert.staged",
      properties: { sessionID: "s1", revert: { messageID: "msg_u2", snapshot: "sha" } },
    })
    expect(store.findSession("s1")?.revert?.messageID).toBe("msg_u2")
    // 跨端暂存不劫持输入框（design-message-revert §3.3：不回填）
    expect(store.takeRevertDraft("s1")).toBeNull()
  })

  it("session.revert.cleared：清暂存；已回填会话空种子清输入框（与 unrevertSession 同判定）", () => {
    seedSessionWithRevert()
    ;(store as unknown as { revertDrafts: Map<string, string> }).revertDrafts.set("s1", "回填文本")
    expect(store.takeRevertDraft("s1")).toBe("回填文本") // 消费 → revertDraftConsumed

    dispatch({ type: "session.revert.cleared", properties: { sessionID: "s1" } })
    expect(store.findSession("s1")?.revert).toBeNull()
    expect(store.takeRevertDraft("s1")).toBe("")
  })

  it("session.revert.cleared 跨端暂存（本端未回填）：不置空种子", () => {
    seedSessionWithRevert()
    dispatch({ type: "session.revert.cleared", properties: { sessionID: "s1" } })
    expect(store.findSession("s1")?.revert).toBeNull()
    expect(store.takeRevertDraft("s1")).toBeNull()
  })

  it("session.revert.committed：清暂存 + 按 to 确定性清缓存（created < 事件时刻界）", async () => {
    seedSessionWithRevert()
    seedConversation()
    // 回显标记随消息摘除（旧 message.removed 同款清理）
    ;(store as unknown as { commandEchoMessages: Map<string, Set<string>> }).commandEchoMessages.set(
      "s1",
      new Set(["msg_u2"]),
    )
    // 新轮次消息已先行合并（回执路径竞态）：created >= committed 事件时刻，不得误删
    seedMessages(
      "s1",
      {
        info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 10 } },
        parts: [{ id: "prt_1", sessionID: "s1", messageID: "msg_u1", type: "text", text: "第一条" } as Part],
      },
      {
        info: { id: "msg_u2", sessionID: "s1", role: "user", time: { created: 20 } },
        parts: [{ id: "prt_2", sessionID: "s1", messageID: "msg_u2", type: "text", text: "回滚点" } as Part],
      },
      {
        info: { id: "msg_u9", sessionID: "s1", role: "assistant", time: { created: 30, completed: 35 } },
        parts: [{ id: "prt_9", sessionID: "s1", messageID: "msg_u9", type: "text", text: "回复" } as Part],
      },
      {
        info: { id: "msg_n1", sessionID: "s1", role: "user", time: { created: 150 } },
        parts: [{ id: "prt_n1", sessionID: "s1", messageID: "msg_n1", type: "text", text: "新消息" } as Part],
      },
    )
    clientV2Of().listMessagesPage = async () => ({ entries: [], nextCursor: null })

    dispatch({ type: "session.revert.committed", properties: { sessionID: "s1", to: "msg_u2" } }, { created: 100 })
    expect(store.findSession("s1")?.revert).toBeNull()
    expect([...(store.messagesBySession.get("s1")?.keys() ?? [])]).toEqual(["msg_u1", "msg_n1"])
    expect(
      (store as unknown as { commandEchoMessages: Map<string, Set<string>> }).commandEchoMessages.get("s1")?.has(
        "msg_u2",
      ),
    ).toBe(false)
  })

  it("session.revert.committed 无事件时刻（meta 缺失）：只清暂存，缓存交给重取兜底", () => {
    seedSessionWithRevert()
    seedConversation()
    dispatch({ type: "session.revert.committed", properties: { sessionID: "s1", to: "msg_u2" } })
    expect(store.findSession("s1")?.revert).toBeNull()
    // 缓存未动——窗口删除/下次重取自愈（design-sse-event-surface §4.4）
    expect([...(store.messagesBySession.get("s1")?.keys() ?? [])]).toEqual(["msg_u1", "msg_u2", "msg_u9"])
  })

  it("sendPrompt 回执：清本地暂存 + 合并后按预捕获集合清缓存（新消息不受影响）", async () => {
    seedSessionWithRevert()
    seedConversation()
    clientV2Of().listMessagesPage = async () => ({
      entries: [
        {
          info: { id: "msg_n1", sessionID: "s1", role: "user", time: { created: 200 } },
          parts: [{ id: "prt_n1", sessionID: "s1", messageID: "msg_n1", type: "text", text: "新消息" } as Part],
        },
      ],
      nextCursor: null,
    })

    const res = await store.sendPrompt("s1", "新消息")
    expect(res.ok).toBe(true)
    expect(store.findSession("s1")?.revert).toBeNull()
    await vi.waitFor(() =>
      expect([...(store.messagesBySession.get("s1")?.keys() ?? [])]).toEqual(["msg_u1", "msg_n1"]),
    )
  })

  it("sendCommand 回执：斜杠命令同样清本地暂存与缓存", async () => {
    seedSessionWithRevert()
    seedConversation()
    clientV2Of().sendCommand = async () => {}

    const res = await store.sendCommand("s1", "init", "")
    expect(res.ok).toBe(true)
    expect(store.findSession("s1")?.revert).toBeNull()
    expect([...(store.messagesBySession.get("s1")?.keys() ?? [])]).toEqual(["msg_u1"])
  })

  it("sendPrompt 回执：重取失败（SSE 断线窗口）缓存清除不丢失（review 2026-10-07）", async () => {
    seedSessionWithRevert()
    seedConversation()
    clientV2Of().listMessagesPage = async () => {
      throw new ApiError(500, "unknown", "HTTP 500")
    }

    const res = await store.sendPrompt("s1", "新消息")
    expect(res.ok).toBe(true)
    expect(store.findSession("s1")?.revert).toBeNull()
    // refreshMessagesAfterPrompt 的 !page 早退不再丢清除——同步路径已清净
    await vi.waitFor(() =>
      expect([...(store.messagesBySession.get("s1")?.keys() ?? [])]).toEqual(["msg_u1"]),
    )
  })

  it("session.revert.committed：终结草稿记账——后续跨端 cleared 不误清用户改写内容（review 2026-10-07）", () => {
    seedSessionWithRevert()
    // 本端回填种子已被消费（consumed 置位），随后本端发送提交（committed 到达）
    ;(store as unknown as { revertDrafts: Map<string, string> }).revertDrafts.set("s1", "回填文本")
    expect(store.takeRevertDraft("s1")).toBe("回填文本")
    dispatch({ type: "session.revert.committed", properties: { sessionID: "s1", to: "msg_u2" } }, { created: 100 })
    // 提交不清输入框（无空种子），但记账已摘
    expect(store.takeRevertDraft("s1")).toBeNull()
    // 用户此后自输的内容不被误清：跨端 cleared 无 consumed 可据
    dispatch({ type: "session.revert.cleared", properties: { sessionID: "s1" } })
    expect(store.takeRevertDraft("s1")).toBeNull()
  })

  it("session.revert.committed：未消费的过期种子一并丢弃", () => {
    seedSessionWithRevert()
    ;(store as unknown as { revertDrafts: Map<string, string> }).revertDrafts.set("s1", "过期种子")
    dispatch({ type: "session.revert.committed", properties: { sessionID: "s1", to: "msg_u2" } }, { created: 100 })
    expect(store.takeRevertDraft("s1")).toBeNull()
  })
})

describe("输入草稿（design-compose-draft）", () => {
  it("chat 草稿：写读往返，空文本 = 删条目（发送成功即清语义）", () => {
    store.setChatDraft("s1", "未发送内容")
    expect(store.chatDraftFor("s1")).toBe("未发送内容")
    store.setChatDraft("s1", "")
    expect(store.chatDraftFor("s1")).toBe("")
    expect((store as unknown as { chatDrafts: Map<string, string> }).chatDrafts.size).toBe(0)
  })

  it("引导页草稿：按作用域目录写读往返，互不串用", () => {
    store.setGuideDraft(ROOT, "主工作区草稿")
    expect(store.guideDraftFor(ROOT)).toBe("主工作区草稿")
    expect(store.guideDraftFor(WT1)).toBe("")
    store.setGuideDraft(ROOT, "")
    expect(store.guideDraftFor(ROOT)).toBe("")
  })

  it("关 chat Tab 清该会话草稿（关 = 归档决断，重开不复活旧草稿）", () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.openChatTab(s1)
    store.setChatDraft("s1", "未发送内容")
    store.closeTab("chat:s1")
    expect(store.chatDraftFor("s1")).toBe("")
  })

  it("会话已不存在时 closeChatTab：视为成功关闭且草稿随运行时卸载", async () => {
    store.setChatDraft("gone", "未发送内容")
    const ok = await store.closeChatTab("gone", { streaming: false })
    expect(ok).toBe(true)
    expect(store.chatDraftFor("gone")).toBe("")
  })

  it("closeProject 清该项目各目录作用域的引导页草稿", async () => {
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
    store.setGuideDraft(ROOT, "主工作区草稿")
    store.setGuideDraft(WT1, "工作树草稿")
    await store.closeProject("proj1")
    expect(store.guideDraftFor(ROOT)).toBe("")
    expect(store.guideDraftFor(WT1)).toBe("")
  })

  it("拆连接清空全部草稿（切 profile 不串，移动端 CD-24/30：丢远轻于串）", async () => {
    store.setChatDraft("s1", "未发送内容")
    store.setGuideDraft(ROOT, "引导页草稿")
    await store.disconnect()
    expect(store.chatDraftFor("s1")).toBe("")
    expect(store.guideDraftFor(ROOT)).toBe("")
  })

  // ---- 磁盘层（design-compose-draft §5，2026-09-11 增补：跨重启持久化）----

  type DraftsRecord = Record<string, { chat: Record<string, string>; guide: Record<string, string> }>

  /** 捕获 storeSet 调用的 drafts.state 切片。注意：直接覆写 window.desktop.storeSet
   *  不恢复——仅因全局 beforeEach 每用例重建 window.desktop 而安全，勿复制到无此
   *  重置的 suite */
  function spyDraftStoreSet(): Array<[string, unknown]> {
    const sets: Array<[string, unknown]> = []
    ;(window as unknown as { desktop: { storeSet: (k: string, v: unknown) => Promise<void> } }).desktop.storeSet =
      async (key, value) => {
        sets.push([key, value])
      }
    return sets
  }

  it("磁盘层：键入去抖落盘（500ms 收尾一次），快照去重不重复写", () => {
    vi.useFakeTimers()
    try {
      const sets = spyDraftStoreSet()
      store.setChatDraft("s1", "未发送内容")
      store.setGuideDraft(ROOT, "引导页草稿")
      expect(sets).toHaveLength(0) // 去抖窗口内不落盘
      vi.advanceTimersByTime(500)
      expect(sets).toHaveLength(1)
      expect(sets[0]![0]).toBe("drafts.state")
      expect((sets[0]![1] as DraftsRecord).default).toEqual({
        chat: { s1: "未发送内容" },
        guide: { [ROOT]: "引导页草稿" },
      })
      // 同值重写：序列无变化，不重复落盘
      store.setChatDraft("s1", "未发送内容")
      vi.advanceTimersByTime(500)
      expect(sets).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("磁盘层：关 chat Tab 清草稿随去抖落盘删除条目（关 = 决断，重启不复活）", () => {
    vi.useFakeTimers()
    try {
      const sets = spyDraftStoreSet()
      const s1 = session("s1", ROOT, { created: 1, updated: 1 })
      store.sessionsByProject.set("proj1", sessionsOf(s1))
      store.openChatTab(s1)
      store.setChatDraft("s1", "未发送内容")
      vi.advanceTimersByTime(500)
      expect((sets.at(-1)![1] as DraftsRecord).default.chat.s1).toBe("未发送内容")
      store.closeTab("chat:s1")
      vi.advanceTimersByTime(500)
      expect((sets.at(-1)![1] as DraftsRecord).default.chat.s1).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it("磁盘层：拆连接前按连接切片键冲刷（断连/切 profile 不丢，重连经播种恢复）", async () => {
    const sets = spyDraftStoreSet()
    ;(store as unknown as { sessionProfileKey: string | null }).sessionProfileKey = "default"
    store.setChatDraft("s1", "断连前的草稿")
    await store.disconnect()
    // 内存清空（既有 CD-24/30 语义不变），磁盘切片保留
    expect(store.chatDraftFor("s1")).toBe("")
    expect(sets.length).toBeGreaterThan(0)
    const last = sets.at(-1)!
    expect(last[0]).toBe("drafts.state")
    expect((last[1] as DraftsRecord).default.chat.s1).toBe("断连前的草稿")
  })

  it("磁盘层：connect 播种——重启后从 drafts.state 恢复输入框内容", async () => {
    ;(window as unknown as { desktop: unknown }).desktop = {
      storeGet: async (key: string) =>
        key === "drafts.state"
          ? { p1: { chat: { s1: "会话草稿恢复" }, guide: { [ROOT]: "引导页草稿恢复" } } }
          : key === "connection.profiles"
            ? {
                profiles: [{ id: "p1", name: "t", baseUrl: "http://127.0.0.1:9", mode: "attach" as const }],
                activeId: "p1",
              }
            : null,
      storeSet: async () => {},
    }
    const health = vi.spyOn(RestClient.prototype, "serverInfo").mockRejectedValue(new Error("offline"))
    try {
      const s = new AppStore()
      await s.init() // 连接失败（health 拒绝）但播种发生在 teardown 之后、探针之前
      expect(s.chatDraftFor("s1")).toBe("会话草稿恢复")
      expect(s.guideDraftFor(ROOT)).toBe("引导页草稿恢复")
    } finally {
      health.mockRestore()
    }
  })
})

describe("Tab 状态记忆（design-tab-state-memory）", () => {
  /** 两作用域夹具：ROOT=chat:s1、WT1=chat:s2，记忆就绪 */
  function seedTwoScopes() {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    store.sessionsByProject.set("proj1", sessionsOf(s1, s2))
    store.tabMemory = {
      default: {
        [ROOT]: { projectId: "proj1", tabs: ["s1"], active: "s1" },
        [WT1]: { projectId: "proj1", tabs: ["s2"], active: "s2" },
      },
    }
    snapshots.set(ROOT, [s1])
    snapshots.set(WT1, [s2])
    snapshots.set(WT2, [])
    return { s1, s2 }
  }

  it("最后选中 file Tab：切走再切回恢复激活（规则 1.5，任意 kind）", async () => {
    seedTwoScopes()
    // 初始作用域即 ROOT（同值早退不开 Tab）：先切走再切回触发恢复
    await store.setCurrentWorkspace(WT1)
    await store.setCurrentWorkspace(null)
    expect(store.activeTabKey).toBe("chat:s1")
    store.openFileTab(ROOT + "/a.md")
    expect(store.activeTabKey).toBe(`file:${ROOT}/a.md`)

    await store.setCurrentWorkspace(WT1)
    expect(store.activeTabKey).toBe("chat:s2")

    await store.setCurrentWorkspace(null)
    expect(store.activeTabKey).toBe(`file:${ROOT}/a.md`)
    // chat 顺序不受影响（live tabs 保序）
    expect(store.tabs.filter((t) => t.directory === ROOT).map((t) => t.key)).toEqual([
      "chat:s1",
      `file:${ROOT}/a.md`,
    ])
  })

  it("引导页也是最后选中态：停留引导页切走再切回仍落引导页（null 哨兵）", async () => {
    seedTwoScopes()
    await store.setCurrentWorkspace(WT1)
    await store.setCurrentWorkspace(null)
    expect(store.activeTabKey).toBe("chat:s1")
    store.showGuidePage()
    expect(store.activeTabKey).toBeNull()

    await store.setCurrentWorkspace(WT1)
    expect(store.activeTabKey).toBe("chat:s2")

    await store.setCurrentWorkspace(null)
    expect(store.activeTabKey).toBeNull()
  })

  it("最后激活记录失效（Tab 已不在）：回退 §7 记忆 chat 激活", async () => {
    seedTwoScopes()
    await store.setCurrentWorkspace(WT1)
    await store.setCurrentWorkspace(null)
    // 直接注入失效记录（Tab 已关/死会话收敛后的残留形态）
    ;(store as unknown as { scopeActiveKeys: Map<string, string | null> }).scopeActiveKeys.set(
      ROOT,
      "file:/gone.md",
    )
    await store.setCurrentWorkspace(WT1)
    await store.setCurrentWorkspace(null)
    expect(store.activeTabKey).toBe("chat:s1")
  })

  it("文件视图状态：写读往返；关文件 Tab 清条目（重开回默认）", () => {
    store.setFileViewState(ROOT + "/a.md", { mode: "source", top: 120 })
    expect(store.fileViewStateFor(ROOT + "/a.md")).toEqual({ mode: "source", top: 120 })
    store.tabs.push({
      kind: "file",
      key: `file:${ROOT}/a.md`,
      projectId: "proj1",
      title: "a.md",
      directory: ROOT,
    })
    store.closeTab(`file:${ROOT}/a.md`)
    expect(store.fileViewStateFor(ROOT + "/a.md")).toBeNull()
  })

  it("TOC 状态：写读往返（显隐与折叠互相合并不覆盖）；关文件 Tab 清条目", () => {
    store.setTocFolded(ROOT + "/a.md", ["甲章"])
    expect(store.tocStateFor(ROOT + "/a.md")).toEqual({ folded: ["甲章"] })
    store.setTocVisible(ROOT + "/a.md", false)
    expect(store.tocStateFor(ROOT + "/a.md")).toEqual({ visible: false, folded: ["甲章"] })
    store.setTocFolded(ROOT + "/a.md", [])
    expect(store.tocStateFor(ROOT + "/a.md")).toEqual({ visible: false, folded: [] })

    store.tabs.push({
      kind: "file",
      key: `file:${ROOT}/a.md`,
      projectId: "proj1",
      title: "a.md",
      directory: ROOT,
    })
    store.closeTab(`file:${ROOT}/a.md`)
    expect(store.tocStateFor(ROOT + "/a.md")).toBeNull()
  })

  it("图片视图状态（design-image-preview §2.6）：写读往返；关文件 Tab 清条目（重开回默认）", () => {
    store.setImageViewState(ROOT + "/a.png", { scale: 2.5, left: 120, top: 80 })
    expect(store.imageViewStateFor(ROOT + "/a.png")).toEqual({ scale: 2.5, left: 120, top: 80 })
    // 回落适应窗口：条目更新不残留缩放
    store.setImageViewState(ROOT + "/a.png", { scale: null, left: 0, top: 0 })
    expect(store.imageViewStateFor(ROOT + "/a.png")).toEqual({ scale: null, left: 0, top: 0 })

    store.tabs.push({
      kind: "file",
      key: `file:${ROOT}/a.png`,
      projectId: "proj1",
      title: "a.png",
      directory: ROOT,
    })
    store.closeTab(`file:${ROOT}/a.png`)
    expect(store.imageViewStateFor(ROOT + "/a.png")).toBeNull()
  })

  it("图片内容真变化经激活重拉落地：图片视图记忆作废（design-image-preview §2.6）", async () => {
    // error 恢复经激活重拉（watch 不可用/未武装场景，恢复重拉只在挂载时发生）：
    // ImagePreview 全新挂载使 prevSrc 守卫失效，须在 doLoadFileContent 落地单点清
    // （review 二轮；条件与 doFileReload 挂点相同）
    store.fileContents.set(ROOT + "/a.png", { content: "", error: "HTTP 500" })
    store.setImageViewState(ROOT + "/a.png", { scale: 3, left: 120, top: 80 })
    const clientRef = () => (store as unknown as { client: Record<string, unknown> }).client
    clientRef().readFileContent = vi.fn(async () => ({
      type: "binary" as const,
      content: "WFla",
      encoding: "base64" as const,
      mimeType: "image/png",
    }))
    await store.loadFileContent(ROOT + "/a.png", ROOT)
    expect(store.imageViewStateFor(ROOT + "/a.png")).toBeNull()

    // 重拉同值（error 瞬时失败后同图恢复）：条目保留
    store.setImageViewState(ROOT + "/a.png", { scale: 2, left: 10, top: 20 })
    await store.loadFileContent(ROOT + "/a.png", ROOT)
    expect(store.imageViewStateFor(ROOT + "/a.png")).toEqual({ scale: 2, left: 10, top: 20 })

    // 有效内容重拉为不同内容：条目作废
    clientRef().readFileContent = vi.fn(async () => ({
      type: "binary" as const,
      content: "QUJD",
      encoding: "base64" as const,
      mimeType: "image/png",
    }))
    await store.loadFileContent(ROOT + "/a.png", ROOT)
    expect(store.imageViewStateFor(ROOT + "/a.png")).toBeNull()
  })

  it("消息流滚动位置：写读往返；关 chat Tab 与删会话清条目", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.setChatScroll("s1", { top: 320, headId: "msg_head" })
    expect(store.chatScrollFor("s1")).toEqual({ top: 320, headId: "msg_head" })

    store.openChatTab(s1)
    store.closeTab("chat:s1")
    expect(store.chatScrollFor("s1")).toBeNull()

    // 无 Tab 的会话删除（cleanupSessionState 兜底）
    store.setChatScroll("gone", { top: 10, headId: null })
    await store.closeChatTab("gone", { streaming: false })
    expect(store.chatScrollFor("gone")).toBeNull()
  })

  it("专注态记忆（design-focus-mode §3.2b）：写读往返；false 删条目；卸载随清", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.setFocusMode("s1", true)
    store.setFocusMode(ROOT, true)
    expect(store.focusModeFor("s1")).toBe(true)
    expect(store.focusModeFor(ROOT)).toBe(true)
    expect(store.focusModeFor("unknown")).toBe(false)

    store.setFocusMode("s1", false)
    expect(store.focusModeFor("s1")).toBe(false)

    // 关 chat Tab → 会话运行时卸载清标记（重开不复活专注态）
    store.openChatTab(s1)
    store.setFocusMode("s1", true)
    store.closeTab("chat:s1")
    expect(store.focusModeFor("s1")).toBe(false)
    expect(store.focusModeFor(ROOT)).toBe(true)

    // 项目关闭 → 引导页目录标记随目录卸载
    snapshots.set(ROOT, [])
    await store.closeProject("proj1")
    expect(store.focusModeFor(ROOT)).toBe(false)

    // 拆连接：内存记忆整体清空（chatScrollTops 同挂点）
    store.setFocusMode(WT1, true)
    await store.disconnect()
    expect(store.focusModeFor(WT1)).toBe(false)
  })

  it("激活态关项目再重开：落规则 2 激活 chat（回退钩子重建的记录已被最终清除，不误落引导页）", async () => {
    seedTwoScopes()
    await store.setCurrentWorkspace(WT1)
    await store.setCurrentWorkspace(null)
    expect(store.activeTabKey).toBe("chat:s1")

    // 关正在看的项目：关 Tab 回退链最后一个无邻可退会 recordScopeActive(dir, null)，
    // 清除必须发生在关 Tab 之后才不被写回（回归用例）
    await store.closeProject("proj1")
    expect(
      (store as unknown as { scopeActiveKeys: Map<string, string | null> }).scopeActiveKeys.has(ROOT),
    ).toBe(false)

    await store.openProject("proj1")
    expect(store.activeTabKey).toBe("chat:s1")
  })

  it("closeProject / 拆连接清空视图状态记忆（跨作用域不残留）", async () => {
    store.setFileViewState(ROOT + "/a.md", { mode: "source", top: 40 })
    store.setChatScroll("s1", { top: 100, headId: "h" })
    ;(store as unknown as { scopeActiveKeys: Map<string, string | null> }).scopeActiveKeys.set(
      ROOT,
      `file:${ROOT}/a.md`,
    )
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
    await store.closeProject("proj1")
    expect((store as unknown as { scopeActiveKeys: Map<string, string | null> }).scopeActiveKeys.has(ROOT)).toBe(false)

    store.setFileViewState(WT1 + "/b.md", { mode: "preview", top: 8 })
    store.setImageViewState(WT1 + "/b.png", { scale: 3, left: 10, top: 20 })
    store.setChatScroll("s2", { top: 50, headId: "h2" })
    await store.disconnect()
    expect(store.fileViewStateFor(WT1 + "/b.md")).toBeNull()
    expect(store.imageViewStateFor(WT1 + "/b.png")).toBeNull()
    expect(store.chatScrollFor("s2")).toBeNull()
  })
})

describe("报错消息与重试状态（design-error-message）", () => {
  /** 直驱 handleEvent（SSE 已 mock off）：事件信封 { type, properties } */
  function dispatch(ev: { type: string; properties: unknown }) {
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent(ROOT, ev)
  }

  function seedSession() {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    return s1
  }

  it("retry part：不传播 error（INV-1——消息级 error 只留 step.failed 终态），part 不入渲染部件列表", () => {
    seedSession()
    dispatch({
      type: "message.updated",
      properties: {
        sessionID: "s1",
        info: { id: "msg_a1", sessionID: "s1", role: "assistant", time: { created: 100 } },
      },
    })
    dispatch({
      type: "message.part.updated",
      properties: {
        sessionID: "s1",
        part: {
          id: "prt_r1",
          sessionID: "s1",
          messageID: "msg_a1",
          type: "retry",
          attempt: 1,
          error: { name: "APIError", data: { message: "rate limited", statusCode: 429 } },
          time: { created: 101 },
        },
      },
    })

    const entry = store.chatEntries("s1").find((e) => e.kind === "message")
    // 重试期错误由会话级气泡承担（design-session-retry-recovery §3.1），消息无红字
    expect(entry && entry.kind === "message" ? entry.data.info.error : "sentinel").toBeUndefined()
    // part 被丢弃（隐藏），不进入 parts
    expect(
      entry && entry.kind === "message"
        ? entry.data.parts.map((p) => p.type)
        : [],
    ).toEqual([])
  })

  it("retry part 对既有终态错误无影响；消息未知（info 未到）静默丢弃不建容器", () => {
    seedSession()
    dispatch({
      type: "message.updated",
      properties: {
        sessionID: "s1",
        info: {
          id: "msg_a1",
          sessionID: "s1",
          role: "assistant",
          time: { created: 100 },
          error: { name: "UnknownError", data: { message: "cert" } },
        },
      },
    })
    dispatch({
      type: "message.part.updated",
      properties: {
        sessionID: "s1",
        part: {
          id: "prt_r2",
          sessionID: "s1",
          messageID: "msg_a1",
          type: "retry",
          attempt: 2,
          error: { name: "APIError", data: { message: "later" } },
          time: { created: 101 },
        },
      },
    })
    dispatch({
      type: "message.part.updated",
      properties: {
        sessionID: "s2",
        part: {
          id: "prt_r3",
          sessionID: "s2",
          messageID: "msg_x",
          type: "retry",
          attempt: 1,
          error: { name: "APIError", data: { message: "orphan" } },
          time: { created: 1 },
        },
      },
    })

    // 既有错误原样保留（不被 retry part 覆写，也无传播叠加）
    const entry = store.chatEntries("s1").find((e) => e.kind === "message")
    expect(entry && entry.kind === "message" ? entry.data.info.error : null).toEqual({
      name: "UnknownError",
      data: { message: "cert" },
    })
    expect(store.chatEntries("s2")).toHaveLength(0)
  })

  it("状态点投影：retry 退避 = error（红），busy = running，idle 兜底", () => {
    seedSession()
    expect(store.dotStateFor("s1")).toBe("idle")
    dispatch({
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "retry", attempt: 1, message: "rate limited" } },
    })
    expect(store.dotStateFor("s1")).toBe("error")
    // retry 仍视为进行中（停止按钮/关 Tab 确认）
    expect(store.isSessionActive("s1")).toBe(true)
    // idle 终态解除保持后，busy 正常显示
    dispatch({ type: "session.idle", properties: { sessionID: "s1" } })
    dispatch({
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "busy" } },
    })
    expect(store.dotStateFor("s1")).toBe("running")
  })

  it("retry 保持锁存（§3.6）：退避后新一轮尝试的 busy 事件被扣住，红点不闪绿", () => {
    seedSession()
    dispatch({
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "retry", attempt: 1, message: "rate limited" } },
    })
    // server 每轮尝试起点发 busy（往往零点几秒内失败回 retry）——锁存扣住
    dispatch({
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "busy" } },
    })
    expect(store.statusOf("s1").type).toBe("retry")
    expect(store.dotStateFor("s1")).toBe("error")
    // 后续 retry 事件（attempt 递增）正常更新
    dispatch({
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "retry", attempt: 2, message: "rate limited" } },
    })
    expect(store.statusOf("s1")).toMatchObject({ type: "retry", attempt: 2 })
  })

  it("真实流式进展解除保持：内容 part（text/tool）恢复 busy；step-start 尝试起点不解除", () => {
    seedSession()
    // 消息容器就绪（part 事件需要 message.info 先到或入 pending——解除逻辑不依赖容器）
    dispatch({
      type: "message.updated",
      properties: {
        sessionID: "s1",
        info: { id: "msg_a1", sessionID: "s1", role: "assistant", time: { created: 100 } },
      },
    })
    dispatch({
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "retry", attempt: 1, message: "rate limited" } },
    })
    // step-start：每轮尝试起点都发，不构成进展——保持不解除
    dispatch({
      type: "message.part.updated",
      properties: {
        sessionID: "s1",
        part: { id: "prt_ss1", sessionID: "s1", messageID: "msg_a1", type: "step-start" },
      },
    })
    expect(store.dotStateFor("s1")).toBe("error")
    // text 内容 part：模型真实产出——解除保持，恢复 busy（绿）
    dispatch({
      type: "message.part.updated",
      properties: {
        sessionID: "s1",
        part: { id: "prt_t1", sessionID: "s1", messageID: "msg_a1", type: "text", text: "好的" },
      },
    })
    expect(store.statusOf("s1").type).toBe("busy")
    expect(store.dotStateFor("s1")).toBe("running")
    // 解除后再来的 busy 正常写（幂等）
    dispatch({
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "busy" } },
    })
    expect(store.dotStateFor("s1")).toBe("running")
  })

  it("报错终局（§3.4）：末条 assistant 非中止错误 → failed 静态红；中止与新 run 不算", () => {
    seedSession()
    dispatch({
      type: "message.updated",
      properties: {
        sessionID: "s1",
        info: {
          id: "msg_u1",
          sessionID: "s1",
          role: "user",
          time: { created: 100 },
        },
      },
    })
    dispatch({
      type: "message.updated",
      properties: {
        sessionID: "s1",
        info: {
          id: "msg_a1",
          sessionID: "s1",
          role: "assistant",
          time: { created: 200, completed: 300 },
          finish: "stop",
          error: { name: "APIError", data: { message: "quota exhausted" } },
        },
      },
    })
    expect(store.dotStateFor("s1")).toBe("failed")
    // 会话非 idle（状态事件驱动）时终局投影不生效（busy/retry 优先）
    dispatch({
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "busy" } },
    })
    expect(store.dotStateFor("s1")).toBe("running")
    dispatch({ type: "session.idle", properties: { sessionID: "s1" } })
    expect(store.dotStateFor("s1")).toBe("failed")
  })

  it("报错终局：中止（MessageAbortedError）不投影 failed；新 run 添加新末条消息后自愈", () => {
    seedSession()
    dispatch({
      type: "message.updated",
      properties: {
        sessionID: "s1",
        info: {
          id: "msg_a1",
          sessionID: "s1",
          role: "assistant",
          time: { created: 100, completed: 200 },
          error: { name: "MessageAbortedError", data: { message: "Aborted" } },
        },
      },
    })
    expect(store.dotStateFor("s1")).toBe("idle")

    // 真错误 → failed（静态红）
    dispatch({
      type: "message.updated",
      properties: {
        sessionID: "s1",
        info: {
          id: "msg_a2",
          sessionID: "s1",
          role: "assistant",
          time: { created: 300, completed: 400 },
          error: { name: "UnknownError", data: { message: "cert" } },
        },
      },
    })
    expect(store.dotStateFor("s1")).toBe("failed")
    // 新 run：user 消息成为新末条（真实时序——prompt 先落 user 消息）→ 终局不再成立
    dispatch({
      type: "message.updated",
      properties: {
        sessionID: "s1",
        info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 500 } },
      },
    })
    expect(store.dotStateFor("s1")).toBe("idle")
  })

  // §3.4b（对齐 openbuilder design-session-error-status 2026-10-11 修订）：
  // 冷启动恢复——消息容器不在场的会话信服务端持久化 outcome（列表快照自带）
  it("报错终局冷启动（§3.4b）：无消息容器 + outcome=failed → failed；succeeded/interrupted/缺省 → idle", () => {
    seedSession()
    store.sessionsByProject.set(
      "proj1",
      sessionsOf(
        { ...session("s1", ROOT, { created: 1, updated: 1 }), outcome: "failed" },
        { ...session("s2", ROOT, { created: 2, updated: 2 }), outcome: "succeeded" },
        { ...session("s3", ROOT, { created: 3, updated: 3 }), outcome: "interrupted" },
        session("s4", ROOT, { created: 4, updated: 4 }),
      ),
    )
    // 消息容器均不在场（冷启动/未打开）
    expect(store.dotStateFor("s1")).toBe("failed")
    expect(store.dotStateFor("s2")).toBe("idle")
    expect(store.dotStateFor("s3")).toBe("idle")
    expect(store.dotStateFor("s4")).toBe("idle")
  })

  it("报错终局双源（§3.4b）：消息在场以消息派生为准——outcome 陈旧不误红、消息终局照常", () => {
    seedSession()
    // 重跑成功后 outcome 尚未随快照刷新（陈旧 failed）——末条 stop 无 error ⇒ 不红
    store.sessionsByProject.set(
      "proj1",
      sessionsOf({ ...session("s1", ROOT, { created: 1, updated: 1 }), outcome: "failed" }),
    )
    dispatch({
      type: "message.updated",
      properties: {
        sessionID: "s1",
        info: {
          id: "msg_a1",
          sessionID: "s1",
          role: "assistant",
          time: { created: 100, completed: 200 },
          finish: "stop",
        },
      },
    })
    expect(store.dotStateFor("s1")).toBe("idle")
    // 容器在场但空（打开会话、消息在途）同属消息派生域——不回落 outcome
    store.sessionsByProject.set(
      "proj1",
      sessionsOf({ ...session("s2", ROOT, { created: 2, updated: 2 }), outcome: "failed" }),
    )
    dispatch({
      type: "message.updated",
      properties: { sessionID: "s2", info: { id: "msg_u1", sessionID: "s2", role: "user", time: { created: 1 } } },
    })
    // 末条 user（新 run 前窗口）⇒ 消息派生 false ⇒ 不红
    expect(store.dotStateFor("s2")).toBe("idle")
    // 空容器（seedMessages 零参）边界固化：容器在场即消息派生域，不得特判回落 outcome
    store.sessionsByProject.set(
      "proj1",
      sessionsOf({ ...session("s3", ROOT, { created: 3, updated: 3 }), outcome: "failed" }),
    )
    seedMessages("s3")
    expect(store.dotStateFor("s3")).toBe("idle")
  })

  it("session.created 骨架回填 outcome/revert（§3.4b）：回放/重复投递不抹冷启动恢复源", () => {
    seedSession()
    store.sessionsByProject.set(
      "proj1",
      sessionsOf({ ...session("s1", ROOT, { created: 1, updated: 1 }), outcome: "failed" }),
    )
    // 迟到的 session.created 事件骨架（v2 payload 增量字段）落地——outcome 从
    // 本地回填，不被整对象覆盖抹掉（未打开会话的红点不回灰）
    dispatch({
      type: "session.created",
      properties: { sessionID: "s1", projectID: "proj1", title: "s1" },
    })
    expect(store.findSession("s1")?.outcome).toBe("failed")
    expect(store.dotStateFor("s1")).toBe("failed")
  })

  it("报错终局冷启动（§3.4b）：进行中状态优先——busy/retry 不受 outcome 影响", () => {
    seedSession()
    store.sessionsByProject.set(
      "proj1",
      sessionsOf({ ...session("s1", ROOT, { created: 1, updated: 1 }), outcome: "failed" }),
    )
    dispatch({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } })
    expect(store.dotStateFor("s1")).toBe("running")
    dispatch({
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "retry", attempt: 1, message: "rate limited" } },
    })
    expect(store.dotStateFor("s1")).toBe("error")
  })
})

describe("重试收敛（design-session-retry-recovery，同 openbuilder）", () => {
  /** 直驱 handleEvent（SSE 已 mock off）：事件信封 { type, properties } */
  function dispatch(ev: { type: string; properties: unknown }) {
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent(ROOT, ev)
  }

  function seedSession() {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    return s1
  }

  function info(messageID: string) {
    return store.messagesBySession.get("s1")?.get(messageID)?.info
  }

  /** v2.0.24 活体实测序列的重放骨架（design-session-retry-recovery §2.1） */
  function retryScheduled(attempt: number, message: string) {
    dispatch({
      type: "session.retry.scheduled",
      properties: {
        sessionID: "s1",
        assistantMessageID: "msg_a1",
        attempt,
        at: 5000,
        error: { type: "APIError", message },
      },
    })
  }

  it("场景 1 退避期：retry.scheduled → 会话 retry + 红点；消息无 error（气泡独担）", () => {
    seedSession()
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a1", agent: "build" } })
    retryScheduled(1, "rate limited")
    expect(store.statusOf("s1")).toMatchObject({ type: "retry", attempt: 1, message: "rate limited" })
    expect(store.dotStateFor("s1")).toBe("error")
    // INV-1：消息级 error 只留 step.failed 终态——退避期无红字
    expect(info("msg_a1")?.error ?? null).toBeNull()
  })

  it("场景 2/3 重试成功：step.started 同 mid 重启不清壳；内容 part 解除保持 → busy；step.ended + settle 收敛 idle，消息无 error 残留", () => {
    seedSession()
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a1", agent: "build" } })
    retryScheduled(1, "rate limited")
    // 重试重启：消息已存在——agent/model 合并更新，不清（此前整壳替换的收窄）
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a1", agent: "plan" } })
    expect(info("msg_a1")).toMatchObject({ role: "assistant", agent: "plan" })
    expect(info("msg_a1")?.error ?? null).toBeNull()
    // 桌面偏差（design-error-message §3.6）：保持锁存到真实流式进展才回落 busy
    expect(store.statusOf("s1").type).toBe("retry")
    dispatch({ type: "session.text.delta", properties: { sessionID: "s1", assistantMessageID: "msg_a1", ordinal: 0, delta: "好" } })
    expect(store.statusOf("s1").type).toBe("busy")
    expect(store.dotStateFor("s1")).toBe("running")
    // 成功收敛：step.ended finish=stop → execution.succeeded 唯一 settle 信号
    dispatch({ type: "session.text.ended", properties: { sessionID: "s1", assistantMessageID: "msg_a1", ordinal: 0, text: "好" } })
    dispatch({ type: "session.step.ended", properties: { sessionID: "s1", assistantMessageID: "msg_a1", finish: "stop" } })
    dispatch({ type: "session.execution.succeeded", properties: { sessionID: "s1" } })
    expect(store.statusOf("s1").type).toBe("idle")
    expect(info("msg_a1")).toMatchObject({ finish: "stop" })
    expect(info("msg_a1")?.error ?? null).toBeNull()
  })

  it("场景 4 连续多重试：气泡文案始终为最新一次错误", () => {
    seedSession()
    retryScheduled(1, "rate limited")
    retryScheduled(2, "overloaded")
    expect(store.statusOf("s1")).toMatchObject({ type: "retry", attempt: 2, message: "overloaded" })
  })

  it("场景 5 重试耗尽：step.failed 写终态 error/finish；settle → idle + failed 静态红点", () => {
    seedSession()
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a1", agent: "build" } })
    retryScheduled(1, "rate limited")
    // 最后一轮：重启尝试 → 终态失败（step.failed 与 retry.scheduled 互斥，只收尾一次）
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a1" } })
    dispatch({
      type: "session.step.failed",
      properties: {
        sessionID: "s1",
        assistantMessageID: "msg_a1",
        error: { name: "APIError", data: { message: "quota exhausted" } },
      },
    })
    // INV-1：step.failed 是消息级终态错误的唯一合法来源
    expect(info("msg_a1")).toMatchObject({
      finish: "error",
      error: { name: "APIError", data: { message: "quota exhausted" } },
    })
    expect((info("msg_a1")?.time as { completed?: number }).completed).toBeTruthy()
    // settle 收敛 idle；末条非中止错误 → failed 静态红（§3.4 终局闭环）
    dispatch({ type: "session.execution.failed", properties: { sessionID: "s1", error: { type: "APIError", message: "quota exhausted" } } })
    expect(store.statusOf("s1").type).toBe("idle")
    expect(store.dotStateFor("s1")).toBe("failed")
  })

  it("step.failed 消息缺失（壳未建）静默丢弃，不误建容器", () => {
    seedSession()
    dispatch({
      type: "session.step.failed",
      properties: { sessionID: "s1", assistantMessageID: "msg_ghost", error: { message: "x" } },
    })
    expect(store.chatEntries("s1")).toHaveLength(0)
  })

  it("step.failed error 载荷形态防御：v2 事件 {type,message} 原样落地；中止（type 键）不投影 failed；缺 error 兜 {message}", () => {
    seedSession()
    // v2 事件形态（同 execution.failed 的 error 形态，api-types 注）：原样落地，
    // extractErrorMessage 顶层 message 兜底可出文案；failed 投影照常成立
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a1" } })
    dispatch({
      type: "session.step.failed",
      properties: { sessionID: "s1", assistantMessageID: "msg_a1", error: { type: "APIError", message: "overloaded" } },
    })
    expect(info("msg_a1")).toMatchObject({ finish: "error", error: { type: "APIError", message: "overloaded" } })
    dispatch({ type: "session.execution.failed", properties: { sessionID: "s1", error: { type: "APIError", message: "overloaded" } } })
    expect(store.dotStateFor("s1")).toBe("failed")

    // 中止的 v2 事件形态＝用户主动停止：不投影 failed。type 值用活体核验的
    // "aborted"（2026-10-09，server to-session-error.ts/step.ts；防御键
    // MessageAbortedError 的覆盖在 message-error.test/session-status.test）
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a2" } })
    dispatch({
      type: "session.step.failed",
      properties: { sessionID: "s1", assistantMessageID: "msg_a2", error: { type: "aborted", message: "Step interrupted" } },
    })
    dispatch({ type: "session.execution.interrupted", properties: { sessionID: "s1", reason: "user" } })
    expect(store.dotStateFor("s1")).toBe("idle")

    // server 违约缺 error：兜 {message:""}——INV-1 保持（error 恒非空），不静默空白
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a3" } })
    dispatch({ type: "session.step.failed", properties: { sessionID: "s1", assistantMessageID: "msg_a3" } })
    expect(info("msg_a3")).toMatchObject({ finish: "error", error: { message: "" } })
  })

  it("step.started 防漂移（§3.3）：不清终态 error/finish；只复位 tool-calls 中间态并补 agent/model", () => {
    seedSession()
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a1", agent: "build" } })
    dispatch({
      type: "session.step.failed",
      properties: { sessionID: "s1", assistantMessageID: "msg_a1", error: { message: "boom" } },
    })
    // 同 mid 游离 step.started（终态之后）：合法终态不得被洗掉
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a1", agent: "plan", model: { id: "glm-5.3", providerID: "zai" } } })
    expect(info("msg_a1")).toMatchObject({
      agent: "plan",
      model: { id: "glm-5.3", providerID: "zai" },
      finish: "error",
      error: { message: "boom" },
    })
    // tool-calls 中间态（多步续跑）复位为未收口
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a2" } })
    dispatch({ type: "session.step.ended", properties: { sessionID: "s1", assistantMessageID: "msg_a2", finish: "tool-calls" } })
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a2" } })
    expect(info("msg_a2")?.finish ?? null).toBeNull()
  })
})

describe("活跃集合对账（design-typing-indicator §4 来源 5，V2D-3 修复）", () => {
  /** 直驱 handleEvent（SSE 已 mock off）：事件信封 { type, properties } */
  function dispatch(ev: { type: string; properties: unknown }) {
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent(ROOT, ev)
  }

  function seedSession() {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    return s1
  }

  /** 直驱对账挂点（reconciler 经 onActiveSnapshot 到达的同一方法） */
  function reconcile(active: Set<string> | null, fetchedAt = 0) {
    ;(store as unknown as { reconcileActiveSnapshot: (a: Set<string> | null, f: number) => void }).reconcileActiveSnapshot(
      active,
      fetchedAt,
    )
  }

  it("补丢的 busy：本地 idle + active 在场 → busy（左栏灰点/详情页无 indicator 修复）", () => {
    seedSession()
    expect(store.dotStateFor("s1")).toBe("idle")
    reconcile(new Set(["s1"]))
    expect(store.statusOf("s1").type).toBe("busy")
    expect(store.dotStateFor("s1")).toBe("running")
    expect(store.isSessionActive("s1")).toBe(true)
  })

  it("清 stale busy：本地 busy + active 缺席 → idle（左栏卡绿修复，无需开 Tab）", () => {
    seedSession()
    dispatch({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } })
    expect(store.dotStateFor("s1")).toBe("running")
    reconcile(new Set())
    expect(store.statusOf("s1").type).toBe("idle")
    expect(store.dotStateFor("s1")).toBe("idle")
  })

  it("retry 保留：active 在场不降级（细节等下一次 retry 事件带回）", () => {
    seedSession()
    dispatch({
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "retry", attempt: 2, message: "rate limited" } },
    })
    reconcile(new Set(["s1"]))
    expect(store.statusOf("s1")).toMatchObject({ type: "retry", attempt: 2 })
    expect(store.dotStateFor("s1")).toBe("error")
  })

  it("retry 清除：active 缺席 → idle 且 retryHold 一并解除（后续 busy 不被扣住）", () => {
    seedSession()
    dispatch({
      type: "session.status",
      properties: { sessionID: "s1", status: { type: "retry", attempt: 1, message: "rate limited" } },
    })
    reconcile(new Set())
    expect(store.statusOf("s1").type).toBe("idle")
    // retryHold 已清的证据：随后 busy 事件正常生效（锁存残留会把投影扣在 retry）
    dispatch({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } })
    expect(store.statusOf("s1").type).toBe("busy")
    expect(store.dotStateFor("s1")).toBe("running")
  })

  it("乐观 in-flight 跳过清除：prompt 未落地前 active 可能尚未登记该会话", () => {
    seedSession()
    dispatch({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } })
    store.optimisticBySession.set("s1", [
      { optimistic: true, localId: "opt_1", text: "在途", createdAt: 999 },
    ])
    reconcile(new Set())
    // 乐观窗口不清（刚发送的会话在 server 排队中）；真实回显到达清乐观后下轮对账收敛
    expect(store.statusOf("s1").type).toBe("busy")
  })

  it("null = 拉取失败整体保留本地（不清不补）", () => {
    seedSession()
    dispatch({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } })
    reconcile(null)
    expect(store.statusOf("s1").type).toBe("busy")
  })

  it("闸门：active 里未打开目录的会话不补 busy（active 是全局集合）", () => {
    seedSession()
    // s2 属未打开目录（proj1 的 opened 集 = ROOT/WT1/WT2）
    const s2 = session("s2", "/other/project", { created: 1, updated: 1 })
    store.sessionsByProject.get("proj1")!.set("s2", s2)
    reconcile(new Set(["s2"]))
    expect(store.statusOf("s2").type).toBe("idle")
  })

  it("未知会话跳过：active 在场但本地未加载（findSession 未命中）不产生孤儿状态", () => {
    seedSession()
    reconcile(new Set(["s_unknown"]))
    expect(store.statusOf("s_unknown").type).toBe("idle")
    expect(store.isSessionActive("s_unknown")).toBe(false)
  })

  it("新事件守卫：置位时刻晚于快照发起（fetchedAt）⇒ 旧快照不清新事件（在途竞态）", () => {
    seedSession()
    // 快照发起在前（fetchedAt=1000），会话开始事件在后（置位时刻=wall clock）
    dispatch({ type: "session.status", properties: { sessionID: "s1", status: { type: "busy" } } })
    const setAt = (store as unknown as { statusSetAt: Map<string, number> }).statusSetAt.get("s1")!
    expect(setAt).toBeGreaterThan(1000)
    reconcile(new Set(), 1000)
    // 快照在途期间 status(busy) 先到——他端触发的会话刚点亮的绿点不熄灭
    expect(store.statusOf("s1").type).toBe("busy")
    // fetchedAt 晚于置位（正常时序：快照比本地状态新）⇒ 照常清除
    reconcile(new Set(), setAt + 1000)
    expect(store.statusOf("s1").type).toBe("idle")
  })

  it("终局证据守卫：本地消息以终态 assistant 结尾 ⇒ 不复活绿点（在途竞态）", () => {
    seedSession()
    // 会话结束：completed 消息（finish=stop）与 idle 事件先于 active 响应到达
    store.messagesBySession.set(
      "s1",
      new Map([
        [
          "msg_a1",
          {
            info: { id: "msg_a1", sessionID: "s1", role: "assistant", time: { created: 100, completed: 200 }, finish: "stop" },
            parts: [],
          },
        ],
      ]),
    )
    expect(store.dotStateFor("s1")).toBe("idle")
    reconcile(new Set(["s1"]))
    // 旧快照在场但本地已有更新的终局证据——不补 busy（否则绿点卡到下次重连）
    expect(store.statusOf("s1").type).toBe("idle")
    // 对照：无消息数据（未开 Tab）时在场快照仍是唯一依据，照补（左栏核心场景）
    const s2 = session("s2", ROOT, { created: 2, updated: 2 })
    store.sessionsByProject.get("proj1")!.set("s2", s2)
    reconcile(new Set(["s2"]))
    expect(store.statusOf("s2").type).toBe("busy")
  })
})

describe("布局状态（design-layout-collapse）", () => {
  let saved: Array<{ key: string; value: unknown }>
  beforeEach(() => {
    saved = []
    ;(window as unknown as { desktop: unknown }).desktop = {
      storeGet: async (key: string) =>
        key === "layout.state"
          ? { leftWidth: 300, rightWidth: 400, leftCollapsed: true, rightCollapsed: false }
          : null,
      storeSet: async (key: string, value: unknown) => {
        saved.push({ key, value })
      },
    }
  })

  it("init 读入持久化布局", async () => {
    const s = new AppStore()
    await s.init()
    expect(s.layoutLeftCollapsed).toBe(true)
    expect(s.layoutRightCollapsed).toBe(false)
    expect(s.layoutLeftWidth).toBe(300)
    expect(s.layoutRightWidth).toBe(400)
  })

  it("越界宽度 clamp 回区间，非法值回退默认宽", async () => {
    ;(window as unknown as { desktop: unknown }).desktop = {
      storeGet: async (key: string) =>
        key === "layout.state"
          ? { leftWidth: 9999, rightWidth: 10, leftCollapsed: false, rightCollapsed: false }
          : null,
      storeSet: async () => {},
    }
    const s = new AppStore()
    await s.init()
    expect(s.layoutLeftWidth).toBe(360)
    expect(s.layoutRightWidth).toBe(240)
    s.setPanelWidth("left", Number.NaN)
    expect(s.layoutLeftWidth).toBe(260)
  })

  it("toggle 翻转并落盘 layout.state", () => {
    store.toggleLeftPanel()
    expect(store.layoutLeftCollapsed).toBe(true)
    expect(saved.at(-1)?.value).toMatchObject({ leftCollapsed: true, leftWidth: 260 })
    store.toggleRightPanel()
    expect(store.layoutRightCollapsed).toBe(true)
    expect(saved.at(-1)?.value).toMatchObject({ rightCollapsed: true })
  })

  it("setPanelWidth 逐帧 clamp 不落盘，persistLayout 显式落盘", () => {
    store.setPanelWidth("left", 50)
    expect(store.layoutLeftWidth).toBe(200)
    store.setPanelWidth("right", 9999)
    expect(store.layoutRightWidth).toBe(480)
    expect(saved).toHaveLength(0)
    store.persistLayout()
    expect(saved.at(-1)?.value).toMatchObject({ leftWidth: 200, rightWidth: 480 })
  })

  // ---- 窗口变窄自动收放（design-layout-collapse §2.6）----
  // 默认宽下收起阈值 = 260 + 300 + 648 = 1208；放回阈值 = 1208 + 64 = 1272

  it("变窄跌破阈值同时收起两栏并置 auto 标记，不落盘", () => {
    store.applyAutoCollapse(1207)
    expect(store.layoutLeftCollapsed).toBe(true)
    expect(store.layoutRightCollapsed).toBe(true)
    expect(store.layoutLeftAutoCollapsed).toBe(true)
    expect(store.layoutRightAutoCollapsed).toBe(true)
    // 自动收放不持久化（瞬态，重启按意图还原）
    expect(saved).toHaveLength(0)
  })

  it("回宽过回差阈值放回两栏；死区内不动作", () => {
    store.applyAutoCollapse(1200)
    // 死区 [1208, 1272)：未过放回阈值，保持收起
    store.applyAutoCollapse(1250)
    expect(store.layoutLeftCollapsed).toBe(true)
    expect(store.layoutRightCollapsed).toBe(true)
    // 过放回阈值（≥1272）放回
    store.applyAutoCollapse(1272)
    expect(store.layoutLeftCollapsed).toBe(false)
    expect(store.layoutRightCollapsed).toBe(false)
    expect(store.layoutLeftAutoCollapsed).toBe(false)
    expect(store.layoutRightAutoCollapsed).toBe(false)
  })

  it("手动 toggle 接管本栏：回宽不再放回被接管的栏", () => {
    store.applyAutoCollapse(1000)
    // 手动展开左栏 = 用户接管
    store.toggleLeftPanel()
    expect(store.layoutLeftCollapsed).toBe(false)
    expect(store.layoutLeftAutoCollapsed).toBe(false)
    expect(store.layoutRightAutoCollapsed).toBe(true)
    store.applyAutoCollapse(1400)
    expect(store.layoutRightCollapsed).toBe(false)
    // 左栏保持展开（手动接管），且不因窗口变宽再被收起
    expect(store.layoutLeftCollapsed).toBe(false)
  })

  it("手动收起的栏回宽不放回；窄窗下手动展开不被自动再收", () => {
    store.toggleRightPanel() // 手动收起右栏（落盘）
    // 右栏已让出空间，阈值降为 260+648=908：1000 仍宽，左栏不收
    store.applyAutoCollapse(1000)
    expect(store.layoutLeftCollapsed).toBe(false)
    // 继续缩窄跌破 908：仅左栏展开 → 左栏 auto 收起（右栏手动收起不再动）
    store.applyAutoCollapse(900)
    expect(store.layoutLeftAutoCollapsed).toBe(true)
    expect(store.layoutRightAutoCollapsed).toBe(false)
    // 窄窗下手动展开左栏（接管），继续窄窗不再被抢收
    store.toggleLeftPanel()
    expect(store.layoutLeftCollapsed).toBe(false)
    store.applyAutoCollapse(850)
    expect(store.layoutLeftCollapsed).toBe(false)
    // 回宽：左栏被接管无 auto 标记、右栏手动收起不回——两栏全无 auto，不动作
    store.applyAutoCollapse(1400)
    expect(store.layoutLeftCollapsed).toBe(false)
    expect(store.layoutRightCollapsed).toBe(true)
  })

  it("persistLayout 过滤 auto 态（意图口径）", () => {
    store.applyAutoCollapse(1000)
    store.persistLayout()
    // auto 收起不落盘
    expect(saved.at(-1)?.value).toMatchObject({ leftCollapsed: false, rightCollapsed: false })
    store.toggleLeftPanel() // 接管左栏并展开 → 意图展开
    expect(saved.at(-1)?.value).toMatchObject({ leftCollapsed: false, rightCollapsed: false })
    store.toggleRightPanel() // 接管右栏（此时右栏 auto 收起 → 翻转为展开，清 auto）
    store.toggleRightPanel() // 再翻 = 手动收起（意图）
    store.persistLayout()
    expect(saved.at(-1)?.value).toMatchObject({ rightCollapsed: true })
  })

  it("非正宽度（隐藏窗口）跳过初评", () => {
    store.applyAutoCollapse(0)
    expect(store.layoutLeftCollapsed).toBe(false)
    expect(store.layoutRightCollapsed).toBe(false)
  })
})

describe("快捷键支撑（design-keyboard-shortcuts）", () => {
  /** 最小可跑 client（v2 envelope 形状；归档/重命名走默认 fake 的 204 乐观落地，
   *  见 D1 归档私约 describe） */
  function withSessionClient(sessions: Session[]) {
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      listSessions: async () => ({ data: [], cursor: {} }),
      listProjects: async () => [project()].map(wireProject),
    })
    store.sessionsByProject = new Map([["proj1", sessionsOf(...sessions)]])
  }

  it("非 chat 用户关闭入栈；恢复重开 file Tab 并激活", () => {
    withSessionClient([])
    store.tabs = [
      { kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT },
      { kind: "file", key: `file:${ROOT}/a.md`, projectId: "proj1", title: "a.md", directory: ROOT },
    ]
    store.activeTabKey = `file:${ROOT}/a.md`
    store.closeTab(`file:${ROOT}/a.md`, { pushClosed: true })
    expect(store.tabs.length).toBe(1)
    expect(store.closedTabs.length).toBe(1)
    store.activeTabKey = "chat:s1"
    store.restoreClosedTab()
    expect(store.tabs.some((t) => t.key === `file:${ROOT}/a.md`)).toBe(true)
    expect(store.activeTabKey).toBe(`file:${ROOT}/a.md`)
    expect(store.closedTabs.length).toBe(0)
  })

  it("卸载路径（closeProject）不入关闭栈", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    withSessionClient([s1])
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    store.activeTabKey = "chat:s1"
    await store.closeProject("proj1")
    expect(store.tabs.length).toBe(0)
    expect(store.closedTabs.length).toBe(0)
  })

describe("v2 流式翻译层（M4a：assistant 事件 → v1 part 管线）", () => {
  /** 直驱 handleEvent（闸门目录 = ROOT；会话需在打开项目目录内） */
  function dispatch(ev: { type: string; properties: unknown }, dir = ROOT) {
    ;(store as unknown as { handleEvent: (d: string, e: unknown) => void }).handleEvent(dir, ev)
  }

  it("step.started → assistant 消息壳；text.delta 累积 → ended 全量权威收口", () => {
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a1", agent: "build", model: { id: "glm-5.3", providerID: "zai" } } })
    // 消息壳（v1 message.updated 路径落地）
    expect(store.messagesBySession.get("s1")?.get("msg_a1")?.info).toMatchObject({ role: "assistant", agent: "build" })

    dispatch({ type: "session.text.started", properties: { sessionID: "s1", assistantMessageID: "msg_a1", ordinal: 0 } })
    dispatch({ type: "session.text.delta", properties: { sessionID: "s1", assistantMessageID: "msg_a1", ordinal: 0, delta: "你" } })
    dispatch({ type: "session.text.delta", properties: { sessionID: "s1", assistantMessageID: "msg_a1", ordinal: 0, delta: "好" } })
    let parts = store.messagesBySession.get("s1")?.get("msg_a1")?.parts
    expect(parts?.find((p) => p.id === "msg_a1:c:0")).toMatchObject({ type: "text", text: "你好" })

    dispatch({ type: "session.text.ended", properties: { sessionID: "s1", assistantMessageID: "msg_a1", ordinal: 0, text: "你好（全量）" } })
    parts = store.messagesBySession.get("s1")?.get("msg_a1")?.parts
    expect(parts?.find((p) => p.id === "msg_a1:c:0")).toMatchObject({ text: "你好（全量）" })
  })

  it("tool.input 流式缓冲 → called/success 终态；缓冲随 ended 清", () => {
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a2" } })
    dispatch({ type: "session.tool.input.started", properties: { sessionID: "s1", assistantMessageID: "msg_a2", id: "tool_9", name: "edit" } })
    dispatch({ type: "session.tool.input.delta", properties: { sessionID: "s1", assistantMessageID: "msg_a2", id: "tool_9", delta: '{"path"' } })
    let part = store.messagesBySession.get("s1")?.get("msg_a2")?.parts.find((p) => p.id === "tool_9") as unknown as { state: { input?: unknown }; tool?: string }
    expect(part.state).toMatchObject({ status: "running", input: '{"path"' })
    expect(part.tool).toBe("edit")

    dispatch({ type: "session.tool.success", properties: { sessionID: "s1", assistantMessageID: "msg_a2", id: "tool_9", content: [{ type: "text", text: "ok" }], executed: true } })
    part = store.messagesBySession.get("s1")?.get("msg_a2")?.parts.find((p) => p.id === "tool_9") as unknown as { state: { input?: unknown; output?: string; title?: string } }
    expect(part.state).toMatchObject({ status: "completed", output: "ok", title: "edit" })
  })

  it("tool.failed 中止（type:aborted）置 aborted 标记；非中止 error 不置（design-error-message §3.1 修订）", () => {
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a4" } })
    dispatch({ type: "session.tool.input.started", properties: { sessionID: "s1", assistantMessageID: "msg_a4", id: "tool_a", name: "bash" } })
    dispatch({ type: "session.tool.input.started", properties: { sessionID: "s1", assistantMessageID: "msg_a4", id: "tool_b", name: "edit" } })
    // 打断未结算工具：v2 wire error {type:"aborted"}（活体核验，step.ts TOOLS_INTERRUPTED）
    dispatch({
      type: "session.tool.failed",
      properties: { sessionID: "s1", assistantMessageID: "msg_a4", id: "tool_a", error: { type: "aborted", message: "Tool execution interrupted: bash" } },
    })
    dispatch({
      type: "session.tool.failed",
      properties: { sessionID: "s1", assistantMessageID: "msg_a4", id: "tool_b", error: { type: "unknown", message: "boom" } },
    })
    const parts = store.messagesBySession.get("s1")?.get("msg_a4")?.parts
    expect(parts?.find((p) => p.id === "tool_a")).toMatchObject({
      state: { status: "error", error: "Tool execution interrupted: bash", aborted: true },
    })
    expect(parts?.find((p) => p.id === "tool_b")).toMatchObject({
      state: { status: "error", error: "boom" },
    })
    expect((parts?.find((p) => p.id === "tool_b") as { state: { aborted?: boolean } }).state.aborted).toBeUndefined()
  })

  it("step.ended → finish/cost 终态收敛到消息 info", () => {
    dispatch({ type: "session.step.started", properties: { sessionID: "s1", assistantMessageID: "msg_a3" } })
    dispatch({ type: "session.text.ended", properties: { sessionID: "s1", assistantMessageID: "msg_a3", ordinal: 0, text: "x" } })
    dispatch({ type: "session.step.ended", properties: { sessionID: "s1", assistantMessageID: "msg_a3", finish: "stop", cost: { amount: "0.01", currency: "USD" }, tokens: { input: 10, output: 5 } } })
    const info = store.messagesBySession.get("s1")?.get("msg_a3")?.info
    expect(info).toMatchObject({ finish: "stop" })
    expect((info as { cost?: unknown }).cost).toBeTruthy()
    expect((info as { time?: { completed?: number } }).time?.completed).toBeTruthy()
  })
})

describe("D1 归档私约（M2：metadata.archivedAt，双源识别）", () => {
  /** v2 双源归档可见性：visibleSessions 过滤 / archivedSessions 收录 */
  function seed(s: Session) {
    store.sessionsByProject = new Map([["proj1", sessionsOf(s)]])
    store.projectStates = {
      default: { opened: ["proj1"], currentProjectId: "proj1", currentWorkspaceId: null },
    }
  }

  it("关 Tab = 归档：写 metadata.archivedAt；可见列表过滤、归档段收录（排序按 archivedAt）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    seed(s1)
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    store.activeTabKey = "chat:s1"

    const ok = await store.closeChatTab("s1", { streaming: false })
    expect(ok).toBe(true)
    // 本地乐观落地：metadata.archivedAt 写入（v2 PATCH 204 无返回体）
    expect(store.findSession("s1")?.metadata?.archivedAt).toEqual(expect.any(Number))
    // M2 验收：列表过滤客户端生效（重连快照后同口径——v2 返回全部、双源过滤）
    expect(store.visibleSessions.some((s) => s.id === "s1")).toBe(false)
    expect(store.archivedSessions.map((s) => s.id)).toEqual(["s1"])
  })

  it("开 Tab = 取消归档：清 metadata.archivedAt，会话回可见列表", async () => {
    const s1 = { ...session("s1", ROOT, { created: 1, updated: 1 }), metadata: { archivedAt: 99 } }
    seed(s1)
    store.openChatTab(s1)
    // unarchive 为 fire-and-forget：等微任务落地
    await new Promise((r) => setTimeout(r, 0))
    expect(store.findSession("s1")?.metadata?.archivedAt).toBeUndefined()
    expect(store.visibleSessions.some((s) => s.id === "s1")).toBe(true)
    expect(store.archivedSessions).toHaveLength(0)
  })

  it("双源识别：存量 time.archived（v1 迁移）与 metadata.archivedAt 同口径收录；排序取较早者", () => {
    const legacy = { ...session("legacy", ROOT, { created: 1, updated: 1 }), time: { created: 1, updated: 1, archived: 10 } }
    const priv = { ...session("priv", ROOT, { created: 1, updated: 1 }), metadata: { archivedAt: 20 } }
    seed(legacy)
    store.sessionsByProject.get("proj1")!.set("priv", priv)
    const ids = store.archivedSessions.map((s) => s.id)
    expect(ids).toEqual(["priv", "legacy"]) // archivedAt 降序（20 > 10）
    expect(store.visibleSessions).toHaveLength(0)
  })

  it("已知边界（记录在案，<2.1.3 回退路径）：存量 time.archived 取消归档不可持久——旧 server 无官方写入路径，重连快照复活归档（官方路径消解见下 describe）", async () => {
    const s1 = { ...session("s1", ROOT, { created: 1, updated: 1 }), time: { created: 1, updated: 1, archived: 10 } }
    seed(s1)
    store.openChatTab(s1)
    await new Promise((r) => setTimeout(r, 0))
    // 本地乐观清了 metadata（本无），但 time.archived 保持——双源判定仍归档
    expect(store.findSession("s1")?.time.archived).toBe(10)
    expect(store.archivedSessions.map((s) => s.id)).toEqual(["s1"])
  })
})

describe("归档官方 API 迁回（design-archive-official-api：版本分派 + backfill + SSE 双事件）", () => {
  function seed(s: Session) {
    store.sessionsByProject = new Map([["proj1", sessionsOf(s)]])
    store.projectStates = {
      default: { opened: ["proj1"], currentProjectId: "proj1", currentWorkspaceId: null },
    }
    // openedProjects 是派生 getter（projects ∩ projectStates.opened）——供
    // isOpenedDirectory 闸门
    store.projects = [project()]
  }

  function setArchiveApiReady(v: boolean) {
    ;(store as unknown as { archiveApiReady: boolean }).archiveApiReady = v
  }

  function emitEvents(calls: unknown[]) {
    clientV2Of().updateSession = async (_id: string, payload: unknown) => {
      calls.push(payload)
    }
  }

  function handleEvent(dir: string, ev: { type: string; properties: Record<string, unknown> }, meta?: unknown) {
    ;(store as unknown as { handleEvent: (d: string, e: unknown, m?: unknown) => void }).handleEvent(dir, ev, meta)
  }

  it("关 Tab = 归档（官方路径）：PATCH {archived:true}（无 metadata 键）；乐观置 time.archived，双源可见性生效", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    seed(s1)
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    store.activeTabKey = "chat:s1"
    const calls: unknown[] = []
    emitEvents(calls)
    setArchiveApiReady(true)
    const ok = await store.closeChatTab("s1", { streaming: false })
    expect(ok).toBe(true)
    expect(calls).toEqual([{ archived: true }])
    expect(store.findSession("s1")?.time.archived).toEqual(expect.any(Number))
    expect(store.visibleSessions.some((s) => s.id === "s1")).toBe(false)
    expect(store.archivedSessions.map((s) => s.id)).toEqual(["s1"])
  })

  it("开 Tab = 取消归档（官方 + marker 组合清）：PATCH {archived:false, metadata:…去 archivedAt 保他键}；本地双清回可见", async () => {
    const s1 = { ...session("s1", ROOT, { created: 1, updated: 1 }), metadata: { archivedAt: 99, keep: 1 } }
    seed(s1)
    const calls: unknown[] = []
    emitEvents(calls)
    setArchiveApiReady(true)
    store.openChatTab(s1)
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toEqual([{ archived: false, metadata: { keep: 1 } }])
    const local = store.findSession("s1")!
    expect(local.metadata?.archivedAt).toBeUndefined()
    expect(local.time.archived).toBeUndefined()
    expect(store.visibleSessions.some((s) => s.id === "s1")).toBe(true)
  })

  it("v1 存量 time.archived 取消归档（官方）：纯 {archived:false}——D1 已知边界消解", async () => {
    const s1 = { ...session("s1", ROOT, { created: 1, updated: 1 }), time: { created: 1, updated: 1, archived: 10 } }
    seed(s1)
    const calls: unknown[] = []
    emitEvents(calls)
    setArchiveApiReady(true)
    store.openChatTab(s1)
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toEqual([{ archived: false }])
    expect(store.findSession("s1")?.time.archived).toBeUndefined()
    expect(store.visibleSessions.some((s) => s.id === "s1")).toBe(true)
  })

  it("版本分派回退（<2.1.3）：仍走私约 metadata.archivedAt（行为与迁移前一致）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    seed(s1)
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    store.activeTabKey = "chat:s1"
    const calls: unknown[] = []
    emitEvents(calls)
    const ok = await store.closeChatTab("s1", { streaming: false })
    expect(ok).toBe(true)
    expect(calls).toEqual([{ metadata: { archivedAt: expect.any(Number) } }])
  })

  it("backfill：快照 marker-only → 组合 PATCH {archived:true, metadata:…去 marker 保他键} + 本地收敛；双标/纯官方不扫", async () => {
    const markerOnly = {
      ...session("m1", ROOT, { created: 1, updated: 1 }),
      metadata: { archivedAt: 20, sessionId: "x" },
    }
    const dual = {
      ...session("d1", ROOT, { created: 1, updated: 1 }),
      time: { created: 1, updated: 1, archived: 10 },
      metadata: { archivedAt: 5 },
    }
    const plain = session("p1", ROOT, { created: 1, updated: 1 })
    seed(markerOnly)
    store.sessionsByProject.get("proj1")!.set("d1", dual)
    store.sessionsByProject.get("proj1")!.set("p1", plain)
    const calls: unknown[] = []
    emitEvents(calls)
    setArchiveApiReady(true)
    ;(store as unknown as {
      applySessionsSnapshot: (pid: string, dir: string, list: Session[]) => void
    }).applySessionsSnapshot("proj1", ROOT, [markerOnly, dual, plain])
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toEqual([{ archived: true, metadata: { sessionId: "x" } }])
    const m1 = store.findSession("m1")!
    expect(m1.time.archived).toEqual(expect.any(Number))
    expect(m1.metadata?.archivedAt).toBeUndefined()
    // 双标（time.archived 已置）不扫：marker 原样保留，交官方取消归档路径组合清
    expect(store.findSession("d1")?.metadata?.archivedAt).toBe(5)
  })

  it("backfill 版本闸门（<2.1.3）：跳过——零 PATCH，marker 维持", async () => {
    const markerOnly = {
      ...session("m1", ROOT, { created: 1, updated: 1 }),
      metadata: { archivedAt: 20 },
    }
    seed(markerOnly)
    const calls: unknown[] = []
    emitEvents(calls)
    ;(store as unknown as {
      applySessionsSnapshot: (pid: string, dir: string, list: Session[]) => void
    }).applySessionsSnapshot("proj1", ROOT, [markerOnly])
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toEqual([])
    expect(store.findSession("m1")?.metadata?.archivedAt).toBe(20)
  })

  it("backfill in-flight 防重入：在途时新快照触发跳过；成功落地后本地收敛", async () => {
    const markerOnly = {
      ...session("m1", ROOT, { created: 1, updated: 1 }),
      metadata: { archivedAt: 20 },
    }
    seed(markerOnly)
    const gate = deferred<void>()
    let calls = 0
    clientV2Of().updateSession = () => {
      calls++
      return gate.promise
    }
    setArchiveApiReady(true)
    const apply = () =>
      (
        store as unknown as {
          applySessionsSnapshot: (pid: string, dir: string, list: Session[]) => void
        }
      ).applySessionsSnapshot("proj1", ROOT, [markerOnly])
    apply()
    await new Promise((r) => setTimeout(r, 0))
    apply() // 在途重入：跳过
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toBe(1)
    gate.resolve()
    await new Promise((r) => setTimeout(r, 0))
    expect(store.findSession("m1")?.time.archived).toEqual(expect.any(Number))
  })

  it("backfill 失败吞掉：marker 保留，下次快照重扫重试", async () => {
    const markerOnly = {
      ...session("m1", ROOT, { created: 1, updated: 1 }),
      metadata: { archivedAt: 20 },
    }
    seed(markerOnly)
    let calls = 0
    clientV2Of().updateSession = async () => {
      calls++
      if (calls === 1) throw new Error("boom")
    }
    setArchiveApiReady(true)
    const apply = () =>
      (
        store as unknown as {
          applySessionsSnapshot: (pid: string, dir: string, list: Session[]) => void
        }
      ).applySessionsSnapshot("proj1", ROOT, [markerOnly])
    apply()
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toBe(1)
    // 失败：marker 保留（仍 marker-only，本地不收敛）
    expect(store.findSession("m1")?.metadata?.archivedAt).toBe(20)
    expect(store.findSession("m1")?.time.archived).toBeUndefined()
    apply() // 下次快照：重扫重试
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toBe(2)
    expect(store.findSession("m1")?.time.archived).toEqual(expect.any(Number))
    expect(store.findSession("m1")?.metadata?.archivedAt).toBeUndefined()
  })

  it("backfill 自竞态防御（review 2026-10-25 🟡）：快照捕获后用户开 Tab 取消归档 → 复查跳过，不重新归档", async () => {
    const markerOnly = {
      ...session("m1", ROOT, { created: 1, updated: 1 }),
      metadata: { archivedAt: 20 },
    }
    seed(markerOnly)
    const gate = deferred<void>()
    let calls = 0
    clientV2Of().updateSession = () => {
      calls++
      return gate.promise
    }
    setArchiveApiReady(true)
    ;(
      store as unknown as {
        applySessionsSnapshot: (pid: string, dir: string, list: Session[]) => void
      }
    ).applySessionsSnapshot("proj1", ROOT, [markerOnly])
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toBe(1) // 首条 PATCH 在途
    // 快照捕获后、PATCH 落地前：用户开 Tab（openChatTab 同步推 Tab，unarchive 在途）
    store.openChatTab(markerOnly)
    await new Promise((r) => setTimeout(r, 0))
    gate.resolve() // backfill 循环放行 → 复查：Tab 存在 → 跳过本地落地
    await new Promise((r) => setTimeout(r, 0))
    // unarchive 组合清 marker 已落地（第一条 in-flight 的转正 PATCH 在服务端序
    // 先到先服务——本地视角以 unarchive 结果为准：不重置归档态）
    const local = store.findSession("m1")!
    expect(local.metadata?.archivedAt).toBeUndefined()
    expect(store.tabs.some((t) => t.key === "chat:m1")).toBe(true)
  })

  it("SSE session.archived（已知）：置权威时间戳 + 镜像清 marker；Tab 收敛关闭", () => {
    const s1 = { ...session("s1", ROOT, { created: 1, updated: 1 }), metadata: { archivedAt: 99, keep: 1 } }
    seed(s1)
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    handleEvent(ROOT, { type: "session.archived", properties: { sessionID: "s1" } }, { created: 12345 })
    const local = store.findSession("s1")!
    expect(local.time.archived).toBe(12345)
    expect(local.metadata?.archivedAt).toBeUndefined()
    expect(local.metadata?.keep).toBe(1)
    expect(store.tabs.length).toBe(0)
    expect(store.visibleSessions.some((s) => s.id === "s1")).toBe(false)
  })

  it("SSE session.unarchived（已知）：清 time.archived + 镜像清 marker；恢复可见并被动补开 Tab", () => {
    const s1 = {
      ...session("s1", ROOT, { created: 1, updated: 1 }),
      time: { created: 1, updated: 1, archived: 10 },
      metadata: { archivedAt: 99 },
    }
    seed(s1)
    handleEvent(ROOT, { type: "session.unarchived", properties: { sessionID: "s1" } })
    const local = store.findSession("s1")!
    expect(local.time.archived).toBeUndefined()
    expect(local.metadata?.archivedAt).toBeUndefined()
    expect(store.visibleSessions.some((s) => s.id === "s1")).toBe(true)
    // §17 被动补开：当前作用域顶层会话无 Tab 即末尾追加
    expect(store.tabs.some((t) => t.key === "chat:s1")).toBe(true)
  })

  it("SSE session.unarchived（未知 + 目录已开）：回源 GET 权威模型加回；archived 方向（未知）忽略零请求", async () => {
    const other = session("other", ROOT, { created: 1, updated: 1 })
    seed(other)
    const getCalls: string[] = []
    clientV2Of().getSession = async (sid: string) => {
      getCalls.push(sid)
      return {
        id: sid,
        projectID: "proj1",
        title: sid,
        time: { created: 1, updated: 1 },
        location: { directory: ROOT },
      }
    }
    // 未知 + 归档方向：忽略
    handleEvent(ROOT, { type: "session.archived", properties: { sessionID: "ghost" } })
    expect(getCalls).toEqual([])
    // 未知 + 取消归档：回源加回
    handleEvent(ROOT, { type: "session.unarchived", properties: { sessionID: "s2" } })
    await new Promise((r) => setTimeout(r, 0))
    expect(getCalls).toEqual(["s2"])
    expect(store.visibleSessions.some((s) => s.id === "s2")).toBe(true)
  })

  it("SSE session.unarchived（未知 + 目录未开）：跳过回源（闸门）", async () => {
    const other = session("other", ROOT, { created: 1, updated: 1 })
    seed(other)
    const getCalls: string[] = []
    clientV2Of().getSession = async (sid: string) => {
      getCalls.push(sid)
      return { id: sid, projectID: "proj1", time: { created: 1, updated: 1 }, location: { directory: ROOT } }
    }
    handleEvent("/closed/dir", { type: "session.unarchived", properties: { sessionID: "s2" } })
    await new Promise((r) => setTimeout(r, 0))
    expect(getCalls).toEqual([])
  })
})

  it("closeChatTab 成功入栈；恢复 = 重开（含取消归档路径）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    withSessionClient([s1])
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    store.activeTabKey = "chat:s1"
    const ok = await store.closeChatTab("s1", { streaming: false })
    expect(ok).toBe(true)
    expect(store.tabs.length).toBe(0)
    expect(store.closedTabs.length).toBe(1)
    store.restoreClosedTab()
    expect(store.tabs.some((t) => t.key === "chat:s1")).toBe(true)
    expect(store.activeTabKey).toBe("chat:s1")
  })

  it("关 Tab 确认（2026-09-11 原生 confirm 替换）：request 置 pending，confirm 届时重估流式再关，cancel 清空", async () => {
    const closeChat = vi.spyOn(store, "closeChatTab").mockResolvedValue(true)
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    // 请求时流式中（closeTabInteractive 侧判定），确认时已结束——streaming 须重估为 false
    vi.spyOn(store, "isSessionActive").mockReturnValue(false)
    store.requestTabCloseConfirm("chat:s1")
    expect(store.pendingTabClose).toEqual({ tabKey: "chat:s1" })
    store.cancelTabClose()
    expect(store.pendingTabClose).toBeNull()
    expect(closeChat).not.toHaveBeenCalled()
    store.requestTabCloseConfirm("chat:s1")
    store.confirmTabClose()
    expect(store.pendingTabClose).toBeNull()
    expect(closeChat).toHaveBeenCalledWith("s1", { streaming: false })
  })

  it("关 Tab 确认：terminal 确认走 closeTerminalTab；弹窗期间 Tab 被 SSE 关闭 = 确认 no-op", async () => {
    const closeChat = vi.spyOn(store, "closeChatTab").mockResolvedValue(true)
    const closeTerm = vi.spyOn(store, "closeTerminalTab").mockResolvedValue(undefined)
    store.tabs = [{ kind: "terminal", key: "terminal:t1", projectId: "proj1", title: "t1", directory: ROOT }]
    store.requestTabCloseConfirm("terminal:t1")
    store.confirmTabClose()
    expect(closeTerm).toHaveBeenCalledWith("t1")

    // 弹窗期间 Tab 已不存在（closeTab 卸载路径/他端删除）：确认不动作
    store.tabs = []
    closeTerm.mockClear()
    store.requestTabCloseConfirm("terminal:t1")
    store.confirmTabClose()
    expect(closeTerm).not.toHaveBeenCalled()
    expect(closeChat).not.toHaveBeenCalled()
    expect(store.pendingTabClose).toBeNull()
  })

  it("关 Tab 确认：弹窗期间 Tab 被卸载路径关闭随 closeTab 清 pending（防同键 Tab 重建复挂弹窗，review 回归）", () => {
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    store.requestTabCloseConfirm("chat:s1")
    expect(store.pendingTabClose).toEqual({ tabKey: "chat:s1" })
    // SSE 归档回环/session.deleted → closeTab（无 pushClosed = 卸载路径）
    store.closeTab("chat:s1")
    expect(store.pendingTabClose).toBeNull()
    // 同键 Tab 重建（取消归档/Ctrl+Shift+T）：pending 已清，不复挂弹窗
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    expect(store.pendingTabClose).toBeNull()
  })

  it("已删除会话的栈项被跳过，恢复下一个", () => {
    store.tabs = []
    // 栈顶（数组尾）在先：chat:gone 弹出后会话不存在 → 跳过 → 恢复更早的 file 项
    store.closedTabs = [
      { kind: "file", key: `file:${ROOT}/b.md`, projectId: "proj1", directory: ROOT, title: "b.md" },
      { kind: "chat", key: "chat:gone", projectId: "proj1", directory: ROOT, title: "gone" },
    ]
    store.activeTabKey = null
    store.restoreClosedTab()
    expect(store.tabs.some((t) => t.key === `file:${ROOT}/b.md`)).toBe(true)
    expect(store.closedTabs.length).toBe(0)
  })

  it("关闭栈上限 20：满则弃最旧", () => {
    for (let i = 0; i < 25; i++) {
      store.tabs = [{ kind: "file", key: `file:${ROOT}/f${i}.md`, projectId: "proj1", title: `f${i}`, directory: ROOT }]
      store.closeTab(`file:${ROOT}/f${i}.md`, { pushClosed: true })
    }
    expect(store.closedTabs.length).toBe(20)
    expect(store.closedTabs[0]!.key).toBe(`file:${ROOT}/f5.md`)
  })

  it("cycleTab 作用域内循环：末位 +1 回到首位；引导页态取首个", () => {
    store.tabs = [
      { kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT },
      { kind: "file", key: `file:${ROOT}/a.md`, projectId: "proj1", title: "a.md", directory: ROOT },
      { kind: "chat", key: "chat:other", projectId: "proj1", title: "other", directory: WT1 },
    ]
    store.activeTabKey = `file:${ROOT}/a.md`
    store.cycleTab(1)
    expect(store.activeTabKey).toBe("chat:s1")
    store.activeTabKey = null
    store.cycleTab(-1)
    expect(store.activeTabKey).toBe(`file:${ROOT}/a.md`)
  })

  it("scopePreview 预览-提交（§3 修订）：begin 落当前行，move 只移光标不切换，commit 一次跨项目切换", async () => {
    const proj2 = { ...project(), id: "proj2", worktree: "/other", sandboxes: ["/other/wt9"] }
    store.projects = [project(), proj2]
    store.projectStates = {
      default: { opened: ["proj1", "proj2"], currentProjectId: "proj1", currentWorkspaceId: null },
    }
    store.sessionsByProject = new Map()
    // 行序：entry:proj1 → ws:WT1 → ws:WT2 → entry:proj2 → ws:/other/wt9（循环）
    store.beginScopePreview()
    expect(store.scopePreview).toEqual({ kind: "entry", key: "proj1" })
    store.moveScopePreview(1)
    expect(store.scopePreview).toEqual({ kind: "ws", projectId: "proj1", directory: WT1 })
    // 预览期间零切换（中间作用域不经过——无文件树重置/Tab 恢复/快照请求）
    expect(store.scopeQuery.directory).toBe(ROOT)
    store.moveScopePreview(1)
    store.moveScopePreview(1)
    expect(store.scopePreview).toEqual({ kind: "entry", key: "proj2" })
    expect(store.scopeQuery.directory).toBe(ROOT)
    // 提交：一次切到光标行
    store.commitScopePreview()
    await vi.waitFor(() => {
      expect(store.currentProject?.id).toBe("proj2")
      expect(store.scopeQuery.directory).toBe("/other")
    })
    expect(store.scopePreview).toBeNull()
  })

  it("scopePreview 环游与工作区行提交：末行 +1 回首行；跨项目 commit 直达 worktree", async () => {
    const proj2 = { ...project(), id: "proj2", worktree: "/other", sandboxes: ["/other/wt9"] }
    store.projects = [project(), proj2]
    store.projectStates = {
      default: { opened: ["proj1", "proj2"], currentProjectId: "proj2", currentWorkspaceId: "/other/wt9" },
    }
    store.sessionsByProject = new Map()
    store.beginScopePreview()
    // 末行（/other/wt9）+1 → 循环回首行 entry:proj1
    store.moveScopePreview(1)
    expect(store.scopePreview).toEqual({ kind: "entry", key: "proj1" })
    store.moveScopePreview(1)
    expect(store.scopePreview).toEqual({ kind: "ws", projectId: "proj1", directory: WT1 })
    store.commitScopePreview()
    await vi.waitFor(() => {
      expect(store.currentProject?.id).toBe("proj1")
      expect(store.scopeQuery.directory).toBe(WT1)
    })
  })

  it("scopePreview no-op 与作废：未移动提交不切换；鼠标介入作废预览且后续提交不越权跳", async () => {
    const proj2 = { ...project(), id: "proj2", worktree: "/other", sandboxes: ["/other/wt9"] }
    store.projects = [project(), proj2]
    store.projectStates = {
      default: { opened: ["proj1", "proj2"], currentProjectId: "proj1", currentWorkspaceId: null },
    }
    store.sessionsByProject = new Map()
    // 未移动（光标 = 当前行）：提交 no-op，仅清预览
    store.beginScopePreview()
    store.commitScopePreview()
    expect(store.scopeQuery.directory).toBe(ROOT)
    expect(store.scopePreview).toBeNull()
    // 移动后鼠标介入（openEntry 入口 cancelScopePreview）：预览作废，后续提交 no-op
    store.beginScopePreview()
    store.moveScopePreview(1)
    store.moveScopePreview(1)
    void store.openEntry("proj2")
    expect(store.scopePreview).toBeNull()
    await vi.waitFor(() => expect(store.currentProject?.id).toBe("proj2"))
    store.commitScopePreview()
    await Promise.resolve()
    expect(store.currentProject?.id).toBe("proj2")
    expect(store.scopeQuery.directory).toBe("/other")
  })

  it("scopePreview 边界：未 begin 直接 move 从当前行起步；当前行瞬态消失按虚拟边界起步", async () => {
    const proj2 = { ...project(), id: "proj2", worktree: "/other", sandboxes: ["/other/wt9"] }
    store.projects = [project(), proj2]
    // 当前行消失：currentProjectId=proj1 但 opened 已无 proj1（瞬态）
    store.projectStates = {
      default: { opened: ["proj2"], currentProjectId: "proj1", currentWorkspaceId: null },
    }
    store.sessionsByProject = new Map()
    // begin 落不到当前行（null，无高亮）；dir=1 首步落首行
    store.beginScopePreview()
    expect(store.scopePreview).toBeNull()
    store.moveScopePreview(1)
    expect(store.scopePreview).toEqual({ kind: "entry", key: "proj2" })
    // 提交仍可达（≠当前行 proj1）
    store.commitScopePreview()
    await vi.waitFor(() => expect(store.currentProject?.id).toBe("proj2"))
    // 未 begin 直接 move：从当前行起步（等价 begin+move）
    store.moveScopePreview(1)
    expect(store.scopePreview).toEqual({ kind: "ws", projectId: "proj2", directory: "/other/wt9" })
  })

  it("scopePreview 跳过删除中工作区：遍历不含该行，+1 越过 ws 行直落下一行", async () => {
    store.projects = [project()]
    store.projectStates = {
      default: { opened: ["proj1"], currentProjectId: "proj1", currentWorkspaceId: null },
    }
    store.sessionsByProject = new Map()
    // WT1 清理中：行序 entry:proj1 → ws:WT2（跳过 ws:WT1）
    store.deletingWorkspaces.add(`proj1\u0000${WT1}`)
    store.beginScopePreview()
    store.moveScopePreview(1)
    expect(store.scopePreview).toEqual({ kind: "ws", projectId: "proj1", directory: WT2 })
    store.commitScopePreview()
    await vi.waitFor(() => expect(store.scopeQuery.directory).toBe(WT2))
  })

  it("scopePreview 光标行进入删除态（预览期间鼠标触发删除）：提交 no-op，后续 move 从当前行重新起步", () => {
    store.projects = [project()]
    store.projectStates = {
      default: { opened: ["proj1"], currentProjectId: "proj1", currentWorkspaceId: null },
    }
    store.sessionsByProject = new Map()
    store.beginScopePreview()
    store.moveScopePreview(1) // ws:WT1
    store.moveScopePreview(1) // ws:WT2
    expect(store.scopePreview).toEqual({ kind: "ws", projectId: "proj1", directory: WT2 })
    // WT2 进入清理中：行被遍历排除
    store.deletingWorkspaces.add(`proj1\u0000${WT2}`)
    store.commitScopePreview()
    expect(store.scopeQuery.directory).toBe(ROOT) // 行已消失：提交 no-op 未切换
    // 预览已清：后续 move 从当前行（entry:proj1）起步，+1 落 ws:WT1（跳过 ws:WT2）
    store.moveScopePreview(1)
    expect(store.scopePreview).toEqual({ kind: "ws", projectId: "proj1", directory: WT1 })
  })
})

describe("关闭栈作用域内恢复（design-keyboard-shortcuts §2 修订 2026-10-12）", () => {
  it("跨项目条目不恢复、不切作用域：留在栈中（切回该作用域后可恢复）", () => {
    const proj2 = { ...project(), id: "proj2", worktree: "/other", sandboxes: ["/other/wt9"] }
    store.projects = [project(), proj2]
    store.projectStates = {
      default: { opened: ["proj1", "proj2"], currentProjectId: "proj1", currentWorkspaceId: null },
    }
    store.tabs = []
    store.closedTabs = [
      { kind: "diff", key: diffTabKey("/other/wt9"), projectId: "proj2", directory: "/other/wt9", title: "diff" },
    ]
    store.restoreClosedTab()
    // 作用域不动、不开 Tab、条目保留
    expect(store.scopeQuery.directory).toBe(ROOT)
    expect(store.tabs.length).toBe(0)
    expect(store.closedTabs.length).toBe(1)
  })

  it("同项目跨 worktree 条目同样不恢复；显式切到该 worktree 后恢复落位", () => {
    store.tabs = []
    store.closedTabs = [
      { kind: "diff", key: diffTabKey(WT1), projectId: "proj1", directory: WT1, title: "diff" },
    ]
    store.restoreClosedTab()
    expect(store.scopeQuery.directory).toBe(ROOT)
    expect(store.tabs.length).toBe(0)
    expect(store.closedTabs.length).toBe(1)
    // 用户显式切到 WT1 后（currentWorkspaceId 即 directory，sandboxes 含 WT1）
    store.projectStates.default.currentWorkspaceId = WT1
    store.restoreClosedTab()
    expect(store.scopeQuery.directory).toBe(WT1)
    expect(store.tabs.some((t) => t.key === diffTabKey(WT1))).toBe(true)
    expect(store.closedTabs.length).toBe(0)
  })

  it("chat 跨作用域条目不恢复：不发取消归档（updateSession 无调用）、条目保留", async () => {
    const s1 = session("s1", WT1, { created: 1, updated: 1 })
    const updates: string[] = []
    clientV2Of().updateSession = async (input: { id: string }) => {
      updates.push(input.id)
    }
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.tabs = []
    store.closedTabs = [
      { kind: "chat", key: "chat:s1", projectId: "proj1", directory: WT1, title: "s1" },
    ]
    store.activeTabKey = null
    store.restoreClosedTab()
    expect(store.tabs.length).toBe(0)
    expect(store.activeTabKey).toBeNull()
    expect(updates).toEqual([])
    expect(store.closedTabs.length).toBe(1)
  })

  it("混合栈：自栈顶向下找最近的当前作用域条目恢复，其余（跨作用域/更早）保留", () => {
    store.tabs = []
    store.closedTabs = [
      { kind: "file", key: `file:${ROOT}/old.md`, projectId: "proj1", directory: ROOT, title: "old.md" },
      { kind: "file", key: "file:/other/a.md", projectId: "proj2", directory: "/other", title: "a.md" },
      { kind: "file", key: `file:${WT1}/x.md`, projectId: "proj1", directory: WT1, title: "x.md" },
      { kind: "file", key: `file:${ROOT}/new.md`, projectId: "proj1", directory: ROOT, title: "new.md" },
    ]
    store.activeTabKey = null
    store.restoreClosedTab()
    expect(store.activeTabKey).toBe(`file:${ROOT}/new.md`)
    expect(store.closedTabs.length).toBe(3)
    expect(store.closedTabs.some((e) => e.key === `file:${ROOT}/old.md`)).toBe(true)
  })

  it("所属项目已关：条目同样跳过保留（directory ≠ 当前作用域）", () => {
    store.projectStates = {
      default: { opened: ["proj1"], currentProjectId: "proj1", currentWorkspaceId: null },
    }
    store.tabs = []
    store.closedTabs = [
      { kind: "file", key: "file:/closed-proj/a.md", projectId: "projX", directory: "/closed-proj", title: "a.md" },
    ]
    store.restoreClosedTab()
    expect(store.tabs.length).toBe(0)
    expect(store.activeTabKey).toBeNull()
    expect(store.scopeQuery.directory).toBe(ROOT)
    expect(store.closedTabs.length).toBe(1)
  })
})

describe("实时补开与实时收敛（design-tab-memory §17 修订 2026-09-02）", () => {
  const fire = (info: Session, type: "session.created" | "session.updated" = "session.created", dir = info.directory) => {
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent(dir, {
      type,
      properties: { info },
    })
  }

  it("当前作用域他端新建：末尾追加 Tab、不激活、记忆即时吸收", () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    store.activeTabKey = "chat:s1"
    store.tabMemory = { default: { [ROOT]: { projectId: "proj1", tabs: ["s1"], active: "s1" } } }

    const s2 = session("s2", ROOT, { created: 2, updated: 2 })
    fire(s2)
    // 末尾追加 + 不激活（他端新建不打断当前工作）
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s1", "chat:s2"])
    expect(store.activeTabKey).toBe("chat:s1")
    // 记忆即时吸收（重启/切回顺序保持）
    expect(store.tabMemory.default?.[ROOT]?.tabs).toEqual(["s1", "s2"])
    expect(store.tabMemory.default?.[ROOT]?.active).toBe("s1")
  })

  it("subagent 子会话 / 建即归档：合并不开 Tab（口径同 visibleSessions）", () => {
    const child = { ...session("sc", ROOT, { created: 2, updated: 2 }), parentID: "s1" }
    const archived = { ...session("sa", ROOT, { created: 3, updated: 3 }), time: { created: 3, updated: 3, archived: 9 } }
    fire(child)
    fire(archived)
    expect(store.tabs).toHaveLength(0)
    expect(store.findSession("sc")).not.toBeNull()
    expect(store.findSession("sa")).not.toBeNull()
  })

  it("非当前作用域目录：不开 Tab（留待 §17 切入补开）", () => {
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    fire(s2)
    expect(store.tabs).toHaveLength(0)
    expect(store.findSession("s2")).not.toBeNull()
  })

  it("他端归档（session.updated）：立即关 Tab（跨作用域）、激活回退、记忆收缩", () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    const s2 = { ...session("s2", WT1, { created: 2, updated: 2 }) }
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1, s2)]])
    // 跨作用域 Tab 也收敛（同 session.deleted 处置）
    store.tabs = [
      { kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT },
      { kind: "chat", key: "chat:s2", projectId: "proj1", title: "s2", directory: WT1 },
    ]
    store.activeTabKey = "chat:s1"
    store.tabMemory = {
      default: {
        [ROOT]: { projectId: "proj1", tabs: ["s1"], active: "s1" },
        [WT1]: { projectId: "proj1", tabs: ["s2"], active: "s2" },
      },
    }

    const archived2 = { ...s2, time: { created: 2, updated: 2, archived: 99 } }
    fire(archived2, "session.updated")
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s1"])
    expect(store.tabMemory.default?.[WT1]?.tabs).toEqual([])

    // 激活 Tab 被他端归档：回退同作用域相邻（此处无邻居 → null）
    const archived1 = { ...s1, time: { created: 1, updated: 1, archived: 99 } }
    fire(archived1, "session.updated")
    expect(store.tabs).toHaveLength(0)
    expect(store.activeTabKey).toBeNull()
  })

  it("他端取消归档（session.updated archived:0，契约实测）：当前作用域被动补开不激活；非当前作用域不开", () => {
    const s1 = { ...session("s1", ROOT, { created: 1, updated: 1 }), time: { created: 1, updated: 1, archived: 9 } }
    const s2 = { ...session("s2", WT1, { created: 2, updated: 2 }), time: { created: 2, updated: 2, archived: 9 } }
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1, s2)]])
    store.tabs = []
    store.activeTabKey = null

    // 非当前作用域（WT1）：合并不开
    fire({ ...s2, time: { created: 2, updated: 2, archived: 0 } }, "session.updated")
    expect(store.tabs).toHaveLength(0)
    // 当前作用域（ROOT）：末尾补开不激活
    fire({ ...s1, time: { created: 1, updated: 1, archived: 0 } }, "session.updated")
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s1"])
    expect(store.activeTabKey).toBeNull()
    expect(store.tabMemory.default?.[ROOT]?.tabs).toEqual(["s1"])
  })

  it("touch 类 session.updated（无归档变化、已有 Tab）：幂等无副作用", () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    store.activeTabKey = "chat:s1"
    fire({ ...s1, updated: 5 }, "session.updated")
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s1"])
    expect(store.tabs[0]!.title).toBe("s1")
  })

  it("本端关 Tab=归档流程在途：SSE 归档回环被抑制，本地路径收尾且关闭栈保留", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    let resolveArchive!: () => void
    const cv2a = (store as unknown as { client: Record<string, unknown> }).client
    cv2a.updateSession = () => new Promise<void>((r) => (resolveArchive = r))
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    store.activeTabKey = "chat:s1"

    const p = store.closeChatTab("s1", { streaming: false })
    // PATCH 在途期间 SSE 归档回环先到：不关 Tab（保 pushClosed 关闭栈条目）
    fire({ ...s1, time: { created: 1, updated: 1, archived: 99 } }, "session.updated")
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s1"])
    resolveArchive()
    await expect(p).resolves.toBe(true)
    expect(store.tabs).toHaveLength(0)
    expect(store.closedTabs.map((c) => c.key)).toEqual(["chat:s1"])
  })
})

describe("会话移动（design-session-tab-context-menu）", () => {
  function dispatchMoved(sid = "s1", directory = WT1, created = 10, projectID = "proj1") {
    ;(store as unknown as {
      handleEvent: (dir: string, ev: unknown, meta?: unknown) => void
    }).handleEvent(
      "global",
      {
        type: "session.moved",
        properties: { sessionID: sid, projectID, location: { directory }, subpath: "wt1" },
      },
      { created },
    )
  }

  function applySnapshot(directory: string, list: Session[]) {
    ;(store as unknown as {
      applySessionsSnapshot: (projectID: string, directory: string, sessions: Session[]) => void
    }).applySessionsSnapshot("proj1", directory, list)
  }

  it("moveSession：POST 在途防重，204 不提前改 location；运行中拒绝", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const pending = deferred<void>()
    const move = vi.fn(() => pending.promise)
    clientV2Of().moveSession = move

    const first = store.moveSession("s1", WT1)
    expect(await store.moveSession("s1", WT1)).toBe(false)
    expect(move).toHaveBeenCalledTimes(1)
    expect(move).toHaveBeenCalledWith("s1", WT1)
    expect(store.isSessionMoving("s1")).toBe(true)
    expect(store.findSession("s1")?.directory).toBe(ROOT)

    pending.resolve()
    await expect(first).resolves.toBe(true)
    expect(store.isSessionMoving("s1")).toBe(false)
    expect(store.findSession("s1")?.directory).toBe(ROOT)

    store.sessionStatus.set("s1", { type: "busy" })
    expect(await store.moveSession("s1", WT1)).toBe(false)
    expect(move).toHaveBeenCalledTimes(1)
  })

  it("跨项目目标接受（2026-12-22 放宽，design-session-move-cross-project §3.5）：已打开项目 canonical/库存皆合法，目标集外拒绝", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const OTHER = "/other"
    const proj2: Project = {
      id: "proj2",
      worktree: OTHER,
      vcs: "git",
      time: { created: 0, updated: 0 },
      sandboxes: [],
    }
    store.projects = [project(), proj2]
    store.projectStates = {
      default: { opened: ["proj1", "proj2"], currentProjectId: "proj1", currentWorkspaceId: null },
    }
    const move = vi.fn(async () => undefined)
    clientV2Of().moveSession = move

    // 他项目 canonical 目录接受（跨项目）
    await expect(store.moveSession("s1", OTHER)).resolves.toBe(true)
    expect(move).toHaveBeenCalledTimes(1)
    expect(move).toHaveBeenCalledWith("s1", OTHER)
    // 移动总是跟随（§3.6 真机修订）：POST 前激活被移动 Tab——relocateSession
    // 的 followsActive 据此在事件到达时切换作用域到目标
    expect(store.activeTabKey).toBe("chat:s1")

    // 任意目标集外路径拒绝——no-op 不发 POST（未打开项目行的精确闸门见下例）
    await expect(store.moveSession("s1", "/elsewhere")).resolves.toBe(false)
    expect(move).toHaveBeenCalledTimes(1)
  })

  it("目标集外精确口径：项目行存在但未打开（openedProjects 闸门）拒绝", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const proj3: Project = {
      id: "proj3",
      worktree: "/proj3",
      vcs: "git",
      time: { created: 0, updated: 0 },
      sandboxes: [],
    }
    // proj3 行在 projects 但 opened 不含（beforeEach 只开 proj1）——目标集外
    store.projects = [project(), proj3]
    const move = vi.fn(async () => undefined)
    clientV2Of().moveSession = move

    await expect(store.moveSession("s1", "/proj3")).resolves.toBe(false)
    expect(move).not.toHaveBeenCalled()
  })

  it("源项目未打开早退（design-session-move-cross-project §3.5）：不发 POST", async () => {
    // 僵尸会话记录：projectID 不在 openedProjects（源项目已关闭/快照间隙）
    const s9: Session = {
      id: "s9",
      projectID: "proj9",
      directory: ROOT,
      title: "s9",
      time: { created: 1, updated: 1 },
    }
    store.sessionsByProject.set("proj9", sessionsOf(s9))
    const move = vi.fn(async () => undefined)
    clientV2Of().moveSession = move

    await expect(store.moveSession("s9", WT1)).resolves.toBe(false)
    expect(move).not.toHaveBeenCalled()
  })

  it("移动总是跟随：源作用域回填用户原看的 Tab，不被相邻兜底覆盖（review #3）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    const s0 = session("s0", ROOT, { created: 2, updated: 2 })
    store.sessionsByProject.set("proj1", sessionsOf(s1, s0))
    store.tabs = [
      { kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT },
      { kind: "chat", key: "chat:s0", projectId: "proj1", title: "s0", directory: ROOT },
    ]
    store.activeTabKey = "chat:s0" // 用户正看 s0，右键后台 s1 移动
    const move = vi.fn(async () => undefined)
    clientV2Of().moveSession = move

    await store.moveSession("s1", WT1) // POST 前置激活 s1（跟随信号）
    expect(store.activeTabKey).toBe("chat:s1")
    dispatchMoved() // 事件到达：跟随目标作用域 + 源作用域回填 s0

    expect(store.activeTabKey).toBe("chat:s1")
    expect(store.scopeQuery.directory).toBe(WT1)
    const priv = store as unknown as { scopeActiveKeys: Map<string, string | null> }
    expect(priv.scopeActiveKeys.get(ROOT)).toBe("chat:s0")
    expect(store.tabMemory.default?.[ROOT]).toEqual({ projectId: "proj1", tabs: ["s0"], active: "s0" })
  })

  it("POST 失败保留激活：激活写回源作用域 scopeActiveKeys 与记忆（分支审查 #2）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    const move = vi.fn(async () => {
      throw new Error("boom")
    })
    clientV2Of().moveSession = move

    await expect(store.moveSession("s1", WT1)).resolves.toBe(false)
    // 失败保留激活（§3.6）——被移动 Tab 仍在源目录，激活态与作用域记忆一致
    expect(store.activeTabKey).toBe("chat:s1")
    const priv = store as unknown as { scopeActiveKeys: Map<string, string | null> }
    expect(priv.scopeActiveKeys.get(ROOT)).toBe("chat:s1")
    expect(store.tabMemory.default?.[ROOT]).toEqual({ projectId: "proj1", tabs: ["s1"], active: "s1" })
  })

  it("旧连接 move 回执不清除新连接的同会话在途守卫", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const oldPending = deferred<void>()
    const oldClient = clientV2Of()
    oldClient.moveSession = vi.fn(() => oldPending.promise)
    const first = store.moveSession("s1", WT1)

    ;(store as unknown as { teardownConnection: () => void }).teardownConnection()
    const newPending = deferred<void>()
    const newClient = { ...oldClient, moveSession: vi.fn(() => newPending.promise) }
    ;(store as unknown as { client: unknown }).client = newClient
    store.projects = [project()]
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const second = store.moveSession("s1", WT1)
    expect(store.isSessionMoving("s1")).toBe(true)

    oldPending.resolve()
    await expect(first).resolves.toBe(true)
    expect(store.isSessionMoving("s1")).toBe(true)
    newPending.resolve()
    await expect(second).resolves.toBe(true)
    expect(store.isSessionMoving("s1")).toBe(false)
  })

  it("session.moved 旁路目录闸门：激活跟随，Tab/草稿/消息保留，记忆与 pending 同步", () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    const s0 = session("s0", ROOT, { created: 1, updated: 1 })
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    store.sessionsByProject.set("proj1", sessionsOf(s1, s0, s2))
    store.tabs = [
      { kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT },
      { kind: "chat", key: "chat:s0", projectId: "proj1", title: "s0", directory: ROOT },
      { kind: "chat", key: "chat:s2", projectId: "proj1", title: "s2", directory: WT1 },
    ]
    store.activeTabKey = "chat:s1"
    store.tabMemory = {
      default: {
        [ROOT]: { projectId: "proj1", tabs: ["s1", "s0"], active: "s1" },
        [WT1]: { projectId: "proj1", tabs: ["s2"], active: "s2" },
      },
    }
    const priv = store as unknown as {
      scopeActiveKeys: Map<string, string | null>
      statusSources: Map<string, string>
    }
    priv.scopeActiveKeys.set(ROOT, "chat:s1")
    priv.scopeActiveKeys.set(WT1, "chat:s2")
    store.sessionStatus.set("s1", { type: "busy" })
    priv.statusSources.set("s1", ROOT)
    store.pendingPermissions.set("s1", {
      id: "per1",
      sessionID: "s1",
      type: "read",
      patterns: [],
      metadata: null,
      always: [],
      directory: ROOT,
    })
    store.pendingQuestions.set("frm1", {
      id: "frm1",
      sessionID: "s1",
      title: "q",
      fields: [],
      directory: ROOT,
    })
    store.setChatDraft("s1", "未发送草稿")
    seedMessages("s1", {
      info: { id: "msg1", sessionID: "s1", role: "user", time: { created: 1 } },
      parts: [],
    })

    dispatchMoved()

    expect(store.findSession("s1")).toMatchObject({ directory: WT1, projectID: "proj1", subpath: "wt1" })
    expect(store.findSession("s1")?.time.updated).toBe(10)
    expect(store.tabs.find((t) => t.key === "chat:s1")).toMatchObject({ directory: WT1, projectId: "proj1" })
    expect(store.activeTabKey).toBe("chat:s1")
    expect(store.scopeQuery.directory).toBe(WT1)
    expect(priv.scopeActiveKeys.get(ROOT)).toBe("chat:s0")
    expect(priv.scopeActiveKeys.get(WT1)).toBe("chat:s1")
    expect(store.tabMemory.default?.[ROOT]).toEqual({ projectId: "proj1", tabs: ["s0"], active: "s0" })
    expect(store.tabMemory.default?.[WT1]).toEqual({ projectId: "proj1", tabs: ["s2", "s1"], active: "s1" })
    // 移动落位 = 目标作用域末尾（真机修订 #3）：全局数组重插到 WT1 最后一个
    // Tab（s2）之后
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s0", "chat:s2", "chat:s1"])
    expect(priv.statusSources.get("s1")).toBe(WT1)
    expect(store.pendingPermissions.get("s1")?.directory).toBe(WT1)
    expect(store.pendingQuestions.get("frm1")?.directory).toBe(WT1)
    expect(store.chatDraftFor("s1")).toBe("未发送草稿")
    expect(store.messagesBySession.get("s1")?.has("msg1")).toBe(true)
  })

  it("移动落位 = 目标作用域末尾（真机修订 #3）：混序全局数组下落在最后一个 Tab 后", () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    store.sessionsByProject.set("proj1", sessionsOf(s1, s2))
    // 全局混序（真机复现形态）：目标作用域的 chat Tab 与非 chat Tab 之间夹着
    // 源作用域 Tab——原槽位投影落在最后一个 chat Tab 后、其他 Tab 前
    store.tabs = [
      { kind: "chat", key: "chat:s2", projectId: "proj1", title: "s2", directory: WT1 },
      { kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT },
      { kind: "file", key: "file:x", projectId: "proj1", title: "x", directory: WT1 },
    ] as typeof store.tabs
    store.activeTabKey = "chat:s1"

    dispatchMoved()

    // 重插到 WT1 最后一个 Tab（file:x）之后——被移动 Tab = 目标作用域末位
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s2", "file:x", "chat:s1"])
    expect(store.activeTabKey).toBe("chat:s1")
  })

  it("目标 worktree 尚未入库存时保留状态，旧库存或失败库存对账也不得误卸载", async () => {
    const discovered = "/repo/.git/opencode-worktrees/discovered"
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    store.activeTabKey = "chat:s1"
    store.setChatDraft("s1", "保留草稿")
    seedMessages("s1", {
      info: { id: "msg1", sessionID: "s1", role: "user", time: { created: 1 } },
      parts: [],
    })
    const client = clientV2Of()
    client.refreshWorktrees = async () => {}
    client.listWorktrees = async () => [
      { directory: ROOT },
      { directory: WT1, strategy: "git" },
      { directory: WT2, strategy: "git" },
    ]

    dispatchMoved("s1", discovered)
    await store.syncWorktrees()

    expect(store.findSession("s1")?.directory).toBe(discovered)
    expect(store.tabs).toHaveLength(1)
    expect(store.tabs[0]?.directory).toBe(discovered)
    expect(store.scopeQuery.directory).toBe(discovered)
    expect(store.chatDraftFor("s1")).toBe("保留草稿")
    expect(store.messagesBySession.get("s1")?.has("msg1")).toBe(true)
    expect(store.projects[0]?.sandboxes).toContain(discovered)

    client.listWorktrees = async () => {
      throw new Error("inventory unavailable")
    }
    await store.syncWorktrees()
    expect(store.tabs).toHaveLength(1)
    expect(store.scopeQuery.directory).toBe(discovered)
    expect(store.chatDraftFor("s1")).toBe("保留草稿")
  })

  it("后台 Tab 移动不切换当前作用域，也不抢占激活", () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    const s0 = session("s0", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1, s0))
    store.tabs = [
      { kind: "chat", key: "chat:s0", projectId: "proj1", title: "s0", directory: ROOT },
      { kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT },
    ]
    store.activeTabKey = "chat:s0"

    dispatchMoved()

    expect(store.scopeQuery.directory).toBe(ROOT)
    expect(store.activeTabKey).toBe("chat:s0")
    expect(store.tabs.find((t) => t.key === "chat:s1")?.directory).toBe(WT1)
  })

  it("移动与重命名在途交错时，迟到 PATCH 回执只合并标题", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    const pending = deferred<void>()
    clientV2Of().updateSession = vi.fn(() => pending.promise)
    const renaming = store.renameSession("s1", "新标题")

    dispatchMoved()
    pending.resolve()
    await expect(renaming).resolves.toBe(true)

    expect(store.findSession("s1")).toMatchObject({ directory: WT1, title: "新标题" })
    expect(store.tabs[0]).toMatchObject({ directory: WT1, title: "新标题" })
  })

  it("目标目录新快照兜底移动（SSE 丢失），旧源快照不得回卷", () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]

    applySnapshot(WT1, [{ ...s1, directory: WT1, time: { created: 1, updated: 10 } }])
    expect(store.findSession("s1")?.directory).toBe(WT1)
    expect(store.tabs[0]?.directory).toBe(WT1)

    applySnapshot(ROOT, [{ ...s1, title: "旧源标题", time: { created: 1, updated: 9 } }])
    expect(store.findSession("s1")).toMatchObject({ directory: WT1, title: "s1" })
    expect(store.tabs[0]?.directory).toBe(WT1)
  })

  it("快照兜底移动保留本地较新的 idle/viewed 水位", () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1, idle: 8, viewed: 9 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]

    applySnapshot(WT1, [
      { ...s1, directory: WT1, time: { created: 1, updated: 10, idle: 7, viewed: 8 } },
    ])

    expect(store.findSession("s1")?.time).toMatchObject({ updated: 10, idle: 8, viewed: 9 })
  })

  it("移出打开项目且无 local/Tab 锚点后，旧源快照仍不得复活会话", () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    dispatchMoved("s1", "/other-project", 10, "proj2")
    expect(store.findSession("s1")).toBeNull()
    expect(store.tabs).toHaveLength(0)

    applySnapshot(ROOT, [{ ...s1, time: { created: 1, updated: 9 } }])

    expect(store.findSession("s1")).toBeNull()
  })

  it("源空快照先到时保留 Tab 锚点，目标快照随后完成移动", () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]

    applySnapshot(ROOT, [])
    expect(store.findSession("s1")).toBeNull()
    expect(store.tabs).toHaveLength(1)
    applySnapshot(WT1, [{ ...s1, directory: WT1, time: { created: 1, updated: 10 } }])

    expect(store.findSession("s1")?.directory).toBe(WT1)
    expect(store.tabs[0]?.directory).toBe(WT1)
  })
})

describe("会话 Tab 拖放移动（design-session-tab-drag-move）", () => {
  it("拖拽登记/目标生命周期：begin 重置目标、take 取走并清空、cancel 兜底", () => {
    store.beginChatTabDrag({ sessionID: "s1", projectId: "proj1", directory: ROOT })
    expect(store.draggingChatTab).toEqual({ sessionID: "s1", projectId: "proj1", directory: ROOT })
    expect(store.sessionDropTarget).toBeNull()

    store.setSessionDropTarget(WT1)
    expect(store.sessionDropTarget).toBe(WT1)
    store.setSessionDropTarget(WT1) // 同值幂等（dragover 高频）
    expect(store.sessionDropTarget).toBe(WT1)

    expect(store.takeSessionDropTarget()).toBe(WT1)
    expect(store.draggingChatTab).toBeNull()
    expect(store.sessionDropTarget).toBeNull()
    // 无登记时再取 = null（dragend 回退重排序提交）
    expect(store.takeSessionDropTarget()).toBeNull()

    // 上次拖拽残留目标经 begin 重置（不自泄）
    store.setSessionDropTarget(WT2)
    store.beginChatTabDrag({ sessionID: "s2", projectId: "proj1", directory: WT1 })
    expect(store.sessionDropTarget).toBeNull()
    store.cancelChatTabDrag()
    expect(store.draggingChatTab).toBeNull()
    expect(store.sessionDropTarget).toBeNull()
  })

  it("moveSessionConfirmed：进行中 → interrupt 先停、主动置 idle 后移动", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.sessionStatus.set("s1", { type: "busy" })
    const interrupt = vi.fn(async () => {})
    const move = vi.fn(async () => {})
    Object.assign(clientV2Of(), { interrupt, moveSession: move })

    await expect(store.moveSessionConfirmed("s1", WT1)).resolves.toBe(true)
    expect(interrupt).toHaveBeenCalledWith("s1")
    // SSE idle 投影晚于回执的竞态：主动置 idle 放行 moveSession 的 active 守卫
    expect(store.isSessionActive("s1")).toBe(false)
    expect(move).toHaveBeenCalledWith("s1", WT1)
  })

  it("moveSessionConfirmed：interrupt 失败不移（保守口径），错误只落日志", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.sessionStatus.set("s1", { type: "busy" })
    const move = vi.fn(async () => {})
    Object.assign(clientV2Of(), {
      interrupt: vi.fn(async () => {
        throw new Error("boom")
      }),
      moveSession: move,
    })

    await expect(store.moveSessionConfirmed("s1", WT1)).resolves.toBe(false)
    expect(move).not.toHaveBeenCalled()
    // 会话可能仍在运行：状态不被破坏（仍 active，后续入口照常禁用/确认）
    expect(store.isSessionActive("s1")).toBe(true)
    // 操作错误不进 connectionError（2026-12-22 修订）：只落日志
    expect(store.connectionError).toBeNull()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it("moveSessionConfirmed：确认时已空闲 → 跳过停止直接移动", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    const interrupt = vi.fn(async () => {})
    const move = vi.fn(async () => {})
    Object.assign(clientV2Of(), { interrupt, moveSession: move })

    await expect(store.moveSessionConfirmed("s1", WT1)).resolves.toBe(true)
    expect(interrupt).not.toHaveBeenCalled()
    expect(move).toHaveBeenCalledWith("s1", WT1)
  })
})

describe("Tab 拖拽重排与重命名（design-tab-drag-rename）", () => {
  it("applyTabOrder 按预览 DOM 序整体重排（所见即所得）", () => {
    store.tabs = [
      { kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT },
      { kind: "chat", key: "chat:s2", projectId: "proj1", title: "s2", directory: ROOT },
      { kind: "file", key: `file:${ROOT}/a.md`, projectId: "proj1", title: "a.md", directory: ROOT },
    ]
    store.applyTabOrder(["chat:s2", `file:${ROOT}/a.md`, "chat:s1"])
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s2", `file:${ROOT}/a.md`, "chat:s1"])
  })

  it("applyTabOrder chat 顺序经记忆派生落盘；跨作用域 Tab 槽位与相对顺序不受扰", () => {
    store.tabs = [
      { kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT },
      { kind: "chat", key: "chat:wt", projectId: "proj1", title: "wt", directory: WT1 },
      { kind: "chat", key: "chat:s2", projectId: "proj1", title: "s2", directory: ROOT },
    ]
    store.activeTabKey = "chat:s1"
    // keys 仅覆盖 ROOT 作用域可见 Tab（松手时 Tab 条 DOM 序）
    store.applyTabOrder(["chat:s2", "chat:s1"])
    // 逐槽回填：wt 槽位不动，ROOT 作用域投影 = [s2, s1]
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s2", "chat:wt", "chat:s1"])
    // ROOT 作用域记忆 = [s2, s1]（wt 不参与）
    const mem = store.tabMemory.default?.[ROOT]
    expect(mem?.tabs).toEqual(["s2", "s1"])
  })

  it("renameSession：成功合并会话 + Tab 标题即时同步", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      listSessions: async () => ({ data: [], cursor: {} }),
      listProjects: async () => [project()].map(wireProject),
      updateSession: async () => {},
    })
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    const ok = await store.renameSession("s1", "新标题")
    expect(ok).toBe(true)
    expect(store.findSession("s1")?.title).toBe("新标题")
    expect(store.tabs[0]!.title).toBe("新标题")
  })

  it("renameSession 失败：错误只落日志、标题不变", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      updateSession: async () => {
        throw new Error("boom")
      },
    })
    const cv2r = (store as unknown as { client: Record<string, unknown> }).client
    cv2r.updateSession = async () => {
      throw new Error("boom")
    }
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    const ok = await store.renameSession("s1", "x")
    expect(ok).toBe(false)
    // 操作错误不进 connectionError（2026-12-22 修订）：只落日志
    expect(store.connectionError).toBeNull()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
    expect(store.tabs[0]!.title).toBe("s1")
  })

  it("forkSession fire-and-forget：REST 完成合并快照 + 当前作用域被动补开（不激活）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    clientV2Of().forkSession = async (id: string) => {
      expect(id).toBe("s1")
      return { id: "s9", projectID: "proj1", time: { created: 9, updated: 9 }, location: { directory: ROOT } }
    }
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    store.activeTabKey = "chat:s1"

    store.forkSession("s1")
    await new Promise((r) => setTimeout(r, 0))
    // v2 fork 无 directory 参数（location 作用域经 middleware）——原 calledDir 断言删除
    expect(store.findSession("s9")?.id).toBe("s9")
    // 被动补开（REST 兜底同 SSE 路径）：末尾追加、不激活不抢焦点
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s1", "chat:s9"])
    expect(store.activeTabKey).toBe("chat:s1")
  })

  it("forkSession：directory 直传优先——本地无源会话记录（僵尸 Tab）也能发起", async () => {
    clientV2Of().forkSession = async () => ({
      id: "s9",
      projectID: "proj1",
      time: { created: 9, updated: 9 },
      location: { directory: WT1 },
    })
    // sessionsByProject 无 s1（快照间隙/他端已删本地未同步）
    store.sessionsByProject = new Map([["proj1", sessionsOf()]])
    store.forkSession("s1", { directory: WT1 })
    await new Promise((r) => setTimeout(r, 0))
    // WT1 非当前作用域（scope=ROOT）：合并快照但不开 Tab（切回时 §17 补开）
    expect(store.findSession("s9")?.id).toBe("s9")
    expect(store.tabs).toHaveLength(0)
  })

  it("forkSession：SSE session.created 先到即被动开（不激活），REST 完成幂等不重复", async () => {
    const s1 = session("s1", WT1, { created: 1, updated: 1 })
    const forked = session("s9", WT1, { created: 9, updated: 9 })
    let resolveRest!: (v: { id: string; projectID: string; time: { created: number; updated: number }; location: { directory: string } }) => void
    clientV2Of().forkSession = () =>
      new Promise((r) =>
        (resolveRest = r),
      )
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: WT1 }]
    store.activeTabKey = "chat:s1"
    store.projectStates.default.currentWorkspaceId = WT1

    store.forkSession("s1")
    // REST 未决期间，server 建壳即发的 session.created 到达 → 实时补开（不激活）
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent(WT1, {
      type: "session.created",
      properties: { info: forked },
    })
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s1", "chat:s9"])
    expect(store.activeTabKey).toBe("chat:s1")

    resolveRest({ id: "s9", projectID: "proj1", time: { created: 9, updated: 9 }, location: { directory: WT1 } })
    await new Promise((r) => setTimeout(r, 0))
    // 幂等收敛：不重复开 Tab、激活不被顶替
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s1", "chat:s9"])
    expect(store.activeTabKey).toBe("chat:s1")
    expect(store.findSession("s9")?.id).toBe("s9")
  })

  it("forkSession 迟到快照不回卷：REST 响应前的归档/重命名不被旧快照覆盖、不复活已关 Tab", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    // REST 响应 = 复制完成时刻（updated 9）；此后用户关 Tab=归档（updated 99 已先经事件到达本地）
    clientV2Of().forkSession = async () => ({
      id: "s9",
      projectID: "proj1",
      time: { created: 9, updated: 9 },
      location: { directory: ROOT },
    })
    store.sessionsByProject = new Map([
      ["proj1", sessionsOf(s1, { ...session("s9", ROOT, { created: 9, updated: 99 }), time: { created: 9, updated: 99, archived: 88 }, title: "已重命名" } as Session)],
    ])
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    store.activeTabKey = "chat:s1"

    store.forkSession("s1")
    await new Promise((r) => setTimeout(r, 0))
    // 本地记录更新（99）> 迟到快照（9）：跳过合并与补开——不复活已关 Tab、不洗回标题
    expect(store.findSession("s9")?.time.archived).toBe(88)
    expect(store.findSession("s9")?.title).toBe("已重命名")
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s1"])
  })

  it("forkSession 失败：错误只落日志、不开 Tab", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    clientV2Of().forkSession = async () => {
      throw new Error("fork failed")
    }
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    store.forkSession("s1")
    await new Promise((r) => setTimeout(r, 0))
    // 操作错误不进 connectionError（2026-12-22 修订）：只落日志
    expect(store.connectionError).toBeNull()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s1"])
  })

  it("forkSession：directory 与本地会话记录双双缺失时不发请求", async () => {
    let called = 0
    clientV2Of().forkSession = async () => {
      called++
      return { id: "s9", projectID: "proj1", time: { created: 9, updated: 9 }, location: { directory: ROOT } }
    }
    store.sessionsByProject = new Map([["proj1", sessionsOf()]])
    store.forkSession("ghost")
    await new Promise((r) => setTimeout(r, 0))
    expect(called).toBe(0)
  })
})

describe("applyTabOrder 防御（design-tab-drag-rename §1 修订）", () => {
  it("未知键忽略 + 重复键去重：其余键仍按预览序重排（拖拽中列表变化的防御）", () => {
    store.tabs = [
      { kind: "file", key: "file:/1", projectId: "proj1", title: "1", directory: ROOT },
      { kind: "file", key: "file:/2", projectId: "proj1", title: "2", directory: ROOT },
      { kind: "file", key: "file:/3", projectId: "proj1", title: "3", directory: ROOT },
    ]
    store.applyTabOrder(["file:/3", "file:/ghost", "file:/1", "file:/1"])
    expect(store.tabs.map((t) => t.key)).toEqual(["file:/3", "file:/2", "file:/1"])
  })

  it("纯 file Tab 重排不写记忆（write discipline 同旧 moveTab：仅含 chat 才同步）", () => {
    store.tabs = [
      { kind: "file", key: "file:/1", projectId: "proj1", title: "1", directory: ROOT },
      { kind: "file", key: "file:/2", projectId: "proj1", title: "2", directory: ROOT },
    ]
    store.applyTabOrder(["file:/2", "file:/1"])
    expect(store.tabs.map((t) => t.key)).toEqual(["file:/2", "file:/1"])
    expect(store.tabMemory.default?.[ROOT]).toBeUndefined()
  })

  it("顺序无变化早退：同序提交 no-op 不动顺序、不发通知", () => {
    store.tabs = [
      { kind: "file", key: "file:/1", projectId: "proj1", title: "1", directory: ROOT },
      { kind: "file", key: "file:/2", projectId: "proj1", title: "2", directory: ROOT },
    ]
    let notified = 0
    const unsub = store.subscribe(() => notified++)
    store.applyTabOrder(["file:/1", "file:/2"])
    unsub()
    expect(store.tabs.map((t) => t.key)).toEqual(["file:/1", "file:/2"])
    // 早退的可观测差异：零 emit（顺序断言在无早退实现下同样通过，无判别力）
    expect(notified).toBe(0)
  })
})

describe("文件引用（design-file-reference）", () => {
  const ref = (path: string, abs: string, isDir = false) => ({
    path,
    absolute: abs,
    filename: abs.split("/").pop() ?? abs,
    isDir,
  })

  it("增删去重：同 absolute 不重复；remove 清空后删条目", () => {
    store.addFileRef("s1", ref("a.ts", "/repo/a.ts"))
    store.addFileRef("s1", ref("a.ts", "/repo/a.ts"))
    store.addFileRef("s1", ref("src/", "/repo/src", true))
    expect(store.fileRefsFor("s1").length).toBe(2)
    store.removeFileRef("s1", "/repo/a.ts")
    expect(store.fileRefsFor("s1").length).toBe(1)
    store.removeFileRef("s1", "/repo/src")
    expect(store.fileRefsFor("s1").length).toBe(0)
  })

  it("引用体积预检（design-session-attachments §2b）：超限标 tooLarge、限内/null 不标；删除占位恢复", async () => {
    const d = (window as unknown as { desktop: { fsStatSize: (p: string) => Promise<number | null> } }).desktop
    ;(d.fsStatSize as ReturnType<typeof vi.fn>).mockImplementation(
      async (p: string) => (p === "/repo/big.zst" ? 142257177 : p === "/repo/mid.ts" ? 1024 : null),
    )
    store.addFileRef("s1", ref("big.zst", "/repo/big.zst"))
    store.addFileRef("s1", ref("mid.ts", "/repo/mid.ts"))
    store.addFileRef("s1", ref("dir/", "/repo/dir", true)) // 目录不预检
    await waitFor(() => expect(store.fileRefsFor("s1").find((r) => r.absolute === "/repo/big.zst")?.tooLarge).toBe(true))
    expect(store.fileRefsFor("s1").find((r) => r.absolute === "/repo/mid.ts")?.tooLarge).toBeUndefined()
    expect(store.fileRefsFor("s1").find((r) => r.absolute === "/repo/dir")?.tooLarge).toBeUndefined()
    // 删除超限占位 → 状态恢复（发送置灰条件由 UI 读 tooLarge 计算）
    store.removeFileRef("s1", "/repo/big.zst")
    expect(store.fileRefsFor("s1").some((r) => r.tooLarge)).toBe(false)
  })

  it("sendPrompt 过滤超限条目（design-session-attachments §2b 防御层）：tooLarge 引用/附件不进 files", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    const sentBox: { v: { text: string; files?: Array<{ uri: string; name?: string }> } | null } = { v: null }
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      ...clientV2Of(),
      prompt: async (_id: string, input: { text: string; files?: Array<{ uri: string; name?: string }> }) => {
        sentBox.v = input
        return { id: "" }
      },
    })
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.addFileRef("s1", { ...ref("big.zst", "/repo/big.zst"), tooLarge: true })
    store.addFileRef("s1", ref("ok.ts", "/repo/ok.ts"))
    const bigAtt: Attachment = {
      id: "att_big",
      mime: "application/octet-stream",
      filename: "big.bin",
      dataUrl: "",
      isImage: false,
      tooLarge: true,
    }
    const res = await store.sendPrompt("s1", "看下", store.fileRefsFor("s1"), [bigAtt])
    expect(res.ok).toBe(true)
    expect(sentBox.v?.files).toEqual([{ uri: "file:///repo/ok.ts", name: "ok.ts" }])
    // 纯占位 + 无文本：过滤后全空 → empty 守卫（不发零宽空格裸消息）
    const only = await store.sendPrompt("s1", "", [{ ...ref("big.zst", "/repo/big.zst"), tooLarge: true }], [bigAtt])
    expect(only).toEqual({ ok: false, error: "empty" })
  })

  it("sendPrompt parts 构造：文本 + 引用 file part（absolute file:// + source）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    const sentBox: { v: { text: string; files?: Array<{ uri: string; name?: string }> } | null } = { v: null }
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      ...clientV2Of(),
      prompt: async (_id: string, input: { text: string; files?: Array<{ uri: string; name?: string }> }) => {
        sentBox.v = input
        return { id: "" }
      },
    })
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.addFileRef("s1", ref("src/a.ts", `${ROOT}/src/a.ts`))
    store.addFileRef("s1", ref("docs/", `${ROOT}/docs`, true))
    const res = await store.sendPrompt("s1", "看下这些", store.fileRefsFor("s1"))
    expect(res.ok).toBe(true)
    // v2 payload：text + files（v1 file part 的 mime/source 不上送——server 自行读取）；
    // id = 铸造 msg_ 锚（design-optimistic-id-anchor，动态值不逐字断言）
    expect(sentBox.v).toEqual(
      expect.objectContaining({
        text: "看下这些",
        files: [
          { uri: `file://${ROOT}/src/a.ts`, name: "a.ts" },
          { uri: `file://${ROOT}/docs`, name: "docs" },
        ],
      }),
    )
    // 发送成功引用即清（乐观消息仍带 refs 快照）
    expect(store.fileRefsFor("s1").length).toBe(0)
    expect(store.optimisticBySession.get("s1")![0]!.refs?.length).toBe(2)
  })

  it("纯引用发送合法；全空拒绝", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    const sentBox: { v: { text: string; files?: Array<{ uri: string }> } | null } = { v: null }
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      ...clientV2Of(),
      prompt: async (_id: string, input: { text: string; files?: Array<{ uri: string }> }) => {
        sentBox.v = input
        return { id: "" }
      },
    })
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.addFileRef("s1", ref("a.ts", `${ROOT}/a.ts`))
    const res = await store.sendPrompt("s1", "", store.fileRefsFor("s1"))
    expect(res.ok).toBe(true)
    // 纯引用合法：text 用占位 "."（v2 text 必填，全空仍拒绝在入口守卫）
    expect(sentBox.v?.files?.length).toBe(1)
    // 纯附件/纯引用：零宽空格占位（v2 text 必填，v1 语义回显只有 chip）
    expect(sentBox.v?.text).toBe("\u200b")
    const empty = await store.sendPrompt("s1", "", [])
    expect(empty.ok).toBe(false)
  })

  it("发送失败：引用保留供重发（乐观撤回）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      ...clientV2Of(),
      prompt: async () => {
        throw new Error("net down")
      },
    })
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.addFileRef("s1", ref("a.ts", `${ROOT}/a.ts`))
    const res = await store.sendPrompt("s1", "x", store.fileRefsFor("s1"))
    expect(res.ok).toBe(false)
    expect(store.fileRefsFor("s1").length).toBe(1)
    expect(store.optimisticBySession.get("s1")?.length ?? 0).toBe(0)
  })

  it("sendCommand 携带引用 files（v2 {uri,name}）；成功清引用", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    let cmdBody: { files?: unknown[] } = {}
    clientV2Of().sendCommand = async (
      _id: string,
      _cmd: string,
      _args: string | undefined,
      files?: Array<{ uri: string; name?: string }>,
    ) => {
      cmdBody = { files }
    }
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.addFileRef("s1", ref("a.ts", `${ROOT}/a.ts`))
    const refs = store.fileRefsFor("s1")
    const res = await store.sendCommand("s1", "init", "", refs)
    expect(res.ok).toBe(true)
    expect(cmdBody.files?.length).toBe(1)
    expect(store.fileRefsFor("s1").length).toBe(0)
  })

  it("清理挂点：关 chat Tab / 会话卸载清引用；非 chat 关闭不动他键", () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    store.addFileRef("s1", ref("a.ts", `${ROOT}/a.ts`))
    store.addFileRef(ROOT, ref("b.ts", `${ROOT}/b.ts`))
    store.closeTab("chat:s1")
    expect(store.fileRefsFor("s1").length).toBe(0)
    expect(store.fileRefsFor(ROOT).length).toBe(1)
  })
})

describe("终端 Tab（design-terminal-tab）", () => {
  function ptyClient(pty = { id: "pty_1", title: "bash", command: "bash", cwd: ROOT, status: "running", pid: 1 }) {
    const calls: string[] = []
    // v2 client fake（M6b 换绑）：pty 方法覆盖在既有 fake 上（保住 listSessions
    // 等基础面——其余路径仍会调用）+ ptyWsOrigin（URL 组装用）
    const c = clientV2Of()
    c.createPty = async (dir: string, body: { command?: string }) => {
      calls.push(`create:${dir}:${body.command}`)
      return { ...pty, cwd: dir }
    }
    c.updatePtySize = async () => pty
    c.deletePty = async (id: string) => {
      calls.push(`delete:${id}`)
    }
    c.ptyConnectToken = async () => ({ ticket: "tkt", expires_in: 30 })
    c.ptyWsOrigin = () => "ws://127.0.0.1:1"
    return calls
  }

  it("openTerminalTab：省略 command（走 server $SHELL）+ cwd = 作用域目录 + Tab 归作用域", async () => {
    const calls = ptyClient()
    const ok = await store.openTerminalTab()
    expect(ok).toBe(true)
    expect(calls).toEqual([`create:${ROOT}:undefined`])
    expect(store.tabs.some((t) => t.key === "terminal:pty_1" && t.directory === ROOT)).toBe(true)
    expect(store.activeTabKey).toBe("terminal:pty_1")
    expect(store.ptyRuntimeFor("pty_1")).toEqual({ exited: false, disconnected: false, title: "bash", attached: false })
  })

  it("openTerminalTab 显示环境注入（design-terminal-tab §1.1）：回环 server 随 body.env 回填主进程显示切片", async () => {
    const bodies: Array<{ command?: string; env?: Record<string, string> }> = []
    clientV2Of().createPty = async (
      _dir: string,
      body: { command?: string; env?: Record<string, string> },
    ) => {
      bodies.push(body)
      return { id: "pty_1", title: "bash", command: "bash", cwd: ROOT, status: "running", pid: 1 }
    }
    store.managedBaseUrl = "http://127.0.0.1:15120"
    ;(window as unknown as { desktop: Record<string, unknown> }).desktop.ptyDisplayEnv = async () => ({
      DISPLAY: ":0",
      WAYLAND_DISPLAY: "wayland-1",
      XDG_RUNTIME_DIR: "/run/user/1000",
    })
    await store.openTerminalTab()
    expect(bodies[0]?.env).toEqual({
      DISPLAY: ":0",
      WAYLAND_DISPLAY: "wayland-1",
      XDG_RUNTIME_DIR: "/run/user/1000",
    })
  })

  it("远程 attach server 不注入（DISPLAY 语义属远端，覆盖破坏 ssh -X 等）；空切片/IPC 失败同不注入", async () => {
    const bodies: Array<{ env?: Record<string, string> }> = []
    let seq = 0
    clientV2Of().createPty = async (_dir: string, body: { env?: Record<string, string> }) => {
      bodies.push(body)
      seq += 1
      return { id: `pty_${seq}`, title: "bash", command: "bash", cwd: ROOT, status: "running", pid: seq }
    }
    const desktop = (window as unknown as { desktop: Record<string, unknown> }).desktop
    const spy = vi.fn(async () => ({ DISPLAY: ":0" }))
    // 远程 baseUrl：IPC 通道不该被触达（profile id 对齐 projectStates 键 "default"，
    // 保证 scopeDirectory 非空走到 createPty）
    store.profiles = [{ id: "default", name: "a", baseUrl: "http://192.168.1.5:15120", mode: "attach" }]
    store.activeProfileId = "default"
    desktop.ptyDisplayEnv = spy
    await store.openTerminalTab()
    expect(bodies[0]?.env).toBeUndefined()
    expect(spy).not.toHaveBeenCalled()
    // 回环但空切片（无显示环境/非图形会话）→ 不注入、终端照建
    store.managedBaseUrl = "http://127.0.0.1:15120"
    desktop.ptyDisplayEnv = async () => ({})
    expect(await store.openTerminalTab()).toBe(true)
    expect(bodies[1]?.env).toBeUndefined()
    // 回环但 IPC reject → 不注入、终端照建（创建不被显示环境阻塞）
    desktop.ptyDisplayEnv = async () => {
      throw new Error("ipc down")
    }
    expect(await store.openTerminalTab()).toBe(true)
    expect(bodies[2]?.env).toBeUndefined()
  })

  it("markPtyDisconnected：断连标记置位/清除（关 Tab 免确认判定用）；exited 后 no-op", async () => {
    ptyClient()
    await store.openTerminalTab()
    store.markPtyDisconnected("pty_1", true)
    expect(store.ptyRuntimeFor("pty_1")?.disconnected).toBe(true)
    store.markPtyDisconnected("pty_1", false)
    expect(store.ptyRuntimeFor("pty_1")?.disconnected).toBe(false)
    store.markPtyExited("pty_1")
    store.markPtyDisconnected("pty_1", true)
    expect(store.ptyRuntimeFor("pty_1")?.disconnected).toBe(false)
  })

  it("closeTerminalTab：DELETE pty + 关 Tab + 入关闭栈", async () => {
    const calls = ptyClient()
    await store.openTerminalTab()
    await store.closeTerminalTab("pty_1")
    expect(calls).toEqual([`create:${ROOT}:undefined`, "delete:pty_1"])
    expect(store.tabs.length).toBe(0)
    expect(store.closedTabs.some((e) => e.kind === "terminal" && e.directory === ROOT)).toBe(true)
    expect(store.ptyRuntimeFor("pty_1")).toBeNull()
  })

  it("已退出 pty 关 Tab 不再 DELETE", async () => {
    const calls = ptyClient()
    await store.openTerminalTab()
    store.markPtyExited("pty_1")
    await store.closeTerminalTab("pty_1")
    expect(calls).toEqual([`create:${ROOT}:undefined`])
  })

  it("restoreClosedTab terminal 分支：当前作用域内条目原目录新建（新 pty id）", async () => {
    const calls = ptyClient()
    store.tabs = []
    store.closedTabs = [
      { kind: "terminal", key: "terminal:pty_old", projectId: "proj1", directory: WT1, title: "bash" },
    ]
    // 作用域内恢复（2026-10-12 修订）：当前作用域 = WT1（条目 directory）
    store.projectStates.default.currentWorkspaceId = WT1
    store.restoreClosedTab()
    await vi.waitFor(() => expect(calls).toEqual([`create:${WT1}:undefined`]))
    expect(store.tabs[0]!.directory).toBe(WT1)
  })

  it("restoreClosedTab terminal 分支：条目属其他 worktree 不恢复（栈中保留）", async () => {
    const calls = ptyClient()
    store.tabs = []
    store.closedTabs = [
      { kind: "terminal", key: "terminal:pty_old", projectId: "proj1", directory: WT1, title: "bash" },
    ]
    store.restoreClosedTab()
    expect(calls).toEqual([])
    expect(store.tabs.length).toBe(0)
    expect(store.closedTabs.length).toBe(1)
  })

  it("closeProject：该目录运行中 pty 被杀（防孤儿）", async () => {
    const calls = ptyClient()
    await store.openTerminalTab()
    await store.closeProject("proj1")
    expect(calls.some((c) => c === "delete:pty_1")).toBe(true)
    expect(store.tabs.length).toBe(0)
  })

  it("removeWorkspace pty 预杀（§3.5 评审 blocker）：deletePty 先于 deleteWorktree 且仅一次（幂等，unload 二次调用不再发）", async () => {
    const seq: string[] = []
    const c = clientV2Of()
    c.deleteWorktree = async (_p: string, d: string) => {
      seq.push(`deleteWorktree:${d}`)
    }
    c.listWorktrees = async () => [{ directory: ROOT }, { directory: WT2, strategy: "git" }]
    c.deletePty = async (id: string, d: string) => {
      seq.push(`deletePty:${id}:${d}`)
    }
    c.ptyWsOrigin = () => "ws://127.0.0.1:1"
    // 死目录上放一个 live 终端 Tab（未退出的 runtime）
    store.tabs = [
      { kind: "terminal", key: "terminal:pty_live", projectId: "proj1", directory: WT1, title: "bash" },
    ]
    ;(store as unknown as { ptyRuntimes: Map<string, { exited: boolean }> }).ptyRuntimes.set("pty_live", {
      exited: false,
    })
    projectList = [{ ...project(), sandboxes: [WT1, WT2] }]
    await store.syncWorktrees()
    const res = await store.removeWorkspace(WT1)
    expect(res.ok).toBe(true)
    // 顺序：目录存活期预杀（deletePty 在 deleteWorktree 之前）
    expect(seq.indexOf(`deletePty:pty_live:${WT1}`)).toBeLessThan(seq.indexOf(`deleteWorktree:${WT1}`))
    // 幂等（状态判定）：预杀置 exited 后，unload 二次 kill 与关 Tab 全程零重发
    // （条目随 unload 关 Tab 由 closeTab 钩子清理——ptyRuntimeFor 此刻为 null 属预期）
    expect(seq.filter((x) => x.startsWith("deletePty")).length).toBe(1)
    expect(store.ptyRuntimeFor("pty_live")).toBeNull()
  })

  it("closeTerminalTab 守卫：runtime exited=true 不再发 deletePty（WS 1000 自动关 Tab 不重发——§3.5 预杀置态的下游语义）", async () => {
    const seq: string[] = []
    const c = clientV2Of()
    c.deletePty = async (id: string, d: string) => {
      seq.push(`deletePty:${id}:${d}`)
    }
    c.ptyWsOrigin = () => "ws://127.0.0.1:1"
    store.tabs = [
      { kind: "terminal", key: "terminal:pty_x", projectId: "proj1", directory: WT1, title: "bash" },
    ]
    // 预杀后的状态：条目在、exited=true（killPtyInDirectory 置态，非删条目）
    ;(store as unknown as { ptyRuntimes: Map<string, { exited: boolean }> }).ptyRuntimes.set("pty_x", {
      exited: true,
    })
    await store.closeTerminalTab("pty_x")
    expect(seq).toEqual([]) // 守卫生效：不重发
    expect(store.tabs.length).toBe(0) // Tab 照关
  })

  it("ptyConnectUrl：ticket 组装；cursor 省略 = 全量回放、携带 = 续传（design-terminal-tab §1.2a；v2 路径 M6b）", async () => {
    ptyClient()
    await store.openTerminalTab()
    const res = await store.ptyConnectUrl("pty_1")
    expect(res).toEqual({
      url: "ws://127.0.0.1:1/api/pty/pty_1/connect?ticket=tkt&location%5Bdirectory%5D=%2Frepo",
    })
    const resumed = await store.ptyConnectUrl("pty_1", 103)
    expect(resumed).toEqual({
      url: "ws://127.0.0.1:1/api/pty/pty_1/connect?ticket=tkt&location%5Bdirectory%5D=%2Frepo&cursor=103",
    })
  })

  it("ptyConnectUrl 三态：404 → gone（终态）；网络错误 → null（可重试）", async () => {
    ptyClient()
    await store.openTerminalTab()
    const c = (store as unknown as { client: { ptyConnectToken: unknown } }).client
    c.ptyConnectToken = async () => {
      throw new ApiError(404, "not-found", "HTTP 404")
    }
    expect(await store.ptyConnectUrl("pty_1")).toEqual({ gone: true })
    c.ptyConnectToken = async () => {
      throw new ApiError(0, "network", "fetch failed")
    }
    expect(await store.ptyConnectUrl("pty_1")).toBeNull()
  })

  it("teardownConnection：pty 全杀在 client 置 null 之前执行（评审 H2）", async () => {
    const calls = ptyClient()
    await store.openTerminalTab()
    // 直接调 teardown（绕过 disconnect 的其他清理路径）——DELETE 应被发出
    ;(store as unknown as { teardownConnection: () => void }).teardownConnection()
    expect(calls.some((c) => c === "delete:pty_1")).toBe(true)
    expect(store.ptyRuntimeFor("pty_1")).toBeNull()
  })
})
describe("浏览器 Tab（design-browser-tab）", () => {
  beforeEach(() => {
    const d = (window as unknown as { desktop: Record<string, unknown> }).desktop
    for (const [k, fn] of Object.entries(d)) {
      if (k.startsWith("browser") && typeof fn === "function" && "mock" in (fn as object)) {
        ;(fn as ReturnType<typeof vi.fn>).mockImplementation((...args: unknown[]) => {
          browserCalls.push(`${k}:${String(args[0])}`)
          return k === "browserViewCreate" ? Promise.resolve(1) : undefined
        })
      }
    }
  })

  it("openBrowserTab：建 view + Tab 归作用域 + 导航初始 URL；重复打开复用激活", async () => {
    const ok = await store.openBrowserTab("file:///repo/a.html")
    expect(ok).toBe(true)
    expect(browserCalls).toEqual(["browserViewCreate:undefined", "browserNavigate:1"])
    expect(store.tabs.some((t) => t.key === "browser:file:///repo/a.html" && t.directory === ROOT)).toBe(true)
    expect(store.activeTabKey).toBe("browser:file:///repo/a.html")
    browserCalls.length = 0
    await store.openBrowserTab("file:///repo/a.html")
    expect(browserCalls).toEqual([]) // 复用不建新 view
    expect(store.tabs.length).toBe(1)
  })

  it("view-create 失败（shim -1）：返回 false（上层回退文件 Tab）", async () => {
    const d = (window as unknown as { desktop: { browserViewCreate: ReturnType<typeof vi.fn> } }).desktop
    d.browserViewCreate.mockResolvedValueOnce(-1)
    const ok = await store.openBrowserTab("file:///repo/b.html")
    expect(ok).toBe(false)
    expect(store.tabs.length).toBe(0)
  })

  it("closeBrowserTab：dispose + 关闭栈记当前页 URL", async () => {
    await store.openBrowserTab("file:///repo/a.html")
    // 导航后当前页变化（main 推送）
    store.applyBrowserState({ viewId: 1, url: "file:///repo/c.html", title: "C", loading: false, canGoBack: true, canGoForward: false })
    store.closeBrowserTab("browser:file:///repo/a.html")
    expect(browserCalls.some((c) => c === "browserViewDispose:1")).toBe(true)
    expect(store.tabs.length).toBe(0)
    expect(store.closedTabs.at(-1)).toMatchObject({ kind: "browser", title: "file:///repo/c.html" })
  })

  it("未导航关闭：恢复条目仍按 URL 重开（title 被页面标题覆写，评审 M1 回归）", async () => {
    browserCalls.length = 0
    await store.openBrowserTab("file:///repo/a.html")
    // 未导航但 main 已推送状态（url=初始、title=页面标题）
    store.applyBrowserState({ viewId: 1, url: "file:///repo/a.html", title: "My Doc", loading: false, canGoBack: false, canGoForward: false })
    store.closeBrowserTab("browser:file:///repo/a.html")
    expect(store.closedTabs.at(-1)?.title).toBe("file:///repo/a.html")
    store.restoreClosedTab()
    await vi.waitFor(() => expect(browserCalls).toContain("browserNavigate:1"))
    expect(store.tabs[0]!.key).toBe("browser:file:///repo/a.html")
  })

  it("openBrowserTab 并发重入：IPC 往返窗口内同 URL 只建一个 view（评审 M2 回归）", async () => {
    browserCalls.length = 0
    const d = (window as unknown as { desktop: { browserViewCreate: ReturnType<typeof vi.fn> } }).desktop
    let resolveCreate!: (v: number) => void
    d.browserViewCreate.mockImplementationOnce(() => new Promise<number>((r) => (resolveCreate = r)))
    const p1 = store.openBrowserTab("file:///repo/dup.html")
    const p2 = store.openBrowserTab("file:///repo/dup.html")
    resolveCreate(7)
    expect([await p1, await p2]).toEqual([true, true])
    expect(store.tabs.filter((t) => t.key === "browser:file:///repo/dup.html").length).toBe(1)
    // 只建一个 view（mockImplementationOnce 不经记录包装——以 viewId 映射断言）
    expect(store.browserViewIdFor("browser:file:///repo/dup.html")).toBe(7)
    expect(browserCalls.filter((c) => c === "browserNavigate:7").length).toBe(1)
  })

  // 最近访问（design-browser-tab §1.5，2026-09-19）
  it("最近访问：openBrowserTab 初始 URL 入列 MRU；复用既有 Tab 不记；重开置顶去重；≤5 截断", async () => {
    await store.openBrowserTab("file:///repo/a.html")
    await store.openBrowserTab("file:///repo/b.html")
    expect(store.browserRecentsOf("browser:file:///repo/b.html")).toEqual([
      "file:///repo/b.html",
      "file:///repo/a.html",
    ])
    // 复用既有 Tab（URL 键去重）= 切换语义，不记录不重排
    await store.openBrowserTab("file:///repo/a.html")
    expect(store.browserRecentsOf("browser:file:///repo/a.html")).toEqual([
      "file:///repo/b.html",
      "file:///repo/a.html",
    ])
    // 关闭后重开 = 新 Tab 首地址 → 置顶去重
    store.closeBrowserTab("browser:file:///repo/a.html")
    await store.openBrowserTab("file:///repo/a.html")
    expect(store.browserRecentsOf("browser:file:///repo/a.html")).toEqual([
      "file:///repo/a.html",
      "file:///repo/b.html",
    ])
    // 截断 5：最旧（b）挤出
    for (const n of ["c", "d", "e", "f"]) await store.openBrowserTab(`file:///repo/${n}.html`)
    expect(store.browserRecentsOf("browser:file:///repo/f.html")).toEqual([
      "file:///repo/f.html",
      "file:///repo/e.html",
      "file:///repo/d.html",
      "file:///repo/c.html",
      "file:///repo/a.html",
    ])
  })

  it("最近访问：每 Tab 只记首个地址——recordBrowserVisit 标记消费，后续调用 no-op", async () => {
    await store.openNewBrowserTab() // 欢迎页：留待首个导航
    const key = store.tabs[0]!.key
    store.recordBrowserVisit(key, "https://a.dev/")
    store.recordBrowserVisit(key, "https://b.dev/")
    expect(store.browserRecentsOf(key)).toEqual(["https://a.dev/"])
    // 恢复空白（new:N 回落）同款语义：首个导航记录（restore 测试见下）
  })

  it("最近访问：恢复真实 URL 不重排（置标记，后续导航不追加）；恢复空白留待首导航", async () => {
    await store.openBrowserTab("file:///repo/a.html")
    const restore = (
      store as unknown as {
        restoreBrowserTab: (e: {
          kind: "browser"
          key: string
          projectId: string
          directory: string
          title: string
          url?: string
        }) => Promise<boolean>
      }
    ).restoreBrowserTab.bind(store)
    // 恢复真实 URL：不记录、不重排
    await restore({ kind: "browser", key: "browser:https://r.dev/", projectId: "proj1", directory: ROOT, title: "https://r.dev/", url: "https://r.dev/" })
    expect(store.browserRecentsOf("browser:https://r.dev/")).toEqual(["file:///repo/a.html"])
    // 恢复 Tab 的后续导航（renderer recordBrowserVisit）no-op——首地址已消费
    store.recordBrowserVisit("browser:https://r.dev/", "https://next.dev/")
    expect(store.browserRecentsOf("browser:https://r.dev/")).toEqual(["file:///repo/a.html"])
    // 恢复空白（new:N 键 url 缺失回落）：留待首个导航记录
    await restore({ kind: "browser", key: "browser:new:7", projectId: "proj1", directory: ROOT, title: "", url: undefined })
    store.recordBrowserVisit("browser:new:7", "https://blank.dev/")
    expect(store.browserRecentsOf("browser:new:7")).toEqual(["https://blank.dev/", "file:///repo/a.html"])
  })

  it("最近访问：落盘 browser.recents（无变化不重写）；目录隔离；未知 Tab no-op", async () => {
    const d = (window as unknown as { desktop: { storeSet: (k: string, v: unknown) => Promise<void> } }).desktop
    const sets: Array<[string, unknown]> = []
    d.storeSet = async (k, v) => {
      sets.push([k, v])
    }
    await store.openBrowserTab("file:///repo/a.html")
    const recentsWrites = () => sets.filter(([k]) => k === "browser.recents").length
    expect(recentsWrites()).toBe(1)
    // 关闭后重开：URL 仍在顶端，列表无变化不重写
    store.closeBrowserTab("browser:file:///repo/a.html")
    await store.openBrowserTab("file:///repo/a.html")
    expect(recentsWrites()).toBe(1)
    // 目录隔离：Tab 记入自己归属目录（跨作用域混排）
    store.tabs.push({ kind: "browser", key: "browser:file:///wt1/b.html", projectId: "proj1", title: "", directory: WT1 })
    store.recordBrowserVisit("browser:file:///wt1/b.html", "file:///wt1/b.html")
    expect(store.browserRecentsOf("browser:file:///wt1/b.html")).toEqual(["file:///wt1/b.html"])
    expect(store.browserRecentsOf("browser:file:///repo/a.html")).toEqual(["file:///repo/a.html"])
    // 未知 Tab no-op
    store.recordBrowserVisit("browser:missing", "https://x.dev/")
    expect(store.browserRecentsOf("browser:missing")).toEqual([])
  })

  it("最近访问（review）：卸载路径关 Tab（closeTab 直走）清首地址标记——同 URL 重开恢复记录", async () => {
    await store.openBrowserTab("file:///repo/a.html")
    await store.openBrowserTab("file:///repo/b.html")
    // 卸载路径（关项目/删工作树等）不经 closeBrowserTab——closeTab 兜底清标记
    store.closeTab("browser:file:///repo/a.html")
    await store.openBrowserTab("file:///repo/a.html")
    // 标记已清 → 重开 Tab 的首地址重新记录（置顶去重；残留标记则保持 [b,a]）
    expect(store.browserRecentsOf("browser:file:///repo/a.html")).toEqual([
      "file:///repo/a.html",
      "file:///repo/b.html",
    ])
  })

  it("最近访问（review）：teardown 清标记——重连后同 URL Tab 恢复记录", async () => {
    await store.openBrowserTab("file:///repo/a.html")
    ;(store as unknown as { teardownConnection: () => void }).teardownConnection()
    // 模拟重连：teardown 清空 projects/状态，重连后快照重建（作用域可解析）
    store.projects = [project()]
    store.projectStates = {
      default: { opened: ["proj1"], currentProjectId: "proj1", currentWorkspaceId: null },
    }
    // 重连后重开（tabs 已清、URL 键复用）：标记残留会吞掉首地址记录
    await store.openBrowserTab("file:///repo/a.html")
    expect(store.browserRecentsOf("browser:file:///repo/a.html")).toEqual(["file:///repo/a.html"])
  })

  it("最近访问（review）：目录卸载修剪切片——关项目清除（重开 = 首开）", async () => {
    await store.openBrowserTab("file:///repo/a.html")
    expect(store.browserRecents.default?.[ROOT]).toEqual(["file:///repo/a.html"])
    await store.closeProject("proj1")
    // proj1 关闭后 ROOT 无已打开 entry 认领 → 切片清除
    expect(store.browserRecents.default?.[ROOT]).toBeUndefined()
  })

  it("restoreClosedTab browser 分支：按关闭时 URL 重开", async () => {
    browserCalls.length = 0
    store.closedTabs = [{ kind: "browser", key: "browser:x", projectId: "proj1", directory: ROOT, title: "https://example.com/" }]
    store.restoreClosedTab()
    await vi.waitFor(() => expect(browserCalls).toContain("browserNavigate:1"))
    expect(store.tabs[0]!.key).toBe("browser:https://example.com/")
  })

  it("restoreClosedTab browser 分支：new:N 键空 title（僵尸关闭）回落空白，不导航键字面量（review 二轮）", async () => {
    browserCalls.length = 0
    store.closedTabs = [{ kind: "browser", key: "browser:new:1", projectId: "proj1", directory: ROOT, title: "" }]
    store.restoreClosedTab()
    // 欢迎页（2026-09-18）：about:blank 不再导航——以 Tab 落位为准
    await vi.waitFor(() => expect(store.tabs[0]?.key).toBe("browser:about:blank"))
    expect(store.isBrowserWelcome("browser:about:blank")).toBe(true)
  })

  it("restoreClosedTab browser 分支：僵尸 title 残留页面标题（非 URL）——scheme 校验回落键内标识（review 三轮）", async () => {
    browserCalls.length = 0
    // new:N 键：页面标题不是 URL → 回落空白
    store.closedTabs = [{ kind: "browser", key: "browser:new:1", projectId: "proj1", directory: ROOT, title: "Example Domain" }]
    store.restoreClosedTab()
    await vi.waitFor(() => expect(store.tabs[0]?.key).toBe("browser:about:blank"))
    // 带冒号的页面标题（「EPFL: Home」）不得被通用 scheme 正则放行（review 四轮）
    browserCalls.length = 0
    store.tabs = []
    store.closedTabs = [{ kind: "browser", key: "browser:new:1", projectId: "proj1", directory: ROOT, title: "EPFL: Home" }]
    store.restoreClosedTab()
    await vi.waitFor(() => expect(store.tabs[0]?.key).toBe("browser:about:blank"))
    // URL 键：回落初始地址（原实现导航标题文本，恒死链）
    browserCalls.length = 0
    store.tabs = []
    store.closedTabs = [{ kind: "browser", key: "browser:file:///repo/a.html", projectId: "proj1", directory: ROOT, title: "My Doc" }]
    store.restoreClosedTab()
    await vi.waitFor(() => expect(browserCalls).toContain("browserNavigate:1"))
    expect(store.tabs[0]!.key).toBe("browser:file:///repo/a.html")
    // 活 Tab 关闭路径不受影响：title 承载当前页 URL（scheme 过）照常重开
    browserCalls.length = 0
    store.tabs = []
    store.closedTabs = [{ kind: "browser", key: "browser:x", projectId: "proj1", directory: ROOT, title: "https://current.dev/page" }]
    store.restoreClosedTab()
    await vi.waitFor(() => expect(browserCalls).toContain("browserNavigate:1"))
    expect(store.tabs[0]!.key).toBe("browser:https://current.dev/page")
  })

  it("PDF 文件 Tab 视图：注册即显隐协调 + 关 Tab 注册表兜底 dispose（design-pdf-preview，评审 L5）", async () => {
    browserCalls.length = 0
    store.tabs = [{ kind: "file", key: "file:/repo/a.pdf", projectId: "proj1", title: "a.pdf", directory: ROOT }]
    store.activeTabKey = "file:/repo/a.pdf"
    store.registerFileTabView("file:/repo/a.pdf", 9)
    // 注册即 sync：激活 + 无浮层 → show
    expect(browserCalls).toContain("browserViewShow:9")
    // 浮层中注册 → 立即 hide（M1）
    store.pushOverlay()
    browserCalls.length = 0
    store.registerFileTabView("file:/repo/a.pdf", 10)
    expect(browserCalls).toContain("browserViewHide:10")
    expect(browserCalls).not.toContain("browserViewShow:10")
    // 关 Tab（file kind）→ 注册表兜底 dispose（不限 browser kind）
    store.closeTab("file:/repo/a.pdf")
    expect(browserCalls).toContain("browserViewDispose:10")
    expect(store.browserViewIdFor("file:/repo/a.pdf")).toBeNull()
    store.popOverlay()
  })
  it("applyBrowserState：标题同步到 Tab；overlayCount 驱动显隐协调", async () => {
    await store.openBrowserTab("about:blank")
    store.applyBrowserState({ viewId: 1, url: "https://example.com/", title: "Example", loading: false, canGoBack: false, canGoForward: true })
    expect(store.tabs[0]!.title).toBe("Example")
    // 激活 + 无浮层 → show；overlay 后 → hide
    browserCalls.length = 0
    store.syncBrowserViewVisibility()
    expect(browserCalls).toContain("browserViewShow:1")
    store.pushOverlay()
    browserCalls.length = 0
    store.syncBrowserViewVisibility()
    expect(browserCalls).toContain("browserViewHide:1")
    expect(browserCalls).not.toContain("browserViewShow:1")
    store.popOverlay()
    expect(store.overlayCount).toBe(0)
  })

  it("浏览器欢迎页（2026-09-18）：新开不导航 about:blank；欢迎态原生视图隐藏，url 变化离开即显示", async () => {
    browserCalls.length = 0
    await store.openNewBrowserTab()
    // 不加载 about:blank（webContents 本就空白，DOM 欢迎页呈现）
    expect(browserCalls).not.toContain("browserNavigate:1")
    expect(store.isBrowserWelcome("browser:new:1")).toBe(true)
    // 欢迎态：激活 Tab 的原生视图隐藏（内容区是 DOM 欢迎页）
    browserCalls.length = 0
    store.syncBrowserViewVisibility()
    expect(browserCalls).toContain("browserViewHide:1")
    expect(browserCalls).not.toContain("browserViewShow:1")
    // 导航离开欢迎态（did-navigate 推送）→ applyBrowserState 的 url 变化重跑
    // 显隐协调 → 视图显示
    store.applyBrowserState({ viewId: 1, url: "https://example.com/", title: "Example", loading: false, canGoBack: true, canGoForward: false })
    expect(store.isBrowserWelcome("browser:new:1")).toBe(false)
    expect(browserCalls).toContain("browserViewShow:1")
    // 导航回 about:blank（后退到空白）→ 重新进入欢迎态 → 隐藏
    browserCalls.length = 0
    store.applyBrowserState({ viewId: 1, url: "about:blank", title: "", loading: false, canGoBack: true, canGoForward: true })
    expect(store.isBrowserWelcome("browser:new:1")).toBe(true)
    expect(browserCalls).toContain("browserViewHide:1")
    expect(browserCalls).not.toContain("browserViewShow:1")
  })
})

describe("worktree 同步（design-worktree-sync）", () => {
  /** 直驱 handleEvent，带可选 meta（worktree.ready 需 project 字段） */
  function dispatch(
    directory: string,
    ev: { type: string; properties: unknown },
    meta?: { project?: string; workspace?: string },
  ) {
    ;(store as unknown as {
      handleEvent: (dir: string, ev: unknown, meta?: unknown) => void
    }).handleEvent(directory, ev, meta)
  }

  it("worktree.ready SSE：重拉项目列表，左栏多一行（他端创建刷新）", async () => {
    // 初始 sandboxes = [WT1, WT2]；他端创建 WT3，server 广播 worktree.ready
    const client = (store as unknown as { client: Record<string, unknown> }).client
    let listCalls = 0
    projectList = [{ ...project(), sandboxes: [WT1, WT2] }]
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    cv2.listProjects = async () => {
      listCalls++
      return listCalls === 1
        ? [wireProject({ ...project(), sandboxes: [WT1, WT2, "/repo/.git/opencode-worktrees/wt3"] })]
        : [wireProject(project())]
    }
    dispatch(
      "/repo/.git/opencode-worktrees/wt3",
      { type: "worktree.ready", properties: { name: "wt3", branch: "main" } },
      { project: "proj1" },
    )
    await vi.waitFor(() =>
      expect(store.workspacesOfProject("proj1")).toHaveLength(3),
    )
  })

  it("worktree.ready 闸门：项目未打开时忽略（不重拉）", async () => {
    store.projectStates = {
      default: { opened: ["proj2"], currentProjectId: "proj2", currentWorkspaceId: null },
    }
    store.projects = [project(), { id: "proj2", worktree: "/other", time: { created: 0, updated: 0 }, sandboxes: [] }]
    const client = (store as unknown as { client: Record<string, unknown> }).client
    let listCalls = 0
    client.listProjects = async () => {
      listCalls++
      return [project()]
    }
    dispatch(
      "/repo/.git/opencode-worktrees/wt3",
      { type: "worktree.ready", properties: { name: "wt3" } },
      { project: "proj1" },
    )
    // 未打开 proj1 → 不触发 listProjects（等一个微任务）
    await new Promise((r) => setTimeout(r, 10))
    expect(listCalls).toBe(0)
  })

  it("worktree.failed：忽略（无 busy UI 需复位，不崩溃）", () => {
    dispatch(
      "/repo/.git/opencode-worktrees/wt3",
      { type: "worktree.failed", properties: { message: "boom" } },
      { project: "proj1" },
    )
    // 不崩溃即通过；projects 不被修改
    expect(store.workspacesOfProject("proj1")).toHaveLength(2)
  })

  it("syncWorktrees：检测他端删除——卸载消失目录的会话/Tab/记忆", async () => {
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    store.sessionsByProject.set("proj1", sessionsOf(s2))
    store.tabMemory = { default: { [WT1]: { projectId: "proj1", tabs: ["s2"], active: "s2" } } }
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [s2])
    snapshots.set(WT2, [])
    // 切到 WT1 开 Tab（作用域记忆恢复 chat:s2）
    await store.setCurrentWorkspace(WT1)
    expect(store.tabs.some((t) => t.key === "chat:s2")).toBe(true)

    // 他端删除 WT1：listProjects 返回不含 WT1
    projectList = [{ ...project(), sandboxes: [WT2] }]

    await store.syncWorktrees()
    // sandboxes 已更新
    expect(store.workspacesOfProject("proj1")).toHaveLength(1)
    // Tab 关闭
    expect(store.tabs.some((t) => t.directory === WT1)).toBe(false)
    // 记忆清除
    expect(store.tabMemory.default?.[WT1]).toBeUndefined()
    // 会话卸载
    expect(store.sessionsByProject.get("proj1")?.has("s2")).toBe(false)
  })

  it("syncWorktrees：无变化时幂等（不误删）", async () => {
    const s2 = session("s2", WT1, { created: 2, updated: 2 })
    store.sessionsByProject.set("proj1", sessionsOf(s2))
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [s2])
    snapshots.set(WT2, [])
    await store.setCurrentWorkspace(WT1)

    // listProjects 返回不变的 sandboxes
    projectList = [project()]

    await store.syncWorktrees()
    expect(store.workspacesOfProject("proj1")).toHaveLength(2)
    expect(store.sessionsByProject.get("proj1")?.has("s2")).toBe(true)
  })

  it("syncWorktrees：未打开项目不检测（跳过）", async () => {
    store.projectStates = {
      default: { opened: ["proj2"], currentProjectId: "proj2", currentWorkspaceId: null },
    }
    store.projects = [
      project(),
      { id: "proj2", worktree: "/other", time: { created: 0, updated: 0 }, sandboxes: [] },
    ]
    snapshots.set("/other", [])
    await store.setCurrentWorkspace(null)

    let listCalled = false
    const cv2 = (store as unknown as { client: Record<string, unknown> }).client
    cv2.listProjects = async () => {
      listCalled = true
      // proj1 的 WT1 被删，但 proj1 未打开
      return [
        wireProject({ ...project(), sandboxes: [WT2] }),
        wireProject({ id: "proj2", worktree: "/other", time: { created: 0, updated: 0 }, sandboxes: [] }),
      ]
    }

    await store.syncWorktrees()
    expect(listCalled).toBe(true)
    // proj1 仍保持原值（store.projects 被 fresh 覆盖，但 proj1 未打开不 unload）
    // 关键：不报错、无 unload 副作用
  })
})

describe("左栏 entry 顺序与拖拽（design-layout §3 打开序）", () => {
  /** 注入 N 个互异项目（worktree 互异、无 sandboxes）并清空打开态 */
  function withProjects(...ids: string[]) {
    const list = ids.map((id) => ({
      id,
      worktree: `/wt-${id}`,
      time: { created: 0, updated: 0 },
      sandboxes: [],
    }))
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      listSessions: async () => ({ data: [], cursor: {} }),
      listProjects: async () => list.map((p) => wireProject(p as Project)),
    })
    store.projects = list
    store.projectStates = {
      default: { opened: [], currentProjectId: null, currentWorkspaceId: null },
    }
  }

  it("行序 = 打开顺序（非 server 快照创建序）", async () => {
    withProjects("p1", "p2", "p3")
    await store.openProject("p3")
    await store.openProject("p1")
    await store.openProject("p2")
    expect(store.openedEntries.map((e) => e.key)).toEqual(["p3", "p1", "p2"])
  })

  it("新打开项目追加末位；关闭后重开落末位", async () => {
    withProjects("p1", "p2", "p3")
    await store.openProject("p1")
    await store.openProject("p2")
    await store.openProject("p3")
    expect(store.openedEntries.map((e) => e.key)).toEqual(["p1", "p2", "p3"])
    await store.closeProject("p1")
    await store.openProject("p1")
    expect(store.openedEntries.map((e) => e.key)).toEqual(["p2", "p3", "p1"])
  })

  it("applyEntryOrder 前插/后插重排（预览序整体覆盖）", async () => {
    withProjects("p1", "p2", "p3")
    await store.openProject("p1")
    await store.openProject("p2")
    await store.openProject("p3")
    store.applyEntryOrder(["p3", "p1", "p2"])
    expect(store.openedEntries.map((e) => e.key)).toEqual(["p3", "p1", "p2"])
    store.applyEntryOrder(["p1", "p3", "p2"])
    expect(store.openedEntries.map((e) => e.key)).toEqual(["p1", "p3", "p2"])
  })

  it("applyEntryOrder 重排落盘 project.state；无位移早退不落盘", async () => {
    withProjects("p1", "p2")
    await store.openProject("p1")
    await store.openProject("p2")
    const sets: Array<{ key: string; value: unknown }> = []
    ;(window as unknown as { desktop: { storeSet: (k: string, v: unknown) => Promise<void> } }).desktop
      .storeSet = async (key: string, value: unknown) => {
        sets.push({ key, value })
      }
    store.applyEntryOrder(["p2", "p1"])
    await vi.waitFor(() => {
      const last = sets.at(-1)
      expect(last?.key).toBe("project.state")
      expect((last!.value as { default: { opened: string[] } }).default.opened).toEqual(["p2", "p1"])
    })
    sets.length = 0
    store.applyEntryOrder(["p2", "p1"])
    expect(sets).toHaveLength(0)
  })

  it("applyEntryOrder 键去重；未知键不复活已关 entry（并发关闭防御）", () => {
    withProjects("p1", "p2")
    store.projectStates = {
      default: { opened: ["p1", "p2"], currentProjectId: "p1", currentWorkspaceId: null },
    }
    store.applyEntryOrder(["p2", "p2", "p1", "ghost"])
    expect(store.openedEntries.map((e) => e.key)).toEqual(["p2", "p1"])
  })
})

describe("左栏 entry 顺序与拖拽（design-layout §3 打开序）——applyEntryOrder 落位", () => {
  it("按预览序整体重排并落盘；含 keys 未覆盖键的防御", async () => {
    store.projects = [
      { id: "p1", worktree: "/wt-p1", time: { created: 0, updated: 0 }, sandboxes: [] },
      { id: "p2", worktree: "/wt-p2", time: { created: 0, updated: 0 }, sandboxes: [] },
      { id: "p3", worktree: "/wt-p3", time: { created: 0, updated: 0 }, sandboxes: [] },
    ]
    store.projectStates = {
      default: { opened: ["p1", "p2", "p3"], currentProjectId: "p1", currentWorkspaceId: null },
    }
    const sets: Array<{ key: string; value: unknown }> = []
    ;(window as unknown as { desktop: { storeSet: (k: string, v: unknown) => Promise<void> } }).desktop
      .storeSet = async (key: string, value: unknown) => {
        sets.push({ key, value })
      }
    // 预览序 = 拖 p1 到末位；keys 缺 p2（拖拽中列表变化防御）→ 原相对顺序追加
    store.applyEntryOrder(["p3", "p1"])
    expect(store.openedEntries.map((e) => e.key)).toEqual(["p3", "p1", "p2"])
    await vi.waitFor(() => {
      const last = sets.at(-1)
      expect(last?.key).toBe("project.state")
      expect((last!.value as { default: { opened: string[] } }).default.opened).toEqual(["p3", "p1", "p2"])
    })
    // 顺序无变化 no-op 不落盘
    sets.length = 0
    store.applyEntryOrder(["p3", "p1", "p2"])
    expect(sets).toHaveLength(0)
  })
})

describe("createProjectFromDirectory（design-new-project，v2/A 语义）", () => {
  /** v2 client 注入点：resolveLocation 返回 LocationInfo{directory, project{id,directory,canonical}} */
  const clientV2Of = () => (store as unknown as { client: Record<string, unknown> }).client

  it("git 文件夹：resolveLocation 解析后刷新 projects 并直接 openProject", async () => {
    const fresh: Project = { id: "newproj", worktree: "/fresh", time: { created: 9, updated: 9 }, sandboxes: [] }
    let resolvedDir = ""
    clientV2Of().resolveLocation = async (dir?: string) => {
      resolvedDir = dir ?? ""
      return { directory: dir ?? "", project: { id: "newproj", directory: "/fresh", canonical: "/fresh" } }
    }
    let listCalls = 0
    clientV2Of().listProjects = async () => {
      listCalls++
      return [wireProject(project()), wireProject(fresh)]
    }
    snapshots.set("/fresh", [])

    await store.createProjectFromDirectory("/fresh")
    expect(resolvedDir).toBe("/fresh")
    // projects 先刷新（左栏/打开流数据源必须含新项目）
    expect(listCalls).toBe(1)
    expect(store.projects.some((p) => p.id === "newproj")).toBe(true)
    const ps = store.projectStateFor()
    expect(ps.opened).toContain("newproj")
    expect(ps.currentProjectId).toBe("newproj")
    expect(store.currentProject?.id).toBe("newproj")
  })

  it("非 git 文件夹（v2 无 global，用户裁定 A）：目录哈希伪项目行，统一 openProject", async () => {
    const pseudo: Project = { id: "hash1", worktree: "/plain", time: { created: 0, updated: 0 }, sandboxes: [] }
    clientV2Of().resolveLocation = async (dir?: string) => ({
      directory: dir ?? "",
      project: { id: "hash1", directory: "/plain", canonical: "/plain" },
    })
    clientV2Of().listProjects = async () => [wireProject(project()), wireProject(pseudo)]
    snapshots.set("/plain", [])

    await store.createProjectFromDirectory("/plain")
    const ps = store.projectStateFor()
    // 以普通项目行打开（v1 的 global\0 entry 语义退役）
    expect(ps.opened).toContain("hash1")
    expect(ps.currentProjectId).toBe("hash1")
    expect(store.currentProject?.id).toBe("hash1")
    expect(store.scopeQuery.directory).toBe("/plain")
    expect(store.openedEntries.some((e) => e.key === "hash1")).toBe(true)
  })

  it("非 git 新目录（伪项目，零会话）：切换后激活不残留旧项目 Tab（引导页显示的前提）", async () => {
    // v2/A 语义下复现原 2026-09-09 场景：新目录零会话 → openProject 切换同步
    // 清算激活，快照落地后写空记忆哨兵（§3.3）
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    store.tabs = [{ kind: "chat", key: "chat:s1", projectId: "proj1", title: "s1", directory: ROOT }]
    store.activeTabKey = "chat:s1"
    const pseudo: Project = { id: "hash2", worktree: "/plain", time: { created: 0, updated: 0 }, sandboxes: [] }
    clientV2Of().resolveLocation = async (dir?: string) => ({
      directory: dir ?? "",
      project: { id: "hash2", directory: "/plain", canonical: "/plain" },
    })
    clientV2Of().listProjects = async () => [wireProject(project()), wireProject(pseudo)]
    snapshots.set("/plain", [])

    await store.createProjectFromDirectory("/plain")
    // 同步段即清算：切换跟手，不等快照
    expect(store.activeTabKey).toBeNull()
    // 快照落地后的完整恢复段维持引导页（空目录写空记忆哨兵，§3.3）
    expect(store.tabMemory.default?.["/plain"]).toEqual({ projectId: "hash2", tabs: [], active: null })
    // 旧项目 Tab 不关不归档（Tab 跨项目混排语义）
    expect(store.tabs.some((t) => t.key === "chat:s1")).toBe(true)
  })

  it("解析失败：异常上抛，打开状态不变（弹窗不关可重试的前提）", async () => {
    clientV2Of().resolveLocation = async () => {
      throw new Error("目录不存在")
    }
    await expect(store.createProjectFromDirectory("/nope")).rejects.toThrow("目录不存在")
    const ps = store.projectStateFor()
    expect(ps.opened).toEqual(["proj1"])
    expect(ps.currentProjectId).toBe("proj1")
  })

  it("在途闸门：注册期间断连（clientV2 置 null）→ 抛错不打开（评审 R2：弹窗不按成功关闭）", async () => {
    const fresh: Project = { id: "newproj2", worktree: "/fresh2", time: { created: 9, updated: 9 }, sandboxes: [] }
    clientV2Of().resolveLocation = async () => {
      ;(store as unknown as { client: unknown }).client = null
      return { directory: "/fresh2", project: { id: "newproj2", directory: "/fresh2", canonical: "/fresh2" } }
    }
    let listCalled = false
    clientV2Of().listProjects = async () => {
      listCalled = true
      return [wireProject(project()), wireProject(fresh)]
    }

    await expect(store.createProjectFromDirectory("/fresh2")).rejects.toThrow("连接已断开")
    expect(listCalled).toBe(false)
    expect(store.projectStateFor().opened).toEqual(["proj1"])
  })

  it("listProjects 失败：异常上抛不打开（评审 R1：projects 不含新项目时打开 = 不一致态）", async () => {
    clientV2Of().resolveLocation = async (dir?: string) => ({
      directory: dir ?? "",
      project: { id: "newproj3", directory: "/fresh3", canonical: "/fresh3" },
    })
    clientV2Of().listProjects = async () => {
      throw new ApiError(0, "network", "无法连接服务器")
    }

    await expect(store.createProjectFromDirectory("/fresh3")).rejects.toThrow("无法连接服务器")
    const ps = store.projectStateFor()
    expect(ps.opened).toEqual(["proj1"])
    expect(ps.currentProjectId).toBe("proj1")
  })

  it("signal 中止：resolve 完成后已取消 → 不刷新不打开（评审 R3：弹窗关闭即取消）", async () => {
    clientV2Of().resolveLocation = async (dir?: string) => ({
      directory: dir ?? "",
      project: { id: "newproj4", directory: "/fresh4", canonical: "/fresh4" },
    })
    let listCalled = false
    clientV2Of().listProjects = async () => {
      listCalled = true
      return [wireProject(project()), wireProject({ id: "newproj4", worktree: "/fresh4", time: { created: 9, updated: 9 }, sandboxes: [] })]
    }
    const ac = new AbortController()

    const p = store.createProjectFromDirectory("/fresh4", ac.signal)
    ac.abort()
    await p
    expect(listCalled).toBe(false)
    expect(store.projectStateFor().opened).toEqual(["proj1"])
  })
})

describe("Tab 会话持久层（design-tab-session-restore）", () => {
  type Priv = {
    restoreScopeTabs: (directory: string, applyActivation?: boolean, immediate?: boolean) => void
    restoreTabSession: () => Promise<void>
    teardownConnection: () => void
    persistTabSession: () => void
    restoringTabs: boolean
    tabSession: Record<string, import("@shared/tab-session").TabSessionState>
    sessionProfileKey: string | null
  }
  const priv = () => store as unknown as Priv

  /** 模拟 connect 冷启动恢复段（design-tab-session-restore §3 管线）：
   *  逐作用域记忆恢复 → 会话层恢复 → 当前作用域激活（规则 1.5 消费播种） */
  async function coldStart() {
    const p = priv()
    p.restoringTabs = true
    try {
      for (const dir of Object.keys(store.tabMemory.default ?? {})) {
        p.restoreScopeTabs(dir, false)
      }
      await p.restoreTabSession()
      p.restoreScopeTabs(store.scopeQuery.directory, true)
    } finally {
      p.restoringTabs = false
    }
    p.persistTabSession()
  }

  /** 捕获 tabs.session 落盘 */
  function captureSessionWrites() {
    const mock = vi.fn<(key: string, value: unknown) => Promise<void>>(async () => {})
    ;(window as unknown as { desktop: { storeSet: unknown } }).desktop.storeSet = mock
    return {
      mock,
      writes: () =>
        mock.mock.calls
          .filter((c) => c[0] === "tabs.session")
          .map((c) => c[1] as Record<string, import("@shared/tab-session").TabSessionState>),
    }
  }

  function seedRootMemory(sessions: Session[]) {
    store.sessionsByProject.set("proj1", sessionsOf(...sessions))
    store.tabMemory = {
      default: {
        [ROOT]: { projectId: "proj1", tabs: sessions.map((s) => s.id), active: sessions[0]?.id ?? null },
      },
    }
  }

  it("冷启动恢复：非 chat 实体重建 + 模板序合并 + 规则 1.5 激活 file Tab", async () => {
    seedRootMemory([session("s1", ROOT, { created: 1, updated: 1 })])
    const readCalls: unknown[][] = []
    ;(store as unknown as { client: Record<string, unknown> }).client.readFileContent = async (
      ...args: unknown[]
    ) => {
      readCalls.push(args)
      return { type: "text", content: "x" }
    }
    priv().tabSession = {
      default: {
        tabs: [
          { kind: "file", key: `file:${ROOT}/a.md`, projectId: "proj1", directory: ROOT, title: "a.md" },
          { kind: "chat", key: "chat:s1", projectId: "proj1", directory: ROOT, title: "s1" },
          { kind: "terminal", key: "terminal:pty1", projectId: "proj1", directory: ROOT, title: "zsh" },
        ],
        scopeActive: { [ROOT]: `file:${ROOT}/a.md` },
      },
    }

    await coldStart()
    // 模板序（file 在 chat 前）覆盖记忆恢复的插入序；terminal 实体重建
    expect(store.tabs.map((t) => t.key)).toEqual([`file:${ROOT}/a.md`, "chat:s1", "terminal:pty1"])
    // 播种记录经规则 1.5 恢复任意 kind 激活（原冷启动恒落 chat 记忆激活）
    expect(store.activeTabKey).toBe(`file:${ROOT}/a.md`)
    // pty 运行时播种（挂载即全量回放；已亡则 token 404 终态）
    expect(store.ptyRuntimeFor("pty1")).toEqual({ exited: false, disconnected: false, title: "zsh", attached: true })
    // 内容预拉用 Tab 归属目录（跨作用域 Tab 不用当前 scopeQuery、不带 workspace）；
    // 第三参 = onProgress（design-file-load-streaming）
    expect(readCalls).toContainEqual([
      ROOT,
      `${ROOT}/a.md`,
      expect.objectContaining({ onProgress: expect.any(Function) }),
    ])
  })

  it("引导页哨兵跨重启：scopeActive null → 冷启动落引导页", async () => {
    seedRootMemory([session("s1", ROOT, { created: 1, updated: 1 })])
    priv().tabSession = { default: { tabs: [], scopeActive: { [ROOT]: null } } }

    await coldStart()
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s1"])
    expect(store.activeTabKey).toBeNull()
  })

  it("模板死 chat 跳过、模板外 chat 尾追（顺序自动收紧）", async () => {
    seedRootMemory([
      session("s1", ROOT, { created: 1, updated: 1 }),
      session("s2", ROOT, { created: 2, updated: 2 }),
    ])
    priv().tabSession = {
      default: {
        // chat:s9 = 已死会话（记忆校验未恢复）；chat:s2 在模板，chat:s1 模板外尾追
        tabs: [
          { kind: "chat", key: "chat:s9", projectId: "proj1", directory: ROOT, title: "s9" },
          { kind: "chat", key: "chat:s2", projectId: "proj1", directory: ROOT, title: "s2" },
          { kind: "file", key: `file:${ROOT}/a.md`, projectId: "proj1", directory: ROOT, title: "a.md" },
        ],
        scopeActive: {},
      },
    }

    await coldStart()
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s2", `file:${ROOT}/a.md`, "chat:s1"])
  })

  it("条目闸门：目录未打开 / projectId 失配（worktree 重建语义）跳过", async () => {
    seedRootMemory([session("s1", ROOT, { created: 1, updated: 1 })])
    priv().tabSession = {
      default: {
        tabs: [
          { kind: "file", key: "file:/elsewhere/a.md", projectId: "proj1", directory: "/elsewhere", title: "a.md" },
          { kind: "file", key: `file:${ROOT}/b.md`, projectId: "projX", directory: ROOT, title: "b.md" },
        ],
        scopeActive: {},
      },
    }

    await coldStart()
    expect(store.tabs.map((t) => t.key)).toEqual(["chat:s1"])
  })

  it("browser 恢复：新建 view + 导航到持久化当前页 URL", async () => {
    seedRootMemory([session("s1", ROOT, { created: 1, updated: 1 })])
    priv().tabSession = {
      default: {
        tabs: [
          {
            kind: "browser",
            key: "browser:https://a.dev/",
            projectId: "proj1",
            directory: ROOT,
            title: "A",
            url: "https://a.dev/x/y",
          },
        ],
        scopeActive: { [ROOT]: "browser:https://a.dev/" },
      },
    }

    await coldStart()
    // 模板只含 browser 条目 → 模板序在前、记忆恢复的 chat 尾追
    expect(store.tabs.map((t) => t.key)).toEqual(["browser:https://a.dev/", "chat:s1"])
    expect(store.browserViewIdFor("browser:https://a.dev/")).toBe(1)
    expect(
      (window as unknown as { desktop: { browserNavigate: import("vitest").Mock } }).desktop.browserNavigate,
    ).toHaveBeenCalledWith(1, "https://a.dev/x/y")
    expect(store.activeTabKey).toBe("browser:https://a.dev/")
  })

  it("恢复首导航在途窗口：空 url 推送不抹种入 url/title，收尾固化保留 url 字段（review 三轮）", async () => {
    seedRootMemory([session("s1", ROOT, { created: 1, updated: 1 })])
    priv().tabSession = {
      default: {
        tabs: [
          {
            kind: "browser",
            key: "browser:https://a.dev/",
            projectId: "proj1",
            directory: ROOT,
            title: "A",
            url: "https://a.dev/x/y",
          },
        ],
        scopeActive: { [ROOT]: "browser:https://a.dev/" },
      },
    }
    const { writes } = captureSessionWrites()

    // 恢复段手工分步：restoreTabSession 种入 state 后、收尾固化前，恰逢首导航
    // 在途（did-start-loading，agg.url 恒 ""）——原实现整包覆写清空 url/title
    const p = priv()
    p.restoringTabs = true
    try {
      await p.restoreTabSession()
      store.applyBrowserState({ viewId: 1, url: "", title: "", loading: true, canGoBack: false, canGoForward: false })
    } finally {
      p.restoringTabs = false
    }
    p.persistTabSession()

    // Tab 不闪落 untitled（标题保留种入值）
    expect(store.tabs.find((t) => t.kind === "browser")?.title).toBe("A")
    // 收尾固化不抹磁盘 url 字段（下次重启仍恢复到当前页）
    expect(writes().at(-1)!.default.tabs.find((t) => t.kind === "browser")?.url).toBe("https://a.dev/x/y")
  })

  it("恢复导航失败（did-fail-load 回填）：标题回落目标 URL、url 字段保留、后续有效导航照常（review 三轮）", async () => {
    seedRootMemory([session("s1", ROOT, { created: 1, updated: 1 })])
    priv().tabSession = {
      default: {
        tabs: [
          {
            kind: "browser",
            key: "browser:about:blank",
            projectId: "proj1",
            directory: ROOT,
            title: "My Doc",
            url: "file:///repo/gone.html",
          },
        ],
        scopeActive: { [ROOT]: "browser:about:blank" },
      },
    }
    const { writes } = captureSessionWrites()
    const p = priv()
    p.restoringTabs = true
    try {
      await p.restoreTabSession()
      // 在途窗口：空 url 推送（did-start-loading）
      store.applyBrowserState({ viewId: 1, url: "", title: "", loading: true, canGoBack: false, canGoForward: false })
      // 失败回填：main did-fail-load 推送目标 URL（did-navigate 不发）
      store.applyBrowserState({ viewId: 1, url: "file:///repo/gone.html", title: "", loading: false, canGoBack: false, canGoForward: false })
    } finally {
      p.restoringTabs = false
    }
    p.persistTabSession()

    // 标题/地址回落目标 URL（非 untitled/空白）
    const tab = store.tabs.find((t) => t.kind === "browser")!
    expect(tab.title).toBe("file:///repo/gone.html")
    // url 字段保留（下次重启重试同一地址）
    expect(writes().at(-1)!.default.tabs.find((t) => t.kind === "browser")?.url).toBe("file:///repo/gone.html")

    // 视图仍可用：后续有效导航（did-navigate）照常接管标题/地址
    store.applyBrowserState({ viewId: 1, url: "https://a.dev/x", title: "X", loading: false, canGoBack: true, canGoForward: false })
    expect(tab.title).toBe("X")
  })

  it("openNewBrowserTab：每次新开（键唯一不去重）+ 独立 view + url 字段落盘（2026-09-15 修订）", async () => {
    const d = (window as unknown as { desktop: { browserViewCreate: ReturnType<typeof vi.fn>; browserNavigate: import("vitest").Mock } }).desktop
    d.browserViewCreate.mockImplementationOnce(async () => 11).mockImplementationOnce(async () => 12)
    const { writes } = captureSessionWrites()

    expect(await store.openNewBrowserTab()).toBe(true)
    // 新开聚焦标记（2026-09-18）：新建登记、一次性消费
    expect(store.consumeBrowserOpenFocus("browser:new:1")).toBe(true)
    expect(store.consumeBrowserOpenFocus("browser:new:1")).toBe(false)
    expect(await store.openNewBrowserTab()).toBe(true)
    // 单槽：后开覆写先开（Ctrl+3 连按只留最后一个待聚焦——review 2026-09-18）
    expect(store.consumeBrowserOpenFocus("browser:new:1")).toBe(false)
    expect(store.consumeBrowserOpenFocus("browser:new:2")).toBe(true)

    // 两个独立 Tab + 独立 view，各自导航 about:blank（原实现复用 browser:about:blank
    // 键，第二次调用只切换激活——无法开第二个网页 Tab）
    expect(store.tabs.map((t) => t.key)).toEqual(["browser:new:1", "browser:new:2"])
    expect(store.browserViewIdFor("browser:new:1")).toBe(11)
    expect(store.browserViewIdFor("browser:new:2")).toBe(12)
    // 欢迎页（2026-09-18）：about:blank 不导航（webContents 本就空白，DOM 欢迎页呈现）
    expect(d.browserNavigate).not.toHaveBeenCalled()
    expect(store.isBrowserWelcome("browser:new:1")).toBe(true)
    // url 态 = about:blank（地址栏种子非键内标识）
    expect(store.browserStates.get(11)?.url).toBe("about:blank")
    // 持久化：url 恒 ≠ 键内标识 → url 字段必落盘（重启恢复按它导航）
    const persisted = writes().at(-1)!.default.tabs.filter((t) => t.kind === "browser")
    expect(persisted.map((t) => t.url)).toEqual(["about:blank", "about:blank"])

    // 打开指定地址入口的复用语义不变：同 URL 仍去重
    d.browserViewCreate.mockClear()
    await store.openBrowserTab("https://a.dev/")
    // 首次 = 新建 Tab（登记聚焦标记，组件挂载前由测试代消费）
    expect(store.consumeBrowserOpenFocus("browser:https://a.dev/")).toBe(true)
    await store.openBrowserTab("https://a.dev/")
    // 复用既有 Tab = 切换语义，不再登记
    expect(store.consumeBrowserOpenFocus("browser:https://a.dev/")).toBe(false)
    expect(store.tabs.filter((t) => t.key === "browser:https://a.dev/").length).toBe(1)
    expect(d.browserViewCreate).toHaveBeenCalledTimes(1)
  })

  it("新开 Tab 待聚焦标记作废闸门（2026-09-18 review）：激活移出待聚焦 Tab 即作废", async () => {
    const d = (window as unknown as { desktop: { browserViewCreate: ReturnType<typeof vi.fn> } }).desktop
    d.browserViewCreate.mockResolvedValue(51)

    // 新开 new:1 登记 → 激活移到别的 Tab（点 Tab/作用域切换等任何路径经
    // Workspace 闸门）→ 标记作废，首次切入不误抢焦点
    await store.openNewBrowserTab()
    store.invalidateBrowserOpenFocusUnless("file:/repo/x.md")
    expect(store.consumeBrowserOpenFocus("browser:new:1")).toBe(false)

    // 激活仍是待聚焦 Tab：闸门空转（正常新开流中组件挂载先消费，闸门兜竞态）
    await store.openNewBrowserTab()
    store.invalidateBrowserOpenFocusUnless("browser:new:2")
    expect(store.consumeBrowserOpenFocus("browser:new:2")).toBe(true)
  })

  it("openNewBrowserTab 键与重启恢复条目共存：碰撞跳号（browser:new:N 序号唯一）", async () => {
    priv().tabSession = {
      default: {
        tabs: [
          // 旧会话恢复的 new:1/new:2（重启后序号归零重新计数，须跳号不撞）
          { kind: "browser", key: "browser:new:1", projectId: "proj1", directory: ROOT, title: "about:blank", url: "https://a.dev/x" },
          { kind: "browser", key: "browser:new:2", projectId: "proj1", directory: ROOT, title: "B", url: "file:///repo/b.html" },
        ],
        scopeActive: {},
      },
    }
    const d = (window as unknown as { desktop: { browserViewCreate: ReturnType<typeof vi.fn> } }).desktop
    d.browserViewCreate.mockImplementation(async () => 21)

    await coldStart()
    expect(store.tabs.filter((t) => t.kind === "browser").map((t) => t.key)).toEqual(["browser:new:1", "browser:new:2"])
    // 恢复路径不登记聚焦标记（重启恢复 ≠ 新开，不抢焦点）
    expect(store.consumeBrowserOpenFocus("browser:new:1")).toBe(false)

    expect(await store.openNewBrowserTab()).toBe(true)
    // 撞恢复条目 → 跳到 new:3
    expect(store.tabs.filter((t) => t.kind === "browser").map((t) => t.key)).toEqual([
      "browser:new:1",
      "browser:new:2",
      "browser:new:3",
    ])
  })

  it("恢复段与 openNewBrowserTab 竞态（TOCTOU）：恢复同步占用序号，铸键不相撞无泄漏（review 三轮）", async () => {
    priv().tabSession = {
      default: {
        tabs: [{ kind: "browser", key: "browser:new:1", projectId: "proj1", directory: ROOT, title: "", url: "https://a.dev/x" }],
        scopeActive: {},
      },
    }
    const d = (window as unknown as { desktop: { browserViewCreate: ReturnType<typeof vi.fn>; browserViewDispose: import("vitest").Mock; browserNavigate: import("vitest").Mock } }).desktop
    let resolveCreate!: (v: number) => void
    d.browserViewCreate.mockImplementationOnce(() => new Promise<number>((r) => (resolveCreate = r)))

    // 恢复在途（new:1 的 create 未决，Tab 未入 live），用户 Ctrl+3——恢复已同步
    // 抬过序号，铸键落到 new:2 而非撞 new:1
    const restoreP = priv().restoreTabSession()
    const openP = store.openNewBrowserTab()
    resolveCreate(41) // 恢复条目的 view
    await restoreP
    await openP

    // 两 Tab 各归其键、各有 view；无同键双推、无 dispose 泄漏清理
    expect(store.tabs.filter((t) => t.kind === "browser").map((t) => t.key).sort()).toEqual(["browser:new:1", "browser:new:2"])
    expect(store.browserViewIdFor("browser:new:1")).toBe(41)
    expect(store.browserViewIdFor("browser:new:2")).toBe(1)
    expect(d.browserViewDispose).not.toHaveBeenCalled()
    expect(d.browserNavigate).toHaveBeenCalledWith(41, "https://a.dev/x")
    // 欢迎页（2026-09-18）：新开空白不导航 about:blank
    expect(d.browserNavigate).not.toHaveBeenCalledWith(1, "about:blank")
    expect(store.isBrowserWelcome("browser:new:2")).toBe(true)
  })

  it("new:N 键僵尸 Tab（view 已 dispose 映射失，双行目录关一行残留）：落盘/恢复双兜底回落 about:blank（review 2026-09-15）", async () => {
    const d = (window as unknown as { desktop: { browserViewCreate: ReturnType<typeof vi.fn>; browserNavigate: import("vitest").Mock } }).desktop
    d.browserViewCreate.mockResolvedValue(31)

    // 僵尸态：Tab 存活、view 映射已失（disposeBrowserViewsInDirectory 全量 dispose
    // 而关 Tab 按 projectId 过滤的残留路径）
    await store.openNewBrowserTab()
    ;(store as unknown as { browserViewIds: Map<string, number> }).browserViewIds.delete("browser:new:1")
    const { writes } = captureSessionWrites()
    // 任一投影变更驱动落盘（僵尸 Tab 随整切片投影重写）
    store.openFileTab(ROOT + "/f.md")

    // 落盘兜底：url 回落 about:blank（不省略——键内标识非 URL，省略则重启导航字面量）
    expect(writes().at(-1)!.default.tabs.find((t) => t.kind === "browser")?.url).toBe("about:blank")

    // 恢复兜底（2026-09-18 修订）：url 缺失的 new:N 条目回落空白**欢迎态**——
    // 不导航 "new:N"，也不加载 about:blank（DOM 欢迎页呈现）
    d.browserNavigate.mockClear()
    priv().tabSession = {
      default: {
        tabs: [{ kind: "browser", key: "browser:new:2", projectId: "proj1", directory: ROOT, title: "" }],
        scopeActive: {},
      },
    }
    await coldStart()
    expect(d.browserNavigate).not.toHaveBeenCalled()
    expect(store.tabs.find((t) => t.key === "browser:new:2")?.title).toBe("about:blank")
    expect(store.isBrowserWelcome("browser:new:2")).toBe(true)
  })

  it("落盘挂点：开/关 Tab 派生投影；无变更不写（序列化去重）", () => {
    const { writes } = captureSessionWrites()

    store.openFileTab(ROOT + "/a.md")
    expect(writes()).toHaveLength(1)
    expect(writes()[0]!.default.tabs).toEqual([
      { kind: "file", key: `file:${ROOT}/a.md`, projectId: "proj1", directory: ROOT, title: "a.md" },
    ])

    // 同激活重复设置：投影无变化，不落盘
    store.setActiveTab(`file:${ROOT}/a.md`)
    expect(writes()).toHaveLength(1)

    store.closeTab(`file:${ROOT}/a.md`)
    expect(writes()).toHaveLength(2)
    expect(writes()[1]!.default.tabs).toEqual([])
  })

  it("browser 当前页 URL 变更落盘；loading 瞬态不触发（含首导航前空 URL 推送）", async () => {
    const { writes } = captureSessionWrites()
    await store.openBrowserTab("https://a.dev/")
    expect(writes()).toHaveLength(1)
    expect(writes()[0]!.default.tabs[0]).not.toHaveProperty("url")

    // 首导航前的 did-start-loading 推送（agg.url 恒 ""，review 二轮）：不得触发派生
    // ——此刻 browserStates.url 已被覆写为 ""，派生会把 url 字段丢掉
    store.applyBrowserState({
      viewId: 1,
      url: "",
      title: "",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    })
    expect(writes()).toHaveLength(1)

    store.applyBrowserState({
      viewId: 1,
      url: "https://a.dev/x",
      title: "X",
      loading: false,
      canGoBack: false,
      canGoForward: false,
    })
    expect(writes()[1]!.default.tabs[0]?.url).toBe("https://a.dev/x")
    expect(store.tabs.find((t) => t.kind === "browser")?.title).toBe("X")

    store.applyBrowserState({
      viewId: 1,
      url: "https://a.dev/x",
      title: "X",
      loading: true,
      canGoBack: false,
      canGoForward: false,
    })
    expect(writes()).toHaveLength(2)
  })

  it("teardown 外科修剪：pty 已杀/view 已 dispose 的 terminal/browser 剔除，file 保留", async () => {
    const client = (store as unknown as { client: Record<string, unknown> }).client
    client.createPty = async () => ({ id: "p1", title: "zsh" })
    client.deletePty = async () => {}
    const { writes } = captureSessionWrites()

    await store.openTerminalTab()
    await store.openBrowserTab("https://a.dev/")
    store.openFileTab(ROOT + "/a.md")
    expect(writes().at(-1)!.default.tabs.map((t) => t.kind)).toEqual(["terminal", "browser", "file"])

    priv().sessionProfileKey = "default" // 连接归属切片（connect 成功段落位）
    priv().teardownConnection()

    const final = writes().at(-1)!.default.tabs
    expect(final.map((t) => t.kind)).toEqual(["file"])
    expect(priv().sessionProfileKey).toBeNull()
    expect(store.tabs).toHaveLength(0)
    expect(store.ptyRuntimeFor("p1")).toBeNull()
  })

  it("teardown 修剪同步清除指向被剔除实体的 scopeActive 悬挂指针（review 二轮）", async () => {
    const client = (store as unknown as { client: Record<string, unknown> }).client
    client.createPty = async () => ({ id: "p2", title: "zsh" })
    client.deletePty = async () => {}
    const { writes } = captureSessionWrites()

    // 终端是离开时激活 → scopeActive 指向 terminal key
    await store.openTerminalTab()
    expect(writes().at(-1)!.default.scopeActive[ROOT]).toBe("terminal:p2")

    priv().sessionProfileKey = "default"
    priv().teardownConnection()

    const final = writes().at(-1)!.default
    expect(final.tabs).toEqual([])
    expect(final.scopeActive[ROOT]).toBeUndefined()
  })

  it("空 live teardown（刷新路径）不动持久层", () => {
    priv().tabSession = {
      default: {
        tabs: [{ kind: "terminal", key: "terminal:pty1", projectId: "proj1", directory: ROOT, title: "zsh" }],
        scopeActive: {},
      },
    }
    const { writes } = captureSessionWrites()

    priv().teardownConnection() // 新 store：sessionProfileKey null、live 空

    expect(writes()).toHaveLength(0)
    expect(priv().tabSession.default.tabs).toHaveLength(1)
  })

  it("空 live 守卫（review 2026-09-03）：断连/恢复期窗口的用户动作不以空投影覆写持久层", async () => {
    priv().tabSession = {
      default: {
        tabs: [
          { kind: "file", key: `file:${ROOT}/a.md`, projectId: "proj1", directory: ROOT, title: "a.md" },
          { kind: "terminal", key: "terminal:pty1", projectId: "proj1", directory: ROOT, title: "zsh" },
        ],
        scopeActive: { [ROOT]: `file:${ROOT}/a.md` },
      },
    }
    const { writes } = captureSessionWrites()

    // 窗口一（断连）：teardown 后 live 已清空、client == null——Ctrl+T / Tab 条 "+"
    // 仍可达（Workspace 不卸载），showGuidePage 的派生不得覆写保留切片
    priv().teardownConnection()
    store.showGuidePage()
    expect(writes()).toHaveLength(0)
    expect(priv().tabSession.default.tabs).toHaveLength(2)
    expect(priv().tabSession.default.scopeActive[ROOT]).toBe(`file:${ROOT}/a.md`)

    // 窗口二（connect 恢复期）：client 已置、快照/恢复在途（restoringTabs）——同上
    ;(store as unknown as { client: unknown }).client = {
      listSessions: async () => ({ data: [], cursor: {} }),
    }
    priv().restoringTabs = true
    try {
      store.showGuidePage()
      store.openFileTab(ROOT + "/b.md") // 开 Tab 挂点同样静默
    } finally {
      priv().restoringTabs = false
    }
    expect(writes()).toHaveLength(0)
    expect(priv().tabSession.default.tabs.map((t) => t.key)).toEqual([
      `file:${ROOT}/a.md`,
      "terminal:pty1",
    ])
  })

  it("closeProject 修剪持久层：重开不再恢复旧 file Tab（首开语义）", async () => {
    const p2: Project = { id: "proj2", worktree: "/other", time: { created: 0, updated: 0 }, sandboxes: [] }
    store.projects = [project(), p2]
    store.projectStates.default.opened = ["proj1", "proj2"]
    snapshots.set(ROOT, [])
    snapshots.set(WT1, [])
    snapshots.set(WT2, [])
    snapshots.set("/other", [])
    const { writes } = captureSessionWrites()

    store.openFileTab(ROOT + "/README.md")
    await store.openProject("proj2")
    store.openFileTab("/other/x.md")
    expect(writes().at(-1)!.default.tabs).toHaveLength(2)

    await store.closeProject("proj1")
    const final = writes().at(-1)!.default.tabs
    expect(final.map((t) => t.key)).toEqual(["file:/other/x.md"])
    // scopeActive 同步修剪（项目目录的激活记录不残留）
    expect(writes().at(-1)!.default.scopeActive[ROOT]).toBeUndefined()
  })
})

// ============ managed 配置完善（design-managed-config）：事件应用 + connect 串行化 ============

describe("applyManagedEvent", () => {
  const fire = (payload: unknown) =>
    (store as unknown as { applyManagedEvent: (p: string) => void }).applyManagedEvent(
      JSON.stringify(payload),
    )

  beforeEach(() => {
    // 事件只在连接中流动（disconnected 态整体忽略，review 第三轮）
    store.connectionState = "streaming"
  })

  it("log 事件进 ring，容量 300 超出丢头", () => {
    for (let i = 0; i < 305; i++) {
      fire({ event: "log", data: `line-${i}\n` })
    }
    expect(store.managedLogLines).toHaveLength(300)
    expect(store.managedLogLines[0]).toBe("line-5\n")
    expect(store.managedLogLines.at(-1)).toBe("line-304\n")
  })

  it("exit/restart/restart-error 依次更新 notice；坏 JSON 静默", () => {
    fire({ event: "exit", data: { code: 1, signal: null } })
    expect(store.managedNotice).toEqual({ kind: "exit", code: 1, signal: null })
    fire({ event: "restart", data: { attempt: 2, delayMs: 2000 } })
    expect(store.managedNotice).toEqual({ kind: "restart", attempt: 2, delayMs: 2000 })
    fire({ event: "restart-error", data: { attempt: 2, error: "boom" } })
    expect(store.managedNotice).toEqual({ kind: "restart-error", attempt: 2, error: "boom" })
    expect(() => fire("not json")).not.toThrow()
    expect(store.managedNotice?.kind).toBe("restart-error")
  })

  it("restarted 清 notice；managed 激活 profile 触发 connect（排队不并发）", async () => {
    const managedStart = vi.fn(async () => ({
      ok: false,
      error: "probe stub",
    }))
    ;(window as unknown as { desktop: unknown }).desktop = {
      ...(window as unknown as { desktop: Record<string, unknown> }).desktop,
      managedStart,
      managedStop: async () => {},
      onManagedEvent: () => () => {},
    }
    store.profiles = [
      { id: "p1", name: "m", baseUrl: "", mode: "managed", binaryPath: "/bin/opencode" },
    ]
    store.activeProfileId = "p1"
    store.managedNotice = { kind: "restart", attempt: 1, delayMs: 1000 }

    fire({ event: "restarted", data: { baseUrl: "http://127.0.0.1:1", username: "opencode", password: "x", version: "1.0.0" } })
    expect(store.managedNotice).toBeNull()
    // connect 已排队执行（microtask 后落地）
    await new Promise((r) => setTimeout(r, 0))
    await new Promise((r) => setTimeout(r, 0))
    expect(managedStart).toHaveBeenCalledWith({ binaryPath: "/bin/opencode" })
  })

  it("restarted 时 attach profile 不触发 connect", async () => {
    const managedStart = vi.fn()
    ;(window as unknown as { desktop: unknown }).desktop = {
      ...(window as unknown as { desktop: Record<string, unknown> }).desktop,
      managedStart,
    }
    store.profiles = [{ id: "p1", name: "a", baseUrl: "http://x", mode: "attach" }]
    store.activeProfileId = "p1"
    fire({ event: "restarted", data: { baseUrl: "http://127.0.0.1:1", username: "opencode", password: "x", version: "1.0.0" } })
    await new Promise((r) => setTimeout(r, 10))
    expect(managedStart).not.toHaveBeenCalled()
  })
})

describe("connect 串行化与代际（review 第二轮）", () => {
  function managedDesktop(startFn: () => Promise<unknown>) {
    ;(window as unknown as { desktop: unknown }).desktop = {
      ...(window as unknown as { desktop: Record<string, unknown> }).desktop,
      managedStart: startFn,
      managedStop: async () => {},
      onManagedEvent: () => () => {},
    }
    store.profiles = [{ id: "p1", name: "m", baseUrl: "", mode: "managed" }]
    store.activeProfileId = "p1"
  }

  it("在途 connect 期间的再次 connect 排队，完成后串行重跑（不并发双 teardown）", async () => {
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    managedDesktop(async () => {
      calls++
      if (calls === 1) await gate
      return { ok: false, error: "stop here" }
    })
    const p1 = store.connect()
    const p2 = store.connect()
    expect(calls).toBe(1) // 第二次未并发进入
    release()
    await Promise.all([p1, p2])
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toBe(2) // 排队的重跑落地
  })

  it("disconnect 递增代际：在途 doConnect 的后续段整段放弃（不落 client/状态）", async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    managedDesktop(async () => {
      await gate
      return { ok: true, baseUrl: "http://127.0.0.1:9", username: "opencode", password: "x", version: "1.0.0" }
    })
    const connecting = store.connect()
    await new Promise((r) => setTimeout(r, 0))
    await store.disconnect()
    expect(store.connectionState).toBe("disconnected")
    release()
    await connecting
    await new Promise((r) => setTimeout(r, 0))
    // 越代：managedStart 结果被丢弃，client 未暴露，状态不被连接中覆盖
    expect(store.connectionState).toBe("disconnected")
    expect((store as unknown as { client: unknown }).client).toBeNull()
    expect(store.managedBaseUrl).toBeNull()
  })
})

describe("applyManagedEvent disconnected 闸门（review 第三轮）", () => {
  it("断开态迟到的 restarted 不触发 connect、log 不进 ring", async () => {
    const managedStart = vi.fn()
    ;(window as unknown as { desktop: unknown }).desktop = {
      ...(window as unknown as { desktop: Record<string, unknown> }).desktop,
      managedStart,
    }
    store.profiles = [{ id: "p1", name: "m", baseUrl: "", mode: "managed" }]
    store.activeProfileId = "p1"
    store.connectionState = "disconnected"
    const fire = (payload: unknown) =>
      (store as unknown as { applyManagedEvent: (p: string) => void }).applyManagedEvent(
        JSON.stringify(payload),
      )
    fire({ event: "restarted", data: { baseUrl: "http://127.0.0.1:1", username: "opencode", password: "x", version: "1.0.0" } })
    fire({ event: "log", data: "late\n" })
    fire({ event: "exit", data: { code: 1, signal: null } })
    await new Promise((r) => setTimeout(r, 10))
    expect(managedStart).not.toHaveBeenCalled()
    expect(store.managedLogLines).toEqual([])
    expect(store.managedNotice).toBeNull()
  })
})

// ============ 新增服务器直达项目选择器（design-guided-add-server 修订） ============

describe("connect({openPickerAfter}) 一次性标记", () => {
  /** attach profile + RestClient 原型级 mock（doConnect 内 new 出的实例同样命中） */
  function attachProfileDesktop(projects: Project[] = []) {
    ;(window as unknown as { desktop: unknown }).desktop = {
      ...(window as unknown as { desktop: Record<string, unknown> }).desktop,
      onManagedEvent: () => () => {},
    }
    store.profiles = [{ id: "p1", name: "a", baseUrl: "http://127.0.0.1:1", mode: "attach" }]
    store.activeProfileId = "p1"
    vi.spyOn(RestClient.prototype, "serverInfo").mockResolvedValue({ version: "2.0.18", pid: 1, urls: [], paths: { tmp: "/tmp" } })
    vi.spyOn(RestClient.prototype, "listProjects").mockResolvedValue(projects.map(wireProject))
    vi.spyOn(RestClient.prototype, "listSessions").mockResolvedValue({ data: [], cursor: {} })
  }

  it("带标记连接成功且无已打开项目 → 打开项目列表；标记消费即清", async () => {
    attachProfileDesktop([project()])
    store.projectStates = { p1: { opened: [], currentProjectId: null, currentWorkspaceId: null } }
    store.pickerOpen = false

    await store.connect({ openPickerAfter: true })
    expect(store.connectionState).toBe("streaming")
    expect(store.pickerOpen).toBe(true)
    // 消费即清：断开重连（不带标记）不再弹
    await store.disconnect()
    await store.connect()
    expect(store.pickerOpen).toBe(false)
  })

  it("带标记但 profile 已有打开项目 → 不弹（空态引导足够），标记同样消费", async () => {
    attachProfileDesktop([project()])
    store.projectStates = { p1: { opened: ["proj1"], currentProjectId: "proj1", currentWorkspaceId: null } }

    await store.connect({ openPickerAfter: true })
    expect(store.pickerOpen).toBe(false)
    // 已消费：再连不弹
    await store.disconnect()
    await store.connect()
    expect(store.pickerOpen).toBe(false)
  })

  it("普通 connect 不弹项目列表", async () => {
    attachProfileDesktop([project()])
    store.projectStates = { p1: { opened: [], currentProjectId: null, currentWorkspaceId: null } }

    await store.connect()
    expect(store.pickerOpen).toBe(false)
  })

  it("连接失败保留标记：下次成功连接仍直达（半途连接不丢入口）", async () => {
    attachProfileDesktop([project()])
    // 第一次失败：探活抛错
    vi.spyOn(RestClient.prototype, "serverInfo").mockRejectedValue(new Error("down"))
    await store.connect({ openPickerAfter: true })
    expect(store.connectionState).toBe("disconnected")
    expect(store.pickerOpen).toBe(false)
    // 恢复后重连成功：标记仍在，直达
    vi.spyOn(RestClient.prototype, "serverInfo").mockResolvedValue({ version: "2.0.18", pid: 1, urls: [], paths: { tmp: "/tmp" } })
    await store.connect()
    expect(store.pickerOpen).toBe(true)
  })

  it("v1 遗留 projectId=global 的记忆/投影：连接期归一为项目 ID（评审 2026-09-28 增补）", async () => {
    attachProfileDesktop([project()])
    const gmem = { projectId: "global", tabs: ["s1"], active: "s1" }
    const pmem = { projectId: "proj1", tabs: [], active: null }
    store.tabMemory = { p1: { [ROOT]: gmem, "/other": pmem } }
    ;(store as unknown as { tabSession: unknown }).tabSession = {
      p1: {
        tabs: [
          { kind: "chat", key: "chat:s1", projectId: "global", directory: ROOT, title: "s1" },
          { kind: "file", key: "file:/nowhere/a", projectId: "global", directory: "/nowhere", title: "a" },
        ],
        scopeActive: {},
      },
    }
    const memoryWrites: unknown[] = []
    const sessionWrites: unknown[] = []
    ;(window as unknown as { desktop: { storeSet: (k: string, v: unknown) => Promise<void> } }).desktop.storeSet =
      async (k, v) => {
        // 深拷贝捕获：写入的是 store 活引用，后续 persistTabSession 会原地改写
        const snapshot = JSON.parse(JSON.stringify(v))
        if (k === "tabs.memory") memoryWrites.push(snapshot)
        if (k === "tabs.session") sessionWrites.push(snapshot)
      }
    await store.connect()
    // ROOT 归属 proj1（worktree 匹配）；/nowhere 无项目行保持遗留值。
    // tabSession 的内存态在恢复段被 persistTabSession 派生投影覆盖（预期行为），
    // 归一结果以迁移期的**首次**写入为准
    expect(store.tabMemory.p1?.[ROOT]?.projectId).toBe("proj1")
    expect(store.tabMemory.p1?.["/other"]?.projectId).toBe("proj1")
    expect(memoryWrites[0]).toBeTruthy()
    const first = sessionWrites[0] as {
      p1: { tabs: Array<{ projectId: string; directory: string }> }
    }
    expect(first.p1.tabs.map((tab) => tab.projectId)).toEqual(["proj1", "global"])
  })

  it("v1 server 探活（unsupported/not-found）：明确报错指引，不进入连接", async () => {
    attachProfileDesktop([project()])
    vi.spyOn(RestClient.prototype, "serverInfo").mockRejectedValue(
      new ApiError(200, "unsupported", "响应不是 JSON"),
    )
    await store.connect()
    expect(store.connectionState).toBe("disconnected")
    expect(store.connectionError).toContain("仅支持 opencode v2")
    // 404（v1 server 对未知 /api 路径的另一形态）同口径
    vi.spyOn(RestClient.prototype, "serverInfo").mockRejectedValue(
      new ApiError(404, "not-found", "HTTP 404"),
    )
    await store.connect()
    expect(store.connectionError).toContain("仅支持 opencode v2")
    // 401：认证指引（非版本问题）
    vi.spyOn(RestClient.prototype, "serverInfo").mockRejectedValue(
      new ApiError(401, "auth", "HTTP 401"),
    )
    await store.connect()
    expect(store.connectionError).toContain("认证失败")
  })
})

// ============ 欢迎屏触发（design-welcome-screen §1） ============

describe("welcomeOpen 生命周期", () => {
  it("doInit 无激活 profile 置 welcomeOpen；connect 成功后由组件侧关闭（store 不代劳）", async () => {
    ;(window as unknown as { desktop: unknown }).desktop = {
      ...((window as unknown as { desktop: Record<string, unknown> }).desktop ?? {}),
      storeGet: async () => null,
      storeSet: async () => {},
      onBrowserViewState: () => () => {},
      onManagedEvent: () => () => {},
    }
    const s = new AppStore()
    await s.init()
    expect(s.welcomeOpen).toBe(true)
    // closeWelcome 由 WelcomeScreen 检查完成后调用（此处直测开关语义）
    s.closeWelcome()
    expect(s.welcomeOpen).toBe(false)
  })

  it("saveProfiles 清空激活 profile（删光）⇒ 回欢迎页（2026-09-05 修订：无服务器不得停留三栏主界面）", async () => {
    ;(window as unknown as { desktop: unknown }).desktop = {
      ...((window as unknown as { desktop: Record<string, unknown> }).desktop ?? {}),
      storeGet: async () => null,
      storeSet: async () => {},
      onBrowserViewState: () => () => {},
      onManagedEvent: () => () => {},
    }
    const s = new AppStore()
    await s.init()
    // 连接成功态（欢迎页已关）：删光 profile 即时回欢迎页
    s.profiles = [{ id: "p1", name: "m", baseUrl: "", mode: "attach" }]
    s.activeProfileId = "p1"
    s.closeWelcome()
    expect(s.welcomeOpen).toBe(false)
    await s.saveProfiles([], null)
    expect(s.welcomeOpen).toBe(true)
    // 激活 profile 存在时不强制回欢迎页（正常建档/切换路径不受扰）
    s.closeWelcome()
    await s.saveProfiles([{ id: "p2", name: "a", baseUrl: "http://x", mode: "attach" }], "p2")
    expect(s.welcomeOpen).toBe(false)
  })
})

// ============ 会话附件（design-session-attachments） ============

describe("attachments + sendPrompt 附件扩展", () => {
  const ref = (path: string, abs: string) => ({
    path,
    absolute: abs,
    filename: abs.split("/").pop() ?? abs,
    isDir: false,
  })
  const att = (id: string, mime: string, name: string, isImage: boolean) => ({
    id,
    mime,
    filename: name,
    dataUrl: `data:${mime};base64,AA==`,
    isImage,
  })

  it("CRUD：追加/删除/清空；键位独立", () => {
    store.addAttachments("s1", [att("a1", "image/png", "x.png", true)])
    store.addAttachments("s1", [att("a2", "application/pdf", "y.pdf", false)])
    expect(store.attachmentsFor("s1")).toHaveLength(2)
    expect(store.attachmentsFor("s2")).toHaveLength(0)
    store.removeAttachment("s1", "a1")
    expect(store.attachmentsFor("s1").map((a) => a.id)).toEqual(["a2"])
    store.clearAttachments("s1")
    expect(store.attachmentsFor("s1")).toHaveLength(0)
  })

  it("sendPrompt parts：文本 + 引用 + 附件混排（附件无 source、data URL 内联）；成功清附件", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    const sentBox: { v: { text: string; files?: Array<{ uri: string; name?: string }> } | null } = { v: null }
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      ...clientV2Of(),
      prompt: async (_id: string, input: { text: string; files?: Array<{ uri: string; name?: string }> }) => {
        sentBox.v = input
        return { id: "" }
      },
    })
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.addFileRef("s1", ref("a.ts", `${ROOT}/a.ts`))
    store.addAttachments("s1", [att("a1", "image/png", "shot.png", true)])
    const res = await store.sendPrompt("s1", "看图", store.fileRefsFor("s1"), store.attachmentsFor("s1"))
    expect(res.ok).toBe(true)
    expect(sentBox.v).toEqual(
      expect.objectContaining({
        text: "看图",
        files: [
          { uri: `file://${ROOT}/a.ts`, name: "a.ts" },
          { uri: "data:image/png;base64,AA==", name: "shot.png" },
        ],
      }),
    )
    expect(store.attachmentsFor("s1")).toHaveLength(0)
    // 乐观消息携带附件（气泡即见）
    expect(store.optimisticBySession.get("s1")![0]!.attachments?.length).toBe(1)
  })

  it("回执驱动精确清除（M4 评审）：首条落地只清自己——并发第二条乐观保持", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    try {
      const s1 = session("s1", ROOT, { created: 1, updated: 1 })
      const cv2 = clientV2Of()
      cv2.prompt = async () => ({ id: "" })
      // 首页重取：返回投影（created 晚于乐观时刻 → 判定落地）
      cv2.listMessagesPage = async () => ({
        entries: [{ info: { id: "msg_p1", sessionID: "s1", role: "user", time: { created: 2000 } }, parts: [] }],
        nextCursor: null,
      })
      store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
      // 延迟重取：prompt 200 时重取尚未 resolve——两条乐观都挂上后才落地投影
      let releaseList!: () => void
      const gate = new Promise<void>((r) => (releaseList = r))
      const listed: boolean[] = []
      cv2.listMessagesPage = async () => {
        listed.push(true)
        await gate
        return {
          entries: [{ info: { id: "msg_p1", sessionID: "s1", role: "user", time: { created: 2000 } }, parts: [] }],
          nextCursor: null,
        }
      }
      const p1 = store.sendPrompt("s1", "第一条", [])
      vi.advanceTimersByTime(1)
      const p2 = store.sendPrompt("s1", "第二条", [])
      vi.advanceTimersByTime(1)
      await Promise.all([p1, p2]) // 两条 prompt 200 回执落地；重取在 gate 上挂起
      // 乐观各挂一条、重取尚未清除（gate 未放行）
      expect(store.optimisticBySession.get("s1")).toHaveLength(2)
      expect(listed).toHaveLength(2)
      // 放行：两次重取各精确清**自己**那条（localId 匹配）——两次各删一条后为 0。
      // 若回退到全清（M4 评审前），单次重取即清空——本断言锁精确语义
      releaseList()
      for (let i = 0; i < 10; i++) await Promise.resolve()
      const rest = store.optimisticBySession.get("s1") ?? []
      expect(rest.length).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("纯附件发送合法（无文本无引用）；大附件走放宽超时（rest-client 内部，见其测试）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    const sentBox: { v: { text: string; files?: Array<{ uri: string }> } | null } = { v: null }
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      ...clientV2Of(),
      prompt: async (_id: string, input: { text: string; files?: Array<{ uri: string }> }) => {
        sentBox.v = input
        return { id: "" }
      },
    })
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    const big = att("a1", "application/pdf", "big.pdf", false)
    big.dataUrl = `data:application/pdf;base64,${"A".repeat(1024 * 1024 + 10)}`
    store.addAttachments("s1", [big])
    const res = await store.sendPrompt("s1", "", [], store.attachmentsFor("s1"))
    expect(res.ok).toBe(true)
    expect(sentBox.v?.files).toHaveLength(1)
    expect(sentBox.v?.files?.[0]?.uri.startsWith("data:application/pdf")).toBe(true)
  })

  it("失败保留附件供重发", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    ;Object.assign((store as unknown as { client: Record<string, unknown> }).client, {
      ...clientV2Of(),
      prompt: async () => {
        throw new Error("boom")
      },
    })
    store.sessionsByProject = new Map([["proj1", sessionsOf(s1)]])
    store.addAttachments("s1", [att("a1", "image/png", "x.png", true)])
    const res = await store.sendPrompt("s1", "", [], store.attachmentsFor("s1"))
    expect(res.ok).toBe(false)
    expect(store.attachmentsFor("s1")).toHaveLength(1)
  })
})

// ============ Alt 域动作（design-keyboard-shortcuts §1.2/§4.1） ============

describe("Alt 域动作：requestWorktreeDelete / closeActiveEntry", () => {
  it("requestWorktreeDelete 置位确认弹窗状态，cancelWorktreeDelete 清空（幂等）", () => {
    store.requestWorktreeDelete(WT1)
    expect(store.pendingWorktreeDelete).toEqual({ directory: WT1, projectId: "proj1" })
    store.cancelWorktreeDelete()
    expect(store.pendingWorktreeDelete).toBeNull()
    store.cancelWorktreeDelete()
    expect(store.pendingWorktreeDelete).toBeNull()
  })

  it("删除中目标与非 git 项目不动作（Alt+⌫ 兜底拒绝；伪项目无 worktree，M1b）", () => {
    store.deletingWorkspaces.add(`proj1 ${WT1}`)
    store.requestWorktreeDelete(WT1)
    expect(store.pendingWorktreeDelete).toBeNull()
    store.projects = [
      ...store.projects,
      { id: "hashX", worktree: "/home/x", time: { created: 0, updated: 0 }, sandboxes: [] },
    ]
    store.requestWorktreeDelete("/home/x", "hashX")
    expect(store.pendingWorktreeDelete).toBeNull()
  })

  it("closeActiveEntry：关当前激活项目（worktree 态亦关整个项目），回退最近候选", async () => {
    store.projects = [
      project(),
      { ...project(), id: "proj2", worktree: "/other", time: { created: 0, updated: 5 }, sandboxes: [] },
    ]
    store.projectStates.default.opened = ["proj1", "proj2"]
    store.projectStates.default.currentWorkspaceId = WT1
    await store.closeActiveEntry()
    expect(store.projectStates.default.opened).toEqual(["proj2"])
    expect(store.projectStates.default.currentProjectId).toBe("proj2")
    expect(store.projectStates.default.currentWorkspaceId).toBeNull()
  })

  it("closeActiveEntry：单 entry 不动作（对齐左栏单 entry 隐藏关闭按钮）", async () => {
    await store.closeActiveEntry()
    expect(store.projectStates.default.opened).toEqual(["proj1"])
    expect(store.projectStates.default.currentProjectId).toBe("proj1")
  })
})

describe("subagent 子会话待处理路由（design-subagent-status §D6）", () => {
  /** 直驱 handleEvent（SSE 已 mock off）：事件信封 { type, properties } */
  function dispatch(ev: { type: string; properties: unknown }) {
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent(ROOT, ev)
  }

  /** 父会话 s1 + 子会话 c1（parentID s1）入 sessionsByProject */
  function seedChild() {
    const parent = session("s1", ROOT, { created: 1, updated: 1 })
    const child = { ...session("c1", ROOT, { created: 2, updated: 2 }), parentID: "s1" } as Session
    store.sessionsByProject.set("proj1", sessionsOf(parent, child))
  }

  it("子会话授权路由到父会话：childPermissionFor 命中 + pendingCountFor 点亮", () => {
    seedChild()
    dispatch({
      type: "permission.asked",
      properties: { id: "per_1", sessionID: "c1", permission: "bash", patterns: ["ls"], metadata: null },
    })
    expect(store.childPermissionFor("s1")?.id).toBe("per_1")
    expect(store.pendingCountFor("s1")).toBe(1)
    // 非父会话不得命中
    expect(store.childPermissionFor("c1")).toBeNull()
  })

  it("子会话表单卡路由：childQuestionsFor 命中 + 与授权计数并列（M6a：form 体系）", () => {
    seedChild()
    dispatch({
      type: "form.created",
      properties: {
        form: {
          id: "frm_1",
          sessionID: "c1",
          title: "继续吗",
          fields: [{ key: "k", type: "string", title: "继续吗", options: [{ value: "y", label: "是" }] }],
        },
      },
    })
    expect(store.childQuestionsFor("s1").map((q) => q.id)).toEqual(["frm_1"])
    expect(store.pendingCountFor("s1")).toBe(1)
  })

  it("父会话自身待处理 + 子会话待处理合并计数", () => {
    seedChild()
    dispatch({
      type: "permission.asked",
      properties: { id: "per_1", sessionID: "s1", permission: "bash", patterns: ["ls"], metadata: null },
    })
    dispatch({
      type: "form.created",
      properties: {
        form: {
          id: "frm_1",
          sessionID: "c1",
          title: "继续吗",
          fields: [{ key: "k", type: "boolean", title: "继续吗" }],
        },
      },
    })
    expect(store.pendingCountFor("s1")).toBe(2)
  })

  it("他端答掉子会话授权：路由与计数随之清除", () => {
    seedChild()
    dispatch({
      type: "permission.asked",
      properties: { id: "per_1", sessionID: "c1", permission: "bash", patterns: ["ls"], metadata: null },
    })
    dispatch({ type: "permission.replied", properties: { requestID: "per_1" } })
    expect(store.childPermissionFor("s1")).toBeNull()
    expect(store.pendingCountFor("s1")).toBe(0)
  })

  it("他端答复/取消表单：form.replied 与 form.cancelled 均按 properties.id 清除", () => {
    seedChild()
    for (const type of ["form.replied", "form.cancelled"] as const) {
      dispatch({
        type: "form.created",
        properties: {
          form: { id: `frm_${type}`, sessionID: "c1", title: "t", fields: [{ key: "k", type: "boolean" }] },
        },
      })
      dispatch({ type, properties: { id: `frm_${type}`, sessionID: "c1" } })
    }
    expect(store.childQuestionsFor("s1")).toHaveLength(0)
  })

  it("无 parentID 关联的会话请求不误路由", () => {
    store.sessionsByProject.set(
      "proj1",
      sessionsOf(
        session("s1", ROOT, { created: 1, updated: 1 }),
        session("s2", ROOT, { created: 2, updated: 2 }),
      ),
    )
    dispatch({
      type: "permission.asked",
      properties: { id: "per_2", sessionID: "s2", permission: "bash", patterns: ["ls"], metadata: null },
    })
    expect(store.childPermissionFor("s1")).toBeNull()
    expect(store.pendingCountFor("s1")).toBe(0)
  })
})

describe("待处理回复动作（M6a：v2 换绑）", () => {
  /** 直驱 handleEvent + clientV2 mock 替换 */
  function dispatch(ev: { type: string; properties: unknown }) {
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent(ROOT, ev)
  }

  it("respondPermission → clientV2.respondPermission(decision)；404 = 他端已答，静默移除", async () => {
    dispatch({
      type: "permission.asked",
      properties: { id: "per_1", sessionID: "s1", action: "bash", resources: ["ls"] },
    })
    const calls: Array<[string, string, string]> = []
    clientV2Of().respondPermission = async (sid: string, rid: string, d: string) => {
      calls.push([sid, rid, d])
    }
    expect(await store.respondPermission("s1", "once")).toEqual({ ok: true })
    expect(calls).toEqual([["s1", "per_1", "once"]])
    expect(store.pendingPermissions.has("s1")).toBe(false)

    dispatch({
      type: "permission.asked",
      properties: { id: "per_2", sessionID: "s1", action: "bash", resources: ["ls"] },
    })
    clientV2Of().respondPermission = async () => {
      throw new ApiError(404, "not-found", "HTTP 404")
    }
    expect(await store.respondPermission("s1", "reject")).toEqual({ ok: true })
    expect(store.pendingPermissions.has("s1")).toBe(false)
  })

  it("replyQuestion → clientV2.replyForm（answer 由 buildFormAnswer 构造）；rejectQuestion → cancelForm", async () => {
    dispatch({
      type: "form.created",
      properties: {
        form: {
          id: "frm_1",
          sessionID: "s1",
          title: "t",
          fields: [
            { key: "b", type: "string", title: "q1", options: [{ value: "x", label: "X" }] },
            { key: "f", type: "boolean", title: "q2" },
          ],
        },
      },
    })
    let seenAnswer: unknown = null
    let cancelled = ""
    clientV2Of().replyForm = async (_sid: string, _fid: string, answer: unknown) => {
      seenAnswer = answer
    }
    clientV2Of().cancelForm = async (_sid: string, fid: string) => {
      cancelled = fid
    }
    expect(
      await store.replyQuestion("frm_1", { 0: { selected: ["x"] }, 1: { selected: ["true"] } }),
    ).toEqual({ ok: true })
    expect(seenAnswer).toEqual({ b: "x", f: true })
    expect(store.pendingQuestions.has("frm_1")).toBe(false)

    dispatch({
      type: "form.created",
      properties: { form: { id: "frm_2", sessionID: "s1", title: "t", fields: [{ key: "k", type: "boolean" }] } },
    })
    expect(await store.rejectQuestion("frm_2")).toEqual({ ok: true })
    expect(cancelled).toBe("frm_2")
    expect(store.pendingQuestions.has("frm_2")).toBe(false)
  })

  it("非 404 失败保留卡片并回传错误", async () => {
    dispatch({
      type: "permission.asked",
      properties: { id: "per_1", sessionID: "s1", action: "bash", resources: ["ls"] },
    })
    clientV2Of().respondPermission = async () => {
      throw new ApiError(500, "server", "HTTP 500")
    }
    const res = await store.respondPermission("s1", "once")
    expect(res.ok).toBe(false)
    expect(res.error).toContain("500")
    expect(store.pendingPermissions.has("s1")).toBe(true)
  })
})

describe("inbox.enqueued 链路（M6c：他端 user 消息实时落地）", () => {
  function dispatch(ev: { type: string; properties: unknown }) {
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent(ROOT, ev)
  }

  it("已加载会话：enqueued → 尾部重取合并 + 新增 user 清乐观（v1 user 分支对称语义）", async () => {
    seedMessages("s1", {
      info: { id: "msg_a1", sessionID: "s1", role: "assistant", time: { created: 100 } },
      parts: [],
    })
    clientV2Of().prompt = async () => ({ id: "" })
    ;(store as unknown as { optimisticBySession: Map<string, unknown[]> }).optimisticBySession.set(
      "s1",
      [{ optimistic: true, localId: "opt_1", text: "在途", createdAt: 1 }],
    )
    clientV2Of().listMessagesPage = async () => ({
      entries: [
        { info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 200 } }, parts: [] },
        { info: { id: "msg_a1", sessionID: "s1", role: "assistant", time: { created: 100 } }, parts: [] },
      ],
      nextCursor: null,
    })
    dispatch({ type: "session.inbox.enqueued", properties: { sessionID: "s1", inboxID: "msg_u1" } })
    await vi.waitFor(() => {
      expect(store.chatEntries("s1").map((e) => (e.kind === "message" ? e.data.info.id : e.kind))).toEqual([
        "msg_a1",
        "msg_u1",
      ])
    })
    // 新增 user 到达 → 乐观全清（回执驱动的精确清除优先，此处是 SSE 兜底）
    expect(store.chatEntries("s1").every((e) => e.kind === "message")).toBe(true)
  })

  it("无新增 user（重复 enqueued/仅 assistant）不清乐观", async () => {
    seedMessages("s1", {
      info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } },
      parts: [],
    })
    ;(store as unknown as { optimisticBySession: Map<string, unknown[]> }).optimisticBySession.set(
      "s1",
      [{ optimistic: true, localId: "opt_1", text: "在途", createdAt: 1 }],
    )
    clientV2Of().listMessagesPage = async () => ({
      entries: [{ info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } }, parts: [] }],
      nextCursor: null,
    })
    dispatch({ type: "session.inbox.enqueued", properties: { sessionID: "s1", inboxID: "msg_u1" } })
    await vi.waitFor(() => expect(store.chatEntries("s1").some((e) => e.kind === "message")).toBe(true))
    expect(store.chatEntries("s1").some((e) => e.kind === "optimistic")).toBe(true)
  })

  it("未加载会话的 enqueued 不触发重取（打开时 REST 快照兜底）", async () => {
    let calls = 0
    clientV2Of().listMessagesPage = async () => {
      calls++
      return { entries: [], nextCursor: null }
    }
    dispatch({ type: "session.inbox.enqueued", properties: { sessionID: "unknown", inboxID: "msg_x" } })
    await new Promise((r) => setTimeout(r, 10))
    expect(calls).toBe(0)
  })

  it("非 user 项（auto-compaction）不消费命令回显标记、不触发重取", async () => {
    let calls = 0
    clientV2Of().listMessagesPage = async () => {
      calls++
      return { entries: [], nextCursor: null }
    }
    ;(store as unknown as { commandEchoPending: Set<string> }).commandEchoPending.add("s1")
    seedMessages("s1")
    dispatch({
      type: "session.inbox.enqueued",
      properties: { sessionID: "s1", inboxID: "msg_c1", item: { type: "compaction" } },
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(calls).toBe(0)
    // 标记保留——真正的 user 回显仍可消费
    expect((store as unknown as { commandEchoPending: Set<string> }).commandEchoPending.has("s1")).toBe(true)
  })

  it("inbox.delivered 触发尾部重取：排队补充消息投影落地后清悬挂乐观（M6c 评审 Y3）", async () => {
    seedMessages("s1", {
      info: { id: "msg_a1", sessionID: "s1", role: "assistant", time: { created: 100 } },
      parts: [],
    })
    // busy 排队的补充：enqueued 时重取扑空（未投影），乐观保留
    ;(store as unknown as { optimisticBySession: Map<string, unknown[]> }).optimisticBySession.set(
      "s1",
      [{ optimistic: true, localId: "opt_1", text: "排队的补充", createdAt: 1 }],
    )
    const clientV2 = clientV2Of()
    clientV2.listMessagesPage = async () => ({ entries: [], nextCursor: null })
    dispatch({ type: "session.inbox.enqueued", properties: { sessionID: "s1", inboxID: "msg_u2" } })
    await new Promise((r) => setTimeout(r, 10))
    expect(store.chatEntries("s1").some((e) => e.kind === "optimistic")).toBe(true)
    // 投影落地（delivered）：重取返回新 user → 乐观清除
    clientV2.listMessagesPage = async () => ({
      entries: [
        { info: { id: "msg_u2", sessionID: "s1", role: "user", time: { created: 300 } }, parts: [] },
        { info: { id: "msg_a1", sessionID: "s1", role: "assistant", time: { created: 100 } }, parts: [] },
      ],
      nextCursor: null,
    })
    dispatch({ type: "session.inbox.delivered", properties: { sessionID: "s1", inboxID: "msg_u2" } })
    await vi.waitFor(() => expect(store.chatEntries("s1").every((e) => e.kind === "message")).toBe(true))
  })

  it("sendCommand 在途标记经 enqueued 转记：回滚到回显消息不回填草稿（design-message-revert §3.3）", async () => {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    seedMessages("s1")
    const clientV2 = clientV2Of()
    const run = deferred<void>()
    clientV2.sendCommand = () => run.promise
    clientV2.listMessagesPage = async () => ({
      entries: [
        {
          info: { id: "msg_u1", sessionID: "s1", role: "user", time: { created: 100 } },
          parts: [{ id: "prt_1", sessionID: "s1", messageID: "msg_u1", type: "text", text: "展开的模板全文" }],
        },
      ],
      nextCursor: null,
    })
    const p = store.sendCommand("s1", "init", "--foo")
    dispatch({ type: "session.inbox.enqueued", properties: { sessionID: "s1", inboxID: "msg_u1" } })
    await vi.waitFor(() =>
      expect(store.chatEntries("s1").some((e) => e.kind === "message" && e.data.info.id === "msg_u1")).toBe(true),
    )
    run.resolve()
    expect(await p).toEqual({ ok: true })
    clientV2.revertStage = async () => ({ messageID: "msg_u1" })
    await store.revertToMessage("s1", "msg_u1")
    expect(store.takeRevertDraft("s1")).toBeNull()
  })
})

describe("execution 生命周期状态（design-typing-indicator §4 来源 0；v2.0.18 活体实测唯一 busy/idle 源）", () => {
  /** 直驱 handleEvent：execution/retry 信封无 location → subscriber 回调 directory="global"，
   *  闸门旁路 + sessionID 解析目录。用例断言 directory="global" 形态下仍生效 */
  function dispatch(ev: { type: string; properties: unknown }) {
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent("global", ev)
  }

  function seedSession() {
    const s1 = session("s1", ROOT, { created: 1, updated: 1 })
    store.sessionsByProject.set("proj1", sessionsOf(s1))
    return s1
  }

  /** emit 计数：执行 fn 并断言至少发生 expectEmits 次（UI 渲染驱动，review 2026-10-01） */
  function expectEmits(fn: () => void, expectEmits: number) {
    let emits = 0
    const unsub = store.subscribe(() => emits++)
    fn()
    unsub()
    expect(emits).toBe(expectEmits)
  }

  it("execution.started → busy；execution.succeeded → idle（wire 帧 data 字段经 subscriber 映射为 properties）", () => {
    seedSession()
    dispatch({ type: "session.execution.started", properties: { sessionID: "s1" } })
    expect(store.statusOf("s1")).toEqual({ type: "busy" })
    dispatch({ type: "session.execution.succeeded", properties: { sessionID: "s1" } })
    expect(store.statusOf("s1")).toEqual({ type: "idle" })
  })

  it("状态变更必须 emit：早退在尾部 emit 之前，缺 emit 则 dots 滞留（review 2026-10-01 回归钉）", () => {
    seedSession()
    expectEmits(() => dispatch({ type: "session.execution.started", properties: { sessionID: "s1" } }), 1)
    expectEmits(() => dispatch({ type: "session.execution.succeeded", properties: { sessionID: "s1" } }), 1)
    // retry 事件同样变更状态 → emit
    expectEmits(
      () =>
        dispatch({
          type: "session.retry.scheduled",
          properties: { sessionID: "s1", attempt: 1, at: 100, error: { type: "x", message: "m" } },
        }),
      1,
    )
    // 无状态变化的重复事件也 emit（同 session.status 无条件语义；rAF 合帧成本可忽略）
    expectEmits(() => dispatch({ type: "session.execution.started", properties: { sessionID: "s1" } }), 1)
  })

  it("execution.failed / interrupted → idle 一并覆盖；directory 按 sessionID 解析进 statusSources", () => {
    const s1 = seedSession()
    dispatch({ type: "session.execution.started", properties: { sessionID: "s1" } })
    dispatch({ type: "session.execution.failed", properties: { sessionID: "s1", error: { type: "unknown", message: "x" } } })
    expect(store.statusOf("s1")).toEqual({ type: "idle" })
    dispatch({ type: "session.execution.started", properties: { sessionID: "s1" } })
    dispatch({ type: "session.execution.interrupted", properties: { sessionID: "s1", reason: "user" } })
    expect(store.statusOf("s1")).toEqual({ type: "idle" })
    // 目录解析：busy 在场时 statusSources 含 ROOT（purgeStatusForDirectories 的卸载键）
    dispatch({ type: "session.execution.started", properties: { sessionID: "s1" } })
    const sources = (store as unknown as { statusSources: Map<string, string> }).statusSources
    expect(sources.get("s1")).toBe(s1.directory)
    dispatch({ type: "session.execution.succeeded", properties: { sessionID: "s1" } })
  })

  it("retry.scheduled → retry（attempt/next/error.message）；started 在锁存中不覆写", () => {
    seedSession()
    dispatch({
      type: "session.retry.scheduled",
      properties: { sessionID: "s1", assistantMessageID: "msg_a1", attempt: 2, at: 5000, error: { type: "rate_limited", message: "rate limited" } },
    })
    expect(store.statusOf("s1")).toMatchObject({ type: "retry", attempt: 2, next: 5000, message: "rate limited" })
    dispatch({ type: "session.execution.started", properties: { sessionID: "s1" } })
    expect(store.statusOf("s1")).toMatchObject({ type: "retry" })
  })

  it("未加载会话 / 已关项目：跳过不建状态（对账兜底）", () => {
    // 未知 sessionID：不建条目
    dispatch({ type: "session.execution.started", properties: { sessionID: "ses_unknown" } })
    expect(store.statusOf("ses_unknown")).toEqual({ type: "idle" })
    // 已知会话但目录未打开（关项目后）：同样跳过
    const s1 = session("s2", "/not-opened", { created: 1, updated: 1 })
    store.sessionsByProject.set("proj_other", sessionsOf(s1))
    dispatch({ type: "session.execution.started", properties: { sessionID: "s2" } })
    expect(store.statusOf("s2")).toEqual({ type: "idle" })
  })
})

describe("用户后台任务（design-subagent-background）", () => {
  function dispatch(ev: { type: string; properties: unknown }, dir = ROOT) {
    ;(store as unknown as { handleEvent: (d: string, e: unknown) => void }).handleEvent(dir, ev)
  }
  function setStatus(sid: string, type: "busy" | "retry" | "idle") {
    ;(store as unknown as { setSessionStatus: (s: string, v: unknown, d?: string) => void })
      .setSessionStatus(sid, { type }, ROOT)
  }
  function child(id: string, created: number): Session {
    return { ...session(id, ROOT, { created, updated: created }), parentID: "p", title: id }
  }
  function seedParent(...children: Session[]) {
    store.sessionsByProject.set(
      "proj1",
      sessionsOf(session("p", ROOT, { created: 1, updated: 1 }), ...children),
    )
    seedMessages("p")
  }
  const toolPart = (tool: string, metadata: Record<string, unknown>) => ({
    id: `prt_${tool}`,
    sessionID: "p",
    messageID: "msg_a",
    type: "tool",
    callID: `c_${tool}`,
    tool,
    state: { status: "running", input: {}, metadata },
  })
  /** subagent part（input/metadata/status 可控）：升格后判据分层的用例夹具 */
  const subagentPart = (
    input: Record<string, unknown>,
    metadata?: Record<string, unknown>,
    status: "running" | "completed" = "running",
  ) => ({
    id: "prt_sub_x",
    sessionID: "p",
    messageID: "msg_a",
    type: "tool" as const,
    callID: "c_sub_x",
    tool: "subagent",
    state: { status, input, ...(metadata ? { metadata } : {}) },
  })

  it("sessionActivity 家族聚合：子会话 busy/retry 点亮父会话，retry 优先，全 idle 才 idle", () => {
    seedParent(child("c1", 2))
    expect(store.sessionActivity("p")).toBe("idle")
    setStatus("c1", "busy")
    expect(store.sessionActivity("p")).toBe("busy")
    setStatus("c1", "retry")
    expect(store.sessionActivity("p")).toBe("retry")
    setStatus("c1", "idle")
    expect(store.sessionActivity("p")).toBe("idle")
  })

  it("runningBackgroundTasks：仅运行中且非工具型；dotStateFor 因后台任务点亮", () => {
    seedParent(child("bg", 2), child("tool", 3))
    setStatus("bg", "busy")
    setStatus("tool", "busy")
    expect(store.dotStateFor("p")).toBe("running")
    expect(store.runningBackgroundTasks("p").map((t) => (t.kind === "shell" ? t.shell.id : t.session.id))).toEqual(["bg", "tool"])
    // 工具型子会话被 task tool part 权威认领 → 排除
    seedMessages("p", {
      info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
      parts: [toolPart("task", { sessionId: "tool" }) as Part],
    })
    expect(store.runningBackgroundTasks("p").map((t) => (t.kind === "shell" ? t.shell.id : t.session.id))).toEqual(["bg"])
  })

  it("D3：session.created 合成启动提示；工具型 tool part 到达后按同判据撤回", () => {
    seedParent()
    dispatch({
      type: "session.created",
      properties: { sessionID: "c1", projectID: "proj1", parentID: "p", title: "Build docs" },
    })
    expect(store.noticesForSession("p").map((n) => n.id)).toEqual(["bg-start:c1"])
    expect(store.chatEntries("p").some((e) => e.kind === "notice")).toBe(true)
    // 工具型 tool part 认领（权威 metadata.sessionId）→ 撤回启动提示
    seedMessages("p", {
      info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
      parts: [toolPart("task", { sessionId: "c1" }) as Part],
    })
    dispatch({ type: "message.part.updated", properties: { sessionID: "p", part: toolPart("task", { sessionId: "c1" }) } })
    expect(store.noticesForSession("p")).toEqual([])
  })

  it("D3：父会话未加载/未开 Tab 时不合成启动提示", () => {
    store.sessionsByProject.set("proj1", sessionsOf(session("p", ROOT, { created: 1, updated: 1 })))
    dispatch({
      type: "session.created",
      properties: { sessionID: "c1", projectID: "proj1", parentID: "p", title: "x" },
    })
    expect(store.noticesForSession("p")).toEqual([])
  })

  it("D3 反向时序：tool part 先于 session.created 认领 → 不插启动提示（review 三轮 #2）", () => {
    seedParent()
    seedMessages("p", {
      info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
      parts: [toolPart("subagent", { sessionId: "c1" }) as Part],
    })
    dispatch({
      type: "session.created",
      properties: { sessionID: "c1", projectID: "proj1", parentID: "p", title: "x" },
    })
    expect(store.noticesForSession("p")).toEqual([])
  })

  it("D3 快照路径撤回：tool part 仅经 REST 落地（断线丢事件）也构成认领（review 四轮 #1）", async () => {
    seedParent()
    dispatch({
      type: "session.created",
      properties: { sessionID: "c1", projectID: "proj1", parentID: "p", title: "x" },
    })
    expect(store.noticesForSession("p")).toHaveLength(1)
    clientV2Of().listMessagesPage = async () => ({
      entries: [
        {
          info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
          parts: [toolPart("subagent", { sessionId: "c1" }) as Part],
        },
      ],
      nextCursor: null,
    })
    await store.loadSessionMessages("p", ROOT)
    expect(store.noticesForSession("p")).toEqual([])
  })

  it("D4 契约钉：工具型 background 完成同样发 source=subagent synthetic → 通知照常渲染（不排除，同移动端）", () => {
    seedParent(child("c1", 2))
    // c1 被 task tool part 认领（工具型）
    seedMessages("p", {
      info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
      parts: [toolPart("task", { sessionId: "c1" }) as Part],
    })
    dispatch({
      type: "session.inbox.enqueued",
      properties: {
        sessionID: "p",
        inboxID: "msg_s1",
        item: {
          type: "synthetic",
          time: { created: 10 },
          payload: {
            metadata: { source: "subagent", childID: "c1", agent: "general", state: "completed" },
          },
        },
      },
    })
    expect(store.noticesForSession("p")).toHaveLength(1)
  })

  it("D4：inbox synthetic 合成完成提示；REST 快照同 id 去重", async () => {
    seedParent()
    dispatch({
      type: "session.inbox.enqueued",
      properties: {
        sessionID: "p",
        inboxID: "msg_s1",
        item: {
          type: "synthetic",
          time: { created: 10 },
          payload: {
            text: '<subagent sessionID="c1" state="completed" description="Build docs">done</subagent>',
            metadata: { source: "subagent", childID: "c1", state: "completed" },
          },
        },
      },
    })
    expect(store.noticesForSession("p").map((n) => [n.id, n.state, n.label])).toEqual([
      ["msg_s1", "completed", "Build docs"],
    ])
    // REST 快照携带同一 id 的 synthetic → 去重不重复
    clientV2Of().listMessagesPage = async () => ({
      entries: [
        {
          info: {
            id: "msg_s1",
            sessionID: "p",
            role: "user",
            time: { created: 10 },
            metadata: { source: "subagent", childID: "c1", state: "completed" },
          },
          parts: [
            {
              id: "msg_s1:text",
              sessionID: "p",
              messageID: "msg_s1",
              type: "text",
              text: '<subagent sessionID="c1" state="completed" description="Build docs">done</subagent>',
              synthetic: true,
            },
          ],
        },
      ],
      nextCursor: null,
    })
    await store.loadSessionMessages("p", ROOT)
    expect(store.noticesForSession("p")).toHaveLength(1)
  })

  it("subagent tool part 也算前台认领（与 task 同判据），且被排除出任务条", () => {
    seedParent(child("tool2", 4))
    setStatus("tool2", "busy")
    seedMessages("p", {
      info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
      parts: [toolPart("subagent", { sessionID: "tool2" }) as Part],
    })
    expect(store.foregroundClaimedChildIdsFor("p").has("tool2")).toBe(true)
    expect(store.runningBackgroundTasks("p")).toEqual([])
  })

  it("升格（2026-10-08）：background:true 派生——启动提示照插、任务条纳入、对账后不撤", async () => {
    seedParent(child("bg1", 2))
    setStatus("bg1", "busy")
    // 线上实测序：tool.called 先落地（running + input.background:true，metadata 未写）
    seedMessages("p", {
      info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
      parts: [subagentPart({ description: "bg1", background: true }) as Part],
    })
    dispatch({
      type: "session.created",
      properties: { sessionID: "bg1", projectID: "proj1", parentID: "p", title: "bg1" },
    })
    // 非前台认领 → 插入启动提示（升格核心：路径②与命令型同权）
    expect(store.noticesForSession("p").map((n) => n.id)).toEqual(["bg-start:bg1"])
    // 派发窗口内（part 仍 running）短暂排除任务条
    expect(store.runningBackgroundTasks("p")).toEqual([])
    // tool.success 落地：part completed + metadata.sessionID，子会话仍在跑 → 任务条纳入
    seedMessages("p", {
      info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
      parts: [subagentPart({ description: "bg1", background: true }, { sessionID: "bg1" }, "completed") as Part],
    })
    expect(store.runningBackgroundTasks("p").map((t) => (t.kind === "shell" ? t.shell.id : t.session.id))).toEqual(["bg1"])
    // REST 对账（60s 周期/重连兜底）带回同一 completed part → 启动提示保留
    //（2026-10-07 现场病灶回归钉：旧判据 completed 认领即撤 → 闪现消失）
    clientV2Of().listMessagesPage = async () => ({
      entries: [
        {
          info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
          parts: [subagentPart({ description: "bg1", background: true }, { sessionID: "bg1" }, "completed") as Part],
        },
      ],
      nextCursor: null,
    })
    await store.loadSessionMessages("p", ROOT)
    expect(store.noticesForSession("p").map((n) => n.id)).toEqual(["bg-start:bg1"])
    expect(store.runningBackgroundTasks("p").map((t) => (t.kind === "shell" ? t.shell.id : t.session.id))).toEqual(["bg1"])
  })

  it("升格：前台转后台——运行中前台 part 排除任务条，转换（part completed）后纳入", () => {
    seedParent(child("fg1", 2))
    setStatus("fg1", "busy")
    // 前台阻塞运行：part running + input 无 background
    seedMessages("p", {
      info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
      parts: [subagentPart({ description: "fg1" }, { sessionID: "fg1" }) as Part],
    })
    expect(store.runningBackgroundTasks("p")).toEqual([])
    // POST /api/session/{p}/background：jobs.backgroundAll → tool.success → part completed
    //（input.background 仍缺省）；子会话继续跑 → 后台运行态
    seedMessages("p", {
      info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
      parts: [subagentPart({ description: "fg1" }, { sessionID: "fg1" }, "completed") as Part],
    })
    expect(store.runningBackgroundTasks("p").map((t) => (t.kind === "shell" ? t.shell.id : t.session.id))).toEqual(["fg1"])
  })

  it("转后台提示（③对齐裁定 2026-10-08）：part completed 事件合成 bg-convert；幂等不重插", () => {
    seedParent(child("fg3", 2))
    setStatus("fg3", "busy")
    seedMessages("p", {
      info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
      parts: [subagentPart({ description: "fg3" }, { sessionID: "fg3" }) as Part],
    })
    // 转换前：无任何通知
    expect(store.noticesForSession("p")).toEqual([])
    // tool.success（转换）落地：part completed + 子会话仍在跑 → 合成转后台提示
    dispatch({
      type: "message.part.updated",
      properties: {
        sessionID: "p",
        part: subagentPart({ description: "fg3" }, { sessionID: "fg3" }, "completed"),
      },
    })
    const first = store.noticesForSession("p")
    expect(first.map((n) => [n.id, n.kind])).toEqual([["bg-convert:fg3", "background-converted"]])
    // 重复 part 事件（progress/其他 part 波动）：幂等，不重插不抖动
    dispatch({
      type: "message.part.updated",
      properties: {
        sessionID: "p",
        part: subagentPart({ description: "fg3" }, { sessionID: "fg3" }, "completed"),
      },
    })
    expect(store.noticesForSession("p")).toEqual(first)
    expect(store.chatEntries("p").some((e) => e.kind === "notice")).toBe(true)
  })

  it("转后台提示：前台正常完成（子会话先归 idle）不合成——jobs.block 语义防误报", () => {
    seedParent(child("fg4", 2))
    seedMessages("p", {
      info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
      parts: [subagentPart({ description: "fg4" }, { sessionID: "fg4" }) as Part],
    })
    // 前台正常完成序：子会话 execution.succeeded（idle）先于 tool.success
    setStatus("fg4", "idle")
    dispatch({
      type: "message.part.updated",
      properties: {
        sessionID: "p",
        part: subagentPart({ description: "fg4" }, { sessionID: "fg4" }, "completed"),
      },
    })
    expect(store.noticesForSession("p")).toEqual([])
  })

  it("转后台提示：SSE 缺口——REST 对账恢复 part completed + 子会话运行中，同样合成", async () => {
    seedParent(child("fg5", 2))
    setStatus("fg5", "busy")
    // 缺口：无 SSE part 事件，session.created 亦缺席（重连不回放）
    clientV2Of().listMessagesPage = async () => ({
      entries: [
        {
          info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
          parts: [subagentPart({ description: "fg5" }, { sessionID: "fg5" }, "completed") as Part],
        },
      ],
      nextCursor: null,
    })
    await store.loadSessionMessages("p", ROOT)
    expect(store.noticesForSession("p").map((n) => n.id)).toEqual(["bg-convert:fg5"])
    expect(store.runningBackgroundTasks("p").map((t) => (t.kind === "shell" ? t.shell.id : t.session.id))).toEqual(["fg5"])
  })

  it("启动提示 REST 重建（2026-10-08 重建修订）：窗口内①②补 bg-start、前台认领不补、窗口外待翻页", async () => {
    // ①cmd=命令型历史子（无 part）；②bg2=background:true 历史子；③fg6=前台完成子；old=更早的①
    seedParent(child("old", 1), child("cmd", 10), child("bg2", 12), child("fg6", 14))
    // REST 首页只覆盖 created >= 5（更早历史在未加载页）
    const msg = (id: string, created: number, role: "user" | "assistant" = "user", parts: Part[] = []) =>
      ({ info: { id, sessionID: "p", role, time: { created } }, parts }) as MessageWithParts
    clientV2Of().listMessagesPage = async () => ({
      entries: [
        msg("m1", 5),
        msg("m2", 11, "assistant", [subagentPart({ description: "bg2", background: true }, { sessionID: "bg2" }, "completed") as Part]),
        msg("m3", 13, "assistant", [subagentPart({ description: "fg6" }, { sessionID: "fg6" }, "completed") as Part]),
      ],
      nextCursor: "c1",
    })
    await store.loadSessionMessages("p", ROOT)
    expect(store.noticesForSession("p").map((n) => n.id)).toEqual(["bg-start:cmd", "bg-start:bg2"])
    // 翻页下探：更早页合并（窗口下界降到 0）→ old 也补上；幂等不重复
    clientV2Of().listMessagesPage = async () => ({ entries: [msg("m0", 0)], nextCursor: null })
    ;(store as unknown as { mergeMessagePage: (sid: string, msgs: MessageWithParts[]) => number }).mergeMessagePage(
      "p",
      [msg("m0", 0)],
    )
    expect(store.noticesForSession("p").map((n) => n.id)).toEqual([
      "bg-start:old",
      "bg-start:cmd",
      "bg-start:bg2",
    ])
  })

  it("启动提示 REST 重建：created 取子会话行权威时间戳，与 live 插入同值（幂等无抖动）", async () => {
    seedParent(child("cmd2", 1000))
    dispatch({
      type: "session.created",
      properties: { sessionID: "cmd2", projectID: "proj1", parentID: "p", title: "cmd2" },
    })
    const live = store.noticesForSession("p")[0]
    clientV2Of().listMessagesPage = async () => ({
      entries: [
        {
          info: { id: "m1", sessionID: "p", role: "user", time: { created: 500 } },
          parts: [],
        },
      ],
      nextCursor: null,
    })
    await store.loadSessionMessages("p", ROOT)
    expect(store.noticesForSession("p")).toEqual([live])
  })

  it("启动提示 REST 重建：live 骨架值（信封时间）经一次对账校正到会话行权威时间（reviewer nit 1）", async () => {
    seedParent(child("cmd3", 999))
    // live：session.created 事件骨架 time.created = eventTime，与会话行权威 999 不等
    dispatch({
      type: "session.created",
      properties: { sessionID: "cmd3", projectID: "proj1", parentID: "p", title: "cmd3" },
    })
    const live = store.noticesForSession("p")[0]
    expect(live.created).not.toBe(999)
    // 会话快照落地：注册表恢复权威行（time.created = 999）
    store.sessionsByProject.set(
      "proj1",
      sessionsOf(session("p", ROOT, { created: 1, updated: 1 }), child("cmd3", 999)),
    )
    clientV2Of().listMessagesPage = async () => ({
      entries: [
        { info: { id: "m1", sessionID: "p", role: "user", time: { created: 500 } }, parts: [] },
      ],
      nextCursor: null,
    })
    await store.loadSessionMessages("p", ROOT)
    expect(store.noticesForSession("p")).toEqual([
      { ...live, created: 999 },
    ])
    // 再合并：幂等，不再变化
    await store.loadSessionMessages("p", ROOT)
    expect(store.noticesForSession("p")).toEqual([{ ...live, created: 999 }])
  })

  it("续跑认领：input.sessionID 持久认据——REST 合并洗掉 progress metadata 后前台续跑子会话不误插", async () => {
    seedParent(child("c9", 10))
    setStatus("c9", "busy")
    // 运行中续跑 part：REST 态 metadata 为空（progress 不持久化），input.sessionID 是唯一认据
    clientV2Of().listMessagesPage = async () => ({
      entries: [
        {
          info: { id: "m1", sessionID: "p", role: "user", time: { created: 5 } },
          parts: [],
        },
        {
          info: { id: "m2", sessionID: "p", role: "assistant", time: { created: 11 } },
          parts: [subagentPart({ description: "继续旧任务", sessionID: "c9" }) as Part],
        },
      ],
      nextCursor: null,
    })
    await store.loadSessionMessages("p", ROOT)
    expect(store.noticesForSession("p")).toEqual([])
    expect(store.runningBackgroundTasks("p")).toEqual([])
  })

  it("升格：SSE 缺口吞掉 tool.called——session.created 误插前台启动提示，REST 恢复后撤回", async () => {
    seedParent()
    // 缺口：part 缺失（或 input 为字符串），session.created 直达 → 误插
    dispatch({
      type: "session.created",
      properties: { sessionID: "fg2", projectID: "proj1", parentID: "p", title: "fg2" },
    })
    expect(store.noticesForSession("p")).toHaveLength(1)
    // 对账带回前台 part（running + background 缺省 + metadata.sessionID）→ 撤回
    clientV2Of().listMessagesPage = async () => ({
      entries: [
        {
          info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
          parts: [subagentPart({ description: "fg2" }, { sessionID: "fg2" }) as Part],
        },
      ],
      nextCursor: null,
    })
    await store.loadSessionMessages("p", ROOT)
    expect(store.noticesForSession("p")).toEqual([])
  })

  it("关闭父 Tab（cleanupSessionState）清通知，但不影响家族聚合索引", () => {
    seedParent(child("c1", 2))
    dispatch({
      type: "session.created",
      properties: { sessionID: "c1", projectID: "proj1", parentID: "p", title: "x" },
    })
    expect(store.noticesForSession("p")).toHaveLength(1)
    setStatus("c1", "busy")
    ;(store as unknown as { cleanupSessionState: (s: string) => void }).cleanupSessionState("p")
    expect(store.noticesForSession("p")).toEqual([])
    // 归档不删会话：家族聚合仍能看到运行中的子会话
    expect(store.sessionActivity("p")).toBe("busy")
  })
})

describe("未读标记（design-unread-marker）", () => {
  function client() {
    return (
      store as unknown as {
        client: {
          getSession: (sid: string) => Promise<unknown>
          markSessionViewed: (sid: string, idle: number) => Promise<void>
        }
      }
    ).client
  }
  function dispatch(ev: { type: string; properties: unknown }) {
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent(ROOT, ev)
  }
  function seed(id: string, time: Session["time"]) {
    store.sessionsByProject.set("proj1", sessionsOf(session(id, ROOT, time)))
  }
  const flush = () => new Promise<void>((r) => setTimeout(r, 0))

  it("dotStateFor：idle + 未读 → unread；viewed 达到 idle → idle", () => {
    seed("s1", { created: 1, updated: 1, idle: 100 })
    expect(store.dotStateFor("s1")).toBe("unread")
    seed("s1", { created: 1, updated: 1, idle: 100, viewed: 100 })
    expect(store.dotStateFor("s1")).toBe("idle")
  })

  it("子会话不判未读（顶层会话承载，同 TUI）", () => {
    store.sessionsByProject.set(
      "proj1",
      sessionsOf({ ...session("c1", ROOT, { created: 1, updated: 1, idle: 100 }), parentID: "p" }),
    )
    expect(store.dotStateFor("c1")).toBe("idle")
  })

  it("激活 chat Tab 即 ack：POST /view 回传观察到的 idle 并乐观置 viewed", async () => {
    seed("s1", { created: 1, updated: 1, idle: 250 })
    const calls: Array<[string, number]> = []
    client().markSessionViewed = async (sid, idle) => {
      calls.push([sid, idle])
    }
    store.activeTabKey = "chat:s1"
    store.emit()
    await flush()
    expect(calls).toEqual([["s1", 250]])
    expect(store.findSession("s1")?.time.viewed).toBe(250)
    expect(store.dotStateFor("s1")).toBe("idle")
  })

  it("ack 去重：同一 idle 不重复 POST", async () => {
    seed("s1", { created: 1, updated: 1, idle: 250 })
    const calls: Array<[string, number]> = []
    client().markSessionViewed = async (sid, idle) => {
      calls.push([sid, idle])
    }
    store.activeTabKey = "chat:s1"
    store.emit()
    store.emit()
    await flush()
    expect(calls).toHaveLength(1)
  })

  it("非激活 Tab 不 ack（未读保持）", async () => {
    seed("s1", { created: 1, updated: 1, idle: 250 })
    const calls: unknown[] = []
    client().markSessionViewed = async (...a) => {
      calls.push(a)
    }
    store.activeTabKey = "file:/x"
    store.emit()
    await flush()
    expect(calls).toHaveLength(0)
    expect(store.dotStateFor("s1")).toBe("unread")
  })

  it("ack 失败：指数退避重试，成功后置 viewed", async () => {
    vi.useFakeTimers()
    try {
      seed("s1", { created: 1, updated: 1, idle: 100 })
      let attempt = 0
      client().markSessionViewed = async () => {
        attempt++
        if (attempt === 1) throw new Error("net")
      }
      store.activeTabKey = "chat:s1"
      store.emit()
      await vi.advanceTimersByTimeAsync(0)
      expect(attempt).toBe(1)
      await vi.advanceTimersByTimeAsync(250)
      expect(attempt).toBe(2)
      expect(store.findSession("s1")?.time.viewed).toBe(100)
      expect(store.dotStateFor("s1")).toBe("idle")
    } finally {
      vi.useRealTimers()
    }
  })

  it("session.viewed 事件合并水位（他端 ack）——信封缺 location（global）也收敛", () => {
    seed("s1", { created: 1, updated: 1, idle: 100 })
    expect(store.dotStateFor("s1")).toBe("unread")
    // 模拟信封无 location：subscriber 回调 directory="global"（旁路按 sessionID 反查）
    ;(store as unknown as { handleEvent: (dir: string, ev: unknown) => void }).handleEvent("global", {
      type: "session.viewed",
      properties: { sessionID: "s1", idle: 100 },
    })
    expect(store.findSession("s1")?.time.viewed).toBe(100)
    expect(store.dotStateFor("s1")).toBe("idle")
  })

  it("run 终态补拉：execution.succeeded → GET /api/session/:id 落权威 idle → 未读", async () => {
    seed("s1", { created: 1, updated: 1 })
    client().getSession = async () => ({
      id: "s1",
      projectID: "proj1",
      time: { created: 1, updated: 1, idle: 500 },
      location: { directory: ROOT },
    })
    dispatch({ type: "session.execution.succeeded", properties: { sessionID: "s1" } })
    await flush()
    expect(store.findSession("s1")?.time.idle).toBe(500)
    expect(store.dotStateFor("s1")).toBe("unread")
  })

  it("interrupted+shutdown 不补拉（server 不推进 idle）", async () => {
    seed("s1", { created: 1, updated: 1 })
    let called = 0
    client().getSession = async () => {
      called++
      return { id: "s1", projectID: "proj1", time: { created: 1, updated: 1, idle: 9 }, location: { directory: ROOT } }
    }
    dispatch({ type: "session.execution.interrupted", properties: { sessionID: "s1", reason: "shutdown" } })
    await flush()
    expect(called).toBe(0)
  })
})

describe("findChildSession 降级匹配（design-subagent-status §D3）", () => {
  const child = (id: string, title: string, created: number): Session => ({
    id,
    projectID: "proj1",
    directory: ROOT,
    parentID: "parent",
    title,
    time: { created, updated: created },
  })

  it("描述命中 title 前缀：取 created 最新", () => {
    store.sessionsByProject.set(
      "proj1",
      sessionsOf(child("ses_a", "评审 A", 1), child("ses_b", "评审 B", 2)),
    )
    expect(store.findChildSession("parent", "评审")?.id).toBe("ses_b")
  })

  it("描述不命中：返回 null，不猜最新子会话", () => {
    store.sessionsByProject.set("proj1", sessionsOf(child("ses_a", "完全不同的标题", 1)))
    expect(store.findChildSession("parent", "评审")).toBeNull()
  })

  it("无描述：仍取 created 最新", () => {
    store.sessionsByProject.set(
      "proj1",
      sessionsOf(child("ses_a", "A", 1), child("ses_b", "B", 2)),
    )
    expect(store.findChildSession("parent")?.id).toBe("ses_b")
  })
})

describe("后台 shell 任务（design-shell-background，2026-10-20）", () => {
  function dispatch(ev: { type: string; properties: unknown }, dir = ROOT) {
    ;(store as unknown as { handleEvent: (d: string, e: unknown) => void }).handleEvent(dir, ev)
  }
  function seedParent() {
    store.sessionsByProject.set("proj1", sessionsOf(session("p", ROOT, { created: 1, updated: 1 })))
    seedMessages("p")
  }
  const shellPartCompleted = (shellID: string, background: boolean) => ({
    id: `prt_sh_${shellID}`,
    sessionID: "p",
    messageID: "msg_a",
    type: "tool" as const,
    callID: `c_${shellID}`,
    tool: "shell",
    state: {
      status: "completed",
      input: { command: `cmd-${shellID}`, ...(background ? { background: true } : {}) },
      output: "",
      title: "shell",
      metadata: { shellID, status: "running", truncated: false },
    },
  })

  it("SSE 派发即返回（②）：called → success（metadata status running）合成启动通知", () => {
    seedParent()
    seedMessages("p", {
      info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
      parts: [],
    })
    // 真实事件序：input.started（建 part 带 tool 名）→ called（parsed input）→ success
    dispatch({ type: "session.tool.input.started", properties: { sessionID: "p", assistantMessageID: "msg_a", id: "prt_sh_x", name: "shell" } })
    dispatch({ type: "session.tool.called", properties: { sessionID: "p", assistantMessageID: "msg_a", id: "prt_sh_x", name: "shell", input: { command: "npm run dev", background: true } } })
    dispatch({
      type: "session.tool.success",
      properties: { sessionID: "p", assistantMessageID: "msg_a", id: "prt_sh_x", content: [], metadata: { shellID: "sh_x", status: "running", truncated: false } },
    })
    const notices = store.noticesForSession("p")
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      id: "bg-shell-start:sh_x",
      kind: "background-started",
      label: "npm run dev",
      shellID: "sh_x",
    })
  })

  it("前台正常完成（metadata status completed）：不合成通知", () => {
    seedParent()
    seedMessages("p", {
      info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
      parts: [],
    })
    dispatch({ type: "session.tool.input.started", properties: { sessionID: "p", assistantMessageID: "msg_a", id: "prt_sh_y", name: "shell" } })
    dispatch({ type: "session.tool.called", properties: { sessionID: "p", assistantMessageID: "msg_a", id: "prt_sh_y", name: "shell", input: { command: "ls" } } })
    dispatch({
      type: "session.tool.success",
      properties: { sessionID: "p", assistantMessageID: "msg_a", id: "prt_sh_y", content: [], metadata: { shellID: "sh_y", status: "completed", truncated: false } },
    })
    expect(store.noticesForSession("p")).toHaveLength(0)
  })

  it("inbox synthetic source:shell → finished 通知（timedOut 细分 + label 取 XML command）", () => {
    seedParent()
    dispatch({
      type: "session.inbox.enqueued",
      properties: {
        sessionID: "p",
        inboxID: "msg_fin",
        item: {
          type: "synthetic",
          time: { created: 9 },
          payload: {
            text: '<shell id="sh_x" state="completed" command="npm run build">\nok\n</shell>',
            metadata: { source: "shell", shellID: "sh_x", state: "completed", timeout: true, truncated: false },
          },
        },
      },
    })
    const notices = store.noticesForSession("p")
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      id: "msg_fin",
      kind: "background-finished",
      label: "npm run build",
      state: "completed",
      shellID: "sh_x",
      timedOut: true,
    })
  })

  it("reconcileShellTasks：listShells 按 metadata.sessionID 归属过滤入卡，dotStateFor 点亮", async () => {
    seedParent()
    clientV2Of().listShells = async () => [
      { id: "sh_1", status: "running", command: "npm run dev", metadata: { sessionID: "p" }, time: { started: 1 } },
      { id: "sh_2", status: "running", command: "other session", metadata: { sessionID: "ses_other" }, time: { started: 1 } },
    ]
    ;(store as unknown as { reconcileShellTasks: (s: string) => void }).reconcileShellTasks("p")
    await vi.waitFor(() => {
      expect(store.runningBackgroundTasks("p")).toHaveLength(1)
    })
    expect(store.runningBackgroundTasks("p")[0]).toMatchObject({ kind: "shell", shell: { id: "sh_1" } })
    // 指示器点亮（不动 sessionActivity——输入锁口径零波及）
    expect(store.dotStateFor("p")).toBe("running")
    expect(store.sessionActivity("p")).toBe("idle")

    // finished 通知到达 → 终态集过滤，卡移除、指示器熄灭
    clientV2Of().listShells = async () => [
      { id: "sh_1", status: "running", command: "npm run dev", metadata: { sessionID: "p" }, time: { started: 1 } },
    ]
    seedMessages(
      "p",
      {
        info: { id: "msg_fin", sessionID: "p", role: "user", time: { created: 9 }, metadata: { source: "shell", shellID: "sh_1", state: "completed" } },
        parts: [{ id: "msg_fin:text", sessionID: "p", messageID: "msg_fin", type: "text", text: "<shell>", synthetic: true } as Part],
      },
    )
    ;(store as unknown as { extractSyntheticNotices: (s: string, m: unknown) => void }).extractSyntheticNotices("p", [...store.messagesBySession.get("p")!.values()])
    ;(store as unknown as { reconcileShellTasks: (s: string) => void }).reconcileShellTasks("p")
    await vi.waitFor(() => {
      expect(store.runningBackgroundTasks("p")).toHaveLength(0)
    })
    expect(store.dotStateFor("p")).not.toBe("running")
  })

  it("stopBackgroundShell：deleteShell + deletedShellIds 记忆 + 本地即时移除", async () => {
    seedParent()
    clientV2Of().listShells = async () => [
      { id: "sh_1", status: "running", command: "npm run dev", metadata: { sessionID: "p" }, time: { started: 1 } },
    ]
    ;(store as unknown as { reconcileShellTasks: (s: string) => void }).reconcileShellTasks("p")
    await vi.waitFor(() => {
      expect(store.runningBackgroundTasks("p")).toHaveLength(1)
    })
    const deleted: Array<[string, string]> = []
    clientV2Of().deleteShell = async (id: string, directory: string) => {
      deleted.push([id, directory])
    }
    await store.stopBackgroundShell("p", "sh_1")
    // location-scoped（2026-10-21 活体）：DELETE 必带 shell 所属目录，缺省恒 404
    expect(deleted).toEqual([["sh_1", ROOT]])
    expect(store.runningBackgroundTasks("p")).toHaveLength(0)
    // 404 空态文案二分判据（决策 6）
    expect(store.shellDeletedLocally("sh_1")).toBe(true)
    expect(store.shellDeletedLocally("sh_2")).toBe(false)
  })

  it("rebuildShellNotices（REST 重建）：part 判据持久——②③终态后均可重建", () => {
    seedParent()
    seedMessages("p", {
      info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 100 } },
      parts: [shellPartCompleted("sh_a", true) as Part, shellPartCompleted("sh_b", false) as Part],
    })
    ;(store as unknown as { rebuildShellNotices: (s: string) => void }).rebuildShellNotices("p")
    const ids = store.noticesForSession("p").map((n) => n.id)
    expect(ids).toContain("bg-shell-start:sh_a")
    expect(ids).toContain("bg-shell-convert:sh_b")
  })
})

describe("后台 shell——SSE 缺口 input 守卫（review #2）", () => {
  function dispatch(ev: { type: string; properties: unknown }, dir = ROOT) {
    ;(store as unknown as { handleEvent: (d: string, e: unknown) => void }).handleEvent(dir, ev)
  }

  it("success 时 input 是原始 JSON 字符串（缺口吞掉 called）：live 不插——②③分流无依据，REST 对账重建", () => {
    store.sessionsByProject.set("proj1", sessionsOf(session("p", ROOT, { created: 1, updated: 1 })))
    seedMessages("p", {
      info: { id: "msg_a", sessionID: "p", role: "assistant", time: { created: 1 } },
      parts: [],
    })
    dispatch({ type: "session.tool.input.started", properties: { sessionID: "p", assistantMessageID: "msg_a", id: "prt_sh_z", name: "shell" } })
    dispatch({ type: "session.tool.input.ended", properties: { sessionID: "p", assistantMessageID: "msg_a", id: "prt_sh_z", text: '{"command":"npm run dev","background":true}' } })
    dispatch({
      type: "session.tool.success",
      properties: { sessionID: "p", assistantMessageID: "msg_a", id: "prt_sh_z", content: [], metadata: { shellID: "sh_z", status: "running", truncated: false } },
    })
    expect(store.noticesForSession("p")).toHaveLength(0)
  })
})

// ============ 项目身份归一化（design-project-identity，2026-11-09） ============

describe("项目身份归一化（design-project-identity）", () => {
  const SPLIT = "/split"
  const OLD_ID = "proj_old"
  const CUR_ID = "proj_cur"

  const splitProj = (id: string, created: number): Project => ({
    id,
    worktree: SPLIT,
    vcs: "git",
    time: { created, updated: created, active: created },
    sandboxes: [],
  })
  const OLD_P = splitProj(OLD_ID, 100)
  const CUR_P = splitProj(CUR_ID, 200)

  /** 可指定 pid 的会话夹具（SPLIT 目录） */
  const splitSess = (id: string, pid: string): Session => ({
    id,
    projectID: pid,
    directory: SPLIT,
    title: id,
    time: { created: Number(id.slice(1)), updated: Number(id.slice(1)) },
  })

  /** 分裂数据就位：projects 双行 + opened 指向当前行 + 归一化例程已跑 */
  function seedSplit(opened: string[] = [CUR_ID]) {
    store.projects = [OLD_P, CUR_P] // server 序任意（active 抖动不影响判定）
    store.projectStates.default = { opened, currentProjectId: opened[0] ?? null, currentWorkspaceId: null }
    ;(store as unknown as { normalizeProjectIdentities: () => void }).normalizeProjectIdentities()
  }

  it("normalizeProjectIdentities：运行时重键 + 持久化归一（全 profile）+ opened 去重保位", () => {
    store.projects = [OLD_P, CUR_P]
    store.projectStates = {
      default: { opened: [OLD_ID, CUR_ID, "other"], currentProjectId: OLD_ID, currentWorkspaceId: null },
      prof2: { opened: [OLD_ID], currentProjectId: OLD_ID, currentWorkspaceId: null },
    }
    store.tabMemory = { default: { [SPLIT]: { projectId: OLD_ID, tabs: [], active: null } } }
    const tsRef = store as unknown as {
      tabSession: Record<string, { tabs: Array<{ kind: string; key: string; projectId: string; directory: string; title: string }>; scopeActive: Record<string, string | null> }>
    }
    tsRef.tabSession = {
      default: {
        tabs: [{ kind: "chat", key: "chat:s1", projectId: OLD_ID, directory: SPLIT, title: "t" }],
        scopeActive: {},
      },
    }
    store.sessionsByProject.set(OLD_ID, sessionsOf(splitSess("s1", OLD_ID)))
    ;(store as unknown as { worktreeDirs: Map<string, string[]> }).worktreeDirs.set(OLD_ID, [SPLIT])
    ;(store as unknown as { provisionalWorktreeDirs: Map<string, string> }).provisionalWorktreeDirs.set(
      "/wt",
      OLD_ID,
    )
    ;(store as unknown as { sessionLocationVersions: Map<string, unknown> }).sessionLocationVersions.set("s1", {
      updated: 1,
      projectID: OLD_ID,
      directory: SPLIT,
    })
    store.tabs.push({
      kind: "chat",
      key: "chat:s1",
      projectId: OLD_ID,
      title: "s1",
      directory: SPLIT,
    })

    const norm = store as unknown as { normalizeProjectIdentities: () => void }
    norm.normalizeProjectIdentities()

    // opened 去重保位（旧 id 首现位归当前行）+ currentProjectId 归一
    expect(store.projectStates.default.opened).toEqual([CUR_ID, "other"])
    expect(store.projectStates.default.currentProjectId).toBe(CUR_ID)
    expect(store.projectStates.prof2.opened).toEqual([CUR_ID])
    // 记忆/投影归一
    expect(store.tabMemory.default[SPLIT]!.projectId).toBe(CUR_ID)
    expect(tsRef.tabSession.default!.tabs[0]!.projectId).toBe(CUR_ID)
    // 运行时重键：会话 map/库存/临时锚点/版本记录/Tab
    expect(store.sessionsByProject.get(OLD_ID)).toBeUndefined()
    expect(store.sessionsByProject.get(CUR_ID)!.get("s1")!.projectID).toBe(CUR_ID)
    expect((store as unknown as { worktreeDirs: Map<string, string[]> }).worktreeDirs.get(OLD_ID)).toBeUndefined()
    expect(
      (store as unknown as { provisionalWorktreeDirs: Map<string, string> }).provisionalWorktreeDirs.get("/wt"),
    ).toBe(CUR_ID)
    expect(
      (store as unknown as { sessionLocationVersions: Map<string, { projectID: string }> }).sessionLocationVersions.get(
        "s1",
      )!.projectID,
    ).toBe(CUR_ID)
    expect(store.tabs[0]!.projectId).toBe(CUR_ID)
    // 幂等：二次归一无变化（opened 引用稳定）
    const before = store.projectStates.default.opened
    norm.normalizeProjectIdentities()
    expect(store.projectStates.default.opened).toBe(before)
  })

  it("快照归属纽带 = directory：当前行拉回旧行 pid 会话，归一登记、visibleSessions 恢复", async () => {
    seedSplit()
    snapshots.set(SPLIT, [splitSess("s1", OLD_ID), splitSess("s2", OLD_ID)])
    await store.refreshSessionsForProject(CUR_P)
    // 实体 projectID 归一为登记键；旧行键无残留
    expect(store.sessionsByProject.get(OLD_ID)).toBeUndefined()
    expect(store.sessionsByProject.get(CUR_ID)!.get("s1")!.projectID).toBe(CUR_ID)
    // 当前作用域可见（updated 降序）
    expect(store.visibleSessions.map((s) => s.id)).toEqual(["s2", "s1"])
  })

  it("reconciler 快照分组：server 原值 pid=旧行也能落地（双防线）", () => {
    seedSplit()
    ;(store as unknown as { applySessionsSnapshot: (pid: string, dir: string, list: Session[]) => void })
      .applySessionsSnapshot(OLD_ID, SPLIT, [splitSess("s1", OLD_ID)])
    expect(store.sessionsByProject.get(CUR_ID)!.get("s1")!.projectID).toBe(CUR_ID)
  })

  it("relocate：旧行 pid 归一后不落「移出已打开项目」分支（不关 Tab）；未知 pid 照旧关", async () => {
    seedSplit()
    snapshots.set(SPLIT, [splitSess("s1", OLD_ID)])
    await store.refreshSessionsForProject(CUR_P)
    store.tabs.push({ kind: "chat", key: "chat:s1", projectId: CUR_ID, title: "s1", directory: SPLIT })

    // 旧行 pid（他端 session.moved 携 server 原值）→ 归一命中当前行，Tab 保留
    ;(store as unknown as { relocateSession: (s: Session) => boolean }).relocateSession({
      ...splitSess("s1", OLD_ID),
      time: { created: 1, updated: 99 },
    })
    expect(store.tabs.some((t) => t.key === "chat:s1")).toBe(true)
    expect(store.sessionsByProject.get(CUR_ID)!.get("s1")).toBeTruthy()

    // 对照：真正未知项目的 pid（无分裂映射）→ 移出已打开作用域，关 Tab 清状态
    ;(store as unknown as { relocateSession: (s: Session) => boolean }).relocateSession({
      ...splitSess("s1", "proj_elsewhere"),
      directory: "/elsewhere",
      time: { created: 1, updated: 100 },
    })
    expect(store.tabs.some((t) => t.key === "chat:s1")).toBe(false)
  })

  it("存量自愈：空记忆 + 旧行 pid 会话 → restoreScopeTabs §17 补开 Tab", async () => {
    seedSplit()
    // 事故现场形态：记忆被新行覆盖为空（tabs:[]）——归一后 projectId 已是当前行
    store.tabMemory = { default: { [SPLIT]: { projectId: CUR_ID, tabs: [], active: null } } }
    snapshots.set(SPLIT, [splitSess("s1", OLD_ID), splitSess("s2", OLD_ID)])
    await store.refreshSessionsForProject(CUR_P)
    ;(store as unknown as { restoreScopeTabs: (dir: string) => void }).restoreScopeTabs(SPLIT)
    expect(store.tabs.filter((t) => t.kind === "chat").map((t) => t.key)).toEqual(["chat:s1", "chat:s2"])
  })

  it("目录吞并防御：其他项目 canonical 不进拉取目录集，闸门兜底同判", async () => {
    const A: Project = { id: "proj_a", worktree: "/a", vcs: "git", time: { created: 1, updated: 1, active: 1 }, sandboxes: ["/sub"] }
    const B: Project = { id: "proj_b", worktree: "/sub", vcs: "git", time: { created: 1, updated: 1, active: 1 }, sandboxes: [] }
    store.projects = [A, B]
    store.projectStates.default = { opened: ["proj_a", "proj_b"], currentProjectId: "proj_a", currentWorkspaceId: null }
    ;(store as unknown as { normalizeProjectIdentities: () => void }).normalizeProjectIdentities()
    snapshots.set("/a", [])
    snapshots.set("/sub", [{ ...splitSess("sb1", "proj_b"), directory: "/sub" }])

    // A 拉取：/sub 是 B 的 canonical，被排除（A 的 map 不含 B 会话）
    await store.refreshSessionsForProject(A)
    expect(store.sessionsByProject.get("proj_a")?.size ?? 0).toBe(0)
    // B 自身正常拉到
    await store.refreshSessionsForProject(B)
    expect(store.sessionsByProject.get("proj_b")!.get("sb1")).toBeTruthy()
    // 闸门兜底：即使直调快照登记，B 的 canonical 也不进 A
    ;(store as unknown as { applySessionsSnapshot: (pid: string, dir: string, list: Session[]) => void })
      .applySessionsSnapshot("proj_a", "/sub", [{ ...splitSess("sb1", "proj_b"), directory: "/sub" }])
    expect(store.sessionsByProject.get("proj_a")?.has("sb1")).toBeFalsy()
  })

  it("worktree.updated 携旧行 pid：守卫归一后仍触发对账（不静默跳过）", async () => {
    seedSplit()
    const cv2 = clientV2Of()
    cv2.refreshWorktrees = async () => {}
    cv2.listWorktrees = async () => [{ directory: SPLIT }]
    let listCalls = 0
    cv2.listProjects = async () => {
      listCalls++
      return projectList.map(wireProject)
    }

    ;(store as unknown as { handleEvent: (dir: string, ev: unknown, meta?: unknown) => void }).handleEvent(SPLIT, {
      type: "worktree.updated",
      properties: { projectID: OLD_ID },
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(listCalls).toBeGreaterThan(0)
  })

  it("uniqueProjects：同路径取 created 最新；openedEntries/选择器只见一行", () => {
    seedSplit([OLD_ID]) // opened 尚指旧行（归一化后收敛）
    expect(store.projectStates.default.opened).toEqual([CUR_ID])
    expect(store.uniqueProjects.map((p) => p.id)).not.toContain(OLD_ID)
    expect(store.uniqueProjects.find((p) => p.worktree === SPLIT)!.id).toBe(CUR_ID)
    expect(store.openedEntries.map((e) => e.project.id)).toEqual([CUR_ID])
  })
})

describe("isLocalServer（design-html-preview §3.3 路由闸门）", () => {
  it("attach 回环 baseUrl = 本地；非回环 = 远程", () => {
    store.profiles = [{ id: "p", name: "a", baseUrl: "http://127.0.0.1:15120", mode: "attach" }]
    store.activeProfileId = "p"
    expect(store.isLocalServer).toBe(true)

    store.profiles = [{ id: "p", name: "a", baseUrl: "http://192.168.1.5:15120", mode: "attach" }]
    store.activeProfileId = "p"
    expect(store.isLocalServer).toBe(false)
  })

  it("managed server 恒本机（managedBaseUrl 回环）；无连接 = false", () => {
    store.managedBaseUrl = "http://127.0.0.1:15120"
    expect(store.isLocalServer).toBe(true)

    store.managedBaseUrl = null
    expect(store.isLocalServer).toBe(false)
  })
})

describe("openFileTab remountView（design-html-preview §3.4）", () => {
  it("已开 Tab 递增 viewSeq；新开/省略 opts 不变", () => {
    store.openFileTab("/repo/a.html")
    const tab = () => store.tabs.find((t) => t.key === "file:/repo/a.html")!
    expect(tab().viewSeq).toBeUndefined()
    store.openFileTab("/repo/a.html", undefined, { remountView: true })
    expect(tab().viewSeq).toBe(1)
    store.openFileTab("/repo/a.html", undefined, { remountView: true })
    expect(tab().viewSeq).toBe(2)
    store.openFileTab("/repo/a.html")
    expect(tab().viewSeq).toBe(2)
  })
})
