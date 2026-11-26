# 需求规格：个人日程待办管理 PWA

> **当前进度与交接说明（接手后端的开发者 / Agent 请先读这一段）**
>
> - **前端已完成**，位于 `frontend/`：纯静态文件，原生 JavaScript（ES Modules），无框架、无构建步骤。它严格按本文第六章的接口契约调用后端。
> - **本地开发服务器已完成**：`dev/server.mjs`（Node 18+，无依赖）。
>   - 默认模式：托管 `frontend/`，并在内存里模拟整个后端（数据存到 `dev/.mock-db.json`）。它实现了第六、七章的全部接口，可以当作后端的**参考实现**。
>   - 代理模式：`node dev/server.mjs --proxy http://127.0.0.1:8788`，把 `/api/*` 转发到 `wrangler dev`，用来联调真正的 Worker。
> - **后端已实现，待部署**。Worker 位于 `workers/`，建表脚本为 `schema.sql`，备份恢复脚本为 `scripts/restore.mjs`。部署与恢复步骤见 README，验收清单见第十二章。
> - 接手后端时**不要修改 `frontend/`**。如果发现契约有问题，先改本文档，再同时改前后端。
> - `demos/` 是早期的设计示例，不参与部署。

---

## 一、项目概述

开发一个**单用户**个人日程待办管理应用。用户通过手机浏览器以 PWA 形式访问，必须支持完整的离线使用。数据存储在 Cloudflare 边缘基础设施上，每日自动加密备份到 GitHub 私有仓库。

- 前端：已定为原生 JavaScript + IndexedDB + Service Worker，无构建步骤。
- 后端：Cloudflare Workers（建议 TypeScript）+ Cloudflare D1。

---

## 二、系统架构

```
┌─────────────────────────┐
│  手机浏览器 (PWA)        │
│  ├── Service Worker      │  ← 缓存静态资源，离线可用
│  ├── IndexedDB           │  ← 本地全量数据存储
│  └── 同步引擎            │  ← 检测到网络时自动同步
└──────────┬──────────────┘
           │ HTTPS（同一个自定义域名）
┌──────────▼──────────────┐
│  Cloudflare Workers API  │  ← 路由 https://<域名>/api/*
│  └── Cloudflare D1       │  ← SQLite，主数据库
│  └── Cron Trigger        │  ← 每日备份任务
└──────────┬──────────────┘
           │ GitHub API
┌──────────▼──────────────┐
│  GitHub 私有仓库         │  ← 加密压缩备份存档
└─────────────────────────┘
```

### 部署要求

- **前端静态资源**：部署到 Cloudflare Pages，构建命令留空，输出目录 `frontend`，绑定用户自有域名。
- **后端 API**：Cloudflare Workers，通过 **Workers Route** 挂在同一域名的 `/api/*` 下（例如 `example.com/api/*`）。前端只请求相对路径 `/api/...`，**同源，不需要 CORS**。
- **数据库**：Cloudflare D1，Worker 中的绑定名为 `DB`。
- **不使用用户自有服务器**，全部跑在 Cloudflare 免费额度内。

---

## 三、数据模型

**同步相关的通用约束**（适用于下列所有同步表）：

- 凡是需要同步的表都必须有 `updated_at`。任何修改（包括排序变化、改名）都要更新它，否则增量同步发现不了这次改动。
- 删除一律用软删除：设 `deleted = 1` 并更新 `updated_at`。这样删除也能通过增量同步传到其他设备；物理删除会让其他设备永远不知道这条记录没了。
- 有"自然键"的表（同一组字段只应对应一条记录）使用**确定性主键**：`id = UUIDv5(命名空间, 自然键拼成的字符串)`。两台设备离线时各自创建同一条记录，会得到相同的 `id`，联网后按 `updated_at` 合并成一条，不会出现重复。
  - 命名空间（前后端共用，写死）：`8a3f2c10-5d4e-4b6a-9f1e-7c2d3b4a5e6f`
  - 各表的自然键字符串见 3.3–3.6。
- 每张同步表另有 `server_seq` 列（INTEGER），由服务端写入，用作拉取游标（见 5.2），下文各表不再重复列出。客户端发来的 `server_seq` 一律忽略。
- 数据库对自然键另建 `UNIQUE` 索引作为兜底。服务端写入用 upsert：`INSERT … ON CONFLICT(id) DO UPDATE … WHERE excluded.updated_at > 表.updated_at`。
- 同步写入**不做外键检查**（离线时引用的记录可能还没到），外键只是逻辑引用。

同步表一共 6 张：`categories`、`task_templates`、`cycle_config`、`cycle_days`、`cycle_day_tasks`、`daily_records`。

### 3.1 任务模板 (`task_templates`)

