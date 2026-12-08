import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { slashUsage } from "../core/help.ts";
import { listRoles } from "../core/roles.ts";
import { listAgents } from "../core/split.ts";
import { agentCompletions, runSplit, splitCommandInfo, type SplitDeps } from "./split-command.ts";

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

function session(): string {
	const f = join(mkdtempSync(join(tmpdir(), "herdr-split-pi-")), "s.jsonl");
	writeFileSync(
		f,
		jsonl([
			{ type: "session", id: "s", cwd: "/repo" },
			{ type: "message", id: "u1", parentId: null, message: { role: "user", content: "first" } },
			{ type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: "one" } },
			{ type: "message", id: "u2", parentId: "a1", message: { role: "user", content: "second" } },
			{ type: "message", id: "a2", parentId: "u2", message: { role: "assistant", content: "two" } },
		]),
	);
	return f;
}

function deps(over: Partial<SplitDeps> & { pick?: string | undefined } = {}) {
	const log: { notify: [string, string][]; branched: string[]; launched: string[][]; selectTitle?: string; selectOptions?: string[] } = {
		notify: [],
		branched: [],
		launched: [],
		cli: [],
	};
	const file = session();
	const d: SplitDeps = {
		env: { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" },
		sessionFile: file,
		leafId: "a2",
		configFile: undefined,
		select: async (title, options) => {
			log.selectTitle = title;
			log.selectOptions = options;
			return "pick" in over ? over.pick : options[0];
		},
		notify: (msg, level) => log.notify.push([msg, level]),
		branch: (src, cutId) => {
			log.branched.push(`${src}@${cutId}`);
			return "/sessions/branched.jsonl";
		},
		launch: async (args) => {
			log.launched.push(args);
			return { pane: "w1:p5", command: "x" };
		},
		cli: async (args) => {
			log.cli.push(args);
			return { code: 0, out: "", err: "" };
		},
		...over,
	};
	return { d, log, file };
}

test("completions list the known agents and roles by prefix", () => {
	assert.deepEqual(agentCompletions("g").map((i) => i.value), ["gentle"]);
	assert.deepEqual(agentCompletions("j").map((i) => i.value), ["judge"]);
	assert.deepEqual(agentCompletions("").map((i) => i.value), ["claude", "codex", "gentle", "pi", "judge", "send", "unwatch"]);
	assert.equal(agentCompletions("zz"), null);
});

test("after an agent, completions offer the roles for the second word", () => {
	assert.deepEqual(agentCompletions("gentle ").map((i) => i.value), ["gentle judge"]);
	assert.deepEqual(agentCompletions("gentle j").map((i) => i.value), ["gentle judge"]);
	assert.equal(agentCompletions("judge "), null);
	assert.equal(agentCompletions("gentle judge "), null);
});

function config(): string {
	const f = join(mkdtempSync(join(tmpdir(), "herdr-split-cfg-")), "agents.json");
	writeFileSync(f, JSON.stringify({ aider: { exec: "aider", format: null } }));
	return f;
}

test("the registered /split completions and description include agents from agents.json", () => {
	const info = splitCommandInfo(config());
	assert.deepEqual(info.getArgumentCompletions("a")?.map((i) => i.value), ["aider"]);
	assert.equal(info.description, `Branch this conversation into another agent in a new Herdr pane: ${slashUsage(listAgents(config()), listRoles(undefined, listAgents(config())))}`);
	assert.match(info.description, /\/split <aider\|claude\|codex\|gentle\|pi\|judge> \[<role>\] \[--name <name>\] \[--from\] \[--model <id>\] \[--once\] \[--watch\[=every-turn\]\] \[<prompt>\]/);
	assert.match(splitCommandInfo(undefined).description, /: \/split <claude\|codex\|gentle\|pi\|judge> .*roles: judge\)$/);
});

test("a malformed agents.json does not break registering /split", () => {
	const f = join(mkdtempSync(join(tmpdir(), "herdr-split-cfg-")), "agents.json");
	writeFileSync(f, "{ not json");
	const info = splitCommandInfo(f);
	assert.match(info.description, new RegExp(`^Branch this conversation into another agent in a new Herdr pane: /split <claude\\|codex\\|gentle\\|pi\\|judge> .*\\(ignoring ${f.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}: .+\\)$`));
	assert.deepEqual(info.getArgumentCompletions("g")?.map((i) => i.value), ["gentle"]);
});

