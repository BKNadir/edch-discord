// The bot's commands, answered from Discord's signed interactions. Discord tells which server,
// channel and member, with the member's roles and permissions: the bot trusts those (the signature
// is checked first, index.ts) and never a server or channel typed by someone.
//
// Admins only (Administrator or Manage Server; Discord lists subcommands to everyone, so the
// bot checks the rights Discord signed with the command):
//   /bgs setup [faction] [role] [link_channel]   creates the BGS role, #edch-sync (data, admins
//       only) and #edch-bgs (a forum for the role, a text channel without Community) when missing; faction: added to those followed;
//       link_channel: the only channel where /bgs link works
//   /bgs faction add|remove|default name         the factions followed (allies on the same server):
//       up to MAX_FACTIONS, the default first; EDCH sends a report for each
//   /bgs revoke member                            cancels a member's keys
//   /bgs manager [role]                           the BGS managers' role: its members manage the
//       objectives from EDCH without being admins (no role: admins only)
// Members with the role (admins too):
//   /bgs faction list      the factions followed, as a card; admins also get menus to change them
//   /bgs link              their EDCH key, by direct message
//   /bgs unlink            a member cancels their own keys
//   /bgs summary [period] [faction]   what the squadron did, one card per faction (with each
//       system's influence now, from EDCN, when this copy is connected to it)
//   /bgs status [faction]   where each followed faction is and how it stands, from EDCN
// Slash commands leave nothing in the channel: every answer is seen by the member only.
// Answers that need Discord's API are deferred (Discord gives 3 seconds) and written after.
// Faction names are offered as you type (autocomplete): when one is added, those the members saw
// and the game's (a list bundled with the bot, factionList.ts); elsewhere, those followed.

import { makeKey } from "./key.js";
import {
  BGS_CHANNEL,
  bgsOverwrites,
  ensureChannel,
  ensureRole,
  findChannel,
  MAX_FACTIONS,
  readActions,
  readConfig,
  readData,
  ROLE_NAME,
  SYNC_CHANNEL,
  syncOverwrites,
  writeConfig,
} from "./storage.js";
import { sameFaction } from "./report.js";
import { EMBED_COLOR, summaryEmbeds, type NowInfluence } from "./summary.js";
import { statusEmbeds } from "./status.js";
import type { EdcnFactionSystem } from "./edcn.js";
import { type DiscordApi, DiscordHttpError, type Env, type GuildConfig, type MessagePayload } from "./types.js";

/** Permission bits: Administrator, Manage Server. */
const ADMINISTRATOR = 0x8n;
const MANAGE_GUILD = 0x20n;
/** Interactions Discord sends: ping, command, a menu chosen in a message, typing an option. */
const PING = 1;
const COMMAND = 2;
const COMPONENT = 3;
const AUTOCOMPLETE = 4;
/** Interaction answers; message flag: only the member sees it. */
const PONG = 1;
const MESSAGE = 4;
const DEFERRED = 5;
const DEFERRED_UPDATE = 6;
const AUTOCOMPLETE_RESULT = 8;
const EPHEMERAL = 64;
/** Message components: a row, a menu of texts. */
const ACTION_ROW = 1;
const STRING_SELECT = 3;
/** The menus of /bgs faction list (their custom_id). */
const MENU_DEFAULT = "bgs:faction:default";
const MENU_REMOVE = "bgs:faction:remove";
/** Discord: a menu option's value and label, at most 100 characters; a faction name too here. */
export const MAX_FACTION_NAME = 100;

export const TICK_URL = "https://tick.edcd.io/api/tick";
/** Discord waits 3 seconds for the choices: the server's own data gets two of them. */
const SEARCH_TIMEOUT_MS = 2000;
/** The factions members saw this many days back are offered when adding one. */
const SEEN_DAYS = 7;

