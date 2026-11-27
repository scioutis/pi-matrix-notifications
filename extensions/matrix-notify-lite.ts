/**
 * matrix-notify-lite — posts pi status to a configurable private room (no E2E).
 *
 * Dependency-free sibling of matrix-notify.ts: same events, same thread behavior, but
 * plaintext sends straight over CS API v3 HTTP — no Node sidecar, no Rust crypto binding,
 * no sqlite store. The room is NOT encrypted; messages are readable by everyone in it.
 *
 *  - first user prompt  → anchor post "🚀 <repo>/<branch>" (dir name outside git; top-level); everything else threads on it
 *  - resumed session    → reuse the session's existing anchor post (persisted in the session file); replies stay on the same Matrix thread
 *  - todo tool creates a fresh list → "Agent is going to:" + task subjects (thread post)
 *  - agent_settled      → "✅ Done!" + Time, or "❌ Failed: <unfinished todos>" when the list still has open tasks (thread post)
 *  - user aborts a run  → "✖️ Agent manually interrupted!" (separate thread post instead of the Done post)
 *  - ask_user tool call → "❓ Agent has a question!" (thread post); answer in the terminal
 *  - other blocking UI  → "⏳ Agent asks for permission!" (thread post)
 *  - /matrix-lite on|off [--global] → toggle posts, per-session or persistent
 *
 * Config:  ~/.pi/agent/extensions/matrix-notify-lite.json   (homeserver, user, password, dmUser, adminUser?, enabled)
 * Cache:   ~/.pi/agent/extensions/matrix-notify-lite.cache.json (access token + room id, 0600)
 */
import { execFile } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const home = process.env.HOME ?? "";
const CONFIG_PATH = join(home, ".pi", "agent", "extensions", "matrix-notify-lite.json");
const CACHE_PATH = join(home, ".pi", "agent", "extensions", "matrix-notify-lite.cache.json");

/** Custom session entry type that persists this session's Matrix thread anchor event id. */
const ANCHOR_CUSTOM_TYPE = "matrix-notify-lite-anchor";

export interface MatrixConfig {
	homeserver: string;
	user: string;
	password: string;
	dmUser: string;
	adminUser?: string; // optional; invited into the room and granted power level 100
	roomName?: string; // optional; name of the private room to reuse/create (default "pi-notify-lite")
	enabled?: boolean; // default true; false silences all posts
}

interface Cache {
	accessToken?: string;
	roomId?: string;
}

// ---------- pure helpers (checked by matrix-notify-lite.test.mts) ----------

export interface QuestionView {
	question: string;
	options: { label: string; description?: string }[];
	multiSelect: boolean;
}

/** m.room.message content; threads onto the session anchor when given (MSC1767 thread reply). */
export function buildMessageBody(text: string, thread?: { rootId: string; parentId?: string }): Record<string, unknown> {
	const body: Record<string, unknown> = { msgtype: "m.text", body: text };
	if (thread) {
		body["m.relates_to"] = {
			rel_type: "m.thread",
			event_id: thread.rootId,
			is_falling_back: true,
			"m.in_reply_to": { event_id: thread.parentId ?? thread.rootId },
		};
	}
	return body;
}

/** getBranch() is chronological (oldest first — pi walks leaf→root then reverses, verified in the 1.6.1 binary): the newest assistant reply is the LAST one. */
export function lastAssistantMessage(entries: unknown[]): { aborted: boolean } | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i] as any;
		if (e?.type !== "message" || e.message?.role !== "assistant") continue;
		return { aborted: e.message.stopReason === "aborted" };
	}
	return undefined;
}

/** Event id of this session's Matrix anchor post as persisted in the branch (getBranch() is chronological → scan from the end for the newest anchor). */
export function findAnchorEventId(entries: unknown[]): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i] as any;
		if (e?.type === "custom" && e.customType === ANCHOR_CUSTOM_TYPE) {
			const id = e.data?.event_id;
			if (typeof id === "string" && id) return id; // newest anchor wins
		}
	}
	return undefined;
}

