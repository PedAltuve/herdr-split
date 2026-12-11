/** `--once` runner (issue #29, T3): S2-S4, S6, S7 and design rules D1-D8. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hasRunningBackgroundWork, readReply, runOnce, waitFirstTurn, type AgentInfo } from "./once.ts";
import { readSession } from "./sessions.ts";
import { MAILBOX_HEADER, MAX_NOTE, closeLink, drain, linkIsOpen, listOpen, openLink, stateRoot } from "./watch.ts";
import { splitNotice, waitAndNotify, type Herdr } from "./split.ts";
import { runSplit, type SplitDeps } from "../pi/split-command.ts";

const BIN = fileURLToPath(new URL("../bin/herdr-split", import.meta.url));
const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

/** A scratch state/Claude/agy home; the env is restored when the test ends. */
function scratch(t: { after(fn: () => void): void }) {
	const dir = mkdtempSync(join(tmpdir(), "herdr-split-oncerun-"));
	const keys = ["XDG_STATE_HOME", "CLAUDE_CONFIG_DIR", "HERDR_SPLIT_AGY_BRAIN"] as const;
	const saved = keys.map((k) => process.env[k]);
	process.env.XDG_STATE_HOME = join(dir, "state");
	process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
	process.env.HERDR_SPLIT_AGY_BRAIN = join(dir, "brain");
	t.after(() => {
		keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

type Reply = unknown | Error | ((args: string[]) => unknown);
function fakeHerdr(responses: Record<string, Reply[]>, onCall?: (args: string[]) => void): Herdr & { calls: string[][] } {
	const calls: string[][] = [];
	const h = async (args: string[]) => {
		calls.push(args);
		onCall?.(args);
		const key = args.slice(0, 2).join(" ");
		const queue = responses[key];
		let next = queue && queue.length > 1 ? queue.shift() : queue?.[0];
		if (typeof next === "function") next = next(args);
		if (next instanceof Error) return { code: 1, stdout: "", stderr: next.message };
		return { code: 0, stdout: JSON.stringify(next ?? {}), stderr: "" };
	};
	return Object.assign(h, { calls });
}
const agentGet = (agent: AgentInfo) => ({ result: { agent } });

function piFile(dir: string, reply: string | null, name = "pi.jsonl"): string {
	const file = join(dir, name);
	const rows: unknown[] = [
		{ type: "session", cwd: "/repo" },
		{ type: "message", id: "u1", parentId: null, message: { role: "user", content: "first" } },
		{ type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "old reply" }] } },
		{ type: "message", id: "u2", parentId: "a1", message: { role: "user", content: "[herdr-split]\n notice" } },
	];
	if (reply !== null) rows.push({ type: "message", id: "a2", parentId: "u2", message: { role: "assistant", content: [{ type: "text", text: reply }] } });
	writeFileSync(file, jsonl(rows));
	return file;
}

const NOTICE = "[herdr-split] notice";
const opts = (over: Record<string, unknown> = {}) => ({ notice: "[herdr-split] notice", pane: "w1:p9", sourcePane: "w1:p1", sourceSession: "src-1", agentName: "gentle", format: "pi", intervalMs: 1, timeoutMs: 2000, baseline: 1, log: () => {}, ...over });
const DONE = agentGet({ agent_status: "idle", completion_seq: 2, terminal_id: "term_9" });

// ---- D1 ----

test("D1: waitAndNotify returns the completion_seq of its ready poll, undefined when Herdr gives none", async () => {
	const withSeq = fakeHerdr({ "agent get": [agentGet({ agent_status: "idle", completion_seq: 7 })], "pane run": [{}] });
	assert.equal(await waitAndNotify(withSeq, { pane: "w1:p9", notice: "n", timeoutMs: 1000, intervalMs: 1 }), 7);
	const without = fakeHerdr({ "agent get": [agentGet({ agent_status: "idle" })], "pane run": [{}] });
	assert.equal(await waitAndNotify(without, { pane: "w1:p9", notice: "n", timeoutMs: 1000, intervalMs: 1 }), undefined);
});

// ---- D2 ----

test("D2: waitFirstTurn ends on idle/done with a completion_seq above the baseline; working and blocked keep waiting", async () => {
	const herdr = fakeHerdr({
		"agent get": [
			agentGet({ agent_status: "idle", completion_seq: 1 }),
			agentGet({ agent_status: "working", completion_seq: 1 }),
			agentGet({ agent_status: "blocked", completion_seq: 2 }),
			agentGet({ agent_status: "idle" }),
			agentGet({ agent_status: "done", completion_seq: 2, focused: true }),
		],
	});
	const r = await waitFirstTurn(herdr, { pane: "w1:p9", baseline: 1, intervalMs: 1, timeoutMs: 2000 });
	assert.deepEqual(r, { status: "done", agent: { agent_status: "done", completion_seq: 2, focused: true } });
	assert.equal(herdr.calls.length, 5);
	assert.deepEqual(herdr.calls[0], ["agent", "get", "w1:p9"]);
});

test("D2: without a baseline any defined completion_seq ends the turn, an absent one does not", async () => {
	const herdr = fakeHerdr({ "agent get": [agentGet({ agent_status: "idle" }), agentGet({ agent_status: "idle", completion_seq: 0 })] });
	const r = await waitFirstTurn(herdr, { pane: "w1:p9", intervalMs: 1, timeoutMs: 2000 });
	assert.equal(r.status, "done");
	assert.equal(herdr.calls.length, 2);
});

test("D2: a pane or agent that is gone ends the wait as gone; a deadline as timeout; other errors keep waiting", async () => {
	const gone = fakeHerdr({ "agent get": [new Error("agent_not_running"), new Error('{"error":{"code":"pane_not_found"}}')] });
	assert.deepEqual(await waitFirstTurn(gone, { pane: "w1:p9", baseline: 1, intervalMs: 1, timeoutMs: 2000 }), { status: "gone" });
	assert.equal(gone.calls.length, 2);
	const agentGone = fakeHerdr({ "agent get": [new Error("agent_not_found")] });
	assert.deepEqual(await waitFirstTurn(agentGone, { pane: "w1:p9", baseline: 1, intervalMs: 1, timeoutMs: 2000 }), { status: "gone" });
	const slow = fakeHerdr({ "agent get": [agentGet({ agent_status: "working", completion_seq: 1 })] });
	assert.deepEqual(await waitFirstTurn(slow, { pane: "w1:p9", baseline: 1, intervalMs: 1, timeoutMs: 20 }), { status: "timeout" });
});

// ---- D3 ----

test("D3: Pi reply is the last assistant entry after the last prompt, from the given session file", (t) => {
	const dir = scratch(t);
	const file = piFile(dir, "  the answer  ");
	assert.deepEqual(readReply({ agent_status: "idle" }, { format: "pi", sessionFile: file, notice: NOTICE }), { reply: "the answer", followUp: false });
	assert.equal(readReply({ agent_status: "idle" }, { format: "pi", sessionFile: piFile(dir, null, "none.jsonl"), notice: NOTICE }), undefined, "no assistant after the prompt");
	assert.equal(readReply({ agent_status: "idle" }, { format: "pi", sessionFile: piFile(dir, "  ", "blank.jsonl"), notice: NOTICE }), undefined, "empty reply");
	assert.equal(readReply({ agent_status: "idle" }, { format: "pi", sessionFile: join(dir, "missing.jsonl"), notice: NOTICE }), undefined, "unreadable file");
	assert.equal(readReply({ agent_status: "idle" }, { format: "pi", notice: NOTICE }), undefined, "no file and no agent_session");
});

