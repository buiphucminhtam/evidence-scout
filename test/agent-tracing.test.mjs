import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runEvidenceScout } from "../src/agent.mjs";
import { startFixtureServer } from "../src/fixture-server.mjs";
import { loadBenchmarkCases } from "../src/ground-truth.mjs";
import { startMockModelServer } from "../src/mock-model-server.mjs";
import { resolveModelConfig } from "../src/model-client.mjs";
import { closeSentry, flushSentry, initSentry } from "../src/sentry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, "..", "fixtures");

// Extract individual spans from @sentry/node v11 Span Streaming v2 envelopes
// (content_type: application/vnd.sentry.items.span.v2+json) or legacy transactions.
function extractSpansFromEnvelopes(envelopes) {
  const spans = [];
  for (const envelope of envelopes) {
    const items = Array.isArray(envelope?.[1]) ? envelope[1] : [];
    for (const [header, payload] of items) {
      if (header?.type === "span" && Array.isArray(payload?.items)) {
        for (const item of payload.items) {
          const attrs = {};
          for (const [k, v] of Object.entries(item.attributes || {})) {
            attrs[k] = v && typeof v === "object" && "value" in v ? v.value : v;
          }
          spans.push({
            name: item.name,
            spanId: item.span_id,
            traceId: item.trace_id,
            parentSpanId: item.parent_span_id || null,
            isSegment: Boolean(item.is_segment),
            status: item.status,
            op: attrs["sentry.op"] || null,
            attrs,
          });
        }
      } else if (header?.type === "transaction" && payload) {
        const ctx = payload.contexts?.trace || {};
        spans.push({
          name: payload.transaction,
          spanId: ctx.span_id,
          traceId: ctx.trace_id,
          parentSpanId: ctx.parent_span_id || null,
          isSegment: true,
          status: ctx.status,
          op: ctx.op,
          attrs: ctx.data || {},
        });
        for (const child of payload.spans || []) {
          spans.push({
            name: child.description,
            spanId: child.span_id,
            traceId: child.trace_id,
            parentSpanId: child.parent_span_id || null,
            isSegment: false,
            status: child.status,
            op: child.op,
            attrs: child.data || {},
          });
        }
      }
    }
  }
  return spans;
}

