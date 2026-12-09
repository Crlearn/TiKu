/**
 * CSV 手工映射导入向导。
 *
 * CSV 是给人看的宽表：列名中文、富文本被拍平，没法靠猜。所以这里是一个
 * 三步骤的流程，而不是「选文件 → 一键导入」：
 *
 * 1. 选文件（系统文件框，任意路径都行）
 * 2. 逐列指定角色：卡组 / 题型 / 标签 / 字段 / 忽略
 * 3. 预检摘要 + 确认，最后给一份报告
 *
 * 与「数据与备份」分开是刻意的：那边是整库级的一键操作，这边是逐步映射，
 * 塞进同一个弹窗只会让两边都变挤。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { AlertTriangle, ArrowLeft, Check, FileDown, FileSpreadsheet, Loader2, Upload, X } from "lucide-react";
import { api } from "../api";
import { formatBytes } from "../lib/backup";
import type {
  CsvRole,
  CsvSnippet,
  DeckNode,
  ImportOutcome,
  ImportReport,
  NotetypeInfo,
  TikuPackEntry,
} from "../types";

interface Props {
  open: boolean;
  decks: DeckNode[];
  notetypes: NotetypeInfo[];
  /** 当前选中的卡组，做「没有卡组列时落到哪儿」的默认值 */
  defaultDeckId: string | null;
  /** 数据目录（或自定义备份目录）：列出 `导出/` 里的 CSV 当快捷来源 */
  dataDir: string;
  /** 导入完成后主界面重拉卡组 / 卡片 / 统计 */
  onImported: () => void;
  onClose: () => void;
}

type Step = "pick" | "map" | "confirm" | "done";

const DELIMITERS: { value: string; label: string }[] = [
  { value: ",", label: "逗号 ," },
  { value: ";", label: "分号 ;" },
  { value: "\t", label: "制表符 Tab" },
  { value: "|", label: "竖线 |" },
];

/** 「父 / 子」形式的名字路径，跟导出 CSV 的卡组列写法一致 */
function deckLabel(decks: DeckNode[], id: string | null): string {
  if (!id) return "";
  const byId = new Map(decks.map((d) => [d.id, d]));
  const names: string[] = [];
  let cur = byId.get(id);
  let guard = 0;
  while (cur && guard < 64) {
    names.unshift(cur.name);
    cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
    guard += 1;
  }
  return names.join(" / ");
}

function roleLabel(role: CsvRole): string {
  switch (role.role) {
    case "ignore":
      return "忽略";
    case "deck":
      return "卡组";
    case "type":
      return "题型";
    case "tags":
      return "标签";
    case "group":
      return "材料组";
    case "material":
      return "材料";
    case "field":
      return "字段";
  }
}

/** 角色名的中文标签：备份面板的「导入 CSV」入口也用它做提示 */
export { roleLabel };

