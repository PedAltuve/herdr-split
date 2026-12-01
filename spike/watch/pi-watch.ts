/**
 * SPIKE (issue #11) — Pi as the source of a watch link. Load with: pi -e spike/watch/pi-watch.ts
 *   /watch <observer-pane> [every-turn]   open a link (default mode: on-demand)
 *   /watch send                            announce pending turns to the observer
 *   /watch off                             close the link
 * Forwarding runs on agent_settled in a child process; observer notes are injected on before_agent_start.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const LINK_CLI = join(dirname(fileURLToPath(import.meta.url)), "link.ts");

function run(args: string[], input?: string): Promise<{ code: number; out: string; err: string }> {
	return new Promise((resolve) => {
		const child = execFile(process.execPath, [LINK_CLI, ...args], { encoding: "utf8", timeout: 60000 }, (error, out, err) =>
			resolve({ code: error ? 1 : 0, out: String(out), err: String(err) }),
		);
		if (input !== undefined) child.stdin?.end(input);
	});
}

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c) => c && c.type === "text")
		.map((c) => c.text)
		.join("\n");
}

export default function (pi: ExtensionAPI) {
	let link: string | undefined;

	pi.registerCommand("watch", {
		description: "Spike: link this conversation to an observer pane",
		handler: async (args, ctx) => {
			const [first, second] = args.trim().split(/\s+/);
			if (first === "send" || first === "off") {
				if (!link) return ctx.ui.notify("no watch link", "error");
				const r = await run([first === "send" ? "send" : "close", "--link", link]);
				if (first === "off") link = undefined;
				return ctx.ui.notify(r.code ? r.err.trim() : `watch: ${first} done`, r.code ? "error" : "info");
			}
			if (!first) return ctx.ui.notify("usage: /watch <observer-pane> [every-turn] | send | off", "error");
			const name = `pi-${(process.env.HERDR_PANE_ID ?? "x").replace(/[^a-z0-9]/gi, "-").toLowerCase()}`;
			const r = await run(["open", "--link", name, "--observer", first, "--mode", second === "every-turn" ? "every-turn" : "on-demand"]);
			if (r.code) return ctx.ui.notify(r.err.trim(), "error");
			link = name;
			ctx.ui.notify(`watch: linked to ${first} (${r.out.trim()})`, "info");
		},
	});

	// Turn done: Pi will not continue on its own. Forward the last prompt + final reply; never await the observer.
	pi.on("agent_settled", async (event, ctx) => {
		if (!link || event.aborted) return;
		const branch = ctx.sessionManager.getBranch();
		let prompt = "";
		let reply = "";
		for (let i = branch.length - 1; i >= 0; i--) {
			const e = branch[i] as { type: string; message?: { role: string; content: unknown } };
			if (e.type !== "message" || !e.message) continue;
			if (!reply && e.message.role === "assistant") reply = text(e.message.content);
			if (e.message.role === "user") {
				prompt = text(e.message.content);
				break;
			}
		}
		const l = link;
		void run(["forward", "--link", l], JSON.stringify({ source: "pi", prompt, reply })).then((r) => {
			if (r.code) ctx.ui.notify(r.err.trim(), "warning");
		});
	});

	// Back channel: notes reach Main with its next prompt, never typed into its pane.
	pi.on("before_agent_start", async (event) => {
		if (!link || event.messageType !== "user") return;
		const r = await run(["drain", "--link", link]);
		if (r.code || !r.out.trim()) return;
		return { message: { customType: "herdr-split-watch", content: r.out, display: true } };
	});
}
