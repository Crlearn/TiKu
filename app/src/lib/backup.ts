/**
 * 备份偏好：目录、是否带图片、保留份数、每天自动备份。
 *
 * 存 localStorage 而不是库：这些是「这台机器上的东西」（D 盘路径、网盘同步文件夹），
 * 跟着数据库一起备份到别的机器反而没意义。
 */

const KEY = "tiku.backup";

export interface BackupSettings {
  /** 备份目录。留空表示用后端默认的 `<data>/backups` */
  dir: string;
  /** 备份时把 `media/` 一起拷走 */
  includeMedia: boolean;
  /** 保留最近几份，超出清最老的 */
  keep: number;
  /** 每天第一次打开时自动备一份 */
  autoDaily: boolean;
  /** 上次自动备份的日期（YYYY-MM-DD），避免一天备多次 */
  lastAutoDate: string;
  /** 备份后自动传到网盘（配置了 WebDAV 才生效） */
  autoUpload: boolean;
}

export const DEFAULT_KEEP = 10;

export const defaultSettings: BackupSettings = {
  dir: "",
  includeMedia: true,
  keep: DEFAULT_KEEP,
  autoDaily: true,
  lastAutoDate: "",
  autoUpload: false,
};

/** 本地日期 `YYYY-MM-DD`。自动备份按「天」判重，跨时区无所谓。 */
export function todayKey(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function loadSettings(): BackupSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...defaultSettings };
    const p = JSON.parse(raw) as Partial<BackupSettings>;
    return {
      dir: typeof p.dir === "string" ? p.dir : "",
      includeMedia: p.includeMedia !== false,
      keep: typeof p.keep === "number" && p.keep > 0 ? p.keep : DEFAULT_KEEP,
      autoDaily: p.autoDaily !== false,
      lastAutoDate: typeof p.lastAutoDate === "string" ? p.lastAutoDate : "",
      autoUpload: p.autoUpload === true,
    };
  } catch {
    return { ...defaultSettings };
  }
}

export function saveSettings(s: BackupSettings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* 存不进去就算了，下次用默认值 */
  }
}

/** 1.2 MB 这种。备份文件多数在几百 KB 到几十 MB，够用。 */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** `tiku-20261201-170530` → `2026-12-01 17:05`，列表里好看一点 */
export function backupLabel(name: string): string {
  const m = /^tiku-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(name);
  if (!m) return name;
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
}
