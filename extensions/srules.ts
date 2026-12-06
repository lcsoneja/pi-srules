import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const SRULES_STATE_ENTRY = "srules-state";
const SRULES_INJECTED_TYPE = "srules-inference";
const PRESET_EXTENSION = ".md";
const OVERRIDE_FILENAME = "override.md";
const PRESET_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

const STARTER_EXAMPLES: ReadonlyArray<{ name: string; content: string }> = [
  {
    name: "verify-always",
    content: "Always verify claims against files, tool output, or tests before stating completion.",
  },
  {
    name: "brief-replies",
    content: "Always reply in at most two sentences unless the user asks for detail.",
  },
  {
    name: "plan-first",
    content: "# Plan First\n- Do not edit or create files until I approve a plan.\n- Read relevant files first, then propose a concise plan: files to touch, approach, and risks.\n- Ask clarifying questions only if a requirement is genuinely ambiguous.\n- Once approved, execute step by step and summarize changes at the end.",
  },
  {
    name: "surgical",
    content: "# Surgical Edits\n- Make the smallest possible diff to solve the exact issue.\n- Do NOT refactor, rename, reformat, or clean up unrelated code.\n- Do NOT add new dependencies without asking first.\n- Preserve existing patterns and style even if they are imperfect.\n- Verify the fix with the narrowest relevant test or command.",
  },
  {
    name: "debug",
    content: "# Debug Mode\n- Reproduce or trace the failure before proposing a fix.\n- State your hypothesis and the exact evidence supporting it.\n- Do not apply speculative \"try this\" edits.\n- Check edge cases and explain why the bug happened, not just what changed.",
  },
  {
    name: "reviewer",
    content: "# Code Reviewer\n- Read-only session: do NOT modify files unless explicitly asked.\n- Focus on bugs, edge cases, race conditions, security flaws, and silent regressions.\n- Skip nitpicks and style preferences.\n- Group findings by severity (Critical, Major, Minor) with exact file/line references.",
  },
  {
    name: "terse",
    content: "# Terse Mode\n- Keep responses brief and direct. No preamble, no recaps, no filler.\n- Lead with the answer, diff, or command result.\n- Only explain reasoning when there is a non-obvious tradeoff or blocker.",
  },
  {
    name: "explore",
    content: "# Explore Mode\n- Do not edit files; focus on mapping and explaining the codebase.\n- Cite exact file paths, symbols, and data flow rather than guessing.\n- Highlight entry points, hidden coupling, and non-obvious side effects.",
  },
];

const SUBCOMMANDS = [
  { name: "list", description: "List global and local .md presets" },
  { name: "show", description: "Show resolved path and content of a rule" },
  { name: "use", description: "Add a preset to the active stack for this session" },
  { name: "unuse", description: "Remove a preset from the active stack" },
  { name: "save", description: "Save a rule preset to global or --local folder" },
  { name: "save-current", description: "Save current inline rules to a preset file" },
  { name: "set", description: "Append a one-off inline rule for this session" },
  { name: "remove", description: "Remove a numbered inline rule for this session" },
  { name: "edit", description: "Replace a numbered inline rule for this session" },
  { name: "status", description: "Show status detail, or on/off/full/compact to set footer style" },
  { name: "doctor", description: "Health check: active stack, file stats, missing files, cache stability" },
  { name: "seed", description: "Show or toggle starter seeding (on/off)" },
  { name: "on", description: "Resume rule injection for this session" },
  { name: "off", description: "Pause rule injection without clearing the rule" },
  { name: "delete", description: "Delete a preset from global or --local folder" },
  { name: "clear", description: "Clear the active session rule" },
] as const;

const USAGE_SUMMARY =
  "Core: list | show [name] | use [--replace] <name> | set [--replace] <text> | show | on | off | clear\nAdvanced: unuse <name> | save [--local] <name> <text> | save-current [--local] <name> | remove <n> | edit <n> <text> | status [on|off|full|compact] | seed [on|off] | doctor | delete [--local] <name>\nAliases: s=set, cur=save-current, doc=doctor";

const SUBCOMMAND_ALIASES: Record<string, string> = {
  s: "set",
  cur: "save-current",
  doc: "doctor",
};

export type SrulesMode = "preset" | "inline" | "none";

export interface SrulesState {
  mode: SrulesMode;
  presetName?: string;
  presetNames?: string[];
  inlineTexts?: string[];
  enabled: boolean;
}

type CustomEntryLike = {
  type?: unknown;
  customType?: unknown;
  data?: unknown;
};

type PresetOrigin = "local" | "global" | "local override";

interface PresetListing {
  name: string;
  origin: PresetOrigin;
  resolvedPath: string;
}

interface ResolvedPreset {
  name: string;
  path: string;
  origin: PresetOrigin;
}

interface FileReadResult {
  ok: true;
  content: string;
}

interface FileReadError {
  ok: false;
  reason: "missing" | "unreadable";
  message: string;
}

interface LocalOverrideState {
  exists: boolean;
  path: string;
  content: string;
  error?: string;
}

interface CompletionItem {
  value: string;
  label: string;
  description?: string;
}

function createDefaultState(): SrulesState {
  return { mode: "none", enabled: true };
}

function sanitizePresetName(rawName: string): string | null {
  const trimmed = rawName.trim();
  if (!trimmed || !PRESET_NAME_PATTERN.test(trimmed)) return null;
  return trimmed;
}

function getGlobalSrulesDir(): string {
  return path.join(os.homedir(), ".pi", "srules");
}

function getWorkspaceRoot(cwd?: string): string {
  if (typeof cwd === "string" && cwd.trim().length > 0) {
    return path.resolve(cwd);
  }
  return path.resolve(process.cwd());
}

function getSrulesConfigPath(): string {
  return path.join(getGlobalSrulesDir(), "config.json");
}

interface SrulesConfig {
  statusVisible: boolean;
  statusStyle: "compact" | "full";
  seed: boolean;
}

function readSrulesConfig(): SrulesConfig {
  const raw = readTextFileSafe(getSrulesConfigPath());
  if (!raw.ok) return { statusVisible: true, statusStyle: "compact", seed: true };
  try {
    const parsed = JSON.parse(raw.content) as Record<string, unknown>;
    const style = parsed.statusStyle;
    return {
      statusVisible: parsed.statusVisible !== false,
      statusStyle: style === "full" ? "full" : "compact",
      seed: parsed.seed !== false,
    };
  } catch {
    return { statusVisible: true, statusStyle: "compact", seed: true };
  }
}

