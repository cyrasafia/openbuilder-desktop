# 文件内容缓存复用：条件重拉 + 解析缓存（design-file-cache-revalidate）

日期：2026-12-04。状态：已实施。

## 1. 问题与实测

用户反馈：大文件（案例 `/home/cyrasafia/projects/数据分析/analyze/funnel_export/.../messages.csv`，
41,774,132 字节 / 400,464 行 / UTF-8 带 BOM）**首次加载可接受，但每次切 Tab、切工作区
都要重新加载**。2026-12-04 现状调查（三问三答）：

1. **有内存缓存**（`fileContents`），切 Tab（不关）不清；但 FileView 挂载 effect 无条件
   触发「激活即重拉」（workspace.tsx，design-layout §5 决策）——缓存只用来「重拉在途
   静默显示旧内容」。**切工作区/项目**经 `resetFileTree()` 把 `fileContents` 整个
   clear——切回全量重来。
2. 清除时机 = 切作用域（resetFileTree，8 个调用点）+ 重连换代回滚；**关 Tab 不清**。
   重拉触发 = 激活即重拉（挂载必发）+ file watch（tab 打开期间——非激活——监听武装，
   agent 改文件去抖重拉）。
3. 瓶颈不在下载，在**主线程解析**。分段实测（同机回环，server 15120）：

   | 环节 | 耗时 | 占比 |
   |---|---|---|
   | 完整 GET 41.7MB ×3 | 60–120ms | ~10% |
   | Range 0–256KB（206 实证） | 3–4ms | — |
   | TextDecoder 解码 | ~43ms | ~5% |
   | **parseCsv（40 万行，截 10 万上限）** | **573–1007ms** | **~85%** |
   | csvColumnWidths / 表格渲染（虚拟化） | ~0ms | — |

   结论：**Range 分批下载不对症**（下载占一成）；感知的「切换慢」= 每次切回的主线程
   解析阻塞 ~0.6–1s。且 `fileContents` 只存字符串，CSV 解析结果挂在组件 `useMemo`——
   重挂载必重解析，缓存命中也躲不掉。

## 2. 方案（范围裁定：解析缓存 + 条件重拉两项；用户 2026-12-04 选定「1+2」）

### 2.1 契约依据

v2.4.1 pin `/api/fs/read/*` 描述明载 **single-range HTTP Range + ETag +
Last-Modified + 304 Not Modified** 支持；活体实测（2026-12-04，curl）：响应头
`etag: W/"…"` / `accept-ranges: bytes` 在场，`Range: bytes=0-N` 返回 206。条件重拉
因此是纯客户端改动，零 server 依赖。

### 2.2 rest-client：304 短路 + etag 捕获

- `FileContentData` 增 `etag?: string`（server 响应头原样透传，含 `W/` 前缀与引号）。
- `readFileContent` opts 增 `ifNoneMatch?: string`：发送 `If-None-Match` 请求头；
  响应 304 → 返回 `{ notModified: true }`（新导出形状 `FileContentNotModified`），
  调用方保留缓存条目。返回类型放宽为 `FileContentData | FileContentNotModified`。
- `fetchResponse` 增 `allow304` 选项：304 非错误（`res.ok === false` 的既有语义下
  显式放行），不动全局错误分类。
- etag 在全部返回点（流式 text / 图片 binary / 非图片 cancel / 兜底 buffered）统一
  附带——watch 重拉（doFileReload）路径也更新 etag，后续激活重拉才能继续走 304。

### 2.3 store：激活重拉改条件请求

- 缓存条目增 `etag`。`doLoadFileContent`：存在非 error 且带 etag 的缓存条目 →
  带 `If-None-Match` 重拉（新鲜度语义不变——仍是挂载即校验）。
- **304 落地**：缓存条目原样落回（loading 覆写清、进度清走既有 finally）——content
  字符串引用不变 → 解析缓存（§2.4）继续命中，切 Tab 回到即时渲染；图片视图记忆
  （imageViewStates）不动；armFileWatch 照常（条目重建 FileContentData 传入，幂等
  续期/重启语义不变——watch 失效兜底链路完整保留）。
- **200 落地**：既有路径不变（entry 替换 + 新 etag），内容真变化的判定、图片记忆作废
  均不动。singleflight / 换代守卫 / 回滚语义全部原样（304 分支同样过 `client !== client`
  守卫后落回 prev）。

### 2.4 CSV 解析缓存（组件层，按内容引用自失效）

- `csv-table.tsx` 模块级 `Map<cacheKey, {content, delimiter, parsed}>`，LRU 上限
  3（大文件解析产物 10 万行 rows 数组数十 MB，防多文件驻留失控）。CsvTableView 增
  `cacheKey?: string` prop（FileView 传 absolutePath）。
