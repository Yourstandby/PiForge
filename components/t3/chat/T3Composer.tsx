"use client";

import { ArrowUpIcon, ImagePlusIcon, PaperclipIcon, SquareIcon, XIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import type { AttachedImage } from "@/components/chat-input/types";
import { MAX_FILE_ATTACHMENTS } from "@/lib/attachments/plan";
import { processImageFile } from "@/lib/image-attachment";
import { cn } from "@/lib/t3/cn";
import { Button } from "@/components/t3/ui/button";

import { ComposerSurface } from "./ComposerSurface";

/**
 * T3 composer 的骨架。
 *
 * 从 T3 原样搬来的只有两块：`ComposerSurface`（玻璃卡 + outline + 圆角，79 行）和
 * `ComposerBannerStack`（notice 分层，228 行）。剩下 4600 行的 `ChatComposer` 没搬 ——
 * 它绑着 tiptap 编辑器、草稿 store、命令面板和一堆 effect。
 * 这里用「一个受控 textarea + 一条控件栏」占住它的位置。
 *
 * 附件走的是 PiForge 自己的管道（`processImageFile`：长边缩到 1568 再 base64），
 * 和旧内核发出去的完全是同一种数据 —— 换内核不该改变模型看到的图。
 */
export function T3Composer({
  value,
  onChange,
  onSubmit,
  onStop,
  streaming = false,
  disabled = false,
  placeholder = "随便问点什么，@ 引用文件",
  banner,
  footer,
  images,
  onImagesChange,
}: {
  value: string;
  onChange: (next: string) => void;
  onSubmit: (text: string, images: AttachedImage[]) => void;
  onStop?: () => void;
  streaming?: boolean;
  /** 引擎未就绪：输入与发送都锁住（与 PiForge 内核同一个判据）。 */
  disabled?: boolean;
  placeholder?: string;
  /** notice 层：接 ComposerBannerStack 的输出，或任意节点。 */
  banner?: ReactNode;
  /** 控件栏左侧附加项（模型选择之类）。 */
  footer?: ReactNode;
  /** 受控附件：状态放调用方，内核切换时贴了一半的图不会丢。 */
  images?: AttachedImage[];
  onImagesChange?: (next: AttachedImage[]) => void;
}) {
  const [focused, setFocused] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const attached = images ?? [];

  const submit = () => {
    if (disabled || busy) return;
    const text = value.trim();
    if (text.length === 0 && attached.length === 0) return;
    onSubmit(text, attached);
  };

  async function addFiles(files: File[]) {
    if (!onImagesChange || files.length === 0) return;
    const room = MAX_FILE_ATTACHMENTS - attached.length;
    if (room <= 0) {
      setNotice(`最多 ${MAX_FILE_ATTACHMENTS} 张图`);
      return;
    }
    setBusy(true);
    try {
      const picked = files.filter((file) => file.type.startsWith("image/")).slice(0, room);
      const next = await Promise.all(picked.map((file) => processImageFile(file)));
      onImagesChange([...attached, ...next]);
    } catch {
      // 静默丢附件是最难查的一类「模型没看到图」，必须说出来。
      setNotice("这张图读不出来，换一张试试");
    } finally {
      setBusy(false);
    }
  }

  return (
    <ComposerSurface.Shell>
      {banner}
      <ComposerSurface.Host className={cn("p-3", focused && "ring-1 ring-ring/40")}>
        {attached.length > 0 ? (
          <div className="mb-2 flex flex-wrap gap-2">
            {attached.map((image) => (
              <span key={image.previewUrl} className="relative">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={image.previewUrl}
                  alt=""
                  className="size-14 rounded-lg border border-border object-cover"
                />
                <button
                  type="button"
                  aria-label="移除附件"
                  onClick={() =>
                    onImagesChange?.(attached.filter((item) => item !== image))
                  }
                  className="absolute -top-1 -right-1 flex size-4 items-center justify-center rounded-full bg-popover text-muted-foreground ring-1 ring-border hover:text-foreground"
                >
                  <XIcon className="size-2.5" />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <textarea
          value={value}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files);
            if (files.length > 0) {
              event.preventDefault();
              void addFiles(files);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit();
            }
          }}
          rows={2}
          disabled={disabled}
          className="max-h-64 min-h-11 w-full resize-none bg-transparent px-1 text-sm leading-6 text-foreground outline-none placeholder:text-placeholder"
        />

        {notice ? (
          <p className="px-1 pb-1 text-2xs text-destructive">
            {notice}
            <button type="button" className="ms-2 underline" onClick={() => setNotice(null)}>
              知道了
            </button>
          </p>
        ) : null}

        <div className="mt-1 flex items-center gap-1.5">
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(event) => {
              void addFiles(Array.from(event.target.files ?? []));
              event.target.value = "";
            }}
          />
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label="添加图片"
            title="添加图片（也可以直接粘贴）"
            disabled={disabled || !onImagesChange}
            onClick={() => fileRef.current?.click()}
          >
            {busy ? <ImagePlusIcon className="animate-pulse" /> : <PaperclipIcon />}
          </Button>
          {footer}
          <div className="flex-1" />
          {streaming && onStop ? (
            <Button size="icon-sm-pill" variant="destructive" aria-label="停止" onClick={onStop}>
              <SquareIcon className="fill-current" />
            </Button>
          ) : (
            <Button
              size="icon-sm-pill"
              aria-label="发送"
              disabled={disabled || busy || (value.trim().length === 0 && attached.length === 0)}
              onClick={submit}
            >
              <ArrowUpIcon />
            </Button>
          )}
        </div>
      </ComposerSurface.Host>
    </ComposerSurface.Shell>
  );
}
