// A server's BGS objectives: what its admins or BGS managers ask the squadron to do in a system
// (attack or defend a faction: raise or lower its influence, bring a state about or prevent it,
// win or lose a conflict). They are set from EDCH (api.ts), kept by the bot in #edch-sync (one
// pinned message per objective, the JSON in it is what the bot reads back) and shown to everyone
// in one "Objectives" post in #edch-bgs, kept up to date with each system's influence from EDCN.

import type { EdcnFactionSystem } from "./edcn.js";
import { EMBED_COLOR } from "./summary.js";
import type { DiscordApi, MessagePayload } from "./types.js";

export const OBJECTIVE_KINDS = ["attack", "defence"] as const;
export type ObjectiveKind = (typeof OBJECTIVE_KINDS)[number];

/** What is asked of the faction. */
export const OBJECTIVE_GOALS = [
  "raiseInfluence",
  "lowerInfluence",
  "reachState",
  "avoidState",
  "winConflict",
  "loseConflict",
] as const;
export type ObjectiveGoal = (typeof OBJECTIVE_GOALS)[number];

/** Faction states an objective can aim at, as the game names them in English (EDCH translates them). */
export const FACTION_STATES = [
  "Blight",
  "Boom",
  "Bust",
  "Civil Liberty",
  "Civil Unrest",
  "Civil War",
  "Drought",
  "Election",
  "Expansion",
  "Famine",
  "Infrastructure Failure",
  "Investment",
  "Lockdown",
  "Natural Disaster",
  "Outbreak",
  "Pirate Attack",
  "Public Holiday",
  "Retreat",
  "Terrorism",
  "War",
] as const;

export const PRIORITIES = ["high", "normal"] as const;
export type Priority = (typeof PRIORITIES)[number];

/** Objectives a server keeps at once (each is a pinned message; Discord allows 50 pins). */
export const MAX_OBJECTIVES = 25;
export const MAX_DESCRIPTION = 500;
const MAX_NAME = 100;
const OBJECTIVE_MARK = '"edch":"objective"';
export const OBJECTIVES_TITLE = "🎯 Objectives";

/** An objective as the bot keeps it. */
export interface Objective {
  /** The message holding it in #edch-sync. */
  id: string;
  system: string;
  faction: string;
  kind: ObjectiveKind;
  goal: ObjectiveGoal;
  /** The state aimed at, for reachState and avoidState. */
  state?: string;
  /** The influence to reach (raiseInfluence) or to bring the faction under (lowerInfluence), percent. */
  target?: number;
  priority: Priority;
  /** The day it must be done by (YYYY-MM-DD). */
  deadline?: string;
  description: string;
  /** Who set it or last changed it (Discord member id). */
  author: string;
  created: string;
  updated: string;
  done: boolean;
}

/** What EDCH sends to create or change one: an objective without what the bot sets itself. */
export type ObjectiveFields = Omit<Objective, "id" | "author" | "created" | "updated">;

const text = (value: unknown, max: number) =>
  typeof value === "string" && value.trim().length > 0 && value.trim().length <= max ? value.trim() : null;
const oneOf = <T extends string>(list: readonly T[], value: unknown): T | null =>
  list.includes(value as T) ? (value as T) : null;

/** Checks what EDCH sent: the objective's fields, or null when something is missing or wrong. */
export function checkObjective(raw: unknown): ObjectiveFields | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const system = text(r.system, MAX_NAME);
  const faction = text(r.faction, MAX_NAME);
  const kind = oneOf(OBJECTIVE_KINDS, r.kind);
  const goal = oneOf(OBJECTIVE_GOALS, r.goal);
  const priority = oneOf(PRIORITIES, r.priority ?? "normal");
  if (!system || !faction || !kind || !goal || !priority) return null;
  const withState = goal === "reachState" || goal === "avoidState";
  const state = withState ? oneOf(FACTION_STATES, r.state) : null;
  if (withState && !state) return null;
  const withTarget = goal === "raiseInfluence" || goal === "lowerInfluence";
  let target: number | undefined;
  if (withTarget && r.target !== undefined && r.target !== null && r.target !== "") {
    const value = Number(r.target);
    if (!Number.isFinite(value) || value < 0 || value > 100) return null;
    target = Math.round(value * 10) / 10;
  }
  let deadline: string | undefined;
  if (r.deadline !== undefined && r.deadline !== null && r.deadline !== "") {
    if (
      typeof r.deadline !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(r.deadline) ||
      !Number.isFinite(Date.parse(r.deadline))
    )
      return null;
    deadline = r.deadline;
  }
  const description = typeof r.description === "string" ? r.description.trim() : "";
  if (description.length > MAX_DESCRIPTION) return null;
  return {
    system,
    faction,
    kind,
    goal,
    state: state ?? undefined,
    target,
    priority,
    deadline,
    description,
    done: r.done === true,
  };
}

const GOAL_TEXT: Record<ObjectiveGoal, string> = {
  raiseInfluence: "raise the influence of",
  lowerInfluence: "lower the influence of",
  reachState: "bring about",
  avoidState: "prevent",
  winConflict: "win the conflict for",
  loseConflict: "make lose its conflict:",
};

