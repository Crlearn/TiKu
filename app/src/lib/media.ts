/**
 * 图片附件的前端侧：上传、按 id 取字节、转 object URL 并缓存。
 *
 * 后端只提供 `save_media` / `read_media` 两个原子命令，地址解析、MIME、缓存都在这里。
 * 不走 Tauri 的 asset 协议：那需要在 tauri.conf 里给数据目录开 scope，
 * 而数据目录可由 `TIKU_DATA_DIR` 改变，配置得跟着跑；自定义命令没有这个问题。
 */

import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

/** 与后端 `media::MAX_BYTES` 保持一致，前端先挡一层，省得白传一遍 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
};

export function mimeOf(assetId: string): string {
  const ext = assetId.slice(assetId.lastIndexOf(".") + 1).toLowerCase();
  return MIME[ext] ?? "application/octet-stream";
}

const urls = new Map<string, string>();
const pending = new Map<string, Promise<string>>();
const thumbUrls = new Map<string, string>();
const thumbPending = new Map<string, Promise<string>>();

async function load(assetId: string): Promise<string> {
  const buf = await invoke<ArrayBuffer>("read_media", { id: assetId });
  const url = URL.createObjectURL(new Blob([buf], { type: mimeOf(assetId) }));
  urls.set(assetId, url);
  return url;
}

/** 缩略图固定是 JPEG；读不到（老数据 / 解码失败）就退回原图。 */
async function loadThumb(assetId: string): Promise<string> {
  try {
    const buf = await invoke<ArrayBuffer>("read_media_thumb", { id: assetId });
    const url = URL.createObjectURL(new Blob([buf], { type: "image/jpeg" }));
    thumbUrls.set(assetId, url);
    return url;
  } catch {
    // 解码不了（或后端还没升级）就退回原图，并记住这个决定，别每次挂载都再试一遍
    const url = await load(assetId);
    thumbUrls.set(assetId, url);
    return url;
  }
}

/** 同步拿已缓存地址，拿不到就返回 null（不触发加载）。 */
export function peekMediaUrl(assetId: string): string | null {
  return urls.get(assetId) ?? null;
}

export function ensureMediaUrl(assetId: string): Promise<string> {
  const hit = urls.get(assetId);
  if (hit) return Promise.resolve(hit);
  const inflight = pending.get(assetId);
  if (inflight) return inflight;
  const p = load(assetId).finally(() => pending.delete(assetId));
  pending.set(assetId, p);
  return p;
}

/** 列表专用：优先缩略图，拿不到就退回原图。 */
export function ensureMediaThumbUrl(assetId: string): Promise<string> {
  const hit = thumbUrls.get(assetId);
  if (hit) return Promise.resolve(hit);
  const inflight = thumbPending.get(assetId);
  if (inflight) return inflight;
  const p = loadThumb(assetId).finally(() => thumbPending.delete(assetId));
  thumbPending.set(assetId, p);
  return p;
}

/** 同一张图在多处出现只读一次盘，object URL 复用。 */
export function useMediaUrl(assetId: string | null | undefined): string | null {
  const [url, setUrl] = useState<string | null>(() => (assetId ? peekMediaUrl(assetId) : null));

  useEffect(() => {
    if (!assetId) {
      setUrl(null);
      return;
    }
    const hit = peekMediaUrl(assetId);
    if (hit) {
      setUrl(hit);
      return;
    }
    let alive = true;
    ensureMediaUrl(assetId)
      .then((u) => {
        if (alive) setUrl(u);
      })
      .catch(() => {
        if (alive) setUrl(null);
      });
    return () => {
      alive = false;
    };
  }, [assetId]);

  return url;
}

/** 列表缩略图。缓存键与 `useMediaUrl` 分开，避免同一张图在大图和列表之间串用。 */
export function useMediaThumbUrl(assetId: string | null | undefined): string | null {
  const [url, setUrl] = useState<string | null>(() => (assetId ? thumbUrls.get(assetId) ?? null : null));

  useEffect(() => {
    if (!assetId) {
      setUrl(null);
      return;
    }
    const hit = thumbUrls.get(assetId);
    if (hit) {
      setUrl(hit);
      return;
    }
    let alive = true;
    ensureMediaThumbUrl(assetId)
      .then((u) => {
        if (alive) setUrl(u);
      })
      .catch(() => {
        if (alive) setUrl(null);
      });
    return () => {
      alive = false;
    };
  }, [assetId]);

  return url;
}

/** 上传一张图片，返回可写进字段的 asset id。 */
export async function uploadImage(file: File | Blob): Promise<string> {
  if (file.size === 0) throw new Error("图片是空的");
  if (file.size > MAX_IMAGE_BYTES) {
    throw new Error(`图片 ${(file.size / 1024 / 1024).toFixed(1)} MB，超过 20 MB 上限`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  // 直接把字节当参数传 → Tauri 走 raw 通道（octet-stream），后端按原始字节收。
  // 别包成 { data: bytes }：那会走 JSON 通道，每个字节展开成一个数字，体积涨三倍多。
  return invoke<string>("save_media", bytes);
}

/**
 * 读剪贴板里的截图并落进媒体库，返回 asset id。
 *
 * 只在用户点按钮时调用一次，不做后台监听：复制文字、复制文件时不该被误触。
 * 后端把 RGBA 编码成 PNG 后走二进制通道回来，这里再交给 `uploadImage`。
 */
export async function readClipboardImage(): Promise<string> {
  let buf: ArrayBuffer;
  try {
    buf = await invoke<ArrayBuffer>("read_clipboard_image");
  } catch (e) {
    throw new Error(typeof e === "string" ? e : "读取剪贴板图片失败");
  }
  if (!buf || buf.byteLength === 0) throw new Error("剪贴板里没有图片");
  return uploadImage(new Blob([buf], { type: "image/png" }));
}
