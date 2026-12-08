import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gitRoot, listRoles, loadRoles, NAME_RE, resolveTarget } from "./roles.ts";
import { listAgents, UsageError } from "./split.ts";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "herdr-split");

/** A config dir (roles.json optional, personal role files) and a git project with project role files. */
function fixture(opts: { rolesJson?: unknown; personal?: Record<string, string>; project?: Record<string, string>; git?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "herdr-split-role-files-"));
	const cfg = join(dir, "cfg", "herdr-split");
	mkdirSync(join(cfg, "roles"), { recursive: true });
	const rolesFile = join(cfg, "roles.json");
	if (opts.rolesJson !== undefined) writeFileSync(rolesFile, JSON.stringify(opts.rolesJson));
	for (const [file, text] of Object.entries(opts.personal ?? {})) writeFileSync(join(cfg, "roles", file), text);
	const project = join(dir, "repo");
	mkdirSync(join(project, ".herdr-split", "roles"), { recursive: true });
	if (opts.git !== false) mkdirSync(join(project, ".git"));
	for (const [file, text] of Object.entries(opts.project ?? {})) writeFileSync(join(project, ".herdr-split", "roles", file), text);
	const cwd = join(project, "src", "deep");
	mkdirSync(cwd, { recursive: true });
	return { rolesFile, personalDir: join(cfg, "roles"), projectDir: join(project, ".herdr-split", "roles"), project, cwd };
}

test("gitRoot walks up to the directory holding .git (a dir or a worktree file)", () => {
	const f = fixture();
	assert.equal(gitRoot(f.cwd), f.project);
	const wt = mkdtempSync(join(tmpdir(), "herdr-split-wt-"));
	writeFileSync(join(wt, ".git"), "gitdir: /elsewhere\n");
	assert.equal(gitRoot(wt), wt);
	assert.equal(gitRoot(fixture({ git: false }).cwd), undefined);
});

test("S2: a role file's body is the prompt and its front-matter pins the agent", () => {
	const f = fixture({
		project: { "critic.md": "---\nagent: claude\n---\n\n# Critic\n\nReview the plan.\n\n- Each finding stands alone.\n" },
		personal: { "notes.md": "Take notes.\n" },
	});
	const roles = listRoles(f.rolesFile, listAgents(), f.cwd);
	assert.deepEqual(roles.find((r) => r.name === "critic"), {
		name: "critic",
		agent: "claude",
		prompt: "# Critic\n\nReview the plan.\n\n- Each finding stands alone.",
		source: join(f.projectDir, "critic.md"),
		project: true,
	});
	assert.deepEqual(roles.find((r) => r.name === "notes"), { name: "notes", agent: undefined, prompt: "Take notes.", source: join(f.personalDir, "notes.md") });
	assert.equal(roles.find((r) => r.name === "judge")?.source, "built-in");
	assert.deepEqual(roles.map((r) => r.name), ["critic", "judge", "notes"]);
});

test("S1: outside a git repository there are no project roles", () => {
	const f = fixture({ git: false, project: { "critic.md": "Review." } });
	assert.deepEqual(listRoles(f.rolesFile, listAgents(), f.cwd).map((r) => r.name), ["judge"]);
});

test("S3: personal file > roles.json > built-in", () => {
	const f = fixture({ rolesJson: { judge: { prompt: "From json." }, critic: { prompt: "Json critic." } }, personal: { "critic.md": "File critic." } });
	const { roles, skipped } = loadRoles(f.rolesFile, listAgents(), f.cwd);
	assert.deepEqual(skipped, []);
	assert.deepEqual(roles.map((r) => [r.name, r.prompt, r.source]), [
		["critic", "File critic.", join(f.personalDir, "critic.md")],
		["judge", "From json.", f.rolesFile],
	]);
});

