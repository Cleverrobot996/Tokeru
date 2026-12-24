# Tokeru 0.2.0

修复了大量已知bug。

2026-12-24 重新打包发布：在 0.2.0 基础上并入本轮交互重构、复查补修与对应回归测试，并以本次构建替换原 0.2.0 发布。

## 交付物

| 文件 | 说明 |
| --- | --- |
| `Tokeru_0.2.0_x64-setup.exe` | Windows x64 NSIS 安装包，未签名；由 GitHub Actions 的 Release workflow 在推送 `v0.2.0` 标签后构建并上传到 GitHub Release |

GitHub Release：https://github.com/Cleverrobot996/Tokeru/releases/tag/v0.2.0

安装包按当前用户安装到 `%LOCALAPPDATA%\Tokeru\app-0.2.0`，旧版本目录保留；卸载不会删除 `%APPDATA%\com.tokero.app` 中的数据。

## 验证

- `pnpm exec tsc --noEmit` 通过。
- `pnpm test -- --reporter=dot`：16 个测试文件、94 项测试全部通过。
- `pnpm build` 通过。
- `cargo test --manifest-path src-tauri/Cargo.toml`：56 项测试全部通过。
- `git diff --check` 通过。
- `.github/workflows/release.yml` 保持 `releaseName: "Tokeru ${{ github.ref_name }}"`、`releaseBody: "修复了大量已知bug"`、`releaseDraft: false`、`prerelease: false`、`args: --bundles nsis`。

## 文件

- 变更：`CHANGELOG.md`
- 源码地图：`docs/SOURCE-MAP.md`
- MCP：`docs/MCP.md`
- 第三方声明：`THIRD_PARTY_NOTICES.md`
