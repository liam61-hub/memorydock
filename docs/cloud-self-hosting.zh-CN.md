# 自托管 MemoryDock 云端个人模式

Compose 运行一个 MemoryDock 进程和一个 HTTPS 反向代理。Markdown 原始笔记、LanceDB 索引和 SQLite 认证数据库共用 `memorydock_data` 卷。浏览器通过同源会话登录管理台，CLI 和 MCP 使用设备 Token 访问。

## 用 Caddy 部署

1. 安装 Docker 和 Compose，将域名解析到主机。开放 TCP 80 和 443，让 Caddy 自动申请证书。
2. 从仓库根目录复制环境模板，并限制文件权限。

   ```bash
   cp .env.cloud.example .env.cloud
   chmod 600 .env.cloud
   ```

3. 填写 `CLOUD_DOMAIN` 和至少 32 字节的随机 `CLOUD_SESSION_SECRET`，并把会话密钥保存在密码管理器中。通过 `CLOUD_INIT_EMAIL` 和 `CLOUD_INIT_PASSWORD` 设置首个账号，密码至少 12 个字符。填写容器可访问的 `EMBEDDING_BASE_URL`、`EMBEDDING_MODEL`、`EMBEDDING_DIM`，按供应商要求设置 `EMBEDDING_API_KEY`。
4. 构建并启动服务。

   ```bash
   docker compose --env-file .env.cloud -f docker-compose.cloud.yml up -d --build --wait
   ```

5. 在浏览器打开 HTTPS 地址并登录。确认账号可用后，从 `.env.cloud` 清除初始化邮箱和密码，再运行相同的 `up` 命令更新容器环境。账号保存在 SQLite 中。

一期部署使用单副本。Compose 只发布代理的端口，并为代理保留固定地址。若默认子网与已有网络冲突，请一起调整 `CLOUD_PROXY_SUBNET`、`CLOUD_DYNAMIC_RANGE` 和 `CLOUD_PROXY_IP`。代理地址需要在子网内且位于动态地址范围之外。

已有 TLS 证书的部署可以使用 [Nginx 配置模板](../deploy/cloud/nginx.conf)。让 Nginx 与 MemoryDock 加入同一网络，仅发布 Nginx 的端口，并将 `TRUST_PROXY` 指向 Nginx 地址。改用 Compose 时，后端从 `CLOUD_PROXY_IP` 读取这个地址。保留模板中对转发头的设置。

手动安装服务要求 Node.js 22.13.0 或以上版本。设置 `MEMORYDOCK_MODE=cloud`、`CLOUD_SESSION_SECRET` 和 embedding 环境变量，运行 `memorydock cloud init` 初始化账号，再通过 HTTPS 代理访问 `memorydock serve`。更改 SQLite 路径时，宿主机 CLI 和服务需要使用同一 `CLOUD_AUTH_DB_PATH`。

## 连接设备

在云端管理台打开 **API 令牌**，为每台设备创建独立令牌。令牌只显示一次，复制后在 CLI 提示时粘贴。

```bash
memorydock profile add cloud --url https://memory.example.com
memorydock doctor --profile cloud
memorydock mcp --profile cloud
```

可用 `memorydock profile use cloud` 设为当前默认配置。五个现有 MCP 工具仍通过本机 stdio 接入。代理提议在审核收件箱中批准后即可搜索。设备停用时，在管理台撤销该设备的令牌。

宿主机也可以在容器中签发和管理令牌。

```bash
docker compose --env-file .env.cloud -f docker-compose.cloud.yml exec memorydock node dist/cli.js cloud token create laptop
docker compose --env-file .env.cloud -f docker-compose.cloud.yml exec memorydock node dist/cli.js cloud token list
```

## 导入与导出 Markdown

```bash
memorydock cloud import --profile cloud --dry-run
memorydock cloud import --profile cloud --on-conflict skip
memorydock export --profile cloud ./exported-notes
```

默认从本地笔记目录导入，可用 `--from` 指定导出目录。导入保留笔记 ID、时间戳、审核状态和父子关系，向量由云端按自身模型生成。中断后可用 `skip` 策略按 ID 重跑。明确需要用文件替换云端同 ID 笔记时，选择 `overwrite`。一期迁移跳过 `.history/` 快照。

## 备份数据卷

在装有 Docker Compose 和 `tar` 的 Linux shell 运行脚本。默认仅显示计划。显式传入 `--apply` 后，脚本会短暂停止 MemoryDock，使用 SQLite 备份 API 并归档 Markdown 和 LanceDB，完成后恢复原本运行的服务。备份文件与环境密钥应分开保护。

```bash
bash deploy/cloud/backup.sh ./backups
bash deploy/cloud/backup.sh --apply ./backups
```

用 `tar -tzf` 检查归档内容。在新的已停止实例中，把 `cloud-auth.sqlite`、`notes/` 和 `index/` 恢复到 `/data` 根目录，使用相同的 embedding 维度。切换访问流量前，验证登录、设备令牌和一条样本笔记。

[English guide](cloud-self-hosting.md)
