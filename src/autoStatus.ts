// The factions' status, kept up to date by the bot on its own: every 15 minutes (a Cloudflare cron
// trigger, wrangler.toml; a timer on a machine, scripts/server.mjs), for each server it is in, it
// asks EDCN how each followed faction stands and updates one post in #edch-bgs, "Factions status"
// (the same cards as /bgs status), with the time of the update. One post edited, not a message
// every 15 minutes: the channel stays readable. Only when this copy is connected to EDCN and the
// server follows a faction. The post's place is kept in the server's settings (storage.ts).
// The objectives post (objectives.ts) is kept up to date the same way: at each run, with each
// objective's influence now, and at once when an objective changes (api.ts).

import { edcnConfigured, edcnFaction, type EdcnFactionSystem } from "./edcn.js";
import { OBJECTIVES_TITLE, objectivesPayload, readObjectives, type ObjectiveInfluence } from "./objectives.js";
import { statusEmbeds } from "./status.js";
import { findChannel, readConfig, SYNC_CHANNEL, writeConfig } from "./storage.js";
import type { DiscordApi, Env, GuildConfig, MessagePayload } from "./types.js";

/** Servers updated per run at most, to stay within a Worker's limits on outgoing requests. */
export const MAX_GUILDS_PER_RUN = 8;
/** The post stays unarchived a week without a new message; edits reopen it when needed. */
const ARCHIVE_MINUTES = 7 * 24 * 60;
export const STATUS_TITLE = "🛰️ Factions status";

/** The post's message: a heading with the update time (shown in each reader's time), and the cards. */
export function statusPayload(found: Parameters<typeof statusEmbeds>[0], now: number): MessagePayload {
  return {
    content: `${STATUS_TITLE} · updated <t:${Math.floor(now / 1000)}:R> (every 15 minutes, from EDCN)`,
    embeds: statusEmbeds(found, now),
  };
}

/** Writes a post of the bot: edits it (reopening it if archived), or makes a new one titled `title`. */
async function publish(
  api: DiscordApi,
  readChannelId: string,
  forum: boolean,
  post: GuildConfig["statusPost"],
  title: string,
  payload: MessagePayload,
): Promise<GuildConfig["statusPost"]> {
  if (post) {
    try {
      await api.editMessage(post.channelId, post.messageId, payload);
      return post;
    } catch {
      try {
        await api.reopenThread(post.channelId);
        await api.editMessage(post.channelId, post.messageId, payload);
        return post;
      } catch {
        // Deleted, or out of reach: a new post below.
      }
    }
  }
  if (forum) {
    // A forum post's first message has the post's id.
    const threadId = await api.createThread(readChannelId, title, ARCHIVE_MINUTES, payload);
    return { channelId: threadId, messageId: threadId };
  }
  const threadId = await api.createThread(readChannelId, title, ARCHIVE_MINUTES);
  const message = await api.sendMessage(threadId, payload);
  return { channelId: threadId, messageId: message.id };
}

/** Updates one server's status post; false when there is nothing to do there. */
export async function updateGuildStatus(
  api: DiscordApi,
  env: Env,
  guildId: string,
  now: number,
  ask: (faction: string) => Promise<Parameters<typeof statusEmbeds>[0][number]["systems"]> = (f) => edcnFaction(env, f),
): Promise<boolean> {
  const botId = env.DISCORD_APPLICATION_ID;
  const channelId = await findChannel(api, guildId, SYNC_CHANNEL);
  if (!channelId) return false;
  const loaded = await readConfig(api, channelId, botId);
  if (!loaded || !loaded.config.factions.length) return false;
  const { config, messageId } = loaded;
  const found = await Promise.all(config.factions.map(async (name) => ({ name, systems: await ask(name) })));
  // EDCN didn't answer at all: the post keeps its last state rather than saying so every 15 min.
  if (found.every((f) => f.systems === null)) return false;
  const readChannelId = config.bgsChannelId ?? channelId;
  const post = await publish(
    api,
    readChannelId,
    Boolean(config.bgsForum),
    config.statusPost,
    STATUS_TITLE,
    statusPayload(found, now),
  );
  if (post?.channelId !== config.statusPost?.channelId || post?.messageId !== config.statusPost?.messageId)
    await writeConfig(api, channelId, { ...config, statusPost: post }, messageId);
  return true;
}

