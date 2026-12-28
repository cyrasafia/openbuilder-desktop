/** 排版切换时的临时阅读位置。只保存序号和相对位置，不持有 DOM 或文档正文。
 * 同主题切 Tab 仍走原像素偏移（迟加载图表不能反复补偿高度）。 */
export interface ReadingAnchor {
  family: string
  index: number
  offset: number
  fraction: number
}

function blocks(view: HTMLElement) {
  // 用户气泡仅计外层。折叠内容仍参与布局，隐藏段落的底边可能越过下一条消息。
  // 紧凑列表没有 p，选叶子 li，避免父子项重叠打乱二分顺序。
  return view.querySelectorAll(
    ".msg.user .bubble, .markdown-body:not(.bubble *) :is(" +
    "p, h1, h2, h3, h4, h5, h6, pre, table, li:not(:has(li, p, pre, table)))",
  )
}

export function captureReading(view: HTMLElement): ReadingAnchor | undefined {
  if (view.scrollTop <= 0) return
  const items = blocks(view)
  const top = view.getBoundingClientRect().top
  // 只在切换主题或离开阅读页时测量，避免在滚动和流式更新中逐段读取布局。
  let lo = 0
  let hi = items.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (items[mid]!.getBoundingClientRect().bottom <= top) lo = mid + 1
    else hi = mid
  }
  const rect = items[lo]?.getBoundingClientRect()
  if (!rect || !rect.height || rect.top >= top + view.clientHeight) return
  return {
    family: document.documentElement.dataset.themeFamily ?? "default",
    index: lo,
    offset: Math.max(0, rect.top - top),
    fraction: Math.max(0, (top - rect.top) / rect.height),
  }
}

export function restoreReading(view: HTMLElement, anchor?: ReadingAnchor) {
  if (!anchor || anchor.family === document.documentElement.dataset.themeFamily) return
  const rect = blocks(view)[anchor.index]?.getBoundingClientRect()
  if (!rect?.height) return
  view.scrollTop += rect.top - view.getBoundingClientRect().top + rect.height * anchor.fraction - anchor.offset
}
