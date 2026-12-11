import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";

import { runOmpReplayRecorderFromArgv } from "../../../packages/provider-omp/src/server/recordReplay.ts";

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === NodeURL.pathToFileURL(entry).href) {
  await Effect.runPromise(
    runOmpReplayRecorderFromArgv(process.argv.slice(2)).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
  );
}
