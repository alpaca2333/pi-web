/**
 * Small, dependency-free Markdown renderer for chat messages.
 * Supports: fenced code, inline code, headings, lists, blockquotes, hr,
 * bold/italic/strikethrough, links and bare URLs, paragraphs and line breaks.
 * All text is HTML-escaped before formatting, so model output cannot inject
 * markup.
 */

const ESCAPE_MAP = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
};

export function escapeHtml(value) {
	return String(value ?? "").replace(/[&<>"']/g, (ch) => ESCAPE_MAP[ch]);
}

function inline(text, inlineCodes) {
	// Escape first: formatting is applied to escaped text so model output can
	// never inject markup.
	let out = escapeHtml(text);
	// bold / italic / strikethrough. Bold first so ** isn't eaten by *.
	out = out.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
	out = out.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
	out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
	out = out.replace(/(^|[^_])_([^_\n]+)_(?!_)/g, "$1<em>$2</em>");
	out = out.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");

	// links [label](href)
	out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, href) => {
		return `<a href="${href}" target="_blank" rel="noreferrer noopener">${label}</a>`;
	});
	// bare URLs
	out = out.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (_m, prefix, href) => {
		return `${prefix}<a href="${href}" target="_blank" rel="noreferrer noopener">${href}</a>`;
	});

	// restore inline code last so its content is not formatted
	out = out.replace(/\u0000IC(\d+)\u0000/g, (_m, index) => {
		const code = inlineCodes[Number(index)] ?? "";
		return `<code>${escapeHtml(code)}</code>`;
	});
	return out;
}

function splitTableRow(line) {
	return line
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split("|")
		.map((cell) => cell.trim());
}

export function renderMarkdown(source) {
	let text = String(source ?? "").replace(/\r\n?/g, "\n");

	const codeBlocks = [];
	text = text.replace(/```([\w+#.-]*)[ \t]*\n([\s\S]*?)```/g, (_m, lang, code) => {
		const index = codeBlocks.length;
		codeBlocks.push({ lang: lang || "", code });
		return `\u0000CB${index}\u0000`;
	});

	const inlineCodes = [];
	text = text.replace(/`([^`\n]+)`/g, (_m, code) => {
		const index = inlineCodes.length;
		inlineCodes.push(code);
		return `\u0000IC${index}\u0000`;
	});

	const lines = text.split("\n");
	const html = [];
	let paragraph = [];
	let listType = null;
	let listItems = [];
	let quoteLines = [];

	const flushParagraph = () => {
		if (!paragraph.length) return;
		html.push(`<p>${paragraph.map((line) => inline(line, inlineCodes)).join("<br>")}</p>`);
		paragraph = [];
	};
	const flushList = () => {
		if (!listItems.length) return;
		const tag = listType === "ol" ? "ol" : "ul";
		html.push(`<${tag}>${listItems.map((item) => `<li>${inline(item, inlineCodes)}</li>`).join("")}</${tag}>`);
		listItems = [];
		listType = null;
	};
	const flushQuote = () => {
		if (!quoteLines.length) return;
		html.push(`<blockquote>${quoteLines.map((line) => inline(line, inlineCodes)).join("<br>")}</blockquote>`);
		quoteLines = [];
	};
	const flushAll = () => {
		flushParagraph();
		flushList();
		flushQuote();
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const codeMatch = line.match(/^\u0000CB(\d+)\u0000$/);
		if (codeMatch) {
			flushAll();
			const block = codeBlocks[Number(codeMatch[1])];
			const lang = block.lang ? `<span class="code-lang">${escapeHtml(block.lang)}</span>` : "<span></span>";
			html.push(
				`<div class="codeblock"><div class="code-head">${lang}` +
					`<button type="button" class="code-copy" data-copy>Copy</button></div>` +
					`<pre><code>${escapeHtml(block.code)}</code></pre></div>`,
			);
			continue;
		}

		const heading = line.match(/^(#{1,6})\s+(.*)$/);
		if (heading) {
			flushAll();
			const level = heading[1].length;
			html.push(`<h${level}>${inline(heading[2], inlineCodes)}</h${level}>`);
			continue;
		}

		if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
			flushAll();
			html.push("<hr>");
			continue;
		}

		// tables (| a | b | with a separator row)
		if (line.trim().startsWith("|") && /^\s*\|?[\s:-]*-[\s|:-]*$/.test(lines[i + 1] || "")) {
			flushAll();
			const header = splitTableRow(line);
			i += 1; // separator
			const rows = [];
			while (i + 1 < lines.length && lines[i + 1].trim().startsWith("|")) {
				i += 1;
				rows.push(splitTableRow(lines[i]));
			}
			const thead = `<thead><tr>${header.map((c) => `<th>${inline(c, inlineCodes)}</th>`).join("")}</tr></thead>`;
			const tbody = `<tbody>${rows
				.map((row) => `<tr>${row.map((c) => `<td>${inline(c, inlineCodes)}</td>`).join("")}</tr>`)
				.join("")}</tbody>`;
			html.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
			continue;
		}

		const quote = line.match(/^\s*>\s?(.*)$/);
		if (quote) {
			flushParagraph();
			flushList();
			quoteLines.push(quote[1]);
			continue;
		}
		flushQuote();

		const listItem = line.match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
		if (listItem) {
			flushParagraph();
			const type = /\d/.test(listItem[1]) ? "ol" : "ul";
			if (listType && listType !== type) flushList();
			listType = type;
			listItems.push(listItem[2]);
			continue;
		}
		flushList();

		if (!line.trim()) {
			flushParagraph();
			continue;
		}
		paragraph.push(line);
	}

	flushAll();
	return html.join("\n");
}

/** Convert a tool result payload's content blocks into display text. */
export function contentToText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (!block || typeof block !== "object") return "";
			if (block.type === "text") return block.text || "";
			if (block.type === "image") return `[image ${block.mimeType || ""}]`;
			return "";
		})
		.filter(Boolean)
		.join("\n\n");
}
