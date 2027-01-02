/**
 * BoardView 渲染测试（design-board §2.5/§2.6/§2.4b）：
 * 列表态（筛选 segment 服务端重拉 / 卡片 / 空态 / 错误态）、详情态（点卡片页内切换、
 * human 徽标、返回）、缺失态覆盖（markBoardUnavailable 收敛 / 重新检测）、视图状态
 * 恢复与卸载回写。store 经 vi.mock 桩提供（boardRpc = 真 BoardRpc + 注入 fetch）。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BoardView } from "./board-view"
import { BoardRpc, BoardUnavailableError, type BoardTabState } from "@shared/board-rpc"

/** 每用例注入的 fetch 行为（真 BoardRpc 经构造注入走此 handler） */
let boardHandler: (url: string, init: RequestInit) => Response | Promise<Response>

const rpc = new BoardRpc({
  baseUrl: "http://server/",
  fetchImpl: (async (url: string | URL | Request, init?: RequestInit) =>
    boardHandler(String(url), init ?? {})) as typeof fetch,
})

/** 连接级 RPC 实例（活读——「连接替换后卸载回写跳过」用例按实例身份守卫断言） */
let currentRpc: BoardRpc = rpc

/** store 桩（模拟真实读写流：boardViewFor 返回 setBoardView 最近一次写入） */
let savedView: BoardTabState | null = null
const setBoardView = vi.fn((key: string, state: BoardTabState) => {
  savedView = state
})
const markBoardUnavailable = vi.fn()
const probeBoard = vi.fn(async () => {})
let availability: "unknown" | "available" | "unavailable" = "available"

/** store 桩对象稳定引用（真实 AppStore 是单例——组件 effect deps 含 store，
 *  每渲染新对象会造成拉取风暴，必须恒等）。availability 经 getter 活读（重探
 *  翻转用例 rerender 后须读到新值） */
const storeStub = {
  get boardRpc() {
    return currentRpc
  },
  get boardAvailabilityNow() {
    return availability
  },
  boardViewFor: (key: string) => (key === "board:/repo" ? savedView : undefined),
  setBoardView,
  markBoardUnavailable,
  probeBoard,
}

vi.mock("../app", () => ({
  useI18n: () => ({
    t: {
      loading: "加载中…",
      loadFailed: "加载失败",
      retry: "重试",
      boardTitle: "留言板",
      boardFilterOpen: "开放",
      boardFilterClosed: "已关闭",
      boardFilterAll: "全部",
      boardRefresh: "刷新",
      boardEmpty: "看板还没有主题",
      boardBack: "返回",
      boardPostCount: "{count} 帖",
      boardCreatedAt: "创建于 {time}",
      boardNoPosts: "还没有帖子",
      boardAuthorHuman: "人",
      boardKindNote: "备注",
      boardKindQuestion: "提问",
      boardKindResult: "结果",
      boardKindDecision: "决定",
      boardKindTask: "任务",
      boardUnavailable: "留言板插件不可用或未安装",
      boardInstallHint: "安装引导文案",
      boardOpenGitHub: "打开 GitHub 项目",
      boardRecheck: "重新检测",
    },
    locale: "zh" as const,
  }),
  useStore: () => storeStub,
}))

beforeEach(() => {
  cleanup()
  savedView = null
  availability = "available"
  currentRpc = rpc
  setBoardView.mockClear()
  markBoardUnavailable.mockClear()
  probeBoard.mockClear()
})

afterEach(() => {
  cleanup()
})

const TOPIC = {
  id: "tp_1",
  title: "主题 A",
  status: "open" as const,
  description: "描述文本",
  posts: 2,
  lastPostAt: Date.now() - 60_000,
  lastPostBy: "ses_a",
  createdBy: "ses_b",
  createdAt: Date.now() - 3_600_000,
}

function listOk(topics: unknown[]): Response {
  return new Response(JSON.stringify({ output: { topics } }))
}

