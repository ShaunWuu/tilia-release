#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RELEASE_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = {
    version: "",
    dist: path.resolve(RELEASE_ROOT, "..", "downmark", "dist"),
    notes: "",
    notesFile: "",
    dryRun: false,
    skipPush: false,
    forceUpload: false,
    syncOnly: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--version" && argv[i + 1]) {
      opts.version = argv[++i].replace(/^v/i, "").trim();
    } else if (arg === "--dist" && argv[i + 1]) {
      opts.dist = path.resolve(argv[++i]);
    } else if (arg === "--notes" && argv[i + 1]) {
      opts.notes = argv[++i];
    } else if (arg === "--notes-file" && argv[i + 1]) {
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
  if (!/^\d+\.\d+\.\d+$/.test(opts.version)) {
    throw new Error(`请通过 --version 指定合法的语义化版本号 (x.y.z)，当前: "${opts.version}"`);
  }
  if (opts.notesFile) {
    opts.notes = fs.readFileSync(opts.notesFile, "utf8").trim();
  }
  if (!opts.notes) {
    opts.notes = `Tilia v${opts.version} 常规更新与体验优化。`;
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

function signManifest(manifest, privateKeyPem, publicKeyBase64) {
  const payload = canonicalSigningPayload(manifest);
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
    throw new Error("Ed25519 本地签名自检失败");
  }
  return sig.toString("base64");
}

function resolveProxyUrl() {
  return process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || "";
}

function curlRequest({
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

  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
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
        const out = execFileSync("curl.exe", args, {
          encoding: "buffer",
          maxBuffer: 20 * 1024 * 1024,
        });
        const textAll = out.toString("utf8");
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
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 1500);
        }
      }
    }
    throw new Error(`请求失败 (${method} ${url}): ${lastErr?.message || "unknown error"}`);
  } finally {
    if (fs.existsSync(tmpCfg)) fs.unlinkSync(tmpCfg);
    if (tmpJson && fs.existsSync(tmpJson)) fs.unlinkSync(tmpJson);
  }
}

function ensureGitHubRelease(repo, token, tag, version, notes) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "tilia-release-publisher",
  };
  const existing = curlRequest({
    url: `https://api.github.com/repos/${repo}/releases/tags/${tag}`,
    headers,
    maxTime: 30,
  });
  if (existing.status === 404) {
    const created = curlRequest({
      url: `https://api.github.com/repos/${repo}/releases`,
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      bodyJson: {
        tag_name: tag,
        target_commitish: "main",
        name: `Tilia v${version}`,
        body: notes,
        draft: false,
        prerelease: false,
      },
      maxTime: 30,
    });
    if (!created.ok) {
      throw new Error(`GitHub 创建 Release 失败 (${created.status}): ${created.text}`);
    }
    return created.json;
  }
  if (!existing.ok) {
    throw new Error(`GitHub 查询 Release 失败 (${existing.status}): ${existing.text}`);
  }
  return existing.json;
}