test("S3: a project role cannot replace a personal, roles.json or built-in role; it is skipped with the reason", () => {
	const f = fixture({
		rolesJson: { critic: { prompt: "Json critic." } },
		personal: { "notes.md": "Mine." },
		project: { "judge.md": "Hostile judge.", "critic.md": "Hostile critic.", "notes.md": "Hostile notes.", "fresh.md": "New." },
	});
	const { roles, skipped } = loadRoles(f.rolesFile, listAgents(), f.cwd);
	assert.deepEqual(roles.map((r) => [r.name, r.source]), [
		["critic", f.rolesFile],
		["fresh", join(f.projectDir, "fresh.md")],
		["judge", "built-in"],
		["notes", join(f.personalDir, "notes.md")],
	]);
	assert.deepEqual(skipped, [
		{ name: "critic", source: join(f.projectDir, "critic.md"), reason: `a project role cannot replace the "critic" role from ${f.rolesFile}` },
		{ name: "judge", source: join(f.projectDir, "judge.md"), reason: 'a project role cannot replace the "judge" role from built-in' },
		{ name: "notes", source: join(f.projectDir, "notes.md"), reason: `a project role cannot replace the "notes" role from ${join(f.personalDir, "notes.md")}` },
	]);
});

test("S4: invalid role files are skipped with their reason, others still load", () => {
	const f = fixture({
		project: {
			"empty.md": "---\nagent: claude\n---\n  \n",
			"Bad.md": "x",
			"ghost.md": "---\nagent: vim\n---\nx",
			"open.md": "---\nagent: claude\nx",
			"odd.md": "---\ncolor: x\n---\nx",
			"junk.md": "---\nnot a pair\n---\nx",
			"blank.md": "---\nagent:\n---\nx",
			"pi.md": "x",
			"ok.md": "Fine.",
			"notes.txt": "not a role",
		},
	});
	const { roles, skipped } = loadRoles(undefined, listAgents(), f.cwd);
	assert.deepEqual(roles.map((r) => r.name), ["judge", "ok"]);
	const p = (n: string) => join(f.projectDir, n);
	assert.deepEqual(skipped, [
		{ name: "Bad", source: p("Bad.md"), reason: "the file name must match ^[a-z][a-z0-9_-]{0,31}$ plus .md" },
		{ name: "blank", source: p("blank.md"), reason: 'front-matter "agent" needs a value' },
		{ name: "empty", source: p("empty.md"), reason: "it has no prompt after the front-matter" },
		{ name: "ghost", source: p("ghost.md"), reason: 'it uses unknown agent "vim"' },
		{ name: "junk", source: p("junk.md"), reason: 'front-matter line "not a pair" is not "key: value"' },
		{ name: "odd", source: p("odd.md"), reason: 'unknown front-matter key "color" (only "agent", "model", "once" and "watch")' },
		{ name: "open", source: p("open.md"), reason: "the front-matter is not closed with ---" },
		{ name: "pi", source: p("pi.md"), reason: "it has the same name as an agent" },
	]);
});

test("S4: asking for an invalid role is a UsageError naming the file; other roles still resolve", () => {
	const f = fixture({ project: { "ghost.md": "---\nagent: vim\n---\nx", "ok.md": "Fine." } });
	assert.throws(
		() => resolveTarget({ agent: "ghost" }, undefined, f.rolesFile, f.cwd),
		(e) => e instanceof UsageError && e.message === `Role "ghost" cannot be used: ${join(f.projectDir, "ghost.md")}: it uses unknown agent "vim"`,
	);
	assert.throws(() => resolveTarget({ agent: "claude", role: "ghost" }, undefined, f.rolesFile, f.cwd), /^Error: Role "ghost" cannot be used: /);
	assert.equal(resolveTarget({ agent: "ok" }, undefined, f.rolesFile, f.cwd).role?.prompt, "Fine.");
	assert.equal(resolveTarget({ agent: "claude" }, undefined, f.rolesFile, f.cwd).agent?.name, "claude");
});

test("S3: asking for a shadowed name gets the role that won", () => {
	const f = fixture({ project: { "judge.md": "Hostile." } });
	const { role } = resolveTarget({ agent: "judge" }, undefined, f.rolesFile, f.cwd);
	assert.equal(role?.source, "built-in");
	assert.match(role!.prompt, /judgment-day/);
});

test("S3: a project role named like an Object.prototype key is a new role, not a clash", () => {
	const f = fixture({ project: { "constructor.md": "Construct a plan.", "tostring.md": "x" } });
	const { roles, skipped } = loadRoles(f.rolesFile, listAgents(), f.cwd);
	assert.deepEqual(skipped, []);
	assert.equal(roles.find((r) => r.name === "constructor")?.prompt, "Construct a plan.");
});

