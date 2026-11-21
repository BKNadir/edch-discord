// EDCH-Discord as a Cloudflare Worker (wrangler deploy): the handler (handler.ts) with the game's
// faction list bundled as text, and every 15 minutes the factions' status (autoStatus.ts). On a
// machine of its own, scripts/server.mjs runs the same handler and timer.

import { createHandler } from "./handler.js";
import { updateAllStatus } from "./autoStatus.js";
import { discordRest } from "./discordRest.js";
// Built by scripts/build-factions.mjs (npm run update); bundled as text.
import FACTIONS_TEXT from "./generated/factions.txt";
import type { Env } from "./types.js";

const handle = createHandler(() => FACTIONS_TEXT);

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext): Promise<Response> => handle(request, env, ctx),
  // Every 15 minutes (wrangler.toml, [triggers]): the factions' status post (autoStatus.ts).
  scheduled: (_event: ScheduledController, env: Env, ctx: ExecutionContext) => {
    ctx.waitUntil(updateAllStatus(discordRest(env.DISCORD_BOT_TOKEN), env));
  },
};
