# 性能基线

> 只记**实测过**的数字，写清怎么量的、什么时候量的。改动涉及 IPC 通道、图片链路、
> 队列构建时，先照本文件重跑一遍再改，别凭感觉说「快了」。

## 一. 怎么跑

```
# 1. 带调试端口起界面
WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 npm run tauri dev

# 2. 另开一个窗口
cd app && node _verify/cdp-perf.cjs
```

脚本自己做完这几件事：造一张「看起来是 PNG」的大图（后端只嗅前 8 个字节，不解码）→
走 raw 通道上传 → 读回来逐段比对字节 → 报耗时与内存；再用同一批字节估一遍旧写法的体积；
最后往编辑器里真粘贴一张 10 MB 图片，看图片节点有没有出来、盘上有没有落 10 MB 文件。
跑完会打印本次新增的 asset id，`data/media/<id>` 要手工删（脚本不替你删盘上的文件）。

内存另有一条独立采样（脚本跑的时候在另一个窗口开）：

```powershell
$out = "D:\Develop\TiKu\app\_verify\perf-rss.log"
while ($true) {
  $p = Get-Process app -ErrorAction SilentlyContinue
  if ($p) { "{0} {1}" -f (Get-Date -Format "HH:mm:ss.fff"), $p.WorkingSet64 | Add-Content -Path $out -Encoding utf8 }
  Start-Sleep -Milliseconds 100
}
```

## 二. 基线（2026-12-01，debug 构建）

环境：Windows 11 + WebView2、Rust 1.100.1 debug、本机 D 盘；`tauri dev` 起来的热态，
不是 `--release`。**release 会比这快，但内存量的级不变**——这里的用途是抓「涨了几倍」，
不是标定绝对值。

| 数据量 | 上传（save_media） | 读回（read_media） | JS 堆 | ArrayBuffer 峰值 |
|---|---|---|---|---|
| 1 MB | 24 ms | 14 ms | 13.1 MB | 20.5 MB |
| 10 MB | 151 ms | 93 ms | 13.1 MB | 47.5 MB |

- 耗时是 `performance.now()` 包住一次 `invoke`，含序列化、跨进程、落盘/读盘。
  连跑几轮波动在 ±10 ms 内。
- **JS 堆全程不动**（13.1 MB）：图片字节记在 V8 的 backing store 里，`JSHeapUsedSize` 看不到，
  要看 `Runtime.getHeapUsage().backingStorageSize`。只盯 JS 堆会得出「传 10 MB 不占内存」的错误结论。
- ArrayBuffer 峰值 47.5 MB ≈ 源图 10 MB + 发出去时的副本 + 读回来的 10 MB + Blob 一份，
  传完即回落。20 MB（当前上限）最坏约在这个量级的两倍。

进程内存（`app.exe` 的 WorkingSet，100 ms 采样一次，覆盖 1 MB → 10 MB → 粘贴三轮）：

| | 数值 |
|---|---|
| 基线 | 38.6 MB |
| 峰值 | 114.2 MB |
| 传完回落 | 38.6 MB |

峰值比「10 MB 的几倍」还高一截，是因为 webview 侧和 Rust 侧各自持有请求体副本，
再加上 debug 构建不做内联优化；采样间隔 100 ms，也很难卡在真正的最高点上。
要压这条曲线，得从「别把整块字节读进内存」入手，不是换通道能解决的。

## 三. raw 通道与 JSON 通道的差别

旧写法 `invoke("save_media", { data: bytes })` 走 JSON 通道：`Uint8Array` 被展开成
`[137,80,78,71,…]` 这样的数字数组。同样的字节，请求体变成 **3.57 倍**：

| 数据量 | raw（现在） | JSON（旧） |
|---|---|---|
| 1 MB | 1 MB | 3.57 MB |
| 10 MB | 10 MB | 35.70 MB（外推） |

1 MB 这一档，JS 侧光是把字节摊成数组就要 28 ms、`JSON.stringify` 再要 11 ms，
到了 10 MB 就是 8~10 倍的时间，之后 Rust 还要把 3570 万个数字逐个解析回 `u8`。
这就是换通道的全部理由：**体积一比一，且两端都不必再拆数字**。

顺带一条防回归：现在 `invoke("save_media", { data })` 会被后端直接拒绝并返回
「只收原始字节」——脚本第一步就查这个，报错说明跑的是旧二进制，后面的数字都不算数。

## 四. 这条基线没覆盖什么

- 大库（上万张卡）下 `list_cards` / `search_cards` / `build_queue` 的耗时。
  要测得先造量级正确的数据，另开一轮。
- `render_formula_png`（MathJax SVG → resvg → PNG）的耗时，公式卡多了才成为瓶颈。
- 备份/导出（`backup_now` / `export_json`）在几十 MB 库上的时间与内存。
- release 构建的对照数。