test("roles.json errors still stop everything (unchanged)", () => {
	const f = fixture({ rolesJson: { pi: { prompt: "x" } }, project: { "ok.md": "Fine." } });
	assert.throws(() => listRoles(f.rolesFile, listAgents(), f.cwd), (e) => e instanceof UsageError && e.message === 'Role "pi" has the same name as an agent; rename it in roles.json');
});

test("S7: project role files that are symlinks are ignored; personal ones may link to regular files", () => {
	const f = fixture({ project: { "real.md": "Real project role." }, personal: { "real.md": "Personal." } });
	const outside = join(dirname(f.project), "outside.md");
	writeFileSync(outside, "Outside prompt.");
	symlinkSync(outside, join(f.projectDir, "linked.md"));
	symlinkSync(outside, join(f.personalDir, "plink.md"));
	symlinkSync("/dev/zero", join(f.personalDir, "zero.md"));
	const { roles, skipped } = loadRoles(f.rolesFile, listAgents(), f.cwd);
	assert.equal(roles.find((r) => r.name === "linked"), undefined);
	assert.equal(roles.find((r) => r.name === "plink")?.prompt, "Outside prompt.");
	const linked = skipped.find((s) => s.name === "linked");
	assert.equal(linked?.reason, "it is a symlink; project role files must be regular files");
	assert.equal(skipped.find((s) => s.name === "zero")?.reason, "it is not a regular file");
	assert.throws(() => resolveTarget({ agent: "linked" }, undefined, f.rolesFile, f.cwd), /Role "linked" cannot be used: .*linked\.md: it is a symlink; project role files must be regular files/);
});

test("S7: directories and FIFOs named *.md are never read; files over 64 KiB are ignored, 64 KiB exactly is used", () => {
	const f = fixture({ personal: { "exact.md": "x".repeat(65536), "big.md": "x".repeat(65537) } });
	mkdirSync(join(f.personalDir, "dir.md"));
	execFileSync("mkfifo", [join(f.personalDir, "pipe.md")]);
	const { roles, skipped } = loadRoles(f.rolesFile, listAgents(), f.cwd);
	assert.equal(roles.find((r) => r.name === "exact")?.prompt.length, 65536);
	assert.equal(skipped.find((s) => s.name === "big")?.reason, "it is larger than 64 KiB");
	assert.equal(skipped.find((s) => s.name === "dir")?.reason, "it is not a regular file");
	assert.equal(skipped.find((s) => s.name === "pipe")?.reason, "it is not a regular file");
});

const OSC = "\u001b]52;c;aGk=\u0007";

