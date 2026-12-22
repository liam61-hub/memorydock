# Self-host MemoryDock Cloud Personal Mode

The Compose deployment runs one MemoryDock process and an HTTPS reverse proxy. MemoryDock writes canonical Markdown, the LanceDB index, and the SQLite authentication database to the `memorydock_data` volume. Device clients connect to the proxy with personal access tokens. The browser console uses a same-origin session cookie.

## Deploy with Caddy

1. Install Docker with Compose and point a DNS name at the host. Allow inbound TCP 80 and 443 for Caddy's automatic certificates.
2. From the repository root, copy the example environment file and make it readable only by your account.

   ```bash
   cp .env.cloud.example .env.cloud
   chmod 600 .env.cloud
   ```

3. Set `CLOUD_DOMAIN` to your DNS name. Set `CLOUD_SESSION_SECRET` to a strong random value of at least 32 bytes. Keep a copy in your secret manager. Set `CLOUD_INIT_EMAIL` and `CLOUD_INIT_PASSWORD` for the first owner. The password must contain at least 12 characters. Set `EMBEDDING_BASE_URL`, `EMBEDDING_MODEL`, `EMBEDDING_DIM`, and `EMBEDDING_API_KEY` as needed. The embedding URL must be reachable from the container.
4. Build and start the deployment.

   ```bash
   docker compose --env-file .env.cloud -f docker-compose.cloud.yml up -d --build --wait
   ```

5. Open your HTTPS address and sign in. After confirming access, remove the bootstrap email and password from `.env.cloud` and apply the changed environment with the same `up` command. The owner account remains in SQLite.

Keep a single MemoryDock replica. The index, write serialization, and request limits are single-node. The Compose file publishes only the proxy. Its bridge network reserves a fixed proxy address for trusted forwarded headers. If the CIDR conflicts with an existing network, set `CLOUD_PROXY_SUBNET`, `CLOUD_DYNAMIC_RANGE`, and `CLOUD_PROXY_IP` together. Keep the proxy address inside the subnet and outside the dynamic range.

The [Nginx template](../deploy/cloud/nginx.conf) supports deployments that provide their own TLS certificate. Put Nginx on the same network as MemoryDock, publish only Nginx, and set `TRUST_PROXY` to the Nginx peer address. In a modified Compose deployment this address comes from `CLOUD_PROXY_IP`. Keep the forwarded-header assignments in the template. They make the backend use the connection details supplied by the trusted proxy.

For a manual server install, Cloud Personal Mode requires Node.js 22.13.0 or later. Set `MEMORYDOCK_MODE=cloud`, `CLOUD_SESSION_SECRET`, and the embedding environment. Initialize the owner with `memorydock cloud init` and start `memorydock serve` behind an HTTPS proxy. If you change the default location of SQLite, give the host CLI and server the same `CLOUD_AUTH_DB_PATH`.

## Connect a device

Sign in to the management console and open **API Tokens**. Create one token per device. Copy it while it is visible, then paste it at the CLI prompt.

```bash
memorydock profile add cloud --url https://memory.example.com
memorydock doctor --profile cloud
memorydock mcp --profile cloud
```

To make this profile the CLI default, run `memorydock profile use cloud`. The five existing MCP tools are available through the local stdio MCP adapter. Agent proposals appear in the review inbox and enter search after approval. Revoke a device's token in the console when you no longer want the device to connect.

The server operator can also create, list, and revoke tokens inside the container. The create command prints the token once.

```bash
docker compose --env-file .env.cloud -f docker-compose.cloud.yml exec memorydock node dist/cli.js cloud token create laptop
docker compose --env-file .env.cloud -f docker-compose.cloud.yml exec memorydock node dist/cli.js cloud token list
```

## Move Markdown between machines

```bash
memorydock cloud import --profile cloud --dry-run
memorydock cloud import --profile cloud --on-conflict skip
memorydock export --profile cloud ./exported-notes
```

The import defaults to the local notes directory. Use `--from` for an exported directory of Markdown notes. IDs, timestamps, review status, and parent relationships are carried with the text. The cloud server generates its own vectors. Repeating a failed import with the default `skip` policy resumes by note ID. Use `--on-conflict overwrite` when the input file should replace an existing copy. Phase 1 transfers skip `.history/` snapshots.

## Back up the data volume

Run the host helper from a Linux shell with Docker Compose and `tar`. The default command prints its plan. The `--apply` invocation briefly stops MemoryDock, uses SQLite's backup API, archives `notes/` and `index/`, and restarts the service if it was running. Keep the archive and your environment secrets in separately protected storage.

```bash
bash deploy/cloud/backup.sh ./backups
bash deploy/cloud/backup.sh --apply ./backups
```

To verify a backup, list it with `tar -tzf`. A fresh restore target should contain the restored `cloud-auth.sqlite`, `notes/`, and `index/` at the root of its `/data` volume. Restore into a fresh stopped instance, keep the same embedding dimension, and verify sign-in, a device token, and a sample note before switching traffic.

[中文版](cloud-self-hosting.zh-CN.md)
