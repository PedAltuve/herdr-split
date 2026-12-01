/**
 * Pi as the source of watch links (`/split --watch`). On `agent_settled` the finished turn goes to every
 * open link of this pane; on `before_agent_start` the observers' pending notes are injected into the
 * user's prompt. Both are no-ops outside Herdr or when no link is open; the link store is the core's
 * `herdr-split watch ...` commands.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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

/** The last user prompt and the final assistant text after it. */
export function lastTurn(branch: unknown[]): { prompt: string; reply: string } {
	let prompt = "";
	let reply = "";
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i] as { type?: string; message?: { role?: string; content?: unknown } };
		if (e?.type !== "message" || !e.message) continue;
		if (!reply && e.message.role === "assistant") reply = text(e.message.content);
		if (e.message.role === "user") {
			prompt = text(e.message.content);
			break;
		}
	}
	return { prompt, reply };
}

export function registerWatch(pi: ExtensionAPI, opts: { run?: RunCli; env?: Record<string, string | undefined> } = {}): void {
	const run = opts.run ?? runCli;
	const env = opts.env ?? process.env;
	/** The open links whose source is this pane; none outside Herdr or when listing fails. */
	const openLinks = async (): Promise<string[]> => {
		const pane = env.HERDR_PANE_ID;
		if (env.HERDR_ENV !== "1" || !pane) return [];
		const r = await run(["watch", "list", "--source-pane", pane]);
		if (r.code !== 0) return [];
		try {
			return (JSON.parse(r.out) as { link: string }[]).map((l) => l.link);
		} catch {
			return [];
		}
	};

	// Turn done: forward the last prompt and the final reply; the observer is never awaited.
	pi.on("agent_settled", async (event, ctx) => {
		if (event.aborted) return;
		const links = await openLinks();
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
	pi.on("before_agent_start", async (event) => {
		if (event.messageType !== "user") return;
		const links = await openLinks();
		const notes: string[] = [];
		for (const link of links) {
			const r = await run(["watch", "drain", "--link", link]);
			if (r.code === 0 && r.out.trim()) notes.push(r.out);
		}
		if (!notes.length) return;
		return { message: { customType: "herdr-split-watch", content: notes.join("\n"), display: true } };
	});
}
