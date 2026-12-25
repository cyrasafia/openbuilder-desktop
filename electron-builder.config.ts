import type { Configuration } from "electron-builder"

/**
 * Linux：仅产出 unpacked 运行时（--dir）；Arch 打包由 packaging/arch/PKGBUILD +
 * makepkg 完成（electron-builder 的 pacman target 依赖 fpm/ruby，其 libcrypt.so.1
 * 依赖在 Arch 上需 libxcrypt-compat，故绕开）。
 * macOS（2026-11-30 起，跨平台定位，见 design-architecture.md §1）：dmg 双架构
 * （x64 + arm64）；无 Apple 开发者证书。
 * 签名（2026-12-25 修，identity: null → "-"）：electron-builder 26.15 起移除了
 * 无证书时的 ad-hoc 自动兜底（fallBackToAdhoc），identity: null = 完全跳过签名，
 * 产物只剩 Electron 二进制编译期的 linker 残留签名（Identifier=Electron、
 * Sealed Resources=none），bundle 未封存——浏览器下载（quarantine）后 Gatekeeper
 * 判「已损坏」，且连「仍要打开」都不给；"-" 显式触发完整 ad-hoc 签名，bundle
 * 封存（codesign --verify --deep --strict 通过），下载后降级为可放行的
 * 「无法验证开发者」提示。CI 验签防回归见 release.yml mac job；彻底零提示需
 * Developer ID 签名 + 公证（后续项）。
 * 可启动性前提：ad-hoc + hardenedRuntime（electron-builder 默认开启）的可启动性
 * 依赖其默认 entitlements 模板的 disable-library-validation（本仓库 build/ 无
 * 自定义 entitlements，走模板，实测可启动）；若将来加自定义 entitlements 且缺
 * 该项，CI 验签仍绿（codesign verify 只验封存完整性，不验可启动性），用户侧
 * dyld 阶段拒载 Electron Framework。ad-hoc 时 electron-builder 打的 hardened
 * runtime warning 为良性，CI 日志出现属预期。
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
    // "-" = 显式 ad-hoc 签名；identity: null 在 electron-builder 26.15+ 完全跳过
    // 签名，产物 bundle 未封存，下载后 Gatekeeper 判「已损坏」（见文件头注释）
    identity: "-",
  },
}

export default config
