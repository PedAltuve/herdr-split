/**
 * The detached runner behind `--once` (issue #29): wait for the split agent's first turn to end, read its reply, send it to the
 * source conversation as a note (through a mailbox link, so it survives the watch link closing), then close the watch link and the pane.
 * `Herdr` is injected; every step logs one line through `log`.
 */

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { findAgySession, findClaudeSession, readSession, type SourceKind } from "./sessions.ts";
import type { Herdr } from "./split.ts";
import { addNote, closeLink, MAX_NOTE, openMailbox, stateRoot } from "./watch.ts";

/** What `herdr agent get` reports about the agent. */
export interface AgentInfo {
	agent_status?: string;
	completion_seq?: number;
	agent_session?: { agent?: string; kind?: string; value?: string };
	focused?: boolean;
	terminal_id?: string;
}

export type FirstTurn = { status: "done"; agent: AgentInfo } | { status: "gone" } | { status: "timeout" };

/** Characters of the reply a note carries before it is cut. */
export const REPLY_LIMIT = 1800;
/** Characters of the reply a note must still have room for beside a footer that names a path. */
const MIN_REPLY_ROOM = 200;
export const DEFAULT_TIMEOUT_MS = 12 * 60 * 60 * 1000;
const FROM_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
/** The ids `agent_session` may carry into a transcript lookup (as agy's own finder requires): nothing that can leave the projects directory. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const GONE = /pane_not_found|agent_not_found/;

/**
 * Poll `herdr agent get <pane>` until the agent is idle or done and its `completion_seq` is defined and above `baseline` (any value
 * without a baseline); working and blocked keep waiting. A pane or agent Herdr no longer knows is gone; the deadline is a timeout.
 */
