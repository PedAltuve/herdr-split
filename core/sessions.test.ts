import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyUserText, lastSplitArgs, readSession, writeClaudeBranch, renderTranscript } from "./sessions.ts";

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

function tmp(name: string, body: string): string {
	const dir = mkdtempSync(join(tmpdir(), "herdr-split-test-"));
	const file = join(dir, name);
	writeFileSync(file, body);
	return file;
}

const piRows = [
	{ type: "session", id: "sess", cwd: "/repo" },
	{ type: "model_change", id: "m1", parentId: null },
	{ type: "message", id: "u1", parentId: "m1", message: { role: "user", content: [{ type: "text", text: "first ask" }] } },
	{ type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command: "ls" } }] } },
	{ type: "message", id: "r1", parentId: "a1", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "file.txt" }] } },
	{ type: "message", id: "a1b", parentId: "r1", message: { role: "assistant", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "done one" }] } },
	{ type: "custom", id: "c1", parentId: "a1b", customType: "pi-stamp" },
	{ type: "message", id: "u2", parentId: "c1", message: { role: "user", content: "second ask" } },
	{ type: "message", id: "a2", parentId: "u2", message: { role: "assistant", content: [{ type: "text", text: "done two" }] } },
	// abandoned sibling branch from u1's turn
	{ type: "message", id: "x1", parentId: "a1b", message: { role: "user", content: "abandoned" } },
];

test("pi: turns follow the leaf path and end before the next prompt", () => {
	const s = readSession("pi", tmp("p.jsonl", jsonl(piRows)), "a2");
	assert.equal(s.cwd, "/repo");
	assert.deepEqual(
		s.turns.map((t) => [t.index, t.prompt, t.cutId]),
		[
			[1, "first ask", "c1"],
			[2, "second ask", "a2"],
		],
	);
});

test("pi: default leaf is the last entry", () => {
	const s = readSession("pi", tmp("p.jsonl", jsonl(piRows)));
	assert.deepEqual(s.turns.map((t) => t.prompt), ["first ask", "abandoned"]);
});

