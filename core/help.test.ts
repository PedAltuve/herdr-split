import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OPTIONS } from "./cli.ts";
import { COMMANDS, optionDoc, synopsis } from "./help.ts";
import { listRoles } from "./roles.ts";
import { listAgents } from "./split.ts";

const BIN = fileURLToPath(new URL("../bin/herdr-split", import.meta.url));
const SLASH = "/split <aider|claude|codex|gentle|pi|judge> [<role>] [--name <name>] [--from] [--model <id>] [--once] [--watch[=every-turn]] [<prompt>] | /split send [<name>] | /split unwatch [<name>] (agents: aider|claude|codex|gentle|pi; roles: judge)";
const README = fileURLToPath(new URL("../README.md", import.meta.url));
const DOC = (name: string) => fileURLToPath(new URL(`../docs/${name}`, import.meta.url));

/** Run the CLI with a config dir that adds one agent. */
function run(...args: string[]) {
	const dir = mkdtempSync(join(tmpdir(), "herdr-split-help-"));
	mkdirSync(join(dir, "herdr-split"));
	writeFileSync(join(dir, "herdr-split", "agents.json"), JSON.stringify({ aider: { exec: "aider", format: null } }));
	return spawnSync(BIN, args, { encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: dir } });
}

test("help prints the usage of every public command, its options and the known agents", () => {
	const r = run("help");
	assert.equal(r.status, 0);
	assert.equal(r.stderr, "");
	for (const line of synopsis()) assert.ok(r.stdout.includes(line), `missing synopsis: ${line}`);
	for (const c of COMMANDS.filter((c) => !c.internal)) assert.match(r.stdout, new RegExp(`^  ${c.name} +${c.summary.replace(/[.()]/g, "\\$&")}$`, "m"));
	for (const flag of ["--agent <name>", "--role <name>", "--name <name>", "--ratio <0..1>", "--no-focus", "--json"]) assert.ok(r.stdout.includes(flag), `missing option: ${flag}`);
	assert.match(r.stdout, /^Agents: aider, claude, codex, gentle, pi$/m);
	assert.match(r.stdout, /^Roles: judge$/m);
	assert.doesNotMatch(r.stdout, /^  (pick|notify) |--notice-file|--source-pane|--timeout/m);
});

test("--help and -h print the same help, even after a command", () => {
	const help = run("help").stdout;
	for (const args of [["--help"], ["-h"], ["split", "--help"]]) {
		const r = run(...args);
		assert.equal(r.status, 0, args.join(" "));
		assert.equal(r.stderr, "");
		assert.equal(r.stdout, help);
	}
});

test("help --json describes the public commands, their options and the agents", () => {
	const r = run("help", "--json");
	assert.equal(r.status, 0);
	assert.equal(r.stderr, "");
	const doc = JSON.parse(r.stdout);
	assert.equal(doc.name, "herdr-split");
	assert.equal(doc.slashCommand, SLASH);
	assert.deepEqual(doc.commands.map((c: { name: string }) => c.name), ["launch", "split", "agents", "roles", "help", "note"]);
	const launch = doc.commands[0];
	assert.ok(launch.synopsis.startsWith("herdr-split launch (--agent <name> | --role <name>) "));
	assert.deepEqual(launch.options.find((o: { flag: string }) => o.flag === "--ratio"), { flag: "--ratio", value: "<0..1>", description: "Size of the new pane as a fraction of the calling pane.", default: "0.5", required: false });
	const agentOption = (c: { options: { flag: string; required: boolean; description: string }[] }) => c.options.find((o) => o.flag === "--agent")!;
	for (const c of [doc.commands[0], doc.commands[1]]) {
		assert.equal(agentOption(c).required, false);
		assert.match(agentOption(c).description, /Required unless --role is given\./);
	}
	assert.equal(launch.options.find((o: { flag: string }) => o.flag === "--source-kind").required, true);
	assert.deepEqual(doc.agents.find((a: { name: string }) => a.name === "aider"), { name: "aider", exec: "aider", format: null, model: null });
	assert.deepEqual(doc.agents.find((a: { name: string }) => a.name === "gentle"), { name: "gentle", exec: "gentle-shell", format: "pi", model: "--model" });
	assert.equal(doc.roles.length, 1);
	assert.deepEqual([doc.roles[0].name, doc.roles[0].agent], ["judge", "gentle"]);
	assert.match(doc.roles[0].prompt, /judgment-day/);
	for (const name of ["name", "role"]) assert.ok(launch.options.some((o: { flag: string; value: string }) => o.flag === `--${name}` && o.value === "<name>"));
});

