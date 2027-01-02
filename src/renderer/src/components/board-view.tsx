/**
 * 留言板 Tab 内容（design-board §2.6）：列表态（筛选 + 主题卡片 + 刷新）/ 详情态
 * （主题头 + 帖子流 + 返回 + 刷新）单 Tab 两级视图（D8，详情不开新 Tab）。
 *
 * 数据自治（§2.6 轮询段，store 不感知）：挂载/依赖变化即拉一次；激活期间 5s 轮询
 * （列表 list 带当前筛选、详情 read 全量 last:200）；document.hidden 跳过本轮；
 * seq 竞态守卫（旧响应后到不覆盖新快照——手动刷新/筛选切换/轮询并发）；轮询失败
 * 保旧数据静默，用户主动刷新失败才上错误态。卸载 cleanup = 唯一清理面
 * （clearInterval + 视图状态写回 store §2.4b）。
 *
 * 缺失态（§2.5，D11）：插件缺失是覆盖态——Tab 保留，整页替代为原因 + 安装引导 +
 * GitHub + 重新检测；重探翻 available 后轮询随 availability 依赖重启、视图状态
 * 原地命中（原地恢复，S5b）。
 */
import { useEffect, useRef, useState } from "react"
import { ArrowLeft, LoaderCircle, MessagesSquare, RefreshCw } from "lucide-react"
import { useI18n, useStore } from "../app"
import type { Catalog } from "../i18n"
import { format, relativeTime } from "../i18n"
import { Markdown } from "./markdown"
import {
  BOARD_REPO_URL,
  BoardRpcError,
  BoardUnavailableError,
  boardFilterToArchived,
  type BoardFilter,
  type BoardPost,
  type BoardTabState,
  type BoardTopic,
  type BoardTopicDetail,
} from "@shared/board-rpc"

const BOARD_POLL_MS = 5000
/** 详情全量上限（§2.6）：契约默认 50、上限 200，省略参数即 >50 帖静默截断 */
const BOARD_READ_LAST = 200
/** 滚动位置落盘节流窗口（§2.4b：对齐 reading-anchor 做法） */
const BOARD_SCROLL_WRITE_MS = 300
const BOARD_FILTERS: BoardFilter[] = ["open", "closed", "all"]

function boardFilterLabel(f: BoardFilter, t: Catalog): string {
  switch (f) {
    case "open":
      return t.boardFilterOpen
    case "closed":
      return t.boardFilterClosed
    case "all":
      return t.boardFilterAll
  }
}

function boardKindLabel(kind: BoardPost["kind"], t: Catalog): string {
  switch (kind) {
    case "note":
      return t.boardKindNote
    case "question":
      return t.boardKindQuestion
    case "result":
      return t.boardKindResult
    case "decision":
      return t.boardKindDecision
    case "task":
      return t.boardKindTask
  }
}

/** 帖子行：authorTitle 显示名（human 加「人」徽标）+ kind 徽标（低饱和中性样式）
 *  + 相对时间 + 正文 markdown（共享 Markdown 组件默认管线零定制——D7，不接
 *  ob-file autolink）；authorDirectory 不展示（同移动端） */
function BoardPostCard({ post }: { post: BoardPost }) {
  const { t, locale } = useI18n()
  return (
    <div className="board-post">
      <div className="board-post-head">
        <span className="board-post-author">{post.authorTitle || post.author}</span>
        {post.author === "human" && (
          <span className="board-badge board-badge-human">{t.boardAuthorHuman}</span>
        )}
        <span className="board-badge">{boardKindLabel(post.kind, t)}</span>
        <span className="board-post-time">{relativeTime(locale, post.createdAt)}</span>
      </div>
      <div className="board-post-body">
        <Markdown>{post.text}</Markdown>
      </div>
    </div>
  )
}

