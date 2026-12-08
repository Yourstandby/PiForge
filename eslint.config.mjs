import coreWebVitals from "eslint-config-next/core-web-vitals";
import typescript from "eslint-config-next/typescript";

const eslintConfig = [
  {
    ignores: [
      ".claude/worktrees/**",
      ".next/**",
      // P1-4：静态导出产物与它的构建目录（自动生成，不参与 lint）。
      ".next-static/**",
      // 并行会话的 tag 产物（PIFORGE_BUILD_TAG=iso-a → out-iso-a/、.next-static-iso-a/）。
      // 漏掉这两行时，另一个会话正在构建中会让 eslint 撞上"文件刚被删"而整轮崩掉。
      ".next-static-*/**",
      "out-*/**",
      "electron/dist/**",
      "agent-host/dist/**",
      // 工作区里残留的 fabric 打包产物（未跟踪）：构建输出不参与 lint。
      "packages/*/dist/**",
      // esbuild 单文件 host 产物（~15MB 单行），解析会让 eslint 直接 OOM。
      "agent-host/bundle/**",
      "release/**",
      // 本地打包 / 体积核对产物（.gitignore 里已有 /release-verify/ 与 /release-sizecheck/）：
      // 漏掉时 `npm run lint` 会去解析 win-unpacked 里的 chunk，报几百条噪声错误。
      "release-verify/**",
      "release-sizecheck/**",
      "out/**",
      "coverage/**",
      "tmp/**",
      // fast-anything 的录制产物（.gitignore 里已有），CJS/MJS 混写会撞 no-require-imports。
      ".fast/**",
    ],
  },
  ...coreWebVitals,
  ...typescript,
  {
    rules: {
      "react-hooks/immutability": "off",
      "react-hooks/refs": "off",
      "react-hooks/set-state-in-effect": "off",
    },
  },
];

export default eslintConfig;
