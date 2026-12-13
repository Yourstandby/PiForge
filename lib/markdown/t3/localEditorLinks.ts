/**
 * 摘自 t3code `packages/contracts/src/editor.ts`（MIT License, Copyright (c) 2026 T3 Tools Inc.）。
 *
 * 这里只留下 markdown 渲染需要的两个符号：编辑器 `<editor>://file/<绝对路径>` 链接的协议白名单
 * 与判定函数。原文件还带 effect Schema 的编辑器注册表，跟渲染无关，没有搬。
 */
export const LOCAL_FILE_LINK_SCHEMES: ReadonlyArray<string> = [
  "cursor",
  "vscode",
  "vscode-insiders",
  "vscodium",
];

export const isLocalEditorFileUrl = (url: URL): boolean =>
  LOCAL_FILE_LINK_SCHEMES.includes(url.protocol.slice(0, -1)) &&
  url.host === "file" &&
  url.username.length === 0 &&
  url.password.length === 0 &&
  url.pathname.length > 1;
