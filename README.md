# 寰球智投 · Global Pulse Terminal

一个本地运行的「类同花顺」全市场行情与策略终端：A 股、美股专题、全球主要指数、全球期货、黄金白银、板块资金流向、财经快讯，以及基于规则模型的「今日复盘 / 下一交易日策略」。

> 数据来自公开行情接口，仅供学习研究，不构成投资建议。市场有风险，决策需独立判断。

## 系统简介

**寰球智投（Global Pulse Terminal）** 是一个自托管的个人行情与投资策略终端：前端是浏览器打开的单页应用，后端是零依赖的 Node.js 单进程服务，数据来自公开行情接口（东方财富 / 腾讯 / 新浪），自带账号体系与微信推送。

### 能力

| 模块 | 内容 |
|---|---|
| 行情 | A 股、美股（23/5：夜盘 21:00–04:00 / 盘前 / 盘中 / 盘后，含全日分时）、全球主要指数、全球期货、黄金白银、外汇 |
| 板块 | 行业/概念板块资金流向（今日 / 近 3 日 / 近 5 日 / 近 2 周 / 近 1 月） |
| 基金 | 自选基金、持仓、官方净值、穿透估算、基金排行与画像 |
| 策略 | 规则模型输出「今日复盘 / 下一交易日策略」、仓位建议、板块确认评分 |
| 账号 | 多账号注册登录，自选股票 / 自选基金 / 持仓按账号隔离，跨设备同步 |
| 推送 | 14:30 持仓策略、19:30 当日基金净值估值，支持 Server酱 / PushPlus / 企业微信 / 自定义 webhook |
| 外网 | Cloudflare 隧道 + 自有域名，电脑关机也能访问（2026-12-01 起部署在 7×24 常开的 iMac 上，NAS 保留为可回退目标） |

### 技术特征

- **零 npm 依赖**：只用 Node.js 内置模块 + 一个 ECharts 前端文件
- **单进程后端**：`server.js`（约 1.4 万行），账本 / 推送 / 行情等能力拆到 `src/lib`、`src/services`、`src/http`
- **纯前端渲染**：无框架，`public/js/app.js` 状态机 + ECharts
- **数据落盘**：SQLite（`data/gp.sqlite`，带版本化迁移）为权威存储，可用 `STORE=json` 一键回退到 `data/*.json`

## 操作概要

### v2.42.0 看盘布局与双端操作

- **全景与板块**　切换分时、近 20 日或近 90 日。从行业或概念进入明细，点选热力图可读完整数据。
- **指数与个股**　选择可见 K 线根数，拖动滑块调整日期，点击「放大」横屏看图。五大指数可按共同起点比较涨幅，也可分屏看走势。
- **连续看自选**　电脑用 ↑ ↓ 选股、回车打开、Esc 返回，手机用「上一只 / 下一只」按当前列表浏览。

[改版前后截图、操作说明与验证范围](docs/看盘布局与双端操作-v2.42.0.md)

### v2.39.0 策略验证与数据恢复

- 后台「自选股自动交易」支持历史自选名单和三段滚动验证。服务器只按本人保存时间回放，不会用今天的名单填补缺失历史。每周自动优化可要求完整覆盖 250 个交易日。
- 「持仓策略」与「量化模型」显示样本外表现、概率误差、对照模型和分段结果。组合或策略改变时回到规则分析，通过重新验证方可继续使用模型。
- SQLite 首次启动将本机旧模拟盘配置和加资批次一起导入。升级前请保留主机独立快照及对应规则、批次目录，在源端验证新版快照后再安排接管。JSON 模式仍需单独备份文件。

操作和验证结果见[策略验证、盘中性能与主备恢复](docs/策略验证与恢复演练-v2.39.0.md)。

### v2.38.0 多设备同步与后台管理

自选先加载报价，再分批补齐技术评分。手机端可查看离线与待同步状态。普通模拟成交要求本交易时段内的有效报价。云端预警和批量增加模拟资金均按实际目标处理。后台概览提供任务运行与报价质量信息，超级管理员可在用户管理中分配业务权限。

操作入口、冲突合并规则、批次恢复与验证范围见[全端优化与验收](docs/全端优化与验收-v2.38.0.md)。

### 管理员自选股自动交易与回测（v2.39.0）

在「后台管理 → 模拟交易 → 自选股自动交易」中启动或暂停，默认关闭。策略使用当前管理员已有模拟盘的现金与持仓，交易时段每分钟检查自选中的沪深普通 A 股。**自选中原来手动买入的持仓也可能卖出**。移出自选后停止管理，暂停不会清仓。关闭浏览器后服务端仍可运行。自动成交不分发给跟单人。

勾选「只观察信号」可先记录拟交易判断。观察期间不写入模拟成交，不应用自动调参，也不能重设回撤基准。总仓位和行业仓位上限默认均为 100%。可从历史版本恢复参数到表单，核对后另行确认启动。

可先回测 60、120 或 250 个交易日，和等额持有、沪深 300、现金比较扣费后表现。手动优化仅给出建议。每周自动优化需单独开启。全户回撤默认 10% 停止自动买入，暂停后可确认重设。历史表现不代表未来收益。

详见[模拟盘撮合、回测与风控说明](docs/模拟盘撮合与策略验证-v2.37.0.md)和[电脑端、手机端与后台复评](docs/全系统复评与优化路线图-v2.37.0.md)。

### 访问入口

| 场景 | 地址 |
|---|---|
| 外网 | `https://gp.ufomhb.xyz` |
| iMac 局域网（角色以后台实时探测为准） | `http://192.168.31.59:8090` |
| NAS 局域网（角色以后台实时探测为准） | `http://192.168.31.175:8090` |
| 本机开发 | `http://127.0.0.1:8090` |

首次打开会跳转登录页。**第一个注册的账号是主账号**，自动继承推送配置里的持仓，并继续使用微信推送；后续账号的自选与持仓互相隔离。

后台管理入口：`/admin.html`（管理员 / 超级管理员登录）。系统状态、用户权限、登录记录、每日流量与使用统计、微信推送、数据源、手机访问都已从终端设置移到后台；2026-11-17 起又新增两个板块：**部署到 NAS**（本机验证通过后一键推送代码，带 10 步进度）与**持仓策略**（按天记录加减仓建议、次日用净值验对错、按命中率自动调参）；2026-11-20 起再把持仓删除历史与两端互通独立成**持仓数据**板块；2026-12-01 线上迁到 iMac 后又加了一个**部署到 iMac**（同样的操作方式，11 步，多两步构建镜像 / 切换容器），**「部署到 NAS」原样保留**，等 NAS 能 root 后还能继续用；2026-12-05 再新增**线上切换**（NAS ⇄ iMac 一键互搬「代码 + 数据库 + 角色 + 隧道」，带双机容错接管、守卫与数据新鲜度保障，见下文「线上切换与容错」）。

### 运行方式

```bash
# 本机开发
npm start                                       # 或 node server.js --open
node server.js --port=8091 --host=127.0.0.1     # 换端口 / 只监听本机

# NAS（systemd）
systemctl status gp-terminal gp-tunnel           # 网页服务 / 隧道
systemctl restart gp-terminal                    # 改完代码后重启
```

### 与账号相关的接口

| 接口 | 作用 |
|---|---|
| `POST /api/auth/register` | 注册 |
| `POST /api/auth/login` | 登录（下发 30 天会话 Cookie） |
| `POST /api/auth/logout` | 退出 |
| `GET /api/auth/me` | 当前账号 |
| `POST /api/auth/password` | 修改密码（校验原密码，成功后旧会话全部失效） |
| `GET/POST /api/portfolio` | 自选股票 + 自选基金 + 持仓（按账号隔离） |
| `GET /api/admin/overview` | 后台概览（今日汇总、在线、最近登录） |
| `GET /api/admin/users` | 用户列表（角色、最近登录、今日/7 日使用） |
| `GET /api/admin/stats` | 每日流量与使用统计（按天 × 用户） |
| `GET /api/admin/logins` | 登录 / 改密 / 强制下线记录 |
| `GET /api/admin/system` | 服务、定时任务、磁盘、备份与统计存储 |
| `GET /api/admin/logs` | 后台读日志：末尾 N 行 + 关键词过滤（文件只接受白名单 id） |
| `POST /api/activity/ping` | 终端使用心跳（页面访问与在线时长） |

### 超级管理员

超级管理员（`role=super`）可以进入 `/admin.html`，管理所有普通用户与管理员的角色、重置密码、强制下线，并查看登录记录与使用统计。账号不写死在代码里，用脚本创建或重置：

```bash
node scripts/superadmin.js --user=superadmin   # 创建/重置，密码随机生成并打印
node scripts/superadmin.js --list              # 查看所有账号与角色
node scripts/superadmin.js --user=superadmin --password='自定义密码'
```

> 脚本只写入 `data/users.json` 的 scrypt 哈希，不保存明文；请把打印出来的密码另行保存。`data/users.json` 已在 `.gitignore` 中，不会随仓库发布。

### 数据与备份

运行数据有两种后端，由环境变量 `STORE` 决定（默认 `json`）：

| `STORE` | 存放位置 | 说明 |
| --- | --- | --- |
| `json`（默认） | `data/users.json`、`sessions.json`、`userdata/<id>.json`、`push-config.json`、`stats.json` | 旧行为，改造前一直用的方式，随时可回退 |
| `sqlite`（线上） | `data/gp.sqlite` | 事务写入，防并发丢写与崩溃损坏；账号 / 会话 / 自选 / 持仓 / 推送配置 / 统计全在库里 |

无论哪种后端，以下内容都不进数据库（可再生或内容类）：

- `data/boards.json` 板块清单、`data/sector-members.json` 板块成分、`data/us-sessions.json` 美股延时快照、`data/auction-YYYYMMDD.json` 竞价快照（自动保留最近 30 天）、`data/source-config.json` 数据源选择、`data/changelog.json` 更新履历。
- 行情数据只做内存 + 文件缓存，不进库。

**迁移与备份命令**（Node ≥ 22.5，`node:sqlite` 内置）：

```bash
node scripts/migrate-json-to-sqlite.mjs --dry-run   # 预演：只统计不写库
node scripts/migrate-json-to-sqlite.mjs --verify    # 正式导入并逐项比对
node scripts/backup-sqlite.mjs [输出路径]            # VACUUM INTO 一致性快照
STORE=sqlite node server.js                          # 用数据库启动
node server.js                                       # 去掉 STORE 即回退到 JSON
```

- **源 JSON 文件在迁移过程中只读**，所以回退只需去掉 `STORE=sqlite` 重启；代价是回退会丢掉切换之后写进库的新改动（真要回退，先 `node scripts/migrate-json-to-sqlite.mjs --dry-run` 看一眼再决定，或直接用迁移前的 tar 备份恢复）。
- 以上数据文件均已加入 `.gitignore`，不会进入仓库（含推送密钥与密码哈希）。
- NAS 上每天 03:30 自动备份到 `/data/backup/gp-data/`（`gp-data-backup.timer`，脚本在 `/data/gp/scripts/backup-gp-data.sh`，随代码部署更新）：`gp-YYYYMMDD.sqlite`（库快照）+ `data-YYYYMMDD.tar.gz`（其余文件），各保留 7 份；部署前的 `gp-before-*.sqlite` 单独保留 8 份。
  - **打包会排除 `data/bridge-backup`（iMac 异地镜像）与 `data/switch/snapshots`（切换快照）**：2026-12-05 发现镜像涨到 737 MB / 523 份，若不排除，7 天保留会把它们重复打包、吃掉数 GB（当时 `/data` 只剩 7.5 G）。排除后每日数据包约 95 KB。
  - 只备份**本机**的库：NAS 当备机时它备的是备机那份旧库；真正在用的数据在 active 侧（iMac 的 10 分钟快照 + 异地镜像）。
- 自测：`node scripts/selfcheck-p0.mjs`（安全基线 39 项）、`node scripts/selfcheck-store.mjs`（存储层 23 项，含迁移校验、并发登录、重启保持、回退）。

#### 数据库版本化迁移（schema v2，2026-11-17）

库结构不再靠「改代码 + 手工 ALTER」，而是纳入版本管理：

```bash
node scripts/migrate.mjs --status          # 看当前版本 / 待执行迁移 / 结构漂移
node scripts/migrate.mjs                   # 执行迁移（幂等，已最新则什么都不做）
node scripts/migrate.mjs --db=/tmp/x.sqlite # 对指定库操作（演练 / 排查）
node scripts/check-schema.mjs              # 只核对结构：缺表/缺列 → 退出码 1
```

- 版本号存在 SQLite 的 `PRAGMA user_version` 里，迁移条目在 `lib/store.js` 的 `MIGRATIONS` 数组；`SCHEMA_VERSION` 是代码期望的版本。
- **服务启动时自动迁移**（`openDb()` → `migrateOnOpen()`）；每条迁移在独立事务里执行，成功才写版本号，失败整条回滚并抛出，服务**不会带着旧结构启动**（避免 `no such column` 静默 500）。
- 老库（`user_version=0`）只有在结构与 `SCHEMA` 完全一致时才「认领」为当前版本，有缺则保持 0，让结构核对继续报错，不被版本号掩盖。
- 改结构的标准动作（三处必须同一次提交）：`SCHEMA` 里加新表/新列（让全新安装正确）+ `MIGRATIONS` 追加一条带 `version` 的迁移（让老库跟上）+ 递增 `SCHEMA_VERSION`；测试 `test/store-migrations.test.mjs` 会拦住「只加迁移忘了改 SCHEMA」的疏漏。
- 当前 v2 新增两张表：`strategy_records`（持仓策略按天记录，`payload` 存整条 JSON）、`strategy_meta`（规则参数 / 评价口径 / 调参历史 / 自动调参开关）。

### 日志与排障

服务端把 `console` 输出同时写文件，后台「系统日志」菜单直接读这些文件，不用再登 NAS：

| 位置 | 内容 |
| --- | --- |
| `logs/server.log` | 当前日志（启动信息、每个请求一行、`console.error`） |
| `logs/server.log.1~3` | 按大小轮转的历史（单文件 5 MB 上限，共保留 3 份） |
| `data/crash.log` | 未捕获异常 / 未处理 Promise 拒绝 / 收到 SIGHUP 的记录（进程没打印就退出的情况） |

- 后台入口：`/admin.html` → **系统日志**。可选文件、行数（100–1000）、关键词过滤，勾「每 5 秒刷新」可当实时尾随；日志用 `textContent` 渲染，不会把日志里的内容当 HTML 执行。
- 接口：`GET /api/admin/logs?file=server&lines=200&q=error`（管理员）。`file` 只接受内部白名单 id（`server` / `server.1~3` / `crash`），传路径不会越权读文件。
- 可调环境变量：`LOG_TO_FILE=0` 关闭落盘；`LOG_DIR` 改目录（默认 `logs/`）；`LOG_MAX_BYTES` 改单文件上限（默认 5242880）；`LOG_KEEP` 改保留份数（默认 3）。
- 落盘失败（磁盘满 / 只读挂载）不会影响服务：连续失败 3 次后自动摘掉文件写入，只在 stderr 提示一次。
- NAS 上除了这个菜单，也可以用 `journalctl -u gp-terminal -n 200 --no-pager` 看同样的输出（stdout 由 systemd 收集）。


### 部署拓扑（2026-12-05 起：iMac 在线、NAS 备用，可一键互换）

```
Cloudflare（gp.ufomhb.xyz，隧道 fcf2dbbd-…）
   │ 同一时刻只允许一个 connector
   ├──────────────────────────────┐
   ▼                              ▼
iMac 192.168.31.59（active）     小米 NAS 192.168.31.175（standby）
   ├─ Docker 容器 gp-terminal       ├─ gp-terminal.service   Node 24.22（/data/node24）· :8090
   │    :8090 · 代码在镜像里         ├─ gp-tunnel.service     cloudflared（默认 disabled）
   │    数据 ~/gp/data 挂载          ├─ gp-root-shell.service 2323（IP 白名单）
   ├─ com.gp.tunnel   cloudflared   ├─ dockerctl.service     Docker 控制台 :9302
   ├─ com.gp.watchdog 60s 看护      ├─ gp-plugin-keep.timer  插件自愈（每 2 分钟）
   ├─ com.gp.backup   10min 快照    ├─ gp-data-backup.timer  每日 03:30 备份
   ├─ com.gp.nas-sync 15min → NAS   ├─ gp-failover.timer    容错代理（60s）
   ├─ com.gp.status   60s 状态      └─ gp-snapshot.timer    10min 库快照
   ├─ com.gp.failover 容错代理（60s）
   └─ com.gp.pull     15min ← NAS 快照
```

两侧各有一份 `data/switch/role.json`：**active 侧才允许连隧道、才允许写数据**；备机保持冷备（应用停、隧道断），数据靠每 10～15 分钟的快照互相同步。谁在服务由公网 `https://gp.ufomhb.xyz/api/health` 的 `instance` 字段裁定（详见下文「线上切换与容错」）。

NAS 上的部署方式（**没有 git，靠 scp 同步代码**）：

- **推荐：后台 `/admin.html` → 「部署到 NAS」→ 点「推送到 NAS」**（仅超级管理员，需二次确认）。流程固定 10 步并显示进度：检查本机工具与 NAS 连通性 → 打包代码 → 备份 NAS 现有代码 → **备份数据库快照**（`VACUUM INTO`）→ 上传 → 解压覆盖 `/data/gp` → **执行数据库迁移** → 重启 `gp-terminal` → **核对数据库结构** → 健康检查与版本核对。
  - 迁移特意排在重启**之前**：失败时线上进程仍跑旧代码，会自动 `tar` 回滚文件，站点不受影响（数据库有快照可回退）。
  - 只同步代码（`server.js` / `package.json` / `src` / `lib` / `public` / `scripts` / `data/changelog.json`），不动 NAS 上的 `data/` 运行时数据。
  - 等价命令行：`node tools/deploy-nas.mjs`（与按钮共用同一套引擎 `src/lib/nas-deploy.js`）；`--dry` 只预检不推送。`tools/` 整个目录在 `.gitignore` 里，部署 CLI 需 `git add -f` 才会进库。
- 代码目录 `/data/gp`（`server.js` / `lib` / `src` / `public` / `scripts` / `package.json` / `data`），systemd 单元 `/etc/systemd/system/gp-terminal.service`。
- **`src/` 必须一起同步**：`server.js` 会 `require('./src/lib/*')`，只 copy server.js 会导致起不来。
- Node 运行时：`/data/node24`（v24.22.3，2026-11-15 从 v20 升级，为 P1 的 `node:sqlite` 做准备）；旧的 `/data/node`（v20.19.4）保留，回滚时把单元里的 `PATH` 与 `ExecStart` 改回 `/data/node/bin/node` 即可。
- 手工升级流程：备份 `/data/gp` → scp 覆盖代码 → `systemctl restart gp-terminal` → `curl -s localhost:8090/api/health` 验证。
- 备份：`/data/backup/gp-code/`（代码，按次）、`/data/backup/gp-data/`（每日 03:30 快照，保留 7 天）与每次推送前的 `gp-before-<版本>-<时间>.sqlite` 库快照。

#### iMac 上的部署方式（Docker，2026-12-01 起的线上）

NAS 拿不到 root，2026-12-01 22:20 起线上整体迁到 iMac（`192.168.31.59`，macOS 13.7.8，`meng-haibo`）。应用跑在 Docker 里，**代码是打进镜像的**，`data/` 用 volume 挂载，所以部署比 NAS 多两步。

- **推荐：后台 `/admin.html` → 「部署到 iMac」→ 点「推送到 iMac」**（仅超级管理员，需二次确认，同时只允许一个任务）。11 步：检查本机工具与 iMac 连通性 → 打包代码 → 备份 iMac 现有代码 → **备份数据库快照**（`VACUUM INTO`）→ 上传 → 解压覆盖 `~/gp` → **构建镜像** → **执行数据库迁移** → **切换容器** → **核对数据库结构** → 健康检查与版本核对。
  - 顺序与 NAS 版同源：迁移排在切换容器**之前**，失败只回滚代码文件、容器不动，站点不受影响；镜像构建也在切换前完成，所以**真正停机的只有切容器那几秒**。
  - 切换前会把「当前容器用的镜像 **ID**」记下来做回滚锚点（不用 tag：同版本号重复部署时 tag 会被覆盖），新版本健康检查不过就自动切回原镜像并再校验一次。
  - 成功后额外给镜像打 `gp-terminal:current` 标签 —— 看护脚本（`com.gp.watchdog`）在容器丢失时用它重建，避免被硬编码的旧版本号悄悄回滚。
  - 认证走专用私钥 `~/.ssh/id_ed25519_imac`（Windows 的 OpenSSH 无法用管道喂密码，必须用公钥 + `BatchMode`）；公钥安装脚本 `tools/_imac_key_setup.py`。
  - 等价命令行：`node tools/deploy-imac.mjs`（与按钮共用同一套引擎 `src/lib/imac-deploy.js`）；`--dry` 只预检不推送。
- 代码目录 `~/gp`（`server.js` / `lib` / `src` / `public` / `scripts` / `package.json` / `data` / `deploy`），容器 `gp-terminal`（镜像 `gp-terminal:<版本>`，`--restart unless-stopped`，`-p 8090:8090 -v ~/gp/data:/app/data`）。
- 构建上下文是 `~/gp`，引擎每次会幂等写一份 `.dockerignore`（排除 `data` / `backup` / `logs` / `bin` / `cf` 等），不然每次都要把 60 MB 的运行时数据送进 Docker VM。经典构建器（`DOCKER_BUILDKIT=0`）是必须的：BuildKit 会去 `auth.docker.io` 校验基础镜像而超时。
- 备份：`~/gp/backup/code/`（代码，按次推送前）、`~/gp/backup/deploy/`（推送前的库快照）、`~/gp/backup/gp-*.sqlite`（看护定时快照，每 10 分钟、保留 24 份），并由 `com.gp.nas-sync` 每 15 分钟把新快照同步到 NAS 的 `gp/data/bridge-backup/`（脚本 `scripts/sync-nas.sh`）。
  - 异地镜像的保留策略：**最近 24 份 + 最近 7 天每天 1 份**（约 40 MB）；每轮挂到全新临时挂载点，挂载后先确认能看到目标目录再拷贝，不会复用可能挂死的旧挂载（2026-12-05 修：旧版复用挂载点导致「远端 0 份」且 737 MB 历史文件永远清理不掉）。
  - NAS 当备机时自己的 `gp-snapshot.timer` 不拍快照（`--if-active`），备机可用数据来自上面这份镜像；iMac 当备机时则用 `com.gp.pull` 每 15 分钟从 NAS 的 `switch/snapshots` 拉回来。
- 回滚到原生 Node（不经过 Docker）：`docker stop gp-terminal` → 把 `~/Library/LaunchAgents/com.gp.terminal.plist.disabled` 改回 `.plist` → `launchctl bootstrap gui/$(id -u) …`。

#### 线上切换与容错（v2.20.0）

两侧都能跑，但**同一时刻只允许一侧连隧道、只允许一侧写数据**。这条约束靠三样东西保证：

1. **角色文件** `data/switch/role.json`（每侧一份，`active` / `standby`）；
2. **守卫脚本**：NAS 的 `gp-tunnel.service` 与 iMac 的 `com.gp.tunnel.plist` 不再直接起 cloudflared，而是先跑 `scripts/tunnel-guard.sh` → `role-agent.mjs --decide tunnel`（active 且公网不是别人在服务才放行）；iMac 的 `com.gp.watchdog` 同样先过 `--decide watchdog`（备机不拉起容器，否则 60 秒后又被拉回来）；
3. **公网裁决**：`/api/health` 带 `instance` / `role` / `switchAt` / `priority`，备机接管前、活跃侧退让前都以它为准 —— 两侧不需要互相读文件、也不需要三方共识。

**后台入口**：`/admin.html` → 「线上切换」三张卡片。

| 卡片 | 能做什么 |
| --- | --- |
| 当前线上 | 公网健康与延迟、两侧角色/版本/应用/隧道/数据库新鲜度/守卫状态、冲突告警（双隧道、无隧道、角色冲突、版本不一致、守卫缺失、备份定时器停摆） |
| 一键切换 | 「迁回 NAS」「迁回 iMac」「预检（不动线上）」「修复 NAS 每日备份」「收敛到 iMac / NAS」 |
| 容错 | 模式（关闭 / 观察 / 自动）、失败阈值、冷却秒、是否允许旧数据接管、是否抢占回切；两侧代理最近 tick 与最近事件；「安装/修复两侧守卫」 |

**迁回 NAS / 迁回 iMac 的 10 步**（`src/lib/switchover.js`，权重合计 100，前端按后端返回的步骤渲染）：

```
检查两侧连通性与当前角色 → 对齐目标代码版本（不一致就复用「部署到 NAS / iMac」推一次）
→ 取源侧一致性快照（VACUUM INTO）并本机校验 → 停源侧隧道/看护/应用（冻结写入）
→ 冻结后再取一次正式快照并装到目标侧（停应用→备份旧库→换库→删 -wal/-shm→起应用）
→ 目标侧 migrate + check-schema + 行数逐项对比 → 写角色 active 并拉起目标侧隧道
→ 公网核对 instance / 版本 → 安装两侧守卫（并拉起 NAS 每日备份）→ 留痕
```

- **停机窗口约 20–40 秒**（停源侧隧道 → 目标侧隧道注册完成）；真正动数据的时间更短。
- **数据以源侧为准**：目标侧现有库会被覆盖（先备份成 `gp.sqlite.bak-switch-<时间戳>`）。备机上分叉期间的写入会丢，界面在切换前会明说。
- **必须用 VACUUM INTO 快照，不能直接拷 `gp.sqlite`**：iMac 的库在 WAL 模式，未落盘的 `-wal` 可能有几 MB，直接拷会丢最后一次写入；装库后也要删掉目标侧的 `-wal/-shm`。
- **失败自动回滚**：按步骤矩阵恢复（重新拉起源侧隧道/应用/角色、还原目标侧旧库），日志里逐条显示。回滚不覆盖「守卫安装」这一步失败 —— 那一步失败只会告警，可单独重试。
- 等价命令行：`node tools/switch.mjs --to=nas`（`--dry` 只预检、`--status` 看状态）。

