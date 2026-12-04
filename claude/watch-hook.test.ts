import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/herdr-split", import.meta.url));

/** Temp state/config dirs and a stub herdr that logs each call as one JSON line. */
function sandbox() {
	const dir = mkdtempSync(join(tmpdir(), "herdr-split-hook-"));
	const calls = join(dir, "calls.jsonl");
	const fake = join(dir, "herdr");
	writeFileSync(fake, `#!/usr/bin/env node\nrequire("fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nprocess.stdout.write("{}");\n`);
	chmodSync(fake, 0o755);
	const env = { ...process.env, HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SPLIT_HERDR: fake, TMPDIR: dir, XDG_CONFIG_HOME: join(dir, "cfg"), XDG_STATE_HOME: join(dir, "state") };
	const readCalls = (): string[][] => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
	return { dir, env, readCalls, link: join(dir, "state", "herdr-split", "watch") };
}

const cli = (sb: ReturnType<typeof sandbox>, args: string[], input = "", env: Record<string, string | undefined> = {}) =>
	spawnSync(BIN, args, { env: { ...sb.env, ...env }, input, encoding: "utf8" });
const open = (sb: ReturnType<typeof sandbox>, link: string, mode = "on-demand", source = "w1:p1") =>
	assert.equal(cli(sb, ["watch", "open", "--link", link, "--observer", "w1:p7", "--source-pane", source, "--mode", mode]).status, 0);
const hook = (sb: ReturnType<typeof sandbox>, event: string, payload: unknown, env: Record<string, string | undefined> = {}) =>
	cli(sb, ["watch-hook", "claude", event], typeof payload === "string" ? payload : JSON.stringify(payload), env);
const turns = (sb: ReturnType<typeof sandbox>, link: string) => readFileSync(join(sb.link, link, "turns.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

async function until<T>(fn: () => T | undefined, ms = 5000): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = fn();
		if (v !== undefined) return v;
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 50));
	}
}

test("S7: the hooks are a silent no-op without HERDR_PANE_ID or without an open link of this pane", () => {
	const sb = sandbox();
	for (const event of ["prompt", "stop"]) {
		const noPane = hook(sb, event, { session_id: "s1", prompt: "hi" }, { HERDR_PANE_ID: undefined });
		assert.deepEqual([noPane.status, noPane.stdout, noPane.stderr], [0, "", ""]);
		const noLink = hook(sb, event, { session_id: "s1", prompt: "hi" });
		assert.deepEqual([noLink.status, noLink.stdout, noLink.stderr], [0, "", ""]);
	}
	open(sb, "other", "on-demand", "w9:p9");
	const foreign = hook(sb, "prompt", { session_id: "s1", prompt: "hi" });
	assert.deepEqual([foreign.status, foreign.stdout, foreign.stderr], [0, "", ""]);
	assert.equal(existsSync(join(sb.link, "other", "prompt-s1.txt")), false);
	assert.equal(existsSync(join(sb.link, "other", "turns.jsonl")), false);
});

test("S7/S5: the prompt hook prints the pending notes once and keeps the prompt in the link's owner-only state", () => {
	const sb = sandbox();
	open(sb, "rev");
	assert.equal(cli(sb, ["note", "--link", "rev", "--from", "obs", "--text", "check the edge case"]).status, 0);
	const first = hook(sb, "prompt", { session_id: "sess-1", prompt: "build it" });
	assert.equal(first.status, 0);
	assert.equal(first.stderr, "");
	assert.match(first.stdout, /Notes from the observer watching this conversation \(link rev\)\./);
	assert.match(first.stdout, /1\. \[obs\] check the edge case/);
	const file = join(sb.link, "rev", "prompt-sess-1.txt");
	assert.equal(readFileSync(file, "utf8"), "build it");
	assert.equal(statSync(file).mode & 0o777, 0o600);
	const second = hook(sb, "prompt", { session_id: "sess-1", prompt: "next one" });
	assert.deepEqual([second.status, second.stdout, second.stderr], [0, "", ""]);
	assert.equal(readFileSync(file, "utf8"), "next one");
});

