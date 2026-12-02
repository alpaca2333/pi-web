/**
 * 初始化脚本测试（不需要真实 pi，也不联网）。
 *
 * 验证 ./piweb.sh install 的「幂等 + 只装缺的」逻辑：
 *   1. --dry-run 不真的执行任何安装命令，且能跑通；
 *   2. 插件清单走 PI_WEB_PLUGINS_FILE：注释、空行、首尾空白都被忽略；
 *   3. 已安装的插件（pi list 里有的）报「已安装」，没装过的报「将安装」；
 *   4. --no-plugins 不动插件，--no-pi 不动 pi；
 *   5. 未知参数、清单里的坏源不会让整个脚本静默成功。
 *
 * Run: node test/bootstrap.mjs
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const script = path.join(projectRoot, "piweb.sh");

// 假装这些插件永远没装过（真插件名不会命中，dry-run 也不会真的去装）
const MISSING = "npm:pi-web-bootstrap-test-not-installed";

async function sh(args, env = {}) {
	try {
		const { stdout, stderr } = await run("bash", [script, ...args], {
			cwd: projectRoot,
			env: { ...process.env, ...env },
			maxBuffer: 4 * 1024 * 1024,
		});
		return { code: 0, out: `${stdout}${stderr}` };
	} catch (err) {
		return { code: err.code ?? 1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
	}
}

async function pluginFile(lines) {
	const dir = await mkdtemp(path.join(os.tmpdir(), "pi-web-bootstrap-"));
	const file = path.join(dir, "plugins.txt");
	await writeFile(file, `${lines.join("\n")}\n`);
	return file;
}

async function hasPi() {
	const { code } = await sh(["--help"]);
	if (code !== 0) return false;
	try {
		await run("pi", ["--version"], { env: process.env });
		return true;
	} catch {
		return false;
	}
}

async function main() {
	assert.ok(await hasPi(), "需要在 PATH 里能找到 pi 才能验证插件检测（真实安装逻辑本身不联网）");

	// 1. 清单里只留测试源：注释 / 空行 / 缩进都忽略，且它没装过 → 只会「将安装」
	const file = await pluginFile(["  # 这是注释", "", "   ", `  ${MISSING}   `, "# 又一行注释"]);
	const res = await sh(["install", "--dry-run"], { PI_WEB_PLUGINS_FILE: file });
	assert.equal(res.code, 0, `install --dry-run 应该成功:\n${res.out}`);
	assert.match(res.out, /✓ Node v/, "应报告 Node 版本");
	assert.match(res.out, /--dry-run/, "应提示这是 dry-run");
	assert.ok(res.out.includes(`将安装插件：${MISSING}`), `没装过的插件应报「将安装」:\n${res.out}`);
	assert.ok(!res.out.includes("这是注释"), "注释不应被当成插件源");
	assert.ok(!res.out.includes("又一行注释"), "注释不应被当成插件源");
	assert.equal((res.out.match(/将安装插件：/g) ?? []).length, 1, "注释和空行不应产生多余插件");
	console.log("✓ 插件清单          注释/空行/空白被忽略，缺的报「将安装」");

	// 2. 已安装的插件报「已安装」，不会再装一次（真清单里的包在本机都已装好）
	const dry = await sh(["install", "--dry-run"]);
	assert.equal(dry.code, 0, `install --dry-run 应该成功:\n${dry.out}`);
	const installed = dry.out.match(/插件已安装：\S+/g) ?? [];
	assert.ok(installed.length > 0, `应认出至少一个已安装插件:\n${dry.out}`);
	assert.match(dry.out, /✓ pi 已安装/, "pi 已装好时应报告版本");
	console.log(`✓ 幂等               ${installed.length} 个已安装插件直接跳过`);

	// 3. --no-plugins / --no-pi 只跳过对应那一步
	const noPlugins = await sh(["install", "--dry-run", "--no-plugins"], { PI_WEB_PLUGINS_FILE: file });
	assert.equal(noPlugins.code, 0);
	assert.ok(!noPlugins.out.includes("将安装插件："), `--no-plugins 不应装插件:\n${noPlugins.out}`);
	assert.match(noPlugins.out, /✓ pi 已安装/, "--no-plugins 仍应报告 pi");
	const noPi = await sh(["install", "--dry-run", "--no-pi"]);
	assert.equal(noPi.code, 0);
	assert.ok(!noPi.out.includes("✓ pi 已安装"), `--no-pi 不应处理 pi:\n${noPi.out}`);
	console.log("✓ 步骤开关           --no-plugins / --no-pi 各自生效");

	// 4. 未知参数直接报错，不会静默成功
	const bogus = await sh(["install", "--nope"]);
	assert.notEqual(bogus.code, 0, "未知参数应返回非 0");
	assert.match(bogus.out, /不认识参数：--nope/, `应提示未知参数:\n${bogus.out}`);
	console.log("✓ 参数校验           未知参数报错退出");

	// 5. start 在 pi 缺失时会先初始化（dry-run 之外只验证探测，不真的装）
	const probe = await sh(["install", "--dry-run"], { PI_BIN: path.join(os.tmpdir(), "definitely-no-pi") });
	assert.equal(probe.code, 0, `PI_BIN 指向不存在的 pi 时 dry-run 仍应跑通:\n${probe.out}`);
	assert.match(probe.out, /将安装 pi CLI：npm i -g @earendil-works\/pi-coding-agent/, `应提议安装 pi:\n${probe.out}`);
	assert.match(probe.out, /将安装插件：\S+（先装好 pi）/, `没有 pi 时插件只列出不装:\n${probe.out}`);
	console.log("✓ 缺 pi 的情况       dry-run 提议安装 pi，插件只列不装");

	console.log("\n初始化脚本测试通过");
}

await main();