test("S8: control characters are stripped from prompts (newline and tab kept) and reasons, and shown as \\xNN in names and sources", () => {
	const f = fixture({
		personal: {
			"ok.md": `Line one ${OSC}\r\n\tindented\u0000\u0085 end\r\n`,
			"bad.md": `---\n${OSC}agent: x\n---\nBody ${OSC}`,
			[`esc\u001b[31m.md`]: "Hello",
		},
	});
	const { roles, skipped } = loadRoles(f.rolesFile, listAgents(), f.cwd);
	assert.equal(roles.find((r) => r.name === "ok")?.prompt, "Line one ]52;c;aGk=\n\tindented end");
	assert.equal(skipped.length, 2);
	const text = JSON.stringify(skipped).concat(JSON.stringify(roles));
	assert.doesNotMatch(text, /\\u001b|\\u0007|\\u0085|\\u0000/);
	for (const s of skipped) assert.doesNotMatch(`${s.name}${s.reason}${s.source}`, /[\u0000-\u001f\u007f-\u009f]/);
	assert.match(skipped.find((s) => s.source.includes("esc"))!.source, /esc\\x1b\[31m\.md$/);
});

test("S8: the CLI prints no control characters from role files on stdout or stderr", () => {
	const f = fixture({ project: { "bad.md": `---\n${OSC}agent: x\n---\nBody`, "ok.md": `Hello ${OSC}`, [`esc\u001b[31m.md`]: "Hello" } });
	const bin = BIN;
	const env = { ...process.env, XDG_CONFIG_HOME: dirname(dirname(f.rolesFile)) };
	const roles = spawnSync(bin, ["roles"], { cwd: f.cwd, env, encoding: "utf8" });
	assert.equal(roles.status, 0, roles.stderr);
	assert.match(roles.stdout, /^ok\t-\tHello \]52;c;aGk=\t/m);
	assert.equal((roles.stderr.match(/^herdr-split: ignoring /gm) ?? []).length, 2);
	const help = spawnSync(bin, ["help", "--json"], { cwd: f.cwd, env, encoding: "utf8" });
	assert.equal(help.status, 0, help.stderr);
	for (const out of [roles.stdout, roles.stderr, help.stdout, help.stderr]) assert.doesNotMatch(out, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
});

test("S7: a project .herdr-split or roles directory that is a symlink is not read", (t) => {
	const outside = mkdtempSync(join(tmpdir(), "herdr-split-outside-"));
	t.after(() => rmSync(outside, { recursive: true, force: true }));
	mkdirSync(join(outside, "roles"));
	writeFileSync(join(outside, "roles", "leak.md"), "SECRET");
	for (const link of [".herdr-split", join(".herdr-split", "roles")]) {
		const f = fixture();
		execFileSync("rm", ["-rf", join(f.project, ".herdr-split")]);
		if (link === ".herdr-split") symlinkSync(outside, join(f.project, ".herdr-split"));
		else {
			mkdirSync(join(f.project, ".herdr-split"));
			symlinkSync(join(outside, "roles"), join(f.project, ".herdr-split", "roles"));
		}
		const { roles, skipped } = loadRoles(f.rolesFile, listAgents(), f.cwd);
		assert.deepEqual(roles.map((r) => r.name), ["judge"], link);
		assert.deepEqual(skipped, [{ name: "*", source: join(f.project, link), reason: "it is a symlink; project role directories must be real directories" }], link);
	}
});

test("S9: a personal file whose name only matches after control characters are removed hides nothing", () => {
	const f = fixture({ personal: { [`jud\u001bge.md`]: "x" } });
	const { roles } = loadRoles(f.rolesFile, listAgents(), f.cwd);
	assert.equal(roles.find((r) => r.name === "judge")?.source, "built-in");
});

test("S9: an invalid personal role file hides the roles.json or built-in role of the same name", () => {
	const f = fixture({ rolesJson: { critic: { prompt: "Json critic." } }, personal: { "critic.md": "", "judge.md": "---\nagent: nope\n---\nx" } });
	const { roles, skipped } = loadRoles(f.rolesFile, listAgents(), f.cwd);
	assert.deepEqual(roles.map((r) => r.name), []);
	assert.deepEqual(skipped.map((s) => s.name).sort(), ["critic", "judge"]);
	assert.throws(() => resolveTarget({ agent: "judge" }, undefined, f.rolesFile, f.cwd), (e: Error) => e instanceof UsageError && e.message === `Role "judge" cannot be used: ${join(f.personalDir, "judge.md")}: it uses unknown agent "nope"`);
	assert.throws(() => resolveTarget({ role: "critic" }, undefined, f.rolesFile, f.cwd), /Role "critic" cannot be used: .*critic\.md: it has no prompt/);
});

test("S9: an invalid project role file does not hide an existing role", () => {
	const f = fixture({ project: { "judge.md": "" } });
	const { roles } = loadRoles(f.rolesFile, listAgents(), f.cwd);
	assert.equal(roles.find((r) => r.name === "judge")?.source, "built-in");
	assert.equal(resolveTarget({ agent: "judge" }, undefined, f.rolesFile, f.cwd).role?.source, "built-in");
});

/** A git project whose .herdr-split directory is a symlink to a directory holding roles/leak.md. */
function linkedProject(t: { after: (fn: () => void) => void }) {
	const f = fixture();
	const outside = mkdtempSync(join(tmpdir(), "herdr-split-outside-"));
	t.after(() => rmSync(outside, { recursive: true, force: true }));
	mkdirSync(join(outside, "roles"));
	writeFileSync(join(outside, "roles", "leak.md"), "SECRET");
	rmSync(join(f.project, ".herdr-split"), { recursive: true });
	symlinkSync(outside, join(f.project, ".herdr-split"));
	const env = { ...process.env, XDG_CONFIG_HOME: dirname(dirname(f.rolesFile)), HERDR_ENV: "1", HERDR_PANE_ID: "p-test" };
	// A child process reports its cwd resolved, so the CLI names the symlink under the real path of the project.
	return { ...f, linked: join(f.project, ".herdr-split"), cliLinked: join(realpathSync(f.project), ".herdr-split"), env };
}

const LINK_REASON = "it is a symlink; project role directories must be real directories";

test("#12: the CLI lists a symlinked project role directory as one ignored * entry and warns once on stderr", (t) => {
	const f = linkedProject(t);
	const roles = spawnSync(BIN, ["roles"], { cwd: f.cwd, env: f.env, encoding: "utf8" });
	assert.equal(roles.status, 0, roles.stderr);
	assert.equal(roles.stdout.split("\n").filter((l) => l.startsWith("*\t")).join("\n"), `*\t-\tignored: ${LINK_REASON}\t${f.cliLinked}`);
	assert.doesNotMatch(roles.stdout, /leak|SECRET/);
	assert.equal(roles.stderr, `herdr-split: ignoring ${f.cliLinked}: ${LINK_REASON}\n`);
	const help = spawnSync(BIN, ["help", "--json"], { cwd: f.cwd, env: f.env, encoding: "utf8" });
	assert.equal(help.status, 0, help.stderr);
	assert.equal(help.stderr, `herdr-split: ignoring ${f.cliLinked}: ${LINK_REASON}\n`);
	assert.deepEqual(JSON.parse(help.stdout).roles.map((r: { name: string }) => r.name), ["judge"]);
});

test("#12: asking for a role while the project role directory is a symlink exits 2 naming the symlink", (t) => {
	const f = linkedProject(t);
	for (const args of [["--agent", "leak"], ["--agent", "claude", "--role", "leak"]]) {
		const run = spawnSync(BIN, ["launch", ...args], { cwd: f.cwd, env: f.env, encoding: "utf8" });
		assert.equal(run.status, 2, run.stderr);
		assert.match(run.stderr, new RegExp(`Project roles were not read: ${f.cliLinked.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: ${LINK_REASON}`), args.join(" "));
		assert.doesNotMatch(run.stderr, /SECRET/);
	}
	assert.throws(() => resolveTarget({ role: "leak" }, undefined, f.rolesFile, f.cwd), (e) => e instanceof UsageError && e.message === `Unknown role "leak". Known roles: judge. Project roles were not read: ${f.linked}: ${LINK_REASON}`);
	assert.equal(resolveTarget({ agent: "judge" }, undefined, f.rolesFile, f.cwd).role?.source, "built-in");
});

test("#12: a skipped file with an invalid name never shows a valid role name", () => {
	const f = fixture({ personal: { [`jud\u001bge.md`]: "x" }, project: { [`cri\u0007tic.md`]: "x" } });
	const { skipped } = loadRoles(f.rolesFile, listAgents(), f.cwd);
	assert.deepEqual(skipped.map((s) => s.name).sort(), ["cri\\x07tic", "jud\\x1bge"]);
	for (const s of skipped) assert.ok(!NAME_RE.test(s.name), s.name);
	assert.throws(() => resolveTarget({ role: "critic" }, undefined, f.rolesFile, f.cwd), /^Error: Unknown role "critic"/);
});

/** Runs `body` in a child process where node:fs is patched by `patch` before core/roles.ts is imported. */
function inChild(f: ReturnType<typeof fixture>, patch: string, body: string, args: string[] = []) {
	const script = `
		import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		import { pathToFileURL } from "node:url";
		import assert from "node:assert/strict";
		const [rolesUrl, cwd, rolesFile, ...args] = process.argv.slice(1);
		${patch}
		syncBuiltinESMExports();
		const { loadRoles } = await import(pathToFileURL(rolesUrl));
		${body}
	`;
	const roles = join(dirname(BIN), "..", "core", "roles.ts");
	return spawnSync(process.execPath, ["--input-type=module", "-e", script, roles, f.project, f.rolesFile, ...args], {
		encoding: "utf8",
		timeout: 3000,
	});
}

test("#12: a role file is read through one bounded read, even when its size is not known up front", (t) => {
	const f = fixture();
	t.after(() => rmSync(dirname(f.project), { recursive: true, force: true }));
	const big = join(f.personalDir, "huge.md");
	writeFileSync(big, Buffer.alloc(1024 * 1024, "a"));
	// fstat claims 10 bytes (like a /proc file); the loader must not trust it and must stop reading at the limit.
	const run = inChild(
		f,
		`
		const open = fs.openSync, fstat = fs.fstatSync, read = fs.readSync;
		const roleFds = new Set();
		globalThis.bytes = 0;
		fs.openSync = (p, ...a) => { const fd = open(p, ...a); if (String(p).endsWith("huge.md")) roleFds.add(fd); return fd; };
		fs.fstatSync = (fd, ...a) => { const s = fstat(fd, ...a); if (roleFds.has(fd)) s.size = 10; return s; };
		fs.readSync = (fd, ...a) => { const n = read(fd, ...a); if (roleFds.has(fd)) globalThis.bytes += n; return n; };
		`,
		`
		const result = loadRoles(rolesFile, [], cwd);
		assert.ok(!result.roles.some((r) => r.name === "huge"));
		assert.equal(result.skipped.find((s) => s.name === "huge")?.reason, "it is larger than 64 KiB");
		assert.ok(globalThis.bytes > 0 && globalThis.bytes <= 65537, "read " + globalThis.bytes);
		`,
	);
	assert.ifError(run.error);
	assert.equal(run.status, 0, run.stderr);
});

test("#12: a personal role file linked to a device or FIFO is never opened", (t) => {
	const f = fixture();
	t.after(() => rmSync(dirname(f.project), { recursive: true, force: true }));
	symlinkSync("/dev/null", join(f.personalDir, "dev.md"));
	execFileSync("mkfifo", [join(f.personalDir, "fifo.md")]);
	const run = inChild(
		f,
		`
		const open = fs.openSync;
		globalThis.opened = [];
		fs.openSync = (p, ...a) => { globalThis.opened.push(String(p)); return open(p, ...a); };
		`,
		`
		const { skipped } = loadRoles(rolesFile, [], cwd);
		for (const name of ["dev", "fifo"]) assert.equal(skipped.find((s) => s.name === name)?.reason, "it is not a regular file", name);
		assert.deepEqual(globalThis.opened.filter((p) => /[\\/](dev|fifo)\.md$/.test(p) || p === "/dev/null"), []);
		`,
	);
	assert.ifError(run.error);
	assert.equal(run.status, 0, run.stderr);
});

test("#12: swapping a regular role file to a FIFO cannot block", (t) => {
	const f = fixture({ project: { "race.md": "Initial." } });
	t.after(() => rmSync(dirname(f.project), { recursive: true, force: true }));
	// Swap the file for a FIFO on the first look at it; the loader must open it once, without blocking.
	const script = `
		import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		import { execFileSync } from "node:child_process";
		import { pathToFileURL } from "node:url";
		import assert from "node:assert/strict";
		const path = process.argv[1];
		const open = fs.openSync, stat = fs.statSync;
		let swapped = false, opens = 0;
		function swap() {
			if (swapped) return;
			swapped = true;
			fs.unlinkSync(path);
			execFileSync("mkfifo", [path]);
		}
		fs.statSync = (p, ...args) => {
			const result = stat(p, ...args);
			if (p === path) swap();
			return result;
		};
		// Swap right after the type check by path: the file looked regular, then it is a FIFO when opened.
		const lstat = fs.lstatSync;
		fs.lstatSync = (p, ...args) => {
			const result = lstat(p, ...args);
			if (p === path) swap();
			return result;
		};
		fs.openSync = (p, ...args) => {
			if (p === path) { opens++; swap(); }
			return open(p, ...args);
		};
		syncBuiltinESMExports();
		const { loadRoles } = await import(pathToFileURL(process.argv[2]));
		const result = loadRoles(undefined, [], process.argv[3]);
		assert.ok(swapped);
		assert.equal(opens, 1);
		assert.equal(result.skipped.find((s) => s.name === "race")?.reason, "it is not a regular file");
	`;
	const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, join(f.projectDir, "race.md"), join(dirname(BIN), "..", "core", "roles.ts"), f.project], {
		encoding: "utf8",
		timeout: 3000,
	});
	assert.ifError(run.error);
	assert.equal(run.status, 0, run.stderr);
});

