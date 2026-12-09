"use client";

/**
 * 对话流里点头像就能换：15 张内置立绘 + 上传本机图片 + 恢复默认。
 *
 * 为什么从抽屉里搬出来：抽屉只在右栏任务流里点得开，而人认人是在左栏对话流里
 * ——「这条是谁发的」这个疑问就发生在头像上，回答它的入口也该在同一个位置。
 * 写法与抽屉里那份保持一致（同一套 setAvatarOverride / setAvatarDataUrl 与本机
 * localStorage 语义），不另立一套存储。
 */
import { useState } from "react";
import { ILLUS } from "@/lib/collab/model";
import { setAvatarDataUrl, setAvatarOverride } from "@/lib/collab/avatar-store";
import { useI18n } from "../I18nProvider";

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(file);
  });
}

export function AvatarPicker({
  id,
  onClose,
}: {
  /** 被改头像的 agent id（session:xxx、agent:xxx 都行）：它只是 localStorage 的键。 */
  id: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [error, setError] = useState<string | null>(null);

  async function onFile(file: File | undefined): Promise<void> {
    if (!file) return;
    /* 自传图只在本机内存：>1MB 会让 localStorage 写入直接抛，提前拒并说明理由。 */
    if (file.size > 1_000_000) {
      setError("图片超过 1MB，换一张小一点的");
      return;
    }
    try {
      setAvatarDataUrl(id, await readAsDataUrl(file));
      setError(null);
    } catch {
      setError("读不出这张图片");
    }
  }

  return (
    <div
      className="absolute left-0 top-[calc(100%+6px)] z-40 w-[286px] rounded-xl border border-[#E1E6EE] bg-white p-2.5 shadow-lg"
      role="group"
      aria-label={t("collab.avatar.title")}
    >
      <div className="mb-2 flex items-center justify-between text-[11px] font-medium text-[#374151]">
        <span>{t("collab.avatar.title")}</span>
        <button type="button" onClick={onClose} className="text-[10px] text-[#8A93A3] hover:text-[#374151]">
          收起
        </button>
      </div>
      <div className="grid grid-cols-6 gap-1.5">
        {ILLUS.map((item) => (
          <button
            key={item.id}
            type="button"
            title={item.id}
            aria-label={"使用 " + item.id + " 立绘"}
            onClick={() => setAvatarOverride(id, item.id)}
            className="rounded-[28%] ring-1 ring-[#E3E7ED] transition-shadow hover:ring-[#4F46E5]"
          >
            {/* eslint-disable-next-line @next/next/no-img-element -- 15 张固定 256px webp */}
            <img src={"/collab/" + item.id + ".webp"} alt="" className="h-[38px] w-full object-contain" />
          </button>
        ))}
      </div>
      <div className="mt-2 flex items-center gap-2 text-[10px] text-[#4B5563]">
        <label className="cursor-pointer rounded-[6px] border border-[#E1E6EE] px-2 py-1 hover:bg-[#F2F3F6]">
          上传图片
          <input
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(event) => void onFile(event.target.files?.[0])}
          />
        </label>
        <button
          type="button"
          onClick={() => setAvatarOverride(id, null)}
          className="rounded-[6px] border border-[#E1E6EE] px-2 py-1 hover:bg-[#F2F3F6]"
        >
          {t("collab.avatar.reset")}
        </button>
      </div>
      <p className="mt-1.5 text-[10px] leading-4 text-[#9AA3B0]">
        立绘按 id 稳定派生 · 自传图 &lt;1MB · 仅本机，刷新即失
      </p>
      {error ? <p className="mt-1 text-[10px] text-[#B42318]">{error}</p> : null}
    </div>
  );
}
