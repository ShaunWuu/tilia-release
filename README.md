# Tilia Release

Tilia 官方桌面客户端分发与自动更新元数据仓库（仅包含版本清单、公钥与编译产物，不含源码）。

## 目录结构

- `latest.json`：最新版本元数据清单（附带 Ed25519 签名与各平台多源下载直链）
- `releases.json`：历史版本记录清单
- `public-key.json`：用于验证清单完整性的 Ed25519 公钥
- `public/`：供静态站点托管服务（Cloudflare Pages / EdgeOne Pages）直接发布 `latest.json` 与 `releases.json` 的目录
- `scripts/publish-release.mjs`：一键打包上传 GitHub Releases + GitCode Releases 并签名推送清单的发布脚本

## 本地环境变量

在仓库根目录创建 `.env.release`（已被 `.gitignore` 忽略，禁止提交）：

```env
GITHUB_REPO=ShaunWuu/tilia-release
GITHUB_TOKEN=...

GITCODE_REPO=ShaunWu/tilia-release
GITCODE_TOKEN=...
```

## 日常发版命令

```bash
node scripts/publish-release.mjs --version 0.1.180 --dist ../downmark/dist --notes "更新说明"
```