test("help --slash prints the /split usage with the known agents", () => {
	const r = run("help", "--slash");
	assert.equal(r.status, 0);
	assert.equal(r.stderr, "");
	assert.equal(r.stdout, `herdr-split: usage: ${SLASH}\n`);
});

test("an unknown or missing command prints the generated usage line and exits 2", () => {
	const unknown = run("frobnicate");
	assert.equal(unknown.status, 2);
	assert.equal(unknown.stdout, "");
	assert.equal(unknown.stderr, 'herdr-split: Usage: herdr-split <launch|split|agents|roles|help|note> [options] (unknown command "frobnicate")\n');
	const none = run();
	assert.equal(none.status, 2);
	assert.equal(none.stdout, "");
	assert.equal(none.stderr, "herdr-split: Usage: herdr-split <launch|split|agents|roles|help|note> [options]\n");
});

test("drift: the parser accepts exactly the options the table documents", () => {
	const documented = new Set(COMMANDS.flatMap((c) => c.options.map((o) => o.name)));
	assert.deepEqual([...documented].sort(), Object.keys(OPTIONS).sort());
	for (const [name, o] of Object.entries(OPTIONS) as [string, { type: string; default?: unknown; short?: string }][]) {
		const doc = optionDoc(name);
		assert.equal(doc.value !== undefined, o.type === "string", `--${name}: value placeholder vs parser type`);
		assert.equal(doc.default, o.type === "string" ? o.default : undefined, `--${name}: default`);
		assert.equal(doc.short, o.short ? `-${o.short}` : undefined, `--${name}: short flag`);
	}
});

test("help-only output flags are rejected elsewhere and cannot be combined", () => {
	const cases: [string[], string][] = [
		[["agents", "--json"], "herdr-split: --json and --slash only work with help\n"],
		[["agents", "--slash"], "herdr-split: --json and --slash only work with help\n"],
		[["split", "--json", "--agent", "pi"], "herdr-split: --json and --slash only work with help\n"],
		[["--json"], "herdr-split: --json and --slash only work with help\n"],
		[["--slash"], "herdr-split: --json and --slash only work with help\n"],
		[["help", "--json", "--slash"], "herdr-split: --json and --slash cannot be combined\n"],
		[["--help", "--json", "--slash"], "herdr-split: --json and --slash cannot be combined\n"],
	];
	for (const [args, stderr] of cases) {
		const r = run(...args);
		assert.equal(r.status, 2, args.join(" "));
		assert.equal(r.stdout, "");
		assert.equal(r.stderr, stderr);
	}
});

test("agents without help flags keeps its output", () => {
	const r = run("agents");
	assert.equal(r.status, 0);
	assert.equal(r.stdout, "aider\taider\nclaude\tclaude\ncodex\tcodex\ngentle\tgentle-shell\npi\tpi\n");
});

test("drift: the docs/reference.md CLI reference matches the table", () => {
	const reference = readFileSync(DOC("reference.md"), "utf8");
	const section = reference.split("## CLI reference")[1]!.split("\n## ")[0]!;
	const block = section.split("```")[1]!.replace(/^\n/, "");
	assert.equal(block, synopsis().join("\n") + "\n");
	for (const c of COMMANDS.filter((c) => !c.internal)) assert.ok(section.includes(`- \`${c.name}\`: ${c.summary}`), `docs/reference.md misses ${c.name}`);
});

