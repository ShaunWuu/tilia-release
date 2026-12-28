# Tilia Release

Tilia 官方桌面客户端分发与自动更新元数据仓库（仅包含版本清单、公钥与编译产物，不含源码）。

## 目录结构

- `latest.json`：正式版（Stable）最新版本元数据清单（附带 Ed25519 签名与各平台多源下载直链）
- `releases.json`：正式版历史版本记录清单
- `nightly.json`：每夜预览版（Nightly）最新元数据清单（与 `latest.json` 结构 100% 同构、共用同一 Ed25519 私钥签发，完全隔离不触碰正式版）
- `nightly-releases.json`：每夜预览版历史版本记录清单
- `public-key.json`：用于验证清单完整性的 Ed25519 公钥
- `public/`：供静态站点托管服务（Cloudflare Pages / EdgeOne Pages）直接发布 `latest.json`、`releases.json`、`nightly.json`、`nightly-releases.json` 的目录
- `scripts/publish-release.mjs`：一键打包上传 GitHub Releases + GitCode Releases 并签名推送双通道清单的发布脚本

## 本地环境变量

在仓库根目录创建 `.env.release`（已被 `.gitignore` 忽略，禁止提交）：

```env
GITHUB_REPO=ShaunWuu/tilia-release
GITHUB_TOKEN=...

GITCODE_REPO=ShaunWu/tilia-release
GITCODE_TOKEN=...
```

## 日常发版命令

### 正式版（Stable 通道）

```bash
node scripts/publish-release.mjs --version 0.1.215 --dist ../tilia/dist --notes "更新说明"
# 或显式指定通道
node scripts/publish-release.mjs --version 0.1.215 --channel stable --dist ../tilia/dist --notes "更新说明"
```

### 每夜预览版（Nightly 通道）

```bash
node scripts/publish-release.mjs --version 0.1.215-nightly.20261228 --channel nightly --dist ../tilia/dist --notes "Nightly 预览更新说明"
```

### 双通道隔离与安全守卫

| 通道 | 允许版本号 | 清单文件 | GitHub / GitCode 版本 Release | 滚动 Release Tag | 提交信息 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `stable` | `x.y.z`（禁止含 `-`） | `latest.json` / `releases.json`（及 `public/`） | `prerelease: false` | `latest` | `chore(release): publish v{version}` |
| `nightly` | `x.y.z-...`（必须含 `-`） | `nightly.json` / `nightly-releases.json`（及 `public/`） | `prerelease: true`（附风险提示） | `nightly`（双源独立滚动） | `chore(release): publish nightly v{version}` |

- 未显式传 `--channel` 时，脚本根据版本号是否包含 `-` 自动推导为 `nightly` 或 `stable`。
- 安全守卫会在执行前强制校验：`stable` 通道传入预发布版本号、或 `nightly` 通道传入正式版本号均会直接报错退出，防止误覆写正式版清单。
- Nightly 滚动清单直链：
  - GitCode：`https://gitcode.com/ShaunWu/tilia-release/releases/download/nightly/nightly.json`
  - GitHub：`https://github.com/ShaunWuu/tilia-release/releases/download/nightly/nightly.json`

常用参数：

- `--channel <stable|nightly>`：指定发布通道（省略时按 SemVer 预发布段自动推导）
- `--force-upload`：即使远端已有同尺寸附件也强制重传（安装包被重新构建时使用）
- `--sync-only`：不重传安装包、不重新签发，只把当前通道现有清单同步到仓库与滚动 Release（发布时 GitHub 网络不稳、事后补齐时使用）
- `--dry-run`：只生成并自验签名，不上传、不推送
- `-h, --help`：查看完整参数与安全守卫说明

同步顺序为 GitCode 优先（国内主源，必须成功），GitHub 尽力而为（失败只告警，退出码为 2）。

## 官网服务器自动同步

`xingzhi` 上的 `tilia-release-sync.timer` 每 5 分钟运行一次 `/opt/ops/sync-tilia-release.py`：

1. 依次从 GitCode、jsDelivr、GitHub Raw 拉取 `latest.json`，用内置公钥验证 Ed25519 签名，验签失败的一律丢弃；
2. 取已验签的最新版本，仅当版本不低于线上现有版本时，原子替换 `/var/www/tilia-website/release/latest.json`；
3. 拉取 `releases.json`，其首条记录必须与已验签清单一致后，才原子替换线上文件。

所以发版后无需手动操作官网，最迟 5 分钟内 `https://tilia.shaunwu.cn/release/latest.json` 就会更新。立即触发：

```bash
sudo systemctl start tilia-release-sync.service
sudo journalctl -u tilia-release-sync.service -n 20 --no-pager
```

脚本支持 `--dry-run`，只校验不写入。