**容错接管**（`scripts/role-agent.mjs`，两侧各一个 60 秒代理，默认 `mode=advise` 只记录不改动）：

| 规则 | 行为 |
| --- | --- |
| R1 自愈 | 本侧是 active 且本地 `/api/health` 不通 → 重启本侧应用（每小时最多 3 次） |
| R2 接管 | 本侧是 standby + 公网连续 N 次（默认 3 次）失败 + 冷却期外 + 本地就绪 + 有可用快照 → 装快照、起应用、写 role=active、起隧道、90 秒内验证公网是自己在服务；失败则退回 standby |
| R3 退让 | 本侧是 active 但公网报的是对方：对方 `switchAt` 比我晚 60 秒以上 → 无条件退让；时间接近（双活僵局）→ 按 `priority`（默认 iMac=10、NAS=20，小者优先）退让，保证不会双方同时退 |
| 角色未知 | `role.json` 缺失/损坏时**永不自动接管**，只告警（避免两侧双双接管） |

- 数据新鲜度：iMac 每 10 分钟 `VACUUM INTO` 并每 15 分钟推到 NAS；NAS 每 10 分钟写 `data/switch/snapshots`，iMac 每 15 分钟拉到 `~/gp/backup/from-nas`。所以任一方向接管，手上的数据都不超过约 15 分钟，后台会标注「数据截至 X」。
- 接管策略二选一：默认**允许旧数据接管**（可用性优先，界面标注滞后）；把 `requireFreshData` 打开就变成「数据太旧宁可不接管」。
- 默认**不抢占**：原活跃侧恢复后不会自动抢回，要回切就手工点「迁回 iMac」。

**守卫安装**（幂等，可重复执行；后台「容错 → 安装/修复两侧守卫」或命令行）：

```bash
# iMac（meng-haibo）
sh ~/gp/scripts/install-role-guards.sh --instance=imac --role=active --enable-failover=1
# NAS（root，BusyBox sh）
sh /data/gp/scripts/install-role-guards.sh --instance=nas --role=standby --enable-failover=1
```

安装器会：备份并改写 `com.gp.tunnel.plist`（`KeepAlive` 改成 `SuccessfulExit=false`，守卫拒绝时不再每 5 秒重启）/ `com.gp.watchdog.plist` / 新增 `com.gp.failover.plist`、`com.gp.pull.plist`；NAS 上写 `gp-tunnel.service`（守卫包装）/ `gp-failover.timer` / `gp-snapshot.timer`，并把原 unit 备份到 `/data/gp/deploy/units/`（**固件升级清空 `/etc` 后用它或重跑安装器恢复**）。

两个容易踩的细节：

- **第一次安装请用后台的「安装/修复两侧守卫」**（它会 `--reload=1`，装完立刻加载 launchd/systemd 任务）。切换流水线里的 guards 步用的是 `--reload=0`：只落文件、改 enable 状态，**不打断正在跑的 cloudflared**，避免切换刚完成就抖 2–5 秒；新守卫在下次自然重启时生效。
- **备机不自己拍数据库快照**（NAS 的 `gp-snapshot.service` 带 `--if-active`）：备机的库是上次切走时的数据，mtime 很新但内容旧，自拍快照会被当成「最新的」在接管时用旧数据覆盖自己。备机的快照一律来自对方 active 侧（iMac 每 15 分钟推到 NAS 的 `bridge-backup`、NAS 每 10 分钟的快照被 iMac 每 15 分钟拉到 `from-nas`）。

> 注意：NAS 固件升级会清掉 `/etc/systemd/system` 下的自定义单元（2026-12-01 的事故就是这个原因）。升级后请重跑一次守卫安装器，后台「冲突告警」里也会出现 `GUARDS_MISSING`。

> 仓库只保存代码与文档；账号、密钥、隧道凭证均在本地，不入库。

### 安全基线（P0，2026-11-15）

服务端已默认启用：安全响应头（CSP 先 `Report-Only`）、`nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy`、`Permissions-Policy`、HTTPS 下的 HSTS；会话 Cookie 在 HTTPS 下带 `Secure`，`data/sessions.json` 只存 `sha256(token)`；POST 校验同源 `Origin`；关闭开放注册；登录限流按「IP + 用户名」；webhook 只允许 `https` 且拒绝内网地址；JSON 落盘改为「临时文件 + rename」原子写。

| 环境变量 | 默认 | 作用 |
| --- | --- | --- |
| `ALLOW_REGISTER` | `0` | 是否允许注册新账号。空库时第一个账号始终可注册；之后要给同事开账号，可临时设 `1`，或用邀请码 |
| `INVITE_CODE` | 空 | 设置后注册必须带 `invite` 字段（登录页注册表单不显示此字段，走邀请码时用接口或先临时打开注册） |
| `TRUST_PROXY` | 空 | **部署在 Cloudflare 隧道 / 反向代理后必须设置**：`cloudflare`（读 `CF-Connecting-IP`）或 `1`（读 `X-Forwarded-For` 首段）。不设置时一律用直连地址，转发头会被忽略（防伪造） |
| `CSP_ENFORCE` | `0` | 先以 `Report-Only` 观察控制台违规；确认无误后设 `1` 强制执行 |

NAS 上的 systemd 单元建议加一行：

```ini
Environment=TRUST_PROXY=cloudflare
```

> 升级到本版本后，旧会话全部失效（令牌改存哈希），删除 `data/sessions.json` 可立即清空，重新登录一次即可。

### 测试与结构（P2，2026-11-15）

```bash
npm install                               # 只装测试依赖 jsdom（运行时仍然零依赖）
npm test                                  # 单元 + 集成 + DOM + 路由表 + 日志 + 策略 + 部署 + 指标 + 数据中心 + 基金分析/多组合/持仓删除历史（555 项，起隔离实例，不碰 data/）
npm run selfcheck                         # 安全基线 39 项 + 存储层 23 项
```

- 测试在 `test/`：`paper-ledger`（模拟盘费用/整手/最大可买/买卖记账/已实现累计/增量资金/逐日盈亏/扩展字段保留）、`paper-automation`（撮合/条件单/网格/周期收益/回撤/现金账户 0.00%）、`paper-calendar-rates`（盈亏日历按本金 + 增量资金）、`fund-holdings-ops`（自选基金加仓/减仓不改历史、盘中 9:30～15:00、本周盘中补点）、`fund-analytics`（基金分档/连涨天数/主题等权指数/榜单排序）、`portfolio-groups`（多份持仓组合 CRUD、隔离、建仓日、快照恢复、加减仓流水往返）、`holding-trash`（删除留档 / 按原值恢复 / 已重新持有跳过 / 删组合留档，JSON 与 SQLite 双跑）、`auth`（注册/登录/改密/会话失效）、`portfolio`（清洗、跨账号隔离、sqlite 模式）、`security`（安全头、同源校验、穿越、SSRF、后台权限、日志脱敏）、`logs`（轮转、末尾读取、关键词过滤、`/api/admin/logs` 鉴权与路径白名单）、`unit-security`（`src/lib/*` 纯函数）、`unit-push`（时段判断/幂等/配置归一）、`indicators`（KDJ/BOLL 公式与边界）、`datacenter`（席位归一化、上海时区日期、新股/转债申购与席位明细字段口径）、`routes`（解析源码里所有 /api 端点，逐个确认分发器认得）、`dom-smoke`（jsdom 载入真实 index.html，驱动快讯/榜单/基金页/策略页/预警/K 线控件/模拟盘盈亏日历与排行详情/叠层弹窗/加仓减仓弹窗的渲染函数）。
- 测试脚手架 `test/helpers/app.mjs` 会把代码复制到临时目录、用随机端口起一个实例，所以**不会改动仓库里的 `data/`**。
- 服务端纯逻辑在 `src/lib/`（`security.js` / `net-safety.js` / `log-files.js`），推送子系统在 `src/services/push.js`，HTTP 路由分发在 `src/http/routes.js`（三组：`handleAuth` / `handleAdmin` / `handleApi`，依赖由 `createHttpRoutes(deps)` 注入）。
- 前端已拆出 `public/js/util.js`（格式化/转义）、`public/js/dom.js`（选择器 `$` / `$$`、`toast`、`debounce`）、`public/js/api.js`（`api` / `apiPost` / 401 跳登录）、`public/js/core.js`（版本号、存储键、账号命名空间、预警 v2 结构、本地存储、全局 `state`），以及两个视图模块 `public/js/views/funds.js`（基金页渲染）与 `public/js/views/market.js`（全景页行情渲染 + 只读行情索引）；v2.11.0 又加了 `views/paperpnl.js`（模拟盘盈亏日历 / 累计收益）与 `views/pnlcalendar.js`（基金与模拟盘共用的日历网格 DOM）。`app.js` 当时从 7,285 行降到 6,828 行；到 v2.33.0（2026-12-12）又涨回约 1.3 万行（策略 / 自选 / 板块 / 美股等视图仍在其中），后续按同一模式继续拆。视图模块的边界约定：**只做 state → DOM 的纯渲染**，取数（`load*`）与交互仍留在 `app.js`。
- 前端渲染约定：**外部文本进 `innerHTML` 前必须 `esc()`；进 `href`/`src` 前必须再过 `safeUrl()`**（`esc` 挡不住 `javascript:` 协议）。2026-11-15 审计了 225 处模板插值，35 处文本型全部安全，并补了 `safeUrl` 覆盖快讯链接等 2 处 href。
- CI：`.github/workflows/test.yml` 在 push / PR 时跑语法检查 + `npm test` + 两个 selfcheck。

### v2.29.0 更新（2026-12-06）

> 委托与挂单面板两处硬伤：「改单」按钮点了没反应（一点就抛 ReferenceError）、列表没有纵向滚动条只能看到前 9 条。同时给列表加了展开 / 收起（默认 6 条）。**只在本地 8090 验证，未推送线上。**

- **「改单」修复（高优先级）**：`public/js/views/paperauto.js` 的 `openPaperReplaceOrder` 调用了 `pushOverlay`，但它是 `app.js` 的模块内函数，视图模块里没有这个标识符 —— 点「改单」直接 `ReferenceError: pushOverlay is not defined`，弹窗打不开、连 toast 都没有（CDP 抓到的异常栈就是 `paperauto.js:228`）。现在把 `mountOverlay` / `pushOverlay` / `topLayer` 拆成 `public/js/overlay.js`，`app.js` 与各视图模块共用同一份实现；关闭仍走 `app.js` 的 `closeOverlay()`（它要清 `state`、退 hash、释放滚动锁），所以叠层语义、body 滚动锁、详情 hash 回退都没有变。顺手修掉改单弹窗「新限价（元）／新委托股数」两个标签被压成两行（`.paper-replace-modal .input-wrap span { white-space: nowrap }`）。
- **展开 / 收起（默认 6 条）**：委托面板标题右侧新增 `#paperOrdersToggle`（`展开全部 N 条` / `收起`），默认只渲染最新 6 条，`state.paperOrdersOpen` 记住展开态，状态筛选切换不丢；meta 同步说明「只显示最新 6 笔，点展开全部看其余 N 笔」/「已展开 N 笔（可上下滚动）」。按钮只在 `filtered.length > 6` 时出现。
- **列表纵向滚动（根因）**：`.table-scroll` 把 `overflow-y` 定成了 `hidden`，`.tall-table` 的 `max-height`（桌面 560px、手机 60vh）于是变成「裁剪」而不是「滚动」—— 委托列表只能看到前 9 条，后面的行既点不到也滚不到。新增 `.table-scroll.tall-table { overflow-y: auto }`（两类的选择器权重高于单类，稳定生效），`th` 的 sticky 表头也随之真正粘住；手机端展开后放宽到 66vh。同一条规则顺带修好「最近成交」展开后被截断的同款问题。
- **测试**：`dom-smoke` 新增「委托列表默认 6 条 + 展开/收起，改单弹窗能打开」—— 直接调用 `openPaperReplaceOrder` 并断言弹窗渲染出来、限价 / 股数按原值预填，这条用例以前会立刻撞上 `pushOverlay` 未定义；`npm test` **595 项（594 通过 / 1 按设计跳过 / 0 失败）**。
- **验收**：`tools/verify-orders-2290.js`（390×844 + 1440×900）—— 默认 6 条、按钮文案「展开全部 N 条」、点改单无异常、弹窗宽度在屏内、改价改量提交后回读接口确认为 `1.11 / 200`、弹窗自动关闭、展开后 `overflowY=auto` 且 `scrollHeight>clientHeight`、滚到底最后一条完整可见、再点收起回到 6 条、桌面端 560px 高表可滚动且按钮在标题栏内；截图存 `docs/screenshots/v2.29.0-orders/`。
- **顺手清掉验证残留**：验收脚本会挂 8 笔 1 元「贵州茅台」限价单来造数据（跑完自动撤单），撤单记录留着会污染账户，已按「已撤 + 600519 + 限价 ≤2 元 + 零成交」把它们从 `data/userdata/<id>.extras.json` 里清掉（清理前备份 `.bak-20261206`），账户回到 1 笔成交（平安银行 100 股）、现金 2,998,773 元。

### v2.28.0 更新（2026-12-06）

> 12/06 手机端四条细节修复：持仓行「买入 / 卖出」不再被挤出屏幕、模拟买卖弹窗去掉多余的横向滚动条、滚动时屏幕上方的黑色空导航空条消失、底部 Tab 支持自选 4 个栏目并调顺序。**只在本地 8090 验证，未推送线上。**

- **持仓表按钮不出屏**：`.paper-pos-actions` 间距 10 → 8px（用户提的「再靠近 2px」），按钮内边距 6 → 4px，持仓 / 操作格单元格左右内边距 5 → 4px。390px 屏上两按钮内边距合计让出约 12px，375 / 360 / 320px 也不再需要横向滑动才能点到「卖出」；≤360px 再隐藏「已实现」一列（数据仍在「个股累计收益」表），特大字号同样不出屏。
- **弹窗横向滚动条（根因是「?」气泡）**：`.hint-bubble` 收起时是 `opacity:0 + visibility:hidden`，但 200px 宽的气泡仍然参与布局，把 `.paper-trade-modal` 的 `scrollWidth` 撑到 394px（clientWidth 340）。改成 `display:none`（展开与 `.is-floating` 时 `display:block`）后，弹窗 `scrollWidth === clientWidth`，页面 `scrollWidth` 也回到视口宽度。这是全局修复，桌面端同理。
- **顶部黑线**：v2.27.0 把 12 个标签收进底部 Tab 后，`.mainnav` 只剩一条 13px 的空条，且仍 `position:sticky; top:52px` —— 滚动时就是屏幕上那条黑线。现在手机端（≤780px 及横屏矮屏）整条 `.mainnav { display:none }`；顶栏（品牌 / 搜索 / 账号）位置不动，滚动时内容直达屏幕顶端。
- **底部 Tab 自选 4 个 + 排序**：新增「更多 → 底部 Tab」编辑器 —— 12 个板块任选 4 个、↑ ↓ 调顺序、移除后从下方补选、一键恢复默认；选择存 `state.settings.mobileTabs`（按账号落 localStorage），底部栏由 `renderMobileTabs()` 重建，栅格栏数用 `--mtab-count` 跟着数量走（`repeat(var(--mtab-count,5),1fr)`）。全部 12 个板块始终可从「更多」进入；当前板块不在底部 4 格时高亮「更多」。已选栏目再点一次，行情 / 基金分组弹出板块选择（沿用 v2.27.0「行情」的行为，`MOBILE_TAB_OF_VIEW` 保留分组语义）。
- **测试**：`dom-smoke` 重写底部 Tab 用例并新增编辑器用例（默认 4 个 + 更多、非法项过滤 / 去重 / 截到 4 个、顺序落盘与重绘、`--mtab-count`、空选择回退默认、编辑器加 / 删 / 上移 / 恢复默认）；`npm test` **594 项（593 通过 / 1 按设计跳过 / 0 失败）**。
- **验收**：`tools/shot-mobile-2280.js` 在 390×844 真机尺寸下断言 —— 主导航隐藏、滚动 700px 后无吸顶条、持仓表无横向溢出且两按钮间距 8px、买 / 卖弹窗 `scrollWidth = clientWidth`、页面未被撑宽、底部 5 等分栅格、编辑器 4 行 + 8 个可选、上移 / 移除 / 新增 / 恢复默认全部生效、自选 Tab 点击进对板块、不在底部 4 格时高亮「更多」、横屏 Tab 仍在；截图存 `docs/screenshots/v2.28.0-mobile/`。

### v2.27.0 更新（2026-12-06）

> 模拟交易 P2 批次（9 项）：五档盘口、改单、资金流水 / 交割单、持仓分析、仿真度开关（价格笼子 / 集合竞价 / 涨停排队 / 成交量上限 / 规模滑点 / 单笔上限）、消息中心、手机底部 Tab、PWA 完善、主题与字号 + 下拉刷新。**只在本地 8090 验证，未推送线上。**

- **P2-1 五档盘口**：下单弹窗新增买一~买五 / 卖一~卖五（`paperOrderBookOf`），价格按最新价 ± 最小变动价位推算、挂单量按当日成交量分摊并做确定性扰动，点任意档位 `paperPickLevel` 自动切限价并填价。行情源没有真实买卖档，界面标注「模拟档位」并配说明，不假装是真实盘口。
- **P2-2 改单**：`paper-automation.replaceOrder` + `POST /api/paper/order/replace`。未成交的限价委托可改价 / 改量，沿用原委托 id 与创建时间（不重新计时），改完重新冻结并立即撮合一次；服务端再校验涨跌停带、价格笼子、申报数量、单笔上限、现金与可卖份额；已结束委托与市价单拒绝改单。
- **P2-3 资金流水 / 交割单**：新增 `src/services/paper-flow.js`（纯逻辑）+ `GET /api/paper/flow`、`/api/paper/statement`。逐笔现金变动（买入计流出含费用、卖出计流入扣费用、分红与增量资金计流入）与逐笔余额；按日汇总成交割单（期初 → 逐笔 → 期末，跨日现金连续）；逐笔累加与账户现金的差额显式给出便于对账。导出新增持仓 / 资金流水 / 交割单 / 权益曲线四类 CSV。
- **P2-4 持仓分析**：`/api/paper` 新增 `analysis`（每只仓位占比、行业分布、集中度 top1/top3/top5、单只 >40% 预警）；持仓表新增「仓位」列与占比条（手机上隐藏，避免多一列溢出），下方新增行业分布卡片。
- **P2-5 仿真度开关**：全部做成 `trading.*`，**默认全关 = 与 v2.26.0 行为完全一致**，后台逐项开关 + 「全部开启」预设。① 价格笼子（创业 / 科创 ±2%、北交所 ±5%）；② 集合竞价（09:15–09:25 / 14:57–15:00 不即时成交，09:20–09:25 与 14:57–15:00 不可撤单）；③ 涨停 / 跌停排队（封板期间保持挂单中）；④ 成交量上限（单笔 ≤ 当日成交额 × `volumeCapPct`%，超出留到下一 tick，不足一手本 tick 不成交）；⑤ 规模感知滑点（按委托额占成交额比例叠加，上限 50bp）；⑥ 单笔申报上限按板块（科创板限价 10 万 / 市价 5 万，创业板 30 万 / 15 万，其余 100 万，默认开）。
- **P2-6 消息中心**：面板右上角铃铛 + 未读数，弹层列出成交 / 委托已撤·已失效·被拒 / 分红到账（最近 80 条，已读时间按账号存本机）；「桌面通知」开关走 Service Worker `showNotification`，点通知聚焦窗口并跳 `#paper`。
- **P2-7 手机底部 Tab**：≤780px（含横屏矮屏手机）隐藏顶部 12 个标签，改由底部 5 个入口（全景 / 行情 / 基金 / 模拟 / 更多）导航；「更多」= 全功能网格 + 外观 + 安装 / 消息入口；深链首屏也会正确高亮。
- **P2-8 PWA 完善**：新增 PNG 主屏图标（192 / 512 / maskable / apple-touch，`tools/gen-pwa-icons.py` 生成）、manifest 补 `shortcuts`（模拟交易 / 自选 / A股）、`display_override`、`categories`；Service Worker 预缓存图标、离线导航返回带「重新加载」的提示页、支持 `notificationclick` 与 `push`；`beforeinstallprompt` 捕获 + 「安装到桌面」引导（iOS 提示分享 → 添加到主屏幕）。
- **P2-9 外观与手势**：深色 / 浅色 / 跟随系统主题 + 四档字号（`html[data-theme]` / `[data-font]`），存本机（按账号分开），首屏渲染前应用避免闪烁；手机顶部下拉 150px 松手触发全量刷新（表格 / 弹层 / 输入框内不误触）；离线横幅提示 + 联网自动刷新；横屏（高 ≤520px）压缩纵向占用、弹窗 96vh、分时图 120px。
- **顺手修的泄漏**：下单弹窗 5 秒报价轮询在「弹窗已关、`state.paperTrade` 先被置空」时不会自行停止（先判 state 再判表单），现在先判表单，关闭即停。
- **测试**：新增 `test/paper-flow.test.mjs`（6 项：流水口径 / 余额对账 / 区间过滤 / 交割单连续 / 仓位占比与集中度 / 未分类与 0 股），`paper-automation` +8（改单 / 价格笼子 / 集合竞价 / 涨停排队 / 成交量上限 / 折算函数 / 单笔上限），`paper-api` +5（仿真度开关与夹取 / 改单接口 / 流水与交割单 401 与口径 / 四类导出 / 持仓分析），`dom-smoke` +6（五档盘口点档填价 / 行业分布与仓位列 / 消息中心未读 / 底部 Tab / 主题字号 / 流水与交割单渲染）；`npm test` **593 项（592 通过 / 1 按设计跳过 / 0 失败）**。

### v2.26.0 更新（2026-12-06）

> 模拟交易对标同花顺再做一轮：修掉「周末/节假日挂的限价单开盘前就失效」「除权日之后买入也领分红」「ETF 卖出被多扣印花税」三个口径问题，补齐场内基金涨跌幅、科创板/北交所/可转债申报数量，手机端下单体验与界面信息一并补齐。**只在本地 8090 验证，未推送线上。**

- **W1 限价单到期按交易日（高危修复）**：`expireAtOf` 以前按「日历日 + 收盘后顺延」算，周六 10:00 挂「当日有效」会落到周六 15:00 —— 挂单当场就已经过期，用户以为挂上了其实永远不会成交；周五挂 2 个交易日的单同样落到周六。现在第 1 个有效日 = 今天（未收盘）或下一个交易日，再往后数 `validDays-1` 个交易日，并跳过 `data/paper-holidays.json` 里的休市日；`newOrder` 新增 `holidays` 参数，下单路径传入休市清单。
- **W2 分红按股权登记日**：`applyCorporateActions` 改为用成交流水回放「登记日收盘持股数」作为分红 / 送转基数（`recordDate` 缺省 = 除权日前一个交易日，新增 `prevTradingDay`）。除权日之后才买入的不再白拿分红；登记日持有、除权日已清仓的只补现金不补送转股；流水被截断的老账户退回当前持仓并保持幂等。后台分红录入新增「股权登记日」。
- **W3 费用口径**：新增 `taxExempt` / `transferOf` —— ETF / LOF / 场内基金（15/16/18、50~58 开头）与可转债（11/12 开头）卖出免征印花税；新增可配过户费 `fees.transferRate`（默认 0 = 不模拟，只对 A 股股票双向收）。买入成本、委托冻结、最大可买、逐日盈亏回放、CSV 导出与前端预估全部同口径。
- **W4 标的白名单**：模拟盘只接受 A 股与场内基金（`0./1.` + 6 位），下单 / 条件单 / 网格定投入口统一校验，避免港股 / 美股代码取到报价后被套用 A 股 T+1、10% 涨跌停与印花税。
- **W5 涨跌停与申报数量**：`limitRatioOf` 识别 159xxx / 588xxx 场内 ETF 为 20%；涨跌停价与限价按最小变动价位取整（股票 0.01、场内基金与可转债 0.001）；新增 `lotRuleOf` —— 科创板 200 股起可按 1 股递增、北交所 100 股起可按 1 股递增、可转债 10 张起、其余仍 100 股整数倍；买入校验 / 最大可买 / 网格 / 定投 / 跟单共用同一口径（前端 `paperLotRuleOf` 与 `paperMaxBuyShares` 同步）。
- **W6 手机端下单体验包**：≤780px 下持仓买卖按钮 44px、限价 ▲▼ 38×28、关闭钮 40px、seg ≥36px、「?」与复选框命中区扩大；输入框统一 16px（iOS 聚焦不再放大整页）；下单弹窗底部操作栏 `position: sticky` + 安全区，键盘弹起也点得到「确认」；弹窗内报价每 5 秒轮询并显示更新时间（页面隐藏时暂停）；toast 改贴底部居中；条件单 / 网格 / 定投 / 跟单 / 预警 5 个表单加提交锁；8 个数字输入补 `inputmode`；横屏矮屏弹窗放宽到 96vh。
- **W7 重绘不丢状态**：排行榜、复盘表、个股累计收益表重绘前快照横向滚动位置；输入框清空后不再被默认值顶回（以前只在非空时还原）；按钮焦点也纳入快照（`paperElementSelector`），键盘连续操作不跳回页首。
- **W8 界面信息补齐**：主面板新增「今日 / 本周」「本月 / 今年」两张周期收益卡（含最大回撤与快照天数）——`periods` 接口早就算好，以前只在排行榜详情里用；成交表「费用」列拆出佣金 / 印花税 / 过户费并显示备注；委托面板新增状态筛选（全部 / 未结 / 已成交 / 已撤 / 已失效）、一键全部撤单（带确认）与每笔成交明细；下单前对「大额买入（≥50% 可用资金）/ 清仓卖出」二次确认，批量执行也加确认；限价越界（涨停价 / 跌停价）在前端即时拦截；比例下单先按估算股数校验；修掉委托空态指向不存在按钮的文案。
- **后台**：费率卡片新增「过户费（万分，双边）」并显示当前值；分红除权卡片新增「股权登记日（可选）」与口径说明。
- **测试**：`paper-ledger` +4（免征品种 / 过户费 / 申报数量 / 最小变动价位）、`paper-automation` +4（周末与休市到期 / 分红登记日 / 科创板数量 / ETF 涨跌停取整）、`paper-api` +2（标的白名单 / 过户费夹取）、`dom-smoke` +3（周期收益卡 / 成交费用拆分 / 委托筛选与全部撤单）；`npm test` 569 项全绿（1 项按设计跳过）。