定义"要做什么事"，是循环排班的基本单元。

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT (UUID) | 主键，随机 UUIDv4 |
| `title` | TEXT | 任务名称，必填，1–40 个字符 |
| `target_minutes` | INTEGER | 目标时长（分钟），必填，1–1440 |
| `category` | TEXT | 分类名称（对应 `categories.name`），可为 `null` |
| `priority` | INTEGER | 优先级，1（最高）到 4（最低），默认 2 |
| `note` | TEXT | 备注，可为 `null`，最长 500 个字符 |
| `created_at` | INTEGER | 创建时间，Unix 时间戳（毫秒） |
| `updated_at` | INTEGER | 最后修改时间，Unix 时间戳（毫秒） |
| `deleted` | INTEGER | 软删除标记，0=正常，1=已删除 |

### 3.2 循环排班 (`cycle_config`)

定义"哪天做哪些任务"的循环模式。

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT | 主键。全库只有一条，固定为 `default` |
| `cycle_length` | INTEGER | 循环天数，1–60 |
| `start_date` | TEXT | 循环起始日期，格式 `YYYY-MM-DD`，用于计算今天是循环的第几天 |
| `updated_at` | INTEGER | Unix 时间戳（毫秒） |

- 客户端在**第一次完整同步之后**，如果仍然没有这条记录，会创建默认值：`cycle_length = 7`，`start_date = 今天`。两台设备同时首次使用时各自创建，按 `updated_at` 合并。

### 3.3 循环日任务分配 (`cycle_day_tasks`)

将任务模板分配到循环的第 N 天。

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT (UUID) | 主键，`UUIDv5(命名空间, "{cycle_config_id}:{day_index}:{task_template_id}")` |
| `cycle_config_id` | TEXT | 固定为 `default` |
| `day_index` | INTEGER | 第几天，从 0 开始，范围 `[0, cycle_length - 1]`（服务端只校验 0–59） |
| `task_template_id` | TEXT | 逻辑外键 → `task_templates.id` |
| `sort_order` | INTEGER | 该天内的排序权重，升序 |
| `updated_at` | INTEGER | Unix 时间戳（毫秒）；分配、移除、调整排序都要更新 |
| `deleted` | INTEGER | 软删除标记，0=正常，1=已移除 |

- `(cycle_config_id, day_index, task_template_id)` 唯一。
- 从某天移除任务 = 软删除；之后再次把同一任务排进同一天时，沿用同一个 `id`，把 `deleted` 改回 0。
- 拖拽调整顺序时，只更新顺序真正发生变化的那几条的 `sort_order` 和 `updated_at`。

### 3.4 每日完成记录 (`daily_records`)

记录每一天每个任务的实际完成情况。

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT (UUID) | 主键，`UUIDv5(命名空间, "{date}:{task_template_id}")` |
| `date` | TEXT | 日期，格式 `YYYY-MM-DD`（`Asia/Shanghai`） |
| `task_template_id` | TEXT | 逻辑外键 → `task_templates.id` |
| `target_minutes_snapshot` | INTEGER | 目标时长快照（分钟），1–1440，规则见下方"目标时长快照" |
| `completed_minutes` | INTEGER | 实际完成的分钟数，范围 `[0, target_minutes_snapshot × 10]`，允许超过目标（超额） |
| `updated_at` | INTEGER | Unix 时间戳（毫秒） |
| `locked` | INTEGER | 锁定标记，0=可编辑，1=已锁定。由服务端维护，见下方"锁定规则" |

- 没有记录 = 当天这个任务还没动过（视为 0 分钟）。只有用户第一次改分钟数时才创建记录。
- **唯一性**：`(date, task_template_id)` 唯一。两台设备离线时都记录了同一天同一任务，会生成同一个 `id`，联网后按 `updated_at` 大者胜出，**后写的整条覆盖先写的，分钟数不累加**。

**锁定规则**：

- 距离该记录所属日期的 `00:00:00`（`Asia/Shanghai`）超过 48 小时后，记录不可再修改。
- 服务端在同步写入时按**服务端当前时间**判断，已锁定日期的任何写入（包括新建）都拒绝，原因为 `locked`。
- 客户端自己按日期计算是否锁定（不依赖 `locked` 字段），锁定的日期在界面上只读。
- `locked` 字段由每日 Cron 统一把超过 48 小时的记录置为 1。这次批量更新**不改 `updated_at`、不改 `server_seq`**（它不是用户修改，不需要同步）。

**目标时长快照**：

- 某天某任务的记录**首次创建**时，把模板当时的 `target_minutes` 复制到 `target_minutes_snapshot`。
- 修改模板的 `target_minutes` 时：**今天**（`Asia/Shanghai`）已存在的记录同步更新快照，让今天的目标随之改变；**昨天及更早**的记录快照保持不变，历史的完成状态因此不受影响。
- 更新快照时，如果 `completed_minutes` 超过新快照的 10 倍，客户端把它截到新上限，保证记录始终满足范围约束。
- 今日视图和历史查询中，有记录的任务一律使用快照值；当天还没有记录的任务使用模板当前值。

