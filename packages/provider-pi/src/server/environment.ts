import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import type { PiSettings } from "../settings.ts";

export const resolvePiEnvironment = Effect.fn("resolvePiEnvironment")(function* (
  settings: Pick<PiSettings, "agentDir"> | undefined,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<NodeJS.ProcessEnv> {
  const platform = yield* HostProcess.Platform;
  const home =
    (platform === "win32" ? environment.USERPROFILE : environment.HOME)?.trim() ||
    (yield* HostProcess.HomeDirectory);
  const agentDir = settings?.agentDir?.trim() || environment.PI_CODING_AGENT_DIR?.trim();
  const sessionDir = environment.PI_CODING_AGENT_SESSION_DIR?.trim();
  return {
    ...environment,
    ...(agentDir ? { PI_CODING_AGENT_DIR: expandHomePath(agentDir, home) } : {}),
    ...(sessionDir ? { PI_CODING_AGENT_SESSION_DIR: expandHomePath(sessionDir, home) } : {}),
  };
});