### v2.25.0 更新（2026-12-06）

> 模拟交易全面补强：修掉服务端撮合「幽灵成交」（委托显示成交但现金/持仓/流水没动），条件单支持买入方向并新增移动止损，网格可建底仓与跳空补格，复盘新增「跑赢大盘」与按大盘评级分组，成交/委托/条件单可导出 CSV。**只在本地 8090 验证，未推送线上。**

- **B1 幽灵成交（高危修复）**：`paperSweepAccount` 的撮合循环以前只取 `matchOrder` 返回的 `order` / `trade`，把 `account` 丢掉 —— 限价单在服务端 60 秒 tick 里成交后，委托状态变「已成交」，但现金不扣、持仓不加、成交流水不记，冻结同时释放，同一笔钱还能再用一次。新增 `paper-automation.matchOrders`（逐笔撮合 + 每笔成交写回账户 + 只把「其它未结委托的冻结」从可用资金里扣掉），sweep 改为调用它；`test/paper-api.test.mjs` 有一条端到端回归（挂单 → `/api/paper/sweep` → 断言持仓/现金/流水）。
- **条件单方向**：价格条件可选买入（跌到某价建仓）或卖出（涨到某价减仓）；止盈/止损/移动止损强制卖出且要求持仓，服务端在创建期就校验（不再等到触发时才 `lastError`）。
- **移动止损（trailingStop）**：持仓新增 `peakPrice`（只抬不降），按「距峰值回撤 ≥ X%」触发；比较带 1e-6 容差，`18.4 / 20` 这种正好 8% 的边界不会因浮点误差漏触发。
- **网格增强**：新增纯函数 `gridTick`；跳空跨多格时按 `trading.gridMaxSteps`（后台可配，默认 2）补格；新增「建底仓份数」（创建时按「每格股数 × 份数」买入）；网格/定投按 `planId` 统计成交笔数与已实现，界面上能直接看到「这个网格赚了多少」。
- **定投加固**：新增纯函数 `dcaTick`；每个交易日最多执行一期；排期跳过休市日。
- **复盘增强**：`GET /api/paper/review` 新增 `basis`（沪深300 / 上证同区间涨跌 + 超额收益，6 小时缓存，取不到为 `null`）与 `signalStats`（按成交时的大盘评级分组：笔数 / 买卖 / 已实现 / 胜率 / 均分）—— `trades.signal` 从 v2.11.0 起一直在记，此前没有任何页面消费。
- **CSV 导出**：`GET /api/paper/export?type=trades|orders|conditions`，返回带 BOM 的 CSV（`{ filename, csv, count }`，前端用 Blob 触发下载，Excel 打开不乱码）。
- **推送**：推送配置新增 `paperNotify`（后台勾选），限价委托成交 / 部分成交 / 到期失效 / 自动交易成交时即时推送；调用不 `await`，不占用账户写锁。
- **休市日清单**：`data/paper-holidays.json` + `GET/POST /api/admin/paper/holidays`，交易时段状态、下次开盘提示、定投排期都会跳过清单里的日期。**不预置任何法定节假日**（宁可留空，也不写错日期），由管理员按需填写；清单为空时行为与旧版一致。
- **体验与口径小修**：排行榜/后台的持仓只数不再把「清仓当天 0 股行」算进去；条件单与网格的标的下拉过滤 0 股；卖出快捷入口按市值排序并支持横向滑动到 24 只；盈亏日历明确标注「按当前费率回放重建」；`sanitizeOrders` 未结超上限时告警并保留最新 30 笔（不再静默丢弃）。
- **缓存命中修复**：只有「权益快照 / 移动止损峰值 / 委托 `lastCheck` 文案」这类软变化时不再推进 `updatedAt` —— 以前有挂单的用户每分钟都会被顶一次，逐日盈亏（60 秒缓存键）等于永久未命中。
- **容错写保护**：本机明确是 `standby` 时模拟盘写操作返回 503、tick 不撮合，避免切换窗口两台机器重复成交；身份状态由 60 秒 tick 缓存，**不在下单路径上打公网探测**。`GP_PAPER_ALLOW_STANDBY=1` 可关闭。
- **幽灵成交修复工具**：`POST /api/admin/paper/repair-fills`（默认 `dryRun` 预演），按委托 `fills` 核对成交流水并补记缺失的成交；资金/份额不够的不硬补，列出原因。
- **测试**：新增 `matchOrders`（3）、`gridTick`（3）、`dcaTick`（2）、移动止损（2）、休市日（2）、信号复盘（1）、撮合 tick 落账端到端（1）、休市日接口 / CSV 导出 / 复盘基准 / 幽灵成交修复（4）等；`npm test` 555 项全绿（1 项按设计跳过）。

### v2.20.0 更新（2026-12-05）

> 后台新增「线上切换」：NAS ⇄ iMac 之间一键搬「代码 + 数据库 + 角色 + 隧道」，并且加了双机容错 —— 正在服务的那一侧挂掉时，另一侧自动接管公网隧道，两侧永不同时连隧道。**只在本地 8090 验证，未推送线上；真正的切换 / 守卫安装 / 容错开启都需要在对话里明确授权。**

- **后台「线上切换」板块**：三张卡片（当前线上 / 一键切换 / 容错）。切换是一条 10 步流水线，进度、日志、二次确认（写明停机窗口与「会用源侧库覆盖目标侧」）都有；`GP_SWITCH_DISABLE=1` 时所有写操作返回 503（测试与离线看板用）。
- **角色与守卫**：新增 `data/switch/role.json`、`scripts/role-agent.mjs`、`scripts/tunnel-guard.sh`、`scripts/watchdog-guard.sh`、`scripts/install-role-guards.sh`。守卫让「重启后登录自动抢连隧道」「停容器 60 秒被看护拉回来」这两件事不再发生（`KeepAlive` 改 `SuccessfulExit=false`、看护任务备机不拉起容器）。
- **数据库搬运**：源侧 `VACUUM INTO` 快照 → 本机 `integrity_check` + `user_version` + 逐表行数 → 目标侧停应用/备份旧库/换库/删 `-wal`、`-shm`/起应用 → `migrate` + `check-schema` + 行数逐项对比；失败按步骤矩阵自动回滚。
- **容错接管**：两侧 `role-agent.mjs --tick`（iMac `com.gp.failover` / NAS `gp-failover.timer`，60 秒）按 `src/lib/switch-decision.js` 的纯函数决策（自愈 / 接管 / 退让 / 角色未知不动作），默认 `advise` 只记录；抢回要手工点「迁回 iMac」。
- **数据新鲜度**：NAS 10 分钟级 `switch/snapshots` + iMac `com.gp.pull` 15 分钟拉取；接管后界面标注数据截至时间。
- **顺手修复**：NAS 的 `gp-data-backup.timer` 12-01 之后一直没在跑（enabled 但 inactive），迁回 NAS 的流水线会幂等拉起，容错卡片也有单独修复按钮。
- **测试**：`test/switchover.test.mjs` 20 项（步骤表与顺序不变量、容错状态机、规范化、守卫决策、快照挑选、冲突检测、接口闸门、`/api/health` 新字段、守卫 CLI），全部离线运行。

### v2.19.0 更新（2026-12-05）

> 模拟交易「我的持仓一览」按要求隐藏【股数】列，电脑端与手机端同时生效；只隐藏不改结构，排行榜「看持仓」弹窗不受影响。**只在本地 8090 验证，未推送线上。**

- **隐藏股数列**：新增 CSS 规则 `#paperPanel .paper-pos-table th:nth-child(2), #paperPanel .paper-pos-table td:nth-child(2) { display: none; }`，主面板持仓表不再显示第 2 列（股数）。
- **不动表格结构**：列顺序与行内 DOM 保持不变，所以既有手机端列裁剪（成本 3 / 市值 6 / 收益率 8 / 已实现 9，≤780px）与桌面端布局都不用重排，`nth-child` 规则没有位移风险。
- **作用域限定 `#paperPanel`**：排行榜「看持仓」弹窗（`.paper-detail-modal`）里是同结构的另一张 `.paper-pos-table`，股数列保留；`#paperPanel` 只存在于主页面。
- **数据仍在行内**：「今日已清仓」「可卖 N（T+1 / 委托冻结 N）」副行照常渲染，只是不占列宽；看股数可走卖出弹窗、批量操作计划表或成交记录。
- **测试**：持仓表结构不变（第二列表头仍是「股数」）；把真 `app.css` 灌进 jsdom 用 `getComputedStyle` 断言主面板第 2 列实际为 `display:none`、排行榜详情弹窗仍为 `table-cell`，并加源码护栏禁止不带 `#paperPanel` 前缀的全局隐藏规则。

### v2.18.1 更新（2026-12-03）

> 限价行的输入框不再跟着弹窗拉满整行，调价按钮挪到外面并支持长按连续加减；分时图上的限价虚线改成节流重绘，长按调价时跟着实时移动。**只在本地 8090 验证，未推送线上。**

- **输入框固定窄宽**：模拟交易限价输入框电脑端固定 124px，手机端随屏幕在 96–124px 之间收缩，不再被 1240px 宽的弹窗撑满整行。
- **调价按钮外置**：限价 ↑↓ 按钮从输入框内部移到右侧，竖排成独立按钮列；同时去掉 `type=number` 自带的数字微调箭头，输入框里只剩数字。
- **长按连续加减**：按住 500ms 后每 80ms 走一档（股票 0.01 元、ETF 0.001 元），松开立即停止；鼠标与触屏共用同一条指针事件路径，手指滑出按钮也会停。
- **限价虚线重绘**：从「停止输入 80ms 后画一次」改为 80ms 节流，长按连续调价时虚线跟着价格实时移动，松手停在最终价。
- **测试**：限价行结构（按钮必须在输入框容器外）、长按连续加价 / 松手即停 / 点按一档。

### v2.18.0 更新（2026-12-03）

> 模拟交易加上服务端强制的 A 股交易时段；限价行重做布局并在分时图上画限价虚线；从任何板块加自选都落在最上面；后台的 iMac 宿主机状态改为读状态文件、不再依赖 SSH。**只在本地 8090 验证，未推送线上。**

- **交易时段（服务端强制）**：A 股 09:30–11:30、13:00–15:00 之外不能直接买入 / 卖出，批量操作、条件单、网格、定投同样不成交；限价委托随时可挂，但只在交易时段内撮合；后台新增「交易时段」开关，默认开。
- **限价行重做**：限价输入框改为独占一整行，↑↓ 按钮加大到 30px 并提高层级，修掉点不到的问题；修改限价时下单弹窗的分时图实时画出一条与 X 轴平行的虚线，标注「限价买 / 卖 + 价格」。
- **客户端履历过滤**：彻底过滤后台专属内容，v2.17.0 里混入的 iMac / 系统状态 / 日志 / 部署条目已移除，自动提炼也会跳过「后台…」开头的条目。
- **自选置顶**：从排行榜、个股详情、基金页、预警等板块加入自选时，统一插到「我的自选 / 我的自选基金」最上面；自选基金若正按日涨跌 / 名称排序，会自动切回手动顺序。
- **iMac 宿主机状态文件**：LaunchAgent `com.gp.status` 每 60 秒把 Docker 容器、cloudflared 隧道、watchdog/backup/nas-sync 定时任务、最近备份与磁盘写入 `~/gp/data/host-status.json`，容器内的后台直接读这个文件，不再依赖 SSH。
- **测试**：交易时段边界、休市挂单不撮合、限价行布局与自选置顶用例；部署到 iMac 会自动安装 / 更新上述状态任务。

### v2.17.0 更新（2026-12-03）

> 模拟盘一次补齐批量买卖、委托冻结、自动刷新不打断输入、委托价横线与清仓保留；后台的持仓互通 / 系统状态 / 系统日志改走 iMac。**只在本地 8090 验证，未推送线上。**

- **批量买卖**：勾选多只持仓后可批量买入 / 卖出；卖出按每只可卖股数的 1/4、1/3、1/2、2/3、全部，买入按剩余可用资金的同比例分配；多选时先按数量均分预算再补第二轮，提交前显示每只的计划股数、预计金额与资金缺口。
- **自动刷新不再打断操作**：15 秒刷新重绘前快照、重绘后还原滚动位置、输入框 / 下拉框的值与焦点；自动交易子窗口与委托列表同样处理。
- **限价步进**：限价买入 / 卖出新增 ↑↓ 按钮，每次加减一个最小变动价位（股票 0.01 元、ETF 0.001 元），旁边实时显示该限价相对昨收的涨跌幅。
- **委托下单即锁定（同花顺式）**：未结买入委托按「剩余股数 × 委托价 + 佣金」冻结可用资金，未结卖出委托冻结可卖份额；撤单 / 成交 / 到期自动释放；可用资金、最大可买、可卖股数与自动交易（条件单 / 网格 / 定投 / 跟单）全部按冻结后口径计算。
- **委托价横线**：持仓个股分时图画出未结委托的委托价横线（买入红、卖出绿，标注委托价与剩余股数）。
- **清仓保留 0 股**：当天清仓的持仓保留在持仓一览（股数 0），可直接点「买入」重新建仓，隔日自动移除；「最近成交」每行新增「买入」按钮。
- **后台持仓数据互通**：新增目标选择（本机 ⇄ NAS、本机 ⇄ iMac），iMac 走部署私钥 SSH + portfolio-import/export 脚本，保留原来的合并 / 覆盖模式与审计留痕。
- **后台系统状态 / 日志改走 iMac**：系统状态展示 Docker 容器 `gp-terminal`、cloudflared 隧道、`com.gp.watchdog/backup/nas-sync` 与 `~/gp/backup` 快照；系统日志读取 `docker logs gp-terminal` 与宿主机 `~/gp/logs/*.log`（4 秒缓存，避免自动刷新打满 SSH）。
- **更新履历 adminOnly**：支持 `adminOnly` 与空 `clientItems`，后台专属更新（如部署到 iMac）不再出现在客户端更新履历。
- **自选排序**：自选股票 / 自选基金新增条目默认放最上面（按添加时间倒序）；自选股票不再只取前 12 只（最多 200 只全部显示，前 60 只算技术评分）；手机端新增「排序模式」（每行只留大号 ↑↓，调完点「完成排序」），自选基金「按日涨跌 / 按名称」排序真正生效。
- **测试**：`paper-ledger` 增加委托冻结与「清仓保留 0 股」用例。

### v2.16.1 更新（2026-12-01）

> 线上从 NAS 迁到 iMac 之后，后台的推送目标也要跟着换。这一版加一个与「部署到 NAS」同语义的**部署到 iMac**，NAS 那条原样保留（等 NAS 能 root 还能用）。**只在本地 8090 与 iMac 沙盒（`~/gp-staging` + 8091）验证，未推送线上。**

- **后台新增「部署到 iMac」**：11 步进度（检查连通性 / 打包 / 备份代码 / **备份库快照** / 上传 / 解压 / **构建镜像** / **执行迁移** / **切换容器** / **核对结构** / 健康检查）。仅超级管理员、需二次确认、同时只允许一个任务；两个部署板块各维护自己的任务与轮询，互不干扰。
- **一套渲染逻辑两个目标**：前端把「接口地址 / 远端字段名 / 文案 / 历史版本字段」收进 `DEP_TARGETS` 表，步骤面板、日志、轮询、启动共用一份代码，避免两套界面走样。
- **引擎 `src/lib/imac-deploy.js`**：认证用专用私钥 `id_ed25519_imac`；scp 走默认 SFTP（macOS 有 sftp-server，不需要 `-O`）；迁移在切容器前执行（失败只回滚代码）；切换容器前记录**镜像 ID** 作回滚锚点，健康检查失败自动切回并复核；成功后打 `gp-terminal:current` 给看护脚本用；每次幂等写 `.dockerignore` 缩小构建上下文。
- **回滚语义**：构建失败 / 迁移失败 → 代码自动 `tar` 回滚、容器不切换；切换后健康检查失败 → 自动切回原镜像；数据侧永远有推送前的 `VACUUM INTO` 快照。
- **命令行**：`tools/deploy-imac.mjs`（`--dry` 只预检）。
- **测试**：新增 `test/imac-deploy.test.mjs`（11 步表与权重、步骤顺序约束、快照结构、无任务状态、两个接口的 401/403/缺 confirm 闸门）；全套 `npm test` 417 项通过（1 项 skip）。**端到端在 iMac 沙盒实测**：`~/gp-staging` + 容器 `gp-terminal-staging` + 端口 8091，11 步全绿、构建 63 秒、切容器后 `/api/health` 正常，生产容器全程未受影响。

### v2.16.0 更新（2026-11-30）

> 模拟盘排行榜默认展开、按本周收益排序且不再固定列，盘中实时显示周期收益与回撤；交易复盘曲线不再因为权益快照被成交 / 入金清空而断开；盈亏日历收益率按「本金 + 增量资金」计算；自选基金新增加仓 / 减仓流水，不再回写历史收益；组合 vs 上证当日限定 9:30～15:00，本周图接入今日盘中曲线。

- **排行榜（用户 1~4）**：移除手机端「排名 / 用户 / 总资产」三列 sticky 固定与写死宽度，整表一起横向滑动；默认展开（`paperRankOpen=true`）并按「本周」排序（`paperRankSort='week'`）；删除「最近操作」列（表头与行同步改为 12 列）。
- **权益快照断链根因（用户 3/5）**：`paper-ledger.cloneAccount()` 只复制账本核心字段，成交 / 增量资金时会丢掉 `equity`、`orders`、`conditions`、`plans`、`following` 等扩展字段，`savePaperAccount()` 随后按空的 `account.equity` 落盘，导致所有交易过的账户「快照只剩今天 1 天」、排行榜周期收益与复盘曲线全部消失。现在 clone 保留全部扩展字段；`savePaperAccount` 之外的自动化字段也不会再被成交清空。
- **权益快照补齐**：日终快照只在工作日 15:00 后写（周末不再复制周五收盘值）；`paperSeedEquityFor` 补齐失败改为每 10 分钟重试而不是当天只试一次；`getPaperReview` 在快照不足两天时用逐日盈亏当场重建曲线并异步写回。只有现金 / 只入金的账户周期收益显示 0.00%（不再整列 `--`）。
- **盈亏日历收益率（用户 7）**：入金当日与含入金的周 / 月 / 年区间，收益率分母改为「期初权益 + 区间内增量资金」（`reconstructDailyPnl` 的当日 `pct`、`paperPnlSummary` 的周 / 月 / 年、`fundCalendarBuckets` 的日 / 月 / 年格子同步），初始 100 万 + 追加 200 万后按 300 万计算；没有入金的历史日 / 历史月完全不变。后台再次设置增量资金时，客户端随新本金自动重算当前区间，不修改历史日百分比。
- **自选基金加仓 / 减仓（用户 8）**：持仓条目新增 `ops` 流水（`at / type / shares / nav / beforeShares / afterShares / note`，最多 100 条）；`computeFundDailyPnl` 按「当天开盘时点份额」计算逐日盈亏，操作当天仍用操作前份额，所以操作之前的历史收益完全不变，只影响操作日之后；手动「改仓」不带流水，仍按新份额重算（保留给修正录入）。SQLite `portfolio_holdings.ops_json`（schema **v7**）与 JSON / SQLite / 持仓导入导出 / 多端合并全链路保留流水。
- **TOP5（用户 9）**：默认按数据自动选「盈利 TOP5」，没有盈利时落到「亏损 TOP5」；只有用户手动点过页签才保持手动选择（切组合后重新按数据决定）。
- **组合 vs 上证（用户 10）**：盘中估算序列过滤为 09:30～15:00（集合竞价 / 盘后点不画）；「本周」在只有上周五 + 今天两个日线点时，把今天 09:30～15:00 的盘中曲线接在昨天累计收益后面，不再显示两段直线。
- **模拟买卖弹窗（用户 6）**：从持仓行旁的「买入 / 卖出」进入时，标的已经带好，光标默认聚焦「股数」输入框并全选；手动打开（无预设标的）仍聚焦标的搜索框。
- **测试**：新增 `fund-holdings-ops`（加仓 / 减仓不改历史、盘中时段过滤、本周盘中补点）、`paper-calendar-rates`（入金日 / 周 / 月 / 年分母）、`store-migrations` v7 与流水清洗、`paper-ledger` 扩展字段保留与入金日分母、`portfolio` 流水往返 / 多端合并回归；全量测试见 `npm test`。
- **验收**：手机端 390×844 截图见 `docs/screenshots/v2.16.0-mobile/01-rank-default-open-week.png`（默认展开、本周排序、12 列、前三列随表滑动不固定）。

### v2.15.5 更新（2026-11-28）

> 手机端排行榜的固定三列收窄（42/108/108 → 36/88/100，left 0/36/124），右侧可滑动的可视宽度从约 86px 提到约 120px，滑到今日 / 本周 / 本月 / 今年时数值能完整看到。仅样式调整，收益率口径同 v2.15.4。

### v2.15.4 更新（2026-11-28）

> 排行榜「本周 / 本月 / 今年」收益率把增量资金摊进分母；「今日」不再被晚一天的日终快照污染；后台加资金后自动重算。

- **收益率口径**：`periodStats.pctOf()` 的分母由「期初权益」改为「期初权益 + 区间内追加资金」，即 `(期末 − 期初 − 区间入金) / (期初 + 区间入金)`。线上实况（初始 100 万 + 11-23 统一追加 200 万、总资产 339.67 万）：本周从 **+40.52% → +13.45%**，本月 / 今年从 **+39.10% → +13.07%**，与累计收益率 +13.22% 同一口径；最大回撤仍按剔除入金后的净值曲线（该账户 13.49% 不变）。
- **日终快照只在收盘后写**：旧逻辑在 00:00 就为「当天」写快照（拿到的还是昨天收盘价），而收盘后的覆盖又被 `needEquity=false` 提前 `return` 拦住，整条权益曲线晚一天——周五的涨幅被算到周六（meng-haibo 今日 +14.3%，另两人 0.00%）。现在 `needEquity` / step 7 都要求 `afterClose`，盘中不再写；`paperSeedEquityFor` 增加了「最新快照停在明天以前」的补齐条件。
- **历史修正**：新增 `rebuildPaperEquity()`（按 `getPaperPnl` 的逐日 `mv` 重写 equity，今天交给收盘后 tick）与 `POST /api/admin/paper/rebuild-equity`（管理端重算全部有成交的账户）；线上已重建，meng-haibo 的 11-27 由 2,971,737.65 修正为 3,396,721.65，今日回到 0.00%。
- **以后统一加资金**：`injectPaperCapital` 应用完立即在后台异步重建受影响账户的日终权益，本周 / 本月 / 今年 / 回撤随之重算。
- **测试**：`paper-automation` 新增「中途加 200 万」回归（本周 13.45 / 本月 13.07 / 回撤 13.49），原入金用例按新口径改为 0.97%；全量 391 项通过。

### v2.15.3 更新（2026-11-28）

> 主界面移除常驻的「自动交易 · 条件单 / 网格 / 定投 / 跟单 / 持仓预警」面板——它已经在「自动交易」按钮的子窗口里。

- `index.html` 删掉 `article#paperAutoPanel`；`openPaperAutoModal()` 每次按需在弹窗里生成 `#paperAutoSeg`（四个 TAB）与 `#paperAutoBody`，关闭随弹层销毁；TAB 切换改由 `bindPaperAutoSeg()` 绑定（不再依赖主界面元素）。
- 移除 v2.15.0 的「把页面面板搬进弹窗、关闭再搬回」机制（`detachPaperAutoPanel` / `restorePaperAutoPanel` 及 `mountOverlay` / `closeOverlay` 里的恢复调用），少一套状态，不会出现面板搬动残留。
- 主界面仍保留「模拟买入」「自动交易」按钮，以及持仓、最近成交、盈亏日历、个股累计收益、委托、复盘、排行榜。
- 测试：`dom-smoke` 99 项（主界面无面板 / 子窗口生成 / 切 TAB 出表单 / 关闭即销毁），`npm test` 391 项全绿。

### v2.15.2 更新（2026-11-28）

> 排查说明文字时发现一批早就存在的模板字符串 bug：该写 `${...}` 的地方写成了 `{...}`，页面上直接显示花括号原文。

- 共修 26 处：7 处 toast 的 `{err.message}`（分时 / 导出 / 委托 / 搜索 / 基金 / 板块 / 基金情报）、美股与金银分时失败提示、板块资金的样本标记 / 领涨领跌标签 / 排序 meta、美股分时区间文案、组合建议的仓位 / 涨跌 / 行业结构判断、基金主题排序 meta（3 处）、十日扫描进度、基金详情主题标签、监测池增删提示；顺手修掉「板块资金：xx）」多余的右括号。
- 方法：用 `(?<!\$)\{expr\}` 扫描 `public/js` 的模板行，逐条确认后替换，并回归扫描确认没有遗漏。
- 测试：`dom-smoke` 99 项、`npm test` 391 项（389 通过 / 2 跳过）全绿。

