// Shapes shared by the bot's parts: the Worker's environment, a server's settings, the actions
// EDCH reports, and the few Discord calls the bot makes (real ones in discordRest.ts, a fake one
// in the tests).

/** The Worker's settings and secrets (wrangler.toml, `wrangler secret put`). */
export interface Env {
  DISCORD_PUBLIC_KEY: string;
  DISCORD_BOT_TOKEN: string;
  DISCORD_APPLICATION_ID: string;
  /** Signs the keys given to EDCH (HMAC-SHA256). Changing it cancels every key. */
  LINK_SECRET: string;
  /** Empty for the shared bot; a server id for a squadron's own copy (that server only). */
  DISCORD_GUILD_ID?: string;
  /** EDCN: the identifier and fingerprint EDCN gave this copy (both, or EDCN isn't asked). */
  EDCN_APP?: string;
  EDCN_FINGERPRINT?: string;
  /** EDCN's address when not the usual one (edcn.ts). */
  EDCN_URL?: string;
}

/** A server's settings, kept in a pinned message of its #edch-sync channel. */
export interface GuildConfig {
  /**
   * The minor factions the server follows, the default (the squadron's own) first; allies can be
   * added with /bgs faction add. Empty until one is added.
   */
  factions: string[];
  /** The role a member needs to link EDCH and to report. */
  roleId: string;
  /**
   * The BGS managers' role, chosen by an admin (/bgs manager): its members manage the objectives
   * from EDCH without being admins. None: admins only.
   */
  managerRoleId?: string;
  /** The channel people read (threads by system, daily recap); the data channel when missing. */
  bgsChannelId?: string;
  /** The reading channel is a forum (a post per system); a text channel with threads otherwise. */
  bgsForum?: boolean;
  /** The only channel where /bgs link works, when the admins chose one. */
  linkChannelId?: string;
  /** Keys cancelled by /bgs revoke: member → keys issued before this time (Unix seconds) refused. */
  revoked: Record<string, number>;
  /** The tick of the last daily recap (ISO), so each BGS day gets one (threads.ts). */
  recapTick?: string;
  /**
   * The status post the bot keeps up to date (autoStatus.ts): its channel (a forum post or a
   * thread) and message.
   */
  statusPost?: { channelId: string; messageId: string };
  /** The objectives post the bot keeps up to date (objectives.ts), like the status post. */
  objectivesPost?: { channelId: string; messageId: string };
}