test("D3: Claude and agy replies come from the transcript of the agent_session id; a path session is read as is", (t) => {
	const dir = scratch(t);
	mkdirSync(join(dir, "claude", "projects", "-repo"), { recursive: true });
	writeFileSync(
		join(dir, "claude", "projects", "-repo", "cs1.jsonl"),
		jsonl([
			{ type: "user", uuid: "u", parentUuid: null, message: { role: "user", content: NOTICE } },
			{ type: "assistant", uuid: "a", parentUuid: "u", message: { role: "assistant", content: [{ type: "text", text: "claude says done" }] } },
		]),
	);
	assert.deepEqual(readReply({ agent_status: "idle", agent_session: { agent: "claude", kind: "id", value: "cs1" } }, { format: "claude", notice: NOTICE }), { reply: "claude says done", followUp: false });
	assert.deepEqual(readReply({ agent_status: "idle", agent_session: { agent: "claude", kind: "id", value: "cs1" } }, { format: null, notice: NOTICE }), { reply: "claude says done", followUp: false }, "kind from agent_session.agent");
	assert.equal(readReply({ agent_status: "idle", agent_session: { agent: "claude", kind: "id", value: "nope" } }, { format: "claude", notice: NOTICE }), undefined);
	const logs = join(dir, "brain", "conv", ".system_generated", "logs");
	mkdirSync(logs, { recursive: true });
	writeFileSync(
		join(logs, "transcript.jsonl"),
		jsonl([
			{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: `<USER_REQUEST>\n${NOTICE}\n</USER_REQUEST>` },
			{ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "agy says done" },
		]),
	);
	assert.deepEqual(readReply({ agent_status: "idle", agent_session: { agent: "agy", kind: "id", value: "conv" } }, { format: null, notice: NOTICE }), { reply: "agy says done", followUp: false });
	const file = piFile(dir, "from a path");
	assert.deepEqual(readReply({ agent_status: "idle", agent_session: { kind: "path", value: file } }, { format: "pi", notice: NOTICE }), { reply: "from a path", followUp: false });
	assert.equal(readReply({ agent_status: "idle" }, { format: null, notice: NOTICE }), undefined, "codex or a custom agent");
	assert.equal(readReply({ agent_status: "idle", agent_session: { agent: "codex", kind: "id", value: "x" } }, { format: null, notice: NOTICE }), undefined);
});

// ---- D4 / D5 ----

const drained = (source = "src-1") => {
	const [m] = listOpen("w1:p1", source).filter((l) => l.mailbox);
	return m ? drain(m.link) : "";
};

test("D4/S3: the readable note is `<label> finished its first turn. Its reply: <reply>`, one line with no `<`, from the split's name", async (t) => {
	const dir = scratch(t);
	const file = piFile(dir, "line one\n\tline <two>‮  \u0007ok end");
	const herdr = fakeHerdr({ "agent get": [DONE], "pane close": [{}] });
	const result = await runOnce(herdr, opts({ name: "reviewer", sessionFile: file }));
	assert.equal(result, "closed");
	const out = drained();
	assert.ok(out.startsWith(MAILBOX_HEADER), out);
	assert.match(out, /\n1\. \[reviewer\] reviewer finished its first turn\. Its reply: line one line ‹two> ok end\n/);
	assert.deepEqual(herdr.calls.at(-1), ["pane", "close", "w1:p9"]);
});

test("D4: the label is the agent name without --name, and `from` falls back to split when the label is not a valid name", async (t) => {
	const dir = scratch(t);
	const file = piFile(dir, "ok");
	await runOnce(fakeHerdr({ "agent get": [DONE], "pane close": [{}] }), opts({ sessionFile: file }));
	assert.match(drained(), /1\. \[gentle\] gentle finished its first turn\. Its reply: ok\n/);
	await runOnce(fakeHerdr({ "agent get": [DONE], "pane close": [{}] }), opts({ sessionFile: file, agentName: "My Agent", sourceSession: "src-2" }));
	assert.match(drained("src-2"), /1\. \[split\] My Agent finished its first turn\. Its reply: ok\n/);
});

test("D4/S7: a long reply is cut to the note limit, names a 0600 file in a 0700 directory with the full reply", async (t) => {
	const dir = scratch(t);
	const long = `${"abcdefghi ".repeat(300)}<end>\nsecond line`;
	const file = piFile(dir, long);
	const herdr = fakeHerdr({ "agent get": [DONE], "pane close": [{}] });
	assert.equal(await runOnce(herdr, opts({ name: "rev", sessionFile: file })), "closed");
	const mailbox = readdirSync(stateRoot()).find((n) => n.startsWith("m-"))!;
	const onceDir = join(stateRoot(), "..", "once");
	const path = join(onceDir, `${mailbox}.txt`);
	assert.equal(readFileSync(path, "utf8"), long, "the full, unsanitised reply");
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.equal(statSync(onceDir).mode & 0o777, 0o700);
	const out = drained();
	const note = out.split("\n").find((l) => l.startsWith("1. "))!;
	const text = note.replace(/^1\. \[rev\] /, "");
	assert.ok(text.length <= MAX_NOTE, `${text.length}`);
	assert.ok(text.startsWith("rev finished its first turn. Its reply: abcdefghi abcdefghi"));
	assert.ok(text.endsWith(` [truncated; the full reply is in ${path}]`), text.slice(-120));
	assert.ok(text.length > 1800, "about 1800 characters of reply are kept");
});

test("V1: a state path the note rules reject never reaches the footer: the note is delivered, the file holds the full reply, the pane closes", async (t) => {
	const long = `${"abcdefghi ".repeat(300)}end`;
	for (const home of ["st<ate", "st\u0007ate", "st\u202eate", join(...Array.from({ length: 9 }, (_, i) => `${i}${"x".repeat(250)}`))]) {
		const dir = scratch(t);
		process.env.XDG_STATE_HOME = join(dir, home);
		const herdr = fakeHerdr({ "agent get": [DONE], "pane close": [{}] });
		assert.equal(await runOnce(herdr, opts({ name: "rev", sessionFile: piFile(dir, long) })), "closed", JSON.stringify(home.slice(0, 20)));
		const mailbox = readdirSync(stateRoot()).find((n) => n.startsWith("m-"))!;
		const path = join(dirname(stateRoot()), "once", `${mailbox}.txt`);
		assert.equal(readFileSync(path, "utf8"), long);
		assert.equal(statSync(path).mode & 0o777, 0o600);
		const note = drained().split("\n").find((l) => l.startsWith("1. "))!.replace(/^1\. \[rev\] /, "");
		assert.ok(note.length <= MAX_NOTE);
		assert.ok(note.endsWith(` [truncated; the full reply is saved as ${mailbox}.txt in herdr-split's state directory, once/]`), note.slice(-140));
		assert.deepEqual(herdr.calls.at(-1), ["pane", "close", "w1:p9"]);
	}
});