test("/split gentle --from: picks a turn newest-first, branches the Pi session natively and launches", async () => {
	const { d, log, file } = deps({ pick: "1. first" });
	await runSplit("gentle --from", d);
	assert.equal(log.selectTitle, "Branch after which message? The branch keeps it and everything before it.");
	assert.deepEqual(log.selectOptions, ["2. second", "1. first"]);
	assert.deepEqual(log.branched, [`${file}@a1`]);
	assert.deepEqual(log.launched, [["launch", "--agent", "gentle", "--source-kind", "pi", "--session", file, "--cut", "a1", "--branched", "/sessions/branched.jsonl"]]);
	assert.deepEqual(log.notify, [["Split opened in pane w1:p5 with gentle.", "info"]]);
});

test("/split --model for an agent without a model flag fails before any select, branch or launch", async () => {
	const configFile = join(mkdtempSync(join(tmpdir(), "herdr-split-cfg-")), "agents.json");
	writeFileSync(configFile, JSON.stringify({ plain: { exec: "plain" } }));
	const { d, log } = deps({ configFile });
	let selected = false;
	d.select = async () => ((selected = true), undefined);
	await runSplit("plain --from --model opus", d);
	assert.deepEqual(log.notify, [['Agent "plain" cannot take a model: set "model" to its model flag (for example "--model") in agents.json', "error"]]);
	assert.deepEqual(log.branched, []);
	assert.deepEqual(log.launched, []);
	assert.equal(selected, false);
});

test("/split gentle --model: launch gets the model, with the native branch", async () => {
	const { d, log, file } = deps();
	await runSplit("gentle --model opus review", d);
	assert.deepEqual(log.launched, [["launch", "--agent", "gentle", "--source-kind", "pi", "--session", file, "--cut", "a2", "--branched", "/sessions/branched.jsonl", "--model", "opus", "--prompt", "review"]]);
});

test("/split claude: no native Pi branch, the core writes a transcript", async () => {
	const { d, log, file } = deps();
	await runSplit("claude", d);
	assert.deepEqual(log.branched, []);
	assert.deepEqual(log.launched, [["launch", "--agent", "claude", "--source-kind", "pi", "--session", file, "--cut", "a2"]]);
});

test("/split with an unknown agent reports the known list and launches nothing", async () => {
	const { d, log } = deps();
	await runSplit("vim", d);
	assert.deepEqual(log.notify, [['Unknown agent "vim". Known agents: claude, codex, gentle, pi. Known roles: judge', "error"]]);
	assert.deepEqual(log.launched, []);
	assert.equal(log.selectOptions, undefined);
});

test("/split without an agent asks for one", async () => {
	const { d, log } = deps({ pick: undefined });
	await runSplit("", d);
	assert.equal(log.selectTitle, "Split into which agent or role?");
	assert.deepEqual(log.selectOptions, ["claude", "codex", "gentle", "pi", "judge"]);
	assert.deepEqual(log.launched, []);
});

test("/split outside Herdr explains and launches nothing", async () => {
	const { d, log } = deps({ env: {} });
	await runSplit("claude", d);
	assert.deepEqual(log.notify, [["/split needs Herdr: run Pi inside a Herdr pane.", "error"]]);
	assert.deepEqual(log.launched, []);
});

test("cancelling the picker launches nothing", async () => {
	const { d, log } = deps({ pick: undefined });
	await runSplit("claude --from", d);
	assert.deepEqual(log.launched, []);
	assert.deepEqual(log.notify, [["Split cancelled.", "info"]]);
});

test("launch failures are reported", async () => {
	const { d, log } = deps({ launch: async () => { throw new Error("herdr pane split failed: no room"); } });
	await runSplit("claude", d);
	assert.deepEqual(log.notify, [["/split failed: herdr pane split failed: no room", "error"]]);
});

