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
 * sticky 表头（含行号角头）+ absolute 窗口行（top = idx×ROW_H，行首 .csv-gutter
 * sticky-left 常驻）；状态条 .csv-foot（行 × 列 + 截断提示）。
 */
import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { useI18n } from "../app"
import { format } from "../i18n"
import { CSV_PREVIEW_MAX_COLS, CSV_PREVIEW_MAX_ROWS, csvColumnWidths, parseCsv } from "./csv-parse"

/** 行高（30px）：镜像 tokens --row-list 的行密度单一来源（CSS 侧用
 * var(--row-list)，本常量供窗口公式——改 token 须同步此值） */
export const CSV_ROW_H = 30
/** 窗口 overscan 行数（快速滚动不露白） */
export const CSV_OVERSCAN = 8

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
}: {
  content: string
  defaultDelimiter: string
  /** 挂载后恢复的滚动偏移（design-tab-state-memory §2.2；超界由浏览器 clamp） */
  initialScrollTop?: number
  /** 滚动偏移上报（上层落 store；高频，上层写入不得触发重渲染） */
  onScrollTop?: (top: number) => void
}) {
  const { t } = useI18n()
  // 解析/列宽按内容 memo：SSE emit 高频重渲染不重复付出 O(内容) 解析
  // （同 htmlDoc/imageSrc 决策）
  const parsed = useMemo(() => parseCsv(content, defaultDelimiter), [content, defaultDelimiter])
  const widths = useMemo(() => csvColumnWidths(parsed.rows), [parsed])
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
    () => (headerCells.length > 0 ? widths.reduce((sum, w) => sum + w, 0) + gutterW : 0),
    [widths, gutterW, headerCells.length],
  )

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
                <div key={i} className="csv-hcell" style={{ width: widths[i] ?? 64 }} title={cell}>
                  {cell}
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
                      <div key={i} className="csv-cell" style={{ width: widths[i] ?? 64 }} title={cell}>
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