### v2.15.1 更新（2026-11-28）

> 收尾：手机端排行榜的「持仓」列只保留第一只，避免整行被 3 只标的撑到 150px，固定的前三列跟着出现大片空白。

- 排行榜的持仓列改为 `.paper-rank-helds` 结构：桌面仍列前 3 只 + 「等 N 只」；≤780px 只显示第一只，并在同一行追加「共 N 只」，完整清单仍可通过悬浮（`title`）或「看持仓」查看。
- 其余与 v2.15.0 相同（固定前三列 + 横向滑动、五日 K 线日期 / 分割线、自动交易子窗口、说明收进 ? 图标）。

### v2.15.0 更新（2026-11-28）

> 手机端排行榜改为「固定前三列 + 横向滑动」；五日 K 线默认铺满 5 天、只标日期并按日画分割线（同步到其它多日分时 K 线）；模拟买入旁新增「自动交易」子窗口；更多说明文字收进「?」图标，气泡不再超出屏幕。

- **手机端排行榜（固定列 + 横滑）**：原来 ≤720px 直接 `display:none` 掉今日 / 本周 / 本月 / 今年四列，再用用户名下的 `.paper-rank-periods` 小标签补——标签会换行、也没有列标题。现在这四列保留，整表 `white-space: nowrap`、`min-width: 1000px` 包在 `.paper-rank-scroll` 里横向滑动；**排名 / 用户 / 总资产** 三列 `position: sticky`（left 0 / 42 / 150px，宽度写死）固定在最左，`thead` 仍 sticky 在顶部，另加一行「左右滑动查看全部列」的手机提示。`.paper-rank-periods` 与其配套 CSS 一并删除。
- **五日 K 线**：`candleChart` 新增 `dayStartIndexes()` 与 `daySplit` / `dateOnlyLabels`（默认对「跨多个交易日的分时 K 线」自动开启）：① 持仓详情「五日」默认 `zoomStart: 0`，一打开就是完整 5 天，不用手动缩小；② X 轴在每个交易日的第一根 K 线上只标日期（`MM-DD`，`axisLabel.interval` 按日切换），不再出现 `09:35` 之类的时间；③ 每个换天位置画一条竖向虚线（`markLine`，`silent` + `symbol:none`），分割线不参与 tooltip；④ `dataZoom` 滑块的 `labelFormatter` 也切成日期。
- **同步到其它多日分时 K 线**：这条规则写在 `candleChart` 里而不是持仓详情里，所以大盘页的 60 分（以及后端的 5 / 15 / 30 分）等跨日分时 K 线自动获得同样的「只标日期 + 按日分割线」；单日分时（`intradayChart`）与日 / 周 / 月 K 不受影响。
- **自动交易子窗口**：模拟买入旁边新增「自动交易」按钮；点开后把页面上的 `#paperAutoPanel` **整块搬进弹窗**（同一份 DOM、同一批事件监听，避免复制表单导致 id 重复），弹窗里保留条件单 / 网格 / 定投 / 跟单 / 持仓预警四个 tab；关闭时按注释锚点搬回原位，`mountOverlay` / `closeOverlay` 都会先归位，避免面板随弹层一起被销毁。
- **说明文字收进「?」**：`util.js` 新增 `noteTipHtml()` / `initHintNotes()` 与 `[data-hint-note]` 约定（`MutationObserver` 自动把声明式说明换成「? 标签」，原文进气泡与 `aria-label`）；本轮把大盘区间涨跌、技术位、策略建议、异动分级、基金对比 / 持仓 / 组合 / 清仓 / 净值图、预警、F10、盈亏日历、基金盈亏与当日估算、选股器、COMEX 区间等说明都改成「?」图标（顺带修掉 COMEX 区间文案里缺 `$` 的模板插值）。
- **气泡不再超出屏幕**：`?` 气泡展开时临时挂到 `document.body`，用 `position: fixed` 定位并夹在视口内（左右 8px，放不下时翻到图标上方），彻底避免被 `.table-scroll` / `.modal` 的 `overflow` 裁切；滚动 / 旋转时跟着锚点重新定位，点页面其它位置收起。手机点按（`click`）也能展开，不依赖 `focus` 事件。
- **测试**：`dom-smoke` 增至 **98 项**（排行榜 13 列 + 横滑容器 + 不再有周期标签、多日分时 K 线日期 / 分割线、自动交易子窗口搬入 / 归位、`data-hint-note` 转图标 + 气泡挂 body 后收回），`npm test` 390 项（388 通过 / 2 跳过）全绿。

### v2.14.1 更新（2026-11-28）

> 修复：关闭持仓个股详情后，主画面纵向滚动条失效。

- **现象**：模拟交易 →「账户与信号留痕」点持仓行打开个股详情，关闭后页面无法继续上下滑动（右侧滚动条拖动无反应）。
- **根因**：详情用 `pushOverlay` 打开，但页面上没有 `mountOverlay` 基座；`closeOverlay()` 的叠加层分支只移除最上层就 `return`，没有恢复 `document.body.style.overflow = 'hidden'`，滚动锁一直留在 body 上。叠层下单等场景因为有基座，所以以前没暴露。
- **修法**：① `openPaperHolding` 在无基座时改用 `mountOverlay`（详情上再开买卖弹窗仍用 `pushOverlay` 叠层）；② `closeOverlay` 在移除最后一层（`#overlayRoot` 里没有任何 `.overlay`）时统一恢复 `body` 滚动，并清理 `stockModal` / `paperHoldingTab` 与详情 hash。既覆盖本次入口，也兜住以后任何「只有叠加层、没有基座」的弹窗。
- **测试**：`dom-smoke` 新增 2 项回归（关闭持仓详情后 `overflow` 恢复为空；只有叠加层时关闭最后一层也释放滚动锁），95 项全通过。

### v2.14.0 更新（2026-11-28）

> 按 11/28 的 9 条功能优化落地：真正的 7 天免登录、持仓个股四周期图表与买卖点、成交折叠、排行榜周期收益手机可见、自选股直接买入、客户端移除重置、说明收进 ? 图标，并同步做手机端适配。

- **真正的 7 天免登录（修复）**：根因是**线上 SQLite** 的 `sessions` 表只存 `token_hash/user_id/created_at/expires_at`，`remember` 标记在每次 `loadSessions()` 时丢失，于是勾选过的会话第二天仍按「上海自然日失效」被清掉（JSON 模式不会，所以本机与线上表现不一致）。现在 schema **v6** 给 `sessions` 增加 `remember INTEGER NOT NULL DEFAULT 0` 并自动迁移；`saveSessions` 写、`loadSessions` 读；v5 及更早落库的旧会话用有效期反推（TTL > 2 天视为 7 天免登录），升级当次不掉线。`sessionCookie` 同时下发 `Max-Age` 与 `Expires`（个别 iOS 主屏 PWA 只认 Expires），登录页默认勾选「7 天内免登录」（公用电脑可取消）。
- **持仓行直接加仓**：持仓表最后一列在「卖出」旁新增「买入」，点开预填该标的的下单弹窗，不用每次回到页头点「模拟买入」。
- **持仓个股详情（分时 / 五日 / 日K / 月K）**：点击持仓里的股票名打开 `paper-holding-modal`，四个 tab 复用 `/api/intraday` 与 `/api/kline`（klt=5 / 101 / 103）；`paperHoldingMarks()` 把该标的的历史成交映射到当前 X 轴标签，`charts.js` 的 `candleChart` / `intradayChart` 新增 `options.marks` 画 B / S 标记（分时只标今日，五日 / 日K / 月K 标历史，最多 120 个）。详情里可直接买入 / 卖出，走叠层（`pushOverlay` + `openPaperTrade(..., {stack:true, onDone})`），成交后原地刷新持仓成本、浮盈和买卖点，不销毁详情。
- **最近成交折叠**：默认只渲染最新 5 条，超过 5 条给「展开全部 N 条 / 收起」；`state.paperTradesOpen` 记住展开状态，重绘不丢。
- **排行榜周期收益手机可见**：桌面表格的今日 / 本周 / 本月 / 今年列在 ≤720px 被 CSS 隐藏；现在在用户名下用 `.paper-rank-periods.only-mobile` 紧凑标签展示同样四项（今日 / 本周 / 本月 / 今年），桌面仍用原表格列。
- **自选股直接模拟买入**：买入弹窗的快捷标的从「前 6 只」放宽到全部自选股（最多 24 只，列表可滚动）；自选股票表每行新增「买」按钮（`data-watch-action="buy"`），账户未加载时先 `loadPaper(true)` 再打开下单弹窗。
- **客户端移除重置**：删掉 `#paperResetBtn` 与前端调用；`POST /api/paper/reset` 对普通用户返回 403（「模拟账户只能由管理员在后台统一重置」），管理员继续用 `/api/admin/paper/reset`。
- **说明收进 ? 图标**：`util.js` 新增 `hintIcon()` / `setNoteTip()`；交易规则、成交列表、排行榜、增量资金、条件单、网格定投、跟单、持仓预警、盈亏日历与复盘口径都改成「?」图标，桌面 hover、键盘 focus、手机点按都能展开，全文仍保留在 `aria-label`。
- **手机端**：持仓详情弹窗全宽、图表 260px、tab 与买卖按钮加大触控区；排行周期标签、成交折叠、持仓买入/卖出并排都不再依赖横向滚动。
- **测试**：`auth` 新增 SQLite 模式 remember 跨日回归（直接读库确认 `remember=1`，把 `created_at` 改到昨天后 `/api/auth/me` 仍有效）；`dom-smoke` 增至 **93 项**（买入按钮 / 成交折叠 / 详情四 tab / 买卖点映射 / 手机周期标签 / 自选股买入）；`npm test` 全绿。

### v2.13.1 更新（2026-11-23）

> 模拟交易手机端专项适配：导航定位、表格关键列、自动交易表单、分时图坐标轴。**只在本机 8090 验证，未推 NAS。**

- **导航定位**：12 个导航项在 390px 下总宽 766px，点 `#paper` 时当前项 `left=670` 完全在屏幕外。新增 `scrollActiveNavTab()`，在 `showView()` 与首屏路由就位后把 `.nav-tab.is-active` 居中滚进 `.nav-inner`（只改 nav 的 `scrollLeft`，不带动整页滚动）。
- **持仓表**（≤780px）：只留 持仓 / 现价 / 当日涨跌 / 浮盈 / 卖出；成本、市值、收益率、已实现隐藏，收益率以 `.t-sub.only-mobile` 副行并入浮盈。此前 `min-width:640px` 让「浮盈」和卖出按钮被裁在可视区外。**v2.19.0 起「股数」列在主面板已全端隐藏**（见 `#paperPanel .paper-pos-table` 规则），因此手机上只剩这五列；排行榜「看持仓」弹窗的同名表仍保留股数并沿用本裁剪规则。
- **其余表格**：成交表留 时间 / 方向 / 标的 / 价 / 股数 / 已实现；委托表把状态并进委托时间副行、隐藏成交均价，**「撤单」回到首屏**；网格定投隐藏执行次数（规则列已含进度），暂停 / 删除留在首屏；复盘表隐藏说明列；个股累计收益隐藏累计成本列。
- **表单**：`.paper-auto-form` / `.paper-order-type` 的 `.input-wrap` 在手机上一行一个字段（`flex:1 1 100%` + `min-width:0`），label 不换行，`input/select` 可收缩占满剩余宽度，提交按钮整行。此前 select 会被「盈亏 ≥ X%」「当日（15:00 失效）」撑出输入框、标签被压成竖排。
- **分时图**：`intradayChart` 按容器宽度选刻度集合——<380px 只标 09:30 / 11:00 / 13:30 / 15:00，<520px 标 6 个，宽屏仍 10 个；量能 Y 轴 `splitNumber:1`，避免 2 万 / 1 万 / 5000 三条刻度在 35px 高的量能格里重叠。对所有分时图生效。
- **验证**：Chrome headless + CDP（390×844，`deviceScaleFactor:2`，移动 UA + 触摸模拟）真实渲染 `#paper` 并逐面板截图；修复后横向溢出元素 0、控制台异常 0、失败请求 0。

### v2.13.0 更新（2026-11-23）

> 模拟交易从「自选股票」里独立出来，成为顶部导航的第 12 个板块；自选股票只留自选表与条件预警。**只在本机 8090 验证，未推 NAS。**

- **板块拆分**：模拟盘的 6 个面板（账户 / 盈亏日历 / 个股累计收益 / 委托与挂单 / 自动交易 / 交易复盘）从 `#view-stockwatch` 整体搬到新的 `<section class="view" id="view-paper">`，标题独立成「模拟交易」，导航新增 `data-view="paper"`（排在「自选股票」之后）。排行榜仍在模拟账户面板里（默认收起）。
- **视图注册**：`VIEWS` 与 `showView()` 的白名单都加 `'paper'`——两处必须同步，否则点导航或深链会被回退到全景；`parseHashRoute()` 因此自动支持 `#paper`；`VIEW_ALIAS` 不变（`#watchlist` / `#watch` 仍落自选股票，旧书签不失效）。
- **加载与刷新**：`loadView('paper')` 才 `renderPaper` + `loadPaper` + 按需 `loadPaperRanking`；`loadView('stockwatch')` 只做自选表 / 预警 / 评分。15 秒自动刷新与手动刷新里的模拟盘分支从 `state.view === 'stockwatch'` 改成 `'paper'`——**停在自选股票时不再请求 `/api/paper`**（少一半无谓请求）。
- **互相入口**：自选股票页头新增「模拟交易 →」（`data-goto="paper"`），模拟交易页头新增「自选股票 →」（`data-goto="stockwatch"`），复用已有 `[data-goto]` 委托，没有新增代码路径；自选股票副标题也改成「…模拟交易已经独立成模拟交易板块」，避免以为功能丢了。
- **测试**：`dom-smoke` 导航用例改为断言「模拟交易在 `#view-paper`、自选股票里不再有 `paperPanel`」，新增 1 项断言 6 个面板都在新板块、两个板块互有入口、`#paper` 能被 `parseHashRoute()` 识别；`dom-smoke` 86 项，`npm test` **375 项全绿**。

### v2.12.0 更新（2026-11-23）

> 模拟交易进入「像真的券商终端」阶段：限价委托 / 挂单 / 撤单 / 部分成交、T+1 与涨跌停 / 停牌强校验（后台开关）、排行榜周期收益与回撤、持仓条件预警、费率可配、分红除权记账；P2 的止盈止损 / 条件单、网格 / 定投、组合跟单、复盘报告全部落地；并把更新履历拆成「客户端（功能点）」与「后台（完整明细）」两套。**只在本机 8090 验证，未推 NAS。**

- **限价委托 / 挂单 / 撤单 / 部分成交（P1-1）**：`POST /api/paper/trade` 新增 `orderType=limit` / `limitPrice` / `validDays`。委托状态机 `pending → partial → filled / cancelled / expired / rejected`；每次撮合按可用资金或可卖股数成交，钱不够就 **部分成交**、剩余继续挂着；未结委托最多 30 笔、历史保留 60 条；挂单不冻结资金（成交那一刻才校验），当日有效单 15:00 自动失效；`POST /api/paper/order/cancel` 撤单。撮合时机：服务端 60 秒 tick + 用户打开模拟盘页面时一次（同账户 15 秒节流）。
- **T+1 / 涨跌停 / 停牌强校验（P1-2，做成开关）**：持仓新增 `lockedShares` / `lockedDate`（当日买入的部分锁定、隔日自动解锁），卖出按可卖股数校验；涨跌停按板块比例算（主板 10%、创业板 / 科创板 20%、北交所 30%、ST 5%，新股不限制），涨停拒买、跌停拒卖；停牌（无实时成交价）不成交。三个开关都在 `paper-config.trading`，后台「交易规则」卡片可关；**默认全开**（所以「当日买入当日卖出」会返回 T+1 提示，这是新口径）。
- **排行榜周期收益与回撤（P1-3）**：账户新增 `equity` 日终权益快照（最多 1500 天），`periodStats` 算出今日 / 本周 / 本月 / 今年收益率与最大回撤（入金从期末剔除、回撤按剔除入金后的净值曲线算）；排行榜返回 `todayPct / weekPct / monthPct / yearPct / totalPct / mdd / mddFrom / mddTo / equityDays`，前端可按任意一项排序（回撤从小到大）。快照不足两天时显示 `--`，不编造数字。
- **持仓条件预警（P1-4）**：复用云端预警的规则与推送通道（同一个 60 秒 tick、同一条 Server酱 / PushPlus / 企业微信通道），规则单独存 `user_extras['paper_alerts']`，避免与自选股预警互相覆盖；新增 `holdingPct`（持仓收益率）/ `accountPct`（账户收益率），配合原有 price / pct / volume / ma / macd 一起评估；`GET/POST /api/paper/alerts`。
- **费率可配（P1-5）**：`paper-config.fees = {rate, min, taxRate, slippageBps}`（佣金率 0~1%、最低佣金 0~100 元、印花税 0~2%、滑点 0~100 bp），后台可改；市价单按滑点让价（买入上浮 / 卖出下浮），限价单按委托价兜住不滑点；`GET /api/paper` 的 `rules` 同时保留旧字段（`feeRate/feeMin/taxRate`）与 `fees/trading/order`。
- **分红除权记账（P1-6）**：`data/paper-dividends.json` 由后台录入（标 / 除权日 / 每股现金分红 / 每 10 股送转 N 股），除权日给仍持仓账户入账：现金 `+shares×cashPerShare`、送转股按比例增股、总成本扣掉现金后重算每股成本；按「事件 id + 标的」幂等（`account.corporate`）。逐日盈亏重建同样应用这些事件，除权日不再出现假浮亏。后台 `POST /api/admin/paper/dividends` 与 `/dividends/remove`。
- **止盈止损 / 条件单（P2-1）**：`conditions[]` 支持 `takeProfit`（浮盈 ≥ X%）、`stopLoss`（浮亏 ≥ X%）、`priceAbove` / `priceBelow`；0 股 = 可用全部；命中后按市价 + 滑点成交（同样受 T+1 / 涨跌停 / 停牌校验），失败记 `lastError` 继续监控；每账户最多 24 条。
- **网格 / 定投（P2-2）**：`plans[]` 支持 `grid`（把 [下界, 上界] 等分 N 格，跌破一格买「每格股数」、涨过一格卖同样股数，一次 tick 只走一格，初始化只记位置不动仓位）与 `dca`（每期固定金额，按 daily / weekly / monthly 排期，只排交易日、周末顺延）；`POST /api/paper/plan`、`/plan/update`、`/plan/delete`。
- **组合跟单（P2-3）**：`following` / `followers` 双向订阅；被跟单人每笔成交（手动 / 条件单 / 网格 / 定投）按比例复制给跟单人（整手取整、受资金与 T+1 限制、失败跳过不阻塞被跟单人）；**只复制一层**（跟单产生的成交不再二次分发）；被跟单人可关 `allowFollow`，每人最多跟 5 人。
- **复盘报告（P2-4）**：`GET /api/paper/review` 返回胜率、平均盈利 / 亏损、盈亏比、利润因子、累计已实现、平均持有天数、最大回撤（含峰谷日期）、集中度（最大单一持仓占比 + HHI）、最好 / 最差一笔与权益曲线；排行榜详情也带这些指标（仍不透出成交明细）。
- **更新履历拆分（用户优化项）**：`data/changelog.json` 新增 `clientItems`；服务端 `getChangelog` 返回 `versions`（后台完整明细）与 `clientVersions`（客户端简化版）。客户端抽屉只用 `clientVersions`；没有 `clientItems` 的老版本按关键词自动过滤技术条目（`server.js` / `src/` / 接口 / 字段 / 测试 / 部署 / 索引…），最多 8 条、单条 110 字。后台更新履历同时展示「完整明细」与「客户端展示」两段，方便核对对外口径。
- **数据与兼容**：`user_extras['paper']` 新增 `orders / conditions / plans / corporate / equity / following / followers / allowFollow`，持仓新增 `lockedShares / lockedDate`；全部读取即兼容（老账户缺字段回退为空）。`data/paper-config.json` 新增 `fees / trading / order`。SQLite 仍无表结构变更。
- **代码结构**：新增 `src/services/paper-automation.js`（委托 / 条件单 / 网格 / 定投 / 分红 / 权益 / 周期收益 / 复盘 / 跟单的纯逻辑，`paper-ledger.js` 只再补 T+1 锁仓、可配费率与滑点、除权入账的回放），新增 `public/js/views/paperauto.js`（委托 / 自动交易 / 复盘渲染）。
- **测试**：新增 `test/paper-automation.test.mjs` 25 项（纯逻辑：撮合 / 部分成交 / 到期 / T+1 / 涨跌停 / 条件单 / 网格档位 / 定投排期 / 分红除权 / 周期收益与回撤 / 复盘指标 / 跟单取整）、`test/paper-api.test.mjs` 13 项（接口级：配置夹取 / 限价挂单撤单 / T+1 开关 / 条件单 / 网格定投 / 跟单 / 持仓预警 / 复盘 / 分红 / 排行周期字段 / 更新履历拆分）、`dom-smoke` +5 项（三个新面板 + 委托列表 + 四个自动交易 TAB + 复盘 + 排行榜周期列与排序）；`alert-paper` 里两个"同买同卖"的用例改为显式关闭 T+1。`npm test` **374 项全绿**。

### v2.11.0 更新（2026-11-23）

> 模拟交易全面加固与补全：买入校验（最大可买 / 幂等 / 并发）+ 个股累计收益 + 日/月/年盈亏日历 + 排行榜持仓详情 + 后台增量资金；并按同花顺模拟盘的常见能力给出分阶段路线图。**只在本机 8090 验证，未推 NAS。**

- **核查结论（用户第 1 条）**：买入资金校验本来就有两层——前端 `paperValidateShares` 在提交前拦截，服务端 `paperTrade` 在改内存之前校验「成交额 + 佣金 vs 可用资金」；账户是单次整体落盘（tmp + rename），写失败会抛错返回 5xx，因此不存在「成交已记录但资金没扣 / 持仓没加」的半成功，也不存在「界面显示成交、服务端其实没成交」的成功误报。
- **确认并修复 4 个真实风险**：① 20 秒超时后服务端已落盘、前端提示「下单失败」，重试会买两次 → 新增 `clientOrderId` 幂等；② 两个标签页同时下单会各自读到同一份现金（后写覆盖先写）→ 改为「锁外取行情 + 锁内读-算-写」的串行队列；③ 预览按旧价算够钱、服务端按新价拒绝时用户不知道最多能买多少 → 服务端统一 `paper-ledger.maxBuyShares` 口径并回「最多可买 N 股」，交易弹窗显示「最多可买（含佣金）」；④ `+0.005` 元容差会把现金落成 `-0` → 现金下限归零、2 位小数落盘。超时文案改为「结果未知，正在刷新账户核对」，不再误导成「失败」。
- **个股累计收益（第 2 条）**：成本口径 = 移动加权平均（买入佣金摊进每股成本）；单笔已实现 =（卖出金额 − 佣金 − 印花税）− 卖出股数 × 当时每股成本；个股累计收益率 = 累计已实现 / 累计已卖出成本。清仓后账本保留、重买继续累计并记轮次；仍持仓时另给「含浮盈总盈亏」。示例：100 股 @10、佣金 5 → 成本 10.05；@12 卖出（佣金 5 + 印花税 0.60）→ 已实现 **+189.40 元 / +18.85%**。落地在成交记录（卖出行）、持仓表「已实现」列与新面板；老账户按成交流水回填，历史被截断的标的标「历史不完整」且不给假数字。
- **盈亏日历（第 3 条）**：与自选基金同一套日历组件（`views/pnlcalendar.js` 共享 DOM），支持日（周一~周五）/ 月 / 年 × 金额 / 收益率，并加今日 / 本周 / 本月 / 今年 / 累计 KPI、账户资产曲线与月度盈亏柱。口径：当日盈亏 = 当日收盘总资产 − 上一可用日总资产 − 当日入金（增量资金不算收益），从第一笔成交开始；盘中今日一格用实时总资产覆盖；日线取不到按成本估值并标注；模拟盘不处理分红除权（说明里已写清）。
- **排行榜持仓详情（第 4 条）**：排行榜每行新增「看持仓」，弹窗展示完整持仓（股数 / 成本 / 现价 / 市值 / 浮盈 / 收益率 / 已实现）+ 累计已实现 + 汇总；接口不透出 userId / IP / 成交备注 / 成交流水；被移出排行榜的账户对他人 404，自己仍可看。
- **增量资金（后台，第 6 条）**：新增卡片，一次给全部（或仅已有模拟记录的）账户各加等额资金。口径：`initial` 不动、新增 `capital.injected`，本金 = initial + 追加；累计盈亏 = 总资产 − 本金（加钱当天不产生盈亏），收益率分母同步变大。每次注入写用户级事件与全局批次（后台可查最近 20 批），同一 `batchId` 重复提交幂等，操作进登录审计。
- **同花顺参考（第 5 条）**：本轮落地 8 项低成本改进——最大可买提示、持仓当日盈亏、个股累计收益与卖出已实现、日/月/年盈亏日历 + 资产曲线 + 月度柱、排行榜点看持仓、增量资金、成交 CSV 导出、模拟规则说明（T+1 / 涨跌停 / 停牌当前不模拟）。路线图：P1 限价委托 / 挂单 / 撤单 / 部分成交、T+1 与涨跌停 / 停牌强校验（开关）、排行榜周期收益与回撤、持仓条件预警、费率可配、分红除权记账；P2 条件单 / 止盈止损、网格 / 定投、组合跟单、复盘报告（胜率 / 盈亏比 / 最大回撤 / 集中度）。
- **数据与兼容**：`user_extras['paper']` 新增 `realized` / `capital`（读取即兼容、老账户回填），成交保留上限 200 → 1000 笔；`data/paper-config.json` 新增 `capitalBatches`；SQLite 表结构不变。
- **测试**：新增 `test/paper-ledger.test.mjs` 14 项、`alert-paper` +5、`dom-smoke` +5；`npm test` **331 项全绿**。

