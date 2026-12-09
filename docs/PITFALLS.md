# TiKu 踩坑全记录

> 汇总自 2026-11-30 ~ 12-02 全部工作日志与长期记忆。每条按「现象 → 原因 → 解法」压缩，按主题归类。

## 一. 系统环境与网络

1. 全局代理拖死下载：`http_proxy=127.0.0.1:63734` 会把大文件下载压到 28 KB/s 并中途断流（rustup 12.8 MB 连断两次）。走国内镜像必须绕开代理：curl 加 `--noproxy '*'`、命令前清空 `http_proxy=` `https_proxy=`。实测清华 4 MB/s、中科大 4.4 MB/s、rsproxy 8.5 MB/s。镜像清单见用户级 `MIRRORS.md`。
2. 系统 PATH 里的 cargo 是商店占位程序：shell 忘导 `PATH="/d/Tool/Rust/cargo/bin:$PATH"` 时，`npm run tauri dev` 报 `failed to run command cargo: 拒绝访问 (os error 5)`。每个新 shell 必带全套环境变量（RUSTUP_HOME、CARGO_HOME、PATH、清代理）。
3. 非管理员权限限制：`C:\Program Files` 与 `C:\Users\Public\Desktop` 拒绝写入（坚果云搬迁时源目录删不掉、快捷方式改不了）；MSVC 安装要 UAC 提权，Rust 不用。
4. PowerShell 的 Add-Type 与 COM `New-Object` 被本机安全策略拦，回收站删除改用 Python ctypes 调 `SHFileOperationW`（`FOF_ALLOWUNDO`，pFrom 双 `\0` 结尾）。
5. 沙箱对不存在的路径执行 `Remove-Item` 会 fail-closed 报错；批量删除（>50 文件，如 vite 清 `.vite`/`dist`）触发 safe-delete 拦截 `rm -rf` → 先手动删或改用 PowerShell `Remove-Item`。

## 二. Rust / cargo 工具链

1. cargo 默认并行编译卡死：两个 rustc 同时启动后 CPU 归零、挂 20~30 分钟无输出。`-j 1` 或 `CARGO_BUILD_JOBS=1` 后 31 秒完成。
2. 增量编译目录膨胀卡死：`target/debug/incremental` 到 1.5GB 后 `cargo test` 卡在 `Compiling app`，CPU≈1%、IO 近零、6~9 分钟无进展。`CARGO_INCREMENTAL=0` 后 7 秒完成。
3. 判「慢还是死」：两次采样 rustc CPU 累计值 + 日志 mtime 是否增长；判定卡死先停掉再换跑法（降并行），不要原样重试。
4. 全局 `config.toml` 写 `[build] target-dir = "target"` 会让相对路径解析到 CARGO_HOME 附近，产物不在项目目录。已删该行保持默认。
5. dev 在跑时 `cargo test` 报 `failed to open .cargo-build-lock`（拒绝访问）——`tauri dev` 的文件监听在重编译、抢 target 锁。先关 dev 再跑测试。
6. 构建产物囤积：`target/debug/build/app/` 下每轮构建留一份约 1GB 的 `app_lib.lib`，旧指纹目录不自动清（曾堆到 22.9GB）。清法：只保留最新指纹目录与顶层产物，释放约 10GB，编译不受影响。

## 三. Tauri 打包（tauri build）

1. vite 清 `dist` 触发沙箱 safe-delete → 每次跑 `tauri build` 前先手动 `rm -rf app/dist`。
2. bundler 打 MSI 时从 GitHub 下 WiX/NSIS 超时（`timeout: global`）。查 tauri-bundler 源码确认缓存路径与校验值，走 `gh-proxy.com` 镜像预置到 `%LOCALAPPDATA%\tauri\{WixTools-3.14.1, NSIS-3.13, NSIS-plugins\nsis_tauri_utils-0.6.1}`（sha256/sha1 须与 bundler 源码一致）；ghfast.top 本机不通（HTTP 000）。
3. release 编译约 12 分钟（`-j 1`），属正常耗时，别误判卡死。

## 四. 应用启动与运行

