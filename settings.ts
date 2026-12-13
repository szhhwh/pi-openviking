/**
 * The OpenViking panel: `/viking` opens it, and it is the only user surface
 * besides the footer.
 *
 * Structure is task-oriented and two levels deep. The top level lists six
 * editable sections plus diagnostics; each section opens its own settings list
 * with the current values, so the panel never shows more than one area's worth
 * of rows at a time. Actions (commit, doctor) live in the section where a user
 * would look for them instead of in slash-command subcommands.
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectivePeerId } from "./shared/workspace-peer.mjs";
import { PI_SETTING_KEYS } from "./lib/pi-settings.mjs";

type SettingItem = {
  id: string;
  label: string;
  currentValue: string;
  description?: string;
  values?: string[];
  presets?: number[];
};

import {
  DEFAULT_DEBUG_LOG_PATH,
  EXTENSION_ROOT,
  EXTENSION_VERSION,
  STATUS_BAR_LEVELS,
  type OVConfig,
} from "./config.js";

const execFileAsync = promisify(execFile) as (
  file: string,
  args: string[],
  options: Record<string, unknown>,
) => Promise<{ stdout: string; stderr: string }>;

/** Read-only facts shown in the Diagnostics section. */
export interface DiagnosticsSnapshot {
  connected: boolean;
  endpoint: string;
  authMode: string;
  sessionId: string | null;
  peerId: string;
  recallScope: string;
  syncedEntries: number;
  pendingCount: number;
  debugLogPath: string;
  takeoverEnabled: boolean;
  takeoverCovered: number;
  takeoverSeen: number;
  pendingTokens: number;
  /** True while the fire-and-forget startup chain is still running. */
  starting: boolean;
}

export interface VikingSettingsOptions {
  config: OVConfig;
  snapshot: DiagnosticsSnapshot;
  /** Current session-scoped injection switch (true = disabled). */
  recallDisabled: boolean;
  /** Live toggle for the session-scoped switch. Not persisted. */
  onRecallToggle: (disabled: boolean) => void;
  /** Flush pending writes and commit; resolves with the outcome. */
  onCommit: () => Promise<{ ok: boolean; detail?: string }>;
  /** Persist one changed setting, keyed by its item id. */
  onPersist: (config: OVConfig, key: string) => boolean;
}

interface PageContext {
  ctx: ExtensionContext;
  opts: VikingSettingsOptions;
}

interface SectionSpec {
  id: string;
  title: string;
  summary: () => string;
  items: () => SettingItem[];
}

/** Session-only item id: never written to the settings file. */
const RECALL_INJECT_ID = "__session.context_injection";

type SettingKey = (typeof PI_SETTING_KEYS)[number];
type ItemId = SettingKey | "commitNow" | "doctor" | `diag${string}` | typeof RECALL_INJECT_ID;

/**
 * Type the ids of a section's rows against the canonical key list. Actions and
 * diagnostic rows are explicitly allowed; everything else must be a setting
 * key, so a renamed row fails typechecking instead of silently doing nothing.
 */
function sectionItems(items: Array<Omit<SettingItem, "id"> & { id: ItemId }>): SettingItem[] {
  return items;
}

const RECALL_INJECT_DESC =
  "Session only. When off, no <openviking-context> block (recall, profile, archive overview) " +
  "is injected into prompts. Capture and context takeover keep running.";

function onOff(value: boolean): string {
  return value ? "on" : "off";
}

function asInt(value: string): number {
  return Math.round(Number(value));
}

function presetsWithCurrent(currentValue: string, defaults: number[]): number[] {
  const current = Number(currentValue);
  const set = new Set<number>(defaults);
  if (Number.isFinite(current)) set.add(current);
  return [...set].sort((a, b) => a - b);
}

function numericSubmenu(defaults: number[], _unit = ""): number[] {
  return defaults;
}

function infoItem<Id extends ItemId>(
  id: Id,
  label: string,
  value: string,
  description = "Read-only.",
): Omit<SettingItem, "id"> & { id: Id } {
  return { id, label, currentValue: value, description };
}

