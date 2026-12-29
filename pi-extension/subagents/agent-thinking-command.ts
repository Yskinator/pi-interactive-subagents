/**
 * /agent_thinking slash command: change the thinking level a named sub-agent
 * uses for the rest of the session (in-memory, like pi's own thinking controls
 * — not persisted).
 *
 * The exact analogue of /agent_model (see agent-model-command.ts), minus the
 * model-registry plumbing: thinking levels are a fixed, closed set, so there
 * is no registry lookup, no qualification, and no sort helper. The picker and
 * two-stage flow (agent picker → level picker) replicate that command's UX.
 *
 * Precedence mirrors /agent_model: a session thinking override BEATS the
 * agent's own `thinking:` frontmatter; "default"/"reset" clears the override
 * back to the inherited snapshot, then the frontmatter. There is no
 * parent-thinking fallback — thinking is never inherited from the spawner's
 * own level, only the per-agent override map propagates (via
 * PI_SUBAGENT_THINKING_OVERRIDES).
 *
 * The command module is deliberately decoupled from index.ts through the
 * `AgentThinkingCommandDeps` hooks so it stays testable without a live pi
 * session.
 */
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@mariozechner/pi-coding-agent";
import type { Component, Focusable } from "@mariozechner/pi-tui";
import { Key, matchesKey, truncateToWidth } from "@mariozechner/pi-tui";

/**
 * The thinking levels the installed pi accepts, verbatim from its own CLI
 * argument parser (`dist/cli/args.js`, VALID_THINKING_LEVELS — verified
 * against @earendil-works/pi-coding-agent; `pi --help` lists the same set,
 * `max` included). Keep in sync when bumping the pi dependency.
 *
 * Validation is against this set ONLY — never against the per-model
 * registry: pi exposes just a boolean `reasoning` flag per model, and clamps
 * unsupported levels to the model's own capability at runtime. So a level
 * that is valid for pi but unsupported by the child's model is not rejected
 * here; pi itself resolves it (see docs/models.md "Pi first clamps
 * unsupported thinking levels").
 */
export const VALID_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export function isValidThinkingLevel(level: string): boolean {
  return (VALID_THINKING_LEVELS as readonly string[]).includes(level);
}

// ── Searchable picker (agent / level selection) ─────────────────────────────

interface PickerItem {
  value: string;
  label: string;
  hint?: string;
}

/**
 * Simple searchable list picker with the same interaction model as the
 * /agent_model picker (and pi's built-in /model selector): type to filter,
 * ↑/↓ to move, enter to select, escape to cancel. Intentionally a copy of
 * the one in agent-model-command.ts rather than a shared module — the two
 * command files stay independently droppable/testable.
 */
class SearchablePickerComponent implements Component, Focusable {
  private _focused = false;
  get focused(): boolean {
    return this._focused;
  }
  set focused(v: boolean) {
    this._focused = v;
  }

  private title: string;
  private items: PickerItem[];
  private theme: Theme;
  private done: (value: string | undefined) => void;
  private searchMode = false;
  private searchText = "";
  private selectedIndex = 0;
  private cachedWidth?: number;
  private cachedLines?: string[];

  constructor(
    title: string,
    items: PickerItem[],
    theme: Theme,
    done: (value: string | undefined) => void,
    initialIndex = 0,
  ) {
    this.title = title;
    this.items = items;
    this.theme = theme;
    this.done = done;
    this.selectedIndex = Math.max(0, Math.min(initialIndex, items.length - 1));
  }

  private get filteredItems(): PickerItem[] {
    const q = this.searchText.trim().toLowerCase();
    if (!q) return this.items;
    return this.items.filter(
      (it) =>
        it.label.toLowerCase().includes(q) ||
        (it.hint ?? "").toLowerCase().includes(q),
    );
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;

    const lines: string[] = [];
    lines.push(this.theme.fg("accent", this.theme.bold(this.title)));
    lines.push("");

    if (this.searchMode) {
      const cursor = this.searchText.length > 0 ? "\x1b[7m " : "\x1b[7m_";
      lines.push(this.theme.fg("muted", "Search: ") + this.searchText + cursor + "\x1b[27m");
      lines.push("");
    }

    const filtered = this.filteredItems;
    const maxVisible = width > 80 ? 15 : 10;
    // Slide the window so the selection stays visible (the level list is
    // short, but keep the same windowing as the model picker).
    const start = Math.min(
      Math.max(0, this.selectedIndex - maxVisible + 1),
      Math.max(0, filtered.length - maxVisible),
    );
    const visible = filtered.slice(start, start + maxVisible);
    const hiddenCount = filtered.length - visible.length;
    for (let i = 0; i < visible.length; i++) {
      const item = visible[i]!;
      const isSelected = i + start === this.selectedIndex;
      const prefix = isSelected ? this.theme.fg("accent", "> ") : "  ";
      let text = prefix + this.theme.fg("accent", item.label);
      if (item.hint) text += " " + this.theme.fg("dim", `(${item.hint})`);
      lines.push(truncateToWidth(text, width));
    }
    if (hiddenCount > 0) {
      lines.push(this.theme.fg("dim", `... ${hiddenCount} more`));
    }

    lines.push("");
    lines.push(this.theme.fg("dim", "type to search • ↑↓ navigate • enter select • esc cancel"));

    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }

