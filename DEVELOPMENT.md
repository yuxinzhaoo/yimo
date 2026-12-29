[← 返回首页](README.zh-CN.md) · [单机安装](LOCAL.md) · [记忆引擎 v2 设计](docs/memory-engine-v2.md)

# 开发和部署自己的 Yimo Web 服务

一套 Next.js 应用同时提供网页和 `/mcp`。Supabase 负责用户登录、OAuth 授权和 PostgreSQL 数据存储。部署后，助手连接你自己的站点地址加 `/mcp`。

## Web 本地开发

使用 Node.js 22，在仓库根目录运行以下命令。

```sh
npm ci
npm run dev
```

打开 [开发预览](http://localhost:3000)。未配置 Supabase 时，开发环境使用内存数据，刷新后重置。需要持久保存到本机时请使用 [SQLite 版](LOCAL.md)。

`npm test` 使用 PGlite 模拟数据库角色及 `auth.uid()`，并测试 MCP HTTP 路由。`npm run build` 生成生产包。

## 连接 Supabase

1. 创建专用 Supabase 项目。在 SQL Editor 中执行 [初始化 SQL](supabase/migrations/001_memories.sql) 一次。不要与其他使用相同 authenticated audience 的应用共享此项目。上线前依次执行 [002](supabase/migrations/002_yimo_source.sql)、[003 空间隔离](supabase/migrations/003_agent_spaces.sql)、[004 简历与助手初始化](supabase/migrations/004_profiles.sql)、[005 逐条确认](supabase/migrations/005_fact_review.sql) 和 [006 共享记忆](supabase/migrations/006_shared_memory.sql)，已执行的迁移跳过。升级前备份。003 生效后旧连接暂停访问，用户需在「连接助手」分配角色，并在编辑记忆时分配空间。
2. 复制 [环境变量模板](.env.local.example) 到 `.env.local`。填写项目 URL、Publishable Key 和实际站点根地址（无尾斜杠）。不要放入 service_role 或 secret key。改动后重启开发服务。
3. 在 Authentication 中启用 Email，配置 Site URL。允许登录回调到站点根路径及 /oauth/consent?authorization_id= 后接授权 ID 的路径，限制到自己的确切域名。登录使用一次性邮件链接，生产前配置 SMTP。
4. 启用 OAuth Server，Authorization Path 设置为 /oauth/consent，支持动态注册的客户端需要打开 Dynamic Client Registration。使用非对称 JWT 签名密钥。站点的 /.well-known/oauth-protected-resource/mcp 指向当前项目的 /auth/v1。MCP 要求含 client_id 的 Supabase OAuth access token，普通网页登录令牌不能调用此接口。
5. 在支持 HTTP OAuth 的客户端中添加站点地址加 /mcp。核对授权页面的客户端和回调地址后批准。在连接助手页复制手动或自动指令到客户端。调用时机由客户端控制。撤销授权后已签发的访问令牌可能在到期前继续有效。

## Vercel

本仓库的官方站点通过 GitHub 关联 Vercel。合并到 `main` 前先运行 `npm test` 和 `npm run build`。推送后在 Vercel Deployments 中核对提交号和生产部署状态。自行部署时请关联自己的仓库。

以本目录为项目根目录，选择 Next.js。设置上述三个环境变量，NEXT_PUBLIC_SITE_URL 使用实际 HTTPS 地址。配置 Supabase 登录和授权回调与该地址一致。云上不需要 SQLite、Python 或独立常驻进程。部署前排除 .env、data、.workbuddy、mcp.json 等本机文件。不要把生产项目连接到不可信预览分支。

上线验收需在两个独立浏览器会话中分别登录、授权、查询、写入、撤销，确认无法跨账号访问，测试邮件回调和客户端令牌刷新。当前未实现静态 API Key、密码登录或自动数据迁移。

## 管理员批量导入旧库

个人用户优先使用[网页 JSON 迁移](LOCAL.md#迁移与备份)。下面的 SQL 流程适用于管理员。

先备份 data/memory.db，在 Supabase Authentication 中核对接收人的用户 UUID。执行 python3 scripts/migrate.py 用户UUID，检查 data/import.sql 后用目标项目 SQL Editor 执行。脚本只读 SQLite，导入标题、内容和分类，时间和版本重新计算，重复执行相同 SQL 不覆盖已导入的记录。生成文件包含私人数据，请勿提交或分享。脚本拒绝覆盖已有文件。

## 代码结构

| 目录 | 职责 |
| --- | --- |
| `app/` | Next.js 路由、OAuth 与 HTTP 身份检查 |
| `apps/web/` | 两端共享的 Next.js 记忆库界面和本机 API 客户端 |
| `apps/cloud/` | 云端登录首页、配置和 Streamable HTTP 传输 |
| `apps/local/` | 本机 SQLite 接口、启动器和 STDIO 入口 |
| `packages/memory-core/` | 字段校验、查询参数、写入与版本控制接口 |
| `packages/mcp-server/` | 基础工具与云端初始化、持续抓取规则 |
| `packages/storage/` | PostgreSQL / Supabase 和 SQLite 适配器 |
| `packages/ui/` | 两套界面共用的 JSON 迁移逻辑 |

在 Node.js 22.13+ 下运行 `npm test`。本地测试使用独立的临时 SQLite 文件。修改共享代码后运行 `npm run build:local` 并重连本地助手。

## 同一套 Next.js 的两种构建

- `npm run build` 默认构建 Cloud 到 `.next`，通过 Supabase 认证。云端无法使用本机数据库接口。
- `npm run build:local` 在构建时设置 `YIMO_MODE=local`，将 Next.js standalone 运行目录写入 `dist/web`，并生成独立的 `dist/yimo.cjs` 启动器。不要在 Vercel 设置本地模式。
- `node dist/yimo.cjs ui` 只监听 `127.0.0.1:8765`，运行时可通过 `YIMO_DB` 指定本机文件。省略 `ui` 即可运行 STDIO，不会启动网页。两端数据库独立。
- 切换部署模式需要重新构建。离线分发说明见 [Local](LOCAL.md#离线安装)。


### 云端简历升级

先在测试库按序执行至 006，再升级生产库和应用。005 会禁止助手直接增改 memories，并替换导入接口，需同步发布新版服务。历史已生效数据不自动重审。要重新测试首次整理，请在「连接助手」打开首次导入并选择「重新允许导入」。重置不会清除已生效记忆和排除指纹。

每个助手每轮首次请求最多提交 8 条有效候选，个人和工作合计。get_onboarding 返回 remaining 和 completed_spaces，各空间按排序结果一次提交。只有本人可读取 fact_reviews 或逐条调用 decide_fact；待审内容不进入 memories。普通新增事实直接生效，冲突与敏感项待审。助手应发送 sensitive 标记，数据库用关键词补充检测。凭证禁止发送，常见格式由服务端额外拦截，关键词无法覆盖任意改写。云端 recall 使用关键词，空查询不返回记录。旧 profile_suggestions 仅保留对历史待审项的处理。SQLite 本地版也支持逐条确认。

## 共享记忆升级与验收

已执行 005 的云端库先备份，在测试库仅追加 006，验证后再对生产库执行同一迁移并发布应用。不要重复运行旧迁移。SQLite 在启动时升级本地表，升级前备份数据库。

- 两个助手在同一账号和空间复用 memory_key。旧记录没有键时按标题匹配。助手负责识别同义表述，服务端检查键、版本、权限与审核状态。不同键的近义内容仍可能重复。
- 用一个工作助手提交去除项目细节的 portable 新习惯。确认前个人助手查不到，在网页改存个人记忆后个人助手应能召回，工作助手不获得个人空间权限。
- 用另一个同空间助手复查同一主题。相同内容不应产生第二条，过期版本应被拒绝，未解决的冲突不覆盖原值。执行 npm test 验证 SQLite 和 PGlite，再执行 npm run build 和 npm run build:local。
- get_context 默认预算约 800 tokens，按字符估算。客户端决定是否主动调用。当前服务按授权范围读取后在内存排序，大型记忆库需要另行评估延迟和数据库检索方案。

## 007 主动迁移

先备份，在已执行 006 的测试库运行 [007](supabase/migrations/007_memory_migration.sql)，验证后再升级生产库并发布服务。仅新增 migrate_memories(jsonb) 和 agent_connections.last_migration，不重写已有记忆。SQLite 启动时自动升级。

- MCP import_memories 不传 mode 时沿用 onboarding，要求 space，每轮合计最多 8 条。显式 migration 不传 space，每批 1–20 条，来源是否耗尽由客户端判断。迁移不消耗首次额度。每次调用独立提交，失败的批次可重试。
- 两种模式共用 allow_import。是否由用户主动发起由助手按 Instructions 判断，服务器验证连接、导入开关、授权范围和批量上限。迁移只能进入本人审核队列。
- 仅在获授权范围比对已生效和待审正文。优先匹配已有主题，缺键时按标题。新主题在双权限下按 work./project./career. 等前缀和栏目分配，其余默认 personal。补充判断使用完整原文包含关系，不能保证语义去重。
- 每批返回 received、duplicates、blocked、queued、new、merge 和 conflict。网页展示最近一批，累计结果由助手汇总。关闭导入后请求应被拒绝。测试见 tests/review.test.ts、tests/engine.test.ts、tests/mcp.test.ts。

## 008 独立访问密钥

备份后在已执行 007 的测试库运行 [008](supabase/migrations/008_access_keys.sql)，验证后再升级生产库和发布应用。不需要增加 Vercel 环境变量。密钥只用于云端。浏览器授权仍走原来的 OAuth 路径。

- 仅登录的本人可创建密钥，数据库保存 SHA-256 摘要。独立连接删除后关联摘要级联删除。每次请求及每次操作均检查有效期和连接。
- assistant_key_call 仅供 anon 以密钥调用，固定允许的操作。通过验证后显式传入连接所属账号和助手 ID。OAuth 从原始 JWT 读取身份。两个入口共用禁止客户端直接执行的内部函数，均不修改数据库 JWT 参数。读取和删除显式限定账号、授权范围、来源和版本。不要记录 Authorization、RPC 参数或创建响应。
- 用 npm test 验证 PGlite 隔离与撤权。在 Supabase 测试库创建一把短期密钥，验证 get_onboarding、读取和撤销后返回 401，同时确认原 OAuth 仍可用。不要将真实密钥放入测试代码。

## MCP 跨域访问

仅 /mcp 和 /.well-known/oauth-protected-resource/mcp 使用 apps/cloud/cors.ts。允许站点自身和 app://today，缺少 Origin 的客户端照常鉴权。拒绝字符串 null 和未列出的来源。/mcp 支持 GET 探测、POST 和 OPTIONS，授权后的独立 GET 流仍返回 405。发现接口仅允许 GET 和 OPTIONS。跨域不携带 Cookie，认证仍需 Bearer。排查时查看 Vercel 的 Yimo connection 日志，区分 origin_denied、preflight_denied、auth_required 和 auth_failed。不要在日志中添加请求头、密钥或正文。