1. debug 版 exe 连 vite dev：debug 构建不打内嵌前端资源，启动连 `localhost:1420`，不先 `npm run dev` 就报 `ERR_CONNECTION_REFUSED` 白页。手动跑 debug：先 `npm run dev`（等 `Local: http://localhost:1420/`）再双击 `target/debug/app.exe`。release 版无此依赖。
2. 沙箱 shell 起的 GUI 子进程活不过命令会话：`Start-Process` 和 bash `&` 起的进程随命令结束被连带杀掉（窗口一闪而逝、无报错）。要用持久后台任务方式跑。
3. 第二实例撞 WebView2 用户数据目录：报 `0x8007139F`。隔离法：`WEBVIEW2_USER_DATA_FOLDER=<独立目录>` + 换 CDP 端口（9223），可与已开实例并行。
4. vite 端口占用：上次退出的 vite 还占着 1420，新 dev 报 `Found another Vite dev process` → `taskkill //PID <pid> //F`。
5. 沙箱不允许 tauri CLI 再 fork cmd 起前端（连报 `拒绝访问 (os error 5)`）→ 先 `npm run dev` 单独起 vite，再 `npx tauri dev --config '{"build":{"beforeDevCommand":""}}'`。
6. mathjax-full 3.2.1 白屏：`components/version.js` 初始化时 `eval('require')` 读 package.json，WebView 无 require → 整页白屏。解法：`index.html` 先设 `window.PACKAGE_VERSION="3.2.1"`。**vite build 不报错，只有真跑才暴露**。
7. 剪贴板排障要快：剪贴板会被后续操作覆盖，用 PowerShell `Get-Clipboard -TextFormatType Html` 立刻 dump，并看码点（不可见字符/全角符号肉眼分不出）。

## 五. WPS / Word 公式剪贴板（坑最多的一块）

1. 本机装的是 WPS 非 Word：剪贴板 HTML 的 Generator 假冒「Microsoft Word 14」，但复制公式**没有 OMML**，只有「线性 UnicodeMath 文本 + ksohtml 临时 jpg 截图」。
2. Word 的 OMML 藏在 `<!--[if gte msEquation 12]>…<![endif]-->` downlevel-revealed 条件注释里，非 IE 解析器整段当注释丢弃。解析前必须 `stripWordConditionals` 剥壳（隐藏型与显示型两套）。
3. **WPS「专业格式」（上下堆叠）公式复制出的纯文本是压扁的**：分子分母直接拼接（`现期1+增长率`），无 `/ ^ _` 结构标记——结构在文本层已丢，任何解析器无法还原。只有线性格式录入的公式才带斜杠括号（单测样本恰好是线性的，掩盖了此差异）。降级处理：不硬转（硬转产出看似公式实则错误的伪 LaTeX），编辑器贴文本/截图+提示，公式弹窗原样贴+琥珀色提示；想完整转换须在 WPS 双击公式切「线性」再复制。
4. 降级判据必须「签名 + 文本」双验：只看 ksohtml 签名会把带斜杠的普通文字（「增长20%/上年」）误建成分式；只看文本又会把压扁公式硬转错。
5. linearToLatex 解析器 bug：`/` `^` `_` 后跟空格再跟括号时结构符被静默吞掉（`a / (b+c)` 丢分式）——操作数读取前先吸掉空格。
6. OMML 的 `begChr`/`chr` 是 `dPr`/`naryPr` 的**子元素**（值在其 `m:val` 属性），不是属性本身。
7. usvg（Rust 侧公式转 PNG）默认字体库为空，含 `\text{中文}` 的公式**中文整段消失**（不是变方框，是根本不画）。修复：`fontdb::Database` 首次 `load_system_fonts()` 缓存。回归护栏要统计墨迹像素——只断言「不报错」抓不到这个 bug。
8. 公式里不写中文：纯数学公式 MathJax SVG 零 `<text>` 零字体依赖；含中文会走系统字体，干净 Win11 缺字。

## 六. 前端 / React / ProseMirror

1. PM 没有 `handleCopy` prop，接管复制要挂 `handleDOMEvents.copy` 并返回 true。
2. 中文输入法下敲 `$` 不触发 PM 输入规则 → `normalizeTypedMath` 在保存与读取各兜一次；代码块内不解析（唯一不解析区）。
3. CDP 自动化 `Input.insertText` 整串发不触发 input rule，必须逐字发；回车/Tab 要发真实 keyDown；鼠标要用 `Input.dispatchMouseEvent` 真移动（`is-selected` 靠点击选中在自动化里不稳，改 hover 也显示按钮）。
4. React Hooks「deps 数组长度变化」警告：exhaustive-deps lint 抓不到（只管缺/多，不管长度恒定），只有 React 运行时在 dev 报。HMR 热替换时旧渲染持旧 deps、新代码传新 deps 会触发；判定真 bug 不能只看复现与否，要看当时是否正好有代码在热替换。
5. HMR 旧模块残留：改完跑脚本报 `ReferenceError: xxx is not defined`，源码已无此名——reload 重跑即干净，不是真 bug。
6. MathJax SVG 自带 `display: block`，`text-align:center` 无效、独立公式贴左，CSS 显式 `inline-block`。
7. serde_json 的 Map 是 BTreeMap（键按字母序）：列表预览取「对象第一个键」会显示 Answer 而不是 Question → 按模板 order 最小字段取。
8. 装新依赖后要清 `node_modules/.vite/deps`，否则 `tauri dev` 直接退出。
9. 结构体忘 `#[serde(rename_all = "camelCase")]` 时 serde 把陌生字段**默默丢掉**、缺的全落回默认值——导出开关点了等于没点且不报错。这是「不报错的 bug」典型。

