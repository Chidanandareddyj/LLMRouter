// Bridges the internal OpenAI-chat pipeline to Bedrock's Responses API
// (required for xai Grok models, which only serve /v1/responses on mantle).

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: Array<{ id: string; type?: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

interface ChatRequestBody {
  model: string;
  messages: ChatMessage[];
  tools?: Array<{ type: "function"; function: { name: string; description?: string; parameters?: unknown } }>;
  max_tokens?: number;
  temperature?: number;
}

/** Internal chat payload -> Responses API request (streaming forced). */
export function translateChatToResponsesRequest(chat: ChatRequestBody): Record<string, unknown> {
  const input: Array<Record<string, unknown>> = [];
  const instructions: string[] = [];

  for (const msg of chat.messages) {
    switch (msg.role) {
      case "system":
        if (msg.content) instructions.push(msg.content);
        break;
      case "user":
        input.push({ type: "message", role: "user", content: [{ type: "input_text", text: msg.content ?? "" }] });
        break;
      case "assistant": {
        if (msg.content) {
          input.push({
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: msg.content }],
          });
        }
        for (const tc of msg.tool_calls ?? []) {
          input.push({
            type: "function_call",
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments || "{}",
          });
        }
        break;
      }
      case "tool":
        input.push({ type: "function_call_output", call_id: msg.tool_call_id ?? "", output: msg.content ?? "" });
        break;
    }
  }

  const out: Record<string, unknown> = { model: chat.model, input, stream: true };
  if (instructions.length) out.instructions = instructions.join("\n\n");
  if (chat.max_tokens != null) out.max_output_tokens = chat.max_tokens;
  if (chat.temperature != null) out.temperature = chat.temperature;
  if (chat.tools?.length) {
    out.tools = chat.tools.map((t) => ({
      type: "function",
      name: t.function.name,
      description: t.function.description ?? "",
      parameters: t.function.parameters ?? { type: "object", properties: {} },
    }));
    out.tool_choice = "auto";
  }
  return out;
}

// ---------------------------------------------------------------------------
// Responses SSE events -> synthetic OpenAI chat chunks
// ---------------------------------------------------------------------------

export class ResponsesToChatChunks {
  private started = false;
  private finished = false;
  private sawCompleted = false;
  private toolItems = new Map<string, { index: number; callId: string; name: string }>();
  private nextToolIndex = 0;
  private sawToolCall = false;
  private readonly requestedModel: string;

  constructor(requestedModel: string) {
    this.requestedModel = requestedModel;
  }

  /** True once response.completed has been seen (stream may stay open upstream). */
  isCompleted(): boolean {
    return this.sawCompleted;
  }

  /** Feed one SSE data payload (JSON string). Returns chat-chunk JSON strings. */
  ingest(data: string): string[] {
    const chunks: string[] = [];
    let ev: Record<string, any>;
    try {
      ev = JSON.parse(data);
    } catch {
      return chunks;
    }
    // some deployments omit "type" but nest the payload under response.*
    let type: string = ev.type ?? "";
    if (!type && ev.response && !ev.delta) type = "response.created";

    switch (type) {
      case "response.created":
      case "response.in_progress": {
        if (!this.started) {
          this.started = true;
          chunks.push(this.chunk({ delta: { role: "assistant", content: "" } }));
        }
        break;
      }
      case "response.output_item.added": {
        const item = ev.item;
        if (item?.type === "function_call") {
          this.toolItems.set(item.id, {
            index: this.nextToolIndex,
            callId: item.call_id ?? `call_${this.nextToolIndex}`,
            name: item.name ?? "",
          });
          this.nextToolIndex++;
        }
        break;
      }
      case "response.output_text.delta": {
        if (ev.delta) chunks.push(this.chunk({ delta: { content: ev.delta } }));
        break;
      }
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta": {
        if (ev.delta) chunks.push(this.chunk({ delta: { reasoning: ev.delta } }));
        break;
      }
      case "response.function_call_arguments.delta":
      case "response.function_call_arguments_delta": {
        const info = this.toolItems.get(ev.item_id);
        if (!info) break;
        this.sawToolCall = true;
        const tc: Record<string, unknown> = {
          index: info.index,
          id: info.callId,
          type: "function",
          function: { name: info.name, arguments: ev.delta ?? "" },
        };
        chunks.push(this.chunk({ delta: { tool_calls: [tc] }, finish_reason: null }));
        break;
      }
      case "response.completed": {
        this.finished = true;
        this.sawCompleted = true;
        const usage = ev.response?.usage;
        chunks.push(
          this.chunk({
            delta: {},
            finish_reason: this.sawToolCall ? "tool_calls" : "stop",
          }),
        );
        if (usage) {
          chunks.push(
            JSON.stringify({
              id: this.id(),
              object: "chat.completion.chunk",
              choices: [],
              usage: {
                prompt_tokens: usage.input_tokens ?? 0,
                completion_tokens: usage.output_tokens ?? 0,
              },
            }),
          );
        }
        break;
      }
      case "response.failed":
      case "error": {
        const msg = ev.response?.error?.message ?? ev.error?.message ?? "upstream responses error";
        throw new Error(msg);
      }
      default:
        break;
    }
    return chunks;
  }

  /** If upstream closed without response.completed, synthesize a finish. */
  end(): string[] {
    if (this.finished) return [];
    this.finished = true;
    return [
      this.chunk({
        delta: {},
        finish_reason: this.sawToolCall ? "tool_calls" : "stop",
      }),
    ];
  }

  private chunk(inner: Record<string, unknown>): string {
    return JSON.stringify({
      id: this.id(),
      object: "chat.completion.chunk",
      model: this.requestedModel,
      choices: [{ index: 0, delta: {}, finish_reason: null, ...inner }],
    });
  }

  private id(): string {
    return `chatcmpl-br-${Math.random().toString(36).slice(2, 10)}`;
  }
}