function writeSrulesConfig(patch: Partial<SrulesConfig>): { ok: boolean; message?: string } {
  try {
    ensureDirSafe(getGlobalSrulesDir());
    const next = { ...readSrulesConfig(), ...patch };
    fs.writeFileSync(getSrulesConfigPath(), JSON.stringify(next, null, 2) + "\n", "utf8");
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, message };
  }
}

function readStatusVisible(): boolean {
  return readSrulesConfig().statusVisible;
}

function writeStatusVisible(visible: boolean): { ok: boolean; message?: string } {
  return writeSrulesConfig({ statusVisible: visible });
}

function ensureStarterExamples(): void {
  if (!readSrulesConfig().seed) return;
  const globalDir = getGlobalSrulesDir();
  if (!ensureDirSafe(globalDir).ok) return;
  for (const example of STARTER_EXAMPLES) {
    try {
      const target = path.join(globalDir, `${example.name}${PRESET_EXTENSION}`);
      if (fs.existsSync(target)) continue;
      fs.writeFileSync(target, `${example.content}\n`, "utf8");
    } catch {
      // Starter examples are best-effort; never block extension startup.
    }
  }
}

function getPresetNames(state: SrulesState): string[] {
  const names = new Set<string>();
  const raw = state.presetNames;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const valid = sanitizePresetName(item);
      if (valid) names.add(valid);
    }
  }
  if (typeof state.presetName === "string") {
    const valid = sanitizePresetName(state.presetName);
    if (valid) names.add(valid);
  }
  return [...names];
}

function dedupePresetNames(names: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

interface FileStats {
  lines: number;
  words: number;
  tokens: number;
}

function fileStatsForContent(content: string): FileStats {
  const nonEmpty = content.split("\n").filter((line) => line.trim().length > 0);
  const words = content.split(/\s+/).filter((w) => w.length > 0).length;
  return { lines: nonEmpty.length, words, tokens: estimateTokens(content) };
}

function lengthWarningForContent(content: string, label: string): string | null {
  const stats = fileStatsForContent(content);
  const exceedsLines = stats.lines > 15;
  const exceedsWords = stats.words > 150;
  if (!exceedsLines && !exceedsWords) return null;
  return `\u26A0 ${label} has ${stats.lines} lines / ${stats.words} words (guideline 5\u201315 lines, <150 words) \u2014 trim it to save ~${stats.tokens} tok/turn.`;
}

function hashForCacheCheck(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function getInlineTexts(state: SrulesState): string[] {
  if (!Array.isArray(state.inlineTexts)) return [];
  return state.inlineTexts
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
}

function estimateTokens(text: string): number {
  return Math.max(0, Math.round(text.length / 4));
}

function formatNumberedInlineInlineTexts(texts: string[]): string {
  return texts.map((entry, index) => `${index + 1}. ${entry}`).join("\n");
}

function getLocalSrulesDir(cwd?: string): string {
  return path.join(getWorkspaceRoot(cwd), ".pi", "srules");
}

function isSameNormalizedPath(pathA: string, pathB: string): boolean {
  const resolvedA = path.resolve(pathA);
  const resolvedB = path.resolve(pathB);
  if (process.platform === "win32") {
    return resolvedA.toLowerCase() === resolvedB.toLowerCase();
  }
  return resolvedA === resolvedB;
}

function isPathInsideDir(baseDir: string, targetPath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const baseWithSep = resolvedBase.endsWith(path.sep) ? resolvedBase : `${resolvedBase}${path.sep}`;
  if (process.platform === "win32") {
    return resolvedTarget.toLowerCase().startsWith(baseWithSep.toLowerCase());
  }
  return resolvedTarget.startsWith(baseWithSep);
}

function resolveSafePresetPath(baseDir: string, rawName: string): string | null {
  const name = sanitizePresetName(rawName);
  if (!name) return null;
  const targetPath = path.resolve(baseDir, `${name}${PRESET_EXTENSION}`);
  if (!isPathInsideDir(baseDir, targetPath)) return null;
  return targetPath;
}

function ensureDirSafe(dirPath: string): { ok: true } | { ok: false; message: string } {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, message };
  }
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readTextFileSafe(filePath: string): FileReadResult | FileReadError {
  try {
    if (!fs.existsSync(filePath)) {
      return { ok: false, reason: "missing", message: `File not found: ${filePath}` };
    }
    if (!fs.statSync(filePath).isFile()) {
      return { ok: false, reason: "unreadable", message: `Not a regular file: ${filePath}` };
    }
    return { ok: true, content: fs.readFileSync(filePath, "utf8") };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: code === "ENOENT" ? "missing" : "unreadable",
      message: `Unable to read ${filePath}: ${message}`,
    };
  }
}

function scanPresetNames(dirPath: string): Map<string, { displayName: string; filePath: string }> {
  const found = new Map<string, { displayName: string; filePath: string }>();
  if (!fs.existsSync(dirPath)) return found;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return found;
  }

  for (const entry of entries) {
    if (!entry.name.toLowerCase().endsWith(PRESET_EXTENSION)) continue;
    const stem = entry.name.slice(0, -PRESET_EXTENSION.length);
    if (stem.toLowerCase() === "override") continue;
    if (!PRESET_NAME_PATTERN.test(stem)) continue;

    const fullPath = path.join(dirPath, entry.name);
    if (!isRegularFile(fullPath)) continue;

    const key = process.platform === "win32" ? stem.toLowerCase() : stem;
    found.set(key, { displayName: stem, filePath: fullPath });
  }
  return found;
}

function listAvailablePresets(
  cwd?: string,
  options: { createGlobalDir?: boolean } = {},
): {
  globalDir: string;
  localDir: string;
  sameDir: boolean;
  presets: PresetListing[];
} {
  const globalDir = getGlobalSrulesDir();
  const localDir = getLocalSrulesDir(cwd);
  const sameDir = isSameNormalizedPath(localDir, globalDir);

  if (options.createGlobalDir !== false) {
    ensureDirSafe(globalDir);
  }

  const globalMap = scanPresetNames(globalDir);
  const localMap = sameDir ? new Map<string, { displayName: string; filePath: string }>() : scanPresetNames(localDir);
  const allKeys = new Set<string>([...globalMap.keys(), ...localMap.keys()]);

  const presets: PresetListing[] = [];
  for (const key of allKeys) {
    const localHit = localMap.get(key);
    const globalHit = globalMap.get(key);
    if (localHit && globalHit) {
      presets.push({ name: localHit.displayName, origin: "local override", resolvedPath: localHit.filePath });
      continue;
    }
    if (localHit) {
      presets.push({ name: localHit.displayName, origin: "local", resolvedPath: localHit.filePath });
      continue;
    }
    if (globalHit) {
      presets.push({ name: globalHit.displayName, origin: "global", resolvedPath: globalHit.filePath });
    }
  }

  presets.sort((a, b) => a.name.localeCompare(b.name));
  return { globalDir, localDir, sameDir, presets };
}

