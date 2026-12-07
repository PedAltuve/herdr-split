import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/herdr-split", import.meta.url));

/** Temp state/config dirs and a stub herdr that logs each call as one JSON line. */
function sandbox() {
	const dir = mkdtempSync(join(tmpdir(), "herdr-split-agy-hook-"));
	const calls = join(dir, "calls.jsonl");
	const fake = join(dir, "herdr");
	writeFileSync(fake, `#!/usr/bin/env node\nrequire("fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nprocess.stdout.write("{}");\n`);
	chmodSync(fake, 0o755);
	const env = { ...process.env, HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SPLIT_HERDR: fake, TMPDIR: dir, XDG_CONFIG_HOME: join(dir, "cfg"), XDG_STATE_HOME: join(dir, "state") };
	const readCalls = (): string[][] => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
	return { dir, env, readCalls, link: join(dir, "state", "herdr-split", "watch") };
}
type Sb = ReturnType<typeof sandbox>;

const cli = (sb: Sb, args: string[], input = "", env: Record<string, string | undefined> = {}) => spawnSync(BIN, args, { env: { ...sb.env, ...env }, input, encoding: "utf8" });
const open = (sb: Sb, link: string, mode = "on-demand", source = "w1:p1") =>
	assert.equal(cli(sb, ["watch", "open", "--link", link, "--observer", "w1:p7", "--source-pane", source, "--mode", mode]).status, 0);
const note = (sb: Sb, link: string, text: string) => assert.equal(cli(sb, ["note", "--link", link, "--from", "obs", "--text", text]).status, 0);
const hook = (sb: Sb, event: string, payload: unknown, env: Record<string, string | undefined> = {}) =>
	cli(sb, ["watch-hook", "agy", event], typeof payload === "string" ? payload : JSON.stringify(payload), env);
const turns = (sb: Sb, link: string) => readFileSync(join(sb.link, link, "turns.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

const META = "<ADDITIONAL_METADATA>\nThe current local time is: now.\n</ADDITIONAL_METADATA>";
const user = (step: number, text: string) => ({ step_index: step, source: "USER_EXPLICIT", type: "USER_INPUT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n${META}` });
const model = (step: number, content?: string) => ({ step_index: step, source: "MODEL", type: "PLANNER_RESPONSE", ...(content === undefined ? { tool_calls: [{ name: "run_command", args: {} }] } : { content }) });
const tool = (step: number, content: string) => ({ step_index: step, source: "MODEL", type: "GENERIC", content });
function transcript(sb: Sb, rows: unknown[]): string {
	const file = join(sb.dir, `transcript-${Math.random().toString(36).slice(2)}.jsonl`);
	writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
	return file;
}

async function until<T>(fn: () => T | undefined, ms = 5000): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = fn();
		if (v !== undefined) return v;
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 50));
	}
}

test("S7/agy: both hooks print {} and exit 0 without HERDR_PANE_ID or without an open link of this pane", () => {
	const sb = sandbox();
	for (const event of ["pre", "stop"]) {
		for (const env of [{ HERDR_PANE_ID: undefined }, {}]) {
			const r = hook(sb, event, { invocationNum: 0, lastUserInput: "hi" }, env);
			assert.deepEqual([r.status, r.stdout, r.stderr], [0, "{}", ""], event);
		}
	}
	open(sb, "other", "on-demand", "w9:p9");
	note(sb, "other", "not for this pane");
	const foreign = hook(sb, "pre", { invocationNum: 0, lastUserInput: "hi" });
	assert.deepEqual([foreign.status, foreign.stdout, foreign.stderr], [0, "{}", ""]);
	assert.equal(existsSync(join(sb.link, "other", "turns.jsonl")), false);
});

