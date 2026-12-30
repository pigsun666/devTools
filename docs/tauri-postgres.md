# DevTools PostgreSQL 原型（历史版本 d000aa2）

> 本文记录 PostgreSQL 迁移阶段。当前分支的构建、测试和 Redis、Kafka 功能见[三工具工作台](tauri-workbench.md)。

独立分支 `prototype/tauri-postgres` 基于 `46374ab`。Mac 应用名为 **DevTools PG Prototype**，标识符为 `dev.devtools.workbench.pgprototype`。在「应用程序」里可以和 DevTools Workbench 并存。无需卸载正式版。原型没有自动更新、发布流程或正式签名。

本次 Intel Mac 构建位于 `out/postgres/`。DMG 为 7,570,956 字节（7.22 MiB），应用占用 17.37 MiB。相比下方 v0.2.16 完整 Electron 安装包，下载体积小约 95%。两者包含的工具不同。DMG 经过只读挂载和二进制比对，已在空配置下启动，未开启测试入口。SHA-256 为 `c42452626bddee537d2fc54554ed4c42e42d5accecaab31e5b37df7c434092a6`。

## 本次迁移

复用 v0.2.16 的 PostgreSQL 表单、对象树、表设计器、表格、SQL 编辑器、导入导出向导和快捷键。Rust 通过 Tauri 适配原有 `DesktopBridge`。该阶段仅开放 PostgreSQL。

| 操作 | 原型行为 |
| --- | --- |
| 新建连接 | 允许本机和远程地址。可填写初始库，留空时优先连接 postgres，库不存在或无权限时尝试 template1。 |
| SSH 跳板 | 支持密码、私钥和私钥口令。需要可信渠道提供的 SHA256 主机指纹。由跳板机解析数据库地址，可叠加 TLS。 |
| TLS | 校验服务器证书链和主机名或 IP，支持系统根证书、自定义 CA、独立服务器名称、客户端证书和加密私钥。启用后校验失败会中止连接。 |
| 生产连接 | 新会话默认只读，按原界面确认后才可以写入。开启只读事务后，切换开关不会将已开始的事务变为可写。 |
| SQL 与对象 | 多数据库、Schema 选择、自动定位唯一同名表、对象详情、DDL、补全、查询、执行计划、脚本、多结果集和取消。 |
| 编辑与表设计 | 按完整主键改行，检查原值冲突，支持批量增删改、表结构预览与应用、重命名、复制结构、清空和删除。 |
| 事务 | 手动开始、提交、回滚，批量编辑使用保存点。整段 SQL 默认在同一事务内执行，手动事务内的脚本保留待提交状态。 |
| CSV | 支持 UTF-8 和 GB18030 导入、映射与错误行提示。支持导出当前结果、按筛选与排序流式导出整表、在脚本事务内导出最后一条查询。 |
| 连接与查询 | 连接及收藏 SQL 使用 AES-256-GCM 加密，密钥保存在 macOS 钥匙串或 Windows 凭据管理器。草稿、查询历史和布局按正式版逻辑保存在原型自己的 WebView 存储中。 |

## 试用

1. 直接运行独立应用。首次试用建议用下方的样例库。选择「新建连接」，填写 `127.0.0.1`、端口 `56413` 和用户名 `workbench`，密码留空，测试并保存。打开 `workbench_bench`。
2. 要迁移已有配置，可在正式版导出 PostgreSQL 连接 JSON，然后在原型导入。两版不会自动读取彼此的配置库。导出文件不含数据库密码、SSH 密码和私钥、客户端证书和私钥、各类口令。导入后请补填所需凭据。JSON 仍含主机、用户名、CA 及跳板机信息，注意保管。
3. 双击 `public.bench_orders` 体验分页、筛选、排序和整表导出。样本表对测试用户只读。要验证写入和回滚，可在同一查询页用「运行整段」执行下面的临时表示例。结果页会显示两条数据和「已回滚」，表随事务一起回滚。

```sql
BEGIN;
CREATE TEMP TABLE pg_trial(id integer PRIMARY KEY, label text);
INSERT INTO pg_trial VALUES (1, '测试一'), (2, '测试二');
SELECT * FROM pg_trial ORDER BY id;
ROLLBACK;
```

4. 在「生产」环境连接上先验证只读保护。只读限制用于减少误操作，实际授权仍应由 PostgreSQL 管理。请在核实目标主机和数据库后再开启写入。原型和正式版虽使用不同的本地数据目录，但连接同一个远端数据库时会共享其中的数据。

