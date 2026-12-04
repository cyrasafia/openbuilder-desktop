# 文件 Tab CSV 表格预览 — 设计文档

> 目标：文件 Tab 打开 `.csv` / `.tsv` 文件时默认渲染表格预览（RFC 4180 解析 + 行虚拟滚动），工具条「预览 / 源码」二态与 markdown/html 同 idiom；源码态走既有 CodeView。非 CSV 文件行为不变。
>
> 参考先例（AGENTS.md 约定先行检索）：`../openbuilder` 全量 docs 检索无 CSV 预览先例（`download_policy.dart` 仅把 `.csv`/`.tsv` 列为文本类下载扩展——无移动端可借鉴，桌面端新设计）；本仓库 `design-markdown-preview.md` / `design-html-preview.md`（previewable 二态骨架：默认预览态 + 工具条分段 + 模式按路径记忆 + 源码态 CM 搜索 + html 预览态不注册查找的先例）、`design-image-preview.md`（扩展名分发、渲染参数与内容实况不符时兜底）、`design-tab-state-memory.md` §2.2（fileViewStates 模式/偏移记忆）。

## 1. 问题

`.csv` 文件目前与普通文本同路：`languageForPath` 无 csv 映射（`cm-lang.ts`），落 CodeMirror 纯文本无高亮。数据类文件（agent 数据分析的高频产出）列不对齐、引号字段与长字段不可读，几千行即难以浏览。

PRINCIPLES 功能取向 #3（非纯编码 → 各种文件格式平权）：CSV 是「观察」面的正当格式，与 markdown/图片/PDF/HTML 预览同类。

## 2. 设计

### 2.1 分发（`src/shared/file-kind.ts`）

- `isCsvPath`：`.csv` / `.tsv`，与 `isImagePath` 同规则（basename 最后一个**非前导**点的后缀、大小写不敏感、点文件不命中）。落 shared 层单一来源（文件 Tab 分发共用判定惯例）。
- `csvDefaultDelimiter`：`.tsv` → `\t`；`.csv` → `,`（解析器再按首行计数嗅探覆写，见 §2.2）。
- 分发只按扩展名，不嗅探内容（与 md/html 同哲学）；内容实况兜底交给既有分支链——CSV 含 NUL 被嗅探为二进制时走 previewable+binary 占位分支（复用 md/html 同款，零新代码）。
- `previewable = isMarkdown || isHtml || isCsv`：默认预览态 + 工具条「预览 / 源码」分段 + 模式按路径记忆（`fileViewStates`）自动获得。

### 2.2 解析（`csv-parse.ts`，纯函数模块）

手写 RFC 4180 状态机，**零新增依赖**（papaparse ~45KB 不值：本解析面只有 ~80 行，项目同类先例——html-preview 注入扫描器、markdown-frontmatter 拆分——均为手写小纯函数）。

- `parseCsv(content, defaultDelimiter): { rows: string[][]; truncated: boolean }`：
  - BOM 剥离（`\uFEFF`）；记录分隔 `\r\n` / `\n` / `\r` 三态；引号字段（仅字段首字符开引号）、`""` 转义、字段内逗号/分隔符/换行；闭引号后的字面字符并入字段（宽松口径，与主流解析器一致）；字段中间的 `"` 按字面。
  - 空行跳过（`""` 引号空字段行保留——有引号即有语义）；末尾换行不产空记录。
  - **行上限 `CSV_PREVIEW_MAX_ROWS = 100_000`**（含表头行）：解析停在完整记录边界，`truncated` 置位。虚拟滚动渲染成本有界，成本大头在解析——上限同时防解析阻塞（100k 行 × 宽行的畸形输入由文件加载自身 30s 超时兜底）。
  - 分隔符嗅探 `detectCsvDelimiter(content, fallback)`：首行（首个记录分隔前）计数候选 `,` `;` `\t`，取最大者；全零或并列 → fallback。欧洲 Excel 导出的分号 CSV 因此可用（逗号 0 < 分号 N → 分号）。首行含引号内逗号时计数有偏差——嗅探是启发式，误差仅影响分隔符选择，不引入解析错误。