test("pi: transcript up to a cut renders text, tool calls and results, never thinking", () => {
	const s = readSession("pi", tmp("p.jsonl", jsonl(piRows)), "a2");
	const md = renderTranscript(s, "c1");
	assert.match(md, /## User\n\nfirst ask/);
	assert.match(md, /Tool call: bash/);
	assert.match(md, /file\.txt/);
	assert.match(md, /done one/);
	assert.doesNotMatch(md, /hidden/);
	assert.doesNotMatch(md, /second ask/);
});

test("pi: unknown cut id is rejected", () => {
	const s = readSession("pi", tmp("p.jsonl", jsonl(piRows)), "a2");
	assert.throws(() => renderTranscript(s, "nope"), /Entry nope is not on the conversation path/);
});

const sid = "old-session";
const claudeRows = [
	{ type: "session-owner", sessionId: sid },
	{ type: "user", uuid: "cu1", parentUuid: null, sessionId: sid, cwd: "/repo", message: { role: "user", content: "hello claude" } },
	{ type: "assistant", uuid: "ca1", parentUuid: "cu1", sessionId: sid, message: { role: "assistant", content: [{ type: "tool_use", name: "Read", input: { file_path: "x" } }] } },
	{ type: "user", uuid: "cr1", parentUuid: "ca1", sessionId: sid, message: { role: "user", content: [{ type: "tool_result", content: "x body" }] } },
	{ type: "assistant", uuid: "ca1b", parentUuid: "cr1", sessionId: sid, message: { role: "assistant", content: [{ type: "text", text: "read it" }] } },
	{ type: "user", uuid: "meta", parentUuid: "ca1b", sessionId: sid, isMeta: true, message: { role: "user", content: "caveat" } },
	{ type: "user", uuid: "cu2", parentUuid: "meta", sessionId: sid, message: { role: "user", content: [{ type: "text", text: "next thing" }] } },
	{ type: "assistant", uuid: "ca2", parentUuid: "cu2", sessionId: sid, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
	{ type: "user", uuid: "cu3", parentUuid: "ca2", sessionId: sid, message: { role: "user", content: "<command-name>/split</command-name>\n<command-args>claude</command-args>" } },
	{ type: "last-prompt", sessionId: sid },
];

test("claude: tool results and meta are not prompts; /split itself is excluded", () => {
	const s = readSession("claude", tmp(`${sid}.jsonl`, jsonl(claudeRows)));
	assert.equal(s.cwd, "/repo");
	assert.deepEqual(
		s.turns.map((t) => [t.index, t.prompt, t.cutId]),
		[
			[1, "hello claude", "meta"],
			[2, "next thing", "ca2"],
		],
	);
});

test("claude: branch copy keeps only the chain up to the cut with a new session id", () => {
	const file = tmp(`${sid}.jsonl`, jsonl(claudeRows));
	const s = readSession("claude", file);
	const out = writeClaudeBranch(s, "ca1b", "new-id");
	assert.equal(out, join(file, "..", "new-id.jsonl"));
	const rows = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(rows.map((r) => r.uuid), ["cu1", "ca1", "cr1", "ca1b"]);
	assert.ok(rows.every((r) => r.sessionId === "new-id"));
	// source untouched
	assert.equal(readFileSync(file, "utf8"), jsonl(claudeRows));
});

test("claude: transcript renders tool_use and tool_result", () => {
	const s = readSession("claude", tmp(`${sid}.jsonl`, jsonl(claudeRows)));
	const md = renderTranscript(s, "ca2");
	assert.match(md, /Tool call: Read/);
	assert.match(md, /x body/);
	assert.match(md, /next thing/);
	assert.doesNotMatch(md, /caveat/);
});

test("long tool results are truncated in the transcript", () => {
	const rows = [
		{ type: "session", id: "s", cwd: "/r" },
		{ type: "message", id: "u", parentId: null, message: { role: "user", content: "go" } },
		{ type: "message", id: "r", parentId: "u", message: { role: "toolResult", toolName: "bash", content: "y".repeat(5000) } },
	];
	const s = readSession("pi", tmp("p.jsonl", jsonl(rows)));
	const md = renderTranscript(s, "r");
	assert.match(md, /\[truncated 3000 chars\]/);
});

// ---- agy (Antigravity CLI) transcripts: brain/<id>/.system_generated/logs/transcript.jsonl ----

const AGY_META = "<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-02T10:54:13Z.\n<SKILL>the split skill body</SKILL>\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection`.\n</USER_SETTINGS_CHANGE>";
const agyUser = (step: number, text: string, meta = AGY_META) => ({ step_index: step, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n${meta}` });
const agyModel = (step: number, content?: string, calls?: unknown[]) => ({ step_index: step, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", thinking: "hidden thoughts", ...(content === undefined ? {} : { content }), ...(calls ? { tool_calls: calls } : {}) });
const agyTool = (step: number, content: string) => ({ step_index: step, source: "MODEL", type: "GENERIC", status: "DONE", content });
const agyRows = [
	agyUser(0, "first ask"),
	agyModel(1, undefined, [{ name: "run_command", args: { CommandLine: "ls" } }]),
	agyTool(2, "Command exited with code 0.\nfile.txt"),
	agyModel(3, "done one"),
	agyUser(4, "second ask\nwith a second line"),
	agyModel(5, "done two"),
	agyUser(6, "/split pi --name critic review this"),
];

test("agy: USER_REQUEST is unwrapped, metadata and settings blocks dropped, turns end before the next prompt, the running /split is excluded", () => {
	const s = readSession("agy", tmp("transcript.jsonl", jsonl(agyRows)));
	assert.equal(s.kind, "agy");
	assert.deepEqual(s.path.filter((e) => e.role === "user").map((e) => e.text), ["first ask", "second ask\nwith a second line", "/split pi --name critic review this"]);
	assert.deepEqual(s.turns.map((t) => [t.index, t.prompt, t.startId, t.cutId]), [[1, "first ask", "0", "3"], [2, "second ask", "4", "5"]]);
	for (const e of s.path) assert.doesNotMatch(e.text, /ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|USER_REQUEST|SKILL/);
});

test("agy: the transcript renders user text, assistant text, tool calls and results, never thinking or wrappers", () => {
	const s = readSession("agy", tmp("transcript.jsonl", jsonl(agyRows)));
	const md = renderTranscript(s, "5");
	assert.match(md, /## User\n\nfirst ask/);
	assert.match(md, /Tool call: run_command/);
	assert.match(md, /file\.txt/);
	assert.match(md, /done two/);
	assert.doesNotMatch(md, /hidden thoughts|ADDITIONAL_METADATA|USER_REQUEST|\/split/);
});

test("agy: a user line that merely contains wrapper-looking text and a partial last line are handled", () => {
	const rows = [agyUser(0, "keep </USER_REQUEST> inside <ADDITIONAL_METADATA> text"), agyModel(1, "ok")];
	const s = readSession("agy", tmp("t.jsonl", jsonl(rows) + '{"step_index": 2, "source": "MO'));
	assert.equal(s.path[0]!.text, "keep </USER_REQUEST> inside <ADDITIONAL_METADATA> text");
	assert.equal(s.path.length, 2);
});

test("agy: lastSplitArgs reads the first line typed after /split from the last USER_INPUT only", () => {
	const args = (rows: unknown[]) => lastSplitArgs(readSession("agy", tmp("t.jsonl", jsonl(rows))));
	assert.equal(args([agyUser(0, "/split pi --name critic review this\nsecond line"), agyModel(1, "x")]), "pi --name critic review this");
	assert.equal(args([agyUser(0, "/split")]), "");
	assert.equal(args([agyUser(0, "/split send rev")]), "send rev");
	assert.equal(args([agyUser(0, "/split pi"), agyModel(1, "x"), agyUser(2, "thanks")]), undefined);
	assert.equal(args([agyUser(0, "/splitter pi")]), undefined);
	assert.equal(args([agyUser(0, "please run /split pi")]), undefined);
	assert.equal(args([agyModel(0, "no user at all")]), undefined);
});

test("agy: a transcript without a wrapper is read as plain text", () => {
	const rows = [{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "plain prompt" }, agyModel(1, "ok")];
	assert.equal(readSession("agy", tmp("t.jsonl", jsonl(rows))).turns[0]!.prompt, "plain prompt");
});

test("S6/agy: USER_REQUEST is unwrapped when the closing tag ends the content, has a trailing newline or is followed by any other block", () => {
	const wrap = (after: string) => `<USER_REQUEST>\nbuild it\nsecond line\n</USER_REQUEST>${after}`;
	for (const after of ["", "\n", "\n\n  ", "\n<ADDITIONAL_METADATA>\nt\n</ADDITIONAL_METADATA>", "\n<OTHER_BLOCK>\nx\n</OTHER_BLOCK>\n", "\n<USER_SETTINGS_CHANGE>\ns\n</USER_SETTINGS_CHANGE>\n<MORE>y</MORE>"]) {
		assert.equal(agyUserText(wrap(after)), "build it\nsecond line", JSON.stringify(after));
	}
	// a closing tag mentioned inside the request, not on its own line, does not end it
	assert.equal(agyUserText("<USER_REQUEST>\nkeep </USER_REQUEST> inside\n</USER_REQUEST>\n"), "keep </USER_REQUEST> inside");
});

test("S22/agy: only a USER_INPUT whose source is SYSTEM_SDK is ignored; any other or missing source is a user step", () => {
	const row = (step: number, text: string, source?: string) => ({ step_index: step, ...(source === undefined ? {} : { source }), type: "USER_INPUT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
	const rows = [row(0, "typed explicit", "USER_EXPLICIT"), agyModel(1, "a"), row(2, "hook injected", "SYSTEM_SDK"), row(3, "no source"), row(4, "implicit", "USER_IMPLICIT"), row(5, "odd source", "SOMETHING_NEW")];
	const s = readSession("agy", tmp("t.jsonl", jsonl(rows)));
	assert.deepEqual(s.path.filter((e) => e.role === "user").map((e) => e.text), ["typed explicit", "no source", "implicit", "odd source"]);
	assert.deepEqual(s.turns.map((t) => t.prompt), ["typed explicit", "no source", "implicit", "odd source"]);
});
