/**
 * CSV 表格预览（design-csv-preview §2.3）：行虚拟滚动——固定行高窗口化（仅渲染
 * 可见行 + overscan），零新增依赖（tanstack-virtual 等是全列表复杂场景选型，
 * 固定行高单轴窗口用不到其 API 面）。
 *
 * 滚动契约与 CodeView 同构（组件自管滚动容器，外层 .file-view.csv-view 不滚）：
 * initialScrollTop 挂载一次性恢复（纯 DOM 同步布局，无需 CM 的 rAF 等待），
 * onScrollTop 上报 → FileView 落 fileViewStates（写入不 emit，高频）。
 *
 * 结构：.csv-scroll（双轴滚动）→ .csv-inner（显式宽度 = 行号列宽 + 列宽和）→
 * sticky 表头（含行号角头，列右缘 .csv-resizer 手柄拖拽调宽/双击复位）+
 * absolute 窗口行（top = idx×ROW_H，行首 .csv-gutter sticky-left 常驻）；
 * 状态条 .csv-foot（行 × 列 + 截断提示）。
 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react"
import { useI18n } from "../app"
import { format } from "../i18n"
import { CSV_PREVIEW_MAX_COLS, CSV_PREVIEW_MAX_ROWS, csvColumnWidths, parseCsv, type CsvParsed } from "./csv-parse"

/** 行高（30px）：镜像 tokens --row-list 的行密度单一来源（CSS 侧用
 * var(--row-list)，本常量供窗口公式——改 token 须同步此值） */
export const CSV_ROW_H = 30
/** 窗口 overscan 行数（快速滚动不露白） */
export const CSV_OVERSCAN = 8

/** 手动列宽 clamp（design-csv-preview §2.3 列宽拖拽）：下限对齐估算下限；
 *  上限放宽是本功能价值——估算 360 封顶下超长字段必然 ellipsis，手动放宽才能
 *  看全；1600 防千列表把 inner 总宽拖飞（拖出横向滚动失控量级） */
const CSV_COL_DRAG_MIN = 64
const CSV_COL_DRAG_MAX = 1600

/**
 * 解析缓存（design-file-cache-revalidate §2.4）：切 Tab 重挂载/切回时跳过重复
 * parseCsv——大文件主线程 ~0.6s 阻塞（实测 41.7MB/40 万行 573–1007ms），解析
 * 结果（rows 数组）此前挂在组件 useMemo 上，重挂载必重付。命中条件 = content
 * 字符串**引用相等** + 分隔符相同——store 缓存条目在内容未变时（304 条件重拉/
 * 无重拉）保持同一字符串对象，内容一变（重拉 200 落地替换条目）引用即断，
 * **缓存自失效，无需显式失效钩子**。LRU 上限防大文件解析产物（10 万行 rows，
 * 数十 MB）多文件驻留失控。cacheKey 缺省 = 行为同旧（永远重新解析）。
 */
const CSV_PARSE_CACHE_MAX = 3
const csvParsedCache = new Map<
  string,
  { content: string; delimiter: string; parsed: CsvParsed }
>()

function csvParsedCached(
  cacheKey: string | undefined,
  content: string,
  delimiter: string,
): CsvParsed | undefined {
  if (!cacheKey) return undefined
  const hit = csvParsedCache.get(cacheKey)
  if (!hit || hit.content !== content || hit.delimiter !== delimiter) return undefined
  // LRU 刷新：delete+set 移到队尾（Map 迭代序 = 插入序）
  csvParsedCache.delete(cacheKey)
  csvParsedCache.set(cacheKey, hit)
  return hit.parsed
}

function csvParsedCacheStore(
  cacheKey: string | undefined,
  content: string,
  delimiter: string,
  parsed: CsvParsed,
): void {
  if (!cacheKey) return
  csvParsedCache.delete(cacheKey)
  csvParsedCache.set(cacheKey, { content, delimiter, parsed })
  while (csvParsedCache.size > CSV_PARSE_CACHE_MAX) {
    const oldest = csvParsedCache.keys().next().value
    if (oldest === undefined) break
    csvParsedCache.delete(oldest)
  }
}

/**
 * 可见行窗口纯函数（独立导出可单测——jsdom 无布局）：scrollTop 含 sticky 表头
 * 占位（首 ROW_H 滚动空间），窗口对数据行计。
 */