**完成与超额规则**（以下"目标"均指 `target_minutes_snapshot`）：

- `completed_minutes >= 目标` 视为"已完成"。
- `completed_minutes > 目标` 时，超出部分为"超额"，正常记录、正常同步。
- 上限为 `目标 × 10`，用于防止误操作。前端拖动到上限即停止；服务端越界拒绝，原因为 `out_of_range`。

### 3.5 循环日 (`cycle_days`)

给循环中的每一天起名字（如"上肢日""下肢日""有氧日"）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT (UUID) | 主键，`UUIDv5(命名空间, "{cycle_config_id}:{day_index}")` |
| `cycle_config_id` | TEXT | 固定为 `default` |
| `day_index` | INTEGER | 第几天，从 0 开始；与 `cycle_config_id` 组合唯一 |
| `name` | TEXT | 这一天的名称，可为空字符串，最长 12 个字符；为空时界面显示 `D{N}`（N = `day_index + 1`） |
| `updated_at` | INTEGER | Unix 时间戳（毫秒） |
| `deleted` | INTEGER | 软删除标记，0=正常，1=已删除 |

- 按需创建：某一天没有对应记录即视为"未命名"。
- 缩短 `cycle_length` 时，`day_index` 超出新范围的天，其名称与任务分配一并软删除；界面会二次确认，并说明会丢掉哪几天的排班。

### 3.6 分类 (`categories`)

用户自定义的分类标签。

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT (UUID) | 主键，`UUIDv5(命名空间, "category:{name}")` |
| `name` | TEXT | 分类名称，1–20 个字符 |
| `sort_order` | INTEGER | 显示顺序，升序 |
| `updated_at` | INTEGER | Unix 时间戳（毫秒） |
| `deleted` | INTEGER | 软删除标记 |

- 模板通过 `task_templates.category` 保存分类**名称**。
- 改名 = 软删除旧分类 + 新建新名称的分类 + 把使用旧名称的模板改成新名称。
- 删除分类 = 软删除，并把使用它的模板的 `category` 改为 `null`。

---

## 四、功能需求

交互与视觉参考 `demos/demo2-ink.html`（墨线仪表风：黑白 + 一个信号橙，数字用等宽字体）。

### 4.1 今日视图（首页）

- 根据 `cycle_config` 计算今天是循环的第几天（`(today - start_date) mod cycle_length`，结果取非负），列出今天应做的所有任务。
- 顶部显示日期、循环日的序号和名称（如 `D7 全身日`），未命名时只显示序号。
- 本节中的"目标时长"：有记录时取 `target_minutes_snapshot`，没有记录时取模板当前的 `target_minutes`。
- 每个任务显示：
  - 任务名称
  - 分类标签（如有）
  - 优先级标识
  - 目标时长（如 `45MIN`）
  - 已完成分钟数 / 目标分钟数（如 `35/45`）；有超额时额外显示超额分钟数（如 `+20`）
- **进度输入：整行拖动**
  - 每个任务行本身就是进度条，背景按 `completed_minutes / target_minutes` 从左向右填充。用户在该行上左右拖动来记录分钟数，步进 1 分钟。
  - **相对拖动**：手指移动的距离换算成分钟增减，整行宽度对应一个 `target_minutes`；单击不改变数值。这样拉满后仍可继续拖动，进入超额。
  - **到达目标时停顿**：数值到达 `target_minutes` 时，在约 18px 的拖动距离内保持不变，让用户明确感到"拉满了"，避免误拖成超额；支持的设备上触发一次短振动（`navigator.vibrate`）。
  - **超额**：越过停顿后继续往右拖，超出部分用信号橙从行首重新填充（填满一整行即表示超额达到 1 倍目标，此后颜色保持填满，数字继续增加），并显示 `+N`。往左拖可回退，最低到 0，最高到 `target_minutes × 10`。
  - 横向移动不足约 6px 不视为拖动，保证上下滑动页面时不误触。
  - 达到目标（含超额）时，该行整行反色并带勾。
  - 键盘可操作：获得焦点后方向键 ±1 分钟，Shift + 方向键 ±5 分钟。
- **顶部汇总**：
  - 全天分布条：按各任务目标时长比例分段，每段显示该任务的完成比例；有超额的任务额外以信号橙标出。
  - 完成率 = `Σ min(completed_minutes, 目标) / Σ 目标`，封顶 100%。某个任务的超额**不抵扣**其他任务的未完成部分。
  - 超额分钟数 = `Σ max(completed_minutes − 目标, 0)`，单独显示。
  - 已完成项数 / 总项数。
- 可按分类筛选。
- 任务按 `priority` 升序（高优先在前），同优先级按 `sort_order` 升序排列。
- 备注点击可展开查看。
- 空状态：没有任何模板时引导去"模板"页新建；当天没有安排时引导去"排班"页。

