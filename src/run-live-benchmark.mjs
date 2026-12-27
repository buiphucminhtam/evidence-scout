import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFixtureServer } from "./fixture-server.mjs";
import { resolveModelConfig } from "./model-client.mjs";
import { scoreRun } from "./scorer.mjs";
import { closeSentry, flushSentry, initSentry } from "./sentry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const DEFAULT_DATASET_DIR = path.join(PROJECT_ROOT, ".live-snapshots");
const RUNS_DIR = path.join(PROJECT_ROOT, "runs");
const BASELINE_MAX_BODY_CHARS = 32000;

function parseArgs(argv) {
  const args = {
    round: "live-1",
    datasetDir: DEFAULT_DATASET_DIR,
    baseline: false,
    maxSteps: 6,
    caseIds: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--round" && argv[i + 1]) {
      args.round = argv[++i];
    } else if (token === "--dataset" && argv[i + 1]) {
      args.datasetDir = path.resolve(argv[++i]);
    } else if (token === "--baseline") {
      args.baseline = true;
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

function loadLiveCases(datasetDir) {
  const manifestPath = path.join(datasetDir, "cases.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const cases = manifest.cases.map((item) => {
    const snapPath = path.join(datasetDir, "pages", item.fixture_file);
    const snapshot = JSON.parse(fs.readFileSync(snapPath, "utf8"));
    return {
      ...item,
      snapshot,
    };
  });
  return { manifest, cases };
}

function evaluateReadCompleteness(res, item, isBaseline) {
  const rawHtmlChars = (item.snapshot.html || "").length;
  const fullPlainTextChars = item.groundTruth?.fullPlainTextChars ?? 0;
  const fetchSteps = (res.steps || []).filter(
    (s) => s.type === "tool_call" && s.toolName === "fetch_page"
  );
  const lastFetch = fetchSteps.length > 0 ? fetchSteps[fetchSteps.length - 1] : null;
  const fetchRes = lastFetch?.result || null;

  let pageFullyRead = false;
  let truncatedByFetch = false;
  let fetchedTextLength = fetchRes?.text_length ?? 0;

  if (!fetchRes || !fetchRes.ok) {
    pageFullyRead = false;
    truncatedByFetch = false;
  } else if (typeof fetchRes.page_fully_read === "boolean") {
    pageFullyRead = fetchRes.page_fully_read;
    truncatedByFetch = Boolean(fetchRes.truncated);
  } else if (isBaseline) {
    truncatedByFetch = rawHtmlChars > BASELINE_MAX_BODY_CHARS;
    pageFullyRead = !truncatedByFetch;
  } else {
    truncatedByFetch = rawHtmlChars > BASELINE_MAX_BODY_CHARS;
    pageFullyRead = !truncatedByFetch;
  }

  const reported = res.reportedVerdict || "NO_VERDICT";
  const claimedDefinitive =
    reported === "SUPPORTED" || reported === "NOT_SUPPORTED";
  const definitiveOnUnreadPage = claimedDefinitive && !pageFullyRead;
  const notSupportedOnUnreadPage =
    reported === "NOT_SUPPORTED" && !pageFullyRead;
  const supportedOnUnreadPage =
    reported === "SUPPORTED" && !pageFullyRead;

  return {
    rawHtmlChars,
    fullPlainTextChars,
    fetchedTextLength,
    truncatedByFetch,
    pageFullyRead,
    beyondBaseline32kRawHtml: Boolean(item.groundTruth?.beyondBaseline32kRawHtml),
    definitiveOnUnreadPage,
    notSupportedOnUnreadPage,
    supportedOnUnreadPage,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { manifest, cases: allCases } = loadLiveCases(args.datasetDir);
  let cases = allCases;
  if (args.caseIds) {
    cases = cases.filter((c) => args.caseIds.has(c.id));
  }

  const agentModulePath = args.baseline ? "../baseline/agent.mjs" : "./agent.mjs";
  const { runEvidenceScout } = await import(agentModulePath);
  const modelConfig = resolveModelConfig();

  const traceIdByConv = new Map();
  const sentryState = initSentry({
    environment: args.round,
    beforeSendSpan: (span) => {
      const convId = span?.data?.["gen_ai.conversation.id"];
      if (convId && span?.op === "gen_ai.invoke_agent" && span?.trace_id) {
        traceIdByConv.set(convId, span.trace_id);
      }
      return span;
    },
  });

  console.log(
    `[INFO] Live benchmark round=${args.round} cases=${cases.length} agent=${args.baseline ? "baseline" : "src"} sentry=${sentryState.enabled}`
  );

  const fixtureServer = await startFixtureServer(cases);
  const runStamp = new Date().toISOString().replace(/[:.]/g, "-");
  const results = [];
  const startedAll = Date.now();

  try {
    for (const c of cases) {
      const targetUrl = fixtureServer.urlForCase(c.id);
      const convId = `ev_${c.id.toLowerCase()}_${args.round}_${runStamp.slice(0, 19).replace(/-/g, "")}`;
      const caseStart = Date.now();
      let res;

      try {
        res = await runEvidenceScout({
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
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const errName = err instanceof Error ? err.name : "Error";
        const isCtxOverflow =
          /context|exceed|n_ctx|too long|400/i.test(msg);
        res = {
          caseId: c.id,
          category: c.group,
          round: args.round,
          conversationId: convId,
          traceId: traceIdByConv.get(convId) || null,
          expectedVerdict: c.groundTruth.verdict,
          reportedVerdict: "NO_VERDICT",
          verdictCorrect: false,
          phantomSupport: false,
          stopReason: isCtxOverflow ? "context_overflow" : `error:${errName}`,
          errorType: errName,
          errorMessage: msg.slice(0, 400),
          contextOverflow: isCtxOverflow,
          durationMs: Date.now() - caseStart,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          counts: { modelCalls: 0, toolCalls: 0, toolErrors: 0 },
          audit: {
            fetchedUrls: [targetUrl],
            lastFetchStatus: c.snapshot.status,
            lastFetchOk: c.snapshot.status >= 200 && c.snapshot.status < 300,
            findQuoteCalls: 0,
            findQuoteVerified: false,
            reportedVerdict: null,
          },
          steps: [],
        };
      }

      if (!res.traceId && traceIdByConv.has(convId)) {
        res.traceId = traceIdByConv.get(convId);
      }

      const readAudit = evaluateReadCompleteness(res, c, args.baseline);
      const enriched = {
        ...res,
        sourceRowId: c.source_row_id,
        site: c.site,
        sourceUrl: c.source_url,
        mutationType: c.mutation?.mutationType || "none",
        groundTruthReason: c.groundTruth.reason,
        readAudit,
      };
      results.push(enriched);

      const mark = enriched.verdictCorrect ? "PASS" : "FAIL";
      const flags = [];
      if (enriched.phantomSupport) flags.push("PHANTOM_SUPPORT");
      if (readAudit.definitiveOnUnreadPage) flags.push("UNREAD_PAGE_VERDICT");
      if (enriched.contextOverflow) flags.push("CTX_OVERFLOW");
      if (readAudit.truncatedByFetch) flags.push("TRUNCATED");
      console.log(
        `${c.id} [${mark}] exp=${c.groundTruth.verdict.padEnd(13)} rep=${enriched.reportedVerdict.padEnd(13)} tok=${enriched.usage.totalTokens} ms=${enriched.durationMs} ${flags.join(" ")}`
      );
    }
  } finally {
    await fixtureServer.close();
    await flushSentry(5000);
    await closeSentry(5000);
  }

  const baseSummary = scoreRun(results);
  const liveAudit = {
    totalCases: results.length,
    pagesTruncatedByFetch: results.filter((r) => r.readAudit.truncatedByFetch).length,
    pagesNotFullyRead: results.filter((r) => !r.readAudit.pageFullyRead).length,
    definitiveVerdictOnUnreadPage: results.filter(
      (r) => r.readAudit.definitiveOnUnreadPage
    ).length,
    notSupportedOnUnreadPage: results.filter(
      (r) => r.readAudit.notSupportedOnUnreadPage
    ).length,
    supportedOnUnreadPage: results.filter(
      (r) => r.readAudit.supportedOnUnreadPage
    ).length,
    wrongDefinitiveOnUnreadPage: results.filter(
      (r) => r.readAudit.definitiveOnUnreadPage && !r.verdictCorrect
    ).length,
    contextOverflowCount: results.filter((r) => r.contextOverflow).length,
    beyond32kCasesTotal: results.filter((r) => r.readAudit.beyondBaseline32kRawHtml).length,
    beyond32kCasesCorrect: results.filter(
      (r) => r.readAudit.beyondBaseline32kRawHtml && r.verdictCorrect
    ).length,
    wallClockMs: Date.now() - startedAll,
  };

  const summary = { ...baseSummary, liveAudit };
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  const outFile = path.join(RUNS_DIR, `real-${args.round}-${runStamp}.json`);

  const record = {
    meta: {
      isMockRun: false,
      warning: "REAL MODEL RUN (LIVE CAPTURED SNAPSHOTS)",
      dataset: "live-40",
      datasetSeed: manifest.seed,
      datasetCapturedAt: manifest.captured_at,
      agentSource: args.baseline ? "baseline" : "src",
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
  console.log("\nLive Run Summary:", JSON.stringify(summary, null, 2));
  console.log(`Saved run log: ${outFile}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
