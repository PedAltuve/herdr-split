/** `/split --model <id>`: the model the new agent runs with (issue #28). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSplitCommand } from "./command.ts";
import { listRoles, loadRoles } from "./roles.ts";
import { listAgents, prepareTarget, resolveAgent, UsageError } from "./split.ts";
import { readSession } from "./sessions.ts";

const BIN = fileURLToPath(new URL("../bin/herdr-split", import.meta.url));
const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const dir = () => mkdtempSync(join(tmpdir(), "herdr-split-model-"));
const BAD = (v: string) => `must use only letters, digits and . _ : / @ + = -, and not start with "-", got ${JSON.stringify(v)}`;

const agents = listAgents();
const roles = listRoles(undefined, agents);
const parse = (text: string) => parseSplitCommand(text, agents, roles);
const fails = (text: string, message: string) => assert.throws(() => parse(text), (e) => e instanceof UsageError && e.message === message, text);

function piFile(): string {
	const f = join(dir(), "pi.jsonl");
	writeFileSync(
		f,
		jsonl([
			{ type: "session", id: "s", cwd: "/repo" },
			{ type: "message", id: "u1", parentId: null, message: { role: "user", content: "do it" } },
			{ type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: "done" } },
		]),
	);
	return f;
}

// ---- S2/S5 parser ----

test("S2: --model <id> and --model=<id> are read before the prompt, like --name", () => {
	assert.deepEqual(parse("gentle --model opus"), { agent: "gentle", model: "opus" });
	assert.deepEqual(parse("--model=openai/gpt-5:high judge"), { agent: "judge", model: "openai/gpt-5:high" });
	assert.deepEqual(parse("gentle judge --model opus --name rev only PR 4"), { agent: "gentle", role: "judge", model: "opus", name: "rev", prompt: "only PR 4" });
	// from the first prompt word on it is literal text
	assert.deepEqual(parse("gentle fix --model opus"), { agent: "gentle", prompt: "fix --model opus" });
});

test("S5: --model without a value, twice, or with a value starting with - is a UsageError", () => {
	fails("gentle --model", "--model needs a value");
	fails("gentle --model=", "--model needs a value");
	fails("gentle --model a --model b", "--model can be given only once");
	fails("gentle --model --dangerous", `--model ${BAD("--dangerous")}`);
});

test("S5: quotes, backslashes, ; and $ are rejected (fish unescapes inside single quotes)", () => {
	const sb = sandbox();
	const d = dir();
	mkdirSync(join(d, "roles"));
	for (const [i, m] of ["x\\';./evil;'", "a\\", "o'3", "$(id)"].entries()) {
		fails(`gentle --model=${m}`, `--model ${BAD(m)}`);
		const res = launch(sb, "--agent", "claude", "--model", m);
		assert.equal(res.status, 2);
		assert.equal(res.stderr, `herdr-split: --model ${BAD(m)}\n`);
		writeFileSync(join(d, "roles.json"), JSON.stringify({ r: { prompt: "x", model: m } }));
		assert.throws(() => listRoles(join(d, "roles.json"), listAgents()), (e) => e instanceof UsageError && e.message === `Role "r" "model" ${BAD(m)} (roles.json)`);
		writeFileSync(join(d, "roles", `r${i}.md`), `---\nmodel: ${m}\n---\nNo.\n`);
	}
	writeFileSync(join(d, "roles.json"), "{}");
	assert.equal(loadRoles(join(d, "roles.json"), listAgents(), d).skipped.length, 4);
	assert.deepEqual(sb.readCalls(), []);
});

// ---- S3/S4/S5 agents and the command ----

test("S3: built-in agents take --model; agents.json sets the flag with \"model\"", () => {
	const f = join(dir(), "agents.json");
	writeFileSync(f, JSON.stringify({ aider: { exec: "aider", model: "--model" }, plain: { exec: "plain" } }));
	const byName = Object.fromEntries(listAgents(f).map((a) => [a.name, a.model]));
	assert.deepEqual(byName, { aider: "--model", claude: "--model", codex: "--model", gentle: "--model", pi: "--model", plain: undefined });
});

test("S3: an agents.json model that is not a flag is a UsageError naming the agent", () => {
	for (const model of ["model", "--model x", "--m;rm", 3]) {
		const f = join(dir(), "agents.json");
		writeFileSync(f, JSON.stringify({ aider: { exec: "aider", model } }));
		assert.throws(() => listAgents(f), (e) => e instanceof UsageError && e.message === 'Agent "aider" "model" must be the flag that takes a model, like "--model" (agents.json)', String(model));
	}
});

test("S2/S5: the model goes right after the agent's command, shell-quoted, on every branch kind", () => {
	const pi = prepareTarget({ agent: resolveAgent("gentle"), session: readSession("pi", piFile()), cutId: "a1", branched: "/s/b.jsonl", outDir: dir(), model: "anthropic/claude-opus:high" });
	assert.equal(pi.command, "gentle-shell --model 'anthropic/claude-opus:high' --session '/s/b.jsonl'");
	const fresh = prepareTarget({ agent: resolveAgent("codex"), session: readSession("pi", piFile()), cutId: "a1", outDir: dir(), model: "gpt-5:high" });
	assert.equal(fresh.command, "codex --model 'gpt-5:high'");
	assert.ok(fresh.transcript);
});

test("S4: without a model the command is unchanged", () => {
	const t = prepareTarget({ agent: resolveAgent("gentle"), session: readSession("pi", piFile()), cutId: "a1", branched: "/s/b.jsonl", outDir: dir() });
	assert.equal(t.command, "gentle-shell --session '/s/b.jsonl'");
});

test("S3: a model for an agent without a model flag is a UsageError", () => {
	const f = join(dir(), "agents.json");
	writeFileSync(f, JSON.stringify({ plain: { exec: "plain" } }));
	assert.throws(
		() => prepareTarget({ agent: resolveAgent("plain", f), session: readSession("pi", piFile()), cutId: "a1", outDir: dir(), model: "opus" }),
		(e) => e instanceof UsageError && e.message === 'Agent "plain" cannot take a model: set "model" to its model flag (for example "--model") in agents.json',
	);
});

test("model is validated where the command is built, not only by the parsers", () => {
	assert.throws(
		() => prepareTarget({ agent: resolveAgent("claude"), session: readSession("pi", piFile()), cutId: "a1", outDir: dir(), model: "a b" }),
		(e) => e instanceof UsageError && e.message === `--model ${BAD("a b")}`,
	);
});

test("the model goes before --resume when claude resumes a native copy", () => {
	const f = join(dir(), "old.jsonl");
	writeFileSync(
		f,
		jsonl([
			{ type: "user", uuid: "u", parentUuid: null, sessionId: "old", cwd: "/repo", message: { role: "user", content: "hi" } },
			{ type: "assistant", uuid: "a", parentUuid: "u", sessionId: "old", message: { role: "assistant", content: [{ type: "text", text: "yo" }] } },
		]),
	);
	const t = prepareTarget({ agent: resolveAgent("claude"), session: readSession("claude", f), cutId: "a", outDir: dir(), newId: () => "new", model: "opus" });
	assert.equal(t.command, "claude --model 'opus' --resume 'new'");
});

// ---- S2 roles ----

test("S2: roles.json and role files may set a model; an invalid one is rejected", () => {
	const d = dir();
	const rolesFile = join(d, "roles.json");
	writeFileSync(rolesFile, JSON.stringify({ critic: { prompt: "Critique.", model: "opus" } }));
	mkdirSync(join(d, "roles"));
	writeFileSync(join(d, "roles", "fast.md"), "---\nmodel: haiku\n---\nBe quick.\n");
	writeFileSync(join(d, "roles", "bad.md"), "---\nmodel: -x\n---\nNo.\n");
	const { roles: loaded, skipped } = loadRoles(rolesFile, listAgents(), d);
	assert.equal(loaded.find((r) => r.name === "critic")?.model, "opus");
	assert.equal(loaded.find((r) => r.name === "fast")?.model, "haiku");
	assert.equal(loaded.find((r) => r.name === "judge")?.model, undefined);
	assert.deepEqual(skipped, [{ name: "bad", source: join(d, "roles", "bad.md"), reason: `front-matter "model" ${BAD("-x")}` }]);
	writeFileSync(rolesFile, JSON.stringify({ critic: { prompt: "x", model: "has space" } }));
	assert.throws(() => listRoles(rolesFile, listAgents()), (e) => e instanceof UsageError && e.message === `Role "critic" "model" ${BAD("has space")} (roles.json)`);
});

// ---- CLI ----

function sandbox() {
	const d = dir();
	const calls = join(d, "calls.jsonl");
	const fake = join(d, "herdr");
	writeFileSync(
		fake,
		`#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(a) + "\\n");
const k = a.slice(0, 2).join(" ");
const out = {
  "pane layout": { result: { layout: { panes: [{ pane_id: "w1:p1", rect: { width: 200, height: 50 } }] } } },
  "pane split": { result: { pane: { pane_id: "w1:p7", terminal_id: "term_7" } } },
  "agent get": { result: { agent: { agent_status: "idle" } } },
}[k] || {};
process.stdout.write(JSON.stringify(out));
`,
	);
	chmodSync(fake, 0o755);
	const cfg = join(d, "cfg", "herdr-split");
	mkdirSync(join(cfg, "roles"), { recursive: true });
	const env = { ...process.env, HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SPLIT_HERDR: fake, TMPDIR: d, XDG_CONFIG_HOME: join(d, "cfg"), XDG_STATE_HOME: join(d, "state") };
	const readCalls = (): string[][] => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
	const run = (args: string[]) => spawnSync(BIN, args, { env, encoding: "utf8" });
	return { d, cfg, env, readCalls, run };
}
const launch = (sb: ReturnType<typeof sandbox>, ...extra: string[]) => sb.run(["launch", "--source-kind", "pi", "--session", piFile(), "--cut", "a1", "--source-agent", "gentle-shell", ...extra]);

test("S2: launch --model starts the agent with it; a role's model applies and the flag wins", () => {
	const sb = sandbox();
	writeFileSync(join(sb.cfg, "roles", "fast.md"), "---\nagent: claude\nmodel: haiku\n---\nBe quick.\n");
	const flag = launch(sb, "--agent", "claude", "--model", "opus");
	assert.equal(flag.status, 0, flag.stderr);
	assert.equal(JSON.parse(flag.stdout).command, "claude --model 'opus'");
	assert.deepEqual(sb.readCalls()[2], ["pane", "run", "w1:p7", "claude --model 'opus'"]);
	assert.equal(JSON.parse(launch(sandboxWithRole(), "--role", "fast").stdout).command, "claude --model 'haiku'");
	assert.equal(JSON.parse(launch(sandboxWithRole(), "--role", "fast", "--model", "opus").stdout).command, "claude --model 'opus'");
	assert.equal(JSON.parse(launch(sandbox(), "--agent", "claude").stdout).command, "claude");
});

function sandboxWithRole() {
	const sb = sandbox();
	writeFileSync(join(sb.cfg, "roles", "fast.md"), "---\nagent: claude\nmodel: haiku\n---\nBe quick.\n");
	return sb;
}

test("S3/S5: an agent without a model flag, or a bad model, exits 2 before any pane operation", () => {
	const sb = sandbox();
	writeFileSync(join(sb.cfg, "agents.json"), JSON.stringify({ plain: { exec: "plain" } }));
	for (const [args, message] of [
		[["--agent", "plain", "--model", "opus"], 'Agent "plain" cannot take a model: set "model" to its model flag (for example "--model") in agents.json'],
		[["--agent", "claude", "--model", "a b"], `--model ${BAD("a b")}`],
		[["--agent", "claude", "--model", "a", "--model", "b"], "--model can be given only once"],
	] as const) {
		const res = launch(sb, ...args);
		assert.equal(res.status, 2, args.join(" "));
		assert.equal(res.stdout, "");
		assert.equal(res.stderr, `herdr-split: ${message}\n`);
	}
	const split = sb.run(["split", "--agent", "plain", "--model", "opus", "--source-kind", "pi", "--session", piFile(), "--source-agent", "gentle-shell"]);
	assert.equal(split.status, 2);
	assert.equal(split.stderr, 'herdr-split: Agent "plain" cannot take a model: set "model" to its model flag (for example "--model") in agents.json\n');
	assert.deepEqual(sb.readCalls(), []);
});

test("S2: split hands --model to pick; from the Claude transcript /split <agent> --model <id> does the same", () => {
	const sb = sandbox();
	const res = sb.run(["split", "--agent", "claude", "--model", "opus", "--source-kind", "pi", "--session", piFile(), "--source-agent", "gentle-shell"]);
	assert.equal(res.status, 0, res.stderr);
	assert.match(sb.readCalls().find((c) => c[1] === "run")![3]!, /'pick' '--agent' 'claude' '--model' 'opus' '--source-kind' 'pi'/);
	const sb2 = sandbox();
	const t = join(sb2.d, "claude.jsonl");
	writeFileSync(
		t,
		jsonl([
			{ type: "user", uuid: "u", parentUuid: null, sessionId: "sid", cwd: "/repo", message: { role: "user", content: "hi" } },
			{ type: "user", uuid: "s1", parentUuid: "u", sessionId: "sid", cwd: "/repo", message: { role: "user", content: "<command-name>/split</command-name><command-args>codex --model o3 review</command-args>" } },
		]),
	);
	const fromClaude = sb2.run(["split", "--source-kind", "claude", "--session", t, "--source-agent", "claude", "--args-from-transcript"]);
	assert.equal(fromClaude.status, 0, fromClaude.stderr);
	assert.match(sb2.readCalls().find((c) => c[1] === "run")![3]!, /'pick' '--agent' 'codex' '--model' 'o3' '--source-kind' 'claude'/);
	const mixed = sb2.run(["split", "--source-kind", "claude", "--session", t, "--model", "o3", "--args-from-transcript"]);
	assert.equal(mixed.status, 2);
	assert.equal(mixed.stderr, "herdr-split: --args-from-transcript cannot be combined with --agent, --role, --name, --model, --prompt, --pick or --once\n");
});

test("S2: pick starts the agent with the flag's model, else the role's", () => {
	for (const [extra, expected] of [[["--model", "o3"], "--model o3"], [["--role", "fast"], "--model haiku"], [[], ""]] as const) {
		const sb = sandbox();
		writeFileSync(join(sb.cfg, "roles", "fast.md"), "---\nmodel: haiku\n---\nBe quick.\n");
		const bindir = join(sb.d, "bin");
		mkdirSync(bindir);
		const argsFile = join(sb.d, "args");
		writeFileSync(join(bindir, "codex"), `#!/bin/sh\necho "$*" > ${JSON.stringify(argsFile)}\n`, { mode: 0o755 });
		const session = piFile();
		writeFileSync(session, readFileSync(session, "utf8").replace('"cwd":"/repo"', `"cwd":${JSON.stringify(sb.d)}`));
		const res = spawnSync(BIN, ["pick", "--agent", "codex", ...extra, "--source-kind", "pi", "--session", session, "--source-pane", "w1:p1", "--source-agent", "gentle-shell"], { env: { ...sb.env, PATH: `${bindir}:${process.env.PATH}` }, encoding: "utf8" });
		assert.equal(res.status, 0, res.stderr);
		assert.equal(readFileSync(argsFile, "utf8"), `${expected}\n`);
	}
});

test("roles lists the optional key=value tags after the source: watch, then model", () => {
	const sb = sandbox();
	writeFileSync(join(sb.cfg, "roles", "both.md"), "---\nagent: claude\nwatch: every-turn\nmodel: haiku\n---\nBe quick.\n");
	const both = sb.run(["roles"]).stdout.split("\n").find((l) => l.startsWith("both\t"))!.split("\t");
	assert.deepEqual(both.slice(4), ["watch=every-turn", "model=haiku"]);
});

test("pick --role <role without agent> runs the source agent with the role's model", () => {
	const sb = sandbox();
	writeFileSync(join(sb.cfg, "roles", "fast.md"), "---\nmodel: haiku\n---\nBe quick.\n");
	const bindir = join(sb.d, "bin");
	mkdirSync(bindir);
	const argsFile = join(sb.d, "args");
	writeFileSync(join(bindir, "codex"), `#!/bin/sh\necho "$*" > ${JSON.stringify(argsFile)}\n`, { mode: 0o755 });
	const session = piFile();
	writeFileSync(session, readFileSync(session, "utf8").replace('"cwd":"/repo"', `"cwd":${JSON.stringify(sb.d)}`));
	const res = spawnSync(BIN, ["pick", "--role", "fast", "--source-kind", "pi", "--session", session, "--source-pane", "w1:p1", "--source-agent", "codex"], { env: { ...sb.env, PATH: `${bindir}:${process.env.PATH}` }, encoding: "utf8" });
	assert.equal(res.status, 0, res.stderr);
	assert.equal(readFileSync(argsFile, "utf8"), "--model haiku\n");
});

test("S6: roles shows a role's model; help --json shows role models and agent model flags", () => {
	const sb = sandboxWithRole();
	const res = sb.run(["roles"]);
	assert.equal(res.status, 0, res.stderr);
	const fast = res.stdout.split("\n").find((l) => l.startsWith("fast\t"))!.split("\t");
	assert.deepEqual(fast.slice(1, 3), ["claude", "Be quick."]);
	assert.equal(fast[4], "model=haiku");
	const json = JSON.parse(sb.run(["help", "--json"]).stdout);
	assert.equal(json.roles.find((r: { name: string }) => r.name === "fast").model, "haiku");
	assert.equal(json.agents.find((a: { name: string }) => a.name === "claude").model, "--model");
	assert.match(json.slashCommand, / \[--from\] \[--model <id>\] /);
});
