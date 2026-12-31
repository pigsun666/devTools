# DevTools 三工具工作台

`prototype/tauri-postgres` 分支扩展了 [PostgreSQL 版](tauri-postgres.md)。三种工具沿用同一个连接导航、工作区、主题、命令面板和生产写入确认。Redis 和 Kafka 的数据操作由 Rust 完成，安装后无需 Node、JDK 或本机命令行客户端。

## 试用

三个平台的独立试用包名为 `DevTools Workbench Tauri`。安装时保留原有的 Electron 应用。两个应用使用独立的数据目录。新版沿用 PostgreSQL 原型的标识符与加密存储，启动前请关闭旧 Tauri 原型。独立试用包与正式版使用不同的更新通道。

从左侧工具栏选择 Redis 或 Kafka，点击「新建连接」，测试、保存后点击「打开连接」。生产环境默认只读，写操作需要先在当前会话启用写入。开启后仍受服务端权限限制。原型不会从正式版读取密码。连接同一个服务器时，请留意两边操作的是同一份远端数据。

## 在线更新和卸载

从 Tauri 测试版 0.2.17 开始，点击左下角齿轮进入「应用设置」。旧 Tauri 包与 Electron 版没有这个入口，需要先手动安装一次带更新器的 Tauri 版。独立试用包和 Electron 应用可以并存。从 Electron 升级到正式版请先按[迁移步骤](tauri-release.md)导出数据。

- 点击「检查更新」，或勾选「启动时检查更新」。启动检查默认关闭，开启后只提示有新版本。测试通道未放置清单时，界面会明确提示。
- 点击「下载更新」后，客户端会核对签名、平台和版本。更新包只在当前进程内暂存，退出后需重新下载。保存工作、关闭连接编辑页、提交或回滚事务，再点击「安装并重启」。Windows 交给 NSIS，Mac 替换当前应用包。请先把 Mac 应用从磁盘映像拖到「应用程序」。
- 点击「卸载测试版」。Windows 会退出并打开卸载向导。应用无法启动时，也可以从「设置 → 应用 → 已安装的应用」选择 DevTools Workbench Tauri。要保留本地配置，请勿勾选删除应用数据。
- Mac 在系统或个人「应用程序」目录安装时，确认后移入废纸篓。自定义位置会在 Finder 中选中，退出后按 ⌘⌫。无法启动时可直接在 Finder 中操作。移入废纸篓保留本地数据。以上操作不会卸载 DevTools Workbench 正式版。

### 准备测试通道

1. 在测试分支同步调整 package.json、package-lock.json、src-tauri/tauri.conf.json、Cargo.toml 和 Cargo.lock 版本，每次更新使用更大的三段版本号。不要复用已分发的版本号。
2. 用带 `[tauri-preview]` 的提交触发 Actions。可在提交末尾加一行 `Windows-baseline: <旧测试包 artifact ID> <SHA-256>`，在一次性 Windows 主机先安装旧包，再验证 NSIS 覆盖升级、启动、卸载和数据保留。省略时执行全新安装测试。CI 只上传测试产物，不接触更新私钥。
3. 在签名机检出相同提交，下载同一次构建的 Windows x64 原生安装器和两个 Mac 的 `.app.tar.gz` 到 `out/tauri-preview/`。保留文件名，逐一与 Actions 摘要的 SHA-256 对照。DMG 只用于手动安装。
4. 本机运行以下命令，最后一个参数为可选的纯文本更新说明文件。输出在 `out/tauri-update/<版本>/`，会拒绝覆盖已有目录。

```sh
TAURI_SIGNING_PRIVATE_KEY_PATH="$HOME/.tauri/devtools-preview.key" \
  npm run prepare:tauri-update -- "$(git rev-parse HEAD)" notes.txt
```

5. 获准对测试用户开放时，使用本仓库单独的 GitHub 预发布标签 `tauri-preview`，不要设为 Latest。先上传三个带版本号的包，最后替换 `latest.json`。签名已嵌入清单。保留旧包以便已有下载完成。清单地址固定为 `https://github.com/pigsun666/devTools/releases/download/tauri-preview/latest.json`。仅上传 Actions 产物不会让客户端收到更新。

私钥需单独备份，不能提交或放入安装包。更新签名与 Windows 代码签名、Apple Developer ID 和公证相互独立。正式渠道使用独立密钥和地址，详见[正式流程](tauri-release.md)。

本地验证可运行 `npm run test:tauri-maintenance`（需要 Chrome）和 `npm run test:pg`。前者模拟桌面接口，后者在 Mac 上用一次性密钥和临时应用目录实际验证更新器的替换与拒绝逻辑。

## Redis

