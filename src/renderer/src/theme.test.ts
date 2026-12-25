import { afterEach, describe, expect, it, vi } from "vitest"
import { AppStore } from "./store/app-store"
import { captureReading, restoreReading } from "./reading-anchor"

afterEach(() => {
  vi.unstubAllGlobals()
  delete document.documentElement.dataset.themeFamily
})

describe("外观偏好", () => {
  it.each([
    [null, null, "auto", "default"],
    ["auto", null, "auto", "default"],
    ["dark", null, "dark", "default"],
    ["light", null, "light", "default"],
    ["dark", "unknown", "dark", "default"],
    ["unknown", "ocean", "auto", "ocean"],
  ])("读取 %s / %s，不覆盖存量配置", async (mode, family, expectedMode, expectedFamily) => {
    const storeSet = vi.fn()
    vi.stubGlobal("desktop", {
      storeGet: async (key: string) => key === "theme.mode" ? mode : family,
      storeSet,
    })
    const store = new AppStore()
    await store.loadTheme()
    expect([store.themeMode, store.themeFamily]).toEqual([expectedMode, expectedFamily])
    expect(storeSet).not.toHaveBeenCalled()
  })

  for (const family of ["default", "ocean"] as const) {
    for (const mode of ["auto", "light", "dark"] as const) {
      it(`${family} / ${mode} 独立保存并恢复`, async () => {
        const values = new Map<string, string>()
        vi.stubGlobal("desktop", {
          storeGet: async (key: string) => values.get(key),
          storeSet: async (key: string, value: string) => { values.set(key, value) },
        })
        const store = new AppStore()
        await store.setThemeMode(mode)
        await store.setThemeFamily(family)
        expect(values.size).toBe(2)
        const restored = new AppStore()
        await restored.loadTheme()
        expect([restored.themeMode, restored.themeFamily]).toEqual([mode, family])
      })
    }
  }

  it("更早的保存失败不会覆盖新选择，另一项失败独立提示", async () => {
    let reject!: () => void
    const old = new Promise<void>((_, fail) => { reject = fail })
    vi.stubGlobal("desktop", {
      storeSet: vi.fn().mockReturnValueOnce(old).mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error()),
    })
    const store = new AppStore()
    const first = store.setThemeFamily("ocean")
    await store.setThemeFamily("default")
    await store.setThemeMode("dark")
    reject()
    await first
    expect(store.themeFamily).toBe("default")
    expect(store.themeMode).toBe("dark")
    expect(store.themeSaveFailed).toEqual({ family: false, mode: true })
  })
})

it("阅读锚点仅在排版切换时补偿段落位置和段内进度", () => {
  const view = document.createElement("div")
  view.innerHTML = '<div class="markdown-body"><p>一</p><p>二</p></div>'
  Object.defineProperty(view, "clientHeight", { value: 500 })
  view.scrollTop = 120
  const [first, second] = view.querySelectorAll("p")
  first!.getBoundingClientRect = () => new DOMRect(0, -120, 800, 100)
  second!.getBoundingClientRect = () => new DOMRect(0, -20, 800, 100)
  document.documentElement.dataset.themeFamily = "default"
  const anchor = captureReading(view)
  second!.getBoundingClientRect = () => new DOMRect(0, 80, 600, 150)
  restoreReading(view, anchor)
  expect(view.scrollTop).toBe(120)
  document.documentElement.dataset.themeFamily = "ocean"
  restoreReading(view, anchor)
  expect(view.scrollTop).toBe(230)
})

it("紧凑列表以叶子项定位，折叠气泡的隐藏段落不参与排序", () => {
  const view = document.createElement("div")
  view.innerHTML = `
    <div class="msg user">
      <div class="bubble collapsed"><div class="markdown-body"><p>隐藏</p></div></div>
    </div>
    <div class="markdown-body"><ul><li>第一项</li><li>第二项</li></ul></div>`
  Object.defineProperty(view, "clientHeight", { value: 500 })
  view.scrollTop = 100
  const rect = (selector: string, y: number) => {
    view.querySelector(selector)!.getBoundingClientRect = () => new DOMRect(0, y, 600, 40)
  }
  rect(".bubble", -100)
  rect("p", 800)
  rect("li:first-child", -60)
  rect("li:last-child", -20)
  expect(captureReading(view)).toMatchObject({ index: 2, fraction: 0.5 })
})