- `csvColumnWidths(rows, maxSample=100): number[]`：按前 100 行采样估算列宽——每字符宽 latin/digit ≈8px、CJK/全角 ≈14px（2026-12-03 修订，见 §7），clamp `[64, 360]`。**列宽确定性**：虚拟滚动下窗口行进出，auto 布局会让列宽逐帧跳动——宽度一次算定，全表统一。
- ragged 行（字段数 ≠ 表头）：按各行实际长度渲染，宽度表取并集（表头 ∪ 采样最大列数），缺列空缺、多列用缺省宽度。

### 2.3 表格渲染（`csv-table.tsx`）：手写行虚拟滚动

无虚拟滚动依赖（tanstack-virtual 等均未引入），行窗口化 ~50 行可控，不为此引依赖（Keep Lean；openchamber 的 TanStack Virtual 是全列表复杂场景的选型，固定行高单轴窗口用不到其 API 面）。

- **常量**：行高 `CSV_ROW_H = 30`（镜像 token `--row-list: 30px`——CSS 侧用 `var(--row-list)`，tokens 是唯一权威，改 token 须同步 TS 常量）；overscan 8 行；表头同行高。
- **窗口纯函数** `csvVisibleRange(scrollTop, viewHeight, rowCount): { first, count }`——独立导出可单测（jsdom 无布局）；组件按 `useState(scrollTop)` + ResizeObserver 测高驱动。
- **结构**：
  ```
  .file-view.csv-view        外层：padding 0 / overflow hidden（同 .html-view——内容自管滚动）
  └ .csv-view（组件根，flex column）
    ├ .csv-scroll             双轴滚动容器（overflow:auto；overflow-anchor:none 防御性对齐 .file-view）
    │ └ .csv-inner            显式宽度 = 列宽和；position:relative
    │   ├ .csv-head           position:sticky top:0——纵向滚动钉顶、横向随表滚
    │   └ .csv-body           height = rowCount×ROW_H（撑起滚动范围）
    │     └ .csv-row（窗口行，absolute top = idx×ROW_H，仅渲染 first..first+count）
    └ .csv-foot               状态条：{rows} 行 × {cols} 列 + 截断提示
  ```
