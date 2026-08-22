/**
 * Springcomp pi-subagents extension.
 *
 * Heavily inspired by amosblomqvist/pi-subagents.
 *
 * Key differences:
 * - Agents loaded from workspace/user defaults or agents.paths in Pi settings
 * - No hard-coded extension paths — assumes tools are globally registered
 *   Child pi processes inherit all registered extensions; --tools allowlist
 *   controls what the LLM actually sees.
 * - ctrl+o expand/collapse supported via renderCall / renderResult context.expanded
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	getMarkdownTheme,
	parseFrontmatter,
	truncateHead,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";

// ── Types ──────────────────────────────────────────────────────────────

export interface AgentConfig {
	name: string;
	description: string;
	tools: string[];
	model?: string;
	thinking?: string;
	systemPrompt: string;
	filePath: string;
	/**
	 * If this agent carries the `subagent` tool, restrict which agents it may spawn.
	 * Propagated via PI_SUBAGENT_ALLOWED env to the child pi process.
	 */
	subagentAgents?: string[];
}

interface ToolEvent {
	tool: string;
	args: string;
	toolCallId?: string;
	status: "running" | "done";
	children?: AgentResult[];
}

interface AgentProgress {
	agent: string;
	status: "pending" | "running" | "completed" | "failed";
	task: string;
	recentTools: ToolEvent[];
	toolCount: number;
	tokens: number;
	durationMs: number;
	lastMessage: string;
	error?: string;
}

interface AgentResult {
	agent: string;
	task: string;
	output: string;
	exitCode: number;
	progress: AgentProgress;
	model?: string;
	contextWindow?: number;
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; turns: number };
}

interface Details {
	results: AgentResult[];
}

// ── Config ─────────────────────────────────────────────────────────────

interface ExtensionConfig {
	maxConcurrency?: number;
}

const PI_AGENT_DIR = path.join(os.homedir(), ".pi", "agent");
const USER_SETTINGS_PATH = path.join(PI_AGENT_DIR, "settings.json");
const EXT_DIR = path.dirname(new URL(import.meta.url).pathname);
const CONFIG_PATH = path.join(EXT_DIR, "config.json");
const DEFAULT_MAX_CONCURRENCY = 4;

/** Built-in pi tools that work without any extension. */
const BUILTIN_TOOLS = new Set(["read", "write", "edit", "bash", "grep", "find", "ls"]);

function loadConfig(): ExtensionConfig {
	try {
		if (fs.existsSync(CONFIG_PATH)) {
			return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8")) as ExtensionConfig;
		}
	} catch {}
	return {};
}

// ── Agent Registry ─────────────────────────────────────────────────────

let agents: AgentConfig[] = [];

const SUBAGENT_ALLOWLIST: string[] | undefined = (() => {
	const raw = process.env["PI_SUBAGENT_ALLOWED"];
	if (!raw) return undefined;
	const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
	return list.length > 0 ? list : undefined;
})();

export function registerAgent(config: AgentConfig): void {
	if (SUBAGENT_ALLOWLIST && !SUBAGENT_ALLOWLIST.includes(config.name)) return;
	if (agents.find((a) => a.name === config.name)) {
		throw new Error(`Agent already registered: ${config.name}`);
	}
	agents.push(config);
}

export function unregisterAgent(name: string): void {
	agents = agents.filter((a) => a.name !== name);
}

// Global bridge for other jiti-loaded extensions.
(globalThis as any).__pi_subagents = { registerAgent, unregisterAgent };

function configuredAgentPaths(workspaceRoot: string): string[] {
	try {
		const settings = JSON.parse(fs.readFileSync(USER_SETTINGS_PATH, "utf-8")) as {
			agents?: { paths?: unknown };
		};
		if (settings.agents && Array.isArray(settings.agents.paths)) {
			return settings.agents.paths.filter((entry): entry is string => typeof entry === "string");
		}
	} catch {}

	return [path.join(workspaceRoot, ".pi", "agents"), path.join(PI_AGENT_DIR, "agents")];
}

function resolveAgentPath(agentPath: string, workspaceRoot: string): string {
	if (agentPath === "~") return os.homedir();
	if (agentPath.startsWith("~/") || agentPath.startsWith("~\\")) {
		return path.join(os.homedir(), agentPath.slice(2));
	}
	return path.isAbsolute(agentPath) ? agentPath : path.resolve(workspaceRoot, agentPath);
}