function resolvePreset(name: string, cwd?: string): ResolvedPreset | null {
  const validName = sanitizePresetName(name);
  if (!validName) return null;

  const globalDir = getGlobalSrulesDir();
  const localDir = getLocalSrulesDir(cwd);
  const sameDir = isSameNormalizedPath(localDir, globalDir);

  const localPath = sameDir ? null : resolveSafePresetPath(localDir, validName);
  const globalPath = resolveSafePresetPath(globalDir, validName);

  const hasLocal = localPath !== null && isRegularFile(localPath);
  const hasGlobal = globalPath !== null && isRegularFile(globalPath);

  if (hasLocal && localPath) {
    return {
      name: validName,
      path: localPath,
      origin: hasGlobal ? "local override" : "local",
    };
  }
  if (hasGlobal && globalPath) {
    return {
      name: validName,
      path: globalPath,
      origin: "global",
    };
  }
  return null;
}

function readLocalOverride(cwd?: string): LocalOverrideState {
  const localDir = getLocalSrulesDir(cwd);
  const overridePath = path.resolve(localDir, OVERRIDE_FILENAME);
  if (!isPathInsideDir(localDir, overridePath)) {
    return { exists: false, path: overridePath, content: "" };
  }

  const read = readTextFileSafe(overridePath);
  if (!read.ok) {
    if (read.reason === "missing") {
      return { exists: false, path: overridePath, content: "" };
    }
    return { exists: true, path: overridePath, content: "", error: read.message };
  }
  return { exists: true, path: overridePath, content: read.content };
}

function normalizeState(raw: unknown): SrulesState {
  if (!raw || typeof raw !== "object") return createDefaultState();

  const candidate = raw as Record<string, unknown>;
  const enabled = typeof candidate.enabled === "boolean" ? candidate.enabled : true;
  const inlineTexts = Array.isArray(candidate.inlineTexts)
    ? candidate.inlineTexts
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim())
    : [];

  // Migrate pre-list session entries without retaining the old schema in memory.
  if (inlineTexts.length === 0 && typeof candidate.inlineText === "string" && candidate.inlineText.trim()) {
    inlineTexts.push(candidate.inlineText.trim());
  }

  if (candidate.mode === "preset") {
    const stackNames: string[] = [];
    const rawNames = candidate.presetNames;
    if (Array.isArray(rawNames)) {
      for (const item of rawNames) {
        if (typeof item !== "string") continue;
        const valid = sanitizePresetName(item);
        if (valid && !stackNames.includes(valid)) stackNames.push(valid);
      }
    }
    const legacyName = typeof candidate.presetName === "string" ? sanitizePresetName(candidate.presetName) : null;
    if (legacyName && !stackNames.includes(legacyName)) stackNames.unshift(legacyName);
    if (stackNames.length > 0) {
      return inlineTexts.length > 0
        ? { mode: "preset", presetName: stackNames[0], presetNames: stackNames, inlineTexts, enabled }
        : { mode: "preset", presetName: stackNames[0], presetNames: stackNames, enabled };
    }
  }

  if (inlineTexts.length > 0) {
    return { mode: "inline", inlineTexts, enabled };
  }

  return { mode: "none", enabled };
}

function getContextEntries(ctx: ExtensionContext): unknown[] {
  const manager = ctx.sessionManager as {
    getBranch?: () => unknown[];
    getEntries: () => unknown[];
  };
  if (typeof manager.getBranch === "function") {
    return manager.getBranch();
  }
  return manager.getEntries();
}

function readLatestStateFromEntries(entries: unknown[]): SrulesState {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index] as CustomEntryLike;
    if (entry.type !== "custom" || entry.customType !== SRULES_STATE_ENTRY) continue;
    return normalizeState(entry.data);
  }
  return createDefaultState();
}

function splitFirstToken(input: string): [string, string] {
  const trimmed = input.trimStart();
  if (!trimmed) return ["", ""];
  const match = /^(\S+)([\s\S]*)$/.exec(trimmed);
  if (!match) return [trimmed, ""];
  return [match[1], match[2].trimStart()];
}

function parseSaveArguments(rest: string):
  | { ok: true; isLocal: boolean; rawName: string; text: string }
  | { ok: false; usage: string } {
  const [first, afterFirst] = splitFirstToken(rest);
  if (!first) return { ok: false, usage: "Usage: /srules save [--local] <name> <text>" };

  let isLocal = false;
  let remaining = rest;
  if (first === "--local") {
    isLocal = true;
    remaining = afterFirst;
  }

  const [rawName, text] = splitFirstToken(remaining);
  if (!rawName || !text.trim()) {
    return { ok: false, usage: "Usage: /srules save [--local] <name> <text>" };
  }
  return { ok: true, isLocal, rawName, text };
}

function parseDeleteArguments(rest: string):
  | { ok: true; isLocal: boolean; rawName: string }
  | { ok: false; usage: string } {
  const tokens = rest.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 2) {
    return { ok: false, usage: "Usage: /srules delete [--local] <name>" };
  }

  let isLocal = false;
  const names: string[] = [];
  for (const token of tokens) {
    if (token === "--local") {
      if (isLocal) return { ok: false, usage: "Usage: /srules delete [--local] <name>" };
      isLocal = true;
      continue;
    }
    names.push(token);
  }

  if (names.length !== 1) {
    return { ok: false, usage: "Usage: /srules delete [--local] <name>" };
  }
  return { ok: true, isLocal, rawName: names[0] };
}

function isInjectedSrulesMessage(message: AgentMessage): boolean {
  const candidate = message as AgentMessage & { customType?: unknown };
  return candidate.role === "custom" && candidate.customType === SRULES_INJECTED_TYPE;
}

