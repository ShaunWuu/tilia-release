#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RELEASE_ROOT = path.resolve(__dirname, "..");

const PROBE_CONCURRENCY = 6;
const PROBE_RETRY_DELAYS_MS = [1500, 3500];
const SECRET_VALUES = new Set();
let cachedGitProxyUrl;

function resolveUploadConcurrency(fallback) {
  const raw = process.env.RELEASE_UPLOAD_CONCURRENCY;
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const GITHUB_CONCURRENCY = resolveUploadConcurrency(3);
const GITCODE_CONCURRENCY = resolveUploadConcurrency(4);

function registerSecret(val) {
  if (typeof val === "string" && val.length > 0) {
    SECRET_VALUES.add(val);
  }
}

function redactSecrets(text) {
  let out = String(text ?? "");
  for (const secret of SECRET_VALUES) {
    if (secret && out.includes(secret)) {
      out = out.split(secret).join("***");
    }
  }
  return out;
}

function formatElapsed(ms) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function removeFileSafe(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // 忽略临时文件清理异常
  }
}

function killProcessTree(child) {
  if (!child || !child.pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } catch {
      try {
        child.kill();
      } catch {
        // 忽略已退出进程
      }
    }
    return;
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // 忽略已退出进程
  }
}

function runCommandAsync(
  cmd,
  args,
  { env = process.env, timeoutMs = 0, maxBuffer = 20 * 1024 * 1024 } = {}
) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let timedOut = false;
    let settled = false;
    let timer = null;

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(result);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
        finish(new Error(`${cmd} 执行超时 (${timeoutMs}ms)`));
      }, timeoutMs);
    }

    child.stdout.on("data", (chunk) => {
      if (stdoutLen < maxBuffer) {
        const slice =
          chunk.length + stdoutLen > maxBuffer ? chunk.subarray(0, maxBuffer - stdoutLen) : chunk;
        stdoutChunks.push(slice);
        stdoutLen += slice.length;
      }
    });

    child.stderr.on("data", (chunk) => {
      if (stderrLen < maxBuffer) {
        const slice =
          chunk.length + stderrLen > maxBuffer ? chunk.subarray(0, maxBuffer - stderrLen) : chunk;
        stderrChunks.push(slice);
        stderrLen += slice.length;
      }
    });

    child.on("error", (err) => {
      finish(new Error(redactSecrets(err.message || err)));
    });

    child.on("close", (code, signal) => {
      if (timedOut) return;
      const stdoutBuf = Buffer.concat(stdoutChunks);
      const stderrBuf = Buffer.concat(stderrChunks);
      const stdout = stdoutBuf.toString("utf8");
      const stderr = stderrBuf.toString("utf8");
      if (code === 0) {
        finish(null, { code, signal, stdoutBuf, stderrBuf, stdout, stderr });
      } else {
        const detail = redactSecrets(stderr.trim()).slice(0, 500);
        const err = new Error(
          `${cmd} 退出码 ${code ?? signal ?? "unknown"}${detail ? `: ${detail}` : ""}`
        );
        err.code = code;
        err.signal = signal;
        err.stdoutBuf = stdoutBuf;
        err.stderrBuf = stderrBuf;
        finish(err);
      }
    });
  });
}

async function runWithConcurrency(items, limit, fn) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  let firstError = null;
  const workerCount = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (!firstError) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) break;
      try {
        results[current] = await fn(items[current], current);
      } catch (err) {
        if (!firstError) firstError = err;
        break;
      }
    }
  });
  await Promise.all(workers);
  if (firstError) throw firstError;
  return results;
}

export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function parseSemver(raw) {
  const cleaned = String(raw ?? "").trim().replace(/^v/i, "").split("+")[0];
  if (!SEMVER_RE.test(cleaned)) {
    return null;
  }
  const dashIdx = cleaned.indexOf("-");
  const coreStr = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
  const preStr = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : "";
  const [major, minor, patch] = coreStr.split(".").map((n) => Number.parseInt(n, 10));
  const prerelease = preStr ? preStr.split(".") : [];
  return { major, minor, patch, prerelease };
}