/** What EDCH counts (docs/BGS_SYNC.md in EDCH). */
export const ACTION_KINDS = [
  "mission",
  "missionFailed",
  "missionAbandoned",
  "bounty",
  "combatBond",
  "trade",
  "blackMarket",
  "exploration",
  "crime",
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

/** One action of a report, checked. */
export interface ReportAction {
  at: string;
  kind: ActionKind;
  system: string;
  influence?: number;
  credits?: number;
  against: boolean;
}

/** An action read back from the channel, with who reported it and for which faction. */
export interface StoredAction extends ReportAction {
  userId: string;
  /** Missing in reports written before several factions could be followed: the default one. */
  faction?: string;
}

/** A message the bot writes: text, Discord embeds (cards) and components (menus, buttons). */
export interface MessagePayload {
  content?: string;
  embeds?: Record<string, unknown>[];
  components?: Record<string, unknown>[];
}

/** A Discord message, as far as the bot needs it. */
export interface DiscordMessage {
  id: string;
  content: string;
  author: { id: string };
  timestamp: string;
}

/** A channel permission overwrite: a role (type 0) or a member (type 1), bits as strings. */
export interface PermissionOverwrite {
  id: string;
  type: 0 | 1;
  allow: string;
  deny: string;
}

/** The kinds of channel the bot makes. */
export type ChannelKind = "text" | "forum";

/** A server's channel, as far as the bot needs it. */
export interface DiscordChannel {
  id: string;
  name: string;
  /** 0 = text channel, 15 = forum. */
  type: number;
}

/**
 * The Discord calls the bot makes. Every one names the server or channel it works on: the bot
 * only ever passes those of the request it answers (a signed interaction, or a signed key).
 */
export interface DiscordApi {
  /** The member's roles on the server, or null when they're not (or no longer) a member. */
  memberRoles(guildId: string, userId: string): Promise<string[] | null>;
  guildChannels(guildId: string): Promise<DiscordChannel[]>;
  /** The server's roles, with their permission bits (a string, as Discord gives them). */
  guildRoles(guildId: string): Promise<{ id: string; name: string; permissions?: string }[]>;
  /** The server's name and owner. */
  guildInfo(guildId: string): Promise<{ name: string; ownerId: string }>;
  /** Creates a role without any permission of its own (needs Manage Roles). */
  createRole(guildId: string, name: string): Promise<string>;
  /**
   * Creates a text channel or a forum with these permission overwrites (needs Manage Channels;
   * a forum also needs a Community server, refused with 400 otherwise).
   */
  createChannel(guildId: string, name: string, overwrites: PermissionOverwrite[], kind: ChannelKind): Promise<string>;
  /** The application's global commands, as Discord has them. */
  applicationCommands(applicationId: string): Promise<Record<string, unknown>[]>;
  /** Replaces the application's global commands. */
  setApplicationCommands(applicationId: string, commands: Record<string, unknown>[]): Promise<void>;
  /** Sets one permission overwrite of a channel (a role or member), leaving the others alone. */
  setChannelPermission(channelId: string, overwrite: PermissionOverwrite): Promise<void>;
  /** The server's active threads, with the channel each belongs to. */
  activeThreads(guildId: string): Promise<{ id: string; name: string; parentId: string }[]>;
  /** The channel's archived public threads (the most recent ones). */
  archivedThreads(channelId: string): Promise<{ id: string; name: string }[]>;
  /**
   * Creates a public thread in a text channel, or a post in a forum (which starts with
   * `firstMessage`), archived by Discord after that long without messages.
   */
  createThread(
    channelId: string,
    name: string,
    autoArchiveMinutes: number,
    firstMessage?: string | MessagePayload,
  ): Promise<string>;
  /** The channel's server (to check that a channel belongs to the server a key names). */
  channelGuild(channelId: string): Promise<string | null>;
  pinnedMessages(channelId: string): Promise<DiscordMessage[]>;
  /** Messages after `afterId` (oldest first), at most 100. */
  messagesAfter(channelId: string, afterId: string): Promise<DiscordMessage[]>;
  sendMessage(channelId: string, message: string | MessagePayload): Promise<DiscordMessage>;
  /** Replaces a message of the bot (its text, or text and cards). */
  editMessage(channelId: string, messageId: string, message: string | MessagePayload): Promise<void>;
  /** The servers the bot is in (their ids). */
  botGuilds(): Promise<string[]>;
  /** Reopens an archived thread or forum post of the bot, so its messages can be edited. */
  reopenThread(threadId: string): Promise<void>;
  pinMessage(channelId: string, messageId: string): Promise<void>;
  /** Deletes a message of the bot (an objective that was removed). */
  deleteMessage(channelId: string, messageId: string): Promise<void>;
  /** Sends a direct message; false when the member doesn't accept them from the server's members. */
  sendDirectMessage(userId: string, content: string): Promise<boolean>;
  /** Replaces the answer to an interaction that was deferred (its token is valid 15 minutes). */
  editInteractionReply(
    applicationId: string,
    interactionToken: string,
    message: string | MessagePayload,
  ): Promise<void>;
}

/** Discord refused a call; `status` 403 means the bot lacks a permission. */
export class DiscordHttpError extends Error {
  constructor(
    readonly status: number,
    what: string,
  ) {
    super(`Discord ${what}: ${status}`);
  }
}