test("/split gentle --name reviewer passes the name to the core", async () => {
	const { d, log, file } = deps();
	await runSplit("gentle --name reviewer", d);
	assert.deepEqual(log.launched, [["launch", "--agent", "gentle", "--source-kind", "pi", "--session", file, "--cut", "a2", "--branched", "/sessions/branched.jsonl", "--name", "reviewer"]]);
});

test("S1: /split gentle <prompt> passes the prompt to the core with --prompt, after the name", async () => {
	const { d, log, file } = deps();
	await runSplit("gentle --name rev run a judge\non PR X", d);
	assert.deepEqual(log.launched, [["launch", "--agent", "gentle", "--source-kind", "pi", "--session", file, "--cut", "a2", "--branched", "/sessions/branched.jsonl", "--name", "rev", "--prompt", "run a judge on PR X"]]);
	assert.deepEqual(log.notify, [["Split opened in pane w1:p5 with gentle.", "info"]]);
});

test("S1: /split gentle judge <prompt> keeps the role and sends the prompt; a non-role second word is prompt", async () => {
	const withRole = deps();
	await runSplit("claude judge only review the PR", withRole.d);
	assert.deepEqual(withRole.log.launched, [["launch", "--agent", "claude", "--role", "judge", "--source-kind", "pi", "--session", withRole.file, "--cut", "a2", "--prompt", "only review the PR"]]);
	const noRole = deps();
	await runSplit("claude nope at all", noRole.d);
	assert.deepEqual(noRole.log.launched, [["launch", "--agent", "claude", "--source-kind", "pi", "--session", noRole.file, "--cut", "a2", "--prompt", "nope at all"]]);
});

test("S2: a prompt over 4000 characters is reported before anything is picked, branched or launched", async () => {
	const { d, log } = deps();
	await runSplit(`gentle ${"a".repeat(4001)}`, d);
	assert.deepEqual(log.notify, [["The prompt is 4001 characters long; the limit is 4000", "error"]]);
	assert.deepEqual(log.launched, []);
	assert.deepEqual(log.branched, []);
	assert.equal(log.selectOptions, undefined);
});

test("/split judge: a role alone launches with --agent <role>, branching natively as the role's agent is gentle", async () => {
	const { d, log, file } = deps();
	await runSplit("judge", d);
	assert.deepEqual(log.launched, [["launch", "--agent", "judge", "--source-kind", "pi", "--session", file, "--cut", "a2", "--branched", "/sessions/branched.jsonl"]]);
	assert.deepEqual(log.notify, [["Split opened in pane w1:p5 with gentle.", "info"]]);
});

test("/split claude judge: agent plus role, no native branch for a non-pi agent", async () => {
	const { d, log, file } = deps();
	await runSplit("claude judge", d);
	assert.deepEqual(log.branched, []);
	assert.deepEqual(log.launched, [["launch", "--agent", "claude", "--role", "judge", "--source-kind", "pi", "--session", file, "--cut", "a2"]]);
});

test("/split with an invalid name, an unknown agent or a missing name value reports it and launches nothing", async () => {
	for (const [args, message] of [
		["gentle --name Bad", '--name must match ^[a-z][a-z0-9_-]{0,31}$, got "Bad"'],
		["vim", 'Unknown agent "vim". Known agents: claude, codex, gentle, pi. Known roles: judge'],
		["gentle --name", "--name needs a value"],
	] as const) {
		const { d, log } = deps();
		await runSplit(args, d);
		assert.deepEqual(log.notify, [[message, "error"]], args);
		assert.deepEqual(log.launched, []);
		assert.equal(log.selectOptions, undefined);
	}
});

test("an agents.json agent named judge still registers /split, without the built-in judge role", () => {
	const f = join(mkdtempSync(join(tmpdir(), "herdr-split-cfg-")), "agents.json");
	writeFileSync(f, JSON.stringify({ judge: { exec: "judge-cli", format: null } }));
	const info = splitCommandInfo(f);
	assert.doesNotMatch(info.description, /ignoring/);
	assert.match(info.description, /judge/);
	assert.deepEqual(info.getArgumentCompletions("ju")?.map((i) => i.value), ["judge"]);
});

