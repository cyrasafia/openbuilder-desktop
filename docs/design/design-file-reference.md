# 文件引用（@ / 右键 / 拖拽）— 设计文档

> **v2 迁移注记（2026-09-29，M6b）**：搜索端点换 `GET /api/fs/find`（deepObject location，返回相对路径数组）；引用随 prompt 发送的 `files` 为 v2 `{uri, name}` 形态。`file://` 绝对 url 契约延续。


> 对应 spec-v0.3 #4。把当前作用域的文件/目录**引用**进消息（`FilePartInput.source`，零字节、server 注入内容）。三入口：输入框 `@` 搜索浮层、文件树右键、文件树拖拽进输入框。
>
> 参考来源（按 AGENTS.md 约定先行检索）：`../openbuilder/docs/docs/design/design-file-reference.md`——引用协议（FilePartInput + FileSource）与全部实测契约（absolute url 必需、mime 占位、source.text 留空、二进制回灌重写、目录注入 entries、发送守卫三处扩展、斜杠命令 parts 同样携带）均移植自该文档，本设计按桌面交互重组并注明差异。检索结论：移动端明确**不做** `@` 文本触发 picker（手机键盘场景），桌面端为用户明确需求——`@` 浮层为桌面新增设计。

## 1. 契约事实（继承移动端实测 + 本轮 openapi 复核）

| 事实 | 来源 |
|---|---|
| `url` 必须 absolute `file://<绝对路径>`：相对/path 缺失会被 server **静默丢弃**（prompt_async 返 204 无 user 消息） | 移动端实测表 |
| `mime` 占位 `text/plain` 即可：server 按 url 读真实内容；文本/目录回灌 mime 不变，二进制按真实类型重写（`fileUrl` 变 `data:…`） | 移动端 3R-B 实测 |
| `source.text` 留空（`{value:"", start:0, end:0}`）：无需在正文插 `@path` 子串 | 移动端实测 |
| 目录引用：server 注入 `<entries>`（Read tool 列目录），`mime` 占位同样接受 | 移动端实测 |
| server 把 file part 翻译成 Read tool 调用注入历史，`source` 原样回灌（渲染分流据此） | opencode 源码 prompt.ts:808+ |
| `GET /find/file?query=&directory=&type=file&limit=`：返回**相对 directory 的路径字符串数组**（absolute 需客户端拼）；`type`/`dirs`/`limit` 可选 | openapi |
| `POST /session/:id/command` body 也收 `parts`（file part 数组）——斜杠命令可携带引用 | openapi 本轮复核（移动端 6R-C 同） |

## 2. 模型（renderer）

```ts
export interface FileRef {
  path: string      // 相对 worktree（展示 + source.path；目录尾随 /）
  absolute: string  // 绝对路径（拼 url）
  filename: string
  isDir: boolean
}
```

- store：`fileRefs: Map<string, FileRef[]>`——key = **sessionID（chat composer）或作用域目录（引导页 composer）**，与草稿键位同构（design-compose-draft §2）；`fileRefsFor / addFileRef（按 absolute 去重）/ removeFileRef / clearFileRefs`。纯内存不持久化（同草稿 D1）
- `fileRefToFilePart(ref)`（app-store 导出纯函数）：`{type:"file", mime:"text/plain", url:file://absolute, filename, source:{type:"file", path, text:{value:"",start:0,end:0}}}`
- 清理挂点（与草稿/视图状态同点）：`closeTab` chat 分支 + `cleanupSessionState`；目录卸载（closeProject/closeGlobalDirectory/removeWorkspace，随 guideDrafts）；`teardownConnection` 全清；**发送成功即清**（失败保留供重发，移动端 6R-A 模式）

## 3. 三入口

### 3.1 `@` 搜索浮层（chat + 引导页 composer 共用组件 `FileRefPicker`）

- 触发：textarea onChange/onKeyUp 提取光标所在 `@词`——纯函数 `atMentionQuery(text, caretIndex)`：从光标向前找最近空白，前缀 `@` 且非转义（`\@`）→ 返回 query（`@` 后子串）；无 → null
- 查询：`GET /find/file?query=<词>&directory=<作用域目录>&type=file&limit=20`（**仅文件**——`@` 场景目录歧义不可辨且价值低；目录引用走右键/拖拽）。absolute = `directory + "/" + rel`（rel 以 / 开头时直接用，DR-1）；isDir=false
- 浮层：锚 composer 上方（同 CommandHints 视觉/交互模式）：列表 + ↑↓ 移动、Enter/Tab 选中、Esc 关闭、`isComposing` 守卫；loading/空态
- 选中：**删除 `@query` 文本片段**（textarea 设值 + rAF 光标回退到该位置——受控赋值会把光标甩到末尾）+ `addFileRef`；query 为空时列出前 20（limit 内）供浏览
- 防竞态：debounce 250ms + 请求序号（晚到的响应丢弃）；搜索失败落空态（非永久 loading）
- 键盘语义：浮层打开期间 **Enter/Tab/Esc 属于浮层**——空态/加载中亦消费 Enter（防把含 `@词` 草稿误发出，想发送先 Esc）；光标移动键（无修饰）经 onKeyUp 重检测（Esc 关闭后光标移回 `@词` 内可重开）
- 浮层定位锚 = composer/`guide-composer` 的 `position: relative`（同 CommandHints 契约，缺锚会浮到视口外）