- **滚动恢复/捕获同 CodeView 契约**（组件自管滚动，外层 `fileScrollRef` 不消费）：`initialScrollTop` prop 挂载 layout effect 一次性应用（纯 DOM 同步布局，无需 CM 的 rAF 等待）；`onScrollTop` 上报 → FileView 落 `fileViewStates`（写入不 emit）。既有恢复 effect 对 CSV 预览态是 no-op（外层 overflow hidden 不滚，设值无害后清标记）——与 html iframe「条目记容器值（恒 0）、恢复 no-op」同类已知限制；模式切换归零语义不变（§2.2 既有）。
- **单元格**：块级 + `line-height` 对齐行高，`white-space: nowrap` + ellipsis + `title` 悬浮看全值；mono 字体（`--font-mono`/`--text-mono`）；**框线**：列分隔线（末列不豁免——末列 border-right 兼任表格右缘竖线）+ 行间横线（均 1px `outline-variant`，画在单元格 30px band 内——border-box 不改 `top=idx×ROW_H` 窗口几何；行间线与右缘竖线为 2026-12-03 用户反馈增补）。
- **列渲染封顶 `CSV_PREVIEW_MAX_COLS = 1_000`**（评审增补）：行虚拟滚动只窗口化行、列不窗口化——表头与窗口行按此上限封顶渲染，畸形宽记录（一行数万分隔符）不致 DOM 爆炸；解析不做列截断（数据保真），宽度数组/`.csv-inner` 总宽同受此约束（超出列不渲染）。
- **斑马纹不做**：虚拟窗口行进出，`nth-child` 奇偶随滚动变化会跳变——固定行底色 + 列分隔线承担可读性。
- **首行 = 表头**（数据文件通行约定，RFC 4180 不定义表头——纯预览约定）；表头行计入行上限与「行 × 列」计数的行数从数据行起算（总行 −1）。
- **行号列（2026-12-03 增补，用户诉求——修订 §3 原「不做」决策）**：行首 `.csv-gutter` 显示**数据行序号**（1 起，Excel/GitHub 惯例——用户反馈修订原「文件行号」口径：文件行起于 2 与惯例预期不符）。原「数据行序 ≠ 文件行号有误导」的顾虑由**悬浮 title 保留文件行号**化解（`startLines` 平行数组，解析器照常产出——「第 N 行 · 文件第 M 行」，空行跳过/引号跨行仍可溯源文件位置）。sticky-left 常驻（横向滚动行长数据时行号不丢，同 cm-gutters 先例：sticky 层 + 不透明底）+ `user-select: none`（复制不夹带行号）；角头为空表头单元格（title「行号」）；列宽按最大行号位数自适应（mono 数字 8px/字 + 18，min 44——7px 低估会让右对齐起点溢出被硬裁）；层级：`.csv-row` 自建 stacking context（z0）关住行内 gutter z1，表头 z1 恒在其上（纵向滚动行从表头下穿过）。
- **解析/宽度 memo**：`useMemo([content, defaultDelimiter])`——SSE emit 高频重渲染不重复付出 O(内容) 解析（同 htmlDoc/imageSrc 决策）。
- **区域选择与复制（2026-12-04 增补，用户诉求）**：连续 n 行 × m 列的矩形选区，交互两路——**拖拽**（pointerdown 设锚，pointer capture 到 `.csv-scroll`，pointermove 逐帧按**几何命中**更新焦点）与 **shift+点击**（焦点 = 命中格，锚不变）。几何命中 = 容器 rect + scrollTop/Left + 行高/列宽前缀和（纯推算，不读 event target——虚拟窗口行进出与 capture retarget 下 DOM 命中不可靠）；sticky 表头带（视口 y < 行高）不触发选择，sticky 行号带钳到列 0；行/列均 clamp 到数据界。普通 pointerdown 塌缩为单格新锚。**复制 = document 级 copy 事件拦截**（Ctrl/Cmd+C 与菜单复制同路径，与焦点无关；target 为 input/textarea/contenteditable 时不拦）：TSV（`\t` 列 `\n` 行，Excel/Sheets 粘贴兼容），只含选区数据格——不含行号列与表头；无选区不拦（原生复制照常）。**拖拽边缘自动滚动**（上下左右 24px 带逐帧步进，rAF）：大表拖出可视区的唯一手段，真机行为 jsdom 无布局不测。高亮 `--selection-tint`（与全局 `::selection` 同源）数据格填充 + **选区整体描边覆盖层**（`.csv-sel-box`，内容坐标定位——行高/列宽前缀和，包围整个选区矩形；pointer-events none 不挡格点击；无 z-index 依 DOM 序盖行、低于 sticky 表头 z1。用户反馈 2026-12-04：边框应包围选区而非锚点格，锚点格描边方案废弃）；数据格 `user-select: none`——原生文本选择让位区域选择（悬浮 title 看全值不受影响）。**不做**：右键复制菜单/复制按钮、Escape 清除、整行/整列选择（点行号列）、跨截断边界选择、选区跨重挂载持久化、复制成功反馈。
- **列宽手动拖拽（2026-12-03 增补，用户诉求）**：表头单元格右缘 `.csv-resizer` 手柄（9px 命中区骑列分隔线，hover 高亮竖条，视觉沿用 sidebar-resize idiom；touch-action none 防触屏误判滚动；不设 z-index——横向滚动滑入 sticky 角头之下，角头恒可见）。拖拽与 panel-resize.tsx 同构：pointer capture 逐帧调宽，按下记**起点 state 宽 + 位移**计算（宽度本就是受控 state，不读实时 rect，无反馈回路）；`pointerId` 校验拒绝第二指串扰（触屏双指：异 pointer 的 move 不驱动、up 不终结——重入守卫只挡 down）；`up/cancel/卸载` 清拖拽态。手动宽 clamp `[64, 1600]`：下限对齐估算下限；**上限放宽是本功能价值**——估算 360 封顶下超长字段必然 ellipsis，手动放宽才能看全（§2.3 截断语义的交互侧补救），1600 防千列表把 inner 总宽拖飞。**双击手柄复位**该列估算宽（Excel autofit 惯例）。状态 = 组件内 `manual: Map<列索引, px>`，生效宽 = manual ?? 估算 ?? 64：**不落盘**（fileViewStates 不扩，Keep Lean——切预览/源码、关 Tab 重开回估算宽，与「模式切换滚动归零」语义一致）；file watch 刷新重算估算后 override **按列索引保留**。拖拽中复用 `:root.resizing` 类（panel 拖拽既有）并扩展 `user-select: none`（拖过单元格不拉出选区）。手柄 title 提示双语义（i18n `csvColResize`「拖动调宽 · 双击复位」）。已知边界：列不窗口化（§2.3 既有口径），千列畸形表拖拽逐帧 reconcile 全窗口行——真机卡顿再议 Row memo，不预支。