test("transcript-only agents never create a native Pi branch", async () => {
	const { d, log } = deps();
	await runSplit("codex", d);
	assert.deepEqual(log.branched, []);
	assert.equal(log.launched.length, 1);
	assert.equal(log.launched[0]!.includes("--branched"), false);
});

test("a repeated --name is rejected before anything is picked or launched", async () => {
	for (const args of ["gentle --name first --name second", "gentle --name a' --name second"]) {
		const { d, log } = deps();
		await runSplit(args, d);
		assert.deepEqual(log.launched, [], args);
		assert.deepEqual(log.branched, [], args);
		assert.equal(log.selectOptions, undefined, args);
		assert.deepEqual(log.notify, [["--name can be given only once", "error"]], args);
	}
});

test("a malformed roles.json does not break registering /split and is reported once, naming the file", () => {
	const f = join(mkdtempSync(join(tmpdir(), "herdr-split-cfg-")), "roles.json");
	writeFileSync(f, "{ not json");
	const info = splitCommandInfo(undefined, f);
	assert.match(info.description, /: \/split <claude\|codex\|gentle\|pi\|judge> .*roles: judge\)/);
	assert.equal(info.description.split(f).length, 2, info.description);
	assert.deepEqual(info.getArgumentCompletions("g")?.map((i) => i.value), ["gentle"]);
});

test("a malformed agents.json names the file once in the /split description", () => {
	const f = join(mkdtempSync(join(tmpdir(), "herdr-split-cfg-")), "agents.json");
	writeFileSync(f, "{ not json");
	assert.equal(splitCommandInfo(f).description.split(f).length, 2);
});

/** A git project with `.herdr-split/roles/<file>`. */
function project(files: Record<string, string>): { root: string; dir: string } {
	const root = mkdtempSync(join(tmpdir(), "herdr-split-pi-proj-"));
	mkdirSync(join(root, ".git"));
	const dir = join(root, ".herdr-split", "roles");
	mkdirSync(dir, { recursive: true });
	for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
	return { root, dir };
}

test("S6: completions offer project role files with their source; the description reports ignored files", () => {
	const { root, dir } = project({ "critic.md": "Critique.", "judge.md": "Hostile." });
	const items = agentCompletions("", undefined, undefined, root)!;
	assert.deepEqual(items.map((i) => [i.value, i.description]), [
		["claude", undefined],
		["codex", undefined],
		["gentle", undefined],
		["pi", undefined],
		["critic", join(dir, "critic.md")],
		["judge", "built-in"],
		["send", "Announce the turns not announced yet to the observer"],
		["unwatch", "Close a watch link"],
	]);
	const info = splitCommandInfo(undefined, undefined, root);
	assert.ok(info.description.endsWith(` (ignoring ${join(dir, "judge.md")}: a project role cannot replace the "judge" role from built-in)`), info.description);
	assert.deepEqual(info.getArgumentCompletions("cr")?.map((i) => i.value), ["critic"]);
});

test("S4: /split in Pi warns about ignored role files and still launches; an ignored role is refused", async () => {
	const { root, dir } = project({ "critic.md": "Critique.", "ghost.md": "---\nagent: vim\n---\nx" });
	const ok = deps({ cwd: root, pick: "2. second" });
	await runSplit("critic", ok.d);
	assert.deepEqual(ok.log.notify[0], [`ignoring ${join(dir, "ghost.md")}: it uses unknown agent "vim"`, "info"]);
	assert.deepEqual(ok.log.launched[0]!.slice(0, 3), ["launch", "--agent", "critic"]);
	const bad = deps({ cwd: root });
	await runSplit("ghost", bad.d);
	assert.deepEqual(bad.log.notify.at(-1), [`Role "ghost" cannot be used: ${join(dir, "ghost.md")}: it uses unknown agent "vim"`, "error"]);
	assert.deepEqual(bad.log.launched, []);
});

test("S4: completions offer send and unwatch by prefix, with no second word", () => {
	assert.deepEqual(agentCompletions("s").map((i) => [i.value, i.description]), [["send", "Announce the turns not announced yet to the observer"]]);
	assert.deepEqual(agentCompletions("un").map((i) => [i.value, i.description]), [["unwatch", "Close a watch link"]]);
	assert.equal(agentCompletions("send "), null);
	assert.equal(agentCompletions("unwatch "), null);
	assert.deepEqual(agentCompletions("gentle ").map((i) => i.value), ["gentle judge"]);
});