### 4.2 历史查询

- 用户可选择日期（不能选未来）查看该天的任务完成情况；页面上有一条 7 天的周条，可前后翻周，每格显示当天完成率。
- 显示内容与今日视图相同（含超额显示、循环日名称），目标时长取记录的快照值。
- 某一天显示的任务 = 按**当前**排班算出的当天任务 ∪ 当天已有记录的任务（即使它后来被移出排班或模板已删除，记录仍然显示）。早于循环起始日期的日子不套用排班，只显示已有记录。
- **超过 48 小时的日期只读**，任务行不可拖动，UI 上明确标识为"已锁定"。48 小时内的历史记录仍可修改，并显示剩余可改时间。

### 4.3 循环排班管理

- 用户可设置循环天数（`cycle_length`，1–60）和起始日期。
- 用户可给每一天命名（见 3.5），名称为空时显示 `D{N}`。
- 对循环中的每一天，用户可添加、移除任务模板，调整排序。
- 界面形式：**排班矩阵**
  - 行 = 任务模板，按分类分组；列 = 循环的每一天。
  - 格子表示该模板是否排入当天，格中数字是它在当天的顺序。点格子即分配或取消，新分配的排到当天末尾。
  - 列头显示 `D{N}` 和竖排的天名称（中文竖排，超过约 4 个字截断）；今天所在列带标记。
  - 底部合计行显示每天的总目标分钟数。
  - 点列头选中某一天，矩阵下方显示该天的任务列表：可在此改名（显示完整名称）、拖拽调整顺序、移除任务。
- **格子很多时**（模板多或循环天数长）：
  - 矩阵放在固定高度（约屏幕高度 60%）的容器里，可上下左右滚动。表头行（天）、首列（模板名）和底部合计行固定不动，滚到哪里都能对上行和列。
  - 提供"全部 / 只看已排入"切换；只看已排入时，隐藏没有被任何一天使用的模板。
  - 模板名过长时截断显示。

### 4.4 任务模板管理

- 增删改任务模板（名称、目标时长、分类、优先级、备注），在底部弹出的表单里编辑。
- 删除为软删除（设 `deleted = 1`），已被循环引用的模板删除后，从循环中自动移除（把对应的 `cycle_day_tasks` 记录一并软删除）。已有的每日记录保留。

### 4.5 分类管理

- 用户可新建、改名、删除分类（规则见 3.6）。
- 分类用于任务模板的归类、排班矩阵的分组和今日视图的筛选。

### 4.6 账户与同步状态

- 顶栏右侧常驻同步状态：已同步（显示时间）/ 同步中 / 离线 · N 条待同步 / 同步失败 / 未登录。点击立即同步（未登录时打开登录）。
- 模板页底部有账户区：上次同步时间、待同步条数、立即同步、退出登录。
- 退出登录只清除本机的登录凭证，不清除本地数据。

---

## 五、离线与同步

### 5.1 离线能力

- PWA 通过 Service Worker 缓存全部静态资源（HTML、CSS、JS、图标），断网状态下打开应用与在线体验一致。
- 界面只使用系统字体，不加载任何网络字体（Google Fonts 在中国大陆不可用，会拖慢首屏）。
- 所有数据在 IndexedDB 中保留完整副本，断网时增删改全部写入 IndexedDB。启动时先从 IndexedDB 渲染，再在后台同步。

### 5.2 同步策略

- **触发时机**：
  1. 应用启动时，若有网络，立即同步。
  2. 任何数据变更（任务行拖动、任务编辑、循环配置修改）后约 0.8 秒内同步。拖动过程中只改内存，松手后才写 IndexedDB 并触发同步，不要每移动一分钟就发一次请求。
  3. 网络从离线恢复到在线时（监听 `online` 事件），立即同步所有离线期间的积压变更。
  4. 应用回到前台时（`visibilitychange`），以及在前台时每 5 分钟，拉取一次其他设备的改动。
  5. 连不上服务器时按离线处理，30 秒后自动重试。
- **同步方向**：双向。本地变更推送到服务端，服务端变更拉取到本地。
- **冲突解决**：单用户场景，采用 **`updated_at` 大者胜出**（last-write-wins）。`updated_at` 相同时保留服务端已有版本。客户端写本地时保证同一条记录的新 `updated_at` 严格大于旧值。
- **删除的同步**：删除就是一次 `deleted = 1` 的普通修改，随增量同步传播。
- **同步粒度**：增量同步，每次只传有变化的记录，不传全量。
  - **推送**（本地 → 服务端）：客户端在本地给每条改过的记录打"待推送"标记（IndexedDB 的 `outbox`），推送成功后清除。不能用 `updated_at` 来挑选要推送的记录。
  - **拉取**（服务端 → 本地）：用**服务端序号** `server_seq` 作为游标，**不能用 `updated_at`**。原因：`updated_at` 由客户端写入。设备 B 离线时 10:00 改的数据，12:00 才传上服务端；设备 A 若上次在 11:00 同步过，按"`updated_at` > 11:00"去拉，就会永远漏掉这条。
  - 做法：服务端在每次写入成功时给该记录赋一个**全局严格递增**（跨所有表唯一）的 `server_seq`。客户端保存拿到过的最大 `server_seq` 作为游标，下次只拉 `server_seq` 大于游标的记录。
  - `updated_at` 只用来判断冲突时谁胜出，不用来决定同步哪些记录。
