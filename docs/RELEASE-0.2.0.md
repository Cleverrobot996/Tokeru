# Tokeru 0.2.0

修复了大量已知bug。

## 交付物

| 文件 | 说明 |
| --- | --- |
| `Tokeru_0.2.0_x64-setup.exe` | Windows x64 NSIS 安装包，未签名；由 GitHub Actions 的 Release workflow 在推送 `v0.2.0` 标签后构建并上传到 GitHub Release |

GitHub Release：https://github.com/Cleverrobot996/Tokeru/releases/tag/v0.2.0

安装包按当前用户安装到 `%LOCALAPPDATA%\Tokeru\app-0.2.0`，旧版本目录保留；卸载不会删除 `%APPDATA%\com.tokero.app` 中的数据。

## 验证

- `pnpm exec tsc --noEmit` 通过。
- `pnpm test`：7 个测试文件、21 项测试全部通过。
- `pnpm build` 通过。
- `cargo test --manifest-path src-tauri/Cargo.toml`：54 项测试全部通过。
- `cargo build --locked --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol` 桌面调试构建通过。
- `git diff --check` 通过。
- `.github/workflows/release.yml` YAML 解析通过，`releaseBody` 仅为「修复了大量已知bug」。

## 文件

- 变更：`CHANGELOG.md`
- 源码地图：`docs/SOURCE-MAP.md`
- MCP：`docs/MCP.md`
- 第三方声明：`THIRD_PARTY_NOTICES.md`
