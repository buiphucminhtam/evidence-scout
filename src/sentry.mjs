import * as Sentry from "@sentry/node";

let initialized = false;

export function initSentry({
  dsn = process.env.SENTRY_DSN || "",
  environment = process.env.SENTRY_ENVIRONMENT || "development",
  release = "evidence-scout@1.0.0",
  transport = undefined,
  beforeSendSpan = undefined,
} = {}) {
  if (initialized) {
    return { enabled: Boolean(dsn) };
  }
  if (!dsn) {
    return { enabled: false };
  }

  const options = {
    dsn,
    environment,
    release,
    tracesSampleRate: 1.0,
    sendDefaultPii: false,
    dataCollection: {
      genAI: {
        inputs: true,
        outputs: true,
      },
    },
  };

  if (transport) {
    options.transport = transport;
  }
  if (beforeSendSpan) {
    options.beforeSendSpan = beforeSendSpan;
  }

  Sentry.init(options);
  initialized = true;
  return { enabled: true };
}

export async function flushSentry(timeoutMs = 5000) {
  if (!initialized) {
    return true;
  }
  return Sentry.flush(timeoutMs);
}

export async function closeSentry(timeoutMs = 5000) {
  if (!initialized) {
    return true;
  }
  const ok = await Sentry.close(timeoutMs);
  initialized = false;
  return ok;
}

export function runWithConversation(conversationId, user, fn) {
  return Sentry.withIsolationScope(() => {
    if (user) {
      Sentry.setUser(user);
    }
    if (conversationId && typeof Sentry.setConversationId === "function") {
      Sentry.setConversationId(conversationId);
    }
    return fn();
  });
}

// Convert OpenAI-format chat history into OTEL {role, parts} array without system messages.
// Sentry Conversations derives titles from the first role="user" entry.
export function toOtelMessages(messages) {
  const out = [];
  for (const msg of messages) {
    if (!msg || msg.role === "system") {
      continue;
    }
    if (msg.role === "user") {
      out.push({
        role: "user",
        parts: [{ type: "text", content: String(msg.content ?? "") }],
      });
      continue;
    }
    if (msg.role === "assistant") {
      const parts = [];
      if (msg.reasoning_content) {
        parts.push({ type: "reasoning", content: String(msg.reasoning_content) });
      }
      if (msg.content) {
        parts.push({ type: "text", content: String(msg.content) });
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          let parsedArgs = tc.function?.arguments ?? "";
          if (typeof parsedArgs === "string") {
            try {
              parsedArgs = JSON.parse(parsedArgs);
            } catch {
              // Keep raw string when model emits malformed JSON arguments.
            }
          }
          parts.push({
            type: "tool_call",
            id: tc.id || "call_unknown",
            name: tc.function?.name || "unknown",
            arguments: parsedArgs,
          });
        }
      }
      out.push({ role: "assistant", parts });
      continue;
    }
    if (msg.role === "tool") {
      out.push({
        role: "tool",
        parts: [
          {
            type: "tool_call_response",
            id: msg.tool_call_id || "call_unknown",
            name: msg.name || "unknown",
            content: String(msg.content ?? ""),
          },
        ],
      });
    }
  }
  return out;
}

export { Sentry };
