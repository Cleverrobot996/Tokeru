<p align="center"><img src="branding/icon-d1-dark.svg" width="112" height="112" alt="Tokeru"></p>
<h1 align="center">Tokeru</h1>

<p align="center">与AI协作，把任意试卷、讲义或题库变成可练的题目，同时保留原卷的阅读体验。</p>

<p align="center">
  <a href="https://github.com/Cleverrobot996/Tokeru/releases"><img src="https://img.shields.io/github/v/release/Cleverrobot996/Tokeru?style=flat-square" alt="Release"></a>
  <a href="https://github.com/Cleverrobot996/Tokeru/blob/main/LICENSE"><img src="https://img.shields.io/github/license/Cleverrobot996/Tokeru?style=flat-square" alt="License"></a>
  <a href="https://github.com/Cleverrobot996/Tokeru/actions/workflows/ci.yml"><img src="https://github.com/Cleverrobot996/Tokeru/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <img src="https://img.shields.io/badge/platform-Windows%2010%2F11-5c6bc0?style=flat-square" alt="Windows 10/11">
</p>


![首页](docs/screenshots/home.png)

| 导入材料 | 考试工作台 |
| --- | --- |
| ![导入](docs/screenshots/import.png) | ![考试](docs/screenshots/exam.png) |

## 下载