/** Run the full doctor report in a child process and page its output. */
const DOCTOR_CACHE_MS = 60_000;
let doctorReportPromise: Promise<string> | null = null;
let doctorReportAt = 0;

/**
 * One doctor run per minute, shared across pagers and panel opens. Esc +
 * reopen reuses the result (and an explicit `r` in the pager forces a rerun),
 * so a report never turns into a burst of child processes.
 */
function doctorReport(force = false): Promise<string> {
  const stale = Date.now() - doctorReportAt > DOCTOR_CACHE_MS;
  if (force || !doctorReportPromise || stale) {
    doctorReportAt = Date.now();
    doctorReportPromise = runDoctorReport().finally(() => {
      doctorReportAt = Date.now();
    });
  }
  return doctorReportPromise;
}

async function runDoctorReport(): Promise<string> {
  const script = join(EXTENSION_ROOT, "scripts", "doctor.mjs");
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [script, "--no-color"],
      { timeout: 90_000, maxBuffer: 8 * 1024 * 1024, env: process.env },
    );
    return (stdout || stderr).trim() || "(doctor produced no output)";
  } catch (error: any) {
    const output = [error?.stdout, error?.stderr].filter(Boolean).join("\n").trim();
    return output || `doctor failed: ${error?.message ?? error}`;
  }
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function sessionSection(page: PageContext): SectionSpec {
  return {
    id: "session",
    title: "Session",
    summary: () => (page.opts.recallDisabled ? "injection off" : "injection on"),
    items: () => sectionItems([
      {
        id: RECALL_INJECT_ID,
        label: "context injection",
        currentValue: onOff(!page.opts.recallDisabled),
        values: ["on", "off"],
        description: RECALL_INJECT_DESC,
      },
      {
        id: "commitNow",
        label: "commit now",
        currentValue: "enter",
        description:
          "Flush pending writes and commit this session, so OpenViking extracts long-term memory now " +
          "instead of waiting for the automatic threshold.",
      },
    ]),
  };
}

function captureSection(page: PageContext): SectionSpec {
  const { config } = page.opts;
  return {
    id: "capture",
    title: "Capture",
    summary: () => onOff(config.autoCapture),
    items: () => sectionItems([
      {
        id: "autoCapture",
        label: "capture conversation turns",
        currentValue: onOff(config.autoCapture),
        values: ["on", "off"],
        description: "Stream every conversation turn into the OpenViking session so commits can extract memory.",
      },
      {
        id: "captureAssistantTurns",
        label: "include assistant replies",
        currentValue: onOff(config.captureAssistantTurns),
        values: ["on", "off"],
        description: "Capture assistant replies in addition to user messages.",
      },
      {
        id: "captureToolResults",
        label: "include tool results",
        currentValue: onOff(config.captureToolResults),
        values: ["on", "off"],
        description: "Also capture tool output. Heavier, but preserves what the agent actually did.",
      },
      {
        id: "commitTokenThreshold",
        label: "auto-commit at",
        currentValue: String(config.commitTokenThreshold),
        presets: numericSubmenu([10000, 20000, 30000, 50000, 100000], "tokens"),
        description: "Synced token pressure that triggers an automatic commit (memory extraction).",
      },
      {
        id: "commitKeepRecentCount",
        label: "keep recent after commit",
        currentValue: String(config.commitKeepRecentCount),
        presets: numericSubmenu([3, 5, 10, 20], "messages"),
        description: "How many recent messages stay in the live session after a commit.",
      },
    ]),
  };
}

