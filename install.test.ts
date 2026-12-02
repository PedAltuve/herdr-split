import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, test } from "node:test";

const repo = dirname(fileURLToPath(import.meta.url));
let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "herdr-split-install-"));
	for (const d of [".gentle-shell/agent", ".pi/agent", ".claude"]) mkdirSync(join(home, d), { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(...args: string[]) {
	return runWithPath(`${dirname(process.execPath)}:/usr/bin:/bin`, ...args);
}

function runWithPath(path: string, ...args: string[]) {
	const r = spawnSync("/bin/sh", [join(repo, "install.sh"), ...args], {
		env: { HOME: home, PATH: path },
		encoding: "utf8",
	});
	return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const stubOf = `export { default } from "${repo}/pi/index.ts";\n`;
const bin = () => join(home, ".local/bin/herdr-split");
const stubs = () => [".gentle-shell/agent", ".pi/agent"].map((d) => join(home, d, "extensions/split/index.ts"));
const cmd = () => join(home, ".claude/commands/split.md");
const settings = () => join(home, ".claude/settings.json");
const installLines = () => [`link ${bin()}`, `write ${stubs()[0]}`, `write ${stubs()[1]}`, `link ${cmd()}`, `hooks ${settings()}`];
const readSettings = () => JSON.parse(readFileSync(settings(), "utf8"));
const ours = () => ({ UserPromptSubmit: [{ hooks: [{ type: "command", command: `'${bin()}' watch-hook claude prompt` }] }], Stop: [{ hooks: [{ type: "command", command: `'${bin()}' watch-hook claude stop` }] }] });

test("install creates links and stubs", () => {
	const r = run();
	assert.equal(r.code, 0);
	assert.equal(r.stdout, installLines().join("\n") + "\n");
	assert.equal(readlinkSync(bin()), join(repo, "bin/herdr-split"));
	assert.equal(readlinkSync(cmd()), join(repo, "claude/split.md"));
	for (const s of stubs()) assert.equal(readFileSync(s, "utf8"), stubOf);
});

test("install is idempotent", () => {
	run();
	const r = run();
	assert.equal(r.code, 0);
	assert.equal(r.stdout, installLines().join("\n") + "\n");
	assert.equal(readlinkSync(cmd()), join(repo, "claude/split.md"));
	assert.equal(readFileSync(stubs()[0]!, "utf8"), stubOf);
});

test("foreign files are skipped and left untouched; uninstall keeps them", () => {
	mkdirSync(dirname(stubs()[0]!), { recursive: true });
	writeFileSync(stubs()[0]!, "// mine\n");
	mkdirSync(dirname(cmd()), { recursive: true });
	writeFileSync(cmd(), "my command\n");
	const r = run();
	assert.equal(r.code, 0);
	assert.equal(r.stdout, [`link ${bin()}`, `skip ${stubs()[0]}: exists`, `write ${stubs()[1]}`, `skip ${cmd()}: exists`, `hooks ${settings()}`].join("\n") + "\n");
	assert.equal(readFileSync(stubs()[0]!, "utf8"), "// mine\n");
	assert.equal(readFileSync(cmd(), "utf8"), "my command\n");

	const u = run("--uninstall");
	assert.equal(u.code, 0);
	assert.equal(u.stdout, [`remove ${bin()}`, `remove ${stubs()[1]}`, `unhook ${settings()}`].join("\n") + "\n");
	assert.equal(readFileSync(stubs()[0]!, "utf8"), "// mine\n");
	assert.equal(readFileSync(cmd(), "utf8"), "my command\n");
	assert.equal(existsSync(bin()) || lstatSync(bin(), { throwIfNoEntry: false }) !== undefined, false);
});

test("uninstall removes what install created", () => {
	run();
	const r = run("--uninstall");
	assert.equal(r.code, 0);
	assert.equal(r.stdout, [`remove ${bin()}`, `remove ${stubs()[0]}`, `remove ${stubs()[1]}`, `remove ${cmd()}`, `unhook ${settings()}`].join("\n") + "\n");
	for (const p of [bin(), cmd(), ...stubs()]) assert.equal(lstatSync(p, { throwIfNoEntry: false }), undefined);
});

test("missing fzf and herdr only warn on stderr", () => {
	const tools = mkdtempSync(join(tmpdir(), "herdr-split-tools-"));
	try {
		for (const t of ["dirname", "readlink", "mkdir", "ln", "cat", "printf", "rm", "rmdir", "node"]) {
			const found = [dirname(process.execPath), "/usr/bin", "/bin"].map((d) => join(d, t)).find((f) => existsSync(f));
			if (found) symlinkSync(found, join(tools, t));
		}
		const r = runWithPath(tools);
		assert.equal(r.code, 0);
		assert.equal(r.stderr, "warning: fzf not found on PATH\nwarning: herdr not found on PATH\n");
	} finally {
		rmSync(tools, { recursive: true, force: true });
	}
});

test("foreign stub differing in trailing newlines stays untouched", () => {
	const p = stubs()[0]!;
	mkdirSync(dirname(p), { recursive: true });
	const foreign = stubOf + "\n";
	writeFileSync(p, foreign);
	const r = run();
	assert.equal(r.code, 0);
	assert.match(r.stdout, new RegExp(`^skip ${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: exists$`, "m"));
	assert.equal(readFileSync(p, "utf8"), foreign);
	assert.equal(run("--uninstall").code, 0);
	assert.equal(readFileSync(p, "utf8"), foreign);
});

test("S9: install writes only our two hook entries into a new settings.json (UserPromptSubmit, and a synchronous Stop)", () => {
	run();
	assert.deepEqual(readSettings(), { hooks: ours() });
	assert.equal(readFileSync(settings(), "utf8").endsWith("}\n"), true);
});

test("S9: reinstall removes a stale async from our Stop entry and leaves foreign hooks untouched", () => {
	const foreignStop = { hooks: [{ type: "command", command: "echo mine", async: true }] };
	writeFileSync(settings(), JSON.stringify({ hooks: { Stop: [foreignStop, { hooks: [{ type: "command", command: `'${bin()}' watch-hook claude stop`, async: true }] }] } }));
	assert.equal(run().code, 0);
	const stop = readSettings().hooks.Stop;
	assert.deepEqual(stop[0], foreignStop);
	assert.deepEqual(stop[1], ours().Stop[0]);
});

test("S9: install merges into an existing settings.json keeping every other key and hook, indentation and symlink", () => {
	const foreign = { model: "opus", hooks: { UserPromptSubmit: [{ matcher: "x", hooks: [{ type: "command", command: "echo mine" }] }], PreToolUse: [{ hooks: [{ type: "command", command: "lint" }] }] }, permissions: { allow: ["Bash(ls)"] } };
	const real = join(home, "dotfiles-settings.json");
	writeFileSync(real, JSON.stringify(foreign, null, "\t"));
	symlinkSync(real, settings());
	const r = run();
	assert.equal(r.code, 0);
	assert.equal(lstatSync(settings()).isSymbolicLink(), true);
	const text = readFileSync(real, "utf8");
	assert.match(text, /^\{\n\t"model": "opus"/);
	assert.equal(text.endsWith("\n"), false);
	const merged = JSON.parse(text);
	assert.deepEqual(Object.keys(merged), ["model", "hooks", "permissions"]);
	assert.deepEqual(merged.hooks.PreToolUse, foreign.hooks.PreToolUse);
	assert.deepEqual(merged.permissions, foreign.permissions);
	assert.deepEqual(merged.hooks.UserPromptSubmit, [...foreign.hooks.UserPromptSubmit, ...ours().UserPromptSubmit]);
	assert.deepEqual(merged.hooks.Stop, ours().Stop);
});

test("S9: install is idempotent for settings.json, and a moved install updates our entries instead of adding more", () => {
	run();
	const once = readFileSync(settings(), "utf8");
	run();
	assert.equal(readFileSync(settings(), "utf8"), once);
	const stale = readSettings();
	stale.hooks.Stop[0].hooks[0].command = "'/old/place/bin/herdr-split' watch-hook claude stop";
	stale.hooks.Stop[0].hooks.push({ type: "command", command: "keep me" });
	writeFileSync(settings(), JSON.stringify(stale));
	run();
	assert.deepEqual(readSettings().hooks.Stop, [{ hooks: [ours().Stop[0]!.hooks[0], { type: "command", command: "keep me" }] }]);
});

test("S9: uninstall removes only our hook entries; foreign hooks and keys stay, emptied containers go", () => {
	writeFileSync(settings(), JSON.stringify({ model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }] }], SessionStart: [{ hooks: [{ type: "command", command: "other" }] }] } }));
	run();
	const u = run("--uninstall");
	assert.equal(u.code, 0);
	assert.match(u.stdout, new RegExp(`unhook ${settings().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n$`));
	assert.deepEqual(readSettings(), { model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }] }], SessionStart: [{ hooks: [{ type: "command", command: "other" }] }] } });
	run("--uninstall");
	assert.equal(run("--uninstall").stdout.includes("unhook"), false);
});

