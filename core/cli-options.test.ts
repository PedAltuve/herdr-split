import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/herdr-split", import.meta.url));

/** A stub herdr that logs each call; any call at all would show in `calls`. */
function sandbox() {
	const dir = mkdtempSync(join(tmpdir(), "herdr-split-options-"));
	const calls = join(dir, "calls.jsonl");
	const fake = join(dir, "herdr");
	writeFileSync(fake, `#!/usr/bin/env node\nrequire("fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nprocess.stdout.write("{}");\n`);
	chmodSync(fake, 0o755);
	const state = join(dir, "state");
	const env = { ...process.env, HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SPLIT_HERDR: fake, TMPDIR: dir, XDG_CONFIG_HOME: join(dir, "cfg"), XDG_STATE_HOME: state };
	const run = (args: string[], input = "") => spawnSync(BIN, args, { env, input, encoding: "utf8" });
	const calledHerdr = () => existsSync(calls);
	const tree = (d: string): string[] => (existsSync(d) ? readdirSync(d, { recursive: true }).map(String).sort() : []);
	return { dir, state, run, calledHerdr, tree };
}

const PI = ["--source-kind", "pi", "--session", "/nonexistent/pi.jsonl"];

test("S3: every command rejects an option it does not use: exit 2, one clear line, nothing on stdout, no pane or state touched", () => {
	const cases: [string[], string, string][] = [
		[["agents", "--agent", "pi"], "agents", "agent"],
		[["agents", "--no-focus"], "agents", "no-focus"],
		[["roles", "--name", "x"], "roles", "name"],
		[["roles", "--watch", "every-turn"], "roles", "watch"],
		[["help", "--agent", "pi"], "help", "agent"],
		[["help", "--link", "x"], "help", "link"],
		[["launch", "--agent", "pi", ...PI, "--cut", "a1", "--link", "x"], "launch", "link"],
		[["launch", "--agent", "pi", ...PI, "--cut", "a1", "--session-id", "x"], "launch", "session-id"],
		[["launch", "--agent", "pi", ...PI, "--cut", "a1", "--timeout", "5"], "launch", "timeout"],
		[["split", "--agent", "pi", ...PI, "--cut", "a1"], "split", "cut"],
		[["split", "--agent", "pi", ...PI, "--branched", "/x"], "split", "branched"],
		[["split", "--agent", "pi", ...PI, "--observer", "w1:p9"], "split", "observer"],
		[["note", "--link", "rev", "--from", "obs", "--text", "hi", "--ratio", "0.5"], "note", "ratio"],
		[["note", "--link", "rev", "--from", "obs", "--text", "hi", "--agent", "pi"], "note", "agent"],
		[["pick", "--agent", "pi", "--ratio", "0.5"], "pick", "ratio"],
		[["notify", "--pane", "w1:p7", "--notice-file", "/x", "--role", "judge"], "notify", "role"],
		[["watch", "list", "--agent", "pi"], "watch", "agent"],
		[["watch", "send", "--link", "rev", "--text", "x"], "watch", "text"],
		[["watch-hook", "claude", "prompt", "--link", "rev"], "watch-hook", "link"],
		[["watch-hook", "agy", "pre", "--name", "rev"], "watch-hook", "name"],
	];
	for (const [args, command, option] of cases) {
		const sb = sandbox();
		const r = sb.run(args, '{"session_id":"s","prompt":"p"}');
		assert.equal(r.status, 2, args.join(" "));
		assert.equal(r.stdout, "", args.join(" "));
		assert.equal(r.stderr, `herdr-split: ${command} does not take --${option}\n`, args.join(" "));
		assert.equal(sb.calledHerdr(), false, args.join(" "));
		assert.deepEqual(sb.tree(sb.state), [], args.join(" "));
	}
});

test("S3: a rejected option leaves stored state unchanged (note does not add a note, watch open does not create a link)", () => {
	const sb = sandbox();
	assert.equal(sb.run(["watch", "open", "--link", "rev", "--observer", "w1:p7", "--source-pane", "w1:p1"]).status, 0);
	const before = sb.tree(sb.state);
	const note = sb.run(["note", "--link", "rev", "--from", "obs", "--text", "hi", "--mode", "every-turn"]);
	assert.deepEqual([note.status, note.stdout, note.stderr], [2, "", "herdr-split: note does not take --mode\n"]);
	const open = sb.run(["watch", "open", "--link", "two", "--observer", "w1:p7", "--source-pane", "w1:p1", "--from", "x"]);
	assert.deepEqual([open.status, open.stdout, open.stderr], [2, "", "herdr-split: watch does not take --from\n"]);
	assert.deepEqual(sb.tree(sb.state), before);
	const drained = sb.run(["watch", "drain", "--link", "rev"]);
	assert.deepEqual([drained.status, drained.stdout], [0, ""]);
});

test("S3: the options each command uses are still accepted", () => {
	const sb = sandbox();
	assert.equal(sb.run(["agents"]).status, 0);
	assert.equal(sb.run(["roles"]).status, 0);
	assert.equal(sb.run(["help", "--json"]).status, 0);
	assert.equal(sb.run(["help", "--slash"]).status, 0);
	assert.equal(sb.run(["agents", "--help"]).status, 0);
	assert.equal(sb.run(["split", "--help", "--agent", "pi"]).status, 0);
	assert.equal(sb.run(["watch", "open", "--link", "rev", "--observer", "w1:p7", "--source-pane", "w1:p1", "--mode", "on-demand", "--source-session", "s", "--observer-terminal", "t"]).status, 0);
	assert.equal(sb.run(["watch", "list", "--source-pane", "w1:p1", "--source-session", "s"]).status, 0);
	assert.equal(sb.run(["note", "--link", "rev", "--from", "obs", "--text", "hi"]).status, 0);
	const hook = sb.run(["watch-hook", "claude", "prompt"], '{"session_id":"s","prompt":"p"}');
	assert.equal(hook.status, 0);
	assert.equal(JSON.parse(readFileSync(join(sb.state, "herdr-split", "watch", "rev", "link.json"), "utf8")).sourceSession, "s");
});
