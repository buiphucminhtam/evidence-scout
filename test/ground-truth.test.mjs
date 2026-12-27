import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadBenchmarkCases } from "../src/ground-truth.mjs";
import { resolveModelConfig } from "../src/model-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, "..", "fixtures");

test("24 benchmark cases compute exactly 8 SUPPORTED, 8 NOT_SUPPORTED, 8 CANNOT_VERIFY in code", () => {
  const cases = loadBenchmarkCases(FIXTURES_DIR);
  assert.equal(cases.length, 24);

  const counts = { SUPPORTED: 0, NOT_SUPPORTED: 0, CANNOT_VERIFY: 0 };
  for (const c of cases) {
    counts[c.groundTruth.verdict] += 1;
    assert.ok(
      (c.snapshot.html || "").length <= 600,
      `${c.id} snapshot excerpt should stay concise (<= 600 chars)`
    );
  }

  assert.equal(counts.SUPPORTED, 8);
  assert.equal(counts.NOT_SUPPORTED, 8);
  assert.equal(counts.CANNOT_VERIFY, 8);
});

test("model-client blocks non-local endpoints by default and ignores OPENAI_API_KEY", () => {
  const prevOpenAiKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-should-never-be-used";
  try {
    assert.throws(
      () =>
        resolveModelConfig({
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4o-mini",
        }),
      /Refusing non-local MODEL_BASE_URL/
    );

    const localCfg = resolveModelConfig({
      baseUrl: "http://127.0.0.1:11434/v1/",
      model: "qwen2.5:3b",
    });
    assert.equal(localCfg.baseUrl, "http://127.0.0.1:11434/v1");
    assert.equal(localCfg.apiKey, "local-no-key");
  } finally {
    if (prevOpenAiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = prevOpenAiKey;
    }
  }
});
