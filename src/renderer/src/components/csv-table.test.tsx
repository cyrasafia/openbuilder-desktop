/**
 * CSV 表格预览测试（design-csv-preview §2.3）：窗口纯函数 csvVisibleRange
 * （jsdom 无布局，窗口逻辑独立导出可测）+ 渲染冒烟（sticky 表头/窗口行数有界/
 * 状态条 meta/截断提示/滚动上报）+ 列宽拖拽 + 解析缓存（design-file-cache-revalidate
 * §2.4——parseCsv 经 vi.mock 包装真实实现计数）。
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CSV_PREVIEW_MAX_COLS, CSV_PREVIEW_MAX_ROWS, parseCsv } from "./csv-parse"
import { CSV_OVERSCAN, CSV_ROW_H, CsvTableView, csvVisibleRange } from "./csv-table"
import { ResizeObserverStub } from "./resize-observer-stub"

// parseCsv 包装真实实现（计数观察解析缓存命中）；其余导出原样透传
vi.mock("./csv-parse", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./csv-parse")>()
  return { ...actual, parseCsv: vi.fn(actual.parseCsv) }
})

vi.mock("../app", () => ({
  useI18n: () => ({
    t: {
      csvRowsMeta: "{rows} 行 × {cols} 列",
      csvTruncated: "文件较大，仅预览前 {rows} 行",
      csvRowNo: "行号",
      csvRowTitle: "第 {row} 行 · 文件第 {line} 行",
      csvColResize: "拖动调宽 · 双击复位",
    },
    locale: "zh" as const,
  }),
}))

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub)
})

afterEach(() => {
  cleanup()
  ResizeObserverStub.reset()
  vi.unstubAllGlobals()
})

describe("csvVisibleRange 窗口纯函数", () => {
  it("空表无窗口", () => {
    expect(csvVisibleRange(0, 300, 0)).toEqual({ first: 0, count: 0 })
  })

  it("顶部：0 起，可见 + 上下 overscan", () => {
    const { first, count } = csvVisibleRange(0, 300, 1000)
    expect(first).toBe(0)
    // ceil(300/30)=10 可见 + 2×8 overscan
    expect(count).toBe(10 + CSV_OVERSCAN * 2)
  })

  it("scrollTop 扣除 sticky 表头占位（首 ROW_H 滚动空间）", () => {
    // scrollTop = 4×ROW_H → (120-30)/30 = 3 行 - overscan → clamp 0；顶表头语义下
    // 未越过表头时不跳行
    expect(csvVisibleRange(CSV_ROW_H * 4, 300, 1000).first).toBe(0)
  })

  it("深滚动按行号窗口", () => {
    const { first, count } = csvVisibleRange(CSV_ROW_H * 100, 300, 5000)
    expect(first).toBe(100 - 1 - CSV_OVERSCAN) // (3000-30)/30=99，减 overscan
    expect(count).toBe(10 + CSV_OVERSCAN * 2)
  })

  it("尾部 clamp 不越界", () => {
    const { first, count } = csvVisibleRange(CSV_ROW_H * 999, 300, 1000)
    expect(first + count).toBeLessThanOrEqual(1000)
    expect(first + count).toBe(1000)
  })

  it("行数少于可见窗口时全量渲染", () => {
    const { first, count } = csvVisibleRange(0, 300, 5)
    expect(first).toBe(0)
    expect(count).toBe(5)
  })
})

describe("CsvTableView 渲染", () => {
  it("表头 + 数据行 + 状态条 meta", () => {
    const { container } = render(
      <CsvTableView content={"id,name\n1,甲\n2,乙\n3,丙"} defaultDelimiter="," />,
    )
    const headCells = container.querySelectorAll(".csv-hcell")
    expect(headCells).toHaveLength(3) // 角头（行号列）+ id + name
    expect(headCells[0].className).toContain("csv-gutter")
    expect(headCells[1].textContent).toBe("id")
    expect(headCells[2].textContent).toBe("name")
    expect(screen.getByText("3 行 × 2 列")).toBeTruthy()
    // 小表全量渲染（窗口数 ≥ 行数）；单元格文本对位
    expect(container.querySelectorAll(".csv-row")).toHaveLength(3)
    const firstRowCells = container.querySelectorAll(".csv-row")[0].querySelectorAll(".csv-cell")
    expect(firstRowCells[0].textContent).toBe("1")
    expect(firstRowCells[1].textContent).toBe("甲")
  })

  it("行号列：数据行序号 1 起（悬浮 title 带文件行号）", () => {
    const { container } = render(
      <CsvTableView content={"id,name\n1,甲\n\n2,乙"} defaultDelimiter="," />,
    )
    // 空行（文件行 3）跳过：数据行序号连续 1、2；title 保留文件行号 2、4（溯源）
    const gutters = container.querySelectorAll(".csv-row .csv-gutter")
    expect(gutters).toHaveLength(2)
    expect(gutters[0].textContent).toBe("1")
    expect(gutters[1].textContent).toBe("2")
    expect(gutters[0].getAttribute("title")).toBe("第 1 行 · 文件第 2 行")
    expect(gutters[1].getAttribute("title")).toBe("第 2 行 · 文件第 4 行")
    const corner = container.querySelector(".csv-hcell.csv-gutter") as HTMLElement
    expect(corner.getAttribute("title")).toBe("行号")
  })

  it("窗口行数有界：超出可见 + overscan 的行不渲染（jsdom viewH=0）", () => {
    const lines = ["h"]
    for (let i = 0; i < 200; i += 1) lines.push(`v${i}`)
    const { container } = render(<CsvTableView content={lines.join("\n")} defaultDelimiter="," />)
    expect(container.querySelectorAll(".csv-row")).toHaveLength(CSV_OVERSCAN * 2)
  })

  it("列渲染封顶：畸形宽记录（单行超上限字段）不爆炸 DOM", () => {
    const wide: string[] = []
    for (let i = 0; i < CSV_PREVIEW_MAX_COLS + 100; i += 1) wide.push("x")
    const { container } = render(
      <CsvTableView content={wide.join(",") + "\n" + wide.join(",")} defaultDelimiter="," />,
    )
    // 表头与窗口行单元格数均封顶（角头行号列另计）
    expect(container.querySelectorAll(".csv-hcell:not(.csv-gutter)")).toHaveLength(
      CSV_PREVIEW_MAX_COLS,
    )
    expect(container.querySelectorAll(".csv-row")[0].querySelectorAll(".csv-cell")).toHaveLength(
      CSV_PREVIEW_MAX_COLS,
    )
  })

  it("行号列宽随最大行号位数自适应（mono 数字 8px/字 + 18，min 44）", () => {
    // 少位数：1 位 = 26px → 下限 44
    const { container } = render(<CsvTableView content={"id\n1"} defaultDelimiter="," />)
    const corner = container.querySelector(".csv-hcell.csv-gutter") as HTMLElement
    expect(corner.style.width).toBe("44px")
    // ≥4 位（1000+ 行）：4×8+18 = 50——字宽低估会被右对齐起点硬裁（评审 major 2）
    const lines = ["h"]
    for (let i = 0; i < 1000; i += 1) lines.push("r")
    const { container: c2 } = render(
      <CsvTableView content={lines.join("\n")} defaultDelimiter="," />,
    )
    const corner2 = c2.querySelector(".csv-hcell.csv-gutter") as HTMLElement
    expect(corner2.style.width).toBe("50px")
  })

  it("截断提示（超 CSV_PREVIEW_MAX_ROWS）", () => {
    const lines = ["h"]
    for (let i = 0; i < CSV_PREVIEW_MAX_ROWS; i += 1) lines.push("r")
    render(<CsvTableView content={lines.join("\n") + "\nTAIL"} defaultDelimiter="," />)
    expect(screen.getByText("文件较大，仅预览前 100000 行")).toBeTruthy()
  })

  it("空内容：无表头无行，meta 0×0", () => {
    const { container } = render(<CsvTableView content="" defaultDelimiter="," />)
    expect(container.querySelectorAll(".csv-hcell")).toHaveLength(0)
    expect(container.querySelectorAll(".csv-row")).toHaveLength(0)
    expect(screen.getByText("0 行 × 0 列")).toBeTruthy()
  })

  it("tab 分隔（tsv）", () => {
    const { container } = render(<CsvTableView content={"a\tb\n1\t2"} defaultDelimiter={"\t"} />)
    const cells = container.querySelectorAll(".csv-row")[0].querySelectorAll(".csv-cell")
    expect(cells[0].textContent).toBe("1")
    expect(cells[1].textContent).toBe("2")
  })

  it("滚动：窗口移动 + 偏移上报（onScrollTop）", () => {
    const onScrollTop = vi.fn()
    const rows: string[] = ["h"]
    for (let i = 0; i < 500; i += 1) rows.push(`v${i}`)
    const { container } = render(
      <CsvTableView content={rows.join("\n")} defaultDelimiter="," onScrollTop={onScrollTop} />,
    )
    const scroller = container.querySelector(".csv-scroll") as HTMLElement
    Object.defineProperty(scroller, "scrollTop", { value: CSV_ROW_H * 200, configurable: true })
    act(() => {
      fireEvent.scroll(scroller)
    })
    expect(onScrollTop).toHaveBeenCalledWith(CSV_ROW_H * 200)
    // 窗口移到 200 行附近：首行文本 = v(200-1-overscan)，行号 = 数据行序号（first+1）
    const firstCell = container.querySelector(".csv-row .csv-cell") as HTMLElement
    expect(firstCell.textContent).toBe(`v${200 - 1 - CSV_OVERSCAN}`)
    const firstGutter = container.querySelector(".csv-row .csv-gutter") as HTMLElement
    expect(firstGutter.textContent).toBe(String(191 + 1))
  })

  it("initialScrollTop：挂载恢复偏移且不回灌上报", () => {
    const onScrollTop = vi.fn()
    const rows: string[] = ["h"]
    for (let i = 0; i < 100; i += 1) rows.push(`v${i}`)
    const { container } = render(
      <CsvTableView
        content={rows.join("\n")}
        defaultDelimiter=","
        initialScrollTop={CSV_ROW_H * 50}
        onScrollTop={onScrollTop}
      />,
    )
    const scroller = container.querySelector(".csv-scroll") as HTMLElement
    expect(scroller.scrollTop).toBe(CSV_ROW_H * 50)
    expect(onScrollTop).not.toHaveBeenCalled()
    // 窗口从恢复偏移起算
    const firstCell = container.querySelector(".csv-row .csv-cell") as HTMLElement
    expect(firstCell.textContent).toBe(`v${50 - 1 - CSV_OVERSCAN}`)
  })
})

describe("CsvTableView 列宽拖拽（design-csv-preview §2.3 列宽拖拽）", () => {
  /** 内容两列各 64px（估算下限）：拖拽位移直接等于目标宽变化 */
  const SAMPLE = "id,name\n1,甲\n2,乙\n3,丙"

  const resizer = (container: HTMLElement, col: number) =>
    container.querySelectorAll(".csv-resizer")[col] as HTMLElement

  it("拖拽加宽：表头/数据格/inner 总宽实时跟随（起点 state 宽 + 位移）", () => {
    const { container } = render(<CsvTableView content={SAMPLE} defaultDelimiter="," />)
    // 初始：两列各 64 + 角头 44 = 172
    expect((container.querySelector(".csv-inner") as HTMLElement).style.width).toBe("172px")
    act(() => {
      fireEvent.pointerDown(resizer(container, 0), { button: 0, clientX: 0, pointerId: 1 })
      fireEvent.pointerMove(resizer(container, 0), { clientX: 36, pointerId: 1 })
    })
    // 64 + 36 = 100；inner = 100 + 64 + 44 = 208
    expect((container.querySelectorAll(".csv-hcell")[1] as HTMLElement).style.width).toBe("100px")
    const cells = container.querySelectorAll(".csv-row")[0].querySelectorAll(".csv-cell")
    expect((cells[0] as HTMLElement).style.width).toBe("100px")
    expect((cells[1] as HTMLElement).style.width).toBe("64px")
    expect((container.querySelector(".csv-inner") as HTMLElement).style.width).toBe("208px")
    act(() => {
      fireEvent.pointerUp(resizer(container, 0), { pointerId: 1 })
      // up 后拖拽结束：再 move 不再变化
      fireEvent.pointerMove(resizer(container, 0), { clientX: 200, pointerId: 1 })
    })
    expect((container.querySelectorAll(".csv-hcell")[1] as HTMLElement).style.width).toBe("100px")
  })

  it("clamp 两端：下限 64 / 上限 1600（上限是 360 估算封顶的截断补救）", () => {
    const { container } = render(<CsvTableView content={SAMPLE} defaultDelimiter="," />)
    act(() => {
      fireEvent.pointerDown(resizer(container, 0), { button: 0, clientX: 0, pointerId: 1 })
      fireEvent.pointerMove(resizer(container, 0), { clientX: -5000, pointerId: 1 })
    })
    expect((container.querySelectorAll(".csv-hcell")[1] as HTMLElement).style.width).toBe("64px")
    act(() => {
      fireEvent.pointerMove(resizer(container, 0), { clientX: 20000, pointerId: 1 })
    })
    expect((container.querySelectorAll(".csv-hcell")[1] as HTMLElement).style.width).toBe("1600px")
    act(() => {
      fireEvent.pointerUp(resizer(container, 0), { pointerId: 1 })
    })
  })

  it("第二指串扰拒绝：pointerId 不符的 move 不驱动、up 不终结拖拽（触屏双指，评审 minor 1）", () => {
    const { container } = render(<CsvTableView content={SAMPLE} defaultDelimiter="," />)
    const r = resizer(container, 0)
    act(() => {
      fireEvent.pointerDown(r, { button: 0, clientX: 0, pointerId: 1 })
      // 第二指 move：位移不落到拖拽列
      fireEvent.pointerMove(r, { clientX: 36, pointerId: 2 })
    })
    expect((container.querySelectorAll(".csv-hcell")[1] as HTMLElement).style.width).toBe("64px")
    act(() => {
      // 第二指 up：不终结第一指的拖拽
      fireEvent.pointerUp(r, { pointerId: 2 })
      fireEvent.pointerMove(r, { clientX: 36, pointerId: 1 })
    })
    expect((container.querySelectorAll(".csv-hcell")[1] as HTMLElement).style.width).toBe("100px")
    act(() => {
      fireEvent.pointerUp(r, { pointerId: 1 })
    })
    expect(document.documentElement.classList.contains("resizing")).toBe(false)
  })

  it("双击复位该列估算宽（Excel autofit 惯例）", () => {
    const { container } = render(<CsvTableView content={SAMPLE} defaultDelimiter="," />)
    act(() => {
      fireEvent.pointerDown(resizer(container, 0), { button: 0, clientX: 0, pointerId: 1 })
      fireEvent.pointerMove(resizer(container, 0), { clientX: 36, pointerId: 1 })
      fireEvent.pointerUp(resizer(container, 0), { pointerId: 1 })
    })
    expect((container.querySelectorAll(".csv-hcell")[1] as HTMLElement).style.width).toBe("100px")
    act(() => {
      fireEvent.doubleClick(resizer(container, 0))
    })
    expect((container.querySelectorAll(".csv-hcell")[1] as HTMLElement).style.width).toBe("64px")
  })

  it("file watch 内容刷新：override 按列索引保留", () => {
    const { container, rerender } = render(<CsvTableView content={SAMPLE} defaultDelimiter="," />)
    act(() => {
      fireEvent.pointerDown(resizer(container, 0), { button: 0, clientX: 0, pointerId: 1 })
      fireEvent.pointerMove(resizer(container, 0), { clientX: 36, pointerId: 1 })
      fireEvent.pointerUp(resizer(container, 0), { pointerId: 1 })
    })
    rerender(<CsvTableView content="id,name\n4,丁" defaultDelimiter="," />)
    expect((container.querySelectorAll(".csv-hcell")[1] as HTMLElement).style.width).toBe("100px")
  })

  it("拖拽中卸载：resizing 类不残留（useEffect 兜底，评审 nit 3）", () => {
    const { container, unmount } = render(<CsvTableView content={SAMPLE} defaultDelimiter="," />)
    act(() => {
      fireEvent.pointerDown(resizer(container, 0), { button: 0, clientX: 0, pointerId: 1 })
    })
    expect(document.documentElement.classList.contains("resizing")).toBe(true)
    unmount()
    expect(document.documentElement.classList.contains("resizing")).toBe(false)
  })

  it("手柄仅表头列有：角头与 ragged 超出表头的数据列均无手柄", () => {
    // 数据行 3 列 > 表头 2 列：手柄仍只随表头出 2 个（花括号表达式——JSX 属性
    // 字符串不处理 \n 转义，裸属性会变单行字面量）
    const { container } = render(<CsvTableView content={"id,name\n1,2,3"} defaultDelimiter="," />)
    expect(container.querySelectorAll(".csv-resizer")).toHaveLength(2)
  })
})

