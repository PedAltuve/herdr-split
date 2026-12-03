import { test } from "node:test";
import assert from "node:assert/strict";
import { registerWatch, type CliResult } from "./watch.ts";

type Handler = (event: any, ctx: any) => Promise<unknown>;

function setup(opts: { env?: Record<string, string | undefined>; links?: { link: string }[]; drains?: Record<string, string>; fail?: string } = {}) {
	const handlers: Record<string, Handler> = {};
	const calls: { args: string[]; input?: string }[] = [];
	const run = async (args: string[], input?: string): Promise<CliResult> => {
		calls.push({ args, input });
		if (args[1] === "list") return { code: 0, out: JSON.stringify(opts.links ?? []), err: "" };
		if (opts.fail === args[1]) return { code: 1, out: "", err: "herdr-split: boom\n" };
		if (args[1] === "drain") return { code: 0, out: opts.drains?.[args[3]!] ?? "", err: "" };
		return { code: 0, out: "", err: "" };
	};
	registerWatch({ on: (name: string, h: Handler) => (handlers[name] = h) } as never, { run, env: "env" in opts ? opts.env! : { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" } });
	return { handlers, calls };
}

const notified: [string, string][] = [];
const entry = (role: string, content: unknown) => ({ type: "message", message: { role, content } });
const ctx = (branch: unknown[]) => ({ sessionManager: { getBranch: () => branch }, ui: { notify: (m: string, l: string) => notified.push([m, l]) } });

test("S7: a settled turn is forwarded to every open link of this pane: last prompt + final assistant text", async () => {
	const { handlers, calls } = setup({ links: [{ link: "rev" }, { link: "sec" }] });
	const branch = [entry("user", "old"), entry("assistant", "older"), entry("user", [{ type: "text", text: "build" }, { type: "image" }, { type: "text", text: "it" }]), { type: "custom" }, entry("assistant", [{ type: "text", text: "working" }]), entry("toolResult", "x"), entry("assistant", "done")];
	await handlers.agent_settled!({ aborted: false }, ctx(branch));
	assert.deepEqual(calls.map((c) => c.args), [["watch", "list", "--source-pane", "w1:p1"], ["watch", "forward", "--link", "rev"], ["watch", "forward", "--link", "sec"]]);
	for (const c of calls.slice(1)) assert.deepEqual(JSON.parse(c.input!), { source: "pi", prompt: "build\nit", reply: "done" });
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
	assert.deepEqual(none.calls.map((c) => c.args[1]), ["list"]);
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
	assert.deepEqual(calls.map((c) => c.args), [["watch", "list", "--source-pane", "w1:p1"], ["watch", "drain", "--link", "rev"], ["watch", "drain", "--link", "sec"], ["watch", "drain", "--link", "idle"]]);
});

test("S7: other prompts and empty inboxes inject nothing and drain nothing", async () => {
	const other = setup({ links: [{ link: "rev" }], drains: { rev: "N" } });
	assert.equal(await other.handlers.before_agent_start!({ messageType: "extension" }, ctx([])), undefined);
	assert.deepEqual(other.calls, []);
	const empty = setup({ links: [{ link: "rev" }] });
	assert.equal(await empty.handlers.before_agent_start!({ messageType: "user" }, ctx([])), undefined);
});
