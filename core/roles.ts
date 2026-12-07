/**
 * Roles: a name for a split plus an instruction for the agent that gets it, optionally pinned
 * to an agent. Built-ins live here; `roles.json` next to `agents.json` adds or overrides them,
 * personal role files (`roles/<name>.md` next to it) override both, and project role files
 * (`<git root>/.herdr-split/roles/<name>.md`) may only add new names.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { listAgents, modelProblem, readConfigObject, RESERVED_NAMES, RESERVED_NOTE, UsageError, type Agent } from "./split.ts";

export type Mode = "on-demand" | "every-turn";

export interface Role {
	name: string;
	/** Agent the role splits into; without it the split uses the source conversation's agent. */
	agent?: string;
	prompt: string;
	/** When the split announces the source's turns to itself; the `--watch` flag wins over it. A project role's `watch:` only applies with an explicit `--watch`. */
	watch?: Mode;
	/** Model the split's agent starts with; the `--model` flag wins over it. */
	model?: string;
	/** The split closes itself after its first turn; the `--once` flag wins over it. A project role's `once:` never turns it on by itself (inert there). */
	once?: boolean;
	/** Read from `<git root>/.herdr-split/roles/`, which comes with the repository (someone else's): it never opens a link by itself. */
	project?: true;
	/** "built-in", or the file the role was read from. */
	source: string;
}

/** A role file that was not loaded, and why. */
export interface SkippedRole {
	name: string;
	source: string;
	reason: string;
}

const MAX_ROLE_FILE_BYTES = 64 * 1024;
/** Start of the reason a project file is refused because the name is already held. */
const REPLACE_REASON = "a project role cannot replace the";

/** Text from role files must not reach a terminal with escape sequences: drop C0/C1 controls (keeping \n and \t when asked). */
function stripControls(text: string, keepWhitespace = false): string {
	return text.replace(keepWhitespace ? /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g : /[\u0000-\u001f\u007f-\u009f]/g, "");
}

/** Names and paths from the file system: controls become visible \xNN text, so a bad file name can never read as a valid one. */
function visible(text: string): string {
	return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/**
 * The file's text, or the reason it is not a usable role file. The type is checked by path first, so a
 * directory, device or FIFO is never opened; the file is then opened once (no symlink for project files,
 * never blocking on a FIFO), rechecked through that descriptor in case it was swapped, and read through it
 * up to 64 KiB.
 */
function readRoleFile(path: string, project: boolean): { text: string } | string {
	try {
		// Project files must not be symlinks; a personal file may link to a regular file.
		const before = project ? lstatSync(path) : statSync(path);
		if (project && before.isSymbolicLink()) return "it is a symlink; project role files must be regular files";
		if (!before.isFile()) return "it is not a regular file";
	} catch (error) {
		return `it cannot be read: ${(error as Error).message}`;
	}
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY | (project ? constants.O_NOFOLLOW : 0));
	} catch (error) {
		if (project && (error as { code?: string }).code === "ELOOP") return "it is a symlink; project role files must be regular files";
		return `it cannot be read: ${(error as Error).message}`;
	}
	try {
		if (!fstatSync(fd).isFile()) return "it is not a regular file";
		// The size from stat is not trusted (it can change, and /proc files say 0): read one byte past the limit.
		const buffer = Buffer.alloc(MAX_ROLE_FILE_BYTES + 1);
		let length = 0;
		for (let n; length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, null)) > 0; ) length += n;
		if (length > MAX_ROLE_FILE_BYTES) return "it is larger than 64 KiB";
		return { text: buffer.toString("utf8", 0, length) };
	} catch (error) {
		return `it cannot be read: ${(error as Error).message}`;
	} finally {
		closeSync(fd);
	}
}

export const NAME_PATTERN = "^[a-z][a-z0-9_-]{0,31}$";
export const NAME_RE = new RegExp(NAME_PATTERN);

const BUILTIN: Record<string, Omit<Role, "name">> = {
	judge: {
		agent: "gentle",
		prompt:
			"Run the judgment-day skill for an adversarial review of the pull request discussed in this conversation, and report its verdict.",
	},
};

/** The name given with --name; undefined stays undefined. */
export function checkName(name: string | undefined): string | undefined {
	if (name === undefined) return undefined;
	if (!NAME_RE.test(name)) throw new UsageError(`--name must match ${NAME_PATTERN}, got "${name}"`);
	return name;
}