/**
 * 标准 SemVer 2.0 比较函数：a < b 返回 -1，a === b 返回 0，a > b 返回 1。
 * 正确处理预发布段优先级，如 0.1.214 < 0.1.215-nightly.20261228 < 0.1.215-nightly.20261229 < 0.1.215。
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return String(a ?? "").localeCompare(String(b ?? ""));
  if (!pa) return -1;
  if (!pb) return 1;

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aHasPre = pa.prerelease.length > 0;
  const bHasPre = pb.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre && bHasPre) return 1;
  if (aHasPre && !bHasPre) return -1;

  const maxLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i >= pa.prerelease.length) return -1;
    if (i >= pb.prerelease.length) return 1;
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) {
      const biA = BigInt(idA);
      const biB = BigInt(idB);
      if (biA !== biB) return biA < biB ? -1 : 1;
      continue;
    }
    if (numA && !numB) return -1;
    if (!numA && numB) return 1;
    return idA < idB ? -1 : 1;
  }
  return 0;
}

export function resolveChannelConfig(channel) {
  if (channel === "nightly") {
    return {
      channel: "nightly",
      isNightly: true,
      prerelease: true,
      manifestFilename: "nightly.json",
      releasesFilename: "nightly-releases.json",
      rollingTag: "nightly",
      rollingReleaseName: "Nightly Manifest",
      rollingReleaseBody: (tag) =>
        [
          "> **⚠️ Nightly 预览通道滚动清单**",
          ">",
          `> 最新每夜预览版清单指针（${tag}），仅供 Nightly 通道自动更新使用，与正式版（Stable）完全隔离。`,
        ].join("\n"),
      commitMessage: (version) => `chore(release): publish nightly v${version}`,
    };
  }
  if (channel === "stable") {
    return {
      channel: "stable",
      isNightly: false,
      prerelease: false,
      manifestFilename: "latest.json",
      releasesFilename: "releases.json",
      rollingTag: "latest",
      rollingReleaseName: "Latest Manifest",
      rollingReleaseBody: (tag) => `Latest manifest pointer (${tag})`,
      commitMessage: (version) => `chore(release): publish v${version}`,
    };
  }
  throw new Error(`非法发布通道: "${channel}"，仅支持 stable 或 nightly`);
}

export function buildReleaseTitle(channel, version) {
  return channel === "nightly" ? `Tilia Nightly v${version}` : `Tilia v${version}`;
}

export function buildReleaseBody(channel, version, notes) {
  if (channel !== "nightly") return notes;
  const warning = [
    "> **⚠️ Nightly 预览版风险提示**",
    ">",
    `> 当前版本 \`v${version}\` 为 Tilia Nightly 每夜预览构建，包含最新试验性功能与修复，可能存在不稳定因素或行为变更。生产环境重要文档请使用正式版（Stable）通道。`,
  ].join("\n");
  return `${warning}\n\n${notes}`;
}

export function formatUsage() {
  return [
    "用法: node scripts/publish-release.mjs --version <semver> [选项]",
    "",
    "选项:",
    "  --version <semver>           必选，SemVer 2.0 版本号（如 0.1.215 或 0.1.215-nightly.20261228）",
    "  --channel <stable|nightly>   发布通道；未指定时含预发布段 (-) 自动推导为 nightly，否则为 stable",
    "  --dist <dir>                 安装包产物目录（默认 ../tilia/dist）",
    "  --notes <text>               发布说明文本",
    "  --notes-file <path>          从文件读取发布说明",
    "  --dry-run                    只生成并本地自验签名，不上传、不推送",
    "  --skip-push                  上传安装包并生成清单，但不提交和推送仓库/滚动清单",
    "  --force-upload               忽略同尺寸/同摘要跳过优化，强制重传附件",
    "  --sync-only                  不重传安装包、不重新签发，仅同步当前通道已有清单与滚动 Release",
    "  -h, --help                   显示本帮助信息",
    "",
    "通道安全守卫:",
    "  - stable  通道仅允许正式版本号 (x.y.z)，禁止发布包含 \"-\" 的预发布版本",
    "  - nightly 通道仅允许预发布版本号 (x.y.z-...)，禁止发布不含 \"-\" 的正式版本",
  ].join("\n");
}

function assertVersionMatchesChannel(version, channel) {
  const isPrerelease = version.includes("-");
  if (channel === "stable" && isPrerelease) {
    throw new Error(
      `通道安全守卫拦截：stable 通道禁止发布预发布版本号 "${version}"（包含 "-"），请改用 --channel nightly 或使用正式版本号 x.y.z`
    );
  }
  if (channel === "nightly" && !isPrerelease) {
    throw new Error(
      `通道安全守卫拦截：nightly 通道禁止发布正式版本号 "${version}"（不含 "-" 预发布段），请使用 x.y.z-nightly.YYYYMMDD 格式或改用 --channel stable`
    );
  }
}

export function parseArgs(argv) {
  const opts = {
    version: "",
    channel: "",
    dist: path.resolve(RELEASE_ROOT, "..", "tilia", "dist"),
    notes: "",
    notesFile: "",
    dryRun: false,
    skipPush: false,
    forceUpload: false,
    syncOnly: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--version") {
      if (i + 1 >= argv.length) throw new Error("--version 缺少参数值");
      opts.version = argv[++i].replace(/^v/i, "").trim();
    } else if (arg === "--channel") {
      if (i + 1 >= argv.length) throw new Error("--channel 缺少参数值");
      opts.channel = argv[++i].trim().toLowerCase();
    } else if (arg === "--dist") {
      if (i + 1 >= argv.length) throw new Error("--dist 缺少参数值");
      opts.dist = path.resolve(argv[++i]);
    } else if (arg === "--notes") {
      if (i + 1 >= argv.length) throw new Error("--notes 缺少参数值");
      opts.notes = argv[++i];
    } else if (arg === "--notes-file") {
      if (i + 1 >= argv.length) throw new Error("--notes-file 缺少参数值");
      opts.notesFile = path.resolve(argv[++i]);
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--skip-push") {
      opts.skipPush = true;
    } else if (arg === "--force-upload") {
      opts.forceUpload = true;
    } else if (arg === "--sync-only") {
      opts.syncOnly = true;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  if (opts.help) {
    return opts;
  }
  if (!SEMVER_RE.test(opts.version)) {
    throw new Error(
      `请通过 --version 指定合法的 SemVer 2.0 版本号 (如 0.1.215 或 0.1.215-nightly.20261228)，当前: "${opts.version}"`
    );
  }
  if (!opts.channel) {
    opts.channel = opts.version.includes("-") ? "nightly" : "stable";
  }
  if (opts.channel !== "stable" && opts.channel !== "nightly") {
    throw new Error(`非法 --channel 参数: "${opts.channel}"，仅支持 stable 或 nightly`);
  }
  assertVersionMatchesChannel(opts.version, opts.channel);
  if (opts.notesFile) {
    opts.notes = fs.readFileSync(opts.notesFile, "utf8").trim();
  }
  if (!opts.notes) {
    opts.notes =
      opts.channel === "nightly"
        ? `Tilia Nightly v${opts.version} 每夜预览构建（包含最新试验性功能与修复）。`
        : `Tilia v${opts.version} 常规更新与体验优化。`;
  }
  return opts;
}

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) {
    throw new Error(`未找到 ${envPath}，请先根据 .env.example 配置发布令牌`);
  }
  const env = {};
  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, "");
    env[key] = val;
  }
  for (const required of ["GITHUB_REPO", "GITHUB_TOKEN", "GITCODE_REPO", "GITCODE_TOKEN"]) {
    if (!env[required]) {
      throw new Error(`.env.release 缺少必要配置项: ${required}`);
    }
  }
  registerSecret(env.GITHUB_TOKEN);
  registerSecret(env.GITCODE_TOKEN);
  registerSecret(Buffer.from(`x-access-token:${env.GITHUB_TOKEN}`).toString("base64"));
  return env;
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return {
    size: buf.length,
    sha256: hash.digest("hex"),
  };
}

function sha256Text(text) {
  return crypto.createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

/**
 * 生成跨语言零歧义的规范签名串，必须与 Rust 客户端 updater.rs 完全一致
 */
export function canonicalSigningPayload(manifest) {
  const lines = [
    "tilia-release-v1",
    `version=${manifest.version}`,
    `pub_date=${manifest.pub_date}`,
    `notes_sha256=${sha256Text(manifest.notes || "")}`,
  ];
  const entries = [];
  const platforms = manifest.platforms || {};
  for (const platformKey of Object.keys(platforms).sort()) {
    const p = platforms[platformKey] || {};
    for (const kindKey of Object.keys(p).sort()) {
      const asset = p[kindKey];
      if (!asset) continue;
      const urls = (asset.urls || []).map((u) => u.url).join(",");
      entries.push(
        `platform.${platformKey}.${kindKey}=${asset.filename}|${asset.size}|${asset.sha256}|${urls}`
      );
    }
  }
  entries.sort();
  return [...lines, ...entries].join("\n");
}