test("S7: an invalid session_id never reaches a path; the notes still print", () => {
	const sb = sandbox();
	open(sb, "rev");
	cli(sb, ["note", "--link", "rev", "--from", "obs", "--text", "hello"]);
	const r = hook(sb, "prompt", { session_id: "../../x", prompt: "p" });
	assert.equal(r.status, 0);
	assert.match(r.stdout, /\[obs\] hello/);
	assert.match(r.stderr, /^herdr-split: watch-hook: .*session_id/);
	assert.equal(existsSync(join(sb.dir, "x")), false);
});

test("S7: the stop hook forwards the remembered prompt and the last reply to every open link; on-demand does not announce", async () => {
	const sb = sandbox();
	open(sb, "a");
	open(sb, "b");
	hook(sb, "prompt", { session_id: "s1", prompt: "build it" });
	const r = hook(sb, "stop", { session_id: "s1", last_assistant_message: "built" });
	assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""]);
	for (const l of ["a", "b"]) assert.deepEqual(turns(sb, l).map((t) => [t.seq, t.source, t.prompt, t.reply]), [[1, "claude", "build it", "built"]]);
	await new Promise((res) => setTimeout(res, 300));
	assert.deepEqual(sb.readCalls(), []);
});

test("S7: the stop hook consumes the prompt: a second stop without a new prompt forwards nothing", () => {
	const sb = sandbox();
	open(sb, "rev");
	hook(sb, "prompt", { session_id: "s1", prompt: "first" });
	hook(sb, "stop", { session_id: "s1", last_assistant_message: "r1" });
	hook(sb, "stop", { session_id: "s1", last_assistant_message: "r2" });
	assert.deepEqual(turns(sb, "rev").map((t) => [t.prompt, t.reply]), [["first", "r1"]]);
	assert.equal(existsSync(join(sb.link, "rev", "prompt-s1.txt")), false);
});

test("S2/S7: an every-turn link is announced to its observer by a detached send", async () => {
	const sb = sandbox();
	open(sb, "ev", "every-turn");
	hook(sb, "prompt", { session_id: "s1", prompt: "q" });
	hook(sb, "stop", { session_id: "s1", last_assistant_message: "a" });
	const prompt = await until(() => sb.readCalls().find((c) => c[0] === "agent" && c[1] === "prompt"));
	assert.equal(prompt[2], "w1:p7");
	assert.match(prompt[3]!, /^\[herdr-split watch ev\] turn 1 of the source conversation/);
});

test("S7: a stop without a remembered prompt (the turn that opened the link) forwards nothing; a missing reply forwards an empty one", () => {
	const sb = sandbox();
	open(sb, "rev");
	const opening = hook(sb, "stop", { session_id: "fresh", last_assistant_message: "herdr-split: pick the branch point in pane w1:p7" });
	assert.deepEqual([opening.status, opening.stdout, opening.stderr], [0, "", ""]);
	assert.equal(existsSync(join(sb.link, "rev", "turns.jsonl")), false);
	hook(sb, "prompt", { session_id: "fresh", prompt: "q" });
	assert.equal(hook(sb, "stop", { session_id: "fresh" }).status, 0);
	assert.deepEqual(turns(sb, "rev").map((t) => [t.prompt, t.reply]), [["q", ""]]);
});

test("S7: a failing hook never exits non-zero: bad JSON, unknown event or source, broken state", () => {
	const sb = sandbox();
	open(sb, "rev");
	for (const [args, input] of [
		[["watch-hook", "claude", "prompt"], "not json"],
		[["watch-hook", "claude", "stop"], "[1]"],
		[["watch-hook", "claude", "bogus"], "{}"],
		[["watch-hook", "gemini", "prompt"], "{}"],
		[["watch-hook"], "{}"],
	] as const) {
		const r = cli(sb, [...args], input);
		assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
		assert.equal(r.stdout, "");
		assert.match(r.stderr, /^herdr-split: watch-hook: .+\n$/);
	}
	const broken = hook(sb, "prompt", { session_id: "s1", prompt: "p" }, { XDG_STATE_HOME: "/proc/nope/x" });
	assert.equal(broken.status, 0);
});

