import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const doc = readFileSync(new URL("./split/SKILL.md", import.meta.url), "utf8");
const FIXED = 'herdr-split split --source-kind agy --session-id "$ANTIGRAVITY_CONVERSATION_ID" --source-agent agy --args-from-transcript';

test("the skill is named split and has a description in its front-matter", () => {
	const front = /^---\n([\s\S]*?)\n---\n/.exec(doc)?.[1] ?? "";
	assert.match(front, /^name: split$/m);
	assert.match(front, /^description: .+$/m);
});

test("the model runs exactly one fixed command that carries no user text", () => {
	const commands = [...doc.matchAll(/`([^`]*herdr-split[^`]*)`/g)].map((m) => m[1]);
	assert.deepEqual(commands, [FIXED]);
	assert.doesNotMatch(FIXED, /--agent|--role|--name|--prompt|'/);
	assert.match(doc, /Run this single command with run_command, exactly as written/);
	assert.match(doc, /Never copy any of the user's text into a command/);
	assert.match(doc, /reads the arguments from this conversation's transcript/);
	assert.doesNotMatch(doc, /\$ARGUMENTS|\$\{?ARGUMENTS|!`/);
});

test("the skill asks for the sandbox bypass for that one command and forbids exploring", () => {
	assert.match(doc, /with BypassSandbox set to true/);
	assert.match(doc, /agy's sandbox hides this command/);
	assert.match(doc, /Do not list, find or read any file first, and do not retry it in any other form/);
});

test("the fixed command uses only options the CLI accepts", async () => {
	const { OPTIONS } = await import("../core/cli.ts");
	for (const flag of FIXED.match(/--[a-z-]+/g)!) assert.ok(flag.slice(2) in OPTIONS, flag);
});