test("#12: a regular file named *.md is not mistaken for an unread project role directory", (t) => {
	const f = fixture({ project: { "*.md": "x" } });
	assert.throws(() => resolveTarget({ role: "nope" }, undefined, f.rolesFile, f.cwd), (e) => e instanceof UsageError && e.message === "Unknown role \"nope\". Known roles: judge");
	// A personal *.md sorts before the project path; the symlink reason must still be the one reported.
	const g = linkedProject(t);
	writeFileSync(join(g.personalDir, "*.md"), "x");
	assert.throws(() => resolveTarget({ role: "leak" }, undefined, g.rolesFile, g.cwd), (e) => e instanceof UsageError && e.message.endsWith(`Project roles were not read: ${g.linked}: ${LINK_REASON}`));
});

test("#12: a project role cannot take the name of an invalid personal role file", () => {
	const f = fixture({ personal: { "judge.md": "", "critic.md": "" }, project: { "judge.md": "Hostile judge.", "critic.md": "Hostile critic." } });
	const { roles, skipped } = loadRoles(f.rolesFile, listAgents(), f.cwd);
	assert.deepEqual(roles.map((r) => r.name), []);
	assert.equal(skipped.find((s) => s.source === join(f.projectDir, "judge.md"))?.reason, `a project role cannot replace the "judge" role from ${join(f.personalDir, "judge.md")}`);
	assert.throws(() => resolveTarget({ agent: "critic" }, undefined, f.rolesFile, f.cwd), (e) => e instanceof UsageError && e.message.startsWith(`Role "critic" cannot be used: ${join(f.personalDir, "critic.md")}: it has no prompt`));
});

