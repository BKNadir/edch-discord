// What EDCH calls, with the member's key (Authorization: Bearer <key>):
//   GET  /v1/config   the factions the server follows, the default first (EDCH sends a report
//                     for each), the server's name and the link to its #edch-bgs, and what the
//                     member may do there (rank: admin, manager or member, access.ts)
//   GET  /v1/systems  the newest snapshot of each system the members saw over the last days
//                     (systems.ts), so each member's EDCH uses the freshest one
//   POST /v1/report   a report (docs/BGS_SYNC.md in EDCH): written to the server's #edch-bgs, with
//                     a line in each system's thread and, after a tick, the day's recap
//   GET    /v1/objectives        the server's objectives (objectives.ts)
//   POST   /v1/objectives        a new objective (admins and BGS managers)
//   POST   /v1/objectives/<id>   an objective changed (admins and BGS managers)
//   DELETE /v1/objectives/<id>   an objective removed (admins and BGS managers)
//   POST   /v1/factions/add      {"name"}: one more faction followed (admins)
//   POST   /v1/factions/remove   {"name"}: a faction no longer followed (admins)
// Before anything is read or written: the key's signature, this copy's server (when it has one),
// that the channel belongs to the key's server, that the key wasn't cancelled, and that the member
// still has the role. Errors are short codes EDCH translates.

import { readKey, type KeyClaims } from "./key.js";
import { managesObjectives, memberRank, type Rank } from "./access.js";
import { refreshObjectives } from "./autoStatus.js";
import { edcnConfigured, edcnFaction, type EdcnFactionSystem } from "./edcn.js";
import { checkObjective, MAX_OBJECTIVES, readObjectives, saveObjective, type Objective } from "./objectives.js";
import { checkReport, MAX_REPORT_BYTES, sameFaction } from "./report.js";
import { MAX_FACTIONS, readConfig, readData, reportMessages, writeConfig } from "./storage.js";
import { checkSnapshots, latestBySystem, snapshotMessages, withoutSender } from "./systems.js";
import { postRecapIfNewTick, writeSnapshotLines, writeThreadLines } from "./threads.js";

/** Systems seen this long ago at most are shared (GET /v1/systems) and compared with. */
export const SNAPSHOT_DAYS = 7;
const DAY = 86_400_000;
import type { DiscordApi, Env, GuildConfig } from "./types.js";

export type ApiError =
  | "badKey"
  | "otherServer"
  | "notSetUp"
  | "revoked"
  | "roleMissing"
  | "badFormat"
  | "unknownVersion"
  | "otherFaction"
  | "tooLarge"
  | "notFound"
  | "notAllowed"
  | "tooMany"
  | "alreadyFollowed"
  | "notFollowed";

export interface ApiAnswer {
  status: number;
  body: Record<string, unknown>;
}

const fail = (status: number, error: ApiError): ApiAnswer => ({ status, body: { error } });

/** The key's member and server settings, once every check passed; or the refusal. */
async function authorise(
  authorization: string | null,
  env: Env,
  api: DiscordApi,
): Promise<{ claims: KeyClaims; config: GuildConfig; configMessageId: string; roles: string[] } | ApiAnswer> {
  const key = authorization?.replace(/^Bearer\s+/i, "") ?? "";
  const claims = key ? await readKey(key, env.LINK_SECRET) : null;
  if (!claims) return fail(401, "badKey");
  if (env.DISCORD_GUILD_ID && claims.guildId !== env.DISCORD_GUILD_ID) return fail(403, "otherServer");
  // The key is signed, so this can't differ; checked anyway, a server's channel is its own.
  if ((await api.channelGuild(claims.channelId)) !== claims.guildId) return fail(404, "notSetUp");
  const found = await readConfig(api, claims.channelId, env.DISCORD_APPLICATION_ID);
  if (!found) return fail(404, "notSetUp");
  const revokedAt = found.config.revoked[claims.userId];
  if (revokedAt !== undefined && claims.issuedAt <= revokedAt) return fail(403, "revoked");
  const roles = await api.memberRoles(claims.guildId, claims.userId);
  if (!roles?.includes(found.config.roleId)) return fail(403, "roleMissing");
  return { claims, config: found.config, configMessageId: found.messageId, roles };
}

