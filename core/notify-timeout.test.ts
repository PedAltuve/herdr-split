import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "herdr-split");

test("notify without --timeout gives up after the 30000ms default with exit 1 and never sends the notice", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "herdr-split-timeout-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const calls = join(dir, "calls.jsonl");
	const fake = join(dir, "herdr");
	// A herdr whose agent never gets ready.
	writeFileSync(
		fake,
		`#!/usr/bin/env node
require("fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write(JSON.stringify({ result: { agent: { agent_status: "working" } } }));
`,
	);
	chmodSync(fake, 0o755);
	// Test-only clock: every Date.now() moves 5 s on and timers fire at once, so 30 s pass instantly.
	const preload = join(dir, "fast-clock.mjs");
	writeFileSync(
		preload,
		`if (process.env.FAST_CLOCK) {
  let now = 0;
  Date.now = () => (now += 5000);
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn, _ms, ...rest) => real(fn, 0, ...rest);
}
`,
	);
	const notice = join(dir, "notice.txt");
	writeFileSync(notice, "hello");
	const run = spawnSync(BIN, ["notify", "--pane", "w1:p9", "--notice-file", notice], {
		encoding: "utf8",
		timeout: 10000,
		env: { ...process.env, HERDR_SPLIT_HERDR: fake, FAST_CLOCK: "1", NODE_OPTIONS: `--import=${preload}` },
	});
	assert.ifError(run.error);
	assert.equal(run.status, 1, run.stderr);
	assert.equal(run.stderr, "herdr-split: agent in w1:p9 was not ready after 30000ms\n");
	assert.equal(run.stdout, "");
	const seen = readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.ok(seen.length > 1, "polled more than once");
	assert.ok(seen.every((c) => c[0] === "agent" && c[1] === "get"), JSON.stringify(seen));
	assert.ok(existsSync(calls));
});