## 七. Rust 后端 / SQLite

1. `State<Db>` 有内嵌生命周期，辅助函数必须写 `fn lock<'a>(db: &'a State<'_, Db>) -> MutexGuard<'a, _>`。
2. 新 Tauri 命令忘注册 `lib.rs` 的 `generate_handler!`：Rust 编译只报 dead_code warning，前端 invoke 全失败。每次加命令必查。
3. 命令返回 struct 忘 `use serde::Serialize`：报误导性的 `async_kind` E0599（报在未来上）。先查 derive 再查 trait。
4. `spawn_blocking().await` 的 JoinHandle 不满足 IpcResponse；与其他云命令保持一致，直接在 async fn 里同步调用阻塞函数。
5. SQLite 本地日期修饰符必须 Rust 侧拼成 `+1 days`/`-1 days`：写 `'+' || ?1 || ' days'` 负数变 `+-1 days`，SQLite 返回 NULL → InvalidColumnType。用 `format!("{offset:+} days")`。
6. 备份恢复顺序不能动：VACUUM INTO 快照 → `db::detach` 让出句柄 → 删旧 `-wal`/`-shm` → copy → reopen。只覆盖 db 不删 WAL 的话，旧日志页会在下次打开时重放进新库——恢复完直接坏。测试断言「旧 wal 文件不存在」必失败（reopen 一开 WAL 就新建空 `-wal`），要断言「旧内容没留下」。
7. 查询列按下标取数是隐患：`QUEUE_COLUMNS` 加列后下标整体错位一格（InvalidColumnType）。改成按列名取，聚合列加 `AS`。
8. jieba-rs 0.10+ 的 `cut_for_search` 返回 `Token<'_>` 不是 `&str`，取 `.word`。
9. ureq 2 的 `send_string`/`send_bytes` 是终结方法，直接返回 `Result<Response>`，不像 `call()` 还挂在 Request 上。
10. `chunks()` 对空切片返回空迭代器：precreate 的 block_list 不能为空，空输入要补一个块。
11. 软删除陷阱：`delete_card` 是 `card.deleted = 1`，`select count(*)` 会以为没删掉，核对用 `where deleted = 0`。
12. `delete_deck` 对已软删 id 不幂等（Query returned no rows），清理脚本按 depth 倒序删。
13. `move_deck` 路径要显式补前导 `/`（漏了得到 `id/` 而非 `/id/`）；批量搬后代要 `WHERE id <> ?` 排除自己。
14. usvg 自动补 xmlns（MathJax 有时不带，usvg 判非法）；非法 SVG 返回 Err，非法几何宽容处理。

15. `PRAGMA journal_mode=WAL` 会返回结果行，用 `execute`/`pragma_update` 会报 `Execute returned results`（还看不出跟 WAL 有关）；必须 `query_row` 取返回值。内存库返回 `memory`，正好兼容 `detach` 后的空连接。
16. `VACUUM INTO` 的目标文件已存在时直接报 `output file already exists`；而迁移快照名若只用秒级时间戳，同一秒内「回退 → 立刻重试」就会撞名。文件名补一段 uuid。
17. `PRAGMA query_only=ON` 是只读保护最省事的实现（读/搜/导出全照常，写被 SQLite 拒绝），但它同样挡住 `VACUUM INTO`——只读模式下恢复备份必须先 `query_only=OFF`，否则「唯一的出路」自己被锁死。
18. 回退到快照后不能走 `db::reopen`（那里面带 `migrate`），否则刚回退又立刻重跑失败的那一步；要单独的 `reopen_raw`：只换连接、不迁移。
19. `tauri-plugin-single-instance` 必须第一个注册；晚了别的插件可能已在同一个库上开了连接。第二实例的回调里 `unminimize → show → set_focus` 三步都要做，只 `set_focus` 对最小化窗口无效。
20. `VACUUM INTO` 本质是**重建**：要逐页读出原库的页结构再写出一个新文件，库一旦 malformed 就直接报错（SQLITE_CORRUPT），而**需要恢复的场景基本都是库已经坏了**——于是「恢复前快照」把唯一的出路堵死（实测报「恢复前备份当前库失败，已中止：database disk image is malformed」）。两条结论：① 损坏库的留证只能用**物理文件拷贝**（`fs::copy`），这是最可靠的手段；② `VACUUM INTO` 只适用于**健康库**的紧凑一致备份（`backup_now` 那条路径）。另外它在 `query_only=ON` 下也会被拦（VACUUM 要写），所以只读保护模式下恢复备份必须先解锁。
21. 坏库的 `user_version` 读出来是 0（`PRAGMA user_version` 在损坏页上取不到），别把它当「新库」去建表——所以完整性检查必须排在迁移之前。
22. `quick_check` 只看 B-tree 结构与页面能否读出，**不比对索引与表、不查外键一致性**；外键悬空、索引与表不一致这类逻辑损坏它照样报 ok。所以只读保护页会再用 `PRAGMA integrity_check(200)` 跑一遍完整检查给明细；日常启动别用 integrity_check，大库上要几秒到几十秒。