- **命中条件 = content 字符串引用相等 + 分隔符相同**：store 条目在内容未变时
  （304 / 无重拉）保持同一字符串对象；内容一变（重拉 200 落地替换 entry）引用即断，
  **缓存自失效，无需显式失效钩子**。`useMemo` 命中分支直接返回旧 rows——切 Tab
  重挂载零解析。
- 不设 cacheKey（如测试直挂组件）= 行为同旧，永远重新解析。

### 2.5 不做的事（本次裁定，防止将来重提）

| 项 | 原因 |
|---|---|
| Range 分批下载 | 下载仅占 ~10%（60–120ms / 41.7MB 本机回环），非瓶颈；分块状态机（首块渲染+续传拼接）复杂度不成比例 |
| Web Worker 解析 | 首开 ~0.6s 阻塞仍在（用户裁定可接受）；22M 字符串 postMessage 有结构化克隆成本，收益/复杂度暂不合算——真再痛点另立设计 |
| 切作用域保留 fileContents | 内存驻留（解码串 42MB + rows 数组再翻倍/文件）需配上限与逐出策略，涉及语义取舍，本次不做（缓存清空后切回 = 首开路径，可接受） |
| file watch 重拉走 304 | watch 事件本身即「已变化」信号，304 无从命中；etags 照常更新即可 |

## 3. 语义与不变量

- **激活即校验保留**：切 Tab 重挂载仍发请求（新鲜度兜底语义不变），未变时为
  304 空往返（本机 ~2ms 级）；已变时全量 200 + 重解析，行为同旧。
- **FileContentData 契约向后兼容**：`etag` 可选；`FileContentNotModified` 仅出现在
  显式传 `ifNoneMatch` 的调用（不传则不可能 304——server 只对带条件的请求回 304）。
- 首开（无条目 / error 条目 / 条目无 etag——旧数据或 buffered 兜底之外的异常）走
  全量拉取，行为同旧；etag 随首次落地就位，之后切 Tab 即享 304。
- 解析缓存只加速「相同内容重复挂载」，不改变任何解析语义（RFC 4180 口径、10 万行
  截断、列宽估算全部不变）；截断上限 100,000 行不变（本例 40 万行仍截断提示）。

## 4. 测试

- rest-client：If-None-Match 头透传；304 → `{notModified:true}`；200 → etag 附带
  （流式 text 与 buffered 兜底两路径各一条，兜底用 body null 的 200 响应构造）。
  既有流式用例全绿。
- app-store：带 etag 条目的激活重拉 → 请求带 If-None-Match；304 → 条目引用原样
  （同对象断言）、watch 照常武装；200 → etag 更新、内容真变化判定不变；无 etag
  条目 → 不带 If-None-Match（全量同旧）；监听重拉 304 → 条目与序号都不动。
- csv-table：同 cacheKey + 同 content 重复挂载 parseCsv 只跑一次（parseCsv 经
  vi.mock 包装真实实现计数）；内容变 → 重解析；无 cacheKey → 行为同旧；LRU
  上限逐出后重挂载重新解析。既有 7 条列宽拖拽用例不受影响。

## 5. 评审记录（2026-12-04）

reviewer 只读评审一轮：**无阻塞**。评审过程含 pin server 304 契约活体复验
（200 带 etag → If-None-Match 重放 → 304 + etag 回显，43.7MB 全量 125ms——
§2.1 契约依据由「pin 描述 + 206」升级为「304 往返实证」）。非阻塞四项全部采纳：

1. **minor（竞态）**：doLoadFileContent 304 落地缺条目身份守卫——激活条件重拉
   在途期间 watch 重拉 200 可能已替换条目（`fileLoadInflight`/`fileReloadInflight`
   两套独立并发交错），迟到 304 盲覆写会让陈旧内容复活。修复 = set 前镜像
   rollback 身份守卫（`get(absolutePath) !== entry` → 丢弃回执）；
2. **minor（文档）**：§4 测试清单声称 buffered 兜底 etag 已测而实际未覆盖 →
   补 body null 的 200 响应用例（`{...fc, etag}` 包装路径实测）；
3. **nit**：304 分支 `prevUsable!` 非空断言的成立前提在协议层（RFC 9110 禁止
   无条件请求回 304）→ 改本地显式判断 `if (!prevUsable || …) return rollback()`，
   不信任对端合规；
4. **nit**：`entryToFc` 注释「fileWatchRefreshable 只看 type/mimeType」失实
   （实际只读 type 与路径扩展）→ 注释订正。

已核对无误（评审确认）：304 分支守卫顺序与换代回滚交互、doFileReload 304 no-op
副作用面（inflight 释放/dirty 重排在 finally）、解析缓存自失效链闭合（TextDecoder/
btoa 每次重建字符串，无 interning）、LRU 实现与用例次数推演、StrictMode 双挂载
行为、allow304 影响面仅 readFileContent 一处、etag W/ 前缀原样透传（活体往返）。
