import { createContext } from "react"
import type { StoreShape } from "@shared/ipc"

// 仅供需要切换 DOM 的组件使用。纯视觉属性由根节点的 CSS 令牌负责。
export const ThemeFamilyContext = createContext<StoreShape["theme.family"]>("default")