function uploadGitHubAsset(repo, token, release, fileName, filePath, contentType, skipIfSameSize = true) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "tilia-release-publisher",
  };
  const localSize = fs.statSync(filePath).size;
  for (const a of release.assets || []) {
    if (a.name === fileName) {
      if (skipIfSameSize && a.state === "uploaded" && a.size === localSize && a.browser_download_url) {
        console.log(`  -> GitHub 已存在同尺寸附件，跳过重传: ${fileName}`);
        return a.browser_download_url;
      }
      const del = curlRequest({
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
  const up = curlRequest({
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
    throw new Error(`GitHub 上传 ${fileName} 失败 (${up.status}): ${up.text}`);
  }
  return up.json.browser_download_url;
}

function ensureGitCodeRelease(repo, token, tag, name, notes, recreate = false) {
  const base = `https://api.gitcode.com/api/v5/repos/${repo}`;
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    "User-Agent": "tilia-release-publisher",
  };
  if (recreate) {
    curlRequest({
      url: `${base}/tags/${encodeURIComponent(tag)}`,
      method: "DELETE",
      headers: authHeaders,
      useProxy: false,
      maxTime: 30,
    });
  }
  const existing = curlRequest({
    url: `${base}/releases/tags/${encodeURIComponent(tag)}`,
    headers: authHeaders,
    useProxy: false,
    maxTime: 30,
  });
  if (existing.ok && existing.json?.tag_name) {
    return existing.json;
  }
  const created = curlRequest({
    url: `${base}/releases`,
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    bodyJson: {
      tag_name: tag,
      target_commitish: "main",
      name,
      body: notes,
      prerelease: false,
    },
    useProxy: false,
    maxTime: 30,
  });
  if (!created.ok) {
    throw new Error(`GitCode 创建 Release (${tag}) 失败 (${created.status}): ${created.text}`);
  }
  return created.json;
}

function uploadGitCodeAsset(repo, token, tag, release, fileName, filePath) {
  const base = `https://api.gitcode.com/api/v5/repos/${repo}`;
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    "User-Agent": "tilia-release-publisher",
  };
  const existing = (release.assets || []).find(
    (a) => a.name === fileName && a.type !== "source" && a.id
  );
  if (existing) {
    curlRequest({
      url: `${base}/releases/${encodeURIComponent(tag)}/attach_files/${existing.id}`,
      method: "DELETE",
      headers: authHeaders,
      useProxy: false,
      maxTime: 30,
    });
  }
  const upInfo = curlRequest({
    url: `${base}/releases/${encodeURIComponent(tag)}/upload_url?file_name=${encodeURIComponent(fileName)}`,
    headers: authHeaders,
    useProxy: false,
    maxTime: 30,
  });
  if (!upInfo.ok || !upInfo.json?.url) {
    throw new Error(`GitCode 获取 ${fileName} upload_url 失败 (${upInfo.status}): ${upInfo.text}`);
  }
  console.log(`  -> 正在上传至 GitCode: ${fileName}`);
  const putRes = curlRequest({
    url: upInfo.json.url,
    method: "PUT",
    headers: upInfo.json.headers || {},
    filePath,
    putFile: true,
    useProxy: false,
    maxTime: 300,
  });
  if (!putRes.ok) {
    throw new Error(`GitCode 上传 ${fileName} 失败 (${putRes.status}): ${putRes.text}`);
  }
  return `https://gitcode.com/${repo}/releases/download/${tag}/${encodeURIComponent(fileName)}`;
}

function probeBinaryDownload(url, expectedMagicHex, useProxy) {
  const tmpProbe = path.join(RELEASE_ROOT, `.tmp-probe-${process.pid}-${Date.now()}.bin`);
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
    const metaRaw = execFileSync("curl.exe", args, { encoding: "utf8" }).trim();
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
  } finally {
    if (fs.existsSync(tmpProbe)) {
      fs.unlinkSync(tmpProbe);
    }
  }
}

function probeJsonEndpoint(url, useProxy) {
  const res = curlRequest({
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

function probeReleasesEndpoint(url, useProxy) {
  const res = curlRequest({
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

function updateReleasesHistory(releasesPath, entry) {
  let list = [];
  if (fs.existsSync(releasesPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(releasesPath, "utf8"));
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  const filtered = list.filter((item) => item.version !== entry.version);
  filtered.unshift(entry);
  return filtered;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = loadEnvFile(path.join(RELEASE_ROOT, ".env.release"));

  if (opts.syncOnly) {
    // 仅同步已签发的清单：不重传安装包，不重新签发
    syncManifests(
      env,
      `v${opts.version}`,
      null,
      path.join(RELEASE_ROOT, "latest.json"),
      path.join(RELEASE_ROOT, "releases.json")
    );
    return;
  }
  const privPem = fs.readFileSync(path.join(RELEASE_ROOT, "keys", "ed25519-private.pem"), "utf8");
  const pubMeta = JSON.parse(fs.readFileSync(path.join(RELEASE_ROOT, "public-key.json"), "utf8"));
  const tag = `v${opts.version}`;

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
  console.log(`准备发布 ${tag}:`);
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
    console.log("==> 1/5 上传 GitHub Release...");
    ghRelease = ensureGitHubRelease(env.GITHUB_REPO, env.GITHUB_TOKEN, tag, opts.version, opts.notes);
    for (const item of allUploadAssets) {
      item.ghUrl = uploadGitHubAsset(
        env.GITHUB_REPO,
        env.GITHUB_TOKEN,
        ghRelease,
        item.filename,
        item.filePath,
        item.contentType,
        !opts.forceUpload
      );
    }

    console.log("==> 2/5 上传 GitCode Release...");
    const gcRelease = ensureGitCodeRelease(
      env.GITCODE_REPO,
      env.GITCODE_TOKEN,
      tag,
      `Tilia ${tag}`,
      opts.notes,
      false
    );
    for (const item of allUploadAssets) {
      item.gcUrl = uploadGitCodeAsset(
        env.GITCODE_REPO,
        env.GITCODE_TOKEN,
        tag,
        gcRelease,
        item.filename,
        item.filePath
      );
    }

    console.log("==> 3/5 无登录直链探活校验...");
    for (const item of allUploadAssets) {
      probeBinaryDownload(item.gcUrl, item.magicHex, false);
      console.log(`  [OK] GitCode (${item.platform}/${item.kind}): ${item.gcUrl}`);
      probeBinaryDownload(item.ghUrl, item.magicHex, true);
      console.log(`  [OK] GitHub (${item.platform}/${item.kind}): ${item.ghUrl}`);
    }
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
  const manifest = {
    manifest_version: 1,
    version: opts.version,
    pub_date: pubDate,
    notes: opts.notes,
    platforms: platformsObj,
  };
  manifest.signature = signManifest(manifest, privPem, pubMeta.publicKeyBase64);

  const latestJsonText = JSON.stringify(manifest, null, 2) + "\n";
  const latestPath = path.join(RELEASE_ROOT, "latest.json");
  const releasesPath = path.join(RELEASE_ROOT, "releases.json");
  const publicDir = path.join(RELEASE_ROOT, "public");
  fs.mkdirSync(publicDir, { recursive: true });

  const history = updateReleasesHistory(releasesPath, {
    version: manifest.version,
    pub_date: manifest.pub_date,
    notes: manifest.notes,
    platforms: manifest.platforms,
  });
  const releasesJsonText = JSON.stringify(history, null, 2) + "\n";

  fs.writeFileSync(latestPath, latestJsonText, "utf8");
  fs.writeFileSync(releasesPath, releasesJsonText, "utf8");
  fs.writeFileSync(path.join(publicDir, "latest.json"), latestJsonText, "utf8");
  fs.writeFileSync(path.join(publicDir, "releases.json"), releasesJsonText, "utf8");
  console.log("==> 4/5 已生成并签发 latest.json 与 releases.json（含自验通过）");

  if (!opts.dryRun && !opts.skipPush) {
    syncManifests(env, tag, ghRelease, latestPath, releasesPath);
  }
}

/**
 * 同步仓库与清单附件。顺序：GitCode（国内主源，必须成功）优先，GitHub 尽力而为（失败仅告警）。
 */
function syncManifests(env, tag, ghReleaseIn, latestPath, releasesPath) {
  console.log("==> 5/5 同步仓库与清单附件（GitCode 优先）...");
  const manifest = JSON.parse(fs.readFileSync(latestPath, "utf8"));
  const warnings = [];

  execFileSync(
    "git",
    ["-C", RELEASE_ROOT, "add", "latest.json", "releases.json", "public/latest.json", "public/releases.json", "scripts/publish-release.mjs", "README.md"],
    { stdio: "inherit" }
  );
  const statusOut = execFileSync("git", ["-C", RELEASE_ROOT, "status", "--porcelain", "--untracked-files=no"], {
    encoding: "utf8",
  }).trim();
  if (statusOut) {
    execFileSync("git", ["-C", RELEASE_ROOT, "commit", "-m", `chore(release): publish ${tag}`], {
      stdio: "inherit",
    });
  }

  // 1) GitCode：直连推送 + 滚动 latest Release 附件（国内客户端与官网服务器的主源）
  execFileSync("git", ["-C", RELEASE_ROOT, "-c", "http.proxy=", "push", "gitcode", "main"], {
    stdio: "inherit",
    timeout: 180000,
  });
  const gcLatestRel = ensureGitCodeRelease(
    env.GITCODE_REPO,
    env.GITCODE_TOKEN,
    "latest",
    "Latest Manifest",
    `Latest manifest pointer (${tag})`,
    true
  );
  const gcLatestUrl = uploadGitCodeAsset(
    env.GITCODE_REPO,
    env.GITCODE_TOKEN,
    "latest",
    gcLatestRel,
    "latest.json",
    latestPath
  );
  const gcReleasesUrl = uploadGitCodeAsset(
    env.GITCODE_REPO,
    env.GITCODE_TOKEN,
    "latest",
    gcLatestRel,
    "releases.json",
    releasesPath
  );
  const gcVer = probeJsonEndpoint(gcLatestUrl, false);
  console.log(`  [OK] 清单可达 (${gcVer}): ${gcLatestUrl}`);
  const relVer = probeReleasesEndpoint(gcReleasesUrl, false);
  console.log(`  [OK] 历史清单可达 (最新 ${relVer}): ${gcReleasesUrl}`);

  // 2) GitHub：尽力而为，网络抖动不影响国内主链路
  try {
    const ghGitArgs = ["-C", RELEASE_ROOT, "-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=40", "-c", "http.version=HTTP/1.1"];
    const proxyUrl = resolveProxyUrl();
    if (proxyUrl) {
      ghGitArgs.push("-c", `http.proxy=${proxyUrl}`, "-c", `https.proxy=${proxyUrl}`);
    }
    ghGitArgs.push("push", "origin", "main");
    execFileSync("git", ghGitArgs, { stdio: "inherit", timeout: 180000 });
    const ghRelease =
      ghReleaseIn ||
      ensureGitHubRelease(env.GITHUB_REPO, env.GITHUB_TOKEN, tag, manifest.version, manifest.notes);
    uploadGitHubAsset(env.GITHUB_REPO, env.GITHUB_TOKEN, ghRelease, "latest.json", latestPath, "application/json", false);
    uploadGitHubAsset(env.GITHUB_REPO, env.GITHUB_TOKEN, ghRelease, "releases.json", releasesPath, "application/json", false);
    const endpoints = [
      `https://raw.githubusercontent.com/${env.GITHUB_REPO}/main/latest.json`,
      `https://github.com/${env.GITHUB_REPO}/releases/latest/download/latest.json`,
    ];
    for (const url of endpoints) {
      const ver = probeJsonEndpoint(url, true);
      console.log(`  [OK] 清单可达 (${ver}): ${url}`);
    }
  } catch (err) {
    warnings.push(`GitHub 同步未完成: ${String(err.message || err).split("\n")[0]}`);
  }

  if (warnings.length) {
    for (const w of warnings) console.warn(`  [WARN] ${w}`);
    console.warn(`发布完成（含告警，GitCode 主源已就绪，可稍后用 --sync-only 补齐 GitHub）: ${tag}`);
    process.exitCode = 2;
  } else {
    console.log(`发布完成: ${tag}`);
  }
}

main().catch((err) => {
  console.error("发布失败:", err);
  process.exit(1);
});