### 2.4 FileView 集成（workspace.tsx）

- `previewable` 纳入 isCsv 后，容器类三分：`isHtml → html-view / isCsv → csv-view / 其余 → code-view`（源码态 CodeView 同用 csv-view 容器——CM 内滚自管，同 html 先例）。
- 预览态子分支：`mode === "preview" && isCsv` → `<CsvTableView content defaultDelimiter initialScrollTop onScrollTop />`；`revealLine` 强制源码跳行、错误/加载态呈现、工具条分段、模式记忆均经 previewable 骨架自动获得（`revealLine` 对 CSV = 源码行锚定，语义成立——CSV 是行文本）。
- **查找边界**：预览态不注册 Ctrl+F（`useFindRequester` 注册条件 `isMarkdown || codeViewLive` 天然排除 CSV 预览态）——虚拟窗口 DOM 不含未渲染行，DOM 扫描搜索语义错误（同 html 沙箱 iframe 不注册的先例）；源码态 CM 搜索照常（codeViewLive 命中）。CSV 预览态 Ctrl+F 放行无动作。
- **file watch 刷新**：内容重拉 → `cached.content` 变化 → 解析 memo 重算 → 表格刷新，自动获得，无新代码。
- `openSessionFile`/文件树单击无改动（HTML 分派之外一律 `openFileTab` → FileView 分发）。

### 2.5 视图状态记忆

沿用 `fileViewStates`（design-tab-state-memory §2.2）：模式（预览/源码）按路径记忆、切走再回恢复、关 Tab 清——previewable 骨架既有语义零改动。偏移语义见 §2.3（预览态偏移由组件自管捕获/恢复）。

## 3. 不做的事

| 项 | 原因 |
|---|---|
| 编辑/保存/单元格写回 | 文件 Tab 是浏览语义（design-code-view 同决策） |
| ~~行号列~~ 已做（2026-12-03 增补） | 用户诉求；原「数据行序 ≠ 文件行号有误导」的顾虑由悬浮 title 保留文件行号化解（展示口径 = 数据行序号，见 §2.3） |
| 斑马纹 | 虚拟窗口行进出致奇偶跳变（§2.3） |
| 预览态页内查找（Ctrl+F） | 虚拟 DOM 不全，DOM 扫描语义错误（§2.4）；源码态有 CM 搜索兜底 |
| 区域选择跨内容刷新持久化 | file watch 刷新按坐标保留选区（高亮/复制共用 selRect，Excel 语义自洽）；行移位后选区覆盖新内容、行数变少复制出空格为已知边界，非缺陷 |
| CSV→类型推断/数字右对齐/列排序/筛选 | 电子表格软件的舒适区（PRINCIPLES 原则二不做大而全）；「读」的诉求由表格呈现满足，分析诉求走外部软件 |
| 大文件门限降级（源码/表格切换限制） | 行上限 + 虚拟滚动已界定成本；源码态 CM 对大文本的既有取舍见 design-file-load-streaming §6 |
| `.psv`/`.tab` 等冷门扩展 | 无诉求不加集合；`.tsv` 是通行变体（openbuilder 文本扩展集含 csv/tsv） |
| 分隔符嗅探的引号感知 | 嗅探是启发式（§2.2），误差仅影响分隔符选择；严格引号解析在解析器本体 |

