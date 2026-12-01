#!/usr/bin/env node
/**
 * SPIKE (issue #11) — Claude Code as the source of a watch link.
 * Launch: HERDR_SPLIT_WATCH_LINK=<link> claude --settings spike/watch/claude-settings.json
 *   UserPromptSubmit -> `claude-hook.ts prompt`: remember the prompt, print pending observer notes (injected as context)
 *   Stop (async)     -> `claude-hook.ts stop`:   forward { prompt, last_assistant_message } as one turn
 * Without HERDR_SPLIT_WATCH_LINK both are no-ops.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const link = process.env.HERDR_SPLIT_WATCH_LINK;
if (!link) process.exit(0);
const LINK_CLI = join(dirname(fileURLToPath(import.meta.url)), "link.ts");
const input = JSON.parse(readFileSync(0, "utf8"));
const promptFile = join(tmpdir(), `herdr-split-watch-${link}-${String(input.session_id).replace(/[^a-z0-9-]/gi, "")}.prompt`);

function cli(args: string[], stdin?: string): string {
	return execFileSync(process.execPath, [LINK_CLI, ...args], { encoding: "utf8", input: stdin, stdio: ["pipe", "pipe", "inherit"] });
}

if (process.argv[2] === "prompt") {
	writeFileSync(promptFile, String(input.prompt ?? ""));
	process.stdout.write(cli(["drain", "--link", link]));
} else if (process.argv[2] === "stop") {
	let prompt = "";
	try {
		prompt = readFileSync(promptFile, "utf8");
	} catch {}
	cli(["forward", "--link", link], JSON.stringify({ source: "claude", prompt, reply: input.last_assistant_message ?? "" }));
}
