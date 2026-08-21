// Translates Anthropic Messages API requests into OpenAI Chat Completions requests.
export function translateRequestToOpenAI(req) {
    const outMessages = [];
    const sys = normalizeSystem(req.system);
    if (sys)
        outMessages.push({ role: "system", content: sys });
    for (const msg of req.messages) {
        const blocks = typeof msg.content === "string"
            ? [{ type: "text", text: msg.content }]
            : msg.content;
        if (msg.role === "user") {
            const parts = translateUserBlocks(blocks);
            // A user turn may contain both text and tool_result blocks; OpenAI needs
            // tool_result as separate role:"tool" messages. Emit them in order.
            for (const piece of parts) {
                outMessages.push(piece);
            }
        }
        else {
            outMessages.push(translateAssistantBlocks(blocks));
        }
    }
    const out = {
        model: req.model,
        messages: outMessages,
    };
    if (req.max_tokens != null)
        out.max_tokens = req.max_tokens;
    if (req.temperature != null)
        out.temperature = req.temperature;
    if (req.top_p != null)
        out.top_p = req.top_p;
    if (req.stop_sequences?.length)
        out.stop = req.stop_sequences;
    if (req.stream)
        out.stream = true;
    if (req.tools?.length) {
        out.tools = req.tools.map((t) => ({
            type: "function",
            function: {
                name: t.name,
                description: t.description ?? "",
                parameters: t.input_schema ?? { type: "object", properties: {} },
            },
        }));
        const tc = req.tool_choice?.type;
        if (tc === "any")
            out.tool_choice = "required";
        else if (tc === "tool" && req.tool_choice?.name)
            out.tool_choice = { type: "function", function: { name: req.tool_choice.name } };
        else
            out.tool_choice = "auto";
    }
    return out;
}
function normalizeSystem(system) {
    if (!system)
        return null;
    if (typeof system === "string")
        return system;
    const texts = system
        .filter((b) => b.type === "text" && b.text)
        .map((b) => b.text);
    return texts.length ? texts.join("\n\n") : null;
}
function translateUserBlocks(blocks) {
    const result = [];
    const contentParts = [];
    const flushText = () => {
        if (contentParts.length) {
            result.push({ role: "user", content: contentParts.splice(0) });
        }
    };
    for (const block of blocks) {
        switch (block.type) {
            case "text":
                contentParts.push({ type: "text", text: block.text ?? "" });
                break;
            case "image": {
                const src = block.source;
                if (src?.type === "base64") {
                    contentParts.push({
                        type: "image_url",
                        image_url: { url: `data:${src.media_type};base64,${src.data}` },
                    });
                }
                else if (src?.type === "url") {
                    contentParts.push({
                        type: "image_url",
                        image_url: { url: src.url },
                    });
                }
                break;
            }
            case "document":
                // PDFs etc.: pass text portion if present, otherwise skip.
                break;
            case "tool_result": {
                flushText();
                result.push({
                    role: "tool",
                    tool_call_id: block.tool_use_id ?? "",
                    content: stringifyToolResult(block.content),
                });
                break;
            }
            case "thinking":
                // client-side context; not sent upstream
                break;
            default:
                if (typeof block.text === "string") {
                    contentParts.push({ type: "text", text: block.text });
                }
        }
    }
    flushText();
    return result;
}
function stringifyToolResult(content) {
    if (content == null)
        return "";
    if (typeof content === "string")
        return content;
    if (Array.isArray(content)) {
        return content
            .map((b) => {
            const blk = b;
            if (blk.type === "text")
                return blk.text ?? "";
            if (blk.type === "image")
                return "[image attached]";
            return JSON.stringify(blk);
        })
            .join("\n");
    }
    return JSON.stringify(content);
}
function translateAssistantBlocks(blocks) {
    let text = "";
    const toolCalls = [];
    for (const block of blocks) {
        switch (block.type) {
            case "text":
                text += (text ? "\n\n" : "") + (block.text ?? "");
                break;
            case "thinking":
                // reasoning history is not replayed upstream
                break;
            case "tool_use":
                toolCalls.push({
                    id: block.id ?? `call_${Math.random().toString(36).slice(2)}`,
                    type: "function",
                    function: {
                        name: block.name ?? "",
                        arguments: JSON.stringify(block.input ?? {}),
                    },
                });
                break;
        }
    }
    const msg = { role: "assistant", content: text || null };
    if (toolCalls.length)
        msg.tool_calls = toolCalls;
    return msg;
}