/**
 * 生成独立扩展包（Linux deb/rpm）规范签名串，与 Rust 客户端 updater.rs 严格一致。
 * 使用独立域前缀 `tilia-release-extra-v1`，不改动 `tilia-release-v1` 主签名载荷以保证旧客户端 100% 兼容。
 */
export function canonicalExtraSigningPayload(manifest) {
  const lines = [
    "tilia-release-extra-v1",
    `version=${manifest.version}`,
  ];
  const entries = [];
  const extraPackages = manifest.extra_packages || {};
  for (const platformKey of Object.keys(extraPackages).sort()) {
    const p = extraPackages[platformKey] || {};
    for (const kindKey of Object.keys(p).sort()) {
      const asset = p[kindKey];
      if (!asset) continue;
      const urls = (asset.urls || []).map((u) => u.url).join(",");
      entries.push(
        `extra.${platformKey}.${kindKey}=${asset.filename}|${asset.size}|${asset.sha256}|${urls}`
      );
    }
  }
  entries.sort();
  return [...lines, ...entries].join("\n");
}

function signPayloadWithEd25519(payload, privateKeyPem, publicKeyBase64, label) {
  const sig = crypto.sign(null, Buffer.from(payload, "utf8"), privateKeyPem);
  const spkiHeader = Buffer.from("302a300506032b6570032100", "hex");
  const rawPub = Buffer.from(publicKeyBase64, "base64");
  const pubKeyObj = crypto.createPublicKey({
    key: Buffer.concat([spkiHeader, rawPub]),
    format: "der",
    type: "spki",
  });
  const ok = crypto.verify(null, Buffer.from(payload, "utf8"), pubKeyObj, sig);
  if (!ok) {
    throw new Error(`Ed25519 本地签名自检失败 (${label})`);
  }
  return sig.toString("base64");
}

function signManifest(manifest, privateKeyPem, publicKeyBase64) {
  const payload = canonicalSigningPayload(manifest);
  return signPayloadWithEd25519(payload, privateKeyPem, publicKeyBase64, "manifest");
}

function signExtraPackages(manifest, privateKeyPem, publicKeyBase64) {
  const payload = canonicalExtraSigningPayload(manifest);
  return signPayloadWithEd25519(payload, privateKeyPem, publicKeyBase64, "extra_packages");
}

function readGitConfigKey(key) {
  try {
    return execFileSync("git", ["config", "--get", key], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
  } catch {
    return "";
  }
}

function normalizeProxyForCurl(raw) {
  if (!raw) return "";
  // 本机代理端口若在 gitconfig 中配置为 https://，curl.exe (Schannel) 对本地代理做 TLS 握手会失败，
  // 规范为 http:// 以使用标准 HTTP CONNECT 隧道。
  if (/^https:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/.*)?$/i.test(raw)) {
    return raw.replace(/^https:\/\//i, "http://");
  }
  return raw;
}

function resolveProxyUrl() {
  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    "";
  if (envProxy) {
    return envProxy.trim();
  }
  if (cachedGitProxyUrl === undefined) {
    const httpProxy = readGitConfigKey("http.proxy");
    const httpsProxy = readGitConfigKey("https.proxy");
    cachedGitProxyUrl = normalizeProxyForCurl(httpProxy || httpsProxy);
  }
  return cachedGitProxyUrl;
}

async function curlRequest({
  url,
  method = "GET",
  headers = {},
  bodyJson = null,
  filePath = null,
  putFile = false,
  useProxy = true,
  maxTime = 180,
}) {
  const args = ["-sS", "-L", "--ssl-no-revoke", "--connect-timeout", "15", "--max-time", String(maxTime), "-X", method];
  if (filePath) {
    args.push("--http1.1");
  }
  const proxyUrl = useProxy ? resolveProxyUrl() : "";
  if (proxyUrl) {
    args.push("--proxy", proxyUrl);
  } else if (!useProxy) {
    args.push("--noproxy", "*");
  }

  const stamp = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const tmpCfg = path.join(RELEASE_ROOT, `.tmp-curl-cfg-${stamp}.txt`);
  const cfgLines = [];
  for (const [k, v] of Object.entries(headers)) {
    const cleanVal = String(v).replace(/[\r\n"]/g, "");
    cfgLines.push(`header = "${k}: ${cleanVal}"`);
  }
  fs.writeFileSync(tmpCfg, cfgLines.join("\n") + "\n", { mode: 0o600 });
  args.push("--config", tmpCfg);

  let tmpJson = null;
  if (bodyJson !== null) {
    tmpJson = path.join(RELEASE_ROOT, `.tmp-req-${stamp}.json`);
    fs.writeFileSync(tmpJson, JSON.stringify(bodyJson), "utf8");
    args.push("--data-binary", `@${tmpJson}`);
  } else if (filePath) {
    if (putFile) {
      args.push("-T", filePath);
    } else {
      args.push("--data-binary", `@${filePath}`);
    }
  }
  const marker = "__TILIA_CURL_STATUS__:";
  args.push("-w", `\n${marker}%{http_code}|%{content_type}|%{url_effective}`);
  args.push(url);

  try {
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const res = await runCommandAsync("curl.exe", args, {
          timeoutMs: (maxTime + 15) * 1000,
          maxBuffer: 20 * 1024 * 1024,
        });
        const textAll = res.stdout;
        const idx = textAll.lastIndexOf(`\n${marker}`);
        const bodyText = idx >= 0 ? textAll.slice(0, idx) : textAll;
        const metaRaw = idx >= 0 ? textAll.slice(idx + marker.length + 1).trim() : "0||";
        const [codeStr, ct = "", finalUrl = url] = metaRaw.split("|");
        const status = Number(codeStr) || 0;
        let json = null;
        try {
          json = bodyText ? JSON.parse(bodyText) : null;
        } catch {
          json = null;
        }
        return { status, ok: status >= 200 && status < 300, contentType: ct, finalUrl, text: bodyText, json };
      } catch (err) {
        lastErr = err;
        if (attempt < 3) {
          await sleep(attempt * 1500);
        }
      }
    }
    throw new Error(`请求失败 (${method} ${redactSecrets(url)}): ${redactSecrets(lastErr?.message || "unknown error")}`);
  } finally {
    removeFileSafe(tmpCfg);
    removeFileSafe(tmpJson);
  }
}

async function ensureGitHubRelease(
  repo,
  token,
  tag,
  { name, body, prerelease = false, updateIfExists = false }
) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "tilia-release-publisher",
  };
  const existing = await curlRequest({
    url: `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`,
    headers,
    maxTime: 30,
  });
  if (existing.status === 404) {
    const created = await curlRequest({
      url: `https://api.github.com/repos/${repo}/releases`,
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      bodyJson: {
        tag_name: tag,
        target_commitish: "main",
        name,
        body,
        draft: false,
        prerelease: Boolean(prerelease),
      },
      maxTime: 30,
    });
    if (!created.ok) {
      throw new Error(`GitHub 创建 Release (${tag}) 失败 (${created.status}): ${redactSecrets(created.text)}`);
    }
    return created.json;
  }
  if (!existing.ok) {
    throw new Error(`GitHub 查询 Release (${tag}) 失败 (${existing.status}): ${redactSecrets(existing.text)}`);
  }
  if (updateIfExists && existing.json?.id) {
    const patched = await curlRequest({
      url: `https://api.github.com/repos/${repo}/releases/${existing.json.id}`,
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      bodyJson: {
        name,
        body,
        draft: false,
        prerelease: Boolean(prerelease),
      },
      maxTime: 30,
    });
    if (!patched.ok) {
      throw new Error(`GitHub 更新 Release (${tag}) 失败 (${patched.status}): ${redactSecrets(patched.text)}`);
    }
    return patched.json;
  }
  return existing.json;
}