### v2.10.7 更新（2026-11-22）

> 旧版本（v2.10.0 之前）没有建仓日的老持仓统一按 **2026-11-01** 作为建仓日，盈亏日历 / 统计从这天起算；后台恢复的老记录同样按 2026-11-01 写回。**只在本机 8090 验证，未推 NAS。**

- **读取即生效**：`lib/store.js` 新增 `LEGACY_ADDED_AT`（`2026-11-01T00:00:00+08:00`）与 `fillLegacyAddedAt()`——`GET /api/portfolio` 时给「份额 > 0 但没有建仓日」的老持仓补上 2026-11-01（内存补齐，下次保存落盘）；JSON（主持仓 / 额外组合）与 SQLite 两条路径都覆盖。新录入的持仓仍用自己的真实建仓日，不会被改成 11-01。
- **后台恢复同理**：删除历史「恢复」、旧回收站恢复、快照回滚里，老记录没有建仓日的统一按 2026-11-01 写回（以前用的是恢复时刻）；「详情」里建仓日显示「2026-11-01（旧记录默认）」，恢复确认框与后台说明同步写清。
- **前端**：「我的持仓」表格的建仓日列不再显示「未记录」，老持仓显示 11-01（悬停说明可在「仓」里改）；盈亏日历底部说明改成「v2.10.0 之前没记录建仓日的老持仓统一按 2026-11-01 计」；录入弹窗的建仓日提示同步。口径不变：仍只统计建仓日之后。
- **兼容**：接口里老的 `holdings` 形状（只有 shares / cost）保持不变，只有 `portfolios[].holdings` 带 `addedAt`；已有真实建仓日的数据完全不受影响。
- **测试**：新增 3 项（服务端读取老数据自动补 2026-11-01 且后续保存不冲掉、恢复「旧记录没有建仓日」写回 2026-11-01、DOM 老持仓按 11-01 出日历与持仓表）；`dom-smoke` 75 项。`npm test` 306 项全绿。

### v2.10.6 更新（2026-11-22）

> 修复「后台恢复持仓后，自选基金的盈亏日历 / 盈亏统计一直卡在计算中」。**只在本机 8090 验证，未推 NAS。**

- **现象**：在后台「持仓删除历史」里恢复持仓后，自选基金的盈亏日历停在「正在计算盈亏日历：首次需要拉取净值历史…」、盈亏统计停在「净值历史不足 / 正在获取净值历史…」，像坏了一样不会再更新。
- **原因**：后台恢复会把**原建仓日原样写回**（例如今天 12:00 建的仓），而场外基金净值 T+1、QDII 更滞后（最新只到 11-19 / 11-20）。逐日盈亏只统计建仓日之后，当「建仓日 > 最新已公布净值日」时一个可统计的交易日都没有，计算函数返回空，前端就一直停在加载态。当晚新录入的持仓同样会踩到。
- **计算层**：`computeFundDailyPnl()` 在「建仓之后还没有已公布净值」时不再返回 `null`，而是返回带 `pending` 的汇总：建仓日（`pendingStart`）、最新已公布净值日（`lastNavDate`）、按最新净值算的市值 / 成本；新增 `fundPnlPending()` 供渲染层区分「还在加载 / 净值历史不足 / 建仓后还没新净值」。
- **盈亏日历**：等待期间照常渲染建仓那个月的「周一到周五」网格（每格 `--`，周末不占列），标题写「等待新净值 · 建仓日 2026-11-22 · 最新已公布净值 2026-11-20」，并注明建仓之前的涨跌不计入；日历 / 月 / 年三种视图都能切换。
- **盈亏统计**：今日盈亏 / 累计收益 / 组合市值 照常按实时 / 估值价显示，近1月 / 今年至今 / 近1年 显示 `--` 并写「建仓后暂无新净值」，不再误报「净值历史不足」，曲线区写清「净值公布后自动出现」。
- **口径不变**：仍然只统计建仓日之后，绝不把建仓之前的历史净值算进来；建仓日之后第一根新净值公布后，日历与统计自动出现，不用再手动操作。
- **顺带修复「建仓日」列永远「未记录」**：`getFundHolding()` 只回传 `shares` / `cost`，把 `addedAt` 丢了，所以「我的持仓」表格的建仓日列一直显示「未记录」——后台恢复保留的建仓日在表里看不出来（盈亏日历 / 统计却仍按它裁剪，两处对不上）。现在建仓日正常显示（恢复后的 11-22 能直接看到），与日历 / 统计同源。
- **测试**：`dom-smoke` +1（建仓日晚于最新净值时：计算层返回 pending、日历不卡「计算中」、统计 KPI 照常出今日 / 累计 / 市值、不再出现「净值历史不足」）。`npm test` 303 项全绿。

### v2.10.5 更新（2026-11-22）

> 按用户要求重做持仓删除记录：**只记录被删的那个 TAB**，后台「持仓删除历史」看详情 + 按原状态恢复（保留建仓日）。**只在本机 8090 验证，未推 NAS。**

- **只记录被删的 TAB**：在「我的持仓 · 收益与结构」里删除一个 TAB（例如 TEST 只有 1 只基金）时，后台只记这条 TAB 的数据——TAB 名称 + 该 TAB 的基金名称 / 代码 / 份额 / 成本 / 建仓日，不再混入其它 TAB，也不再和整份账号快照混在一起。
- **后台改为「持仓删除历史」**：原来按每次保存列快照的「持仓保存历史」换成删除历史，只列删除记录：删除时间 / TAB 名称 / 删除类型（整个 TAB / 单只基金）/ 基金数 / 状态（待恢复 / 已恢复）。
- **详情**：每条记录可展开「详情」，看被删 TAB 的信息：本次删除的基金明细（名称 / 代码 / 份额 / 成本 / 建仓日）；删的是整个 TAB 时还会列出删除时该 TAB 下的全部持仓。
- **恢复**：按删除前的状态写回——TAB 已删除的按原名称重建（重名加后缀），份额 / 成本 / **建仓日原样恢复**；已有持仓的基金跳过，不覆盖后来的操作。
- **口径**：恢复后盈亏统计仍从原建仓日开始，不会把加入持仓之前的历史净值自动算进来；老记录没有建仓日的按恢复时刻算（宁可不统计，也不提前）。
- **自动对账**：用户后来自己把基金加回来（手动补录 / 从服务端恢复 / 快照回滚）时，删除记录自动标成「已恢复」；v2.10.4 及以前留下的逐条删除记录，第一次打开时自动补成 TAB 事件，可直接查看 / 恢复。
- **接口**：新增 `GET /api/admin/portfolio/deletions?userId=&pending=1`、`POST /api/admin/portfolio/deletions/restore`（管理员）；旧的 `/api/admin/portfolio/trash*` 接口保留兼容。
- **测试**：新增 `test/deletion-history.test.mjs` 8 项（JSON + SQLite：只记录被删的 TAB、详情数据、按原名称重建并保留建仓日、单只删除只补缺、手动加回自动标记已恢复、旧记录自动补成事件、同名 TAB 并入不重建）；`dom-smoke` 后台卡片断言同步更新。`npm test` 302 项全绿。

### v2.10.4 更新（2026-11-22）

> 基金页四处调整：板块总览 TAB 前移、表头点击排序、连跌天数用负数；修复场外基金对比计数；后台回收站记录「删除时的 TAB 快照」并支持整组恢复。**只在本机 8090 验证，未推 NAS。**

- **TAB 顺序**：基金页子页改为「板块总览 → 板块资金 → 基金涨跌分布 → 场外基金 → …」（板块总览移到板块资金前面；默认打开子页仍是板块资金）。
- **板块总览表头排序**：点「当日涨跌 / 连涨天数 / 近5日 / 近1月」按该列降序，再点同一列切换升序；表头显示 ▲/▼，当前排序列高亮，顶部快捷排序同步高亮并新增「按近5日」。缺数据的主题无论升降序都排最后（`sortFundThemes()` 纯函数，可单测）。
- **连涨 / 连跌天数**：原「连涨天数」列改名「连涨/连跌天数」并改为带符号显示，正数（`3 天`）= 连续上涨，负数（`-2 天`）= 连续下跌，悬停写明口径；主题详情抽屉显示「连涨 / 连跌天数」。服务端新增 `themeStreakSigned()`（旧 `themeStreakFromSeries()` 语义不变）。
- **修复场外基金对比计数**：勾选「对比」后「已选」停在 0/4、按钮点不动——`toggleCompareFund()` 只刷新了股票型基金页的对比条。现在两条对比条一起刷新并同步勾选；超过 4 只时还原多勾的那一个。
- **后台回收站记录更完整**：删除持仓时额外保存「删除那一刻该 TAB（组合）下的全部持仓快照」（基金名称 / 代码 / 份额 / 成本 / 建仓日），后台可展开查看；新增「恢复整个 TAB」——原组合还在就合并写回，原组合已删除就按原名称重建（重名加后缀）再写回；已持有的基金跳过不覆盖，同一 TAB 的相关删除记录一起标记为已恢复。接口 `POST /api/admin/portfolio/trash/restore-tab`。
- **后台说明**：「持仓保存历史」改名「持仓保存历史（快照）」，并注明它保存的是每次保存的整份快照；要看删除记录请用下面的「持仓回收站（已删除的持仓与组合）」。
- **测试**：`fund-analytics` +2（带符号连涨连跌、主题总览连跌为负）、`holding-trash` +4（JSON/SQLite：单只删除后 TAB 快照仍含全组并可整组恢复；整组删除后按快照重建同名组合）、`dom-smoke` +2（表头排序与连跌负数、场外基金对比计数同步）。`npm test` 294 项全绿。

### v2.10.3 更新（2026-11-22）

> 自选基金页三处按用户要求调整：持仓表改用「当日涨跌 / 当日估值」、新增「持仓调整」批量改份额、删除持仓可在后台回收站恢复。**只在本机 8090 验证，未推 NAS。**

- **我的持仓改用「当日涨跌 / 当日估值」两列**：原表格里的「今日盈亏」整列换成与「我的自选基金」同口径的两列——「当日涨跌」是真实净值涨跌幅（今日净值未出时回退最近一期并标明净值日），「当日估值」是 15:00 冻结的预估涨跌幅（可与真实涨跌对比看估值准不准），并新增「操作」列（改 / 删）。今日盈亏仍然保留在面板顶部的 KPI 卡和「今日盈亏 TOP5」里，只是不再作为明细列重复展示。
- **新增「持仓调整」**：放在组合 TAB 右侧「新建 / 重命名 / 删除」旁边。一个弹窗里列出当前组合的每只持仓（份额、成本预填），也列出「自选里还没持有」的基金（份额留空、可直接补录）；改完点「保存全部」一次性提交，避免逐只点「仓」。份额填 0 = 清仓。
- **删除持仓可恢复**：删除仍然是写 `shares=0` 的墓碑（多端合并不会把删掉的数据带回来），同时服务端在每次写入的 before/after 对比里认出被删掉的条目，把**删除前的份额、成本净值、建仓日和所在组合**存进 `user_extras['fund_holding_trash']`（留档 365 天 / 每账号最多 500 条）。逐条删除、持仓调整里删除、删掉整份组合、恢复到旧快照这几种路径都会自动留档，前端不需要额外请求。
- **后台「持仓数据 → 持仓回收站」**：按账号查看待恢复条目（删除时间 / 基金 / 组合 / 份额 / 成本 / 建仓日 / 状态），点「恢复」按原值写回原组合；如果该基金现在已有新持仓，保留现有数据并跳过（不覆盖用户后来的操作）；原组合已被删除的恢复到「主持仓」。可勾选「含已恢复」查看历史。
- **接口**：新增 `GET /api/admin/portfolio/trash?userId=&all=1`、`POST /api/admin/portfolio/trash/restore`（管理员）；持仓删除的留档在 `POST /api/portfolio`、`POST /api/portfolio/groups`、快照恢复、本机 ⇄ NAS 拉取的写入链路里统一发生。
- **测试**：新增 `test/holding-trash.test.mjs`（JSON / SQLite 各 3 项：删除留档原值、后台按原值恢复、已重新持有则跳过、删组合一并留档并回到主持仓；另 1 项权限：未登录 401 / 普通用户 403 / 缺 userId 400）；`dom-smoke` 增至 71 项（持仓表两列与改删按钮、持仓调整弹窗内容、批量保存与删除写墓碑、后台回收站卡片）。`npm test` 286 项全绿。

### v2.10.2 更新（2026-11-22）

> 布局微调：自选基金页把「我的持仓 · 收益与结构」移到「今日盈亏 TOP5」上面。**只改前端布局 + 版本号，本机 8090 验证，未推 NAS。**

- 自选基金页从上到下的顺序改为：组合 TAB → **我的持仓 · 收益与结构** → 今日盈亏 TOP5 → 盈亏日历 → 我的组合 vs 上证 → 盈亏统计 → 我的自选基金。TOP5 是按当前组合的持仓算出来的，先看持仓结构再看榜单更顺。
- 测试：dom-smoke 增加「我的持仓面板必须排在 TOP5 之前」的布局断言，67 项全绿。

### v2.10.1 更新（2026-11-22）

> 两处小修：场外基金对比勾选框点不动、盈亏日历空数据写成「休」。**只动前端 + 版本号，本机 8090 验证，未推 NAS。**

- **修复：场外基金勾选对比会被当成打开详情**。表格自己的 click 监听虽然跳过了勾选框，事件仍会冒泡到全局行点击委托（按 `data-fund-code` / `data-stock-fund-code` 打开详情），于是勾选框一点就弹窗。现在全局委托先忽略 `[data-compare-code]`，并且不再接管 `#fundBoardTable` 内的行（该表有自己的点击处理），勾选只触发 `change` → 加入/移出对比。
- **修复：盈亏日历没有数据时显示「休」**。日视图里非交易日 / 净值未出 / 建仓前的格子统一显示 `--`（周末本来就不占列），不再让人误解为休市。
- **测试**：dom-smoke 增加「没有数据的交易日必须显示 `--`、日历里不得出现『休』字」断言，66 项保持全绿。

### v2.10.0 更新（2026-11-22）

> 按用户反馈重做基金页：默认隐藏 5 个参考性不强的模块（后台可随时打开），新增「板块总览 / 基金涨跌分布 / 场外基金」与统一「基金比较」；自选基金补上多份持仓组合、建仓日、盈亏日历、今日 TOP5 与「组合 vs 上证」对比。**schema 升到 v5（自动迁移），只在本机 8090 验证，未推 NAS。**

- **基金页显隐可控**：后台新增「界面管理」，9 个子页逐个勾选；默认隐藏「场外资金流 / 每日代理 / ETF 资金流 / 股票型基金 / 债基」（只隐藏不删代码）。配置写 `data/ui-config.json`（`GET /api/ui/config` 公开读、`POST /api/admin/ui/config` 管理员写），前端启动时读一次；被隐藏子页的 `?fundview=` 深链自动回退到第一个可见子页。
- **基金涨跌分布**：上涨/下跌/平盘家数 + 11 档柱状图 + 上涨占比 + 净值日。样本可切「权益类场外基金（股票+指数+混合）」或「ETF」；净值日取样本众数日期（QDII 滞后不会把整列带偏）。（接口 `GET /api/funds/distribution?scope=equity|etf`）
- **板块总览（基金主题口径）**：按当日涨跌 / 连涨天数 / 近1月排序，列出涨跌幅、连涨天数、近5日、近1月、涨跌家数、基金数、代表 ETF。点开抽屉看代表 ETF 当日分时（周末回退最近交易日）、主题等权历史走势（起点 100）、主题内 ETF 与场外基金。连涨天数 = 代表 ETF 等权日涨跌连续为正的天数；没有行情时显示 `--` 而不是 0。（接口 `GET /api/funds/themes`、`GET /api/funds/theme?sector=`）
- **场外基金四个榜**：涨幅 / 跌幅 / 热门 / ETF，展示名称、当日涨幅、近1周/1月/1年、关联板块（`classifyFundSector` 按名称关键词归类），支持类型筛选、勾选对比，点行看详情（含前十大重仓与近 8 季持仓变动）。**热门榜没有官方人气数据**，用「近1周 50% + 近1月 30% + 当日 20%」做热度代理，并剔除同一基金的不同份额、同主题最多 2 只，页面写明是代理口径。（接口 `GET /api/funds/board?tab=gain|loss|hot|etf`）
- **基金比较统一入口**：基金页顶部「基金比较」可搜索选 2~4 只（ETF 与场外可混选），场外基金表也能勾选；对比弹窗输出指标表 + 近半年归一化走势图（`/api/funds/compare` 额外返回 `history`）。
- **「头部沪深300基金 / 流通市值」移回 A 股页**（v2.4.0 曾迁入基金页，本次按用户要求迁回），A 股视图与刷新链路同步调整。
- **多份持仓组合**：自选基金页顶部 TAB 切换，可新建 / 重命名 / 删除（主持仓不可删，最多 12 份），组合之间持仓互不影响；组合列表与持仓都走服务端同步（`POST /api/portfolio/groups`，`GET/POST /api/portfolio` 新增 `portfolios` 字段），换设备自动恢复；后台「持仓数据」快照记录组合数并可整体回滚。主持仓仍存 `portfolio_holdings`（v2.9.2 的合并/墓碑/审计链路不变），额外组合存 `user_extras` 的 `fund_portfolios` 键。
- **建仓日（addedAt）**：schema **v5** 给 `portfolio_holdings` 加 `added_at`（自动迁移）。每条持仓可填/改「建仓日期」；盈亏统计、日历、TOP5、组合对比一律从建仓日起算，不再统计建仓之前的数据。旧持仓迁移时按最近一次保存时间作为建仓日（保守口径，绝不含建仓前数据），可在持仓编辑器里改成真实日期。
- **盈亏日历**：日视图是「周一到周五 × 1~31 日」的日历格（周末不占列），月视图 12 个格子，年视图按年；可切「金额 / 收益率」（收益率 = 区间盈亏 ÷ 区间起点市值），支持上/下月、上/下年翻页。
- **今日盈亏 TOP5**：盈利 / 亏损两个 TAB，默认显示盈利；**一笔盈利都没有时自动落到亏损 TAB**。列出基金、今日盈亏、当日涨跌幅、持有市值与仓位占比，点行看详情。
- **我的组合 vs 上证指数**：当日 / 本周 / 本月 / 今年 / 全部五档，同一张双线图 + 「我的收益率 / 上证涨跌 / 超额收益（跑赢或跑输 X 个百分点）」KPI。当日为盘中估算曲线（ETF/联接按目标 ETF 分时、重仓型按前十大重仓分时加权，QDII 与未披露持仓按 0% 平线并列出覆盖率，`GET /api/funds/intraday-series`）；日线档用「逐日盈亏率链式复合」，中途加仓不会把本金算成收益。
- **口径**：日/月/年盈亏 = 份额 × 当日净值变动后逐日累加；月度/年度按逐日盈亏求和；今日盈亏仍沿用「9:00 前前日净值 / 盘中按当日估值 / 15:00 冻结 / 今日净值公布后按今日净值」四段口径；不含申赎费，份额按当前录入值静态加权；场外净值 T+1、QDII 更滞后。
- **接口**：新增 `GET /api/funds/distribution`、`/api/funds/themes`、`/api/funds/theme`、`/api/funds/board`、`/api/funds/intraday-series`、`/api/ui/config`、`POST /api/admin/ui/config`、`POST /api/portfolio/groups`；`/api/portfolio` 的 GET/POST 新增 `portfolios`；`/api/funds/pnl-series` 的 `days` 上限放宽到 800 并返回上证指数日线；`/api/funds/compare` 返回近半年归一化走势。
- **测试**：新增 `test/fund-analytics.test.mjs`（分档边界、连涨天数、等权指数、榜单排序/去重/热度、工厂注入假数据）16 项、`test/portfolio-groups.test.mjs`（json + sqlite：组合 CRUD、隔离、建仓日不被覆盖、上限、快照恢复）12 项、`store-migrations` v5 2 项；`dom-smoke` 增至 66 项（界面显隐、逐日盈亏裁剪、日历网格、TOP5 默认 TAB、组合 vs 上证、切换组合、新子页渲染与转义）。

### v2.9.3 更新（2026-11-20）

> 只动后台信息架构：把「持仓保存历史」「持仓数据互通」从「模拟交易」页移到新菜单。接口、脚本、数据结构都没变。**只在本地 8090 验证，未推 NAS。**

- **后台新增「持仓数据」菜单**，位置在「持仓策略」与「模拟交易」之间。这两张卡操作的是持仓存储本身（`data/portfolio-writes.jsonl`、`data/portfolio-history/`、`scripts/portfolio-{export,import}.mjs`），与模拟盘账户、排行榜无关；当初是随模拟盘改造（v2.9.0）顺手挂在「模拟交易」页底部的，不是按功能分类放的。
- **顺手修掉**：进「持仓数据」页时「数据互通」卡的账号下拉是空的（此前要等点「本机 → NAS」才填充），现在切页即填好。
- **测试**：`dom-smoke` 58 项全过；后台 HTML 用 jsdom 断言「14 个菜单 ↔ 14 个 section 一一对应、无重复 id、两张卡只在新页」。`npm test` 因本会话沙箱限制（子进程 `spawn EPERM`）不能整包跑，改为单文件直跑。

### v2.9.2 更新（2026-11-20）

> 主题是「持仓不再回滚」：本机与线上是两套 `data/`，以前在一边改的持仓另一边看不到、同步失败还没提示。本版把服务端变成唯一真源 + 审计快照 + 两端互通，并顺手修掉开盘前价格 0、基金盈亏口径看不清、模拟盘金额不动这几件事。**只在本地 8090 验证，未推 NAS。**

- **修复：持仓「昨天改了今天回滚」**。实测证据：11-19 之后本机 `logs/server.log` 里没有任何 `/api/portfolio` 写入，`data/push-config.json` 与 `data/userdata/<主账号>.json` 的 mtime 停在 11-17 01:28，而线上 `gp.ufomhb.xyz` 一直是 2.9.1 正常服务 → 说明改动写进了线上（NAS）那一套数据。三层根因：① 部署只同步代码、**不动线上 `data/`**，两边各记一套；② 前端 `syncPushWatchlist` 用 `catch {}` 静默吞错；③ 启动时只在「本机压根没有该账号数据」才拉服务端。现在每次启动都对齐服务端，本机未同步改动按条目时间戳合并后上推，失败时面板显示「本机已保存 · 未同步（点击重试）」并自动重试 3 次。
- **新增：持仓写入审计与历史快照**。`data/portfolio-writes.jsonl`（时间/账号/IP/条数/变更摘要）+ `data/portfolio-history/<账号>/<rev>.json`（每账号 20 份）。后台「模拟交易」页可查保存历史并一键恢复。
- **新增：条目级合并 + 删除墓碑**。多设备/多标签页同时改不再互相覆盖；删除写 `shares=0` 墓碑（SQLite schema **v4** 加 `portfolio_holdings.removed_at`，部署时自动迁移）；自选基金/自选股用 `baseRev` 做冲突检测（过期提交返回 `conflict` + 服务器快照，前端对齐后重试一次）。
- **新增：本机 ⇄ NAS 持仓数据互通**。后台按钮走现有 SSH 私钥与 `scripts/portfolio-{export,import}.mjs`，单向推送/拉取（merge / replace），前后留备份与快照，账号 ID 不一致直接中止。
- **修复：开盘前价格 0 / 模拟盘全亏**。行情统一出口（`fetchQuoteList`）新增价格归一：无成交价但有昨收 → 现价=昨收、涨跌幅 0、标 `prevClose`，前端显示「昨收」；都没有才置空。模拟盘按昨收估值、开盘前禁止模拟成交；基金估值跳过「昨收顶替」的报价。
- **改进：基金「今日盈亏」口径可视化**。两面板统一叫法，常驻标签「按前日净值 / 按当日估值 14:32 / 按 15:00 估值终值 / 按今日净值」+ 时间点说明；`/api/funds/watch` 新增 `phase`。
- **修复：模拟盘顶部金额盘中不动**。15 秒刷新纳入 `/api/paper`；累计盈亏拆成「持仓浮盈 + 已实现」，显示更新时刻；排行榜缓存 30s→15s 并显示截至时刻；三处金额共用同一套计算。
- **文案**：登录页去掉「每天登录会被记录在后台」；排行榜保留「N 个账号」、去掉「另有 N 个账号被管理员隐藏」。
- **测试**：新增 `test/quotes-fallback.test.mjs`（价格归一四态 + 互通导入导出）、扩展 `portfolio.test.mjs`（合并/墓碑/冲突/审计恢复/sqlite）与 `dom-smoke`（口径标签、榜单文案、模拟盘 KPI），全套保持通过。

### v2.7.0 更新（2026-11-19）

> 修掉「点一下就没了」的三个交互坑，把自选列表统一成同一套表格，并补上打新与席位这两块复盘数据。**本版同时部署到本机 8090 与 NAS（/data/gp）。**