test("V1 preserve: a normal state path keeps the footer with the full path", async (t) => {
	const dir = scratch(t);
	await runOnce(fakeHerdr({ "agent get": [DONE], "pane close": [{}] }), opts({ sessionFile: piFile(dir, "word ".repeat(500)) }));
	const mailbox = readdirSync(stateRoot()).find((n) => n.startsWith("m-"))!;
	assert.ok(drained().includes(` [truncated; the full reply is in ${join(dirname(stateRoot()), "once", `${mailbox}.txt`)}]\n`));
});

test("R1-002: a Claude session id outside ^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$ is not looked up, so the reply is unreadable", (t) => {
	const dir = scratch(t);
	mkdirSync(join(dir, "claude", "projects", "-repo"), { recursive: true });
	writeFileSync(
		join(dir, "claude", "projects", "outside.jsonl"),
		jsonl([
			{ type: "user", uuid: "u", parentUuid: null, message: { role: "user", content: NOTICE } },
			{ type: "assistant", uuid: "a", parentUuid: "u", message: { role: "assistant", content: [{ type: "text", text: "leaked" }] } },
		]),
	);
	for (const id of ["../outside", "-repo/../../projects/outside", ".hidden", "a b", "x".repeat(129)]) {
		assert.equal(readReply({ agent_status: "idle", agent_session: { agent: "claude", kind: "id", value: id } }, { format: "claude", notice: NOTICE }), undefined, id);
	}
});

test("D4/S7: a reply that fits is not truncated and writes no file", async (t) => {
	const dir = scratch(t);
	await runOnce(fakeHerdr({ "agent get": [DONE], "pane close": [{}] }), opts({ sessionFile: piFile(dir, "short") }));
	assert.equal(existsSync(join(stateRoot(), "..", "once")), false);
	assert.doesNotMatch(drained(), /truncated/);
});

test("S6/D4: an unreadable reply sends the notice, keeps the pane and the watch link open and closes nothing", async (t) => {
	scratch(t);
	const watch = openLink({ link: "rev", name: "rev", observer: "w1:p9", source: "w1:p1", sourceSession: "src-1" }).link;
	const herdr = fakeHerdr({ "agent get": [DONE], "pane close": [{}], "agent focus": [{}] });
	const result = await runOnce(herdr, opts({ name: "rev", format: null, link: watch, agentName: "codex" }));
	assert.equal(result, "kept");
	assert.match(drained(), /1\. \[rev\] rev finished its first turn; its reply could not be read\. Its pane w1:p9 stays open\.\n/);
	assert.equal(linkIsOpen(watch), true);
	assert.deepEqual(herdr.calls.filter((c) => c[0] === "pane" || c[1] === "focus"), []);
});

test("D5/S3/S4: the note is delivered first, then the watch link closes, then the pane; the note survives the link", async (t) => {
	const dir = scratch(t);
	const watch = openLink({ link: "rev", name: "rev", observer: "w1:p9", source: "w1:p1", sourceSession: "src-1" }).link;
	const seen: { noteBeforeClose?: boolean; linkOpenAtClose?: boolean } = {};
	const herdr = fakeHerdr({ "agent get": [DONE], "pane close": [{}] }, (args) => {
		if (args[1] !== "close") return;
		seen.linkOpenAtClose = linkIsOpen(watch);
		const m = listOpen("w1:p1", "src-1").find((l) => l.mailbox);
		seen.noteBeforeClose = m !== undefined && readdirSync(join(stateRoot(), m.link, "notes")).length === 1;
	});
	assert.equal(await runOnce(herdr, opts({ name: "rev", sessionFile: piFile(dir, "ok"), link: watch })), "closed");
	assert.deepEqual(seen, { noteBeforeClose: true, linkOpenAtClose: false });
	assert.equal(linkIsOpen(watch), false);
	assert.match(drained(), /\[rev\] rev finished its first turn\. Its reply: ok/);
});

test("R2-002/R4-001: the reply is the answer to the notice's turn; a follow-up leaves the pane and the watch link open", async (t) => {
	const dir = scratch(t);
	const file = piFile(dir, "first answer");
	appendFileSync(file, jsonl([{ type: "message", id: "u3", parentId: "a2", message: { role: "user", content: "and one more thing" } }, { type: "message", id: "a3", parentId: "u3", message: { role: "assistant", content: [{ type: "text", text: "follow-up answer" }] } }]));
	const watch = openLink({ link: "rev", name: "rev", observer: "w1:p9", source: "w1:p1", sourceSession: "src-1" }).link;
	const herdr = fakeHerdr({ "agent get": [DONE], "pane close": [{}] });
	const lines: string[] = [];
	assert.equal(await runOnce(herdr, opts({ name: "rev", sessionFile: file, link: watch, log: (l: string) => lines.push(l) })), "kept");
	assert.match(drained(), /Its reply: first answer\n/);
	assert.ok(!herdr.calls.some((c) => c[0] === "pane" && c[1] === "close"), "the pane is not closed");
	assert.ok(linkIsOpen(watch), "the watch link is still open");
	assert.ok(lines.includes("once: w1:p9 received another prompt after the first turn; the note was sent and the pane stays open"), lines.join("\n"));
});

test("R4-001: a transcript without a prompt equal to the notice is unreadable: unreadable note, nothing closed", async (t) => {
	const dir = scratch(t);
	const herdr = fakeHerdr({ "agent get": [DONE], "pane close": [{}] });
	assert.equal(await runOnce(herdr, opts({ sessionFile: piFile(dir, "ok"), notice: "some other prompt" })), "kept");
	assert.match(drained(), /its reply could not be read/);
	assert.ok(!herdr.calls.some((c) => c[1] === "close"));
});

test("D5: a watch link that cannot be closed is logged and the pane still closes", async (t) => {
	const dir = scratch(t);
	const lines: string[] = [];
	const herdr = fakeHerdr({ "agent get": [DONE], "pane close": [{}] });
	assert.equal(await runOnce(herdr, opts({ sessionFile: piFile(dir, "ok"), link: "w-nolink", log: (l: string) => lines.push(l) })), "closed");
	assert.ok(lines.some((l) => /watch link w-nolink/.test(l)), lines.join("\n"));
	assert.deepEqual(herdr.calls.at(-1), ["pane", "close", "w1:p9"]);
});

test("D5: the source is focused again after the pane closes, only when the agent was focused", async (t) => {
	const dir = scratch(t);
	const file = piFile(dir, "ok");
	const focused = fakeHerdr({ "agent get": [agentGet({ agent_status: "idle", completion_seq: 2, focused: true })], "pane close": [{}], "agent focus": [{}] });
	await runOnce(focused, opts({ sessionFile: file }));
	assert.deepEqual(focused.calls.slice(1), [["pane", "close", "w1:p9"], ["agent", "focus", "w1:p1"]]);
	const plain = fakeHerdr({ "agent get": [DONE], "pane close": [{}], "agent focus": [{}] });
	await runOnce(plain, opts({ sessionFile: file, sourceSession: "src-2" }));
	assert.deepEqual(plain.calls.slice(1), [["pane", "close", "w1:p9"]]);
	const failing = fakeHerdr({ "agent get": [agentGet({ agent_status: "idle", completion_seq: 2, focused: true })], "pane close": [{}], "agent focus": [new Error("no")] });
	assert.equal(await runOnce(failing, opts({ sessionFile: file, sourceSession: "src-3" })), "closed", "focus is best effort");
});