## 4. 涉及文件

| 文件 | 变更 |
|---|---|
| `src/shared/file-kind.ts` | `isCsvPath` + `csvDefaultDelimiter`（§2.1） |
| `src/renderer/src/components/csv-parse.ts` | 新：`parseCsv` / `detectCsvDelimiter` / `csvColumnWidths` / `CSV_PREVIEW_MAX_ROWS` / `CSV_PREVIEW_MAX_COLS`（§2.2） |
| `src/renderer/src/components/csv-table.tsx` | 新：`CsvTableView` + `csvVisibleRange` + `CSV_ROW_H`（§2.3，含行号列 sticky-left、列宽拖拽手柄、区域选择与复制） |
| `src/renderer/src/components/workspace.tsx` | previewable 纳入 isCsv、容器类三分、预览态 CsvTableView 子分支（§2.4） |
| `src/renderer/src/i18n/index.ts` | `csvRowsMeta` / `csvTruncated` / `csvRowNo` / `csvRowTitle` / `csvColResize`（zh + en） |
| `src/renderer/src/styles/app.css` | `.file-view.csv-view` / `.csv-scroll` / `.csv-inner` / `.csv-head` / `.csv-row` / `.csv-cell` / `.csv-gutter` / `.csv-resizer` / `.csv-sel` / `.csv-sel-anchor` / `.csv-foot` |
| `src/renderer/src/components/csv-parse.test.ts` | 新：RFC 4180 用例（引号/转义/嵌入换行/CRLF/BOM/空行/截断/嗅探/列宽） |
| `src/renderer/src/components/csv-table.test.tsx` | 新：窗口纯函数 + 渲染冒烟（表头/窗口行/状态条/截断提示/滚动上报）+ 列宽拖拽（跟随/clamp/双击复位/刷新保留）+ 区域选择（拖拽/shift/塌缩/表头带排空/copy TSV/多指/sticky 行号带/原生选区放行） |
| `src/renderer/src/components/file-view.test.tsx` | CSV 分发（默认预览态表格 / 二态切换 / tsv 分隔符 / 分段显隐） |
| `docs/spec/spec-v0.5.md` | v0.5.10 条目（版本范围同步） |

## 5. 验收

- 打开 `.csv`：默认表格预览——首行为 sticky 表头，行虚拟滚动（窗口行数有界，滚动流畅），单元格 ellipsis + title 全值；底部状态条「N 行 × M 列」；
- 表头右缘拖拽调宽：表头/数据格/总宽实时跟随，clamp [64, 1600]（360 估算封顶的超长字段拖宽后可完整显示）；双击手柄复位估算宽；file watch 内容刷新后手动列宽按列索引保留；
- 区域选择：拖拽/shift+点击出矩形选区（行号列与表头不参与），高亮清晰；Ctrl+C 复制为 TSV（粘贴进电子表格分列分行为正确网格）；普通点击塌缩为新锚；拖拽出可视区边缘自动滚动；
- 超 100,000 行：解析停在完整记录边界，状态条显示截断提示；
- 分号分隔（欧洲 Excel）CSV 经首行嗅探正确分列；`.tsv` 按 Tab 分列；
- 工具条「预览 / 源码」二态：源码态为 CodeMirror 纯文本（行号 + Ctrl+F 搜索）；预览态 Ctrl+F 放行无动作；模式按路径记忆、切 Tab 往返恢复；
- CSV 内容含 NUL → 二进制占位（同 md/html）；`revealLine` 跳入 → 源码态滚到行；
- agent 改文件（file watch）→ 表格自动刷新；
- 非 CSV 文件行为不变；`npm run test` / `npm run typecheck` 全绿。

## 6. 评审记录（2026-12-03）

reviewer 只读评审一轮：**无阻塞**，设计承诺逐条核对落地（RFC 4180 各分支推演正确；截断边界三形态推演无误且有测试；previewable 骨架复用使二进制占位/revealLine/Ctrl+F 排除自动成立；窗口公式与 DOM 结构严格一致——`box-sizing: border-box` 全局重置使表头 height 含边框恰等于 `CSV_ROW_H`）。非阻塞意见四项，全部采纳修订：

