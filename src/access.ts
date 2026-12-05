// What a member may do on a server, for EDCH's calls (commands get the member's rights signed by
// Discord with the interaction; EDCH's calls only carry the member's key, so the bot asks Discord):
// - admin: the server's owner, or a role with Administrator or Manage Server. Admins change the
//   factions followed and manage the objectives;
// - manager: the BGS managers' role an admin chose (/bgs manager). Managers manage the objectives;
// - member: the BGS role only. Members read.
// Asked again at every call that changes something, so a role taken away takes effect at once.

import type { DiscordApi, GuildConfig } from "./types.js";

/** Permission bits: Administrator, Manage Server. */
export const ADMINISTRATOR = 0x8n;
export const MANAGE_GUILD = 0x20n;

export type Rank = "admin" | "manager" | "member";

/** Whether these permission bits make an admin (Administrator or Manage Server). */
export function hasAdminBits(bits: bigint): boolean {
  return (bits & ADMINISTRATOR) !== 0n || (bits & MANAGE_GUILD) !== 0n;
}

/** The member's rank on the server, from their roles (`roles`, as Discord gives them). */
export async function memberRank(
  api: DiscordApi,
  guildId: string,
  userId: string,
  roles: string[],
  config: GuildConfig,
): Promise<Rank> {
  const [guild, serverRoles] = await Promise.all([api.guildInfo(guildId), api.guildRoles(guildId)]);
  if (guild.ownerId === userId) return "admin";
  // @everyone's role has the server's id: its permissions count for everyone.
  const held = new Set([guildId, ...roles]);
  let bits = 0n;
  for (const role of serverRoles) {
    if (!held.has(role.id)) continue;
    try {
      bits |= BigInt(role.permissions ?? "0");
    } catch {
      // Unreadable bits give nothing.
    }
  }
  if (hasAdminBits(bits)) return "admin";
  if (config.managerRoleId && roles.includes(config.managerRoleId)) return "manager";
  return "member";
}

/** Whether a rank manages the objectives (admins and BGS managers). */
export const managesObjectives = (rank: Rank) => rank === "admin" || rank === "manager";