### 3.2 文件树右键「引用到会话」

- `FileContextMenu` 加项（文件/目录均可）：目标路由 = **激活 chat Tab 的 composer 优先**（sessionID 键），否则**引导页 composer**（作用域目录键）——当前激活为非 chat Tab 时引用落在引导页，用户经 Ctrl+T/关 Tab 回引导页可见 chip
- FileNode → FileRef 直映射（path/absolute/name/type）

### 3.3 文件树拖拽进输入框（2026-08-29 修订：实时预览 + 所见即所得；2026-12-08 修订：接收面扩至视图根）

> 初版为"drag-over 高亮 + drop 落位"。左栏项目行拖拽
> （[design-project-drag-reorder.md](design-project-drag-reorder.md)）确立
> **实时预览 + 所见即所得**模式后同日迁移：拖拽引用悬停 composer 即见将落位的
> 占位 chip，松手落位与预览一致。初版整框 drop-active 高亮废弃（2026-08-31，
> 占位 chip 已是落位指示，整框虚线冗余），落位判定从"松手才知道"变为"悬停即所见"。
>
> **2026-12-08 修订（接收面 = 视图根）**：原接收面仅 composer（输入框），要求
> 拖到输入框附近才能松手；修订后 dragover/drop 接线移到**视图根**（`.chat-view` /
> `.guide-view`）——中间栏会话面（消息流/空白/composer）任意位置松手即引用，
> 占位 chip 悬停预览不变（悬停会话面任意处即见 chip 落位预演）。理由：输入框
> 在视图底部且窄，从右栏文件树拖入的落点判定成本高；视图根接收面与"引用进
> 当前会话"的语义一致（引用条在 composer 顶部，落位目标不变）。约束：①
> composer 自身**不再挂** dragProps——嵌套双挂会让 drop 冒泡双路处理（附件
> ingest 双入库）；接线只在视图根一处；② 专注期视图根不接收（`focusPhase !==
> "off"` 早退，design-focus-mode §6.2——chips 为隐藏面，落位零效果；专注面板
> 自身维持吞掉）；③ Tab 条不在接收面内（会话面之外，且 Tab 拖拽语义独立）。
>
> **2026-12-09 修订二（drop 缺席兜底提交）**：用户实测「拖动后立刻松手不引用，
> 悬停片刻再松手才引用」。根因是平台行为而非接线错误：HTML 规范的拖放处理
> 模型按节拍循环（350ms±200ms，实现随平台而异）更新「当前落点 + 当前拖拽
> 操作」，松手判定用上一拍状态——快速甩入会话面立刻松手时，松手早于下一拍，
> 浏览器按上一拍「当前操作 none」（指针当时还在源区域、无 dragover 被
> preventDefault）判「拖拽失败」收尾，**drop 事件根本不派发**（onDrop 接线再
> 正确也收不到）。修法：`useFileRefInput` 增 `zoneRef`（视图根），挂 **capture
> 级** window dragend 监听（先于 FileRow 的 dragend 清登记，带外负载可读）——
> dragend 携松手坐标，`elementFromPoint` 落点仍在会话面内（zoneRef contains）→
> 按 `draggingFileRef` 补提交。守卫四条：① dragend 的 dropEffect 非 none 跳过
> （drop 正常派发过，重复提交也被 `addFileRef` 按 absolute 去重吸收）；② **源
> 一致性校验**（session-tab-drag-move 同型纵深加固）——登记源 ≠ dragend 源 =
> 源行拖拽中途被卸载（SSE 树刷新 + 文件恰被外部删除）的残留负载（该 dragend
> 派发到 detached 节点不经 window，登记未清），清除不消费；③ 松手在
> `.focus-composer` / `.focus-suppressing` 内不补判（§6.2；closing 相位根类已
> 移除、兜底仍生效——150ms 退出动画窗内完成拖入松手几乎不可达，不为此统一
> 相位谓词）；④ 无坐标/全零坐标不判位。drop 权威提交路径不变。已知边界：
> 悬停会话面内 Esc 原生取消、松手到遮挡视口的外部应用窗口，均与快甩失败同判
> （dropEffect none + 落点仍在面内）——会误提交（chip 可 × 删）；快甩松手是
> 主路径、二者罕见，与 session-tab-drag-move 的 dragend 恒提交取舍同型。
> **覆盖面**：仅引用路（FILEREF_MIME，页内源 dragend 可用）——外部 OS 文件
> 拖入（附件路）无源 dragend 与带外负载，兜底不覆盖，保留平台节拍语义。