/** 45s / 3m 12s / 1h 20m 30s */
export function formatDuration(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m ${s % 60}s`;
	return `${Math.floor(m / 60)}h ${m % 60}m ${s % 60}s`;
}

const pexecFile = promisify(execFile);

/** "<repo name>/<branch>" when cwd is inside a git worktree (detached HEAD → short SHA), else the dir name. */
export async function repoLabel(cwd: string): Promise<string> {
	try {
		const root = (await pexecFile("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 3000 })).stdout.trim();
		if (!root) return basename(cwd);
		let ref = "";
		try {
			ref = (await pexecFile("git", ["-C", cwd, "symbolic-ref", "--short", "HEAD"], { timeout: 3000 })).stdout.trim(); // unborn + normal branches
		} catch {
			try {
				ref = (await pexecFile("git", ["-C", cwd, "rev-parse", "--short", "HEAD"], { timeout: 3000 })).stdout.trim(); // detached HEAD → short SHA
			} catch {
				/* no resolvable ref → repo name only */
			}
		}
		return ref ? `${basename(root)}/${ref}` : basename(root);
	} catch {
		/* not a git repo (or git missing) → dir name */
	}
	return basename(cwd);
}

export interface TodoTaskView {
	id: number;
	subject: string;
	status: string;
}

/** rpiv-todo state snapshot as persisted in the branch ("rpiv-todo-state" custom entry / todo toolResult details).
 *  An empty task list is a valid snapshot: rpiv-todo's clear() persists tasks: []. */
function todoSnapshot(d: any): { tasks: TodoTaskView[] } | undefined {
	if (!d || typeof d !== "object" || !Array.isArray(d.tasks)) return undefined;
	const tasks = (d.tasks as any[])
		.filter((t) => t && typeof t.subject === "string" && typeof t.status === "string")
		.map((t) => ({ id: Number(t.id), subject: t.subject, status: t.status }));
	return { tasks };
}

/** Newest rpiv-todo snapshot in the branch. getBranch() is chronological (oldest first), so this is last-write-wins —
 *  the same walk as rpiv-todo's own state/replay.ts. "rpiv-todo-state" custom entries stay authoritative over todo toolResult details. */
export function latestTodoState(entries: unknown[]): { tasks: TodoTaskView[] } | undefined {
	let fromEntries: { tasks: TodoTaskView[] } | undefined;
	let fromResults: { tasks: TodoTaskView[] } | undefined;
	for (const entry of entries) {
		const e = entry as any;
		if (e?.type === "custom" && e.customType === "rpiv-todo-state") {
			const s = todoSnapshot(e.data);
			if (s) fromEntries = s;
			continue;
		}
		if (e?.type === "message" && e.message?.role === "toolResult" && e.message.toolName === "todo") {
			const s = todoSnapshot(e.message.details);
			if (s) fromResults = s;
		}
	}
	return fromEntries ?? fromResults;
}

/** effective toggle: per-session override wins, else config (default on). */
export function isEnabled(sessionEnabled: boolean | undefined, cfgEnabled?: boolean): boolean {
	return sessionEnabled ?? cfgEnabled !== false;
}

/** room name to reuse/create: the configured one (trimmed), or the neutral default when absent/blank. */
export function effectiveRoomName(cfg: { roomName?: string }): string {
	return cfg.roomName?.trim() || "pi-notify-lite";
}

// ---------- Matrix client (no deps, CS API v3) ----------

function loadConfig(): MatrixConfig {
	if (!existsSync(CONFIG_PATH)) throw new Error(`missing config at ${CONFIG_PATH}`);
	const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as MatrixConfig;
	for (const k of ["homeserver", "user", "password", "dmUser"] as const) {
		if (!cfg[k]) throw new Error(`config missing "${k}" in ${CONFIG_PATH}`);
	}
	return cfg;
}

function loadCache(): Cache {
	try {
		return existsSync(CACHE_PATH) ? (JSON.parse(readFileSync(CACHE_PATH, "utf8")) as Cache) : {};
	} catch {
		return {};
	}
}

let token: string | undefined;
let roomId: string | undefined;

function saveCache(): void {
	try {
		writeFileSync(CACHE_PATH, JSON.stringify({ accessToken: token, roomId }, null, "\t") + "\n");
		chmodSync(CACHE_PATH, 0o600);
	} catch {
		/* cache is best-effort */
	}
}

async function mcs(cfg: MatrixConfig, tok: string | undefined, method: string, path: string, body?: unknown): Promise<any> {
	const res = await fetch(`${cfg.homeserver.replace(/\/$/, "")}${path}`, {
		method,
		headers: {
			...(tok ? { authorization: `Bearer ${tok}` } : {}),
			...(body !== undefined ? { "content-type": "application/json" } : {}),
		},
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		const err: any = new Error(`matrix ${method} ${path} → HTTP ${res.status} ${text.slice(0, 200)}`);
		err.status = res.status;
		throw err;
	}
	return res.json();
}

let loginPromise: Promise<string> | null = null;

async function getToken(cfg: MatrixConfig): Promise<string> {
	if (token) return token;
	if (!loginPromise) {
		loginPromise = mcs(cfg, undefined, "POST", "/_matrix/client/v3/login", {
			type: "m.login.password",
			identifier: { type: "m.id.user", user: cfg.user },
			password: cfg.password,
		})
			.then((r) => {
				token = r.access_token;
				saveCache();
				return token as string;
			})
			.finally(() => {
				loginPromise = null;
			});
	}
	return loginPromise;
}

/** Token-authenticated call; re-login once on 401. */
async function withToken<T>(cfg: MatrixConfig, fn: (tok: string) => Promise<T>): Promise<T> {
	try {
		return await fn(await getToken(cfg));
	} catch (e) {
		if ((e as any)?.status === 401) {
			token = undefined;
			return fn(await getToken(cfg));
		}
		throw e;
	}
}

/** Reuse an existing room named effectiveRoomName(cfg), else create a private (invite-only) one.
 *  Name-based lookup on purpose: the membership scan matrix-notify.ts uses would find an old
 *  E2E-encrypted room whose plaintext posts are hidden by clients. */
async function getRoomId(cfg: MatrixConfig): Promise<string> {
	const joined = await withToken(cfg, (t) => mcs(cfg, t, "GET", "/_matrix/client/v3/joined_rooms"));
	if (roomId && !(joined.joined_rooms ?? []).includes(roomId)) roomId = undefined; // cached room gone → re-resolve
	if (roomId) return roomId;
	for (const id of joined.joined_rooms ?? []) {
		try {
			const m = await withToken(cfg, (t) =>
				mcs(cfg, t, "GET", `/_matrix/client/v3/rooms/${encodeURIComponent(id)}/state/m.room.name`),
			);
			if (m?.name === effectiveRoomName(cfg)) {
				roomId = id;
				saveCache();
				return id;
			}
		} catch {
			/* keep looking */
		}
	}
	const invite = [cfg.dmUser];
	if (cfg.adminUser && cfg.adminUser !== cfg.user) invite.push(cfg.adminUser);
	const created = await withToken(cfg, (t) =>
		mcs(cfg, t, "POST", "/_matrix/client/v3/createRoom", {
			is_direct: true,
			preset: "private_chat", // secure: invite-only join rule, not in the public directory
			// ponytail: same conduwuit power_levels bug as matrix-notify.ts — default room v12
			// leaves the creator out, so v11 grants PL 100 and the admin state below can be set.
			room_version: "11",
			invite,
			name: effectiveRoomName(cfg),
		}),
	);
	roomId = created.room_id;
	saveCache();
	if (cfg.adminUser && cfg.adminUser !== cfg.user) {
		// best-effort post-create state (we hold PL 100 as creator on v11): make the invited admin a room admin too
		await withToken(cfg, (t) =>
			mcs(
				cfg,
				t,
				"PUT",
				`/_matrix/client/v3/rooms/${encodeURIComponent(roomId as string)}/state/m.room.power_levels`,
				{ users: { [cfg.user]: 100, [cfg.adminUser]: 100 }, users_default: 0 },
			),
		).catch(() => {});
	}
	return roomId;
}

/** Plaintext send straight over the CS API (no sidecar, no crypto store to serialize on). */
async function sendText(cfg: MatrixConfig, text: string, threadRootId?: string): Promise<string> {
	const rid = await getRoomId(cfg);
	const content = buildMessageBody(text, threadRootId ? { rootId: threadRootId } : undefined);
	const txn = `pilite-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const r = await withToken(cfg, (t) =>
		mcs(cfg, t, "PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(rid)}/send/m.room.message/${txn}`, content),
	);
	return r.event_id as string;
}

// ---------- question flow ----------

/** this session's thread anchor event id; every post threads on it (no reply chaining) */
let threadRootId: string | undefined;
/** true while an ask_user prompt is open; suppresses duplicate posts and the generic ⏳ notice */
let questionFlowActive = false;

let errorNotified = false;

/** UI notify that never throws — throwing from a fire-and-forget .catch() callback becomes an unhandled rejection (fatal in Bun). */
function safeNotify(ctx: any, msg: string, type?: "info" | "error"): void {
	try {
		ctx?.ui?.notify?.(msg, type);
	} catch {
		/* UI may already be gone; the post itself failed, nothing more to do */
	}
}

function logError(e: unknown, ctx?: any): void {
	try {
		const msg = e instanceof Error ? e.message : String(e);
		console.error(`[matrix-notify-lite] ${msg}`);
		if (!errorNotified) {
			errorNotified = true;
			safeNotify(ctx, `matrix-notify-lite: ${msg.slice(0, 120)}`, "error");
		}
	} catch {
		/* logError must never throw — it runs inside .catch() callbacks */
	}
}

// ---------- extension ----------

export default function (pi: ExtensionAPI) {
	let cfg: MatrixConfig;
	try {
		cfg = loadConfig();
	} catch (e) {
		console.error(`[matrix-notify-lite] ${e instanceof Error ? e.message : e}`);
		return; // disabled until config exists
	}
	const cache = loadCache();
	token = cache.accessToken;
	roomId = cache.roomId;

	let lastCtx: any; // pi.events handlers don't receive a context
	let lastUserInputAt: number | undefined; // user message_start → agent_settled elapsed
	let sessionEnabled: boolean | undefined; // /matrix-lite on|off override, this session only

	// Single gate for all posts: per-session override, else config "enabled" (default on).
	const post = (text: string, rootId?: string): Promise<string> =>
		isEnabled(sessionEnabled, cfg.enabled) ? sendText(cfg, text, rootId) : Promise.resolve("");

	// Reset per-session state; the anchor post waits for the first prompt.
	// On resume, recover the session's existing Matrix thread instead of starting a fresh one.
	pi.on("session_start", (event, ctx) => {
		lastCtx = ctx;
		lastUserInputAt = undefined;
		sessionEnabled = undefined; // per-session override doesn't survive /new
		if (event.reason === "resume") {
			let branch: unknown[] = [];
			try {
				branch = (ctx.sessionManager as any).getBranch?.() ?? [];
			} catch {
				/* branch read failed → fall back to a fresh thread below */
			}
			threadRootId = findAnchorEventId(branch); // undefined if no anchor was persisted yet
		} else {
			threadRootId = undefined; // fresh thread per session (module state survives /new)
		}
	});

	// --- ask-question flow --------------------------------------------------
	const postQuestion = (questions: QuestionView[], ctx: any) => {
		if (!questions.length || questionFlowActive) return; // one questionnaire at a time
		questionFlowActive = true;
		post("❓ Agent has a question!", threadRootId).catch((e) => {
			logError(e, ctx);
			questionFlowActive = false;
		});
	};

	// @juicesharp/rpiv-ask-user-question: structured payload on the shared bus,
	// fired before the TUI overlay opens; blocked{active:false} = prompt closed.
	pi.events.on("rpiv:ask-user:prompt", (payload: any) => {
		// sync bus handler: must never throw into the emitter
		const rawQuestions = Array.isArray(payload?.questions) ? payload.questions : [];
		const questions: QuestionView[] = rawQuestions
			.map((q: any) => ({
				question: String(q?.question ?? "").trim(),
				multiSelect: !!q?.multiSelect,
				options: (Array.isArray(q?.options) ? q.options : []).map((o: any) => ({
					label: String(o?.label ?? ""),
					description: o?.description ? String(o.description) : undefined,
				})),
			}))
			.filter((q: QuestionView) => q.question);
		postQuestion(questions, lastCtx);
	});

	const onTerminalResolved = () => {
		if (!questionFlowActive) return;
		questionFlowActive = false;
		post("✅ answered in terminal", threadRootId).catch((e) => logError(e));
	};

	pi.events.on("rpiv:ask-user:blocked", (p: any) => {
		if (p && p.active === false) onTerminalResolved();
	});

	// Fallback for the older pi-ask-user package (tool name "ask_user").
	pi.on("tool_call", async (event, ctx) => {
		lastCtx = ctx;
		if (event.toolName === "todo") return onTodoCreate(event.input as any, ctx);
		if (event.toolName !== "ask_user") return;
		const input = event.input as any;
		const question = typeof input?.question === "string" ? input.question.trim() : "";
		if (!question || questionFlowActive) return;
		const options: QuestionView["options"] = (Array.isArray(input?.options) ? input.options : [])
			.map((o: any) => (typeof o === "string" ? { label: o } : { label: String(o?.title ?? o?.label ?? ""), description: o?.description }))
			.filter((o: QuestionView["options"][number]) => o.label);
		postQuestion([{ question, options, multiSelect: !!input?.allowMultiple }], ctx);
	});

	// Fresh todo list → announce the plan on the thread. Additions to an existing list stay quiet.
	const onTodoCreate = async (input: any, ctx: any) => {
		try {
			if (input?.action !== "create") return;
			const subjects = (Array.isArray(input.tasks) ? input.tasks : typeof input.subject === "string" ? [input] : [])
				.map((t: any) => String(t?.subject ?? "").trim())
				.filter(Boolean);
			if (!subjects.length) return;
			let branch: unknown[] = [];
			try {
				branch = (ctx.sessionManager as any)?.getBranch?.() ?? [];
			} catch {
				/* announce anyway — better a duplicate than silence */
			}
			const prior = latestTodoState(branch);
			if (prior?.tasks.some((t) => t.status !== "deleted")) return; // list already exists
			post(`Agent is going to:\n${subjects.map((s, i) => `${i + 1}. ${s}`).join("\n")}`, threadRootId).catch((e) => logError(e, ctx));
		} catch (e) {
			logError(e, ctx); // never throw — a throwing tool_call handler blocks the todo tool
		}
	};

	// User prompt: clock start; first one of the session also posts the anchor.
	pi.on("message_start", async (event: any, ctx) => {
		if (event?.message?.role !== "user") return;
		lastUserInputAt = Date.now();
		if (!threadRootId) {
			try {
				const id = await post(`🚀 ${await repoLabel(ctx.cwd)}`);
				if (id) {
					threadRootId = id;
					// Persist the anchor so a later `resume` can keep replying on this session's thread.
					try {
						(ctx.sessionManager as any).appendCustomEntry?.(ANCHOR_CUSTOM_TYPE, { event_id: id });
					} catch {
						/* best-effort — a future resume just won't reuse the thread */
					}
				}
			} catch (e) {
				logError(e, ctx);
			}
		}
	});

	pi.on("agent_settled", async (_event, ctx) => {
		lastCtx = ctx;
		try {
			let entries: unknown[] = [];
			try {
				entries = (ctx.sessionManager as any).getBranch?.() ?? [];
			} catch {
				/* branch read failed → no aborted check, no todo check */
			}
			const last = lastAssistantMessage(entries);
			if (last?.aborted) {
				await post("✖️ Agent manually interrupted!", threadRootId);
				return;
			}
			const unfinished = latestTodoState(entries)?.tasks.filter((t) => t.status === "pending" || t.status === "in_progress") ?? [];
			if (unfinished.length) {
				await post(`❌ Failed: ${unfinished.map((t) => `${t.id}. ${t.subject}`).join("; ")}`, threadRootId);
				return;
			}
			const lines = ["✅ Done!"];
			if (lastUserInputAt !== undefined) lines.push(`Time: ${formatDuration(Date.now() - lastUserInputAt)}`);
			await post(lines.join("\n"), threadRootId);
		} catch (e) {
			logError(e, ctx);
		}
	});

	pi.on("ui_prompt_start", async (_event, ctx) => {
		lastCtx = ctx;
		if (questionFlowActive) return; // ask_user question already posted
		try {
			await post("⏳ Agent asks for permission!", threadRootId);
		} catch (e) {
			logError(e, ctx);
		}
	});

	// Older pi-ask-user broadcasts on the shared bus when the terminal prompt resolves.
	pi.events.on("ask:answered", onTerminalResolved);
	pi.events.on("ask:cancelled", () => {
		if (!questionFlowActive) return;
		questionFlowActive = false;
		post("✖️ cancelled in terminal", threadRootId).catch((e) => logError(e));
	});

	pi.on("session_shutdown", () => {
		questionFlowActive = false;
		threadRootId = undefined;
		lastUserInputAt = undefined;
		sessionEnabled = undefined;
	});

	pi.registerCommand("matrix-lite", {
		description: "Toggle matrix-notify-lite posts: /matrix-lite on|off [--global] (no args = status)",
		handler: async (args, ctx) => {
			const a = String(args ?? "").trim().toLowerCase();
			const say = (msg: string) => ctx.ui?.notify?.(`matrix-notify-lite: ${msg}`, "info");
			if (!a) {
				const src = sessionEnabled !== undefined ? "session override" : "config";
				say(`${isEnabled(sessionEnabled, cfg.enabled) ? "on" : "off"} (${src})`);
				return;
			}
			const wantOn = a.includes("on");
			if (!wantOn && !a.includes("off")) {
				say("usage: /matrix-lite on|off [--global]");
				return;
			}
			const global = a.includes("--global") || a.includes("-g");
			sessionEnabled = wantOn;
			if (global) {
				try {
					const c = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
					c.enabled = wantOn;
					writeFileSync(CONFIG_PATH, JSON.stringify(c, null, "\t") + "\n");
					cfg.enabled = wantOn; // apply without reload
				} catch (e) {
					say(`${wantOn ? "on" : "off"} for this session, but config write failed: ${(e as Error).message}`);
					return;
				}
			}
			say(`${wantOn ? "on" : "off"}${global ? " (global)" : " (this session)"}`);
		},
	});

	pi.registerCommand("matrix-lite-test", {
		description: "Post a test message to the Matrix Lite DM (matrix-notify-lite)",
		handler: async (_args, ctx) => {
			try {
				await post(`🔔 matrix-notify-lite test — ${basename(ctx.cwd)} — ${new Date().toLocaleString()}`);
				safeNotify(ctx, "matrix-notify-lite: test message sent", "info");
			} catch (e) {
				logError(e, ctx);
				safeNotify(ctx, `matrix-notify-lite failed: ${(e as Error).message?.slice(0, 120)}`, "error");
			}
		},
	});
}