test("D5: a gone pane and a timeout send no note and close nothing", async (t) => {
	scratch(t);
	const watch = openLink({ link: "rev", observer: "w1:p9", source: "w1:p1", sourceSession: "src-1" }).link;
	const gone = fakeHerdr({ "agent get": [new Error("pane_not_found")] });
	assert.equal(await runOnce(gone, opts({ link: watch })), "gone");
	const slow = fakeHerdr({ "agent get": [agentGet({ agent_status: "working", completion_seq: 1 })] });
	assert.equal(await runOnce(slow, opts({ link: watch, timeoutMs: 20 })), "timeout");
	for (const h of [gone, slow]) assert.deepEqual(h.calls.filter((c) => c[0] === "pane" || c[1] === "focus"), []);
	assert.equal(drained(), "");
	assert.equal(listOpen("w1:p1", "src-1").filter((l) => l.mailbox).length, 0, "no mailbox is left");
	assert.equal(linkIsOpen(watch), true);
});

test("D5: a failure before the note is delivered is logged and closes nothing", async (t) => {
	const dir = scratch(t);
	// The state root is under a regular file, so no mailbox can be opened.
	writeFileSync(join(dir, "blocker"), "x");
	process.env.XDG_STATE_HOME = join(dir, "blocker");
	const lines: string[] = [];
	const herdr = fakeHerdr({ "agent get": [DONE], "pane close": [{}] });
	assert.equal(await runOnce(herdr, opts({ sessionFile: piFile(dir, "ok"), log: (l: string) => lines.push(l) })), "failed");
	assert.deepEqual(herdr.calls.filter((c) => c[0] === "pane"), []);
	assert.ok(lines.length > 0);
});

test("D5: a pane that fails to close is logged after the note was delivered", async (t) => {
	const dir = scratch(t);
	const lines: string[] = [];
	const herdr = fakeHerdr({ "agent get": [DONE], "pane close": [new Error("cannot close")] });
	assert.equal(await runOnce(herdr, opts({ sessionFile: piFile(dir, "ok"), log: (l: string) => lines.push(l) })), "closed-failed");
	assert.match(drained(), /Its reply: ok/);
	assert.ok(lines.some((l) => /cannot close/.test(l)), lines.join("\n"));
});

// ---- D7 ----

test("D7: splitNotice tells a once split that its final message goes back to the source", () => {
	const base = { sourcePane: "w1:p1", sourceAgent: "claude", cwd: "/repo" };
	const line = "This split closes itself when you finish this turn: your final message is sent back to the source conversation as a note, so put your whole answer in it.";
	assert.ok(splitNotice({ ...base, prompt: "go", once: true }).includes(line));
	assert.ok(!splitNotice({ ...base, prompt: "go" }).includes("closes itself"));
});

// ---- D6: CLI ----

