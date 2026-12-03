/**
 * CSV 解析纯函数（design-csv-preview §2.2）：手写 RFC 4180 状态机，零新增依赖
 * （项目同类先例——html-preview 注入扫描器、markdown-frontmatter 拆分——均为
 * 手写小纯函数模块）。
 *
 * 宽松口径（与主流解析器一致）：闭引号后的字面字符并入字段；字段中间的 `"`
 * 按字面。分隔符经首行计数嗅探（欧洲 Excel 的分号 CSV 因此可用），嗅探是
 * 启发式——首行引号内逗号会计入计数，误差仅影响分隔符选择，不引入解析错误。
 *
 * 行上限 CSV_PREVIEW_MAX_ROWS：解析停在完整记录边界、truncated 置位——虚拟
 * 滚动渲染成本有界，成本大头在解析，上限同时防解析阻塞主线程。
 */

/** 预览解析的行上限（含表头行；design-csv-preview §2.2） */
export const CSV_PREVIEW_MAX_ROWS = 100_000

/**
 * 单记录字段数上限（design-csv-preview §2.3）：行虚拟滚动只窗口化行，列不
 * 窗口化——窗口行/表头按此上限封顶渲染，畸形宽记录（一行数万分隔符）不致
 * DOM 爆炸。解析不做列截断（数据保真），仅渲染封顶。
 */
export const CSV_PREVIEW_MAX_COLS = 1_000

export interface CsvParsed {
  /** rows[0] = 表头行（数据文件通行约定；RFC 4180 不定义表头——纯预览约定） */
  rows: string[][]
  /**
   * rows[i] 的起始文件行号（1-based，与 rows 平行）：空行跳过与引号字段内换行
   * 使「数据行序 ≠ 文件行号」——gutter 显示数据行序号（§2.3 行号列，用户反馈
   * 修订口径），startLines 供悬浮 title 保留文件行号溯源（与源码态行号一致）。
   */
  startLines: number[]
  /** 达到行上限截断（解析停在完整记录边界） */
  truncated: boolean
}

/**
 * 分隔符嗅探：首行（首个记录分隔前）计数候选分隔符，取最大者；全零或并列 →
 * fallback。只数未加引号语义的原始字符（启发式，见文件头注释）。
 */
export function detectCsvDelimiter(content: string, fallback: string): string {
  const nl = content.search(/[\r\n]/)
  const firstLine = nl === -1 ? content : content.slice(0, nl)
  let best = fallback
  let bestCount = firstLine.split(fallback).length - 1
  for (const candidate of [",", ";", "\t"]) {
    const count = firstLine.split(candidate).length - 1
    if (count > bestCount) {
      best = candidate
      bestCount = count
    }
  }
  return best
}

/**
 * RFC 4180 状态机：引号字段（仅字段首字符开引号）、`""` 转义、字段内分隔符/
 * 换行；记录分隔 `\r\n` / `\n` / `\r` 三态；空行跳过（`""` 引号空字段行保留
 * ——有引号即有语义）；末尾换行不产空记录。
 */
