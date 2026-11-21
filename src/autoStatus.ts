// The factions' status, kept up to date by the bot on its own: every 15 minutes (a Cloudflare cron
// trigger, wrangler.toml; a timer on a machine, scripts/server.mjs), for each server it is in, it
// asks EDCN how each followed faction stands and updates one post in #edch-bgs, "Factions status"
// (the same cards as /bgs status), with the time of the update. One post edited, not a message
// every 15 minutes: the channel stays readable. Only when this copy is connected to EDCN and the
// server follows a faction. The post's place is kept in the server's settings (storage.ts).

import { edcnConfigured, edcnFaction } from "./edcn.js";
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

/** Writes the status: edits the post (reopening it if archived), or makes a new one. */
async function publish(
  api: DiscordApi,
  readChannelId: string,
  forum: boolean,
  config: GuildConfig,
  payload: MessagePayload,
): Promise<GuildConfig["statusPost"]> {
  const post = config.statusPost;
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
    const threadId = await api.createThread(readChannelId, STATUS_TITLE, ARCHIVE_MINUTES, payload);
    return { channelId: threadId, messageId: threadId };
  }
  const threadId = await api.createThread(readChannelId, STATUS_TITLE, ARCHIVE_MINUTES);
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
  const post = await publish(api, readChannelId, Boolean(config.bgsForum), config, statusPayload(found, now));
  if (post?.channelId !== config.statusPost?.channelId || post?.messageId !== config.statusPost?.messageId)
    await writeConfig(api, channelId, { ...config, statusPost: post }, messageId);
  return true;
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
    } catch {
      // That server's channels or rights: the next run tries again.
    }
  }
  return updated;
}