/** `work`'s result, or `fallback` when it fails or takes longer than SEARCH_TIMEOUT_MS. */
function withinTime<T>(work: Promise<T>, fallback: T): Promise<T> {
  return Promise.race([
    work.catch(() => fallback),
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), SEARCH_TIMEOUT_MS)),
  ]);
}

export interface Context {
  env: Env;
  api: DiscordApi;
  /** The bot's own address (https://…), written into the keys. */
  botUrl: string;
  now: number;
  /** The last BGS tick (ISO), or null when unknown. */
  tick: () => Promise<string | null>;
  /** The game's factions matching a text (autocomplete of /bgs faction add), from the bundled list. */
  searchFactions?: (typed: string) => Promise<string[]>;
  /** A faction's systems from EDCN (edcn.ts); null when this copy isn't connected or it can't answer. */
  edcnFaction?: (faction: string) => Promise<EdcnFactionSystem[] | null>;
}

/** What to answer now, and the work that finishes the answer afterwards. */
export interface Answer {
  response: Record<string, unknown>;
  later?: () => Promise<void>;
}

/** A command's option; subcommand groups and subcommands carry their own options. */
interface InteractionOption {
  name: string;
  type?: number;
  value?: unknown;
  focused?: boolean;
  options?: InteractionOption[];
}

interface Interaction {
  type: number;
  token: string;
  /** The bot's application (also its user id): Discord sends it with every interaction. */
  application_id: string;
  guild_id?: string;
  /** The channel the command was typed in. */
  channel_id?: string;
  member?: { user: { id: string }; roles: string[]; permissions: string };
  data?: {
    name?: string;
    options?: InteractionOption[];
    /** A menu's id and what was chosen in it (components). */
    custom_id?: string;
    values?: string[];
  };
}

/** The factions followed, as a card: the default first, starred. */
export function factionListPayload(config: GuildConfig, admin: boolean): MessagePayload {
  const lines = config.factions.map((f, i) => (i === 0 ? `⭐ **${f}** (default)` : `• ${f}`));
  const embed = {
    title: "Factions followed",
    color: EMBED_COLOR,
    description: lines.length ? lines.join("\n") : "None yet: an admin adds one with `/bgs faction add`.",
    footer: {
      text: `${config.factions.length}/${MAX_FACTIONS} · EDCH sends a report for each faction its commander works for`,
    },
  };
  // Menus for admins only (the member's rights are checked again when one is used).
  const menu = (customId: string, placeholder: string, factions: string[]) => ({
    type: ACTION_ROW,
    components: [
      {
        type: STRING_SELECT,
        custom_id: customId,
        placeholder,
        options: factions.map((f) => ({ label: f, value: f })),
      },
    ],
  });
  const components = [];
  if (admin && config.factions.length > 1)
    components.push(menu(MENU_DEFAULT, "Make another faction the default", config.factions.slice(1)));
  if (admin && config.factions.length) components.push(menu(MENU_REMOVE, "Stop following a faction", config.factions));
  return { embeds: [embed], components };
}

/** The options of a command, down to the subcommand: [group?, subcommand, its options]. */
function commandPath(options: InteractionOption[] | undefined): { path: string; options: InteractionOption[] } {
  const first = options?.[0];
  if (!first) return { path: "", options: [] };
  // 2 = subcommand group: its first option is the subcommand.
  if (first.type === 2 && first.options?.[0])
    return { path: `${first.name} ${first.options[0].name}`, options: first.options[0].options ?? [] };
  return { path: first.name, options: first.options ?? [] };
}

const reply = (content: string): Answer => ({
  response: { type: MESSAGE, data: { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } } },
});

const isAdmin = (permissions: string) => {
  try {
    const bits = BigInt(permissions);
    return (bits & ADMINISTRATOR) !== 0n || (bits & MANAGE_GUILD) !== 0n;
  } catch {
    return false;
  }
};