export function BoardView({ directory }: { directory: string }) {
  const store = useStore()
  const { t, locale } = useI18n()
  const tabKey = `board:${directory}`

  // ---- 视图状态恢复（§2.4b）：挂载初始化读实例状态源（切走再切回 / 关闭栈恢复 /
  // 冷启动持久恢复四条路径同源——都经 store.boardViews）----
  const saved = store.boardViewFor(tabKey)
  const savedView = saved?.view
  const [filter, setFilter] = useState<BoardFilter>(saved?.filter ?? "open")
  const [view, setView] = useState<BoardTabState["view"]>(() => {
    if (savedView && savedView.mode === "topic")
      return { mode: "topic", topicID: savedView.topicID, topicScroll: savedView.topicScroll }
    return { mode: "list", listScroll: savedView && savedView.mode === "list" ? savedView.listScroll : 0 }
  })

  // ---- 数据（组件自治）----
  const [topics, setTopics] = useState<BoardTopic[] | null>(null)
  const [listError, setListError] = useState(false)
  const [detail, setDetail] = useState<BoardTopicDetail | null>(null)
  const [detailError, setDetailError] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [rechecking, setRechecking] = useState(false)
  const availability = store.boardAvailabilityNow
  const rpc = store.boardRpc

  // ---- refs（cleanup 闭包与轮询回调拿最新值；ref 写入即生效）----
  const filterRef = useRef(filter)
  filterRef.current = filter
  const viewRef = useRef(view)
  viewRef.current = view
  /** 数据 ref（catch 分支判别「有无旧数据可保」：轮询失败仅在已有数据时静默，
   *  无数据（首拉/恢复加载）上错误态——静默的前提是旧数据仍在呈现） */
  const topicsRef = useRef(topics)
  topicsRef.current = topics
  const detailRef = useRef(detail)
  detailRef.current = detail
  /** 挂载恢复的详情（§2.4b 尽力恢复）：read 撞 not_found → 落回列表态顶部；
   *  首次成功或已回退即清除（之后的失败是常规错误态） */
  const restoredFromSaved = useRef(view.mode === "topic")
  /** 滚动位置（恢复源）：ref 即时跟手，落盘节流 */
  const listScrollRef = useRef(view.mode === "list" ? view.listScroll : 0)
  const topicScrollRef = useRef(view.mode === "topic" ? view.topicScroll : 0)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const scrollThrottleAt = useRef(0)
  const pullRef = useRef<((manual: boolean) => Promise<void>) | null>(null)

  /** 视图状态写回 store（§2.4b）：读 refs。滚动节流、视图/筛选切换、卸载回写共用
   *  ——视图/筛选切换即时写（不只是卸载时）持久切片才能在 teardown/重启窗口保持
   *  最新，滚动增量由节流兜底。
   *  连接存活守卫（评审 #2）：挂载期捕获 boardRpc 实例身份，比对失败（teardown 置
   *  null / 新连接建新实例）即跳过写回——防旧 profile 的视图状态经「卸载回写 → 内存
   *  缺省才收回填 → doConnect 收尾 persist」链回灌新连接串台。实例身份比 connect
   *  代际更严：commit 延迟到新连接建立后也不会误写 */
  const mountRpc = useRef(store.boardRpc)
  const writeViewState = () => {
    if (store.boardRpc !== mountRpc.current) return
    const v = viewRef.current
    store.setBoardView(
      tabKey,
      v.mode === "list"
        ? { filter: filterRef.current, view: { mode: "list", listScroll: listScrollRef.current } }
        : {
            filter: filterRef.current,
            view: { mode: "topic", topicID: v.topicID, topicScroll: topicScrollRef.current },
          },
    )
  }
  const writeViewRef = useRef(writeViewState)
  writeViewRef.current = writeViewState

  const switchFilter = (f: BoardFilter) => {
    if (f === filterRef.current) return
    listScrollRef.current = 0
    filterRef.current = f
    viewRef.current = { mode: "list", listScroll: 0 }
    writeViewState()
    setFilter(f)
    setView({ mode: "list", listScroll: 0 })
  }

  const openTopic = (topic: BoardTopic) => {
    topicScrollRef.current = 0
    restoredFromSaved.current = false
    setDetail(null)
    setDetailError(false)
    viewRef.current = { mode: "topic", topicID: topic.id, topicScroll: 0 }
    writeViewState()
    setView({ mode: "topic", topicID: topic.id, topicScroll: 0 })
  }

  const backToList = () => {
    setDetail(null)
    setDetailError(false)
    viewRef.current = { mode: "list", listScroll: listScrollRef.current }
    writeViewState()
    setView({ mode: "list", listScroll: listScrollRef.current })
  }

  /** 手动刷新：走轮询同一路径（seq 守卫覆盖并发竞态）；转圈对齐文件树手动刷新
   *  idiom——桌面无下拉刷新 */
  const refresh = () => {
    void pullRef.current?.(true)
  }

  /** 缺失态重新检测（§2.5）：强制重探——翻 available 原地恢复（轮询随 availability
   *  依赖重启，视图状态未清） */
  const recheck = async () => {
    setRechecking(true)
    try {
      await store.probeBoard()
    } finally {
      setRechecking(false)
    }
  }

  /** 滚动位置节流写回（§2.4b）；ref 恒即时跟手（恢复源） */
  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const top = e.currentTarget.scrollTop
    if (viewRef.current.mode === "list") listScrollRef.current = top
    else topicScrollRef.current = top
    const now = Date.now()
    if (now - scrollThrottleAt.current < BOARD_SCROLL_WRITE_MS) return
    scrollThrottleAt.current = now
    writeViewState()
  }

  const topicID = view.mode === "topic" ? view.topicID : null

  // ---- 滚动恢复（§2.4b 尽力恢复）：模式切换与数据落地后贴回 ref 位置——ref 恒与
  // 用户滚动跟手，重贴幂等；越界由浏览器 clamp（帖子变少落回可达位置）----
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = view.mode === "list" ? listScrollRef.current : topicScrollRef.current
  }, [view.mode, topicID, topics, detail])

  // ---- 轮询（§2.6）：挂载/依赖变化即拉 + 激活期间 5s。缺失态不启动（§2.5）——
  // availability 翻 available 后本 effect 重跑恢复（原地复活）。cleanup = 唯一
  // 清理面：clearInterval（React 不自动清 interval）+ 卸载回写视图状态 ----
  useEffect(() => {
    if (!rpc || availability === "unavailable") return
    let stale = false
    let seq = 0
    const pull = async (manual: boolean) => {
      const my = ++seq
      if (manual) setRefreshing(true)
      try {
        if (viewRef.current.mode === "topic") {
          const d = await rpc.read(viewRef.current.topicID, BOARD_READ_LAST)
          if (stale || my !== seq) return
          restoredFromSaved.current = false
          setDetail(d)
          setDetailError(false)
        } else {
          const r = await rpc.list(boardFilterToArchived(filterRef.current))
          if (stale || my !== seq) return
          setTopics(r.topics)
          setListError(false)
        }
      } catch (e) {
        if (stale || my !== seq) return
        if (e instanceof BoardUnavailableError) {
          store.markBoardUnavailable() // §2.5 收敛：置态 + 广播，不关 Tab；本 effect 经 availability 依赖停表
          return
        }
        if (viewRef.current.mode === "topic") {
          // 挂载恢复的详情已不存在（not_found）→ 落回列表态顶部（尽力恢复，§2.4b）
          if (restoredFromSaved.current && e instanceof BoardRpcError && e.type === "not_found") {
            restoredFromSaved.current = false
            listScrollRef.current = 0
            topicScrollRef.current = 0
            setView({ mode: "list", listScroll: 0 })
            return
          }
          // 轮询失败不上错误态（保旧数据静默，下一 tick 自愈）；主动刷新失败、或
          // 无详情可保（首拉/恢复加载）才上（§2.6——静默的前提是旧数据仍在呈现）
          if (manual || detailRef.current == null) setDetailError(true)
        } else {
          if (manual || topicsRef.current == null) setListError(true)
        }
      } finally {
        // manual 恒清转圈（评审 #1）：`!stale &&` 会卡死——手动刷新在途时切换视图/
        // 筛选令 cleanup 置 stale，该请求返回时跳过清位，按钮永久禁用转圈。
        // 卸载后 setState 是 React 18 no-op，无副作用
        if (manual) setRefreshing(false)
      }
    }
    pullRef.current = pull
    void pull(false)
    const timer = setInterval(() => {
      if (document.hidden) return // 后台窗口跳过本轮（interval 照跑，回可见下一 tick 恢复）
      void pull(false)
    }, BOARD_POLL_MS)
    return () => {
      stale = true
      clearInterval(timer)
      if (pullRef.current === pull) pullRef.current = null
      writeViewRef.current()
    }
  }, [rpc, availability, view.mode, topicID, filter, store])

  // ---- 缺失态覆盖（§2.5，D11）：整页替代列表/详情内容；组件状态（topics/detail/
  // 视图状态）原地保留——重探翻 available 即恢复（S5b）----
  if (availability === "unavailable") {
    return (
      <div className="board-view board-missing">
        <MessagesSquare size={28} aria-hidden />
        <div className="board-missing-title">{t.boardUnavailable}</div>
        <div className="board-missing-hint">{t.boardInstallHint}</div>
        <div className="board-missing-actions">
          <button
            type="button"
            className="btn-tonal"
            onClick={() => void window.desktop.shellOpenExternal(BOARD_REPO_URL)}
          >
            {t.boardOpenGitHub}
          </button>
          <button type="button" className="btn-tonal" disabled={rechecking} onClick={() => void recheck()}>
            {rechecking && <LoaderCircle className="board-spinner" size={14} aria-hidden />}
            {t.boardRecheck}
          </button>
        </div>
      </div>
    )
  }

  if (view.mode === "list") {
    return (
      <div className="board-view">
        <div className="board-toolbar">
          {/* 筛选换 archived 参数服务端重拉（effect 依赖 filter），不做客户端二次筛 */}
          <div className="ms-segmented" role="group" aria-label={t.boardTitle}>
            {BOARD_FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                aria-pressed={f === filter}
                className={"ms-seg" + (f === filter ? " active" : "")}
                onClick={() => switchFilter(f)}
              >
                {boardFilterLabel(f, t)}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="icon-btn board-refresh"
            title={t.boardRefresh}
            aria-label={t.boardRefresh}
            disabled={refreshing}
            onClick={refresh}
          >
            {refreshing ? (
              <LoaderCircle className="board-spinner" size={14} aria-hidden />
            ) : (
              <RefreshCw size={14} aria-hidden />
            )}
          </button>
        </div>
        <div className="board-scroll" ref={scrollRef} onScroll={onScroll}>
          {listError ? (
            <div className="board-state board-state-error">
              <span>{t.loadFailed}</span>
              <button type="button" className="btn-tonal" onClick={refresh}>
                {t.retry}
              </button>
            </div>
          ) : topics == null ? (
            <div className="board-state">{t.loading}</div>
          ) : topics.length === 0 ? (
            <div className="board-state">{t.boardEmpty}</div>
          ) : (
            topics.map((topic) => (
              <button type="button" key={topic.id} className="board-card" onClick={() => openTopic(topic)}>
                <div className="board-card-title">
                  <span className="board-card-name">{topic.title}</span>
                  {topic.status === "closed" && (
                    <span className="board-badge board-badge-closed">{t.boardFilterClosed}</span>
                  )}
                </div>
                {topic.description && <div className="board-card-desc">{topic.description}</div>}
                <div className="board-card-meta">
                  <span>{format(t.boardPostCount, { count: topic.posts })}</span>
                  {/* 0 帖主题 lastPostAt 为 null → 回退 createdAt（§1.2 契约） */}
                  <span>{relativeTime(locale, topic.lastPostAt ?? topic.createdAt)}</span>
                </div>
              </button>
            ))
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="board-view">
      <div className="board-toolbar">
        <button type="button" className="btn-tonal board-back" onClick={backToList}>
          <ArrowLeft size={14} aria-hidden />
          {t.boardBack}
        </button>
        <button
          type="button"
          className="icon-btn board-refresh"
          title={t.boardRefresh}
          aria-label={t.boardRefresh}
          disabled={refreshing}
          onClick={refresh}
        >
          {refreshing ? (
            <LoaderCircle className="board-spinner" size={14} aria-hidden />
          ) : (
            <RefreshCw size={14} aria-hidden />
          )}
        </button>
      </div>
      <div className="board-scroll" ref={scrollRef} onScroll={onScroll}>
        {detailError ? (
          <div className="board-state board-state-error">
            <span>{t.loadFailed}</span>
            <button type="button" className="btn-tonal" onClick={refresh}>
              {t.retry}
            </button>
          </div>
        ) : detail == null ? (
          <div className="board-state">{t.loading}</div>
        ) : (
          <>
            <div className="board-topic-head">
              <div className="board-card-title">
                <span className="board-topic-name">{detail.topic.title}</span>
                {detail.topic.status === "closed" && (
                  <span className="board-badge board-badge-closed">{t.boardFilterClosed}</span>
                )}
              </div>
              {detail.topic.description && (
                <div className="board-topic-desc">{detail.topic.description}</div>
              )}
              <div className="board-card-meta">
                <span>{format(t.boardCreatedAt, { time: relativeTime(locale, detail.topic.createdAt) })}</span>
                {/* 权威总数 topic.posts（>200 帖时 posts.length 是 last 截断值，数字会不一致） */}
                <span>{format(t.boardPostCount, { count: detail.topic.posts })}</span>
              </div>
            </div>
            {detail.posts.length === 0 ? (
              <div className="board-state">{t.boardNoPosts}</div>
            ) : (
              detail.posts.map((p) => <BoardPostCard key={p.id} post={p} />)
            )}
          </>
        )}
      </div>
    </div>
  )
}