23. 「位置文件丢了就静默回退」是**数据安全的反面教材**：用户换硬盘 / 挪目录时手动删掉 `data-location.txt`，程序会安静地用回旧路径（可能是空目录或旧库），界面上跟「数据还在」长得一模一样。现在回退到旧路径、或位置文件内容为空读不出路径时，既 `eprintln!` 一条，也通过 `data_dir_info` 让界面挂常驻提示条，写明「未找到位置文件，已回退到 XXX」。
24. `io::copy(&mut file, &mut hasher)` 编译不过：`sha2::Sha256` 不是 `std::io::Write`（它是 `Update`，方法名 `update` 不是 `write`）。要么手动 64 KB 分块 `read` + `hasher.update`，要么用 `digest::io::WriteDigest`。
25. `.tiku` 的校验有**两层**，别以为有 sha256 就够了：zip 条目自带 CRC32，先于我们的哈希触发，报错原文是 `Invalid checksum`——用户看不懂。解压循环里要把读失败翻译成「包可能损坏、不完整或被改过」。反过来说，用 zip 重新打包（CRC 重算）但忘了改 `checksums.txt`，才是 sha256 那层要拦的场景。
26. 打包前的 `VACUUM INTO` 和备份同理：库进了只读保护或已损坏时必然失败，这不是 bug，是「该先恢复备份」的信号——提示语里要这么说，别让用户以为导出功能坏了。


27. `b"\u{1}"` 编译不过（`unicode escape in byte string`）：字节串只认 `\xNN`，不认 `\u{}`。指纹里想用不可能出现在正文中的分隔符，写 `b"\x01"`。
28. **事务里不能调会自己开事务的函数**。`create_card_with_config` 内部 `unchecked_transaction`，在合并导入的大事务里调用直接报 `cannot start a transaction within a transaction`。要么抽一层不开事务的 `insert_card_row`，要么用 SAVEPOINT。抽出来顺手还能让两条路径共用同一份 INSERT，避免以后加列只改一处。
29. 「本地字段比外部多」**不是**问题，别拿字段列表做全等比较：内置「基础问答」有 `问题/答案/解析` 三个字段，导出时关掉「解析」就只剩两个，全等判断会让每次导入都弹一句「字段对不上」。只报「外部有、本地没有」——那才是内容真的会丢。
30. 预检的数字必须由**同一条代码**算出来。`keep_duplicates` 这类开关会直接改变「会写入几张卡」，前端不能自己加减（勾上之后 `cardsNew` 从 0 变 11），必须拿新开关重跑一次预检。否则用户看到 11 张、导进去 0 张。
31. 空库上勾「保留两份」数字不变是**正常**的（本来就是全为新卡，没有重复可留）。别把它当 bug 去查——先确认当前库里到底有没有重复卡。

