/**
 * 留言板 RPC（design-board）：opencode-collab 插件私约，独立文件不进 rest-client
 * ——rest-client 对齐官方 v2 契约（pin 审计基线），插件私约混入破坏审计口径（D6）；
 * 纯工具函数复用（basicAuthHeader / classifyFetchError），不承载契约。
 *
 * 通用约定（opencode-collab board-rpc.md v2.5.1 实测）：请求体包一层
 * `{"input":{...}}`；成功 200 `{"output":{...}}`；业务错误 HTTP 400
 * `{"_tag":"RpcError","type":...}`；鉴权与其余 API 相同（Basic opencode:<password>）。
 *
 * 判别承重墙（D3，继承移动端 design-board §9 勘误后的双信号形态）：
 * `type ∈ {"rpc.unavailable", "rpc.method_not_found"}` ⇒ 插件缺失（BoardUnavailableError）。
 * 两者是两条代码路径：未注册在命名空间解析层被拒绝（命名空间级拒绝，任意方法同名返回），
 * method_not_found 是「已注册但方法不存在」的保守兜底。与业务 not_found、网络失败、
 * 401 严格可分。
 */
import { basicAuthHeader, classifyFetchError } from "./rest-client"

/** 三态可用性（design-board §2.3）：unknown = 初始态 + 探测网络失败（按隐藏展示，
 *  不写死结论）；available / unavailable = 探测的确定性结论 */
export type BoardAvailability = "unknown" | "available" | "unavailable"

/** 列表态筛选值（board/list 的 archived 参数；服务端重拉，不做客户端二次筛） */
export type BoardFilter = "open" | "closed" | "all"

/** 主题（board/list 条目；毫秒 epoch）。0 帖主题 lastPostAt 为 null（移动端 R-3
 *  实证）——展示层回退 createdAt */
export interface BoardTopic {
  id: string
  title: string
  status: "open" | "closed"
  description: string
  /** 帖数 */
  posts: number
  lastPostAt: number | null
  lastPostBy: string | null
  createdBy: string
  createdAt: number
}

/** 帖子（board/read 条目）。author 会话发帖 = "ses_xxx"、GUI 发帖 = "human"；
 *  authorDirectory 不展示（路径泄漏面 + 对读者无意义） */
export interface BoardPost {
  id: string
  author: string
  authorTitle: string
  authorDirectory?: string
  text: string
  kind: "note" | "question" | "result" | "decision" | "task"
  createdAt: number
}

export interface BoardTopicDetail {
  topic: BoardTopic
  posts: BoardPost[]
}

/**
 * board Tab 视图状态（design-board §2.4b）：保存粒度 = Tab 实例
 * （key = `board:<directory>`），内存 boardViews + tab-session 持久投影
 * （PersistedTab.board）双落点，切 Tab / 切作用域 / 关闭栈 / 重启四条恢复路径同源。
 * 用户态持久化有益（与可用性——环境态不持久——相反，D10 区分注记）。
 */
export interface BoardTabState {
  filter: BoardFilter
  view:
    | { mode: "list"; listScroll: number }
    | { mode: "topic"; topicID: string; topicScroll: number }
}

/** 插件缺失信号（双信号，D3）：语义 = 插件不可用，消费方翻译为 unavailable */
export class BoardUnavailableError extends Error {}

/** 列表态筛选 → RPC archived wire 参数（§2.6：筛选换参数服务端重拉，不做客户端
 *  二次筛——移动端 D6 同款） */
export function boardFilterToArchived(f: BoardFilter): "true" | "false" | "all" {
  switch (f) {
    case "open":
      return "false"
    case "closed":
      return "true"
    case "all":
      return "all"
  }
}

/** 业务错误（400 非缺失信号 / 其他非 2xx 状态）：type 透传（not_found 等），
 *  status 供 401 等场景判别 */
export class BoardRpcError extends Error {
  constructor(
    public status: number,
    public type: string,
    message: string,
  ) {
    super(message)
  }
}

export interface BoardRpcOptions {
  baseUrl: string
  username?: string
  password?: string
  fetchImpl?: typeof fetch
}

const BOARD_RPC_TIMEOUT_MS = 15000

/** opencode-collab 插件仓库（缺失态/引导区块的 GitHub 入口，系统浏览器打开） */
export const BOARD_REPO_URL = "https://github.com/cyrasafia/opencode-collab"