/** The link that opens the server's #edch-bgs in Discord. */
export const channelLink = (guildId: string, channelId: string) =>
  `https://discord.com/channels/${guildId}/${channelId}`;

/** An objective as EDCH gets it (the member who set it isn't named). */
const shown = ({ author: _author, ...objective }: Objective) => objective;

/** A JSON body, or undefined when it isn't one. */
function parse(body: string | null): unknown {
  try {
    return JSON.parse(body ?? "");
  } catch {
    return undefined;
  }
}

/** Answers one EDCH call. */
export async function handleApi(
  method: string,
  path: string,
  authorization: string | null,
  body: string | null,
  env: Env,
  api: DiscordApi,
  tick: () => Promise<string | null> = async () => null,
  now: () => number = Date.now,
): Promise<ApiAnswer> {
  const isConfig = method === "GET" && path === "/v1/config";
  const isReport = method === "POST" && path === "/v1/report";
  const isSystems = method === "GET" && path === "/v1/systems";
  const objectiveId = /^\/v1\/objectives\/(\d{17,20})$/.exec(path)?.[1];
  const isObjectives = path === "/v1/objectives" && (method === "GET" || method === "POST");
  const isObjective = Boolean(objectiveId) && (method === "POST" || method === "DELETE");
  const factionChange = method === "POST" ? /^\/v1\/factions\/(add|remove)$/.exec(path)?.[1] : undefined;
  if (!isConfig && !isReport && !isSystems && !isObjectives && !isObjective && !factionChange)
    return fail(404, "notFound");
  if (isReport && (body ?? "").length > MAX_REPORT_BYTES) return fail(413, "tooLarge");
  if (!isReport && (body ?? "").length > 8 * 1024) return fail(413, "tooLarge");

  const auth = await authorise(authorization, env, api);
  if ("status" in auth) return auth;
  const rank = (): Promise<Rank> => memberRank(api, auth.claims.guildId, auth.claims.userId, auth.roles, auth.config);
  if (isConfig) {
    const guild = await api.guildInfo(auth.claims.guildId);
    return {
      status: 200,
      body: {
        faction: auth.config.factions[0] ?? null,
        factions: auth.config.factions,
        server: {
          id: auth.claims.guildId,
          name: guild.name,
          bgsUrl: channelLink(auth.claims.guildId, auth.config.bgsChannelId ?? auth.claims.channelId),
        },
        rank: await rank(),
      },
    };
  }
  if (isObjectives || isObjective || factionChange)
    return manage(api, env, auth, rank, now, {
      list: isObjectives && method === "GET",
      create: isObjectives && method === "POST",
      objectiveId,
      remove: method === "DELETE",
      factionChange,
      body,
    });
  const since = new Date(now() - SNAPSHOT_DAYS * DAY).toISOString();
  if (isSystems) {
    const { snapshots } = await readData(api, auth.claims.channelId, env.DISCORD_APPLICATION_ID, since);
    return { status: 200, body: { systems: latestBySystem(snapshots).map(withoutSender) } };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(body ?? "");
  } catch {
    return fail(400, "badFormat");
  }
  const checked = checkReport(raw, auth.config.factions);
  if ("error" in checked) return fail(checked.error === "otherFaction" ? 409 : 400, checked.error);
  const snapshots = checkSnapshots((raw as Record<string, unknown>).systems, auth.config.factions);
  if (!snapshots) return fail(400, "badFormat");
  const { claims } = auth;
  // What the server knew before this report, to tell which systems changed.
  const previous = snapshots.length
    ? latestBySystem((await readData(api, claims.channelId, env.DISCORD_APPLICATION_ID, since)).snapshots)
    : [];
  for (const content of await reportMessages(claims.userId, checked.faction, checked.actions))
    await api.sendMessage(claims.channelId, content);
  for (const content of await snapshotMessages(claims.userId, snapshots))
    await api.sendMessage(claims.channelId, content);
  // The readable side (threads, daily recap): the report is stored already, so a failure here
  // (a right missing, Discord busy) is logged and doesn't refuse it.
  const stored = checked.actions.map((a) => ({ ...a, userId: claims.userId, faction: checked.faction }));
  try {
    // Threads and recap go to the reading channel (the data channel for an older set-up).
    const readChannel = auth.config.bgsChannelId ?? claims.channelId;
    await postRecapIfNewTick(
      api,
      claims.channelId,
      readChannel,
      env.DISCORD_APPLICATION_ID,
      auth.config,
      auth.configMessageId,
      await tick(),
    );
    // The faction is named in the line when the server follows several.
    const label = auth.config.factions.length > 1 ? checked.faction : undefined;
    const forum = Boolean(auth.config.bgsForum && auth.config.bgsChannelId);
    await writeThreadLines(api, claims.guildId, readChannel, claims.userId, stored, label, forum);
    await writeSnapshotLines(
      api,
      claims.guildId,
      readChannel,
      claims.userId,
      snapshots,
      auth.config.factions,
      previous,
      forum,
    );
  } catch (error) {
    console.error(`threads: ${(error as Error)?.message ?? error}`);
  }
  return { status: 200, body: { accepted: checked.actions.length, systems: snapshots.length } };
}