describe("CSV 解析缓存（design-file-cache-revalidate §2.4）", () => {
  beforeEach(() => {
    vi.mocked(parseCsv).mockClear()
  })

  it("同 cacheKey + 同 content 重复挂载：parseCsv 只跑一次（切 Tab 重挂载即时渲染）", () => {
    const a = render(<CsvTableView content={"a,b\n1,2"} defaultDelimiter="," cacheKey="/x/a.csv" />)
    const b = render(<CsvTableView content={"a,b\n1,2"} defaultDelimiter="," cacheKey="/x/a.csv" />)
    expect(parseCsv).toHaveBeenCalledTimes(1)
    // 渲染结果与直解析一致（缓存命中的是同一条 parsed）
    for (const { container } of [a, b]) {
      expect(container.querySelectorAll(".csv-row")).toHaveLength(1)
    }
    a.unmount()
    b.unmount()
  })

  it("内容变化（引用断开）：重解析并覆盖缓存", () => {
    const { rerender } = render(<CsvTableView content={"a,b\n1,2"} defaultDelimiter="," cacheKey="/x/b.csv" />)
    rerender(<CsvTableView content={"a,b\n3,4\n5,6"} defaultDelimiter="," cacheKey="/x/b.csv" />)
    expect(parseCsv).toHaveBeenCalledTimes(2)
    expect(screen.getByText("2 行 × 2 列")).toBeTruthy()
  })

  it("无 cacheKey：行为同旧，每次挂载都解析（缓存不介入）", () => {
    const a = render(<CsvTableView content={"a,b\n1,2"} defaultDelimiter="," />)
    const b = render(<CsvTableView content={"a,b\n1,2"} defaultDelimiter="," />)
    expect(parseCsv).toHaveBeenCalledTimes(2)
    a.unmount()
    b.unmount()
  })

  it("LRU 上限：超出逐出最旧键，重挂载被逐出的文件重新解析", () => {
    const mk = (p: string, v: string) =>
      render(<CsvTableView content={`a,b\n${v},2`} defaultDelimiter="," cacheKey={p} />)
    // 上限 3：装满 4 个键 → a.csv 被逐出
    const views = [mk("/y/a.csv", "1"), mk("/y/b.csv", "1"), mk("/y/c.csv", "1"), mk("/y/d.csv", "1")]
    const reA = mk("/y/a.csv", "1")
    // 4 次首挂载各解析一次 + a.csv 被逐出后重挂载再解析 = 5；b/c/d 重挂载走缓存
    expect(parseCsv).toHaveBeenCalledTimes(5)
    for (const v of [...views, reA]) v.unmount()
  })
})

