/**
 * 登录后回跳路径的校验（纯函数，便于单测）。
 *
 * 门户只会把用户送回自己的路径：
 *   - /i/<实例 id>/  pi-web 实例
 *   - /a/<应用 id>/  通过门户反向代理的外部应用
 * 其它（外部 URL、协议相对地址、javascript: 等）一律丢弃，避免开放重定向。
 */
export function loginNextPath(search) {
	let raw = "";
	try {
		raw = new URLSearchParams(search || "").get("next") || "";
	} catch {
		return "";
	}
	if (!/^\/(?:i|a)\//.test(raw)) return "";
	if (raw.startsWith("//")) return "";
	return raw;
}
