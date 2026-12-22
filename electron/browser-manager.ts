/**
 * Main-owned shared browser (v0.6.0 stage 9 step 2).
 *
 * The renderer owns only a DOM placeholder; the real WebContentsView lives in
 * Electron Main. Host commands arrive over the named-pipe RPC bridge and are
 * executed here, never in Next.
 */
// Keep the Electron project self-contained: importing contract/ would break
// the electron tsconfig rootDir. These shapes mirror contract/domains/browser.
export type BrowserCommandKind = "read" | "screenshot" | "open" | "back" | "forward" | "reload";
export interface BrowserCommand {
  id: string;
  kind: BrowserCommandKind;
  url?: string;
  windowId?: string;
  ownerId?: string;
}
export interface BrowserCommandResult {
  id: string;
  ok: boolean;
  text?: string;
  url?: string;
  title?: string;
  image?: { data: string; mimeType: string };
  error?: string;
  code?: string;
  ready?: boolean;
  boundsGeneration?: number;
}
export interface BrowserPageSnapshot {
  url: string;
  title: string;
  text: string;
  truncated: boolean;
  native: boolean;
  webContentsId?: number | null;
  viewport?: { width: number; height: number } | null;
  scrollY?: number;
  ready?: boolean;
  boundsGeneration?: number;
  windowId?: string;
  ownerId?: string;
  updatedAt: number;
}

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserPageContents {
  loadURL(url: string): Promise<void>;
  getURL(): string;
  getTitle(): string;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
  stop(): void;
  executeJavaScript(code: string): Promise<unknown>;
  capturePage(): Promise<{ toPNG(): Uint8Array; isEmpty?(): boolean }>;
  on(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
  isDestroyed?(): boolean;
  setWindowOpenHandler?(handler: (details: { url: string }) => { action: "deny" | "allow" }): void;
  setBackgroundThrottling?(enabled: boolean): void;
}

export interface BrowserSurface {
  webContents: BrowserPageContents;
  setBounds(bounds: BrowserBounds): void;
  setVisible(visible: boolean): void;
  close?(): void;
}

export interface BrowserTabInfo {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  ready: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  active: boolean;
}

export interface BrowserState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  visible: boolean;
  ready: boolean;
  boundsGeneration: number;
  tabs: BrowserTabInfo[];
  activeTabId: string | null;
}

export interface BrowserManagerOptions {
  createSurface: () => BrowserSurface;
  isAllowedUrl?: (url: string) => boolean;
}

const SNAPSHOT_SCRIPT = `(() => {
  const body = document.body ? document.body.innerText || "" : "";
  return { text: body.slice(0, 200000), url: location.href, title: document.title, scrollY: window.scrollY || 0, width: window.innerWidth || 0, height: window.innerHeight || 0 };
})()`;

export function isAllowedBrowserUrl(raw: string): boolean {
  if (raw === "about:blank") return true;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeBounds(bounds: BrowserBounds): BrowserBounds {
  const clean = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0);
  return {
    x: clean(bounds.x),
    y: clean(bounds.y),
    width: clean(bounds.width),
    height: clean(bounds.height),
  };
}

interface BrowserTab {
  id: string;
  surface: BrowserSurface;
  loading: boolean;
  ready: boolean;
}

export class BrowserManager {
  private surface: BrowserSurface | null = null;
  private visible = false;
  private loading = false;
  private ready = false;
  private boundsGeneration = 0;
  /** 多标签：只显示 active 那一张，其余隐藏但保留页面状态。 */
  private tabs: BrowserTab[] = [];
  private activeTabId: string | null = null;
  private tabSeq = 0;
  private bounds: BrowserBounds = { x: 0, y: 0, width: 0, height: 0 };
  /**
   * 渲染端还没报过尺寸时的兼底视口。
   * 以前这种情况下 bounds 是 0×0，Main 直接回 BROWSER_NOT_READY —— agent 明明
   * 已经把页面打开并加载完，却因为“用户当前没切到浏览器面板”而拿不到截图。
   */
  private readonly fallbackBounds: BrowserBounds = { x: 0, y: 0, width: 1280, height: 800 };
  private listeners = new Set<(state: BrowserState) => void>();
  private readonly isAllowedUrl: (url: string) => boolean;