export function loadAgents(workspaceRoot = process.cwd()): AgentConfig[] {
	const loaded: AgentConfig[] = [];
	const names = new Set<string>();

	for (const configuredPath of configuredAgentPaths(workspaceRoot)) {
		const agentDir = resolveAgentPath(configuredPath, workspaceRoot);
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(agentDir, { withFileTypes: true });
		} catch {
			continue;
		}

		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
			const filePath = path.join(agentDir, entry.name);
			let content: string;
			try {
				content = fs.readFileSync(filePath, "utf-8");
				const { frontmatter, body } = parseFrontmatter<Record<string, string>>(content);
				const name = frontmatter["name"];
				if (!name || names.has(name)) continue;
				const tools = (frontmatter["tools"] || "")
					.split(",")
					.map((t) => t.trim())
					.filter(Boolean);
				const rawSub = frontmatter["subagent_agents"];
				const subagentAgents = rawSub
					? rawSub.split(",").map((t) => t.trim()).filter(Boolean)
					: undefined;
				loaded.push({
					name,
					description: frontmatter["description"] || "",
					tools,
					...(frontmatter["model"] ? { model: frontmatter["model"] } : {}),
					...(frontmatter["thinking"] ? { thinking: frontmatter["thinking"] } : {}),
					systemPrompt: body,
					filePath,
					...(subagentAgents ? { subagentAgents } : {}),
				});
				names.add(name);
			} catch {}
		}
	}
	return loaded;
}

// ── Pi Binary Resolution ──────────────────────────────────────────────

function resolvePiBinary(): { command: string; baseArgs: string[] } {
	const entry = process.argv[1];
	if (entry) {
		try {
			const realEntry = fs.realpathSync(entry);
			if (/\.(?:mjs|cjs|js)$/i.test(realEntry)) {
				return { command: process.execPath, baseArgs: [realEntry] };
			}
		} catch {}
	}
	return { command: "pi", baseArgs: [] };
}

// ── Formatting Utilities ──────────────────────────────────────────────

export function formatTokens(n: number): string {
	return n < 1000 ? String(n) : n < 10000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
}

export function formatDuration(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
	return `${Math.floor(ms / 60000)}m${Math.floor((ms % 60000) / 1000)}s`;
}

export function formatContextUsage(tokens: number, contextWindow: number | undefined): string {
	if (!contextWindow) return `${formatTokens(tokens)} ctx`;
	const pct = (tokens / contextWindow) * 100;
	const maxStr = contextWindow >= 1_000_000
		? `${(contextWindow / 1_000_000).toFixed(1)}M`
		: `${Math.round(contextWindow / 1000)}k`;
	return `${pct.toFixed(1)}%/${maxStr}`;
}

export function extractToolArgsPreview(args: Record<string, unknown>): string {
	const cap = (s: string) => (s.length > 4000 ? s.slice(0, 4000) + "…" : s);
	const flat = (s: string) => s.replace(/\s+/g, " ").trim();
	if (args["command"]) return cap(flat(String(args["command"])));
	if (args["path"]) return cap(flat(String(args["path"])));
	if (args["query"]) return `"${cap(flat(String(args["query"])))}"`;
	if (args["url"]) return cap(flat(String(args["url"])));
	if (args["pattern"]) return cap(flat(String(args["pattern"])));
	if (args["agent"]) return flat(String(args["agent"]));
	if (Array.isArray(args["tasks"])) {
		const names = (args["tasks"] as Array<{ agent?: string }>)
			.map((t) => t?.agent || "?")
			.join(", ");
		return `parallel(${names})`;
	}
	return cap(flat(JSON.stringify(args)));
}

function truncLine(text: string, maxWidth: number): string {
	if (text.includes("\n") || text.includes("\r")) {
		text = text.replace(/\r?\n/g, "↵ ");
	}
	if (visibleWidth(text) <= maxWidth) return text;
	let result = "";
	let width = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (ch === "\x1b") {
			const match = text.slice(i).match(/^\x1b\[[0-9;]*m/);
			if (match) {
				result += match[0];
				i += match[0].length - 1;
				continue;
			}
		}
		if (width >= maxWidth - 1) return result + "…";
		result += ch;
		width++;
	}
	return result;
}

function extractTextFromContent(content: unknown): string {
	if (!content) return "";
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return (content as Array<{ type: string; text?: string }>)
			.filter((c) => c.type === "text")
			.map((c) => c.text ?? "")
			.join("\n");
	}
	return "";
}

// ── Throttle ──────────────────────────────────────────────────────────