function recallSection(page: PageContext): SectionSpec {
  const { config } = page.opts;
  return {
    id: "recall",
    title: "Recall",
    summary: () => `${config.recallTokenBudget} tok · ${config.scoreThreshold}`,
    items: () => sectionItems([
      {
        id: "recallTokenBudget",
        label: "injection token budget",
        currentValue: String(config.recallTokenBudget),
        presets: numericSubmenu([500, 1000, 2000, 3000, 4000, 8000], "tokens"),
        description: "Token budget for the <openviking-context> block injected with each prompt.",
      },
      {
        id: "recallLimit",
        label: "result quota",
        currentValue: String(config.recallLimit),
        presets: numericSubmenu([3, 6, 10, 15, 20, 30], "results"),
        description: "How many memories recall asks for. Each coding category keeps its own slot.",
      },
      {
        id: "scoreThreshold",
        label: "minimum score",
        currentValue: String(config.scoreThreshold),
        presets: numericSubmenu([0.2, 0.35, 0.5, 0.65, 0.8]),
        description: "Minimum similarity for a memory to be recalled. Higher means fewer, sharper matches.",
      },
      {
        id: "recallMaxContentChars",
        label: "abstract length cap",
        currentValue: String(config.recallMaxContentChars),
        presets: numericSubmenu([200, 500, 1000, 2000, 4000], "chars"),
        description: "Per-result character cap for the abstracts shown to the model.",
      },
      {
        id: "recallPreferAbstract",
        label: "prefer abstracts",
        currentValue: onOff(config.recallPreferAbstract),
        values: ["on", "off"],
        description: "Prefer compact L0 abstracts over full content in recall results.",
      },
      {
        id: "minQueryLength",
        label: "skip prompts shorter than",
        currentValue: String(config.minQueryLength),
        presets: numericSubmenu([1, 3, 5, 10, 20], "chars"),
        description: "Prompts shorter than this skip the recall search entirely.",
      },
      {
        id: "recallQueryExpansion",
        label: "query expansion",
        currentValue: config.recallQueryExpansion,
        values: ["auto", "off"],
        description:
          "Server-side query expansion before retrieval. Costs one model call of latency; auto lets the server decide.",
      },
      {
        id: "recallLedger",
        label: "injection ledger",
        currentValue: onOff(config.recallLedger),
        values: ["on", "off"],
        description:
          "Replay the exact recall blocks previously sent with historical messages so provider prompt caches keep hitting.",
      },
    ]),
  };
}

function contextSection(page: PageContext): SectionSpec {
  const { config } = page.opts;
  return {
    id: "context",
    title: "Context",
    summary: () => `${config.takeoverEnabled ? "takeover on" : "takeover off"} · keep ${config.takeoverKeepRecentTurns}`,
    items: () => sectionItems([
      {
        id: "takeoverEnabled",
        label: "context takeover",
        currentValue: onOff(config.takeoverEnabled),
        values: ["on", "off"],
        description:
          "Represent committed history with the OpenViking archive overview instead of pi compaction. " +
          "Best changed at session start.",
      },
      {
        id: "takeoverTokenThreshold",
        label: "takeover at",
        currentValue: String(config.takeoverTokenThreshold),
        presets: numericSubmenu([10000, 20000, 30000, 50000, 100000], "tokens"),
        description: "Synced token pressure required before takeover advances the context boundary.",
      },
      {
        id: "takeoverKeepRecentTurns",
        label: "keep recent turns",
        currentValue: String(config.takeoverKeepRecentTurns),
        presets: numericSubmenu([1, 2, 3, 5, 8], "turns"),
        description: "Recent user turns kept at full fidelity once takeover is active.",
      },
      {
        id: "takeoverOverviewBudget",
        label: "overview budget",
        currentValue: String(config.takeoverOverviewBudget),
        presets: numericSubmenu([1000, 2000, 3000, 5000, 8000], "tokens"),
        description: "Token budget for the injected archive overview message.",
      },
      {
        id: "profileTokenBudget",
        label: "profile budget",
        currentValue: String(config.profileTokenBudget),
        presets: numericSubmenu([2000, 5000, 10000, 20000], "tokens"),
        description: "Token budget for the user-profile block injected at session start.",
      },
      {
        id: "resumeContextBudget",
        label: "resume budget",
        currentValue: String(config.resumeContextBudget),
        presets: numericSubmenu([8000, 16000, 32000, 64000], "tokens"),
        description: "Token budget for the archive overview fetched when resuming a committed session.",
      },
    ]),
  };
}

