import type { Metadata, Viewport } from "next";
import "./globals.css";
import "katex/dist/katex.min.css";
/* 协作页两级样式，顺序不可换：
     1) collab-design.css —— 设计稿原文，由 scripts/port-design-css.mjs 生成，不手改；
     2) collab-patches.css —— 实现侧唯一补丁层（提权为 .pf-collab.pf-collab），
        登记了每条偏离设计稿的理由。
   globals.css 里不再有任何 .pf-collab 规则：双份定义是「改了设计稿不生效」的根因。
     3) collab-v2.css —— 重设计层，必须最后加载。
        前两层回答「哪里偏离设计稿」，这一层回答「这个界面长什么样」：外壳纵深、字号四档、
        状态色的唯一落点。选择器同样写 .pf-collab.pf-collab，靠顺序压过前两层。
        以后新增视觉一律写在这里，patches 只减不增。 */
import "./collab-design.css";
import "./collab-patches.css";
import "./collab-v2.css";
import { HydrationMarker } from "@/components/HydrationMarker";
import { I18nProvider } from "@/components/I18nProvider";
/* T3 移植层：只在 <div data-t3> 子树内生效，见 scripts/port-t3-theme.mjs。
   必须排在 globals.css 之后——它给的 [data-t3] 令牌要能盖掉 globals.css 里的同名令牌。 */
import "./t3.css";
import { ThemeBoot } from "@/components/ThemeBoot";

/** 首屏防闪烁：在 React 之前把夜晚模式写到 <html data-theme>。
 *  偏好存 localStorage 的 `pi-theme`（见 lib/theme.ts），与 I18nProvider 的语言
 *  偏好同一套做法——服务端不参与，所以这里只能是内联脚本。 */
const THEME_BOOT_SCRIPT = `(function(){try{var p=localStorage.getItem("pi-theme");if(p!=="light"&&p!=="dark")p="system";var d=p==="dark"||(p==="system"&&window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);var r=document.documentElement;r.dataset.theme=d?"dark":"light";r.style.colorScheme=d?"dark":"light";r.dataset.uiKernel=localStorage.getItem("pi-ui-kernel")==="t3"?"t3":"piforge";}catch(e){}})();`;

export const metadata: Metadata = {
  title: "PiForge",
  description: "PiForge — a desktop forge for the Pi coding agent",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#FAFAFA",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      {/* 不要给 body 加 `min-h-dvh`：界面缩放把 `zoom` 接在 <html> 上时，视口单位
          不跟着缩放，`min-h-dvh` 会被放大成 1.1×视口高，文档凭空多出可滚动溢出
          （滚轮能把整条顶栏滚出屏幕）。外壳高度由 `.app-shell-height` 负责。 */}
      <body>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
        <ThemeBoot />
        <HydrationMarker />
        <I18nProvider>{children}</I18nProvider>
      </body>
    </html>
  );
}