- **客户端合并规则**（前端已实现，后端无需关心，列出供核对）：
  - 收到服务端的一条记录时：如果本地这条记录还在待推送、且本地 `updated_at` 更大，保留本地版本（下次再推）；否则用服务端版本覆盖本地。
  - 推送结果为 `rejected` 的记录：只处理仍与发出时属于同一次编辑的待推送项。此时用服务端版本覆盖，服务端没有这条记录时删除本地行。新编辑保留在待推送队列。
  - 推送结果为 `applied` / `ignored` 的记录：如果本地这条在发送后没有再改，清除待推送标记。

### 5.3 Service Worker 策略

- 静态资源：安装时预缓存，之后 Cache-First。资源更新靠修改 `frontend/sw.js` 里的 `VERSION` 常量（每次发布前端都要改）。
- 页面导航：返回缓存的 `index.html`（单页应用）。
- `/api/*`：Service Worker 不拦截，直接走网络；请求失败时由应用自己回退到 IndexedDB 中的数据。

---

## 六、接口契约（前后端必须严格一致）

- 基础路径 `/api`，请求和响应都是 `application/json; charset=utf-8`。
- 除 `/api/health` 和 `/api/auth/*` 外，所有接口都需要 `Authorization: Bearer <token>`。
- 时间戳一律为 Unix 毫秒整数（JWT 内部的 `iat`/`exp` 按 JWT 惯例用秒）。
- 出错时统一返回：

```json
{ "error": { "code": "invalid_password", "message": "账号或密码错误" } }
```

| HTTP 状态 | `code` | 场景 |
|---|---|---|
| 400 | `bad_request` | 请求体不是合法 JSON，或缺少必填字段 |
| 400 | `weak_password` | 设置密码时长度不在 8–128 之间 |
| 401 | `unauthorized` | 没有 token、token 无效或过期（前端收到后清除 token 并显示登录页） |
| 401 | `invalid_password` | 登录账号或密码错误 |
| 403 | `invalid_setup_code` | 设置密码时初始化口令错误 |
| 404 | `not_found` | 接口不存在 |
| 409 | `already_initialized` | 已经设置过密码，又调用设置接口 |
| 409 | `not_initialized` | 还没设置密码就调用登录接口 |
| 409 | `sync_reset_required` | 同步请求的数据库标识缺失或已过期，`error.generation` 返回当前标识 |
| 429 | `too_many_attempts` | 登录失败次数过多，`error` 对象里额外带 `retry_after`（秒），如 `{ "error": { "code": "too_many_attempts", "message": "…", "retry_after": 840 } }` |
| 500 | `internal` | 其他服务端错误 |

### 6.1 `GET /api/health`

响应 `200`：`{ "ok": true, "time": 1764163800123 }`

### 6.2 `GET /api/auth/status`

响应 `200`：

```json
{ "initialized": false, "setup_code_required": true }
```

- `initialized`：是否已经设置过账户凭证。
- `setup_code_required`：正式 Worker 初始化时要求填写部署环境中的 `SETUP_CODE`。模拟后端按本地配置显示。

### 6.3 `POST /api/auth/setup`

请求：`{ "username": "自选账号", "password": "至少8位", "setup_code": "部署时配置的口令，可选" }`

- 已初始化 → `409 already_initialized`。
- Worker 缺少 `SETUP_CODE` → `503 setup_unavailable`。已配置但请求口令不匹配 → `403 invalid_setup_code`。
- 账号和密码必填。账号去掉首尾空白后须为 1–64 个输入字符，不含换行或控制字符。缺失或格式不符 → `400 bad_request`。
- 密码长度不在 8–128 → `400 weak_password`。
- 成功 → `201`：`{ "token": "<JWT>", "expires_at": 1766755800000 }`

### 6.4 `POST /api/auth/login`

请求：`{ "username": "自选账号", "password": "..." }`

- 成功 → `200`：`{ "token": "<JWT>", "expires_at": 1766755800000 }`
- 账号和密码必填。账号沿用第 6.3 节的格式，区分大小写。
- 账号或密码错误 → `401 invalid_password`，提示统一为“账号或密码错误”。
- 同一请求来源 15 分钟内连续失败 5 次后，从该来源的下一次登录起锁定 15 分钟，返回 `429 too_many_attempts` 并带 `retry_after`。成功登录清零当前来源的计数。IPv6 按 /64 分组，其他来源的登录可独立验证。
- 尚未初始化 → `409 not_initialized`。

