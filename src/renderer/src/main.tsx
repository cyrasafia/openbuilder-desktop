import React from "react"
import { createRoot } from "react-dom/client"
import { AppStore } from "./store/app-store"
import { App } from "./app"
import { ensureDesktopApi } from "./browser-shim"
import "./styles/tokens.css"
import "./styles/vendor/github-markdown-light.css"
import "./styles/vendor/github-markdown-dark.css"
import "./styles/app.css"
import "./styles/ocean.css"

ensureDesktopApi()

const store = new AppStore()
void store.loadTheme().then(() => {
  createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <App store={store} />
    </React.StrictMode>,
  )
})
