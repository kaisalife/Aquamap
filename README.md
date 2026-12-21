# 淼图-Aqua Map · Tauri 移植版

《逃离塔科夫》离线地图助手，把原版 Electron 外壳用 **Rust + Tauri 2** 重写：读日志自动切图、截图定位、任务勾选、雷达小地图、资料库、OCR 查价、房间联机、三狗追踪、截图识图添任务。

> **状态：归档 / 基本不再维护。**
> 这是原版 [淼图-Aqua Map](https://github.com/Watermiao1/Aquamap)（Electron，MIT）的个人移植版，仅为学习与自用，不保证后续更新。
> **本版已移除原版的联网更新检查**：不会请求任何上游仓库的 Releases，也不做自动替换；需要新版本请自行查看 [发布页](https://github.com/kaisalife/Aquamap/releases)。

---

## 与 Electron 原版的区别

| | Electron 原版 | 本移植版 |
| --- | --- | --- |
| 外壳 | Electron 41 + Node | Rust + Tauri 2（WebView2） |
| 体积 | 188.8 MB + 66 MB 运行库 | 单 exe ≈ 11.4 MB |
| 冷启动出窗 | 4.9–7.5 s | 0.045–0.14 s |
| 渲染层 | `renderer/*.js` | 同一套渲染层（`web/` 为生成物） |
| 更新 | 联网检查 + 下载替换 | **无联网更新**，只保留发布页链接 |
| 数据抓取 | `tools/fetch-*.js`（Node） | 内置换价刷新；每日抓取仍沿用原项目脚本 |

功能对齐情况、实测数据与排错方法见 [`docs/迁移与配置引导教程.md`](docs/迁移与配置引导教程.md) 与 [`docs/性能实测报告.md`](docs/性能实测报告.md)。

## 主要功能

- **自动切图 / 分层**：读游戏 `build\Logs` 会话日志，进图自动识别地图、按高度自动选层
- **截图定位**：读截图文件名里的坐标，在地图上标出拍照位置
- **任务栏**：按本图 / 有地点 / 商人筛选，勾选后画到地图，汇总“本图要带”的钥匙
- **雷达小地图**（F6）、**大地图**（F7）、区域点击穿透
- **OCR 查价**（F3）：悬停物品名读价，跳蚤价 / 24h 均价 / 商人收购
- **资料库**：物品价格、钥匙获取与用途、Boss、藏身处、任务线
- **改枪指南**（顶栏「改枪」）：搜一把枪 → 三套自动算的常用改法（后坐力 / 人机 / 性价比）+ 每个配件装哪个槽、按什么顺序装
- **截图添任务**：批量截图 → 识别任务进度 → 存疑只列不勾
- **三狗追踪**、**房间联机**（含本机服务端）、**跳蚤价自动刷新**（启动一轮 + 每 10 分钟）
- **新手引导**：首次启动六步配置向导 + 主界面聚光灯巡览（`Ctrl+Shift+O` / `Ctrl+Shift+T`）

## 下载与运行

1. 到 [发布页](https://github.com/kaisalife/Aquamap/releases) 下载：
   - `aquamap-tauri-2.6.8-win-x64.zip`：**主包**，含 exe + `data\`（地图 / 价格快照）+ 文档；
   - `aquamap-tauri-2.6.8-ocr-pack.zip`：**可选**，识物（F3）用的 `paddle_ocr` 运行库与模型。
2. 解压到任意目录（不要放在需要管理员权限的路径），双击 `aquamap-tauri.exe`；
   用了 OCR 包的话，把里面的 `paddle_ocr\`、`paddle_ocr_models\` 放到 exe 旁边。
3. **数据目录**：程序会在 exe 旁边找 `data\`（内含 `maps-dump.json`、`tiles\`、`maps\` 等）。
   主包已自带；如果只拿到 exe，把原版项目里的 `data` 目录整个放到 exe 旁边，
   或设置环境变量 `AQUAMAP_DATA` 指向它。

首次启动会弹出配置向导：选日志目录（`…\Escape from Tarkov\build\Logs`）、截图目录、模式与热键。
配置、标注、日志写在 exe 旁边的 `aquamap-data\`；开发态（`cargo run`）写在 `Aquamap-Tauri\.appdata\`。

## 常用键

| 键 | 作用 |
| --- | --- |
| `F6` | 开关雷达小地图 |
| `F7` | 开关大地图 |
| `F3` | OCR 查价（鼠标悬停物品名） |
| `Ctrl+Shift+O` | 重新运行新手向导 |
| `Ctrl+Shift+T` | 重看界面巡览 |

单字母热键（如 `M`）只在游戏前台生效，不影响平时打字；具体可在「设置 → 热键」里改。

## 从源码构建

需要 Rust 工具链（MSVC）、Node.js（仅用于同步前端资源）与 WebView2 运行时（Win10/11 自带）。

```powershell
# 1) 生成 web/（把渲染层与 bridge 脚本拷进 Tauri 资源目录）
node scripts/sync-web.js

# 2) 构建（发布版用自定义协议内嵌资源）
cd src-tauri
cargo build --release --features custom-protocol
# 产物：src-tauri/target/release/aquamap-tauri.exe
```

`web/` 已随仓库提交，因此**不克隆原 Electron 项目也能构建**；只有在你改了 `renderer/` 时才需要重跑
`sync-web.js`（该脚本默认从同级目录的 `Aquamap/renderer` 读取源码，可用 `--src` 指定）。

自检与测试：

```powershell
cargo test                                   # 单元测试
cargo run -- --selftest                      # 无界面自检（地图索引 / 解析 / 房间协议…）
cargo run -- --ocr-test <png>                # OCR 冒烟测试
cargo run -- --open-library --open-bigmap    # 直接开某个窗口，省得手点
```

## 目录结构

```
src-tauri/src/      Rust：命令分发、窗口、热键、日志监听、地图索引、OCR、房间/服务端、更新（已停用）
bridge/             Tauri 侧注入脚本：api 桥接、新手向导、界面巡览
web/                生成物：index.html / minimap / library / ocr-price + 渲染层（勿手改）
scripts/sync-web.js 生成 web/ 并注入 bridge 脚本
docs/               迁移与配置教程、性能实测报告
```

## 已知限制

- 只发布 Windows x64；macOS / Linux 未验证。
- 自动替换 exe 需要发布流水线，本版不做；更新检查已停用。
- `data/` 下的每日抓取脚本仍由原项目 `tools/` 维护，本仓库不包含。
- 游戏大版本更新可能导致地图/物品数据过期，需要原项目的抓取脚本重新生成快照。

## 许可

本项目以 **Apache License 2.0** 发布，见 [LICENSE](LICENSE)。

原版淼图-Aqua Map（Electron）为 **MIT** 许可，版权归 **NepPure** 所有；
其上游 [tarkov-offline-map](https://github.com/NepPure/tarkov-offline-map) 同为 MIT。
原许可原文与版权声明完整保留在 [LICENSE-MIT](LICENSE-MIT)，归属说明见 [NOTICE](NOTICE)。

## 致谢

- [NepPure](https://github.com/NepPure)：原版淼图-Aqua Map 与 tarkov-offline-map 的作者
- [Watermiao1/Aquamap](https://github.com/Watermiao1/Aquamap)：本移植所依据的 Electron 版
- [tarkov.dev](https://tarkov.dev)：物品与价格数据
- 以及上游地图数据、Wiki 攻略快照的所有贡献者

《逃离塔科夫》相关名称、图像与地图素材版权归 **Battlestate Games** 所有；
本项目与其无任何关联，仅供个人离线辅助使用，请勿用于商业用途。
