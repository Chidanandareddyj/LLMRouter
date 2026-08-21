// Translates OpenAI Responses API requests into Chat Completions requests.
function contentToText(content) {
    if (typeof content === "string")
        return content;
    if (Array.isArray(content)) {
        return content
            .map((part) => {
            const p = part;
            if (typeof p === "string")
                return p;
            if (p.text != null)
                return p.text;
            return "";
        })
            .join("");
    }
    return content == null ? "" : String(content);
}
export function translateResponsesToChat(req) {
    const messages = [];
    if (req.instructions) {
        messages.push({ role: "system", content: req.instructions });
    }
    const inputItems = typeof req.input === "string"
        ? [{ type: "message", role: "user", content: req.input }]
        : req.input ?? [];
    // Assistant function_calls must be grouped into one assistant message with tool_calls.
    const pendingToolCalls = [];
    const flushToolCalls = () => {
        if (pendingToolCalls.length) {
            messages.push({ role: "assistant", content: null, tool_calls: pendingToolCalls.splice(0) });
        }
    };
    for (const item of inputItems) {
        const type = item.type ?? "message";
        switch (type) {
            case "message": {
                flushToolCalls();
                const role = item.role === "assistant" ? "assistant" : item.role === "system" || item.role === "developer" ? "system" : "user";
                messages.push({ role, content: contentToText(item.content) });
                break;
            }
            case "function_call": {
                pendingToolCalls.push({
                    id: item.call_id ?? `call_${Math.random().toString(36).slice(2)}`,
                    type: "function",
                    function: { name: item.name ?? "", arguments: item.arguments ?? "{}" },
                });
                break;
            }
            case "function_call_output": {
                flushToolCalls();
                messages.push({
                    role: "tool",
                    tool_call_id: item.call_id ?? "",
                    content: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? ""),
                });
                break;
            }
            case "reasoning":
                // not replayed upstream
                break;
            default:
                // unknown item types: try text extraction
                if (item.content != null) {
                    flushToolCalls();
                    messages.push({ role: "user", content: contentToText(item.content) });
                }
        }
    }
    flushToolCalls();
    const out = { model: req.model, messages };
    if (req.max_output_tokens != null)
        out.max_tokens = req.max_output_tokens;
    if (req.temperature != null)
        out.temperature = req.temperature;
    if (req.top_p != null)
        out.top_p = req.top_p;
    if (req.stream)
        out.stream = true;
    if (req.tools?.length) {
        const tools = req.tools
            .filter((t) => t.type === "function")
            .map((t) => ({
            type: "function",
            function: {
                name: t.name,
                description: t.description ?? "",
                parameters: t.parameters ?? { type: "object", properties: {} },
            },
        }));
        if (tools.length) {
            out.tools = tools;
            out.tool_choice = "auto";
        }
    }
    return out;
}
