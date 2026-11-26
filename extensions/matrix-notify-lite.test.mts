// Runnable check for matrix-notify-lite pure helpers. Run: node matrix-notify-lite.test.mts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { buildMessageBody, effectiveRoomName, findAnchorEventId, formatDuration, isEnabled, lastAssistantMessage, latestTodoState, repoLabel } from "./matrix-notify-lite.ts";

// plain message vs MSC1767 thread reply on the session anchor post.
assert.deepEqual(buildMessageBody("hello"), { msgtype: "m.text", body: "hello" });
// first reply in a thread quotes the root...
assert.deepEqual(buildMessageBody("hello", { rootId: "$root:hs" })["m.relates_to"], {
	rel_type: "m.thread",
	event_id: "$root:hs",
	is_falling_back: true,
	"m.in_reply_to": { event_id: "$root:hs" },
});
// ...subsequent replies chain onto the previous reply (like Element does).
assert.deepEqual(buildMessageBody("hello", { rootId: "$root:hs", parentId: "$prev:hs" })["m.relates_to"], {
	rel_type: "m.thread",
	event_id: "$root:hs",
	is_falling_back: true,
	"m.in_reply_to": { event_id: "$prev:hs" },
});

// getBranch() order is leaf-first: newest assistant message wins.
const entries = [
	{ type: "message", message: { role: "user", content: [{ type: "text", text: "hi" }] } },
	{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "newest reply" }] } },
	{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "older reply" }] } },
];
assert.deepEqual(lastAssistantMessage(entries), { aborted: false });

// aborted turn: pi persists the newest assistant message with stopReason "aborted".
const aborted = lastAssistantMessage([
	{ type: "message", message: { role: "assistant", content: [], stopReason: "aborted" } },
	{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "older reply" }] } },
]);
assert.deepEqual(aborted, { aborted: true });

assert.equal(lastAssistantMessage([{ type: "message", message: { role: "user", content: [] } }]), undefined);

// duration formatting for the done message.
assert.equal(formatDuration(45_000), "45s");
assert.equal(formatDuration(192_000), "3m 12s");
assert.equal(formatDuration(3_723_000), "1h 2m 3s");
assert.equal(formatDuration(4_830_000), "1h 20m 30s"); // plan's example

// newest todo snapshot wins (getBranch() order is leaf-first); custom state entries beat toolResult details.
const todoBranch = [
	{ type: "custom", customType: "rpiv-todo-state", data: { tasks: [{ id: 2, subject: "newer", status: "pending" }], nextId: 3 } },
	{ type: "message", message: { role: "toolResult", toolName: "todo", details: { tasks: [{ id: 1, subject: "older", status: "completed" }], nextId: 2 } } },
];
assert.deepEqual(latestTodoState(todoBranch), { tasks: [{ id: 2, subject: "newer", status: "pending" }] });

// no state entry → fall back to the newest todo toolResult details.
assert.deepEqual(latestTodoState([todoBranch[1]]), { tasks: [{ id: 1, subject: "older", status: "completed" }] });

// corrupt snapshot skipped; older valid one kept.
assert.deepEqual(
	latestTodoState([
		{ type: "custom", customType: "rpiv-todo-state", data: { tasks: "corrupt" } },
		{ type: "custom", customType: "rpiv-todo-state", data: { tasks: [{ id: 1, subject: "kept", status: "in_progress" }] } },
	]),
	{ tasks: [{ id: 1, subject: "kept", status: "in_progress" }] },
);

// no todo state at all.
assert.equal(latestTodoState([{ type: "message", message: { role: "assistant", content: [] } }]), undefined);

// resume-anchor recovery: the newest persisted anchor event id wins (getBranch() is leaf-first).
assert.equal(findAnchorEventId([
	{ type: "custom", customType: "matrix-notify-lite-anchor", data: { event_id: "$newest:hs" } },
	{ type: "custom", customType: "matrix-notify-lite-anchor", data: { event_id: "$older:hs" } },
	{ type: "message", message: { role: "user", content: [] } },
]), "$newest:hs");

// corrupt anchor entry skipped; older valid one kept.
assert.equal(findAnchorEventId([
	{ type: "custom", customType: "matrix-notify-lite-anchor", data: { event_id: 42 } },
	{ type: "custom", customType: "matrix-notify-lite-anchor", data: { event_id: "$kept:hs" } },
]), "$kept:hs");

// no anchor persisted yet → undefined (fresh thread on first prompt).
assert.equal(findAnchorEventId([
	{ type: "custom", customType: "rpiv-todo-state", data: { tasks: [] } },
	{ type: "message", message: { role: "assistant", content: [] } },
]), undefined);

// repo label: "<repo name>/<branch>" inside a git worktree, plain dir name outside.
const plainDir = mkdtempSync(join(tmpdir(), "pilite-plain-"));
const repoDir = mkdtempSync(join(tmpdir(), "pilite-repo-"));
try {
	assert.equal(await repoLabel(plainDir), basename(plainDir));
	execFileSync("git", ["-C", repoDir, "init", "-q"]);
	execFileSync("git", ["-C", repoDir, "checkout", "-q", "-b", "feature-x"]);
	assert.equal(await repoLabel(repoDir), `${basename(repoDir)}/feature-x`);
} finally {
	rmSync(plainDir, { recursive: true, force: true });
	rmSync(repoDir, { recursive: true, force: true });
}

// toggle: per-session override wins, else config (default on).
assert.equal(isEnabled(undefined, undefined), true);
assert.equal(isEnabled(undefined, true), true);
assert.equal(isEnabled(undefined, false), false);
assert.equal(isEnabled(true, false), true);
assert.equal(isEnabled(false, true), false);

// room name: the user's (trimmed), or the neutral default when absent/blank.
assert.equal(effectiveRoomName({}), "pi-notify-lite");
assert.equal(effectiveRoomName({ roomName: "My Ops Room" }), "My Ops Room");
assert.equal(effectiveRoomName({ roomName: "   " }), "pi-notify-lite");

console.log("matrix-notify-lite tests passed (incl. repoLabel git check)");

// No-op default export in case pi's extension scanner picks this file up.
export default function () {}
