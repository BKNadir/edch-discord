// /bgs status: where each followed faction is and how it stands there now, from EDCN: one card
// per faction, a line per system (influence, states, its lead over the closest rival, how old the
// data is). Systems where the lead is thin are marked, so the squadron sees where to work.

import type { EdcnFactionSystem } from "./edcn.js";
import { EMBED_COLOR } from "./summary.js";

/** A lead over the closest rival below this many points is marked as at risk. */
export const THIN_LEAD = 5;
const MAX_DESCRIPTION = 3800;
const MAX_EMBEDS_TEXT = 5500;

const percent = (n: number) => `${n.toFixed(1)} %`;

/** "3 h ago", "2 d ago", from an ISO date. */
export function age(iso: string | undefined, now: number): string {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return "date unknown";
  const hours = Math.max(0, (now - at) / 3_600_000);
  if (hours < 1) return "under 1 h ago";
  if (hours < 48) return `${Math.floor(hours)} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

/** The faction's lead over its closest rival in the system, in points (negative: behind). */
export const lead = (s: EdcnFactionSystem) => s.influence - (s.rivalInfluence ?? 0);

/** One system's line: "👑 **Sol** 34.2 % · Boom · +4.1 over Rival ⚠️ · 3 h ago". */
export function statusLine(s: EdcnFactionSystem, now: number): string {
  const states = [s.state && s.state !== "None" ? s.state : "", ...(s.pending ?? []).map((p) => `${p} soon`)]
    .filter(Boolean)
    .join(", ");
  const gap = lead(s);
  const rival = s.rival
    ? `${gap >= 0 ? "+" : "−"}${Math.abs(gap).toFixed(1)} ${gap >= 0 ? "over" : "behind"} ${s.rival}${gap < THIN_LEAD ? " ⚠️" : ""}`
    : "alone";
  return [`${s.controlling ? "👑 " : "• "}**${s.system}** ${percent(s.influence)}`, states, rival, age(s.updated, now)]
    .filter(Boolean)
    .join(" · ");
}

/** The cards: one per faction (in the order given), its systems the most influent first. */
export function statusEmbeds(
  factions: { name: string; systems: EdcnFactionSystem[] | null }[],
  now: number,
): Record<string, unknown>[] {
  const embeds: Record<string, unknown>[] = [];
  let used = 0;
  for (const { name, systems } of factions.slice(0, 10)) {
    let description: string;
    let footer: string;
    if (!systems) {
      description = "EDCN didn't answer: try again in a moment.";
      footer = "EDCN";
    } else if (!systems.length) {
      description = "EDCN knows no system with this faction (check its spelling with `/bgs faction list`).";
      footer = "EDCN";
    } else {
      const sorted = [...systems].sort((a, b) => b.influence - a.influence);
      const lines = sorted.map((s) => statusLine(s, now));
      description = "";
      for (const [index, line] of lines.entries()) {
        const more = `\n…and ${lines.length - index} more systems.`;
        if (description.length + line.length + 1 + more.length > MAX_DESCRIPTION) {
          description += more;
          break;
        }
        description += (description ? "\n" : "") + line;
      }
      const controlled = systems.filter((s) => s.controlling).length;
      const thin = systems.filter((s) => s.rival && lead(s) < THIN_LEAD).length;
      footer = `${systems.length} systems · controls ${controlled} · ${thin} at risk (⚠️ lead under ${THIN_LEAD} points) · EDCN`;
    }
    if (used + description.length > MAX_EMBEDS_TEXT) description = "…";
    used += description.length;
    embeds.push({ title: name, color: EMBED_COLOR, description, footer: { text: footer } });
  }
  return embeds;
}
