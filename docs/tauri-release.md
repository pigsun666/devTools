# Tauri 迁移、构建与发布

## 应用身份

| 项目 | 正式身份 | 独立试用 |
| --- | --- | --- |
| 命令 | `npm run make` | `npm run make:pg` |
| 产品名 | DevTools Workbench | DevTools Workbench Tauri |
| 标识符和凭据服务 | `dev.devtools.workbench` | `dev.devtools.workbench.pgprototype` |
| 主程序 | `devtools-workbench` | `devtools-pg-prototype` |
| 更新地址（仓库相对路径） | `releases/latest/download/latest.json` | `releases/download/tauri-preview/latest.json` |

正式身份沿用 Electron 的名称和 Mac Bundle ID。两个 Tauri 通道使用独立的应用数据目录、系统密钥、更新公钥和卸载入口。0.2.17 测试版继续使用原来的配置，不会被切到正式通道。**使用正式身份的 Actions 构件也会占用正式安装位置**。并行体验请使用独立试用包。

## Electron 迁移

按照[用户步骤](../README.md#从-electron-旧版升级)先导出、后替换、再导入。迁移助手单独提供，安装 Tauri 工作台不包含 Electron。它以原产品名访问系统加密服务，复制原 Chromium 配置到临时目录，用同一账号的 Electron safeStorage 解密旧版 `connections.v1.json` 和 `queries.v1.json`。源目录为 Windows 的 `%APPDATA%\DevTools Workbench` 或 Mac 的 `~/Library/Application Support/DevTools Workbench`。系统请求授权时请先核实助手来源。仅复制旧文件到另一台电脑无法解锁。

- 迁移三种连接及凭据、TLS 和 SSH 配置、收藏 SQL、查询草稿、历史、主题和工作区布局。不会迁移旧的独立 TLS 工具、活动会话、未提交事务、远程数据库内容或原型版凭据。不会执行 SQL 或恢复写入权限。
- 助手使用独立口令保护快照。口令限 12 至 256 个 UTF-8 字节，建议使用足够长的随机口令。文件最长 64 MiB，其中界面数据最多 16 MiB。忘记口令需在原账号重新导出。
- Rust 先验证归档和全部配置，保留原 UUID 与收藏关联。重复记录跳过，同 ID 内容冲突整批拒绝。已删除连接留下的收藏和草稿跳过。无效配置要在旧版修正后重导。
- 确认前不写入导入记录。预览五分钟有效，一次确认只接受同一份快照。导入连接和收藏使用系统凭据保护的加密文件，原子替换。草稿和历史沿用 WebView 本地存储，不覆盖同名记录。主题和布局在空配置时默认勾选，可取消。界面存储失败会阻止提交，后端返回错误时回退已写入的界面数据。
- 出现异常退出时保留原始文件并重新预览，核对跳过数量。两个存储区不共享文件系统事务。确认新版本能正常打开前不要删除备份。回退到 Electron 需手动重装，后续新增记录不会反向迁移。

开发环境可用 `npm run migration:electron` 启动助手。运行 `node scripts/migration/smoke.mjs` 可在独立测试目录中模拟旧版写入、另一个进程导出、核对解密结果和原文件摘要。该测试不使用真实用户凭据。

## 不发布的构建

1. 安装 Node.js 24、Rust stable、平台编译工具和 Perl，执行 `npm ci`。本机用 `npm run make -- --ci --bundles app -- --locked` 或 Windows 的 `npm run make:win`。运行 `npm run make:migration -- x64` 或 Mac 的 `-- arm64` 另行生成助手。
2. `prototype/tauri-postgres` 带 `[tauri-stable-check]` 的提交启动正式身份演练。三个原生平台分别运行迁移测试、构建、验证应用和助手。Windows 额外验证旧版拦截、启动和卸载。普通试用包继续用 [tauri-preview 工作流](tauri-workbench.md#准备测试通道)。
3. 在默认分支具备新版工作流后，手动启动 **Desktop installers**，保持 `publish` 未勾选。普通推送、PR 和推标签都不会发布。主分支优先使用原生 Apple 芯片机器，超出队列时限才改为交叉构建。交叉构建需补实机启动验证。
4. 每个平台的 `tauri-stable-*` 构件包含安装包、更新载荷、迁移助手和来源记录。Windows 的 NSIS 安装包也充当更新载荷。下载同一次运行的三份构件，解压到 `out/tauri-stable/`，用 `npm run prepare:stable-update -- <完整提交哈希> --check` 复核来源、平台、版本和摘要，不需要私钥。

## 经过批准的正式发布

以下步骤仅用于今后获准发布时。新分支演练不会执行这些步骤。

1. 同步 `package.json`、`package-lock.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 和 `src-tauri/Cargo.lock` 的三段版本号，准备 `releases/vX.Y.Z.md`。确认版本高于在用版本、提交已在 main 且测试通过。
2. 安全备份与正式公钥配对的私钥。配置 Actions secret `TAURI_SIGNING_PRIVATE_KEY` 为私钥内容，有口令时配置 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。私钥不得放入仓库或构建产物。此签名是在线更新的必要条件。更换密钥前必须规划能被旧公钥验证的过渡版本。
3. 如选择 `sign`，为 Windows 配置 `WINDOWS_CERTIFICATE_BASE64` 和 `WINDOWS_CERTIFICATE_PASSWORD`，为 Mac 配置 `APPLE_CERTIFICATE_BASE64`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD` 和 `APPLE_TEAM_ID`。系统发布者签名和公证与更新签名相互独立。若未使用系统签名，需向用户说明系统可能提示无法验证开发者。
4. 在当前 main 提交准备好相同版本的既有标签。手动选择 main 运行 **Desktop installers**，勾选 `publish` 并在 `confirmation` 完整输入该标签（含 v）。工作流核对 main、标签、版本和发布说明，检查三个平台的同源产物，再使用正式密钥签名并验证公钥、文件名及版本。
5. 工作流核对 13 份资产，创建草稿并检查远端文件大小和 SHA-256，再确认 main 和标签未移动才转为 Latest。资产包括三个安装包、两个 Mac 更新归档、三份更新签名、三个迁移助手、`latest.json` 和 `SHA256SUMS.txt`。失败后先检查是否已存在草稿或公开版本，禁止覆盖已分发的同名包。已公开版本需修复时使用更高版本号。

本地签名时可用 `TAURI_SIGNING_PRIVATE_KEY_PATH` 指定密钥路径，执行 `npm run prepare:stable-update -- <完整提交哈希>`。此命令仅写入 `out/tauri-release/<版本>/`，拒绝覆盖已有目录，不上传。