/** Asks a faction's systems from EDCN (null: not connected, or no answer). */
type AskEdcn = (faction: string) => Promise<EdcnFactionSystem[] | null>;

/**
 * Updates a server's objectives post from what #edch-sync holds (`channelId`, its settings
 * `config` in message `configMessageId`), with each objective's influence now when EDCN answers.
 * Nothing when the server never had objectives. Gives the settings as they are after it.
 */
export async function refreshObjectives(
  api: DiscordApi,
  botId: string,
  channelId: string,
  config: GuildConfig,
  configMessageId: string,
  now: number,
  ask: AskEdcn,
): Promise<GuildConfig> {
  const objectives = await readObjectives(api, channelId, botId);
  if (!objectives.length && !config.objectivesPost) return config;
  const influence: ObjectiveInfluence = new Map();
  const factions = [...new Set(objectives.filter((o) => !o.done).map((o) => o.faction.toLowerCase()))].slice(0, 10);
  await Promise.all(
    factions.map(async (faction) => {
      const systems = await ask(faction).catch(() => null);
      if (systems) influence.set(faction, new Map(systems.map((s) => [s.system.toLowerCase(), s])));
    }),
  );
  const post = await publish(
    api,
    config.bgsChannelId ?? channelId,
    Boolean(config.bgsForum),
    config.objectivesPost,
    OBJECTIVES_TITLE,
    objectivesPayload(objectives, influence, now),
  );
  if (post?.channelId === config.objectivesPost?.channelId && post?.messageId === config.objectivesPost?.messageId)
    return config;
  const changed = { ...config, objectivesPost: post };
  await writeConfig(api, channelId, changed, configMessageId);
  return changed;
}

/** Updates one server's objectives post at a run; false when the server has none. */
export async function updateGuildObjectives(
  api: DiscordApi,
  env: Env,
  guildId: string,
  now: number,
  ask: AskEdcn = (f) => edcnFaction(env, f),
): Promise<boolean> {
  const channelId = await findChannel(api, guildId, SYNC_CHANNEL);
  if (!channelId) return false;
  const loaded = await readConfig(api, channelId, env.DISCORD_APPLICATION_ID);
  if (!loaded) return false;
  const after = await refreshObjectives(
    api,
    env.DISCORD_APPLICATION_ID,
    channelId,
    loaded.config,
    loaded.messageId,
    now,
    ask,
  );
  return Boolean(after.objectivesPost);
}

/**
 * One run: every server the bot answers (its own with DISCORD_GUILD_ID, else those it is in, up
 * to MAX_GUILDS_PER_RUN), each on its own (one failing doesn't stop the others).
 */
export async function updateAllStatus(api: DiscordApi, env: Env, now = Date.now()): Promise<number> {
  if (!edcnConfigured(env) || !env.DISCORD_APPLICATION_ID) return 0;
  const guilds = env.DISCORD_GUILD_ID ? [env.DISCORD_GUILD_ID] : await api.botGuilds();
  let updated = 0;
  for (const guildId of guilds.slice(0, MAX_GUILDS_PER_RUN)) {
    try {
      if (await updateGuildStatus(api, env, guildId, now)) updated += 1;
      // The objectives' influence, when EDCN answers (updateGuildStatus wrote any new post first).
      await updateGuildObjectives(api, env, guildId, now);
    } catch {
      // That server's channels or rights: the next run tries again.
    }
  }
  return updated;
}