- **修复：个股详情被二级抽屉顶掉**。根因是「基本面 / 龙虎榜」「个股资讯」都走 `mountOverlay`，直接替换 `#overlayRoot` 的 `innerHTML`，把个股弹窗销毁了。新增叠层机制 `pushOverlay` / `topLayer`（`.overlay-layer`，z-index 高于基座）：上层只盖在上面，关闭时只摘掉自己；`closeOverlay()` 优先弹最上层，空栈后才清 hash 与 `state.stockModal`。抽屉内部的选择器同步改成作用域查询（`overlay.querySelector('.drawer')`）。
- **修复：查看大盘策略会顺带关掉个股详情**。改为 `data-strategy-new` → 新标签页打开 `#strategy`，本页个股详情保持不动；被浏览器拦截时退回原行为（关弹窗 + 本页切策略）。
- **改版：我的自选列表 = 自选基金同款表格**。复用 `.fund-watch-table`（表头、拖拽手柄、`t-name/t-code`、K/警/× 操作按钮、手机端列精简全继承），只加 `watch-stock-table` 做自选股专属微调；拖拽排序抽成 `bindWatchDrag`（桌面 HTML5 + 手机长按），与自选基金共用 `bindTouchReorder`。
- **信息层级：模拟交易面板上移**到「我的自选」之前，账户状态与自选操作同屏。
- **新增：新股申购日历**（数据中心 → 财经日历 → 新股申购）。东财 `RPTA_APP_IPOAPPLY`，按申购日升序列出今日及以后：申购代码、发行价（未定价显示「待定」）、申购上限、发行市盈率、行业 PE、中签号日、上市日。日期按**上海时区**取「今天」（`todayText()`），避免 `toISOString()` 在凌晨把今天算成昨天而漏掉当天。
- **新增：转债申购日历**（同页 → 转债申购）。与可转债看板同源（`RPT_BOND_CB_LIST`），按网上申购日 `PUBLIC_START_DATE` 过滤：申购代码、正股、评级、发行规模、转股价、上市日。
- **新增：龙虎榜机构席位明细**。个股「基本面 / 龙虎榜」里按上榜日分组展开席位（席位名 / 买入 / 卖出 / 净额），机构席位与沪深股通打标签并汇总「机构净额」；买入侧与卖出侧两张报表按「日期 + 席位」合并，多上榜原因按日期合并，0 成交的分类席位剔除。新接口 `GET /api/longhu/seats?code=&limit=`。
- **口径**：主板披露到营业部（「机构专用」即机构），科创板/创业板有时只披露「机构 / 中小投资者 / 其他自然人 / 沪深股通」分类，页面上明确标注；新股未定价绝不拿预测价冒充发行价。
- **测试**：183 项全绿（新增 `test/datacenter.test.mjs` 9 项：席位归一化、时区日期、两条日历与席位明细的字段口径；dom-smoke 增至 45 项：叠层关一层保住下层、自选表结构、新股/转债日历渲染、席位区块分组）。

### v2.6.0 更新（2026-11-19）

> 把「盯盘」「复盘」「看消息」三件事补齐：预警能离开页面、交易能记账复盘、个股能看相关新闻。**仍只部署本机 8090。**

- **云端预警（2.4）**：预警规则可同步到服务端（schema v3 新增 `user_extras`），关掉页面/关机后仍按 60 秒评估，命中走已有推送通道；命中一次即置已触发，量比与均线类每轮最多拉 8 只 K 线。
- **模拟交易（3.3）**：自选页新增账户面板，初始 100 万，按最新价成交，佣金万 2.5（最低 5 元）+ 卖出印花税万 5；A 股强制 100 股整数倍，资金/持仓不足明确拒绝。
- **信号留痕（3.3）**：每笔成交把当时的大盘评分与评级一起记入 `trades`，复盘能看到「这笔是在什么信号下做的」。
- **个股资讯（3.6）**：个股详情新增「个股资讯」，抽屉列出东财全站搜索的相关新闻，标题与链接经转义 + `safeUrl` 过滤。
- **修复**：业务校验错误（股数非法、资金不足、持仓不足、缺代码）此前被映射成 502，现在正确返回 400 并带原因。
- **测试**：170 项全绿（新增 `test/alert-paper.test.mjs` 11 项，dom-smoke 增至 41 项）。
- **手机端核查**：用隔离实例 + Edge 无头按 390×844 逐页截图验收，9 个一级页面与详情弹窗均正常；修掉 6 处移动端问题（云端预警开关被全局隐藏、龙虎榜重复行与列溢出、上榜原因被截断、选股表单标签折行、日历/转债/选股表溢出）。18 张证据图在 `docs/screenshots/mobile/`，详见路线图「手机端核查」一节。

### v2.5.0 更新（2026-11-19）

> 客户端阶段 2/3：补上「研究复盘」这一层数据（龙虎榜、日历、转债、选股、F10），把港股和美股个股也做成可下钻的详情。**同样只发布到本机 8090，未推送 NAS。**

- **修复 A 股个股弹窗偏小**：新增 `.modal-stock` 专用版面（最宽 1520px、主图 460px、盘口改三列），1180 / 980 两档响应式回退，K 线工具条与右侧评分卡不再互相压字。
- **美股个股详情**：点美股热度表任意一行或 TOP12 卡片即可打开，用 CNBC 1 分钟成交画 04:00–20:00 整日分时（带时间轴、昨收基准、开盘/收盘分界），支持整日/盘前/盘中/盘后切换并列出三段快照；`#/us/AAPL` 可分享。
- **数据中心（新一级导航）**：龙虎榜（按交易日、净额、上榜原因）、财经日历（限售解禁只看今天及以后 / 分红送转）、可转债（东财名单 + 腾讯现价合并）、条件选股。
- **条件选股器**：基于新浪全市场快照（约 5500 只）扫描后按涨跌幅/换手/成交额/市值/PE/PB/价格/板块过滤，结果缓存 10 分钟。**东财 clist 在本机被拒**，所以没有沿用东财口径。
- **港股热门 + 港股个股**：全球页新增 10 只港股报价（腾讯 gtimg，按 GBK 解码），点开有分时与日 K（前复权），`#/hk/00700` 可分享。
- **基本面抽屉（F10）**：个股详情新增「基本面 / 龙虎榜」按钮，含公司概况、主要财务、股东研究、分红融资、该股上榜历史。
- **PWA**：manifest + icon + **网络优先、仅离线兜底**的 Service Worker——发版后刷新即拿到新版本（规避历史发版缓存陷阱），`/api` 不缓存。
- **修复**：`fqt` 缺省被 `Number(null)=0` 误判成显式不复权，港股 K 线因此拼出空复权标记报 502；选股结果北交所 secid 前缀错写（现按 sh→1 / sz→0 / bj→2）。
- **测试**：`npm test` 157 项全绿；dom-smoke 增至 39 项（新增美股分时、A 股弹窗、数据中心四子页）。

### v2.4.0 更新（2026-11-18）

> 客户端第一阶段：把「看盘」和「盯盘」两块补上专业终端的基础能力，并把详情页做成可分享的地址。**本版只发布到本机 8090，暂未推送到 NAS。**

- **K 线副图指标**：新增 MACD / KDJ / BOLL / 关闭 四档切换，A 股主图、全球、美股、期货金银、个股详情、场内基金 K 线共用同一设置并记住选择。后端 `lib/indicators.js` 新增 `KDJ(9,3,3)` 与 `BOLL(20,2)`，随 `/api/kline` 的 `series` 一起下发；BOLL 是主图叠加通道，MACD 与 KDJ 各占独立副图，数据不足时自动降级为无副图而不报错。
- **K 线复权切换**：`/api/kline`、`/api/stock` 新增 `fqt`（0 不复权 / 1 前复权 / 2 后复权），缓存 key 带 fqt 维度。A 股日线在「不复权」下走原有搜狐 / 新浪链路（并主动跳过返回前复权价的腾讯长周期接口，口径不再被悄悄改掉）；「前复权 / 后复权」按 **东方财富 → 腾讯 `web.ifzq.gtimg.cn` 的 qfq/hfq → 未复权降级** 三级回退（实测本项目网络下东财 kline 返回 `rc:102`，由腾讯复权兜底，茅台同日收盘价：不复权 1433.33 / 前复权 1381.35 / 后复权 9577.23）。指数与期货按 `fqtApplicable=false` 标注「该标的无复权概念」，只有真正取不到复权序列时才提示「数据源暂无复权序列，仅为不复权价」。`/api/kline` 新增 `fqt`、`fqtApplied`、`fqtApplicable` 三个字段供前端判断。
- **详情页路由化**：个股、板块、基金详情升级为 `#/stock/<secid>`、`#/sector/<code>`、`#/fund/<code>`，可复制、收藏、新标签直接打开；后退键正常关闭弹窗 → 关闭时地址栏退回视图级 hash。旧的 `#dashboard` 视图路由与 `?stock=` / `?sector=` / `?fund=` 深链保持兼容。
- **条件预警升级**：从「价格突破/跌破」扩为五类——价格、涨跌幅、量比（当日成交量 ÷ 前 5 日均量）、均线上穿/下穿 MA20、MACD 金叉/死叉。旧 `{type,price}` 结构在加载时自动迁移为 v2，不丢数据；触发时记录时间、触发价与说明，列表区分「监控中 / 已触发」。判定抽成纯函数 `evalAlertRule`，价格与涨跌幅只看快照，量比与趋势类才拉 K 线（180 秒缓存），并有并发保护避免重复触发。
- **信息架构**：A 股页「头部沪深300基金 / 流通市值」迁入基金页「板块资金」子页；板块资金页与基金板块资金子页互相加跳转入口，明确「全市场板块资金」与「ETF 口径」是同一批资金的两种看法。
- **前端拆分**：全景页行情渲染（行情索引、跑马灯、指数网格、资产条、板块资金、市场温度、快讯、自选、交易时段）抽成 `public/js/views/market.js`，`app.js` 从 7,153 行降到 **6,828 行**。这是视图拆分的第二轮（第一轮是 `views/funds.js`），剩余视图按同一模式继续拆。
- **文档**：新增 `docs/客户端改进路线图.md`（现状盘点、对标东财/同花顺的缺口矩阵、阶段 1~4 分期方案与实施状态）。
- **测试**：新增 `test/indicators.test.mjs`（9 项，锁死 KDJ 初值与递推、BOLL 对称性、预热期 null 语义）与 11 项 DOM 用例（指标/复权控件、路由解析、五类预警规则、迁移与面板渲染、入口归并）；`npm test` 从 128 项增至 **148 项**。

### v2.2.0 更新（2026-11-17）

> 这一版把「改代码 → 上线」和「持仓策略 → 复盘」两件事都做成可操作的闭环。

- **后台「部署到 NAS」**：本机验证通过后一键推送代码，10 步进度（检查连通性 / 打包 / 备份代码 / **备份库快照** / 上传 / 解压 / **执行迁移** / 重启 / **核对结构** / 健康检查）。仅超级管理员、需二次确认、同时只允许一个任务；迁移排在重启前，失败自动回滚代码。
- **数据库版本化迁移（schema v2）**：用 `PRAGMA user_version` + `MIGRATIONS` 增量迁移，服务启动时自动升级；每条迁移独立事务、失败整条回滚；新增 `scripts/migrate.mjs`（`--status` / `--db=`）与 `scripts/check-schema.mjs`（缺表缺列退出码 1，多余历史列只告警）。
- **后台「持仓策略」页**：每天 14:35 自动记录当天「加仓/减仓/不变」建议（与 14:30 推送同一套分组规则，收盘后才补记会标 `late`）；次日用**已公布净值**（盘中估算不算）判定前一天建议是否合理；展示总体/分动作/分评分区间的命中率。
- **全自动调参**：样本 ≥ 5 且命中率 < 50% 时自动调整评分门槛（加仓命中差 → `addScore` +5，减仓命中差 → `cutScore` −5），每次调参，只动这两个参数、每天最多一次、命中率达标时不自动放宽；每次改写都留痕（前后值/命中率/样本数），页面可一键回滚。规则参数在页面可调，保存后推送与记录立即生效。
- **持仓策略入库**：记录从 JSON 文件迁到 SQLite（`strategy_records` / `strategy_meta`），JSON 模式仍回落 `data/strategy-log.json`；SQLite 首次读到空表会自动导入旧 JSON，切库不丢历史。
- **测试**：新增 deploy / schema / store-migrations / strategy-log / strategy-api 共 7 个用例文件；并修复测试脚手架并行运行时**随机端口撞车**导致的偶发失败（改为先探测空闲端口）。

### v2.0.1 更新（2026-11-15）

- **后台「系统日志」**：新增菜单，可选日志文件（当前 / 轮转 / `crash.log`）、行数 100–1000、关键词过滤，支持每 5 秒自动刷新与一键复制；错误行标红、警告行标黄。
- **日志落盘**：`console` 输出同时写 `logs/server.log`，按 5 MB 轮转保留 3 份；写失败只提示一次、不影响服务（`LOG_TO_FILE=0` 可关闭）。
- **目录整理**：仓库根目录不再散落资源——19 张预览图移入 `docs/screenshots/`（其中 3 张过期版本移到 `archive/`），运行日志统一进 `logs/`（已 gitignore，只保留 `.gitkeep`）。

### v2.0 更新（2026-11-15）

> 这一版以「安全 + 存储 + 结构」为主，功能界面基本不变。

- **安全加固（P0）**：安全响应头（CSP 先 Report-Only）、Cookie 仅 HTTPS 带 `Secure`、会话只存 `sha256` 哈希、注册默认关闭、登录限流按「IP + 用户名」、POST 同源校验、webhook 禁内网、静态目录穿越加固、5xx 脱敏、日志敏感参数打码。
- **存储改造（P1）**：账号 / 会话 / 自选 / 持仓 / 推送配置 / 使用统计迁到 **SQLite**（`data/gp.sqlite`），事务写入；行情快照仍走文件缓存并按天清理；`STORE=json` 可一键回退；备份改为 `VACUUM INTO` 快照 + 数据打包。
- **结构重构（P2）**：服务端外移 `src/lib/security.js`、`src/lib/net-safety.js`、`src/services/push.js`、`src/http/routes.js`（`server.js` 9,166 → 7,541 行）；前端外移 `util.js` / `dom.js` / `api.js` / `core.js` / `views/funds.js`（`app.js` 7,285 → 6,756 行）。
- **测试体系**：新增 53 项自动化测试（HTTP 集成、纯函数、DOM 渲染、路由表）+ 两个隔离自检脚本，接入 GitHub Actions。
- **行为变化**：升级后旧会话全部失效，需要重新登录一次；
- **运维**：NAS 运行时升级到 Node 24（`/data/node24`），与本地开发版对齐。

### v1.5 更新（2026-11-15）

- **后台管理独立**：新增 `/admin.html`，系统状态、用户与权限、登录记录、每日流量/使用统计、微信推送、数据源、手机访问、更新履历全部迁入；终端设置只保留个人偏好（刷新 / 风险 / 通知 / 导出 / 重置 / 账号）。
- **超级管理员**：新增 `super` 角色，可授予/收回管理员，可重置任意账号密码、强制下线；账号由 `scripts/superadmin.js` 创建，不写死在代码里。
- **登录与使用统计**：记录每次登录/失败/改密/重置/强制下线（时间、IP、设备），按天统计每个账号的请求数、传输字节、使用时长与页面访问分布。
- **手机端**：顶栏重排为两行网格，不再横向溢出；主导航吸顶固定并支持横向滑动；极窄屏只保留刷新 / 账号 / 退出 / 设置。
- **PC 顶栏**：状态标签允许换行、按钮在窄屏只留图标，A股 / 港股 / 美股 / 期货四个开市状态完整显示。
- **修改密码**：登录页新增「修改密码」标签页；终端设置内也可修改，成功后所有旧会话失效。

### v1.3 更新

- **A 股**：默认打开当天分时图，价格线 + 均价线 + 昨收基准 + 分钟成交量，自动刷新时实时跟随。
- **全球**：新增恒生科技指数（`124.HSTECH`）；全球指数逐行显示未开盘 / 交易中 / 已收盘 / 休市与当地时间。
- **美股**：24H 热门美股 TOP10 实时分时卡片，可切换盘前 / 盘中 / 盘后；热门股补充所属板块与细分行业；新增美股板块资金（12 个板块的成交额、加权涨跌、涨跌家数、资金流估算）。
- **板块资金**：新增今日 / 近3日 / 近5日 / 近2周 / 近1月 五个周期，热门板块 TOP10 随周期联动；流入/流出 TOP10 支持「本期 vs 上期（今日 vs 昨日）」对比图。

![终端预览](docs/screenshots/preview-dashboard.png)

![基金页预览](docs/screenshots/preview-funds.png)

![股票型基金情报](docs/screenshots/preview-stockfunds.png)

![债基排行](docs/screenshots/preview-bond.png)

![美股专题](docs/screenshots/preview-us.png)

![A股五指数独立走势](docs/screenshots/preview-china-five.png)

![头部沪深300基金占比](docs/screenshots/preview-csi300-ratio.png)

![策略页预览](docs/screenshots/preview-strategy-v2.png)

![智能策略作战总览](docs/screenshots/preview-strategy-battle.png)

![板块确认评分](docs/screenshots/preview-strategy-sectors.png)

![自选组合建议：股票 + 基金](docs/screenshots/preview-strategy-portfolio.png)

---

## 1. 快速启动

### 方式 A：双击启动（Windows）

双击 **`启动.bat`**。脚本会先检查本地服务是否已运行：已运行则直接打开浏览器，未运行则启动服务并自动打开：

```
http://127.0.0.1:8090
```

关闭黑色命令行窗口即停止服务。

### 方式 B：命令行

```bash
# Node.js 18+
node server.js --open

# 或
npm start

# 只启动服务，不自动开浏览器
npm run serve

# 换端口
node server.js --port=8091
```

无需安装任何 npm 依赖，也不需要构建步骤。

---

## 2. 功能地图

| 模块 | 内容 |
| --- | --- |
| **全景** | 上证主图、5 大 A 股指数、7 类全球资产快照、板块资金流（流入降序；流出先取最多 7 个板块，再按流出绝对额升序）、市场温度、情绪着色财经快讯、自选、全球交易时段 |
| **A 股** | 默认打开「今日分时」并随行情自动刷新（价格线 + 均价线 + 昨收基准 + 分钟成交量），也可切换日 K / 周 K / 月 K / 60 分 K，日 K 支持近 10 年；**副图指标可切 MACD / KDJ / BOLL / 关闭，复权可切不复权 / 前复权 / 后复权**；上证/深证/创业板/沪深300/科创50 五张独立走势卡片（各自坐标）；MA5/10/20/60、成交量、市场宽度、沪深涨跌分布、涨幅/跌幅/主力流入/流出榜（「头部沪深300基金占比」已迁到基金页） |
| **美股** | 纳斯达克/纳指100/标普500/道指可点击切换；**24H 热门美股 TOP12 实时分时**（可切换盘前 / 盘中 / 盘后，美东 04:00–20:00 真实分钟成交）；**点任意热门股打开个股详情**（整日分时 + 时间轴 + 昨收基准 + 三段快照，`#/us/AAPL` 可分享）；每只热门股带所属板块与细分行业；**美股板块资金**（12 个板块的成交额、加权涨跌幅、涨跌家数、资金流估算）；24H 最热美股前 100 只（按成交额，两列各 50 只），每只展示盘前 / 盘中 / 盘后三段价格与涨跌幅；全美涨跌分布 |
| **全球** | 亚太、欧洲、美洲 19 个主要指数（含**恒生科技指数**），逐行显示**未开盘 / 交易中 / 已收盘 / 休市**与当地市场时间；恒指/美股/纳指 K 线，汇率与美元指数，跨市场温度；**港股热门 10 只**（腾讯行情），点开可看分时与日 K |
| **期货·金银** | 伦敦金、伦敦银、上海金、COMEX 金银铜、NYMEX 原油/铂金、布伦特、天然气、A50 期货、国内主连；金银比与 USD/oz → CNY/g 换算器 |
| **板块资金** | **多周期热门板块**：今日 / 近3日 / 近5日 / 近2周 / 近1月 五个窗口的板块资金排行；资金热力图、流入/流出 TOP10（流入降序；流出先取最多 10 个板块，再按流出绝对额升序）、**本期 vs 上期（今日 vs 昨日）对比图**、热门板块 TOP10（含近 6 日主力净额 sparkline）、可搜索排序明细 |
| **基金** | 默认显示四个子页：**板块总览（基金主题，点表头按当日涨跌 / 连涨天数 / 近5日 / 近1月升降序；连涨天数正数 = 连涨、负数 = 连跌）、板块资金、基金涨跌分布、场外基金（涨幅/跌幅/热门/ETF 四个榜）**；「场外资金流 / 每日代理 / ETF 资金流 / 股票型基金 / 债基」默认隐藏、可在后台「界面管理」打开。板块资金与一级「板块资金」互相跳转；场外基金展示关联板块、盘中估值、基金经理、规模、风险、前十大重仓股与近 8 个季度持仓变动；顶部「基金比较」支持 ETF 与场外混选（指标表 + 近半年归一化走势）；热门基金与避坑提醒、债基排行保留在隐藏子页 |
| **智能策略** | **作战中心**：作战总览（涨停/跌停/炸板率/最高板/确认板块/警报 6 KPI、情绪温度计、封板节奏 30 分钟直方图、竞价开盘分布、主线板块 TOP6、异动 TOP、实时警报流）、板块确认（行业+概念 200 个板块按涨幅/主力净流入/上涨家数/涨停数打 0–100 分，输出强确认/已确认/观察中/待确认，展开成分股、一键监控、通达信 .blk 导出）、资金异动（主力净流/涨速/涨幅/净流出四路快照，计算增量主力、流入加速、价格脉冲、量比、距涨停、封板/炸板、尾盘异动并分级）、连板梯队（最高板→首板分列，封单/首封/一字/炸板/涨停统计，炸板池、跌停池）、十日异动（10 日累计涨幅、连涨/连跌、涨停次数、最大单日、量能放大、资金连续流入、sparkline，涨/跌双向）、时间轴复盘（真实封板/炸板时间生成 120 个事件，30×–300× 回放）；原今日复盘、明日策略、三情景、关键位、组合建议保留在「策略研判」子页 |
| **自选·预警** | **模拟交易账户**（初始 100 万、按最新价成交、含费用、成交记录带当日大盘评分做信号留痕；**v2.11.0 新增：最多可买提示 / clientOrderId 幂等 / 个股累计已实现（清仓保留）/ 日·月·年盈亏日历与资产曲线 / 排行榜点看持仓 / 后台增量资金 / 成交 CSV 导出**）排在自选列表之前；**云端预警**开关（规则存服务端，关页面也监控，命中走推送）；自选股与自选基金分开展示，**两者是同一套表格样式**（拖拽手柄、K/警/× 操作、手机端同样精简列），支持拖动整行或 ↑↓ 手动排序，自选基金另可按日涨跌/名称排序；**自选基金支持多份持仓组合（TAB 切换、服务端同步、带建仓日）、盈亏日历（日/月/年，金额或收益率）、今日盈亏 TOP5/亏损 TOP5、组合 vs 上证（当日/本周/本月/今年/全部）**；自选基金与自选股同口径展示主力净流入、技术评分、评级/仓位（场外基金按净值序列计算）；自选股评分、支撑压力、参考仓位；**条件预警五类**（价格 / 涨跌幅 / 量比 / 均线穿越 MA20 / MACD 金叉死叉），触发后记录时间、触发价与说明并区分「监控中 / 已触发」；浏览器通知；本地持久化；JSON 导出；**v2.24.0：云端预警中心把自选股 / 模拟盘持仓 / 自选基金三类规则统一到一个开关与一个列表，基金可设「当日涨跌」「持仓收益率」条件** |
| **数据中心** | 龙虎榜（按交易日、上榜净额、买入/卖出、成交占比、上榜原因，点行看个股）、财经日历（限售解禁只看今天及以后、分红送转、**新股申购、转债申购**）、可转债（东财名单 + 腾讯现价，剔除退市债与 NQ 品种）、条件选股（新浪全市场快照约 5500 只，支持涨跌幅/换手/成交额/市值/PE/PB/价格/板块过滤；**v2.24.0：可对结果补算技术评分、按评分排序、一键加自选**）；个股「基本面 / 龙虎榜」含**机构与席位明细**（按上榜日分组，机构/股通打标并汇总机构净额） |

### 交互细节

