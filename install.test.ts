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

/** A PATH of one temp dir holding symlinks to just the tools install.sh needs, node only when asked: independent of what the host keeps in /usr/bin. */
function isolatedPath(opts: { node: boolean }): string {
	const tools = mkdtempSync(join(tmpdir(), "herdr-split-tools-"));
	cleanup.push(tools);
	for (const t of ["dirname", "readlink", "mkdir", "ln", "cat", "cmp", "printf", "rm", "rmdir", "grep", ...(opts.node ? ["node"] : [])]) {
		const found = [dirname(process.execPath), "/usr/bin", "/bin"].map((d) => join(d, t)).find((f) => existsSync(f));
		if (found) symlinkSync(found, join(tools, t));
	}
	return tools;
}
const cleanup: string[] = [];
afterEach(() => {
	for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
});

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
	const r = runWithPath(isolatedPath({ node: false }));
	assert.equal(r.code, 0);
	assert.equal(existsSync(settings()), false);
	assert.match(r.stderr, /warning: node not found on PATH; Claude Code watch hooks not installed\n/);
});

test("S19: the isolated PATH has no node, whatever the host keeps in /usr/bin", () => {
	const path = isolatedPath({ node: false });
	const r = spawnSync("/bin/sh", ["-c", "command -v node"], { env: { PATH: path }, encoding: "utf8" });
	// Not found: bash exits 1, dash (Ubuntu's /bin/sh) exits 127; either way nothing is printed.
	assert.notEqual(r.status, 0);
	assert.equal(r.stdout, "");
	assert.equal(existsSync(join(path, "node")), false);
	assert.equal(existsSync(join(isolatedPath({ node: true }), "node")), true);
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
	const r = runWithPath(isolatedPath({ node: false }));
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

// ---- watch follow-ups S16-S18: exact ownership, compact format, uninstall without node ----

const claudeCmd = (event: string, path = bin()) => `'${path}' watch-hook claude ${event}`;

test("S16: a hand-written hook around the same subcommand is never replaced on install nor removed on uninstall", () => {
	const handWritten = [
		`HERDR_X=1 ${claudeCmd("prompt")}`,
		`/opt/wrap.sh ${claudeCmd("prompt")}`,
		`'/elsewhere/other-tool' watch-hook claude prompt`,
		`"${bin()}" watch-hook claude prompt`,
		`${claudeCmd("prompt")} --extra`,
		`${claudeCmd("stop")}`,
	];
	const foreignStop = [`FOO=1 ${claudeCmd("stop")}`, `nice ${claudeCmd("stop")}`, `'/x/herdr-split-fork' watch-hook claude stop`, claudeCmd("prompt")];
	const entry = (command: string) => ({ hooks: [{ type: "command", command }] });
	const original = { hooks: { UserPromptSubmit: handWritten.map(entry), Stop: foreignStop.map(entry) } };
	writeFileSync(settings(), JSON.stringify(original, null, 2) + "\n");
	assert.equal(run().code, 0);
	const merged = readSettings();
	// the hand-written entries stay, in place, and exactly one of ours is added per event
	assert.deepEqual(merged.hooks.UserPromptSubmit, [...original.hooks.UserPromptSubmit, ours().UserPromptSubmit[0]]);
	assert.deepEqual(merged.hooks.Stop, [...original.hooks.Stop, ours().Stop[0]]);
	assert.equal(run("--uninstall").code, 0);
	assert.deepEqual(readSettings(), original);
});

test("S16 preserve: our own entries from another checkout (same format, other path) are updated in place and removed on uninstall", () => {
	const old = (event: string) => ({ hooks: [{ type: "command", command: `'${"/old/it's/bin/herdr-split".replace(/'/g, "'\\''")}' watch-hook claude ${event}` }] });
	writeFileSync(settings(), JSON.stringify({ hooks: { UserPromptSubmit: [old("prompt")], Stop: [old("stop")] } }));
	assert.equal(run().code, 0);
	assert.deepEqual(readSettings(), { hooks: ours() });
	writeFileSync(settings(), JSON.stringify({ hooks: { UserPromptSubmit: [old("prompt")], Stop: [old("stop")] } }));
	assert.equal(run("--uninstall").code, 0);
	assert.deepEqual(readSettings(), {});
});

test("S17: a compact (single-line) settings.json and hooks.json stay compact; indented ones keep their exact indentation; exact bytes", () => {
	withGemini();
	const foreign = { model: "opus", hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "lint" }] }] } };
	const expectedSettings = { model: "opus", hooks: { PreToolUse: foreign.hooks.PreToolUse, ...ours() } };
	const expectedHooks = { ...herdrGroup, "herdr-split": group() };
	for (const [indent, newline] of [[undefined, ""], [undefined, "\n"], [2, "\n"], ["\t", ""], [4, "\n"]] as const) {
		writeFileSync(settings(), JSON.stringify(foreign, null, indent) + newline);
		writeFileSync(hooksFile(), JSON.stringify(herdrGroup, null, indent) + newline);
		assert.equal(run().code, 0);
		const label = JSON.stringify([indent, newline]);
		assert.equal(readFileSync(settings(), "utf8"), JSON.stringify(expectedSettings, null, indent) + newline, label);
		assert.equal(readFileSync(hooksFile(), "utf8"), JSON.stringify(expectedHooks, null, indent) + newline, label);
		const once = readFileSync(settings(), "utf8");
		run();
		assert.equal(readFileSync(settings(), "utf8"), once, label);
		assert.equal(run("--uninstall").code, 0);
		assert.equal(readFileSync(settings(), "utf8"), JSON.stringify({ model: "opus", hooks: foreign.hooks }, null, indent) + newline, label);
		assert.equal(readFileSync(hooksFile(), "utf8"), JSON.stringify(herdrGroup, null, indent) + newline, label);
	}
});

