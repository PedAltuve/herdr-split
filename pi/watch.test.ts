import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerWatch, type CliResult } from "./watch.ts";

const BIN = fileURLToPath(new URL("../bin/herdr-split", import.meta.url));

type Handler = (event: any, ctx: any) => Promise<unknown>;

function setup(opts: { env?: Record<string, string | undefined>; links?: { link: string }[]; drains?: Record<string, string>; fail?: string } = {}) {
	const handlers: Record<string, Handler> = {};
	const calls: { args: string[]; input?: string }[] = [];
	const run = async (args: string[], input?: string): Promise<CliResult> => {
		calls.push({ args, input });
		if (opts.fail === args[1]) return { code: 1, out: "", err: "herdr-split: boom\n" };
		if (args[1] === "drain") return { code: 0, out: opts.drains?.[args[3]!] ?? "", err: "" };
		return { code: 0, out: "", err: "" };
	};
	registerWatch({ on: (name: string, h: Handler) => (handlers[name] = h) } as never, { run, list: () => opts.links ?? [], env: "env" in opts ? opts.env! : { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" } });
	return { handlers, calls };
}

const notified: [string, string][] = [];
const entry = (role: string, content: unknown) => ({ type: "message", message: { role, content } });
const ctx = (branch: unknown[], file: string | null = "/sessions/a.jsonl") => ({ sessionManager: { getBranch: () => branch, getSessionFile: () => file ?? undefined }, ui: { notify: (m: string, l: string) => notified.push([m, l]) } });

test("S7: a settled turn is forwarded to every open link of this pane: last prompt + final assistant text", async () => {
	const { handlers, calls } = setup({ links: [{ link: "rev" }, { link: "sec" }] });
	const branch = [entry("user", "old"), entry("assistant", "older"), entry("user", [{ type: "text", text: "build" }, { type: "image" }, { type: "text", text: "it" }]), { type: "custom" }, entry("assistant", [{ type: "text", text: "working" }]), entry("toolResult", "x"), entry("assistant", "done")];
	await handlers.agent_settled!({ aborted: false }, ctx(branch));
	assert.deepEqual(calls.map((c) => c.args), [["watch", "forward", "--link", "rev"], ["watch", "forward", "--link", "sec"]]);
	for (const c of calls) assert.deepEqual(JSON.parse(c.input!), { source: "pi", prompt: "build\nit", reply: "done" });
});

test("S7: an aborted turn, a missing pane id or no open link forwards nothing", async () => {
	const aborted = setup({ links: [{ link: "rev" }] });
	await aborted.handlers.agent_settled!({ aborted: true }, ctx([entry("user", "x")]));
	assert.deepEqual(aborted.calls, []);
	const noPane = setup({ env: {}, links: [{ link: "rev" }] });
	await noPane.handlers.agent_settled!({ aborted: false }, ctx([entry("user", "x")]));
	await noPane.handlers.before_agent_start!({ messageType: "user" }, ctx([]));
	assert.deepEqual(noPane.calls, []);
	const none = setup({ links: [] });
	await none.handlers.agent_settled!({ aborted: false }, ctx([entry("user", "x")]));
	assert.deepEqual(none.calls, []);
});

test("S7: a failing forward is a warning, never an exception", async () => {
	notified.length = 0;
	const { handlers } = setup({ links: [{ link: "rev" }], fail: "forward" });
	await handlers.agent_settled!({ aborted: false }, ctx([entry("user", "x"), entry("assistant", "y")]));
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(notified, [["boom", "warning"]]);
});

test("S7: before a user prompt the pending notes of each link come back as one displayed message", async () => {
	const { handlers, calls } = setup({ links: [{ link: "rev" }, { link: "sec" }, { link: "idle" }], drains: { rev: "NOTES-REV\n", sec: "NOTES-SEC\n" } });
	const out = await handlers.before_agent_start!({ messageType: "user" }, ctx([]));
	assert.deepEqual(out, { message: { customType: "herdr-split-watch", content: "NOTES-REV\n\nNOTES-SEC\n", display: true } });
	assert.deepEqual(calls.map((c) => c.args), [["watch", "drain", "--link", "rev"], ["watch", "drain", "--link", "sec"], ["watch", "drain", "--link", "idle"]]);
});

test("S7: other prompts and empty inboxes inject nothing and drain nothing", async () => {
	const other = setup({ links: [{ link: "rev" }], drains: { rev: "N" } });
	assert.equal(await other.handlers.before_agent_start!({ messageType: "extension" }, ctx([])), undefined);
	assert.deepEqual(other.calls, []);
	const empty = setup({ links: [{ link: "rev" }] });
	assert.equal(await empty.handlers.before_agent_start!({ messageType: "user" }, ctx([])), undefined);
});

test("S2: with no open link a prompt and a settled turn spawn no process at all; links opened or closed by another process are seen at once", async () => {
	const state = mkdtempSync(join(tmpdir(), "herdr-split-pi-state-"));
	const before = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = state;
	try {
		const handlers: Record<string, Handler> = {};
		const calls: string[][] = [];
		const run = async (args: string[]): Promise<CliResult> => (calls.push(args), { code: 0, out: "", err: "" });
		registerWatch({ on: (name: string, h: Handler) => (handlers[name] = h) } as never, { run, env: { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" } });
		const cli = (...args: string[]) => assert.equal(spawnSync(BIN, args, { env: { ...process.env, XDG_STATE_HOME: state }, encoding: "utf8" }).status, 0);
		const turn = async () => {
			await handlers.before_agent_start!({ messageType: "user" }, ctx([]));
			await handlers.agent_settled!({ aborted: false }, ctx([entry("user", "x"), entry("assistant", "y")]));
		};
		await turn();
		assert.deepEqual(calls, []);
		cli("watch", "open", "--link", "other-pane", "--observer", "w1:p7", "--source-pane", "w9:p9");
		await turn();
		assert.deepEqual(calls, []);
		cli("watch", "open", "--link", "mine", "--observer", "w1:p8", "--source-pane", "w1:p1");
		await turn();
		assert.deepEqual(calls.map((c) => c.slice(0, 4)), [["watch", "drain", "--link", "mine"], ["watch", "forward", "--link", "mine"]]);
		cli("watch", "close", "--link", "mine");
		calls.length = 0;
		await turn();
		assert.deepEqual(calls, []);
	} finally {
		if (before === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = before;
	}
});

test("S5: the adapter lists the links of this pane for its own session file; another conversation's links are neither drained nor forwarded to", async () => {
	const state = mkdtempSync(join(tmpdir(), "herdr-split-pi-state-"));
	const before = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = state;
	try {
		const handlers: Record<string, Handler> = {};
		const calls: string[][] = [];
		const run = async (args: string[]): Promise<CliResult> => (calls.push(args), { code: 0, out: "", err: "" });
		registerWatch({ on: (name: string, h: Handler) => (handlers[name] = h) } as never, { run, env: { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" } });
		const cli = (...args: string[]) => assert.equal(spawnSync(BIN, args, { env: { ...process.env, XDG_STATE_HOME: state }, encoding: "utf8" }).status, 0);
		cli("watch", "open", "--link", "mine", "--observer", "w1:p8", "--source-pane", "w1:p1", "--source-session", "/sessions/a.jsonl");
		cli("watch", "open", "--link", "theirs", "--observer", "w1:p9", "--source-pane", "w1:p1", "--source-session", "/sessions/b.jsonl");
		await handlers.before_agent_start!({ messageType: "user" }, ctx([]));
		await handlers.agent_settled!({ aborted: false }, ctx([entry("user", "x"), entry("assistant", "y")]));
		assert.deepEqual(calls.map((c) => c.slice(0, 4)), [["watch", "drain", "--link", "mine"], ["watch", "forward", "--link", "mine"]]);
		calls.length = 0;
		await handlers.before_agent_start!({ messageType: "user" }, ctx([], "/sessions/new.jsonl"));
		await handlers.agent_settled!({ aborted: false }, ctx([entry("user", "x")], null));
		assert.deepEqual(calls, []);
	} finally {
		if (before === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = before;
	}
});

test("S8: when the final assistant message has no text the turn is forwarded with an empty reply, never an earlier intermediate text", async () => {
	const { handlers, calls } = setup({ links: [{ link: "rev" }] });
	const branch = [entry("user", "build"), entry("assistant", "let me look first"), entry("toolResult", "x"), entry("assistant", [{ type: "toolCall", name: "bash" }]), entry("toolResult", "y"), entry("assistant", [{ type: "thinking", thinking: "..." }])];
	await handlers.agent_settled!({ aborted: false }, ctx(branch));
	assert.deepEqual(calls.map((c) => c.args), [["watch", "forward", "--link", "rev"]]);
	assert.deepEqual(JSON.parse(calls[0]!.input!), { source: "pi", prompt: "build", reply: "" });
});

test("S8 preserve: the final assistant text is the reply even when an earlier assistant message had text too", async () => {
	const { handlers, calls } = setup({ links: [{ link: "rev" }] });
	await handlers.agent_settled!({ aborted: false }, ctx([entry("user", "q"), entry("assistant", "first"), entry("toolResult", "x"), entry("assistant", "final")]));
	assert.equal(JSON.parse(calls[0]!.input!).reply, "final");
});
