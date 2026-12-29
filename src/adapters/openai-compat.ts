import type {
  WorkerAdapter,
  WorkerRunCallbacks,
  WorkerRunHandle,
  WorkerRunRequest,
  WorkerRunResult,
} from './registry.js';

/**
 * 轻量 OpenAI 兼容 API 适配器（零第三方依赖，直接用 Node 24 原生 fetch）：
 * 开箱支持 Grok (xAI)、DeepSeek API、OpenRouter 等，特别适合只读审核者 / 提示词优化 / 异构复核。
 */
export class OpenAICompatAdapter implements WorkerAdapter {
  readonly id = 'openai-compat';
  readonly displayName = 'OpenAI 兼容 API (Grok / 异构模型)';
  readonly harness = 'OpenAI 兼容 API';
  readonly executionMode = 'local' as const;
  readonly capabilities = {
    streaming: true,
    resume: false,
    review: true,
    metrics: true,
    thinking: true,
  };

  run(request: WorkerRunRequest, callbacks: WorkerRunCallbacks): WorkerRunHandle {
    const controller = new AbortController();
    const baseUrlEnv = String(
      request.modelConfig.extra?.baseUrlEnv ?? 'OPENAI_BASE_URL',
    );
    const apiKeyEnv = String(
      request.modelConfig.extra?.apiKeyEnv ?? 'OPENAI_API_KEY',
    );
    const baseUrl = (
      process.env[baseUrlEnv] ??
      process.env.OPENAI_BASE_URL ??
      'https://api.x.ai/v1'
    ).replace(/\/+$/, '');
    const apiKey = process.env[apiKeyEnv] ?? process.env.OPENAI_API_KEY;

    const promise = (async (): Promise<WorkerRunResult> => {
      if (!apiKey) {
        const msg = `未配置环境变量 ${apiKeyEnv}，无法调用 ${request.modelConfig.model}`;
        callbacks.onEvent({ kind: 'error', text: msg });
        return { exitCode: 1, error: msg };
      }

      try {
        const body: Record<string, unknown> = {
          model: request.modelConfig.model,
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: 'user', content: request.prompt }],
        };
        if (request.modelConfig.temperature !== undefined) {
          body.temperature = request.modelConfig.temperature;
        }
        if (request.modelConfig.reasoningEffort) {
          body.reasoning_effort = request.modelConfig.reasoningEffort;
        }

        const resp = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (!resp.ok || !resp.body) {
          const text = await resp.text().catch(() => '');
          const msg = `API 请求失败 (${resp.status}): ${text.slice(0, 400)}`;
          callbacks.onEvent({ kind: 'error', text: msg });
          return { exitCode: 1, error: msg };
        }

        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let fullText = '';
        let fullThinking = '';
        let inputTokens = 0;
        let outputTokens = 0;
        let capturedModel: string | undefined;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const raw of lines) {
            const trimmed = raw.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
              const json = JSON.parse(payload) as Record<string, unknown>;
              // v1.1.0：响应体携带真实模型原名时动态回调（绝不翻译或截断）
              if (typeof json.model === 'string') {
                const model = json.model.trim();
                if (model && model !== capturedModel) {
                  capturedModel = model;
                  callbacks.onModel?.(model);
                }
              }
              const choices = json.choices as Array<Record<string, unknown>> | undefined;
              const delta = choices?.[0]?.delta as Record<string, unknown> | undefined;
              if (typeof delta?.reasoning_content === 'string') {
                fullThinking += delta.reasoning_content;
              }
              if (typeof delta?.content === 'string') {
                fullText += delta.content;
              }
              const usage = json.usage as Record<string, unknown> | undefined;
              if (usage) {
                inputTokens = Number(usage.prompt_tokens ?? inputTokens) || inputTokens;
                outputTokens =
                  Number(usage.completion_tokens ?? outputTokens) || outputTokens;
              }
            } catch {
              // ignore malformed chunk
            }
          }
        }

        if (fullThinking.trim()) {
          callbacks.onEvent({ kind: 'thinking', text: fullThinking.trim() });
        }
        if (fullText.trim()) {
          callbacks.onEvent({ kind: 'assistant_msg', text: fullText.trim() });
        }
        const metrics = { inputTokens, outputTokens, steps: 1 };
        callbacks.onMetrics(metrics);

        return {
          exitCode: 0,
          summary: fullText.trim(),
          metrics,
        };
      } catch (err) {
        const msg = controller.signal.aborted
          ? '已中止请求'
          : `OpenAI 兼容 API 调用异常: ${String(err)}`;
        callbacks.onEvent({ kind: 'error', text: msg });
        return { exitCode: controller.signal.aborted ? 130 : 1, error: msg };
      }
    })();

    return {
      promise,
      abort() {
        controller.abort();
      },
    };
  }
}
