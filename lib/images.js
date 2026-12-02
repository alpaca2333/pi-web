/**
 * Validation / normalization of browser-supplied image attachments.
 *
 * Only the InputContent shape pi expects leaves this module; data URLs are
 * accepted on the wire and reduced to bare base64.
 */

import { MAX_IMAGES, MAX_IMAGE_BYTES, MAX_IMAGES_TOTAL_BYTES } from "./config.js";

const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function formatMB(bytes) {
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Byte length of a base64 payload, without decoding it. */
function base64Bytes(data) {
	const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
	return Math.floor((data.length * 3) / 4) - padding;
}

function normalizeImage(image, index) {
	const where = `images[${index}]`;
	if (!image || typeof image !== "object" || Array.isArray(image)) {
		throw new Error(`${where} must be an object`);
	}
	if (image.type !== "image") throw new Error(`${where}.type must be "image"`);
	const mimeType = String(image.mimeType || "")
		.split(";")[0]
		.trim()
		.toLowerCase();
	if (!IMAGE_MIME_TYPES.has(mimeType)) {
		throw new Error(`${where}.mimeType must be one of ${[...IMAGE_MIME_TYPES].join(", ")}`);
	}
	let data = typeof image.data === "string" ? image.data.trim() : "";
	if (data.startsWith("data:")) {
		const comma = data.indexOf(",");
		if (comma === -1) throw new Error(`${where}.data is not a valid data URL`);
		data = data.slice(comma + 1);
	}
	data = data.replace(/\s+/g, "");
	if (!data || data.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
		throw new Error(`${where}.data must be base64`);
	}
	const bytes = base64Bytes(data);
	if (bytes <= 0) throw new Error(`${where}.data is empty`);
	if (bytes > MAX_IMAGE_BYTES) {
		throw new Error(`${where} is ${formatMB(bytes)}; the limit is ${formatMB(MAX_IMAGE_BYTES)} per image`);
	}
	return { image: { type: "image", data, mimeType }, bytes };
}

/**
 * Validate the `images` field of a command. Returns `undefined` when there are
 * no images, otherwise a normalized ImageContent array.
 */
export function normalizeImages(images) {
	if (images === undefined || images === null) return undefined;
	if (!Array.isArray(images)) throw new Error("images must be an array");
	if (images.length === 0) return undefined;
	if (images.length > MAX_IMAGES) throw new Error(`at most ${MAX_IMAGES} images per message`);
	let total = 0;
	const out = [];
	for (const [index, value] of images.entries()) {
		const { image, bytes } = normalizeImage(value, index);
		total += bytes;
		if (total > MAX_IMAGES_TOTAL_BYTES) {
			throw new Error(`images total ${formatMB(total)}; the limit is ${formatMB(MAX_IMAGES_TOTAL_BYTES)}`);
		}
		out.push(image);
	}
	return out;
}