/** The nearest directory at or above `dir` holding `.git` (a directory, or a file in a worktree). */
export function gitRoot(dir: string): string | undefined {
	for (let at = dir; ; at = dirname(at)) {
		if (existsSync(join(at, ".git"))) return at;
		if (dirname(at) === at) return undefined;
	}
}

/** `---` / `agent: <name>`, `model: <id>`, `once: true|false` and `watch: <mode>` / `---` then the prompt; returns the reason when the file is not a usable role. */
function parseRoleFile(text: string, agents: Agent[]): { agent?: string; watch?: Role["watch"]; model?: string; once?: boolean; prompt: string } | string {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	let agent: string | undefined;
	let watch: Role["watch"];
	let model: string | undefined;
	let once: boolean | undefined;
	let body = lines;
	if (lines[0]?.trim() === "---") {
		const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
		if (end < 0) return "the front-matter is not closed with ---";
		for (const line of lines.slice(1, end)) {
			if (!line.trim()) continue;
			const pair = /^([A-Za-z_-]+):(.*)$/.exec(line.trim());
			if (!pair) return `front-matter line "${line.trim()}" is not "key: value"`;
			if (pair[1] !== "agent" && pair[1] !== "model" && pair[1] !== "once" && pair[1] !== "watch") return `unknown front-matter key "${pair[1]}" (only "agent", "model", "once" and "watch")`;
			const value = pair[2]!.trim();
			if (!value) return `front-matter "${pair[1]}" needs a value`;
			if (pair[1] === "agent") agent = value;
			else if (pair[1] === "model") {
				const problem = modelProblem(value);
				if (problem) return `front-matter "model" ${problem}`;
				model = value;
			} else if (pair[1] === "once") {
				if (value !== "true" && value !== "false") return `front-matter "once" must be true or false, got "${value}"`;
				once = value === "true";
			} else if (value === "on-demand" || value === "every-turn") watch = value;
			else return `front-matter "watch" must be on-demand or every-turn, got "${value}"`;
		}
		body = lines.slice(end + 1);
	}
	const prompt = stripControls(body.join("\n"), true).trim();
	if (!prompt) return "it has no prompt after the front-matter";
	if (agent !== undefined && !agents.some((a) => a.name === agent)) return `it uses unknown agent "${agent}"`;
	return { agent, prompt, ...(watch ? { watch } : {}), ...(model ? { model } : {}), ...(once !== undefined ? { once } : {}) };
}