| 目的 | 操作与边界 |
| --- | --- |
| 查找键 | 按 SCAN 模式搜索。树视图按冒号分组，也可以切换到列表。每次显示至多 100 个键。一次搜索最多保留 10 万个键或 16 MiB 键名。集群会扫描各主节点。无法表示为 UTF-8 的键名和超过 4096 字节的键名会被跳过。 |
| 切库 | 输入 DB 编号后切换，仅影响当前会话。目标库连接成功后才替换原连接，命令台中的 SELECT 不改变工作区。集群仅支持 DB 0。 |
| 管理键 | 新建、改值、重命名、删除和更新 TTL。重命名使用 RENAMENX，目标已存在时拒绝覆盖。集群要求新旧键在同一槽位。使用「批量管理」可选择至多 500 个已加载的键。TTL 为 -1 表示取消过期，0 表示立即删除。批量操作逐键生效，出错或取消后请刷新确认，无法统一回滚。 |
| 编辑成员 | 对 Hash、List、Set、ZSet 使用「成员表格」逐项增删改。Hash 修改字段值，ZSet 修改分数，List 按下标修改或在尾部追加。脚本会比对原值并保留其余成员和原 TTL。删除最后一个成员会删除键。 |
| 整体编辑 | 保留 JSON 编辑。字符串和单个成员限 64 KiB，整组保存限 200 项和 1 MiB。预览截断时禁止整组覆盖，仍可翻页处理可编辑的成员。二进制数据仅供预览。 |
| 诊断 | 「服务状态」显示版本、连接、吞吐、内存和键空间。「慢查询」每个主节点最多 50 条，隐藏命令参数值。「内存分析」按估算占用排序，统计搜索结果前 500 个已加载键，复合类型使用 5 个采样。可点击结果打开键。 |
| 连接与命令 | 支持单机、Cluster、账号密码、TLS 和单机 SSH 隧道。命令台每次使用独立连接，只读时按命令白名单执行，不支持阻塞与订阅会话。 |

## Kafka

| 目的 | 操作与边界 |
| --- | --- |
| 排查消息 | 在「消息浏览」选择单个分区或「全部分区」，按最新、最早、Offset 或时间定位。可叠加本地时区的起止时间，按 Key、Value、Header 名和值检索，忽略大小写。跨分区合并按时间、分区和 Offset 排序。 |
| 持续刷新 | 每 5 秒重读当前查询，上一轮完成后再安排下一轮。隐藏工作区时跳过刷新，更改筛选条件会停止刷新。采用快照浏览，不加入业务消费组，不提交 Offset。繁忙 Topic 两次刷新之间可能出现超过显示上限的新消息。 |
| 导出 | 「导出 CSV」写入本次检索结果，包含 Topic、分区、Offset、毫秒时间戳、Key、Value 和 Headers。每次最多 200 条，预览有 4 MiB 限制。导出使用展示文本，原始字节可在消息详情切换查看。 |
| 发送与解码 | 支持可选 Key、显式分区、字符串 Headers 和发送回执。可读取 gzip、Snappy、LZ4、Zstd 批次和重复 Header。支持 Schema Registry 的 Avro、Protobuf 与 JSON 解码。失败时显示原始内容和提示。 |
| 管理 Topic | 在「新建 Topic」指定分区数、副本因子和初始配置。在「Topic 配置」筛选、修改或恢复默认值。敏感值隐藏。创建与配置写入均需确认。 |
| 排查消费组 | 「消费组 Lag」对照各分区的已提交和末端 Offset。「消费组详情」显示状态、协议、成员和分配。只有无活跃成员且状态为 Empty 的消费组可以重置，支持全部或指定分区，可按最早、最新、时间或 Offset 定位。确认前请检查重放或跳过的影响。 |
| 连接 | 支持明文、TLS、SASL PLAIN、SCRAM-SHA-256 和 SCRAM-SHA-512。客户端所在网络需能访问 Broker 广播的地址。Kafka 未提供 SSH 隧道。 |

## 构建与验证

沿用该分支既有的 `make:pg` 命令，输出包含三种工具。Mac 构建需 Node.js 24、Rust stable、Xcode 命令行工具和 Perl。集成测试额外使用 PostgreSQL 18、支持 TLS 的 Redis、redis-cli、Java 17 或更新版本、OpenSSL、Python 3、curl 和 tar。测试脚本仅监听本机回环地址，首次启动会下载并核验 Kafka 3.9.1。