function interfaceSection(page: PageContext): SectionSpec {
  const { config } = page.opts;
  return {
    id: "interface",
    title: "Interface",
    summary: () => `${config.statusBarLevel} · ${config.logLevel}`,
    items: () => sectionItems([
      {
        id: "statusBarLevel",
        label: "footer status bar",
        currentValue: config.statusBarLevel,
        values: [...STATUS_BAR_LEVELS],
        description:
          "hidden: no segment. minimal: connection and anomalies only. standard: sync, takeover coverage " +
          "and token pressure. verbose: adds labels and the session id.",
      },
      {
        id: "logLevel",
        label: "notification level",
        currentValue: config.logLevel,
        values: ["silent", "error", "info"],
        description: "Verbosity of the startup notices OpenViking prints in pi's UI.",
      },
    ]),
  };
}

function diagnosticsSection(page: PageContext): SectionSpec {
  const { config } = page.opts;
  const snapshot = page.opts.snapshot;
  return {
    id: "diagnostics",
    title: "Diagnostics",
    summary: () => snapshot.starting
      ? "◌ starting"
      : `${snapshot.connected ? "● reachable" : "○ offline"} · ${snapshot.pendingCount} pending`,
    items: () => {
      const status = snapshot.starting ? "◌ starting" : snapshot.connected ? "●" : "○";
      // Config-derived rows read the live object, so a change made in Advanced
      // is reflected here immediately. Counts and connection state stay as the
      // snapshot taken when the panel opened.
      const takeover = config.takeoverEnabled
        ? `${snapshot.takeoverCovered}/${snapshot.takeoverSeen} turns · ${snapshot.pendingTokens} tokens pending`
        : "off";

      return sectionItems([
        {
          id: "doctor",
          label: "run full doctor",
          currentValue: "enter",
          description:
            "Check the environment, server connection, configuration sources and local activity, then show the report here.",
        },
        infoItem("diagServer", "server", `${status} ${snapshot.endpoint}`),
        infoItem("diagAuth", "authentication", config.authMode || "api_key"),
        infoItem("diagSession", "session", snapshot.sessionId ? `${snapshot.sessionId.slice(0, 12)}…` : "none"),
        infoItem("diagSynced", "synced entries", String(snapshot.syncedEntries)),
        infoItem("diagPeer", "actor peer", config.peerId || "(none)"),
        infoItem("diagScope", "recall scope", config.recallPeerScope),
        infoItem("diagTakeover", "takeover", takeover),
        infoItem("diagPending", "pending queue", `${snapshot.pendingCount} queued`),
        infoItem("diagLog", "debug log", config.debugLogPath || "off"),
      ]);
    },
  };
}

function advancedSection(page: PageContext): SectionSpec {
  const { config } = page.opts;
  return {
    id: "advanced",
    title: "Advanced",
    summary: () => `${config.recallPeerScope} · ${config.workspacePeer ? "peer auto" : "peer off"}`,
    items: () => sectionItems([
      {
        id: "workspacePeer",
        label: "derive peer from workspace",
        currentValue: onOff(config.workspacePeer),
        values: ["on", "off"],
        description: "Derive the actor peer from the workspace's git identity when no explicit peer is set.",
      },
      {
        id: "recallPeerScope",
        label: "recall peer scope",
        currentValue: config.recallPeerScope,
        values: ["all", "actor"],
        description:
          "all: recall other projects' memories with a score penalty. actor: only global memory plus the current workspace.",
      },
      {
        id: "captureMaxLength",
        label: "capture max turn size",
        currentValue: String(config.captureMaxLength),
        presets: numericSubmenu([8000, 16000, 24000, 48000, 96000], "chars"),
        description: "Upper bound on a single captured turn.",
      },
      {
        id: "captureToolMaxChars",
        label: "tool output cap",
        currentValue: String(config.captureToolMaxChars),
        presets: numericSubmenu([100000, 500000, 1000000], "chars"),
        description: "Guard against pathological tool output; the server still owns normal truncation.",
      },
      {
        id: "takeoverOverviewPollMs",
        label: "overview poll interval",
        currentValue: String(config.takeoverOverviewPollMs),
        presets: numericSubmenu([500, 1000, 2000, 5000], "ms"),
        description: "Delay between archive-overview polls after a takeover commit.",
      },
      {
        id: "takeoverOverviewPollMax",
        label: "overview poll attempts",
        currentValue: String(config.takeoverOverviewPollMax),
        presets: numericSubmenu([5, 10, 15, 30]),
        description: "How many times takeover polls for the archive overview before giving up for this turn.",
      },
      {
        id: "bypassSession",
        label: "bypass memory here",
        currentValue: onOff(config.bypassSession),
        values: ["on", "off"],
        description: "Do not capture or recall anything while working in this workspace.",
      },
      {
        id: "debug",
        label: "debug log",
        currentValue: onOff(config.debug),
        values: ["on", "off"],
        description: "Write JSON Lines debug records to the debug log path shown in Diagnostics.",
      },
    ]),
  };
}