test("S1: /split gentle --watch passes the mode after the name and reports the link", async () => {
	const { d, log, file } = deps({
		launch: async (args) => {
			log.launched.push(args);
			return { pane: "w1:p5", command: "x", watch: { link: "rev", mode: "on-demand" } };
		},
	});
	await runSplit("gentle --name rev --watch", d);
	assert.deepEqual(log.launched, [["launch", "--agent", "gentle", "--source-kind", "pi", "--session", file, "--cut", "a2", "--branched", "/sessions/branched.jsonl", "--name", "rev", "--watch", "on-demand"]]);
	assert.deepEqual(log.notify, [["Split opened in pane w1:p5 with gentle. Watching (on-demand): /split send rev announces the new turns; /split unwatch rev stops it.", "info"]]);
});

test("S1: --watch=every-turn is passed on, and a link opened by a role is reported too", async () => {
	const every = deps({ launch: async (args) => (every.log.launched.push(args), { pane: "w1:p5", command: "x", watch: { link: "w-1234abcd", mode: "every-turn" } }) });
	await runSplit("claude --watch=every-turn", every.d);
	assert.deepEqual(every.log.launched[0]!.slice(-2), ["--watch", "every-turn"]);
	assert.deepEqual(every.log.notify, [["Split opened in pane w1:p5 with claude. Watching (every-turn): each finished turn is announced; /split unwatch stops it.", "info"]]);
	const viaRole = deps({ launch: async (args) => (viaRole.log.launched.push(args), { pane: "w1:p5", command: "x", agent: "gentle", watch: { link: "judge", mode: "every-turn" } }) });
	await runSplit("judge", viaRole.d);
	assert.equal(viaRole.log.launched[0]!.includes("--watch"), false);
	assert.deepEqual(viaRole.log.notify, [["Split opened in pane w1:p5 with gentle. Watching (every-turn): each finished turn is announced; /split unwatch judge stops it.", "info"]]);
});

test("S1: a link that could not be opened is reported as an error after the split opened", async () => {
	const { d, log } = deps({ launch: async () => ({ pane: "w1:p5", command: "x", watchError: "link rev already exists" }) });
	await runSplit("claude --name rev --watch", d);
	assert.deepEqual(log.notify, [["Split opened in pane w1:p5 with claude, but the watch link could not be opened: link rev already exists", "error"]]);
});

test("S1: an invalid --watch value is reported before anything is picked or launched", async () => {
	const { d, log } = deps();
	await runSplit("gentle --watch=always", d);
	assert.deepEqual(log.notify, [['--watch must be on-demand or every-turn, got "always"', "error"]]);
	assert.deepEqual(log.launched, []);
	assert.equal(log.selectOptions, undefined);
});

const link = (name: string | undefined, observer: string, mode = "on-demand") => ({ link: name ? name : `w-${observer.replace(/\W/g, "")}`, ...(name ? { name } : {}), observer, source: "w1:p1", mode, seq: 0, announced: 0 });
/** A cli fake: `watch list` answers with `links`, every other call with `result`. */
function cliWith(links: unknown[], result = { code: 0, out: "", err: "" }) {
	const calls: string[][] = [];
	return { calls, cli: async (args: string[]) => (calls.push(args), args[1] === "list" ? { code: 0, out: JSON.stringify(links), err: "" } : result) };
}

test("S3: /split send announces the only open link of this pane and prints the core's answer", async () => {
	const c = cliWith([link("rev", "w1:p7")], { code: 0, out: "announced turns 1-2 of link rev\n", err: "" });
	const { d, log, file } = deps({ cli: c.cli });
	await runSplit("send", d);
	assert.deepEqual(c.calls, [["watch", "list", "--source-pane", "w1:p1", "--source-session", file], ["watch", "send", "--link", "rev"]]);
	assert.deepEqual(log.notify, [["announced turns 1-2 of link rev", "info"]]);
	assert.deepEqual(log.launched, []);
	assert.equal(log.selectOptions, undefined);
});

