# 云同步：WebDAV 与百度网盘

两条通道并存，界面上是「网盘同步」区块右上角的一个切换，共用同一组按钮和远端文件列表。
之所以不做成抽象层：两套协议的连接方式差得太远（一个是账号密码 + 一次 PUT，一个是 OAuth + 三步分片），
硬抽象出来只会变成一个到处是 if 的壳子。

## 共同点

出入参统一成 `CloudFile { name, bytes, modified }`，所以上传、列远端、下载三处前端逻辑完全复用：

| 动作 | WebDAV | 百度网盘 |
|---|---|---|
| 测试连接 | `PROPFIND` 列目录 | `uinfo` 取昵称 + `quota` 取容量 |
| 上传 | 一个 `PUT` 传 zip | precreate → 分片 → create |
| 列远端 | `PROPFIND` 解析 XML | `method=list` 取 JSON |
| 下载 | `GET` 直取 | `filemetas` 换 dlink 再 `GET` |
| 删除 | `DELETE` | `method=delete`（`async=0` 同步执行） |

上传的东西一样：`data/backups/<时间戳>/` 打成 zip，网盘上一份备份就是一个文件，手机网盘 App 能直接下。

## 远端保留策略

本地备份每次都会按「保留 N 份」清旧的，网盘那侧原先没有任何约束——备份一次多一个 zip，
越攒越多，最后得去网盘客户端里一个个删。现在两边对齐：

- **上传后自动清**：`cloud_upload` / `baidu_upload` 都带 `keep`，传完立刻列出远端目录，
  按名字倒序（备份名带时间戳，字典序即时间序）只留最新 `keep` 份，其余逐个删。
  返回 `UploadResult { file, removed, prune_warning }`——清理失败**不算上传失败**，
  只把原因塞进 `prune_warning`，界面照样说「已上传」再补一句哪儿没清干净。
- **只删自己的**：`webdav::prune_targets` 只认 `tiku-*.zip`，用户往同一个目录里放别的东西不会被误删。
- **手动单条删**：远端文件列表每行一个「删除」，先弹确认框（远端删了拿不回来），
  确认后才发请求；删成功当场从列表里去掉那一行。没做「勾选批量删」——自动保留已经覆盖了主要场景，
  批量删要多一层选择态和全选逻辑，收益不大。

两处坑：百度删除用 `async=0` 让它同步删，异步会返回 taskid，还得再查任务状态，为删个旧包不值当；
确认框叠在数据面板之上，面板的 Esc 监听要避开它，否则按一下 Esc 会把两个框一起关掉。

## 凭据存放

三个文件，分开的原因是「谁写的」不一样：

- `data/cloud.json` —— WebDAV 的地址、账号、应用密码，界面里填；
- `data/baidu.json` —— 开放平台的 AppID / AppKey / SecretKey / SignKey，手工填，界面不显示；
- `data/baidu_token.json` —— 授权拿到的 token，程序自己写，过期自动用 refresh_token 续。

三个都在 `data/` 根下、不在 `data/backups/` 里，所以**不会**被备份、导出、上传带出去。
`backup_now` 只复制 `tiku.db` 和 `media/`，`export_*` 只 dump 数据库表，都碰不到它们。

## 百度网盘为什么填 `redirect_uri=oob`

桌面端没有公网域名。`oob`（out of band）让授权页直接把 code 显示出来，用户复制粘贴回界面，
不需要起本地监听、不需要服务器。`display=popup` 是百度文档里标注「适用于桌面软件应用」的取值。

流程：

1. 点「打开百度授权页」→ 系统浏览器跳到 `openapi.baidu.com/oauth/2.0/authorize`；
2. 用户登录并同意 → 页面显示一串 code（**10 分钟内有效、只能用一次**）；
3. 粘进界面的输入框 → 后端拿它换 `access_token`（30 天）和 `refresh_token`（10 年）。

将来若要换成环回地址（体验更好，浏览器自动跳回，用户不用复制）：
把 `baidu.json` 里的 `redirectUri` 改成 `http://127.0.0.1:<端口>/oauth/baidu`，
在 Tauri 里起临时监听接 code，同时在百度控制台登记同一个值——两边必须一字不差。

## 百度那边的三条硬约束

1. **目录限制**：第三方应用只能读写 `/apps/<应用名>/` 下面，根目录和别人的目录一律无权。
   所以 `remote_dir` 默认 `/apps/TiKu`，且可改——应用名是建应用时填的，未必叫 TiKu。
   写错了百度回 `errno -7`。
2. **分片固定 4 MB**：普通用户的上限就是 4 MB，所以哪怕 5 MB 的文件也要切两块，
   `block_list` 里放每块的 MD5。`block_md5s` 对空输入也给一个块，否则数组是空的。
3. **下载要带 UA**：GET dlink 时响应超过 20 MB 必须带 `User-Agent: pan.baidu.com`，
   不带会被拒。`baidu::download` 一律带上。

`errno` 是百度的真实错误通道，HTTP 经常也是 200，所以判断成功与否看 body 里的 `errno` 而不是状态码。

## 启动时检查云端更新（2026-12-02）

- 应用启动会查一次云端最新备份的时间（WebDAV 配置了走 WebDAV，否则百度已登录走百度），
  与本地 `tiku.db` 的文件改动时间比较。云端比本地新 90 秒以上（百度时间串只精确到分钟，留余量）
  就在列表顶上出一条提示：「云端有更新的备份（时间 · 通道）」。
- 只提示不自动恢复。点「恢复到最新」先下载到备份目录，再走既有恢复流程
  （覆盖前自动存 `恢复前-…` 快照、二次确认）。点 × 本次运行不再提示。
- 时间串解析在 `backup.rs::parse_cloud_time`，支持 RFC 1122（GMT）与百度东八区 `YYYY-MM-DD HH:MM` 两种。
- 这是「多台机器轮着用 + 单向拉取」的简化同步：谁学习完谁上传备份，别的机器启动时拉最新。
  不是双向合并——两台机器都本地改过再互传，后传的会覆盖先传的，靠「恢复前」快照兜底。

## 已知限制

- 百度上传是「整份 zip 读进内存再切片」，备份包几十 MB 时内存会短暂涨一下。
  WebDAV 那条也一样（`zip_dir` 在内存里完成），暂时都接受。
- 上传失败不会自动重试。分片中途断了要整份重来，因为 uploadid 跟这一次 precreate 绑定。
- 百度普通用户有接口频率限制，不适合高频同步。日常同步走 WebDAV，百度当归档区。

## 验证

- 单元测试：`baidu.rs` 里的 8 项覆盖转义、MD5、分片边界、token 解析、errno 文案、时间格式化；
  `webdav.rs` 的 `prune_targets_keeps_newest_and_ignores_foreign_files` 覆盖保留规则（只认 `tiku-*.zip`、keep=0 不清）。
- 界面：`_verify/cdp-baidu.cjs` 验通道切换、两套表单互斥、未登录态按钮禁用，14 项断言。
- 远端删除 / 自动清理：`_verify/cdp-backup-prune.cjs` 在脚本里起一个假 WebDAV（内存存文件），
  验「列表出删除按钮 → 弹确认 → Esc 只关确认框 → 确认后真发 DELETE → 上传时按 keep 删旧的」。
  这样不用真网盘也能把整条路走完（上传、列、删都是真的 HTTP 请求，只是打给本机 5399）。
- 真实授权要人到浏览器点同意，脚本代不了，那一步是手工的。
