import { useEffect, useRef, useState, type ReactNode } from "react"
import { ArrowLeft, ChevronDown, ChevronRight, LoaderCircle, Pencil, RefreshCw, X } from "lucide-react"
import { useI18n, useStore } from "../app"
import type { BinaryCandidate, ConnectionProfile, ManagedNotice, ServerCandidate } from "@shared/ipc"
import { MIN_SERVER_VERSION_V2 } from "@shared/semver"
import { RestClient } from "@shared/rest-client"
import { BOARD_REPO_URL } from "@shared/board-rpc"
import type { ModelInfo } from "@shared/api-types"
import type { V2Connection, V2IntegrationInfo } from "@shared/api-v2-types"
import { isModelDisabled } from "@shared/model-catalog"
import { ConfirmDialog } from "./confirm-dialog"
import { ConnectingDialog } from "./connecting-dialog"
import { managedNoticeText } from "./managed-notice"
import { ModelSwitcherBar } from "./model-switcher"
import { SHORTCUT_GROUPS } from "./shortcuts"

/** 弹窗内视图状态（design-guided-add-server）：非空 = 丢弃 tabs 视图跳入
 *  服务器子视图。新增走「发现 → 手动」两步：点「添加」先落 discover，发现
 *  候选一键建档；「手动配置」→ manual 表单。编辑既有 profile 直落 manual。 */
type EditingState =
  | { view: "discover" }
  | { view: "manual"; profile: ConnectionProfile; isNew: boolean }

/** 添加服务器默认草稿（design-guided-add-server §3；欢迎屏手动页复用） */
export function newProfileDraft(): ConnectionProfile {
  return {
    id: `prof_${Date.now()}`,
    name: "",
    baseUrl: "http://127.0.0.1:4096",
    mode: "attach",
  }
}

/** 设置弹窗（dialog-lg）。模态不重叠（DESIGN.md §标准弹窗）：添加/编辑服务器
 *  在弹窗内跳转视图（标题行左置返回钮），不叠加二级弹窗。新增服务器的启用
 *  流挂起期间（连接中）**切换到独立连接弹窗**（design-guided-add-server 修
 *  订 3，2026-09-23）：本弹窗 display:none 隐藏（保挂载——editing/草稿/扫描
 *  结果不丢，失败恢复零成本）+ 独立小弹窗居中承接连接反馈（连接不可中断，
 *  无关闭/Esc/遮罩动作）；成功关本弹窗直达项目列表，失败回原视图 +
 *  connectionError 内联行。列表「切换」（2026-09-07）走同一挂起流（独立弹
 *  窗期间停在列表视图），成功后同样关弹窗但不带 openPickerAfter——直达主
 *  页面，不弹项目列表 */