  handleInput(data: string): void {
    if (this.searchMode) {
      if (matchesKey(data, Key.escape)) {
        this.searchMode = false;
        this.searchText = "";
        this.selectedIndex = 0;
        this.invalidate();
        return;
      }
      if (matchesKey(data, Key.backspace)) {
        this.searchText = this.searchText.slice(0, -1);
        this.selectedIndex = 0;
      } else if (matchesKey(data, Key.enter)) {
        this.select();
        return;
      } else if (data.length === 1 && data >= " " && data <= "~") {
        this.searchText += data;
        this.selectedIndex = 0;
      }
      this.invalidate();
      return;
    }

    if (matchesKey(data, Key.escape)) {
      this.done(undefined);
      return;
    }
    if (matchesKey(data, Key.up)) {
      const filtered = this.filteredItems;
      if (filtered.length > 0) {
        this.selectedIndex =
          this.selectedIndex === 0 ? filtered.length - 1 : this.selectedIndex - 1;
        this.invalidate();
      }
      return;
    }
    if (matchesKey(data, Key.down)) {
      const filtered = this.filteredItems;
      if (filtered.length > 0) {
        this.selectedIndex =
          this.selectedIndex === filtered.length - 1 ? 0 : this.selectedIndex + 1;
        this.invalidate();
      }
      return;
    }
    if (matchesKey(data, Key.enter)) {
      this.select();
      return;
    }
    // Any printable character starts a search
    if (data.length === 1 && data >= " " && data <= "~") {
      this.searchMode = true;
      this.searchText = data;
      this.selectedIndex = 0;
      this.invalidate();
    }
  }

  private select(): void {
    const filtered = this.filteredItems;
    const item = filtered[this.selectedIndex];
    if (item) {
      this.done(item.value);
    }
  }
}

// ── Command registration ─────────────────────────────────────────────────────

export interface ThinkingAgentProfile {
  name: string;
  /** Agent-file default thinking level, or undefined when the file sets none. */
  thinking?: string;
}

/**
 * Hooks into index.ts the command needs. `sessionId` is always the calling
 * session's id (ctx.sessionManager.getSessionId()); overrides are per-session
 * in index.ts and fall back to the spawner-inherited snapshot.
 */
export interface AgentThinkingCommandDeps {
  /** Discovered agent profiles (already filtered by the spawn allowlist). */
  listAgents: () => ThinkingAgentProfile[];
  /** Current effective override for an agent (per-session, then inherited). */
  getOverride: (sessionId: string | undefined, agentName: string | undefined) => string | undefined;
  /** This session's own (explicitly set) override, without the inherited fallback. */
  getSessionOverride: (sessionId: string | undefined, agentName: string | undefined) => string | undefined;
  /** The spawner-inherited snapshot entry only (what applies after a clear when a session override is set). */
  getInheritedOverride: (sessionId: string | undefined, agentName: string | undefined) => string | undefined;
  /** Set, or clear with "default", this session's override for an agent. */
  setOverride: (sessionId: string | undefined, agentName: string, level: string) => void;
}

/** Apply a thinking-level selection: validate against pi's level set, store. */
function applyThinkingOverride(
  ctx: ExtensionCommandContext,
  deps: AgentThinkingCommandDeps,
  sessionId: string | undefined,
  agent: ThinkingAgentProfile,
  level: string,
): void {
  if (level === "default" || level === "reset") {
    deps.setOverride(sessionId, agent.name, "default");
    // Clearing the per-session entry may still leave the spawner-inherited
    // snapshot in effect for this agent — report what will actually happen.
    const fallback = deps.getOverride(sessionId, agent.name);
    ctx.ui.notify(
      fallback
        ? `${agent.name} will use thinking level ${fallback} (inherited from spawner).`
        : `${agent.name} will use its default thinking (${agent.thinking || "none"}).`,
      "info",
    );
    return;
  }

  if (!isValidThinkingLevel(level)) {
    ctx.ui.notify(
      `Unknown thinking level "${level}". Valid levels: ${VALID_THINKING_LEVELS.join(", ")}.`,
      "error",
    );
    return;
  }

  deps.setOverride(sessionId, agent.name, level);
  ctx.ui.notify(`${agent.name} will use thinking level ${level} for the rest of this session.`, "info");
}