编辑器单次 SQL 文本上限为 1 MiB。预览最多 10,000 行、16 MiB，脚本的多份结果共享该额度。整表和脚本末条导出不受预览行数限制。提交前失败会保留原目标文件，若数据库已经提交而发布文件失败，按报错提示取回完整临时文件。不要重复提交写入。选定 Schema 时使用事务内的 search_path，VACUUM 等必须在事务外运行的命令请在「自动 Schema」下单独执行并提供限定表名。

## 本次验证

在 Intel Mac 上使用独立的 PostgreSQL 18 集群和回环地址上的临时 SSH、双向 TLS 代理。33 项 Rust 测试通过，正式版原有的 11 项 PostgreSQL 测试也在另一临时集群中通过。测试覆盖证书与指纹不匹配时拒绝连接、加密私钥、取消后重新使用会话、查询与写入、脚本失败行号、回滚、万行导出、取消重试、密文损坏及临时钥匙串条目读写。没有使用真实远程凭据或生产数据库。

Tauri 窗口测试实际操作了表单、数据库列表、CodeMirror 查询和事务按钮，再通过同一窗口的桥接接口测试生产只读、保存查询、临时表导入、编辑、脚本和取消。文件测试使用临时路径，未逐个点选系统文件对话框。Windows 配置和剪贴板支持已加入，未在 Windows 或 Apple Silicon 上运行。

## 构建和验证

在 macOS 安装 Xcode 命令行工具、Node.js 24、Rust stable、Perl 和 OpenSSL 命令行工具。在独立工作树根目录执行以下命令。只构建原型时无需下载 Electron 运行时。

```sh
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
npm run check
CI=true npm run make:pg -- --ci
```

应用和磁盘映像分别位于 `src-tauri/target/release/bundle/macos` 和 `src-tauri/target/release/bundle/dmg`。开发时可在构建前端后执行 `cargo run --release --locked --manifest-path src-tauri/Cargo.toml`。

使用 PostgreSQL 18 的 initdb、pg_ctl 和 psql 创建独立样例集群。脚本只管理工作树下的 `.cache/pg-fixture`，端口默认 56413。测试数据使用固定样例，方便逐行比对。测试账号仅允许从本机免密连接临时实例，结束后关闭实例。

```sh
# 使用 Postgres.app 时将命令行工具加入当前终端的 PATH
export PATH="/Applications/Postgres.app/Contents/Versions/latest/bin:$PATH"
bash scripts/pg-fixture.sh
PG_TEST_PORT=56413 npm run test:pg -- pg:: --include-ignored
# 如需额外验证系统凭据读写，下面的用例会创建并删除一个随机命名的测试条目
cargo test --locked --release --manifest-path src-tauri/Cargo.toml --features bench-hooks temporary_system_credential -- --ignored
# 真实窗口测试使用临时配置和隐私窗口，只访问样例库
cargo build --locked --release --manifest-path src-tauri/Cargo.toml --features bench-hooks
python3 scripts/pg-smoke-mac.py
# 本机 GUI 试用或跑下方基准，最后关闭样例集群
bash scripts/pg-fixture.sh stop
```

样例集群的用户名为 `workbench`，密码留空，目标库为 `workbench_bench`。例如可执行 `SELECT * FROM public.bench_orders ORDER BY id LIMIT 100`。

### 非交互式 DMG

本次通过 `npm run make:pg -- --bundles app --ci` 构建应用，使用 hdiutil 打包。下面的命令在空目录内准备应用副本和「应用程序」链接，不依赖 Finder 自动化。

```sh
mkdir -p out/postgres
stage=$(mktemp -d)
ditto "src-tauri/target/release/bundle/macos/DevTools PG Prototype.app" "$stage/DevTools PG Prototype.app"
ln -s /Applications "$stage/Applications"
dmg="out/postgres/DevTools-PG-Prototype-0.2.16-macOS-x64.dmg"
hdiutil create -fs HFS+ -format UDZO -volname "DevTools PG Prototype" -srcfolder "$stage" "$dmg"
hdiutil verify "$dmg"
```

早期只读版也可使用 Tauri 生成的脚本跳过 Finder 图标位置设置。需要先确认之前的临时映像已卸载。

```sh
(
  cd src-tauri/target/release/bundle/macos
  bash ../dmg/bundle_dmg.sh --skip-jenkins --volname 'DevTools PG Prototype' \
    --app-drop-link 480 170 --volicon ../dmg/icon.icns \
    'DevTools PG Prototype_0.2.16_x64.dmg' 'DevTools PG Prototype.app'
  mv 'DevTools PG Prototype_0.2.16_x64.dmg' ../dmg/
)
```

## 历史数据 · 只读原型 c19cc7f

以下数字来自只支持本机只读的早期提交。此次增加了 SSH、TLS、加密存储和写入等依赖，不能用旧结果代表本次构建的启动时间、内存或安装包大小。