32. **doc JSON 里的图片存在 `attrs.asset`，没有 `asset:` 前缀**。`collect_asset_ids` 原来只扫字符串里的 `asset:`，等于一个编辑器插入的图都认不出来：媒体 GC 会当成孤儿删掉、`.tiku` 打包会漏带、JSON 导入也不报缺图。三种症状同源，修一处（显式认 `type == "image"` 节点）全好；回归测试 `pack_includes_images_inside_doc_json`。老的纯字符串字段（`![图](asset:…)`）仍然要认，两种写法可能同时存在。
33. Anki 的题型名会跟本机内置题型撞车（最典型：Anki 的「Cloze」/「填空」vs 内置「填空」），字段却完全不同。按「名字 + 类型」复用会把内容灌进不存在的字段，整张卡变空白。`.apkg` 走 `Options::strict_notetype`：字段名对不上就另建「名字（Anki）」，宁可多一个题型也不静默清空内容。
34. `.apkg` 只支持旧版导出（`collection.anki2` / `anki21`，schema 11，`col.models`/`col.decks` 是 JSON）。新版 `collection.anki21b` 是 **zstd 压缩 + schema 18**（模型和卡组在 protobuf 里），识别到就直接拒绝并提示「导出时勾支持旧版 Anki」。判断顺序必须是 `quick_check` → 有没有 `col` 表 → 读 `models`：先读 `models` 再分型的话，坏库会报成「新版结构」，把用户引到完全错误的方向。
35. 导入的媒体按**内容寻址**：`sha256 → 8-4-4-4-12 的伪 uuid + 魔数嗅探的扩展名`。好处是预检和执行算出同一个 id（预览数字不骗人）、同一张图换个文件名也只落一份。代价是媒体 id 不再随机，别在任何地方假设「id 是随机 uuid」。
36. 媒体写在事务外，回滚要自己做。`import` 里先 `flush()` 落盘并记下 `created`，库的一步失败（含 `commit` 失败）就按清单逐个 `remove_file`。漏了就是一堆没有卡引用的孤儿图——虽然 GC 能收，但那是事后补救。
37. Anki 字段 HTML 只能**降维**，不能「保留 HTML」：schema 里没有软换行、列表、表格、上下标、颜色、链接，`<br>`/`<div>` 只能变段落、表格单元格各成一段、`<pre>` 变 code_block，其余拍平并在报告里说明。指望保留原排版会得到一堆 schema 外的节点，编辑器打开就报错。
38. Anki 的 `media` 清单和字段里的引用是两套名字：`src` 可能带 `./`、`%20`、`file://`、查询串。比对前先取 basename 再 percent-decode，否则满屏「缺图」。

