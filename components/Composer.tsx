"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "./I18nProvider";
import { ArrowUp, ArrowUpToLine, ChevronDown, ChevronUp, Code2, File, Folder, GripVertical, ImagePlus, Paperclip, Pencil, Square, X, Zap } from "lucide-react";
import type { AttachedImage } from "./chat-input/types";
import { processImageFile } from "@/lib/image-attachment";
import { DispatchRemoteButton } from "./DispatchRemoteButton";
import { AttachmentPreview } from "./chat-input/AttachmentPreview";
import { absorbContextChips, ContextChip, ContextChipRow } from "./ContextChips";


/** /api/skills 的返回里额外带的健康度（只用到这几项）。 */
type SkillWithHealth = SlashSkill & {
  health?: { state?: string; usage?: string; lastReadAt?: number };
};
import type { ContextChipItem } from "@/lib/context-chips";
import { buildReferenceInsertion, isImageFileLike } from "@/lib/composer-files";
import { MAX_FILE_ATTACHMENTS, resolveFilePlan } from "@/lib/attachments/plan";
import { assembleAttachmentPrompt, clampInlineText } from "@/lib/attachments/prompt";
import { writeAttachmentFile } from "@/lib/attachments/write";
import { FILE_DRAG_MIME } from "@/lib/file-drag";
import { getElectronApi } from "@/lib/electron-api";
import { setAnnouncedSkills } from "@/lib/extension-notifications";
import { getRelativeFilePath } from "@/lib/file-paths";
import {
  pushPromptHistory,
  readPromptHistory,
  stepHistory,
  writePromptHistory,
} from "@/lib/prompt-history";
import {
  buildSlashCommandItems,
  getSlashTriggerQuery,
  type SlashCommandItem,
  type SlashSkill,
} from "@/lib/slash-commands";

const MAX_HEIGHT = 200;
/**
 * 同一条消息的重复提交窗口。
 *
 * 双击发送、Enter 连按、以及「以为没发出去又按一次」都会落到同一段文本上；
 * 不拦就会并排出现两条同一秒、同内容的用户消息，看起来像消息被复制了。
 */
const DUPLICATE_SUBMIT_MS = 800;

interface FileSuggestion {
  path: string;
  isDir: boolean;
}

/**
 * 输入框里已就位的文件附件。
 *
 * 图片不走这里：图片处理完立刻变成 `AttachedImage`（base64 进会话），
 * 历史里由 content block 直接重放，从来不需要磁盘上的副本。
 */
interface PendingFileAttachment {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  /** inline-text：内容随提示词一起走；disk：发送时才写进 .pi/attachments。 */
  medium: "inline-text" | "disk";
  text?: string;
  truncated?: boolean;
  bytes?: Uint8Array;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

interface MentionToken {
  start: number;
  caret: number;
  query: string;
}

function detectMention(text: string, caret: number): MentionToken | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at === -1) return null;
  const previous = at > 0 ? before[at - 1] : "";
  // `@` must start a token (not an email address / mid-word).
  if (previous && !/[\s([{"'`]/.test(previous)) return null;
  const query = before.slice(at + 1);
  if (/[\s\n]/.test(query) || query.length > 120) return null;
  return { start: at, caret, query };
}

/**
 * 图片附件：先缩到视觉模型的长边上限（1568），再交给会话。
 * 模型看到的信息不变，上传体积与图片 token 数可以降一个量级。
 */
async function fileToAttachment(file: File): Promise<AttachedImage> {
  const processed = await processImageFile(file);
  return {
    data: processed.data,
    mimeType: processed.mimeType,
    // 缩略图用处理后的小图，不再把整张原图塞给 <img> 解码（这是贴图卡顿的另一半）。
    previewUrl: processed.previewUrl,
    originalUrl: processed.originalUrl,
    width: processed.width,
    height: processed.height,
    bytes: processed.bytes,
    originalBytes: processed.originalBytes,
  };
}

/** 释放附件的两个 object URL（缩略图 + 原图）。 */
function revokeAttachment(image: AttachedImage): void {
  URL.revokeObjectURL(image.previewUrl);
  if (image.originalUrl && image.originalUrl !== image.previewUrl) {
    URL.revokeObjectURL(image.originalUrl);
  }
}

/** 让出一帧：先把占位缩略图画出来，再开始吃 CPU 的编解码。 */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 0);
  });
}

/** 下一帧再释放 object URL：让 React 先把用它的节点从 DOM 里摘掉，否则会闪破图。 */
function releaseObjectUrlLater(url: string): void {
  const release = () => URL.revokeObjectURL(url);
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(release);
  else setTimeout(release, 0);
}

/** 处理中的贴图：持有原文件的 object URL，让缩略图在粘贴当帧就可见。 */
interface PendingImage {
  id: number;
  previewUrl: string;
  name: string;
}

/** Drag payload carries files (not a reorder drag of the follow-up queue). */
function hasFilePayload(dataTransfer: DataTransfer | null): boolean {
  return Boolean(dataTransfer && Array.from(dataTransfer.types).includes("Files"));
}

/** A file-tree row dragged from the right panel. */
function hasPathPayload(dataTransfer: DataTransfer | null): boolean {
  return Boolean(dataTransfer && Array.from(dataTransfer.types).includes(FILE_DRAG_MIME));
}

function hasDragPayload(dataTransfer: DataTransfer | null): boolean {
  return hasFilePayload(dataTransfer) || hasPathPayload(dataTransfer);
}

/**
 * Clipboard files. Screenshots usually arrive in `files`; some apps only expose
 * them as `items[kind=file]`, so both are checked.
 */
function clipboardFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const direct = Array.from(data.files ?? []);
  if (direct.length > 0) return direct;
  return Array.from(data.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => Boolean(file));
}

/** Absolute path of a dropped file (Electron only; browsers never expose it). */
function fileSystemPath(file: File): string | null {
  try {
    return getElectronApi()?.getPathForFile?.(file) ?? null;
  } catch {
    return null;
  }
}

