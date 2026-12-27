const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function resolveModelConfig(overrides = {}) {
  const baseUrl = (overrides.baseUrl ?? process.env.MODEL_BASE_URL ?? "").trim();
  const model = (overrides.model ?? process.env.MODEL_NAME ?? "").trim();
  const provider = (overrides.provider ?? process.env.MODEL_PROVIDER ?? "openai").trim();
  // Never read OPENAI_API_KEY or other paid provider keys from the environment.
  const apiKey = overrides.apiKey ?? process.env.MODEL_API_KEY ?? "local-no-key";
  const allowRemote =
    overrides.allowRemote ?? process.env.ALLOW_REMOTE_MODEL === "1";

  if (!baseUrl) {
    throw new Error("MODEL_BASE_URL is required (e.g. http://127.0.0.1:11434/v1).");
  }
  if (!model) {
    throw new Error("MODEL_NAME is required (e.g. qwen2.5:3b).");
  }

  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid MODEL_BASE_URL: ${baseUrl}`);
  }

  if (!allowRemote && !LOCAL_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `Refusing non-local MODEL_BASE_URL (${parsed.hostname}). Set ALLOW_REMOTE_MODEL=1 only if intentionally using a zero-cost remote endpoint.`
    );
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    model,
    provider,
    apiKey,
    timeoutMs: Number(overrides.timeoutMs ?? process.env.MODEL_TIMEOUT_MS ?? 90000),
  };
}

export async function createChatCompletion({
  config,
  messages,
  tools,
  temperature = 0,
  maxTokens = 512,
}) {
  const endpoint = `${config.baseUrl}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);

  const payload = {
    model: config.model,
    messages,
    tools,
    tool_choice: "auto",
    temperature,
    max_tokens: maxTokens,
  };

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const rawText = await res.text();
    if (!res.ok) {
      const err = new Error(
        `Model API HTTP ${res.status}: ${rawText.slice(0, 300)}`
      );
      err.name = "ModelHttpError";
      err.status = res.status;
      throw err;
    }

    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      const err = new Error("Model API returned non-JSON response body.");
      err.name = "ModelParseError";
      throw err;
    }

    const choice = data.choices?.[0];
    if (!choice || !choice.message) {
      const err = new Error("Model API response missing choices[0].message.");
      err.name = "ModelSchemaError";
      throw err;
    }

    const usage = data.usage || {};
    const inputTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0);
    const outputTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0);
    const totalTokens = Number(usage.total_tokens ?? inputTokens + outputTokens);
    const cachedInputTokens =
      usage.prompt_tokens_details?.cached_tokens != null
        ? Number(usage.prompt_tokens_details.cached_tokens)
        : null;
    const reasoningOutputTokens =
      usage.completion_tokens_details?.reasoning_tokens != null
        ? Number(usage.completion_tokens_details.reasoning_tokens)
        : null;

    return {
      id: data.id || null,
      model: data.model || config.model,
      finishReason: choice.finish_reason || "stop",
      message: {
        role: "assistant",
        content: choice.message.content ?? "",
        reasoning_content: choice.message.reasoning_content ?? null,
        tool_calls: Array.isArray(choice.message.tool_calls)
          ? choice.message.tool_calls
          : [],
      },
      usage: {
        inputTokens,
        outputTokens,
        totalTokens,
        cachedInputTokens,
        reasoningOutputTokens,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}