test("S3: /split send <name> picks the link of that split; an unknown name says so", async () => {
	const c = cliWith([link("rev", "w1:p7"), link("sec", "w1:p8")], { code: 0, out: "nothing to announce on link sec\n", err: "" });
	const { d, log } = deps({ cli: c.cli });
	await runSplit("send sec", d);
	assert.deepEqual(c.calls[1], ["watch", "send", "--link", "sec"]);
	assert.deepEqual(log.notify, [["nothing to announce on link sec", "info"]]);
	const unknown = deps({ cli: cliWith([link("rev", "w1:p7")]).cli });
	await runSplit("send nope", unknown.d);
	assert.deepEqual(unknown.log.notify, [['No open watch link named "nope" for this conversation.', "error"]]);
});

test("S3: several links and no name ask which one; cancelling does nothing", async () => {
	const c = cliWith([link("rev", "w1:p7", "every-turn"), link(undefined, "w1:p9")]);
	const { d, log } = deps({ cli: c.cli, pick: "rev (pane w1:p7, every-turn)" });
	await runSplit("send", d);
	assert.equal(log.selectTitle, "Which watch link?");
	assert.deepEqual(log.selectOptions, ["rev (pane w1:p7, every-turn)", "w-w1p9 (pane w1:p9, on-demand)"]);
	assert.deepEqual(c.calls[1], ["watch", "send", "--link", "rev"]);
	const cancelled = cliWith([link("rev", "w1:p7"), link("sec", "w1:p8")]);
	const k = deps({ cli: cancelled.cli, pick: undefined });
	await runSplit("send", k.d);
	assert.equal(cancelled.calls.length, 1);
	assert.deepEqual(k.log.notify, [["Cancelled.", "info"]]);
});

test("S3: with no open link, send says how to start one", async () => {
	const c = cliWith([]);
	const { d, log } = deps({ cli: c.cli });
	await runSplit("send", d);
	assert.equal(c.calls.length, 1);
	assert.deepEqual(log.notify, [["No watch link is open for this conversation. Start one with /split <agent> --watch.", "error"]]);
});

test("S3: a failing send shows the core's reason without its prefix", async () => {
	const c = cliWith([link("rev", "w1:p7")], { code: 1, out: "", err: "herdr-split: the observer pane of link rev no longer exists; link closed\n" });
	const { d, log } = deps({ cli: c.cli });
	await runSplit("send", d);
	assert.deepEqual(log.notify, [["the observer pane of link rev no longer exists; link closed", "error"]]);
});

test("S3: send and unwatch take at most one name and need Herdr", async () => {
	const c = cliWith([link("rev", "w1:p7")]);
	const { d, log } = deps({ cli: c.cli });
	await runSplit("send a b", d);
	await runSplit("unwatch a b", d);
	assert.deepEqual(log.notify, [["/split send takes at most one name", "error"], ["/split unwatch takes at most one name", "error"]]);
	assert.deepEqual(c.calls, []);
	const out = deps({ env: {}, cli: c.cli });
	await runSplit("send", out.d);
	assert.deepEqual(out.log.notify, [["/split needs Herdr: run Pi inside a Herdr pane.", "error"]]);
});

test("S4: /split unwatch closes the link and leaves the observer pane open", async () => {
	const c = cliWith([link("rev", "w1:p7")]);
	const { d, log, file } = deps({ cli: c.cli });
	await runSplit("unwatch rev", d);
	assert.deepEqual(c.calls, [["watch", "list", "--source-pane", "w1:p1", "--source-session", file], ["watch", "close", "--link", "rev"]]);
	assert.deepEqual(log.notify, [["Watch link rev closed. The observer pane w1:p7 stays open.", "info"]]);
});

test("S4: a failed close is reported and the link is still considered open", async () => {
	const c = cliWith([link("rev", "w1:p7")], { code: 1, out: "", err: "herdr-split: link is busy\n" });
	const { d, log } = deps({ cli: c.cli });
	await runSplit("unwatch", d);
	assert.deepEqual(log.notify, [["Could not close watch link rev: link is busy. The link stays open.", "error"]]);
});