export function SettingsDialog() {
  const store = useStore()
  const { t } = useI18n()
  // 设置页签本地类型为 store settingsInitialTab 的超集（store 无 shortcuts
  // 直达调用方，不加宽 store；models 同理——无深链调用方，仅页签内切换）
  const [tab, setTab] = useState<
    "connection" | "providers" | "models" | "appearance" | "defaults" | "shortcuts"
  >(
    // 引导直达页签（openSettings(tab) 一次性提示；现存调用方仅 connection）
    store.settingsInitialTab,
  )
  // 非空 = 弹窗内跳转到服务器子视图（丢弃 tabs 视图，草稿随视图卸载）
  const [editing, setEditing] = useState<EditingState | null>(null)
  // 非空 = 弹窗内跳转到 provider key 表单视图（review P2：与 profile 表单同层，
  // Esc 退回列表、标题行返回钮、actions 钉底）。target 含旧 credentialID——
  // v2 更换 key 是 connect/key（新凭据激活）+ DELETE 旧凭据两段（design-provider-config §2）
  const [providerEdit, setProviderEdit] = useState<ProviderKeyTarget | null>(null)
  // provider key 表单保存中（评审 2026-10-07 P1）：冻结 Esc/返回/关闭，防两段式
  // 第二段失败的提示随卸载丢失（列表无手动刷新入口，用户将无感知）
  const [providerSaving, setProviderSaving] = useState(false)
  const dialogRef = useRef<HTMLDivElement>(null)

  const close = () => {
    setConnectError(null)
    store.closeSettings()
  }

  // 保存 = upsert 直落 store（弹窗内视图跳转后 ConnectionSettings 卸载重挂，
  // 列表从 store 直读，无本地镜像；持久化用计算出的 next 列表）。
  // 编辑（from="edit"，isNew=false）：只 upsert 不激活，激活走列表「切换」，
  // 保存后即回列表。
  // 新增（from="discover"/"manual"，design-guided-add-server 修订 2）与列表
  // 「切换」（from="switch"，2026-09-07）共用同一挂起流：保存/激活即连接 +
  // **挂起期切换到独立连接弹窗**（修订 3）——本弹窗 display:none 隐藏（保挂
  // 载，防二次触发由隐藏 + 独立弹窗独占屏幕兜底；控件 disabled 一并保留防
  // 御）；成功关弹窗（项目列表仅新增流经 store 内 openPickerAfter 直达，切
  // 换不带标记 = 落主页面）；失败回到原视图（discover/manual 草稿保留，可改
  // 可换；切换留在列表）+ connectionError 内联展示。
  // 先断开再改激活（此时旧 profile 仍激活，managed 模式才能正确 stop 旧进程——
  // 顺序同列表「切换」activate；saveProfiles 先行会 disconnect 按 profile 的
  // mode 误判，managed→attach 切换泄漏旧 server 进程）
  const [pendingNew, setPendingNew] = useState<{ view: "discover" | "manual" | "list" } | null>(null)
  // 本次启用流的连接代际（review 修订 2 P1/P2 + 三轮 review）：store.
  // connectionState 是全局单值——disconnect() 期间旧连接的 streaming（managed
  // IPC 往返窗口）、disconnect→connect 之间 saveProfiles IPC 窗口的
  // disconnected、无关在途 connect 的 connecting 都会短暂可见。两个要点：
  // ① started.current 在 disconnect() 完成后才置 true——此前的任何全局状态
  //   一律无视；② disconnected 只有**本次已见过 connecting**才认失败（否则
  //   saveProfiles IPC 往返窗口的 disconnected 会提前误判，三轮 review P1）。
  // 收尾不经渲染路径（不挂 effect，rAF 合帧会吞 connecting→终态的瞬态）：
  // 直接订阅 store.emit——同步逐 emit 触发，状态机变迁逐个可见不漏
  const started = useRef(false)
  const seenConnecting = useRef(false)
  const saveProfile = async (p: ConnectionProfile, from: "discover" | "manual" | "edit" | "switch") => {
    const idx = store.profiles.findIndex((x) => x.id === p.id)
    const next =
      idx >= 0 ? store.profiles.map((x, i) => (i === idx ? p : x)) : [...store.profiles, p]
    if (from === "edit") {
      void store.saveProfiles(next, store.activeProfileId)
      setEditing(null)
      return
    }
    if (!pendingNew) setPendingNew({ view: from === "switch" ? "list" : from })
    // 异常兜底（review P3）：disconnect/saveProfiles/connect 的 rejection 若不
    // 捕获，pendingNew 永久残留 = 弹窗冻结无超时无取消；捕获后按失败收尾
    // （store 状态机落 disconnected 时同样走失败分支）
    try {
      await store.disconnect()
      started.current = true
      seenConnecting.current = false
      await store.saveProfiles(next, p.id)
      // 切换不带 openPickerAfter（2026-09-07）：成功关弹窗后落主页面，不弹项目列表
      await store.connect(from === "switch" ? undefined : { openPickerAfter: true })
    } catch (e) {
      started.current = false
      setPendingNew(null)
      setConnectError(e instanceof Error ? e.message : String(e))
    }
  }

  // 挂起新增收尾期间的本次失败原因（store.connectionError 快照）：弹窗遮罩
  // 盖住左栏（review 修订 2 P3），失败原因必须弹窗内可见
  const [connectError, setConnectError] = useState<string | null>(null)

  // 列表/发现视图聚焦弹窗容器（Esc keydown 有落脚点，review 第二轮：表单返回
  // 路径同样需要——否则焦点回落 body，Esc 分层最后一跳静默失效）。
  // 发现视图同样需要（guided review 修订）：它无 autoFocus 元素，进入时焦点
  // 随「添加」按钮卸载回落 body。manual/provider key 表单由 autoFocus 输入框
  // 落焦点，不在聚焦范围（条件须含 !providerEdit——否则抢走 provider key 表单
  // 焦点，v1 review 注记沿用）。挂起期弹窗隐藏（修订 3）焦点回落 body；失败
  // 收尾恢复显示时拉回容器——Esc 分层在回退后即刻可用
  useEffect(() => {
    if (pendingNew) return
    if ((!editing && !providerEdit) || editing?.view === "discover") dialogRef.current?.focus()
  }, [editing, providerEdit, pendingNew])

  // 挂起新增的收尾（design-guided-add-server 修订 2/3，订阅驱动不经渲染）：
  // started 置位（= disconnect 完成）后：connecting → 记已见 + 清 connectError
  // （挂起期独立连接弹窗在场）；streaming → 成功关弹窗（项目列表直达已在
  // store 内）；disconnected（已见过 connecting）→ 失败回原视图（弹窗本体
  // 恢复显示）+ connectionError 内联展示（弹窗遮罩下左栏不可见）。卸载即解
  // 订（订阅生命周期 = 组件挂载）；回调经 pendingRef/editingRef 读最新值
  // （订阅只挂一次，不能闭包旧值）
  const pendingRef = useRef(pendingNew)
  pendingRef.current = pendingNew
  const editingRef = useRef(editing)
  editingRef.current = editing
  useEffect(() => {
    const unsub = store.subscribe(() => {
      const pending = pendingRef.current
      if (!pending || !started.current) return
      if (store.connectionState === "connecting") {
        seenConnecting.current = true
        setConnectError(null)
      } else if (store.connectionState === "streaming") {
        started.current = false
        seenConnecting.current = false
        setPendingNew(null)
        store.closeSettings()
      } else if (store.connectionState === "disconnected" && seenConnecting.current) {
        started.current = false
        seenConnecting.current = false
        setPendingNew(null)
        setConnectError(store.connectionError)
        setEditing(
          pending.view === "discover" ? { view: "discover" } : editingRef.current ?? null,
        )
      }
    })
    return () => {
      unsub()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 子视图标题行（返回钮 + 视图标题 + 关闭钮），discover/manual 共用骨架
  const editingTitle =
    editing?.view === "discover"
      ? t.addProfileTitle
      : editing?.view === "manual"
        ? editing.isNew
          ? t.addProfileManualTitle
          : t.editProfileTitle
        : null
  // Esc/返回钮：manual → discover（新增时）或列表（编辑时）；discover → 列表
  const editingBack = () => {
    if (editing?.view === "manual" && editing.isNew) setEditing({ view: "discover" })
    else setEditing(null)
  }

  return (
    <>
      {/* 挂起期（修订 3）：弹窗本体 display:none 隐藏（保挂载——editing/草稿/
          扫描结果不丢，失败恢复零成本），由平级 ConnectingDialog 独占屏幕；
          隐藏后遮罩/关闭钮/onClick 均不可达，冻结由隐藏本身兜底 */}
      <div
        className={"dialog-mask" + (pendingNew ? " connecting-host-hidden" : "")}
        onClick={() => {
          // 遮罩关闭与 Esc/返回/关闭同门控（复审 2026-10-07）：provider key
          // 保存中离开会丢两段式失败提示——第四条离开路径一并冻结
          if (!pendingNew && !(providerEdit && providerSaving)) close()
        }}
      >
        <div
          ref={dialogRef}
          className="dialog dialog-lg"
          tabIndex={-1}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            // IME 组合中的 Escape 是取消候选词，不能顺手关弹窗（同项目选择器）
            if (e.nativeEvent.isComposing) return
            // 挂起新增（连接中）：Esc 不关弹窗不退层（连接不可中断，UI 冻结在 loading）
            if (pendingNew) return
            // provider key 保存中：同上冻结（两段式在途，离开丢失败提示）
            if (providerEdit && providerSaving) return
            // Esc 分层（review P2 + design-guided-add-server §2）：manual（新增）
            // / provider 表单先退回上一层，其余退回列表
            if (e.key === "Escape") {
              if (editing?.view === "manual" && editing.isNew) setEditing({ view: "discover" })
              else if (editing) setEditing(null)
              else if (providerEdit) setProviderEdit(null)
              else close()
            }
          }}
        >
          {editing ? (
            <>
              <div className="dialog-title dialog-title-row">
                <div className="dialog-title-side">
                  <button
                    className="icon-btn"
                    title={t.back}
                    aria-label={t.back}
                    disabled={!!pendingNew}
                    onClick={editingBack}
                  >
                    <ArrowLeft size={14} aria-hidden />
                  </button>
                  <span>{editingTitle}</span>
                </div>
                <button
                  className="icon-btn"
                  title={t.close}
                  aria-label={t.close}
                  disabled={!!pendingNew}
                  onClick={close}
                >
                  <X size={14} aria-hidden />
                </button>
              </div>
              {/* 失败原因行（修订 3）：挂起期弹窗本体隐藏、连接反馈由独立弹窗承接；
               *  失败收尾恢复显示后错误在此内联（遮罩盖左栏，须弹窗内可见） */}
              {connectError && <div className="pending-connect pending-connect-error">{connectError}</div>}
            {editing.view === "discover" ? (
                <DiscoverView
                  busy={!!pendingNew || store.connectionState === "connecting"}
                  onManual={() => setEditing({ view: "manual", profile: newProfileDraft(), isNew: true })}
                  onPick={(p) => void saveProfile(p, "discover")}
                />
              ) : (
                <ProfileFormView
                  profile={editing.profile}
                  busy={!!pendingNew || store.connectionState === "connecting"}
                  onCancel={editingBack}
                  onSave={(p) =>
                    editing.isNew ? void saveProfile(p, "manual") : void saveProfile(p, "edit")
                  }
                />
              )}
            </>
          ) : providerEdit ? (
            <>
              <div className="dialog-title dialog-title-row">
                <div className="dialog-title-side">
                  <button
                    className="icon-btn"
                    title={t.back}
                    aria-label={t.back}
                    disabled={providerSaving}
                    onClick={() => setProviderEdit(null)}
                  >
                    <ArrowLeft size={14} aria-hidden />
                  </button>
                  <span>{t.providerKeyFor.replace("{name}", providerEdit.name)}</span>
                </div>
                <button
                  className="icon-btn"
                  title={t.close}
                  aria-label={t.close}
                  disabled={providerSaving}
                  onClick={close}
                >
                  <X size={14} aria-hidden />
                </button>
              </div>
              <ProviderKeyForm
                target={providerEdit}
                onCancel={() => setProviderEdit(null)}
                onSaved={() => setProviderEdit(null)}
                onSavingChange={setProviderSaving}
              />
            </>
          ) : (
            <>
              <div className="dialog-title dialog-title-row">
                <span>{t.settings}</span>
                <button
                  className="icon-btn"
                  title={t.close}
                  aria-label={t.close}
                  disabled={!!pendingNew}
                  onClick={close}
                >
                  <X size={14} aria-hidden />
                </button>
              </div>
              {/* 失败原因行（列表「切换」挂起流，2026-09-07 骨架沿用）：挂起期
               *  独立弹窗承接连接反馈；失败收尾恢复显示后错误在页签上方内联——
               *  任何页签在场都可见 */}
              {connectError && <div className="pending-connect pending-connect-error">{connectError}</div>}
              <div className="settings-tabs">
                {/* 挂起期冻结页签切换（review 2026-09-07）：失败原因行渲染在
                 *  页签上方，切走页签后失败将不可见；冻结保证反馈始终在场 */}
                <button
                  className={tab === "connection" ? "active" : ""}
                  disabled={!!pendingNew}
                  onClick={() => setTab("connection")}
                >
                  {t.connectionTitle}
                </button>
                <button
                  className={tab === "providers" ? "active" : ""}
                  disabled={!!pendingNew}
                  onClick={() => setTab("providers")}
                >
                  {t.providerTitle}
                </button>
                <button
                  className={tab === "models" ? "active" : ""}
                  disabled={!!pendingNew}
                  onClick={() => setTab("models")}
                >
                  {t.modelsTitle}
                </button>
                <button
                  className={tab === "appearance" ? "active" : ""}
                  disabled={!!pendingNew}
                  onClick={() => setTab("appearance")}
                >
                  {t.appearanceTitle}
                </button>
                <button
                  className={tab === "defaults" ? "active" : ""}
                  disabled={!!pendingNew}
                  onClick={() => setTab("defaults")}
                >
                  {t.defaultsTitle}
                </button>
                <button
                  className={tab === "shortcuts" ? "active" : ""}
                  disabled={!!pendingNew}
                  onClick={() => setTab("shortcuts")}
                >
                  {t.shortcutsTitle}
                </button>
              </div>
              <div className="dialog-body">
                {tab === "connection" ? (
                  <ConnectionSettings
                    busy={!!pendingNew}
                    onEdit={setEditing}
                    onSwitch={(p) => void saveProfile(p, "switch")}
                  />
                ) : tab === "providers" ? (
                  <ProviderSettings onEditKey={setProviderEdit} />
                ) : tab === "models" ? (
                  <ModelsSettings />
                ) : tab === "appearance" ? (
                  <AppearanceSettings />
                ) : tab === "shortcuts" ? (
                  <ShortcutsSettings />
                ) : (
                  <DefaultsSettings />
                )}
              </div>
            </>
          )}
        </div>
      </div>
      {pendingNew && <ConnectingDialog />}
    </>
  )
}

/** 服务器连接页签。切换（2026-09-07）：按钮 = 触发弹窗层挂起流（onSwitch →
 *  SettingsDialog.saveProfile("switch")），本组件不再自持 connect——连接反馈、
 *  成功落主页面、失败回列表都在弹窗层收口。busy = 挂起流进行中冻结全部动作 */
function ConnectionSettings({
  busy,
  onEdit,
  onSwitch,
}: {
  busy?: boolean
  onEdit: (editing: EditingState) => void
  onSwitch: (p: ConnectionProfile) => void
}) {
  const store = useStore()
  const { t } = useI18n()
  const profiles = store.profiles
  const activeId = store.activeProfileId
  const activeManaged = store.activeProfile?.mode === "managed"

  // 引导式（design-guided-add-server §2）：点「添加」先进发现视图
  const addProfile = () => onEdit({ view: "discover" })

  const remove = async (p: ConnectionProfile) => {
    // 删除的是当前连接的 profile：先断开（managed stop 命中旧进程）
    if (p.id === activeId) {
      await store.disconnect()
    }
    const next = profiles.filter((x) => x.id !== p.id)
    const nextActive = activeId === p.id ? next[0]?.id ?? null : activeId
    await store.saveProfiles(next, nextActive)
    // 后继 profile 存在则自动重连（避免「切换」按钮 disabled 导致无重连入口）
    if (p.id === activeId && nextActive) {
      await store.connect()
    }
  }

  const copyLogs = () => {
    void navigator.clipboard?.writeText(store.managedLogLines.join(""))?.catch(() => {})
  }

  // 留言板被动引导区块（design-board §2.6）：availability ≠ available 时渲染——
  // 未安装时不占 Tab 不弹窗，仅此处被动发现入口；「重新检测」强制重探
  // （probeBoard 不查缓存），翻 available 后区块自然消失、磁贴出现（S11）
  const [boardRechecking, setBoardRechecking] = useState(false)
  const recheckBoard = async () => {
    setBoardRechecking(true)
    try {
      await store.probeBoard()
    } finally {
      setBoardRechecking(false)
    }
  }

  return (
    <div className="settings-connection">
      {store.serverVersionWarning && (
        <div className="form-note">
          {t.serverVersionWarn
            .replace("{version}", store.serverVersionWarning.version)
            .replace(/\{min\}/g, MIN_SERVER_VERSION_V2)}
        </div>
      )}
      {activeManaged && store.managedNotice && (
        <div className="form-note">{managedNoticeText(store.managedNotice, t)}</div>
      )}
      <div className="profile-list">
        {profiles.map((p) => (
          <div key={p.id} className={"profile-row" + (p.id === activeId ? " active" : "")}>
            <span className="profile-mode">{p.mode}</span>
            <span className="tree-label">{p.name || (p.mode === "managed" ? p.binaryPath || "opencode" : p.baseUrl)}</span>
            <span className="tree-meta mono">{p.mode === "managed" ? "managed" : p.baseUrl}</span>
            <button disabled={p.id === activeId || busy} onClick={() => onSwitch(p)}>
              {p.id === activeId ? t.activeProfile : t.switchProfile}
            </button>
            <button
              title={t.editProfile}
              aria-label={t.editProfile}
              disabled={busy}
              onClick={() => onEdit({ view: "manual", profile: p, isNew: false })}
            >
              <Pencil size={12} aria-hidden />
            </button>
            <button
              className="danger"
              title={t.removeProfile}
              aria-label={t.removeProfile}
              disabled={busy}
              onClick={() => void remove(p)}
            >
              <X size={12} aria-hidden />
            </button>
          </div>
        ))}
      </div>
      <div className="profile-actions">
        <button className="btn-primary" disabled={busy} onClick={addProfile}>
          {t.addProfile}
        </button>
      </div>
      {store.boardAvailabilityNow !== "available" && (
        <div className="board-guide">
          <div className="board-guide-text">
            <span>{t.boardIntro}</span>
            <button
              type="button"
              className="board-guide-link"
              onClick={() => void window.desktop.shellOpenExternal(BOARD_REPO_URL)}
            >
              {t.boardOpenGitHub}
            </button>
          </div>
          {/* managed + 断连：探测目标不可得（占位 baseUrl），禁用防「转圈一闪而过无
              效果」；attach 断连可回落直探（boardAvailabilityNow 同键显示） */}
          <button
            type="button"
            className="btn-tonal"
            disabled={boardRechecking || (activeManaged && store.boardRpc == null)}
            onClick={() => void recheckBoard()}
          >
            {boardRechecking && <LoaderCircle className="board-spinner" size={14} aria-hidden />}
            {t.boardRecheck}
          </button>
        </div>
      )}
      {activeManaged && (
        <div className="server-log-section">
          <div className="scan-section-title">
            <span>{t.serverLogTitle}</span>
            <button type="button" disabled={store.managedLogLines.length === 0} onClick={copyLogs}>
              {t.serverLogCopy}
            </button>
          </div>
          {store.managedLogLines.length === 0 ? (
            <div className="form-note">{t.serverLogEmpty}</div>
          ) : (
            <pre className="server-log-tail mono">{store.managedLogLines.join("")}</pre>
          )}
        </div>
      )}
    </div>
  )
}

/** attach 候选明细（服务器地址:端口）：URL 解析失败回落原串 */
function hostPort(url: string): string {
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

/** 发现视图（design-guided-add-server §2）：进入即同时跑 scanServers + scanBinaries，
 *  两路各自落地（先到先列，不互相等）；attach 候选一键建档（含 health 已验证），
 *  managed 候选一键建档（binaryPath = 候选路径）；手动入口常驻底部。
 *  扫描在 main 侧 in-flight 去重，重入（StrictMode 双触发/重搜）安全。
 *  busy = 连接/挂起新增进行中禁用候选与动作；emptyContent = 双路皆空时覆盖
 *  默认空态文案（欢迎屏传首装安装指引）；onPick 的建档/连接语义由调用方
 *  决定（设置弹窗 = 启用流挂起，欢迎屏 = 建档+激活+连接） */
export function DiscoverView({
  onManual,
  onPick,
  busy,
  emptyContent,
}: {
  onManual: () => void
  onPick: (p: ConnectionProfile) => void
  busy?: boolean
  emptyContent?: ReactNode
}) {
  const { t } = useI18n()
  const [servers, setServers] = useState<ServerCandidate[] | null>(null)
  const [binaries, setBinaries] = useState<BinaryCandidate[] | null>(null)
  // 显式搜索中（guided review 修订）：rescan 时两路已非 null，null 判据给不出
  // 反馈——重搜置 true、双路落地清 false；初始 true 覆盖首扫
  const [scanning, setScanning] = useState(true)
  // 请求代际（防迟到响应覆盖新一轮搜索结果；rescan 递增）
  const seq = useRef(0)

  const runScan = async () => {
    const cur = ++seq.current
    const guard = () => cur === seq.current
    // 双路并行、各自落地（§2：不互相等）；全落地才清 scanning（进行中提示
    // 覆盖到双路收束，重搜期间禁用按钮）
    let pending = 2
    const settle = () => {
      if (--pending === 0 && guard()) setScanning(false)
    }
    setScanning(true)
    void window.desktop
      .scanServers()
      .then((list) => {
        if (guard()) setServers(list)
      })
      .catch(() => {
        if (guard()) setServers([])
      })
      .finally(settle)
    void window.desktop
      .scanBinaries()
      .then((list) => {
        if (guard()) setBinaries(list)
      })
      .catch(() => {
        if (guard()) setBinaries([])
      })
      .finally(settle)
  }

  useEffect(() => {
    void runScan()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const searching = scanning || servers === null || binaries === null
  const hasAny = (servers?.length ?? 0) + (binaries?.length ?? 0) > 0

  return (
    <>
      <div className="dialog-body">
        {/* 单一列表混排（2026-09-06 修订）：不按 attach/managed 分节、无段标题，
         *  候选多行卡片同一套样式——标题文案区分模式（attach=连接现有服务 /
         *  managed=启动新进程），明细行 attach=地址:端口、managed=可执行路径，
         *  版本居右 */}
        {(servers ?? []).map((c) => (
          <button
            key={`srv:${c.url}`}
            type="button"
            className="discover-candidate"
            title={c.url}
            disabled={busy}
            onClick={() =>
              onPick({
                id: `prof_${Date.now()}`,
                name: c.url,
                baseUrl: c.url,
                mode: "attach",
              })
            }
          >
            <span className="discover-candidate-head">
              <span className="discover-candidate-title">{t.discoverAttachTitle}</span>
              <span className="tree-meta mono">{c.version ?? "—"}</span>
            </span>
            <span className="mono discover-candidate-detail">{hostPort(c.url)}</span>
          </button>
        ))}
        {(binaries ?? []).map((c) => (
          <button
            key={`bin:${c.path}`}
            type="button"
            className="discover-candidate"
            title={c.path}
            disabled={busy}
            onClick={() =>
              onPick({
                id: `prof_${Date.now()}`,
                name: "",
                baseUrl: "",
                mode: "managed",
                binaryPath: c.path,
              })
            }
          >
            <span className="discover-candidate-head">
              <span className="discover-candidate-title">{t.discoverManagedTitle}</span>
              <span className="tree-meta mono">{c.version ?? "—"}</span>
            </span>
            <span className="mono discover-candidate-detail">{c.path}</span>
          </button>
        ))}
        {searching && <div className="form-note">{t.discoverScanning}</div>}
        {!searching && !hasAny && (emptyContent ?? <div className="form-note">{t.discoverNoResult}</div>)}
      </div>
      <div className="dialog-actions discover-actions">
        <button type="button" disabled={searching || busy} onClick={() => void runScan()}>
          <RefreshCw size={12} aria-hidden />
          {t.discoverRescan}
        </button>
        <button type="button" className="btn-primary" disabled={busy} onClick={onManual}>
          {t.discoverManualEntry}
        </button>
      </div>
    </>
  )
}

/** 手动配置/编辑服务器视图：渲染 dialog-body + dialog-actions（标题行的返回/关闭
 *  钮由 SettingsDialog 提供）；取消 = 丢弃草稿返回上一层（新增回发现视图，
 *  编辑回列表），保存 = upsert 落盘。
 * 模式选择置顶为 segment control（design-guided-add-server §3）+ 两模式一句话
 *  说明；表单按模式分化（design-managed-config §1）：managed 隐藏 URL/凭据
 * （随机端口 + 自动凭据），新增二进制路径（浏览手选）；attach 字段不变
 *
 * 欢迎屏手动页复用（design-welcome-screen 2026-09-06 修订）：saveLabel 覆写
 * 主按钮文案（连接/启动并连接）、onSave 由「保存建档」换为「建档+激活+连接」
 * （connectWithProfile）。busy = 挂起新增/连接进行中：全部控件禁用（review
 * 修订 2 P2——模式段/输入/浏览/取消钮一并冻结，草稿不可丢） */
export function ProfileFormView({
  profile,
  onCancel,
  onSave,
  saveLabel,
  busy,
}: {
  profile: ConnectionProfile
  onCancel: () => void
  onSave: (p: ConnectionProfile) => void
  saveLabel?: (mode: ConnectionProfile["mode"]) => string
  busy?: boolean
}) {
  const { t } = useI18n()
  const [draft, setDraft] = useState<ConnectionProfile>(profile)
  const [testResult, setTestResult] = useState<string | null>(null)
  const [testing, setTesting] = useState(false)

  const browseBinary = async () => {
    const p = await window.desktop.openBinaryPicker()
    if (p) setDraft({ ...draft, binaryPath: p })
  }

  const test = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      // v2 探活（plan-v2-protocol M1）：v1 server 会得到明确的「版本不支持」错误
      const client = new RestClient({ baseUrl: draft.baseUrl, username: draft.username, password: draft.password })
      const info = await client.serverInfo()
      setTestResult(t.testOk.replace("{version}", info.version))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setTestResult(`${t.testFailed} (${msg})`)
    } finally {
      setTesting(false)
    }
  }

  const field = (key: keyof ConnectionProfile, label: string, type = "text", autoFocus = false) => (
    <label className="form-label">
      {label}
      <input
        type={type}
        autoFocus={autoFocus}
        disabled={busy}
        value={String(draft[key] ?? "")}
        onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
      />
    </label>
  )

  const managed = draft.mode === "managed"

  return (
    <>
      <div className="dialog-body">
        {/* 模式段置顶（design-guided-add-server §3）：segment control + 一句话说明 */}
        <div className="form-label">
          {t.profileMode}
          <div className="ms-segmented profile-mode-seg" role="group" aria-label={t.profileMode}>
            {(["attach", "managed"] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={draft.mode === m}
                className={"ms-seg" + (draft.mode === m ? " active" : "")}
                disabled={busy}
                onClick={() => setDraft({ ...draft, mode: m })}
              >
                {m === "attach" ? t.modeAttach : t.modeManaged}
              </button>
            ))}
          </div>
        </div>
        <div className="form-note profile-mode-desc">
          {managed ? t.modeManagedDesc : t.modeAttachDesc}
        </div>
        {field("name", t.profileName, "text", true)}
        {managed ? (
          <>
            <label className="form-label">
              {t.profileBinaryPath}
              <div className="binary-path-row">
                <input
                  value={draft.binaryPath ?? ""}
                  placeholder={t.profileBinaryPathHint}
                  disabled={busy}
                  onChange={(e) => setDraft({ ...draft, binaryPath: e.target.value })}
                />
                <button type="button" disabled={busy} onClick={() => void browseBinary()}>
                  {t.browseBinary}
                </button>
              </div>
            </label>
            <div className="form-note">{t.managedCredsHint}</div>
          </>
        ) : (
          <>
            {field("baseUrl", t.profileUrl)}
            {field("username", t.profileUser)}
            {field("password", t.profilePassword, "password")}
          </>
        )}
        {!managed && testResult && <div className="form-note">{testResult}</div>}
      </div>
      <div className="dialog-actions">
        <button disabled={busy} onClick={onCancel}>{t.cancel}</button>
        {!managed && (
          <button disabled={testing || busy} onClick={() => void test()}>
            {t.testConnection}
          </button>
        )}
        <button className="btn-primary" disabled={busy} onClick={() => onSave(draft)}>
          {saveLabel ? saveLabel(draft.mode) : t.save}
        </button>
      </div>
    </>
  )
}

// ============ Provider 页签（design-provider-config v2 恢复，A1） ============

/** 错误文案归一（评审 2026-10-07 P5）：Error 取 message（"not connected" 归一为
 *  connectFirst），非 Error 抛出物字符串化（不吞真实错误） */
function providerErrorText(e: unknown, connectFirst: string): string {
  if (e instanceof Error) return e.message === "not connected" ? connectFirst : e.message || connectFirst
  return String(e)
}

/** key 表单目标：integration 标识 + 展示名 + 待清理的旧 credentialID（更换场景） */
export interface ProviderKeyTarget {
  integrationID: string
  name: string
  /** 更换前的旧凭据 id（connect/key 只激活新凭据不删旧，表单保存成功后补删） */
  oldCredentialID?: string
}

/** 数据操作注入（默认走 active client；jsdom 测试注入桩——v1 模式沿用） */
export interface ProviderOps {
  list: (directory: string) => Promise<V2IntegrationInfo[]>
  setKey: (integrationID: string, key: string, directory: string) => Promise<void>
  removeCredential: (credentialID: string) => Promise<void>
}

function defaultProviderOps(store: ReturnType<typeof useStore>): ProviderOps {
  const client = () => {
    const c = store.getActiveClient()
    if (!c) throw new Error("not connected")
    return c
  }
  return {
    // 全 async 包装（v1 review 第二轮 P3）：client() 的同步 throw 若在调用点
    // 直接冒出会逃逸 .catch 链（saving 卡死/静默失败）——async 化后走 rejection
    list: async (directory) => client().listIntegrations(directory),
    setKey: async (id, key, directory) => client().connectIntegrationKey(id, key, directory),
    removeCredential: async (id) => client().removeCredential(id),
  }
}

/**
 * Provider 页签列表（v2）：数据源 GET /api/integration 的 connections——
 * 一行一条 connection（每条存储凭据各一行，更换不删旧 → 可能多行；env 连接
 * 只读）。列表 = 已配置项（v1 2026-09-23 裁定沿用：无全目录发现入口）。
 */
export function ProviderSettings({
  ops,
  onEditKey,
}: {
  ops?: ProviderOps
  onEditKey: (target: ProviderKeyTarget) => void
}) {
  const store = useStore()
  const { t } = useI18n()
  const directory = store.scopeQuery.directory
  const connected = !!store.getActiveClient()
  const [integrations, setIntegrations] = useState<V2IntegrationInfo[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 删除二次确认（确认的是具体 credential 行；复审 nit 2：credentialID 必填，
  // 不复用可选 oldCredentialID 的 ProviderKeyTarget——杜绝空 id 死回退）
  const [confirming, setConfirming] = useState<{ name: string; credentialID: string } | null>(null)
  const realOps = ops ?? defaultProviderOps(store)
  // 请求序号（v1 review P3）：作用域/连接态变化重拉时，迟到的旧响应不覆盖新结果
  const reloadSeq = useRef(0)

  const reload = async () => {
    if (!connected || !directory) return
    const seq = ++reloadSeq.current
    setLoading(true)
    setError(null)
    try {
      const next = await realOps.list(directory)
      if (seq !== reloadSeq.current) return
      setIntegrations(next)
    } catch (e) {
      if (seq !== reloadSeq.current) return
      // 错误不清已渲染列表（v1 review P3：瞬态网络错误不白屏）
      setError(providerErrorText(e, t.connectFirst))
    } finally {
      if (seq === reloadSeq.current) setLoading(false)
    }
  }

  // 挂载/作用域变化拉列表 + 模型目录（模型数列复用 modelCatalogs 缓存）
  useEffect(() => {
    void reload()
    if (connected && directory) void store.ensureModelCatalog(directory)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, directory])

  // 确认弹窗关闭（确认/取消任一路径）后焦点回落 body——弹窗容器 onKeyDown
  // 收不到 Esc（复审 nit 1，同文件 :126 自述要防的形态），显式拉回容器
  const closeConfirm = () => {
    setConfirming(null)
    document.querySelector<HTMLElement>(".dialog")?.focus()
  }

  if (!connected) {
    return (
      <div className="settings-providers">
        <div className="form-note">{t.connectFirst}</div>
      </div>
    )
  }
  if (!directory) {
    // 已连接但未打开项目（v1 review 第二轮 P3：与未连接文案分开）
    return (
      <div className="settings-providers">
        <div className="form-note">{t.providerNoProject}</div>
      </div>
    )
  }

  // 模型数（providerID 与 integration id 同 namespace，design-provider-config §1）
  const modelCounts = new Map<string, number>()
  for (const m of store.modelCatalogFor(directory).models) {
    modelCounts.set(m.providerID, (modelCounts.get(m.providerID) ?? 0) + 1)
  }

  const rows: Array<{ integration: V2IntegrationInfo; connection: V2Connection }> = []
  for (const it of integrations ?? []) {
    for (const c of it.connections) rows.push({ integration: it, connection: c })
  }

  return (
    <div className="settings-providers">
      {error && <div className="form-note">{error}</div>}
      {!loading && integrations && rows.length === 0 && (
        <div className="form-note">{t.providerNoneConnected}</div>
      )}
      <div className="provider-list">
        {rows.map(({ integration, connection }) => {
          const isCredential = connection.type === "credential"
          const keyRow = isCredential && connection.method === "key"
          const envRow = connection.type === "env"
          const count = modelCounts.get(integration.id) ?? 0
          const methodLabel = envRow
            ? t.providerMethodEnv
            : isCredential && connection.method === "oauth"
              ? t.providerMethodOauth
              : t.providerMethodKey
          return (
            <div
              key={isCredential ? connection.id : `${integration.id}\0${connection.name}`}
              className="provider-row"
            >
              <span
                className={"provider-key-dot " + (isCredential ? "on" : "env")}
                title={
                  envRow
                    ? t.providerEnvHint.replace("{name}", connection.name)
                    : t.providerKeyOn
                }
              />
              <span className="tree-label">{integration.name}</span>
              <span className="profile-mode">{methodLabel}</span>
              {/* 凭据行显示 label；env 行显示变量名（评审 2026-10-07 P3：设计对齐） */}
              {envRow ? (
                <span className="tree-meta mono">{connection.name}</span>
              ) : connection.label ? (
                <span className="tree-meta mono">{connection.label}</span>
              ) : null}
              {connection.status && (
                <span className="provider-warn" title={connection.status.message}>
                  {t.providerNeedsAuth}
                </span>
              )}
              <span className="tree-meta mono">
                {count > 0 ? t.providerModels.replace("{count}", String(count)) : "—"}
              </span>
              {keyRow && (
                <button
                  onClick={() =>
                    onEditKey({
                      integrationID: integration.id,
                      name: integration.name,
                      oldCredentialID: connection.id,
                    })
                  }
                >
                  {t.providerKeyReplace}
                </button>
              )}
              {isCredential && (
                <button
                  className="danger"
                  onClick={() =>
                    setConfirming({
                      name: integration.name,
                      credentialID: connection.id,
                    })
                  }
                >
                  {t.providerKeyDelete}
                </button>
              )}
            </div>
          )
        })}
      </div>
      {loading && <div className="form-note">{t.loading}</div>}
      {confirming && (
        <ConfirmDialog
          title={t.providerKeyDeleteConfirmTitle.replace("{name}", confirming.name)}
          message={t.providerKeyDeleteConfirmBody}
          confirmLabel={t.providerKeyDelete}
          cancelLabel={t.cancel}
          danger
          onConfirm={() => {
            const target = confirming
            closeConfirm()
            void realOps
              .removeCredential(target.credentialID)
              .then(() => reload())
              .catch((e: unknown) => setError(providerErrorText(e, t.connectFirst)))
          }}
          onClose={closeConfirm}
        />
      )}
    </div>
  )
}

/**
 * provider key 表单（SettingsDialog 层视图，同 ProfileFormView 结构；v1 review
 * P2 沿用）。保存两段式（design-provider-config §2）：connect/key（新凭据自动
 * 激活）→ 成功后 DELETE 旧凭据；清理失败不回滚——key 已生效，提示后留在表单
 * 可返回列表手动删旧行。
 */
export function ProviderKeyForm({
  target,
  ops,
  onCancel,
  onSaved,
  onSavingChange,
}: {
  target: ProviderKeyTarget
  ops?: ProviderOps
  onCancel: () => void
  onSaved: () => void
  /** saving 态上提（评审 2026-10-07 P1）：弹窗层据此冻结 Esc/返回/关闭——
   *  两段式第二段失败的提示落在表单内，离开即丢失（卸载后 setState no-op） */
  onSavingChange?: (saving: boolean) => void
}) {
  const store = useStore()
  const { t } = useI18n()
  const realOps = ops ?? defaultProviderOps(store)
  const [keyDraft, setKeyDraft] = useState("")
  const [saving, setSaving] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)

  const save = () => {
    const directory = store.scopeQuery.directory
    setSaving(true)
    onSavingChange?.(true)
    setEditError(null)
    void (async () => {
      // 两段式（design-provider-config §2）：先 connect/key（新凭据自动激活），
      // 成功后补删旧凭据；任一失败留在表单提示，两种失败文案分开
      try {
        await realOps.setKey(target.integrationID, keyDraft.trim(), directory ?? "")
      } catch (e) {
        setEditError(providerErrorText(e, t.connectFirst))
        return
      }
      if (target.oldCredentialID) {
        try {
          await realOps.removeCredential(target.oldCredentialID)
        } catch (e) {
          // 清理失败不回滚——新 key 已激活生效，提示后可回列表手动删旧行
          setEditError(
            t.providerKeyCleanupFailed.replace(
              "{error}",
              e instanceof Error ? e.message : String(e),
            ),
          )
          return
        }
      }
      onSaved()
    })().finally(() => {
      setSaving(false)
      onSavingChange?.(false)
    })
  }

  return (
    <>
      <div className="dialog-body">
        <label className="form-label">
          {t.providerKeyFor.replace("{name}", target.name)}
          <input
            type="password"
            autoFocus
            value={keyDraft}
            onChange={(e) => setKeyDraft(e.target.value)}
          />
        </label>
        {editError && <div className="form-note">{editError}</div>}
      </div>
      <div className="dialog-actions">
        <button disabled={saving} onClick={onCancel}>
          {t.cancel}
        </button>
        <button className="btn-primary" disabled={saving || !keyDraft.trim()} onClick={save}>
          {t.save}
        </button>
      </div>
    </>
  )
}

export function ModelsSettings() {
  const store = useStore()
  const { t } = useI18n()
  // 组收起态（providerID → true）：纯视图瞬时态，不持久化
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const directory = store.scopeQuery.directory
  const connected = !!store.getActiveClient()

  // 挂载/作用域变化拉取目录（缓存命中即渲染，命中不重拉；失败态由下方
  // 可点击提示重试）；守卫态在 effect 之后（hooks 顺序恒定——同
  // ProviderSettings 模式）
  useEffect(() => {
    if (connected && directory) void store.ensureModelCatalog(directory)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, directory])

  if (!connected) {
    return (
      <div className="settings-models">
        <div className="form-note">{t.connectFirst}</div>
      </div>
    )
  }
  if (!directory) {
    // 已连接但未打开项目：模型列表按作用域目录查询（与 Provider 页签同语义）
    return (
      <div className="settings-models">
        <div className="form-note">{t.modelsNoProject}</div>
      </div>
    )
  }

  const models = store.modelCatalogFor(directory).models
  const failed = store.modelCatalogFailedFor(directory)
  // 加载中 = 无缓存且未失败。失败态（失败且无缓存）须排除——refreshModelCatalog
  // 失败只记 modelCatalogFailed 不落缓存，loading 恒真会与失败提示「点击重试」矛盾
  const loading = !failed && !store.modelCatalogs.has(directory)
  const disabled = store.disabledModelsFor()

  // 分组保首现序（与 picker 一致），行 = 名称 + id（mono）+ 开关
  const groups = new Map<string, ModelInfo[]>()
  for (const m of models) {
    const arr = groups.get(m.providerID) ?? []
    arr.push(m)
    groups.set(m.providerID, arr)
  }

  return (
    <div className="settings-models">
      {failed && (
        <button
          type="button"
          className="models-retry"
          onClick={() => void store.refreshModelCatalog(directory)}
        >
          {t.modelLoadFailed}
        </button>
      )}
      {loading && models.length === 0 && <div className="form-note">{t.loading}</div>}
      {!failed && !loading && models.length === 0 && (
        <div className="form-note">{t.modelsEmpty}</div>
      )}
      <div className="model-list">
        {[...groups.entries()].map(([pid, arr]) => {
          // 组头计数：开启数/总数（关闭行仍列出、呈关态，开关即恢复）
          const on = arr.reduce(
            (n, m) => n + (isModelDisabled(disabled, pid, m.id) ? 0 : 1),
            0,
          )
          const isCollapsed = !!collapsed[pid]
          // 组级全部开/关（语境单钮）：全开 → 提供「全部关闭」，否则「全部开启」
          const allOn = on === arr.length
          return (
            <div key={pid} className="ms-group">
              <div className="ms-group-head">
                <button
                  type="button"
                  className="ms-group-fold"
                  aria-expanded={!isCollapsed}
                  onClick={() => setCollapsed((c) => ({ ...c, [pid]: !c[pid] }))}
                >
                  {isCollapsed ? (
                    <ChevronRight className="chevron" size={12} aria-hidden />
                  ) : (
                    <ChevronDown className="chevron" size={12} aria-hidden />
                  )}
                  <span className="mono">{pid}</span>
                </button>
                <span className="ms-group-side">
                  <span className="ms-group-count">
                    {on}/{arr.length}
                  </span>
                  {arr.length > 0 && (
                    <button
                      type="button"
                      className="ms-group-action"
                      onClick={() =>
                        void store.setProviderModelsDisabled(
                          pid,
                          arr.map((m) => m.id),
                          allOn,
                        )
                      }
                    >
                      {allOn ? t.modelsDisableAll : t.modelsEnableAll}
                    </button>
                  )}
                </span>
              </div>
              {!isCollapsed &&
                arr.map((m) => {
                  const off = isModelDisabled(disabled, pid, m.id)
                  return (
                    <label key={`${pid}/${m.id}`} className="model-row">
                      <span className="ms-row-main">
                        <span className="ms-row-name">{m.name}</span>
                        <span className="ms-row-id mono">{m.id}</span>
                      </span>
                      {/* label 整行可点（移动端 LR-M1 同交互）；input 透明覆盖轨道 */}
                      <span className="model-toggle">
                        <input
                          type="checkbox"
                          checked={!off}
                          onChange={() => void store.setModelDisabled(pid, m.id, !off)}
                        />
                        <span className="model-toggle-track" aria-hidden />
                      </span>
                    </label>
                  )
                })}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function AppearanceSettings() {
  const store = useStore()
  const { t } = useI18n()
  return (
    <div className="settings-appearance">
      <label className="form-label">
        {t.theme}
        <select
          value={store.themeFamily}
          onChange={(e) => void store.setThemeFamily(e.target.value === "ocean" ? "ocean" : "default")}
        >
          <option value="default">{t.themeDefault}</option>
          <option value="ocean">{t.themeOcean}</option>
        </select>
      </label>
      <label className="form-label">
        {t.themeMode}
        <select
          value={store.themeMode}
          onChange={(e) => void store.setThemeMode(e.target.value as "auto" | "dark" | "light")}
        >
          <option value="auto">{t.themeAuto}</option>
          <option value="dark">{t.themeDark}</option>
          <option value="light">{t.themeLight}</option>
        </select>
      </label>
      {(store.themeSaveFailed.mode || store.themeSaveFailed.family) && (
        <div className="form-error" role="alert">{t.themeSaveError}</div>
      )}
      <label className="form-label">
        {t.language}
        <select
          value={store.localeMode}
          onChange={(e) => void store.setLocaleMode(e.target.value as "auto" | "zh" | "en")}
        >
          <option value="auto">{t.langAuto}</option>
          <option value="zh">{t.langZh}</option>
          <option value="en">{t.langEn}</option>
        </select>
      </label>
      <label className="settings-check">
        <input
          type="checkbox"
          checked={store.showThinking}
          onChange={(e) => void store.setShowThinking(e.target.checked)}
        />
        <span className="settings-check-text">
          <span>{t.showThinking}</span>
          <span className="settings-check-hint">{t.showThinkingHint}</span>
        </span>
      </label>
    </div>
  )
}

function DefaultsSettings() {
  const store = useStore()
  const { t } = useI18n()
  const [resetting, setResetting] = useState(false)
  const resetTimer = useRef<number>(0)
  const directory = store.scopeQuery.directory
  const connected = !!store.getActiveClient()

  // 重置动效：点击即清默认值（数据层立即回退隐式默认），但控件先呈现空态
  //（分段全不选 + 模型 pill 空值）保持 ~500ms，再刷新出生效默认值；
  // 连点重置时只认最后一次点击的计时
  const reset = () => {
    setResetting(true)
    void store.setModelDefaults({ agent: undefined, model: undefined })
    window.clearTimeout(resetTimer.current)
    resetTimer.current = window.setTimeout(() => setResetting(false), 500)
  }

  useEffect(() => () => window.clearTimeout(resetTimer.current), [])

  return (
    <div className="settings-defaults">
      <div className="form-note">{t.defaultsHint}</div>
      {!connected ? (
        <div className="form-note">{t.connectFirst}</div>
      ) : !directory ? (
        // 已连接但无打开项目：无目录可解析模型列表，不渲染工具条（防永久"加载中"）
        <div className="form-note">{t.noProject}</div>
      ) : (
        <>
          <ModelSwitcherBar directory={directory} mode="defaults" cleared={resetting} />
          <button className="btn-tonal" onClick={reset}>
            {t.resetDefaults}
          </button>
        </>
      )}
    </div>
  )
}

/** 快捷键页签（design-keyboard-shortcuts §8）：数据源 SHORTCUT_GROUPS
 *  （与分发同文件维护）；平台分支渲染——mac 显示 macKeys（缺省回退 keys），
 *  only 行按平台过滤（mac 切 Tab 惯例键 / 非 mac Ctrl+Tab 系互斥） */
function ShortcutsSettings() {
  const { t } = useI18n()
  const mac = window.desktop.platform === "darwin"
  return (
    <div className="settings-shortcuts">
      {SHORTCUT_GROUPS.map((g) => (
        <section key={g.title} className="sc-group">
          <div className="sc-group-title">{t[g.title]}</div>
          {g.rows
            .filter((r) => !(r.only === "mac" && !mac) && !(r.only === "non-mac" && mac))
            .map((r) => (
              <div key={`${r.action}:${r.keys}`} className="sc-row">
                <span className="sc-action">{t[r.action]}</span>
                <span className="sc-keys">
                  {(mac && r.macKeys ? r.macKeys : r.keys).split(" / ").map((k) => (
                    <kbd key={k} className="sc-kbd">
                      {k}
                    </kbd>
                  ))}
                </span>
              </div>
            ))}
        </section>
      ))}
    </div>
  )
}