test("S9: a malformed settings.json is left untouched with a warning, on install and uninstall", () => {
	for (const bad of ["{ not json", "[]", '{"hooks": []}', '{"hooks": {"Stop": {}}}']) {
		writeFileSync(settings(), bad);
		const r = run();
		assert.equal(r.code, 0, bad);
		assert.match(r.stdout, new RegExp(`^skip ${settings().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: `, "m"));
		// Other warnings (fzf, herdr) depend on the host, so only this line is pinned.
		assert.match(r.stderr, /^warning: .*settings\.json .*; Claude Code watch hooks left untouched$/m);
		assert.equal(readFileSync(settings(), "utf8"), bad);
		const u = run("--uninstall");
		assert.equal(u.code, 0);
		assert.equal(readFileSync(settings(), "utf8"), bad);
	}
});

test("S9: no ~/.claude means no settings.json; without node the hooks are skipped with a warning", () => {
	rmSync(join(home, ".claude"), { recursive: true });
	assert.equal(run().stdout.includes("hooks"), false);
	assert.equal(existsSync(settings()), false);
	mkdirSync(join(home, ".claude"));
	const r = runWithPath("/usr/bin:/bin");
	assert.equal(r.code, 0);
	assert.equal(existsSync(settings()), false);
	assert.match(r.stderr, /warning: node not found on PATH; Claude Code watch hooks not installed\n/);
});