function isSymlink(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

/** Every `<name>.md` in `dir`, parsed; a missing directory has none. */
function readRoleDir(dir: string, agents: Agent[], project: boolean): { roles: Role[]; skipped: SkippedRole[]; invalidNames: string[] } {
	const roles: Role[] = [];
	const skipped: SkippedRole[] = [];
	/** Valid role names whose file was skipped (a bad file name is never one). */
	const invalidNames: string[] = [];
	let files: string[];
	try {
		files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
	} catch {
		return { roles, skipped, invalidNames };
	}
	for (const file of files) {
		const name = file.slice(0, -".md".length);
		const source = join(dir, file);
		const skip = (reason: string) => {
			skipped.push({ name: visible(name), source: visible(source), reason: stripControls(reason) });
			if (NAME_RE.test(name)) invalidNames.push(name);
		};
		if (!NAME_RE.test(name)) {
			skip(`the file name must match ${NAME_PATTERN} plus .md`);
			continue;
		}
		if (RESERVED_NAMES.includes(name)) {
			skip(`${RESERVED_NOTE}, so a role file cannot use that name`);
			continue;
		}
		if (agents.some((a) => a.name === name)) {
			skip("it has the same name as an agent");
			continue;
		}
		const read = readRoleFile(source, project);
		if (typeof read === "string") {
			skip(read);
			continue;
		}
		const parsed = parseRoleFile(read.text, agents);
		if (typeof parsed === "string") skip(parsed);
		else roles.push({ name, agent: parsed.agent, prompt: parsed.prompt, ...(parsed.watch ? { watch: parsed.watch } : {}), ...(parsed.model ? { model: parsed.model } : {}), ...(parsed.once !== undefined ? { once: parsed.once } : {}), source: visible(source) });
	}
	return { roles, skipped, invalidNames };
}

/**
 * Built-ins, then `{ "<role>": { "agent"?: "<agent>", "model"?: "<id>", "prompt": "<text>" } }` from roles.json, then
 * personal role files, then project role files that add new names. roles.json errors throw; role
 * files that cannot be used are returned in `skipped` so the other roles keep working.
 */
export function loadRoles(
	rolesFile: string | undefined,
	agents: Agent[],
	cwd: string = process.cwd(),
): { roles: Role[]; skipped: SkippedRole[]; unread?: SkippedRole } {
	// A user agent named like a built-in role shadows that role; only roles.json clashes are errors.
	const roles: Record<string, Omit<Role, "name">> = Object.fromEntries(
		Object.entries(BUILTIN)
			.filter(([name]) => !agents.some((a) => a.name === name))
			.map(([name, role]) => [name, { ...role, source: "built-in" }]),
	);
	if (rolesFile && existsSync(rolesFile)) {
		const extra = readConfigObject(rolesFile) as Record<string, { agent?: unknown; model?: unknown; once?: unknown; prompt?: unknown }>;
		for (const [name, value] of Object.entries(extra)) {
			if (!NAME_RE.test(name)) throw new UsageError(`Role name "${name}" must match ${NAME_PATTERN} (roles.json)`);
			if (RESERVED_NAMES.includes(name)) throw new UsageError(`Role "${name}" cannot be used: ${RESERVED_NOTE}; rename it in roles.json`);
			if (agents.some((a) => a.name === name)) throw new UsageError(`Role "${name}" has the same name as an agent; rename it in roles.json`);
			if (typeof value?.prompt !== "string" || !value.prompt.trim()) throw new UsageError(`Role "${name}" needs a prompt (roles.json)`);
			if (value.agent !== undefined && !agents.some((a) => a.name === value.agent)) throw new UsageError(`Role "${name}" uses unknown agent "${String(value.agent)}" (roles.json)`);
			if (value.model !== undefined) {
				const problem = typeof value.model === "string" && value.model ? modelProblem(value.model) : `must be a non-empty string, got ${JSON.stringify(value.model)}`;
				if (problem) throw new UsageError(`Role "${name}" "model" ${problem} (roles.json)`);
			}
			if (value.once !== undefined && typeof value.once !== "boolean") throw new UsageError(`Role "${name}" "once" must be true or false, got ${JSON.stringify(value.once)} (roles.json)`);
			roles[name] = { agent: value.agent as string | undefined, ...(value.model !== undefined ? { model: value.model as string } : {}), ...(value.once !== undefined ? { once: value.once } : {}), prompt: value.prompt, source: rolesFile };
		}
	}
	const skipped: SkippedRole[] = [];
	/** Names an invalid personal file claims: no project role may take them, with or without a lower role. */
	const claimed = new Map<string, string>();
	if (rolesFile) {
		const personal = readRoleDir(join(dirname(rolesFile), "roles"), agents, false);
		for (const { name, ...role } of personal.roles) roles[name] = role;
		// An invalid personal file hides the lower role of its name rather than letting it quietly win.
		for (const name of personal.invalidNames) if (Object.hasOwn(roles, name)) delete roles[name];
		for (const s of personal.skipped) if (personal.invalidNames.includes(s.name)) claimed.set(s.name, s.source);
		skipped.push(...personal.skipped);
	}
	const root = gitRoot(cwd);
	// A symlinked .herdr-split or roles directory could point outside the repository: project roles are then not read at all.
	const linked = root && [join(root, ".herdr-split"), join(root, ".herdr-split", "roles")].find((d) => isSymlink(d));
	let unread: SkippedRole | undefined;
	if (root && linked) {
		unread = { name: "*", source: visible(linked), reason: "it is a symlink; project role directories must be real directories" };
		skipped.push(unread);
	} else if (root) {
		// Project files come with the repository, which may be someone else's: they never replace a role you have.
		const project = readRoleDir(join(root, ".herdr-split", "roles"), agents, true);
		for (const { name, ...role } of project.roles) {
			const holder = Object.hasOwn(roles, name) ? roles[name]!.source : claimed.get(name);
			if (holder) skipped.push({ name, source: role.source, reason: `${REPLACE_REASON} "${name}" role from ${holder}` });
			else roles[name] = { ...role, project: true };
		}
		skipped.push(...project.skipped);
	}
	return {
		roles: Object.keys(roles)
			.sort()
			.map((name) => ({ name, ...roles[name]! })),
		skipped: skipped.sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0)),
		unread,
	};
}