export function Composer({
  value = "",
  onValueChange,
  onSubmit,
  onSteer,
  onFollowUp,
  onStop,
  busy = false,
  disabled = false,
  cwd,
  sessionId,
  queuedFollowUps = [],
  queueBusy = false,
  onReorderFollowUps,
  onRemoveFollowUp,
  onEditFollowUp,
  onExpediteFollowUp,
}: {
  value: string;
  onValueChange: (value: string) => void;
  onSubmit?: (value: string, images?: AttachedImage[]) => void;
  /** Enter while the agent is streaming: append to the follow-up queue (default, non-interrupting). */
  onFollowUp?: (value: string, images?: AttachedImage[]) => void;
  /** Ctrl/Cmd+Enter while the agent is streaming: interrupt and deliver immediately. */
  onSteer?: (value: string, images?: AttachedImage[]) => void;
  onStop?: () => void;
  busy?: boolean;
  disabled?: boolean;
  /** Project root used by the `@` file mention menu. */
  cwd?: string | null;
  /** 当前会话 id：用来问「本会话加载了哪些技能」。 */
  sessionId?: string | null;
  queuedFollowUps?: Array<{ id: string; message: string; attachmentCount?: number }>;
  queueBusy?: boolean;
  onReorderFollowUps?: (orderedIds: string[]) => void;
  /** 删除单条排队消息（交给宿主真正出队，本地只是乐观更新）。 */
  onRemoveFollowUp?: (id: string) => void;
  /** 原地改写排队消息：位置、附件、顺序都不动。 */
  onEditFollowUp?: (id: string, message: string) => void;
  /** 立即发送：不等前面几条，流式中直接打断当前这一轮投递。 */
  onExpediteFollowUp?: (id: string) => void;
}) {
  const { t } = useI18n();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [images, setImages] = useState<AttachedImage[]>([]);
  const imagesRef = useRef<AttachedImage[]>([]);
  imagesRef.current = images;
  // 正在处理的贴图：原图 object URL 立刻占位，重编码 / base64 在后台补。
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  const pendingImagesRef = useRef<PendingImage[]>([]);
  pendingImagesRef.current = pendingImages;
  const pendingSeq = useRef(0);
  const [fileAttachments, setFileAttachments] = useState<PendingFileAttachment[]>([]);
  /** 附件相关的失败/限额提示：**必须**说出来，静默丢附件最难查。 */
  const [fileNotice, setFileNotice] = useState<string | null>(null);
  /** 正在写盘：写盘期间不许再提交，否则同一条消息会发两遍。 */
  const [sending, setSending] = useState(false);
  const fileSeq = useRef(0);
  const [dragActive, setDragActive] = useState(false);
  // dragenter/leave fire for every child element; count them instead of
  // toggling so the highlight does not flicker.
  const dragDepth = useRef(0);

  // Terminal-style prompt history (↑ / ↓), newest first.
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  // Text the user had typed before starting to browse history.
  const historyDraftRef = useRef("");
  const lastSubmitRef = useRef<{ key: string; at: number }>({ key: "", at: 0 });

  useEffect(() => {
    setHistory(readPromptHistory());
  }, []);

  const rememberPrompt = useCallback((prompt: string) => {
    setHistory((current) => {
      const next = pushPromptHistory(current, prompt);
      writePromptHistory(next);
      return next;
    });
  }, []);

  const focusCaretAtEnd = useCallback(() => {
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const position = el.value.length;
      el.setSelectionRange(position, position);
      setCaret(position);
    });
  }, []);

  /** 插入代码块：有选区就把选区包进栅栏，没有就在光标处放一对空栅栏。 */
  const insertCodeBlock = useCallback(() => {
    const el = textareaRef.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    const selected = value.slice(start, end);
    const FENCE = "```";
    const body = selected ? FENCE + "\n" + selected + "\n" + FENCE : FENCE + "\n\n" + FENCE;
    const next = `${value.slice(0, start)}${body}${value.slice(end)}`;
    const caret = selected
      ? start + body.length
      : start + 4;
    onValueChange(next);
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(caret, caret);
      setCaret(caret);
    });
  }, [onValueChange, value]);

  const [mention, setMention] = useState<MentionToken | null>(null);
  const [suggestions, setSuggestions] = useState<FileSuggestion[]>([]);
  const [suggestionIndex, setSuggestionIndex] = useState(0);
  const [draggingQueueId, setDraggingQueueId] = useState<string | null>(null);
  /**
   * 队列行本身是 `draggable` 的，但行内还有一排小图标按钮（编辑 / 立即发送 /
   * 上移 / 删除）。在可拖拽元素上按下鼠标再抖 1~2px 就会触发 `dragstart`，
   * 浏览器随即**取消 click** —— 用户看到的就是「点立即发送完全没反应」。
   * 所以拖动只在「按下点不在按钮 / 输入框上」时才武装。
   */
  const [queueDragArmed, setQueueDragArmed] = useState(false);
  const queueDragArmedRef = useRef(false);
  const [caret, setCaret] = useState(0);
  const [slashSkills, setSlashSkills] = useState<SkillWithHealth[]>([]);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissedValue, setSlashDismissedValue] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      imagesRef.current.forEach(revokeAttachment);
      for (const item of pendingImagesRef.current) URL.revokeObjectURL(item.previewUrl);
    };
  }, []);

  const resize = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
  }, []);

  useEffect(() => {
    resize();
  }, [value, resize]);

  // `@` mention suggestions (debounced, abortable). Empty queries browse root.
  useEffect(() => {
    if (!mention || !cwd) {
      setSuggestions([]);
      setSuggestionIndex(0);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetch(
        `/api/file-index?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(mention.query)}`,
        { signal: controller.signal },
      )
        .then((res) => res.json())
        .then((data: { matches?: FileSuggestion[] }) => {
          setSuggestions(data.matches ?? []);
          setSuggestionIndex(0);
        })
        .catch(() => {
          /* aborted or offline: keep the composer usable */
        });
    }, mention.query ? 140 : 0);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [mention, cwd]);

  const syncMention = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const position = el.selectionStart ?? value.length;
    setCaret(position);
    setMention(detectMention(value, position));
  }, [value]);

  const slashQuery = useMemo(
    () => getSlashTriggerQuery(value, caret),
    [value, caret],
  );
  const slashItems = useMemo(
    () => (slashQuery === null ? [] : buildSlashCommandItems(slashQuery, slashSkills)),
    [slashQuery, slashSkills],
  );

  const [sessionSkills, setSessionSkills] = useState<string[]>([]);
  const [skillsExpanded, setSkillsExpanded] = useState(false);

  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    fetch(`/api/sessions/${sessionId}/skills`, { signal: controller.signal })
      .then((res) => res.json())
      .then((data: { loaded?: string[] }) => {
        setSessionSkills(data.loaded ?? []);
        setAnnouncedSkills(data.loaded ?? []);
      })
      .catch(() => {
        /* 技能高亮掉了不影响发送 */
      });
    return () => controller.abort();
  }, [sessionId]);
  const slashMenuOpen =
    slashQuery !== null &&
    slashDismissedValue !== value &&
    slashItems.length > 0 &&
    !mention;

  useEffect(() => {
    if (!cwd) return;
    const controller = new AbortController();
    fetch(`/api/skills?cwd=${encodeURIComponent(cwd)}`, { signal: controller.signal })
      .then((res) => res.json())
      .then((data: { skills?: SkillWithHealth[] }) => {
        setSlashSkills(data.skills ?? []);
      })
      .catch(() => {
        /* keep built-ins available even if skills fail to load */
      });
    return () => controller.abort();
  }, [cwd]);

  useEffect(() => {
    setSlashIndex((index) => (index >= slashItems.length ? 0 : index));
  }, [slashItems.length]);

  /**
   * 手打的行首 `/技能名`（后面跟空白）也挂成 chip。
   * 只在名字确实是已知技能时才吞：`/clear`、`/new` 这类命令必须留在正文里。
   */
  const absorbSkillToken = (text: string): string =>
    text.replace(/(^|\n)\/([A-Za-z0-9:_-]+)(\s)/gu, (whole, head: string, name: string) => {
      if (!slashSkills.some((skill) => skill.name === name)) return whole;
      setAttachedSkills((prev) => (prev.some((skill) => skill.name === name) ? prev : [...prev, { name }]));
      return head;
    });

  const applySlashItem = useCallback(
    (item: SlashCommandItem) => {
      /**
       * 技能不进正文，直接挂成 chip：正文保持人话，技能名由 chip 持有，
       * 发送时再拼成 `/技能名`（PiForge 里调用技能的唯一写法）。
       */
      if (item.kind === "skill") {
        setAttachedSkills((prev) => (prev.some((skill) => skill.name === item.label.replace(/^\//u, "")) ? prev : [...prev, { name: item.label.replace(/^\//u, "") }]));
        setSlashDismissedValue(value);
        return;
      }
      const el = textareaRef.current;
      const after = el ? value.slice(el.selectionStart ?? value.length) : "";
      const next = `${item.insertText}${after.replace(/^\S*/, "")}`;
      onValueChange(next);
      setSlashDismissedValue(null);
      setCaret(item.insertText.length);
      requestAnimationFrame(() => {
        const area = textareaRef.current;
        if (!area) return;
        area.focus();
        area.setSelectionRange(item.insertText.length, item.insertText.length);
      });
    },
    [onValueChange, value],
  );

  const applySuggestion = useCallback(
    (suggestion: FileSuggestion) => {
      if (!mention) return;
      const insert = `@${suggestion.path}${suggestion.isDir ? "/" : " "}`;
      const next = `${value.slice(0, mention.start)}${insert}${value.slice(mention.caret)}`;
      onValueChange(next);
      setMention(null);
      setSuggestions([]);
      const caret = mention.start + insert.length;
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(caret, caret);
      });
    },
    [mention, onValueChange, value],
  );

  const addFiles = useCallback(async (files: FileList | File[]) => {
    const picked = Array.from(files).filter((file) => isImageFileLike(file.name, file.type));
    if (picked.length === 0) return;
    // 立刻可见：object URL 是同步生成的，<img> 解码在合成线程上、按显示尺寸懒解码，
    // 所以预览不必等「解码 → 重编码 → base64」那条重链。
    const pending: PendingImage[] = picked.map((file) => ({
      id: ++pendingSeq.current,
      previewUrl: URL.createObjectURL(file),
      name: file.name,
    }));
    setPendingImages((current) => [...current, ...pending]);
    await nextFrame();
    // 并发处理（同时最多 2 张）：编解码在浏览器后台线程，串行只会把多图等待拉长；
    // 限并发是为了不把主线程的 canvas 绘制一次全堆在一帧里。
    let cursor = 0;
    const worker = async () => {
      while (cursor < picked.length) {
        const i = cursor;
        cursor += 1;
        const item = pending[i];
        try {
          const attachment = await fileToAttachment(picked[i]);
          setImages((current) => [...current, attachment]);
        } catch {
          // Silent: an unreadable image should not block typing.
        } finally {
          setPendingImages((current) => current.filter((entry) => entry.id !== item.id));
          releaseObjectUrlLater(item.previewUrl);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(2, picked.length) }, () => worker()),
    );
  }, []);

  /** Append `@path` references for non-image files. */
  const insertRefs = useCallback(
    (paths: string[]) => {
      const next = buildReferenceInsertion(value, paths);
      if (next === value) return;
      onValueChange(next);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        setCaret(next.length);
        el.setSelectionRange(next.length, next.length);
      });
    },
    [onValueChange, value],
  );

  /**
   * 非图文件：能引用就引用，小文本内联，其余等发送时落盘。
   *
   * 以前这里会把拿不到路径的文件往 /api/file-index 里按文件名猜一条相对路径，
   * 猜错时模型会理直气壮地读另一个同名文件。现在不猜了：工作区内才引用，
   * 否则内联或落盘 —— 猜不中就是裸文件名，比"读错文件"更糟。
   */
  const addFileAttachments = useCallback(
    async (picked: File[]) => {
      setFileNotice(null);
      const references: string[] = [];
      const accepted: PendingFileAttachment[] = [];
      for (const file of picked) {
        const plan = resolveFilePlan({
          name: file.name,
          size: file.size,
          mimeType: file.type,
          absolutePath: fileSystemPath(file),
          cwd: cwd ?? null,
        });
        if (plan.medium === "reference") {
          references.push(plan.path);
          continue;
        }
        if (plan.medium === "unusable") {
          setFileNotice(
            plan.reason === "too-large"
              ? t("composer.attachmentTooLarge", { name: file.name })
              : t("composer.attachmentNoWorkspace", { name: file.name }),
          );
          continue;
        }
        try {
          if (plan.medium === "inline-text") {
            const clamped = clampInlineText(await file.text());
            accepted.push({
              id: `file-${(fileSeq.current += 1)}`,
              name: file.name,
              size: file.size,
              mimeType: file.type,
              medium: "inline-text",
              text: clamped.text,
              truncated: clamped.truncated,
            });
            continue;
          }
          accepted.push({
            id: `file-${(fileSeq.current += 1)}`,
            name: file.name,
            size: file.size,
            mimeType: file.type,
            medium: "disk",
            bytes: new Uint8Array(await file.arrayBuffer()),
          });
        } catch (error) {
          setFileNotice(
            t("composer.attachmentReadFailed", {
              name: file.name,
              reason: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      }
      if (references.length > 0) insertRefs(references);
      if (accepted.length === 0) return;
      const room = MAX_FILE_ATTACHMENTS - fileAttachments.length;
      if (accepted.length > room) setFileNotice(t("composer.attachmentLimit", { count: MAX_FILE_ATTACHMENTS }));
      if (room <= 0) return;
      setFileAttachments((current) => [...current, ...accepted.slice(0, room)]);
    },
    [cwd, fileAttachments.length, insertRefs, t],
  );

  /** Images become attachments; other files are planned by resolveFilePlan. */
  const handleFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      const imagesPicked = files.filter((file) => isImageFileLike(file.name, file.type));
      const others = files.filter((file) => !isImageFileLike(file.name, file.type));
      if (imagesPicked.length > 0) await addFiles(imagesPicked);
      if (others.length > 0) await addFileAttachments(others);
    },
    [addFiles, addFileAttachments],
  );

  // A drop outside the composer must never navigate the window to the file.
  useEffect(() => {
    const preventNavigation = (event: DragEvent) => {
      if (hasFilePayload(event.dataTransfer)) event.preventDefault();
    };
    // Safety net: `dragleave` is not guaranteed for every dragenter, so a drag
    // that ends anywhere clears the composer highlight.
    const resetDrag = () => {
      dragDepth.current = 0;
      setDragActive(false);
    };
    window.addEventListener("dragover", preventNavigation);
    window.addEventListener("drop", preventNavigation);
    window.addEventListener("drop", resetDrag);
    window.addEventListener("dragend", resetDrag);
    return () => {
      window.removeEventListener("dragover", preventNavigation);
      window.removeEventListener("drop", preventNavigation);
      window.removeEventListener("drop", resetDrag);
      window.removeEventListener("dragend", resetDrag);
    };
  }, []);

  const removeImage = useCallback((index: number) => {
    setImages((current) => {
      const next = [...current];
      const [removed] = next.splice(index, 1);
      if (removed) revokeAttachment(removed);
      return next;
    });
  }, []);

  const removeFileAttachment = useCallback((id: string) => {
    setFileAttachments((current) => current.filter((file) => file.id !== id));
    setFileNotice(null);
  }, []);

  // 附件还在处理/落盘中就不能发：否则 Enter 会把这批附件默默丢掉。
  const canSend =
    (value.trim().length > 0 || images.length > 0 || fileAttachments.length > 0) &&
    !disabled &&
    pendingImages.length === 0 &&
    !sending;
  const mentionOpen = mention !== null && suggestions.length > 0;

  /** 已挂上去的上下文 chip（t3 的做法：和正文分开持有，草稿清空也不丢，发完才清）。 */
  const [contextChips, setContextChips] = useState<ContextChipItem[]>([]);
  /**
   * 已挂上的技能（t3 那颗 "ponytail: FULL" 的位置）。
   * 发消息时拼成 `/技能名` 交给发送链路 —— 这就是 PiForge 里"调用一个技能"的写法，
   * 所以 chip 不是装饰：删掉它，这一轮就不会用这个技能。
   */
  const [attachedSkills, setAttachedSkills] = useState<Array<{ name: string }>>([]);

  const clearInput = () => {
    onValueChange("");
    // chip 跟着消息一起发出去，发完就清空（和附件同一时机）。
    setContextChips([]);
    setAttachedSkills([]);
    // 发出去之后附件只会以 base64 进会话，缩略图的 Blob URL 必须立刻回收，
    // 否则每贴一张图就永久漏一份整图内存（贴十几张后输入框会明显变卡）。
    setImages((current) => {
      for (const image of current) revokeAttachment(image);
      return [];
    });
    setFileAttachments([]);
    setFileNotice(null);
    setMention(null);
    setHistoryIndex(null);
    historyDraftRef.current = "";
    textareaRef.current?.focus();
  };

  // Enter: send when idle, steer when streaming. Alt+Enter: queue a follow-up
  // when streaming (plain send when idle, so the shortcut never traps input).
  /**
   * 输入框里的文件附件 → 提示词里的那一段。
   *
   * 落盘推迟到这里：粘贴/拖入后没发送就不该在磁盘上留孤儿文件（协作侧同款教训）。
   * 写盘失败逐条报原因、其余照发 —— 一个附件写不进去不该拦住整条消息。
   */
  const commitFileAttachments = useCallback(async (): Promise<string> => {
    if (fileAttachments.length === 0) return "";
    const inlineFiles = fileAttachments
      .filter((file) => file.medium === "inline-text")
      .map((file) => ({ name: file.name, text: file.text ?? "", truncated: file.truncated }));
    const toWrite = fileAttachments.filter((file) => file.medium === "disk" && file.bytes);
    const diskPaths: string[] = [];
    if (toWrite.length > 0) {
      if (!cwd) {
        /* 没有工作区就没有落盘地：明说，别让附件悄无声息地消失。 */
        setFileNotice(t("composer.attachmentNoWorkspace", { name: toWrite[0]!.name }));
      } else {
        setSending(true);
        try {
          for (const file of toWrite) {
            const written = await writeAttachmentFile(cwd, file.name, file.bytes as Uint8Array, file.mimeType);
            if (written.ok) diskPaths.push(written.path);
            else
              setFileNotice(
                t("composer.attachmentWriteFailed", { name: file.name, reason: written.reason }),
              );
          }
        } finally {
          setSending(false);
        }
      }
    }
    return assembleAttachmentPrompt({ inlineFiles, diskPaths });
  }, [cwd, fileAttachments, t]);

  const submit = async (mode: "send" | "steer" | "follow-up" = "send") => {
    if (!canSend || sending) return;
    /* 先确认有人接这条消息：落盘是有副作用的，先写盘再发现无处可发就留下孤儿文件。 */
    /* 走哪条通路由 mode 决定，不再由 busy 决定：忙是宿主的状态，它会自己排队。 */
    if (mode === "follow-up" ? !onFollowUp : mode === "steer" ? !onSteer : !onSubmit) return;
    // chip 里的 `@文件` / `$技能` 发的时候拼回正文开头：chip 只是"看得见的上下文"，
    // 真正的引用仍然以原文交给发送链路。
    const chipTokens = [...attachedSkills.map((skill) => `/${skill.name}`), ...contextChips.map((chip) => chip.raw)].join(" ");
    const typed = `${chipTokens} ${value}`.trim();
    // A bare `/imagine` is an invitation to type a prompt, not a message.
    if (/^\/imagine$/i.test(typed)) {
      onValueChange("/imagine ");
      focusCaretAtEnd();
      return;
    }
    // 同一段话（含附件数量）800ms 内只发一次：重复的那次直接丢掉，
    // 绝不让界面出现两条同一秒的重复气泡。
    const submitKey = `${typed}\u0000${images.length}\u0000${fileAttachments.length}`;
    const now = Date.now();
    if (lastSubmitRef.current.key === submitKey && now - lastSubmitRef.current.at < DUPLICATE_SUBMIT_MS) {
      return;
    }
    lastSubmitRef.current = { key: submitKey, at: now };
    const attached = images.length > 0 ? images : undefined;
    /* 历史只存人打的字：把内联进来的文件内容写进 ↑ 历史会淹掉真正的提问。 */
    if (typed) rememberPrompt(typed);
    const attachmentText = await commitFileAttachments();
    const text = attachmentText ? (typed ? `${typed}\n\n${attachmentText}` : attachmentText) : typed;
    if (mode === "follow-up") {
      if (!onFollowUp) return;
      onFollowUp(text, attached);
    } else if (mode === "steer") {
      if (!onSteer) return;
      onSteer(text, attached);
    } else {
      if (!onSubmit) return;
      onSubmit(text, attached);
    }
    clearInput();
  };

  /** 行内编辑：正在改的那条 + 它的草稿。 */
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [queueDraft, setQueueDraft] = useState("");

  const startQueueEdit = (id: string, message: string) => {
    if (queueBusy) return;
    setEditingQueueId(id);
    setQueueDraft(message);
  };

  const cancelQueueEdit = () => {
    setEditingQueueId(null);
    setQueueDraft("");
  };

  const commitQueueEdit = () => {
    const id = editingQueueId;
    if (!id) return;
    const text = queueDraft.trim();
    cancelQueueEdit();
    // 清空 = 不改（不是删除）：删除有单独的按钮，别让误删留在编辑路径上。
    if (!text) return;
    onEditFollowUp?.(id, text);
  };

  // 那条被别处删掉/发出去了：退出编辑态，别对着幽灵行打字。
  useEffect(() => {
    if (editingQueueId && !queuedFollowUps.some((item) => item.id === editingQueueId)) {
      setEditingQueueId(null);
      setQueueDraft("");
    }
  }, [editingQueueId, queuedFollowUps]);

  const moveQueueItem = (id: string, targetIndex: number) => {
    if (!onReorderFollowUps || queueBusy) return;
    const currentIndex = queuedFollowUps.findIndex((item) => item.id === id);
    if (currentIndex === -1) return;
    const clamped = Math.max(0, Math.min(queuedFollowUps.length - 1, targetIndex));
    if (clamped === currentIndex) return;
    const orderedIds = queuedFollowUps.map((item) => item.id);
    orderedIds.splice(currentIndex, 1);
    orderedIds.splice(clamped, 0, id);
    onReorderFollowUps(orderedIds);
  };

  const executeSlashItem = (item: SlashCommandItem) => {
    // Fixed built-in commands execute on Enter; skills insert their trigger so
    // the user can add arguments before sending.
    if (item.kind === "command" && !busy && onSubmit) {
      onSubmit(item.label);
      onValueChange("");
      setMention(null);
      setSlashDismissedValue(item.insertText);
      textareaRef.current?.focus();
      return;
    }
    applySlashItem(item);
  };

  /** Insert `@relative/path` at the caret for a file dragged from the tree. */
  const insertPathReference = useCallback(
    (filePath: string) => {
      const relative = cwd ? getRelativeFilePath(filePath, cwd) : filePath;
      const el = textareaRef.current;
      const caret = el?.selectionStart ?? value.length;
      const before = value.slice(0, caret);
      const after = value.slice(caret);
      const prefix = before.length > 0 && !/\s$/.test(before) ? " " : "";
      const insertion = `${prefix}@${relative} `;
      onValueChange(`${before}${insertion}${after}`);
      setMention(null);
      setCaret(caret + insertion.length);
      requestAnimationFrame(() => {
        const area = textareaRef.current;
        if (!area) return;
        const next = caret + insertion.length;
        area.focus();
        area.setSelectionRange(next, next);
      });
    },
    [cwd, onValueChange, value],
  );

  const dropQueueItem = (targetId: string) => {
    if (!draggingQueueId || !onReorderFollowUps || queueBusy) return;
    if (draggingQueueId === targetId) return;
    const orderedIds = queuedFollowUps.map((item) => item.id).filter((id) => id !== draggingQueueId);
    const targetIndex = orderedIds.indexOf(targetId);
    if (targetIndex === -1) return;
    orderedIds.splice(targetIndex, 0, draggingQueueId);
    onReorderFollowUps(orderedIds);
    setDraggingQueueId(null);
  };

  return (
    <div
      onDragEnter={(event) => {
        if (!hasDragPayload(event.dataTransfer)) return;
        dragDepth.current += 1;
        setDragActive(true);
      }}
      onDragOver={(event) => {
        if (!hasDragPayload(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(event) => {
        if (!hasDragPayload(event.dataTransfer)) return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragActive(false);
      }}
      onDrop={(event) => {
        const draggedPath = event.dataTransfer.getData(FILE_DRAG_MIME);
        if (draggedPath) {
          event.preventDefault();
          dragDepth.current = 0;
          setDragActive(false);
          insertPathReference(draggedPath);
          return;
        }
        if (!hasFilePayload(event.dataTransfer)) return;
        event.preventDefault();
        dragDepth.current = 0;
        setDragActive(false);
        void handleFiles(Array.from(event.dataTransfer.files));
      }}
      className={`relative w-full shrink-0 rounded-2xl bg-white p-2.5 shadow-[0_2px_12px_rgba(17,17,17,0.05)] ring-1 transition-all duration-200 ease-in-out focus-within:ring-2 ${
        dragActive
          ? "ring-2 ring-accent/40 bg-[#F7FAFF]"
          : "ring-black/[0.05] focus-within:ring-accent/20"
      }`}
    >
      {dragActive && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl border-2 border-dashed border-accent/40 bg-white/85 text-[12px] font-medium text-accent-strong">
          {t("composer.dropHint")}
        </div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) void handleFiles(Array.from(e.target.files));
          e.target.value = "";
        }}
      />
      {(images.length > 0 || pendingImages.length > 0) && (
        <div className="px-1 pb-1.5">
          {images.length > 0 && (
            <AttachmentPreview
              attachedImages={images}
              onRemoveImage={(index) => removeImage(index)}
            />
          )}
          {pendingImages.length > 0 && (
            <div className="mb-1.5 flex gap-1.5" aria-live="polite" aria-label={t("composer.processingImages")}>
              {pendingImages.map((item) => (
                <div
                  key={item.id}
                  title={t("composer.processing", { name: item.name })}
                  className="relative h-14 w-14 overflow-hidden rounded-md border border-black/[0.08] bg-[#F5F7FA]"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={item.previewUrl}
                    alt=""
                    draggable={false}
                    className="h-full w-full object-cover"
                  />
                  <span className="absolute right-1 top-1 flex items-center justify-center">
                    <span className="h-3 w-3 animate-spin rounded-full border-[1.5px] border-white/40 border-t-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.45)]" />
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {fileAttachments.length > 0 && (
        <div className="mb-1 flex flex-wrap gap-1 px-1">
          {fileAttachments.map((file) => (
            <span
              key={file.id}
              title={`${file.name} · ${formatFileSize(file.size)}`}
              className="flex max-w-[240px] items-center gap-1 rounded-md border border-black/[0.08] bg-[#F5F7FA] px-1.5 py-1 text-[11px] text-ink-soft"
            >
              <File size={12} strokeWidth={1.6} />
              {/* 文件名可能很长：省略号截断，完整名字在 title 里。 */}
              <span className="min-w-0 truncate">{file.name}</span>
              <span className="shrink-0 text-ink-faint">{formatFileSize(file.size)}</span>
              {file.medium === "inline-text" && <span className="shrink-0 text-accent-strong">inline</span>}
              <button
                type="button"
                onClick={() => removeFileAttachment(file.id)}
                aria-label={t("composer.removeFileAttachment", { name: file.name })}
                title={t("composer.removeFileAttachment", { name: file.name })}
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-ink-faint transition-colors duration-150 hover:bg-black/[0.06] hover:text-ink"
              >
                <X size={10} strokeWidth={2.5} />
              </button>
            </span>
          ))}
        </div>
      )}
      {fileNotice && (
        <p className="px-2 pb-1 text-[11px] leading-4 text-[#B4451F]" role="status">
          {fileNotice}
        </p>
      )}
      {queuedFollowUps.length > 0 && (
        <div className="mb-1 flex flex-col gap-1 px-1" aria-label={t("composer.followUps")}>
          {queuedFollowUps.map((item, index) => (
            <div
              key={item.id}
              draggable={Boolean(onReorderFollowUps) && !queueBusy && queueDragArmed}
              onPointerDown={(event) => {
                const target = event.target as HTMLElement | null;
                const onControl = Boolean(
                  target?.closest?.("button, input, textarea, select, a"),
                );
                queueDragArmedRef.current = !onControl;
                setQueueDragArmed(!onControl);
              }}
              onDragStart={(event) => {
                // 兜底：某些路径（键盘触发、程序化 dragstart）拿不到 pointerdown，
                // 这时仍按「不在按钮上」的结论决定拖不拖，别让点击被吃掉。
                if (!queueDragArmedRef.current) {
                  event.preventDefault();
                  return;
                }
                setDraggingQueueId(item.id);
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("application/x-piforge-follow-up", item.id);
              }}
              onDragOver={(event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
              }}
              onDrop={(event) => {
                event.preventDefault();
                dropQueueItem(item.id);
              }}
              onDragEnd={() => {
                setDraggingQueueId(null);
                queueDragArmedRef.current = false;
                setQueueDragArmed(false);
              }}
              className={`flex items-center gap-1.5 rounded-md bg-[#F5F7FA] px-2 py-1 text-[11px] text-ink-muted transition-opacity ${
                draggingQueueId === item.id ? "opacity-40" : ""
              }`}
            >
              {onReorderFollowUps && (
                <GripVertical
                  size={11}
                  strokeWidth={2}
                  className="shrink-0 cursor-grab text-ink-faint"
                  aria-hidden="true"
                />
              )}
              <span className="shrink-0 text-ink-faint">
                {t("composer.queueIndex", { index: index + 1 })}
              </span>
              {editingQueueId === item.id ? (
                <input
                  autoFocus
                  value={queueDraft}
                  onChange={(event) => setQueueDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      commitQueueEdit();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      cancelQueueEdit();
                    }
                  }}
                  aria-label={t("composer.editQueued", { index: index + 1 })}
                  className="min-w-0 flex-1 rounded border border-[#CBD5E1] bg-white px-1.5 py-0.5 text-[11px] text-ink outline-none focus:border-accent"
                />
              ) : (
                <span
                  className={`min-w-0 flex-1 truncate ${
                    onEditFollowUp && !queueBusy ? "cursor-text" : ""
                  }`}
                  title={onEditFollowUp ? t("composer.clickToEdit") : item.message}
                  onClick={() => {
                    if (onEditFollowUp) startQueueEdit(item.id, item.message);
                  }}
                >
                  {item.message}
                </span>
              )}
              {(item.attachmentCount ?? 0) > 0 && (
                <span
                  className="shrink-0 text-ink-faint"
                  title={t("composer.hasAttachment")}
                >
                  📎 {item.attachmentCount}
                </span>
              )}
              {editingQueueId === item.id ? (
                <span className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={commitQueueEdit}
                    aria-label={t("composer.saveQueued", { index: index + 1 })}
                    title={t("composer.saveHint")}
                    className="rounded px-1 py-0.5 text-[11px] font-medium text-accent-strong hover:bg-[#ECECEF]"
                  >
                    {t("settings.save")}
                  </button>
                  <button
                    type="button"
                    onClick={cancelQueueEdit}
                    aria-label={t("composer.cancelQueued", { index: index + 1 })}
                    title={t("composer.cancelHint")}
                    className="rounded px-1 py-0.5 text-[11px] text-ink-faint hover:bg-[#ECECEF] hover:text-ink"
                  >
                    {t("common.cancel")}
                  </button>
                </span>
              ) : (
                <>
                {onEditFollowUp && (
                  <button
                    type="button"
                    onClick={() => startQueueEdit(item.id, item.message)}
                    disabled={queueBusy}
                    aria-label={t("composer.editQueued", { index: index + 1 })}
                    title={t("composer.clickToEdit")}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint hover:bg-[#ECECEF] hover:text-ink disabled:opacity-30"
                  >
                    <Pencil size={11} strokeWidth={2} />
                  </button>
                )}
                {onExpediteFollowUp && (
                  <button
                    type="button"
                    onClick={() => onExpediteFollowUp(item.id)}
                    disabled={queueBusy}
                    aria-label={t("composer.sendQueuedNow", { index: index + 1 })}
                    title={t("composer.sendQueuedNowHint")}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint hover:bg-[#EAF6EF] hover:text-[#2F855A] disabled:opacity-30"
                  >
                    <Zap size={11} strokeWidth={2} />
                  </button>
                )}
                {onReorderFollowUps && index > 0 && (
                  <button
                    type="button"
                    onClick={() => moveQueueItem(item.id, 0)}
                    disabled={queueBusy}
                    aria-label={t("composer.moveToFront", { index: index + 1 })}
                    title={t("composer.moveToFrontHint")}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint hover:bg-[#ECECEF] hover:text-ink disabled:opacity-30"
                  >
                    <ArrowUpToLine size={11} strokeWidth={2} />
                  </button>
                )}
                {onReorderFollowUps && (
                  <span className="flex shrink-0 items-center">
                    <button
                      type="button"
                      onClick={() => moveQueueItem(item.id, index - 1)}
                      disabled={queueBusy || index === 0}
                      aria-label={t("composer.moveUp", { index: index + 1 })}
                      className="flex h-5 w-5 items-center justify-center rounded text-ink-faint hover:bg-[#ECECEF] hover:text-ink disabled:opacity-30"
                    >
                      <ChevronUp size={11} strokeWidth={2} />
                    </button>
                    <button
                      type="button"
                      onClick={() => moveQueueItem(item.id, index + 1)}
                      disabled={queueBusy || index === queuedFollowUps.length - 1}
                      aria-label={t("composer.moveDown", { index: index + 1 })}
                      className="flex h-5 w-5 items-center justify-center rounded text-ink-faint hover:bg-[#ECECEF] hover:text-ink disabled:opacity-30"
                    >
                      <ChevronDown size={11} strokeWidth={2} />
                    </button>
                  </span>
                )}
                </>
              )}
              {editingQueueId !== item.id && onRemoveFollowUp && (
                <button
                  type="button"
                  onClick={() => onRemoveFollowUp(item.id)}
                  disabled={queueBusy}
                  aria-label={t("composer.deleteQueued", { index: index + 1 })}
                  title={t("composer.deleteQueuedHint")}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint hover:bg-[#FDF2F2] hover:text-[#DC2626] disabled:opacity-30"
                >
                  <X size={11} strokeWidth={2} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      <div className="relative min-h-0">
        {slashMenuOpen && (
          <div
            role="listbox"
            aria-label={t("composer.slashCommands")}
            className="material-popover absolute bottom-full left-0 right-0 z-[400] mb-1.5 max-h-60 overflow-y-auto rounded-lg p-1"
          >
            {slashItems.map((item, index) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={index === slashIndex}
                onMouseDown={(event) => {
                  event.preventDefault();
                  applySlashItem(item);
                }}
                onMouseEnter={() => setSlashIndex(index)}
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left ${
                  index === slashIndex
                    ? "bg-[#E8EFFB] text-ink"
                    : "text-ink-muted hover:bg-[#ECECEF] hover:text-ink"
                }`}
              >
                <span className="shrink-0 font-mono text-[12px] font-medium text-ink">{item.label}</span>
                <span className="min-w-0 flex-1 truncate text-[11px] text-ink-faint">{item.description}</span>
                <span className="shrink-0 rounded bg-[#EDF3FD] px-1 py-0.5 text-[9px] uppercase text-accent-strong">
                  {item.kind}
                </span>
              </button>
            ))}
          </div>
        )}
        {mentionOpen && (
          <div
            role="listbox"
            aria-label={t("composer.fileSuggestions")}
            className="material-popover absolute bottom-full left-0 right-0 z-[400] mb-1.5 max-h-56 overflow-y-auto rounded-lg p-1"
          >
            {suggestions.map((suggestion, index) => (
              <button
                key={suggestion.path}
                type="button"
                role="option"
                aria-selected={index === suggestionIndex}
                onMouseDown={(event) => {
                  event.preventDefault();
                  applySuggestion(suggestion);
                }}
                onMouseEnter={() => setSuggestionIndex(index)}
                className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[12px] ${
                  index === suggestionIndex
                    ? "bg-[#E8EFFB] text-ink"
                    : "text-ink-muted hover:bg-[#ECECEF] hover:text-ink"
                }`}
              >
                {suggestion.isDir ? (
                  <Folder size={12} strokeWidth={1.75} className="shrink-0 text-accent" aria-hidden="true" />
                ) : (
                  <File size={12} strokeWidth={1.75} className="shrink-0 text-ink-faint" aria-hidden="true" />
                )}
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{suggestion.path}</span>
              </button>
            ))}
          </div>
        )}
        {/* 本会话加载的技能：默认三个，点 +N 展开全部。 */}
        {sessionSkills.length > 0 && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5 px-1">
            {(skillsExpanded ? sessionSkills : sessionSkills.slice(0, 3)).map((name) => (
              <button
                key={name}
                type="button"
                onClick={() => window.dispatchEvent(new CustomEvent("piforge:open-settings", { detail: { tab: "skills" } }))}
                className="inline-flex items-center gap-1 rounded-full border border-[#E4DAF7] bg-[#F7F3FF] px-2 py-0.5 text-[11px] font-medium text-[#5B33B5] transition-colors hover:border-[#CDBBF0] hover:bg-[#EFE8FF] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#693acf]/40"
                title={`本会话已加载 ${name} · 点开技能页`}
              >
                <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <path d="M8 2.6 9.4 6.6 13.4 8 9.4 9.4 8 13.4 6.6 9.4 2.6 8 6.6 6.6z" />
                </svg>
                {name}
              </button>
            ))}
            {sessionSkills.length > 3 && (
              <button
                type="button"
                onClick={() => setSkillsExpanded((value) => !value)}
                className="rounded-full px-2 py-0.5 text-[10px] text-ink-faint transition-colors hover:bg-[#F5F7FA] hover:text-ink-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1A5FB4]/40"
              >
                {skillsExpanded ? "收起" : `+${sessionSkills.length - 3}`}
              </button>
            )}
          </div>
        )}
        {/* 已写进草稿的 `@文件` / `$技能` / 行首 `/命令`：提到输入框上方，点 × 从原文摘掉。 */}
        <ContextChipRow chips={contextChips} onRemove={(chip) => setContextChips((prev) => prev.filter((item) => item.raw !== chip.raw))} />
        {/* 已挂上的技能：从 $ / 菜单里选中即成 chip，发送时补成 `/技能名`。 */}
        {attachedSkills.length > 0 && (
          <div className="mb-1.5 flex flex-wrap items-center gap-1 px-2">
            {attachedSkills.map((skill) => (
              <ContextChip
                key={skill.name}
                kind="skill"
                label={skill.name}
                title={`技能 ${skill.name} · 本轮会以 /${skill.name} 调用`}
                onRemove={() => setAttachedSkills((prev) => prev.filter((item) => item.name !== skill.name))}
              />
            ))}
          </div>
        )}
        <textarea
          ref={textareaRef}
          value={value}
          onChange={(e) => {
            // 打完的 @文件 / $技能 立刻变成输入框上方的 chip，正文里只留人话。
            const absorbed = absorbContextChips(e.target.value);
            if (absorbed.chips.length > 0) {
              setContextChips((prev) => {
                const merged = [...prev];
                for (const chip of absorbed.chips) {
                  if (!merged.some((item) => item.raw === chip.raw)) merged.push({ ...chip, index: 0 });
                }
                return merged;
              });
            }
            onValueChange(absorbSkillToken(absorbed.text));
            setSlashDismissedValue(null);
            // Typing leaves history browsing; the edited text becomes the draft.
            setHistoryIndex(null);
            const position = e.target.selectionStart ?? e.target.value.length;
            setCaret(position);
            setMention(detectMention(e.target.value, position));
          }}
          onKeyUp={syncMention}
          onClick={syncMention}
          onBlur={() => setTimeout(() => setMention(null), 120)}
          onKeyDown={(e) => {
            if (slashMenuOpen) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSlashIndex((index) => (index + 1) % slashItems.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setSlashIndex((index) => (index - 1 + slashItems.length) % slashItems.length);
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                const item = slashItems[slashIndex];
                if (item) executeSlashItem(item);
                return;
              }
              if (e.key === "Tab" && !e.shiftKey) {
                e.preventDefault();
                const item = slashItems[slashIndex];
                if (item) applySlashItem(item);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setSlashDismissedValue(value);
                return;
              }
            }
            if (mentionOpen) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSuggestionIndex((index) => (index + 1) % suggestions.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setSuggestionIndex((index) => (index - 1 + suggestions.length) % suggestions.length);
                return;
              }
              if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
                e.preventDefault();
                const selected = suggestions[suggestionIndex];
                if (selected) applySuggestion(selected);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setMention(null);
                return;
              }
            }
            // ↑ / ↓ walk previously sent prompts when the composer is empty.
            // With text already in the box, ↑ keeps its native caret behavior.
            if ((e.key === "ArrowUp" || e.key === "ArrowDown") && history.length > 0) {
              const browsing = historyIndex !== null;
              if (e.key === "ArrowUp" && (value.length === 0 || browsing)) {
                e.preventDefault();
                if (!browsing) historyDraftRef.current = value;
                const next = stepHistory(historyIndex, "older", history.length);
                setHistoryIndex(next.index);
                onValueChange(history[next.index ?? 0] ?? "");
                focusCaretAtEnd();
                return;
              }
              if (e.key === "ArrowDown" && browsing) {
                e.preventDefault();
                const next = stepHistory(historyIndex, "newer", history.length);
                setHistoryIndex(next.index);
                onValueChange(next.restoreDraft ? historyDraftRef.current : (history[next.index ?? 0] ?? ""));
                focusCaretAtEnd();
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              /**
               * Enter 永远是「发送」这条路：忙不忙交给宿主判断，它会排进队列并带回快照。
               * 以前 busy 时 Enter 改走 follow_up、Ctrl+Enter 走 steer，于是同一句话有两条
               * 通路 —— 前端一旦误判忙闲，就会一会儿气泡、一会儿队列条。
               * Ctrl/Cmd+Enter 仍保留「插进正在跑的这一轮」的语义。
               */
              submit(
                e.altKey ? "follow-up" : e.ctrlKey || e.metaKey ? "steer" : "send",
              );
            }
          }}
          onPaste={(e) => {
            const files = clipboardFiles(e.clipboardData);
            if (files.length === 0) return;
            // Screenshots and copied files: attach images, reference the rest.
            e.preventDefault();
            void handleFiles(files);
          }}
          rows={1}
          placeholder={t("composer.placeholder")}
          title={`${t("composer.shortcut")}\n${t("composer.shortcutQueue")}`}
          aria-label={t("composer.inputLabel")}
          className="block min-h-6 w-full resize-none bg-transparent px-2 pt-1 text-[15px] leading-6 text-ink caret-accent outline-none placeholder:text-ink-faint"
        />
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-1">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled}
            aria-label={t("composer.addAttachment")}
            title={t("composer.addAttachmentHint")}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-faint transition-colors duration-150 hover:bg-[#ECECEF] hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Paperclip size={15} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            onClick={() => {
              onValueChange(value.trim() ? `${value.replace(/\s+$/, "")}\n/imagine ` : "/imagine ");
              focusCaretAtEnd();
            }}
            disabled={disabled}
            aria-label={t("composer.imagine")}
            title={t("composer.imagineHint")}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-faint transition-colors duration-150 hover:bg-[#ECECEF] hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ImagePlus size={15} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            onClick={insertCodeBlock}
            disabled={disabled}
            aria-label={t("composer.codeBlock")}
            title={t("composer.codeBlockHint")}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-faint transition-colors duration-150 hover:bg-[#ECECEF] hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Code2 size={15} strokeWidth={1.5} />
          </button>
          {/* 快捷键提示：可伸缩 + 省略号，宽度不够时被截断而不是压住发送按钮 */}
          <span className="hidden min-w-0 flex-1 truncate text-[11px] text-ink-faint sm:block">
            {busy
              ? t("composer.shortcutQueue")
              : t("composer.shortcut")}
          </span>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {/* 派给另一台机器：选机是自动的，但「外发到别的机器」必须是人点的这一下。 */}
          <DispatchRemoteButton text={value} disabled={disabled} />
          {busy && canSend && onSteer && (
            <button
              type="button"
              onClick={() => submit("steer")}
              aria-label={t("composer.interruptSend")}
              title={t("composer.interruptSendHint")}
              className="flex h-7 w-7 items-center justify-center rounded-full bg-accent text-white transition-colors duration-150 hover:bg-accent-strong"
            >
              <ArrowUp size={15} strokeWidth={2.5} />
            </button>
          )}
          {busy && onStop ? (
            <button
              type="button"
              onClick={onStop}
              aria-label={t("composer.stop")}
              className="flex h-7 w-7 items-center justify-center rounded-full bg-accent text-white transition-colors duration-150 hover:bg-accent-strong"
            >
              <Square size={10} strokeWidth={0} fill="currentColor" />
            </button>
          ) : !busy ? (
            <button
              type="button"
              onClick={() => submit("send")}
              disabled={!canSend}
              aria-label={t("composer.send")}
              className="flex h-7 w-7 items-center justify-center rounded-full bg-accent text-white transition-colors duration-150 hover:bg-accent-strong disabled:cursor-not-allowed disabled:bg-[#E9E9E5] disabled:text-ink-faint"
            >
              <ArrowUp size={15} strokeWidth={2.5} />
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export default Composer;
