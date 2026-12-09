import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import {
  Archive,
  Cloud,
  Download,
  FileJson,
  FileSpreadsheet,
  FolderOpen,
  HardDriveDownload,
  KeyRound,
  Loader2,
  LogOut,
  Package,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { api } from "../api";
import {
  backupLabel,
  formatBytes,
  saveSettings,
  type BackupSettings,
} from "../lib/backup";
import { ConfirmDialog } from "./ConfirmDialog";
import type {
  BaiduStatus,
  BackupEntry,
  CloudConfig,
  CloudFile,
  ExportOptions,
  ExportPreview,
  ExportProgress,
  NotetypeInfo,
  ImportOutcome,
  SyncDir,
  SyncMergePlan,
  TagStat,
  TikuPackEntry,
  TikuPackInfo,
} from "../types";

interface Props {
  open: boolean;
  settings: BackupSettings;
  /** 当前选中的卡组，导出时可选「只导这个卡组」 */
  deckId: string | null;
  deckName: string | null;
  /** 题型下拉用的模板列表 */
  notetypes: NotetypeInfo[];
  /** 标签筛选用的全库标签 */
  tags: TagStat[];
  /** 当前多选的卡片：非空时导出范围多一个「选中的卡片」 */
  pickedIds: string[];
  onChange: (s: BackupSettings) => void;
  /** 恢复完成后要重拉整个界面：库换了，卡组/卡片/标签全都变了 */
  onRestored?: () => void;
  /** 跳到 CSV 导入向导。CSV 要逐列映射，跟这里的「选文件 → 执行」不是一回事 */
  onOpenCsv?: () => void;
  /** 打开粉笔网页版收题的桥接设置 */
  onOpenFenbi?: () => void;
  onClose: () => void;
}

type Notice = { kind: "ok" | "err" | "warn"; text: string } | null;

/**
 * 数据面板：备份（整库快照）/ 导出（CSV、JSON）。
 *
 * 网盘不直连：备份目录指到本机网盘同步文件夹，网盘客户端自己上传。
 * 这样不用授权、不用把资料过第三方接口，用户装了哪个网盘就用哪个。
 */
export function BackupModal({
  open,
  settings,
  deckId,
  deckName,
  notetypes,
  tags,
  pickedIds,
  onChange,
  onRestored,
  onOpenCsv,
  onOpenFenbi,
  onClose,
}: Props) {
  /** 实际生效的目录：留空时用后端默认的 `<data>/backups` */
  const [resolved, setResolved] = useState("");
  const [backups, setBackups] = useState<BackupEntry[]>([]);
  const [syncDirs, setSyncDirs] = useState<SyncDir[]>([]);
  const [busy, setBusy] = useState<"" | "backup" | "csv" | "json" | "apkg" | "restore" | "verify">("");
  const [notice, setNotice] = useState<Notice>(null);
  /** 点了「恢复」正在等二次确认的那一份备份 */
  const [confirmPath, setConfirmPath] = useState<string | null>(null);

  /** 按卡合并同步：选一个 .tiku 包，预检差异后合并 */
  const [syncPack, setSyncPack] = useState("");
  const [syncPlan, setSyncPlan] = useState<SyncMergePlan | null>(null);
  const [syncBusy, setSyncBusy] = useState<"" | "inspect" | "apply">("");
  const [syncNotice, setSyncNotice] = useState<Notice>(null);

  /** `.tiku` 题库包：目录里已有的包、正在做的事、检查结果 */
  const [packs, setPacks] = useState<TikuPackEntry[]>([]);
  const [packBusy, setPackBusy] = useState<"" | "export" | "inspect" | "import">("");
  const [packNotice, setPackNotice] = useState<Notice>(null);
  /** 已经检查过、等用户确认的包 */
  const [packInfo, setPackInfo] = useState<TikuPackInfo | null>(null);

  /** 合并导入：目录里已有的 JSON 导出、正在做的事、检查结果 */
  const [exports, setExports] = useState<TikuPackEntry[]>([]);
  const [importPath, setImportPath] = useState("");
  const [importBusy, setImportBusy] = useState<"" | "inspect" | "apply">("");
  const [importNotice, setImportNotice] = useState<Notice>(null);
  /** 已经检查过、等用户确认的合并计划 */
  const [importPlan, setImportPlan] = useState<ImportOutcome | null>(null);
  /** 选中的是 Anki 牌组（.apkg）还是一份 JSON 导出：两条命令，共用同一个确认框 */
  const isApkg = importPath.toLowerCase().endsWith(".apkg");
  /** 重复的卡也照样导（「保留两份」） */
  const [keepDup, setKeepDup] = useState(false);
  const [scope, setScope] = useState<"all" | "deck" | "picked">("all");
  /** 导出五开关里除范围之外的四个 */
  const [expTypes, setExpTypes] = useState<string[]>([]);
  const [expTags, setExpTags] = useState<string[]>([]);
  const [expIncludeTags, setExpIncludeTags] = useState(true);
  const [expIncludeProgress, setExpIncludeProgress] = useState(true);
  const [expRichText, setExpRichText] = useState(true);
  const [expIncludeAnalysis, setExpIncludeAnalysis] = useState(true);
  /** 导出期间后端逐行/分阶段推来的进度 */
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null);
  /** 开关变动时的即时预览，走后端与真实导出同一套逻辑 */
  const [exportPreview, setExportPreview] = useState<ExportPreview | null>(null);
  const unlistenProgress = useRef<(() => void) | null>(null);

  /** WebDAV 配置与远端列表 */
  const [cloud, setCloud] = useState<CloudConfig>({
    url: "",
    username: "",
    password: "",
    remote_dir: "TiKu",
  });
  const [cloudFiles, setCloudFiles] = useState<CloudFile[]>([]);
  const [cloudBusy, setCloudBusy] = useState<"" | "test" | "upload" | "list">("");
  const [cloudMsg, setCloudMsg] = useState<Notice>(null);
  /** 待确认删除的远端备份名（远端删了拿不回来，先问一句） */
  const [delFile, setDelFile] = useState<string | null>(null);

  /**
   * 网盘通道。两套认证差得远（WebDAV 是账号密码，百度是 OAuth 授权码），
   * 但「上传 / 看远端 / 下载」三个动作和返回结构是同一套，所以按钮和列表复用，
   * 只把连接部分按通道分开渲染。
   */
  const [provider, setProvider] = useState<"dav" | "baidu">("dav");
  const [baidu, setBaidu] = useState<BaiduStatus | null>(null);
  /** 用户从百度授权页复制回来的授权码 */
  const [baiduCode, setBaiduCode] = useState("");

  const dir = settings.dir.trim() || resolved;

  const refresh = useCallback(
    async (target: string) => {
      if (!target) return;
      try {
        setBackups(await api.listBackups(target));
      } catch {
        // 目录还不存在（第一次用）→ 空列表，不算错误
        setBackups([]);
      }
    },
    [],
  );

  const refreshPacks = useCallback(async (target: string) => {
    if (!target) return;
    try {
      setPacks(await api.listTikuPacks(target));
    } catch {
      // 还没导出过 → 空列表
      setPacks([]);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    void (async () => {
      try {
        const fallback = await api.defaultBackupDir();
        if (!alive) return;
        setResolved(fallback);
        const target = settings.dir.trim() || fallback;
        setBackups(await api.listBackups(target));
        setPacks(await api.listTikuPacks(target));
        const exps = await api.listExportFiles(target);
        setExports(exps);
        // 默认选中最新的那份导出，少点一次
        setImportPath((prev) => prev || exps[0]?.path || "");
        setSyncDirs(await api.detectSyncDirs());
      } catch (e) {
        setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
      }
    })();
    setNotice(null);
    return () => {
      alive = false;
    };
  }, [open, settings.dir]);

  // 导出进度事件只在面板打开期间听；后端每写一批卡片推一次，避免一千张卡只看到转圈
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void listen<ExportProgress>("tiku-export-progress", (e) => {
      if (alive) setExportProgress(e.payload);
    }).then((off) => {
      if (alive) unlistenProgress.current = off;
      else off();
    });
    return () => {
      alive = false;
      unlistenProgress.current?.();
      unlistenProgress.current = null;
    };
  }, [open]);

  // 云端配置只在打开面板时读一次：它是存后端的，
  // 如果挂到 settings.dir 的依赖上，改目录会把用户正在输入的账号密码冲掉
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void (async () => {
      try {
        const cfg = await api.cloudConfig();
        // 只配了百度、没配 WebDAV 时 cfg 是 null，这里**不能 return**：
        // 一 return 下面的百度状态就读不到，界面永远显示「打开百度授权页」，
        // 用户明明登录过却每次都要重填授权码。
        if (!alive) return;
        if (cfg) {
          setCloud({
            url: cfg.url ?? "",
            username: cfg.username ?? "",
            password: cfg.password ?? "",
            remote_dir: cfg.remote_dir || "TiKu",
          });
        }
      } catch {
        /* 没有配置就是空的，不算错误 */
      }
      // 百度那边只读本地 token，不发网络请求，失败也当未登录
      try {
        const st = await api.baiduStatus();
        if (alive) setBaidu(st);
      } catch {
        if (alive) setBaidu(null);
      }
    })();
    setCloudMsg(null);
    return () => {
      alive = false;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // 删除确认框开着时，Esc 归它管，别一按把整个数据面板也关了
        if (delFile) return;
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, delFile]);

  const patch = useCallback(
    (p: Partial<BackupSettings>) => {
      const next = { ...settings, ...p };
      onChange(next);
      saveSettings(next);
    },
    [onChange, settings],
  );

  /** WebDAV 三项都填了才认为「配好了」——缺账号时不该去连 */
  const davReady =
    cloud.url.trim() !== "" && cloud.username.trim() !== "" && cloud.password !== "";
  /** 百度只要本地有 token 就算能连，token 过没过期后端自己会续 */
  const baiduReady = baidu?.authorized === true;
  const cloudReady = provider === "dav" ? davReady : baiduReady;

  /** 切通道时把上一个通道的远端列表和提示清掉，免得看混 */
  const pickProvider = useCallback((p: "dav" | "baidu") => {
    setProvider(p);
    setCloudFiles([]);
    setCloudMsg(null);
    setBaiduCode("");
  }, []);

  /** 提交给后端的配置：去掉首尾空格，远端目录留空时给默认值 */
  const cloudPayload = useCallback(
    (): CloudConfig => ({
      url: cloud.url.trim(),
      username: cloud.username.trim(),
      password: cloud.password,
      remote_dir: cloud.remote_dir.trim() || "TiKu",
    }),
    [cloud],
  );

  const testCloud = useCallback(async () => {
    if (cloudBusy) return;
    setCloudBusy("test");
    setCloudMsg(null);
    try {
      if (provider === "baidu") {
        setCloudMsg({ kind: "ok", text: await api.baiduTest() });
        return;
      }
      // 顺手存一份，省得用户再点一次保存
      const cfg = cloudPayload();
      await api.cloudSaveConfig(cfg);
      const msg = await api.cloudTest(cfg);
      setCloudMsg({ kind: "ok", text: msg });
    } catch (e) {
      setCloudMsg({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setCloudBusy("");
    }
  }, [cloudBusy, cloudPayload, provider]);

  const uploadPath = useCallback(
    async (backupPath: string) => {
      try {
        let res;
        if (provider === "baidu") {
          res = await api.baiduUpload(backupPath, settings.keep);
        } else {
          const cfg = cloudPayload();
          await api.cloudSaveConfig(cfg);
          res = await api.cloudUpload(cfg, backupPath, settings.keep);
        }
        const cleared = res.removed.length ? `，顺手清掉 ${res.removed.length} 份旧备份` : "";
        const head = `已上传 ${res.file.name}（${formatBytes(res.file.bytes)}）${cleared}`;
        setCloudMsg(
          res.prune_warning
            ? { kind: "err", text: `${head}；但${res.prune_warning}` }
            : { kind: "ok", text: head },
        );
        // 清掉的旧包不该还留在列表里
        if (res.removed.length) {
          setCloudFiles((prev) => prev.filter((f) => !res.removed.includes(f.name)));
        }
        return true;
      } catch (e) {
        setCloudMsg({ kind: "err", text: e instanceof Error ? e.message : String(e) });
        return false;
      }
    },
    [cloudPayload, provider, settings.keep],
  );

  const uploadLatest = useCallback(async () => {
    const latest = backups[0];
    if (!latest || cloudBusy) {
      if (!latest) setCloudMsg({ kind: "err", text: "本地还没有备份，先「立即备份」" });
      return;
    }
    setCloudBusy("upload");
    setCloudMsg(null);
    await uploadPath(latest.path);
    setCloudBusy("");
  }, [backups, cloudBusy, uploadPath]);

  const refreshCloud = useCallback(async () => {
    if (cloudBusy) return;
    setCloudBusy("list");
    setCloudMsg(null);
    try {
      setCloudFiles(
        provider === "baidu" ? await api.baiduList() : await api.cloudList(cloudPayload()),
      );
    } catch (e) {
      setCloudMsg({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setCloudBusy("");
    }
  }, [cloudBusy, cloudPayload, provider]);

  const downloadFile = useCallback(
    async (name: string) => {
      if (cloudBusy) return;
      setCloudBusy("list");
      setCloudMsg(null);
      const dest = `${dir}\\下载`;
      try {
        const p =
          provider === "baidu"
            ? await api.baiduDownload(name, dest)
            : await api.cloudDownload(cloudPayload(), name, dest);
        setCloudMsg({ kind: "ok", text: `已下载到 ${p}` });
      } catch (e) {
        setCloudMsg({ kind: "err", text: e instanceof Error ? e.message : String(e) });
      } finally {
        setCloudBusy("");
      }
    },
    [cloudBusy, cloudPayload, dir, provider],
  );

  /** 手动删一份远端备份。失败时抛回确认框里显示，别让界面看起来像删成功了。 */
  const deleteFile = useCallback(
    async (name: string) => {
      setCloudMsg(null);
      try {
        if (provider === "baidu") await api.baiduDelete(name);
        else await api.cloudDelete(cloudPayload(), name);
        setCloudFiles((prev) => prev.filter((f) => f.name !== name));
        setCloudMsg({ kind: "ok", text: `已删除 ${name}` });
      } catch (e) {
        throw new Error(e instanceof Error ? e.message : String(e));
      }
    },
    [cloudPayload, provider],
  );

  /** 拉起浏览器授权页。授权完成后页面上会直接显示授权码。 */
  const startBaiduAuth = useCallback(async () => {
    setCloudMsg(null);
    try {
      await api.baiduOpenAuthorize();
      setCloudMsg({
        kind: "ok",
        text: "已打开授权页：登录并同意后，把页面显示的授权码复制到下面",
      });
    } catch (e) {
      setCloudMsg({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    }
  }, []);

  /** 用授权码换 token。code 只能用一次、10 分钟有效，所以失败时提示要明确。 */
  const finishBaiduAuth = useCallback(async () => {
    const code = baiduCode.trim();
    if (!code || cloudBusy) return;
    setCloudBusy("test");
    setCloudMsg(null);
    try {
      const st = await api.baiduExchangeCode(code);
      setBaidu(st);
      setBaiduCode("");
      setCloudMsg({ kind: "ok", text: `已登录${st.nickname ? `：${st.nickname}` : ""}` });
    } catch (e) {
      setCloudMsg({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setCloudBusy("");
    }
  }, [baiduCode, cloudBusy]);

  const baiduLogout = useCallback(async () => {
    try {
      await api.baiduLogout();
    } catch {
      /* 删 token 失败也照常刷新界面 */
    }
    setBaidu({ authorized: false, nickname: "", quotaUsed: 0, quotaTotal: 0, remoteDir: "" });
    setCloudFiles([]);
    setCloudMsg(null);
  }, []);

  /** 改远端目录。第三方应用只能写 `/apps/<应用名>/`，写错了百度会回 errno -7 到 cloudMsg。 */
  const saveBaiduDir = useCallback(async (v: string) => {
    try {
      const fixed = await api.baiduSetRemoteDir(v);
      setBaidu((b) => (b ? { ...b, remoteDir: fixed } : b));
    } catch (e) {
      setCloudMsg({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    }
  }, []);

  const runBackup = useCallback(async () => {
    if (!dir || busy) return;
    setBusy("backup");
    setNotice(null);
    try {
      const res = await api.backupNow(dir, settings.includeMedia, settings.keep);
      await refresh(dir);
      const extra = res.removed.length ? `，清掉了 ${res.removed.length} 份旧备份` : "";
      setNotice({
        kind: "ok",
        text: `已备份 ${backupLabel(res.entry.name)}（${formatBytes(res.entry.db_bytes)}${
          res.entry.media_files ? ` + ${res.entry.media_files} 张图` : ""
        }）${extra}`,
      });
      // 开了「备份后自动上传」就直接传到网盘；传失败只提示，不影响本地备份
      if (settings.autoUpload && cloudReady) {
        setCloudBusy("upload");
        await uploadPath(res.entry.path);
        setCloudBusy("");
      }
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy("");
    }
  }, [busy, cloudReady, dir, refresh, settings.autoUpload, settings.includeMedia, settings.keep, uploadPath]);

  const buildExportOptions = useCallback(
    (): ExportOptions => ({
      deckId: scope === "deck" && deckId ? deckId : null,
      cardIds: scope === "picked" && pickedIds.length > 0 ? pickedIds : null,
      types: expTypes,
      tags: expTags,
      includeTags: expIncludeTags,
      includeProgress: expIncludeProgress,
      richText: expRichText,
      includeAnalysis: expIncludeAnalysis,
    }),
    [
      scope,
      deckId,
      pickedIds,
      expTypes,
      expTags,
      expIncludeTags,
      expIncludeProgress,
      expRichText,
      expIncludeAnalysis,
    ],
  );

  // 开关一变就重算预览：让用户关掉「带解析」之前看见会丢什么
  useEffect(() => {
    if (!open) return;
    let alive = true;
    api
      .exportPreview(buildExportOptions())
      .then((p) => {
        if (alive) setExportPreview(p);
      })
      .catch(() => {
        if (alive) setExportPreview(null);
      });
    return () => {
      alive = false;
    };
  }, [open, buildExportOptions]);

  const runExport = useCallback(
    async (format: "csv" | "json") => {
      if (!dir || busy) return;
      setBusy(format);
      setNotice(null);
      setExportProgress({ label: "准备中", done: 0, total: 1 });
      try {
        const res = await api.exportData(dir, format, buildExportOptions());
        setExportProgress({ label: "完成", done: 1, total: 1 });
        setNotice({
          kind: "ok",
          text: `已导出 ${res.rows} 张卡片到 ${res.path}（${formatBytes(res.bytes)}）`,
        });
      } catch (e) {
        setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
      } finally {
        setBusy("");
      }
    },
    [busy, dir, buildExportOptions],
  );

  const runExportApkg = useCallback(async () => {
    if (!dir || busy) return;
    setBusy("apkg");
    setNotice(null);
    setExportProgress({ label: "准备中", done: 0, total: 1 });
    try {
      // 全库导出：Anki 的包按卡组组织，这里不带范围限定
      const res = await api.exportApkg(dir);
      setExportProgress({ label: "完成", done: 1, total: 1 });
      const miss =
        res.missingMedia.length > 0
          ? `；缺 ${res.missingMedia.length} 张图（包里会留空位）`
          : "";
      setNotice({
        kind: res.missingMedia.length > 0 ? "warn" : "ok",
        text: `已导出 ${res.cards} 张卡片（含 ${res.media} 个媒体）到 ${res.path}（${formatBytes(res.bytes)}）${miss}`,
      });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy("");
    }
  }, [busy, dir]);

  /**
   * `.tiku` 题库包：单文件、带逐文件 sha256。
   *
   * 导出与导入都在后端做完，前端只负责「先看一眼再确认」——
   * 整库替换是不可逆的（虽然后端会先留一份恢复前备份），不能让用户点一下就换掉。
   */
  /** 同步：预检一个包的差异，确认后才合并 */
  const runSyncInspect = useCallback(async () => {
    if (!syncPack || syncBusy) return;
    setSyncBusy("inspect");
    setSyncNotice(null);
    setSyncPlan(null);
    try {
      const hs = await api.syncCheckPack(syncPack);
      if (!hs.ok) {
        setSyncNotice({ kind: "err", text: hs.reason });
        return;
      }
      setSyncPlan(await api.syncInspect(syncPack));
    } catch (e) {
      setSyncNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSyncBusy("");
    }
  }, [syncPack, syncBusy]);

  const runSyncApply = useCallback(async () => {
    if (!syncPack || syncBusy) return;
    setSyncBusy("apply");
    setSyncNotice(null);
    try {
      const result = await api.syncApply(syncPack);
      const parts = [`合并完成：处理 ${result.applied} 行`];
      if (result.loserDir) parts.push(`冲突快照 ${result.loserDir}`);
      setSyncNotice({ kind: "ok", text: parts.join("；") });
      setSyncPlan(null);
      onRestored?.();
      await refresh(dir);
      await refreshPacks(dir);
    } catch (e) {
      setSyncNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSyncBusy("");
    }
  }, [syncPack, syncBusy, onRestored, refresh, refreshPacks, dir]);

  const runPackExport = useCallback(async () => {
    if (!dir || packBusy) return;
    setPackBusy("export");
    setPackNotice(null);
    setPackInfo(null);
    try {
      const r = await api.exportTikuPack(dir);
      const missing =
        r.missingMedia.length > 0
          ? `；另有 ${r.missingMedia.length} 张图在磁盘上找不到，没带上`
          : "";
      setPackNotice({
        kind: "ok",
        text: `已导出 ${r.counts.cards} 张卡、${r.counts.media} 张图（${formatBytes(r.bytes)}）${missing}`,
      });
      await refreshPacks(dir);
    } catch (e) {
      setPackNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setPackBusy("");
    }
  }, [dir, packBusy, refreshPacks]);

  const runPackInspect = useCallback(async (path: string) => {
    setPackBusy("inspect");
    setPackNotice(null);
    setPackInfo(null);
    try {
      const info = await api.inspectTikuPack(path);
      if (info.problems.length > 0) {
        setPackNotice({
          kind: "err",
          text: `包不完整，不能导入：${info.problems.slice(0, 3).join("；")}`,
        });
        return;
      }
      setPackInfo(info);
    } catch (e) {
      setPackNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setPackBusy("");
    }
  }, []);

  const runPackImport = useCallback(async () => {
    if (!packInfo || packBusy) return;
    setPackBusy("import");
    setPackNotice(null);
    try {
      const r = await api.importTikuPack(packInfo.path);
      const missing =
        r.missingMedia.length > 0
          ? `；${r.missingMedia.length} 张图包里没有，对应卡片会缺图`
          : "";
      setPackNotice({
        kind: "ok",
        text: `已整库替换为 ${r.counts.cards} 张卡、${r.counts.decks} 个卡组${missing}。替换前那份库在 ${r.safetyBackup}`,
      });
      setPackInfo(null);
      // 库换了：列表、卡组、标签、复习进度全都得重拉
      onRestored?.();
      await refresh(dir);
      await refreshPacks(dir);
    } catch (e) {
      // 失败就把确认框收掉：留着会让人以为还能再点一次，
      // 得重新「检查并导入」走一遍才知道包是不是真坏了
      setPackInfo(null);
      setPackNotice({
        kind: "err",
        text: `导入失败，现有数据未改动：${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      setPackBusy("");
    }
  }, [packInfo, packBusy, onRestored, refresh, refreshPacks, dir]);

  /**
   * 合并导入：检查与执行是两条命令，中间隔着确认框。
   *
   * 检查会真的跑一遍「会新建什么」，所以勾选「保留两份」之后必须重算——
   * 那个开关直接改变卡片数量，拿旧的数字去执行会跟用户看到的不一致。
   */
  /** 系统文件框：导出目录外的 .json / .apkg 也能直接选，不用先拷进来 */
  const pickImportFile = useCallback(async () => {
    try {
      const chosen = await openFileDialog({
        multiple: false,
        filters: [
          { name: "题库导出 / Anki 牌组 / 制卡稿", extensions: ["json", "apkg", "md", "zip"] },
          { name: "所有文件", extensions: ["*"] },
        ],
      });
      if (typeof chosen !== "string" || !chosen) return;
      setImportPath(chosen);
      setImportPlan(null);
      setImportNotice(null);
    } catch {
      /* 用户取消文件框，不算错误 */
    }
  }, []);

  const runImportInspect = useCallback(
    async (keep: boolean) => {
      if (!importPath || importBusy) return;
      setImportBusy("inspect");
      setImportNotice(null);
      setImportPlan(null);
      try {
        const out = importPath.toLowerCase().endsWith(".apkg")
          ? await api.inspectApkg(importPath, keep)
          : await api.inspectImport(importPath, keep);
        if (out.plan.problems.length > 0) {
          setImportNotice({
            kind: "err",
            text: `不能导入：${out.plan.problems.join("；")}`,
          });
          return;
        }
        setImportPlan(out);
      } catch (e) {
        setImportNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
      } finally {
        setImportBusy("");
      }
    },
    [importPath, importBusy],
  );

  const runImportApply = useCallback(async () => {
    if (!importPlan || importBusy) return;
    setImportBusy("apply");
    setImportNotice(null);
    try {
      const path = importPlan.plan.path;
      const out = path.toLowerCase().endsWith(".apkg")
        ? await api.importApkg(path, keepDup)
        : await api.importMerge(path, keepDup);
      const r = out.report;
      const parts = [`已导入 ${r.cardsAdded} 张卡`];
      if (r.cardsSkipped > 0) parts.push(`${r.cardsSkipped} 张重复已跳过`);
      if (r.decksCreated > 0) parts.push(`新建 ${r.decksCreated} 个卡组`);
      if (r.notetypesCreated > 0) parts.push(`新建 ${r.notetypesCreated} 个题型`);
      if (r.mediaAdded > 0) parts.push(`图片落盘 ${r.mediaAdded} 张`);
      if (r.mediaReused > 0) parts.push(`复用已有图片 ${r.mediaReused} 张`);
      const missing =
        r.missingMedia.length > 0
          ? `。另有 ${r.missingMedia.length} 张图本机没有，对应卡片会缺图`
          : "";
      setImportNotice({ kind: "ok", text: parts.join("，") + missing });
      setImportPlan(null);
      // 卡片、卡组、标签都变了，让上层重拉
      onRestored?.();
      await refresh(dir);
    } catch (e) {
      // 后端整批一个事务，失败时库里一个字节没动，所以可以这么说
      setImportPlan(null);
      setImportNotice({
        kind: "err",
        text: `导入失败，现有数据未改动：${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      setImportBusy("");
    }
  }, [importPlan, importBusy, keepDup, onRestored, refresh, dir]);

  /**
   * 恢复：拿一份备份覆盖当前库。
   *
   * 后端会先给当前库做一份 `恢复前-…` 快照再覆盖，所以这里只需要二次确认，
   * 不用再做「要不要先备份」的询问——那一步是强制的。
   */
  const runVerify = useCallback(
    async (name: string) => {
      setBusy("verify");
      setNotice(null);
      try {
        await api.verifyBackup(dir, name);
        await refresh(dir);
        setNotice({ kind: "ok", text: `${name} 完整性校验通过` });
      } catch (e) {
        setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
      } finally {
        setBusy("");
      }
    },
    [dir, refresh],
  );

  const runRestore = useCallback(
    async (path: string) => {
      if (busy) return;
      setBusy("restore");
      setNotice(null);
      try {
        const res = await api.restoreBackup(path);
        setConfirmPath(null);
        setNotice({
          kind: "ok",
          text: `已恢复 ${formatBytes(res.db_bytes)}${
            res.media_files > 0 ? `，补回 ${res.media_files} 张图` : ""
          }。恢复前的旧库留在 ${res.safety_backup}`,
        });
        onRestored?.();
      } catch (e) {
        setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
      } finally {
        setBusy("");
      }
    },
    [busy, onRestored],
  );

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/25 p-4"
      data-backup-panel
      onClick={onClose}
    >
      <div
        className="flex max-h-[88vh] w-full max-w-xl flex-col rounded-xl border border-line bg-surface shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-start gap-3 border-b border-line px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <h2 className="text-[14px] font-semibold tracking-wide text-ink">数据</h2>
            <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-faint">
              备份是整个数据库的一致快照，恢复时用它替换 data 目录里的 tiku.db
            </p>
          </div>
          <button
            onClick={onClose}
            title="关闭（Esc）"
            className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-ink-soft transition hover:bg-black/[0.04]"
          >
            <X size={15} strokeWidth={1.8} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {/* 备份目录 */}
          <section>
            <label className="mb-1.5 block text-[11.5px] tracking-wide text-ink-faint">
              备份目录
            </label>
            <div className="flex gap-2">
              <input
                value={settings.dir}
                onChange={(e) => patch({ dir: e.target.value })}
                placeholder={resolved || "（加载中）"}
                data-backup-dir
                spellCheck={false}
                className="min-w-0 flex-1 rounded-md border border-line bg-paper px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-[#c9c1b5]"
              />
              <button
                onClick={() => void api.openFolder(dir).catch(() => {})}
                title="在文件管理器里打开"
                className="flex shrink-0 items-center gap-1 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03]"
              >
                <FolderOpen size={13} strokeWidth={1.8} />
                打开
              </button>
            </div>

            {syncDirs.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-ink-faint">放到网盘同步目录：</span>
                {syncDirs.map((s) => (
                  <button
                    key={s.path}
                    onClick={() => patch({ dir: `${s.path}\\TiKu` })}
                    title={s.path}
                    data-sync-dir={s.name}
                    className="rounded border border-line px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:border-accent/40 hover:text-accent"
                  >
                    {s.name}
                  </button>
                ))}
              </div>
            )}

            <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-[12px] text-ink-soft">
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={settings.includeMedia}
                  onChange={(e) => patch({ includeMedia: e.target.checked })}
                  className="accent-[#b8452f]"
                />
                连图片一起备份
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={settings.autoDaily}
                  onChange={(e) => patch({ autoDaily: e.target.checked })}
                  className="accent-[#b8452f]"
                />
                每天首次打开时自动备份
              </label>
              <label className="flex items-center gap-1.5" title="本地备份与网盘上的备份都按这个数保留">
                保留
                <select
                  value={settings.keep}
                  onChange={(e) => patch({ keep: Number(e.target.value) })}
                  className="rounded border border-line bg-paper px-1 py-0.5 text-[12px] outline-none"
                >
                  {[3, 5, 10, 20, 50].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
                份
              </label>
            </div>
          </section>

          {/* 备份动作 */}
          <section className="mt-4 flex items-center gap-2">
            <button
              onClick={() => void runBackup()}
              data-backup-run
              disabled={!dir || busy !== ""}
              className="flex items-center gap-1.5 rounded-md bg-ink px-3 py-1.5 text-[12px] text-paper transition hover:bg-accent disabled:opacity-40"
            >
              {busy === "backup" ? (
                <Loader2 size={13} className="animate-spin" strokeWidth={1.9} />
              ) : (
                <Archive size={13} strokeWidth={1.8} />
              )}
              立即备份
            </button>
            <span className="text-[11.5px] text-ink-faint">
              生成 <code className="text-ink-soft">tiku-日期-时间/tiku.db</code>
            </span>
          </section>

          {/* 已有备份 */}
          {backups.length > 0 && (
            <section className="mt-3">
              <p className="mb-1 text-[11.5px] tracking-wide text-ink-faint">
                已有 {backups.length} 份
              </p>
              <ul
                data-backup-list
                className="max-h-40 overflow-y-auto rounded-md border border-line"
              >
                {backups.map((b, i) => (
                  <li
                    key={b.path}
                    data-backup-entry
                    className={`flex items-center gap-2 px-2.5 py-1.5 text-[12px] ${
                      i > 0 ? "border-t border-line/70" : ""
                    }`}
                  >
                    <span className="tabular-nums text-ink">{backupLabel(b.name)}</span>
                    <span className="text-[11px] text-ink-faint">
                      {formatBytes(b.db_bytes)}
                      {b.media_files > 0 ? ` + ${b.media_files} 张图` : ""}
                    </span>
                    {confirmPath === b.path ? (
                      <span className="ml-auto flex shrink-0 items-center gap-2">
                        <span className="text-[11px] text-accent">用这份覆盖当前库？</span>
                        <button
                          data-backup-restore-confirm={b.name}
                          onClick={() => void runRestore(b.path)}
                          disabled={busy !== ""}
                          className="text-[11px] font-medium text-accent transition hover:underline disabled:opacity-40"
                        >
                          {busy === "restore" ? "恢复中…" : "确认恢复"}
                        </button>
                        <button
                          onClick={() => setConfirmPath(null)}
                          className="text-[11px] text-ink-faint transition hover:text-ink-soft"
                        >
                          取消
                        </button>
                      </span>
                    ) : (
                      <span className="ml-auto flex shrink-0 items-center gap-2">
                        {b.verified ? (
                          <span className="text-[10px] text-ink-faint" title="快照写完做过完整性校验">
                            已校验
                          </span>
                        ) : (
                          <button
                            data-backup-verify={b.name}
                            onClick={() => void runVerify(b.name)}
                            disabled={busy !== ""}
                            className="text-[10px] text-ink-faint transition hover:text-accent disabled:opacity-40"
                            title="这份备份还没验过，点此检查它能不能正常打开"
                          >
                            {busy === "verify" ? "校验中…" : "校验"}
                          </button>
                        )}
                        <button
                          data-backup-restore={b.name}
                          onClick={() => setConfirmPath(b.path)}
                          disabled={busy !== ""}
                          className="text-[11px] text-ink-soft transition hover:text-accent disabled:opacity-40"
                        >
                          恢复
                        </button>
                        <button
                          onClick={() => void api.openFolder(b.path).catch(() => {})}
                          className="text-[11px] text-ink-soft transition hover:text-accent"
                        >
                          打开
                        </button>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* 题库包（.tiku）：单文件、带校验，换机器 / 手机端导入用 */}
          <section className="mt-4 border-t border-line pt-3.5" data-pack-section>
            <div className="flex flex-wrap items-baseline gap-x-2">
              <p className="text-[11.5px] tracking-wide text-ink-faint">题库包（.tiku）</p>
              <span className="text-[11px] text-ink-faint">
                整库打包 + 逐文件校验，换机器或导入手机用；导入是整库替换
              </span>
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                onClick={() => void runPackExport()}
                data-pack-export
                disabled={!dir || packBusy !== ""}
                className="flex items-center gap-1.5 rounded-md bg-ink px-3 py-1.5 text-[12px] text-paper transition hover:bg-accent disabled:opacity-40"
              >
                {packBusy === "export" ? (
                  <Loader2 size={13} className="animate-spin" strokeWidth={1.9} />
                ) : (
                  <Package size={13} strokeWidth={1.8} />
                )}
                导出 .tiku
              </button>
              <button
                onClick={() => void refreshPacks(dir)}
                disabled={!dir}
                className="flex items-center gap-1 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03] disabled:opacity-40"
              >
                <RefreshCw size={12} strokeWidth={1.8} />
                刷新
              </button>
              <span className="text-[11px] text-ink-faint">
                产物在 <code className="text-ink-soft">导出/</code> 下
              </span>
            </div>

            {packNotice && (
              <p
                data-pack-notice
                className={`mt-2 break-all text-[11.5px] leading-relaxed ${
                  packNotice.kind === "ok" ? "text-ink-soft" : "text-accent"
                }`}
              >
                {packNotice.text}
              </p>
            )}

            {packInfo && (
              <div
                data-pack-confirm
                className="mt-2 rounded-md border border-[#e2d3b3] bg-[#fdf8ec] px-2.5 py-2 text-[11.5px] leading-relaxed text-[#8a6a1f]"
              >
                <p>
                  用 <span className="tabular-nums">{packInfo.path.split(/[\\/]/).pop()}</span>{" "}
                  整库替换当前数据：
                  {packInfo.manifest.counts.cards} 张卡 / {packInfo.manifest.counts.decks} 个卡组 /{" "}
                  {packInfo.manifest.counts.media} 张图，库结构 v{packInfo.manifest.schemaVersion}
                  {packInfo.manifest.schemaVersion < packInfo.currentSchema ? "（导入时会自动升级）" : ""}，
                  生成于 {packInfo.manifest.createdAtText}。
                </p>
                <p className="mt-0.5 opacity-75">
                  现有库会先自动另存到 backups/恢复前-…，导错了还能换回来。
                </p>
                <div className="mt-1.5 flex items-center gap-2">
                  <button
                    data-pack-import-confirm
                    onClick={() => void runPackImport()}
                    disabled={packBusy !== ""}
                    className="rounded bg-[#8a6a1f] px-2.5 py-1 text-[11.5px] text-white transition hover:brightness-95 disabled:opacity-40"
                  >
                    {packBusy === "import" ? "导入中…" : "确认整库替换"}
                  </button>
                  <button
                    onClick={() => setPackInfo(null)}
                    disabled={packBusy !== ""}
                    className="text-[11.5px] text-[#8a6a1f]/80 transition hover:underline disabled:opacity-40"
                  >
                    取消
                  </button>
                </div>
              </div>
            )}

            {packs.length > 0 && (
              <ul
                data-pack-list
                className="mt-2 max-h-36 overflow-y-auto rounded-md border border-line"
              >
                {packs.map((p, i) => (
                  <li
                    key={p.path}
                    data-pack-entry
                    className={`flex items-center gap-2 px-2.5 py-1.5 text-[12px] ${
                      i > 0 ? "border-t border-line/70" : ""
                    }`}
                  >
                    <span className="min-w-0 truncate tabular-nums text-ink" title={p.path}>
                      {p.name}
                    </span>
                    <span className="shrink-0 text-[11px] text-ink-faint">
                      {formatBytes(p.bytes)}
                    </span>
                    <span className="ml-auto flex shrink-0 items-center gap-2">
                      <button
                        data-pack-inspect={p.name}
                        onClick={() => void runPackInspect(p.path)}
                        disabled={packBusy !== ""}
                        className="text-[11px] text-ink-soft transition hover:text-accent disabled:opacity-40"
                      >
                        检查并导入
                      </button>
                      <button
                        onClick={() => void api.openFolder(p.path).catch(() => {})}
                        className="text-[11px] text-ink-soft transition hover:text-accent"
                      >
                        打开
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* 按卡合并同步：两边都留，冲突按逻辑时钟取新 */}
          <section className="mt-4 border-t border-line pt-3.5" data-sync-section>
            <div className="flex flex-wrap items-baseline gap-x-2">
              <p className="text-[11.5px] tracking-wide text-ink-faint">按卡合并同步</p>
              <span className="text-[11px] text-ink-faint">
                选另一台机器导出的 .tiku，两边卡片都保留；同一张冲突时按逻辑时钟取新
              </span>
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-2">
              <input
                data-sync-pack
                value={syncPack}
                onChange={(e) => {
                  setSyncPack(e.target.value);
                  setSyncPlan(null);
                  setSyncNotice(null);
                }}
                placeholder="另一台机器的 .tiku 完整路径"
                className="min-w-0 flex-1 rounded-md border border-line bg-surface px-2 py-1.5 text-[12px] text-ink"
              />
              <button
                data-sync-pick
                onClick={() => {
                  void openFileDialog({
                    multiple: false,
                    filters: [{ name: "题库包", extensions: ["tiku"] }],
                  }).then((p) => {
                    if (typeof p === "string" && p) {
                      setSyncPack(p);
                      setSyncPlan(null);
                      setSyncNotice(null);
                    }
                  }).catch(() => {});
                }}
                className="flex items-center gap-1 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03]"
              >
                <FolderOpen size={12} strokeWidth={1.8} />
                选文件
              </button>
              <button
                data-sync-inspect
                onClick={() => void runSyncInspect()}
                disabled={!syncPack || syncBusy !== ""}
                className="flex items-center gap-1 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03] disabled:opacity-40"
              >
                {syncBusy === "inspect" ? (
                  <Loader2 size={12} className="animate-spin" strokeWidth={1.9} />
                ) : (
                  <Upload size={12} strokeWidth={1.8} />
                )}
                检查差异
              </button>
            </div>

            {syncNotice && (
              <p
                data-sync-notice
                className={`mt-2 break-all text-[11.5px] leading-relaxed ${
                  syncNotice.kind === "ok" ? "text-ink-soft" : "text-accent"
                }`}
              >
                {syncNotice.text}
              </p>
            )}

            {syncPlan && (
              <div
                data-sync-confirm
                className="mt-2 rounded-md border border-[#e2d3b3] bg-[#fdf8ec] px-2.5 py-2 text-[11.5px] leading-relaxed text-[#8a6a1f]"
              >
                <p>
                  来自设备 <code>{syncPlan.fromDevice.slice(0, 8)}</code>，逻辑时钟{" "}
                  {syncPlan.fromLamport}。检查差异：
                </p>
                <ul className="mt-1 space-y-0.5">
                  {syncPlan.tables.map((t) => (
                    <li key={t.table} className="tabular-nums">
                      {t.table}：新增 {t.add}、更新 {t.update}、跳过 {t.skip}
                    </li>
                  ))}
                </ul>
                <p className="mt-1 opacity-80">
                  其中 {syncPlan.conflicts} 行会被远端覆盖，输家快照写到 backups/同步冲突-…。
                </p>
                <div className="mt-1.5 flex items-center gap-2">
                  <button
                    data-sync-apply
                    onClick={() => void runSyncApply()}
                    disabled={syncBusy !== ""}
                    className="rounded bg-[#8a6a1f] px-2.5 py-1 text-[11.5px] text-white transition hover:brightness-95 disabled:opacity-40"
                  >
                    {syncBusy === "apply" ? "合并中…" : "确认合并"}
                  </button>
                  <button
                    onClick={() => setSyncPlan(null)}
                    disabled={syncBusy !== ""}
                    className="text-[11.5px] text-[#8a6a1f]/80 transition hover:underline disabled:opacity-40"
                  >
                    取消
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* 合并导入：把一份 JSON 导出并进来，现有数据不动 */}
          <section className="mt-4 border-t border-line pt-3.5" data-import-section>
            <div className="flex flex-wrap items-baseline gap-x-2">
              <p className="text-[11.5px] tracking-wide text-ink-faint">
                从导出文件 / Anki 牌组 / 制卡稿导入（合并）
              </p>
              <span className="text-[11px] text-ink-faint">
                并进当前库，同名卡组自动合并；重复的卡按内容识别；Markdown 制卡稿
                （.md）或带图片的制卡稿包（.zip，规则见 导入模板/AGENT-IMPORT.md）直接选进来即可
              </span>
            </div>

            {onOpenCsv && (
              <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-line/70 bg-[#faf8f5] px-2.5 py-2">
                <span className="min-w-0 flex-1 text-[11.5px] leading-relaxed text-ink-faint">
                  要导入 Excel / CSV 表格？那需要逐列指定「哪列是卡组、哪列是正面」，
                  在单独的向导里做。
                </span>
                <button
                  data-open-csv-from-backup
                  onClick={onOpenCsv}
                  className="shrink-0 rounded-md border border-line px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
                >
                  打开 CSV 导入向导
                </button>
              </div>
            )}

            {onOpenFenbi && (
              <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-line/70 bg-[#faf8f5] px-2.5 py-2">
                <span className="min-w-0 flex-1 text-[11.5px] leading-relaxed text-ink-faint">
                  在粉笔网页版做题时，用浏览器扩展点一下就能收进题库，
                  免去截图识别再粘贴。
                </span>
                <button
                  data-open-fenbi-from-backup
                  onClick={onOpenFenbi}
                  className="shrink-0 rounded-md border border-line px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
                >
                  粉笔收题设置
                </button>
              </div>
            )}

            {exports.length === 0 && !importPath ? (
              <div className="mt-2 space-y-1 text-[11.5px] leading-relaxed text-ink-faint">
                <p>
                  这个目录里还没有可导入的文件。先在下面「导出」里导一份 JSON（勾上富文本才无损），
                  把 Anki 导出的 .apkg 放进这个目录，或把 agent 生成的制卡稿放进来
                  （.md 文字稿，或 .zip 包＝制卡稿 + images/ 图片文件夹）。
                </p>
                {/* 空列表时最容易误会成「没有导入功能」：把实际在查的目录写出来，
                    目录指错（比如指到空的网盘同步夹）一眼就能发现 */}
                <p className="break-all">
                  正在查：
                  <code className="text-ink-soft">
                    {`${dir ? dir.replace(/[\\/]+$/, "") : "默认备份目录"}\\导出`}
                  </code>
                </p>
                <button
                  data-import-pick-empty
                  onClick={() => void pickImportFile()}
                  className="mt-1 inline-flex items-center gap-1 rounded-md border border-line px-2.5 py-1.5 text-[11.5px] text-ink-soft transition hover:bg-black/[0.03]"
                >
                  <FolderOpen size={12} strokeWidth={1.8} />
                  从其他位置选文件
                </button>
              </div>
            ) : (
              <>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <select
                    data-import-select
                    value={importPath}
                    onChange={(e) => {
                      setImportPath(e.target.value);
                      setImportPlan(null);
                      setImportNotice(null);
                    }}
                    className="min-w-0 max-w-full flex-1 rounded-md border border-line bg-surface px-2 py-1.5 text-[12px] text-ink"
                  >
                    {exports.map((f) => (
                      <option key={f.path} value={f.path}>
                        {f.name}（{formatBytes(f.bytes)}）
                      </option>
                    ))}
                    {importPath && !exports.some((f) => f.path === importPath) && (
                      <option value={importPath}>{importPath.split(/[\\/]/).pop()}</option>
                    )}
                  </select>
                  <button
                    data-import-pick
                    title="从任意位置选文件"
                    onClick={() => void pickImportFile()}
                    disabled={importBusy !== ""}
                    className="flex items-center gap-1 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03] disabled:opacity-40"
                  >
                    <FolderOpen size={12} strokeWidth={1.8} />
                    选文件
                  </button>
                  <button
                    data-import-inspect
                    onClick={() => void runImportInspect(keepDup)}
                    disabled={!importPath || importBusy !== ""}
                    className="flex items-center gap-1 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03] disabled:opacity-40"
                  >
                    {importBusy === "inspect" ? (
                      <Loader2 size={12} className="animate-spin" strokeWidth={1.9} />
                    ) : (
                      <Upload size={12} strokeWidth={1.8} />
                    )}
                    检查
                  </button>
                </div>

                {importNotice && (
                  <p
                    data-import-notice
                    className={`mt-2 break-all text-[11.5px] leading-relaxed ${
                      importNotice.kind === "ok" ? "text-ink-soft" : "text-accent"
                    }`}
                  >
                    {importNotice.text}
                  </p>
                )}

                {importPlan && (
                  <div
                    data-import-confirm
                    className="mt-2 rounded-md border border-[#e2d3b3] bg-[#fdf8ec] px-2.5 py-2 text-[11.5px] leading-relaxed text-[#8a6a1f]"
                  >
                    <p>
                      将写入 <span className="tabular-nums">{importPlan.plan.cardsNew}</span> 张卡
                      {importPlan.plan.cardsDuplicate > 0 && (
                        <>
                          ，其中{" "}
                          <span className="tabular-nums">{importPlan.plan.cardsDuplicate}</span>{" "}
                          张与本地内容重复
                        </>
                      )}
                      ；卡组新建{" "}
                      <span className="tabular-nums">{importPlan.plan.decksNew}</span> 个、复用{" "}
                      <span className="tabular-nums">{importPlan.plan.decksReused}</span> 个
                      {importPlan.plan.notetypesNew > 0 && (
                        <>
                          ，题型新建{" "}
                          <span className="tabular-nums">{importPlan.plan.notetypesNew}</span> 个
                        </>
                      )}
                      。
                      {importPlan.plan.exportedAtText && (
                        <>导出时间 {importPlan.plan.exportedAtText}。</>
                      )}
                    </p>

                    {importPlan.plan.mediaTotal > 0 && (
                      <p className="mt-0.5" data-import-media>
                        媒体 <span className="tabular-nums">{importPlan.plan.mediaTotal}</span> 个：
                        新增 <span className="tabular-nums">{importPlan.plan.mediaNew}</span>、
                        本地已有 <span className="tabular-nums">{importPlan.plan.mediaReused}</span>
                        {importPlan.plan.mediaUnsupported > 0 && (
                          <>
                            、不支持{" "}
                            <span className="tabular-nums">{importPlan.plan.mediaUnsupported}</span>
                          </>
                        )}
                        。
                      </p>
                    )}

                    {importPlan.plan.perDeck.length > 1 && (
                      <ul className="mt-1 max-h-24 overflow-y-auto opacity-80">
                        {importPlan.plan.perDeck.slice(0, 12).map((d) => (
                          <li key={d.label} className="tabular-nums">
                            · {d.label}：{d.newCards} 张
                            {d.duplicateCards > 0 ? `（重复 ${d.duplicateCards}）` : ""}
                          </li>
                        ))}
                        {importPlan.plan.perDeck.length > 12 && (
                          <li>· 另有 {importPlan.plan.perDeck.length - 12} 个卡组…</li>
                        )}
                      </ul>
                    )}

                    {importPlan.plan.notes.length > 0 && (
                      <ul className="mt-1 opacity-80">
                        {importPlan.plan.notes.map((n) => (
                          <li key={n}>· {n}</li>
                        ))}
                      </ul>
                    )}

                    <label className="mt-1.5 flex cursor-pointer items-center gap-1.5">
                      <input
                        data-import-keep-dup
                        type="checkbox"
                        checked={keepDup}
                        onChange={(e) => {
                          const v = e.target.checked;
                          setKeepDup(v);
                          // 数量会变，必须按新开关重算一遍再让用户确认
                          void runImportInspect(v);
                        }}
                        className="accent-[#8a6a1f]"
                      />
                      重复的也导入（保留两份）
                    </label>

                    {importPlan.plan.cardsNew === 0 && importPlan.plan.decksNew === 0 ? (
                      // 一条都不会写：留在那儿点一下什么都不发生，比没有按钮更糟
                      <div className="mt-1.5 flex items-center gap-2">
                        <span className="opacity-80">
                          {isApkg
                            ? "这个牌组的内容本地都有了，没有需要导入的。"
                            : "这份文件的内容本地都有了，没有需要导入的。"}
                        </span>
                        <button
                          onClick={() => setImportPlan(null)}
                          className="text-[11.5px] text-[#8a6a1f]/80 transition hover:underline"
                        >
                          关闭
                        </button>
                      </div>
                    ) : (
                      <div className="mt-1.5 flex items-center gap-2">
                        <button
                          data-import-apply
                          onClick={() => void runImportApply()}
                          disabled={importBusy !== ""}
                          className="rounded bg-[#8a6a1f] px-2.5 py-1 text-[11.5px] text-white transition hover:brightness-95 disabled:opacity-40"
                        >
                          {importBusy === "apply" ? "导入中…" : "确认合并"}
                        </button>
                        <button
                          onClick={() => setImportPlan(null)}
                          disabled={importBusy !== ""}
                          className="text-[11.5px] text-[#8a6a1f]/80 transition hover:underline disabled:opacity-40"
                        >
                          取消
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </section>

          {/* 导出 */}
          <section className="mt-4 border-t border-line pt-3.5" data-export-section>
            <p className="mb-1.5 text-[11.5px] tracking-wide text-ink-faint">导出</p>

            {/* 五个开关：范围 / 类型 / 标签 / 标签列 / 复习进度 / 富文本 */}
            <div className="grid gap-2 rounded-md border border-line bg-paper px-2.5 py-2">
              <div className="flex items-center gap-2">
                <span className="w-14 shrink-0 text-[11.5px] text-ink-faint">范围</span>
                <select
                  value={scope}
                  onChange={(e) => setScope(e.target.value as "all" | "deck" | "picked")}
                  data-export-scope
                  className="min-w-0 rounded border border-line bg-surface px-1 py-0.5 text-[12px] text-ink-soft outline-none"
                >
                  <option value="all">全部卡片</option>
                  {deckId && <option value="deck">仅「{deckName ?? "当前卡组"}」</option>}
                  {pickedIds.length > 0 && (
                    <option value="picked">选中的 {pickedIds.length} 张</option>
                  )}
                </select>
              </div>

              <div className="flex items-start gap-2">
                <span className="mt-0.5 w-14 shrink-0 text-[11.5px] text-ink-faint">题型</span>
                <div className="flex flex-wrap gap-1">
                  {[...new Map(notetypes.map((n) => [n.type, n.name])).entries()].map(
                    ([type, name]) => {
                      const on = expTypes.includes(type);
                      return (
                        <button
                          key={type}
                          data-export-type={type}
                          onClick={() =>
                            setExpTypes((ts) =>
                              ts.includes(type) ? ts.filter((t) => t !== type) : [...ts, type],
                            )
                          }
                          className={`rounded px-1.5 py-0.5 text-[11px] transition ${
                            on
                              ? "bg-accent-soft text-accent"
                              : "text-ink-faint hover:bg-black/[0.04]"
                          }`}
                        >
                          {name}
                        </button>
                      );
                    },
                  )}
                  <span className="self-center text-[10.5px] text-ink-faint">不选 = 全部</span>
                </div>
              </div>

              {tags.length > 0 && (
                <div className="flex items-start gap-2">
                  <span className="mt-0.5 w-14 shrink-0 text-[11.5px] text-ink-faint">标签</span>
                  <div className="flex max-h-16 flex-wrap gap-1 overflow-y-auto">
                    {tags.map((t) => {
                      const on = expTags.includes(t.tag);
                      return (
                        <button
                          key={t.tag}
                          data-export-tag={t.tag}
                          onClick={() =>
                            setExpTags((ts) =>
                              ts.includes(t.tag) ? ts.filter((x) => x !== t.tag) : [...ts, t.tag],
                            )
                          }
                          className={`rounded px-1.5 py-0.5 text-[11px] transition ${
                            on
                              ? "bg-accent-soft text-accent"
                              : "text-ink-faint hover:bg-black/[0.04]"
                          }`}
                        >
                          #{t.tag}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <label className="flex items-center gap-1.5 text-[11.5px] text-ink-soft">
                  <input
                    type="checkbox"
                    checked={expIncludeTags}
                    onChange={(e) => setExpIncludeTags(e.target.checked)}
                    data-export-flag="tags"
                    className="accent-ink"
                  />
                  带标签
                </label>
                <label className="flex items-center gap-1.5 text-[11.5px] text-ink-soft">
                  <input
                    type="checkbox"
                    checked={expIncludeProgress}
                    onChange={(e) => setExpIncludeProgress(e.target.checked)}
                    data-export-flag="progress"
                    className="accent-ink"
                  />
                  带复习进度
                  <span className="text-ink-faint">（状态 / 到期 / 错误次数）</span>
                </label>
                <label className="flex items-center gap-1.5 text-[11.5px] text-ink-soft">
                  <input
                    type="checkbox"
                    checked={expRichText}
                    onChange={(e) => setExpRichText(e.target.checked)}
                    data-export-flag="rich"
                    className="accent-ink"
                  />
                  保留公式与填空标记
                  <span className="text-ink-faint">（不勾 = 转纯文本）</span>
                </label>
                <label className="flex items-center gap-1.5 text-[11.5px] text-ink-soft">
                  <input
                    type="checkbox"
                    checked={expIncludeAnalysis}
                    onChange={(e) => setExpIncludeAnalysis(e.target.checked)}
                    data-export-flag="analysis"
                    className="accent-ink"
                  />
                  带解析
                  <span className="text-ink-faint">（填空提示 / 公式源码 / 解析备注）</span>
                </label>
              </div>
            </div>

            {exportPreview && (
              <div
                data-export-preview
                className="mt-2 rounded-md border border-line/70 bg-black/[0.015] p-2.5"
              >
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-ink-soft">导出效果预览</span>
                  {exportPreview.losesAnalysis && (
                    <span className="text-[10.5px] text-accent">
                      当前开关会丢掉解析与公式源码
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <p className="mb-1 text-[10px] text-ink-faint">完整</p>
                    <div className="space-y-1">
                      {exportPreview.rows.map((r) => (
                        <div
                          key={r.label}
                          className="rounded bg-white/60 px-1.5 py-1 text-[10.5px] leading-snug text-ink-soft"
                        >
                          <span className="mr-1 text-ink-faint">{r.label}</span>
                          {r.full || <span className="italic">（空）</span>}
                        </div>
                      ))}
                    </div>
                  </div>
                  <div>
                    <p className="mb-1 text-[10px] text-ink-faint">导出后</p>
                    <div className="space-y-1">
                      {exportPreview.rows.map((r) => (
                        <div
                          key={r.label}
                          className={
                            r.full !== r.exported
                              ? "rounded border border-accent/40 bg-accent/[0.04] px-1.5 py-1 text-[10.5px] leading-snug text-ink-soft"
                              : "rounded bg-white/60 px-1.5 py-1 text-[10.5px] leading-snug text-ink-soft"
                          }
                        >
                          <span className="mr-1 text-ink-faint">{r.label}</span>
                          {r.exported || <span className="italic text-ink-faint">（不会导出）</span>}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
                <p className="mt-1.5 text-[10px] leading-relaxed text-ink-faint">
                  预览用示例卡生成，与真实导出走同一套剥离逻辑；标红的字段表示会被改写。
                </p>
              </div>
            )}

            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                onClick={() => void runExport("csv")}
                data-backup-export="csv"
                disabled={!dir || busy !== ""}
                className="flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03] disabled:opacity-40"
              >
                {busy === "csv" ? (
                  <Loader2 size={13} className="animate-spin" strokeWidth={1.9} />
                ) : (
                  <FileSpreadsheet size={13} strokeWidth={1.8} />
                )}
                CSV（Excel 看）
              </button>
              <button
                onClick={() => void runExport("json")}
                data-backup-export="json"
                disabled={!dir || busy !== ""}
                className="flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03] disabled:opacity-40"
              >
                {busy === "json" ? (
                  <Loader2 size={13} className="animate-spin" strokeWidth={1.9} />
                ) : (
                  <FileJson size={13} strokeWidth={1.8} />
                )}
                JSON（完整）
              </button>
              <button
                onClick={() => void runExportApkg()}
                data-backup-export="apkg"
                disabled={!dir || busy !== ""}
                title="Anki 旧版格式包（.apkg），Anki 打开即可导入；公式转 LaTeX 文本，样式不保留"
                className="flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03] disabled:opacity-40"
              >
                {busy === "apkg" ? (
                  <Loader2 size={13} className="animate-spin" strokeWidth={1.9} />
                ) : (
                  <FileJson size={13} strokeWidth={1.8} />
                )}
                .apkg（给 Anki）
              </button>
            </div>
            {exportProgress && (busy === "csv" || busy === "json" || exportProgress.label === "完成") && (
              <div data-export-progress className="mt-2">
                <div className="mb-1 flex items-center justify-between text-[11px] text-ink-faint">
                  <span>{exportProgress.label}</span>
                  <span className="tabular-nums">
                    {exportProgress.total > 0
                      ? `${Math.round((exportProgress.done / exportProgress.total) * 100)}%`
                      : ""}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-line/70">
                  <div
                    className="h-full rounded-full bg-accent transition-[width] duration-150"
                    style={{
                      width: `${exportProgress.total > 0 ? (exportProgress.done / exportProgress.total) * 100 : 0}%`,
                    }}
                  />
                </div>
              </div>
            )}
            <p className="mt-1.5 text-[11px] leading-relaxed text-ink-faint">
              导出到 <code className="text-ink-soft">备份目录/导出/</code>
              。CSV 给人看，JSON 留着将来回灌；关掉「复习进度」的 JSON 不再是可回灌的完整备份。
            </p>
          </section>

          {/* 网盘同步 */}
          <section className="mt-4 border-t border-line pt-3.5" data-cloud-section>
            <div className="mb-1.5 flex items-center gap-2">
              <Cloud size={13} strokeWidth={1.7} className="text-ink-faint" />
              <span className="text-[11.5px] tracking-wide text-ink-faint">网盘同步</span>
              <div className="ml-auto flex items-center gap-1" data-cloud-provider-switch>
                {(["dav", "baidu"] as const).map((p) => (
                  <button
                    key={p}
                    onClick={() => pickProvider(p)}
                    data-cloud-provider={p}
                    className={`rounded px-1.5 py-0.5 text-[10.5px] transition ${
                      provider === p
                        ? "bg-accent-soft text-accent"
                        : "text-ink-faint hover:bg-black/[0.03]"
                    }`}
                  >
                    {p === "dav" ? "WebDAV" : "百度网盘"}
                  </button>
                ))}
              </div>
            </div>

            <p className="mb-1.5 text-[11px] leading-relaxed text-ink-faint">
              上传后按上面「保留 N 份」自动清掉网盘上的旧包，不用自己去网盘里翻；列表里也能逐条删。
            </p>

            {provider === "dav" ? (
            <div className="grid grid-cols-2 gap-1.5">
              <input
                value={cloud.url}
                onChange={(e) => setCloud({ ...cloud, url: e.target.value })}
                placeholder="服务器地址，如 https://dav.jianguoyun.com/dav"
                spellCheck={false}
                data-cloud-url
                className="col-span-2 rounded-md border border-line bg-paper px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-[#c9c1b5]"
              />
              <input
                value={cloud.username}
                onChange={(e) => setCloud({ ...cloud, username: e.target.value })}
                placeholder="账号（邮箱）"
                spellCheck={false}
                data-cloud-user
                className="rounded-md border border-line bg-paper px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-[#c9c1b5]"
              />
              <input
                value={cloud.password}
                onChange={(e) => setCloud({ ...cloud, password: e.target.value })}
                placeholder="应用密码"
                type="password"
                data-cloud-pass
                className="rounded-md border border-line bg-paper px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-[#c9c1b5]"
              />
              <input
                value={cloud.remote_dir}
                onChange={(e) => setCloud({ ...cloud, remote_dir: e.target.value })}
                placeholder="远端目录，如 TiKu"
                spellCheck={false}
                data-cloud-dir
                className="col-span-2 rounded-md border border-line bg-paper px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-[#c9c1b5]"
              />
            </div>
            ) : baidu?.authorized ? (
              <div className="space-y-1.5">
                <div
                  data-baidu-account
                  className="flex items-center gap-2 rounded-md border border-line bg-paper px-2.5 py-1.5 text-[12px]"
                >
                  <span className="truncate text-ink">{baidu.nickname || "已登录"}</span>
                  {baidu.quotaTotal > 0 && (
                    <span className="shrink-0 text-[10.5px] text-ink-faint">
                      {formatBytes(baidu.quotaUsed)} / {formatBytes(baidu.quotaTotal)}
                    </span>
                  )}
                  <button
                    onClick={() => void baiduLogout()}
                    data-baidu-logout
                    className="ml-auto flex shrink-0 items-center gap-1 text-[11px] text-ink-soft transition hover:text-accent"
                  >
                    <LogOut size={11} strokeWidth={1.9} />
                    退出
                  </button>
                </div>
                <input
                  key={baidu.remoteDir}
                  defaultValue={baidu.remoteDir}
                  onBlur={(e) => void saveBaiduDir(e.target.value)}
                  placeholder="/apps/TiKu"
                  spellCheck={false}
                  data-baidu-dir
                  className="w-full rounded-md border border-line bg-paper px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-[#c9c1b5]"
                />
                <p className="text-[10.5px] leading-relaxed text-ink-faint">
                  第三方应用只能读写 /apps/ 下与应用同名的那一层
                </p>
              </div>
            ) : (
              <div className="space-y-1.5">
                <button
                  onClick={() => void startBaiduAuth()}
                  data-baidu-authorize
                  className="flex w-full items-center justify-center gap-1.5 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03]"
                >
                  <KeyRound size={13} strokeWidth={1.8} />
                  打开百度授权页
                </button>
                <div className="flex gap-1.5">
                  <input
                    value={baiduCode}
                    onChange={(e) => setBaiduCode(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void finishBaiduAuth();
                    }}
                    placeholder="把授权页上的授权码粘到这里"
                    spellCheck={false}
                    data-baidu-code
                    className="min-w-0 flex-1 rounded-md border border-line bg-paper px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-[#c9c1b5]"
                  />
                  <button
                    onClick={() => void finishBaiduAuth()}
                    disabled={!baiduCode.trim() || cloudBusy !== ""}
                    data-baidu-exchange
                    className="shrink-0 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03] disabled:opacity-40"
                  >
                    完成登录
                  </button>
                </div>
                <p className="text-[10.5px] leading-relaxed text-ink-faint">
                  授权码只能用一次、10 分钟内有效
                </p>
              </div>
            )}

            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                onClick={() => void testCloud()}
                disabled={!cloudReady || cloudBusy !== ""}
                data-cloud-test
                className="flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03] disabled:opacity-40"
              >
                {cloudBusy === "test" ? (
                  <Loader2 size={13} className="animate-spin" strokeWidth={1.9} />
                ) : (
                  <Cloud size={13} strokeWidth={1.8} />
                )}
                测试连接
              </button>
              <button
                onClick={() => void uploadLatest()}
                disabled={!cloudReady || cloudBusy !== "" || backups.length === 0}
                data-cloud-upload
                className="flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03] disabled:opacity-40"
              >
                {cloudBusy === "upload" ? (
                  <Loader2 size={13} className="animate-spin" strokeWidth={1.9} />
                ) : (
                  <Upload size={13} strokeWidth={1.8} />
                )}
                上传最新备份
              </button>
              <button
                onClick={() => void refreshCloud()}
                disabled={!cloudReady || cloudBusy !== ""}
                data-cloud-list
                className="flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03] disabled:opacity-40"
              >
                <RefreshCw size={13} strokeWidth={1.8} />
                看远端
              </button>
              <label className="ml-auto flex cursor-pointer items-center gap-1.5 text-[11.5px] text-ink-soft">
                <input
                  type="checkbox"
                  checked={settings.autoUpload}
                  onChange={(e) => patch({ autoUpload: e.target.checked })}
                  data-cloud-autoupload
                  className="accent-[#b8452f]"
                />
                备份后自动上传
              </label>
            </div>

            {cloudFiles.length > 0 && (
              <ul
                data-cloud-files
                className="mt-2 max-h-32 overflow-y-auto rounded-md border border-line"
              >
                {cloudFiles.map((f, i) => (
                  <li
                    key={f.name}
                    data-cloud-file
                    className={`flex items-center gap-2 px-2.5 py-1.5 text-[12px] ${
                      i > 0 ? "border-t border-line/70" : ""
                    }`}
                  >
                    <span className="truncate text-ink">{f.name}</span>
                    <span className="shrink-0 text-[11px] text-ink-faint">
                      {formatBytes(f.bytes)}
                    </span>
                    <button
                      onClick={() => void downloadFile(f.name)}
                      className="ml-auto flex shrink-0 items-center gap-1 text-[11px] text-ink-soft transition hover:text-accent"
                    >
                      <Download size={11} strokeWidth={1.9} />
                      下载
                    </button>
                    <button
                      onClick={() => setDelFile(f.name)}
                      disabled={cloudBusy !== ""}
                      data-cloud-delete
                      title="删掉远端这一份（本地那份不受影响）"
                      className="flex shrink-0 items-center gap-1 text-[11px] text-ink-faint transition hover:text-accent disabled:opacity-40"
                    >
                      <Trash2 size={11} strokeWidth={1.9} />
                      删除
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {cloudMsg && (
              <p
                data-cloud-msg
                className={`mt-2 break-all rounded-md px-2.5 py-1.5 text-[11.5px] leading-relaxed ${
                  cloudMsg.kind === "ok"
                    ? "bg-[#eef4f2] text-[#4c7a6f]"
                    : "bg-accent-soft text-accent"
                }`}
              >
                {cloudMsg.text}
              </p>
            )}
          </section>

          {notice && (
            <p
              data-backup-notice
              className={`mt-3 break-all rounded-md px-2.5 py-1.5 text-[11.5px] leading-relaxed ${
                notice.kind === "ok"
                  ? "bg-[#eef4f2] text-[#4c7a6f]"
                  : "bg-accent-soft text-accent"
              }`}
            >
              {notice.text}
            </p>
          )}
        </div>

        <footer className="flex items-center gap-2 border-t border-line px-5 py-2.5">
          <HardDriveDownload size={13} strokeWidth={1.7} className="text-ink-faint" />
          <span className="min-w-0 flex-1 text-[11px] text-ink-faint">
            数据库本体在 data 目录，备份只是副本；删备份不影响正在用的数据
          </span>
          <button
            data-export-diagnostics
            onClick={() => {
              void api
                .exportDiagnostics(dir)
                .then((r) =>
                  setNotice({
                    kind: "ok",
                    text: `诊断包已导出：${r.path}（不含题库内容）`,
                  }),
                )
                .catch((e) =>
                  setNotice({
                    kind: "err",
                    text: e instanceof Error ? e.message : String(e),
                  }),
                );
            }}
            className="shrink-0 rounded-md border border-line px-2 py-1 text-[11px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
          >
            导出诊断包
          </button>
        </footer>
      </div>

      {/* 确认框是叠在这层面板上的，点它别把数据面板一起关了 */}
      <div onClick={(e) => e.stopPropagation()}>
        <ConfirmDialog
          spec={
            delFile
              ? {
                  title: "删掉这份远端备份？",
                  description: `${delFile} 删掉就从网盘上消失了，找不回来；本地那份备份不受影响。`,
                  confirmText: "删除",
                  danger: true,
                  onConfirm: () => deleteFile(delFile),
                }
              : null
          }
          onClose={() => setDelFile(null)}
        />
      </div>
    </div>
  );
}