export function parseCsv(content: string, defaultDelimiter: string): CsvParsed {
  let src = content
  if (src.startsWith("\uFEFF")) src = src.slice(1)
  const delimiter = detectCsvDelimiter(src, defaultDelimiter)
  const rows: string[][] = []
  const startLines: number[] = []
  let truncated = false
  let row: string[] = []
  let field = ""
  // 本行是否有任何字符（区分「空行」与「单个空字段的记录」）
  let fieldStarted = false
  let inQuotes = false
  // 文件行计数与当前记录起始行（startLines 口径，§2.3 行号列）
  let line = 1
  let rowStart = 1
  const n = src.length
  let i = 0
  const endRecord = () => {
    row.push(field)
    field = ""
    const isEmpty = row.length === 1 && row[0] === "" && !fieldStarted
    if (isEmpty) {
      row = []
      fieldStarted = false
      return
    }
    if (rows.length >= CSV_PREVIEW_MAX_ROWS) {
      truncated = true
      row = []
      fieldStarted = false
      return
    }
    rows.push(row)
    startLines.push(rowStart)
    row = []
    fieldStarted = false
  }
  while (i < n) {
    if (truncated) break // 已到上限：余量不再扫描（畸形大输入不做全量遍历）
    const ch = src[i]
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        inQuotes = false
        i += 1
        continue
      }
      // 引号字段内的换行属字段内容：CRLF 一次计一行（字段字节原样保留）
      if (ch === "\r" && src[i + 1] === "\n") {
        field += "\r\n"
        i += 2
        line += 1
        continue
      }
      if (ch === "\r" || ch === "\n") {
        field += ch
        i += 1
        line += 1
        continue
      }
      field += ch
      i += 1
      continue
    }
    if (ch === '"' && field === "") {
      inQuotes = true
      fieldStarted = true
      i += 1
      continue
    }
    if (ch === delimiter) {
      row.push(field)
      field = ""
      fieldStarted = true
      i += 1
      continue
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1
      i += 1
      endRecord()
      line += 1
      rowStart = line
      continue
    }
    field += ch
    fieldStarted = true
    i += 1
  }
  // 末尾残余（无换行收尾）：field 非空 / 已开字段 / 有已收字段 才成记录
  if (field !== "" || fieldStarted || row.length > 0) {
    endRecord()
  }
  return { rows, startLines, truncated }
}

/** 单字符像素宽近似（13px mono：latin/数字 ≈8px、CJK/全角 ≈14px，余字面取窄档）。
 *  latin 档 7→8（2026-12-03 修订）：mono 实测 advance ≈7.8px（0.6em），原 7px 逐字符
 *  低估累计致内容截断（与行号列同坑，同修为 8px/字）；CJK 档 13→14：1em 精确但零
 *  余量，回退字体略宽即复发，留 1px 保险。border-box 下内容区 = 列宽 − pad，估算
 *  偏窄立即 ellipsis，故两档都只向上取整不向下 */
function charWidth(ch: string): number {
  return ch.charCodeAt(0) > 0x2e7f ? 14 : 8
}

const CSV_COL_MIN = 64
const CSV_COL_MAX = 360
/** 单元格横Padding合计：padding 左右各 8px + border-right 1px（与 app.css
 * .csv-cell 一致——估算比实际略宽方向安全，略窄会提前 ellipsis） */
const CSV_COL_PAD = 17

/**
 * 单元格像素宽（字符宽求和；超过 cap 即早退——超宽字段不必精算，反正 clamp
 * 封顶，畸形长字段（兆级单字段）不做全量扫描）
 */
function cellWidthCapped(cell: string, cap: number): number {
  let px = 0
  for (let i = 0; i < cell.length; i += 1) {
    px += charWidth(cell[i])
    if (px >= cap) return cap
  }
  return px
}

/**
 * 列宽估算（design-csv-preview §2.3）：前 maxSample 行采样——单元格像素宽取
 * 采样内最大，clamp [64, 360]。列宽确定性：虚拟滚动下窗口行进出，auto 布局
 * 会让列宽逐帧跳动——宽度一次算定，全表统一。
 */
export function csvColumnWidths(rows: string[][], maxSample = 100): number[] {
  const sample = rows.length > maxSample ? rows.slice(0, maxSample) : rows
  // 列数封顶（CSV_PREVIEW_MAX_COLS）：宽度数组/inner 总宽同受渲染上限约束
  let colCount = 0
  for (const row of sample) colCount = Math.max(colCount, row.length)
  colCount = Math.min(colCount, CSV_PREVIEW_MAX_COLS)
  const widths: number[] = []
  for (let col = 0; col < colCount; col += 1) {
    let max = 0
    for (const row of sample) {
      const w = cellWidthCapped(row[col] ?? "", CSV_COL_MAX - CSV_COL_PAD + 1)
      if (w > max) max = w
      if (max >= CSV_COL_MAX - CSV_COL_PAD + 1) break
    }
    widths.push(Math.min(CSV_COL_MAX, Math.max(CSV_COL_MIN, max + CSV_COL_PAD)))
  }
  return widths
}