test("S9: the hook command is the installed link when it is ours, else the repo's own bin; never a home path baked into the repo", () => {
	rmSync(join(home, ".local"), { recursive: true, force: true });
	mkdirSync(join(home, ".local/bin"), { recursive: true });
	writeFileSync(bin(), "#!/bin/sh\n");
	const r = run();
	assert.match(r.stdout, /skip .*herdr-split: exists/);
	assert.deepEqual(readSettings().hooks.UserPromptSubmit[0].hooks[0].command, `'${join(repo, "bin/herdr-split")}' watch-hook claude prompt`);
	assert.doesNotMatch(readFileSync(join(repo, "install.sh"), "utf8"), /\/home\//);
});

// ---- agy (Antigravity CLI): the split skill link and the herdr-split hooks group in ~/.gemini/config/hooks.json ----

const hooksFile = () => join(home, ".gemini/config/hooks.json");
const skill = () => join(home, ".gemini/config/skills/split/SKILL.md");
const withGemini = () => mkdirSync(join(home, ".gemini/config"), { recursive: true });
const readHooks = () => JSON.parse(readFileSync(hooksFile(), "utf8"));
const group = () => ({ PreInvocation: [{ type: "command", command: `'${bin()}' watch-hook agy pre`, timeout: 10 }], Stop: [{ type: "command", command: `'${bin()}' watch-hook agy stop`, timeout: 10 }] });
const herdrGroup = { herdr: { PreInvocation: [{ command: "bash '/x/herdr-agent-state.sh' session", timeout: 10, type: "command" }] } };
const esc = (p: string) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("S9/agy: install links the skill and creates hooks.json with only our flat-array group; no ~/.gemini means nothing", () => {
	assert.equal(run().stdout.includes(".gemini"), false);
	assert.equal(existsSync(join(home, ".gemini")), false);
	withGemini();
	const r = run();
	assert.equal(r.code, 0);
	assert.equal(r.stdout, [...installLines(), `link ${skill()}`, `hooks ${hooksFile()}`].join("\n") + "\n");
	assert.equal(readlinkSync(skill()), join(repo, "agy/split/SKILL.md"));
	assert.deepEqual(readHooks(), { "herdr-split": group() });
	assert.equal(readFileSync(hooksFile(), "utf8").endsWith("}\n"), true);
});

test("S9/agy: install merges next to the user's other groups, keeping them and the indentation; reinstall is idempotent and updates a moved path", () => {
	withGemini();
	const original = JSON.stringify(herdrGroup, null, "\t");
	writeFileSync(hooksFile(), original);
	assert.equal(run().code, 0);
	const text = readFileSync(hooksFile(), "utf8");
	assert.match(text, /^\{\n\t"herdr": \{/);
	assert.deepEqual(JSON.parse(text), { ...herdrGroup, "herdr-split": group() });
	assert.equal(text.endsWith("\n"), false);
	run();
	assert.equal(readFileSync(hooksFile(), "utf8"), text);
	const stale = readHooks();
	stale["herdr-split"].Stop[0].command = "'/old/place/bin/herdr-split' watch-hook agy stop";
	writeFileSync(hooksFile(), JSON.stringify(stale));
	run();
	assert.deepEqual(readHooks(), { ...herdrGroup, "herdr-split": group() });
});

test("S9/agy: uninstall removes only our group and our skill link; other groups and a foreign skill stay", () => {
	withGemini();
	writeFileSync(hooksFile(), JSON.stringify(herdrGroup));
	run();
	const u = run("--uninstall");
	assert.equal(u.code, 0);
	assert.match(u.stdout, new RegExp(`remove ${esc(skill())}\nunhook ${esc(hooksFile())}\n$`));
	assert.deepEqual(readHooks(), herdrGroup);
	assert.equal(lstatSync(skill(), { throwIfNoEntry: false }), undefined);
	assert.equal(run("--uninstall").stdout.includes(hooksFile()), false);
	// a foreign skill is skipped on install and survives uninstall
	mkdirSync(dirname(skill()), { recursive: true });
	writeFileSync(skill(), "my skill\n");
	const r = run();
	assert.match(r.stdout, new RegExp(`skip ${esc(skill())}: exists\n`));
	assert.equal(readFileSync(skill(), "utf8"), "my skill\n");
	run("--uninstall");
	assert.equal(readFileSync(skill(), "utf8"), "my skill\n");
});

test("S9/agy: a malformed hooks.json is left untouched with a warning on install and uninstall; the skill is still linked", () => {
	withGemini();
	for (const bad of ["{ not json", "[]", '{"herdr-split": []}', '{"herdr-split": {"Stop": {}}}']) {
		writeFileSync(hooksFile(), bad);
		const r = run();
		assert.equal(r.code, 0, bad);
		assert.match(r.stdout, new RegExp(`^skip ${esc(hooksFile())}: `, "m"));
		// Other warnings (fzf, herdr) depend on the host, so only this line is pinned.
		assert.match(r.stderr, /^warning: .*hooks\.json .*; agy watch hooks left untouched$/m);
		assert.equal(readFileSync(hooksFile(), "utf8"), bad);
		assert.equal(run("--uninstall").code, 0);
		assert.equal(readFileSync(hooksFile(), "utf8"), bad);
	}
});

test("S9/agy: without node the agy hooks are skipped with a warning but the skill is linked", () => {
	withGemini();
	const r = runWithPath("/usr/bin:/bin");
	assert.equal(r.code, 0);
	assert.equal(existsSync(hooksFile()), false);
	assert.match(r.stderr, /warning: node not found on PATH; agy watch hooks not installed\n/);
	assert.equal(readlinkSync(skill()), join(repo, "agy/split/SKILL.md"));
});

test("S9/agy: the Claude install is unchanged when ~/.gemini exists: same settings.json, command and lines before the agy ones", () => {
	withGemini();
	const r = run();
	assert.equal(r.stdout.split("\n").slice(0, installLines().length).join("\n"), installLines().join("\n"));
	assert.deepEqual(readSettings(), { hooks: ours() });
});