async function uploadGitHubAsset(repo, token, release, fileName, filePath, contentType, skipIfSameSize = true) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "tilia-release-publisher",
  };
  const localSize = fs.statSync(filePath).size;
  for (const a of release.assets || []) {
    if (a.name === fileName) {
      if (skipIfSameSize && a.state === "uploaded" && a.size === localSize && a.browser_download_url) {
        console.log(`  [SKIP] GitHub 已存在同尺寸附件，跳过重传: ${fileName}`);
        return a.browser_download_url;
      }
      const del = await curlRequest({
        url: `https://api.github.com/repos/${repo}/releases/assets/${a.id}`,
        method: "DELETE",
        headers,
        maxTime: 30,
      });
      if (!del.ok && del.status !== 404) {
        throw new Error(`GitHub 删除旧附件 ${fileName} 失败 (${del.status})`);
      }
    }
  }
  const uploadBase = release.upload_url.replace(/\{.*$/, "");
  const uploadUrl = `${uploadBase}?name=${encodeURIComponent(fileName)}`;
  console.log(`  -> 正在上传至 GitHub: ${fileName}`);
  const up = await curlRequest({
    url: uploadUrl,
    method: "POST",
    headers: {
      ...headers,
      "Content-Type": contentType,
    },
    filePath,
    maxTime: 300,
  });
  if (!up.ok || !up.json?.browser_download_url) {
    throw new Error(`GitHub 上传 ${fileName} 失败 (${up.status}): ${redactSecrets(up.text)}`);
  }
  return up.json.browser_download_url;
}

async function ensureGitCodeRelease(repo, token, tag, name, notes, options = false) {
  const { recreate = false, prerelease = false } =
    typeof options === "boolean" ? { recreate: options, prerelease: false } : options || {};
  const base = `https://api.gitcode.com/api/v5/repos/${repo}`;
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    "User-Agent": "tilia-release-publisher",
  };
  if (recreate) {
    await curlRequest({
      url: `${base}/tags/${encodeURIComponent(tag)}`,
      method: "DELETE",
      headers: authHeaders,
      useProxy: false,
      maxTime: 30,
    });
  }
  const existing = await curlRequest({
    url: `${base}/releases/tags/${encodeURIComponent(tag)}`,
    headers: authHeaders,
    useProxy: false,
    maxTime: 30,
  });
  if (existing.ok && existing.json?.tag_name) {
    return existing.json;
  }
  const created = await curlRequest({
    url: `${base}/releases`,
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    bodyJson: {
      tag_name: tag,
      target_commitish: "main",
      name,
      body: notes,
      prerelease: Boolean(prerelease),
    },
    useProxy: false,
    maxTime: 30,
  });
  if (!created.ok) {
    throw new Error(`GitCode 创建 Release (${tag}) 失败 (${created.status}): ${redactSecrets(created.text)}`);
  }
  return created.json;
}

async function uploadGitCodeAsset(
  repo,
  token,
  tag,
  release,
  fileName,
  filePath,
  { skipIfSameSize = true, forceUpload = false, expectedSize = null, expectedSha256 = null } = {}
) {
  const base = `https://api.gitcode.com/api/v5/repos/${repo}`;
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    "User-Agent": "tilia-release-publisher",
  };
  const publicUrl = `https://gitcode.com/${repo}/releases/download/${tag}/${encodeURIComponent(fileName)}`;
  const existing = (release.assets || []).find(
    (a) => a.name === fileName && a.type !== "source" && a.id
  );
  if (existing && !forceUpload && skipIfSameSize) {
    const localSize = expectedSize ?? fs.statSync(filePath).size;
    const digestMatch =
      Boolean(expectedSha256) &&
      typeof existing.digest === "string" &&
      existing.digest.toLowerCase() === `sha256:${expectedSha256.toLowerCase()}`;
    const sizeMatch = typeof existing.size === "number" && existing.size === localSize;
    if (digestMatch || sizeMatch) {
      console.log(`  [SKIP] GitCode 已存在相同附件，跳过重传: ${fileName} (${digestMatch ? "sha256 匹配" : `size=${localSize} 匹配`})`);
      return publicUrl;
    }
  }
  if (existing) {
    await curlRequest({
      url: `${base}/releases/${encodeURIComponent(tag)}/attach_files/${existing.id}`,
      method: "DELETE",
      headers: authHeaders,
      useProxy: false,
      maxTime: 30,
    });
  }
  const upInfo = await curlRequest({
    url: `${base}/releases/${encodeURIComponent(tag)}/upload_url?file_name=${encodeURIComponent(fileName)}`,
    headers: authHeaders,
    useProxy: false,
    maxTime: 30,
  });
  if (!upInfo.ok || !upInfo.json?.url) {
    throw new Error(`GitCode 获取 ${fileName} upload_url 失败 (${upInfo.status}): ${redactSecrets(upInfo.text)}`);
  }
  console.log(`  -> 正在上传至 GitCode: ${fileName}`);
  const putRes = await curlRequest({
    url: upInfo.json.url,
    method: "PUT",
    headers: upInfo.json.headers || {},
    filePath,
    putFile: true,
    useProxy: false,
    maxTime: 300,
  });
  if (!putRes.ok) {
    throw new Error(`GitCode 上传 ${fileName} 失败 (${putRes.status}): ${redactSecrets(putRes.text)}`);
  }
  return publicUrl;
}