### 6.5 `POST /api/sync`

请求：

```json
{
  "generation": "1485713da37d4dc9a239b5362caf13478",
  "cursor": 0,
  "changes": [
    { "table": "daily_records", "row": { "id": "…", "date": "2026-11-26", "task_template_id": "…", "target_minutes_snapshot": 45, "completed_minutes": 65, "updated_at": 1764163800000, "locked": 0 } }
  ]
}
```

- `generation`：客户端已确认的数据库标识。首次为 `null`。缺失或与当前标识不同则返回 `409 sync_reset_required`，`error.generation` 带当前标识，整批不写入。
- `cursor`：同一数据库标识下客户端拿到过的最大 `server_seq`，首次为 0。
- `changes`：最多 500 条。客户端按表的顺序发送：`categories`、`task_templates`、`cycle_config`、`cycle_days`、`cycle_day_tasks`、`daily_records`。
- `row` 包含该表除 `server_seq` 外的全部字段（字段名与第三章一致）。`daily_records.locked` 由客户端原样带上，服务端忽略它的值。

响应 `200`：

```json
{
  "generation": "1485713da37d4dc9a239b5362caf13478",
  "results": [
    { "table": "daily_records", "id": "…", "status": "applied", "reason": null }
  ],
  "server_changes": [
    { "table": "daily_records", "row": { "id": "…", "…": "…", "server_seq": 42 } }
  ],
  "cursor": 42,
  "has_more": false,
  "server_time": 1764163800123
}
```

- `results`：与 `changes` **一一对应、顺序相同**。`status` 取值：
  - `applied`：已写入，分配了新的 `server_seq`；
  - `ignored`：服务端已有的版本 `updated_at` 大于或等于这条，没有写入；
  - `rejected`：校验失败，没有写入，`reason` 为 `locked` / `out_of_range` / `invalid`。
- `server_changes`：
  1. 所有 `server_seq > cursor` 的记录（所有表合在一起，按 `server_seq` 升序，**每次最多 1000 条**）。本次刚 `applied` 的记录自然包含在内。
  2. **另外**，对每条 `ignored` 或 `rejected` 的变更，如果服务端存在这条记录，必须把服务端当前版本也放进来（即使它的 `server_seq <= cursor`），客户端靠它纠正本地数据。
  - 每条 `row` 包含该表全部字段，含 `server_seq`。
- `cursor`：第 1 部分记录里最大的 `server_seq`；第 1 部分为空时原样返回请求的 `cursor`。
- `has_more`：第 1 部分因为 1000 条上限被截断时为 `true`，客户端会带新的 `cursor` 和空的 `changes` 继续请求。
- 同一个请求里先处理全部 `changes`，再查询 `server_changes`。

**服务端校验规则**（不满足即 `rejected` + `invalid`，除非另有说明）：

| 表 | 规则 |
|---|---|
| 全部 | `table` 是 6 张同步表之一；`id` 为 1–64 个字符，只含字母、数字、`-`；`updated_at` 为整数，且不晚于服务端时间 + 24 小时；有 `deleted` 的表取值只能是 0 或 1 |
| `categories` | `name` 1–20 个字符；`sort_order` 为整数 |
| `task_templates` | `title` 1–40 个字符；`target_minutes` 1–1440；`priority` 1–4；`category` 为 `null` 或 1–20 个字符；`note` 为 `null` 或不超过 500 个字符；`created_at` 为整数 |
| `cycle_config` | `id` 必须为 `default`；`cycle_length` 1–60；`start_date` 为合法的 `YYYY-MM-DD` |
| `cycle_days` | `cycle_config_id` 为 `default`；`day_index` 0–59；`name` 为字符串，不超过 12 个字符 |
| `cycle_day_tasks` | `cycle_config_id` 为 `default`；`day_index` 0–59；`sort_order` 为整数；`task_template_id` 非空 |
| `daily_records` | `date` 为合法的 `YYYY-MM-DD`；`target_minutes_snapshot` 1–1440；`completed_minutes` 为整数，否则 `invalid`；按服务端时间该日期已锁定 → `locked`；`completed_minutes` 不在 `[0, target_minutes_snapshot × 10]` → `out_of_range` |

- 自然键冲突（`id` 不同但自然键相同，撞上 `UNIQUE` 索引）→ `rejected` + `invalid`。
- 一条变更被拒绝不影响同一请求里的其他变更。

---

## 七、认证

