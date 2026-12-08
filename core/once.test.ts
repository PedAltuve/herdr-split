/** `/split --once` plumbing (issue #29): flag, role key, validation, help. */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSplitCommand } from "./command.ts";
import { listRoles, loadRoles, resolveOnce, type Role } from "./roles.ts";
import { listAgents, UsageError } from "./split.ts";

const BIN = fileURLToPath(new URL("../bin/herdr-split", import.meta.url));
const NEEDS = "herdr-split: --once needs a prompt or a role: the split closes after its first turn\n";
const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const made: string[] = [];
const dir = () => {
	const d = mkdtempSync(join(tmpdir(), "herdr-split-once-"));
	made.push(d);
	return d;
};
const runnerAlive = (d: string) => spawnSync("pgrep", ["-f", `notify .*--notice-file ${d}`]).status === 0;

// R2-003/R3-006: no detached `notify --once` runner outlives its test (the fake herdr ends it), and the temp directories are removed.
afterEach(async () => {
	const alive: string[] = [];
	for (const d of made.splice(0)) {
		const end = Date.now() + 15000;
		while (runnerAlive(d) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
		if (runnerAlive(d)) alive.push(d);
		else rmSync(d, { recursive: true, force: true });
	}
	assert.deepEqual(alive, [], "a notify runner is still polling");
});

const agents = listAgents();
const roles = listRoles(undefined, agents);
const parse = (text: string) => parseSplitCommand(text, agents, roles);
const fails = (text: string, message: string) => assert.throws(() => parse(text), (e) => e instanceof UsageError && e.message === message, text);

// ---- S5 parser ----

test("S5: --once takes no value and is read only before the prompt", () => {
	assert.deepEqual(parse("gentle --once"), { agent: "gentle", once: true });
	assert.deepEqual(parse("--once judge"), { agent: "judge", once: true });
	assert.deepEqual(parse("gentle judge --once --from --model opus --name rev review PR 4"), { agent: "gentle", role: "judge", once: true, from: true, model: "opus", name: "rev", prompt: "review PR 4" });
	assert.deepEqual(parse("gentle fix --once"), { agent: "gentle", prompt: "fix --once" });
});

test("--once given twice on the CLI exits 2 like the /split parser, before any pane is touched", () => {
	for (const run of [launch, split, pick]) {
		const sb = sandbox();
		const res = run(sb, "--agent", "claude", "--once", "--once", "--prompt", "go");
		assert.deepEqual([res.status, res.stdout, res.stderr], [2, "", "herdr-split: --once can be given only once\n"], run.name);
		assert.deepEqual(sb.readCalls(), [], run.name);
	}
});

test("S5: --once=<v> and a repeated --once are UsageErrors", () => {
	fails("gentle --once=true", "--once takes no value");
	fails("gentle --once=", "--once takes no value");
	fails("gentle --once --once", "--once can be given only once");
});

test("S8 preserve: /split gentle --from and --model are still parsed without once", () => {
	assert.deepEqual(parse("gentle --from"), { agent: "gentle", from: true });
	assert.deepEqual(parse("gentle --model opus"), { agent: "gentle", model: "opus" });
});

// ---- S5 roles ----

const role = (over: Partial<Role> = {}): Role => ({ name: "r", prompt: "x", source: "s", ...over });

test("S5: resolveOnce — the flag wins, a personal role's once turns it on, a project role's never does", () => {
	assert.equal(resolveOnce(true, undefined), true);
	assert.equal(resolveOnce(false, undefined), false);
	assert.equal(resolveOnce(false, role()), false);
	assert.equal(resolveOnce(false, role({ once: true })), true);
	assert.equal(resolveOnce(false, role({ once: false })), false);
	assert.equal(resolveOnce(false, role({ once: true, project: true })), false);
	assert.equal(resolveOnce(true, role({ once: true, project: true })), true);
	assert.equal(resolveOnce(true, role({ once: false })), true);
});

test("S5: role files and roles.json read once: true|false; anything else is an error naming it", () => {
	const d = dir();
	mkdirSync(join(d, "roles"));
	writeFileSync(join(d, "roles.json"), JSON.stringify({ a: { prompt: "x", once: true }, b: { prompt: "x", once: false }, c: { prompt: "x" } }));
	writeFileSync(join(d, "roles", "t.md"), "---\nonce: true\n---\nGo.\n");
	writeFileSync(join(d, "roles", "f.md"), "---\nonce: false\n---\nGo.\n");
	writeFileSync(join(d, "roles", "bad.md"), "---\nonce: yes\n---\nGo.\n");
	const loaded = loadRoles(join(d, "roles.json"), listAgents(), d);
	const once = Object.fromEntries(loaded.roles.map((r) => [r.name, r.once]));
	assert.equal(once.a, true);
	assert.equal(once.b, false);
	assert.equal(once.c, undefined);
	assert.equal(once.t, true);
	assert.equal(once.f, false);
	assert.equal(once.bad, undefined);
	assert.deepEqual(loaded.skipped.map((s) => s.reason), ['front-matter "once" must be true or false, got "yes"']);
	for (const bad of ["yes", 1, "true", null]) {
		writeFileSync(join(d, "roles.json"), JSON.stringify({ a: { prompt: "x", once: bad } }));
		assert.throws(() => loadRoles(join(d, "roles.json"), listAgents(), d), (e) => e instanceof UsageError && e.message === `Role "a" "once" must be true or false, got ${JSON.stringify(bad)} (roles.json)`);
	}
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
// Once every pane split so far got its notice, a later \`agent get\` (a --once runner waiting for the turn) finds the pane gone, so the runner ends.
if (k === "agent get") {
  const rows = fs.readFileSync(${JSON.stringify(calls)}, "utf8").split("\\n").filter(Boolean).map((l) => JSON.parse(l));
  const notices = rows.filter((r) => r[1] === "run" && String(r[3]).startsWith("[herdr-split]")).length;
  if (notices >= rows.filter((r) => r[0] === "pane" && r[1] === "split").length) {
    process.stderr.write('{"error":{"code":"pane_not_found"}}');
    process.exit(1);
  }
}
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
	const run = (args: string[], extra: Record<string, string> = {}) => spawnSync(BIN, args, { env: { ...env, ...extra }, encoding: "utf8" });
	return { d, cfg, env, readCalls, run };
}
type Sandbox = ReturnType<typeof sandbox>;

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
const SRC = ["--source-kind", "pi", "--session", "", "--source-agent", "gentle-shell"];
const launch = (sb: Sandbox, ...extra: string[]) => sb.run(["launch", "--source-kind", "pi", "--session", piFile(), "--cut", "a1", "--source-agent", "gentle-shell", ...extra]);
const split = (sb: Sandbox, ...extra: string[]) => sb.run(["split", "--source-kind", "pi", "--session", piFile(), "--source-agent", "gentle-shell", ...extra]);
const pick = (sb: Sandbox, ...extra: string[]) => sb.run(["pick", "--source-kind", "pi", "--session", piFile(), "--source-pane", "w1:p1", "--source-agent", "gentle-shell", ...extra], { PATH: `${join(sb.d, "nobin")}:${process.env.PATH}` });
void SRC;

test("S2: --once without a prompt and without a role exits 2 before any pane, prompt file or link", () => {
	for (const run of [launch, split, pick]) {
		const sb = sandbox();
		const res = run(sb, "--agent", "claude", "--once");
		assert.equal(res.status, 2, run.name);
		assert.equal(res.stdout, "");
		assert.equal(res.stderr, NEEDS);
		assert.deepEqual(sb.readCalls(), []);
		assert.equal(existsSync(join(sb.d, "herdr-split")), false, "no prompt file or notice");
		assert.equal(existsSync(join(sb.d, "state")), false, "no link");
	}
});

test("S2: a personal role's once: true without a prompt is fine for a role, but a blank prompt still fails", () => {
	const sb = sandbox();
	writeFileSync(join(sb.cfg, "roles", "once.md"), "---\nagent: claude\nonce: true\n---\nGo.\n");
	const res = launch(sb, "--role", "once");
	assert.equal(res.status, 0, res.stderr);
	assert.equal(JSON.parse(res.stdout).once, true);
	const blank = launch(sandbox(), "--agent", "claude", "--once", "--prompt", "   ");
	assert.equal(blank.status, 2);
	assert.equal(blank.stderr, NEEDS);
});

test("S5: --once with a prompt or a role works; launch prints once: true only when on", () => {
	const flagged = launch(sandbox(), "--agent", "claude", "--once", "--prompt", "fix it");
	assert.equal(flagged.status, 0, flagged.stderr);
	assert.equal(JSON.parse(flagged.stdout).once, true);
	const sb = sandbox();
	const withRole = launch(sb, "--agent", "claude", "--role", "judge", "--once");
	assert.equal(withRole.status, 0, withRole.stderr);
	assert.equal(JSON.parse(withRole.stdout).once, true);
	const plain = launch(sandbox(), "--agent", "claude");
	assert.equal(plain.status, 0, plain.stderr);
	assert.equal("once" in JSON.parse(plain.stdout), false);
});

test("S5: a project role's once: true is inert without --once; with it it applies", () => {
	const sb = sandbox();
	const repo = join(sb.d, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	mkdirSync(join(repo, ".herdr-split", "roles"), { recursive: true });
	writeFileSync(join(repo, ".herdr-split", "roles", "proj.md"), "---\nagent: claude\nonce: true\n---\nGo.\n");
	const inRepo = (extra: string[]) => spawnSync(BIN, ["launch", "--source-kind", "pi", "--session", piFile(), "--cut", "a1", "--source-agent", "gentle-shell", "--role", "proj", ...extra], { env: sb.env, cwd: repo, encoding: "utf8" });
	const off = inRepo([]);
	assert.equal(off.status, 0, off.stderr);
	assert.equal("once" in JSON.parse(off.stdout), false);
	const on = inRepo(["--once"]);
	assert.equal(on.status, 0, on.stderr);
	assert.equal(JSON.parse(on.stdout).once, true);
});

test("S5: split passes the effective once to pick, from the flag or a personal role", () => {
	const sb = sandbox();
	const flagged = split(sb, "--agent", "claude", "--once", "--prompt", "fix it");
	assert.equal(flagged.status, 0, flagged.stderr);
	assert.match(sb.readCalls().find((c) => c[1] === "run")![3]!, /'pick' '--agent' 'claude' .*'--once'/);
	const sb2 = sandbox();
	writeFileSync(join(sb2.cfg, "roles", "once.md"), "---\nagent: claude\nonce: true\n---\nGo.\n");
	assert.match(split(sb2, "--role", "once").status === 0 ? sb2.readCalls().find((c) => c[1] === "run")![3]! : "", /'--once'/);
	const sb3 = sandbox();
	assert.equal(split(sb3, "--agent", "claude").status, 0);
	assert.doesNotMatch(sb3.readCalls().find((c) => c[1] === "run")![3]!, /--once/);
});

test("S5: --args-from-transcript reads --once from the last /split and conflicts with an explicit --once", () => {
	const sb = sandbox();
	const t = join(sb.d, "claude.jsonl");
	const write = (args: string) =>
		writeFileSync(
			t,
			jsonl([
				{ type: "user", uuid: "u", parentUuid: null, sessionId: "sid", cwd: "/repo", message: { role: "user", content: "hi" } },
				{ type: "user", uuid: "s1", parentUuid: "u", sessionId: "sid", cwd: "/repo", message: { role: "user", content: `<command-name>/split</command-name><command-args>${args}</command-args>` } },
			]),
		);
	write("codex --once review");
	const ok = sb.run(["split", "--source-kind", "claude", "--session", t, "--source-agent", "claude", "--args-from-transcript"]);
	assert.equal(ok.status, 0, ok.stderr);
	assert.match(sb.readCalls().find((c) => c[1] === "run")![3]!, /'pick' '--agent' 'codex' .*'--once'/);
	const sb2 = sandbox();
	write("codex --once");
	const bad = sb2.run(["split", "--source-kind", "claude", "--session", t, "--source-agent", "claude", "--args-from-transcript"]);
	assert.equal(bad.status, 2);
	assert.match(bad.stderr, /^herdr-split: --once needs a prompt or a role: the split closes after its first turn\n/);
	assert.deepEqual(sb2.readCalls(), []);
	const mixed = sb2.run(["split", "--source-kind", "claude", "--session", t, "--once", "--args-from-transcript"]);
	assert.equal(mixed.status, 2);
	assert.equal(mixed.stderr, "herdr-split: --args-from-transcript cannot be combined with --agent, --role, --name, --model, --prompt, --pick or --once\n");
});

test("S5: other commands reject --once (notify takes it internally, see once-run.test.ts)", () => {
	for (const command of ["agents", "roles", "help", "note", "watch"]) {
		const res = sandbox().run([command, "--once"]);
		assert.equal(res.status, 2, command);
		assert.equal(res.stderr, `herdr-split: ${command} does not take --once\n`);
	}
});

test("S8: roles shows a trailing once=true tag after model=; help --json roles carry once", () => {
	const sb = sandbox();
	writeFileSync(join(sb.cfg, "roles", "one.md"), "---\nagent: claude\nmodel: haiku\nonce: true\n---\nBe quick.\n");
	writeFileSync(join(sb.cfg, "roles", "solo.md"), "---\nonce: true\n---\nBe quick.\n");
	writeFileSync(join(sb.cfg, "roles", "off.md"), "---\nonce: false\n---\nBe quick.\n");
	const lines = sb.run(["roles"]).stdout.split("\n");
	const cols = (name: string) => lines.find((l) => l.startsWith(`${name}\t`))!.split("\t");
	assert.deepEqual(cols("one").slice(4), ["model=haiku", "once=true"]);
	assert.deepEqual(cols("solo").slice(4), ["once=true"]);
	assert.deepEqual(cols("off").slice(4), []);
	assert.deepEqual(cols("judge").slice(4), []);
	const json = JSON.parse(sb.run(["help", "--json"]).stdout);
	const byName = (n: string) => json.roles.find((r: { name: string }) => r.name === n);
	assert.equal(byName("one").once, true);
	assert.equal(byName("judge").once, undefined);
	assert.match(json.slashCommand, / \[--model <id>\] \[--once\] \[--watch\[=every-turn\]\] /);
	assert.ok(json.commands.find((c: { name: string }) => c.name === "launch").options.some((o: { flag: string }) => o.flag === "--once"));
	assert.ok(json.commands.find((c: { name: string }) => c.name === "split").options.some((o: { flag: string }) => o.flag === "--once"));
});