/** The objectives and the factions followed, read or changed from EDCH. */
async function manage(
  api: DiscordApi,
  env: Env,
  auth: { claims: KeyClaims; config: GuildConfig; configMessageId: string },
  rank: () => Promise<Rank>,
  now: () => number,
  call: {
    list: boolean;
    create: boolean;
    objectiveId?: string;
    remove: boolean;
    factionChange?: string;
    body: string | null;
  },
): Promise<ApiAnswer> {
  const { claims } = auth;
  const botId = env.DISCORD_APPLICATION_ID;
  const ask = (faction: string): Promise<EdcnFactionSystem[] | null> =>
    edcnConfigured(env) ? edcnFaction(env, faction) : Promise.resolve(null);
  /** The objectives post follows each change; a failure there doesn't undo the change. */
  const refresh = async () => {
    try {
      await refreshObjectives(api, botId, claims.channelId, auth.config, auth.configMessageId, now(), ask);
    } catch (error) {
      console.error(`objectives post: ${(error as Error)?.message ?? error}`);
    }
  };

  if (call.list) {
    const objectives = await readObjectives(api, claims.channelId, botId);
    return { status: 200, body: { objectives: objectives.map(shown) } };
  }

  if (call.factionChange) {
    if ((await rank()) !== "admin") return fail(403, "notAllowed");
    const name = (parse(call.body) as { name?: unknown } | undefined)?.name;
    if (typeof name !== "string" || !name.trim() || name.trim().length > 100) return fail(400, "badFormat");
    const factions = [...auth.config.factions];
    const index = factions.findIndex((f) => sameFaction(f, name.trim()));
    if (call.factionChange === "add") {
      if (index >= 0) return fail(409, "alreadyFollowed");
      if (factions.length >= MAX_FACTIONS) return fail(409, "tooMany");
      factions.push(name.trim());
    } else {
      if (index < 0) return fail(404, "notFollowed");
      factions.splice(index, 1);
    }
    await writeConfig(api, claims.channelId, { ...auth.config, factions }, auth.configMessageId);
    return { status: 200, body: { factions } };
  }

  if (!managesObjectives(await rank())) return fail(403, "notAllowed");
  const objectives = await readObjectives(api, claims.channelId, botId);
  const existing = call.objectiveId ? objectives.find((o) => o.id === call.objectiveId) : undefined;
  if (call.objectiveId && !existing) return fail(404, "notFound");
  if (call.remove && existing) {
    await api.deleteMessage(claims.channelId, existing.id);
    await refresh();
    return { status: 200, body: { removed: existing.id } };
  }
  const fields = checkObjective(parse(call.body));
  if (!fields) return fail(400, "badFormat");
  if (!existing && objectives.length >= MAX_OBJECTIVES) return fail(409, "tooMany");
  const at = new Date(now()).toISOString();
  const objective: Objective = {
    ...fields,
    id: existing?.id ?? "",
    author: claims.userId,
    created: existing?.created ?? at,
    updated: at,
  };
  objective.id = await saveObjective(api, claims.channelId, objective);
  await refresh();
  return { status: 200, body: { objective: shown(objective) } };
}