test("drift: the README usage shows /split with exactly the built-in agents and roles, and --name", () => {
	const usage = readFileSync(README, "utf8").split("## Usage")[1]!.split("\n## ")[0]!;
	const shown = [...new Set([...usage.matchAll(/^\/split (\S+)/gm)].map((m) => m[1]))].sort();
	assert.deepEqual(shown, [...listAgents().map((a) => a.name), ...listRoles(undefined, listAgents()).map((r) => r.name)].sort());
	assert.match(usage, /^\/split \S+ \S+/m);
	assert.match(usage, /--name <name>|--name \w+/);
	// an example line that ends in a free-text prompt: a word that is not an agent, role, option or option value
	const words = new Set([...listAgents().map((a) => a.name), ...listRoles(undefined, listAgents()).map((r) => r.name)]);
	const withPrompt = usage.split("\n").filter((l) => /^\/split \S+/.test(l)).map((l) => l.replace(/\s+#.*$/, "").trim().split(/\s+/).slice(1)).filter((t) => {
		const rest = t.filter((w, i) => !(w === "--name" || t[i - 1] === "--name"));
		return rest.length >= 2 && !words.has(rest[rest.length - 1]!) && !rest[rest.length - 1]!.startsWith("--");
	});
	assert.ok(withPrompt.length > 0, "README usage needs an example ending in a free-text prompt");
});

test("drift: the docs document roles.json and every option the table lists", () => {
	const roles = readFileSync(DOC("roles.md"), "utf8");
	const reference = readFileSync(DOC("reference.md"), "utf8");
	assert.match(roles, /roles\.json/);
	assert.match(roles, /^# Roles$/m);
	for (const name of Object.keys(OPTIONS).filter((n) => ["name", "role"].includes(n))) assert.ok(reference.includes(`--${name}`), `docs/reference.md misses --${name}`);
});

test("roles without help flags lists the roles from roles.json too", () => {
	const dir = mkdtempSync(join(tmpdir(), "herdr-split-help-"));
	mkdirSync(join(dir, "herdr-split"));
	writeFileSync(join(dir, "herdr-split", "roles.json"), JSON.stringify({ critic: { prompt: "Critique." } }));
	const r = spawnSync(BIN, ["help", "--slash"], { encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: dir } });
	assert.equal(r.status, 0);
	assert.match(r.stdout, /roles: critic\|judge\)\n$/);
});

test("--help with --json after another command prints the help JSON", () => {
	const r = run("agents", "--help", "--json");
	assert.equal(r.status, 0);
	assert.equal(r.stderr, "");
	assert.equal(r.stdout, run("help", "--json").stdout);
});

test("S5: help text and docs/reference.md say --agent is required unless --role is given", () => {
	assert.match(run("help").stdout, /--agent <name> +.*Required unless --role is given\./);
	assert.match(readFileSync(DOC("reference.md"), "utf8"), /`--agent` is required unless `--role` is given/);
});

