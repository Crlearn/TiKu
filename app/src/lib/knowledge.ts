/**
 * 知识卡的附题。
 *
 * 知识卡本体只有「内容」一个字段；附题存在 card.config.questions 里，
 * 这样字段数不随附题数量变化，复习单元仍是一张卡一个 (ord, gid)，
 * 换题型、同步、导出的既有逻辑都不用动。
 *
 * 每道题的字段仍是 PM doc JSON，走 FieldEditor 与 ContentView 的同一套
 * 标记串协议；只是展示时不写「选择题 / 填空 / 问答」这类题型标签。
 */

import { docToMarker, valueToDoc } from "../editor/serialize";

export type KnowledgeKind = "CHOICE" | "CLOZE" | "QA";

export interface KnowledgeQuestion {
  id: string;
  kind: KnowledgeKind;
  fields: Record<string, unknown>;
}

export const KNOWLEDGE_FIELDS: Record<KnowledgeKind, string[]> = {
  CHOICE: ["题干", "选项", "答案", "解析"],
  CLOZE: ["内容", "解析"],
  QA: ["问题", "答案", "解析"],
};

export const KNOWLEDGE_LABELS: Record<KnowledgeKind, string> = {
  CHOICE: "选择题",
  CLOZE: "填空",
  QA: "问答",
};

export function readQuestions(
  config: Record<string, unknown> | null | undefined,
): KnowledgeQuestion[] {
  const raw = config?.questions;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((q) => {
    if (!q || typeof q !== "object") return [];
    const item = q as Record<string, unknown>;
    const kind = item.kind;
    if (kind !== "CHOICE" && kind !== "CLOZE" && kind !== "QA") return [];
    const fields =
      item.fields && typeof item.fields === "object"
        ? (item.fields as Record<string, unknown>)
        : {};
    return [
      {
        id: typeof item.id === "string" && item.id ? item.id : newId(),
        kind,
        fields,
      },
    ];
  });
}

export function withQuestions(
  config: Record<string, unknown>,
  questions: KnowledgeQuestion[],
): Record<string, unknown> {
  return { ...config, questions };
}

export function newQuestion(kind: KnowledgeKind = "CHOICE"): KnowledgeQuestion {
  return { id: newId(), kind, fields: {} };
}

function newId(): string {
  return `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 附题字段 → 复习/展示用的标记串（公式、图片、填空都按既有协议） */
export function questionMarkers(q: KnowledgeQuestion): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of KNOWLEDGE_FIELDS[q.kind]) {
    const value = q.fields[name];
    out[name] = value === undefined ? "" : docToMarker(valueToDoc(value));
  }
  return out;
}

/**
 * 复习正面把填空答案遮起来。和后端 `render_card_sides` 出 `{{blank:N}}` 一致；
 * 附题不走模板，所以在这里按同一套标记串现做一次。
 */
export function hideClozeAnswers(marker: string): string {
  return marker.replace(/\{\{c\d+::([\s\S]*?)\}\}/g, (_all, body: string) => {
    const answer = body.split("::")[0] ?? "";
    const plain = answer.replace(/\$|\*\*|`/g, "");
    const width = Math.max(1, Math.min(30, Array.from(plain).length));
    return `{{blank:${width}}}`;
  });
}
