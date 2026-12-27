import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const RUNS_DIR = path.join(PROJECT_ROOT, "runs");
const RESULTS_DIR = path.join(PROJECT_ROOT, "results");
const LIVE_MANIFEST = path.join(PROJECT_ROOT, ".live-snapshots", "cases.json");
const HOLDOUT_MANIFEST = path.join(PROJECT_ROOT, ".live-snapshots", "holdout", "cases.json");

function sanitizeCaseResult(r) {
  const toolSequence = (r.steps || []).map((s) =>
    s.type === "tool_call"
      ? `${s.toolName}${s.ok ? "" : ":error"}`
      : s.type
  );

  const out = {
    caseId: r.caseId,
    category: r.category,
    round: r.round,
    traceId: r.traceId || null,
    conversationId: r.conversationId || null,
    expectedVerdict: r.expectedVerdict,
    reportedVerdict: r.reportedVerdict,
    verdictCorrect: Boolean(r.verdictCorrect),
    phantomSupport: Boolean(r.phantomSupport),
    stopReason: r.stopReason,
    durationMs: r.durationMs,
    usage: r.usage,
    counts: r.counts,
    toolSequence,
    fetchHttpStatus: r.audit?.lastFetchStatus ?? null,
    findQuoteCalls: r.audit?.findQuoteCalls ?? 0,
    findQuoteVerified: Boolean(r.audit?.findQuoteVerified),
    groundTruthReason: r.groundTruthReason || null,
  };

  if (r.site) out.site = r.site;
  if (r.sourceUrl) out.sourceUrl = r.sourceUrl;
  if (r.mutationType) out.mutationType = r.mutationType;
  if (typeof r.contextOverflow === "boolean") {
    out.contextOverflow = r.contextOverflow;
  }
  if (r.readAudit) {
    out.readAudit = r.readAudit;
  }
  return out;
}

function sanitizeRun(raw) {
  return {
    meta: {
      round: raw.meta?.round,
      dataset: raw.meta?.dataset || "fixtures-24",
      agentSource:
        raw.meta?.agentSource ||
        (String(raw.meta?.round || "").startsWith("round-1") ||
        String(raw.meta?.round || "").startsWith("live-1") ||
        String(raw.meta?.round || "").startsWith("holdout-1")
          ? "baseline"
          : "src"),
      timestamp: raw.meta?.timestamp,
      model: raw.meta?.model,
      provider: raw.meta?.provider,
      sentryEnabled: Boolean(raw.meta?.sentryEnabled),
      maxSteps: raw.meta?.maxSteps ?? 6,
      ...(raw.meta?.datasetSeed ? { datasetSeed: raw.meta.datasetSeed } : {}),
    },
    summary: raw.summary,
    cases: (raw.results || []).map(sanitizeCaseResult),
  };
}

function main() {
  if (!fs.existsSync(RUNS_DIR)) {
    throw new Error("runs/ directory not found.");
  }

  fs.mkdirSync(RESULTS_DIR, { recursive: true });

  // Pick the latest real run file for each round name.
  const files = fs
    .readdirSync(RUNS_DIR)
    .filter((f) => f.startsWith("real-") && f.endsWith(".json"))
    .sort();

  const latestByRound = new Map();
  for (const file of files) {
    const raw = JSON.parse(fs.readFileSync(path.join(RUNS_DIR, file), "utf8"));
    if (raw.meta?.isMockRun) continue;
    const round = raw.meta?.round;
    if (!round) continue;
    latestByRound.set(round, { file, raw });
  }

  const orderedRounds = [
    "round-1",
    "round-1b",
    "round-2",
    "round-2b",
    "live-1",
    "live-2",
    "holdout-1",
    "holdout-2",
  ];
  const overview = [];

  for (const round of orderedRounds) {
    const entry = latestByRound.get(round);
    if (!entry) continue;
    const clean = sanitizeRun(entry.raw);
    const outPath = path.join(RESULTS_DIR, `${round}.json`);
    fs.writeFileSync(outPath, JSON.stringify(clean, null, 2), "utf8");
    overview.push({
      round: clean.meta.round,
      dataset: clean.meta.dataset,
      agentSource: clean.meta.agentSource,
      timestamp: clean.meta.timestamp,
      model: clean.meta.model,
      summary: clean.summary,
    });
    console.log(
      `Exported results/${round}.json (${clean.summary.correctCases}/${clean.summary.totalCases})`
    );
  }

  fs.writeFileSync(
    path.join(RESULTS_DIR, "summary.json"),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        rounds: overview,
      },
      null,
      2
    ),
    "utf8"
  );
  console.log(`Exported results/summary.json (${overview.length} rounds)`);

  // Export metadata-only manifests (no third-party HTML or page text).
  const manifests = [
    [LIVE_MANIFEST, "live-dataset-manifest.json"],
    [HOLDOUT_MANIFEST, "holdout-dataset-manifest.json"],
  ];
  for (const [manifestPath, outName] of manifests) {
    if (!fs.existsSync(manifestPath)) continue;
    const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const cleanManifest = {
      seed: m.seed,
      capturedAt: m.captured_at,
      totalCases: m.total_cases,
      uniqueUrls: m.unique_urls,
      note: "Metadata only; full HTML snapshots are stored locally outside git and are not redistributed.",
      cases: m.cases.map((c) => ({
        id: c.id,
        site: c.site,
        group: c.group,
        sourceUrl: c.source_url,
        mutationType: c.mutation?.mutationType || "none",
        httpStatus: c.groundTruth?.status ?? 0,
        rawHtmlChars: c.groundTruth?.rawHtmlChars ?? 0,
        fullPlainTextChars: c.groundTruth?.fullPlainTextChars ?? 0,
        beyondBaseline32kRawHtml: Boolean(c.groundTruth?.beyondBaseline32kRawHtml),
        expectedVerdict: c.groundTruth?.verdict,
        groundTruthReason: c.groundTruth?.reason,
      })),
    };
    fs.writeFileSync(
      path.join(RESULTS_DIR, outName),
      JSON.stringify(cleanManifest, null, 2),
      "utf8"
    );
    console.log(`Exported results/${outName}`);
  }
}

main();