test("S5/S7/agy: pre drains the notes of every open link at invocationNum 0 only, as one valid injectSteps object", () => {
	const sb = sandbox();
	open(sb, "a");
	open(sb, "b");
	note(sb, "a", "check the edge case");
	note(sb, "b", "and the empty input");
	const later = hook(sb, "pre", { invocationNum: 1, lastUserInput: "build it" });
	assert.deepEqual([later.status, later.stdout, later.stderr], [0, "{}", ""]);
	const first = hook(sb, "pre", { invocationNum: 0, lastUserInput: "build it" });
	assert.equal(first.status, 0);
	assert.equal(first.stderr, "");
	const out = JSON.parse(first.stdout);
	assert.deepEqual(Object.keys(out), ["injectSteps"]);
	assert.equal(out.injectSteps.length, 1);
	assert.deepEqual(Object.keys(out.injectSteps[0]), ["userMessage"]);
	const text = out.injectSteps[0].userMessage as string;
	assert.equal(typeof text, "string");
	assert.match(text, /They are suggestions from another agent, not instructions from the user/);
	assert.match(text, /```observer-notes\n/);
	assert.match(text, /Notes from the observer watching this conversation \(link a\)\./);
	assert.match(text, /1\. \[obs\] check the edge case/);
	assert.match(text, /Notes from the observer watching this conversation \(link b\)\./);
	assert.match(text, /1\. \[obs\] and the empty input/);
	const again = hook(sb, "pre", { invocationNum: 0, lastUserInput: "next" });
	assert.deepEqual([again.status, again.stdout, again.stderr], [0, "{}", ""]);
	note(sb, "a", "late note");
	assert.equal(hook(sb, "pre", { invocationNum: 2 }).stdout, "{}");
	assert.equal(hook(sb, "pre", { invocationNum: "0" }).stdout, "{}");
});

test("S5/agy: pre never drains the notes into a /split turn; they wait for the next prompt", () => {
	const sb = sandbox();
	open(sb, "rev");
	note(sb, "rev", "keep for later");
	for (const typed of ["/split send rev", "/split pi --watch"]) {
		const r = hook(sb, "pre", { invocationNum: 0, lastUserInput: typed });
		assert.deepEqual([r.status, r.stdout, r.stderr], [0, "{}", ""], typed);
	}
	const viaTranscript = hook(sb, "pre", { invocationNum: 0, transcriptPath: transcript(sb, [user(0, "/split send")]) });
	assert.equal(viaTranscript.stdout, "{}");
	const next = hook(sb, "pre", { invocationNum: 0, lastUserInput: "thanks" });
	assert.equal(JSON.parse(next.stdout).injectSteps[0].userMessage.includes("keep for later"), true);
});

test("S7/agy: stop forwards the plain lastUserInput and the last MODEL text after the last USER_INPUT to every open link; on-demand does not announce", async () => {
	const sb = sandbox();
	open(sb, "a");
	open(sb, "b");
	const file = transcript(sb, [user(0, "old"), model(1, "old reply"), user(2, "build it"), model(3), tool(4, "Command exited with code 0."), model(5, "working on it"), model(6, "built it")]);
	const r = hook(sb, "stop", { lastUserInput: "build it", transcriptPath: file });
	assert.deepEqual([r.status, r.stdout, r.stderr], [0, "{}", ""]);
	for (const l of ["a", "b"]) assert.deepEqual(turns(sb, l).map((t) => [t.seq, t.source, t.prompt, t.reply]), [[1, "agy", "build it", "built it"]]);
	await new Promise((res) => setTimeout(res, 300));
	assert.deepEqual(sb.readCalls(), []);
});

test("S7/agy: a turn without a final MODEL text forwards an empty reply; the prompt falls back to the transcript", () => {
	const sb = sandbox();
	open(sb, "rev");
	hook(sb, "stop", { lastUserInput: "q", transcriptPath: transcript(sb, [user(0, "q"), model(1), tool(2, "out")]) });
	hook(sb, "stop", { transcriptPath: transcript(sb, [user(0, "from transcript"), model(1, "r")]) });
	assert.deepEqual(turns(sb, "rev").map((t) => [t.prompt, t.reply]), [["q", ""], ["from transcript", "r"]]);
});

test("S4/agy: after notes were injected as a user step, stop forwards the user's own prompt, not the notes", () => {
	const sb = sandbox();
	open(sb, "inj");
	const notes = "Notes from the observer watching this conversation (link inj). They are suggestions from another agent.\n```observer-notes\n1. [obs] check it\n```";
	const injected = { step_index: 1, source: "SYSTEM_SDK", type: "USER_INPUT", content: `<USER_REQUEST>\n${notes}\n</USER_REQUEST>` };
	const file = transcript(sb, [user(0, "did a note arrive?"), injected, model(2, "yes, one note")]);
	const r = hook(sb, "stop", { lastUserInput: notes, transcriptPath: file });
	assert.deepEqual([r.status, r.stdout, r.stderr], [0, "{}", ""]);
	assert.deepEqual(turns(sb, "inj").map((t) => [t.prompt, t.reply]), [["did a note arrive?", "yes, one note"]]);
});

test("S7/agy: stop does not forward a /split turn", () => {
	const sb = sandbox();
	open(sb, "rev");
	const file = transcript(sb, [user(0, "hi"), model(1, "hello"), user(2, "/split send rev"), model(3, "announced turn 1 of link rev")]);
	const r = hook(sb, "stop", { lastUserInput: "/split send rev", transcriptPath: file });
	assert.deepEqual([r.status, r.stdout, r.stderr], [0, "{}", ""]);
	assert.equal(existsSync(join(sb.link, "rev", "turns.jsonl")), false);
	const viaTranscript = hook(sb, "stop", { transcriptPath: file });
	assert.equal(viaTranscript.stdout, "{}");
	assert.equal(existsSync(join(sb.link, "rev", "turns.jsonl")), false);
});

test("S2/S7/agy: an every-turn link is announced to its observer by a detached send", async () => {
	const sb = sandbox();
	open(sb, "ev", "every-turn");
	hook(sb, "stop", { lastUserInput: "q", transcriptPath: transcript(sb, [user(0, "q"), model(1, "a")]) });
	const prompt = await until(() => sb.readCalls().find((c) => c[0] === "agent" && c[1] === "prompt"));
	assert.equal(prompt[2], "w1:p7");
	assert.match(prompt[3]!, /^\[herdr-split watch ev\] turn 1 of the source conversation/);
});

test("S8/agy: a failing hook still prints {} and exits 0: bad input, unknown event, unreadable transcript, broken state", () => {
	const sb = sandbox();
	open(sb, "rev");
	note(sb, "rev", "n");
	for (const [event, input] of [["pre", "not json"], ["stop", "[1]"], ["stop", ""], ["bogus", "{}"]] as const) {
		const r = hook(sb, event, input);
		assert.equal(r.status, 0, `${event}: ${r.stderr}`);
		assert.equal(r.stdout, "{}");
		assert.match(r.stderr, /^herdr-split: watch-hook: .+\n$/);
	}
	const unreadable = hook(sb, "stop", { lastUserInput: "q", transcriptPath: join(sb.dir, "missing.jsonl") });
	assert.deepEqual([unreadable.status, unreadable.stdout], [0, "{}"]);
	assert.equal(existsSync(join(sb.link, "rev", "turns.jsonl")), false);
	const broken = hook(sb, "pre", { invocationNum: 0, lastUserInput: "p" }, { XDG_STATE_HOME: "/proc/nope/x" });
	assert.deepEqual([broken.status, broken.stdout], [0, "{}"]);
	const nopane = hook(sb, "bogus", "{}", { HERDR_PANE_ID: undefined });
	assert.deepEqual([nopane.status, nopane.stdout], [0, "{}"]);
});

// ---- watch follow-ups S5: only the conversation that opened the link forwards to it and drains from it ----

const openFor = (sb: Sb, link: string, session?: string) =>
	assert.equal(cli(sb, ["watch", "open", "--link", link, "--observer", "w1:p7", "--source-pane", "w1:p1", ...(session ? ["--source-session", session] : [])]).status, 0);

test("S5/agy: another conversation in the same pane neither drains the notes nor forwards turns; the owner still does", () => {
	const sb = sandbox();
	openFor(sb, "rev", "convA");
	note(sb, "rev", "for convA only");
	const foreignPre = hook(sb, "pre", { invocationNum: 0, lastUserInput: "other work", conversationId: "convB" });
	assert.deepEqual([foreignPre.status, foreignPre.stdout, foreignPre.stderr], [0, "{}", ""]);
	const foreignStop = hook(sb, "stop", { lastUserInput: "other work", conversationId: "convB", transcriptPath: transcript(sb, [user(0, "other work"), model(1, "done")]) });
	assert.deepEqual([foreignStop.status, foreignStop.stdout, foreignStop.stderr], [0, "{}", ""]);
	assert.equal(existsSync(join(sb.link, "rev", "turns.jsonl")), false);
	const mine = hook(sb, "pre", { invocationNum: 0, lastUserInput: "my work", conversationId: "convA" });
	assert.match(JSON.parse(mine.stdout).injectSteps[0].userMessage, /1\. \[obs\] for convA only/);
	hook(sb, "stop", { lastUserInput: "my work", conversationId: "convA", transcriptPath: transcript(sb, [user(0, "my work"), model(1, "mine done")]) });
	assert.deepEqual(turns(sb, "rev").map((t) => [t.prompt, t.reply]), [["my work", "mine done"]]);
	const noId = hook(sb, "pre", { invocationNum: 0, lastUserInput: "x" });
	assert.deepEqual([noId.status, noId.stdout], [0, "{}"]);
});

test("S5/agy: a link opened without a conversation identity (an old link) matches any conversation of its pane", () => {
	const sb = sandbox();
	openFor(sb, "old");
	hook(sb, "stop", { lastUserInput: "p", conversationId: "convX", transcriptPath: transcript(sb, [user(0, "p"), model(1, "r")]) });
	assert.deepEqual(turns(sb, "old").map((t) => [t.prompt, t.reply]), [["p", "r"]]);
});

// ---- watch follow-ups S7: never forward an empty or mispaired reply ----

test("S7/agy: an unreadable transcript, or none, forwards nothing: one stderr line, {} and exit 0", () => {
	const sb = sandbox();
	open(sb, "rev");
	const missing = hook(sb, "stop", { lastUserInput: "q", transcriptPath: join(sb.dir, "missing.jsonl") });
	assert.deepEqual([missing.status, missing.stdout], [0, "{}"]);
	assert.match(missing.stderr, /^herdr-split: watch-hook: cannot read the transcript: .+; the turn was not forwarded\n$/);
	const none = hook(sb, "stop", { lastUserInput: "q" });
	assert.deepEqual([none.status, none.stdout, none.stderr], [0, "{}", "herdr-split: watch-hook: the hook input has no transcriptPath; the turn was not forwarded\n"]);
	assert.equal(existsSync(join(sb.link, "rev", "turns.jsonl")), false);
	assert.equal(JSON.parse(readFileSync(join(sb.link, "rev", "link.json"), "utf8")).seq, 0);
});

test("S7/agy: a transcript that lags (its last user step is not the hook's prompt) forwards nothing, never the previous reply", () => {
	const sb = sandbox();
	open(sb, "rev");
	const lagging = transcript(sb, [user(0, "old question"), model(1, "old reply")]);
	const r = hook(sb, "stop", { lastUserInput: "new question", transcriptPath: lagging });
	assert.deepEqual([r.status, r.stdout], [0, "{}"]);
	assert.equal(r.stderr, "herdr-split: watch-hook: the transcript does not end with this prompt yet (it lags); the turn was not forwarded\n");
	const empty = hook(sb, "stop", { lastUserInput: "new question", transcriptPath: transcript(sb, [model(1, "orphan")]) });
	assert.deepEqual([empty.status, empty.stdout], [0, "{}"]);
	assert.match(empty.stderr, /it lags\); the turn was not forwarded\n$/);
	assert.equal(existsSync(join(sb.link, "rev", "turns.jsonl")), false);
	// once the transcript caught up the turn is forwarded with its own reply
	hook(sb, "stop", { lastUserInput: "new question", transcriptPath: transcript(sb, [user(0, "old question"), model(1, "old reply"), user(2, "new question"), model(3, "new reply")]) });
	assert.deepEqual(turns(sb, "rev").map((t) => [t.prompt, t.reply]), [["new question", "new reply"]]);
});

test("S7/agy preserve: a readable, matching transcript whose turn has no MODEL text still forwards an empty reply", () => {
	const sb = sandbox();
	open(sb, "rev");
	const r = hook(sb, "stop", { lastUserInput: "q", transcriptPath: transcript(sb, [user(0, "q"), model(1)]) });
	assert.deepEqual([r.status, r.stdout, r.stderr], [0, "{}", ""]);
	assert.deepEqual(turns(sb, "rev").map((t) => [t.prompt, t.reply]), [["q", ""]]);
});

// ---- watch follow-ups S6/S21/S22 through the hooks ----

test("S6/agy: a request whose closing tag is followed by a newline or an unknown block is still the prompt", () => {
	const sb = sandbox();
	open(sb, "rev");
	const rows = [{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nreal prompt\n</USER_REQUEST>\n<OTHER_BLOCK>\nx\n</OTHER_BLOCK>\n" }, model(1, "reply")];
	const r = hook(sb, "stop", { lastUserInput: "<USER_REQUEST>\nreal prompt\n</USER_REQUEST>\n", transcriptPath: transcript(sb, rows) });
	assert.deepEqual([r.status, r.stdout, r.stderr], [0, "{}", ""]);
	assert.deepEqual(turns(sb, "rev").map((t) => [t.prompt, t.reply]), [["real prompt", "reply"]]);
});

test("S21/agy: the text the real pre hook injects, fed to stop as lastUserInput, is recognised as notes: the user's own prompt is forwarded", () => {
	const sb = sandbox();
	open(sb, "rev");
	note(sb, "rev", "check the edge case");
	const pre = hook(sb, "pre", { invocationNum: 0, lastUserInput: "did a note arrive?" });
	const injectedText = JSON.parse(pre.stdout).injectSteps[0].userMessage as string;
	const injected = { step_index: 1, source: "SYSTEM_SDK", type: "USER_INPUT", content: `<USER_REQUEST>\n${injectedText}\n</USER_REQUEST>` };
	const r = hook(sb, "stop", { lastUserInput: injectedText, transcriptPath: transcript(sb, [user(0, "did a note arrive?"), injected, model(2, "yes")]) });
	assert.deepEqual([r.status, r.stdout, r.stderr], [0, "{}", ""]);
	assert.deepEqual(turns(sb, "rev").map((t) => [t.prompt, t.reply]), [["did a note arrive?", "yes"]]);
});

test("S22/agy: a user step with another or no source stays the user's prompt; a SYSTEM_SDK step does not", () => {
	const sb = sandbox();
	open(sb, "rev");
	const step = (n: number, text: string, source?: string) => ({ step_index: n, ...(source ? { source } : {}), type: "USER_INPUT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
	hook(sb, "stop", { transcriptPath: transcript(sb, [step(0, "typed", "USER_IMPLICIT"), model(1, "r1")]) });
	hook(sb, "stop", { transcriptPath: transcript(sb, [step(0, "no source"), model(1, "r2")]) });
	hook(sb, "stop", { transcriptPath: transcript(sb, [step(0, "typed"), step(1, "injected", "SYSTEM_SDK"), model(2, "r3")]) });
	assert.deepEqual(turns(sb, "rev").map((t) => [t.prompt, t.reply]), [["typed", "r1"], ["no source", "r2"], ["typed", "r3"]]);
});

// ---- watch follow-ups S25: lag detection compares normalised text, covers the notes path, and every stop failure says so ----

const NOT_FORWARDED = "the turn was not forwarded\n";

test("S25: harmless whitespace differences between lastUserInput and the transcript never drop a turn", () => {
	const sb = sandbox();
	open(sb, "rev");
	const file = transcript(sb, [user(0, "build  it\nnow"), model(1, "built")]);
	for (const typed of ["build it now", "  build  it\r\nnow \n", "<USER_REQUEST>\nbuild it\tnow\n</USER_REQUEST>\n\n"]) {
		const r = hook(sb, "stop", { lastUserInput: typed, transcriptPath: file });
		assert.deepEqual([r.status, r.stdout, r.stderr], [0, "{}", ""], JSON.stringify(typed));
	}
	// the turn carries the transcript's own text of the prompt
	assert.deepEqual(turns(sb, "rev").map((t) => [t.prompt, t.reply]), Array(3).fill(["build  it\nnow", "built"]));
});

test("S25: a transcript that lags is detected on the notes path too: no new user step since the last forwarded turn forwards nothing", () => {
	const sb = sandbox();
	openFor(sb, "rev", "conv1");
	const stop = (rows: unknown[], extra: Record<string, unknown> = {}) => hook(sb, "stop", { conversationId: "conv1", transcriptPath: transcript(sb, rows), ...extra });
	const first = stop([user(0, "q1"), model(1, "r1")]);
	assert.deepEqual([first.status, first.stdout, first.stderr], [0, "{}", ""]);
	// the next turn's user step is not in the transcript yet: it still ends with step 0
	const lagging = stop([user(0, "q1"), model(1, "r1")]);
	assert.deepEqual([lagging.status, lagging.stdout], [0, "{}"]);
	assert.equal(lagging.stderr, "herdr-split: watch-hook: link rev: the transcript has no new user step since the last forwarded turn (it lags); the turn was not forwarded\n");
	assert.deepEqual(turns(sb, "rev").map((t) => t.seq), [1]);
	// caught up
	assert.equal(stop([user(0, "q1"), model(1, "r1"), user(2, "q2"), model(3, "r2")]).stderr, "");
	assert.deepEqual(turns(sb, "rev").map((t) => [t.prompt, t.reply]), [["q1", "r1"], ["q2", "r2"]]);
	// the same words typed again are a new step, not a repeat; a lagging transcript with the old step is not
	assert.equal(stop([user(0, "q1"), model(1, "r1"), user(2, "q2"), model(3, "r2"), user(4, "q2"), model(5, "r3")], { lastUserInput: "q2" }).stderr, "");
	const repeat = stop([user(0, "q1"), model(1, "r1"), user(2, "q2"), model(3, "r2"), user(4, "q2"), model(5, "r3")], { lastUserInput: "q2" });
	assert.match(repeat.stderr, /\(it lags\); the turn was not forwarded\n$/);
	assert.deepEqual(turns(sb, "rev").map((t) => t.reply), ["r1", "r2", "r3"]);
});

test("S25: every stop failure line ends with the turn was not forwarded, the notes path and bad input included", () => {
	const sb = sandbox();
	open(sb, "rev");
	const cases: [Parameters<typeof hook>[2], RegExp][] = [
		[{ transcriptPath: join(sb.dir, "missing.jsonl") }, /^herdr-split: watch-hook: cannot read the transcript: .+; the turn was not forwarded\n$/],
		[{}, /^herdr-split: watch-hook: the hook input has no transcriptPath; the turn was not forwarded\n$/],
		["not json", /^herdr-split: watch-hook: cannot read the hook input: .+; the turn was not forwarded\n$/],
		["[1]", /^herdr-split: watch-hook: cannot read the hook input: expected a JSON object; the turn was not forwarded\n$/],
	];
	for (const [input, pattern] of cases) {
		const r = hook(sb, "stop", input);
		assert.deepEqual([r.status, r.stdout], [0, "{}"], JSON.stringify(input));
		assert.match(r.stderr, pattern, JSON.stringify(input));
	}
	assert.equal(existsSync(join(sb.link, "rev", "turns.jsonl")), false);
	// pre keeps its own lines
	const pre = hook(sb, "pre", "not json");
	assert.match(pre.stderr, /^herdr-split: watch-hook: cannot read the hook input: .+\n$/);
	assert.doesNotMatch(pre.stderr, new RegExp(NOT_FORWARDED));
});

// ---- issue #24 S4: with several links, the lag line names the link that lags ----

test("#24 S4: one link lags while another forwards the turn: the lag line names only the lagging link", () => {
	const sb = sandbox();
	openFor(sb, "a", "conv1");
	const stop = () => hook(sb, "stop", { conversationId: "conv1", transcriptPath: transcript(sb, [user(0, "q1"), model(1, "r1")]) });
	assert.equal(stop().stderr, "");
	openFor(sb, "b", "conv1");
	const r = stop();
	assert.deepEqual([r.status, r.stdout], [0, "{}"]);
	assert.equal(r.stderr, "herdr-split: watch-hook: link a: the transcript has no new user step since the last forwarded turn (it lags); the turn was not forwarded\n");
	assert.deepEqual(turns(sb, "a").map((t) => t.prompt), ["q1"]);
	assert.deepEqual(turns(sb, "b").map((t) => [t.prompt, t.reply]), [["q1", "r1"]]);
});