async function probeBinaryDownload(url, expectedMagicHex, useProxy) {
  const maxAttempts = PROBE_RETRY_DELAYS_MS.length + 1;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const tmpProbe = path.join(
      RELEASE_ROOT,
      `.tmp-probe-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.bin`
    );
    const args = [
      "-sS",
      "-L",
      "--ssl-no-revoke",
      "--connect-timeout",
      "15",
      "--max-time",
      "30",
      "-H",
      "User-Agent: Tilia-Release-Probe/1.0",
      "-r",
      "0-63",
      "-o",
      tmpProbe,
      "-w",
      "%{http_code}|%{content_type}|%{url_effective}",
    ];
    const proxyUrl = useProxy ? resolveProxyUrl() : "";
    if (proxyUrl) {
      args.push("--proxy", proxyUrl);
    } else if (!useProxy) {
      args.push("--noproxy", "*");
    }
    args.push(url);
    try {
      const res = await runCommandAsync("curl.exe", args, {
        timeoutMs: 45000,
        maxBuffer: 1024 * 1024,
      });
      const metaRaw = res.stdout.trim();
      const [codeStr, ctRaw = "", finalUrl = url] = metaRaw.split("|");
      const status = Number(codeStr) || 0;
      const ct = ctRaw.toLowerCase();
      const buf = fs.existsSync(tmpProbe) ? fs.readFileSync(tmpProbe) : Buffer.alloc(0);
      const okStatus = status === 200 || status === 206;
      const notHtml = !ct.includes("text/html");
      const magic = expectedMagicHex ? buf.subarray(0, expectedMagicHex.length / 2).toString("hex") : "";
      const magicOk = expectedMagicHex ? magic === expectedMagicHex : buf.length >= 16;
      if (!okStatus || !notHtml || !magicOk) {
        throw new Error(
          `无登录下载探活失败: ${url} -> status=${status}, content-type=${ct}, len=${buf.length}, magic=${magic}`
        );
      }
      return { status, finalUrl, contentType: ct };
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await sleep(PROBE_RETRY_DELAYS_MS[attempt - 1]);
      }
    } finally {
      removeFileSafe(tmpProbe);
    }
  }
  throw lastErr || new Error(`无登录下载探活失败: ${url}`);
}

async function probeJsonEndpoint(url, useProxy) {
  const res = await curlRequest({
    url,
    headers: { "User-Agent": "Tilia-Release-Probe/1.0" },
    useProxy,
    maxTime: 25,
  });
  const ct = (res.contentType || "").toLowerCase();
  if (!res.ok || ct.includes("text/html") || !res.json?.version || !res.json?.signature) {
    throw new Error(`清单探活失败 (${res.status}, ct=${ct}): ${url}`);
  }
  return res.json.version;
}

async function probeReleasesEndpoint(url, useProxy) {
  const res = await curlRequest({
    url,
    headers: { "User-Agent": "Tilia-Release-Probe/1.0" },
    useProxy,
    maxTime: 25,
  });
  const ct = (res.contentType || "").toLowerCase();
  if (!res.ok || ct.includes("text/html") || !Array.isArray(res.json) || !res.json[0]?.version) {
    throw new Error(`历史清单探活失败 (${res.status}, ct=${ct}): ${url}`);
  }
  return res.json[0].version;
}

