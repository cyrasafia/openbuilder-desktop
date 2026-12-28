import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react"
import { ThemeFamilyContext } from "./theme-context"
import { captureReading, restoreReading } from "./reading-anchor"
import type { AppStore } from "./store/app-store"
import { getCatalog, type Catalog, type Locale } from "./i18n"
import { Sidebar } from "./components/sidebar"
import { Workspace } from "./components/workspace"
import { FilePanel } from "./components/file-panel"
import { TitleBar } from "./components/title-bar"
import { WelcomeScreen } from "./components/welcome-screen"
import { SettingsDialog } from "./components/settings-dialog"
import { useShortcuts } from "./components/shortcuts"

const StoreContext = createContext<AppStore | null>(null)

export function useStore(): AppStore {
  const store = useContext(StoreContext)
  if (!store) throw new Error("StoreContext missing")
  return store
}

const I18nContext = createContext<{ t: Catalog; locale: Locale } | null>(null)

export function useI18n() {
  const ctx = useContext(I18nContext)
  if (!ctx) throw new Error("I18nContext missing")
  return ctx
}

export function App({ store }: { store: AppStore }) {
  const [ready, setReady] = useState(false)
  const [, force] = useState(0)

  // 联调调试钩子（生产无害）
  useEffect(() => {
    ;(window as unknown as { __store?: AppStore }).__store = store
  }, [store])

  useEffect(() => {
    // emit 合帧（2026-09-04）：一次作用域切换的同步段/快照落地/二段恢复各发
    // emit，逐次全树渲染是切换卡顿主源（实测每按键 ~5 次）——订阅侧 rAF 批处
    // 理，一帧内任意次 emit 只渲染一次。store 保持同步通知（测试与顺序语义不
    // 变）；无 rAF 环境由安全网定时器兜底
    //
    // 安全网（2026-09-05，design-welcome-screen §10 E2E 实测）：隐藏/被遮挡
    // 窗口的 rAF 会被 Chromium 节流至停（实测连 disable-features=Calculate
    // NativeWinOcclusion 都不保证恢复）——只挂 rAF 时 scheduled 卡死 true，
    // 此后一切 emit 短路、UI 永久停在旧态。补一路 setTimeout 兜底：可见窗口
    // rAF 先到双清无感；不可见窗口后台节流（≥1s）也保证最终渲染
    let scheduled = false
    let handle: number | null = null
    let timerHandle: ReturnType<typeof setTimeout> | null = null
    const flush = () => {
      if (!scheduled) return
      scheduled = false
      if (handle != null) {
        if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle)
        else clearTimeout(handle)
      }
      handle = null
      if (timerHandle != null) clearTimeout(timerHandle)
      timerHandle = null
      force((n) => n + 1)
    }
    const unsub = store.subscribe(() => {
      if (scheduled) return
      scheduled = true
      if (typeof requestAnimationFrame === "function") handle = requestAnimationFrame(flush)
      timerHandle = setTimeout(flush, 250)
    })
    store.mountReconciler()
    void store.init().finally(() => setReady(true))
    const onFocus = () => {
      store.kickReconnect()
      // worktree 删除检测（design-worktree-sync §2）：删除无 SSE 事件，窗口 focus 时
      // 刷新 listProjects() diff 补偿他端删除（切回应用即见最新态）
      void store.syncWorktrees()
    }
    window.addEventListener("focus", onFocus)
    return () => {
      unsub()
      window.removeEventListener("focus", onFocus)
      // 卸载后不再触发渲染（React 18+ 对卸载后 setState 已是 no-op，此处取消
      // 只为整洁）
      if (handle != null) {
        if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle)
        else clearTimeout(handle)
      }
      if (timerHandle != null) clearTimeout(timerHandle)
    }
  }, [store])

  const locale: Locale = useMemo(() => {
    if (store.localeMode !== "auto") return store.localeMode
    return navigator.language.startsWith("zh") ? "zh" : "en"
  }, [store.localeMode])

  // 独立更新。只切换界面主题时不触发 Mermaid 的 data-theme 观察器。
  useLayoutEffect(() => {
    const root = document.documentElement
    if (root.dataset.themeFamily === store.themeFamily) return
    const view = document.querySelector<HTMLElement>(".message-list, .file-view:has(> .file-md)")
    const atBottom = view?.classList.contains("message-list") &&
      view.scrollHeight - view.scrollTop - view.clientHeight <= 1
    const anchor = view && !atBottom ? captureReading(view) : undefined
    root.dataset.themeFamily = store.themeFamily
    if (!view) return
    if (atBottom) view.scrollTop = view.scrollHeight
    else restoreReading(view, anchor)
  }, [store.themeFamily])

  useLayoutEffect(() => {
    const root = document.documentElement
    const mode = store.themeMode
    if (mode !== "auto") {
      root.dataset.theme = mode
      return
    }
    const mq = window.matchMedia("(prefers-color-scheme: dark)")
    const apply = () => {
      root.dataset.theme = mq.matches ? "dark" : "light"
    }
    apply()
    mq.addEventListener("change", apply)
    return () => mq.removeEventListener("change", apply)
  }, [store.themeMode])

  const i18nValue = useMemo(() => ({ t: getCatalog(locale), locale }), [locale])

  if (!ready) {
    return <div className="boot">…</div>
  }

  return (
    <StoreContext.Provider value={store}>
      <I18nContext.Provider value={i18nValue}>
        {/* 欢迎屏（design-welcome-screen，2026-09-05 修订）：无激活 profile（无服
            务器）时全页替代三栏 Shell，三栏空壳不再存在；TitleBar 保留（frameless
            拖拽区/窗口控制不可缺）；设置弹窗同样有宿主（欢迎页与 provider/默认
            模型引导都会打开设置） */}
        {store.welcomeOpen ? (
          <div className="app-root">
            <TitleBar />
            <WelcomeScreen />
            {store.settingsOpen && <SettingsDialog />}
          </div>
        ) : (
          <ThemeFamilyContext value={store.themeFamily}>
            <Shell />
          </ThemeFamilyContext>
        )}
      </I18nContext.Provider>
    </StoreContext.Provider>
  )
}