/** What is asked, in a few words: "raise the influence of **X** to 40 %", "bring about **Boom** for **X**". */
export function goalText(o: Pick<Objective, "goal" | "faction" | "state" | "target">): string {
  if (o.goal === "reachState" || o.goal === "avoidState")
    return `${GOAL_TEXT[o.goal]} **${o.state}** for **${o.faction}**`;
  const target = o.target !== undefined ? ` ${o.goal === "raiseInfluence" ? "to" : "under"} ${o.target} %` : "";
  return `${GOAL_TEXT[o.goal]} **${o.faction}**${target}`;
}

/** The pinned message's text: a readable line, then the JSON the bot reads back. */
export function objectiveMessage(o: Objective): string {
  const { id: _id, ...kept } = o;
  const json = JSON.stringify({ edch: "objective", v: 1, ...kept });
  const head = `${o.kind === "attack" ? "⚔️ Attack" : "🛡️ Defence"} · **${o.system}** · ${goalText(o)}${o.done ? " · ✅ done" : ""}`;
  return `${head}\n\`\`\`json\n${json}\n\`\`\``;
}

/** The objectives kept in the channel by the bot (`botId`), not done first, then high priority, then by deadline. */
export async function readObjectives(api: DiscordApi, channelId: string, botId: string): Promise<Objective[]> {
  const found: Objective[] = [];
  for (const message of await api.pinnedMessages(channelId)) {
    if (message.author.id !== botId || !message.content.includes(OBJECTIVE_MARK)) continue;
    const json = /```json\n([\s\S]*?)\n```/.exec(message.content)?.[1];
    try {
      const raw = JSON.parse(json ?? "");
      const fields = checkObjective(raw);
      if (!fields) continue;
      found.push({
        ...fields,
        id: message.id,
        author: typeof raw.author === "string" ? raw.author : "",
        created: typeof raw.created === "string" ? raw.created : message.timestamp,
        updated: typeof raw.updated === "string" ? raw.updated : message.timestamp,
      });
    } catch {
      continue;
    }
  }
  return sortObjectives(found);
}

export function sortObjectives(list: Objective[]): Objective[] {
  return [...list].sort(
    (a, b) =>
      Number(a.done) - Number(b.done) ||
      Number(a.priority !== "high") - Number(b.priority !== "high") ||
      (a.deadline ?? "9999").localeCompare(b.deadline ?? "9999") ||
      a.created.localeCompare(b.created),
  );
}

/** Keeps an objective: a new pinned message, or its message edited. Gives its id. */
export async function saveObjective(api: DiscordApi, channelId: string, objective: Objective): Promise<string> {
  if (objective.id) {
    await api.editMessage(channelId, objective.id, objectiveMessage(objective));
    return objective.id;
  }
  const message = await api.sendMessage(channelId, objectiveMessage(objective));
  await api.pinMessage(channelId, message.id);
  return message.id;
}

/** Each objective's influence now, from EDCN: faction → system (lower case) → what EDCN says. */
export type ObjectiveInfluence = Map<string, Map<string, EdcnFactionSystem>>;

/** One objective's lines in the post. */
function objectiveLines(o: Objective, influence: ObjectiveInfluence): string {
  const seen = influence.get(o.faction.toLowerCase())?.get(o.system.toLowerCase());
  const now = seen
    ? ` · now ${seen.influence.toFixed(1)} %${seen.state && seen.state !== "None" ? `, ${seen.state}` : ""}`
    : "";
  const flags = [o.priority === "high" ? "‼️ high" : "", o.deadline ? `by ${o.deadline}` : ""]
    .filter(Boolean)
    .join(" · ");
  const head = `${o.done ? "✅" : o.kind === "attack" ? "⚔️" : "🛡️"} **${o.system}**: ${goalText(o)}${now}${flags ? ` · ${flags}` : ""}`;
  return o.description ? `${head}\n> ${o.description.replace(/\n+/g, " ")}` : head;
}

/** The objectives post: a heading with the update time, then the objectives (attacks and defences apart). */
export function objectivesPayload(objectives: Objective[], influence: ObjectiveInfluence, now: number): MessagePayload {
  const content = `${OBJECTIVES_TITLE} · updated <t:${Math.floor(now / 1000)}:R> (set from EDCH by the admins and BGS managers)`;
  if (!objectives.length) return { content, embeds: [{ color: EMBED_COLOR, description: "No objective right now." }] };
  const embeds: Record<string, unknown>[] = [];
  for (const kind of OBJECTIVE_KINDS) {
    const lines = sortObjectives(objectives.filter((o) => o.kind === kind)).map((o) => objectiveLines(o, influence));
    if (!lines.length) continue;
    let description = "";
    for (const [index, line] of lines.entries()) {
      const more = `\n…and ${lines.length - index} more.`;
      if (description.length + line.length + 2 + more.length > 3800) {
        description += more;
        break;
      }
      description += (description ? "\n\n" : "") + line;
    }
    embeds.push({ title: kind === "attack" ? "⚔️ Attacks" : "🛡️ Defences", color: EMBED_COLOR, description });
  }
  return { content, embeds };
}
