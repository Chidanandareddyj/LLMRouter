// Translates Chat Completions responses/SSE into OpenAI Responses API format (for Codex).
export function translateChatToResponses(body, requestedModel) {
    const choice = body.choices?.[0];
    const msg = choice?.message;
    const output = [];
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
function rand() {
    return Math.random().toString(36).slice(2, 12);
}
export class ResponsesStreamTranslator {
    state = { kind: "idle" };
    nextIndex = 0;
    seq = 0;
    started = false;
    finished = false;
    items = [];
    inputTokens = 0;
    outputTokens = 0;
    responseId = `resp_${rand()}`;
    requestedModel;
    constructor(requestedModel) {
        this.requestedModel = requestedModel;
    }
    ingestChunk(data) {
        const events = [];
        let chunk;
        try {
            chunk = JSON.parse(data);
        }
        catch {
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
        if (!choice)
            return events;
        const delta = choice.delta;
        if (delta?.content) {
            if (this.state.kind !== "message") {
                this.closeItem(events);
                const idx = this.nextIndex++;
                const item = {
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
    end() {
        const events = [];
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
    closeItem(events) {
        switch (this.state.kind) {
            case "idle":
                return;
            case "message": {
                const item = {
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
                const item = {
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
    responseSkeleton(status) {
        return {
            id: this.responseId,
            object: "response",
            created_at: Math.floor(Date.now() / 1000),
            status,
            model: this.requestedModel,
            output: [],
        };
    }
    event(name, data) {
        this.seq += 1;
        return `event: ${name}\ndata: ${JSON.stringify({ ...data, sequence_number: this.seq })}\n\n`;
    }
}
