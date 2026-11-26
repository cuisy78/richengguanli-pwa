# 日程管理 PWA

面向单人使用的日程计划和完成记录。可设置循环、按天安排任务、记录实际用时，离线更改在重新联网时同步。

- 前端是原生 HTML、CSS 和 JavaScript，支持安装为 PWA。
- Cloudflare Worker 提供账户、同步和定时备份接口，数据存于 D1。
- 定时任务将数据库快照加密后保存到部署者自己的 GitHub 私有仓库。

## 本地试用

安装 Node.js 22.12 或更新版本。在项目根目录执行以下命令，打开 [本地页面](http://127.0.0.1:8787) 后创建测试账号。

```sh
node dev/server.mjs
```

模拟服务器按需将本地试用数据存入 `dev/.mock-db.json`。

## 自行部署

每个实例使用独立的域名、数据库、账户和备份仓库。需要能在 Cloudflare 中管理 DNS 的域名或子域名。

1. 在 GitHub 创建自己的私有备份仓库，并创建首个提交。为该仓库创建具有 **Contents 读写**权限的细粒度 Token。 [GitHub Token 文档](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
2. 在 Cloudflare Pages 控制台创建 **Direct Upload** 项目，上传本项目的 `frontend/`，然后为 Pages 绑定自定义域名。按提示创建指向 Pages 的代理 CNAME 记录。 [Pages Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/) · [绑定域名](https://developers.cloudflare.com/pages/configuration/custom-domains/)
3. 在 `workers/` 安装工具并授权 Wrangler，创建你的 D1 数据库。

   ```sh
   cd workers
   npm ci
   npx wrangler login
   npx wrangler d1 create schedule-pwa
   ```

4. 在 `workers/` 把 `wrangler.toml` 复制为 `wrangler.production.toml`，填入 D1 名称和 ID，并把 `GITHUB_REPO` 填成你的 `owner/repo`。启用 Worker 的 `routes`，指向 Pages 域名下的 `/api/*`。 [Worker 路由配置](https://developers.cloudflare.com/workers/configuration/routing/routes/)
5. 在 `workers/.deploy.secrets.json` 写入四个字符串字段。`JWT_SECRET` 使用至少 32 个随机字符，`SETUP_CODE` 用于首次建账号，`GITHUB_TOKEN` 是私有备份仓库的 Token，`BACKUP_PASSWORD` 用于加密备份。把备份密钥另存到安全位置，恢复时需要原始值。 [Worker Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
6. 在 `workers/` 建表、检查并发布。

   ```sh
   npx wrangler d1 execute DB --remote --config wrangler.production.toml --file ../schema.sql
   npm run check
   npx wrangler deploy --dry-run --config wrangler.production.toml
   npx wrangler deploy --config wrangler.production.toml --secrets-file .deploy.secrets.json
   ```

7. 打开你的自定义域名，填写初始化口令并设置账号。验证同一域名下的 `/api/health` 正常返回，然后删除本机临时的密钥 JSON。每次修改前端并重新发布时，在 `frontend/sw.js` 中更新缓存版本。

已有 1.0 数据库时，先备份，再按 [需求规格](docs/spec.md) 使用 `scripts/upgrade-production-1.1.sql` 升级。更早的数据库如果缺少账户名字段，先执行 `scripts/upgrade-owner-username.sql`。

## 备份与恢复

备份每天 UTC 19:00 运行，对应台北时间次日 03:00。Worker 将已同步到 D1 的数据压缩并加密，写入私有仓库的 `backups/YYYY-MM-DD.json.gz.enc`。

从私有仓库下载备份。在项目根目录运行恢复脚本，把路径换成自己的备份和密钥文件。

```sh
node scripts/restore.mjs ./backup.json.gz.enc --key-file ./backup-key.txt
```

脚本生成的 `restore.sql` 含明文数据。先用隔离数据库验证恢复。导入正式数据库前，备份现有数据并暂停客户端同步，因为导入会替换目标库中的应用数据。

```sh
cd workers
npx wrangler d1 execute DB --remote --config wrangler.production.toml --file ../restore.sql
```

恢复后重新登录，各设备会重新全量同步。恢复前待上传的修改可以在模板页的账户区下载。

更多数据、同步及备份约定见 [需求规格](docs/spec.md)。


## 署名

- **cuisy78** · 项目维护
- **[Claude](https://github.com/claude)** · 开发协助
- **[ChatGPT（Codex）](https://github.com/codex)** · 开发协助

代码按 [MIT 许可证](LICENSE) 提供。