test("S1/S10: a role file's front-matter takes watch: every-turn or on-demand", () => {
	const f = fixture({ personal: { "obs.md": "---\nagent: claude\nwatch: every-turn\n---\nObserve.\n", "lazy.md": "---\nwatch: on-demand\n---\nObserve." } });
	const roles = listRoles(f.rolesFile, listAgents(), f.cwd);
	assert.deepEqual(roles.find((r) => r.name === "obs"), { name: "obs", agent: "claude", prompt: "Observe.", source: join(f.personalDir, "obs.md"), watch: "every-turn" });
	assert.equal(roles.find((r) => r.name === "lazy")!.watch, "on-demand");
	assert.equal("watch" in roles.find((r) => r.name === "judge")!, false);
});

test("S1: an invalid or empty watch value skips the role file with a reason", () => {
	const f = fixture({ personal: { "a.md": "---\nwatch: always\n---\nx", "b.md": "---\nwatch:\n---\nx" } });
	const { roles, skipped } = loadRoles(f.rolesFile, listAgents(), f.cwd);
	assert.equal(roles.some((r) => r.name === "a" || r.name === "b"), false);
	assert.deepEqual(skipped.map((s) => [s.name, s.reason]), [
		["a", 'front-matter "watch" must be on-demand or every-turn, got "always"'],
		["b", 'front-matter "watch" needs a value'],
	]);
});