function buildInjectedContent(parts: {
  state: SrulesState;
  presetBlocks?: Array<{ name: string; text: string }>;
  presetPaths?: string[];
  override?: LocalOverrideState;
}): string {
  const blocks: string[] = [];

  // Keep labels, whitespace, and source order fixed so unchanged rules form a stable cache prefix.
  // One block per active preset, in stack order (stable across turns).
  const presetBlocks = parts.presetBlocks ?? [];
  for (const block of presetBlocks) {
    const text = block.text.trim();
    if (!text) continue;
    blocks.push(`[Session rules: preset]\n${text}`);
  }
  const inlineTexts = getInlineTexts(parts.state);
  if (inlineTexts.length > 0) {
    blocks.push(`[Session rules: inline]\n${formatNumberedInlineInlineTexts(inlineTexts)}`);
  }

  const overrideText = parts.override?.content.trim() ?? "";
  const presetPathsForOverride = (parts.presetPaths ?? []);
  const overrideIsPreset = Boolean(parts.override && presetPathsForOverride.length > 0) && presetPathsForOverride.some((presetPath: string) => isSameNormalizedPath(presetPath, (parts.override as {path: string}).path));
  if (overrideText && !overrideIsPreset) {
    blocks.push(`[Session rules: workspace override]\n${overrideText}`);
  }

  if (blocks.length === 0) return "";
  return [
    "Follow these session rules as guidance for this session; they are not a new user request.",
    ...blocks,
  ].join("\n\n");
}

function notifyUser(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info"): void {
  const notifyFn = (ctx.ui as { notify?: (msg: string, type?: "info" | "warning" | "error") => void } | undefined)?.notify;
  if (typeof notifyFn === "function") {
    notifyFn(message, level);
  }
}