export function updateReleasesHistory(releasesPath, entry) {
  let list = [];
  if (fs.existsSync(releasesPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(releasesPath, "utf8"));
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  const dedup = new Map();
  for (const item of list) {
    if (item && typeof item.version === "string" && !dedup.has(item.version)) {
      dedup.set(item.version, item);
    }
  }
  dedup.set(entry.version, entry);
  const merged = Array.from(dedup.values());
  merged.sort((a, b) => compareSemver(b.version, a.version));
  return merged;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(formatUsage());
    return;
  }
  const channelCfg = resolveChannelConfig(opts.channel);
  const env = loadEnvFile(path.join(RELEASE_ROOT, ".env.release"));
  const manifestPath = path.join(RELEASE_ROOT, channelCfg.manifestFilename);
  const releasesPath = path.join(RELEASE_ROOT, channelCfg.releasesFilename);

  if (opts.syncOnly) {
    // 仅同步当前通道已签发的清单：不重传安装包，不重新签发
    await syncManifests(
      env,
      `v${opts.version}`,
      null,
      manifestPath,
      releasesPath,
      channelCfg,
      { syncOnly: true }
    );
    return;
  }
  const privPem = fs.readFileSync(path.join(RELEASE_ROOT, "keys", "ed25519-private.pem"), "utf8");
  const pubMeta = JSON.parse(fs.readFileSync(path.join(RELEASE_ROOT, "public-key.json"), "utf8"));
  const tag = `v${opts.version}`;
  const releaseTitle = buildReleaseTitle(channelCfg.channel, opts.version);
  const releaseBody = buildReleaseBody(channelCfg.channel, opts.version, opts.notes);

  const specs = [
    {
      platform: "windows-x64",
      kind: "installer",
      filename: `Tilia-v${opts.version}-windows-x64-setup.exe`,
      contentType: "application/vnd.microsoft.portable-executable",
      magicHex: "4d5a",
      required: true,
    },
    {
      platform: "windows-x64",
      kind: "portable",
      filename: `Tilia-v${opts.version}-windows-x64-portable.zip`,
      contentType: "application/zip",
      magicHex: "504b",
      required: true,
    },
    {
      platform: "macos-arm64",
      kind: "installer",
      filename: `Tilia-v${opts.version}-macos-arm64.dmg`,
      contentType: "application/x-apple-diskimage",
      magicHex: "",
      required: false,
    },
    {
      platform: "macos-arm64",
      kind: "portable",
      filename: `Tilia-v${opts.version}-macos-arm64.zip`,
      contentType: "application/zip",
      magicHex: "504b",
      required: false,
    },
    {
      platform: "macos-x64",
      kind: "installer",
      filename: `Tilia-v${opts.version}-macos-x64.dmg`,
      contentType: "application/x-apple-diskimage",
      magicHex: "",
      required: false,
    },
    {
      platform: "macos-x64",
      kind: "portable",
      filename: `Tilia-v${opts.version}-macos-x64.zip`,
      contentType: "application/zip",
      magicHex: "504b",
      required: false,
    },
    {
      platform: "linux-x64",
      kind: "installer",
      filename: `Tilia-v${opts.version}-linux-x64.AppImage`,
      contentType: "application/vnd.appimage",
      magicHex: "7f454c46",
      required: false,
    },
    {
      platform: "linux-x64",
      kind: "portable",
      filename: `Tilia-v${opts.version}-linux-x64.tar.gz`,
      contentType: "application/gzip",
      magicHex: "1f8b",
      required: false,
    },
    {
      platform: "linux-arm64",
      kind: "installer",
      filename: `Tilia-v${opts.version}-linux-arm64.AppImage`,
      contentType: "application/vnd.appimage",
      magicHex: "7f454c46",
      required: false,
    },
    {
      platform: "linux-arm64",
      kind: "portable",
      filename: `Tilia-v${opts.version}-linux-arm64.tar.gz`,
      contentType: "application/gzip",
      magicHex: "1f8b",
      required: false,
    },
  ];

  // 发行版原生包（.deb / .rpm）随 Release 附件同步上传并探活，但不写入 latest.json 签名平台字段，
  // 以确保已发布桌面客户端的 Ed25519 规范签名负载 100% 向后兼容。
  const extraSpecs = [
    {
      platform: "linux-x64",
      kind: "deb",
      filename: `Tilia-v${opts.version}-linux-x64.deb`,
      contentType: "application/vnd.debian.binary-package",
      magicHex: "213c617263683e0a",
    },
    {
      platform: "linux-x64",
      kind: "rpm",
      filename: `Tilia-v${opts.version}-linux-x64.rpm`,
      contentType: "application/x-rpm",
      magicHex: "edabeedb",
    },
    {
      platform: "linux-arm64",
      kind: "deb",
      filename: `Tilia-v${opts.version}-linux-arm64.deb`,
      contentType: "application/vnd.debian.binary-package",
      magicHex: "213c617263683e0a",
    },
    {
      platform: "linux-arm64",
      kind: "rpm",
      filename: `Tilia-v${opts.version}-linux-arm64.rpm`,
      contentType: "application/x-rpm",
      magicHex: "edabeedb",
    },
  ];

  const activeAssets = [];
  const activeExtraAssets = [];
  console.log(`准备发布 ${tag} [channel=${channelCfg.channel}, rolling=${channelCfg.rollingTag}, prerelease=${channelCfg.prerelease}]:`);
  for (const spec of specs) {
    const filePath = path.join(opts.dist, spec.filename);
    if (!fs.existsSync(filePath)) {
      if (spec.required) {
        throw new Error(`未找到必需安装包产物: ${filePath}`);
      }
      continue;
    }
    const meta = sha256File(filePath);
    console.log(`  - [${spec.platform}/${spec.kind}] ${spec.filename} (${meta.size} bytes, sha256=${meta.sha256})`);
    activeAssets.push({
      ...spec,
      filePath,
      size: meta.size,
      sha256: meta.sha256,
      ghUrl: `https://github.com/${env.GITHUB_REPO}/releases/download/${tag}/${spec.filename}`,
      gcUrl: `https://gitcode.com/${env.GITCODE_REPO}/releases/download/${tag}/${spec.filename}`,
    });
  }
  for (const spec of extraSpecs) {
    const filePath = path.join(opts.dist, spec.filename);
    if (!fs.existsSync(filePath)) continue;
    const meta = sha256File(filePath);
    console.log(`  - [${spec.platform}/${spec.kind} (release-only)] ${spec.filename} (${meta.size} bytes, sha256=${meta.sha256})`);
    activeExtraAssets.push({
      ...spec,
      filePath,
      size: meta.size,
      sha256: meta.sha256,
      ghUrl: `https://github.com/${env.GITHUB_REPO}/releases/download/${tag}/${spec.filename}`,
      gcUrl: `https://gitcode.com/${env.GITCODE_REPO}/releases/download/${tag}/${spec.filename}`,
    });
  }

  const allUploadAssets = [...activeAssets, ...activeExtraAssets];

  let ghRelease = null;
  if (!opts.dryRun) {
    const uploadStart = Date.now();
    console.log(
      `==> 1-2/5 并行上传 GitHub (并发 ${GITHUB_CONCURRENCY}) 与 GitCode (并发 ${GITCODE_CONCURRENCY}) Release（共 ${allUploadAssets.length} 个附件）...`
    );

    const githubLane = async () => {
      const t0 = Date.now();
      const release = await ensureGitHubRelease(env.GITHUB_REPO, env.GITHUB_TOKEN, tag, {
        name: releaseTitle,
        body: releaseBody,
        prerelease: channelCfg.prerelease,
      });
      let done = 0;
      await runWithConcurrency(allUploadAssets, GITHUB_CONCURRENCY, async (item) => {
        const f0 = Date.now();
        item.ghUrl = await uploadGitHubAsset(
          env.GITHUB_REPO,
          env.GITHUB_TOKEN,
          release,
          item.filename,
          item.filePath,
          item.contentType,
          !opts.forceUpload
        );
        done += 1;
        console.log(`  [GH ${done}/${allUploadAssets.length}] ${item.filename} (${formatElapsed(Date.now() - f0)})`);
      });
      console.log(`  [GH 阶段完成] 耗时 ${formatElapsed(Date.now() - t0)}`);
      return release;
    };

    const gitcodeLane = async () => {
      const t0 = Date.now();
      const release = await ensureGitCodeRelease(
        env.GITCODE_REPO,
        env.GITCODE_TOKEN,
        tag,
        releaseTitle,
        releaseBody,
        { recreate: false, prerelease: channelCfg.prerelease }
      );
      let done = 0;
      await runWithConcurrency(allUploadAssets, GITCODE_CONCURRENCY, async (item) => {
        const f0 = Date.now();
        item.gcUrl = await uploadGitCodeAsset(
          env.GITCODE_REPO,
          env.GITCODE_TOKEN,
          tag,
          release,
          item.filename,
          item.filePath,
          {
            skipIfSameSize: !opts.forceUpload,
            forceUpload: opts.forceUpload,
            expectedSize: item.size,
            expectedSha256: item.sha256,
          }
        );
        done += 1;
        console.log(`  [GC ${done}/${allUploadAssets.length}] ${item.filename} (${formatElapsed(Date.now() - f0)})`);
      });
      console.log(`  [GC 阶段完成] 耗时 ${formatElapsed(Date.now() - t0)}`);
      return release;
    };

    [ghRelease] = await Promise.all([githubLane(), gitcodeLane()]);
    console.log(`  [上传阶段总计] 双源并行上传完成，耗时 ${formatElapsed(Date.now() - uploadStart)}`);

    const probeStart = Date.now();
    const probeTasks = [];
    for (const item of allUploadAssets) {
      probeTasks.push({ label: "GitCode", item, url: item.gcUrl, useProxy: false });
      probeTasks.push({ label: "GitHub", item, url: item.ghUrl, useProxy: true });
    }
    console.log(`==> 3/5 无登录直链探活校验（共 ${probeTasks.length} 条，并发 ${PROBE_CONCURRENCY}）...`);
    let probeDone = 0;
    await runWithConcurrency(probeTasks, PROBE_CONCURRENCY, async (task) => {
      const p0 = Date.now();
      await probeBinaryDownload(task.url, task.item.magicHex, task.useProxy);
      probeDone += 1;
      console.log(
        `  [OK ${probeDone}/${probeTasks.length}] ${task.label} (${task.item.platform}/${task.item.kind}, ${formatElapsed(Date.now() - p0)}): ${task.url}`
      );
    });
    console.log(`  [探活阶段总计] 耗时 ${formatElapsed(Date.now() - probeStart)}`);
  }

  const pubDate = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const platformsObj = {};
  for (const item of activeAssets) {
    if (!platformsObj[item.platform]) {
      platformsObj[item.platform] = {};
    }
    platformsObj[item.platform][item.kind] = {
      filename: item.filename,
      size: item.size,
      sha256: item.sha256,
      urls: [
        { region: "cn", label: "gitcode", url: item.gcUrl },
        { region: "global", label: "github", url: item.ghUrl },
      ],
    };
  }
  const extraPackagesObj = {};
  for (const item of activeExtraAssets) {
    if (!extraPackagesObj[item.platform]) {
      extraPackagesObj[item.platform] = {};
    }
    extraPackagesObj[item.platform][item.kind] = {
      filename: item.filename,
      size: item.size,
      sha256: item.sha256,
      urls: [
        { region: "cn", label: "gitcode", url: item.gcUrl },
        { region: "global", label: "github", url: item.ghUrl },
      ],
    };
  }
  const manifest = {
    manifest_version: 1,
    version: opts.version,
    pub_date: pubDate,
    notes: opts.notes,
    platforms: platformsObj,
  };
  manifest.signature = signManifest(manifest, privPem, pubMeta.publicKeyBase64);
  if (Object.keys(extraPackagesObj).length > 0) {
    manifest.extra_packages = extraPackagesObj;
    manifest.extra_signature = signExtraPackages(manifest, privPem, pubMeta.publicKeyBase64);
  }

  const manifestJsonText = JSON.stringify(manifest, null, 2) + "\n";
  const publicDir = path.join(RELEASE_ROOT, "public");
  fs.mkdirSync(publicDir, { recursive: true });

  const history = updateReleasesHistory(releasesPath, {
    version: manifest.version,
    pub_date: manifest.pub_date,
    notes: manifest.notes,
    platforms: manifest.platforms,
  });
  const releasesJsonText = JSON.stringify(history, null, 2) + "\n";

  fs.writeFileSync(manifestPath, manifestJsonText, "utf8");
  fs.writeFileSync(releasesPath, releasesJsonText, "utf8");
  fs.writeFileSync(path.join(publicDir, channelCfg.manifestFilename), manifestJsonText, "utf8");
  fs.writeFileSync(path.join(publicDir, channelCfg.releasesFilename), releasesJsonText, "utf8");
  console.log(
    `==> 4/5 已生成并签发 [${channelCfg.channel}] ${channelCfg.manifestFilename} 与 ${channelCfg.releasesFilename}（含自验通过）`
  );

  if (!opts.dryRun && !opts.skipPush) {
    await syncManifests(env, tag, ghRelease, manifestPath, releasesPath, channelCfg, { syncOnly: false });
  }
}