function throttle<T extends (...args: any[]) => void>(fn: T, ms: number): T {
	let lastCall = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	return ((...args: any[]) => {
		const now = Date.now();
		const remaining = ms - (now - lastCall);
		if (remaining <= 0) {
			lastCall = now;
			if (timer) { clearTimeout(timer); timer = undefined; }
			fn(...args);
		} else if (!timer) {
			timer = setTimeout(() => {
				lastCall = Date.now();
				timer = undefined;
				fn(...args);
			}, remaining);
		}
	}) as T;
}

// ── Semaphore ─────────────────────────────────────────────────────────

export class Semaphore {
	private inFlight = 0;
	private readonly waiters: Array<() => void> = [];
	constructor(private readonly max: number) {}
	async run<T>(fn: () => Promise<T>): Promise<T> {
		if (this.inFlight >= this.max) {
			await new Promise<void>((r) => this.waiters.push(r));
		}
		this.inFlight++;
		try {
			return await fn();
		} finally {
			this.inFlight--;
			const next = this.waiters.shift();
			if (next) next();
		}
	}
}

// ── Build Child Pi Args ───────────────────────────────────────────────

/**
 * Builds the argument list for a child pi process.
 *
 * Strategy: do NOT pass --no-extensions so the child inherits all globally
 * registered extensions (web_search, web_fetch, safe_bash, etc.) without
 * needing hard-coded paths. --tools restricts what the LLM can actually call.
 * Built-in tools work natively. Extension tools are discovered via the child's
 * own extension load path.
 */
async function buildPiArgs(
	agent: AgentConfig,
	task: string,
	inherited: { model?: string; thinking?: string } = {},
): Promise<{ args: string[]; tempDir: string; childEnv: NodeJS.ProcessEnv | undefined }> {
	const piBin = resolvePiBinary();
	const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-sub-"));

	const promptPath = path.join(tempDir, `${agent.name}.md`);
	await withFileMutationQueue(promptPath, async () => {
		await fs.promises.writeFile(promptPath, agent.systemPrompt, { encoding: "utf-8", mode: 0o600 });
	});

	const args = [...piBin.baseArgs, "--mode", "json", "-p", "--no-session", "--no-skills"];

	// Tools allowlist: builtin + extension tools combined.
	// --no-extensions is intentionally omitted — let child inherit global extensions.
	const allowlist: string[] = agent.tools.filter((t) => t.length > 0);

	if (allowlist.length > 0) {
		args.push("--tools", allowlist.join(","));
	} else {
		args.push("--no-tools");
	}

	const model = agent.model ?? inherited.model ?? "anthropic/claude-sonnet-4-6";
	const thinking = agent.thinking ?? inherited.thinking ?? "medium";
	args.push("--models", model);
	args.push("--thinking", thinking);
	args.push("--append-system-prompt", promptPath);

	// Large tasks written to file.
	const TASK_LIMIT = 8000;
	if (task.length > TASK_LIMIT) {
		const taskPath = path.join(tempDir, "task.md");
		await withFileMutationQueue(taskPath, async () => {
			await fs.promises.writeFile(taskPath, `Task: ${task}`, { encoding: "utf-8", mode: 0o600 });
		});
		args.push(`@${taskPath}`);
	} else {
		args.push(`Task: ${task}`);
	}

	// Propagate subagent allowlist env if agent may spawn children.
	let childEnv: NodeJS.ProcessEnv | undefined;
	if (agent.tools.includes("subagent") && agent.subagentAgents && agent.subagentAgents.length > 0) {
		childEnv = { ...process.env, PI_SUBAGENT_ALLOWED: agent.subagentAgents.join(",") };
	}

	return { args: [piBin.command, ...args], tempDir, childEnv };
}

// ── Run Subagent ──────────────────────────────────────────────────────

