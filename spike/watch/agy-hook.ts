#!/usr/bin/env node
/**
 * SPIKE (issue #11) — agy (Antigravity CLI) as the source of a watch link.
 * Hooks live in <workspace>/.agents/hooks.json (see agy-hooks.json); gated by HERDR_SPLIT_WATCH_LINK.
 *   PreInvocation -> `agy-hook.ts pre`:  drain observer notes and return them as an injected system step
 *   Stop          -> `agy-hook.ts stop`: read the transcript (Stop has no reply text) and forward the last turn
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const link = process.env.HERDR_SPLIT_WATCH_LINK;
const raw = readFileSync(0, "utf8");
if (!link) {
	process.stdout.write("{}");
	process.exit(0);
}
const input = JSON.parse(raw);
const LINK_CLI = join(dirname(fileURLToPath(import.meta.url)), "link.ts");
// Spike evidence: keep every hook input to learn the payloads (invocationNum, fields).
appendFileSync(join(tmpdir(), `herdr-split-watch-${link}.agy-hooks.jsonl`), `${JSON.stringify({ argv: process.argv[2], input })}\n`);

function cli(args: string[], stdin?: string): string {
	return execFileSync(process.execPath, [LINK_CLI, ...args], { encoding: "utf8", input: stdin, stdio: ["pipe", "pipe", "inherit"] });
}

if (process.argv[2] === "pre") {
	const notes = cli(["drain", "--link", link]);
	process.stdout.write(JSON.stringify(notes.trim() ? { injectSteps: [{ systemMessage: { systemMessage: notes } }] } : {}));
} else if (process.argv[2] === "stop") {
	const steps = readFileSync(input.transcriptPath, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	let start = -1;
	for (let i = steps.length - 1; i >= 0; i--)
		if (steps[i].type === "USER_INPUT") {
			start = i;
			break;
		}
	const prompt = start >= 0 ? String(steps[start].content ?? "") : String(input.lastUserInput ?? "");
	const replies = steps.slice(start + 1).filter((s) => s.source === "MODEL" && typeof s.content === "string" && s.content.trim());
	const reply = replies.length ? replies[replies.length - 1].content : "";
	cli(["forward", "--link", link], JSON.stringify({ source: "agy", prompt, reply }));
	process.stdout.write("{}");
}