test("S5/S7: a /split turn never drains the notes and is never forwarded; the next prompt gets the notes", () => {
	const sb = sandbox();
	open(sb, "rev");
	cli(sb, ["note", "--link", "rev", "--from", "obs", "--text", "keep for later"]);
	const split = hook(sb, "prompt", { session_id: "s1", prompt: "/split send rev" });
	assert.deepEqual([split.status, split.stdout, split.stderr], [0, "", ""]);
	const stop = hook(sb, "stop", { session_id: "s1", last_assistant_message: "announced turn 1 of link rev" });
	assert.deepEqual([stop.status, stop.stdout, stop.stderr], [0, "", ""]);
	assert.equal(existsSync(join(sb.link, "rev", "turns.jsonl")), false);
	assert.equal(existsSync(join(sb.link, "rev", "prompt-s1.txt")), false);
	const next = hook(sb, "prompt", { session_id: "s1", prompt: "build it" });
	assert.match(next.stdout, /1\. \[obs\] keep for later/);
	hook(sb, "stop", { session_id: "s1", last_assistant_message: "built" });
	assert.deepEqual(turns(sb, "rev").map((t) => [t.prompt, t.reply]), [["build it", "built"]]);
});

// ---- watch follow-ups S5: only the conversation that opened the link forwards to it and drains from it ----

const openFor = (sb: ReturnType<typeof sandbox>, link: string, session?: string) =>
	assert.equal(cli(sb, ["watch", "open", "--link", link, "--observer", "w1:p7", "--source-pane", "w1:p1", ...(session ? ["--source-session", session] : [])]).status, 0);

test("S5: another conversation in the same pane neither drains the notes nor forwards turns nor keeps prompts; the owner still does", () => {
	const sb = sandbox();
	openFor(sb, "rev", "sA");
	cli(sb, ["note", "--link", "rev", "--from", "obs", "--text", "for sA only"]);
	const foreignPrompt = hook(sb, "prompt", { session_id: "sB", prompt: "other work" });
	assert.deepEqual([foreignPrompt.status, foreignPrompt.stdout, foreignPrompt.stderr], [0, "", ""]);
	assert.equal(existsSync(join(sb.link, "rev", "prompt-sB.txt")), false);
	const foreignStop = hook(sb, "stop", { session_id: "sB", last_assistant_message: "done" });
	assert.deepEqual([foreignStop.status, foreignStop.stdout, foreignStop.stderr], [0, "", ""]);
	assert.equal(existsSync(join(sb.link, "rev", "turns.jsonl")), false);
	const mine = hook(sb, "prompt", { session_id: "sA", prompt: "my work" });
	assert.match(mine.stdout, /1\. \[obs\] for sA only/);
	hook(sb, "stop", { session_id: "sA", last_assistant_message: "mine done" });
	assert.deepEqual(turns(sb, "rev").map((t) => [t.prompt, t.reply]), [["my work", "mine done"]]);
	const noId = hook(sb, "stop", { last_assistant_message: "x" });
	assert.deepEqual([noId.status, noId.stdout], [0, ""]);
	assert.equal(turns(sb, "rev").length, 1);
});

test("S5: a link opened without a conversation identity (an old link) matches any conversation of its pane", () => {
	const sb = sandbox();
	openFor(sb, "old");
	hook(sb, "prompt", { session_id: "sX", prompt: "p" });
	hook(sb, "stop", { session_id: "sX", last_assistant_message: "r" });
	assert.deepEqual(turns(sb, "old").map((t) => [t.prompt, t.reply]), [["p", "r"]]);
});