- 顶部搜索支持股票代码、名称、拼音；快捷键 `/` 聚焦搜索。
- K 线可叠加 **MACD / KDJ / BOLL** 副图或关闭（默认 MACD）。BOLL 画在主图通道上，MACD 与 KDJ 各占独立副图；指标选择与复权口径都保存在设置里，切页、刷新、切换周期都保持。
- **复权口径**可切「不复权 / 前复权 / 后复权」。不复权走搜狐 / 新浪链路（口径一致）；前复权与后复权依次尝试东方财富与腾讯的复权接口，取到的是真正的复权价（茅台同日收盘价：不复权 1433.33 / 前复权 1381.35 / 后复权 9577.23）。指数与期货没有复权概念，会明确标注「该标的无复权概念」；只有确实取不到复权序列时才提示「数据源暂无复权序列，仅为不复权价」，不会把未复权价冒充复权价。
- **详情可分享**：个股 `#/stock/1.600519`、板块 `#/sector/BK0475`、基金 `#/fund/510300` 可直接复制给他人或收藏；后退键会关闭弹窗，地址栏自动退回视图 hash。
- A 股 K 线支持 **分时 / 日K / 周K / 月K / 60分**；分时只显示最近交易日 09:30–15:00，日K 可回溯近 10 年。
- A 股页**默认进入「分时」**：价格线 + 均价线 + 昨收虚线，右轴显示相对昨收的涨跌幅，底部是分钟成交量；自动刷新开启时每 15 秒跟随行情更新（服务端 12 秒缓存，浏览器端 8 秒缓存）。
- 点击日K/周K/月K上的某个交易日，会异步加载该日分时。最近 5 个交易日为 1 分钟；更早日期自动回退到 5/15/30/60 分钟；超过约 1 年则展示当日日线摘要（开高低收、成交额、收盘位置），不再报错。弹窗内分时图带时间横轴与价格纵轴。
- 「五大指数」改为五张独立卡片：上证、深证、创业板、沪深300、科创50 各自使用独立纵坐标，避免科创50等高波动指数压缩其他指数；点击卡片可切换上方主图。
- A股页的「头部沪深300基金 / 流通市值」用近半年曲线展示头部 10 只纯沪深300 ETF 规模合计占沪深300流通市值的比例，并列出规模靠前的基金。
- K 线底部滑块可缩放范围；自动刷新时会保留当前缩放区间，不会跳回默认视图。
- 点击任意指数卡片、全球指数行、个股行、板块行，都会打开对应详情。
- 「美股」专题以纳斯达克为主图，点击纳指/纳指100/标普500/道指卡片可切换对应指数；24H 最热美股前 100 只分两列展示，每列 50 只。
- 24H 最热美股每行给出**盘前 / 盘中 / 盘后**三段数据：盘前 04:00–09:30、盘后 16:00–20:00（美东）展示最近一次延时交易时段的价格与涨跌幅，盘中为最近正式交易日；正在进行的时段表头带高亮圆点，单元格 tooltip 标出数据时间。
- **24H 热门美股 TOP10 · 实时分时**按成交额取前 10 只，每张卡片画出该股当天的分时曲线；右上角 **盘前 / 盘中 / 盘后** 可切换，默认跟随美东当前时段。分时来自 CNBC 的 1 分钟成交价，覆盖 04:00–20:00 的全部延时交易时段，没有成交的时段显示「该时段暂无成交」；服务端缓存 2 分钟。
- 热门股所属板块与细分行业来自纳斯达克全市场快照（NASDAQ + NYSE + AMEX）。**美股板块资金**把全美个股按 12 个板块汇总：成交额、成交额加权涨跌幅、涨跌家数、资金流估算 = Σ(成交额 × 涨跌幅)。这是方向性估算，不是交易所披露的真实净流入。
- A 股和美股都提供 11 档涨跌分布柱状图：>10%、7~10%、5~7%、3~5%、0~3%、平盘，以及对称的跌幅区间。
- 财经快讯按情绪着色：偏多用红色边框、偏空用绿色边框、中性用灰色边框。
- 美股热度用最近交易日成交额作为关注度代理，不含 ETF、ETN 和杠杆产品；盘前 / 盘后取自新浪美股与 CNBC 的延时快照，首次启动时用 Nasdaq 补齐最近一次盘后收盘，快照写入 `data/us-sessions.json`，重启后可继续回看当天的延时数据。
- 全球指数逐行显示交易状态：**未开盘 / 交易中 / 已收盘 / 休市 / 周末休市**，按各交易所当地时间（香港、东京、首尔、台北、悉尼、孟买、法兰克福、伦敦、巴黎、纽约、多伦多、圣保罗）实时判断，并给出当地时间。
- 板块资金页顶部可在 **今日 / 近3日 / 近5日 / 近2周 / 近1月** 之间切换，热门板块 TOP10、流入/流出 TOP10 与明细表随周期联动；「对比图」把流入、流出 TOP10 的本期与上一等长周期（今日对应昨日）并排画出。
- 多周期榜依赖东方财富板块资金接口：接口不可用时今日视图回退到新浪口径，其它周期给出明确提示与「重新加载」按钮；近1月在接口不提供 20 日榜时，用近2周活跃板块的每日主力净额逐日累加，并在页面上标注为样本内排行。
- 自选页把自选股和自选基金拆成两个独立面板；自选股、自选基金都支持拖动整行或 ↑↓ 手动排序；自选基金另可按日涨跌、名称排序。
- 「智能策略」拆成 **作战总览 / 板块确认 / 资金异动 / 连板梯队 / 十日异动 / 时间轴复盘 / 策略研判** 七个子页；页面顶部把“市场行情”（指数、成交额、涨跌家数、情绪温度）与“交易策略”（模型评分、评级、参考仓位、一句话结论）分成两块，避免行情与策略混在一起。
- **作战总览**的 6 张 KPI 分别对应涨停、跌停、炸板率、最高板、确认板块、警报；情绪温度计由涨跌停对比、连板高度、封板质量、市场宽度合成；封板节奏按首次封板时间每 30 分钟统计（午间休市不占档），竞价开盘分布按全市场开盘价相对昨收分 9 档。
- **板块确认**取成交额靠前的 89 个行业板块 + 111 个主题概念板块（剔除昨日涨停、新高、基金重仓等统计型板块），按涨幅 28%、主力净流入 32%、上涨家数 18%、涨停数 22% 的百分位加权成 0–100 分；≥78 强确认、≥62 已确认、≥45 观察中，其余待确认。概念板块的涨停数在成分接口不可用时用当日涨停股的 F10 所属板块反推，并在展开项中标注口径。
- 板块行支持展开成分股（东财成分股接口限流时先展示该板块当日涨停成员）、一键加入监测池（保存在浏览器 localStorage）、一键导出通达信 `.blk`（每行“市场前缀+代码”，1=沪市、0=深市、2=北交所）。
- **资金异动**把主力净流榜、涨速榜、涨幅榜、净流出榜四路快照合并去重；盘中每次刷新累积主力增量，计算 1 分钟增量、流入加速倍率、5 分钟价格脉冲、量比、距涨停、封板/炸板/跌停状态与尾盘异动，逐只打 A/B/C/D 级；支持按主力抢筹、急速拉升、放量突破、封板、炸板、尾盘异动筛选，点击行打开分时 + 主力分时与触发原因。
- **连板梯队**从最高板到首板分列，卡片展示封单额、首封时间、一字板、炸板次数、`N天M板` 统计；下方独立展示炸板池和跌停池。**十日异动**只扫描 10 个交易日（候选池为涨停/炸板/跌停 + 涨跌幅榜 + 资金异动），给出累计涨幅、连涨/连跌天数、涨停次数、最大单日、量能放大倍数、资金连续流入天数与 10 日 sparkline。**时间轴复盘**把首次封板、回封、炸板、跌停事件按真实时间排序并抽样到 120 个，支持 30×/60×/120×/300× 加速回放。
- 智能策略页的「自选组合建议」会把自选股票和自选基金一起纳入：按债券/货币、黄金/商品、海外、宽基、行业、混合分类，给出股票/权益基金/债券/黄金/现金的建议配置比例，并用环形饼图 + 图例展示；同时列出每只股票和基金的动作（加仓/持有/减仓/定投/对冲等）。
- 基金页默认四个子页：**板块总览 / 板块资金 / 基金涨跌分布 / 场外基金**；「场外资金流 / 每日代理 / ETF 资金流 / 股票型基金 / 债基」默认隐藏，后台「界面管理」可逐个打开（只隐藏不删代码，隐藏后的 `?fundview=` 深链会回退到第一个可见子页）。
- 基金涨跌分布按「上涨/下跌/平盘家数 + 11 档柱状图」展示，样本可切权益类场外基金或 ETF，并标出净值日；板块总览点表头按当日涨跌/连涨天数/近5日/近1月升降序（再点同一列切换方向，缺数据排最后，连跌用负数），点行看代表 ETF 当日分时与主题等权历史走势；场外基金四个榜（涨幅/跌幅/热门/ETF）带关联板块与对比勾选（勾选后「已选 N/4」与「开始对比」同步，两条对比条一致）。
- 自选基金顶部多份持仓组合 TAB 切换（主持仓 + 最多 11 份自建组合，互不影响）；每条持仓有「建仓日」，盈亏日历、今日 TOP5、组合 vs 上证都从建仓日起算；今日 TOP5 没有盈利时自动显示亏损 TAB。
- 「场外资金流」读取最新基金季报的期间申购 / 期间赎回，按（申购 − 赎回）× 期末单位净值估算净额，分别展示净流入、净流出 TOP50，支持按股票/混合/指数/债券/货币/商品类型筛选；季报口径，不是实时申赎数据。
- 「每日代理」用于弥补场外基金没有每日申赎数据的问题：把指数 / ETF 联接基金按名称主题匹配到目标 ETF，用「目标 ETF 最新交易日主力净流入 ×（场外基金最新季报规模 ÷ 目标 ETF 当前规模）」估算代理净额，并明确标注为代理口径；主动基金不参与，仍需看季报榜。
- 「板块资金」统计全部股票型、指数型、混合型场外基金（含 A/C 份额），与 ETF 资金流聚合；默认按净流入排序，可切换涨跌幅或近1月。
- 「股票型基金」保留基金排行、热门推荐、避坑提醒和 2–4 只基金对比；「债基」提供债券型基金按日/周/月/年排行。
- 股票型基金详情里可以查看盘中估值、基金经理、基金规模、风险等级、前十大重仓股及重仓股当日表现。
- 点击「板块资金」中的板块行，可查看该板块内 ETF 和股票基金明细；板块归类按名称主题近似划分。
- 勾选 2–4 只基金后点击「开始对比」，比较收益、回撤、夏普、规模、经理、费率与重仓重合度。
- 基金详情的「持仓变动历史」展示近 8 个季度的前三大重仓、新进/退出/增持/减持数量。
- 「热门基金推荐」和「避坑提醒」由阶段涨幅、资金流和弱势规则筛出，仅作线索，不构成推荐。
- 刷新频率可在右上角设置中调整为 10/15/30/60 秒，或关闭自动刷新。
- 风险偏好（稳健/均衡/进取）会改变策略的参考仓位区间。
- **浏览器本地条件预警**只在本页面打开时监控（刷新页面后自动恢复）；要「关掉页面也盯」请开「云端预警中心」，规则会同步到服务端（v2.24.0）。
- **条件预警**共五类规则：价格（突破/跌破）、涨跌幅（高于/低于）、量比（当日成交量 ÷ 前 5 日均量）、均线（上穿/下穿 MA20）、MACD（金叉/死叉）。价格与涨跌幅只看快照，量比与趋势类才拉 K 线；交叉类只在「穿越发生的那一根」触发，持续在上方不算新金叉。触发记录保存在本机，列表分「监控中 / 已触发」。
- **预警分两层**：浏览器本地条件预警只在页面打开时运行；打开「云端预警」（自选股 / 模拟盘持仓 / 自选基金三类）后规则存服务端，关掉页面也继续盯，命中走推送。三类规则统一在「自选基金 → 云端预警中心」管理（v2.24.0）。
- 自选股、自选基金、持仓、界面设置保存在浏览器 `localStorage`（按账号命名空间隔离）；**只有显式打开「云端预警」时，那几条预警规则会存到服务端**（`user_extras`），其余数据不上传。

---

## 3. 策略模型说明

### 3.1 综合评分

策略分数为 0–100，由五部分加权：

| 维度 | 权重 | 说明 |
| --- | --- | --- |
| 趋势结构 | 42% | 上证/深证/创业板/沪深 300 的均线、MACD、RSI、量价、20 日高低位 |
| 市场宽度 | 20% | 全市场上涨/下跌家数、涨跌比 |
| 资金动能 | 18% | 全市场主力净流入、板块净流入家数 |
| 外围环境 | 12% | 美股三大指数、恒指、日经、DAX、美元指数 |
| 新闻情绪 | 8% | 财经快讯关键词的正负面打分 |

### 3.2 输出内容

- **今日复盘**：顶部关键指标卡（上证、成交额、涨跌家数、主力资金）+ 盘面/资金/板块/外围/消息五段式复盘；多空信号；近 5 日走势。
- **下一交易日策略**：方向、核心区间、强支撑/强压力、`如果…就…` 规则、盘中检查清单、放量突破/跌破后的应对、关注/回避板块、仓位建议。
- **三情景推演**：乐观 / 中性 / 谨慎，给出模型主观概率、触发条件、应对动作和目标位。
- **关键位**：可视化价格阶梯 + 枢轴点 S1/S2/R1/R2、MA20、20 日高/低。
- **数据完整度**：根据日线长度、板块覆盖、快讯数量、市场宽度、外围资产数量计算，不代表预测准确率。
- **风险清单**：外围、资金、普跌、模型局限等动态提示。

### 3.3 参考仓位

评分与仓位的映射（再按风险偏好 ±10%）：

| 评分 | 评级 | 参考仓位 |
| --- | --- | --- |
| ≥72 | 强势偏多 | 6–8 成 |
| 60–71 | 偏多 | 4–6 成 |
| 48–59 | 中性 | 2.5–4.5 成 |
| 36–47 | 偏空 | 1–2.5 成 |
| <36 | 防御 | 0–1 成 |

> 这是规则模型，不是 AI 预测，也不是个性化投顾。它只能帮助建立观察框架，不能替代你的判断。

### 3.4 作战中心评分口径

| 模块 | 口径 |
| --- | --- |
| 板块确认 | 涨幅 / 主力净流入 / 上涨家数占比 / 涨停数分别转成 0–100 百分位，按 28% / 32% / 18% / 22% 加权；≥78 强确认、62–77 已确认、45–61 观察中、<45 待确认 |
| 情绪温度 | 50 为中性；按涨跌停差、最高板、炸板率、市场宽度、上证涨跌逐项加减，限制在 0–100；≥78 炽热、62–77 偏暖、45–61 中性、32–44 偏冷、<32 冰点 |
| 资金异动分级 | 主力净流入规模、1 分钟增量、涨跌幅、量比、5 分钟脉冲、流入加速、封板/炸板状态、尾盘时段分别计分；A≥70、B≥50、C≥30、D<30 |
| 封板节奏 | 以涨停池 `首次封板时间` 统计封板家数，以炸板池 `首次封板时间` 统计炸板家数；09:30–11:30、13:00–15:00 每 30 分钟一档，竞价封板单独一档 |
| 竞价开盘分布 | 开盘价相对昨收的跳空幅度：≥7%、3~7%、1~3%、0~1%、平开、0~-1%、-1~-3%、-3~-7%、≤-7%；同时统计竞价涨停/跌停、高开/低开家数与平均开盘 |
| 十日异动 | 以最近 11 个交易日收盘价计算 10 日累计涨幅；涨停次数按板块涨跌停幅度判定（主板 10%、创业/科创 20%、北交所 30%、ST 5%）；量能放大 = 最近 5 日均量 ÷ 前 5 日均量；资金连续流入取新浪每日主力净流入 |
| 时间轴复盘 | 首次封板、回封、炸板、跌停事件按分钟排序，超过 120 个时按时间等距抽样并保留最后一个事件；回放速度 30×–300×，1 个交易日约 67 秒（300×）到 11 分钟（30×） |

> 板块确认、资金异动、连板梯队与时间轴都基于最近一个交易日的收盘数据；盘中打开页面会继续累积增量。所有分数都是规则映射，不构成投资建议。

### 3.5 量化增强（v2.23.0）

定位：**规则决定「做什么」，量化决定「值不值得做」**。量化不替换 `classifyPortfolio`，只加一层概率证据，并且可一键退回纯规则。

| 环节 | 口径 |
| --- | --- |
| 因子 | 15 个可历史重建的因子：距 MA20、均线排列、MA20 斜率、RSI14、MACD 柱、ATR 归一涨跌、5/20 日动量、距 20 日高、连涨连跌、量比（仅场内 ETF）、ATR%、相对大盘 20 日、大盘距 MA20、大盘当日。缺失一律 `null`，场外基金没有成交量就不给量比，不用 0 冒充 |
| 标签 | 次日**已公布净值**（与 `judge()` 同一窗口与同一阈值），分 up / flat / down 三类 |
| 模型 | 三项逻辑回归（softmax）+ L2 正则；特征按训练集标准化并截断 ±3；初值全 0、无随机数 → 同一份数据两次训练结果完全一致 |
| 验证 | walk-forward 滚动：第 i 段只用它之前的所有段训练，得到的是**样本外**预测；指标 AUC / Brier / ECE（校准误差）/ 方向准确率 / RankIC / ICIR |
| 可用门槛 | 样本 ≥ 60 行、每类 ≥ 10 条、样本外 AUC ≥ 0.55、ECE ≤ 12%；任一不达标就 `usable=false`，**不参与决策**并在页面写明原因 |
| 融合 | 综合评分 = `(1-β)×技术评分 + β×量化分`，β 默认 0.35（0 = 纯规则）；加仓要 `P(涨) ≥ 0.55`，减仓要 `P(跌) ≥ 0.55` |
| 否决模式 | `off` 只在建议里标注；`soft` 进「观察」组、不计建议（默认）；`hard` 直接不出现。集中度强制减仓属风控，永不被否决 |
| 回退 | 关闭开关 → `classifyPortfolio` 走原路径，建议对象与 v2.22.0 完全一致（连字段都不多，有单测锁死） |
| 入口 | 后台「持仓策略 → 策略与回测 → 量化增强 / 因子诊断」；接口 `GET /api/admin/strategy`（含 `quant` 段）、`POST /api/admin/strategy/quant/train`、`POST /api/admin/strategy/quant/config` |

**局限（写在前面）**：免费公开数据、场外基金净值历史约 120 个交易日、单只基金次日涨跌本身信噪比很低。量化在这里的现实收益主要是「把方向性命中率与覆盖率显性化」和「过滤低置信度信号」，不是点位预测；数据不达标时页面会明确显示「当前数据不支持量化增强」，不会给出假概率。

### 3.6 组合体检与策略成绩单（v2.24.0）

「自选基金」页新增两块：**持仓体检** 与 **我的策略表现**。

| 模块 | 口径 |
| --- | --- |
| 集中度 | 第一大 / 前三大占比、HHI、有效只数（1/HHI）；权重按当前市值占比 |
| 相关性 | 各持仓**日收益**的 Pearson 相关系数，用「所有标的都有的共同交易日」；样本不足时用两两交集；展示最高的三对 |
| 回撤 | 按组合日收益复合出净值曲线，取区间最大回撤与起止日；归因 = 回撤区间内每只的 `权重 × 当日涨跌` 累加，份额按「所有负贡献之和」归一（复利回撤 ≠ 线性贡献之和，直接除以回撤会大于 1） |
| 波动 | 组合日收益标准差 × √244 |
| 策略表现 | 后台「持仓策略」的聚合成绩：方向性命中率、覆盖率、按动作拆分、实盘/回测拆分、量化同区间对比；只返回数字，不含持仓代码与金额 |
| 入口 | 自选基金页（60 / 120 日切换）；接口 `GET /api/portfolio/health`、`GET /api/strategy/performance` |

> 体检只陈述事实（集中度 / 相关性 / 回撤归因），不产出买卖建议；权重按当前市值近似，回撤归因因此是「按当前权重」的近似。

### 3.7 云端预警中心与每日快照（v2.24.0）

- **三类预警一套模型**：自选股（`price / pct / volume / ma / macd`）、模拟盘持仓（`holdingPct / accountPct`）、基金（`fundPct` 当日估值涨跌 / `fundProfitPct` 基金持仓收益率）共用同一套规则归一化、60 秒评估循环与同一条推送通道；规则分别存 `user_extras.alerts / paper_alerts / fund_alerts`，命中一次即置为已触发。`GET /api/alerts/all` 一次返回三类只读视图。
- **每日快照归档**：15:05 之后把「作战总览（指数 / 成交额 / 宽度 / 情绪温度 / KPI）+ 主线板块 TOP15 + 涨跌分布 + 连板」归一化写入 `data/daily-archive/YYYY-MM-DD.json`，保留 30 天，原子写、每天最多一份、失败只记日志。目的是给「板块 / 情绪 / 涨停池」这类没有免费历史接口的数据攒底料，以后扩回测才有数据可用。

---

## 4. 数据源与降级策略

行情能力被拆成「能力 × 数据源」两层：每个能力都可以单独指定首选源，失败时自动回退到其它源。默认「自动容错」顺序为 东方财富 → 腾讯 → 同花顺 → 新浪；连续失败的源会进入 90 秒冷却，冷却期内优先使用其它源。下表的「主数据源」是自动模式下的第一优先，失败后按「降级/补充」列回退。

### 4.1 数据源切换（v1.1）

- **设置入口**：右上角 ⚙ 设置 → 行情数据源。可选 自动容错 / 优先东方财富 / 优先腾讯 / 优先同花顺 / 优先新浪，也可对单项能力单独指定；勾选「不回退」只用首选源，便于排查。
- **状态提示**：顶栏「数据源」徽标、页面顶部横幅、设置面板内的状态点（绿=正常、灰=未检测、红=失败）。
- **配置文件**：`data/source-config.json`，服务端持久化，重启后保留。
- **接口**：`GET /api/source/status`、`POST /api/source/config`、`GET /api/source/probe?cap=quotes`。

| 能力 | 东方财富 | 腾讯 | 同花顺 | 新浪 | 回退后的变化 |
| --- | --- | --- | --- | --- | --- |
| 行情快照（指数/个股/ETF/港股/美股） | ✅ 最全 | ✅ 价格、成交额、市值、PE | ✅ A 股与主要指数，含涨跌家数 | ✅ 价格、成交额 | 主力净流入缺失；全球指数覆盖约 8/20 |
| 板块行情与资金 | ✅ 含超大/大/中/小单 | — | — | ✅ 净流入、涨跌幅 | 板块代码变为新浪口径，走势图与成分股不可用 |
| 板块走势 / 成分股 | ✅ | — | — | — | 仅东方财富 |
| 个股资金流分时 | ✅ 分时曲线 | — | — | ✅ 当日快照 | 只有当日资金结构，没有分时曲线 |
| ETF 资金流排行 | ✅ | — | — | — | 仅东方财富，不可用时页面显示说明 |
| 涨跌幅 / 成交额榜 | ✅ | — | — | ✅ | 一直优先走新浪 |
| 7×24 快讯 | ✅ | — | — | ✅ 滚动新闻 | 情绪统计样本略有差异 |
| K 线（日/周/月/分钟） | 内置 搜狐 → 腾讯 → 新浪 | 同左 | 同左 | 同左 | 不受切换影响 |
| 分时图 | 内置 腾讯 → 东财 → 新浪 | 同左 | 同左 | 同左 | 不受切换影响 |
| 基金净值 / 排行 / 季报 | ✅ 天天基金 | — | — | — | 无免费替代源 |

同花顺接入说明：

- 使用的是同花顺网页版行情接口 `d.10jqka.com.cn/v6/realhead/...`，无需登录、无需 `hexin-v` 令牌，返回 GBK 编码的 JSONP。
- 覆盖 A 股与上证、深证、创业板、沪深300、科创50 等主要指数；港股、美股、商品、外汇没有对应的免费接口，会自动跳过。
- 指数快照自带「总家数 / 上涨 / 下跌」，因此东方财富限流时，涨跌家数会改由同花顺补齐（沪市 + 深市口径，不含北交所）。
- 同花顺不提供公开的主力资金流、ETF 资金流、板块资金流接口（`data.10jqka.com.cn` 有反爬校验），这些能力仍依赖东方财富。

> ETF 资金流排行、场外基金净值、板块成分股只有东方财富（天天基金）提供，没有可切换的公开替代接口；不可用时页面会显示明确提示，不会整页报错。

| 数据 | 主数据源 | 降级/补充 |
| --- | --- | --- |
| A 股/全球/期货/外汇实时报价 | 东方财富 `push2` | 失败时返回缓存并标记「缓存」 |
| 美股实时报价 | 东方财富全球指数 `ulist` | 纳指、纳指100、标普500、道指 |
| 24H 最热美股 | 新浪财经美股列表 | 按最近交易日成交额排序，过滤 ETF/ETN/杠杆产品 |
| 美股盘前 / 盘后 | 新浪美股 `gb_` 批量快照 → CNBC 延时报价 | 新浪缺字段时由 CNBC 补；首次启动 / 重启后用 Nasdaq 延时页面补最近一次盘后收盘，结果缓存到 `data/us-sessions.json` |
| 美股涨跌分布 | Nasdaq Screener | NASDAQ + NYSE + AMEX 普通股 |
| A 股涨跌分布 | 新浪财经沪深 A 股列表 | 沪深样本，不含北交所 |
| 板块实时资金流 | 东方财富板块清单 + `ulist` 批量报价 | 板块清单缓存于 `data/boards.json` |
| 个股/板块资金榜 | 新浪财经资金流接口 | 东方财富失败时自动切换 |
| ETF 列表 | 新浪财经 `etf_hq_fund` | 按成交额取前 400 只 |
| ETF 实时报价/主力流 | 东方财富 `ulist` | 与新浪 ETF 列表合并 |
| 基金板块资金 | ETF 主力流 + 股票基金名称归类 | 板块内 ETF 净流入合计、平均涨跌、股票基金阶段表现 |
| 场外基金搜索 | 东方财富基金搜索 | 结果优先展示同名 ETF |
| 场外基金净值 | 东方财富基金净值接口 | 最新净值 + 最近 120 个交易日 |
| 场外基金资金流 | 天天基金规模变动 `FundDataPortfolio_Interface` | 最新季报期间申购/赎回，净额按期末净值估算，输出净流入/净流出 TOP50 |
| 场外基金每日代理 | 东方财富 ETF 最新交易日主力流 + 腾讯 ETF 规模 + 季报规模 | 目标 ETF 主力净流入 × 场外基金规模占比，仅作方向代理 |
| 股票型基金排行 | 天天基金 `rankhandler` | 股票型/指数型/混合型，按日/周/月/年排序 |
| 基金板块全样本 | 天天基金股票/指数/混合排行 | 三类型合并去重，统计全部场外权益基金 |
| 基金估值/档案/持仓 | 天天基金移动端接口 | 盘中估值、经理、规模、风险、前十大重仓股 |
| 基金阶段收益/对比 | 天天基金移动端 `FundMNPeriodIncrease` | 近1周/1月/3月/1年/2年/3年 |
| 基金历史持仓 | 天天基金 `FundArchivesDatas` | 近 8 个季度，自动计算新进/退出/增减持 |
| A 股指数/个股 K 线 | 搜狐财经（日/周/月，近10年）+ 新浪财经（分时/60分） | 日/周/月自动聚合，分时只保留最近交易日 |
| A 股历史分时 | 腾讯 `day/query`（1分钟，5日）→ 东方财富 `kline klt=5`（约1月）→ 新浪 `scale=5/15/30/60`（约1月/3月/6月/1年） | 按日期自动逐级回退；超过约1年返回日线摘要，不再报错 |
| 沪深300基金规模/流通市值 | 天天基金基金档案 + 东方财富指数 `f21` | 头部纯沪深300 ETF 规模合计 / 指数流通市值 |
| 债券型基金排行 | 天天基金 `rankhandler?ft=zq` | 纯债/一级债/二级债/可转债，按日/周/月/年排序 |
| 港股/美股 K 线 | 腾讯财经 | 恒指、道指、纳指、纳指 100、标普 500 |
| 全球期货/伦敦金银 K 线 | 新浪财经全球期货 | COMEX 金银铜、WTI、布伦特、伦敦金银、A50 |
| 财经快讯 | 东方财富 7×24 快讯 | — |
| 股票搜索 | 东方财富搜索建议 | — |
| 涨停 / 炸板 / 跌停池 | 东方财富 `push2ex`（涨停池、炸板池、跌停池） | 无免费替代 |
| 涨停股所属概念 | 东方财富 F10 `CoreConception`（当日涨停股反推概念涨停数） | 无免费替代；失败时概念涨停数显示占位 |
| 板块成分股 | 东方财富板块成分接口 | 限流时回退新浪概念 / 行业节点；仍失败则先展示当日涨停成员 |
| 全市场开盘快照 | 东方财富 `clist` 全量分页 | 失败时回退新浪 `hs_a` 约 70 页，按交易日缓存到 `data/auction-YYYYMMDD.json` |
| 涨速 / 量比 / 主力净额榜 | 东方财富 `clist` | 失败时回退新浪资金榜 + 腾讯自选股涨速榜 |
| 10 日日线 / 每日资金流 | 新浪 K 线、`MoneyFlow.ssl_qsfx_zjlrqs` | 单只失败跳过，不阻断整体扫描 |

