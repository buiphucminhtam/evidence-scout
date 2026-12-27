import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFixtureServer } from "./fixture-server.mjs";
import { loadBenchmarkCases } from "./ground-truth.mjs";
import { startMockModelServer } from "./mock-model-server.mjs";
import { resolveModelConfig } from "./model-client.mjs";
import { scoreRun } from "./scorer.mjs";
import { closeSentry, flushSentry, initSentry } from "./sentry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const FIXTURES_DIR = path.join(PROJECT_ROOT, "fixtures");
const RUNS_DIR = path.join(PROJECT_ROOT, "runs");

function parseArgs(argv) {
  const args = {
    round: "round-1",
    mock: false,
    mockMode: "faithful",
    baseline: false,
    dryTruth: false,
    maxSteps: 6,
    caseIds: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--round" && argv[i + 1]) {
      args.round = argv[++i];
    } else if (token === "--mock") {
      args.mock = true;
    } else if (token === "--mock-mode" && argv[i + 1]) {
      args.mockMode = argv[++i];
    } else if (token === "--baseline") {
      args.baseline = true;
    } else if (token === "--dry-truth") {
      args.dryTruth = true;
    } else if (token === "--max-steps" && argv[i + 1]) {
      args.maxSteps = Number(argv[++i]);
    } else if (token === "--cases" && argv[i + 1]) {
      args.caseIds = new Set(
        argv[++i]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      );
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let cases = loadBenchmarkCases(FIXTURES_DIR);

  if (args.caseIds) {
    cases = cases.filter((c) => args.caseIds.has(c.id));
  }

  if (args.dryTruth) {
    const counts = { SUPPORTED: 0, NOT_SUPPORTED: 0, CANNOT_VERIFY: 0 };
    for (const c of cases) {
      counts[c.groundTruth.verdict] += 1;
      console.log(
        `${c.id} | ${c.groundTruth.verdict.padEnd(13)} | ${c.groundTruth.reason.padEnd(28)} | status=${c.groundTruth.status} chars=${c.groundTruth.readableChars}`
      );
    }
    console.log("Summary:", counts);
    return;
  }

  let mockServer = null;
  let modelConfig;
  let isMockRun = false;

  if (args.mock) {
    isMockRun = true;
    console.log(
      "[MOCK MODE] Using local mock model server for smoke verification only. Do NOT publish mock metrics."
    );
    mockServer = await startMockModelServer({ mode: args.mockMode });
    modelConfig = resolveModelConfig({
      baseUrl: mockServer.baseUrl,
      model: mockServer.modelName,
      provider: "mock",
    });
  } else {
    modelConfig = resolveModelConfig();
  }

  const agentModulePath = args.baseline ? "../baseline/agent.mjs" : "./agent.mjs";
  const { runEvidenceScout } = await import(agentModulePath);

  const sentryState = initSentry({
    environment: isMockRun ? `mock-${args.round}` : args.round,
  });
  if (!sentryState.enabled) {
    console.log(
      "[INFO] SENTRY_DSN is not set; running without uploading spans to Sentry."
    );
  } else {
    console.log(
      `[INFO] Sentry Agent Tracing enabled (environment=${isMockRun ? `mock-${args.round}` : args.round}).`
    );
  }

  const fixtureServer = await startFixtureServer(cases);
  const runStamp = new Date().toISOString().replace(/[:.]/g, "-");
  const results = [];

  try {
    for (const c of cases) {
      const targetUrl = fixtureServer.urlForCase(c.id);
      const convId = `ev_${c.id.toLowerCase()}_${args.round}_${runStamp.slice(0, 19).replace(/-/g, "")}`;
      const res = await runEvidenceScout({
        caseId: c.id,
        category: c.group,
        claim: c.claim,
        allegedQuote: c.alleged_quote,
        targetUrl,
        expectedVerdict: c.groundTruth.verdict,
        modelConfig,
        conversationId: convId,
        round: args.round,
        maxSteps: args.maxSteps,
      });

      results.push({
        ...res,
        sourceUrl: c.source_url,
        groundTruthReason: c.groundTruth.reason,
      });

      const mark = res.verdictCorrect ? "PASS" : "FAIL";
      const phantomTag = res.phantomSupport ? " [PHANTOM_SUPPORT]" : "";
      console.log(
        `${c.id} [${mark}] expected=${c.groundTruth.verdict} reported=${res.reportedVerdict} tokens=${res.usage.totalTokens} ms=${res.durationMs}${phantomTag}`
      );
    }
  } finally {
    await fixtureServer.close();
    if (mockServer) {
      await mockServer.close();
    }
    await flushSentry(5000);
    await closeSentry(5000);
  }

  const summary = scoreRun(results);
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  const prefix = isMockRun ? "mock" : "real";
  const outFile = path.join(RUNS_DIR, `${prefix}-${args.round}-${runStamp}.json`);

  const record = {
    meta: {
      isMockRun,
      warning: isMockRun
        ? "MOCK RUN ONLY - DO NOT USE THESE NUMBERS IN SUBMISSIONS OR ARTICLES"
        : "REAL MODEL RUN",
      round: args.round,
      timestamp: new Date().toISOString(),
      model: modelConfig.model,
      provider: modelConfig.provider,
      baseUrl: modelConfig.baseUrl,
      sentryEnabled: sentryState.enabled,
      maxSteps: args.maxSteps,
    },
    summary,
    results,
  };

  fs.writeFileSync(outFile, JSON.stringify(record, null, 2), "utf8");
  console.log("\nRun Summary:", JSON.stringify(summary, null, 2));
  console.log(`Saved run log: ${outFile}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
