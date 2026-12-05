// An in-memory Discord for the tests: servers, channels, members with roles, messages and pins,
// with Discord's rules for what the bot can reach (a channel belongs to one server).

// Ids are Discord "snowflakes": they carry their time (here 2026-11-13 19:30 UTC, then later).
import { DiscordHttpError } from "../dist-test/types.js";

let nextId = (BigInt(Date.parse("2026-11-13T19:30:00Z")) - 1420070400000n) << 22n;
const newId = () => String(nextId++);

export const BOT_ID = "1100000000000000001";

export function fakeDiscord() {
  /** guildId → { channels: [{id, name, type}], members: Map(userId → roles[]) } */
  const guilds = new Map();
  /** channelId → { guildId, messages: [], pins: Set } */
  const channels = new Map();
  const replies = [];
  /** Direct messages sent: { userId, content }. Members in `closedDms` don't accept them. */
  const dms = [];
  const closedDms = new Set();
  const calls = [];

  let commands = [];
  const api = {
    async memberRoles(guildId, userId) {
      calls.push(["memberRoles", guildId]);
      return guilds.get(guildId)?.members.get(userId) ?? null;
    },
    async guildChannels(guildId) {
      calls.push(["guildChannels", guildId]);
      return guilds.get(guildId)?.channels ?? [];
    },
    async channelGuild(channelId) {
      return channels.get(channelId)?.guildId ?? null;
    },
    async pinnedMessages(channelId) {
      calls.push(["pins", channelId]);
      const c = channels.get(channelId);
      return c ? c.messages.filter((m) => c.pins.has(m.id)) : [];
    },
    async messagesAfter(channelId, afterId) {
      calls.push(["messages", channelId]);
      const c = channels.get(channelId);
      return c ? c.messages.filter((m) => BigInt(m.id) > BigInt(afterId)).slice(0, 100) : [];
    },
    async sendMessage(channelId, sent) {
      calls.push(["send", channelId]);
      const c = channels.get(channelId);
      if (!c) throw new Error("unknown channel");
      const { content = "", embeds = [] } = typeof sent === "string" ? { content: sent } : sent;
      if (content.length > 2000) throw new Error("message too long");
      if (embeds.length > 10 || JSON.stringify(embeds).length > 8000) throw new Error("embeds too large");
      c.archived = false;
      const message = { id: newId(), content, embeds, author: { id: BOT_ID }, timestamp: new Date().toISOString() };
      c.messages.push(message);
      return message;
    },
    async editMessage(channelId, messageId, message) {
      const channel = channels.get(channelId);
      const m = channel?.messages.find((x) => x.id === messageId);
      if (!m) throw new DiscordHttpError(404, "PATCH message");
      // Like Discord: an archived thread's messages can't be edited until it is reopened.
      if (channel.archived) throw new DiscordHttpError(400, "PATCH message (archived thread)");
      const { content, embeds } = typeof message === "string" ? { content: message } : message;
      if (content !== undefined) m.content = content;
      if (embeds !== undefined) m.embeds = embeds;
      calls.push(["edit", channelId]);
    },
    async botGuilds() {
      return [...guilds.keys()];
    },
    async reopenThread(threadId) {
      const thread = channels.get(threadId);
      if (!thread) throw new DiscordHttpError(404, "PATCH channel");
      thread.archived = false;
    },
    async pinMessage(channelId, messageId) {
      channels.get(channelId).pins.add(messageId);
    },
    async sendDirectMessage(userId, content) {
      if (closedDms.has(userId)) return false;
      dms.push({ userId, content });
      return true;
    },
    async editInteractionReply(appId, token, content) {
      replies.push({ appId, token, content });
    },
    async guildRoles(guildId) {
      return guilds.get(guildId)?.roles ?? [];
    },
    async guildInfo(guildId) {
      const g = guilds.get(guildId);
      if (!g) throw new DiscordHttpError(404, "GET guild");
      return { name: g.name, ownerId: g.ownerId };
    },
    async deleteMessage(channelId, messageId) {
      const c = channels.get(channelId);
      if (!c) throw new DiscordHttpError(404, "DELETE message");
      c.messages = c.messages.filter((m) => m.id !== messageId);
      c.pins.delete(messageId);
    },
    async createRole(guildId, name) {
      const g = guilds.get(guildId);
      if (g.readOnly) throw new DiscordHttpError(403, "POST roles");
      const id = newId();
      g.roles.push({ id, name });
      return id;
    },
    async activeThreads(guildId) {
      return [...channels.entries()]
        .filter(([, c]) => c.guildId === guildId && c.parent && !c.archived)
        .map(([id, c]) => ({ id, name: c.name, parentId: c.parent }));
    },
    async archivedThreads(channelId) {
      return [...channels.entries()]
        .filter(([, c]) => c.parent === channelId && c.archived)
        .map(([id, c]) => ({ id, name: c.name }));
    },
    async createThread(channelId, name, autoArchiveMinutes, firstMessage) {
      const parent = channels.get(channelId);
      if (!parent) throw new Error("unknown channel");
      // Like Discord: a forum post needs its first message; a text channel's thread has none.
      if (Boolean(parent.forum) !== (firstMessage !== undefined)) throw new DiscordHttpError(400, "POST threads");
      const id = newId();
      channels.set(id, {
        guildId: parent.guildId,
        parent: channelId,
        name,
        autoArchiveMinutes,
        messages: [],
        pins: new Set(),
      });
      if (firstMessage !== undefined) {
        const { content = "", embeds = [] } =
          typeof firstMessage === "string" ? { content: firstMessage } : firstMessage;
        // Like Discord: a forum post's first message has the post's id.
        channels.get(id).messages.push({ id, content, embeds, author: { id: BOT_ID }, timestamp: "" });
      }
      return id;
    },
    async applicationCommands() {
      calls.push(["commands"]);
      return commands;
    },
    async setApplicationCommands(_applicationId, list) {
      calls.push(["setCommands"]);
      // Discord answers with its own fields added, and leaves out defaults.
      commands = JSON.parse(JSON.stringify(list)).map((c, i) => ({ id: String(i + 1), version: "1", ...c }));
    },
    async setChannelPermission(channelId, overwrite) {
      for (const g of guilds.values()) {
        const channel = g.channels.find((c) => c.id === channelId);
        if (!channel) continue;
        if (g.readOnly) throw new DiscordHttpError(403, "PUT permission");
        channel.overwrites = [...(channel.overwrites ?? []).filter((o) => o.id !== overwrite.id), overwrite];
      }
    },
    async createChannel(guildId, name, overwrites, kind = "text") {
      const g = guilds.get(guildId);
      if (g.readOnly) throw new DiscordHttpError(403, "POST channels");
      // Forums: Community servers only.
      if (kind === "forum" && !g.community) throw new DiscordHttpError(400, "POST channels");
      const id = newId();
      g.channels.push({ id, name, type: kind === "forum" ? 15 : 0, overwrites });
      channels.set(id, { guildId, forum: kind === "forum", messages: [], pins: new Set() });
      return id;
    },
  };

  return {
    api,
    replies,
    dms,
    closedDms,
    calls,
    addGuild(
      guildId,
      { channelName = "edch-sync", withChannel = true, readOnly = false, community = true, name, ownerId = "0" } = {},
    ) {
      const channelId = newId();
      guilds.set(guildId, {
        name: name ?? `Server ${guildId.slice(-2)}`,
        ownerId,
        channels: withChannel ? [{ id: channelId, name: channelName, type: 0 }] : [],
        roles: [],
        members: new Map(),
        readOnly,
        community,
      });
      if (withChannel) channels.set(channelId, { guildId, messages: [], pins: new Set() });
      return channelId;
    },
    guild(guildId) {
      return guilds.get(guildId);
    },
    setMember(guildId, userId, roles) {
      guilds.get(guildId).members.set(userId, roles);
    },
    /** A role of the server with these permission bits (Discord's string). */
    addRole(guildId, id, name, permissions = "0") {
      guilds.get(guildId).roles.push({ id, name, permissions });
    },
    removeMember(guildId, userId) {
      guilds.get(guildId).members.delete(userId);
    },
    messages(channelId) {
      return channels.get(channelId).messages;
    },
    /** The threads of a channel: name → { id, messages, archived }. */
    threads(channelId) {
      return Object.fromEntries(
        [...channels.entries()].filter(([, c]) => c.parent === channelId).map(([id, c]) => [c.name, { id, ...c }]),
      );
    },
    /** The threads of a channel as a list (several may share a name), the live objects. */
    threadList(channelId) {
      return [...channels.entries()]
        .filter(([, c]) => c.parent === channelId)
        .map(([id, c]) => Object.assign(c, { id }));
    },
    archive(threadId) {
      channels.get(threadId).archived = true;
    },
    /** A message someone else wrote (not the bot). */
    postAs(channelId, userId, content) {
      channels.get(channelId).messages.push({ id: newId(), content, author: { id: userId }, timestamp: "" });
    },
  };
}