1. **列数无上限的 DOM 爆炸盲点**（non-blocking）→ 增 `CSV_PREVIEW_MAX_COLS = 1_000` 渲染封顶（表头/窗口行/宽度数组/inner 总宽同受约束；解析不截断保数据保真，§2.3）；
2. `CSV_COL_PAD` 与 CSS 实际 padding 不符（注释 24 vs 实际 16+1）→ 修正为 17 并注明构成与方向语义（略宽安全、略窄提前 ellipsis）；
3. 行高 30px 三处硬编码 → CSS 侧改 `var(--row-list)`（tokens 唯一权威），TS 常量注明镜像关系；
4. file-view 用例名超出断言范围 → 补预览态 `.csv-scroll` 滚动接线断言（`onScrollTop` → `setFileViewState`），用例名与断言对齐。

「截断后不再扫描余量」的早退是纯性能属性（输出断言观察不到），评审确认靠 review 把关即可，不强求回归测试锚定。vitest 1670/1670、typecheck 双侧、build 全绿。

## 7. 修订记录

- **2026-12-03 行号列增补**（用户诉求，修订 §3 原「不做」决策）：解析器产出 `startLines`（记录起始文件行号，含引号字段内换行 CRLF 单行计数、空行跳过口径），行首 `.csv-gutter` 渲染文件行号——与源码态 CodeMirror 行号严格一致，可交叉定位；sticky-left 常驻 + `user-select: none`；角头空表头单元格带口径 title；列宽按最大行号位数自适应（min 44）。i18n 增 `csvLineNumber`。
- **2026-12-03 行号列评审修订**（reviewer 一轮，解析逻辑推演无错，两项 major 修订）：① `.csv-row` 增 `z-index: 0` 自建 stacking context——原 gutter z1 逃逸出行容器（absolute 行无 stacking context）与表头 z1 同层竞争，DOM 序在后的行 gutter 纵向滚动时会盖在 sticky 表头上；② gutter 列宽单字 7px→8px（mono 数字 advance ≈7.8px，低估致 ≥4 位行号右对齐起点溢出被硬裁），公式改 `digits×8+18`，补宽度自适应用例锚定。待确认项：真机滚动一眼确认表头角区无行号残影（CSS 推演已给机制与修法，dev 起来顺手看）。vitest 1680/1680、typecheck 双侧全绿。
- **2026-12-03 行间框线增补**（用户真机反馈「缺少框线」，表头正常 = 层级修复已实证）：数据单元格（含行号 gutter）补 `border-bottom` 1px `outline-variant`，与列分隔线成完整网格；border 画在 30px band 内（border-box），虚拟化窗口几何不变；角头不带行线（表头已有底线）。
- **2026-12-03 角头底线修复**（同日二轮真机反馈）：行号角头缺下分隔线——根因是角头是唯一**不透明底**的表头单元格，而表头格高 30px 溢出 `.csv-head` 内容区 1px（30px 含 1px 底线），子内容绘制在父边框之上，不透明底把表头行的 border-bottom 盖住（其余表头格透明底透出该线故无感）。修复 = 角头自绘 `border-bottom` 对齐。
- **2026-12-03 右缘竖线增补**（同日三轮真机反馈）：删 `.csv-*:last-child` 的 border-right 豁免——末列 border-right 兼任表格右缘竖线（每行总宽恒等，右缘线逐行连续）。
- **2026-12-03 行号口径修订**（用户反馈「从 2 开始」）：gutter 由文件行号改为**数据行序号**（1 起，Excel/GitHub 惯例）；文件行号退到悬浮 title（`第 N 行 · 文件第 M 行`，startLines 解析产出不变）——溯源能力保留，展示口径回归惯例。gutterW 改按数据行数位数计。i18n：`csvLineNumber` → `csvRowNo`（角头）+ `csvRowTitle`（格子 title）。
- **2026-12-03 列宽截断修复**（用户反馈「列宽不准、内容经常截断」）：`charWidth` latin 档 7px→8px、CJK 档 13px→14px。根因：mono 实测 advance ≈7.8px（0.6em @13px），原 7px 逐字符低估累计（30 字符短 24px）→ ellipsis 截断；与行号列评审修订②同坑（当时 gutter 已改 8px/字，数据列未同步）。放大器：全局 border-box 下内容区 = 列宽 − pad 17，估算与渲染**零容差**，偏窄即截断。CJK 13px 对 Noto Sans CJK（1em）精确但零余量，+1px 保险。两档只向上取整不向下（方向安全：估宽偏宽只多留白，偏窄即截断）。补 latin 40 字符 = 337 不封顶用例锚定（原 7px/字估 297 < 真实 312，正是截断复现口径）。360 封顶维持设计口径：超长字段依旧 ellipsis + 悬浮 title 看全文。
- **2026-12-03 列宽拖拽增补**（用户诉求）：表头右缘 `.csv-resizer` 手柄拖拽调宽（panel-resize.tsx 同构 pointer capture；宽度受控，按下记起点 state 宽 + 位移，不读实时 rect），clamp `[64, 1600]`——上限放宽是 360 估算封顶截断的**交互侧补救**（估算口径仍是全自动路径的基准）；双击复位估算宽（Excel autofit 惯例）。状态 = 组件内 `manual: Map<列索引, px>`，生效宽 = manual ?? 估算 ?? 64，不落盘（切模式/关 Tab 回估算宽，同「模式切换滚动归零」语义）；file watch 刷新按列索引保留。`:root.resizing` 扩展 `user-select: none`（panel/CSV 拖拽共用）。i18n 增 `csvColResize`。见 §2.3。
- **2026-12-03 列宽拖拽评审修订**（reviewer 一轮，无阻塞，三项非阻塞采纳）：① minor——drag ref 增 `pointerId` 并在 move/up 校验一致，拒第二指串扰（触屏双指：异指 move 驱动 / up 提前终结；重入守卫只挡 down；panel-resize 同类暴露属既有，本次不扩散），补双指用例；② nit——补「拖拽中卸载 resizing 类不残留」用例（useEffect 兜底为独立分支）；③ nit——手柄数用例改真 ragged 行（数据 3 列 > 表头 2 列，手柄仍只随表头）。nit「零视觉变化 move 写入同值 override」采纳评审意见不修：影响小且双击复位自愈。
- **2026-12-04 区域选择与复制增补**（用户诉求）：矩形选区 n 行 × m 列——拖拽（几何命中，capture 到滚动容器）+ shift+点击延展；复制走 document 级 copy 拦截出 TSV（不含行号/表头）；高亮 `--selection-tint` + 锚点描边；数据格 `user-select: none`；拖拽边缘自动滚动（rAF）。见 §2.3。
- **2026-12-04 区域选择评审修订**（reviewer 一轮，无阻塞；真机初验「无法点击选中」= dev 进程陈旧未含新代码，重启 dev.sh 后功能正常，非代码缺陷）：① minor——sticky 行号带钳列改**视口带**判定（`vpX < gutterW` → 列 0）：原内容坐标判定在横向滚动后让被行号盖住的列进选区并被复制，补 scrollLeft stub 用例锚定；② minor——copy 拦截加原生文本选区放行门（`getSelection()` 非 collapsed 不拦）：选区存在期间组件外文本（状态条/设置弹窗）划选复制不被 TSV 劫持，补 mock 用例；③ nit——重入守卫提前到 setSel 前（列宽拖拽先例对称）；④ nit——不做清单补「跨内容刷新持久化」边界；⑤ nit——§4 涉及文件表反映本次增补。
- **2026-12-04 选区描边改整体覆盖层**（用户真机反馈：边框保留在锚点格上，预期包围整个选区）：锚点格 `box-shadow` 描边废弃，改 `.csv-sel-box` 绝对定位覆盖层——内容坐标（行高/列宽前缀和）定位，包围整个选区矩形；随内容滚动、与行虚拟化窗口无关；pointer-events none 不挡格点击与拖拽。测试锚点断言改覆盖层几何断言（left/top/width/height）。
