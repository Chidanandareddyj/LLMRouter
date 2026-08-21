// Translates Chat Completions responses/SSE into OpenAI Responses API format (for Codex).

interface OpenAIToolCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface ChatChunk {
  id?: string;
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: OpenAIToolCall[];
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  } | null;
}

export interface ResponsesOutputItem {
  type: "message" | "function_call";
  id: string;
  role?: string;
  status?: string;
  content?: Array<{ type: string; text: string }>;
  call_id?: string;
  name?: string;
  arguments?: string;
}

export function translateChatToResponses(
  body: ChatChunk,
  requestedModel: string,
): Record<string, unknown> {
  const choice = body.choices?.[0];
  const msg = (choice as unknown as {
    message?: { content?: string | null; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> };
  })?.message;
  const output: ResponsesOutputItem[] = [];
  const msgId = `msg_${rand()}`;

  if (msg?.content) {
    output.push({
      type: "message",
      id: msgId,
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: msg.content }],
    });
  }
  for (const tc of msg?.tool_calls ?? []) {
    output.push({
      type: "function_call",
      id: `fc_${rand()}`,
      call_id: tc.id ?? `call_${rand()}`,
      name: tc.function?.name ?? "",
      arguments: tc.function?.arguments ?? "{}",
      status: "completed",
    });
  }

  return {
    id: `resp_${rand()}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model: requestedModel,
    output,
    usage: {
      input_tokens: body.usage?.prompt_tokens ?? 0,
      output_tokens: body.usage?.completion_tokens ?? 0,
      total_tokens: (body.usage?.prompt_tokens ?? 0) + (body.usage?.completion_tokens ?? 0),
    },
  };
}

function rand(): string {
  return Math.random().toString(36).slice(2, 12);
}

// ---------------------------------------------------------------------------
// Streaming: chat chunks -> Responses API SSE events
// ---------------------------------------------------------------------------

type ItemState =
  | { kind: "idle" }
  | { kind: "message"; index: number; id: string; text: string }
  | { kind: "function_call"; index: number; id: string; callId: string; name: string; args: string };

export class ResponsesStreamTranslator {
  private state: ItemState = { kind: "idle" };
  private nextIndex = 0;
  private seq = 0;
  private started = false;
  private finished = false;
  private readonly items: ResponsesOutputItem[] = [];
  private inputTokens = 0;
  private outputTokens = 0;
  private readonly responseId = `resp_${rand()}`;
  private readonly requestedModel: string;

  constructor(requestedModel: string) {
    this.requestedModel = requestedModel;
  }

  ingestChunk(data: string): string[] {
    const events: string[] = [];
    let chunk: ChatChunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      return events;
    }

    if (!this.started) {
      this.started = true;
      events.push(this.event("response.created", {
        type: "response.created",
        response: this.responseSkeleton("in_progress"),
      }));
    }

    if (chunk.usage) {
      this.inputTokens = chunk.usage.prompt_tokens ?? this.inputTokens;
      this.outputTokens = chunk.usage.completion_tokens ?? this.outputTokens;
    }

    const choice = chunk.choices?.[0];
    if (!choice) return events;
    const delta = choice.delta;

    if (delta?.content) {
      if (this.state.kind !== "message") {
        this.closeItem(events);
        const idx = this.nextIndex++;
        const item: ResponsesOutputItem = {
          type: "message", id: `msg_${rand()}`, role: "assistant", status: "in_progress", content: [],
        };
        this.state = { kind: "message", index: idx, id: item.id, text: "" };
        events.push(this.event("response.output_item.added", {
          type: "response.output_item.added", output_index: idx, item,
        }));
      }
      if (this.state.kind === "message") {
        this.state.text += delta.content;
        events.push(this.event("response.output_text.delta", {
          type: "response.output_text.delta",
          item_id: this.state.id,
          output_index: this.state.index,
          delta: delta.content,
        }));
      }
    }

    for (const tc of delta?.tool_calls ?? []) {
      if (this.state.kind !== "function_call") {
        this.closeItem(events);
        const idx = this.nextIndex++;
        const callId = tc.id ?? `call_${rand()}`;
        const name = tc.function?.name ?? "";
        this.state = { kind: "function_call", index: idx, id: `fc_${rand()}`, callId, name, args: "" };
        events.push(this.event("response.output_item.added", {
          type: "response.output_item.added",
          output_index: idx,
          item: { type: "function_call", id: this.state.id, call_id: callId, name, arguments: "", status: "in_progress" },
        }));
      }
      if (this.state.kind === "function_call" && tc.function?.arguments) {
        this.state.args += tc.function.arguments;
        events.push(this.event("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          item_id: this.state.id,
          output_index: this.state.index,
          delta: tc.function.arguments,
        }));
      }
    }

    if (choice.finish_reason && !this.finished) {
      this.finished = true;
      this.closeItem(events);
    }

    return events;
  }

  end(): string[] {
    const events: string[] = [];
    if (!this.started) {
      events.push(this.event("response.created", {
        type: "response.created",
        response: this.responseSkeleton("in_progress"),
      }));
    }
    this.closeItem(events);
    events.push(this.event("response.completed", {
      type: "response.completed",
      response: {
        ...this.responseSkeleton("completed"),
        output: this.items,
        usage: {
          input_tokens: this.inputTokens,
          output_tokens: this.outputTokens,
          total_tokens: this.inputTokens + this.outputTokens,
        },
      },
    }));
    return events;
  }

  private closeItem(events: string[]): void {
    switch (this.state.kind) {
      case "idle":
        return;
      case "message": {
        const item: ResponsesOutputItem = {
          type: "message",
          id: this.state.id,
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: this.state.text }],
        };
        this.items.push(item);
        events.push(this.event("response.output_item.done", {
          type: "response.output_item.done", output_index: this.state.index, item,
        }));
        break;
      }
      case "function_call": {
        const item: ResponsesOutputItem = {
          type: "function_call",
          id: this.state.id,
          call_id: this.state.callId,
          name: this.state.name,
          arguments: this.state.args || "{}",
          status: "completed",
        };
        this.items.push(item);
        events.push(this.event("response.output_item.done", {
          type: "response.output_item.done", output_index: this.state.index, item,
        }));
        break;
      }
    }
    this.state = { kind: "idle" };
  }

  private responseSkeleton(status: string): Record<string, unknown> {
    return {
      id: this.responseId,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status,
      model: this.requestedModel,
      output: [],
    };
  }

  private event(name: string, data: Record<string, unknown>): string {
    this.seq += 1;
    return `event: ${name}\ndata: ${JSON.stringify({ ...data, sequence_number: this.seq })}\n\n`;
  }
}