describe("列表态", () => {
  it("挂载即拉 list（默认开放筛选）；卡片渲染 title/帖数/相对时间", async () => {
    let seenInput: unknown = null
    boardHandler = (_url, init) => {
      seenInput = JSON.parse(String(init.body)).input
      return listOk([TOPIC])
    }
    render(<BoardView directory="/repo" />)
    await waitFor(() => expect(screen.getByText("主题 A")).toBeTruthy())
    expect(seenInput).toEqual({ archived: "false" })
    expect(screen.getByText("2 帖")).toBeTruthy()
  })

  it("筛选切「全部」→ 新 archived 参数服务端重拉（不做客户端二次筛）", async () => {
    const inputs: unknown[] = []
    boardHandler = (_url, init) => {
      inputs.push(JSON.parse(String(init.body)).input)
      return listOk([])
    }
    render(<BoardView directory="/repo" />)
    await waitFor(() => expect(inputs).toHaveLength(1))
    fireEvent.click(screen.getByRole("button", { name: "全部" }))
    await waitFor(() => expect(inputs).toHaveLength(2))
    expect(inputs[1]).toEqual({ archived: "all" })
  })

  it("0 帖主题 lastPostAt null → 相对时间回退 createdAt（§1.2 契约）", async () => {
    boardHandler = () => listOk([{ ...TOPIC, posts: 0, lastPostAt: null }])
    render(<BoardView directory="/repo" />)
    await waitFor(() => expect(screen.getByText("主题 A")).toBeTruthy())
    // createdAt 为 1 小时前——若误用 null 会渲染空/报错
    expect(screen.getByText("0 帖")).toBeTruthy()
  })

  it("空看板 → 空态文案；拉取失败 → 错误文案 + 重试（重试走同路径）", async () => {
    boardHandler = () => listOk([])
    const { unmount } = render(<BoardView directory="/repo" />)
    await waitFor(() => expect(screen.getByText("看板还没有主题")).toBeTruthy())
    unmount()

    let calls = 0
    boardHandler = () => {
      calls++
      return new Response("boom", { status: 500 })
    }
    render(<BoardView directory="/repo" />)
    await waitFor(() => expect(screen.getByText("加载失败")).toBeTruthy())
    fireEvent.click(screen.getByRole("button", { name: "重试" }))
    await waitFor(() => expect(calls).toBe(2))
  })

  it("list 撞缺失信号 → markBoardUnavailable（§2.5 收敛：置态 + 广播，不关 Tab）", async () => {
    boardHandler = () => new Response(JSON.stringify({ _tag: "RpcError", type: "rpc.unavailable" }), { status: 400 })
    render(<BoardView directory="/repo" />)
    await waitFor(() => expect(markBoardUnavailable).toHaveBeenCalledTimes(1))
  })
})

describe("详情态", () => {
  it("点卡片 → read(last=200) 页内切详情：主题头 + human 徽标 + kind 徽标 + 正文；返回回列表", async () => {
    let listCalls = 0
    let readInput: unknown = null
    boardHandler = (url, init) => {
      if (String(url).endsWith("/board/list")) {
        listCalls++
        return listOk([TOPIC])
      }
      readInput = JSON.parse(String(init.body)).input
      return new Response(
        JSON.stringify({
          output: {
            topic: TOPIC,
            posts: [
              { id: "p1", author: "human", authorTitle: "操作者", text: "看一眼", kind: "note", createdAt: Date.now() },
              { id: "p2", author: "ses_a", authorTitle: "agent-a", text: "**构建通过**，产物已就绪", kind: "result", createdAt: Date.now() },
            ],
          },
        }),
      )
    }
    render(<BoardView directory="/repo" />)
    await waitFor(() => expect(screen.getByText("主题 A")).toBeTruthy())
    expect(listCalls).toBe(1)
    fireEvent.click(screen.getByText("主题 A"))
    await waitFor(() => expect(readInput).toEqual({ topicID: "tp_1", last: 200 }))
    expect(screen.getByText("主题 A")).toBeTruthy() // 主题头
    expect(screen.getByText("人")).toBeTruthy() // human 徽标
    expect(screen.getByText("结果")).toBeTruthy() // kind 徽标
    expect(screen.getByText("备注")).toBeTruthy()
    await waitFor(() => expect(screen.getByText("构建通过")).toBeTruthy()) // markdown 渲染
    fireEvent.click(screen.getByRole("button", { name: "返回" }))
    await waitFor(() => expect(listCalls).toBe(2)) // 回列表重拉
  })
})