- FileRow `draggable`：dragstart `setData("application/x-openbuilder-fileref", JSON.stringify(FileRef))`（自定义 MIME，与 Tab 拖拽同约定，避免文本默认插入）+ **带外登记拖拽负载**（模块级 `setDraggingFileRef(ref)`，dragend 清除）——dragover 阶段浏览器禁读 `dataTransfer.getData`，悬停预览只能取 dragstart 登记的同页副本。跨窗口拖拽（多窗口实例）带外副本不跨 renderer：目标窗口无占位 chip（无任何预览指示），drop 仍正常提交——优雅降级（review 发现）
- 视图根（chat + 引导页）dragover（识别自定义 MIME 才 preventDefault）+ **实时预览**：拖拽引用悬停会话面任意位置即在引用条**末位**渲染**占位 chip**（`.ref-chip.pending`：虚线框 + 降不透明度，无 × 按钮——尚未是真实引用）——所见即所得，drop 落位与预览一致；absolute **已引用时不出占位**（`addFileRef` 按 absolute 去重，提交将是 no-op，占位如实反映"无变化"）；dragover 高频触发：同 absolute 保留旧引用 bail out
- **提交主路径挂 `drop`（2026-12-09 修订二后面内取消经 dragend 兜底亦落位，见上）**：drop 解析 dataTransfer（**权威负载**，字段校验同初版：缺字段/坏 JSON → 丢弃，不产出 file://undefined，带外副本仅用于预览不用于提交）→ `addFileRef`。松手在会话面外仍 = 用户取消，不落位。占位清理：dragleave（真正离开视图根）+ drop + **dragend 兜底**（源元素 dragend 恒触发且冒泡，window 一次性监听）——Esc 原生取消等 dragleave 不可靠路径不残留幽灵 chip

## 4. 发送构造（守卫三处扩展，移植移动端 3R-A/6R-C/6R-D）

- `sendPrompt(sessionID, text, refs?)`：parts = `[text 非空] + refs.map(fileRefToFilePart)`；**空守卫改为 text 与 refs 全空才拒绝**（允许纯引用发送）；乐观消息携带 refs（chip 渲染）
- 斜杠命令分支（ChatView send()）：command 调用 body 同样携带 parts（server 契约 §1）；乐观插入同样带 refs
- 失败：草稿 + refs 保留重发（乐观回滚路径不变）

## 5. 渲染

- **composer 引用条**（`FileRefChips`，chat + 引导页共用）：composer 顶部一行 chip（lucide `FileText`/`Folder` 图标 + 相对 path + × 删除），横向滚动
- **合成 text part 过滤（2026-09-02 修订）**：server 把 file part 翻译成 Read 注入时会向 user 消息塞 `synthetic: true` 的 text part（"Called the Read tool…" + 文件/目录内容；agent 提示、shell/后台任务回执、compaction 续跑同标记）——这些是面向模型的上下文工程，UI 一律不消费。过滤在 **ingestion 层双侧一致**：SSE `message.part.updated`（app-store，同 retry part 消费模式）+ REST 快照入口（`mergeSnapshotIntoMessages`）。纯合成 user 消息（过滤后无任何非空 text / file / subtask）整条不进 `chatEntries`（防空气泡，同 openbuilder `_isEmptyUser`）。**parts:[] 的歧义**（在途 vs 滤空）用 `syntheticDroppedBySession` 登记（SSE 丢弃时 + 快照合并前扫描）消解：见过合成 part = 已滤空 → 隐藏（后台任务回执是单合成 part 消息，无其他 part 兜底）；未见过 = 事件在途 → 保留（与乐观清理时序衔接）。移动端同款过滤：openbuilder 1351f32 "hide synthetic text parts"
- **user 气泡引用 chip**：消息 parts 中 `type==="file"` 分两型（构造收敛在 `userFileChipItems` 纯函数，file-ref.tsx）——`source?.type==="file"`（`isFileRefPart`）引用回灌型：chip 渲染于气泡内文本下方，path = source.path；**无 source 的附件回灌型**（server 对图片/PDF 引用以 data: 附件替换原 part，prompt.ts attachments 分支）：同样渲染为文件名 chip（附件形式，无 absolute 不可点）。乐观消息用 FileRef 渲染同款
- chip 点击 = `openFileTab(absolute)`：absolute 由 `session.directory + source.path` 拼（**禁止用 part.url**——二进制回灌 url 变 `data:`，移动端 4R-B）；目录（path 尾随 `/`）与 data: 不可点
- assistant/合成 part 的 file 不渲染引用 chip（仅 user 消息流内）

