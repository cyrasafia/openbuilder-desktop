/**
 * CSV 解析纯函数测试（design-csv-preview §2.2）：RFC 4180 状态机（引号/`""` 转义/
 * 字段内分隔符与换行/CRLF/BOM/空行/末尾无换行）+ 行上限截断 + 分隔符嗅探 +
 * 列宽估算（CJK 加权/clamp/采样）。
 */
import { describe, expect, it } from "vitest"
import {
  CSV_PREVIEW_MAX_COLS,
  CSV_PREVIEW_MAX_ROWS,
  csvColumnWidths,
  detectCsvDelimiter,
  parseCsv,
} from "./csv-parse"

describe("parseCsv 基础解析", () => {
  it("逗号分隔的基本记录", () => {
    const { rows, truncated } = parseCsv("a,b,c\n1,2,3", ",")
    expect(truncated).toBe(false)
    expect(rows).toEqual([["a", "b", "c"], ["1", "2", "3"]])
  })

  it("CRLF 记录分隔", () => {
    const { rows } = parseCsv("a,b\r\n1,2\r\n", ",")
    expect(rows).toEqual([["a", "b"], ["1", "2"]])
  })

  it("CR 单字符记录分隔", () => {
    const { rows } = parseCsv("a,b\r1,2", ",")
    expect(rows).toEqual([["a", "b"], ["1", "2"]])
  })

  it("末尾换行不产空记录", () => {
    const { rows } = parseCsv("a,b\n1,2\n", ",")
    expect(rows).toEqual([["a", "b"], ["1", "2"]])
  })

  it("空行跳过", () => {
    const { rows } = parseCsv("a,b\n\n1,2\n\n", ",")
    expect(rows).toEqual([["a", "b"], ["1", "2"]])
  })

  it("BOM 剥离", () => {
    const { rows } = parseCsv("\uFEFFa,b\n1,2", ",")
    expect(rows[0]).toEqual(["a", "b"])
  })

  it("空内容解析为空表", () => {
    const { rows, truncated } = parseCsv("", ",")
    expect(rows).toEqual([])
    expect(truncated).toBe(false)
  })

  it("末尾无换行的残余字段成记录", () => {
    const { rows } = parseCsv("a,b\n1", ",")
    expect(rows).toEqual([["a", "b"], ["1"]])
  })

  it("缺字段记录保留空尾字段", () => {
    const { rows } = parseCsv("a,b\n1,", ",")
    expect(rows).toEqual([["a", "b"], ["1", ""]])
  })
})

describe("parseCsv RFC 4180 引号语义", () => {
  it("引号字段内的分隔符与换行", () => {
    const { rows } = parseCsv('a,b\n"x,1","line1\nline2"', ",")
    expect(rows).toEqual([["a", "b"], ["x,1", "line1\nline2"]])
  })

  it('"" 转义为字面引号', () => {
    const { rows } = parseCsv('"say ""hi"" now",2', ",")
    expect(rows).toEqual([['say "hi" now', "2"]])
  })

  it("闭引号后的字面字符并入字段（宽松口径）", () => {
    const { rows } = parseCsv('"ab"cd,2', ",")
    expect(rows).toEqual([["abcd", "2"]])
  })

  it("字段中间的引号按字面", () => {
    const { rows } = parseCsv('ab"c,2', ",")
    expect(rows).toEqual([['ab"c', "2"]])
  })

  it('引号空字段 "" 是有语义的记录（不按空行跳过）', () => {
    const { rows } = parseCsv('a,b\n"",\n', ",")
    expect(rows).toEqual([["a", "b"], ["", ""]])
  })

  it("引号字段内 CRLF 原样保留", () => {
    const { rows } = parseCsv('"r1\r\nr2",x', ",")
    expect(rows).toEqual([["r1\r\nr2", "x"]])
  })
})

describe("parseCsv 分隔符", () => {
  it("tab 分隔（tsv 缺省）", () => {
    const { rows } = parseCsv("a\tb\n1\t2", "\t")
    expect(rows).toEqual([["a", "b"], ["1", "2"]])
  })

  it("首行分号计数多于逗号时嗅探切换", () => {
    // 欧洲 Excel 导出：分号分隔
    const { rows } = parseCsv("a;b;c\n1;2;3", ",")
    expect(rows).toEqual([["a", "b", "c"], ["1", "2", "3"]])
  })

  it("候选并列时回退缺省分隔符", () => {
    // 无任何候选分隔符字符
    const { rows } = parseCsv("abc\ndef", ";")
    expect(rows).toEqual([["abc"], ["def"]])
  })

  it("首行计数：逗号默认候选不小于缺省时维持缺省", () => {
    const { rows } = parseCsv("a,b,c\n1,2,3", ",")
    expect(rows[0]).toEqual(["a", "b", "c"])
  })
})

describe("parseCsv 行上限", () => {
  it("超上限截断且停在完整记录边界", () => {
    const lines = ["h1,h2"]
    for (let i = 0; i < CSV_PREVIEW_MAX_ROWS; i += 1) lines.push(`v${i},x`)
    const content = lines.join("\n") + "\nTAIL"
    const { rows, truncated } = parseCsv(content, ",")
    expect(truncated).toBe(true)
    // 含表头 = MAX 行；末尾 TAIL 不入库
    expect(rows.length).toBe(CSV_PREVIEW_MAX_ROWS)
    expect(rows[0]).toEqual(["h1", "h2"])
    expect(rows[CSV_PREVIEW_MAX_ROWS - 1][0]).toBe(`v${CSV_PREVIEW_MAX_ROWS - 2}`)
  })

  it("恰好在上限（含表头）不截断", () => {
    const lines: string[] = []
    for (let i = 0; i < CSV_PREVIEW_MAX_ROWS; i += 1) lines.push("r")
    const { rows, truncated } = parseCsv(lines.join("\n"), ",")
    expect(rows.length).toBe(CSV_PREVIEW_MAX_ROWS)
    expect(truncated).toBe(false)
  })
})

