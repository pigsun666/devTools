# DevTools Workbench

在一个桌面窗口里管理 PostgreSQL、Redis 和 Kafka。连接配置保存在本机，三种连接都支持 TLS 和客户端证书。

[下载最新版](https://github.com/pigsun666/devTools/releases/latest) · [所有版本](https://github.com/pigsun666/devTools/releases) · [反馈问题](https://github.com/pigsun666/devTools/issues)

## 下载与安装

从 v1.0.0 起，桌面端采用 Rust 和 Tauri。**从 Electron 升级请先用迁移助手导出数据，再安装新版。** Electron v0.2.16 及以前的安装说明见[旧版文档](https://github.com/pigsun666/devTools/blob/v0.2.16/README.md)。Actions 测试构件不会触发在线更新。

| 电脑 | Tauri 安装包后缀 | 从 Electron 迁移时另选助手 |
| --- | --- | --- |
| Windows 10 / 11 x64 | `-windows-x86_64-setup.exe` | `-Windows-x64.zip` |
| Mac，Apple 芯片 | `-macOS-arm64.dmg` | `-macOS-arm64.zip` |
| Mac，Intel 处理器 | `-macOS-x64.dmg` | `-macOS-x64.zip` |

首次安装只需安装包。Windows 运行安装向导。Mac 把应用拖入「应用程序」并推出磁盘映像。运行安装包或迁移助手前，请核对同版本的 `SHA256SUMS.txt`，Windows 使用 PowerShell 的 `Get-FileHash -Algorithm SHA256 文件名`，Mac 用 `shasum -a 256 文件名`。未使用系统发布者证书的版本可能触发系统的开发者验证提示。如设备不允许安装或文件来源不明，请停止操作。

### 从 Electron 旧版升级

1. 先完全退出旧版。在原电脑和系统账号下，解压并运行对应的 **DevTools Migration** 助手。设置单独的长口令，导出加密的 `.dtmigration` 文件。核对导出数量并保管好口令。助手只在迁移时使用。
2. Windows 通过「设置 → 应用」卸载旧版后安装新包。Mac 用新应用替换「应用程序」中的同名旧版。原始数据保留，勿使用清理工具删除。试用独立的 **DevTools Workbench Tauri** 测试包时可保留 Electron 应用。
3. 在新版关闭所有标签页并断开连接，点击左下角齿轮 →「从 Electron 导入」。输入口令、选择文件，核对预览并选择是否恢复草稿、历史、主题和布局。确认后工作区刷新。
4. 验证三类连接、密码、SSH / TLS、收藏 SQL 和草稿。迁移文件包含敏感信息，验证后安全保管或删除。要退回旧版，先卸载新应用，再装回旧版。两个版本的改动不会自动同步。

### 在线更新和卸载

从齿轮菜单手动检查更新，也可以选择启动时检查。确认安装前请保存修改、提交或回滚事务。应用会验证更新包的版本、平台和签名。Windows 卸载向导和 Mac 移入废纸篓均可从设置中启动，默认保留数据。另见[迁移范围、通道和发布检查](docs/tauri-release.md)。

## 第一次连接

1. 在左侧选择服务，点击「新建连接」，填写连接名称、主机、端口和认证信息。
2. 服务要求加密时，在「安全选项」勾选「启用 TLS」，按需填写 SNI 主机名、CA、客户端证书和私钥。
3. 点击「测试连接」，成功后点击「加密保存」。重新打开生产环境连接时，工作区默认只读。

| 服务 | 常用操作 |
| --- | --- |
| PostgreSQL | 初始数据库可留空。选择数据库后可浏览对象、编写 SQL、查看 DDL、编辑有主键的表、导入导出 CSV。 |
| Redis | 搜索键、查看与编辑数据、设置过期时间。连接集群时勾选 Redis Cluster。 |
| Kafka | 查看 Topic、浏览消息和消费积压。浏览使用独立的 `devtools-browse-` 消费组，启用 ACL 的集群需允许该前缀及相应 Topic 的读取权限。 |

使用 `Ctrl+K`（Mac 上为 `⌘K`）打开命令面板，使用 `Ctrl+N` 或 `⌘N` 新建连接。

### PostgreSQL 代理连接

如果旧版提示 `unsupported startup parameter: statement_timeout`，请升级至 v0.2.14 或更新版本，用原配置重新「测试连接」。工作台已从启动报文中移除这个参数。直连 PostgreSQL 时，工作台在连接成功后设置 30 秒语句超时。导出操作使用独立的只读事务，每条语句限时 120 秒。

当代理返回的进程编号与数据库实际编号不一致时，工作台会在事务内临时设置超时和所选 Schema。此时如需执行 `VACUUM` 等不能在事务中运行的命令，请在未选定 Schema 且未开启事务的可写查询窗口执行。此类窗口通过客户端限制查询等待时间。

这类代理可能把同一个数据库进程分配给不同用户。取消查询时，工作台会断开当前连接，避免按旧进程编号取消其他用户的查询。请重新连接后继续操作。断开连接不能保证服务器已停止执行，重试写操作前请先核对结果。

## 开发与测试

使用 Node.js 24、Rust stable、本机 C/C++ 工具链和 Perl。Windows 需要 WebView2、MSVC 和 Windows SDK，Mac 需要 Xcode 命令行工具。开发命令默认使用 Tauri，旧版调试单独运行 `npm run start:electron`。

```sh
npm ci
npm start
npm run check
npm test
npm run test:desktop
npm run test:pg
npm run test:migration
node --test tests/desktop-ci.test.mjs
```

桌面交互测试使用 Chrome 的临时配置。完整数据库和真实 WebView 测试见[三工具工作台](docs/tauri-workbench.md)。

## 构建与发布

- `npm run make` 使用正式应用标识。仅试用、与 Electron 共存时请运行 `npm run make:pg`。
- `npm run migration:electron` 在本机运行迁移助手。使用 `npm run make:migration -- x64` 或在 Mac 上指定 `arm64` 单独打包。
- [Desktop installers](https://github.com/pigsun666/devTools/actions/workflows/desktop.yml) 默认只构建和验证。正式发布需在主分支手动确认。请先阅读[打包、签名和发布步骤](docs/tauri-release.md)。