export class BoardRpc {
  private base: string
  private authHeader: string | undefined
  private f: typeof fetch

  constructor(opts: BoardRpcOptions) {
    this.base = opts.baseUrl.replace(/\/+$/, "")
    if (opts.username || opts.password) {
      // 认证头复用 rest-client 的 UTF-8 字节 base64（btoa 直拼对非 Latin1 密码抛
      // InvalidCharacterError，S22）
      this.authHeader = basicAuthHeader(opts.username ?? "opencode", opts.password ?? "")
    }
    // Electron renderer 的 fetch 是绑定 window 的包装，脱离 this 调用会 Illegal invocation
    this.f = opts.fetchImpl ?? fetch.bind(globalThis)
  }

  /** 单方法调用：信封解析 + 双信号判别（见文件头注释） */
  private async call<T>(method: string, input: Record<string, unknown>): Promise<T> {
    let res: Response
    try {
      res = await this.f(`${this.base}/api/rpc/board/${method}`, {
        method: "POST",
        headers: {
          ...(this.authHeader ? { Authorization: this.authHeader } : {}),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ input }),
        signal: AbortSignal.timeout(BOARD_RPC_TIMEOUT_MS),
      })
    } catch (e) {
      // timeout / network 纯函数分类（D6）：与「插件缺失」严格区分——网络失败无
      // body 判别信号，调用方按 unknown 处理，不得误判插件缺失
      throw classifyFetchError(e)
    }
    if (!res.ok) {
      // 错误体 {"_tag":"RpcError","type":...,"message":...}；非 JSON 体（代理页等）
      // 无判别信号——type 空，按状态码归入业务错误
      let type = ""
      let message = ""
      try {
        const body = (await res.json()) as { type?: unknown; message?: unknown }
        if (typeof body.type === "string") type = body.type
        if (typeof body.message === "string") message = body.message
      } catch {
        // 无判别信号
      }
      if (type === "rpc.unavailable" || type === "rpc.method_not_found") {
        throw new BoardUnavailableError(message || `RPC unavailable: board/${method}`)
      }
      throw new BoardRpcError(res.status, type || "unknown", message || `HTTP ${res.status}`)
    }
    // 成功信封 {"output":{...}}；缺 output / output null（插件版本不匹配的变形 200
    // 响应）显式收敛到错误态——静默 undefined 会让 list/read 得 undefined/null、
    // 视图永挂加载态且轮询不收敛
    try {
      const data = (await res.json()) as { output?: T }
      if (data.output == null) {
        throw new BoardRpcError(res.status, "bad_envelope", `Missing output envelope: board/${method}`)
      }
      return data.output as T
    } catch (e) {
      if (e instanceof BoardRpcError) throw e
      throw classifyFetchError(e)
    }
  }

  /** 主题列表：archived 三值参数（wire 值，默认 false） */
  list(archived: "true" | "false" | "all"): Promise<{ topics: BoardTopic[] }> {
    return this.call<{ topics?: unknown }>("list", { archived }).then((output) => {
      // 最小形状校验（评审二轮 #2）：变形 200 响应（output 有但缺内层字段）收敛到
      // 错误态——静默 undefined 会永挂加载态且轮询不收敛
      if (!Array.isArray(output.topics)) {
        throw new BoardRpcError(200, "bad_envelope", "Malformed list output: topics[] missing")
      }
      return output as { topics: BoardTopic[] }
    })
  }

  /** 主题详情：last 显式 200——契约默认 50、上限 200，省略参数即 >50 帖静默截断 */
  read(topicID: string, last: number): Promise<BoardTopicDetail> {
    return this.call<{ topic?: unknown; posts?: unknown }>("read", { topicID, last }).then(
      (output) => {
        if (typeof output.topic !== "object" || output.topic === null || !Array.isArray(output.posts)) {
          throw new BoardRpcError(200, "bad_envelope", "Malformed read output: topic/posts missing")
        }
        return output as unknown as BoardTopicDetail
      },
    )
  }

  /** 可用性探测（§2.3）：list 一发——200 = available / 缺失信号 = BoardUnavailableError /
   *  网络失败 = ApiError(timeout/network)。归类由 store 完成 */
  async probe(): Promise<void> {
    await this.list("false")
  }
}