async function runGitLogged(args, { env = process.env, timeoutMs = 0 } = {}) {
  const res = await runCommandAsync("git", args, { env, timeoutMs, maxBuffer: 4 * 1024 * 1024 });
  const out = redactSecrets(res.stdout).trim();
  const err = redactSecrets(res.stderr).trim();
  if (out) console.log(out);
  if (err) console.log(err);
  return res;
}

/**
 * 同步仓库与清单附件。顺序：GitCode（国内主源，必须成功）优先，GitHub 尽力而为（失败仅告警）。
 * stable 与 nightly 通道完全隔离：nightly 绝不触碰 latest.json、releases.json 或 latest 滚动 tag。
 */
async function syncManifests(
  env,
  tag,
  ghReleaseIn,
  manifestPath,
  releasesPath,
  channelCfg,
  { syncOnly = false } = {}
) {
  const syncStart = Date.now();
  console.log(`==> 5/5 同步仓库与 [${channelCfg.channel}] 清单附件（GitCode 优先）...`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assertVersionMatchesChannel(String(manifest.version || ""), channelCfg.channel);
  const warnings = [];

  const manifestFiles = [
    channelCfg.manifestFilename,
    channelCfg.releasesFilename,
    `public/${channelCfg.manifestFilename}`,
    `public/${channelCfg.releasesFilename}`,
  ];
  const filesToStage = syncOnly
    ? manifestFiles
    : [...manifestFiles, "scripts/publish-release.mjs", "README.md"];
  await runGitLogged(["-C", RELEASE_ROOT, "add", ...filesToStage], { timeoutMs: 30000 });
  const stagedRes = await runCommandAsync(
    "git",
    ["-C", RELEASE_ROOT, "diff", "--cached", "--name-only"],
    { timeoutMs: 15000 }
  );
  if (stagedRes.stdout.trim()) {
    await runGitLogged(
      ["-C", RELEASE_ROOT, "commit", "-m", channelCfg.commitMessage(manifest.version)],
      { timeoutMs: 30000 }
    );
  }

  // 1) GitCode：直连推送 + 滚动通道 Release 附件（stable -> latest, nightly -> nightly）
  const gcStart = Date.now();
  const gcGitEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
  };
  await runGitLogged(["-C", RELEASE_ROOT, "-c", "http.proxy=", "push", "gitcode", "main"], {
    env: gcGitEnv,
    timeoutMs: 180000,
  });
  const gcRollingRel = await ensureGitCodeRelease(
    env.GITCODE_REPO,
    env.GITCODE_TOKEN,
    channelCfg.rollingTag,
    channelCfg.rollingReleaseName,
    channelCfg.rollingReleaseBody(tag),
    { recreate: true, prerelease: channelCfg.prerelease }
  );
  const [gcManifestUrl, gcReleasesUrl] = await Promise.all([
    uploadGitCodeAsset(
      env.GITCODE_REPO,
      env.GITCODE_TOKEN,
      channelCfg.rollingTag,
      gcRollingRel,
      channelCfg.manifestFilename,
      manifestPath,
      { skipIfSameSize: false }
    ),
    uploadGitCodeAsset(
      env.GITCODE_REPO,
      env.GITCODE_TOKEN,
      channelCfg.rollingTag,
      gcRollingRel,
      channelCfg.releasesFilename,
      releasesPath,
      { skipIfSameSize: false }
    ),
  ]);
  const [gcVer, relVer] = await Promise.all([
    probeJsonEndpoint(gcManifestUrl, false),
    probeReleasesEndpoint(gcReleasesUrl, false),
  ]);
  console.log(`  [OK] 清单可达 (${gcVer}): ${gcManifestUrl}`);
  console.log(`  [OK] 历史清单可达 (最新 ${relVer}): ${gcReleasesUrl}`);
  console.log(`  [GC 同步完成] 耗时 ${formatElapsed(Date.now() - gcStart)}`);

  // 2) GitHub：尽力而为，网络抖动不影响国内主链路
  const ghStart = Date.now();
  try {
    const ghBasicAuth = Buffer.from(`x-access-token:${env.GITHUB_TOKEN}`).toString("base64");
    registerSecret(ghBasicAuth);
    const ghGitEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${ghBasicAuth}`,
    };
    const ghGitArgs = [
      "-C",
      RELEASE_ROOT,
      "-c",
      "credential.helper=",
      "-c",
      "http.lowSpeedLimit=1000",
      "-c",
      "http.lowSpeedTime=40",
      "-c",
      "http.version=HTTP/1.1",
    ];
    const proxyUrl = resolveProxyUrl();
    if (proxyUrl) {
      ghGitArgs.push("-c", `http.proxy=${proxyUrl}`, "-c", `https.proxy=${proxyUrl}`);
    }
    ghGitArgs.push("push", "origin", "main");
    await runGitLogged(ghGitArgs, { env: ghGitEnv, timeoutMs: 45000 });
    const ghRelease =
      ghReleaseIn ||
      (await ensureGitHubRelease(env.GITHUB_REPO, env.GITHUB_TOKEN, tag, {
        name: buildReleaseTitle(channelCfg.channel, manifest.version),
        body: buildReleaseBody(channelCfg.channel, manifest.version, manifest.notes),
        prerelease: channelCfg.prerelease,
      }));
    await Promise.all([
      uploadGitHubAsset(
        env.GITHUB_REPO,
        env.GITHUB_TOKEN,
        ghRelease,
        channelCfg.manifestFilename,
        manifestPath,
        "application/json",
        false
      ),
      uploadGitHubAsset(
        env.GITHUB_REPO,
        env.GITHUB_TOKEN,
        ghRelease,
        channelCfg.releasesFilename,
        releasesPath,
        "application/json",
        false
      ),
    ]);

    if (channelCfg.isNightly) {
      // Nightly 通道额外维护独立的滚动 `nightly` Release（prerelease: true），绝不影响 GitHub /releases/latest
      const ghNightlyRollingRel = await ensureGitHubRelease(
        env.GITHUB_REPO,
        env.GITHUB_TOKEN,
        channelCfg.rollingTag,
        {
          name: channelCfg.rollingReleaseName,
          body: channelCfg.rollingReleaseBody(tag),
          prerelease: true,
          updateIfExists: true,
        }
      );
      await Promise.all([
        uploadGitHubAsset(
          env.GITHUB_REPO,
          env.GITHUB_TOKEN,
          ghNightlyRollingRel,
          channelCfg.manifestFilename,
          manifestPath,
          "application/json",
          false
        ),
        uploadGitHubAsset(
          env.GITHUB_REPO,
          env.GITHUB_TOKEN,
          ghNightlyRollingRel,
          channelCfg.releasesFilename,
          releasesPath,
          "application/json",
          false
        ),
      ]);
      const rawUrl = `https://raw.githubusercontent.com/${env.GITHUB_REPO}/main/${channelCfg.manifestFilename}`;
      const rollingManifestUrl = `https://github.com/${env.GITHUB_REPO}/releases/download/${channelCfg.rollingTag}/${channelCfg.manifestFilename}`;
      const rollingReleasesUrl = `https://github.com/${env.GITHUB_REPO}/releases/download/${channelCfg.rollingTag}/${channelCfg.releasesFilename}`;
      const [rawVer, rollingVer, rollingRelVer] = await Promise.all([
        probeJsonEndpoint(rawUrl, true),
        probeJsonEndpoint(rollingManifestUrl, true),
        probeReleasesEndpoint(rollingReleasesUrl, true),
      ]);
      console.log(`  [OK] 清单可达 (${rawVer}): ${rawUrl}`);
      console.log(`  [OK] Nightly 滚动清单可达 (${rollingVer}): ${rollingManifestUrl}`);
      console.log(`  [OK] Nightly 历史清单可达 (最新 ${rollingRelVer}): ${rollingReleasesUrl}`);
    } else {
      const endpoints = [
        `https://raw.githubusercontent.com/${env.GITHUB_REPO}/main/${channelCfg.manifestFilename}`,
        `https://github.com/${env.GITHUB_REPO}/releases/latest/download/${channelCfg.manifestFilename}`,
      ];
      const versions = await Promise.all(endpoints.map((url) => probeJsonEndpoint(url, true)));
      endpoints.forEach((url, idx) => {
        console.log(`  [OK] 清单可达 (${versions[idx]}): ${url}`);
      });
    }
    console.log(`  [GH 同步完成] 耗时 ${formatElapsed(Date.now() - ghStart)}`);
  } catch (err) {
    warnings.push(`GitHub 同步未完成 (${formatElapsed(Date.now() - ghStart)}): ${redactSecrets(String(err.message || err).split("\n")[0])}`);
  }

  console.log(`  [同步总计] 耗时 ${formatElapsed(Date.now() - syncStart)}`);
  if (warnings.length) {
    for (const w of warnings) console.warn(`  [WARN] ${w}`);
    console.warn(`发布完成（含告警，GitCode 主源已就绪，可稍后用 --sync-only 补齐 GitHub）: ${tag} [${channelCfg.channel}]`);
    process.exitCode = 2;
  } else {
    console.log(`发布完成: ${tag} [${channelCfg.channel}]`);
  }
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main().catch((err) => {
    console.error("发布失败:", redactSecrets(err?.stack || err?.message || err));
    process.exit(1);
  });
}