export function CsvImportModal({
  open,
  decks,
  notetypes,
  defaultDeckId,
  dataDir,
  onImported,
  onClose,
}: Props) {
  const [step, setStep] = useState<Step>("pick");
  const [candidates, setCandidates] = useState<TikuPackEntry[]>([]);
  const [path, setPath] = useState<string | null>(null);
  const [snippet, setSnippet] = useState<CsvSnippet | null>(null);
  const [roles, setRoles] = useState<CsvRole[]>([]);
  const [delimiter, setDelimiter] = useState(",");
  const [hasHeader, setHasHeader] = useState(true);
  const [fallbackDeck, setFallbackDeck] = useState("");
  const [fallbackNotetype, setFallbackNotetype] = useState("");
  const [plan, setPlan] = useState<ImportOutcome | null>(null);
  const [report, setReport] = useState<ImportReport | null>(null);
  const [reportSaved, setReportSaved] = useState("");
  const [keepDuplicates, setKeepDuplicates] = useState(false);
  const [busy, setBusy] = useState<"" | "read" | "plan" | "import">("");
  const [error, setError] = useState("");

  // 每次打开都从第一步开始：上一次的文件路径不该留着，容易误点
  useEffect(() => {
    if (!open) return;
    setStep("pick");
    setPath(null);
    setSnippet(null);
    setRoles([]);
    setPlan(null);
    setReport(null);
    setReportSaved("");
    setError("");
    setBusy("");
    setKeepDuplicates(false);
    setFallbackDeck(deckLabel(decks, defaultDeckId));
    setFallbackNotetype("");
    setCandidates([]);
    if (dataDir) {
      void api
        .listCsvFiles(dataDir)
        .then(setCandidates)
        .catch(() => setCandidates([]));
    }
    // decks / defaultDeckId 只在打开那一刻取一次快照，后续切换卡组不影响已开的弹窗
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const readFile = useCallback(
    async (filePath: string, delim?: string | null, header?: boolean | null) => {
      setBusy("read");
      setError("");
      try {
        const s = await api.csvSnippet(filePath, delim ?? null, header ?? null);
        setSnippet(s);
        setPath(s.path);
        setDelimiter(s.delimiter);
        setHasHeader(s.hasHeader);
        setRoles(s.guess);
        setPlan(null);
        setStep("map");
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy("");
      }
    },
    [],
  );

  const pickFile = useCallback(async () => {
    setError("");
    try {
      const picked = await openFileDialog({
        multiple: false,
        directory: false,
        filters: [{ name: "CSV 表格", extensions: ["csv", "txt", "tsv"] }],
      });
      if (typeof picked !== "string") return;
      await readFile(picked);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [readFile]);

  /** 改分隔符 / 表头开关后重读：列名要从同一份规则里重新算 */
  const reread = useCallback(
    async (delim: string, header: boolean) => {
      if (!path) return;
      await readFile(path, delim, header);
    },
    [path, readFile],
  );

  const setRole = useCallback((index: number, next: CsvRole) => {
    setRoles((prev) => prev.map((r, i) => (i === index ? next : r)));
    setPlan(null);
  }, []);

  const mapping = useMemo(
    () => ({
      delimiter,
      hasHeader,
      columns: roles,
      defaultDeck: fallbackDeck.trim() || null,
      defaultNotetype: fallbackNotetype.trim() || null,
    }),
    [delimiter, hasHeader, roles, fallbackDeck, fallbackNotetype],
  );

  const runPlan = useCallback(
    async (keep: boolean) => {
      if (!path) return;
      setBusy("plan");
      setError("");
      try {
        const out = await api.csvPlan(path, mapping, keep);
        setPlan(out);
        setStep("confirm");
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy("");
      }
    },
    [path, mapping],
  );

  const runImport = useCallback(async () => {
    if (!path || !plan) return;
    setBusy("import");
    setError("");
    try {
      const out = await api.importCsv(path, mapping, keepDuplicates);
      setReport(out.report);
      setPlan(out);
      setReportSaved("");
      setStep("done");
      onImported();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }, [path, plan, mapping, keepDuplicates, onImported]);

  const saveReport = useCallback(async () => {
    if (!report || !path || !dataDir) return;
    setBusy("read");
    setError("");
    try {
      const saved = await api.exportImportReport(dataDir, path, report);
      setReportSaved(saved);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }, [report, path, dataDir]);

  // 被映射成字段的列数：少于 1 列时不让往下走，后端也会拒
  const fieldCount = roles.filter((r) => r.role === "field").length;
  const specialCount = (kind: "deck" | "type" | "tags" | "group" | "material") =>
    roles.filter((r) => r.role === kind).length;
  /** 默认卡组的候选：已有的「父 / 子」路径，省得手敲错一个字落进新卡组 */
  const deckPaths = useMemo(() => {
    const seen = new Set<string>();
    for (const d of decks) {
      const p = deckLabel(decks, d.id);
      if (p) seen.add(p);
    }
    return [...seen].sort();
  }, [decks]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/25 p-4"
      data-csv-import-panel
      onClick={onClose}
    >
      <div
        className="flex max-h-[86vh] w-full max-w-4xl flex-col rounded-xl border border-line bg-surface shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center gap-2 border-b border-line px-5 py-3.5">
          <FileSpreadsheet size={16} strokeWidth={1.8} className="text-accent" />
          <div className="min-w-0 flex-1">
            <h2 className="text-[14px] font-medium text-ink">导入 CSV</h2>
            <p className="text-[11px] text-ink-faint">
              {step === "pick" && "先选一个 CSV 文件，接着逐列指定它对应本程序的什么"}
              {step === "map" && "每一列自己指定角色；「忽略」的列不会被读进来"}
              {step === "confirm" && "确认下会新建什么，再决定导入"}
              {step === "done" && "导完了，下面是这次的明细"}
            </p>
          </div>
          {step !== "pick" && step !== "done" && (
            <span className="shrink-0 rounded bg-[#f2f0ec] px-1.5 py-0.5 text-[11px] text-ink-soft">
              {step === "map" ? "第 1 步 / 共 2 步" : "第 2 步 / 共 2 步"}
            </span>
          )}
          <button
            onClick={onClose}
            title="关闭"
            className="grid h-7 w-7 place-items-center rounded-md text-ink-soft transition hover:bg-black/[0.04]"
          >
            <X size={16} strokeWidth={1.8} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {error && (
            <div
              data-csv-error
              className="mb-3 flex items-start gap-2 rounded-md border border-[#e8c9c0] bg-[#fdf1ee] px-3 py-2 text-[12px] leading-relaxed text-[#8f3a26]"
            >
              <AlertTriangle size={14} strokeWidth={1.9} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          )}

          {step === "pick" && (
            <div className="space-y-4 py-2">
              {candidates.length > 0 && (
                <div>
                  <p className="mb-1.5 text-[11.5px] text-ink-faint">
                    导出目录里的表格（刚导出的那份改完可以直接导回来）
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      data-csv-candidate
                      value=""
                      onChange={(e) => {
                        if (e.target.value) void readFile(e.target.value);
                      }}
                      className="min-w-0 max-w-full flex-1 rounded-md border border-line bg-surface px-2 py-1.5 text-[12px] text-ink"
                    >
                      <option value="">选一个文件…</option>
                      {candidates.map((f) => (
                        <option key={f.path} value={f.path}>
                          {f.name}（{formatBytes(f.bytes)}）
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              )}

              <div className="text-center">
                <p className="mb-2 text-[11.5px] text-ink-faint">
                  {candidates.length > 0 ? "或者从别处选一个" : ""}
                </p>
                <button
                  data-csv-pick
                  onClick={pickFile}
                  disabled={busy === "read"}
                  className="inline-flex items-center gap-2 rounded-md bg-[#8f3a26] px-4 py-2 text-[13px] text-white transition hover:brightness-95 disabled:opacity-60"
                >
                  {busy === "read" ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Upload size={14} strokeWidth={1.9} />
                  )}
                  选择 CSV 文件
                </button>
                <p className="mx-auto mt-4 max-w-md text-[12px] leading-relaxed text-ink-faint">
                  支持带引号、单元格内换行、逗号 / 分号 / Tab 分隔。
                  文件需是 UTF-8 编码（Excel 请选「CSV UTF-8」另存）。
                </p>
              </div>
            </div>
          )}

          {step === "map" && snippet && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px] text-ink-soft">
                <span className="min-w-0 truncate font-medium text-ink" data-csv-file>
                  {snippet.fileName}
                </span>
                <span className="text-ink-faint">
                  {snippet.totalRows} 行 · {formatBytes(snippet.bytes)}
                </span>
                <label className="flex items-center gap-1.5">
                  分隔符
                  <select
                    data-csv-delimiter
                    value={delimiter}
                    onChange={(e) => {
                      setDelimiter(e.target.value);
                      void reread(e.target.value, hasHeader);
                    }}
                    className="rounded border border-line bg-transparent px-1 py-0.5 text-[11.5px] outline-none"
                  >
                    {DELIMITERS.map((d) => (
                      <option key={d.label} value={d.value}>
                        {d.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    data-csv-header
                    checked={hasHeader}
                    onChange={(e) => {
                      setHasHeader(e.target.checked);
                      void reread(delimiter, e.target.checked);
                    }}
                    className="accent-[#8f3a26]"
                  />
                  首行是表头
                </label>
              </div>

              <div className="overflow-x-auto rounded-md border border-line">
                <table className="w-full border-collapse text-[12px]" data-csv-map-table>
                  <thead>
                    <tr className="bg-[#f7f4ef] text-left text-[11.5px] text-ink-soft">
                      <th className="whitespace-nowrap px-2 py-1.5 font-medium">CSV 列</th>
                      <th className="whitespace-nowrap px-2 py-1.5 font-medium">导入为</th>
                      <th className="whitespace-nowrap px-2 py-1.5 font-medium">字段名</th>
                      <th className="px-2 py-1.5 font-medium">示例（前 3 行）</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snippet.columns.map((name, i) => {
                      const role = roles[i] ?? { role: "ignore" as const };
                      const samples = snippet.sample
                        .slice(0, 3)
                        .map((r) => (r[i] ?? "").trim())
                        .filter(Boolean);
                      return (
                        <tr key={`${i}-${name}`} className="border-t border-line/70 align-top">
                          <td className="max-w-[10em] truncate px-2 py-1.5 text-ink-soft">
                            <span className="mr-1 text-ink-faint">{i + 1}.</span>
                            {name}
                          </td>
                          <td className="px-2 py-1.5">
                            <select
                              data-csv-role={i}
                              value={role.role}
                              onChange={(e) => {
                                const v = e.target.value;
                                if (v === "field") {
                                  setRole(i, { role: "field", name });
                                } else {
                                  setRole(i, {
                                    role: v as "ignore" | "deck" | "type" | "tags" | "group" | "material",
                                  });
                                }
                              }}
                              className={`rounded border bg-transparent px-1 py-0.5 text-[11.5px] outline-none ${
                                role.role === "ignore"
                                  ? "border-line text-ink-faint"
                                  : "border-accent/50 text-accent"
                              }`}
                            >
                              <option value="ignore">忽略</option>
                              <option value="field">字段</option>
                              <option value="deck">卡组</option>
                              <option value="type">题型</option>
                              <option value="tags">标签</option>
                              <option value="group">材料组</option>
                              <option value="material">材料</option>
                            </select>
                          </td>
                          <td className="px-2 py-1.5">
                            {role.role === "field" ? (
                              <input
                                data-csv-field-name={i}
                                value={role.name}
                                placeholder={name}
                                onChange={(e) =>
                                  setRole(i, { role: "field", name: e.target.value })
                                }
                                className="w-24 rounded border border-line bg-transparent px-1 py-0.5 text-[11.5px] outline-none focus:border-accent/60"
                              />
                            ) : (
                              <span className="text-ink-faint">—</span>
                            )}
                          </td>
                          <td className="max-w-[22em] px-2 py-1.5 text-ink-faint">
                            <span className="line-clamp-2 break-words">
                              {samples.length > 0 ? samples.join(" ｜ ") : "（空）"}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px] text-ink-soft">
                <label className="flex items-center gap-1.5">
                  没有卡组列时进入
                  <input
                    data-csv-fallback-deck
                    value={fallbackDeck}
                    onChange={(e) => setFallbackDeck(e.target.value)}
                    placeholder="未分组"
                    list="csv-deck-paths"
                    className="w-40 rounded border border-line bg-transparent px-1.5 py-0.5 text-[11.5px] outline-none focus:border-accent/60"
                  />
                  <datalist id="csv-deck-paths">
                    {deckPaths.map((p) => (
                      <option key={p} value={p} />
                    ))}
                  </datalist>
                </label>
                <label className="flex items-center gap-1.5">
                  没有题型列时用
                  <input
                    data-csv-fallback-notetype
                    value={fallbackNotetype}
                    onChange={(e) => setFallbackNotetype(e.target.value)}
                    placeholder="CSV 导入"
                    list="csv-notetype-names"
                    className="w-36 rounded border border-line bg-transparent px-1.5 py-0.5 text-[11.5px] outline-none focus:border-accent/60"
                  />
                  <datalist id="csv-notetype-names">
                    {notetypes.map((n) => (
                      <option key={n.id} value={n.name} />
                    ))}
                  </datalist>
                </label>
                {snippet.skippedRows > 0 && (
                  <span className="text-ink-faint">已跳过 {snippet.skippedRows} 个空行</span>
                )}
              </div>

              {(specialCount("deck") > 1 ||
                specialCount("type") > 1 ||
                specialCount("tags") > 1 ||
                specialCount("group") > 1 ||
                specialCount("material") > 1) && (
                <p className="text-[11.5px] leading-relaxed text-[#8a6b4f]">
                  卡组 / 题型 / 标签 / 材料组 / 材料 各只认最左边那一列，多选的部分会被忽略。
                </p>
              )}
              {fieldCount === 0 && specialCount("group") === 0 && (
                <p className="text-[11.5px] leading-relaxed text-[#8f3a26]">
                  至少把一列标成「字段」，否则没有内容可以导入。
                </p>
              )}
            </div>
          )}

          {step === "confirm" && plan && (
            <div className="space-y-3" data-csv-plan>
              <div className="grid grid-cols-2 gap-2 min-[700px]:grid-cols-4">
                {[
                  ["新建卡片", plan.plan.cardsNew],
                  ["重复跳过", plan.plan.cardsDuplicate],
                  ["新建卡组", plan.plan.decksNew],
                  ["新建题型", plan.plan.notetypesNew],
                ].map(([label, value]) => (
                  <div key={label as string} className="rounded-md border border-line px-3 py-2">
                    <p className="text-[11px] text-ink-faint">{label}</p>
                    <p className="text-[16px] tabular-nums text-ink">{value as number}</p>
                  </div>
                ))}
              </div>

              {plan.plan.problems.length > 0 && (
                <ul className="space-y-1 rounded-md border border-[#e8c9c0] bg-[#fdf1ee] px-3 py-2 text-[12px] leading-relaxed text-[#8f3a26]">
                  {plan.plan.problems.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              )}
              {plan.plan.notes.length > 0 && (
                <ul className="space-y-1 rounded-md border border-[#e2d3b3] bg-[#fdf8ec] px-3 py-2 text-[12px] leading-relaxed text-[#8a6a1f]">
                  {plan.plan.notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              )}

              {plan.plan.perDeck.length > 0 && (
                <div className="rounded-md border border-line">
                  <div className="border-b border-line/70 bg-[#f7f4ef] px-3 py-1.5 text-[11.5px] text-ink-soft">
                    按卡组拆开
                  </div>
                  <ul className="max-h-52 overflow-y-auto px-3 py-1.5 text-[12px]">
                    {plan.plan.perDeck.map((d) => (
                      <li key={d.label} className="flex items-center gap-2 py-0.5">
                        <span className="min-w-0 flex-1 truncate text-ink-soft">{d.label}</span>
                        <span className="shrink-0 tabular-nums text-ink-faint">
                          新 {d.newCards}
                          {d.duplicateCards > 0 ? ` · 重复 ${d.duplicateCards}` : ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink-soft">
                <input
                  type="checkbox"
                  data-csv-keep-dup
                  checked={keepDuplicates}
                  onChange={(e) => {
                    setKeepDuplicates(e.target.checked);
                    void runPlan(e.target.checked);
                  }}
                  className="accent-[#8f3a26]"
                />
                重复的卡片也照样导入（默认会跳过已经完全一样的内容）
              </label>
            </div>
          )}

          {step === "done" && report && (
            <div className="space-y-3 py-2" data-csv-report>
              <div className="flex items-center gap-2 text-[13px] text-ink">
                <Check size={16} strokeWidth={2} className="text-accent" />
                导入完成
              </div>
              <ul className="space-y-1 text-[12.5px] text-ink-soft">
                <li>新增卡片 {report.cardsAdded} 张</li>
                {report.cardsSkipped > 0 && <li>重复跳过 {report.cardsSkipped} 张</li>}
                {report.decksCreated > 0 && <li>新建卡组 {report.decksCreated} 个</li>}
                {report.notetypesCreated > 0 && <li>新建题型 {report.notetypesCreated} 个</li>}
              </ul>
              {report.cardsAdded === 0 && (
                <p className="text-[12px] leading-relaxed text-ink-faint">
                  {report.cardsSkipped > 0
                    ? "这批内容和库里已有的完全一样，所以什么都没写。想留两份就回到上一步勾「重复的卡片也照样导入」。"
                    : "这个文件映射出来的卡片是空的，没有可写的内容。"}
                </p>
              )}
              <button
                data-csv-save-report
                onClick={() => void saveReport()}
                disabled={busy === "read" || !dataDir}
                className="flex items-center gap-1 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:border-[#d8cfc2] disabled:opacity-50"
              >
                <FileDown size={13} strokeWidth={1.9} />
                导出报告 TXT
              </button>
              {reportSaved && (
                <p data-csv-report-path className="break-all text-[11px] text-ink-faint">
                  已保存到 {reportSaved}
                </p>
              )}
            </div>
          )}
        </div>

        <footer className="flex items-center gap-2 border-t border-line px-5 py-3">
          {step === "map" && (
            <>
              <button
                onClick={() => setStep("pick")}
                className="flex items-center gap-1 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:border-[#d8cfc2]"
              >
                <ArrowLeft size={13} strokeWidth={1.9} />
                换个文件
              </button>
              <span className="flex-1" />
              <button
                data-csv-to-plan
                onClick={() => void runPlan(keepDuplicates)}
                disabled={(fieldCount === 0 && specialCount("group") === 0) || busy === "plan"}
                className="rounded-md bg-[#8f3a26] px-3 py-1.5 text-[12px] text-white transition hover:brightness-95 disabled:opacity-50"
              >
                {busy === "plan" ? "预检中…" : "下一步：预检"}
              </button>
            </>
          )}

          {step === "confirm" && (
            <>
              <button
                onClick={() => setStep("map")}
                className="flex items-center gap-1 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:border-[#d8cfc2]"
              >
                <ArrowLeft size={13} strokeWidth={1.9} />
                返回改映射
              </button>
              <span className="flex-1" />
              <button
                data-csv-do-import
                onClick={() => void runImport()}
                disabled={
                  busy === "import" || (plan?.plan.problems.length ?? 1) > 0
                }
                className="rounded-md bg-[#8f3a26] px-3 py-1.5 text-[12px] text-white transition hover:brightness-95 disabled:opacity-50"
              >
                {busy === "import" ? "导入中…" : "开始导入"}
              </button>
            </>
          )}

          {step === "done" && (
            <>
              <span className="flex-1" />
              <button
                onClick={onClose}
                className="rounded-md bg-[#8f3a26] px-3 py-1.5 text-[12px] text-white transition hover:brightness-95"
              >
                完成
              </button>
            </>
          )}

          {step === "pick" && (
            <>
              <span className="flex-1" />
              <button
                onClick={onClose}
                className="rounded-md border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:border-[#d8cfc2]"
              >
                取消
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}