async function runSubagent(
	agent: AgentConfig,
	task: string,
	cwd: string,
	signal: AbortSignal | undefined,
	onUpdate?: (progress: AgentProgress, usage: AgentResult["usage"]) => void,
	inherited: { model?: string; thinking?: string } = {},
): Promise<AgentResult> {
	const { args, tempDir, childEnv } = await buildPiArgs(agent, task, inherited);
	const command = args[0]!;
	const spawnArgs = args.slice(1);

	const result: AgentResult = {
		agent: agent.name,
		task,
		output: "",
		exitCode: 0,
		model: agent.model,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
		progress: {
			agent: agent.name,
			status: "running",
			task,
			recentTools: [],
			toolCount: 0,
			tokens: 0,
			durationMs: 0,
			lastMessage: "",
		},
	};

	const startTime = Date.now();
	const progress = result.progress;

	const fireUpdate = throttle(() => {
		progress.durationMs = Date.now() - startTime;
		onUpdate?.(progress, result.usage);
	}, 150);

	const exitCode = await new Promise<number>((resolve) => {
		const proc = spawn(command, spawnArgs, {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			...(childEnv ? { env: childEnv } : {}),
		});

		let buf = "";
		let stderrBuf = "";

		const processLine = (line: string) => {
			if (!line.trim()) return;
			try {
				const evt = JSON.parse(line) as any;
				progress.durationMs = Date.now() - startTime;

				if (evt.type === "tool_execution_start") {
					progress.toolCount++;
					progress.recentTools.push({
						tool: evt.toolName,
						args: extractToolArgsPreview((evt.args || {}) as Record<string, unknown>),
						toolCallId: evt.toolCallId,
						status: "running",
					});
					fireUpdate();
				}

				if (evt.type === "tool_execution_update") {
					const partial = evt.partialResult as { details?: { results?: unknown } } | undefined;
					const nested = partial?.details?.results;
					if (evt.toolName === "subagent" && Array.isArray(nested) && evt.toolCallId) {
						const hit = progress.recentTools.find((t) => t.toolCallId === evt.toolCallId);
						if (hit) {
							hit.children = nested as AgentResult[];
							fireUpdate();
						}
					}
				}

				if (evt.type === "tool_execution_end") {
					const hit = evt.toolCallId
						? progress.recentTools.find((t) => t.toolCallId === evt.toolCallId)
						: undefined;
					if (hit) {
						hit.status = "done";
						const finalResult = evt.result as { details?: { results?: unknown } } | undefined;
						const finalChildren = finalResult?.details?.results;
						if (evt.toolName === "subagent" && Array.isArray(finalChildren)) {
							hit.children = finalChildren as AgentResult[];
						}
					}
					fireUpdate();
				}

				if (evt.type === "tool_result_end") {
					fireUpdate();
				}

				if (evt.type === "message_end" && evt.message) {
					if (evt.message.role === "assistant") {
						result.usage.turns++;
						const u = evt.message.usage;
						if (u) {
							result.usage.input += u.input || 0;
							result.usage.output += u.output || 0;
							result.usage.cacheRead += u.cacheRead || 0;
							result.usage.cacheWrite += u.cacheWrite || 0;
							result.usage.cost += u.cost?.total || 0;
							progress.tokens =
								(u as { totalTokens?: number }).totalTokens ||
								(u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
						}
						if (evt.message.model) result.model = evt.message.model;
						if (evt.message.errorMessage) progress.error = evt.message.errorMessage;

						const text = extractTextFromContent(evt.message.content);
						if (text) {
							result.output = text;
							const proseLines: string[] = [];
							let inCodeBlock = false;
							for (const line of text.split("\n")) {
								if (line.trimStart().startsWith("```")) {
									inCodeBlock = !inCodeBlock;
									continue;
								}
								if (!inCodeBlock && line.trim()) proseLines.push(line.trim());
							}
							if (proseLines.length > 0) {
								progress.lastMessage = proseLines.slice(0, 3).join(" ");
							}
						}
					}
					fireUpdate();
				}
			} catch {
				// Non-JSON lines expected
			}
		};

		proc.stdout!.on("data", (d: Buffer) => {
			buf += d.toString();
			const lines = buf.split("\n");
			buf = lines.pop() || "";
			lines.forEach(processLine);
		});

		proc.stderr!.on("data", (d: Buffer) => {
			stderrBuf += d.toString();
		});

		proc.on("close", (code) => {
			if (buf.trim()) processLine(buf);
			if (code !== 0 && stderrBuf.trim() && !progress.error) {
				progress.error = stderrBuf.trim();
			}
			resolve(code ?? 1);
		});

		proc.on("error", () => resolve(1));

		if (signal) {
			const kill = () => {
				proc.kill("SIGTERM");
				setTimeout(() => !proc.killed && proc.kill("SIGKILL"), 3000);
			};
			if (signal.aborted) kill();
			else signal.addEventListener("abort", kill, { once: true });
		}
	});

	try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}

	result.exitCode = exitCode;
	progress.status = exitCode === 0 && !progress.error ? "completed" : "failed";
	progress.durationMs = Date.now() - startTime;
	if (progress.error) result.output = result.output || `Error: ${progress.error}`;

	if (result.output.length > DEFAULT_MAX_BYTES) {
		const trunc = truncateHead(result.output, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
		result.output = trunc.content;
		if (trunc.truncated) result.output += "\n\n[Output truncated]";
	}

	return result;
}

// ── Rendering ─────────────────────────────────────────────────────────

type Theme = ExtensionContext["ui"]["theme"];

function getTermWidth(): number {
	return process.stdout.columns || 120;
}

function renderAgentProgress(
	r: AgentResult,
	theme: Theme,
	expanded: boolean,
	w: number,
	depth: number = 0,
): Container {
	const c = new Container();
	const prog = r.progress;
	const isRunning = prog.status === "running";
	const isPending = prog.status === "pending";
	const nested = depth > 0;

	const indent = nested ? "  ".repeat(depth) : "";
	const innerW = Math.max(20, w - indent.length);

	const addLine = (content: string) => {
		if (expanded) {
			c.addChild(new Text(indent + content, 0, 0));
		} else {
			c.addChild(new Text(indent + truncLine(content, innerW), 0, 0));
		}
	};

	// Header: status icon + agent name + stats
	const icon = isRunning
		? theme.fg("warning", "⟳")
		: isPending
			? theme.fg("dim", "○")
			: r.exitCode === 0
				? theme.fg("success", "✓")
				: theme.fg("error", "✗");
	const stats = `${prog.toolCount} tools · ${formatDuration(prog.durationMs)}`;
	const modelStr = r.model ? theme.fg("dim", ` (${r.model})`) : "";
	addLine(`${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${modelStr} — ${theme.fg("dim", stats)}`);

	// Tool log
	for (const t of prog.recentTools) {
		const body = t.args ? `${t.tool}: ${t.args}` : t.tool;
		if (t.status === "running") {
			addLine(theme.fg("warning", `▸ ${body}`));
		} else {
			addLine(theme.fg("muted", `  ${body}`));
		}
		// Inline nested subagent children
		if (t.children && t.children.length > 0) {
			for (const child of t.children) {
				c.addChild(renderAgentProgress(child, theme, expanded, w, depth + 1));
			}
		}
	}

	// Latest prose message
	if (prog.lastMessage) {
		if (!nested) c.addChild(new Spacer(1));
		addLine(theme.fg("text", prog.lastMessage));
	}

	// Full output (expanded, depth 0, completed)
	if (!nested && !isRunning && r.output && expanded) {
		c.addChild(new Spacer(1));
		const mdTheme = getMarkdownTheme();
		c.addChild(new Markdown(r.output, 0, 0, mdTheme));
	}

	// Usage line
	if (!nested) c.addChild(new Spacer(1));
	const usageParts: string[] = [];
	if (r.usage.input) usageParts.push(theme.fg("dim", `↑${formatTokens(r.usage.input)}`));
	if (r.usage.output) usageParts.push(theme.fg("dim", `↓${formatTokens(r.usage.output)}`));
	if (r.usage.cacheRead) usageParts.push(theme.fg("dim", `R${formatTokens(r.usage.cacheRead)}`));
	if (r.usage.cacheWrite) usageParts.push(theme.fg("dim", `W${formatTokens(r.usage.cacheWrite)}`));
	if (r.usage.cost) usageParts.push(theme.fg("dim", `$${r.usage.cost.toFixed(3)}`));
	if (prog.tokens > 0) {
		const ctxStr = formatContextUsage(prog.tokens, r.contextWindow);
		const pct = r.contextWindow ? (prog.tokens / r.contextWindow) * 100 : 0;
		const coloredCtx = pct > 90
			? theme.fg("error", ctxStr)
			: pct > 70
				? theme.fg("warning", ctxStr)
				: theme.fg("dim", ctxStr);
		usageParts.push(coloredCtx);
	}
	if (usageParts.length) addLine(usageParts.join(" "));

	// Error
	if (prog.error) addLine(theme.fg("error", `Error: ${prog.error}`));

	return c;
}

// ── Extension Entry Point ─────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	const config = loadConfig();
	const semaphore = new Semaphore(config.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
	agents = loadAgents(process.cwd());

	// Filter registry if spawned as a restricted child.
	if (SUBAGENT_ALLOWLIST) {
		agents = agents.filter((a) => SUBAGENT_ALLOWLIST!.includes(a.name));
	}

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Run a subagent to complete a task.",
			"Available agents:",
			...agents.map((a) => `  - ${a.name}: ${a.description}`),
			"",
			"Subagents have NO context from the current conversation — include all necessary context in the task description.",
		].join("\n"),
		promptSnippet: "Run subagents for delegated tasks",
		promptGuidelines: [
			"Parallel tool calls are your primary parallelism mechanism. Don't use subagents to parallelize simple I/O.",
			"Use subagent to delegate reasoning and decisions: codebase exploration (scout), web research (researcher), isolated code changes (worker).",
			"For multiple independent subagent tasks, emit multiple `subagent` calls in the same turn — they run in parallel.",
			"Subagents have NO context — include ALL necessary context in the task description.",
		],
		parameters: Type.Object({
			agent: Type.String({ description: "Name of the agent to invoke" }),
			task: Type.String({ description: "Full task description including all necessary context" }),
			cwd: Type.Optional(Type.String({ description: "Working directory override for the agent process" })),
		}),

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const cwd = params.cwd ?? ctx.cwd;

			if (!params.agent || !params.task) {
				throw new Error("`subagent` requires both `agent` and `task`.");
			}

			const agent = agents.find((a) => a.name === params.agent);
			if (!agent) {
				const available = agents.map((a) => a.name).join(", ") || "none";
				throw new Error(`Unknown agent: ${params.agent}. Available: ${available}`);
			}

			const inheritedModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
			const effectiveModel = agent.model ?? inheritedModel;
			const [provider, modelId] = (effectiveModel || "").split("/");
			const contextWindow =
				provider && modelId ? ctx.modelRegistry.find(provider, modelId)?.contextWindow : undefined;

			const liveResult: AgentResult = {
				agent: params.agent,
				task: params.task,
				output: "",
				exitCode: -1,
				model: effectiveModel,
				contextWindow,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
				progress: {
					agent: params.agent,
					status: "running",
					task: params.task,
					recentTools: [],
					toolCount: 0,
					tokens: 0,
					durationMs: 0,
					lastMessage: "",
				},
			};

			const result = await semaphore.run(() =>
				runSubagent(agent, params.task!, cwd, signal, (progress, usage) => {
					liveResult.progress = progress;
					liveResult.usage = { ...usage };
					onUpdate?.({
						content: [{ type: "text", text: "(running...)" }],
						details: { results: [liveResult] },
					});
				}, {
					model: inheritedModel,
					thinking: ctx.thinkingLevel,
				}),
			);

			result.contextWindow = contextWindow;
			const isError = result.exitCode !== 0 || !!result.progress.error;
			return {
				content: [{ type: "text", text: result.output || "(no output)" }],
				details: { results: [result] },
				...(isError ? { isError: true } : {}),
			};
		},

		// ── Render: tool call header (ctrl+o toggles context.expanded) ──
		renderCall(args, theme, context) {
			if (!context.expanded) {
				// Collapsed: one-liner with 60-char task preview
				if (!args["agent"]) {
					return new Text(theme.fg("toolTitle", theme.bold("subagent")), 0, 0);
				}
				const taskPreview = args["task"]
					? (args["task"].length > 60 ? args["task"].slice(0, 60) + "…" : args["task"]).replace(/\n/g, " ")
					: "";
				return new Text(
					`${theme.fg("toolTitle", theme.bold("subagent"))} ${theme.fg("accent", args["agent"])} ${theme.fg("dim", taskPreview)}`,
					0, 0,
				);
			}

			// Expanded: full streaming task body
			const c = context.lastComponent instanceof Container
				? (context.lastComponent.clear(), context.lastComponent)
				: new Container();
			const agentLabel = args["agent"] ? ` ${theme.fg("accent", args["agent"])}` : "";
			const cwdLabel = args["cwd"] ? theme.fg("dim", ` (cwd: ${args["cwd"]})`) : "";
			c.addChild(new Text(`${theme.fg("toolTitle", theme.bold("subagent"))}${agentLabel}${cwdLabel}`, 0, 0));
			if (args["task"]) {
				c.addChild(new Spacer(1));
				c.addChild(new Text(theme.fg("text", args["task"]), 0, 0));
			}
			return c;
		},

		// ── Render: result (ctrl+o toggles options.expanded → full output) ──
		renderResult(result, options, theme, _context) {
			const details = result.details as Details | undefined;
			if (!details?.results?.length) {
				const t = result.content[0];
				const text = t?.type === "text" ? t.text : "(no output)";
				return new Text((text as string).slice(0, 200), 0, 0);
			}

			const w = getTermWidth() - 4;
			const c = new Container();
			c.addChild(renderAgentProgress(details.results[0]!, theme, options.expanded, w));
			return c;
		},
	});
}