```sh
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
npm run check
npm test
node --test tests/desktop-ci.test.mjs
npm run build:pg-ui
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --release --locked --all-targets --features bench-hooks --manifest-path src-tauri/Cargo.toml -- -D warnings
bash scripts/pg-fixture.sh
python3 scripts/native-fixtures.py start
PG_TEST_PORT=56413 REDIS_TEST_PORT=56379 REDIS_CLUSTER_TEST_PORT=55380 REDIS_TLS_TEST_PORT=56380 KAFKA_TEST_PORT=59092 KAFKA_TEST_TLS_PORT=59093 cargo test --release --locked --manifest-path src-tauri/Cargo.toml -- --include-ignored
cargo build --release --locked --features bench-hooks --manifest-path src-tauri/Cargo.toml
DEVTOOLS_SMOKE=services-smoke python3 scripts/pg-smoke-mac.py
python3 scripts/pg-smoke-mac.py
python3 scripts/native-fixtures.py stop
bash scripts/pg-fixture.sh stop
CI=true npm run make:pg -- --bundles app --ci
```

两项窗口测试使用隔离的 WebView 和临时配置，文件选择会定向到临时文件夹并校验生成的 CSV。交付版不编译测试入口。实测使用单节点 Kafka、单机 Redis 和三个 Redis Cluster 主节点。未连接真实生产环境，未验证多 Broker 故障切换、Windows 或 Apple Silicon。

## 补充测量 Redis 和 Kafka

`scripts/bench-services.js` 在两版中执行相同的界面操作。使用单独的应用副本，勿在已安装的应用上插入测试代码。准备一个空的 `.cache/bench/services` 目录，把从正式版 v0.2.16 Intel DMG 复制的 `DevTools Workbench.app` 放在其中。以下命令在隔离的本机实例中创建 100 个 Redis 键、一个单分区 Topic 和 100 条 Kafka 消息。请勿与其他测试并行执行。

```sh
node scripts/bench-electron.mjs --services
npm run build:pg-ui
cargo build --release --locked --features bench-hooks --manifest-path src-tauri/Cargo.toml
python3 scripts/native-fixtures.py start
node scripts/seed-services.mjs
python3 scripts/bench-services-mac.py \
  --electron ".cache/bench/services/DevTools Workbench.app/Contents/MacOS/DevTools Workbench" \
  --tauri src-tauri/target/release/devtools-pg-prototype \
  --out out/services-run.json
python3 scripts/native-fixtures.py stop
```

## Intel Mac 实测

2026-12-30，macOS 26.7.4，Intel Core i5-1038NG7，16 GiB，接通电源。体积和内存单位均为 MiB。场景单元格依次列出从启动到就绪的时间与就绪后物理内存的中位数。

| 版本 | DMG | 应用占用 | 空工作区 | PostgreSQL | Redis + Kafka |
|---|---:|---:|---:|---:|---:|
| Electron 正式版 v0.2.16 | 145.62 | 422.91 | 2.062 s / 339.2 | 2.622 s / 467.9 | 2.605 s / 463.6 |
| Tauri PostgreSQL 版 d000aa2 | 7.22 | 17.37 | 1.734 s / 86.3 | 2.199 s / 127.5 | 不支持 |
| Tauri 三工具版 | 10.46 | 22.46 | 1.859 s / 80.4 | 2.268 s / 126.5 | 2.157 s / 127.4 |

- 空工作区以工具栏、连接列表和状态栏可用并完成两次动画帧为准。PostgreSQL 场景从启动进程开始，经过测试、保存并打开连接、输入 SQL，直到从 1 万行样例表中查出 100 行并核对首尾数据。两个场景各预热一次，再按三种应用的六种启动顺序各跑一轮。
- Redis + Kafka 场景用两个支持这两种工具的版本，预热后轮换顺序测四轮。每轮新建、测试、保存并打开 Redis 连接，加载 100 个键并读取第一个键的值，保留会话，再新建、测试、保存并打开 Kafka 连接，读取 100 条消息中的最后 50 条，核对行数与首尾消息。计时包含上述全部操作，并非服务端单次请求延迟。
- 测量使用独立测试副本与临时配置，Electron 使用模拟钥匙串，Tauri 使用内存中的测试配置。未清空系统文件缓存。每次就绪后第 3、3.5、4 秒统计主进程、子进程和归属该应用的辅助进程，包含 WebKit 的网页、GPU 与网络进程。先求三次物理内存采样的中位数，再取各轮中位数。结果不涵盖已有凭据恢复、真实远程链路、峰值和长期运行。
- [逐轮数据](tauri-workbench-macos-x64.csv) 收录三组完整对比的 52 次启动与 156 组内存采样。第 0 轮为预热。electron、pg、workbench 分别对应上表三行。

在补充对比的首次预热中，正式版遇到消费组未初始化错误，测试 Broker 同期首次创建了 __consumer_offsets。等待 Broker 就绪后，使用相同数据、相同应用和观察脚本，从预热起重新运行整组。首次尝试未进入正式轮次，未合入统计。

交付 DMG 共 10,971,754 字节。SHA-256 为 `16856b2ef4619b537e6bb1d7e79e93d4ff347bb1c5522a319ea21d026afa2530`。已验证磁盘映像、只读挂载并比对可执行文件、检查交付版不含测试入口并实际启动。