- 单用户应用，使用**账号和密码认证**。用户在首次访问时自行设置账号和密码。
- 从只有密码的旧版本升级或恢复后，输入原有密码并指定账号。密码验证通过后，服务端保存这次指定的账号。
- **密码哈希用 PBKDF2-SHA256**（Workers 自带的 WebCrypto），随机 16 字节盐，迭代 100000 次（Workers 允许的上限），存成 `pbkdf2$100000$<盐 base64>$<哈希 base64>`。
  - 原需求写的是 bcrypt 或 argon2。它们在 Workers 里只能用纯 JS 实现，很可能超出免费版每次请求 10ms 的 CPU 时间限制，所以改用原生的 PBKDF2。
  - 如果实测 100000 次在免费版上仍然超时，可以降低迭代次数（不低于 50000），并靠登录限速兜底；迭代次数写在哈希字符串里，前后可以兼容。
  - 比较哈希时使用恒定时间比较。
- **首次设置的防抢注**：Worker 只在已配置 `SETUP_CODE` 且请求提供匹配口令时初始化账号。已经初始化后可用账号和密码登录。
- 登录后服务端签发 JWT：HS256，密钥为 `JWT_SECRET`，载荷包含 `sub`、`iat`、`exp` 和服务端计算的会话标识 `session`。会话标识由密码哈希与数据库标识计算，密码重置或数据库恢复会废止旧会话。
- JWT 有效期 30 天，过期需重新登录。客户端存储在 `localStorage`，后续请求通过 `Authorization: Bearer <token>` 认证。
- 所有接口（除 `/api/health`、`/api/auth/*` 外）必须验证 JWT 的签名、有效期和当前账户对应的会话标识。
- 忘记密码：用 `wrangler d1 execute` 删除存账户凭证的那一行和登录限速状态，再从前端重新设置账号和密码（见 README）。

---

## 八、每日 GitHub 备份

### 8.1 触发

- 通过 Cloudflare Workers **Cron Trigger** 触发，每日 UTC 时间 19:00（即北京时间凌晨 03:00）执行一次（`0 19 * * *`）。
- 同一个 Cron 里顺便执行 3.4 的锁定字段批量更新。

### 8.2 流程

1. 从 D1 导出全部表（包括存密码哈希的表）的全量数据，序列化为 JSON：`{ "version": 3, "exported_at": <毫秒>, "tables": { "<表名>": [ {行}, … ] } }`。第三版记录同步标识和按来源限速的数据结构，恢复脚本兼容第一版和第二版。
2. 用 gzip 压缩（`CompressionStream('gzip')`）。
3. 用 **AES-256-GCM** 加密压缩后的数据。
   - 原需求写的是"先加密再压缩"，但加密后的数据几乎压缩不了，所以改为先压缩再加密，正好和文件名 `.json.gz.enc` 的顺序一致。
   - 密钥：`PBKDF2-SHA256(BACKUP_PASSWORD, 随机 16 字节盐, 100000 次)` 派生出 256 位密钥。`BACKUP_PASSWORD` 来自 Workers Secret。用户可以把同一个值保存在 U 盘上的单行 UTF-8 文件里，恢复时使用与该份备份对应的值。
   - 文件格式（二进制）：`"SCHBK1"`（6 字节 ASCII 魔数）+ 盐（16 字节）+ IV（12 字节）+ 密文（末尾含 16 字节 GCM 认证标签）。
4. 校验目标仓库为私有后，通过 GitHub Contents API（`PUT /repos/{owner}/{repo}/contents/{path}`，Personal Access Token 存在 Workers Secret `GITHUB_TOKEN`）把文件 commit 到指定私有仓库。同一天重跑时，先取已有文件的 `sha` 再覆盖。
5. 文件路径：`backups/YYYY-MM-DD.json.gz.enc`（日期为北京时间）。
6. Commit message：`backup: YYYY-MM-DD`。
7. 失败时在 Worker 日志里输出错误；不需要重试机制。

### 8.3 备份保留

- 不自动删除历史备份，GitHub 仓库自然积累。

### 8.4 恢复

- 本地 Node 脚本 `scripts/restore.mjs` 解密、解压 `.json.gz.enc` 文件并生成 `restore.sql`（先清空各表再插入）。可交互输入备份密码，也可用 `--key-file` 读取 U 盘的密钥文件。
- README 写清完整步骤：下载备份文件 → 运行脚本 → `wrangler d1 execute <数据库名> --remote --file restore.sql`。
- 每次执行恢复 SQL 都会生成新的同步标识，并使旧会话失效。用户重新登录后客户端会自动重置游标并全量同步。恢复前待同步的数据归档在本机，可从模板页账户区下载。

---

## 九、非功能需求

### 9.1 PWA 要求

- 提供 `manifest.json`，包含应用名称、图标（192x192、512x512，另有 maskable 版本）、`display: standalone`、`theme_color`、`background_color`。（前端已完成）
- 支持 iOS Safari 和 Android Chrome 的"添加到主屏幕"。（前端已完成）

### 9.2 性能

- 首次加载（含缓存）< 3 秒（3G 网络）。
- 离线启动 < 1 秒。
- 同步操作不阻塞 UI，后台异步执行。
- `/api/sync` 单次请求在 D1 上应使用批量语句（`DB.batch`），避免逐条往返。