/**
 * The mode a split watches in, or undefined for no link. `flag` is the `--watch=<mode>` given; `bare` is a `--watch` with no mode.
 * A mode given wins. Without `--watch`, only a personal (or roles.json) role's `watch:` opens a link; a project role's never does.
 * A bare `--watch` takes a project role's `watch:`, else on-demand.
 */
export function resolveWatch(flag: Mode | undefined, bare: boolean, role: Role | undefined): Mode | undefined {
	if (flag !== undefined && !bare) return flag;
	if (bare) return role?.project && role.watch ? role.watch : "on-demand";
	return role && !role.project ? role.watch : undefined;
}

/**
 * Whether the split closes itself after its first turn. The `--once` flag wins; without it, a personal (or roles.json) role's
 * `once: true` turns it on, and a project role's never does (it comes with the repository, which may be someone else's).
 */
export function resolveOnce(flag: boolean, role: Role | undefined): boolean {
	return flag || (role !== undefined && !role.project && role.once === true);
}

/** `--once` closes the split after its first turn, so it needs something to do: a prompt or a role (whose prompt is the instruction). */
export function checkOnce(once: boolean, prompt: string | undefined, role: Role | undefined): void {
	if (once && !prompt && !role) throw new UsageError("--once needs a prompt or a role: the split closes after its first turn");
}

/** The usable roles (see loadRoles); skipped role files are left out. */
export function listRoles(rolesFile: string | undefined, agents: Agent[], cwd?: string): Role[] {
	return loadRoles(rolesFile, agents, cwd).roles;
}

export interface Target {
	/** Undefined for a role without an agent: the caller falls back to the source agent. */
	agent?: Agent;
	role?: Role;
}

/** `agent` may name an agent or a role; `role` is a role used with that agent. */
export function resolveTarget(sel: { agent?: string; role?: string }, agentsFile?: string, rolesFile?: string, cwd?: string): Target {
	if (!sel.agent && !sel.role) throw new UsageError("--agent or --role is required");
	const agents = listAgents(agentsFile);
	const { roles, skipped, unread } = loadRoles(rolesFile, agents, cwd);
	const roleNames = roles.map((r) => r.name).join(", ");
	// Project roles that were not read at all may hold the name asked for: say why instead of only "unknown".
	const unreadNote = unread ? `. Project roles were not read: ${unread.source}: ${unread.reason}` : "";
	/** A role asked for by name; a role file that was skipped explains why instead of "unknown". */
	const findRole = (name: string) => {
		const found = roles.find((r) => r.name === name);
		// The file that holds the name explains it better than a project file refused because of it.
		const named = found ? [] : skipped.filter((s) => s.name === name);
		const bad = named.find((s) => !s.reason.startsWith(REPLACE_REASON)) ?? named[0];
		if (bad) throw new UsageError(`Role "${name}" cannot be used: ${bad.source}: ${bad.reason}`);
		return found;
	};
	const roleNamed = (name: string) => {
		const found = findRole(name);
		if (!found) throw new UsageError(`Unknown role "${name}". Known roles: ${roleNames}${unreadNote}`);
		return found;
	};
	let agent: Agent | undefined;
	let role: Role | undefined;
	if (sel.agent) {
		agent = agents.find((a) => a.name === sel.agent);
		if (!agent) {
			role = findRole(sel.agent);
			if (!role) throw new UsageError(`Unknown agent "${sel.agent}". Known agents: ${agents.map((a) => a.name).join(", ")}. Known roles: ${roleNames}${unreadNote}`);
			if (sel.role) throw new UsageError(`--agent ${sel.agent} is a role; it cannot be combined with --role`);
		}
	}
	if (sel.role) role = roleNamed(sel.role);
	if (!agent && role?.agent) agent = agents.find((a) => a.name === role.agent);
	return { agent, role };
}

/** The agent for a role without one: the herdr-split agent running what Herdr detected in the source pane, else the source kind. */
export function sourceAgentFor(detected: string, kind: string, agentsFile?: string): Agent {
	const agents = listAgents(agentsFile);
	const byName = (name: string) => agents.find((a) => a.name === name || a.exec === name || a.exec.split(" ")[0] === name);
	const found = byName(detected) ?? byName(kind);
	if (!found) throw new UsageError(`No agent matches the source agent "${detected}"; use an agent with this role`);
	return found;
}