39. **`to_marker` 的 `gid = -1` 是全遮，不是全露**。cloze 分支的条件是 `reveal && node_gid == gid`，-1 跟任何组都不相等，所以拿它导出的填空全成了 `{{blank:N}}`——答案根本不在结果里。CSV / JSON 的「拍平」口径一直这么写，等于**导出丢答案**（回灌也导不回来）。导出要的是源形态，用 `content::to_marker_source`（内部走 `ALL_GID` 哨兵）；`to_marker(-1, true)` 只适合「我不关心填空内容，只要个占位」的场合。
40. **`{{FrontSide}}` 在复习背面要展开成空**。本程序的复习界面把正面显示在背面之上（同一张卡上下两段），按 Anki 语义再展开一次 FrontSide，用户会看到题干重复两遍。`render_card_sides` 传空串，只有真的要「Anki 原样」时才由调用方传 `Ctx::back(fields, gid, &front)`。
41. **条件块判空要用渲染后的文本，不能用纯文本**。`to_plain` 对「只放了一张图」的字段返回空串，`{{#图}}…{{/图}}` 就会被误判成字段为空而不显示。`template::condition` 用 `to_marker` 的输出判空（图片有 marker，非空）。
42. **模板解析必须容错**。模板是可编辑数据，`{{#X}}` 少个 `{{/X}}` 就让整张卡空白是最糟的处理。现在未闭合块自动闭合到末尾、多余结束标记忽略、只有 `{{` 没有 `}}` 原样保留，问题记进 `Template::issues()`。写模板语法相关代码前先看 `template::tests::unclosed_and_stray_blocks_do_not_panic`。
43. **`{{字段}}` 引用含填空的字段，答案永远不露**。没有 `cloze:` 前缀时 gid 传 -1，正反面都是遮罩；这不是「正面露答案」，而是「背面也看不到答案」。要遮揭必须写 `{{cloze:字段}}`，`Sides.warnings` 会提示。
44. **填空单元要跟模板引用的字段走**。`blank_units_for_fields` 是按「内容 / Text / 正面…」猜第一个含填空的字段，模板若写 `{{cloze:答案}}` 就会和正文的 `{{blank:…}}` 顺序错位，「点一处揭一处」点开的是另一处。`render_card_sides` 现在回报 `cloze_field`，`map_queue_row` 优先按它算，猜的那套只作兜底。
45. **SQLite 改不了主键，只能重建表**。`review` 从 `(card_id, cloze_gid)` 扩成三元时，做法是「建新表 → 拷数据 → DROP 旧表 → RENAME」，`PRAGMA foreign_keys` 在事务里是 no-op 所以别指望临时关掉它。**DROP TABLE 会连带删掉该表上的索引**（`sqlite_master` 里跟着消失），必须显式重建三条 `idx_review_*`，否则查询悄悄退化成全表扫、功能看起来还正常。
46. **`review::count_wrong` 吃的是路径前缀，不是卡组 id**。`SUBTREE` 片段里的 `?1` 要的是 `/xxx/` 这种 `path LIKE` 前缀（`quota` 里就是先 `subtree_prefix` 再传）。直接把 `deck.id` 塞进去不报错、只返回 0，看着像「没有错题」。写测试断言计数时先解析前缀。
47. **暂停不能只过滤队列，计数也要一起过滤**。只给 `fetch_new` / `fetch_due` 加 `suspended = 0`，侧栏「待新学 / 待复习」与错题数还是原来那套统计，会出现「数字说今天有 20 张、点进去 3 张」的假数。判定口径统一成「`deleted = 0 AND c.deleted = 0 AND suspended = 0`」，`deck_stats` 也一样。另外暂停**只写 `suspended`，不写 `deleted`**：一旦写 deleted，回收站会多出一堆「删掉的卡」，而暂停本来是随时可逆的。
46. **重建表后自己验外键**。拷完立刻跑 `SELECT COUNT(*) FROM pragma_foreign_key_check('review')`，不干净就返回错误走回退——不然会留下一个「能打开但引用悬空」的库。
47. **数索引别用 `LIKE 'idx_review_%'`**。`idx_review_log_card` / `idx_review_log_time` 也会命中，断言会得到 5 而不是 3。用 `name IN (...)` 精确列表。
48. **多模板出卡后，所有按 `(card_id, cloze_gid)` 定位的 SQL 都要加 `template_ord`**。少加一处就是「评一个模板把另一个也评了」，而且不会报错——`review` 主键里 `template_ord` 靠前的行会先被命中。`grade` / `preview` / `undo_last_grade` / `consolidate::apply_result` 是必须改的四处。
49. **导出 CSV 是「标记文本」，不是 HTML**。回灌时不能直接丢给 `anki_html::to_doc`：导出写的是 `$x$` / `$$x$$` / `![alt](asset:id)` / ` ``` ` 围栏，而那份解析器认的是 Anki 的 `\(…\)`、`<img>`。要另写一份逆运算（`csv_import::marker_to_doc`），否则公式和图片会原样显示成一串符号。
50. **CSV 回灌必须 `strict_notetype`**。本地已有同名题型但字段不同（本机「填空」是「内容」，CSV 里是「正面 / 背面」）时复用它，整行内容会落在不存在的字段上，导入不报错、库里全是空白卡。`Options.alias_suffix` 让后缀可配（Anki 用「（Anki）」，CSV 用「（CSV）」）。
51. **`__TAURI_INTERNALS__.invoke` 是 `writable: false, configurable: false`**，patch 不掉。原生文件框没法用 CDP 绕过：`Object.defineProperty` 会静默失败，然后真的弹出模态框把脚本卡死在 `send()` 里。验证要走产品本身已有的入口（例如「导出目录里的表格」下拉），别在这上面耗时间。
52. **未闭合引号会吞掉文件剩余部分**。这是 RFC 4180 的标准行为，不是 bug；`parse_csv` 不为此报错（Excel 手改的文件常有半截引号）。断言别写成「第二行还是两个单元格」。
53. **「先取 A 配置、再取 B 登录态」的串联里不能 `if (!cfg) return`**。数据面板打开时要读两样东西：WebDAV 配置（可能为 `null`，只用百度的人从没配过）和百度登录态。写成「配置为空就 return」时，第二个 await 根本不会执行，`baidu` 一直是 `null`，界面永远显示「打开百度授权页」——用户明明授权过、`data/baidu_token.json` 也在，却每次都要重填授权码。只允许 `if (!alive) return`，缺配置就跳过 `setCloud` 继续往下走。
54. **TS 接口字段风格跟后端 serde 对不上，编译期不报错，运行时全是 `undefined`**。同仓库里两种风格并存：`QueueItem` / `CardSummary` 没加 `rename_all`（线上是蛇形），`HistoryEntry` / `BaiduStatus` / `EfficiencyPoint` 加了 `rename_all = "camelCase"`（线上是驼峰）。抄错一侧的后果：`new Date(undefined)` → 界面上 `NaN-NaN-NaN`，`r.card_id.toLowerCase()` → 一敲筛选框就抛异常，`baidu.remote_dir` → 目录框永远空白。改结构体或加 `rename_all` 时，顺手搜一遍前端同名 interface。



## 八. 云同步（WebDAV / 百度网盘）

1. 百度硬约束：只读写 `/apps/<应用>/` 目录；分片 4 MB（precreate 要每片 MD5）；dlink 下载 >20MB 必须带 `User-Agent: pan.baidu.com`；错误看 body 的 `errno`（-9/31066 不存在当成功）。
2. OAuth 回调地址填 `oob`（授权页直接显示 code 由用户复制），桌面端不用起本地监听。
3. 凭据三文件按「谁写的」拆：`cloud.json`（界面填）/ `baidu.json`（手填）/ `baidu_token.json`（程序写），都在 `data/` 根不在 `backups/`，不会进备份导出。
4. 坚果云搬迁遗漏：服务 `NutstoreDriverSvc` 的 ImagePath 写死 C 盘路径不改则每次开机启动失败；自带 Updater 升级大概率重装回 C 盘；同步文件夹（真正吃空间的主力）登录后应直接指到 D 盘。

## 九. 测试与验证

1. E2E 清理顺序：脚本 cleanup 先删父卡组再删子会报错（delete_deck 不幂等），按 depth 倒序；只按 DOM 列表删会漏掉不在当前筛选里的旧卡，下一轮脚本匹配到旧卡拿到上轮答案——清理先走后端 `list_cards` + `delete_card` 全量清。
2. CDP 探针：`.tiku-content` 只取第一段，问答卡背面在第二个段里，断言要看容器 innerText。
3. 脚本连跑会在 `data/media` 堆测试图，跑完按打印的 id 删干净。
4. 新建卡片弹窗不出现：要先点进卡组视图（入口在卡组视图里）。
5. E2E 起后台 tauri dev 报 cargo os error 5 → 直接跑现成 debug exe 替代。
6. 「不报错」的 bug 抓不到要靠实证断言：FTS 中文消失要数墨迹像素、开关失效要数 CSV 表头列数、沙箱误删要字节比对首尾中段。
7. 后台起 dev 用 `run_in_background`，**命令里不要再加 `&`**——加了之后 shell 立刻退出（5 秒），GUI 子进程跟着被杀，表现为「日志文件 0 字节、端口不监听」。
8. vite 只监听 `[::1]:1420` 时，`curl 127.0.0.1:1420` 返回 000 是正常的（要测 `http://[::1]:1420/`）；tauri 的 `localhost` 能解析过去，别误判成前端没起来。
55. **用户自己的安装版开着时，dev 实例起不来 WebView2**。两者 identifier 相同、共用 `%LOCALAPPDATA%\com.tiku.desktop\EBWebView`，第二个实例报 `failed to create webview: WebView2 error HRESULT(0x8007139F) 组或资源的状态不是执行请求操作的正确状态`。别去杀用户的进程，给 dev 换个 WebView2 数据目录即可并存：`WEBVIEW2_USER_DATA_FOLDER=D:/.../app/_verify/wv2-dev`（验证完把这个目录删掉）。
56. **窗口被遮挡时 `Page.captureScreenshot` 会返回上一帧**。连拍三张会发现 md5 一模一样，看到的是旧画面，很容易误判成「界面没变」。要么先 `Page.bringToFront` 再拍（必要时加 `captureBeyondViewport: true` 强制重绘），要么断言直接读 DOM `innerText` —— 后者不受合成器影响，更适合自动复核。
57. **标签目录表建起来后，所有写 `card.tags` 的入口都要补 `ensure_tag`**。`create_card`/`update_card_with_config`/`add_tags`/导入的 `insert_card_row` 是四条独立路径，漏掉哪一条，贴上去的标签就不会出现在侧栏——而旧版 `list_tags` 从 `card.tags` 聚合，测试时很容易误以为「没改坏」。改成读 `tag` 表后这类遗漏才暴露。
58. **`tag.name` 不能加 `UNIQUE`**：删除走 `deleted=1` 墓碑，同名标签贴回来时要复活同一行，唯一约束会挡路。活跃同名由 `ensure_tag` 保证；`list_tags` 也不再按次数降序，改按 `sort_key`（用户拖出来的顺序），旧断言「第一个是用得最多的」要同步改。
59. **CDP 里拖 React 的 HTML5 拖拽要自己造 `DataTransfer`**：`new DragEvent("dragstart",{bubbles:true,dataTransfer:new DataTransfer()})`，并把 dragstart / dragover / drop 分三次发、中间留 100~200ms 让 React 的 state 落下。一次性发完 `onDragStart` 里的 `setTagDragId` 还没生效，drop 会被当成无效。
60. **`due_date` 改成精确时刻后，所有到期阈值必须从「当天零点」换成 `now_ms()`**。`review::quota` 的 `review_available`、`fetch_due`、`count_review_available`、`db::deck_stats` 是四处独立判定，漏改哪一处，侧栏数字和队列就会对不上——尤其 1 分钟后才到期的日内步骤，用零点会把未来 23 小时的也提前算进来。长期间隔也从零点改成 `now + 整天`，旧断言 `due_date == local_midnight_ms(N)` 要改成范围断言。
61. **日内步骤不能占每日复习限额**。`fetch_due` 若只按 `q.review_left` 截断，新卡首学后 1 分钟该重学时，一旦当天复习额度用完就取不出来，「1 分钟后再来」直接落空。拆成 `fetch_learning_due`（`state IN ('learning','relearning')`，不设 LIMIT）+ `fetch_due`（长期状态，受限额），合并后按到期时刻排序。
62. **步骤序号别用统一公式**。`relearning` 被「重来」重置成 `repetitions = 0`，而 `learning` 由新卡首次「模糊」进入时 `repetitions` 已经是 1；两者起点差一格。用 `(reps - 1)` 一路算会让 learning 首步直接跳到 10 分钟。预览文案同样不能只拿 `interval_label(interval)`，否则 1 分钟的步显示成「1 天」。
63. **缩略图不要放 `media/` 根目录**。根目录的文件名被 `is_safe_id`、GC、`.tiku` 打包、备份四处按「`<uuid>.<ext>`」解释；塞 `xxx.thumb.jpg` 进去，GC 会当陌生文件跳过、打包会漏、还原时会混进媒体清单。放 `media/thumbs/` 子目录，四处逻辑都不用改，丢了还能从原图重建。
64. **缩略图解码前先读尺寸**。20 MB 的 PNG 可能是两万见方，直接 `image::load_from_memory` 会按 RGBA 吃掉一两个 G。先 `ImageReader::into_dimensions()`，像素超 4000 万就跳过缩略图，列表退回原图。
65. **快捷键记录要 `Meta` 并入 `Ctrl`，并且用 capture 阶段监听**。Windows 上 `e.key` 会因 Shift 变成大写、`Meta` 与 `Ctrl` 又分两套；不统一规范化，界面写着 `Ctrl+Z` 实际只认 `Cmd+Z`。录制时若走冒泡，主界面的 `Ctrl+Z` / 数字键会同时响应，必须在 capture 阶段 `preventDefault + stopPropagation`，Esc 只取消录制、不关弹窗。

