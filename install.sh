#!/bin/sh
# Install herdr-split for the current $HOME. Usage: ./install.sh [--uninstall]
set -eu

repo=$(dirname "$(readlink -f "$0")")
mode=install
case "${1:-}" in
	"") ;;
	--uninstall) mode=uninstall ;;
	*) echo "usage: install.sh [--uninstall]" >&2; exit 2 ;;
esac

stub="export { default } from \"$repo/pi/index.ts\";"

link() { # link <target> <path>
	if [ -L "$2" ] && [ "$(readlink "$2")" = "$1" ]; then
		[ "$mode" = install ] && { ln -sfn "$1" "$2"; echo "link $2"; return 0; }
		rm "$2"; echo "remove $2"; return 0
	fi
	if [ -e "$2" ] || [ -L "$2" ]; then
		[ "$mode" = install ] && echo "skip $2: exists"
		return 0
	fi
	[ "$mode" = install ] || return 0
	mkdir -p "$(dirname "$2")"
	ln -s "$1" "$2"
	echo "link $2"
}

stub_file() { # stub_file <path>
	# Byte-exact ownership check: $(cat) would strip trailing newlines and claim near-copies.
	if [ -f "$1" ] && [ ! -L "$1" ] && printf '%s\n' "$stub" | cmp -s - "$1"; then
		if [ "$mode" = install ]; then printf '%s\n' "$stub" > "$1"; echo "write $1"
		else rm "$1"; rmdir "$(dirname "$1")" 2>/dev/null || true; echo "remove $1"; fi
		return 0
	fi
	if [ -e "$1" ] || [ -L "$1" ]; then
		[ "$mode" = install ] && echo "skip $1: exists"
		return 0
	fi
	[ "$mode" = install ] || return 0
	mkdir -p "$(dirname "$1")"
	printf '%s\n' "$stub" > "$1"
	echo "write $1"
}

link "$repo/bin/herdr-split" "$HOME/.local/bin/herdr-split"

seen=
for dir in "$HOME/.gentle-shell/agent" "$HOME/.pi/agent" "${PI_CODING_AGENT_DIR:-}"; do
	[ -n "$dir" ] && [ -d "$dir" ] || continue
	real=$(readlink -f "$dir")
	case " $seen " in *" $real "*) continue ;; esac
	seen="$seen $real"
	stub_file "$dir/extensions/split/index.ts"
done

# The herdr-split to run from a hook: the link this script manages, else the repo's own bin when that path is somebody else's file.
hook_bin_path() {
	bin="$HOME/.local/bin/herdr-split"
	[ -L "$bin" ] && [ "$(readlink "$bin")" = "$repo/bin/herdr-split" ] || bin="$repo/bin/herdr-split"
	printf '%s\n' "$bin"
}

# Without node to parse it: whether file $1 may hold one of our hooks (a text match on $2, any spelling of the command
# that calls that subcommand). Only a readable file that never mentions it, and has no JSON \u escape that could spell it
# another way, says no: without grep, or when grep cannot read the file, assume it may, so the warning is never lost.
has_our_hooks() {
	[ -e "$1" ] || return 1
	command -v grep >/dev/null 2>&1 || return 0
	grep -Eq "$2|\\\\u" "$1" 2>/dev/null
	[ $? -ne 1 ]
}