从 [Releases](https://github.com/Cleverrobot996/Tokeru/releases) 下载：

`Tokeru_0.2.0_x64-setup.exe`

## 功能

- **导入任意材料**：拖入 PDF、Markdown、TXT、JSON 提取文字，或直接粘贴按导入规范写的文字；复制提示词交给任意 AI 或 MCP Agent 清洗。
- **原卷优先**：练习时按试卷原样排版。支持公式（KaTeX）、表格、题图，可切换高对比、字号、行高、段距、纸宽与字体。
- **题库与标签**：用标签分类你的题目与试卷，固定「学科 / 题型 / 难度」三栏，可增加自定义标签栏。
- **练习与判分**：整卷、自选、错题复习、限时练习；客观题本地判分，主观题可自评或让 AI 判卷。
- **记录与错题**：练习记录按日期归档，可多选写进错题本；错题本支持待复习 / 已掌握 / 全部，也能直接组一套复习练习。
- **AI 可选**：答案讲解、写作自评、评分分配、AI 判卷、标签整理、视觉分图；支持 DeepSeek、OpenAI 兼容、Anthropic 兼容、Ollama、阿里云百炼。
- **MCP 连接**：外部 Agent 可以读题库、导出试卷、校验并写入导入、修改内容；22 个工具，附一键复制的客户端配置。详见 [docs/MCP.md](docs/MCP.md)。
- **本地数据**：备份会生成包含题库数据库、被引用听力音频（含练习快照归档的音频）与清单的迁移包；恢复先校验并暂存音频，失败时题库、记录与音频保持原状、不半途覆盖；成功时提示缺失音频，本机 AI Key 与 MCP 运行配置保留不变。

## 快速开始

### 从源码运行

需要 Windows 10/11、WebView2 Runtime、Node.js 22+、pnpm 10+、Rust stable，以及带 C++ 桌面开发负载的 Visual Studio Build Tools。

```powershell
pnpm install
pnpm tauri dev
```

只做前端界面预览：

```powershell
pnpm dev
# http://127.0.0.1:1420
```

浏览器预览使用 `src/lib/mock.ts` 的演示数据，不写 SQLite；桌面版才连接真实数据库。

### 构建

```powershell
pnpm exec tsc --noEmit
pnpm test
cargo test --manifest-path src-tauri/Cargo.toml

pnpm tauri build --no-bundle        # 便携版 exe
pnpm tauri build --bundles nsis     # NSIS 安装包
```

产物：

- `src-tauri/target/release/tokeru.exe`
- `src-tauri/target/release/bundle/nsis/Tokeru_0.2.0_x64-setup.exe`

### 导入第一份材料

1. 打开「导入」，把 PDF / Markdown / TXT / JSON 拖进材料框，或直接粘贴原文。
2. 若材料不是规范 JSON，点「复制清洗提示词」交给任意 AI，或让连接了MCP的agent清洗。
3. 在「预览校验」里检查试卷，确认后写入题库。
4. 需要样例时，可在仓库的 `data/seed/math_2024.json` 手动导入。

导入格式说明见 [shared/import-spec.md](shared/import-spec.md)。

## 数据与 AI

数据默认位置：

```text
%APPDATA%\com.tokero.app\tokero.db
%APPDATA%\com.tokero.app\media\
%APPDATA%\com.tokero.app\backups\
%APPDATA%\com.tokero.app\webview\default\   # 稳定的 WebView2 本地偏好目录
```

换电脑迁移：把 `backups` 下的整个迁移包文件夹复制到新电脑同一位置，再在「设置 → 数据与备份」里恢复。迁移包内含 `tokero.db`、`media/` 中被题库或练习快照引用的听力音频和 `manifest.json`；旧版仅含数据库的 `.db` 备份仍可恢复，但不会带回音频。恢复不会回滚本机的 AI Key 与 MCP 开关/端口/只读/Token。恢复是整体生效的：会先检查所有音频目标并暂存文件，任何一步失败（包括第二个音频写入失败）都会还原数据库、记录与音频，并报告失败原因；建议备份前先关闭正在使用音频的其他程序。

开发或自动化测试可用环境变量 `TOKERU_DATA_DIR` 指向独立目录：

```powershell
$env:TOKERU_DATA_DIR = "$PWD\.smoke-run"
.\src-tauri\target\release\tokeru.exe
```


## MCP

设置页打开「MCP 连接」后，外部 Agent 可按下面的形式连接：

```text
http://127.0.0.1:17890/mcp
Authorization: Bearer tk_...
```

默认只读；导入、改题、改名等写操作需要在设置页显式关闭只读。工具列表、客户端配置、鉴权与排错见 [docs/MCP.md](docs/MCP.md)。

## 项目结构

```text
src/                    React 前端
  pages/                首页、题库、考试、速查、记录、错题、导入、设置
  components/           Shell、排版、弹窗、图表等
  lib/                  API 封装、类型、mock、导入提示词、富文本消毒
  styles/               设计令牌与页面样式
src-tauri/src/          Rust 后端
  commands.rs           Tauri 命令
  repo.rs / db.rs       SQLite 读写与迁移
  models.rs             数据模型
  ai.rs                 多协议 AI 调用（OpenAI / Anthropic / Ollama / DashScope）
  mcp.rs                内嵌 MCP Server
src-tauri/nsis/         安装器钩子
shared/import-spec.md   导入规范
data/seed/              可选导入样例（不随应用内置）
docs/                   使用与开发文档；archive/ 为历史记录
branding/               图标与品牌设计稿
```

更细的模块、命令与数据流见 [docs/SOURCE-MAP.md](docs/SOURCE-MAP.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/README.md](docs/README.md) | 文档索引：使用、开发与历史记录 |
| [AGENTS.md](AGENTS.md) | 给协作 Agent 的入口、源码地图与验证命令 |
| [docs/SOURCE-MAP.md](docs/SOURCE-MAP.md) | 模块、命令、数据流与历史增量 |
| [docs/MCP.md](docs/MCP.md) | MCP 工具、鉴权与客户端配置 |
| [shared/import-spec.md](shared/import-spec.md) | 导入 JSON / Markdown 规范 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 开发、提交与 PR 约定 |
| [CHANGELOG.md](CHANGELOG.md) | 版本变更记录 |
| [docs/archive/README.md](docs/archive/README.md) | 3.1–4.0 内部构建记录（仅追溯） |


## 许可证

**AGPL-3.0**
分发或衍生请保留 [LICENSE](LICENSE)、[NOTICE](NOTICE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)，并注明来源：

> Tokeru — https://github.com/Cleverrobot996/Tokeru

Copyright 2026 Cleverrobot996.
