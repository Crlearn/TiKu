#!/usr/bin/env node
/**
 * 一键打包 NSIS 安装包
 *
 *   npm run bundle
 *
 * 流程：检查 exe 占用 → 删旧安装包 → 删 dist → tauri build → 列出产物。
 * 只清 bundle 目录与前端 dist，不动 cargo 缓存（target/release 里除 bundle
 * 之外的编译产物保留，这样打包是增量的，不会每次全量重编）。
 */
import { existsSync, readdirSync, rmSync, statSync, openSync, closeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDir = join(appDir, "src-tauri", "target", "release", "bundle");
const distDir = join(appDir, "dist");
const exePath = join(appDir, "src-tauri", "target", "release", "app.exe");

const log = (msg) => console.log(`\x1b[36m[bundle]\x1b[0m ${msg}`);
const fail = (msg) => {
  console.error(`\x1b[31m[bundle] ${msg}\x1b[0m`);
  process.exit(1);
};

/** Windows 下被占用的文件无法以读写方式打开 */
function isLocked(path) {
  if (!existsSync(path)) return false;
  try {
    closeSync(openSync(path, "r+"));
    return false;
  } catch {
    return true;
  }
}

/** 拿一个大概的体积字符串 */
function sizeText(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

/**
 * 递归删目录。某些环境（沙箱、安全软件）会拦截 node 的批量删除，
 * 这时退回系统命令再试一次。
 */
function removeDir(path) {
  if (!existsSync(path)) return;
  try {
    rmSync(path, { recursive: true, force: true });
    return;
  } catch (e) {
    const [cmd, args] =
      process.platform === "win32"
        ? [
            "powershell",
            ["-NoProfile", "-Command", `Remove-Item -LiteralPath '${path}' -Recurse -Force`],
          ]
        : ["rm", ["-rf", path]];
    const r = spawnSync(cmd, args, { stdio: "inherit" });
    if (r.status !== 0 || existsSync(path)) throw e;
  }
}

// 1. 前置检查：release 版正在运行时，链接阶段会写不进 exe
if (isLocked(exePath)) {
  fail(
    "release 版 app.exe 正在运行，先关掉它再打包。\n" +
      "        （任务管理器结束 app.exe / TiKu.exe，或者关掉桌面图标开着的窗口）",
  );
}

// 2. 清旧安装包（只删 bundle 下的产物，不碰编译缓存）
if (existsSync(bundleDir)) {
  const old = [];
  for (const sub of readdirSync(bundleDir)) {
    const dir = join(bundleDir, sub);
    try {
      for (const f of readdirSync(dir)) {
        if (f.endsWith(".exe") || f.endsWith(".msi")) old.push(`${sub}/${f}`);
      }
    } catch {
      /* 不是目录就跳过 */
    }
  }
  rmSync(bundleDir, { recursive: true, force: true });
  log(old.length ? `已清除旧安装包：${old.join("、")}` : "已清除旧的 bundle 目录");
} else {
  log("没有旧安装包需要清理");
}

// 3. 清前端产物（避免残留旧 chunk）
removeDir(distDir);
log("已清空 dist");

// 4. 打包（tauri 内部会跑 beforeBuildCommand = npm run build）
log("开始打包 NSIS，Rust 增量编译可能需要几分钟，请稍等…");
const build = spawnSync("npx", ["tauri", "build"], {
  cwd: appDir,
  stdio: "inherit",
  shell: true,
  env: { ...process.env, CARGO_INCREMENTAL: "0", CARGO_BUILD_JOBS: "1" },
});
if (build.status !== 0) fail(`打包失败（退出码 ${build.status}）`);

// 5. 列产物
const outputs = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(exe|msi)$/.test(name)) outputs.push(p);
  }
};
if (existsSync(bundleDir)) walk(bundleDir);

if (!outputs.length) fail("打包结束但没找到安装包，检查 tauri.conf.json 的 bundle.targets");

const stamp = (p) => new Date(statSync(p).mtime).toLocaleString("zh-CN", { hour12: false });
console.log("");
for (const p of outputs) {
  console.log(`\x1b[32m✓ 安装包\x1b[0m ${p}`);
  console.log(`          ${sizeText(statSync(p).size)} · ${stamp(p)}`);
}
console.log("");
log("完成。安装包可直接双击安装，会覆盖上一个版本。");
process.exit(0);