export function registerAgentThinkingCommand(
  pi: ExtensionAPI,
  deps: AgentThinkingCommandDeps,
): void {
  pi.registerCommand("agent_thinking", {
    description:
      "Set the thinking level a sub-agent uses for the rest of the session",
    getArgumentCompletions: (prefix: string) => {
      const parts = prefix.trimStart().split(/\s+/).filter(Boolean);
      if (parts.length === 0 || (parts.length === 1 && !prefix.includes(" "))) {
        // First argument: agent names
        const items = deps
          .listAgents()
          .map((a) => ({ value: a.name, label: a.name }))
          .filter((it) => it.value.startsWith(parts[0] ?? ""));
        if (items.length > 0) return items;
      }
      if (parts.length === 2 && prefix.includes(" ")) {
        // Second argument: the fixed valid-level list (no registry needed —
        // thinking levels are a closed set pi itself defines).
        const items = VALID_THINKING_LEVELS
          .map((l) => ({ value: l, label: l }))
          .filter((it) => it.value.startsWith(parts[1] ?? ""));
        if (items.length > 0) return items;
      }
      return null;
    },
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const agentName = parts[0];
      const levelArg = parts.slice(1).join(" ");

      const agents = deps.listAgents();
      const agent = agentName ? agents.find((a) => a.name === agentName) : undefined;

      if (agentName && !agent) {
        const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
        ctx.ui.notify(`Unknown agent "${agentName}". Available agents: ${available}.`, "error");
        return;
      }

      const sessionId = ctx.sessionManager.getSessionId();

      // Full form: /agent_thinking <agent> <level> — works in any mode.
      if (agent && levelArg) {
        applyThinkingOverride(ctx, deps, sessionId, agent, levelArg);
        return;
      }

      if (!ctx.hasUI) {
        ctx.ui.notify(
          agent
            ? "agent_thinking requires TUI mode to pick a thinking level. Usage: /agent_thinking <agent> <level>"
            : "agent_thinking requires TUI mode to pick an agent. Usage: /agent_thinking <agent> <level>",
          "warning",
        );
        return;
      }

      // Stage 1: pick the agent if not given.
      let target = agent;
      if (!target) {
        const items: PickerItem[] = agents.map((a) => {
          const override = deps.getOverride(sessionId, a.name);
          const sessionOverride = override
            ? deps.getSessionOverride(sessionId, a.name)
            : undefined;
          return {
            value: a.name,
            label: a.name,
            hint: override
              ? `thinking: ${override} (${
                  sessionOverride ? "session override" : "inherited from spawner"
                })`
              : `thinking: ${a.thinking || "(none)"} (default)`,
          };
        });
        if (items.length === 0) {
          ctx.ui.notify("No subagents found.", "info");
          return;
        }
        const picked = await ctx.ui.custom<string | undefined>(
          (_tui, theme, _kb, done) =>
            new SearchablePickerComponent("Select subagent", items, theme, done),
        );
        if (!picked) return;
        target = agents.find((a) => a.name === picked);
        if (!target) return;
      }

      // Stage 2: pick the thinking level.
      const levelItems: PickerItem[] = VALID_THINKING_LEVELS.map((l) => ({
        value: l,
        label: l,
      }));
      // What "default" actually yields: clearing removes only the per-session
      // entry, so the spawner-inherited snapshot (if any) still applies and
      // beats the agent-file default — the hint must promise the level the
      // user gets after clearing, not merely the frontmatter value.
      const inherited = deps.getInheritedOverride(sessionId, target.name);
      const items: PickerItem[] = [
        {
          value: "default",
          label: "default",
          hint: inherited
            ? `use ${inherited} (inherited from spawner)`
            : `use ${target.thinking || "(none)"} from ${target.name}`,
        },
        ...levelItems,
      ];
      // Preselect the current effective level (override, else agent default).
      const currentLevel = deps.getOverride(sessionId, target.name) ?? target.thinking;
      const currentIndex = currentLevel
        ? levelItems.findIndex((it) => it.value === currentLevel)
        : -1;
      const picked = await ctx.ui.custom<string | undefined>(
        (_tui, theme, _kb, done) =>
          new SearchablePickerComponent(
            `Select thinking level for ${target.name}`,
            items,
            theme,
            done,
            // +1 because "default" is at index 0
            currentIndex >= 0 ? currentIndex + 1 : 0,
          ),
      );
      if (!picked) return;
      applyThinkingOverride(ctx, deps, sessionId, target, picked);
    },
  });
}
