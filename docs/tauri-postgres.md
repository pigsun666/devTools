# DevTools PostgreSQL 原型

独立分支 `prototype/tauri-postgres` 基于 `46374ab`。Mac 应用名为 **DevTools PG Prototype**，标识符为 `dev.devtools.workbench.pgprototype`。在「应用程序」里可以和 DevTools Workbench 并存。无需卸载正式版。原型没有自动更新、发布流程或正式签名。

## 本机实测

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

交付的 Intel Mac DMG 共 3,141,680 字节，SHA-256 为 `b919d6b87142a13a19ce3f54bd3861f0e1d6fcb9120754be4491f532c7b143b9`。已通过 hdiutil 校验，挂载后应用程序与发布构建二进制逐字节一致。交付版未开启 bench-hooks。原型与正式版均未做 Apple 公证。

## 试用

1. 启动原型，点击「新建连接」。选择本机正在运行的 PostgreSQL，填写端口、用户名及密码。建议使用只读测试账号。在「高级连接选项」可以指定初始数据库。
2. 点击「测试连接」和「保存到本次会话」。打开数据库，浏览左侧的 Schema、表、视图、列、依赖和 DDL。双击表可以分页查看数据，支持筛选和排序。
3. 在 SQL 编辑器中用 ⌘↵ 运行当前语句，或用「运行整段」切换多个结果集。可验证的示例见下方。

```sql
SELECT current_database(), current_user, current_setting('transaction_read_only');
SELECT n, n * n AS square FROM generate_series(1, 10) AS n;
```

**范围**　只支持回环地址上的直接连接（localhost、127.0.0.1、::1）。每次查询或脚本都在数据库的只读事务中执行并回滚。支持 SELECT、WITH、TABLE、VALUES、SHOW 和编辑器的 EXPLAIN。结果预览上限为 10,000 行及 16 MiB，整段脚本共享预算。单次 SQL 文本上限为 1 MiB，脚本最多 100 条。不要把客户端限制当作数据库账号授权。

**隔离**　复用 React、CodeMirror 和现有工作区。Tauri 桥接层只在原型环境启用。连接和已保存查询仅保存在进程内，草稿、历史和布局仅保存在当前窗口会话。退出原型即丢弃，不读取或迁移正式版连接库与密码。暂不支持远程主机、TLS、SSH、写操作、手动事务、CSV、Redis、Kafka。DDL 预览不用于恢复生产库。

## 构建和验证

在 macOS 安装 Xcode 命令行工具、Node.js 24 和 Rust stable。在独立工作树根目录执行以下命令。只构建原型时无需下载 Electron 运行时。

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
PG_TEST_PORT=56413 npm run test:pg -- -- --include-ignored
# 本机 GUI 试用或跑下方基准，最后关闭样例集群
bash scripts/pg-fixture.sh stop
```

样例集群的用户名为 `workbench`，密码留空，目标库为 `workbench_bench`。例如可执行 `SELECT * FROM public.bench_orders ORDER BY id LIMIT 100`。

### 非交互式 DMG

如果 Finder 的外观设置步骤无法运行，确认先前的临时映像已卸载后，在已构建好应用的目录执行以下命令。此次实测使用了这一路径，保留标准的 Applications 链接，跳过图标位置设置。

```sh
(
  cd src-tauri/target/release/bundle/macos
  bash ../dmg/bundle_dmg.sh --skip-jenkins --volname 'DevTools PG Prototype' \
    --app-drop-link 480 170 --volicon ../dmg/icon.icns \
    'DevTools PG Prototype_0.2.16_x64.dmg' 'DevTools PG Prototype.app'
  mv 'DevTools PG Prototype_0.2.16_x64.dmg' ../dmg/
)
```

## 复测步骤

在没有其他编译任务时执行。不要把日常使用的应用放到测试路径。准备一份来自 v0.2.16 Intel Mac DMG 的独立应用副本，放到 `.cache/bench/DevTools Workbench.app`，并确保上面的样例集群正在运行。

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
