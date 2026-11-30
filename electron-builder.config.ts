import type { Configuration } from "electron-builder"

/**
 * Linux：仅产出 unpacked 运行时（--dir）；Arch 打包由 packaging/arch/PKGBUILD +
 * makepkg 完成（electron-builder 的 pacman target 依赖 fpm/ruby，其 libcrypt.so.1
 * 依赖在 Arch 上需 libxcrypt-compat，故绕开）。
 * macOS（2026-11-30 起，跨平台定位，见 design-architecture.md §1）：dmg 双架构
 * （x64 + arm64）；无 Apple 开发者证书，identity: null 出未签名包（首次打开需
 * 右键打开或 xattr -cr 清 quarantine）；后续签名/公证在本段接线，CI 构建见
 * .github/workflows/release.yml。
 */
const config: Configuration = {
  appId: "dev.openbuilder.desktop",
  productName: "openbuilder-desktop",
  copyright: "MIT",
  directories: {
    output: "release",
    buildResources: "build",
  },
  files: ["out/**"],
  // 运行时窗口图标（main 进程 windowIconPath；开发态直接读 build/icons/512.png）
  extraResources: [{ from: "build/icons/512.png", to: "icon.png" }],
  linux: {
    target: [{ target: "dir", arch: ["x64"] }],
    category: "Development",
    icon: "build/icon.png",
  },
  mac: {
    target: [{ target: "dmg", arch: ["x64", "arm64"] }],
    category: "Development",
    icon: "build/icon.icns",
    identity: null,
  },
}

export default config