const NO_CHANNEL = `The EDCH bot isn't set up on this server yet (no **#${SYNC_CHANNEL}** channel): an admin runs \`/bgs setup\`, which creates it.`;
const MISSING_PERMISSIONS = `The bot couldn't create the role or the channels: it needs **Manage Roles** and **Manage Channels** (re-add it with the link, or give it these rights). Or create the private text channels **#${SYNC_CHANNEL}** (admins and the bot) and **#${BGS_CHANNEL}** (the role and the bot) and a role yourself, then run \`/bgs setup\` again with \`role\`.`;
const NOT_SET_UP = "The EDCH bot isn't set up on this server yet: an admin runs `/bgs setup` first.";

/** Answers one interaction. */
export async function handleInteraction(interaction: Interaction, ctx: Context): Promise<Answer> {
  if (interaction.type === PING) return { response: { type: PONG } };
  const known =
    ((interaction.type === COMMAND || interaction.type === AUTOCOMPLETE) && interaction.data?.name === "bgs") ||
    (interaction.type === COMPONENT && interaction.data?.custom_id?.startsWith("bgs:"));
  if (!known) return reply("Unknown command.");
  const guildId = interaction.guild_id;
  const member = interaction.member;
  if (!guildId || !member) return reply("The EDCH bot works in a server, not in direct messages.");
  if (ctx.env.DISCORD_GUILD_ID && guildId !== ctx.env.DISCORD_GUILD_ID)
    return reply("This copy of the EDCH bot belongs to another squadron: it does nothing here.");

  const { path, options } = commandPath(interaction.data?.options);
  const option = (name: string) => options.find((o) => o.name === name)?.value;
  const userId = member.user.id;
  // The bot's id: from the settings, or from Discord's own message when it isn't set.
  const botId = ctx.env.DISCORD_APPLICATION_ID || interaction.application_id;
  const admin = isAdmin(member.permissions);
  const ADMIN_ONLY = new Set(["setup", "revoke", "manager", "faction add", "faction remove", "faction default"]);
  const NOT_ADMIN = "Only admins (Administrator or Manage Server) can configure the EDCH bot.";
  // Configuring is for admins; every subcommand is listed to everyone, so it's checked here.
  if (interaction.type === COMMAND && ADMIN_ONLY.has(path) && !admin) return reply(NOT_ADMIN);

  /** The server's channel and settings, or the message saying what is missing. */
  const load = async (): Promise<{ channelId: string; config: GuildConfig; messageId: string } | string> => {
    const channelId = await findChannel(ctx.api, guildId);
    if (!channelId) return NO_CHANNEL;
    const found = await readConfig(ctx.api, channelId, botId);
    return found ? { channelId, ...found } : NOT_SET_UP;
  };

  /** The factions members saw in their systems over the last days, those already followed left out. */
  const seenFactions = async (): Promise<string[]> => {
    const loaded = await load();
    if (typeof loaded === "string") return [];
    const since = new Date(ctx.now - SEEN_DAYS * 86_400_000).toISOString();
    const { snapshots } = await readData(ctx.api, loaded.channelId, botId, since);
    const names = new Set<string>();
    for (const snapshot of snapshots) for (const faction of snapshot.factions) names.add(faction.name);
    return [...names].filter((name) => !loaded.config.factions.some((f) => sameFaction(f, name))).sort();
  };

  // Typing a faction's name (Discord shows at most 25 choices):
  // - /bgs faction add: what was typed first, the factions members saw in their systems, then the
  //   game's factions matching it (the list bundled with the bot);
  // - elsewhere: those the server follows that contain it.
  if (interaction.type === AUTOCOMPLETE) {
    const typed = String(options.find((o) => o.focused)?.value ?? "")
      .trim()
      .slice(0, MAX_FACTION_NAME);
    let names: string[] = [];
    if (path === "faction add" || path === "setup") {
      // Both at once: the factions the members saw in their systems (this server's own data,
      // within the time Discord gives) and the game's (the bundled list, at once).
      const [seen, found] = admin
        ? await Promise.all([
            withinTime(seenFactions(), [] as string[]),
            withinTime(ctx.searchFactions ? ctx.searchFactions(typed) : Promise.resolve([]), [] as string[]),
          ])
        : [[], []];
      const followed = await withinTime(
        load().then((loaded) => (typeof loaded === "string" ? [] : loaded.config.factions)),
        [] as string[],
      );
      const lower = typed.toLowerCase();
      const matching = seen
        .filter((f) => f.toLowerCase().includes(lower))
        .sort((a, b) => Number(!a.toLowerCase().startsWith(lower)) - Number(!b.toLowerCase().startsWith(lower)));
      names = [...(typed ? [typed] : []), ...matching, ...found].filter(
        (f, i, all) =>
          all.findIndex((o) => sameFaction(o, f)) === i && (i === 0 || !followed.some((o) => sameFaction(o, f))),
      );
    } else {
      try {
        const loaded = await load();
        if (typeof loaded !== "string")
          names = loaded.config.factions.filter((f) => f.toLowerCase().includes(typed.toLowerCase()));
      } catch {
        // Nothing offered; the member can still type the name.
      }
    }
    const choices = names.slice(0, 25).map((f) => ({ name: f, value: f }));
    return { response: { type: AUTOCOMPLETE_RESULT, data: { choices } } };
  }

  /**
   * Runs `work` after a deferred answer, then writes its result as the answer. `update`: the
   * answer replaces the message whose menu was used (components) instead of a new one.
   */
  const deferred = (work: () => Promise<string | MessagePayload>, update = false): Answer => ({
    response: update ? { type: DEFERRED_UPDATE } : { type: DEFERRED, data: { flags: EPHEMERAL } },
    later: async () => {
      let content: string | MessagePayload;
      try {
        content = await work();
      } catch (error) {
        // Shown in `wrangler tail`: what failed, never a secret.
        console.error(`/bgs ${path || interaction.data?.custom_id}: ${(error as Error)?.message ?? error}`);
        content =
          error instanceof DiscordHttpError && error.status === 401
            ? "The bot's token is wrong: its host sets DISCORD_BOT_TOKEN again (wrangler secret put) and deploys."
            : error instanceof DiscordHttpError && error.status === 403
              ? MISSING_PERMISSIONS
              : "Something went wrong talking to Discord. Try again in a moment.";
      }
      try {
        // A text answer to a menu replaces the card: no embed or menu stays behind.
        const message = update && typeof content === "string" ? { content, embeds: [], components: [] } : content;
        await ctx.api.editInteractionReply(interaction.application_id, interaction.token, message);
      } catch (error) {
        console.error(
          `/bgs ${path || interaction.data?.custom_id}: the answer couldn't be written: ${(error as Error)?.message ?? error}`,
        );
      }
    },
  });

  /** Changes the factions followed (admins), then shows the list again. */
  const changeFactions = (change: (factions: string[]) => string[] | string, update = false): Answer => {
    if (!admin) return reply(NOT_ADMIN);
    return deferred(async () => {
      const loaded = await load();
      if (typeof loaded === "string") return loaded;
      const changed = change([...loaded.config.factions]);
      if (typeof changed === "string") return changed;
      const config = { ...loaded.config, factions: changed };
      await writeConfig(ctx.api, loaded.channelId, config, loaded.messageId);
      return factionListPayload(config, true);
    }, update);
  };
  const findFaction = (factions: string[], name: string) => factions.findIndex((f) => sameFaction(f, name));
  const removeFaction = (name: string) => (factions: string[]) => {
    const index = findFaction(factions, name);
    if (index < 0) return `**${name}** isn't followed: \`/bgs faction list\` shows those that are.`;
    factions.splice(index, 1);
    return factions;
  };
  const makeDefault = (name: string) => (factions: string[]) => {
    const index = findFaction(factions, name);
    if (index < 0) return `**${name}** isn't followed: add it first with \`/bgs faction add\`.`;
    return [factions[index], ...factions.filter((_, i) => i !== index)];
  };

  // A menu of the factions card.
  if (interaction.type === COMPONENT) {
    const chosen = String(interaction.data?.values?.[0] ?? "");
    if (!chosen) return reply("Nothing chosen.");
    if (interaction.data?.custom_id === MENU_DEFAULT) return changeFactions(makeDefault(chosen), true);
    if (interaction.data?.custom_id === MENU_REMOVE) return changeFactions(removeFaction(chosen), true);
    return reply("Unknown command.");
  }

  const factionName = String(option("name") ?? option("faction") ?? "")
    .trim()
    .slice(0, MAX_FACTION_NAME);

  switch (path) {
    case "faction add":
      if (!factionName) return reply("Give the faction's name, as the game writes it.");
      return changeFactions((factions) => {
        if (findFaction(factions, factionName) >= 0) return `**${factionName}** is followed already.`;
        if (factions.length >= MAX_FACTIONS)
          return `The bot follows ${MAX_FACTIONS} factions at most: remove one first (\`/bgs faction remove\`).`;
        return [...factions, factionName];
      });

    case "faction remove":
      if (!factionName) return reply("Choose a faction.");
      return changeFactions(removeFaction(factionName));

    case "faction default":
      if (!factionName) return reply("Choose a faction.");
      return changeFactions(makeDefault(factionName));

    case "faction list":
      return deferred(async () => {
        const loaded = await load();
        if (typeof loaded === "string") return loaded;
        if (!admin && !member.roles.includes(loaded.config.roleId))
          return `You need the <@&${loaded.config.roleId}> role to see the factions.`;
        return factionListPayload(loaded.config, admin);
      });

    case "setup": {
      const givenRole = String(option("role") ?? "");
      const linkChannel = String(option("link_channel") ?? "");
      const faction = factionName;
      const snowflake = (value: string) => !value || /^\d{17,20}$/.test(value);
      if (!snowflake(givenRole) || !snowflake(linkChannel))
        return reply(`Choose a role (if you want another one than ${ROLE_NAME}) and a text channel.`);
      return deferred(async () => {
        const made: string[] = [];
        let roleId = givenRole;
        let syncId: string;
        let bgsId: string;
        let forum = false;
        const notes: string[] = [];
        try {
          if (!roleId) {
            const role = await ensureRole(ctx.api, guildId);
            roleId = role.id;
            if (role.created) made.push(`the role <@&${roleId}>`);
          }
          const sync = await ensureChannel(ctx.api, guildId, SYNC_CHANNEL, syncOverwrites(guildId, botId));
          syncId = sync.id;
          if (sync.created) made.push(`<#${syncId}> (data, admins only)`);
          // A forum (a post per system); servers without forums (not "Community") get a text channel.
          const overwrites = bgsOverwrites(guildId, roleId, botId);
          let bgs: { id: string; created: boolean };
          try {
            bgs = await ensureChannel(ctx.api, guildId, BGS_CHANNEL, overwrites, "forum");
            forum = true;
          } catch (error) {
            if (!(error instanceof DiscordHttpError) || error.status !== 400) throw error;
            bgs = await ensureChannel(ctx.api, guildId, BGS_CHANNEL, overwrites, "text");
            notes.push(
              `Forums need a Community server (Server Settings → Enable Community): <#${bgs.id}> is a text channel with a thread per system. Enable Community, delete it and run \`/bgs setup\` again to get a forum.`,
            );
          }
          bgsId = bgs.id;
          if (bgs.created) made.push(`<#${bgsId}> (${forum ? "forum" : "channel"} for the role, read-only)`);
          // The text channel of an older set-up isn't written to any more.
          const old = forum ? await findChannel(ctx.api, guildId, BGS_CHANNEL, "text") : null;
          if (old) notes.push(`<#${old}> isn't used any more (the bot writes in the forum now): you can delete it.`);
        } catch (error) {
          if (error instanceof DiscordHttpError && error.status === 403) return MISSING_PERMISSIONS;
          throw error;
        }
        const found = await readConfig(ctx.api, syncId, botId);
        // Setting up again keeps the factions followed; a faction given is added (the first one is the default).
        const factions = [...(found?.config.factions ?? [])];
        let factionNote = "";
        if (faction && findFaction(factions, faction) < 0) {
          if (factions.length < MAX_FACTIONS) factions.push(faction);
          else factionNote = `**${faction}** isn't added: the bot follows ${MAX_FACTIONS} factions at most.`;
        }
        const config: GuildConfig = {
          // What setting up doesn't change is kept (the BGS managers' role, the bot's posts).
          ...found?.config,
          factions,
          roleId,
          bgsChannelId: bgsId,
          bgsForum: forum || undefined,
          linkChannelId: linkChannel || undefined,
          revoked: found?.config.revoked ?? {},
          recapTick: found?.config.recapTick,
        };
        await writeConfig(ctx.api, syncId, config, found?.messageId);
        return [
          made.length ? `Created ${made.join(", ")}.` : "",
          ...notes,
          factionNote,
          factions.length
            ? `Set up: the squadron follows ${factions.map((f) => `**${f}**`).join(", ")} (\`/bgs faction add\` adds an allied faction).`
            : "Set up. Now add the faction to follow: `/bgs faction add`.",
          `Give <@&${roleId}> to the members who report; they link EDCH with \`/bgs link\`${linkChannel ? ` in <#${linkChannel}>` : ""}. The squadron's work shows in <#${bgsId}>.`,
        ]
          .filter(Boolean)
          .join("\n");
      });
    }

    case "manager": {
      const role = String(option("role") ?? "");
      if (role && !/^\d{17,20}$/.test(role)) return reply("Choose a role.");
      return deferred(async () => {
        const loaded = await load();
        if (typeof loaded === "string") return loaded;
        const config = { ...loaded.config, managerRoleId: role || undefined };
        await writeConfig(ctx.api, loaded.channelId, config, loaded.messageId);
        return role
          ? `Members with <@&${role}> are BGS managers: they set the squadron's objectives from EDCH (BGS page). They also need <@&${loaded.config.roleId}> to link EDCH. Admins always can.`
          : "No BGS managers' role any more: only admins set the objectives from EDCH.";
      });
    }

    case "link":
      return deferred(async () => {
        const loaded = await load();
        if (typeof loaded === "string") return loaded;
        if (!member.roles.includes(loaded.config.roleId))
          return `You need the <@&${loaded.config.roleId}> role to link EDCH: ask an admin.`;
        if (loaded.config.linkChannelId && interaction.channel_id !== loaded.config.linkChannelId)
          return `\`/bgs link\` works in <#${loaded.config.linkChannelId}> only.`;
        const key = await makeKey(
          { bot: ctx.botUrl, guildId, channelId: loaded.channelId, userId, issuedAt: Math.floor(ctx.now / 1000) },
          ctx.env.LINK_SECRET,
        );
        const text = [
          `Your EDCH key for ${loaded.config.factions.map((f) => `**${f}**`).join(", ") || "this server"}:`,
          "```",
          key,
          "```",
          'In EDCH: Settings → Discord → paste the key and tick "Send BGS reports". Keep it to yourself: it reports in your name. `/bgs unlink` cancels it.',
          loaded.config.bgsChannelId
            ? `🔕 Mute <#${loaded.config.bgsChannelId}> on this server (right-click → Mute Channel → Until I turn it back on): the bot writes there each time a member reports, so you'd keep getting unread marks, on every server where you linked EDCH.`
            : "",
        ]
          .filter(Boolean)
          .join("\n");
        // By direct message, so it stays with the member; only they see this answer anyway.
        if (await ctx.api.sendDirectMessage(userId, text)) return "Your EDCH key is in your direct messages.";
        return `${text}\n(Your direct messages are closed to this server, so the key is here: only you can see it.)`;
      });

    case "unlink":
    case "revoke": {
      const target = path === "unlink" ? userId : String(option("member") ?? "");
      if (!/^\d{17,20}$/.test(target)) return reply("Choose a member.");
      return deferred(async () => {
        const loaded = await load();
        if (typeof loaded === "string") return loaded;
        loaded.config.revoked[target] = Math.floor(ctx.now / 1000);
        await writeConfig(ctx.api, loaded.channelId, loaded.config, loaded.messageId);
        return path === "unlink"
          ? "Your EDCH keys are cancelled. `/bgs link` gives you a new one."
          : `<@${target}>'s EDCH keys are cancelled. They need the role and \`/bgs link\` to report again.`;
      });
    }

    case "summary": {
      const period = String(option("period") ?? "tick");
      return deferred(async () => {
        const loaded = await load();
        if (typeof loaded === "string") return loaded;
        if (!admin && !member.roles.includes(loaded.config.roleId))
          return `You need the <@&${loaded.config.roleId}> role to see the summary.`;
        let since: string;
        let label: string;
        const tick = period === "tick" ? await ctx.tick() : null;
        if (tick) {
          since = tick;
          label = "since the last BGS tick";
        } else {
          const days = period === "7d" ? 7 : 1;
          since = new Date(ctx.now - days * 86_400_000).toISOString();
          label = days === 7 ? "last 7 days" : "last 24 hours";
        }
        // What a member reported before their keys were cancelled still counts: it was done.
        const actions = await readActions(ctx.api, loaded.channelId, botId, since);
        let factions = loaded.config.factions;
        let own = actions;
        if (factionName) {
          const index = findFaction(factions, factionName);
          if (index < 0) return `**${factionName}** isn't followed: \`/bgs faction list\` shows those that are.`;
          // Actions stored before factions were recorded count for the default one.
          own = actions.filter((a) => sameFaction(a.faction ?? factions[0] ?? "", factions[index]));
          factions = [factions[index]];
        }
        // Each system's influence now, from EDCN (when connected): one call per faction shown.
        const now: NowInfluence = new Map();
        if (ctx.edcnFaction)
          await Promise.all(
            factions.map(async (f) => {
              const systems = await ctx.edcnFaction!(f);
              if (systems) now.set(f, new Map(systems.map((s) => [s.system.toLowerCase(), s])));
            }),
          );
        const shown = summaryEmbeds(factions, label, own, now);
        return shown.length ? { embeds: shown } : `Nothing reported ${label}.`;
      });
    }

    case "status":
      return deferred(async () => {
        const loaded = await load();
        if (typeof loaded === "string") return loaded;
        if (!admin && !member.roles.includes(loaded.config.roleId))
          return `You need the <@&${loaded.config.roleId}> role to see the status.`;
        if (!ctx.edcnFaction)
          return "This bot isn't connected to EDCN: its admin can add EDCN's identifier and fingerprint (README, \"EDCN\").";
        let factions = loaded.config.factions;
        if (!factions.length) return "No faction followed yet: an admin adds one with `/bgs faction add`.";
        if (factionName) {
          const index = findFaction(factions, factionName);
          if (index < 0) return `**${factionName}** isn't followed: \`/bgs faction list\` shows those that are.`;
          factions = [factions[index]];
        }
        const found = await Promise.all(
          factions.map(async (name) => ({ name, systems: await ctx.edcnFaction!(name) })),
        );
        return { embeds: statusEmbeds(found, ctx.now) };
      });

    default:
      return reply("Unknown command.");
  }
}