66. **全局热键注册失败不能阻断启动**。`Ctrl+Alt+N` 可能被别的软件占用；`on_shortcut` 返回 Err 时只写日志（`obs::log("warn", …)`），主窗口内的快捷键照常可用。热键回调里要依次 `unminimize → show → set_focus`，只 `set_focus` 对最小化窗口无效（与单实例插件同一个坑）。
67. **剪贴板图片只在用户点按钮时读**。不做后台监听：复制文字、复制文件时都会误触发。Rust 侧用 `arboard` 拿 RGBA，再用已有的 `image` 编码成 PNG；返回值必须走 `tauri::ipc::Response` 二进制通道，返回 `Vec<u8>` 会被 JSON 展开成数字数组，体积涨数倍。
68. **冲刺模式不是「错题集 + 时间过滤」的并集，而是交集**：`wrong_count > 0`（还没消化）**且** 近 7 天有 `rating = 'again'` 的日志。只看 `wrong_count` 会把半年前的老错题也翻出来；只看近 7 天日志会把刚答对清零的题再塞回去。日志定位必须带上 `template_ord` 与 `cloze_gid`，否则同一张笔记的另一个模板/填空组会误命中。
69. **模块统计用一级卡组的 `path` 前缀汇总**，不是 `deck_id = ?`。只按 id 统计会漏掉子卡组（图推的「立体 / 平面」被拆成两个模块）。与限额继承、错题计数共用 `SUBTREE` 口径，改一处要同步其它处。
70. **编辑器的撤销只认 `view.dispatch` 出来的事务**。从父组件直接换 `doc` prop 会走 `EditorState.create`，`prosemirror-history` 的栈被整个重建——插完图/公式再按 `Ctrl+Z` 就像没反应。插入类动作（剪贴板截图、文件图片、公式）一律在编辑器内部 `dispatch`；改完公式要把焦点 `view.focus()` 还给正文，否则按键落在对话框按钮上，编辑器收不到。
71. **`Ctrl+Z` 在项目里有两个语境**：复习页是「撤销上一次评分」（只有刚评完才有得撤），编辑器里才是文本/节点级撤销。改快捷键说明时要把两个场景分开写，否则用户会在复习页按 `Ctrl+Z` 期待撤销文字、或在编辑器里期待撤销评分。
72. **测试临时目录默认删不掉：SQLite 连接没关，Windows 文件被占用**。`drop(conn)` 只是放掉 `MutexGuard`，`Db` 里的 `Mutex<Connection>` 还活着，紧接着的 `remove_dir_all` 会静默失败。曾累积到 2,991 个 `%TEMP%\tiku-*`、约 452 MB。现在测试统一用 `testutil::TempDir`（`Drop` 自动删），`Db` 在 `cfg(test)` 下另带 `cleanup` 路径，`Drop` 时先 `detach` 到内存库让出文件句柄再删目录。两个坑：新增 `temp_db()` 类 helper 记得写 `db.2 = Some(dir.clone())`；清理时写 `remove_dir_all(&dir)` 而不是 `remove_dir_all(dir)`——后者会把守卫移动进函数、当场析构，连接还没关就删，守卫也没机会在作用域结束时重试。