### 已知限制

- 免费公开接口不是交易所 Level-2 行情，可能存在延迟、缺失、限流或口径调整。
- 欧洲/日本部分指数（如 DAX、日经、CAC）暂无可用的免费历史 K 线；页面会明确提示，但最新报价仍然正常。
- 板块成分股明细接口在部分时段会被上游限流；板块资金流与分时资金仍可查看。
- ETF 资金流榜是“成交额靠前 400 只 ETF”的样本，不是全市场所有基金；货币 ETF、债券 ETF 的资金流不宜与股票 ETF 直接比较。
- 场外基金没有交易所实时价格，自选里显示最新单位净值与日涨跌幅；净值通常 T+1 更新，也没有公开的每日实时申购赎回资金流。场外基金的“技术评分”按最近约 80 个交易日净值序列计算均线 / RSI / MACD，缺少成交量维度，和股票评分不完全等价。
- 「场外资金流」只能拿到基金定期报告披露的季度申购/赎回数据，不是每日实时资金流；净额按期末单位净值估算，份额与净值口径差异、A/C 份额重复、货币基金高频申赎都会影响排名，适合看季度申赎方向，不适合当作短线交易信号。已剔除场内 ETF / LOF，保留 ETF 联接基金。
- 「每日代理」不是真实申赎：它用目标 ETF 的二级市场主力净流入按规模占比分摊，只能反映方向与相对强弱；ETF 主力净流入本身也是大单估算，且主动场外基金没有对应目标 ETF，无法覆盖。数据为最新交易日口径，申赎是日终确认，不存在盘中实时申赎数据。
- 股票型基金的“盘中估值”按持仓与行情推算，和正式净值可能存在偏差；前十大重仓股来自最近一期定期报告，存在滞后，不能代表当前完整持仓。
- 基金排行只覆盖开放式基金，ETF 资金流榜与开放式基金排行是两套口径，不能直接混排比较。
- 板块归类按基金名称主题关键词近似划分，不等于基金合同中的行业分类；板块资金流为板块内 ETF 的主力净流入合计，不含货币与债券 ETF。热门/避坑列表是规则筛选结果，不是投资评级。
- “24H 最热美股”不是交易所官方关注度，而是用最近交易日成交额作为关注度代理；数据为最近一个美股交易日，不是严格滚动 24 小时。
- 美股涨跌分布覆盖 Nasdaq Screener 中的 NASDAQ + NYSE + AMEX 普通股，不含 OTC、ETF/ETN 与部分无有效涨跌幅的证券；A 股涨跌分布为沪深样本，不含北交所。
- 近 10 年日/周/月 K 线优先来自搜狐财经，腾讯为备用，分时来自新浪；免费接口可能缺失个别交易日。K 线缩放区间只在当前页面会话内保留，刷新浏览器后恢复默认。
- 头部沪深300基金占比只统计名称匹配的纯沪深300 ETF（排除增强、红利、价值、成长等变体），基金规模为最新披露的基金资产净值，不是盘中实时规模；近半年曲线中的基金规模使用最新披露值，流通市值按指数收盘点位回溯。
- 免费分钟数据保留期有限：1 分钟约最近 5 个交易日，5 分钟约 1 个月，15 分钟约 3 个月，30 分钟约 6 个月，60 分钟约 1 年；更早日期只展示日线摘要，不再弹出“仅支持最近5个交易日”的错误。日线摘要的成交额按搜狐“万元”口径换算为元后展示。
- 基金板块全样本包含股票型、指数型、混合型的 A/C 等不同份额，同一策略可能被多次计入；债基单独成页，不与权益基金混排。
- 债基净值为 T+1 披露，页面“日涨跌”是净值日变动，不是交易所实时价格；债基仍有久期、信用和可转债权益敞口风险。
- 当前版本不包含实盘下单、Level-2 盘口、龙虎榜、期权链等专业付费数据。
- **复权口径的边界**：免费源里能同时给出三种口径的是东方财富；本项目网络下东财 kline 会返回 `rc:102 / data:null`，此时前/后复权由腾讯 `web.ifzq.gtimg.cn` 的 `qfq` / `hfq` 兜底（腾讯长周期只返回约 320–640 根日线，超长历史会被截断，周/月 K 由日线聚合）。两者都不可用时回退未复权并明确标注。指数与期货没有复权概念，`fqtApplicable=false`，页面显示「该标的无复权概念」。另外腾讯 `proxy.finance.qq.com` 的 fqkline 已返回 404/501，代码里的 `fetchTencentKline` 走的是这条，属既有问题，与本次复权改动无关。
- **副图指标的边界**：KDJ / BOLL 是前端按 `lib/indicators.js` 的公式实时计算的展示值，不构成交易信号；`BOLL` 的上下轨是 2 倍标准差，不等于支撑压力的绝对边界。
- 不开「云端预警」时，页面关闭后本地条件预警不会后台运行；打开后由服务端每 60 秒评估并走推送通道。
- 「板块确认」为行业 + 主题概念的 200 个板块样本：行业取成交额靠前的 89 个，概念取 111 个并剔除昨日涨停、新高、基金重仓、指数成份等统计型板块，不等于全市场所有板块；概念涨停数在成分接口不可用时用当日涨停股 F10 反推，属于偏保守口径。
- 板块成分股全量接口（东方财富 `clist`）在部分网络环境会被限流；此时展开板块只展示当日涨停成员，通达信导出也仅包含这些涨停股，并在弹窗/提示中明确标注，不冒充完整成分股。
- 「资金异动」的 1 分钟增量、流入加速倍率依赖页面打开后累积的多次快照；收盘后首次打开时这两列为空，盘中约每 15–30 秒刷新一次才会出现。四路榜单是快照样本，不是逐笔成交。
- 「竞价开盘分布」的全市场快照每个交易日只生成一次并缓存到 `data/auction-YYYYMMDD.json`；首次生成约需 10–20 秒，期间页面显示“扫描中”。快照不含北交所部分无开盘价的样本。
- 「十日异动」扫描的是约 180 只候选池（涨停/炸板/跌停 + 涨跌幅榜 + 资金异动），不是全市场 5000 只；10 日窗口按最近 11 个交易日收盘价计算，资金连续流入取新浪每日主力净流入（净额口径）。
- 「时间轴复盘」的炸板时间在数据源只提供首次封板时间时，用首次封板时间作为事件时间；超过 120 个事件会等距抽样，因此不是完整逐笔事件流。
- 板块评分、情绪温度、异动分级、十日排序均为规则模型输出，不含 Level-2、龙虎榜、逐笔委托等付费数据，不构成买卖指令。

---

## 5. 目录结构

```
.
├─ server.js                  # 零依赖 Node HTTP 服务 + 行情聚合 + 缓存/降级
├─ lib/
│  ├─ store.js                # 存储层：json / sqlite 双后端 + 迁移与快照
│  ├─ indicators.js           # MA / EMA / RSI / MACD / ATR
│  ├─ quant/
│  │  ├─ factors.js           # 量化因子库（15 个，纯函数、无未来函数）
│  │  └─ model.js             # softmax 回归 + walk-forward + AUC/Brier/ECE/RankIC
│  ├─ engine.js               # 技术评分、个股建议、市场复盘/明日策略
│  ├─ source.js               # 数据源注册、优先级、健康度/冷却与切换
│  └─ marketdata.js           # 东方财富 / 腾讯 / 新浪的行情、板块、资金流实现
├─ src/
│  ├─ lib/security.js         # HTTPS 判定、安全响应头、脱敏、同源校验、会话键与 Cookie
│  ├─ lib/net-safety.js       # 内网地址识别、webhook 出站地址校验（防 SSRF）
│  ├─ lib/log-files.js        # 日志落盘：按大小轮转 + console 镜像 + 末尾读取
│  ├─ lib/nas-deploy.js       # 推送到 NAS 的引擎：10 步流程、进度事件、失败回滚
│  ├─ services/push.js        # 推送子系统：配置归一、持仓聚合、报告生成、渠道发送、时段调度、/api/push/*
│  ├─ services/strategy-log.js # 持仓策略：按天记录、次日评价、命中率统计、自动调参
│  ├─ services/strategy-quant.js # 量化增强：数据集、训练、预测、实盘校准、快照
│  ├─ services/portfolio-health.js # 组合体检：集中度 / 相关性 / 回撤归因（纯计算）
│  ├─ services/daily-archive.js # 每日市场快照归档（15:05 后一份，保留 30 天）
│  └─ http/routes.js          # HTTP 路由分发：handleAuth / handleAdmin / handleApi
├─ test/
│  ├─ helpers/app.mjs         # 测试脚手架（临时目录 + 探测空闲端口起隔离实例）
│  ├─ auth.test.mjs           # 注册 / 登录 / 改密 / 会话失效
│  ├─ portfolio.test.mjs      # 自选与持仓的清洗、隔离、sqlite 模式
│  ├─ security.test.mjs       # 安全头、同源、穿越、SSRF、后台权限、日志脱敏
│  ├─ logs.test.mjs           # 日志轮转/末尾读取/过滤 + /api/admin/logs 鉴权与路径白名单
│  ├─ unit-security.test.mjs  # src/lib 纯函数单测
│  ├─ unit-push.test.mjs      # 推送时段/幂等/配置归一
│  ├─ routes.test.mjs         # 路由表：源码里的每个 /api 端点都要被分发器认得
│  ├─ deploy.test.mjs         # 部署引擎步骤表 + 推送接口鉴权与确认位
│  ├─ schema.test.mjs         # 结构核对：一致/缺列报错/多列告警/无库
│  ├─ store-migrations.test.mjs # 版本认领、按序迁移、失败回滚、v2 建表
│  ├─ strategy-log.test.mjs   # 记录/评价/命中率/自动调参（含回滚）
│  ├─ strategy-api.test.mjs   # 策略接口 HTTP 往返与参数持久化
│  ├─ paper-ledger.test.mjs   # 模拟盘账本：费用/整手/最大可买/已实现/增量资金/逐日盈亏
│  └─ dom-smoke.test.mjs      # jsdom 载入真实页面，验证渲染与转义
├─ .github/workflows/test.yml # CI：语法检查 + npm test + 两个 selfcheck
├─ scripts/
│  ├─ migrate-json-to-sqlite.mjs # JSON → SQLite 迁移与校验
│  ├─ migrate.mjs             # 库结构版本迁移（--status / --db=）
│  ├─ check-schema.mjs        # 代码期望结构 vs 线上实际结构核对
│  ├─ backup-sqlite.mjs       # VACUUM INTO 一致性快照
│  ├─ selfcheck-p0.mjs        # 安全基线自测（隔离实例，39 项）
│  ├─ selfcheck-store.mjs     # 存储层自测（迁移/并发/重启/回退，23 项）
│  └─ superadmin.js           # 超级管理员账号创建与重置
├─ public/
│  ├─ index.html              # 单页终端
│  ├─ admin.html              # 后台管理单页（用户/统计/日志/部署/持仓策略/推送…）
│  ├─ css/app.css             # 深色行情终端样式
│  ├─ css/admin.css           # 后台样式（含部署进度条、策略页）
│  ├─ js/util.js              # 纯工具：格式化、esc、safeUrl（P2 从 app.js 抽出）
│  ├─ js/dom.js               # 选择器、toast、debounce
│  ├─ js/api.js               # fetch 封装：超时、401 跳登录、错误提取
│  ├─ js/core.js              # 版本号、存储键、账号命名空间、本地存储、全局 state
│  ├─ js/admin.js             # 后台各板块渲染与交互（含管理部署进度轮询）
│  ├─ js/views/funds.js       # 基金页渲染（第一个按视图拆的模块）
│  ├─ js/views/paperpnl.js    # 模拟盘盈亏日历 / 资产曲线 / 个股累计收益（v2.11.0）
│  ├─ js/views/pnlcalendar.js # 盈亏日历网格 DOM（基金与模拟盘共用，v2.11.0）
│  ├─ js/app.js               # 视图、交互、自选/预警、设置
│  ├─ js/charts.js            # ECharts 图表封装
│  └─ vendor/echarts.min.js   # 本地 ECharts
├─ data/gp.sqlite             # STORE=sqlite 时的数据库（账号/会话/持仓/统计 + 策略记录与参数）
├─ data/strategy-log.json      # JSON 模式下的持仓策略记录（sqlite 模式会自动导入库，不再使用）
├─ data/daily-archive/         # 每日市场快照归档（v2.24.0，一天一份，保留 30 天）
├─ data/boards.json           # 行业/概念/地域板块清单快照
├─ data/source-config.json    # 数据源选择（首次切换后生成）
├─ data/auction-YYYYMMDD.json # 当日全市场开盘快照（竞价分布，自动保留 30 天）
├─ data/sector-members.json   # 板块成分股缓存（可能不含全量）
├─ data/crash.log             # 未捕获异常 / SIGHUP 记录（运行时生成）
├─ logs/                      # 服务日志：server.log + server.log.1~3（gitignored，只留 .gitkeep）
├─ docs/
│  ├─ 改造方案-安全加固与存储改造.md # 安全加固 / SQLite 存储改造方案（2026-11-15）
│  └─ screenshots/            # README 里的预览图（16 张现用 + archive/ 3 张过期版本）
├─ 启动.bat                    # Windows 一键启动
├─ tools/deploy-nas.mjs        # 命令行推送代码到 NAS（与后台按钮同一引擎；tools/ 在 .gitignore）
├─ tools/deploy-imac.mjs       # 命令行推送代码到 iMac（Docker：构镜像 + 切容器，同 nas 那套语义）
├─ tools/deploy.bat            # 双击版包装（调用上面的 .mjs）
├─ package.json
└─ README.md
```

### API 概览

| 路径 | 说明 |
| --- | --- |
| `GET /api/overview` | A 股/全球/期货/外汇快照、市场宽度、交易时段、全市场资金流 |
| `GET /api/source/status` | 各能力的当前数据源、健康度、冷却与回退顺序 |
| `POST /api/source/config` | 切换数据源：`{mode, strict, cap, provider, overrides, reset}` |
| `GET /api/source/probe?cap=quotes` | 主动探测各数据源可用性与耗时 |
| `GET /api/battle` | 作战总览：6 KPI、情绪温度、封板节奏、竞价分布、主线板块、异动 TOP、警报流 |
| `GET /api/sector-confirm` | 行业 + 概念 200 个板块 0–100 评分与确认状态 |
| `GET /api/sector/members?code=&name=&type=` | 展开板块成分股；全量接口限流时回退当日涨停成员 |
| `GET /api/sector/export?code=` | 导出通达信 `.blk` 文本（含市场前缀） |
| `GET /api/money-moves` | 四路资金快照、增量主力、加速倍率、距涨停、分级与标签 |
| `GET /api/ladder` | 连板天梯、炸板池、跌停池 |
| `GET /api/timeline` | 当日封板/回封/炸板/跌停事件时间轴（最多 120 条） |
| `GET /api/ten-day?dir=up\|down&force=1` | 十日异动扫描（约 180 只候选池，异步任务） |
| `GET /api/csi300-ratio?top=10` | 头部沪深300 ETF 规模合计 / 沪深300流通市值，含近半年曲线 |
| `GET /api/index-compare?days=250` | 五大指数近一年实际点位与区间涨跌（前端拆成五张独立卡片） |
| `GET /api/intraday?secid=1.000001&date=2026-10-30` | 指定交易日分时；自动回退 1/5/15/30/60 分钟，超范围返回日线摘要 |
| `GET /api/us` | 美股专题：纳指等指数、24H 最热美股、全美涨跌分布 |
| `GET /api/distribution?market=cn\|us` | A 股/美股 11 档涨跌分布 |
| `GET /api/sectors?type=industry\|concept` | 板块资金流 |
| `GET /api/rank?type=gain\|loss\|inflow\|outflow` | 个股榜单 |
| `GET /api/advice?risk=balanced` | 市场复盘与下一交易日策略 |
| `GET /api/stock?secid=1.600519` | 个股详情 + K 线 + 评分 |
| `GET /api/kline?secid=...&klt=101&limit=2600` | K 线 + 技术指标；日/周/月支持近 10 年，分时只返回最近交易日 |
| `GET /api/funds/stock-rank?type=zq&sort=month` | 债券型基金排行 |
| `GET /api/watchlist?secids=...` | 自选股批量评分 |
| `GET /api/portfolio` | 当前账号的自选股 / 自选基金 / 持仓（含 `rev`，供多端冲突检测） |
| `POST /api/portfolio` | 保存持仓：条目级合并 + 删除墓碑；可带 `baseRev`，过期提交返回 `conflict` 与服务器快照 |
| `GET /api/admin/portfolio/history?userId=&limit=` | 某账号最近的持仓写入快照（后台已不再展示，保留给排查/兼容） |
| `POST /api/admin/portfolio/restore` | 恢复到指定快照 `{userId, rev}`（先自动留一份当前快照） |
| `GET /api/admin/portfolio/deletions?userId=&pending=1` | 持仓删除历史：按被删的 TAB 汇总（TAB 名称 + 基金 / 份额 / 成本 / 建仓日，留档 365 天） |
| `POST /api/admin/portfolio/deletions/restore` | 按删除前的状态恢复该 TAB `{userId, id}`；保留建仓日、已有持仓跳过 |
| `GET /api/admin/portfolio/trash?userId=&all=1` | 持仓回收站：用户删掉的持仓（原份额 / 成本 / 建仓日 / 组合 + 删除时该 TAB 的持仓快照，留档 365 天） |
| `POST /api/admin/portfolio/trash/restore` | 按原值恢复 `{userId, ids: [...]}`；已重新持有的那只会跳过 |
| `POST /api/admin/portfolio/trash/restore-tab` | 按删除时的 TAB 快照整组恢复 `{userId, id}`；组合已删除会按原名称重建 |
| `POST /api/admin/portfolio/transfer` | 本机 ⇄ NAS 持仓互通 `{direction: push\|pull, userId, mode: merge\|replace, dryRun}`（超级管理员） |
| `GET /api/news?limit=40` | 财经快讯 + 情绪统计 |
| `GET /api/search?q=茅台` | 股票搜索 |
| `GET /api/flow?secid=1.000001` | 分时主力资金流 |
| `GET /api/funds/flow?type=inflow\|outflow&category=all` | ETF 主力资金流排行榜 |
| `GET /api/funds/search?q=510300` | 基金/ETF 搜索 |
| `GET /api/funds/watch?codes=510300,000001` | 自选基金批量报价/净值 |
| `GET /api/funds/detail?code=510300` | ETF K 线/资金流或场外基金净值历史 |
| `GET /api/funds/stock-rank?type=gp&sort=month` | 股票型/指数型/混合型基金排行 |
| `GET /api/funds/stock-detail?code=005825` | 基金估值、经理、规模、重仓股、净值历史、持仓变动 |
| `GET /api/funds/sector-flow` | 基金板块资金流：ETF 净流入、平均涨跌、股票基金表现 |
| `GET /api/funds/open-flow?category=all&limit=50` | 场外基金季报净申购/净赎回 TOP50 |
| `GET /api/funds/daily-proxy?limit=50` | 场外指数/ETF联接的目标 ETF 代理资金流 |
| `GET /api/funds/sectors?type=gp&sort=day` | 基金按板块归类并按板块涨跌幅排序 |
| `GET /api/funds/compare?codes=005825,000001` | 2–4 只基金对比 |
| `GET /api/funds/holdings-history?code=005825` | 近 8 个季度持仓变动 |
| `GET /api/funds/hot` | 热门基金推荐 |
| `GET /api/funds/warnings` | 避坑/风险提醒 |
| `GET /api/funds/distribution?scope=equity\|etf` | 基金涨跌分布（上涨/下跌/平盘家数、11 档、净值日） |
| `GET /api/funds/themes?type=equity` | 板块总览（基金主题：涨跌幅、连涨天数、代表 ETF） |
| `GET /api/funds/theme?sector=医药医疗&days=120` | 单个基金主题：当日分时、等权历史走势、组内 ETF/场外基金 |
| `GET /api/funds/board?tab=gain\|loss\|hot\|etf&type=all&limit=50` | 场外基金四个榜 + 关联板块 |
| `GET /api/funds/intraday-series?codes=...&index=1.000001` | 当日「我的组合 vs 上证」盘中估算序列（登录必需） |
| `GET /api/ui/config` | 界面模块显隐配置（公开只读） |
| `POST /api/admin/ui/config` | 保存基金子页显隐 `{fundModules}`（管理员） |
| `POST /api/portfolio/groups` | 多份持仓组合：`{action: create\|rename\|delete, id, name}` |
| `GET /api/admin/strategy` | 持仓策略快照：规则/口径/统计/回测/调参/**量化段 `quant`** |
| `POST /api/admin/strategy/quant/train` | 训练量化模型（重放历史 + walk-forward），需 `{confirm:true}` |
| `POST /api/admin/strategy/quant/config` | 量化开关 / 每周自动重训 / 训练窗口 `{enabled, autoTrain, days}` |
| `GET /api/alerts/all` | 云端预警中心：自选股 / 模拟盘持仓 / 基金三类预警的只读视图 |
| `GET/POST /api/fund-alerts` | 基金云端预警规则（`fundPct` / `fundProfitPct`），与自选股同一套模型 |
| `GET /api/portfolio/health?days=60` | 组合体检：集中度 / 两两相关性 / 最大回撤与归因 / 年化波动 |
| `GET /api/strategy/performance` | 我的策略表现：方向性命中率等聚合数字（不含持仓代码与金额） |
| `POST /api/screener/score` | 条件选股补算技术评分（一次最多 20 只，60 秒缓存） |
| `GET /api/admin/archive` | 每日快照归档状态（份数 / 最近一份 / 保留天数） |

---

## 6. 自定义

- **端口**：`node server.js --port=8091` 或设置环境变量 `PORT`。
- **绑定地址**：默认 `0.0.0.0`（局域网可访问，手机才能打开）；只给本机用请运行 `node server.js --host=127.0.0.1` 或设 `HOST=127.0.0.1`（v1.5 起默认值已改为 `0.0.0.0`）。
- **刷新频率 / 风险偏好 / 提示音 / 通知**：右上角设置面板，保存在浏览器本地。
- **板块清单更新**：删除 `data/boards.json` 后重启，服务会从东方财富板块资金页重新解析并生成。
- **关闭请求日志**：设置环境变量 `LOG_API=0`。
- **数据源**：右上角设置 →「行情数据源」，或直接编辑 `data/source-config.json` 后重启。

---

## 7. 常见问题

### 东方财富接口被限流 / 行情页返回 502 怎么办？

1. 打开右上角 ⚙ 设置 → 行情数据源，选择「自动容错」或「优先腾讯 / 优先新浪」；
2. 点击「重新检测」，确认腾讯、新浪是否可用；
3. 东方财富恢复后无需手动改回，自动模式会重新优先使用它；
4. ETF 资金流排行、场外基金净值没有替代源，需要等东方财富恢复。

**打不开页面？**
本项目不是 Windows 服务，命令行窗口、DSH 会话或后台进程结束后，8090 端口就会关闭。先双击 `启动.bat`；它会检测服务是否已运行并直接打开浏览器。也可以在命令行执行：

```bash
node server.js --open
```

如果提示端口被占用，说明服务已经在运行，直接访问 http://127.0.0.1:8090；需要换端口时使用 `node server.js --port=8091`。

**数据一直显示「加载中」？**
首次启动需要访问公开行情接口；请确认网络可以访问东方财富、新浪财经、腾讯财经。部分公司网络会拦截行情域名。

**策略分数为什么和昨天差很多？**
模型使用最近收盘数据、当日资金流和市场宽度，任何一项变化都会影响分数。它不是长期固定的评级。

**预警没有弹窗？**
需要在设置中授权浏览器通知；未授权时仍会在页面右下角显示提示。页面关闭后不会监控。

**可以拿它做自动交易吗？**
不可以。本项目不包含交易接口，也不提供任何收益承诺。仅用于行情观察和策略研究。

---

## 8. 免责声明

本项目为个人学习与研究工具，所有行情、资金流、新闻、评分、点位、概率和仓位建议均基于公开数据与固定规则生成，可能存在错误、延迟或缺失，不构成任何证券、期货、基金、外汇或贵金属的买卖建议。使用者应独立判断并自行承担全部投资风险。作者不对任何直接或间接损失承担责任。