/** A fake herdr: the target pane's second `agent get` answers a finished turn; calls are logged. */
function cliSandbox(t: { after(fn: () => void): void }) {
	const dir = mkdtempSync(join(tmpdir(), "herdr-split-oncecli-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const calls = join(dir, "calls.jsonl");
	const count = join(dir, "count");
	const fake = join(dir, "herdr");
	writeFileSync(
		fake,
		`#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(a) + "\\n");
const k = a.slice(0, 2).join(" ");
let out = {};
if (k === "pane layout") out = { result: { layout: { panes: [{ pane_id: "w1:p1", rect: { width: 200, height: 50 } }] } } };
else if (k === "pane split") out = { result: { pane: { pane_id: "w1:p9", terminal_id: "term_9" } } };
else if (k === "agent get" && a[2] === "w1:p9") {
  const n = fs.existsSync(${JSON.stringify(count)}) ? Number(fs.readFileSync(${JSON.stringify(count)}, "utf8")) : 0;
  fs.writeFileSync(${JSON.stringify(count)}, String(n + 1));
  if (n > 0) {
    // the transcript holds the notice the way it was submitted, then the reply
    const run = fs.readFileSync(${JSON.stringify(calls)}, "utf8").trim().split("\\n").map((l) => JSON.parse(l)).filter((c) => c[1] === "run" && c[2] === "w1:p9").pop();
    const row = (type, uuid, parentUuid, content) => JSON.stringify({ type, uuid, parentUuid, message: { role: type, content } });
    fs.writeFileSync(${JSON.stringify(join(dir, "claude", "projects", "-repo", "cs1.jsonl"))}, [row("user", "u", null, run[3]), row("assistant", "a", "u", [{ type: "text", text: "all done, three files changed" }])].join("\\n") + "\\n");
  }
  out = n === 0
    ? { result: { agent: { agent_status: "idle", completion_seq: 1 } } }
    : { result: { agent: { agent_status: "idle", completion_seq: 2, focused: true, agent_session: { agent: "claude", kind: "id", value: "cs1" } } } };
}
if (k === "pane close" && process.env.FAKE_CLOSE_FAILS) {
  process.stderr.write("cannot close");
  process.exit(1);
}
process.stdout.write(JSON.stringify(out));
`,
	);
	chmodSync(fake, 0o755);
	mkdirSync(join(dir, "claude", "projects", "-repo"), { recursive: true });
	const env = { ...process.env, HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SPLIT_HERDR: fake, TMPDIR: dir, XDG_CONFIG_HOME: join(dir, "cfg"), XDG_STATE_HOME: join(dir, "state"), CLAUDE_CONFIG_DIR: join(dir, "claude") };
	const readCalls = (): string[][] => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
	return { dir, env, readCalls };
}

test("D6/S3: notify --once submits the notice, then delivers the reply as a note and closes the pane", (t) => {
	const sb = cliSandbox(t);
	const notice = join(sb.dir, "notice.txt");
	writeFileSync(notice, "the notice");
	const r = spawnSync(BIN, ["notify", "--pane", "w1:p9", "--notice-file", notice, "--once", "--agent", "claude", "--source-pane", "w1:p1", "--source-session", "sid-1", "--name", "rev"], { env: sb.env, encoding: "utf8", timeout: 20000 });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /^notice submitted to w1:p9\n/);
	const calls = sb.readCalls().map((c) => c.join(" "));
	const run = calls.indexOf("pane run w1:p9 the notice");
	const close = calls.indexOf("pane close w1:p9");
	assert.ok(run >= 0 && close > run, calls.join("\n"));
	assert.deepEqual(calls.slice(close), ["pane close w1:p9", "agent focus w1:p1"]);
	const list = spawnSync(BIN, ["watch", "list", "--source-pane", "w1:p1", "--source-session", "sid-1"], { env: sb.env, encoding: "utf8" });
	const mailbox = JSON.parse(list.stdout).find((l: { mailbox?: boolean }) => l.mailbox);
	assert.ok(mailbox, list.stdout);
	const out = spawnSync(BIN, ["watch", "drain", "--link", mailbox.link], { env: sb.env, encoding: "utf8" }).stdout;
	assert.match(out, /1\. \[rev\] rev finished its first turn\. Its reply: all done, three files changed\n/);
});

test("D6 preserve: notify without --once only submits the notice", (t) => {
	const sb = cliSandbox(t);
	const notice = join(sb.dir, "notice.txt");
	writeFileSync(notice, "the notice");
	const r = spawnSync(BIN, ["notify", "--pane", "w1:p9", "--notice-file", notice], { env: sb.env, encoding: "utf8", timeout: 20000 });
	assert.deepEqual([r.status, r.stdout, r.stderr], [0, "notice submitted to w1:p9\n", ""]);
	assert.deepEqual(sb.readCalls().map((c) => c.slice(0, 2).join(" ")), ["agent get", "pane run"]);
});

test("D6: --once needs --agent and --source-pane", (t) => {
	const sb = cliSandbox(t);
	const notice = join(sb.dir, "notice.txt");
	writeFileSync(notice, "n");
	const r = spawnSync(BIN, ["notify", "--pane", "w1:p9", "--notice-file", notice, "--once"], { env: sb.env, encoding: "utf8", timeout: 20000 });
	assert.equal(r.status, 2);
	assert.equal(r.stderr, "herdr-split: --agent is required\n");
	assert.deepEqual(sb.readCalls(), []);
});

test("V3: notify without --once rejects each once-only option with exit 2 before any herdr call", (t) => {
	const sb = cliSandbox(t);
	const notice = join(sb.dir, "notice.txt");
	writeFileSync(notice, "n");
	for (const option of ["agent", "source-pane", "source-session", "link", "session"]) {
		const r = spawnSync(BIN, ["notify", "--pane", "w1:p9", "--notice-file", notice, `--${option}`, "x"], { env: sb.env, encoding: "utf8", timeout: 20000 });
		assert.deepEqual([r.status, r.stdout, r.stderr], [2, "", `herdr-split: notify takes --${option} only with --once\n`], option);
		assert.deepEqual(sb.readCalls(), [], option);
	}
});

test("V4: notify --once exits 1 when the pane cannot be closed, with the note still delivered", (t) => {
	const sb = cliSandbox(t);
	const notice = join(sb.dir, "notice.txt");
	writeFileSync(notice, "the notice");
	const r = spawnSync(BIN, ["notify", "--pane", "w1:p9", "--notice-file", notice, "--once", "--agent", "claude", "--source-pane", "w1:p1", "--source-session", "sid-1", "--name", "rev"], { env: { ...sb.env, FAKE_CLOSE_FAILS: "1" }, encoding: "utf8", timeout: 20000 });
	assert.equal(r.status, 1, r.stderr);
	assert.match(r.stdout, /once: could not close pane w1:p9/);
	const list = JSON.parse(spawnSync(BIN, ["watch", "list", "--source-pane", "w1:p1", "--source-session", "sid-1"], { env: sb.env, encoding: "utf8" }).stdout);
	const out = spawnSync(BIN, ["watch", "drain", "--link", list.find((l: { mailbox?: boolean }) => l.mailbox).link], { env: sb.env, encoding: "utf8" }).stdout;
	assert.match(out, /Its reply: all done, three files changed/);
});

test("D6/S2-S4: launch --once --prompt hands the split's state to notify, which delivers the reply and closes the pane", async (t) => {
	const sb = cliSandbox(t);
	const session = join(sb.dir, "claude", "projects", "-repo", "src.jsonl");
	writeFileSync(
		session,
		jsonl([
			{ type: "user", uuid: "su", parentUuid: null, cwd: "/repo", message: { role: "user", content: "hi" } },
			{ type: "assistant", uuid: "sa", parentUuid: "su", cwd: "/repo", message: { role: "assistant", content: [{ type: "text", text: "yo" }] } },
		]),
	);
	const r = spawnSync(BIN, ["launch", "--agent", "claude", "--source-kind", "claude", "--session", session, "--cut", "sa", "--source-agent", "claude", "--name", "rev", "--once", "--prompt", "do the thing", "--watch", "on-demand"], { env: sb.env, encoding: "utf8", timeout: 20000 });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(JSON.parse(r.stdout).once, true);
	const end = Date.now() + 15000;
	while (!sb.readCalls().some((c) => c[1] === "close") && Date.now() < end) await new Promise((res) => setTimeout(res, 50));
	// R2-003: the detached runner is over (its pane is closed and the focus returned) before the test ends.
	while (spawnSync("pgrep", ["-f", `notify .*--notice-file ${sb.dir}`]).status === 0 && Date.now() < end) await new Promise((res) => setTimeout(res, 50));
	assert.equal(spawnSync("pgrep", ["-f", `notify .*--notice-file ${sb.dir}`]).status, 1, "no notify --once runner remains");
	const calls = sb.readCalls();
	assert.ok(calls.some((c) => c[1] === "close" && c[2] === "w1:p9"), JSON.stringify(calls));
	const notice = calls.find((c) => c[0] === "pane" && c[1] === "run" && c[3]?.startsWith("[herdr-split]"))![3]!;
	assert.match(notice, /This split closes itself when you finish this turn: your final message is sent back to the source conversation as a note/);
	const list = JSON.parse(spawnSync(BIN, ["watch", "list", "--source-pane", "w1:p1", "--source-session", "src"], { env: sb.env, encoding: "utf8" }).stdout);
	assert.equal(list.filter((l: { mailbox?: boolean }) => !l.mailbox).length, 0, "the watch link closed with the pane");
	const mailbox = list.find((l: { mailbox?: boolean }) => l.mailbox);
	assert.ok(mailbox, JSON.stringify(list));
	const out = spawnSync(BIN, ["watch", "drain", "--link", mailbox.link], { env: sb.env, encoding: "utf8" }).stdout;
	assert.match(out, /\[rev\] rev finished its first turn\. Its reply: all done, three files changed/);
});

// ---- D8 ----

test("D8 preserve: /split unwatch from Claude closes the watch link and leaves a mailbox of the same conversation alone", (t) => {
	const sb = cliSandbox(t);
	const sourceSession = "sid";
	const w = spawnSync(BIN, ["watch", "open", "--link", "rev", "--observer", "w1:p7", "--source-pane", "w1:p1", "--source-session", sourceSession], { env: sb.env, encoding: "utf8" });
	assert.equal(w.status, 0, w.stderr);
	const saved = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = sb.env.XDG_STATE_HOME;
	try {
		openMailboxFor(sourceSession);
	} finally {
		if (saved === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = saved;
	}
	const slash = (args: string) => {
		const text = `<command-message>split</command-message>\n<command-name>/split</command-name>\n<command-args>${args}</command-args>`;
		writeFileSync(join(sb.dir, "claude", "projects", "-repo", "sid.jsonl"), jsonl([{ type: "user", uuid: "s1", parentUuid: null, sessionId: "sid", cwd: "/repo", message: { role: "user", content: text } }]));
		return spawnSync(BIN, ["split", "--source-kind", "claude", "--session-id", "sid", "--source-agent", "claude", "--args-from-transcript"], { env: sb.env, encoding: "utf8" });
	};
	const res = slash("unwatch");
	assert.deepEqual([res.status, res.stderr, res.stdout], [0, "", "Watch link rev closed. The observer pane w1:p7 stays open.\n"]);
	const list = JSON.parse(spawnSync(BIN, ["watch", "list", "--source-pane", "w1:p1", "--source-session", sourceSession], { env: sb.env, encoding: "utf8" }).stdout);
	assert.deepEqual(list.map((l: { mailbox?: boolean }) => l.mailbox === true), [true]);
	const none = slash("unwatch");
	assert.equal(none.status, 1);
	assert.equal(none.stderr, "herdr-split: No watch link is open for this conversation. Start one with /split <agent> --watch.\n");
});

function openMailboxFor(sourceSession: string): void {
	const l = openLink({ observer: "w1:p9", source: "w1:p1", sourceSession, mailbox: true });
	assert.ok(l.link.startsWith("m-"));
}

test("D8 preserve: Pi /split send and unwatch ignore a mailbox that /split watch list returns", async () => {
	const calls: string[][] = [];
	const notes: [string, string][] = [];
	const watch = { link: "rev", name: "rev", observer: "w1:p7", source: "w1:p1", mode: "on-demand", seq: 0, announced: 0 };
	const mailbox = { link: "m-1a2b3c4d", observer: "w1:p9", source: "w1:p1", mode: "on-demand", seq: 0, announced: 0, mailbox: true };
	const deps = {
		env: { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" },
		sessionFile: "/s.jsonl",
		leafId: undefined,
		configFile: undefined,
		select: async () => assert.fail("must not ask which link: only one watch link exists"),
		notify: (m: string, l: string) => notes.push([m, l]),
		cli: async (args: string[]) => (calls.push(args), args[1] === "list" ? { code: 0, out: JSON.stringify([mailbox, watch]), err: "" } : { code: 0, out: "announced turn 1 of link rev\n", err: "" }),
	} as unknown as SplitDeps;
	await runSplit("send", deps);
	assert.deepEqual(calls[1], ["watch", "send", "--link", "rev"]);
	await runSplit("unwatch", deps);
	assert.deepEqual(calls[3], ["watch", "close", "--link", "rev"]);
	const onlyMailbox = { ...deps, cli: async () => ({ code: 0, out: JSON.stringify([mailbox]), err: "" }) } as unknown as SplitDeps;
	notes.length = 0;
	await runSplit("send", onlyMailbox);
	assert.deepEqual(notes, [["No watch link is open for this conversation. Start one with /split <agent> --watch.", "error"]]);
});

test("D8: the agy hook treats a mailbox notes block as injected notes, not as what the user typed", (t) => {
	const sb = cliSandbox(t);
	const brain = join(sb.dir, "brain");
	const logs = join(brain, "conv-1", ".system_generated", "logs");
	mkdirSync(logs, { recursive: true });
	const transcript = join(logs, "transcript.jsonl");
	writeFileSync(
		transcript,
		jsonl([
			{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\nreal prompt\n</USER_REQUEST>" },
			{ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "real reply" },
		]),
	);
	const env = { ...sb.env, HERDR_SPLIT_AGY_BRAIN: brain };
	assert.equal(spawnSync(BIN, ["watch", "open", "--link", "rev", "--observer", "w1:p7", "--source-pane", "w1:p1", "--source-session", "conv-1"], { env, encoding: "utf8" }).status, 0);
	const stop = spawnSync(BIN, ["watch-hook", "agy", "stop"], { env, encoding: "utf8", input: JSON.stringify({ conversationId: "conv-1", transcriptPath: transcript, lastUserInput: `${MAILBOX_HEADER} (link m-1). They are suggestions\nnotes` }) });
	assert.equal(stop.status, 0);
	assert.equal(stop.stderr, "", "taken from the transcript: no lag error");
	const turns = readFileSync(join(sb.env.XDG_STATE_HOME, "herdr-split", "watch", "rev", "turns.jsonl"), "utf8");
	assert.match(turns, /real prompt/);
});

// ---- Issue #36: background tasks ----

function writeAgyTranscript(dir: string, id: string, rows: unknown[]): string {
	const logs = join(dir, "brain", id, ".system_generated", "logs");
	mkdirSync(logs, { recursive: true });
	const file = join(logs, "transcript.jsonl");
	writeFileSync(file, jsonl(rows));
	return file;
}

const agyNoticeStep = (notice = NOTICE) => ({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: `<USER_REQUEST>\n${notice}\n</USER_REQUEST>` });
const agyRunningTask = (step: number, taskId: string) => ({
	step_index: step,
	source: "MODEL",
	type: "GENERIC",
	status: "RUNNING",
	content: `Created At: 2026-12-11T07:57:55Z\nTool is running as a background task with task id: ${taskId}\nTask Description: npm test`,
});
const agyTaskMessage = (step: number, taskId: string, body: string) => ({
	step_index: step,
	source: "SYSTEM",
	type: "SYSTEM_MESSAGE",
	status: "DONE",
	content: `<SYSTEM_MESSAGE>\n[Message] sender=${taskId} content=${body}\n</SYSTEM_MESSAGE>`,
});
const agyPlanner = (step: number, content?: string) => ({
	step_index: step,
	source: "MODEL",
	type: "PLANNER_RESPONSE",
	status: "DONE",
	...(content === undefined ? {} : { content }),
});

test("#36: hasRunningBackgroundWork detects running agy steps and clears them only on terminal completion", (t) => {
	const dir = scratch(t);
	const check = (name: string, rows: unknown[]) => hasRunningBackgroundWork("agy", readSession("agy", writeAgyTranscript(dir, name, rows)).path.slice(1));
	assert.equal(check("none", [agyNoticeStep(), agyPlanner(1, "done")]), false);
	assert.equal(check("running-task", [agyNoticeStep(), agyRunningTask(1, "c/task-1"), agyPlanner(2, "waiting")]), true);
	assert.equal(
		check("still-running-msg", [
			agyNoticeStep(),
			agyRunningTask(1, "c/task-1"),
			agyTaskMessage(2, "c/task-1", 'Task id "c/task-1" is still running after 30s'),
			{ step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", content: "Created At: t\nCompleted At: t\nTask: c/task-1\nStatus: RUNNING\n" },
		]),
		true,
		"progress and still-running messages do not mark the task done",
	);
	assert.equal(
		check("finished-msg", [agyNoticeStep(), agyRunningTask(1, "c/task-1"), agyTaskMessage(2, "c/task-1", 'Task id "c/task-1" finished with result:\nCommand exited with code 0.'), agyPlanner(3, "ok")]),
		false,
	);
	assert.equal(
		check("failed-msg", [agyNoticeStep(), agyRunningTask(1, "c/task-1"), agyTaskMessage(2, "c/task-1", 'Task id "c/task-1" failed with error'), agyPlanner(3, "failed")]),
		false,
	);
	assert.equal(
		check("manage-done", [
			agyNoticeStep(),
			agyRunningTask(1, "c/task-1"),
			{ step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: "Created At: t\nCompleted At: t\nTask: c/task-1\nStatus: DONE\n" },
		]),
		false,
	);
	assert.equal(
		check("manage-killed", [
			agyNoticeStep(),
			agyRunningTask(1, "c/task-1"),
			{ step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: "Created At: t\nCompleted At: t\nKilled task c/task-1\n" },
		]),
		false,
	);
	assert.equal(
		check("killed-other-prefix", [
			agyNoticeStep(),
			agyRunningTask(1, "c/task-1"),
			{ step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: "Created At: t\nCompleted At: t\nKilled task c/task-10\n" },
		]),
		true,
		"killing c/task-10 does not mark c/task-1 done",
	);
	assert.equal(check("generic-running", [agyNoticeStep(), { step_index: 1, source: "MODEL", type: "GENERIC", status: "RUNNING", content: "working" }]), true);
	assert.equal(
		check("generic-superseded", [
			agyNoticeStep(),
			{ step_index: 1, source: "MODEL", type: "GENERIC", status: "RUNNING", content: "working" },
			{ step_index: 1, source: "MODEL", type: "GENERIC", status: "DONE", content: "finished" },
		]),
		false,
	);
	assert.equal(
		check("two-one-done", [agyNoticeStep(), agyRunningTask(1, "c/task-1"), agyRunningTask(2, "c/task-2"), agyTaskMessage(3, "c/task-1", 'Task id "c/task-1" finished with result:')]),
		true,
	);
	assert.equal(
		check("two-both-done", [
			agyNoticeStep(),
			agyRunningTask(1, "c/task-1"),
			agyRunningTask(2, "c/task-2"),
			agyTaskMessage(3, "c/task-1", 'Task id "c/task-1" finished with result:'),
			agyTaskMessage(4, "c/task-2", 'Task id "c/task-2" finished with result:'),
			agyPlanner(5, "both done"),
		]),
		false,
	);
	const piEntries = readSession("pi", piFile(dir, "ok")).path;
	assert.equal(hasRunningBackgroundWork("pi", piEntries), false);
	assert.equal(hasRunningBackgroundWork("claude", piEntries), false);
});

test("#36: runOnce waits for the next turn when agy yields with a background task still RUNNING", async (t) => {
	const dir = scratch(t);
	const watch = openLink({ link: "bg", name: "bg", observer: "w1:p9", source: "w1:p1", sourceSession: "src-1" }).link;
	const turn1Rows = [agyNoticeStep(), agyRunningTask(1, "conv-bg/task-1"), agyPlanner(2, "Waiting for the baseline npm test run to finish.")];
	const turn2Rows = [...turn1Rows, agyTaskMessage(3, "conv-bg/task-1", 'Task id "conv-bg/task-1" finished with result:\nok'), agyPlanner(4, "All done, 474/474 tests passed.")];
	writeAgyTranscript(dir, "conv-bg", turn1Rows);
	const session = { agent: "agy", kind: "id", value: "conv-bg" };
	const lines: string[] = [];
	const herdr = fakeHerdr({
		"agent get": [
			agentGet({ agent_status: "idle", completion_seq: 2, terminal_id: "term_9", agent_session: session }),
			agentGet({ agent_status: "idle", completion_seq: 2, terminal_id: "term_9", agent_session: session }),
			agentGet({ agent_status: "working", completion_seq: 2, terminal_id: "term_9", agent_session: session }),
			() => {
				writeAgyTranscript(dir, "conv-bg", turn2Rows);
				return agentGet({ agent_status: "idle", completion_seq: 3, terminal_id: "term_9", focused: true, agent_session: session });
			},
		],
		"pane close": [{}],
		"agent focus": [{}],
	});
	const result = await runOnce(herdr, opts({ name: "bg", agentName: "agy", format: null, link: watch, log: (l: string) => lines.push(l) }));
	assert.equal(result, "closed");
	assert.ok(lines.includes("once: w1:p9 ended its turn with background work still running; waiting for the next turn"), lines.join("\n"));
	assert.match(drained(), /1\. \[bg\] bg finished its first turn\. Its reply: All done, 474\/474 tests passed\.\n/);
	assert.equal(linkIsOpen(watch), false);
	assert.deepEqual(herdr.calls.slice(-2), [["pane", "close", "w1:p9"], ["agent", "focus", "w1:p1"]]);
});

test("#36: runOnce waits across multiple background turns and when the intermediate turn has no assistant text", async (t) => {
	const dir = scratch(t);
	const t1 = [agyNoticeStep(), agyPlanner(1), agyRunningTask(2, "c2/task-2")];
	const t2 = [...t1, agyTaskMessage(3, "c2/task-2", 'Task id "c2/task-2" finished with result:'), agyRunningTask(4, "c2/task-4"), agyPlanner(5, "Running final verification...")];
	const t3 = [...t2, agyTaskMessage(6, "c2/task-4", 'Task id "c2/task-4" finished with result:'), agyPlanner(7, "Committed on fix branch.")];
	writeAgyTranscript(dir, "c2", t1);
	const session = { agent: "agy", kind: "id", value: "c2" };
	const lines: string[] = [];
	const herdr = fakeHerdr({
		"agent get": [
			agentGet({ agent_status: "idle", completion_seq: 2, agent_session: session }),
			() => {
				writeAgyTranscript(dir, "c2", t2);
				return agentGet({ agent_status: "idle", completion_seq: 3, agent_session: session });
			},
			() => {
				writeAgyTranscript(dir, "c2", t3);
				return agentGet({ agent_status: "done", completion_seq: 4, agent_session: session });
			},
		],
		"pane close": [{}],
	});
	assert.equal(await runOnce(herdr, opts({ name: "multi", agentName: "agy", format: null, log: (l: string) => lines.push(l) })), "closed");
	assert.equal(lines.filter((l) => l.includes("background work still running")).length, 2);
	assert.match(drained(), /Its reply: Committed on fix branch\.\n/);
});

test("#36: a completion SYSTEM_MESSAGE with no assistant reply after it is still pending; the later reply is what gets mailed", async (t) => {
	const dir = scratch(t);
	const waiting = [agyNoticeStep(), agyRunningTask(1, "c3/task-1"), agyPlanner(2, "Waiting for the baseline npm test run to finish.")];
	const woken = [...waiting, agyTaskMessage(3, "c3/task-1", 'Task id "c3/task-1" finished with result:\nok')];
	const answered = [...woken, agyPlanner(4, "All done, 474/474 tests passed.")];
	const check = (name: string, rows: unknown[]) => hasRunningBackgroundWork("agy", readSession("agy", writeAgyTranscript(dir, name, rows)).path.slice(1));
	assert.equal(check("woken", woken), true, "the wake-up message alone does not end the turn");
	assert.equal(check("answered", answered), false);
	writeAgyTranscript(dir, "c3", woken);
	const session = { agent: "agy", kind: "id", value: "c3" };
	const lines: string[] = [];
	const herdr = fakeHerdr({
		"agent get": [
			agentGet({ agent_status: "idle", completion_seq: 2, agent_session: session }),
			() => {
				writeAgyTranscript(dir, "c3", answered);
				return agentGet({ agent_status: "idle", completion_seq: 3, agent_session: session });
			},
		],
		"pane close": [{}],
	});
	assert.equal(await runOnce(herdr, opts({ name: "wake", agentName: "agy", format: null, log: (l: string) => lines.push(l) })), "closed");
	assert.equal(lines.filter((l) => l.includes("background work still running")).length, 1);
	const mailed = drained();
	assert.match(mailed, /Its reply: All done, 474\/474 tests passed\.\n/);
	assert.doesNotMatch(mailed, /Waiting for the baseline/);
});

test("#36: runOnce waits when a RUNNING step has no task id until its status flips to DONE", async (t) => {
	const dir = scratch(t);
	const session = { agent: "agy", kind: "id", value: "c-noid" };
	writeAgyTranscript(dir, "c-noid", [agyNoticeStep(), { step_index: 1, source: "MODEL", type: "GENERIC", status: "RUNNING", content: "still running" }, agyPlanner(2, "Waiting...")]);
	const herdr = fakeHerdr({
		"agent get": [
			agentGet({ agent_status: "idle", completion_seq: 2, agent_session: session }),
			() => {
				writeAgyTranscript(dir, "c-noid", [agyNoticeStep(), { step_index: 1, source: "MODEL", type: "GENERIC", status: "DONE", content: "done" }, agyPlanner(2, "Waiting..."), agyPlanner(3, "Finished.")]);
				return agentGet({ agent_status: "idle", completion_seq: 3, agent_session: session });
			},
		],
		"pane close": [{}],
	});
	assert.equal(await runOnce(herdr, opts({ name: "noid", agentName: "agy", format: null })), "closed");
	assert.match(drained(), /Its reply: Finished\.\n/);
});

test("#36: a pane that vanishes or times out while waiting on background work sends nothing and closes nothing", async (t) => {
	const dir = scratch(t);
	const watch = openLink({ link: "bg", observer: "w1:p9", source: "w1:p1", sourceSession: "src-1" }).link;
	const session = { agent: "agy", kind: "id", value: "c-wait" };
	writeAgyTranscript(dir, "c-wait", [agyNoticeStep(), agyRunningTask(1, "c-wait/task-1"), agyPlanner(2, "Waiting...")]);
	const gone = fakeHerdr({
		"agent get": [agentGet({ agent_status: "idle", completion_seq: 2, agent_session: session }), new Error("pane_not_found")],
	});
	assert.equal(await runOnce(gone, opts({ agentName: "agy", format: null, link: watch })), "gone");
	const slow = fakeHerdr({
		"agent get": [agentGet({ agent_status: "idle", completion_seq: 2, agent_session: session }), agentGet({ agent_status: "idle", completion_seq: 2, agent_session: session })],
	});
	assert.equal(await runOnce(slow, opts({ agentName: "agy", format: null, link: watch, timeoutMs: 25 })), "timeout");
	assert.equal(drained(), "");
	assert.equal(linkIsOpen(watch), true);
});

test("#36: a user follow-up after a turn with a RUNNING step does not loop: sends the first reply and keeps the pane open", async (t) => {
	const dir = scratch(t);
	const session = { agent: "agy", kind: "id", value: "c-fu" };
	writeAgyTranscript(dir, "c-fu", [
		agyNoticeStep(),
		agyRunningTask(1, "c-fu/task-1"),
		agyPlanner(2, "Waiting for tests"),
		{ step_index: 3, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\nactually stop\n</USER_REQUEST>" },
		agyPlanner(4, "Stopped"),
	]);
	const herdr = fakeHerdr({ "agent get": [agentGet({ agent_status: "idle", completion_seq: 2, agent_session: session })], "pane close": [{}] });
	assert.equal(await runOnce(herdr, opts({ name: "fu", agentName: "agy", format: null })), "kept");
	assert.match(drained(), /Its reply: Waiting for tests\n/);
	assert.ok(!herdr.calls.some((c) => c[1] === "close"));
});

test("#36 CLI: notify --once waits past an agy turn with a RUNNING step before delivering the reply and closing the pane", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "herdr-split-once36-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const calls = join(dir, "calls.jsonl");
	const count = join(dir, "count");
	const brain = join(dir, "brain");
	const logs = join(brain, "agy-1", ".system_generated", "logs");
	mkdirSync(logs, { recursive: true });
	const transcript = join(logs, "transcript.jsonl");
	const cfg = join(dir, "cfg", "herdr-split");
	mkdirSync(cfg, { recursive: true });
	writeFileSync(join(cfg, "agents.json"), JSON.stringify({ agy: { exec: "agy", format: null } }));
	const fake = join(dir, "herdr");
	writeFileSync(
		fake,
		`#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(a) + "\\n");
const k = a.slice(0, 2).join(" ");
let out = {};
if (k === "agent get" && a[2] === "w1:p9") {
  const n = fs.existsSync(${JSON.stringify(count)}) ? Number(fs.readFileSync(${JSON.stringify(count)}, "utf8")) : 0;
  fs.writeFileSync(${JSON.stringify(count)}, String(n + 1));
  const session = { agent: "agy", kind: "id", value: "agy-1" };
  if (n === 0) out = { result: { agent: { agent_status: "idle", completion_seq: 1 } } };
  else if (n === 1) {
    fs.writeFileSync(${JSON.stringify(transcript)}, [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\\nthe notice\\n</USER_REQUEST>" }),
      JSON.stringify({ step_index: 1, source: "MODEL", type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: agy-1/task-1" }),
      JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "Waiting for npm test..." }),
    ].join("\\n") + "\\n");
    out = { result: { agent: { agent_status: "idle", completion_seq: 2, agent_session: session } } };
  } else {
    fs.appendFileSync(${JSON.stringify(transcript)}, [
      JSON.stringify({ step_index: 3, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content: 'Task id "agy-1/task-1" finished with result: ok' }),
      JSON.stringify({ step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "Tests passed, work complete." }),
    ].join("\\n") + "\\n");
    out = { result: { agent: { agent_status: "idle", completion_seq: 3, focused: true, agent_session: session } } };
  }
}
process.stdout.write(JSON.stringify(out));
`,
	);
	chmodSync(fake, 0o755);
	const notice = join(dir, "notice.txt");
	writeFileSync(notice, "the notice");
	const env = { ...process.env, HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SPLIT_HERDR: fake, HERDR_SPLIT_AGY_BRAIN: brain, TMPDIR: dir, XDG_CONFIG_HOME: join(dir, "cfg"), XDG_STATE_HOME: join(dir, "state") };
	const r = spawnSync(BIN, ["notify", "--pane", "w1:p9", "--notice-file", notice, "--once", "--agent", "agy", "--source-pane", "w1:p1", "--source-session", "sid-36", "--name", "bg"], { env, encoding: "utf8", timeout: 20000 });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /ended its turn with background work still running; waiting for the next turn/);
	assert.match(r.stdout, /once: pane w1:p9 closed/);
	const list = JSON.parse(spawnSync(BIN, ["watch", "list", "--source-pane", "w1:p1", "--source-session", "sid-36"], { env, encoding: "utf8" }).stdout);
	const out = spawnSync(BIN, ["watch", "drain", "--link", list.find((l: { mailbox?: boolean }) => l.mailbox).link], { env, encoding: "utf8" }).stdout;
	assert.match(out, /1\. \[bg\] bg finished its first turn\. Its reply: Tests passed, work complete\.\n/);
});
