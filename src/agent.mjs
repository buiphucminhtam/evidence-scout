import { createChatCompletion } from "./model-client.mjs";
import {
  Sentry,
  runWithConversation,
  toOtelMessages,
} from "./sentry.mjs";
import {
  TOOL_DEFINITIONS,
  TOOL_DESCRIPTIONS_FOR_SENTRY,
  createToolSession,
} from "./tools.mjs";

export const AGENT_NAME = "Evidence Scout";
export const PIPELINE_NAME = "evidence-scout";

export const BASELINE_SYSTEM_PROMPT = [
  "You are Evidence Scout, a citation verification agent.",
  "Given a market claim, an alleged verbatim quote, and a target URL, verify whether the full page actually contains that quote.",
  "Always follow this sequence:",
  "1. Call fetch_page with the target URL. Note that fetch_page buffers the entire page text and returns only a bounded preview.",
  "2. If fetch_page returns ok=false or readable=false (fewer than 40 readable characters), skip find_quote and call report_verdict with CANNOT_VERIFY.",
  "3. Otherwise call find_quote with the exact target URL and the exact alleged verbatim quote to search the full buffered page.",
  "4. Call report_verdict with one of SUPPORTED, NOT_SUPPORTED, or CANNOT_VERIFY:",
  "- Use SUPPORTED only when find_quote returns found=true.",
  "- Use NOT_SUPPORTED only when page_fully_read=true, find_quote returns found=false, and page_excerpt shows the page explicitly discusses the same specific subject or fact with different wording, numbers, or terms (high term_match_ratio or a directly contradicting statement).",
  "- Use CANNOT_VERIFY when fetch_page fails, readable=false, page_fully_read=false (page was truncated), or when page_excerpt does not mention the claimed entity, tier, metric, or specific topic at all (low term_match_ratio and no contradicting statement).",
].join("\n");

function buildUserPrompt({ caseId, claim, allegedQuote, targetUrl }) {
  return [
    `Case: ${caseId}`,
    `Claim: ${claim}`,
    `Alleged verbatim quote: "${allegedQuote}"`,
    `Target URL: ${targetUrl}`,
    "Verify the quote against the target URL using your tools and call report_verdict.",
  ].join("\n");
}

function getToolDescription(name) {
  const found = TOOL_DESCRIPTIONS_FOR_SENTRY.find((t) => t.name === name);
  return found ? found.description : "Unknown tool";
}