  private readonly options: BrowserManagerOptions;

  constructor(options: BrowserManagerOptions) {
    this.options = options;
    this.isAllowedUrl = options.isAllowedUrl ?? isAllowedBrowserUrl;
  }

  /** 建一张新标签（独立 surface）：默认隐藏，由 activateTab 负责显示。 */
  private bindTab(url?: string): BrowserTab {
    const surface = this.options.createSurface();
    const tab: BrowserTab = { id: "tab-" + String(++this.tabSeq), surface, loading: false, ready: false };
    const contents = surface.webContents;
    const emit = () => this.emitState();
    const setLoading = (value: boolean) => {
      tab.loading = value;
      if (this.activeTabId === tab.id) this.loading = value;
    };
    const setReady = (value: boolean) => {
      tab.ready = value;
      if (this.activeTabId === tab.id) this.ready = value;
    };
    contents.on("did-start-loading", () => {
      setLoading(true);
      setReady(false);
      this.emitState();
    });
    contents.on("did-finish-load", () => {
      setReady(true);
      this.emitState();
    });
    contents.on("did-stop-loading", () => {
      setLoading(false);
      this.emitState();
    });
    for (const event of [
      "did-start-loading",
      "did-stop-loading",
      "did-navigate",
      "did-navigate-in-page",
      "page-title-updated",
      "did-fail-load",
    ]) {
      contents.on(event, emit);
    }
    contents.on("did-navigate", (...args) => {
      const urlNow = typeof args[1] === "string" ? args[1] : contents.getURL();
      if (urlNow && !this.isAllowedUrl(urlNow)) {
        void contents.loadURL("about:blank").catch(() => undefined);
      }
    });
    /* target=_blank / window.open：不再顶掉当前页，开成新标签。 */
    contents.setWindowOpenHandler?.(({ url: target }) => {
      if (this.isAllowedUrl(target)) {
        try {
          this.createTab(target);
        } catch {
          // ignore: 非法地址已被 isAllowedUrl 挡掉
        }
      }
      return { action: "deny" };
    });
    contents.setBackgroundThrottling?.(false);
    // 首次创建就用可用尺寸：没有渲染端尺寸时用兼底视口，避免 0×0 视图抓不到图。
    const usable = this.effectiveBounds();
    if (usable !== this.bounds) {
      this.bounds = usable;
      this.boundsGeneration = Math.max(1, this.boundsGeneration);
    }
    surface.setBounds(usable);
    surface.setVisible(false);
    this.tabs.push(tab);
    if (url && this.isAllowedUrl(url)) void contents.loadURL(url).catch(() => undefined);
    return tab;
  }

  private activeTab(): BrowserTab | null {
    return this.tabs.find((tab) => tab.id === this.activeTabId) ?? null;
  }

  /** 新建标签并激活它；返回标签 id。 */
  createTab(url?: string): string {
    if (url !== undefined && !this.isAllowedUrl(url)) throw new Error("Only http(s) pages can be previewed");
    const tab = this.bindTab(url);
    this.activateTab(tab.id);
    return tab.id;
  }

  /** 切换活动标签：只显示这一张，其余隐藏。 */
  activateTab(id: string): boolean {
    const next = this.tabs.find((tab) => tab.id === id);
    if (!next) return false;
    for (const other of this.tabs) other.surface.setVisible(false);
    this.activeTabId = id;
    this.surface = next.surface;
    this.loading = next.loading;
    this.ready = next.ready;
    next.surface.setBounds(this.effectiveBounds());
    next.surface.setVisible(this.visible);
    this.emitState();
    return true;
  }

  /** 关闭标签；关的是 active 就激活相邻那张，没有剩余就回到空态。 */
  closeTab(id: string): boolean {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return false;
    const gone = this.tabs.splice(index, 1)[0];
    gone?.surface.close?.();
    if (this.activeTabId === id) {
      this.activeTabId = null;
      this.surface = null;
      this.loading = false;
      this.ready = false;
      const next = this.tabs[Math.min(index, this.tabs.length - 1)];
      if (next) this.activateTab(next.id);
      else this.emitState();
    } else {
      this.emitState();
    }
    return true;
  }