export function csvVisibleRange(
  scrollTop: number,
  viewHeight: number,
  rowCount: number,
): { first: number; count: number } {
  if (rowCount <= 0) return { first: 0, count: 0 }
  const first = Math.max(0, Math.floor((scrollTop - CSV_ROW_H) / CSV_ROW_H) - CSV_OVERSCAN)
  const visible = Math.ceil(viewHeight / CSV_ROW_H)
  const count = Math.min(rowCount - first, visible + CSV_OVERSCAN * 2)
  return { first, count: Math.max(0, count) }
}

export function CsvTableView({
  content,
  defaultDelimiter,
  initialScrollTop,
  onScrollTop,
  cacheKey,
}: {
  content: string
  defaultDelimiter: string
  /** 挂载后恢复的滚动偏移（design-tab-state-memory §2.2；超界由浏览器 clamp） */
  initialScrollTop?: number
  /** 滚动偏移上报（上层落 store；高频，上层写入不得触发重渲染） */
  onScrollTop?: (top: number) => void
  /** 解析缓存键（design-file-cache-revalidate §2.4）：FileView 传 absolutePath；
   *  命中 = 同键 + content 引用相等 + 分隔符相同 → 跳过 parseCsv（重挂载即时渲染） */
  cacheKey?: string
}) {
  const { t } = useI18n()
  // 解析/列宽按内容 memo：SSE emit 高频重渲染不重复付出 O(内容) 解析
  // （同 htmlDoc/imageSrc 决策）；重挂载场景经模块级解析缓存跳过（cacheKey 命中）
  const parsed = useMemo(() => {
    const hit = csvParsedCached(cacheKey, content, defaultDelimiter)
    if (hit) return hit
    const fresh = parseCsv(content, defaultDelimiter)
    csvParsedCacheStore(cacheKey, content, defaultDelimiter, fresh)
    return fresh
  }, [content, defaultDelimiter, cacheKey])
  const widths = useMemo(() => csvColumnWidths(parsed.rows), [parsed])
  // 手动列宽（design-csv-preview §2.3 列宽拖拽）：组件内态按列索引覆盖估算宽——
  // 不落盘（fileViewStates 不扩，Keep Lean）：切模式/关 Tab 回估算宽，与「模式
  // 切换滚动归零」语义一致；file watch 刷新重算估算，override 按索引保留
  const [manual, setManual] = useState<Map<number, number>>(new Map())
  const effWidths = useMemo(
    () => widths.map((w, i) => manual.get(i) ?? w),
    [widths, manual],
  )
  const headerCells = parsed.rows[0] ?? []
  const dataRowCount = Math.max(0, parsed.rows.length - 1)
  // 行号列宽自适应最大行号位数（数据行序号，1 起）：mono 数字 advance ≈7.8px
  // （13px mono 的常见字体度量），按 8px/字 + padding 17 计——低估会让右对齐
  // 行号起点溢出被硬裁（text-overflow 只管末端），min 44 防一位数过窄（行号列
  // 评审 major 2）
  const gutterW = useMemo(
    () => Math.max(44, String(Math.max(1, dataRowCount)).length * 8 + 18),
    [dataRowCount],
  )
  const totalWidth = useMemo(
    () => (headerCells.length > 0 ? effWidths.reduce((sum, w) => sum + w, 0) + gutterW : 0),
    [effWidths, gutterW, headerCells.length],
  )

  // 列宽拖拽（panel-resize.tsx 同构）：按下记起点 state 宽 + 位移计算——宽度本
  // 就是受控 state，不读实时 rect（无反馈回路）。pointerId 校验拒绝第二指串扰：
  // 重入守卫只挡 down，触屏双指时第二指的 move 驱动 / up 提前终结都须拒（评审
  // minor 1；panel-resize 同类暴露本次不扩散）。up/cancel/卸载兜底均清 resizing
  const drag = useRef<{
    col: number
    startX: number
    startW: number
    pointerId: number
  } | null>(null)

  useEffect(() => {
    return () => {
      if (drag.current) {
        drag.current = null
        document.documentElement.classList.remove("resizing")
      }
    }
  }, [])

  const onResizeDown = (col: number, e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    if (drag.current) return
    drag.current = { col, startX: e.clientX, startW: effWidths[col] ?? 64, pointerId: e.pointerId }
    try {
      // jsdom 无 setPointerCapture；无捕获时快速拖出会丢帧，真机由捕获兜底
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // 已释放/无效 pointerId 等抛 NotFoundError——捕获失败不阻断拖拽
    }
    document.documentElement.classList.add("resizing")
  }

  const onResizeMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d || d.pointerId !== e.pointerId) return
    const w = Math.min(
      CSV_COL_DRAG_MAX,
      Math.max(CSV_COL_DRAG_MIN, Math.round(d.startW + e.clientX - d.startX)),
    )
    setManual((prev) => {
      if (prev.get(d.col) === w) return prev // clamp 到位后同值帧不重渲染
      const next = new Map(prev)
      next.set(d.col, w)
      return next
    })
  }

  const endResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current || drag.current.pointerId !== e.pointerId) return
    drag.current = null
    document.documentElement.classList.remove("resizing")
  }

  // 双击复位该列估算宽（Excel autofit 惯例）：无 override 时 no-op（不触发重渲染）
  const resetCol = (col: number) => {
    setManual((prev) => {
      if (!prev.has(col)) return prev
      const next = new Map(prev)
      next.delete(col)
      return next
    })
  }

  const scrollRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(initialScrollTop ?? 0)
  const [viewH, setViewH] = useState(0)

  // 测高：窗口数依赖视口高（jsdom 恒 0 → 仅 overscan 条；真环境 RO 回调驱动）
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    setViewH(el.clientHeight)
    const ro = new ResizeObserver(() => setViewH(el.clientHeight))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 挂载一次性恢复偏移；后续渲染不再消费（同 CodeView initialScrollTop）
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && initialScrollTop) el.scrollTop = initialScrollTop
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const { first, count } = csvVisibleRange(scrollTop, viewH, dataRowCount)
  const windowRows = parsed.rows.slice(1 + first, 1 + first + count)

  return (
    <>
      <div className="csv-scroll" ref={scrollRef} onScroll={(e) => {
        const top = e.currentTarget.scrollTop
        setScrollTop(top)
        onScrollTop?.(top)
      }}>
        <div className="csv-inner" style={{ width: totalWidth }}>
          {headerCells.length > 0 && (
            <div className="csv-head">
              {/* 行号列（§2.3）：数据行序号（1 起，Excel/GitHub 惯例——用户反馈
                  修订原「文件行号」口径）；悬浮 title 保留文件行号可交叉定位。
                  sticky-left 常驻——横向滚动行长数据时行号不丢（同 cm-gutters） */}
              <div className="csv-hcell csv-gutter" style={{ width: gutterW }} title={t.csvRowNo} />
              {/* 列渲染封顶（CSV_PREVIEW_MAX_COLS）：畸形宽记录不致 DOM 爆炸（§2.3） */}
              {headerCells.slice(0, CSV_PREVIEW_MAX_COLS).map((cell, i) => (
                <div key={i} className="csv-hcell" style={{ width: effWidths[i] ?? 64 }} title={cell}>
                  {cell}
                  {/* 列宽拖拽手柄：盖住右缘分隔线位置，hover 高亮（app.css）；title
                      提示拖动/双击双语义（无障碍走 aria-hidden，交互纯指针） */}
                  <div
                    className="csv-resizer"
                    aria-hidden
                    title={t.csvColResize}
                    onPointerDown={(e) => onResizeDown(i, e)}
                    onPointerMove={onResizeMove}
                    onPointerUp={endResize}
                    onPointerCancel={endResize}
                    onDoubleClick={() => resetCol(i)}
                  />
                </div>
              ))}
            </div>
          )}
          <div className="csv-body" style={{ height: dataRowCount * CSV_ROW_H }}>
            {windowRows.map((row, idx) => (
              <div key={first + idx} className="csv-row" style={{ top: (first + idx) * CSV_ROW_H }}>
                {/* 行号 = 数据行序号（1 起）；title 带文件行号（startLines 平行
                    数组，表头占首元素）——排序/筛选/空行跳变下仍可溯源文件位置 */}
                <div
                  className="csv-gutter"
                  style={{ width: gutterW }}
                  title={format(t.csvRowTitle, {
                    row: first + idx + 1,
                    line: parsed.startLines[1 + first + idx] ?? first + idx + 2,
                  })}
                >
                  {first + idx + 1}
                </div>
                {/* ragged 行：多列表头/采样未覆盖的列用缺省宽度渲染（§2.2）；列渲染封顶 */}
                {Array.from(
                  { length: Math.min(Math.max(widths.length, row.length), CSV_PREVIEW_MAX_COLS) },
                  (_, i) => {
                    const cell = row[i] ?? ""
                    return (
                      <div key={i} className="csv-cell" style={{ width: effWidths[i] ?? 64 }} title={cell}>
                        {cell}
                      </div>
                    )
                  },
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="csv-foot">
        <span>{format(t.csvRowsMeta, { rows: dataRowCount, cols: widths.length })}</span>
        {parsed.truncated && (
          <span className="csv-foot-note">{format(t.csvTruncated, { rows: CSV_PREVIEW_MAX_ROWS })}</span>
        )}
      </div>
    </>
  )
}
