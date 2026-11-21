// EDCN (Elite Dangerous Companion Network): the EDDN collector of EDCH's maintainer, which keeps
// the galaxy's current state as players' tools report it. The bot asks it where a followed faction
// is and how it stands there (/bgs status, and the "now" of /bgs summary), including systems no
// member visited lately. Only with the identifier and fingerprint EDCN gave this copy of the bot
// (EDCN_APP, EDCN_FINGERPRINT: secrets, never in the code); without them nothing is asked.

import type { Env } from "./types.js";

/** EDCN's address, unless the copy says another (EDCN_URL). */
export const EDCN_URL = "https://edcn.koinkoin.duckdns.org";
/** EDCN usually answers within a second; Discord waits up to 15 minutes for a deferred answer. */
const TIMEOUT_MS = 8000;

/** A system where a faction is, as EDCN last saw it. */
export interface EdcnFactionSystem {
  system: string;
  controlling: boolean;
  /** Percent, 0–100. */
  influence: number;
  state?: string;
  active?: string[];
  pending?: string[];
  /** The most influent other faction there, and its influence. */
  rival?: string;
  rivalInfluence?: number;
  /** When the system's factions were last reported (ISO). */
  updated?: string;
}

/** Whether this copy of the bot can ask EDCN. */
export const edcnConfigured = (env: Env) => Boolean(env.EDCN_APP && env.EDCN_FINGERPRINT);

/** Reads EDCN's answer for one faction: its systems, bounded and checked. */
export function edcnFactionOf(answer: unknown): EdcnFactionSystem[] {
  const systems = (answer as { systems?: unknown })?.systems;
  if (!Array.isArray(systems)) return [];
  const text = (v: unknown) => (typeof v === "string" && v.length <= 100 ? v : undefined);
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string").slice(0, 12) : []);
  return systems
    .slice(0, 500)
    .filter((s) => typeof s?.system === "string" && typeof s?.influence === "number")
    .map((s) => ({
      system: s.system.slice(0, 100),
      controlling: s.controlling === true,
      influence: s.influence,
      state: text(s.state),
      active: list(s.active),
      pending: list(s.pending),
      rival: text(s.rival),
      rivalInfluence: typeof s.rivalInfluence === "number" ? s.rivalInfluence : undefined,
      updated: text(s.updated),
    }));
}

/** The systems where `faction` is, from EDCN; null when not configured or EDCN can't answer. */
export async function edcnFaction(env: Env, faction: string): Promise<EdcnFactionSystem[] | null> {
  if (!edcnConfigured(env)) return null;
  const base = (env.EDCN_URL || EDCN_URL).replace(/\/+$/, "");
  try {
    const response = await fetch(`${base}/api/v1/faction?name=${encodeURIComponent(faction)}`, {
      headers: { "X-EDCN-App": env.EDCN_APP!, "X-EDCN-Fingerprint": env.EDCN_FINGERPRINT! },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return edcnFactionOf(await response.json());
  } catch {
    return null;
  }
}
