/** Minimal timestamped logger shared by every server module. */

export function log(...parts) {
	const ts = new Date().toISOString().slice(11, 19);
	console.log(`[${ts}]`, ...parts);
}
