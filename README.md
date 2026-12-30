# DevTools Workbench

在一个桌面窗口里管理 PostgreSQL、Redis 和 Kafka。连接配置保存在本机，三种连接都支持 TLS 和客户端证书。

[下载最新版](https://github.com/pigsun666/devTools/releases/latest) · [所有版本](https://github.com/pigsun666/devTools/releases) · [反馈问题](https://github.com/pigsun666/devTools/issues)

## 下载与安装

在 [Releases](https://github.com/pigsun666/devTools/releases) 打开所需版本，展开 **Assets**，按下表选择一个安装包。使用安装包无需安装 Node.js、Git 或数据库服务。页面中的 **Source code** 压缩包供开发者使用。

| 电脑 | 安装包文件名后缀 |
| --- | --- |
| Windows 10 / 11，Intel 或 AMD 64 位 | `-Setup-x64.exe` |
| Mac，Apple 芯片（M 系列） | `-macOS-arm64.dmg` |
| Mac，Intel 处理器 | `-macOS-x64.dmg` |

Mac 用户可从苹果菜单打开「关于本机」，查看「芯片」或「处理器」。Windows 用户可在「设置 → 系统 → 系统信息」查看系统类型。

**首次安装前请注意**，v0.2.16 未使用 Windows 发布者证书签名，也未经 Apple 公证，系统可能提示无法验证开发者。请从本仓库下载并核对下方的校验值。如果文件来源不明、校验值不同，或设备策略禁止安装，请停止安装。

### Windows

1. 双击下载的 `.exe`，在欢迎页点击「下一步」。
2. 从 v0.2.15 起，安装向导会显示安装目录。可以保留默认值 `%LOCALAPPDATA%\Programs\DevTools Workbench`（通常在 C 盘），也可以点击「浏览」或直接输入其他路径，例如 `D:\Apps\DevTools Workbench`。首次安装请选择当前用户可写的空文件夹，或指定一个尚未创建的专用文件夹。
3. 确认路径后点击「安装」。安装完成后，从开始菜单或桌面打开 **DevTools Workbench**。

**升级或换盘**　先退出程序。覆盖升级会沿用上次的安装位置。如需换盘，在「设置 → 应用」中卸载旧版，再运行新版安装包选择新目录。卸载会保留当前系统账号的连接配置。更换安装目录只移动程序文件，用户配置仍保存在原系统账号下。

### macOS

1. 双击打开 `.dmg`，把 **DevTools Workbench** 拖到「应用程序」文件夹。
2. 推出磁盘映像，从「应用程序」打开软件。如果系统提示无法验证开发者，确认来源与校验值后，可在「系统设置 → 隐私与安全性」查看系统提供的打开选项。
3. 如需卸载，退出应用，再把「应用程序」里的 **DevTools Workbench** 移到废纸篓。

### 校验下载

每个版本的 `SHA256SUMS.txt` 记录了同一版本的三个安装包的 SHA-256。打开下载目录，在 PowerShell 或终端执行对应命令。将示例文件名换成实际下载的文件名，对照清单中同名文件的完整摘要。

**Windows PowerShell**

```powershell
Get-FileHash -Algorithm SHA256 '.\DevTools-Workbench-0.2.16-Setup-x64.exe' | Select-Object -ExpandProperty Hash
```

**macOS 终端**

```sh
shasum -a 256 DevTools-Workbench-0.2.16-macOS-arm64.dmg
```

### 升级与数据

退出应用后，运行新版 Windows 安装包，或在 Mac 上用新版应用替换旧版。请使用原来的系统账号。连接配置由 macOS Keychain 或 Windows DPAPI 保护，复制配置文件到其他账号或电脑后无法直接解密。

迁移 PostgreSQL 连接时可先导出 JSON。导出的文件保留主机名等连接信息，分享前请检查内容。密码、私钥和客户端证书需要在导入后重新填写。v0.2.13 移除了独立的 TLS / OpenSSL 工具，旧版的独立 TLS 记录仍以密文保留，不影响数据库连接的 TLS 设置。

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

推荐使用 Node.js 24，最低版本为 22.12。安装依赖后可在本地启动应用。

```sh
git clone https://github.com/pigsun666/devTools.git
cd devTools
npm ci
npm start
```

运行类型检查、单元测试和桌面测试。桌面测试使用临时配置目录，需要图形会话及可用的系统凭据存储。

```sh
npm run check
npm test
npm run test:desktop
```

完整集成测试需要 Docker Compose 和用于生成临时测试证书的 OpenSSL 命令行工具。以下命令使用本机回环地址上的临时测试服务，最后一步清理测试容器和测试卷。PowerShell 下可使用 `$env:DEVTOOLS_INTEGRATION = '1'` 设置环境变量。

```sh
docker compose -f compose.test.yml up -d --wait
DEVTOOLS_INTEGRATION=1 npm test
DEVTOOLS_INTEGRATION=1 npm run test:desktop
docker compose -f compose.test.yml down -v
```

## 构建与发布

- 在 macOS 运行 `npm run make` 生成当前架构的 DMG，或使用 `npm run make -- --arch=arm64` 指定架构。
- 在 Windows 或 macOS 安装 NSIS 3，确保 `makensis` 位于 PATH 中，或设置 `MAKENSIS` 指向可执行文件。运行 `npm run make:win` 生成 Windows x64 安装包。产物位于 `out/make`。
- Windows 原生 `npm run make` 使用 Squirrel。签名构建可手动运行 [Desktop installers](https://github.com/pigsun666/devTools/actions/workflows/desktop.yml)，选择签名选项并事先配置各平台签名凭据。手动构建仅上传工作流产物。

### 什么时候会打包

| 触发方式 | 执行内容 |
| --- | --- |
| 提交或更新 PR、正常推送到 `main` | 运行 `integration`，包括类型检查、工作流测试、应用编译、单元测试和集成测试。跳过安装包构建 |
| 手动运行 [Desktop installers](https://github.com/pigsun666/devTools/actions/workflows/desktop.yml) | 构建和验证三平台安装包，仅上传到 Actions，可选签名 |
| 推送匹配版本的 `v主版本.次版本.修订号` 标签 | 构建和验证三平台安装包，检查通过后自动创建 GitHub Release |

发布前同步更新 `package.json` 和 `package-lock.json` 的版本，写好 `releases/v版本号.md`。将这些文件提交到 `main`，再给该提交打标签并推送标签。工作流先检查版本与发行说明，再并行构建 Windows x64、Intel Mac 和 Apple 芯片版。Windows 包生成后立即开始安装、启动、重装和卸载测试。

发布时，工作流生成并核对 `SHA256SUMS.txt`，随后上传三个安装包及清单，并将四个文件的大小和 SHA-256 与 GitHub 的附件记录逐一核对。日常发版无需再把三个包下载到本地。用户下载后的校验方法见[校验下载](#校验下载)。

### Apple 芯片构建机排队

工作流优先在 Apple 芯片设备上构建和启动测试。原生任务会单独出现在 Actions 的 **Build desktop installer** 中。默认排队 180 秒仍未分配机器时，主流程会请求取消该任务，确认未执行后自动改用 Intel Mac 交叉构建。可以在仓库的 Actions 变量 `ARM64_QUEUE_SECONDS` 中设置等待秒数（1–900）。已分配机器的构建不受这个排队时限影响。编译、签名或测试失败会阻止发布。

交叉构建会校验 DMG、版本、ARM64 架构和签名完整性，逐字节比对应用代码，再用 Intel 启动程序运行同一份代码的桌面测试。发布页会注明该版本未经 Apple 芯片设备原生启动测试。需要直接交叉构建时，可在打标签的提交或重试提交中加入 `[cross-arm64]`。

### 失败后重试

- 如果标签构建因工作流错误而失败，可修复工作流，并在推送到 `main` 的提交说明中加入 `[retry-release]`。除工作流和 README 外，所有文件都必须与当前版本标签相同。流程不会移动标签或覆盖已发布版本。
- 若同一份源码已有三个安装包，在重试提交中同时加入 `[reuse-installers]`。工作流只复用本仓库主分支或对应标签产生、来源可核对且未过期的包，优先复用原生 ARM64 包，其次查找交叉构建包。集成测试和 Windows 安装验证会重新运行。若有安装包缺失，去掉复用标记重新构建。
- 在 `main` 上单独使用 `[reuse-installers]` 可以复测已有安装包，不会发布版本。这时允许调整未打包的 Windows 安装测试脚本。

本地可用 `node --test tests/desktop-ci.test.mjs` 测试触发条件、排队切换和附件校验，无需连接 GitHub。