### 9.3 时区

- 所有日期计算基于用户本地时区 `Asia/Shanghai` (UTC+8)，前后端一致（服务端判断锁定、备份文件名都按北京时间）。
- 服务端存储和传输使用 Unix 时间戳（毫秒），客户端负责时区转换显示。

### 9.4 UI/UX

- **移动优先**设计，主要使用场景是手机竖屏。
- 界面简洁，不要花哨动画，操作响应迅速。
- 支持亮色/暗色模式，跟随系统设置。
- 中文界面。

---

## 十、部署所需配置项

用户部署时需提供以下信息（通过 Cloudflare Dashboard 或 `wrangler` CLI 配置）：

| 配置项 | 存储位置 | 说明 |
|---|---|---|
| 自定义域名 | Cloudflare Pages 自定义域名 + Workers Route `<域名>/api/*` | 用户自有域名，前后端同源 |
| `DB` | Workers D1 绑定 | D1 数据库 |
| `JWT_SECRET` | Workers Secret | JWT 签名密钥（至少 32 个随机字符） |
| `BACKUP_PASSWORD` | Workers Secret | 备份加密密码 |
| `GITHUB_TOKEN` | Workers Secret | GitHub Personal Access Token（细粒度 token 只需目标仓库的 Contents 读写权限；经典 token 需 `repo`） |
| `GITHUB_REPO` | Workers 环境变量 | 目标仓库，格式 `owner/repo` |
| `SETUP_CODE` | Workers Secret（首次初始化必填） | 首次设置密码时需要提交的口令 |

---

## 十一、目录结构

```
project-root/
├── frontend/                 # 【已完成】前端 PWA，Cloudflare Pages 输出目录
│   ├── index.html
│   ├── manifest.json
│   ├── sw.js                 # Service Worker（发布时改 VERSION）
│   ├── _headers              # Cloudflare Pages 响应头
│   ├── css/app.css
│   ├── icons/
│   └── js/                   # config / time / uuid / db / api / sync / domain / ui
├── dev/
│   ├── server.mjs            # 【已完成】本地开发服务器 + 模拟后端（参考实现）
│   └── make-icons.mjs        # 生成 PNG 图标的脚本
├── docs/spec.md              # 本文档
├── demos/                    # 设计示例，不部署
├── workers/                  # 【已实现】Cloudflare Worker
│   ├── src/
│   │   ├── index.ts          # 路由
│   │   ├── auth.ts           # 密码哈希、JWT、登录限速
│   │   ├── sync.ts           # /api/sync
│   │   ├── backup.ts         # 备份 + 锁定字段更新
│   │   └── db.ts
│   └── wrangler.toml         # D1 绑定、Cron、Route
├── scripts/
│   └── restore.mjs           # 【已实现】备份恢复脚本
├── schema.sql                # 【已实现】D1 建表（含 server_seq、UNIQUE 索引、按 server_seq 的索引）
└── README.md                 # 部署与恢复说明
```

---

## 十二、后端验收清单

1. `schema.sql` 建出 6 张同步表 + 认证相关表 + 生成 `server_seq` 所需的结构；每张同步表有 `server_seq` 索引和自然键 `UNIQUE` 索引。
2. `wrangler dev` 跑起 Worker 后，`node dev/server.mjs --proxy http://127.0.0.1:<端口>` 打开前端，能完成：首次设置账号和密码 → 新建分类和模板 → 排班 → 今日拖动记录 → 刷新后数据仍在。
3. 用两个浏览器（或清除站点数据后重新登录）模拟两台设备：一边改的数据，另一边同步后能看到；两边离线改同一条记录，联网后以 `updated_at` 大的为准，且不产生重复记录。
4. 修改一条 3 天前的记录（可直接构造请求）返回 `rejected` + `locked`，并在 `server_changes` 中带回服务端当前版本。
5. `completed_minutes` 超过快照 10 倍返回 `rejected` + `out_of_range`。
6. 同一来源连续 5 次密码错误后，该来源下一次登录返回 `429`。其他来源使用正确凭证仍能登录。
7. 手动触发 Cron（`wrangler dev --test-scheduled` 后请求 `/cdn-cgi/local/scheduled`）能在 GitHub 仓库生成当天的备份文件，`scripts/restore.mjs` 能把它还原成 SQL。
8. 第六章所有字段名、状态码、错误码与本文档一致（可对照 `dev/server.mjs` 的模拟实现）。

---

## 十三、约束与边界

以下功能**不在范围内**，不要实现：

- 多用户、用户注册、权限管理
- 修改密码（忘记密码按第七章的手动流程处理）
- 日历视图
- 推送通知/提醒
- 任务时间段安排（只有时长，没有"几点到几点"）
- 与第三方日历同步（Google Calendar 等）
- 协作功能
- 桌面端适配（移动端能用即可，桌面端不需要专门优化）
