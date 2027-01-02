/**
 * BoardRpc 契约测试（design-board §1.2/§2.2）：
 * {"input":{}}/{"output":{}} 信封、双信号判别承重墙（rpc.unavailable /
 * rpc.method_not_found ⇒ BoardUnavailableError，业务 not_found / 401 / 网络失败
 * 严格可分）、read last=200 全量参数、非 Latin1 密码认证头（S22）。
 * fetch 走构造注入，不依赖网络。
 */
import { describe, expect, it } from "vitest"
import { ApiError } from "./rest-client"
import {
  BoardRpc,
  BoardRpcError,
  BoardUnavailableError,
  boardFilterToArchived,
} from "./board-rpc"

function mkClient(handler: (url: string, init: RequestInit) => Response | Promise<Response>, opts?: { username?: string; password?: string }) {
  return new BoardRpc({
    baseUrl: "http://server/",
    username: opts?.username,
    password: opts?.password,
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) =>
      handler(String(url), init ?? {})) as typeof fetch,
  })
}

function ok(output: unknown): Response {
  return new Response(JSON.stringify({ output }))
}

function rpcError(type: string, message = ""): Response {
  return new Response(JSON.stringify({ _tag: "RpcError", type, message }), { status: 400 })
}

describe("信封与端点", () => {
  it("请求体包一层 {input}，POST /api/rpc/board/list；响应解 {output} 信封", async () => {
    let body = ""
    let auth = ""
    const client = mkClient(
      (url, init) => {
        body = String(init.body)
        auth = String((init.headers as Record<string, string>)?.Authorization ?? "")
        expect(url).toBe("http://server/api/rpc/board/list")
        return ok({ topics: [{ id: "tp_1", title: "T", status: "open", description: "", posts: 0, lastPostAt: null, lastPostBy: null, createdBy: "ses_x", createdAt: 1 }] })
      },
      { password: "pw" },
    )
    const out = await client.list("false")
    expect(JSON.parse(body)).toEqual({ input: { archived: "false" } })
    expect(auth).toMatch(/^Basic /)
    expect(out.topics[0]?.id).toBe("tp_1")
  })

  it("read 显式 last=200（契约默认 50 会截断，D 表 #8）", async () => {
    let captured: unknown = null
    const client = mkClient((_url, init) => {
      captured = JSON.parse(String(init.body)).input
      return ok({ topic: { id: "tp_1" }, posts: [] })
    })
    await client.read("tp_1", 200)
    expect(captured).toEqual({ topicID: "tp_1", last: 200 })
  })

  it("probe = list 一发（archived false）", async () => {
    let input: unknown = null
    const client = mkClient((_url, init) => {
      input = JSON.parse(String(init.body)).input
      return ok({ topics: [] })
    })
    await expect(client.probe()).resolves.toBeUndefined()
    expect(input).toEqual({ archived: "false" })
  })
})

describe("判别承重墙（D3 双信号）", () => {
  it("rpc.unavailable（未注册，命名空间级拒绝）⇒ BoardUnavailableError", async () => {
    const client = mkClient(() => rpcError("rpc.unavailable", "RPC is unavailable: board"))
    await expect(client.list("false")).rejects.toBeInstanceOf(BoardUnavailableError)
  })

  it("rpc.method_not_found（已注册方法级兜底）⇒ BoardUnavailableError（同一缺失语义，两条代码路径）", async () => {
    const client = mkClient(() => rpcError("rpc.method_not_found", "Unknown RPC method: board/list"))
    await expect(client.probe()).rejects.toBeInstanceOf(BoardUnavailableError)
  })

  it("业务错误 not_found ⇒ BoardRpcError（type/status 透传），不是缺失信号", async () => {
    const client = mkClient(() => rpcError("not_found", "topic not found"))
    const err = await client.read("tp_x", 200).catch((e) => e)
    expect(err).toBeInstanceOf(BoardRpcError)
    expect((err as BoardRpcError).type).toBe("not_found")
    expect((err as BoardRpcError).status).toBe(400)
    expect(err).not.toBeInstanceOf(BoardUnavailableError)
  })

  it("401 ⇒ BoardRpcError(status=401)，走共享认证链无特殊分支（S10）", async () => {
    const client = mkClient(() => new Response("Unauthorized", { status: 401 }))
    const err = await client.list("false").catch((e) => e)
    expect(err).toBeInstanceOf(BoardRpcError)
    expect((err as BoardRpcError).status).toBe(401)
  })

  it("200 信封缺 output / output null ⇒ BoardRpcError(bad_envelope)（评审 #5：防永挂加载态）", async () => {
    for (const body of [{}, { output: null }]) {
      const client = mkClient(() => new Response(JSON.stringify(body)))
      const err = await client.list("false").catch((e) => e)
      expect(err).toBeInstanceOf(BoardRpcError)
      expect((err as BoardRpcError).type).toBe("bad_envelope")
      expect(err).not.toBeInstanceOf(BoardUnavailableError)
    }
  })

  it("output 内层形状不符 ⇒ BoardRpcError(bad_envelope)（评审二轮 #2：防渲染期 TypeError 崩整树）", async () => {
    // list：output 有但缺 topics[]
    const listClient = mkClient(() => new Response(JSON.stringify({ output: {} })))
    const listErr = await listClient.list("false").catch((e) => e)
    expect(listErr).toBeInstanceOf(BoardRpcError)
    expect((listErr as BoardRpcError).type).toBe("bad_envelope")
    // read：缺 topic / 缺 posts[]
    const readClient = mkClient(() => new Response(JSON.stringify({ output: { topic: { id: "tp_1" } } })))
    const readErr = await readClient.read("tp_1", 200).catch((e) => e)
    expect(readErr).toBeInstanceOf(BoardRpcError)
    expect((readErr as BoardRpcError).type).toBe("bad_envelope")
  })

  it("网络失败（拒连）⇒ ApiError kind=network，无判别信号与缺失严格区分（§1.2）", async () => {
    const client = new BoardRpc({
      baseUrl: "http://server/",
      fetchImpl: (async () => {
        throw new TypeError("Failed to fetch")
      }) as typeof fetch,
    })
    const err = await client.list("false").catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).kind).toBe("network")
    expect(err).not.toBeInstanceOf(BoardUnavailableError)
  })
})

describe("非 Latin1 密码（S22）", () => {
  it("中文密码认证头按 UTF-8 字节编码，不抛 InvalidCharacterError", async () => {
    const client = mkClient(
      (_url, init) => {
        const bytes = new TextEncoder().encode("opencode:中文密码")
        let binary = ""
        for (const b of bytes) binary += String.fromCharCode(b)
        expect(String((init.headers as Record<string, string>)?.Authorization)).toBe(
          "Basic " + btoa(binary),
        )
        return ok({ topics: [] })
      },
      { password: "中文密码" },
    )
    await expect(client.list("false")).resolves.toEqual({ topics: [] })
  })
})

describe("boardFilterToArchived（筛选 → wire 参数）", () => {
  it("open→false / closed→true / all→all（服务端重拉，不做客户端二次筛）", () => {
    expect(boardFilterToArchived("open")).toBe("false")
    expect(boardFilterToArchived("closed")).toBe("true")
    expect(boardFilterToArchived("all")).toBe("all")
  })
})