// ---------------------------------------------------------------------------
// Change handling
// ---------------------------------------------------------------------------

type Setter = (config: OVConfig, value: string) => void;

/** Re-resolve the effective peer after the derivation switch changes. */
function recomputePeer(config: OVConfig): void {
  const effective = resolveEffectivePeerId({
    cfg: { ...config, peerId: config.explicitPeerId || "" },
    cwd: process.cwd(),
  });
  config.peerId = effective.peerId;
  config.legacyPeerId = effective.legacyPeerId;
}

/**
 * One setter per editable id. Keeping this as a table instead of a 30-arm
 * switch makes drift visible: `openVikingSettings` checks every section item
 * against these keys, so a renamed row cannot silently stop persisting.
 */
const SETTERS: Record<SettingKey, Setter> = {
  autoCapture: (c, v) => { c.autoCapture = v === "on"; },
  captureAssistantTurns: (c, v) => { c.captureAssistantTurns = v === "on"; },
  captureToolResults: (c, v) => { c.captureToolResults = v === "on"; },
  commitTokenThreshold: (c, v) => { c.commitTokenThreshold = asInt(v); },
  commitKeepRecentCount: (c, v) => { c.commitKeepRecentCount = asInt(v); },
  recallTokenBudget: (c, v) => { c.recallTokenBudget = asInt(v); },
  recallLimit: (c, v) => { c.recallLimit = asInt(v); },
  scoreThreshold: (c, v) => { c.scoreThreshold = Number(v); },
  recallMaxContentChars: (c, v) => { c.recallMaxContentChars = asInt(v); },
  recallPreferAbstract: (c, v) => { c.recallPreferAbstract = v === "on"; },
  minQueryLength: (c, v) => { c.minQueryLength = asInt(v); },
  recallQueryExpansion: (c, v) => { c.recallQueryExpansion = v === "off" ? "off" : "auto"; },
  recallLedger: (c, v) => { c.recallLedger = v === "on"; },
  takeoverEnabled: (c, v) => { c.takeoverEnabled = v === "on"; },
  takeoverTokenThreshold: (c, v) => { c.takeoverTokenThreshold = asInt(v); },
  takeoverKeepRecentTurns: (c, v) => { c.takeoverKeepRecentTurns = asInt(v); },
  takeoverOverviewBudget: (c, v) => { c.takeoverOverviewBudget = asInt(v); },
  profileTokenBudget: (c, v) => { c.profileTokenBudget = asInt(v); },
  resumeContextBudget: (c, v) => { c.resumeContextBudget = asInt(v); },
  statusBarLevel: (c, v) => {
    c.statusBarLevel = ((STATUS_BAR_LEVELS as readonly string[]).includes(v) ? v : "standard") as OVConfig["statusBarLevel"];
  },
  logLevel: (c, v) => {
    c.logLevel = v === "silent" ? "silent" : v === "info" ? "info" : "error";
  },
  workspacePeer: (c, v) => {
    c.workspacePeer = v === "on";
    recomputePeer(c);
  },
  recallPeerScope: (c, v) => { c.recallPeerScope = v === "actor" ? "actor" : "all"; },
  captureMaxLength: (c, v) => { c.captureMaxLength = asInt(v); },
  captureToolMaxChars: (c, v) => { c.captureToolMaxChars = asInt(v); },
  takeoverOverviewPollMs: (c, v) => { c.takeoverOverviewPollMs = asInt(v); },
  takeoverOverviewPollMax: (c, v) => { c.takeoverOverviewPollMax = asInt(v); },
  bypassSession: (c, v) => { c.bypassSession = v === "on"; },
  debug: (c, v) => {
    c.debug = v === "on";
    c.debugLogPath = c.debug ? (c.debugLogPath || DEFAULT_DEBUG_LOG_PATH) : "";
  },
};