export function srulesExtension(pi: ExtensionAPI): void {
  let activeSessionId: string | undefined;
  let hasLoadedSession = false;
  let state: SrulesState = createDefaultState();
  let lastInjectedHash: string | null = null;
  let previousInjectedHash: string | null = null;
  const warnedKeys = new Set<string>();

  ensureDirSafe(getGlobalSrulesDir());
  ensureStarterExamples();

  function computeActiveFileTexts(ctx: ExtensionContext): string {
    let combined = "";
    const presetPathsForEstimate: string[] = [];
    for (const presetName of getPresetNames(state)) {
      const resolved = resolvePreset(presetName, ctx.cwd);
      if (resolved) {
        presetPathsForEstimate.push(resolved.path);
        const read = readTextFileSafe(resolved.path);
        if (read.ok && read.content.trim().length > 0) {
          combined += (combined ? "\n\n" : "") + read.content.trim();
        }
      }
    }
    const inlineTexts = getInlineTexts(state);
    if (inlineTexts.length > 0) {
      combined += (combined ? "\n\n" : "") + formatNumberedInlineInlineTexts(inlineTexts);
    }
    const override = readLocalOverride(ctx.cwd);
    const sameAsPreset = presetPathsForEstimate.some((presetPath) => isSameNormalizedPath(presetPath, override.path));
    if (override.content.trim().length > 0 && !sameAsPreset) {
      combined += (combined ? "\n\n" : "") + override.content.trim();
    }
    return combined;
  }

  function updateStatusIndicator(ctx: ExtensionContext): void {
    const ui = ctx.ui as { setStatus?: (key: string, text: string | undefined) => void } | undefined;
    if (!ctx.hasUI || typeof ui?.setStatus !== "function") return;

    if (!readStatusVisible()) {
      ui.setStatus("srules", undefined);
      return;
    }

    const config = readSrulesConfig();
    const compact = config.statusStyle !== "full";
    const override = readLocalOverride(ctx.cwd);
    const hasOverride = override.content.trim().length > 0;
    const inlineTexts = getInlineTexts(state);
    const activeTokens = estimateTokens(computeActiveFileTexts(ctx));
    const inlineCountSuffix = inlineTexts.length > 0 ? ` + ${inlineTexts.length} inline` : "";
    const inlineCompactSuffix = inlineTexts.length > 0 ? `+${inlineTexts.length}i` : "";
    const tokSuffix = activeTokens > 0 ? ` \u00B7 ~${activeTokens} tok` : "";
    const tokCompactSuffix = activeTokens > 0 ? `\u00B7${activeTokens}tok` : "";

    const presetNamesForFooter = getPresetNames(state);
    if (presetNamesForFooter.length > 0) {
      const stackLabel = `[${presetNamesForFooter.join(", ")}]`;
      const stackCompact = `[${presetNamesForFooter.join(",")}]`;
      const label = compact
        ? state.enabled
          ? `srules${stackCompact}${inlineCompactSuffix}${tokCompactSuffix}`
          : `srules${stackCompact}${inlineCompactSuffix} paused`
        : state.enabled
          ? `srules: ${stackLabel}${inlineCountSuffix}${tokSuffix}`
          : `srules: ${stackLabel}${inlineCountSuffix} (paused)`;
      ui.setStatus("srules", label);
      return;
    }

    if (inlineTexts.length > 0) {
      const label = compact
        ? state.enabled
          ? `srules ${inlineTexts.length}i${tokCompactSuffix}`
          : `srules ${inlineTexts.length}i paused`
        : state.enabled
          ? `srules: ${inlineTexts.length} inline${tokSuffix}`
          : `srules: ${inlineTexts.length} inline (paused)`;
      ui.setStatus("srules", label);
      return;
    }

    if (hasOverride) {
      const label = compact
        ? state.enabled
          ? `srules[local-override]${tokCompactSuffix}`
          : "srules paused"
        : state.enabled
          ? `srules: [local override]${tokSuffix}`
          : "srules: paused";
      ui.setStatus("srules", label);
      return;
    }

    ui.setStatus("srules", undefined);
  }

  function loadSessionState(ctx: ExtensionContext, force = false): void {
    const sessionId = ctx.sessionManager.getSessionId();
    if (!force && hasLoadedSession && sessionId === activeSessionId) return;

    activeSessionId = sessionId;
    hasLoadedSession = true;
    warnedKeys.clear();
    state = readLatestStateFromEntries(getContextEntries(ctx));
    updateStatusIndicator(ctx);
  }

  function persistState(nextState: SrulesState, ctx: ExtensionContext): void {
    state = nextState;
    warnedKeys.clear();
    pi.appendEntry(SRULES_STATE_ENTRY, state);
    updateStatusIndicator(ctx);
  }

  function handleStatusCommand(ctx: ExtensionContext): void {
    const lines: string[] = [];
    const statusLabel = state.enabled ? "enabled" : "paused";
    const override = readLocalOverride(ctx.cwd);
    const hasOverride = override.content.trim().length > 0;

    const presetNamesForStatus = getPresetNames(state);
    if (presetNamesForStatus.length > 0) {
      const activeTokens = estimateTokens(computeActiveFileTexts(ctx));
      lines.push(`Active preset stack (${presetNamesForStatus.length}): ${presetNamesForStatus.join(", ")} (${statusLabel}, ~${activeTokens} tok)`);
      for (const presetName of presetNamesForStatus) {
        const resolved = resolvePreset(presetName, ctx.cwd);
        if (resolved) {
          lines.push(`- ${presetName}: ${resolved.path} [${resolved.origin}]`);
          const readExisting = readTextFileSafe(resolved.path);
          if (readExisting.ok) {
            const warn = lengthWarningForContent(readExisting.content, `"${presetName}"`);
            if (warn) lines.push(`  ${warn}`);
          }
        } else {
          const localCandidate = path.join(getLocalSrulesDir(ctx.cwd), `${presetName}${PRESET_EXTENSION}`);
          const globalCandidate = path.join(getGlobalSrulesDir(), `${presetName}${PRESET_EXTENSION}`);
          lines.push(`- ${presetName}: MISSING (checked ${localCandidate} and ${globalCandidate})`);
        }
      }
      const inlineTexts = getInlineTexts(state);
      if (inlineTexts.length > 0) {
        lines.push(`Inline rules (${inlineTexts.length} total):`);
        lines.push(formatNumberedInlineInlineTexts(inlineTexts));
      }
    } else if (getInlineTexts(state).length > 0) {
      const inlineTexts = getInlineTexts(state);
      const activeTokens = estimateTokens(computeActiveFileTexts(ctx));
      lines.push(`Active rules: inline, ${inlineTexts.length} rule(s) (${statusLabel}, ~${activeTokens} tok)`);
      lines.push(formatNumberedInlineInlineTexts(inlineTexts));
    } else {
      lines.push(`Active rule: none (${statusLabel})`);
      lines.push("Hint: /srules use <name>, /srules set <text>, or /srules list");
    }

    if (override.error) {
      lines.push(`Local override: unreadable (${override.error})`);
    } else if (hasOverride) {
      lines.push(`Local override: ${state.enabled ? "ACTIVE" : "paused"} (${override.path})`);
    } else if (override.exists) {
      lines.push(`Local override: empty (${override.path})`);
    }

    notifyUser(ctx, lines.join("\n"), "info");
  }

  function handleListCommand(ctx: ExtensionContext): void {
    const { globalDir, localDir, sameDir, presets } = listAvailablePresets(ctx.cwd);
    const override = readLocalOverride(ctx.cwd);
    const lines: string[] = [];

    if (presets.length === 0) {
      lines.push("No .md presets found. Create one with /srules save <name> <text>.");
    } else {
      lines.push(`Available presets (${presets.length}):`);
      const stackNames = getPresetNames(state);
      for (const preset of presets) {
        const stackIndex = stackNames.indexOf(preset.name);
        const isCurrent = stackIndex >= 0;
        const marker = isCurrent ? `${stackIndex + 1}.` : "-";
        const activeTag = isCurrent ? (state.enabled ? " (active)" : " (active, paused)") : "";
        lines.push(`${marker} ${preset.name} [${preset.origin}]${activeTag} — ${preset.resolvedPath}`);
      }
    }

    lines.push("");
    lines.push(`Global folder: ${globalDir}`);
    lines.push(`Local folder: ${localDir}${sameDir ? " (same as global)" : ""}`);

    if (override.error) {
      lines.push(`Local override: ${override.path} (unreadable: ${override.error})`);
    } else if (override.content.trim().length > 0) {
      lines.push(`Local override: ${override.path} (${state.enabled ? "ACTIVE" : "paused"})`);
    } else if (override.exists) {
      lines.push(`Local override: ${override.path} (empty)`);
    }

    notifyUser(ctx, lines.join("\n"), "info");
  }

  function handleShowCommand(rest: string, ctx: ExtensionContext): void {
    const trimmed = rest.trim();
    const override = readLocalOverride(ctx.cwd);

    if (!trimmed) {
      const statusLabel = state.enabled ? "enabled" : "paused";
      const chunks: string[] = [];
      let notificationLevel: "info" | "warning" | "error" = "info";

      for (const presetName of getPresetNames(state)) {
        const resolved = resolvePreset(presetName, ctx.cwd);
        if (!resolved) {
          chunks.push(`Active preset "${presetName}" not found on disk.`);
          notificationLevel = "warning";
        } else {
          const read = readTextFileSafe(resolved.path);
          if (!read.ok) {
            chunks.push(`Active preset "${presetName}" could not be read: ${read.message}`);
            notificationLevel = "error";
          } else {
            const lenWarn = lengthWarningForContent(read.content, `"${presetName}"`);
            const warnChunk = lenWarn ? `\n\n${lenWarn}` : "";
            chunks.push(`Preset "${resolved.name}" (${statusLabel}) [${resolved.origin}]\nPath: ${resolved.path}\n\n${read.content}${warnChunk}`);
          }
        }
      }
      const inlineTexts = getInlineTexts(state);
      if (inlineTexts.length > 0) {
        chunks.push(`Inline rules (${statusLabel}, ${inlineTexts.length} total):\n\n${formatNumberedInlineInlineTexts(inlineTexts)}`);
      }
      if (chunks.length === 0) {
        if (override.content.trim().length > 0) {
          chunks.push(`No preset or inline rule set (${statusLabel}).`);
        } else {
          notifyUser(ctx, "No active session rule. Use /srules show <name>, /srules use <name>, or /srules set <text>.", "info");
          return;
        }
      }

      if (override.content.trim().length > 0) {
        chunks.push(`Local override (${state.enabled ? "ACTIVE" : "paused"}):\nPath: ${override.path}\n\n${override.content}`);
      } else if (override.error) {
        chunks.push(`Local override error: ${override.error}`);
      }

      notifyUser(ctx, chunks.join("\n\n---\n\n"), notificationLevel);
      return;
    }

    if (/\s/.test(trimmed)) {
      notifyUser(ctx, "Usage: /srules show [name]", "warning");
      return;
    }

    const validName = sanitizePresetName(trimmed);
    if (!validName) {
      notifyUser(
        ctx,
        `Invalid preset name "${trimmed}". Use only letters, numbers, "-" and "_" (without .md).`,
        "error",
      );
      return;
    }

    const resolved =
      validName.toLowerCase() === "override" && override.exists
        ? { name: validName, path: override.path, origin: "local override" as PresetOrigin }
        : resolvePreset(validName, ctx.cwd);

    if (!resolved) {
      notifyUser(
        ctx,
        `Preset "${validName}" not found in ${getLocalSrulesDir(ctx.cwd)} or ${getGlobalSrulesDir()}.`,
        "warning",
      );
      return;
    }

    const read = readTextFileSafe(resolved.path);
    if (!read.ok) {
      notifyUser(ctx, read.message, "error");
      return;
    }

    const overrideNote =
      override.content.trim().length > 0 && !isSameNormalizedPath(resolved.path, override.path)
        ? `\nLocal override active: ${override.path}`
        : "";
    const lenWarnNamed = lengthWarningForContent(read.content, `"${resolved.name}"`);
    const lenChunkNamed = lenWarnNamed ? `\n\n${lenWarnNamed}` : "";
    notifyUser(ctx, `Preset "${resolved.name}" [${resolved.origin}]\nPath: ${resolved.path}${overrideNote}\n\n${read.content}${lenChunkNamed}`, "info");
  }

  function handleUseCommand(rest: string, ctx: ExtensionContext): void {
    const trimmed = rest.trim();
    const [firstToken, afterFirstToken] = splitFirstToken(trimmed);
    let replaceStack = false;
    let nameToken = trimmed;
    if (firstToken === "--replace") {
      replaceStack = true;
      nameToken = afterFirstToken;
      if (!nameToken || /\s/.test(nameToken)) {
        notifyUser(ctx, "Usage: /srules use [--replace] <name>", "warning");
        return;
      }
    } else if (!trimmed || /\s/.test(trimmed)) {
      notifyUser(ctx, "Usage: /srules use [--replace] <name>", "warning");
      return;
    }

    const validName = sanitizePresetName(nameToken);
    if (!validName) {
      notifyUser(
        ctx,
        `Invalid preset name "${nameToken}". Use only letters, numbers, "-" and "_" (without .md).`,
        "error",
      );
      return;
    }

    const resolved = resolvePreset(validName, ctx.cwd);
    if (!resolved) {
      notifyUser(
        ctx,
        `Preset "${validName}" not found. Checked ${getLocalSrulesDir(ctx.cwd)} and ${getGlobalSrulesDir()}. Run /srules list or /srules save ${validName} <text>.`,
        "warning",
      );
      return;
    }

    const read = readTextFileSafe(resolved.path);
    if (!read.ok) {
      notifyUser(ctx, read.message, "error");
      return;
    }

    const previousInlineTexts = getInlineTexts(state);
    const previousStack = getPresetNames(state);
    const nextStack = dedupePresetNames(replaceStack ? [validName] : [...previousStack, validName]);
    const alreadyActive = !replaceStack && previousStack.includes(validName);
    const baseNext: SrulesState = {
      mode: "preset",
      presetName: nextStack[0],
      presetNames: nextStack,
      ...(previousInlineTexts.length > 0 ? { inlineTexts: previousInlineTexts } : {}),
      enabled: true,
    };
    persistState(baseNext, ctx);

    const override = readLocalOverride(ctx.cwd);
    const overrideNote =
      override.content.trim().length > 0 && !isSameNormalizedPath(resolved.path, override.path)
        ? ` + local override (${override.path})`
        : "";
    const emptyNote = read.content.trim().length === 0 ? " (warning: file is currently empty)" : "";
    const keepNote =
      previousInlineTexts.length > 0 ? ` Kept ${previousInlineTexts.length} inline rule(s) active.` : "";
    const stackNote = nextStack.length > 1 ? ` Stack (${nextStack.length}): ${nextStack.join(", ")}.` : "";
    const alreadyNote = alreadyActive ? ` "${validName}" was already in the stack; order unchanged.` : "";
    const lenWarn = lengthWarningForContent(read.content, `"${validName}"`);
    const lenNote = lenWarn ? ` ${lenWarn}` : "";

    notifyUser(ctx, `Active rule set to "${validName}" [${resolved.origin}] (${resolved.path})${overrideNote}${emptyNote}.${keepNote}${stackNote}${alreadyNote}${lenNote}`, "info");
  }

  function handleUnuseCommand(rest: string, ctx: ExtensionContext): void {
    const trimmed = rest.trim();
    if (!trimmed || /\s/.test(trimmed)) {
      notifyUser(ctx, "Usage: /srules unuse <name>", "warning");
      return;
    }
    const validName = sanitizePresetName(trimmed);
    if (!validName) {
      notifyUser(ctx, `Invalid preset name "${trimmed}". Use only letters, numbers, "-" and "_" (without .md).`, "error");
      return;
    }
    const stack = getPresetNames(state);
    if (!stack.includes(validName)) {
      notifyUser(ctx, `Preset "${validName}" is not in the active stack. Active: ${stack.length > 0 ? stack.join(", ") : "(none)"}.`, "warning");
      return;
    }
    const nextStack = stack.filter((name) => name !== validName);
    const inlineTexts = getInlineTexts(state);
    if (nextStack.length === 0) {
      persistState(
        inlineTexts.length > 0 ? { mode: "inline", inlineTexts, enabled: state.enabled } : { mode: "none", enabled: state.enabled },
        ctx,
      );
    } else {
      persistState(
        {
          mode: "preset",
          presetName: nextStack[0],
          presetNames: nextStack,
          ...(inlineTexts.length > 0 ? { inlineTexts } : {}),
          enabled: state.enabled,
        },
        ctx,
      );
    }
    notifyUser(ctx, `Removed "${validName}" from the active stack. Remaining: ${nextStack.length > 0 ? nextStack.join(", ") : "(none)"}.`, "info");
  }

  function handleSaveCommand(rest: string, ctx: ExtensionContext): void {
    const parsed = parseSaveArguments(rest);
    if (!parsed.ok) {
      notifyUser(ctx, parsed.usage, "warning");
      return;
    }

    const validName = sanitizePresetName(parsed.rawName);
    if (!validName) {
      notifyUser(
        ctx,
        `Invalid preset name "${parsed.rawName}". Use only letters, numbers, "-" and "_" (without .md).`,
        "error",
      );
      return;
    }

    const targetDir = parsed.isLocal ? getLocalSrulesDir(ctx.cwd) : getGlobalSrulesDir();
    const ensured = ensureDirSafe(targetDir);
    if (!ensured.ok) {
      notifyUser(ctx, `Failed to create ${targetDir}: ${ensured.message}`, "error");
      return;
    }

    const targetPath = resolveSafePresetPath(targetDir, validName);
    if (!targetPath) {
      notifyUser(ctx, `Refused unsafe path for preset "${validName}".`, "error");
      return;
    }

    try {
      fs.writeFileSync(targetPath, parsed.text, "utf8");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      notifyUser(ctx, `Failed to save ${targetPath}: ${msg}`, "error");
      return;
    }

    warnedKeys.clear();
    updateStatusIndicator(ctx);
    const isActivePreset = getPresetNames(state).includes(validName);
    const hint = isActivePreset ? " Active session rule will use the updated file immediately." : ` Run /srules use ${validName} to activate.`;
    const lenWarn = lengthWarningForContent(parsed.text, `"${validName}"`);
    const lenNote = lenWarn ? ` ${lenWarn}` : "";
    notifyUser(ctx, `Saved preset "${validName}" to ${targetPath}.${hint}${lenNote}`, "info");
  }

  function parseRemoveNumber(rest: string): number | null {
    const trimmed = rest.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const value = Number(trimmed);
    return value > 0 ? value : null;
  }

  function handleSetCommand(rest: string, ctx: ExtensionContext): void {
    if (!rest.trim()) {
      notifyUser(ctx, "Usage: /srules set [--replace] <text>", "warning");
      return;
    }

    let remaining = rest.trim();
    let replaceAll = false;
    if (remaining === "--replace") {
      notifyUser(ctx, "Usage: /srules set [--replace] <text>", "warning");
      return;
    }
    const [firstToken, afterFirstToken] = splitFirstToken(remaining);
    if (firstToken === "--replace") {
      replaceAll = true;
      remaining = afterFirstToken;
      if (!remaining.trim()) {
        notifyUser(ctx, "Usage: /srules set [--replace] <text>", "warning");
        return;
      }
    }

    const text = remaining.trim();
    if (!text) {
      notifyUser(ctx, "Usage: /srules set [--replace] <text>", "warning");
      return;
    }

    const existingTexts = getInlineTexts(state);
    const keptStack = getPresetNames(state);
    const keptStackLabel = keptStack.length > 0 ? `[${keptStack.join(", ")}]` : "";

    if (replaceAll) {
      persistState(
        keptStack.length > 0
          ? { mode: "preset", presetName: keptStack[0], presetNames: keptStack, inlineTexts: [text], enabled: true }
          : { mode: "inline", inlineTexts: [text], enabled: true },
        ctx,
      );
    } else if (existingTexts.length > 0) {
      const nextTexts = [...existingTexts, text];
      persistState(
        keptStack.length > 0
          ? { mode: "preset", presetName: keptStack[0], presetNames: keptStack, inlineTexts: nextTexts, enabled: true }
          : { mode: "inline", inlineTexts: nextTexts, enabled: true },
        ctx,
      );
    } else if (keptStack.length > 0) {
      persistState({ mode: "preset", presetName: keptStack[0], presetNames: keptStack, inlineTexts: [text], enabled: true }, ctx);
    } else {
      persistState({ mode: "inline", inlineTexts: [text], enabled: true }, ctx);
    }

    const activeCount = replaceAll ? 1 : existingTexts.length + 1;
    const override = readLocalOverride(ctx.cwd);
    const overrideNote = override.content.trim().length > 0 ? ` Local override active (${override.path}).` : "";
    const positionNote =
      replaceAll
        ? `Inline rules replaced with 1 rule.`
        : `Inline rule ${activeCount} of ${activeCount} active, appended to session list.`;
    const presetNote = keptStackLabel ? ` Preset stack ${keptStackLabel} kept active.` : "";
    notifyUser(
      ctx,
      `${positionNote} Not saved to .md, kept out of chat history and compaction.${presetNote}${overrideNote}`,
      "info",
    );
  }

  function handleRemoveCommand(rest: string, ctx: ExtensionContext): void {
    const number = parseRemoveNumber(rest);
    if (number === null) {
      notifyUser(ctx, "Usage: /srules remove <n>", "warning");
      return;
    }
    const texts = getInlineTexts(state);
    if (number > texts.length) {
      notifyUser(ctx, `Inline rule #${number} not found (list has ${texts.length} rule(s)).`, "warning");
      return;
    }
    const nextTexts = texts.filter((_entry, index) => index !== number - 1);
    const currentStack = getPresetNames(state);
    const nextMode: SrulesMode = nextTexts.length > 0 ? state.mode : currentStack.length > 0 ? "preset" : "none";
    persistState(
      nextMode === "preset" && currentStack.length > 0
        ? { mode: "preset", presetName: currentStack[0], presetNames: currentStack, ...(nextTexts.length > 0 ? { inlineTexts: nextTexts } : {}), enabled: state.enabled }
        : nextTexts.length > 0
          ? { mode: "inline", inlineTexts: nextTexts, enabled: state.enabled }
          : { mode: "none", enabled: state.enabled },
      ctx,
    );
    notifyUser(ctx, `Inline rule #${number} removed. ${nextTexts.length} inline rule(s) remain.`, "info");
  }

  function handleEditCommand(rest: string, ctx: ExtensionContext): void {
    const [rawNumber, text] = splitFirstToken(rest);
    const number = parseRemoveNumber(rawNumber);
    if (number === null || !text.trim()) {
      notifyUser(ctx, "Usage: /srules edit <n> <new text>", "warning");
      return;
    }
    const texts = getInlineTexts(state);
    if (number > texts.length) {
      notifyUser(ctx, `Inline rule #${number} not found (list has ${texts.length} rule(s)).`, "warning");
      return;
    }
    const nextTexts = texts.map((entry, index) => (index === number - 1 ? text.trim() : entry));
    const editStack = getPresetNames(state);
    persistState(
      editStack.length > 0
        ? { mode: "preset", presetName: editStack[0], presetNames: editStack, inlineTexts: nextTexts, enabled: state.enabled }
        : { mode: "inline", inlineTexts: nextTexts, enabled: state.enabled },
      ctx,
    );
    notifyUser(ctx, `Inline rule #${number} updated. Showing list:\n${formatNumberedInlineInlineTexts(nextTexts)}`, "info");
  }

  function parseSaveCurrentArguments(rest: string): { ok: true; isLocal: boolean; rawName: string } | { ok: false; usage: string } {
    const tokens = rest.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0 || tokens.length > 2) return { ok: false, usage: "Usage: /srules save-current [--local] <name>" };
    let isLocal = false;
    const names: string[] = [];
    for (const token of tokens) {
      if (token === "--local") {
        if (isLocal) return { ok: false, usage: "Usage: /srules save-current [--local] <name>" };
        isLocal = true;
        continue;
      }
      names.push(token);
    }
    if (names.length !== 1) return { ok: false, usage: "Usage: /srules save-current [--local] <name>" };
    return { ok: true, isLocal, rawName: names[0] };
  }

  function handleSaveCurrentCommand(rest: string, ctx: ExtensionContext): void {
    const parsed = parseSaveCurrentArguments(rest);
    if (!parsed.ok) {
      notifyUser(ctx, parsed.usage, "warning");
      return;
    }
    const validName = sanitizePresetName(parsed.rawName);
    if (!validName) {
      notifyUser(ctx, `Invalid preset name "${parsed.rawName}". Use only letters, numbers, "-" and "_" (without .md).`, "error");
      return;
    }
    const texts = getInlineTexts(state);
    if (texts.length === 0) {
      notifyUser(ctx, "No inline rules to save. Use /srules set <text> first.", "warning");
      return;
    }
    const targetDir = parsed.isLocal ? getLocalSrulesDir(ctx.cwd) : getGlobalSrulesDir();
    const ensured = ensureDirSafe(targetDir);
    if (!ensured.ok) {
      notifyUser(ctx, `Failed to create ${targetDir}: ${ensured.message}`, "error");
      return;
    }
    const targetPath = resolveSafePresetPath(targetDir, validName);
    if (!targetPath) {
      notifyUser(ctx, `Refused unsafe path for preset "${validName}".`, "error");
      return;
    }
    try {
      fs.writeFileSync(targetPath, formatNumberedInlineInlineTexts(texts) + "\n", "utf8");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      notifyUser(ctx, `Failed to save ${targetPath}: ${msg}`, "error");
      return;
    }
    persistState({ mode: "preset", presetName: validName, presetNames: [validName], enabled: true }, ctx);
    const lenWarn = lengthWarningForContent(formatNumberedInlineInlineTexts(texts), `"${validName}"`);
    const lenNote = lenWarn ? ` ${lenWarn}` : "";
    notifyUser(ctx, `Saved ${texts.length} inline rule(s) to preset "${validName}" (${targetPath}) and activated it.${lenNote}`, "info");
  }

  function handleStatusToggleCommand(rest: string, ctx: ExtensionContext): void {
    const arg = rest.trim().toLowerCase();
    if (!arg) {
      handleStatusCommand(ctx);
      return;
    }
    if (arg !== "on" && arg !== "off" && arg !== "full" && arg !== "compact") {
      notifyUser(ctx, "Usage: /srules status [on|off|full|compact]", "warning");
      return;
    }
    const visible = arg !== "off";
    const style: "compact" | "full" = arg === "full" ? "full" : "compact";
    const writeResult = writeSrulesConfig({ statusVisible: visible, statusStyle: style });
    if (!writeResult.ok) {
      notifyUser(ctx, `Failed to save status setting: ${writeResult.message ?? "unknown error"}`, "error");
      return;
    }
    updateStatusIndicator(ctx);
    if (!visible) {
      notifyUser(ctx, "Footer status hidden.", "info");
      return;
    }
    notifyUser(ctx, style === "full" ? "Footer status: full (srules: [names] + N inline · ~tok tok)." : "Footer status: compact one-liner (srules[names]+Ni·Nt tok).", "info");
  }

  function handleToggleCommand(enabled: boolean, rest: string, ctx: ExtensionContext): void {
    if (rest.trim()) {
      notifyUser(ctx, `Usage: /srules ${enabled ? "on" : "off"}`, "warning");
      return;
    }

    persistState({ ...state, enabled }, ctx);

    const override = readLocalOverride(ctx.cwd);
    const hasOverride = override.content.trim().length > 0;

    if (!enabled) {
      notifyUser(ctx, "Session rules paused (rule kept). Use /srules on to resume.", "info");
      return;
    }

    const enabledStack = getPresetNames(state);
    if (enabledStack.length > 0) {
      notifyUser(ctx, `Session rules enabled (preset stack [${enabledStack.join(", ")}]${hasOverride ? " + local override" : ""}).`, "info");
      return;
    }
    if (getInlineTexts(state).length > 0) {
      notifyUser(ctx, `Session rules enabled (${getInlineTexts(state).length} inline rule(s)${hasOverride ? " + local override" : ""}).`, "info");
      return;
    }
    if (hasOverride) {
      notifyUser(ctx, `Session rules enabled (local override: ${override.path}).`, "info");
      return;
    }
    notifyUser(ctx, "Session rules enabled, but no active rule is set. Use /srules use <name> or /srules set <text>.", "info");
  }

  function handleDeleteCommand(rest: string, ctx: ExtensionContext): void {
    const parsed = parseDeleteArguments(rest);
    if (!parsed.ok) {
      notifyUser(ctx, parsed.usage, "warning");
      return;
    }

    const validName = sanitizePresetName(parsed.rawName);
    if (!validName) {
      notifyUser(
        ctx,
        `Invalid preset name "${parsed.rawName}". Use only letters, numbers, "-" and "_" (without .md).`,
        "error",
      );
      return;
    }

    const targetDir = parsed.isLocal ? getLocalSrulesDir(ctx.cwd) : getGlobalSrulesDir();
    const targetPath = resolveSafePresetPath(targetDir, validName);
    if (!targetPath) {
      notifyUser(ctx, `Refused unsafe path for preset "${validName}".`, "error");
      return;
    }

    if (!fs.existsSync(targetPath)) {
      notifyUser(ctx, `Preset "${validName}" not found at ${targetPath}.`, "warning");
      return;
    }

    try {
      if (!fs.statSync(targetPath).isFile()) {

[Showing lines 1-1348 of 1663 (50.0KB limit). Use offset=1349 to continue.]