2026-12-30，Intel Core i5-1038NG7，16 GiB 内存，macOS 26.7.4，PostgreSQL 18.1。Electron 45.3.1 的基准来自正式版 Intel Mac DMG，Rust 1.101.0 和 Tauri 2.13.1 构建原型。两版均以发布配置运行。每个场景各测六轮，轮换先后顺序。见[逐轮数据](tauri-macos-x64.csv)。

| 指标 | Electron v0.2.16 | Rust + Tauri 原型 | 降幅 |
| --- | ---: | ---: | ---: |
| DMG 下载大小 | 145.62 MiB | 3.00 MiB | 97.9% |
| 从 DMG 复制的应用磁盘占用 | 422.91 MiB | 8.39 MiB | 98.0% |
| 启动至空工作区就绪 | 1.992 秒 | 1.623 秒 | 18.5% |
| 空闲物理内存占用 | 338.42 MiB | 75.30 MiB | 77.7% |
| 从启动到查询结果显示 | 2.455 秒 | 1.943 秒 | 20.9% |
| 显示 100 行结果后的物理内存占用 | 400.74 MiB | 115.37 MiB | 71.2% |
| 空闲 RSS 合计 | 410.70 MiB | 143.23 MiB | 65.1% |
| 显示结果后的 RSS 合计 | 488.67 MiB | 196.65 MiB | 59.8% |

这台机器上的主要收益是安装包和内存。空工作区启动快约 369 毫秒，未达到之前设想的 1 秒目标。原型沿用系统 WebKit，只有本机 PostgreSQL 只读功能，不包含正式版的全部后端依赖。不能把差值全部归因于 Rust，也不能按此比例推算完整移植后的大小或数据库引擎的查询速度。

当时交付的 Intel Mac DMG 共 3,141,680 字节，SHA-256 为 `b919d6b87142a13a19ce3f54bd3861f0e1d6fcb9120754be4491f532c7b143b9`。已通过 hdiutil 校验，挂载后应用程序与发布构建二进制逐字节一致。交付版未开启 bench-hooks。原型与正式版均未做 Apple 公证。

## 早期只读版复测步骤

要复现上表，应在 `c19cc7f` 的独立工作树运行。在没有其他编译任务时执行。不要把日常使用的应用放到测试路径。准备一份来自 v0.2.16 Intel Mac DMG 的独立应用副本，放到 `.cache/bench/DevTools Workbench.app`，并确保上面的样例集群正在运行。

```sh
node scripts/bench-electron.mjs
npm run make:pg -- --bundles app --features bench-hooks --ci
ditto "src-tauri/target/release/bundle/macos/DevTools PG Prototype.app" ".cache/bench/DevTools PG Prototype.app"
for scenario in idle postgres; do
  python3 scripts/bench-mac.py \
    --electron ".cache/bench/DevTools Workbench.app/Contents/MacOS/DevTools Workbench" \
    --tauri ".cache/bench/DevTools PG Prototype.app/Contents/MacOS/devtools-pg-prototype" \
    --scenario "$scenario" --rounds 6 --timeout 50 --out "out/$scenario.json"
done
```

测量用副本仅供本机测试。交付版应重新运行 `npm run make:pg -- --ci`，关闭基准功能。原始数据包含每轮的进程归属和三个内存样本。

- **启动**　从操作系统启动进程到工具栏可用、连接列表加载成功并经过两次动画帧。使用统一的 `scripts/bench-renderer.js` 观察界面，外部轮询间隔 5 毫秒。每轮使用空配置，不清空系统缓存。首次预热不计分。
- **查询场景**　通过界面创建测试连接，测试并保存，打开示例数据库，向 CodeMirror 输入排序查询，点击「运行 SQL」，检查结果有 100 行并核对首尾数据。此场景的时间包含启动和这些操作，不能当作 SQL 执行耗时。Electron 使用临时配置和测试钥匙串，Tauri 在内存中保存。
- **内存**　就绪后第 3、3.5 和 4 秒各采样一次。统计主进程、所有子进程及 macOS 归属应用的 XPC 服务，包括 WebKit 的 WebContent、GPU、Networking 等进程。主指标使用各进程 `ri_phys_footprint` 之和，同时保留可能重复计算共享页的 RSS。每轮取三个样本中位数，再按应用取六轮中位数。
- **边界**　只比较本机 Intel 架构。正式版带完整数据库工具和持久化存储，原型仅含 PostgreSQL 只读功能。系统 WebKit 随 macOS 提供。体积对比使用无基准功能的 DMG。结果不能代表完整移植版、Windows 或 Apple Silicon。