function applyChange(page: PageContext, id: string, newValue: string): void {
  const { config } = page.opts;

  if (id === RECALL_INJECT_ID) {
    const disabled = newValue === "off";
    page.opts.recallDisabled = disabled;
    page.opts.onRecallToggle(disabled);
    return;
  }

  if (!Object.prototype.hasOwnProperty.call(SETTERS, id)) return;
  SETTERS[id as SettingKey](config, newValue);

  if (!page.opts.onPersist(config, id)) {
    page.ctx?.ui?.notify(
      "OpenViking: could not write the settings file (change applies to this session only)",
      "warning",
    );
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function nonTuiSummary(opts: VikingSettingsOptions): string {
  const snapshot = opts.snapshot;
  const state = snapshot.starting ? "starting" : snapshot.connected ? "connected" : "disconnected";
  return `OpenViking: ${state} | session: ${
    snapshot.sessionId?.slice(0, 12) ?? "none"
  } | injection: ${opts.recallDisabled ? "off" : "on"} | pending: ${snapshot.pendingCount}`;
}

export async function openVikingSettings(ctx: ExtensionContext, opts: VikingSettingsOptions): Promise<void> {
  if (!ctx?.hasUI || typeof ctx.ui?.select !== "function") {
    ctx?.ui?.notify(nonTuiSummary(opts), "info");
    return;
  }

  const page: PageContext = { ctx, opts };
  const sections = [sessionSection(page), captureSection(page), recallSection(page),
    contextSection(page), interfaceSection(page), diagnosticsSection(page), advancedSection(page)];

  while (true) {
    const labels = sections.map((section) => `${section.title} · ${section.summary()}`);
    const selected = await ctx.ui.select(`OpenViking v${EXTENSION_VERSION} · ${nonTuiSummary(opts)}`, labels);
    const section = sections[labels.indexOf(selected)];
    if (!section) return;

    while (true) {
      const items = section.items();
      const itemLabels = items.map((item) => `${item.label} · ${item.currentValue}`);
      const selectedItem = await ctx.ui.select(section.title, itemLabels);
      const item = items[itemLabels.indexOf(selectedItem)];
      if (!item) break;

      if (item.id === "commitNow") {
        ctx.ui.notify("OpenViking: committing…", "info");
        void opts.onCommit().then((result) => ctx.ui.notify(
          result.ok ? `OpenViking: committed${result.detail ? ` (${result.detail})` : ""}`
            : `OpenViking: commit failed${result.detail ? ` — ${result.detail}` : ""}`,
          result.ok ? "info" : "error",
        )).catch((error: unknown) => ctx.ui.notify(`OpenViking: commit failed — ${error instanceof Error ? error.message : String(error)}`, "error"));
        continue;
      }
      if (item.id === "doctor") {
        ctx.ui.notify("OpenViking: running doctor…", "info");
        const report = await doctorReport();
        await ctx.ui.select("OpenViking doctor · Esc to go back", report.split("\n").map((line) => line || " "));
        continue;
      }
      const values = item.values ?? (item.presets && presetsWithCurrent(item.currentValue, item.presets).map(String));
      if (!values) {
        if (item.description) ctx.ui.notify(item.description, "info");
        continue;
      }
      const value = await ctx.ui.select(`${item.label} · ${item.description ?? ""}`, values);
      if (value !== undefined && value !== item.currentValue) applyChange(page, item.id, value);
    }
  }
}