describe("parseCsv startLines（文件行号口径，行号列）", () => {
  it("常规记录：表头行 1 起，逐行递增", () => {
    const { rows, startLines } = parseCsv("a,b\n1,2\n3,4", ",")
    expect(startLines).toEqual([1, 2, 3])
    expect(rows.length).toBe(startLines.length)
  })

  it("CRLF 同口径", () => {
    const { startLines } = parseCsv("a,b\r\n1,2\r\n3,4", ",")
    expect(startLines).toEqual([1, 2, 3])
  })

  it("空行跳过：后继记录行号跳过空行（不连续）", () => {
    const { startLines } = parseCsv("a,b\n\n1,2\n\n\n3,4", ",")
    expect(startLines).toEqual([1, 3, 6])
  })

  it("引号字段内换行：记录起始行号不变，后继记录跳过多行", () => {
    const { rows, startLines } = parseCsv('"x\ny\nz",b\n1,2', ",")
    expect(rows).toEqual([["x\ny\nz", "b"], ["1", "2"]])
    expect(startLines).toEqual([1, 4])
  })

  it("引号字段内 CRLF 只计一行", () => {
    const { rows, startLines } = parseCsv('"x\r\ny",b\n1,2', ",")
    expect(rows[0]).toEqual(["x\r\ny", "b"])
    expect(startLines).toEqual([1, 3])
  })

  it("仅表头 + 末尾无换行残余", () => {
    expect(parseCsv("a,b", ",").startLines).toEqual([1])
    expect(parseCsv("a,b\n1", ",").startLines).toEqual([1, 2])
  })

  it("空内容无行号", () => {
    expect(parseCsv("", ",").startLines).toEqual([])
  })

  it("截断：startLines 与 rows 保持平行", () => {
    const lines = ["h"]
    for (let i = 0; i < CSV_PREVIEW_MAX_ROWS; i += 1) lines.push("r")
    const { rows, startLines, truncated } = parseCsv(lines.join("\n") + "\nTAIL", ",")
    expect(truncated).toBe(true)
    expect(startLines.length).toBe(rows.length)
    expect(startLines[startLines.length - 1]).toBe(CSV_PREVIEW_MAX_ROWS)
  })
})

describe("csvColumnWidths", () => {
  it("按采样最大单元格宽 clamp 到 [64, 360]", () => {
    const rows = [["id", "name"], ["1", "ab"]]
    const widths = csvColumnWidths(rows)
    expect(widths.length).toBe(2)
    expect(widths[0]).toBe(64) // "id"(2×8+17=33) → 下限 64
    expect(widths[1]).toBe(64)
  })

  it("latin 按实测 mono advance 取整 8px/字（2026-12-03 截断修订锚定）", () => {
    // 40 字符 latin：40×8 + padding 17 = 337 < 360 不封顶——原 7px/字估 297，
    // 真实渲染 40×7.8 = 312 > 297 → 内容区不足，ellipsis 截断（bug 复现口径）
    const widths = csvColumnWidths([["x".repeat(40)]])
    expect(widths[0]).toBe(337)
  })

  it("CJK 字符按宽档加权（14px/字）", () => {
    // "中文列名" = 4×14 + padding 17（CSS padding 16 + border 1）= 73
    // （latin 同宽字符串是 4×8+17 = 49 → 下限 64）
    const widths = csvColumnWidths([["中文列名"], ["值"]])
    expect(widths[0]).toBe(73)
  })

  it("长字段封顶 360", () => {
    const widths = csvColumnWidths([["x".repeat(500)]])
    expect(widths[0]).toBe(360)
  })

  it("采样只看前 maxSample 行（窄列在深处不撑宽）", () => {
    const rows: string[][] = [["a"]]
    for (let i = 0; i < 150; i += 1) rows.push([i === 140 ? "y".repeat(200) : "z"])
    const widths = csvColumnWidths(rows, 100)
    expect(widths[0]).toBe(64)
  })

  it("ragged 行按最宽列数出列", () => {
    const widths = csvColumnWidths([["a", "b"], ["1", "2", "3"]])
    expect(widths.length).toBe(3)
  })

  it("列数封顶 CSV_PREVIEW_MAX_COLS（宽度数组受渲染上限约束）", () => {
    const wide: string[] = []
    for (let i = 0; i < CSV_PREVIEW_MAX_COLS + 50; i += 1) wide.push("x")
    const widths = csvColumnWidths([wide])
    expect(widths.length).toBe(CSV_PREVIEW_MAX_COLS)
  })

  it("空表无列", () => {
    expect(csvColumnWidths([])).toEqual([])
  })
})

describe("detectCsvDelimiter", () => {
  it("首行计数取最大候选", () => {
    expect(detectCsvDelimiter("a,b,c\nd", ",")).toBe(",")
    expect(detectCsvDelimiter("a;b;c\nd", ",")).toBe(";")
    expect(detectCsvDelimiter("a\tb\tc\nd", ",")).toBe("\t")
  })

  it("无候选回退 fallback", () => {
    expect(detectCsvDelimiter("abc", ",")).toBe(",")
    expect(detectCsvDelimiter("abc", "\t")).toBe("\t")
  })

  it("只看首行（后续行不参与）", () => {
    expect(detectCsvDelimiter("header\n1;2;3", ",")).toBe(",")
  })
})