  /** Lazily create the active Main-owned view on first use. */
  private ensureSurface(): BrowserSurface {
    const current = this.activeTab();
    if (current) {
      this.surface = current.surface;
      this.loading = current.loading;
      this.ready = current.ready;
      return current.surface;
    }
    const tab = this.bindTab();
    this.activeTabId = tab.id;
    this.surface = tab.surface;
    this.loading = false;
    this.ready = false;
    tab.surface.setBounds(this.effectiveBounds());
    tab.surface.setVisible(this.visible);
    this.emitState();
    return tab.surface;
  }

  onStateChange(listener: (state: BrowserState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState(): BrowserState {
    const contents = this.surface?.webContents;
    return {
      url: contents?.getURL() ?? "",
      title: contents?.getTitle() ?? "",
      loading: this.loading,
      canGoBack: contents?.canGoBack() ?? false,
      canGoForward: contents?.canGoForward() ?? false,
      visible: this.visible,
      ready: this.ready,
      boundsGeneration: this.boundsGeneration,
      tabs: this.tabs.map((tab) => {
        const wc = tab.surface.webContents;
        return {
          id: tab.id,
          url: wc.getURL(),
          title: wc.getTitle(),
          loading: tab.loading,
          ready: tab.ready,
          canGoBack: wc.canGoBack(),
          canGoForward: wc.canGoForward(),
          active: tab.id === this.activeTabId,
        };
      }),
      activeTabId: this.activeTabId,
    };
  }

  setBounds(bounds: BrowserBounds, visible = this.visible): void {
    const next = normalizeBounds(bounds);
    const valid = next.width > 0 && next.height > 0;
    const changed = valid && (
      next.x !== this.bounds.x || next.y !== this.bounds.y ||
      next.width !== this.bounds.width || next.height !== this.bounds.height
    );
    this.bounds = next;
    this.visible = visible;
    if (changed) this.boundsGeneration += 1;
    if (this.visible && valid) this.ensureSurface().setBounds(this.bounds);
    this.activeTab()?.surface.setVisible(this.visible);
    this.emitState();
  }

  /** 实际可用于渲染/抓图的边界（渲染端未报尺寸时退到兼底视口）。 */
  private effectiveBounds(): BrowserBounds {
    const { width, height } = this.bounds;
    return width > 0 && height > 0 ? this.bounds : this.fallbackBounds;
  }

  /**
   * 可读/可截图判定：**不再要求 visible**。
   * 面板是否被用户切到前台是 UI 状态，不是数据状态；agent 驱动的读页/截图
   * 应该在后台视图上正常完成（截的是同一个 WebContentsView）。
   */
  private isReady(): boolean {
    const bounds = this.effectiveBounds();
    return this.ready && bounds.width > 0 && bounds.height > 0;
  }

  /** 页面还在加载时等一会儿（Next dev 首次编译常 2–5s），而不是立刻报错。 */
  private async waitForReady(timeoutMs = 6_000): Promise<boolean> {
    if (this.isReady()) return true;
    // 没有 surface / 没在加载 / 没载过任何页面：不必等，直接报未就绪。
    if (!this.surface) return false;
    const url = this.surface.webContents.getURL();
    const blank = !url || url === "about:blank";
    if (!this.loading && blank) return false;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 120));
      if (this.isReady()) return true;
    }
    return this.isReady();
  }

  private notReadyResult(id: string): BrowserCommandResult {
    return {
      id,
      ok: false,
      error: "Browser is not ready (loading or no valid bounds)",
      code: "BROWSER_NOT_READY",
      ready: this.ready,
      boundsGeneration: this.boundsGeneration,
    };
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.activeTab()?.surface.setVisible(visible);
    this.emitState();
  }

  stop(): void {
    this.activeTab()?.surface.webContents.stop();
    this.emitState();
  }

  async navigate(url: string): Promise<void> {
    if (!this.isAllowedUrl(url)) throw new Error("Only http(s) pages can be previewed");
    // Visibility is owned by the renderer placeholder: an agent-driven open
    // must not paint the view over whatever tab the user is currently on.
    const surface = this.ensureSurface();
    const tab = this.activeTab();
    if (tab) tab.ready = false;
    this.ready = false;
    try {
      await surface.webContents.loadURL(url);
    } catch (error) {
      // Chromium 会用 ERR_ABORTED (-3) 拒绝被重定向/新导航顶掉的加载，这不是失败：
      // 真实结果由后续 did-navigate / did-stop-loading 事件体现。
      const message = error instanceof Error ? error.message : String(error);
      if (/ERR_ABORTED|\(-3\)/.test(message)) {
        this.emitState();
        return;
      }
      throw error;
    }
    this.emitState();
  }

  async executeCommand(command: BrowserCommand): Promise<BrowserCommandResult> {
    try {
      const contents = this.ensureSurface().webContents;
      switch (command.kind) {
        case "open": {
          if (!command.url) return { id: command.id, ok: false, error: "missing url" };
          await this.navigate(command.url);
          return {
            id: command.id,
            ok: true,
            url: contents.getURL() || command.url,
            title: contents.getTitle(),
          };
        }
        case "read": {
          if (!(await this.waitForReady())) return this.notReadyResult(command.id);
          const raw = (await contents.executeJavaScript(SNAPSHOT_SCRIPT)) as {
            text?: string;
            url?: string;
            title?: string;
          };
          return {
            id: command.id,
            ok: true,
            text: raw.text ?? "",
            url: raw.url ?? contents.getURL(),
            title: raw.title ?? contents.getTitle(),
          };
        }
        case "screenshot": {
          if (!(await this.waitForReady())) return this.notReadyResult(command.id);
          if (contents.isDestroyed?.()) return { id: command.id, ok: false, error: "browser destroyed" };
          const image = await contents.capturePage();
          if (image.isEmpty?.()) return { id: command.id, ok: false, error: "empty screenshot" };
          return {
            id: command.id,
            ok: true,
            image: { data: Buffer.from(image.toPNG()).toString("base64"), mimeType: "image/png" },
            url: contents.getURL(),
            title: contents.getTitle(),
            ready: true,
            boundsGeneration: this.boundsGeneration,
          };
        }
        case "back":
          contents.goBack();
          return { id: command.id, ok: true, url: contents.getURL(), title: contents.getTitle() };
        case "forward":
          contents.goForward();
          return { id: command.id, ok: true, url: contents.getURL(), title: contents.getTitle() };
        case "reload":
          contents.reload();
          return { id: command.id, ok: true, url: contents.getURL(), title: contents.getTitle() };
        default:
          return { id: command.id, ok: false, error: "unsupported command" };
      }
    } catch (error) {
      return {
        id: command.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async snapshot(): Promise<BrowserPageSnapshot | null> {
    const contents = this.surface?.webContents;
    if (!contents) return null;
    if (!this.ready) {
      return {
        url: contents.getURL(),
        title: contents.getTitle(),
        text: "",
        truncated: false,
        native: true,
        webContentsId: null,
        viewport: null,
        scrollY: 0,
        ready: false,
        boundsGeneration: this.boundsGeneration,
        updatedAt: Date.now(),
      };
    }
    try {
      const raw = (await contents.executeJavaScript(SNAPSHOT_SCRIPT)) as {
        text?: string;
        url?: string;
        title?: string;
        scrollY?: number;
        width?: number;
 
        height?: number;
      };
      return {
        url: raw.url ?? contents.getURL(),
        title: raw.title ?? contents.getTitle(),
        text: (raw.text ?? "").slice(0, 120_000),
        truncated: (raw.text ?? "").length > 120_000,
        native: true,
        webContentsId: null,
        viewport: { width: raw.width ?? 0, height: raw.height ?? 0 },
        scrollY: raw.scrollY ?? 0,
        ready: this.ready,
        boundsGeneration: this.boundsGeneration,
        updatedAt: Date.now(),
      };
    } catch {
      return {
        url: contents.getURL(),
        title: contents.getTitle(),
        text: "",
        truncated: false,
        native: true,
        webContentsId: null,
        viewport: null,
        scrollY: 0,
        ready: this.ready,
        boundsGeneration: this.boundsGeneration,
        updatedAt: Date.now(),
      };
    }
  }

  destroy(): void {
    for (const tab of this.tabs) tab.surface.close?.();
    this.tabs = [];
    this.activeTabId = null;
    this.surface = null;
    this.listeners.clear();
  }

  private emitState(): void {
    const state = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch {
        // A renderer that has gone away must not break the Main view.
      }
    }
  }
}