test("S18: uninstall without node leaves the Claude and agy hooks in place and says so on stderr; exit 0", () => {
	withGemini();
	assert.equal(run().code, 0);
	const beforeSettings = readFileSync(settings(), "utf8");
	const beforeHooks = readFileSync(hooksFile(), "utf8");
	const r = runWithPath(isolatedPath({ node: false }), "--uninstall");
	assert.equal(r.code, 0);
	assert.equal(r.stderr, "warning: node not found on PATH; Claude Code watch hooks left in place in " + settings() + "\nwarning: node not found on PATH; agy watch hooks left in place in " + hooksFile() + "\n");
	assert.equal(readFileSync(settings(), "utf8"), beforeSettings);
	assert.equal(readFileSync(hooksFile(), "utf8"), beforeHooks);
	assert.equal(lstatSync(bin(), { throwIfNoEntry: false }), undefined);
});

test("#24 S5: uninstall without node does not warn for settings and hooks files that never held our hooks", () => {
	withGemini();
	mkdirSync(join(home, ".claude"), { recursive: true });
	const own = { hooks: { Stop: [{ hooks: [{ type: "command", command: "my-stop.sh" }] }] } };
	const agy = { herdr: { Stop: [{ command: "herdr agy stop", timeout: 5 }] } };
	writeFileSync(settings(), JSON.stringify(own, null, 2) + "\n");
	writeFileSync(hooksFile(), JSON.stringify(agy, null, 2) + "\n");
	const r = runWithPath(isolatedPath({ node: false }), "--uninstall");
	assert.deepEqual([r.code, r.stderr], [0, ""]);
	assert.equal(readFileSync(settings(), "utf8"), JSON.stringify(own, null, 2) + "\n");
	assert.equal(readFileSync(hooksFile(), "utf8"), JSON.stringify(agy, null, 2) + "\n");
});

test("#24 S5: uninstall without node still warns when our hooks are spelled differently, the file cannot be read, or there is no grep", () => {
	withGemini();
	mkdirSync(join(home, ".claude"), { recursive: true });
	const warnings = "warning: node not found on PATH; Claude Code watch hooks left in place in " + settings() + "\nwarning: node not found on PATH; agy watch hooks left in place in " + hooksFile() + "\n";
	// the apostrophe JSON-escaped, as another editor may write it
	writeFileSync(settings(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "'/x/herdr-split' watch-hook claude stop" }] }] } }).replace(/'/g, "\\u0027"));
	writeFileSync(hooksFile(), JSON.stringify({ "herdr-split": { Stop: [{ command: "'/x/herdr-split' watch-hook agy stop", timeout: 10 }] } }).replace(/'/g, "\\u0027"));
	let r = runWithPath(isolatedPath({ node: false }), "--uninstall");
	assert.deepEqual([r.code, r.stderr], [0, warnings]);
	// any JSON escape could spell our command another way: the file may hold our hooks
	writeFileSync(settings(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "'/x/herdr-split' watch-hook claude stop" }] }] } }).replace("watch-hook", "watch-\\u0068ook"));
	writeFileSync(hooksFile(), JSON.stringify({ "herdr-split": { Stop: [{ command: "'/x/herdr-split' watch-hook agy stop", timeout: 10 }] } }).replace("hook agy", "hook\\u0020agy"));
	r = runWithPath(isolatedPath({ node: false }), "--uninstall");
	assert.deepEqual([r.code, r.stderr], [0, warnings]);
	// a path grep cannot read (a directory) and no grep at all both keep the warning
	rmSync(settings());
	mkdirSync(settings());
	r = runWithPath(isolatedPath({ node: false }), "--uninstall");
	assert.deepEqual([r.code, r.stderr], [0, warnings]);
	const noGrep = isolatedPath({ node: false });
	rmSync(join(noGrep, "grep"));
	rmSync(settings(), { recursive: true });
	writeFileSync(settings(), "{}\n");
	writeFileSync(hooksFile(), "{}\n");
	r = runWithPath(noGrep, "--uninstall");
	assert.deepEqual([r.code, r.stderr], [0, warnings]);
});

test("S18 preserve/uninstall without node and without hook files prints no warning", () => {
	withGemini();
	const r = runWithPath(isolatedPath({ node: false }), "--uninstall");
	assert.deepEqual([r.code, r.stderr], [0, ""]);
});