function Shell() {
  const store = useStore()
  // 全局快捷键（design-keyboard-shortcuts）：注册于 provider 内，store/t 就绪
  useShortcuts()
  // 窗口宽度自动收放（design-layout-collapse §2.6）：监听挂 Shell（三栏存
  // 在处；欢迎屏分支无三栏不挂）。init 后一次初评覆盖"重启即窄窗"；此后
  // resize 边沿触发。面板拖拽调宽不产生 window resize（元素尺寸变化不冒泡
  // 为窗口事件），天然不触发——面板宽是直接操纵的显式意图，拖宽压窄中栏
  // 由用户自行权衡；拖宽抬高阈值后需先经历一次宽于新阈值的评估、再缩窄
  // 才构成宽→窄边沿（prev 记录的是拖宽前的窗口宽，不随面板宽重算）
  useEffect(() => {
    store.applyAutoCollapse(window.innerWidth)
    const onResize = () => store.applyAutoCollapse(window.innerWidth)
    window.addEventListener("resize", onResize)
    return () => window.removeEventListener("resize", onResize)
  }, [store])
  // 三栏栅格（design-layout-collapse §2.3）：折叠列宽 0；展开列用 store 记忆宽度。
  // 内联覆盖 app.css 的默认 grid-template-columns（CSS 变量无第二写入点，单一来源）
  const left = store.layoutLeftCollapsed ? "0px" : `${store.layoutLeftWidth}px`
  const right = store.layoutRightCollapsed ? "0px" : `${store.layoutRightWidth}px`
  return (
    <div className="app-root">
      {/* 标题栏全平台渲染（面板开关载体）；窗口控制在其内部按平台门控 */}
      <TitleBar />
      <div
        className="app-shell"
        style={{ gridTemplateColumns: `${left} minmax(0, 1fr) ${right}` }}
      >
        <Sidebar />
        <Workspace />
        <FilePanel />
      </div>
      {/* 设置弹窗挂 Shell 层（2026-09-06 修订，原在 Workspace 主分支末尾）：单点
          渲染覆盖 Workspace 全部分支（无项目空态提前 return 曾漏渲染——左栏齿轮/
          状态行/空态「打开设置」置位 settingsOpen 却无 UI）；dialog-mask 为 fixed，
          位置无碍。欢迎屏分支 Shell 未挂载，各自渲染 */}
      {store.settingsOpen && <SettingsDialog />}
    </div>
  )
}