export async function waitFirstTurn(herdr: Herdr, opts: { pane: string; baseline?: number; intervalMs: number; timeoutMs: number }): Promise<FirstTurn> {
	const deadline = Date.now() + opts.timeoutMs;
	for (;;) {
		const res = await herdr(["agent", "get", opts.pane]);
		if (res.code === 0) {
			let agent: AgentInfo | undefined;
			try {
				agent = JSON.parse(res.stdout)?.result?.agent;
			} catch {
				// an unreadable answer is polled again
			}
			const seq = agent?.completion_seq;
			if ((agent?.agent_status === "idle" || agent?.agent_status === "done") && typeof seq === "number" && (opts.baseline === undefined || seq > opts.baseline)) return { status: "done", agent };
		} else if (GONE.test(`${res.stderr}\n${res.stdout}`)) return { status: "gone" };
		if (Date.now() >= deadline) return { status: "timeout" };
		await new Promise((r) => setTimeout(r, opts.intervalMs));
	}
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * The agent's reply to the turn of the submitted `notice`: the last assistant entry between the last prompt equal to the notice and the
 * next prompt, trimmed; `followUp` tells that another prompt came after the notice. Undefined when the notice is not found or the reply cannot be read.
 */
export function readReply(agent: AgentInfo, opts: { format: SourceKind | null; sessionFile?: string; notice: string }): { reply: string; followUp: boolean } | undefined {
	try {
		const reported = agent.agent_session?.agent;
		const kind = opts.format ?? (reported === "claude" || reported === "agy" ? reported : undefined);
		if (!kind) return undefined;
		const session = agent.agent_session;
		let file = opts.sessionFile;
		if (!file && session?.kind === "path" && session.value) file = session.value;
		if (!file && session?.kind === "id" && session.value) file = kind === "claude" ? (SESSION_ID.test(session.value) ? findClaudeSession(session.value) : undefined) : kind === "agy" ? findAgySession(session.value) : undefined;
		if (!file) return undefined;
		const path = readSession(kind, file).path;
		const notice = squash(opts.notice);
		const start = path.findLastIndex((e) => e.prompt && squash(e.text) === notice);
		if (start < 0) return undefined;
		const next = path.findIndex((e, i) => i > start && e.prompt);
		const reply = path.slice(start + 1, next < 0 ? undefined : next).findLast((e) => e.role === "assistant")?.text.trim();
		return reply ? { reply, followUp: next >= 0 } : undefined;
	} catch {
		return undefined;
	}
}

/** One line for a note: control characters and newlines become spaces, bidi/zero-width format characters go, `<` becomes `‹`. */
function oneLine(text: string): string {
	return text
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
		.replace(/(?![\u200c\u200d\u{e0020}-\u{e007f}])\p{Cf}/gu, "")
		.replace(/</g, "\u2039")
		.replace(/\s+/g, " ")
		.trim();
}

export type OnceResult = "closed" | "closed-failed" | "kept" | "gone" | "timeout" | "failed";

export interface OnceOptions {
	/** The split's pane. */
	pane: string;
	/** The exact notice submitted to the split: its reply is the answer to that turn. */
	notice: string;
	sourcePane: string;
	sourceSession?: string;
	/** `--name` of the split. */
	name?: string;
	agentName: string;
	format: SourceKind | null;
	/** Pi session file the agent resumed (launch, Pi to Pi). */
	sessionFile?: string;
	/** The watch link opened for this split, closed with the pane. */
	link?: string;
	/** `completion_seq` seen when the agent got ready. */
	baseline?: number;
	intervalMs?: number;
	timeoutMs?: number;
	log: (line: string) => void;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ");

/** Wait for the first turn, send its reply to the source as a note, then close the watch link and the pane (see the design in odd/tasks/split-once.md D5). */
export async function runOnce(herdr: Herdr, opts: OnceOptions): Promise<OnceResult> {
	const { log } = opts;
	const turn = await waitFirstTurn(herdr, { pane: opts.pane, baseline: opts.baseline, intervalMs: opts.intervalMs ?? 1000, timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS });
	if (turn.status !== "done") {
		log(turn.status === "gone" ? `once: pane ${opts.pane} is gone before the first turn ended; nothing was sent` : `once: the first turn in ${opts.pane} did not end in time; nothing was sent`);
		return turn.status;
	}
	const label = oneLine(opts.name ?? opts.agentName) || "split";
	const from = FROM_NAME.test(label) ? label : "split";
	const read = readReply(turn.agent, { format: opts.format, sessionFile: opts.sessionFile, notice: opts.notice });
	const reply = read?.reply;
	let mailbox: string | undefined;
	try {
		mailbox = openMailbox({ source: opts.sourcePane, sourceSession: opts.sourceSession, observer: opts.pane, observerTerminal: turn.agent.terminal_id, name: opts.name });
		let text: string;
		if (reply === undefined) text = `${label} finished its first turn; its reply could not be read. Its pane ${opts.pane} stays open.`;
		else {
			const prefix = `${label} finished its first turn. Its reply: `;
			const one = oneLine(reply);
			if (prefix.length + one.length <= MAX_NOTE && one.length <= REPLY_LIMIT) text = prefix + one;
			else {
				const dir = join(dirname(stateRoot()), "once");
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				chmodSync(dir, 0o700);
				const file = join(dir, `${mailbox}.txt`);
				writeFileSync(file, reply, { flag: "wx", mode: 0o600 });
				// The footer names the file by its path only when the path passes the note rules and leaves room for the reply.
				let suffix = ` [truncated; the full reply is in ${file}]`;
				if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029<]|(?![\u200c\u200d\u{e0020}-\u{e007f}])\p{Cf}/u.test(file) || MAX_NOTE - prefix.length - suffix.length < MIN_REPLY_ROOM) suffix = ` [truncated; the full reply is saved as ${mailbox}.txt in herdr-split's state directory, once/]`;
				let cut = one.slice(0, Math.min(REPLY_LIMIT, MAX_NOTE - prefix.length - suffix.length));
				if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
				text = prefix + cut.trimEnd() + suffix;
			}
		}
		addNote(mailbox, from, text);
	} catch (e) {
		log(`once: could not deliver the note: ${message(e)}; nothing was closed`);
		if (mailbox) {
			try {
				closeLink(mailbox);
			} catch {
				// the mailbox is only litter now
			}
		}
		return "failed";
	}
	if (reply === undefined) {
		log(`once: the reply of ${opts.pane} could not be read; the note was sent and the pane stays open`);
		return "kept";
	}
	log(`once: note sent to ${opts.sourcePane}`);
	if (read?.followUp) {
		log(`once: ${opts.pane} received another prompt after the first turn; the note was sent and the pane stays open`);
		return "kept";
	}
	if (opts.link) {
		try {
			closeLink(opts.link);
			log(`once: watch link ${opts.link} closed`);
		} catch (e) {
			log(`once: could not close watch link ${opts.link}: ${message(e)}`);
		}
	}
	const closed = await herdr(["pane", "close", opts.pane]);
	if (closed.code !== 0) {
		log(`once: could not close pane ${opts.pane}: ${(closed.stderr || closed.stdout).trim().replace(/\s+/g, " ")}`);
		return "closed-failed";
	}
	log(`once: pane ${opts.pane} closed`);
	if (turn.agent.focused) {
		const focus = await herdr(["agent", "focus", opts.sourcePane]);
		if (focus.code !== 0) log(`once: could not focus ${opts.sourcePane}: ${(focus.stderr || focus.stdout).trim().replace(/\s+/g, " ")}`);
	}
	return "closed";
}