describe("缺失态（§2.5 D11）", () => {
  it("availability unavailable → 整页覆盖缺失态，不发起拉取；重新检测走 probeBoard", async () => {
    let calls = 0
    boardHandler = () => {
      calls++
      return listOk([])
    }
    availability = "unavailable"
    render(<BoardView directory="/repo" />)
    expect(screen.getByText("留言板插件不可用或未安装")).toBeTruthy()
    expect(screen.getByText("打开 GitHub 项目")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "重新检测" }))
    await waitFor(() => expect(probeBoard).toHaveBeenCalledTimes(1))
    expect(calls).toBe(0) // 缺失态不启动轮询/首拉
  })

  it("重探翻 available → 轮询恢复（原地复活，S5b）", async () => {
    boardHandler = () => listOk([TOPIC])
    availability = "unavailable"
    const { rerender } = render(<BoardView directory="/repo" />)
    expect(screen.queryByText("主题 A")).toBeNull()
    availability = "available"
    rerender(<BoardView directory="/repo" />)
    await waitFor(() => expect(screen.getByText("主题 A")).toBeTruthy())
  })
})

describe("视图状态（§2.4b）", () => {
  it("手动刷新在途时切换筛选 → 旧请求落地后刷新按钮复位（评审 #1 回归：非 stale 门控卡死）", async () => {
    let manualResolve: ((r: Response) => void) | null = null
    let n = 0
    boardHandler = () => {
      n++
      if (n === 2) return new Promise<Response>((res) => (manualResolve = res)) // 手动刷新在途
      return listOk([TOPIC])
    }
    render(<BoardView directory="/repo" />)
    await waitFor(() => expect(screen.getByText("主题 A")).toBeTruthy()) // 首拉落地
    const refreshBtn = screen.getByRole("button", { name: "刷新" })
    fireEvent.click(refreshBtn)
    expect(refreshBtn.hasAttribute("disabled")).toBe(true) // 在途禁用转圈
    // effect 重跑（filter 依赖）→ cleanup 置 stale；旧请求后到仍须清转圈
    fireEvent.click(screen.getByRole("button", { name: "全部" }))
    manualResolve!(listOk([TOPIC]))
    await waitFor(() => expect(refreshBtn.hasAttribute("disabled")).toBe(false))
  })

  it("连接替换（teardown→新连接）后卸载 → 回写跳过（评审 #2：防跨 profile 视图状态串台）", async () => {
    boardHandler = () => listOk([TOPIC])
    const { unmount } = render(<BoardView directory="/repo" />)
    await waitFor(() => expect(screen.getByText("主题 A")).toBeTruthy())
    // 模拟 teardown 置 null + 新连接建新实例（实例身份守卫比 connect 代际更严）
    currentRpc = new BoardRpc({
      baseUrl: "http://server2/",
      fetchImpl: (async () => listOk([])) as typeof fetch,
    })
    unmount()
    expect(setBoardView).not.toHaveBeenCalled()
  })

  it("挂载恢复 saved 状态：筛选初值 + 详情 topicID 直接进详情；卸载回写 store", async () => {
    savedView = { filter: "all", view: { mode: "topic", topicID: "tp_1", topicScroll: 0 } }
    boardHandler = (url, init) => {
      if (String(url).endsWith("/board/read")) {
        return new Response(JSON.stringify({ output: { topic: TOPIC, posts: [] } }))
      }
      void init
      return listOk([TOPIC])
    }
    const { unmount } = render(<BoardView directory="/repo" />)
    // 恢复的详情直接进详情态（list 只作底层数据）
    await waitFor(() => expect(screen.getByRole("button", { name: "返回" })).toBeTruthy())
    unmount()
    // 卸载回写：filter/view 来自恢复源
    expect(setBoardView).toHaveBeenCalledWith("board:/repo", {
      filter: "all",
      view: { mode: "topic", topicID: "tp_1", topicScroll: 0 },
    })
  })

  it("恢复的详情已不存在（not_found）→ 落回列表态顶部（尽力恢复）", async () => {
    savedView = { filter: "open", view: { mode: "topic", topicID: "tp_gone", topicScroll: 0 } }
    boardHandler = (url) => {
      if (String(url).endsWith("/board/read")) {
        return new Response(JSON.stringify({ _tag: "RpcError", type: "not_found" }), { status: 400 })
      }
      return listOk([TOPIC])
    }
    render(<BoardView directory="/repo" />)
    await waitFor(() => expect(screen.getByText("主题 A")).toBeTruthy())
    expect(screen.queryByRole("button", { name: "返回" })).toBeNull()
  })
})