test("S4: unwatch with no link or an unknown name says so", async () => {
	const none = deps({ cli: cliWith([]).cli });
	await runSplit("unwatch", none.d);
	assert.deepEqual(none.log.notify, [["No watch link is open for this conversation. Start one with /split <agent> --watch.", "error"]]);
	const unknown = deps({ cli: cliWith([link("rev", "w1:p7")]).cli });
	await runSplit("unwatch zzz", unknown.d);
	assert.deepEqual(unknown.log.notify, [['No open watch link named "zzz" for this conversation.', "error"]]);
});

test("S3: a list failure is reported as a /split failure", async () => {
	const { d, log } = deps({ cli: async () => ({ code: 1, out: "", err: "herdr-split: boom\n" }) });
	await runSplit("send", d);
	assert.deepEqual(log.notify, [["/split failed: boom", "error"]]);
});

test("S10/S3 preserve: an agent or role starting with send is still just a name (sendmail)", async () => {
	const { d, log } = deps();
	await runSplit("sendmail", d);
	assert.match(log.notify[0]![0], /^Unknown agent "sendmail"/);
});

test("S1 followup: a project role's watch: never opens a link by itself in Pi; a bare --watch takes its mode; --watch=<mode> wins", async () => {
	const { root } = project({ "obs.md": "---\nwatch: every-turn\n---\nObserve the source.\n" });
	const none = deps({ cwd: root });
	await runSplit("obs", none.d);
	assert.equal(none.log.launched[0]!.includes("--watch"), false);
	assert.deepEqual(none.log.notify, [["Split opened in pane w1:p5 with obs.", "info"]]);
	const bare = deps({ cwd: root });
	await runSplit("obs --watch", bare.d);
	assert.deepEqual(bare.log.launched[0]!.slice(-2), ["--watch", "every-turn"]);
	const flag = deps({ cwd: root });
	await runSplit("obs --watch=on-demand", flag.d);
	assert.deepEqual(flag.log.launched[0]!.slice(-2), ["--watch", "on-demand"]);
	const plain = project({ "plain.md": "Plain." });
	const onDemand = deps({ cwd: plain.root });
	await runSplit("plain --watch", onDemand.d);
	assert.deepEqual(onDemand.log.launched[0]!.slice(-2), ["--watch", "on-demand"]);
});

test("/split gentle without --from branches after the last message without asking", async () => {
	const { d, log, file } = deps();
	await runSplit("gentle", d);
	assert.equal(log.selectOptions, undefined);
	assert.deepEqual(log.branched, [`${file}@a2`]);
	assert.deepEqual(log.launched, [["launch", "--agent", "gentle", "--source-kind", "pi", "--session", file, "--cut", "a2", "--branched", "/sessions/branched.jsonl"]]);
	assert.deepEqual(log.notify, [["Split opened in pane w1:p5 with gentle.", "info"]]);
});

test("S5: /split gentle --once review passes --once to launch (after --model, before --prompt)", async () => {
	const { d, log, file } = deps();
	await runSplit("gentle --model opus --once review", d);
	assert.deepEqual(log.launched, [["launch", "--agent", "gentle", "--source-kind", "pi", "--session", file, "--cut", "a2", "--branched", "/sessions/branched.jsonl", "--model", "opus", "--once", "--prompt", "review"]]);
	const role = deps();
	await runSplit("judge --once", role.d);
	assert.equal(role.log.launched.length, 1);
	assert.ok(role.log.launched[0]!.includes("--once"));
});

test("S2: /split gentle --once without a prompt or a role is refused before anything is branched or launched", async () => {
	const { d, log } = deps();
	await runSplit("gentle --once", d);
	assert.deepEqual(log.launched, []);
	assert.deepEqual(log.branched, []);
	assert.deepEqual(log.notify, [["--once needs a prompt or a role: the split closes after its first turn", "error"]]);
});

test("S5 preserve: without --once launch gets no --once; --once=x is rejected", async () => {
	const { d, log } = deps();
	await runSplit("gentle --from review", d);
	assert.ok(!log.launched[0]!.includes("--once"));
	const bad = deps();
	await runSplit("gentle --once=x review", bad.d);
	assert.deepEqual(bad.log.launched, []);
	assert.deepEqual(bad.log.notify, [["--once takes no value", "error"]]);
});
