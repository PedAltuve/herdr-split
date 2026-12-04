/**
 * Pi as the source of watch links (`/split --watch`). On `agent_settled` the finished turn goes to every
 * open link of this pane; on `before_agent_start` the observers' pending notes are injected into the
 * user's prompt. Both are no-ops outside Herdr or when no link is open, and then spawn no process: the open
 * links are read in-process from the link store (a few small files, so a link opened or closed by the CLI or another
 * agent is seen at once). Only when links exist does the adapter call the core's `herdr-split watch forward|drain`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { listOpen } from "../core/watch.ts";

export interface CliResult {
	code: number;
	out: string;
	err: string;
}

export type RunCli = (args: string[], input?: string) => Promise<CliResult>;

const BIN = join(dirname(realpathSync(fileURLToPath(import.meta.url))), "..", "bin", "herdr-split");

export const runCli: RunCli = (args, input) =>
	new Promise((resolve) => {
		const child = execFile(BIN, args, { encoding: "utf8", timeout: 60_000 }, (error, out, err) => resolve({ code: error ? 1 : 0, out: String(out), err: String(err) }));
		child.stdin?.end(input ?? "");
	});

/** Text of a message: a string, or the `text` blocks of a content array. */
function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c) => c && c.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("\n");
}

/**
 * The last user prompt and the final assistant text after it. The reply is the text of the last assistant message only:
 * when that message has no text (it ended on a tool call, or only thought) the turn is still forwarded, with an empty
 * reply, rather than passing an earlier intermediate message off as the answer.
 */
export function lastTurn(branch: unknown[]): { prompt: string; reply: string } {
	let prompt = "";
	let reply = "";
	let final = false;
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i] as { type?: string; message?: { role?: string; content?: unknown } };
		if (e?.type !== "message" || !e.message) continue;
		if (!final && e.message.role === "assistant") {
			final = true;
			reply = text(e.message.content);
		}
		if (e.message.role === "user") {
			prompt = text(e.message.content);
			break;
		}
	}
	return { prompt, reply };
}

export function registerWatch(pi: ExtensionAPI, opts: { run?: RunCli; list?: (pane: string, session: string) => { link: string }[]; env?: Record<string, string | undefined> } = {}): void {
	const run = opts.run ?? runCli;
	const list = opts.list ?? ((pane: string, session: string) => listOpen(pane, session));
	const env = opts.env ?? process.env;
	/**
	 * The open links of this pane opened by this conversation (its session file; a link from before identities matches by pane);
	 * none outside Herdr or when the store cannot be read. No process is spawned.
	 */
	const openLinks = async (file: string | undefined): Promise<string[]> => {
		const pane = env.HERDR_PANE_ID;
		if (env.HERDR_ENV !== "1" || !pane) return [];
		try {
			return list(pane, file ?? "").map((l) => l.link);
		} catch {
			return [];
		}
	};

	// Turn done: forward the last prompt and the final reply; the observer is never awaited.
	pi.on("agent_settled", async (event, ctx) => {
		if (event.aborted) return;
		const links = await openLinks(ctx.sessionManager.getSessionFile());
		if (!links.length) return;
		const { prompt, reply } = lastTurn(ctx.sessionManager.getBranch());
		const input = JSON.stringify({ source: "pi", prompt, reply });
		for (const link of links) {
			void run(["watch", "forward", "--link", link], input).then((r) => {
				if (r.code !== 0) ctx.ui.notify(r.err.trim().replace(/^herdr-split: /, ""), "warning");
			});
		}
	});

	// Back channel: notes reach the source with its next prompt, never typed into its pane.
	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user") return;
		const links = await openLinks(ctx.sessionManager.getSessionFile());
		const notes: string[] = [];
		for (const link of links) {
			const r = await run(["watch", "drain", "--link", link]);
			if (r.code === 0 && r.out.trim()) notes.push(r.out);
		}
		if (!notes.length) return;
		return { message: { customType: "herdr-split-watch", content: notes.join("\n"), display: true } };
	});
}