## 6. 不做的事

- `SymbolSource` / `ResourceSource`（引用文件内符号/MCP resource）——移动端同款取舍
- `@` 浮层目录搜索（`type=file` 固定；目录经右键/拖拽）
- 引用跨重启持久化（同草稿）；引用编辑（重排/改名，仅增删）
- 文件字节上传附件（data URL 路径，移动端 design-attachments 的独立功能，桌面未提）
- `@` 触发 picker 的 IME 交互定制（`@` 全角／半角差异交由输入习惯，仅识别半角 `@`）

## 7. 涉及文件

| 文件 | 变更 |
|---|---|
| `src/shared/api-types.ts` | `FilePartInput`（发送）+ `FileDisplayPart`（回灌消费 type guard 依据）+ `isSyntheticTextPart`/`isFilePart` 谓词（2026-09-02 修订） |
| `src/shared/message-merge.ts` | `mergeSnapshotIntoMessages` 快照入口过滤合成 text part（2026-09-02 修订） |
| `src/shared/rest-client.ts` | `promptAsync` parts 类型放宽；`findFiles(query, directory)`；`sendCommand` 携带 parts |
| `src/renderer/src/store/app-store.ts` | `FileRef` + `fileRefToFilePart` + `fileRefs` Map 及读写清理；`sendPrompt` refs 参数与 parts 构造；乐观消息扩 refs |
| `src/renderer/src/components/file-ref.tsx` | 新：`FileRefChips`（含 `pending` 占位渲染）+ `useFileRefInput`（@ 浮层 hook，返回 picker/chips/onTextChange/onKeyDown/dragProps）+ `atMentionQuery` 纯函数 + drop 处理 helper + 拖拽负载带外登记 `setDraggingFileRef`；2026-08-29 修订：dragover 实时占位 chip 预览 + dragend 兜底清理；2026-12-09 修订二：`zoneRef` 参数 + capture 级 dragend drop 缺席兜底提交 |
| `src/renderer/src/components/workspace.tsx` | composer 接线（chip 条、@ 触发）；send() 守卫与 parts 扩展；user 气泡 chip 渲染。2026-12-08 修订：dragover/drop/dragleave 接线从 composer 上移到视图根（ChatView + 引导页同构，专注期早退不接收） |
| `src/renderer/src/components/file-panel.tsx` | 右键菜单项 + FileRow draggable（dragstart 带外登记负载、dragend 清除）；修订二：dragstart 另登记源元素（兜底源一致性校验） |
| `src/renderer/src/i18n/index.ts` | `fileRefToSession` / `fileRefNoMatch` 等 |
| `src/renderer/src/styles/app.css` | `.ref-chips` / `.ref-chip` / `.ref-chip.pending` 占位 / `.file-ref-picker` |
| 测试 | `atMentionQuery` 纯函数；`fileRefToFilePart`；store（增删去重/清理挂点/sendPrompt parts/纯引用守卫）；组件（chips 渲染删除、picker 键盘交互） |

## 8. 验收（对齐 spec #4）

- 三入口各添加一个文件 + 一个目录（@ 仅文件），chip 正确、× 可删
- 文件树拖拽悬停会话面（消息流/空白/composer）任意位置即见引用条末位占位 chip（虚线降透明），松手落位与预览一致；已引用文件悬停不出占位；拖离/Esc 取消不残留占位；专注模式拖放零效果
- 快速甩入会话面立刻松手（早于拖放节拍、drop 未派发）经 dragend 兜底照常引用（§3.3 修订二）；悬停后松手走 drop 正常提交；面内 Esc 原生取消同样会经兜底落真实 chip（可 × 删，修订二已知边界）
- 纯引用可发送；server 端 AI 收到文件/目录内容（Read tool 注入）；**回显气泡只见用户文本 + 文件名 chip，不见注入内容**（合成 part 过滤，§5）
- 引用 + 文本混合发送 parts 序列正确；斜杠命令携带引用
- user 气泡（乐观 + 回灌）渲染引用 chip；文本文件 chip 点击开文件 Tab；目录/data: chip 不可点；图片/PDF 引用回显为文件名 chip（附件回灌型）
- `npm run test` / `typecheck` / `build` 全绿
