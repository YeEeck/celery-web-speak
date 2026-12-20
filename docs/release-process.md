# 发版流程

本文档描述 Celery Web Speak 的版本发布步骤。每次发布新版本时，需按顺序完成以下操作。

## 版本号规范

项目使用语义化版本号（Semantic Versioning）：`MAJOR.MINOR.PATCH`。

- **MAJOR**：不兼容的 API 变更
- **MINOR**：向后兼容的功能新增
- **PATCH**：向后兼容的问题修复

## 发版步骤

以下示例以 `v0.4.4` 为目标版本。执行实际发版时，将示例版本和日期替换为目标值。

### 1. 更新前端包版本

编辑 `web/package.json`，并同步更新 `web/package-lock.json` 顶层及根包的 `version` 字段：

```json
{
  "version": "0.4.4"
}
```

### 2. 更新后端版本常量

编辑 `internal/httpapi/changelog.go`，更新 `appVersion` 常量：

```go
const appVersion = "0.4.4"
```

> **注意**：`web/package.json`、`web/package-lock.json` 的根包版本与后端 `appVersion` 常量必须保持一致。

### 3. 同步发布文档版本号

将 `README.md` 和 `docs/deployment.md` 中指向当前稳定版本的版本号同步更新为目标版本，包括：

- 当前稳定版本说明
- `git clone`、`git fetch` 和 `git checkout` 命令中的仓库标签
- `APP_IMAGE` 示例中的镜像标签，包括[国内网络环境拉取镜像](deployment.md#国内网络环境拉取镜像)中的镜像源示例
- 更新与回滚章节中的目标版本示例

例如，发布 `v0.4.4` 时，文档中的稳定版本、仓库标签和应用镜像标签都应使用 `v0.4.4`。历史版本的更新说明和升级路径不属于当前稳定版本引用，不要批量替换。

可在提交前检查目标版本和上一个稳定版本的引用，确认所有当前版本示例均已同步：

```bash
rg -n 'v0\.4\.4|v<上一个稳定版本>' README.md docs/deployment.md
```

### 4. 更新更新日志

编辑 `internal/httpapi/CHANGELOG.json`，在数组**顶部**追加新版本条目：

```json
[
  {
    "version": "0.4.4",
    "date": "2026-07-25",
    "changes": [
      "fix: 修正服务器成员管理权限提示",
      "fix: 显示服务器角色与平台管理员双重身份"
    ]
  }
]
```

字段说明：

| 字段 | 类型 | 说明 |
|------|------|------|
| `version` | string | 版本号，与 package.json 一致，不含 `v` 前缀 |
| `date` | string | 发布日期，格式 `YYYY-MM-DD` |
| `changes` | string[] | 变更列表，每条带 `feat:` / `fix:` / `chore:` 等前缀 |

正式 Tag 发布时，对应条目的 `date` 与 `changes` 会用于生成 GitHub Release 说明；缺少对应 `version` 条目会导致 `release` Job 失败。

### 5. 构建与测试

> `internal/webui/dist` 是构建产物（由 `npm run build` 生成、经 `go:embed` 嵌入 Go 服务），不入库；`go test` 前需先完成前端构建。

```bash
cd web
npm ci
npm run typecheck
npm run build
cd ..
go test ./...
```

### 6. 提交与打标签

```bash
git add -A
git commit -m "chore: 更新版本号到 v0.4.4"
git tag v0.4.4
```

### 7. 推送发布

```bash
git push --atomic origin dev v0.4.4
```

原子推送确保 `dev` 和 tag 同时成功或同时失败。推送 tag 后，GitHub Actions 会自动构建并推送 Docker 镜像到 GHCR，并为正式稳定 Tag 创建或更新 GitHub Release、附带 `linux/amd64` 离线镜像包；预发布/测试 Tag 不会创建 Release，详见[GitHub Release 与离线镜像包](#github-release-与离线镜像包)。

推送 tag 后，工作流还会尝试把镜像同步到已配置的 Docker Hub 与国内镜像源；未配置凭据的目标会自动跳过，详见[多镜像源自动同步配置说明](#多镜像源自动同步配置说明)。

## 多镜像源自动同步配置说明

`.github/workflows/image.yml` 在成功构建并推送 GHCR 后，运行独立的 `mirror-images` Job，通过 `crane copy` 把本次实际推送的 Tag 同步到 Docker Hub 和国内公开镜像仓库。同步任务不重新构建镜像，保留 Manifest 与 Digest；执行失败不会阻断主发版流程，未配置某个目标的凭据时自动跳过。

稳定 Tag（不含 `-`）会同时推送该 Tag 和 `latest`；预发布或测试 Tag（如 `v0.5.7-rc.1`）只推送自身 Tag，不会覆盖 `latest`，镜像同步严格复制主构建实际推送的 Tag 列表。

### 配置 Secrets 与 Variables

在 GitHub 仓库的 `Settings → Secrets and variables → Actions` 中配置；只需配置实际使用的目标，未配置的目标会自动跳过。密钥一律放在 **Secrets**，不要写进仓库文件或 Variables。

| 目标 | 名称 | 类型 | 是否必填 | 说明 |
| --- | --- | --- | --- | --- |
| Docker Hub | `DOCKERHUB_USERNAME` | Secret | 启用 Docker Hub 时必填 | Docker Hub 用户名 |
| Docker Hub | `DOCKERHUB_TOKEN` | Secret | 启用 Docker Hub 时必填 | Docker Hub Personal Access Token，推荐 Read & Write 权限 |
| Docker Hub | `DOCKERHUB_IMAGE` | Variable | 可选 | 目标镜像仓库路径（不含 Tag），默认 `docker.io/<DOCKERHUB_USERNAME>/celery-web-speak` |
| 国内镜像源 | `CN_REGISTRY_IMAGE` | Variable 或 Secret | 启用国内源时必填 | 目标镜像完整路径（不含 Tag），如 `crpi-xxxx.<region>.personal.cr.aliyuncs.com/<namespace>/celery-web-speak` 或 `docker.cnb.cool/<namespace>/celery-web-speak` |
| 国内镜像源 | `CN_REGISTRY_USERNAME` | Secret | 启用国内源时必填 | 目标仓库登录用户名 |
| 国内镜像源 | `CN_REGISTRY_PASSWORD` | Secret | 启用国内源时必填 | 目标仓库登录密码或访问令牌 |

说明：

- Docker Hub 用户名、Token 任一未配置时跳过 Docker Hub 同步；国内源三项中任一未配置时跳过国内源同步。`CN_REGISTRY_IMAGE` 同时配置为 Secret 和 Variable 时以 Secret 为准（推荐用 Variable，便于排障）。
- `CN_REGISTRY_IMAGE` 的第一个 `/` 之前部分会被当作 Registry Host 用于登录；不要带 `https://`、Tag 或 Digest。
- Token 或密码获取方式：Docker Hub 在 `Account Settings → Security → Personal access tokens` 创建；阿里云 ACR 个人版、腾讯云 CNB 等在各自控制台创建访问凭证。
- 在 Docker Hub、阿里云 ACR 或腾讯云 CNB 创建仓库时必须设置为**公开**（或确认首次推送后仍可匿名拉取），否则国内用户无法直接 `docker pull`。

### 查看同步状态

推送正式 Tag 或手动触发 `workflow_dispatch` 后，进入 GitHub 仓库的 `Actions → 构建生产镜像 → 对应运行`，确认：

1. `image` Job 成功把镜像推送到 GHCR。
2. `mirror-images` Job 已运行；目标 Step 若打印“跳过”，表示未配置对应凭据；若同步成功，会逐个 Tag 打印“同步 …”日志。

`mirror-images` 与两个目标 Step 均设置了容错：某个目标同步失败不会阻止另一目标继续执行，也不会让整体发版工作流失败。此时整体运行仍可能显示成功，必须查看 `mirror-images` Job 中对应 Step 的日志确认失败原因（例如网络超时、仓库不存在、仓库未公开或 Token 权限不足）。一个目标内单个 Tag 最多尝试 3 次（间隔 10 秒），仍失败后继续尝试其余 Tag。

配置完成后可在下一次正式 Tag 发版时验证；也可在 Actions 页面手动运行一次 `workflow_dispatch` 做连通性验证（它会按现有逻辑构建并推送所选分支的 `latest`）。

### 手动补齐同步

自动同步失败、配置了新的镜像源，或需要补发历史 Tag 时，可在本地安装 [`crane`](https://github.com/google/go-containerregistry/tree/main/cmd/crane) 后手动复制（不会重建镜像）：

```bash
read -rsp 'Docker Hub token: ' DOCKERHUB_TOKEN; echo
printf '%s' "$DOCKERHUB_TOKEN" | crane auth login docker.io -u <dockerhub-user> --password-stdin

# 将示例版本替换为实际 Tag
crane copy ghcr.io/yeeeck/celery-web-speak:vX.Y.Z docker.io/<dockerhub-user>/celery-web-speak:vX.Y.Z
```

国内镜像源示例：

```bash
read -rsp 'Registry password: ' REGISTRY_PASSWORD; echo
printf '%s' "$REGISTRY_PASSWORD" | crane auth login <registry-host> -u <username> --password-stdin

crane copy ghcr.io/yeeeck/celery-web-speak:vX.Y.Z <registry-host>/<namespace>/celery-web-speak:vX.Y.Z
```

GHCR 镜像公开时无需为源仓库登录；如使用私有包，先执行 `crane auth login ghcr.io -u <github-user> --password-stdin`。自动同步只覆盖当次发布的 Tag，不会回补历史版本；若调整了 `DOCKERHUB_IMAGE` 或 `CN_REGISTRY_IMAGE`，历史 Tag 也需按上述方式手动补齐。也可先执行 `docker login`，`crane` 会复用 Docker 的凭据配置。

## GitHub Release 与离线镜像包

正式稳定 Tag（`v*` 且不含 `-`）推送后，`.github/workflows/image.yml` 的 `release` Job 会在 `image` Job 成功后自动运行；该 Job 使用 `contents: write` 与 `packages: read` 权限，完成以下工作：

1. 读取 `internal/httpapi/CHANGELOG.json` 中与 Tag 对应（去掉 `v` 前缀）的条目，生成 `## 更新内容（YYYY-MM-DD）` 格式的 Release 说明；缺少对应条目时 Job 会失败。
2. 使用 `crane pull --platform linux/amd64` 从 GHCR 导出 `ghcr.io/yeeeck/celery-web-speak:<tag>`，生成 `celery-web-speak-<tag>-linux-amd64.tar.gz`。
3. 若该 Tag 尚无 Release 则创建，已有则更新标题与说明；最后以 `--clobber` 上传或替换同名离线包。重复运行该 Tag 的工作流不会产生重复 Release。

预发布/测试 Tag（含 `-`）和 `workflow_dispatch` 不创建或更新 Release。离线包只包含应用镜像（当前 `linux/amd64`），导入后本地镜像标签仍为 `ghcr.io/yeeeck/celery-web-speak:<tag>`，国内部署可直接按[方式四：离线镜像包导入](deployment.md#方式四离线镜像包导入)操作；LiveKit 与 Caddy 镜像不在包内。

若需要为已有 Tag 手动补发或修复 Release，可在本地安装 `crane` 与 `gh` 后执行（将示例版本替换为实际 Tag）：

```bash
crane pull --platform linux/amd64 ghcr.io/yeeeck/celery-web-speak:vX.Y.Z celery-web-speak-vX.Y.Z-linux-amd64.tar
gzip -f celery-web-speak-vX.Y.Z-linux-amd64.tar
gh release create vX.Y.Z --title vX.Y.Z --notes-file <说明文件> --verify-tag
gh release upload vX.Y.Z celery-web-speak-vX.Y.Z-linux-amd64.tar.gz --clobber
```

若 Release 已存在，改用 `gh release edit vX.Y.Z --title vX.Y.Z --notes-file <说明文件>`，再执行 `gh release upload`。也可在 Actions 中重新运行对应 Tag 的运行以重建 Release 与离线包。

## 版本更新日志弹窗行为

- 用户登录后首次进入当前版本时，应用自动弹窗展示更新日志
- 是否为「首次」由浏览器 `localStorage` 中 `cws.lastSeenVersion` 与当前版本比对决定
- 用户关闭弹窗后写入当前版本，同一版本不再自动弹出
- 用户可在「用户设置 → 账号」中点击「更新日志」手动查看