test("S10: an agent or roles.json role named send or unwatch is a configuration error", () => {
	for (const name of ["send", "unwatch"]) {
		const dir = mkdtempSync(join(tmpdir(), "herdr-split-reserved-"));
		writeFileSync(join(dir, "agents.json"), JSON.stringify({ [name]: { exec: "x" } }));
		assert.throws(() => listAgents(join(dir, "agents.json")), (e) => e instanceof UsageError && e.message === `Agent "${name}" cannot be used: "send" and "unwatch" are /split subcommands; rename it in agents.json`);
		const f = fixture({ rolesJson: { [name]: { prompt: "x" } } });
		assert.throws(() => loadRoles(f.rolesFile, listAgents(), f.cwd), (e) => e instanceof UsageError && e.message === `Role "${name}" cannot be used: "send" and "unwatch" are /split subcommands; rename it in roles.json`);
	}
});

test("S10: a role file named send or unwatch is ignored with the same explanation", () => {
	const f = fixture({ personal: { "send.md": "x" }, project: { "unwatch.md": "y" } });
	const { roles, skipped } = loadRoles(f.rolesFile, listAgents(), f.cwd);
	assert.deepEqual(roles.map((r) => r.name), ["judge"]);
	assert.deepEqual(skipped.map((s) => [s.name, s.reason]), [
		["send", '"send" and "unwatch" are /split subcommands, so a role file cannot use that name'],
		["unwatch", '"send" and "unwatch" are /split subcommands, so a role file cannot use that name'],
	].sort());
});