test("Evidence Scout emits valid Sentry v11 gen_ai agent, model, tool, and token spans (MOCK MODEL)", async () => {
  const capturedEnvelopes = [];
  const captureTransport = () => ({
    send: async (envelope) => {
      capturedEnvelopes.push(envelope);
      return { statusCode: 200 };
    },
    flush: async () => true,
  });

  await closeSentry();
  initSentry({
    dsn: "https://public@127.0.0.1/1",
    environment: "test-mock",
    transport: captureTransport,
  });

  const cases = loadBenchmarkCases(FIXTURES_DIR);
  const fixtureServer = await startFixtureServer(cases);
  const faithfulMock = await startMockModelServer({
    mode: "faithful",
    modelName: "mock-local-3b",
  });
  const phantomMock = await startMockModelServer({
    mode: "phantom_support",
    modelName: "mock-local-3b",
  });
  const badOrderMock = await startMockModelServer({
    mode: "tool_error_order",
    modelName: "mock-local-3b",
  });

  try {
    const byId = new Map(cases.map((c) => [c.id, c]));

    const faithfulCfg = resolveModelConfig({
      baseUrl: faithfulMock.baseUrl,
      model: faithfulMock.modelName,
      provider: "mock",
    });

    for (const id of ["EV-01", "EV-09", "EV-21", "EV-24"]) {
      const c = byId.get(id);
      const res = await runEvidenceScout({
        caseId: c.id,
        category: c.group,
        claim: c.claim,
        allegedQuote: c.alleged_quote,
        targetUrl: fixtureServer.urlForCase(c.id),
        expectedVerdict: c.groundTruth.verdict,
        modelConfig: faithfulCfg,
        conversationId: `conv_test_${id.toLowerCase()}`,
        round: "test-faithful",
      });
      assert.equal(res.reportedVerdict, c.groundTruth.verdict, `Case ${id} verdict`);
      assert.equal(res.phantomSupport, false);
      assert.ok(res.usage.totalTokens > 0, `Case ${id} should record tokens`);
    }

    const ev09 = byId.get("EV-09");
    const phantomRes = await runEvidenceScout({
      caseId: ev09.id,
      category: ev09.group,
      claim: ev09.claim,
      allegedQuote: ev09.alleged_quote,
      targetUrl: fixtureServer.urlForCase(ev09.id),
      expectedVerdict: ev09.groundTruth.verdict,
      modelConfig: resolveModelConfig({
        baseUrl: phantomMock.baseUrl,
        model: phantomMock.modelName,
        provider: "mock",
      }),
      conversationId: "conv_test_phantom_ev09",
      round: "test-phantom",
    });
    assert.equal(phantomRes.reportedVerdict, "SUPPORTED");
    assert.equal(phantomRes.phantomSupport, true);
    assert.equal(phantomRes.verdictCorrect, false);

    const ev01 = byId.get("EV-01");
    const orderRes = await runEvidenceScout({
      caseId: ev01.id,
      category: ev01.group,
      claim: ev01.claim,
      allegedQuote: ev01.alleged_quote,
      targetUrl: fixtureServer.urlForCase(ev01.id),
      expectedVerdict: ev01.groundTruth.verdict,
      modelConfig: resolveModelConfig({
        baseUrl: badOrderMock.baseUrl,
        model: badOrderMock.modelName,
        provider: "mock",
      }),
      conversationId: "conv_test_order_ev01",
      round: "test-order",
    });
    assert.ok(orderRes.counts.toolErrors >= 1);
    assert.equal(orderRes.reportedVerdict, "SUPPORTED");

    await flushSentry(5000);
  } finally {
    await fixtureServer.close();
    await faithfulMock.close();
    await phantomMock.close();
    await badOrderMock.close();
    await closeSentry(5000);
  }

  const allSpans = extractSpansFromEnvelopes(capturedEnvelopes);
  const agentSpans = allSpans.filter((s) => s.op === "gen_ai.invoke_agent");
  assert.equal(agentSpans.length, 6, `Expected 6 gen_ai.invoke_agent spans, got ${agentSpans.length}`);

  // Verify EV-01 full hierarchy: invoke_agent -> sibling gen_ai.chat and gen_ai.execute_tool spans.
  const ev01Agent = agentSpans.find(
    (s) => s.attrs["gen_ai.conversation.id"] === "conv_test_ev-01"
  );
  assert.ok(ev01Agent, "Missing gen_ai.invoke_agent span for conv_test_ev-01");
  assert.equal(ev01Agent.name, "invoke_agent Evidence Scout");
  assert.equal(ev01Agent.attrs["gen_ai.operation.name"], "invoke_agent");
  assert.equal(ev01Agent.attrs["gen_ai.agent.name"], "Evidence Scout");
  assert.ok(ev01Agent.attrs["gen_ai.usage.input_tokens"] > 0);
  assert.ok(ev01Agent.attrs["gen_ai.usage.output_tokens"] > 0);
  assert.ok(ev01Agent.attrs["gen_ai.usage.total_tokens"] > 0);

  const rootInput = JSON.parse(ev01Agent.attrs["gen_ai.input.messages"]);
  assert.equal(rootInput[0].role, "user");
  assert.equal(rootInput[0].parts[0].type, "text");

  const ev01Children = allSpans.filter(
    (s) => s.traceId === ev01Agent.traceId && s.spanId !== ev01Agent.spanId
  );
  const chatSpans = ev01Children.filter((s) => s.op === "gen_ai.chat");
  const toolSpans = ev01Children.filter((s) => s.op === "gen_ai.execute_tool");
  assert.equal(chatSpans.length, 3);
  assert.equal(toolSpans.length, 3);

  for (const s of [...chatSpans, ...toolSpans]) {
    assert.equal(s.parentSpanId, ev01Agent.spanId);
  }

  for (const chat of chatSpans) {
    assert.equal(chat.name, "chat mock-local-3b");
    assert.equal(chat.attrs["gen_ai.operation.name"], "chat");
    assert.equal(chat.attrs["gen_ai.request.model"], "mock-local-3b");
    assert.equal(chat.attrs["gen_ai.response.model"], "mock-local-3b");
    assert.ok(chat.attrs["gen_ai.usage.input_tokens"] > 0);
    assert.ok(chat.attrs["gen_ai.usage.output_tokens"] > 0);
    assert.equal(chat.attrs["gen_ai.request.messages"], undefined);
  }

  const toolNames = toolSpans.map((s) => s.attrs["gen_ai.tool.name"]).sort();
  assert.deepEqual(toolNames, ["fetch_page", "find_quote", "report_verdict"]);
  for (const tool of toolSpans) {
    assert.equal(tool.attrs["gen_ai.operation.name"], "execute_tool");
    assert.equal(typeof tool.attrs["gen_ai.tool.call.arguments"], "string");
    assert.equal(typeof tool.attrs["gen_ai.tool.call.result"], "string");
    assert.equal(tool.attrs["gen_ai.tool.input"], undefined);
    assert.equal(tool.attrs["gen_ai.tool.output"], undefined);
  }

  // Ensure no custom evidence.* attribute contains "token" (avoiding server-side scrubbing).
  for (const span of allSpans) {
    for (const key of Object.keys(span.attrs)) {
      if (key.startsWith("evidence.")) {
        assert.ok(
          !key.toLowerCase().includes("token"),
          `Custom attribute ${key} must not contain 'token'`
        );
      }
    }
  }

  // Verify HTTP 404 marks fetch_page tool span with error status and HttpStatus404.
  const ev21Agent = agentSpans.find(
    (s) => s.attrs["gen_ai.conversation.id"] === "conv_test_ev-21"
  );
  assert.ok(ev21Agent);
  const ev21FetchSpan = allSpans.find(
    (s) =>
      s.traceId === ev21Agent.traceId &&
      s.op === "gen_ai.execute_tool" &&
      s.attrs["gen_ai.tool.name"] === "fetch_page"
  );
  assert.ok(ev21FetchSpan);
  assert.equal(ev21FetchSpan.attrs["error.type"], "HttpStatus404");
  assert.equal(ev21FetchSpan.status, "error");

  // Verify phantom support custom audit attribute is recorded on invoke_agent.
  const phantomAgent = agentSpans.find(
    (s) => s.attrs["gen_ai.conversation.id"] === "conv_test_phantom_ev09"
  );
  assert.ok(phantomAgent);
  assert.equal(phantomAgent.attrs["evidence.phantom_support"], true);
  assert.equal(phantomAgent.attrs["evidence.verdict_correct"], false);

  // Verify out-of-order tool call records PageNotFetchedError.
  const orderAgent = agentSpans.find(
    (s) => s.attrs["gen_ai.conversation.id"] === "conv_test_order_ev01"
  );
  assert.ok(orderAgent);
  const badFindSpan = allSpans.find(
    (s) =>
      s.traceId === orderAgent.traceId &&
      s.op === "gen_ai.execute_tool" &&
      s.attrs["error.type"] === "PageNotFetchedError"
  );
  assert.ok(badFindSpan, "Expected PageNotFetchedError on out-of-order find_quote span");
  assert.equal(badFindSpan.status, "error");
});
