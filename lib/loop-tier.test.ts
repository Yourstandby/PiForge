import test from "node:test";
import assert from "node:assert/strict";
import { nextLoopTier, parseLoopTier, getLoopTier, setLoopTier, loopTierDirective, setActiveLoopTier, getActiveLoopTier } from "./loop-tier.ts";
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

test("loop 档位：复杂档指令只在复杂档附加，默认档 prompt 不变", () => {
  assert.equal(loopTierDirective("default"), "");
  assert.match(loopTierDirective("complex"), /quality_first/);
  const base = buildLoopPrompt("做完这个任务");
  const complex = buildLoopPrompt("做完这个任务", "complex");
  assert.equal(buildLoopPrompt("做完这个任务", "default"), base);
  assert.ok(complex.length > base.length);
  assert.match(complex, /持续跑/);
});

test("运行时会话档位：按会话记录，默认档清除", () => {
  setActiveLoopTier("s1", "complex");
  assert.equal(getActiveLoopTier("s1"), "complex");
  assert.equal(getActiveLoopTier("s2"), "default");
  setActiveLoopTier("s1", "default");
  assert.equal(getActiveLoopTier("s1"), "default");
});