test("S6: help, help --json and the docs document --prompt and --args-from-transcript", () => {
	const text = run("help").stdout;
	assert.match(text, /--prompt <text> +.*4000/);
	assert.match(text, /--args-from-transcript +Read the \/split arguments .*Claude Code transcript/);
	assert.match(text, /\[--prompt <text>\]/);
	const doc = JSON.parse(run("help", "--json").stdout);
	for (const c of ["launch", "split"]) assert.ok(doc.commands.find((x: { name: string }) => x.name === c).options.some((o: { flag: string; value?: string }) => o.flag === "--prompt" && o.value === "<text>"), c);
	assert.ok(doc.commands.find((x: { name: string }) => x.name === "split").options.some((o: { flag: string }) => o.flag === "--args-from-transcript"));
	const usageDoc = readFileSync(DOC("usage.md"), "utf8");
	assert.match(usageDoc, /## Prompt/);
	for (const flag of ["--prompt", "--args-from-transcript"]) assert.ok(usageDoc.includes(flag), `docs/usage.md misses ${flag}`);
	assert.match(readFileSync(README, "utf8").split("## Usage")[1]!.split("\n## ")[0]!, /^\/split gentle \S+ \S+/m);
});

test("the split notice waits 30 s by default for the new agent to be ready", () => {
	assert.equal(OPTIONS.timeout.default, "30000");
	assert.equal(optionDoc("timeout").default, "30000");
});

test("S1/S10: help, help --json and the README document --watch, send, unwatch, note and the retention config", () => {
	const text = run("help").stdout;
	assert.match(text, /--watch on-demand\|every-turn +Make the new split observe this conversation/);
	assert.match(text, /\[--watch on-demand\|every-turn\]/);
	assert.match(text, /herdr-split split[\s\S]*?\[--watch on-demand\|every-turn\][\s\S]*?herdr-split agents/);
	assert.match(text, /\/split <.*> \[<role>\] \[--name <name>\] \[--from\] \[--model <id>\] \[--once\] \[--watch\[=every-turn\]\] \[<prompt>\] \| \/split send \[<name>\] \| \/split unwatch \[<name>\] \(agents:/);
	const doc = JSON.parse(run("help", "--json").stdout);
	for (const name of ["launch", "split"]) {
		const cmd = doc.commands.find((c: { name: string }) => c.name === name);
		assert.ok(cmd.options.some((o: { flag: string; value: string }) => o.flag === "--watch" && o.value === "on-demand|every-turn"), `${name} misses --watch option`);
		assert.match(cmd.synopsis, /\[--watch on-demand\|every-turn\]/, `${name} synopsis misses --watch`);
	}
	const watch = readFileSync(DOC("watch.md"), "utf8");
	assert.match(watch, /^# Watch$/m);
	for (const word of ["--watch", "--watch=every-turn", "/split send", "/split unwatch", "herdr-split note", "watch:", "retentionDays", "config.json", "on-demand", "reserved"]) assert.ok(watch.includes(word), `docs/watch.md misses ${word}`);
	const roles = readFileSync(DOC("roles.md"), "utf8");
	assert.match(roles, /`watch`/);
	assert.match(roles.split("## Role files")[1]!, /front-matter takes `agent` and `watch`/);
});

test("agy: help and the docs document agy as a split and watch source, its limits, hooks group and skill", () => {
	const text = run("help").stdout;
	assert.match(text, /--source-kind <pi\|claude\|agy>|--source-kind +pi\|claude\|agy|source-kind pi\|claude\|agy/);
	assert.match(text, /--args-from-transcript +Read the \/split arguments .*agy or Claude Code transcript/);
	assert.match(text, /agy conversation id/);
	const doc = JSON.parse(run("help", "--json").stdout);
	assert.equal(doc.commands.find((c: { name: string }) => c.name === "split").options.find((o: { flag: string }) => o.flag === "--source-kind").value, "pi|claude|agy");
	const agy = readFileSync(DOC("agy.md"), "utf8");
	assert.match(agy, /^# agy \(Antigravity CLI\)$/m);
	for (const word of ["agy/split/SKILL.md", "~/.gemini/config/skills/split/SKILL.md", "~/.gemini/config/hooks.json", "herdr-split", "PreInvocation", "Stop", "invocationNum", "allowed-tools", "weaker", "transcript", "branched history", "$ANTIGRAVITY_CONVERSATION_ID", "--args-from-transcript"]) assert.ok(agy.includes(word), `docs/agy.md misses ${word}`);
	assert.match(readFileSync(DOC("watch.md"), "utf8"), /Pi \/ gentle-shell, Claude Code or agy/);
	assert.doesNotMatch(readFileSync(README, "utf8"), /agy is not a source yet/);
	assert.doesNotMatch(agy, /agy is not a source yet/);
});