# Claude Code hooks (watch links): merge only our two entries into ~/.claude/settings.json.
claude_hooks() {
	settings="$HOME/.claude/settings.json"
	if ! command -v node >/dev/null 2>&1; then
		if [ "$mode" = install ]; then
			echo "warning: node not found on PATH; Claude Code watch hooks not installed" >&2
		elif has_our_hooks "$settings" "watch-hook claude (prompt|stop)"; then
			echo "warning: node not found on PATH; Claude Code watch hooks left in place in $settings" >&2
		fi
		return 0
	fi
	hook_bin=$(hook_bin_path)
	node -e '
const fs = require("fs");
const [mode, file, bin] = process.argv.slice(1);
const quote = (s) => "\x27" + s.replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
// Ours is exactly what this script writes: the single-quoted absolute path of a herdr-split, then the subcommand of that event.
// Anything else around the same subcommand (env prefix, wrapper, double quotes, another binary, extra words) is the user\x27s own.
const ours = (event, command) => new RegExp("^\x27/(?:[^\x27]|\x27\\\\\x27\x27)*/herdr-split\x27 watch-hook claude " + (event === "Stop" ? "stop" : "prompt") + "$").test(command);
const want = {
	UserPromptSubmit: { command: quote(bin) + " watch-hook claude prompt" },
	Stop: { command: quote(bin) + " watch-hook claude stop" },
};
const skip = (why) => {
	if (mode === "install") console.log("skip " + file + ": " + why);
	console.error("warning: " + file + " " + why + "; Claude Code watch hooks left untouched");
	process.exit(0);
};
let text = null;
try { text = fs.readFileSync(file, "utf8"); } catch (e) { if (e.code !== "ENOENT") skip("cannot be read (" + e.code + ")"); }
if (text === null && mode === "uninstall") process.exit(0);
let cfg = {};
if (text !== null) {
	try { cfg = JSON.parse(text); } catch { skip("is not valid JSON"); }
	if (cfg === null || typeof cfg !== "object" || Array.isArray(cfg)) skip("is not a JSON object");
}
if (cfg.hooks !== undefined && (cfg.hooks === null || typeof cfg.hooks !== "object" || Array.isArray(cfg.hooks))) skip("has a \"hooks\" that is not an object");
for (const event of Object.keys(want)) {
	const groups = cfg.hooks?.[event];
	if (groups !== undefined && (!Array.isArray(groups) || groups.some((g) => g === null || typeof g !== "object" || (g.hooks !== undefined && !Array.isArray(g.hooks))))) skip("has an unexpected \"" + event + "\" hook list");
}
const isOurs = (event, h) => h && typeof h === "object" && typeof h.command === "string" && ours(event, h.command);
let removed = 0;
for (const event of Object.keys(want)) {
	const groups = cfg.hooks?.[event] ?? [];
	const emptied = new Set();
	let kept = false;
	for (const group of groups) {
		if (!group.hooks) continue;
		let touched = false;
		// Install keeps the first entry of ours (updated in place) and drops duplicates; uninstall drops all of them.
		group.hooks = group.hooks.filter((h) => {
			if (!isOurs(event, h)) return true;
			if (mode === "install" && !kept) {
				kept = true;
				h.command = want[event].command;
				delete h.async;
				return true;
			}
			removed++;
			touched = true;
			return false;
		});
		if (touched && group.hooks.length === 0) emptied.add(group);
	}
	const left = groups.filter((g) => !emptied.has(g));
	if (mode === "install" && !kept) left.push({ hooks: [{ type: "command", ...want[event] }] });
	if (left.length) {
		cfg.hooks ??= {};
		cfg.hooks[event] = left;
	} else if (cfg.hooks) delete cfg.hooks[event];
}
if (mode === "uninstall" && removed > 0 && cfg.hooks && Object.keys(cfg.hooks).length === 0) delete cfg.hooks;
if (mode === "uninstall" && removed === 0) process.exit(0);
// A single-line file stays single-line; an indented one keeps its indentation.
const indent = text === null ? 2 : /\n/.test(text.replace(/\n$/, "")) ? /^[ \t]+(?=")/m.exec(text)?.[0] ?? 2 : undefined;
const out = JSON.stringify(cfg, null, indent) + (text === null || text.endsWith("\n") ? "\n" : "");
if (out !== text) {
	// Write through a symlinked settings.json (dotfile managers) instead of replacing the link.
	const real = text === null ? file : fs.realpathSync(file);
	const tmp = real + "." + process.pid + ".tmp";
	fs.writeFileSync(tmp, out, { mode: text === null ? 0o600 : fs.statSync(real).mode & 0o777 });
	fs.renameSync(tmp, real);
}
console.log((mode === "install" ? "hooks " : "unhook ") + file);
' "$mode" "$settings" "$hook_bin"
}

if [ -d "$HOME/.claude" ]; then
	link "$repo/claude/split.md" "$HOME/.claude/commands/split.md"
	claude_hooks
fi

# agy (Antigravity CLI) hooks (watch links): merge only our named group into ~/.gemini/config/hooks.json.
agy_hooks() {
	hooks_file="$HOME/.gemini/config/hooks.json"
	if ! command -v node >/dev/null 2>&1; then
		if [ "$mode" = install ]; then
			echo "warning: node not found on PATH; agy watch hooks not installed" >&2
		elif has_our_hooks "$hooks_file" "watch-hook agy (pre|stop)"; then
			echo "warning: node not found on PATH; agy watch hooks left in place in $hooks_file" >&2
		fi
		return 0
	fi
	node -e '
const fs = require("fs");
const [mode, file, bin] = process.argv.slice(1);
const quote = (s) => "\x27" + s.replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
const NAME = "herdr-split";
const want = {
	PreInvocation: [{ type: "command", command: quote(bin) + " watch-hook agy pre", timeout: 10 }],
	Stop: [{ type: "command", command: quote(bin) + " watch-hook agy stop", timeout: 10 }],
};
const skip = (why) => {
	if (mode === "install") console.log("skip " + file + ": " + why);
	console.error("warning: " + file + " " + why + "; agy watch hooks left untouched");
	process.exit(0);
};
let text = null;
try { text = fs.readFileSync(file, "utf8"); } catch (e) { if (e.code !== "ENOENT") skip("cannot be read (" + e.code + ")"); }
if (text === null && mode === "uninstall") process.exit(0);
let cfg = {};
if (text !== null) {
	try { cfg = JSON.parse(text); } catch { skip("is not valid JSON"); }
	if (cfg === null || typeof cfg !== "object" || Array.isArray(cfg)) skip("is not a JSON object");
}
const mine = cfg[NAME];
if (mine !== undefined && (mine === null || typeof mine !== "object" || Array.isArray(mine) || Object.keys(want).some((e) => mine[e] !== undefined && !Array.isArray(mine[e])))) skip("has a \"" + NAME + "\" group that is not an object of hook lists");
if (mode === "uninstall") {
	if (mine === undefined) process.exit(0);
	delete cfg[NAME];
} else {
	// Our group only: every other group is left as it is. Its two flat arrays are rewritten, so a moved install is updated in place.
	cfg[NAME] = Object.assign(mine ?? {}, want);
}
// A single-line file stays single-line; an indented one keeps its indentation.
const indent = text === null ? 2 : /\n/.test(text.replace(/\n$/, "")) ? /^[ \t]+(?=")/m.exec(text)?.[0] ?? 2 : undefined;
const out = JSON.stringify(cfg, null, indent) + (text === null || text.endsWith("\n") ? "\n" : "");
if (out !== text) {
	// Write through a symlinked hooks.json (dotfile managers) instead of replacing the link.
	const real = text === null ? file : fs.realpathSync(file);
	fs.mkdirSync(require("path").dirname(real), { recursive: true });
	const tmp = real + "." + process.pid + ".tmp";
	fs.writeFileSync(tmp, out, { mode: text === null ? 0o600 : fs.statSync(real).mode & 0o777 });
	fs.renameSync(tmp, real);
}
console.log((mode === "install" ? "hooks " : "unhook ") + file);
' "$mode" "$hooks_file" "$(hook_bin_path)"
}

if [ -d "$HOME/.gemini" ]; then
	link "$repo/agy/split/SKILL.md" "$HOME/.gemini/config/skills/split/SKILL.md"
	agy_hooks
fi

if [ "$mode" = install ]; then
	for tool in fzf herdr; do
		command -v "$tool" >/dev/null 2>&1 || echo "warning: $tool not found on PATH" >&2
	done
fi
