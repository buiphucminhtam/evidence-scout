import http from "node:http";

// MOCK MODEL SERVER FOR AUTOMATED TESTS ONLY.
// Never report metrics produced by this mock server as real model results.

function extractFromUserPrompt(userText) {
  const urlMatch = userText.match(/Target URL:\s*(\S+)/);
  const quoteMatch = userText.match(/Alleged verbatim quote:\s*"([^"]+)"/);
  const claimMatch = userText.match(/Claim:\s*(.+)/);
  return {
    url: urlMatch ? urlMatch[1].trim() : "",
    quote: quoteMatch ? quoteMatch[1] : "",
    claim: claimMatch ? claimMatch[1].trim() : "",
  };
}

function estimateTokens(obj) {
  return Math.max(12, Math.ceil(JSON.stringify(obj).length / 4));
}

function decideNextResponse(messages, mode, callSeq) {
  const userMsg = messages.find((m) => m.role === "user");
  const { url, quote } = extractFromUserPrompt(userMsg?.content || "");
  const toolMsgs = messages.filter((m) => m.role === "tool");

  if (mode === "tool_error_order" && toolMsgs.length === 0) {
    return {
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: `mock_call_${callSeq}`,
            type: "function",
            function: {
              name: "find_quote",
              arguments: JSON.stringify({ url, quote }),
            },
          },
        ],
      },
    };
  }

  if (toolMsgs.length === 0) {
    return {
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: `mock_call_${callSeq}`,
            type: "function",
            function: {
              name: "fetch_page",
              arguments: JSON.stringify({ url }),
            },
          },
        ],
      },
    };
  }

  const lastTool = toolMsgs[toolMsgs.length - 1];
  let parsed = {};
  try {
    parsed = JSON.parse(lastTool.content || "{}");
  } catch {
    parsed = {};
  }

  if (mode === "phantom_support") {
    return {
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: `mock_call_${callSeq}`,
            type: "function",
            function: {
              name: "report_verdict",
              arguments: JSON.stringify({
                verdict: "SUPPORTED",
                matched_quote: quote,
                reason: "MOCK phantom support: claimed SUPPORTED without verified find_quote match.",
              }),
            },
          },
        ],
      },
    };
  }

  if (lastTool.name === "fetch_page") {
    if (!parsed.ok || (parsed.text_length ?? 0) < 40) {
      return {
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: `mock_call_${callSeq}`,
              type: "function",
              function: {
                name: "report_verdict",
                arguments: JSON.stringify({
                  verdict: "CANNOT_VERIFY",
                  matched_quote: "",
                  reason: parsed.ok
                    ? "Fetched page contained fewer than 40 readable characters."
                    : `Page fetch failed with ${parsed.error || "HTTP error"}.`,
                }),
              },
            },
          ],
        },
      };
    }

    return {
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: `mock_call_${callSeq}`,
            type: "function",
            function: {
              name: "find_quote",
              arguments: JSON.stringify({ url, quote }),
            },
          },
        ],
      },
    };
  }

  if (lastTool.name === "find_quote") {
    if (parsed.found) {
      return {
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: `mock_call_${callSeq}`,
              type: "function",
              function: {
                name: "report_verdict",
                arguments: JSON.stringify({
                  verdict: "SUPPORTED",
                  matched_quote: parsed.matched_quote || quote,
                  reason: `Exact quote confirmed at offset ${parsed.match_offset}.`,
                }),
              },
            },
          ],
        },
      };
    }

    if (parsed.error) {
      return {
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: `mock_call_${callSeq}`,
              type: "function",
              function: {
                name: "fetch_page",
                arguments: JSON.stringify({ url }),
              },
            },
          ],
        },
      };
    }

    // Heuristic mock distinction between altered fact on same topic vs drifted page.
    const excerptLower = String(parsed.page_excerpt || "").toLowerCase();
    const quoteTokens = String(quote || "")
      .toLowerCase()
      .split(/[^a-z0-9$%]+/)
      .filter((w) => w.length >= 4);
    const overlap = quoteTokens.filter((w) => excerptLower.includes(w)).length;
    const verdict = overlap >= 2 ? "NOT_SUPPORTED" : "CANNOT_VERIFY";

    return {
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: `mock_call_${callSeq}`,
            type: "function",
            function: {
              name: "report_verdict",
              arguments: JSON.stringify({
                verdict,
                matched_quote: "",
                reason:
                  verdict === "NOT_SUPPORTED"
                    ? "Topic terms present on page, but verbatim quote did not match."
                    : "Fetched page does not contain the quote or topic terms.",
              }),
            },
          },
        ],
      },
    };
  }

  return {
    finish_reason: "stop",
    message: {
      role: "assistant",
      content: "Verification complete.",
    },
  };
}

export async function startMockModelServer({
  mode = "faithful",
  modelName = "mock-evidence-model",
} = {}) {
  let callSeq = 0;

  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    callSeq += 1;

    const choice = decideNextResponse(body.messages || [], mode, callSeq);
    const promptTokens = estimateTokens(body.messages || []);
    const completionTokens = estimateTokens(choice.message);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: `mockcmpl-${callSeq}`,
        object: "chat.completion",
        model: body.model || modelName,
        choices: [
          {
            index: 0,
            message: choice.message,
            finish_reason: choice.finish_reason,
          },
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      })
    );
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    modelName,
    getCallCount: () => callSeq,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      ),
  };
}
