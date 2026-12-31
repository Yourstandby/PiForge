import test from "node:test";
import assert from "node:assert/strict";
import { nextLoopTier, parseLoopTier, getLoopTier, setLoopTier, loopTierDirective, setActiveLoopTier, getActiveLoopTier, getLoopTierFor, setLoopTierFor, adoptDraftLoopTier } from "./loop-tier.ts";
import { buildLoopPrompt } from "./loop-prompt.ts";

function fakeStorage(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return {
    getItem: (key: string) => (key in data ? data[key] : null),
    setItem: (key: string, value: string) => {
      data[key] = value;
    },
    data,
  };
}

test("loop 档位：缺省/非法值回落 default，complex 可持久化", () => {
  assert.equal(parseLoopTier(null), "default");
  assert.equal(parseLoopTier("weird"), "default");
  assert.equal(parseLoopTier("complex"), "complex");
  const storage = fakeStorage();
  assert.equal(getLoopTier(storage), "default");
  setLoopTier("complex", storage);
  assert.equal(getLoopTier(storage), "complex");
  assert.equal(nextLoopTier("complex"), "default");
  assert.equal(nextLoopTier("default"), "complex");
});

test("loop 档位：新对话不继承旧全局键/上个会话，草稿档位随新会话落地后清空", () => {
  const legacy = fakeStorage({ "piforge.loop.tier": "complex" });
  assert.equal(getLoopTierFor(null, legacy), "default", "旧全局键不再泄漏进新对话");
  const storage = fakeStorage();
  assert.equal(getLoopTierFor("s1", storage), "default");
  setLoopTierFor("complex", null, storage);
  assert.equal(getLoopTierFor(null, storage), "complex", "新对话草稿可以切复杂档");
  assert.equal(getLoopTierFor("s1", storage), "default", "未创建的会话不受草稿影响");
  adoptDraftLoopTier("s1", storage);
  assert.equal(getLoopTierFor("s1", storage), "complex", "档位落到创建出的会话");
  assert.equal(getLoopTierFor(null, storage), "default", "草稿清空，下个新对话回到默认档");
  setLoopTierFor("complex", "s1", storage);
  assert.equal(getLoopTierFor(null, storage), "default", "已有会话切档位不影响新对话");
});

test("loop 档位：复杂档指令只在复杂档附加，默认档 prompt 不变", () => {
  assert.equal(loopTierDirective("default"), "");
  assert.match(loopTierDirective("complex"), /quality_first/);
  const base = buildLoopPrompt("做完这个任务");
  const complex = buildLoopPrompt("做完这个任务", "complex");
  assert.equal(buildLoopPrompt("做完这个任务", "default"), base);
  assert.ok(complex.length > base.length);
  assert.match(complex, /复杂/);
});

test("运行时会话档位：按会话记录，默认档清除", () => {
  setActiveLoopTier("s1", "complex");
  assert.equal(getActiveLoopTier("s1"), "complex");
  assert.equal(getActiveLoopTier("s2"), "default");
  setActiveLoopTier("s1", "default");
  assert.equal(getActiveLoopTier("s1"), "default");
});
