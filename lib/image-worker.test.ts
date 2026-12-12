/**
 * worker 源码是字符串，最容易出的错是「拼接时少个引号 / 常量名写错」，
 * 而这类错误只有用户真的贴图才会暴露。
 *
 * 这里带桩**真跑一遍**：只编译能抓语法，抓不到 `DISK_IMAGE_MIME` 这类
 * 一执行就抛的未定义标识符——它在 worker 里被 catch 吞成 ok:false，
 * 界面上的表现只是「贴图又变慢了」，没人会往这里查。
 */
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { buildWorkerSource } from "./image-worker.ts";
import type { ImageWorkerOptions } from "./image-worker.ts";

const OPTIONS: ImageWorkerOptions = {
  maxEdge: 1568,
  maxPixels: 1_150_000,
  passthroughBytes: 6 * 1024 * 1024,
  thumbEdge: 160,
  thumbQuality: 0.75,
  jpegQuality: 0.92,
  diskMime: "image/webp",
};

const BASE64 = "AAAA";

interface FakeFile {
  size: number;
  type: string;
  width: number;
  height: number;
  /** 原样发送时 FileReader 直接读文件本身，这里给它一段假字节。 */
  b64?: string;
}

interface WorkerReply {
  id: number;
  ok: boolean;
  unsupported?: boolean;
  error?: string;
  result?: {
    data: string;
    mimeType: string;
    width: number;
    height: number;
    thumbnail: unknown;
  };
}

interface FakeBlob {
  type: string;
  b64: string;
}

/** 最小可用的 worker 全局：够 processImage 走完各条主分支，不做真解码。 */
function loadWorker(source: string) {
  const posted: WorkerReply[] = [];

  class WorkerBlob implements FakeBlob {
    type: string;
    b64: string;
    constructor(type: string, b64: string) {
      this.type = type;
      this.b64 = b64;
    }
  }

  class WorkerFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: ((error?: unknown) => void) | null = null;
    readAsDataURL(blob: FakeBlob) {
      this.result = `data:${blob.type};base64,${blob.b64 ?? ""}`;
      this.onload?.();
    }
  }

  const context2d = {
    imageSmoothingEnabled: false,
    imageSmoothingQuality: "low",
    fillStyle: "",
    fillRect: () => {},
    clearRect: () => {},
    drawImage: () => {},
    // 全不透明：hasTransparency 走「无 alpha」那条分支。
    getImageData: (_x: number, _y: number, w: number, h: number) => ({
      data: new Uint8ClampedArray(w * h * 4).fill(255),
    }),
  };

  class WorkerOffscreenCanvas {
    width: number;
    height: number;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
    }
    getContext() {
      return context2d;
    }
    async convertToBlob(options: { type: string }) {
      return new WorkerBlob(options.type, BASE64);
    }
  }

  const self = {
    posted: [] as WorkerReply[],
    onmessage: null as null | ((event: { data: unknown }) => Promise<void>),
    postMessage(message: WorkerReply) {
      posted.push(message);
    },
  };

  vm.runInNewContext(
    source,
    {
      self,
      OffscreenCanvas: WorkerOffscreenCanvas,
      FileReader: WorkerFileReader,
      createImageBitmap: async (file: FakeFile) => ({
        width: file.width,
        height: file.height,
        close: () => {},
      }),
      console,
    },
    { filename: "image-worker.js" },
  );

  return { posted, self };
}

async function processImage(source: string, file: FakeFile): Promise<WorkerReply> {
  const { posted, self } = loadWorker(source);
  assert.ok(self.onmessage, "worker source 没有挂 self.onmessage");
  await self.onmessage({ data: { id: 1, type: "process", file } });
  assert.equal(posted.length, 1, "worker 没有回包");
  return posted[0];
}

test("worker source compiles as a classic script", () => {
  const source = buildWorkerSource(OPTIONS);
  assert.ok(new vm.Script(source, { filename: "image-worker.js" }));
});

test("worker source carries the same budget as the main thread", () => {
  const source = buildWorkerSource(OPTIONS);
  const injected = source.match(/^const OPTS = (\{.*\});$/m);
  assert.ok(injected, "OPTS line missing");
  assert.deepEqual(JSON.parse(injected[1]), OPTIONS);
});

test("worker 真的能处理一张需要重编码的大图", async () => {
  const reply = await processImage(buildWorkerSource(OPTIONS), {
    size: 8 * 1024 * 1024,
    type: "image/png",
    width: 4000,
    height: 3000,
  });
  assert.equal(reply.ok, true, `worker 报错：${reply.error ?? "unknown"}`);
  assert.ok(reply.result, "缺少 result");
  // 编码格式必须来自注入的 diskMime（DLP 机器只看这一条活路）。
  assert.equal(reply.result.mimeType, OPTIONS.diskMime);
  assert.equal(reply.result.data, BASE64);
  assert.ok(reply.result.width <= OPTIONS.maxEdge);
  assert.ok(reply.result.width * reply.result.height <= OPTIONS.maxPixels);
  assert.ok(reply.result.thumbnail, "重编码分支没有生成缩略图");
});

test("worker 原样发送时也要给缩略图", async () => {
  const reply = await processImage(buildWorkerSource(OPTIONS), {
    size: 1024,
    type: "image/png",
    width: 800,
    height: 600,
  });
  assert.equal(reply.ok, true, `worker 报错：${reply.error ?? "unknown"}`);
  assert.ok(reply.result, "缺少 result");
  // 原样发送保留原始 mime 与尺寸，但缩略图仍要生成——贴图条只吃那一张。
  assert.equal(reply.result.mimeType, "image/png");
  assert.equal(reply.result.width, 800);
  assert.ok(reply.result.thumbnail, "原样发送分支没有生成缩略图");
});

test("GIF/SVG 原样回包，不进重编码", async () => {
  const reply = await processImage(buildWorkerSource(OPTIONS), {
    size: 2048,
    type: "image/gif",
    width: 400,
    height: 300,
    b64: BASE64,
  });
  assert.equal(reply.ok, true, `worker 报错：${reply.error ?? "unknown"}`);
  assert.ok(reply.result);
  assert.equal(reply.result.mimeType, "image/gif");
  assert.equal(reply.result.data, BASE64);
});
