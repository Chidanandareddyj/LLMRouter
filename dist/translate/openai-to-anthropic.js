// Translates OpenAI Chat Completions responses/SSE streams into Anthropic Messages format.
function mapFinishReason(fr) {
    switch (fr) {
        case "stop":
            return "end_turn";
        case "length":
            return "max_tokens";
        case "tool_calls":
        case "function_call":
            return "tool_use";
        default:
            return fr ? "end_turn" : "null";
    }
}
export function translateResponseToAnthropic(body, requestedModel) {
    const choice = body.choices?.[0];
    const msg = choice?.message;
    const content = [];
    const reasoning = msg?.reasoning ?? msg?.reasoning_content;
    if (reasoning) {
        content.push({ type: "thinking", thinking: reasoning, signature: "" });
    }
    if (msg?.content) {
        content.push({ type: "text", text: msg.content });
    }
    for (const tc of msg?.tool_calls ?? []) {
        let input = {};
        try {
            input = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        }
        catch {
            input = { _raw: tc.function?.arguments ?? "" };
        }
        content.push({
            type: "tool_use",
            id: tc.id ?? `toolu_${Math.random().toString(36).slice(2)}`,
            name: tc.function?.name ?? "",
            input,
        });
    }
    const reasoningTokens = body.usage?.completion_tokens_details?.reasoning_tokens ?? 0;
    return {
        id: body.id ?? `msg_${Math.random().toString(36).slice(2)}`,
        type: "message",
        role: "assistant",
        model: requestedModel,
        content,
        stop_reason: mapFinishReason(choice?.finish_reason),
        stop_sequence: null,
        usage: {
            input_tokens: body.usage?.prompt_tokens ?? 0,
            output_tokens: (body.usage?.completion_tokens ?? 0) + reasoningTokens,
        },
    };
}
export class StreamTranslator {
    blockState = { kind: "closed" };
    nextBlockIndex = 0;
    toolBlocks = new Map(); // openai tool idx -> block idx
    started = false;
    finished = false;
    outputTokens = 0;
    inputTokens = 0;
    requestedModel;
    messageId;
    constructor(requestedModel) {
        this.requestedModel = requestedModel;
        this.messageId = `msg_${Math.random().toString(36).slice(2)}`;
    }
    /** Returns an array of SSE-encoded strings to write to the client. */
    ingestChunk(data) {
        const events = [];
        if (!this.started) {
            this.started = true;
            events.push(this.sse("message_start", {
                type: "message_start",
                message: {
                    id: this.messageId,
                    type: "message",
                    role: "assistant",
                    model: this.requestedModel,
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: { input_tokens: 0, output_tokens: 0 },
                },
            }));
            events.push(this.sse("ping", { type: "ping" }));
        }
        let chunk;
        try {
            chunk = JSON.parse(data);
        }
        catch {
            return events;
        }
        if (chunk.usage) {
            this.inputTokens = chunk.usage.prompt_tokens ?? this.inputTokens;
            this.outputTokens = chunk.usage.completion_tokens ?? this.outputTokens;
        }
        const choice = chunk.choices?.[0];
        if (!choice)
            return events;
        const delta = choice.delta;
        if (delta) {
            const reasoning = delta.reasoning ?? delta.reasoning_content;
            if (reasoning) {
                this.ensureThinking(events);
                if (this.blockState.kind === "thinking") {
                    events.push(this.sse("content_block_delta", {
                        type: "content_block_delta",
                        index: this.blockState.index,
                        delta: { type: "thinking_delta", thinking: reasoning },
                    }));
                }
            }
            if (delta.content) {
                this.ensureText(events);
                if (this.blockState.kind === "text") {
                    events.push(this.sse("content_block_delta", {
                        type: "content_block_delta",
                        index: this.blockState.index,
                        delta: { type: "text_delta", text: delta.content },
                    }));
                }
            }
            for (const tc of delta.tool_calls ?? []) {
                const oaiIdx = tc.index ?? 0;
                if (!this.toolBlocks.has(oaiIdx)) {
                    // close whatever is open, then open a tool_use block
                    this.closeCurrentBlock(events);
                    const idx = this.nextBlockIndex++;
                    const id = tc.id ?? `toolu_${Math.random().toString(36).slice(2)}`;
                    const name = tc.function?.name ?? "";
                    this.toolBlocks.set(oaiIdx, idx);
                    this.blockState = { kind: "tool", index: idx, openaiIndex: oaiIdx, id, name };
                    events.push(this.sse("content_block_start", {
                        type: "content_block_start",
                        index: idx,
                        content_block: { type: "tool_use", id, name, input: {} },
                    }));
                }
                const args = tc.function?.arguments;
                if (args && this.blockState.kind === "tool" && this.blockState.openaiIndex === oaiIdx) {
                    events.push(this.sse("content_block_delta", {
                        type: "content_block_delta",
                        index: this.blockState.index,
                        delta: { type: "input_json_delta", partial_json: args },
                    }));
                }
            }
        }
        if (choice.finish_reason && !this.finished) {
            this.finished = true;
            this.closeCurrentBlock(events);
            events.push(this.sse("message_delta", {
                type: "message_delta",
                delta: { stop_reason: mapFinishReason(choice.finish_reason), stop_sequence: null },
                usage: { output_tokens: this.outputTokens },
            }));
        }
        return events;
    }
    /** Flush trailing events when upstream closes without a finish_reason. */
    end() {
        const events = [];
        if (!this.started) {
            // upstream produced nothing; emit an empty text message so client doesn't hang
            return [
                this.sse("message_start", {
                    type: "message_start",
                    message: {
                        id: this.messageId,
                        type: "message",
                        role: "assistant",
                        model: this.requestedModel,
                        content: [],
                        stop_reason: null,
                        stop_sequence: null,
                        usage: { input_tokens: 0, output_tokens: 0 },
                    },
                }),
                this.sse("content_block_start", {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "text", text: "" },
                }),
                this.sse("content_block_stop", { type: "content_block_stop", index: 0 }),
                this.sse("message_delta", {
                    type: "message_delta",
                    delta: { stop_reason: "end_turn", stop_sequence: null },
                    usage: { output_tokens: 0 },
                }),
                this.sse("message_stop", { type: "message_stop" }),
            ];
        }
        if (!this.finished) {
            this.finished = true;
            this.closeCurrentBlock(events);
            events.push(this.sse("message_delta", {
                type: "message_delta",
                delta: { stop_reason: "end_turn", stop_sequence: null },
                usage: { output_tokens: this.outputTokens },
            }));
        }
        events.push(this.sse("message_stop", { type: "message_stop" }));
        return events;
    }
    getUsage() {
        return { input_tokens: this.inputTokens, output_tokens: this.outputTokens };
    }
    ensureThinking(events) {
        if (this.blockState.kind === "thinking")
            return;
        this.closeCurrentBlock(events);
        const idx = this.nextBlockIndex++;
        this.blockState = { kind: "thinking", index: idx };
        events.push(this.sse("content_block_start", {
            type: "content_block_start",
            index: idx,
            content_block: { type: "thinking", thinking: "", signature: "" },
        }));
    }
    ensureText(events) {
        if (this.blockState.kind === "text")
            return;
        this.closeCurrentBlock(events);
        const idx = this.nextBlockIndex++;
        this.blockState = { kind: "text", index: idx };
        events.push(this.sse("content_block_start", {
            type: "content_block_start",
            index: idx,
            content_block: { type: "text", text: "" },
        }));
    }
    closeCurrentBlock(events) {
        if (this.blockState.kind === "closed")
            return;
        const idx = this.blockState.index;
        this.blockState = { kind: "closed" };
        events.push(this.sse("content_block_stop", {
            type: "content_block_stop",
            index: idx,
        }));
    }
    sse(event, data) {
        return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    }
}