describe("区域选择与复制（design-csv-preview §2.3 区域选择）", () => {
  /** 两列各 64px、gutter 44、行高 30；jsdom rect 全 0 → 几何以 client 坐标直算：
   *  格 (r,c) 的命中点 ≈ (gutter + c×64 + 8, ROW_H + r×30 + 15) */
  const SAMPLE = "id,name\n1,甲\n2,乙\n3,丙"
  const pt = (r: number, c: number) => ({ clientX: 44 + c * 64 + 8, clientY: CSV_ROW_H + r * 30 + 15 })

  const selCells = (container: HTMLElement) => container.querySelectorAll(".csv-sel")

  const selBoxOf = (container: HTMLElement) => container.querySelector(".csv-sel-box") as HTMLElement

  it("拖拽选区：pointerdown 设锚，move 延展，up 后保留；描边覆盖层包围选区矩形", () => {
    const { container } = render(<CsvTableView content={SAMPLE} defaultDelimiter="," />)
    const scroller = container.querySelector(".csv-scroll") as HTMLElement
    act(() => {
      fireEvent.pointerDown(scroller, { button: 0, pointerId: 1, ...pt(0, 0) })
      fireEvent.pointerMove(scroller, { pointerId: 1, ...pt(1, 1) })
    })
    // 行 0-1 × 列 0-1 = 4 格；覆盖层 = 内容坐标 (gutter, ROW_H) 起 128×60
    expect(selCells(container)).toHaveLength(4)
    const box = selBoxOf(container)
    expect(box.style.left).toBe("44px")
    expect(box.style.top).toBe("30px")
    expect(box.style.width).toBe("128px")
    expect(box.style.height).toBe("60px")
    act(() => {
      fireEvent.pointerUp(scroller, { pointerId: 1 })
    })
    expect(selCells(container)).toHaveLength(4)
    expect(selBoxOf(container)).toBeTruthy()
  })

  it("shift+点击：锚不变，焦点延展到命中格（覆盖层几何随之变化）", () => {
    const { container } = render(<CsvTableView content={SAMPLE} defaultDelimiter="," />)
    const scroller = container.querySelector(".csv-scroll") as HTMLElement
    act(() => {
      fireEvent.pointerDown(scroller, { button: 0, pointerId: 1, ...pt(1, 1) })
      fireEvent.pointerUp(scroller, { pointerId: 1 })
      fireEvent.pointerDown(scroller, { button: 0, pointerId: 1, shiftKey: true, ...pt(2, 0) })
    })
    // 锚 (1,1) 焦点 (2,0)：矩形 = 行 1-2 × 列 0-1 → top = 30+1×30，height 60
    expect(selCells(container)).toHaveLength(4)
    const box = selBoxOf(container)
    expect(box.style.top).toBe("60px")
    expect(box.style.height).toBe("60px")
    expect(box.style.left).toBe("44px")
    expect(box.style.width).toBe("128px")
    act(() => {
      fireEvent.pointerUp(scroller, { pointerId: 1 })
    })
  })

  it("普通点击塌缩为新单格锚；再次普通点击重设锚（覆盖层随动）", () => {
    const { container } = render(<CsvTableView content={SAMPLE} defaultDelimiter="," />)
    const scroller = container.querySelector(".csv-scroll") as HTMLElement
    act(() => {
      fireEvent.pointerDown(scroller, { button: 0, pointerId: 1, ...pt(0, 1) })
      fireEvent.pointerUp(scroller, { pointerId: 1 })
    })
    expect(selCells(container)).toHaveLength(1)
    expect(selBoxOf(container).style.left).toBe("108px") // gutter + 列 0 宽
    act(() => {
      fireEvent.pointerDown(scroller, { button: 0, pointerId: 1, ...pt(2, 0) })
      fireEvent.pointerUp(scroller, { pointerId: 1 })
    })
    expect(selCells(container)).toHaveLength(1)
    const box = selBoxOf(container)
    expect(box.style.left).toBe("44px")
    expect(box.style.top).toBe("90px") // ROW_H + 2×ROW_H
  })

  it("表头带 pointerdown 不触发选择（列宽手柄不误起选区）", () => {
    const { container } = render(<CsvTableView content={SAMPLE} defaultDelimiter="," />)
    const scroller = container.querySelector(".csv-scroll") as HTMLElement
    act(() => {
      fireEvent.pointerDown(scroller, { button: 0, pointerId: 1, clientX: 70, clientY: 15 })
      fireEvent.pointerMove(scroller, { pointerId: 1, clientX: 150, clientY: 75 })
    })
    expect(selCells(container)).toHaveLength(0)
    expect(selBoxOf(container)).toBeNull()
    act(() => {
      fireEvent.pointerUp(scroller, { pointerId: 1 })
    })
  })

  it("copy：选区 → TSV（\\t 列 \\n 行），preventDefault + setData；无选区不拦截", () => {
    const { container } = render(<CsvTableView content={SAMPLE} defaultDelimiter="," />)
    const scroller = container.querySelector(".csv-scroll") as HTMLElement
    // 无选区：copy 不拦
    const noSel = { setData: vi.fn() }
    act(() => {
      fireEvent.copy(scroller, { clipboardData: noSel })
    })
    expect(noSel.setData).not.toHaveBeenCalled()
    // 选行 0-1 × 列 0-1 → "1\t甲\n2\t乙"
    act(() => {
      fireEvent.pointerDown(scroller, { button: 0, pointerId: 1, ...pt(0, 0) })
      fireEvent.pointerMove(scroller, { pointerId: 1, ...pt(1, 1) })
    })
    const clipboardData = { setData: vi.fn() }
    act(() => {
      fireEvent.copy(scroller, { clipboardData })
    })
    expect(clipboardData.setData).toHaveBeenCalledWith("text/plain", "1\t甲\n2\t乙")
    act(() => {
      fireEvent.pointerUp(scroller, { pointerId: 1 })
    })
  })

  it("多指守卫：第二指 pointerId 的 move/up 不驱动、不终结选区拖拽", () => {
    const { container } = render(<CsvTableView content={SAMPLE} defaultDelimiter="," />)
    const scroller = container.querySelector(".csv-scroll") as HTMLElement
    act(() => {
      fireEvent.pointerDown(scroller, { button: 0, pointerId: 1, ...pt(0, 0) })
      fireEvent.pointerMove(scroller, { pointerId: 2, ...pt(2, 1) })
    })
    expect(selCells(container)).toHaveLength(1) // 第二指 move 不延展
    act(() => {
      fireEvent.pointerUp(scroller, { pointerId: 2 }) // 第二指 up 不终结
      fireEvent.pointerMove(scroller, { pointerId: 1, ...pt(1, 1) })
    })
    expect(selCells(container)).toHaveLength(4)
    act(() => {
      fireEvent.pointerUp(scroller, { pointerId: 1 })
    })
  })

  it("横向滚动后点 sticky 行号带：仍钳列 0（视口带判定，评审 minor 1）", () => {
    const { container } = render(<CsvTableView content={SAMPLE} defaultDelimiter="," />)
    const scroller = container.querySelector(".csv-scroll") as HTMLElement
    // jsdom scrollLeft 可赋值；rect 全 0 → 视口 x = clientX。旧算法（内容坐标）
    // 在 scrollLeft=200 下点击行号带会命中列 1+，新算法（视口带）钳列 0
    scroller.scrollLeft = 200
    act(() => {
      fireEvent.pointerDown(scroller, {
        button: 0,
        pointerId: 1,
        clientX: 30, // < gutterW 44：视觉上行号格
        clientY: CSV_ROW_H + 15,
      })
      fireEvent.pointerUp(scroller, { pointerId: 1 })
    })
    // 覆盖层落在列 0（left = gutter）：行 0 列 0
    const box = selBoxOf(container)
    expect(box.style.left).toBe("44px")
    expect(box.style.width).toBe("64px")
  })

  it("原生文本选区非空时 copy 不拦（组件外文本划选不被 TSV 劫持，评审 minor 2）", () => {
    const { container } = render(<CsvTableView content={SAMPLE} defaultDelimiter="," />)
    const scroller = container.querySelector(".csv-scroll") as HTMLElement
    act(() => {
      fireEvent.pointerDown(scroller, { button: 0, pointerId: 1, ...pt(0, 0) })
      fireEvent.pointerMove(scroller, { pointerId: 1, ...pt(1, 1) })
      fireEvent.pointerUp(scroller, { pointerId: 1 })
    })
    const spy = vi.spyOn(window, "getSelection").mockReturnValue({ isCollapsed: false } as Selection)
    try {
      const clipboardData = { setData: vi.fn() }
      act(() => {
        fireEvent.copy(scroller, { clipboardData })
      })
      expect(clipboardData.setData).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
    // 原生选区 collapsed（默认）：恢复拦截
    const clipboardData2 = { setData: vi.fn() }
    act(() => {
      fireEvent.copy(scroller, { clipboardData: clipboardData2 })
    })
    expect(clipboardData2.setData).toHaveBeenCalledWith("text/plain", "1\t甲\n2\t乙")
  })
})