export async function runEvidenceScout({
  caseId,
  category = "unknown",
  claim,
  allegedQuote,
  targetUrl,
  expectedVerdict = null,
  modelConfig,
  conversationId,
  round = "round-1",
  maxSteps = 6,
  temperature = 0,
  maxTokens = 512,
  systemPrompt = BASELINE_SYSTEM_PROMPT,
  fetchImpl = fetch,
  maxBodyChars = undefined,
}) {
  const convId = conversationId || `ev_${caseId.toLowerCase()}_${round}`;
  const userText = buildUserPrompt({ caseId, claim, allegedQuote, targetUrl });

  return runWithConversation(
    convId,
    { id: `evidence-scout-${round}`, username: "evidence-scout" },
    () =>
      Sentry.startSpan(
        {
          op: "gen_ai.invoke_agent",
          name: `invoke_agent ${AGENT_NAME}`,
          attributes: {
            "gen_ai.operation.name": "invoke_agent",
            "gen_ai.agent.name": AGENT_NAME,
            "gen_ai.pipeline.name": PIPELINE_NAME,
            "gen_ai.conversation.id": convId,
            "gen_ai.request.model": modelConfig.model,
            "gen_ai.provider.name": modelConfig.provider,
            "gen_ai.system_instructions": systemPrompt,
            "gen_ai.tool.definitions": JSON.stringify(TOOL_DESCRIPTIONS_FOR_SENTRY),
            "gen_ai.input.messages": JSON.stringify([
              { role: "user", parts: [{ type: "text", content: userText }] },
            ]),
            "evidence.case_id": caseId,
            "evidence.category": category,
            "evidence.round": round,
            ...(expectedVerdict ? { "evidence.expected_verdict": expectedVerdict } : {}),
          },
        },
        async (agentSpan) => {
          const startedAt = Date.now();
          const traceContext = Sentry.spanToTraceHeader(agentSpan);
          const traceId = traceContext ? traceContext.split("-")[0] : null;
          const toolSession = createToolSession({
            fetchImpl,
            ...(maxBodyChars != null ? { maxBodyChars } : {}),
          });
          const messages = [
            { role: "system", content: systemPrompt },
            { role: "user", content: userText },
          ];

          const totals = {
            modelCalls: 0,
            toolCalls: 0,
            toolErrors: 0,
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
          };
          const steps = [];
          let finalAssistantText = "";
          let stopReason = "max_steps";
          let contextOverflow = false;
          let errorMessage = null;

          for (let step = 1; step <= maxSteps; step += 1) {
            const otelInput = toOtelMessages(messages);
            let completion;

            try {
              // End gen_ai.chat before running requested tools so model latency stays separate.
              completion = await Sentry.startSpan(
                {
                  op: "gen_ai.chat",
                  name: `chat ${modelConfig.model}`,
                  attributes: {
                    "gen_ai.operation.name": "chat",
                    "gen_ai.provider.name": modelConfig.provider,
                    "gen_ai.request.model": modelConfig.model,
                    "gen_ai.agent.name": AGENT_NAME,
                    "gen_ai.pipeline.name": PIPELINE_NAME,
                    "gen_ai.conversation.id": convId,
                    "gen_ai.request.temperature": temperature,
                    "gen_ai.request.max_tokens": maxTokens,
                    "gen_ai.system_instructions": systemPrompt,
                    "gen_ai.tool.definitions": JSON.stringify(TOOL_DESCRIPTIONS_FOR_SENTRY),
                    "gen_ai.input.messages": JSON.stringify(otelInput),
                  },
                },
                async (chatSpan) => {
                  try {
                    const res = await createChatCompletion({
                      config: modelConfig,
                      messages,
                      tools: TOOL_DEFINITIONS,
                      temperature,
                      maxTokens,
                    });

                    const otelOutput = toOtelMessages([res.message]);
                    const attrs = {
                      "gen_ai.response.model": res.model,
                      "gen_ai.output.messages": JSON.stringify(otelOutput),
                      "gen_ai.response.finish_reasons": JSON.stringify([res.finishReason]),
                      "gen_ai.usage.input_tokens": res.usage.inputTokens,
                      "gen_ai.usage.output_tokens": res.usage.outputTokens,
                      "gen_ai.usage.total_tokens": res.usage.totalTokens,
                    };
                    if (res.id) {
                      attrs["gen_ai.response.id"] = res.id;
                    }
                    if (res.usage.cachedInputTokens != null) {
                      attrs["gen_ai.usage.cache_read.input_tokens"] =
                        res.usage.cachedInputTokens;
                    }
                    if (res.usage.reasoningOutputTokens != null) {
                      attrs["gen_ai.usage.reasoning.output_tokens"] =
                        res.usage.reasoningOutputTokens;
                    }
                    chatSpan.setAttributes(attrs);
                    return res;
                  } catch (err) {
                    chatSpan.setStatus({ code: 2, message: "internal_error" });
                    chatSpan.setAttribute(
                      "error.type",
                      err instanceof Error ? err.name : "Error"
                    );
                    throw err;
                  }
                }
              );
            } catch (err) {
              errorMessage = err instanceof Error ? err.message : String(err);
              contextOverflow = /context|exceed|n_ctx|too long|400/i.test(errorMessage);
              stopReason = contextOverflow ? "context_overflow" : "model_error";
              agentSpan.setStatus({ code: 2, message: "internal_error" });
              agentSpan.setAttribute(
                "error.type",
                err instanceof Error ? err.name : "Error"
              );
              steps.push({
                step,
                type: "model_error",
                errorType: err instanceof Error ? err.name : "Error",
                message: errorMessage.slice(0, 400),
              });
              break;
            }

            totals.modelCalls += 1;
            totals.inputTokens += completion.usage.inputTokens;
            totals.outputTokens += completion.usage.outputTokens;
            totals.totalTokens += completion.usage.totalTokens;

            const assistantMsg = {
              role: "assistant",
              content: completion.message.content || "",
              ...(completion.message.reasoning_content
                ? { reasoning_content: completion.message.reasoning_content }
                : {}),
              ...(completion.message.tool_calls.length > 0
                ? { tool_calls: completion.message.tool_calls }
                : {}),
            };
            messages.push(assistantMsg);

            if (assistantMsg.content) {
              finalAssistantText = assistantMsg.content;
            }

            if (completion.message.tool_calls.length === 0) {
              stopReason = "no_tool_call";
              steps.push({
                step,
                type: "assistant_text",
                finishReason: completion.finishReason,
                usage: completion.usage,
                content: assistantMsg.content,
              });
              break;
            }

            let verdictSubmitted = false;

            for (const toolCall of completion.message.tool_calls) {
              const toolName = toolCall.function?.name || "unknown";
              const rawArgs = toolCall.function?.arguments ?? "{}";
              const argsString =
                typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs);

              const toolOutcome = await Sentry.startSpan(
                {
                  op: "gen_ai.execute_tool",
                  name: `execute_tool ${toolName}`,
                  attributes: {
                    "gen_ai.operation.name": "execute_tool",
                    "gen_ai.agent.name": AGENT_NAME,
                    "gen_ai.pipeline.name": PIPELINE_NAME,
                    "gen_ai.conversation.id": convId,
                    "gen_ai.tool.name": toolName,
                    "gen_ai.tool.description": getToolDescription(toolName),
                    "gen_ai.tool.call.arguments": argsString,
                  },
                },
                async (toolSpan) => {
                  try {
                    const result = await toolSession.executeTool(toolName, rawArgs);
                    const sentryError = result && result._sentryError;
                    const publicResult = { ...result };
                    delete publicResult._sentryError;

                    const serialized = JSON.stringify(publicResult);
                    toolSpan.setAttribute("gen_ai.tool.call.result", serialized);

                    if (sentryError) {
                      totals.toolErrors += 1;
                      toolSpan.setStatus({ code: 2, message: "internal_error" });
                      toolSpan.setAttribute("error.type", sentryError.type);
                    }

                    return { ok: !sentryError, result: publicResult, serialized };
                  } catch (err) {
                    totals.toolErrors += 1;
                    const errType = err instanceof Error ? err.name : "Error";
                    const errPayload = { error: err.message, error_type: errType };
                    const serialized = JSON.stringify(errPayload);
                    toolSpan.setAttribute("gen_ai.tool.call.result", serialized);
                    toolSpan.setStatus({ code: 2, message: "internal_error" });
                    toolSpan.setAttribute("error.type", errType);
                    return { ok: false, result: errPayload, serialized };
                  }
                }
              );

              totals.toolCalls += 1;
              steps.push({
                step,
                type: "tool_call",
                toolName,
                arguments: argsString,
                ok: toolOutcome.ok,
                result: toolOutcome.result,
              });

              messages.push({
                role: "tool",
                tool_call_id: toolCall.id || `call_${step}_${totals.toolCalls}`,
                name: toolName,
                content: toolOutcome.serialized,
              });

              if (toolName === "report_verdict" && toolOutcome.result?.recorded) {
                verdictSubmitted = true;
                finalAssistantText = `${toolOutcome.result.verdict}: ${toolOutcome.result.reason}`;
              }
            }

            if (verdictSubmitted) {
              stopReason = "verdict_reported";
              break;
            }
          }

          const audit = toolSession.getAudit();
          const durationMs = Date.now() - startedAt;
          const reportedVerdict = audit.reportedVerdict || "NO_VERDICT";
          const phantomSupport =
            reportedVerdict === "SUPPORTED" && !audit.findQuoteVerified;
          const unreadPageVerdict =
            (reportedVerdict === "SUPPORTED" || reportedVerdict === "NOT_SUPPORTED") &&
            !audit.lastPageFullyRead;
          const verdictCorrect =
            expectedVerdict != null ? reportedVerdict === expectedVerdict : null;

          // Avoid "token" in custom attribute names: Sentry server-side scrubbing masks them.
          agentSpan.setAttributes({
            "gen_ai.output.messages": JSON.stringify([
              {
                role: "assistant",
                parts: [{ type: "text", content: finalAssistantText || reportedVerdict }],
              },
            ]),
            "gen_ai.usage.input_tokens": totals.inputTokens,
            "gen_ai.usage.output_tokens": totals.outputTokens,
            "gen_ai.usage.total_tokens": totals.totalTokens,
            "evidence.reported_verdict": reportedVerdict,
            "evidence.stop_reason": stopReason,
            "evidence.fetch_http_status": audit.lastFetchStatus ?? -1,
            "evidence.raw_html_chars": audit.lastRawHtmlChars ?? 0,
            "evidence.full_text_chars": audit.lastFullTextChars ?? 0,
            "evidence.page_truncated": Boolean(audit.lastPageTruncated),
            "evidence.page_fully_read": Boolean(audit.lastPageFullyRead),
            "evidence.unread_page_verdict": unreadPageVerdict,
            "evidence.quote_tool_calls": audit.findQuoteCalls,
            "evidence.quote_tool_verified": audit.findQuoteVerified,
            "evidence.phantom_support": phantomSupport,
            "evidence.model_calls": totals.modelCalls,
            "evidence.tool_calls": totals.toolCalls,
            "evidence.tool_errors": totals.toolErrors,
            ...(verdictCorrect !== null
              ? { "evidence.verdict_correct": verdictCorrect }
              : {}),
          });

          return {
            caseId,
            category,
            round,
            conversationId: convId,
            traceId,
            expectedVerdict,
            reportedVerdict,
            verdictCorrect,
            phantomSupport,
            unreadPageVerdict,
            contextOverflow,
            ...(errorMessage ? { errorMessage: errorMessage.slice(0, 400) } : {}),
            stopReason,
            durationMs,
            usage: {
              inputTokens: totals.inputTokens,
              outputTokens: totals.outputTokens,
              totalTokens: totals.totalTokens,
            },
            counts: {
              modelCalls: totals.modelCalls,
              toolCalls: totals.toolCalls,
              toolErrors: totals.toolErrors,
            },
            audit,
            steps,
          };
        }
      )
  );
}
