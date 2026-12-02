/**
 * Rebuild an in-flight assistant message from pi's streaming events.
 *
 * 把一条 assistantMessageEvent 应用到消息上（与 web/app.js 的
 * onMessageUpdate 保持同一套增量规则）。用于给重连的页面重建半截回复。
 */

export function applyAssistantEvent(message, ev) {
	const index = ev.contentIndex ?? 0;
	const blockFor = (type) => {
		let block = message.content[index];
		if (!block || block.type !== type) {
			block =
				type === "text"
					? { type: "text", text: "" }
					: type === "thinking"
						? { type: "thinking", thinking: "" }
						: { type: "toolCall", id: ev.id, name: ev.toolName, arguments: {}, _raw: "" };
			message.content[index] = block;
		}
		return block;
	};

	switch (ev.type) {
		case "text_delta":
			blockFor("text").text += ev.delta || "";
			break;
		case "text_end": {
			const block = blockFor("text");
			if (typeof ev.content === "string") block.text = ev.content;
			break;
		}
		case "thinking_delta":
			blockFor("thinking").thinking += ev.delta || "";
			break;
		case "thinking_end": {
			const block = blockFor("thinking");
			if (typeof ev.content === "string") block.thinking = ev.content;
			block._done = true;
			break;
		}
		case "toolcall_start":
			message.content[index] = { type: "toolCall", id: ev.id, name: ev.toolName, arguments: {}, _raw: "" };
			break;
		case "toolcall_delta": {
			const block = blockFor("toolCall");
			block._raw = (block._raw || "") + (ev.delta || "");
			try {
				block.arguments = JSON.parse(block._raw);
			} catch {
				/* 参数 JSON 还没拼完 */
			}
			break;
		}
		case "toolcall_end":
			if (ev.toolCall) message.content[index] = ev.toolCall;
			break;
		default:
			break;
	}
}
