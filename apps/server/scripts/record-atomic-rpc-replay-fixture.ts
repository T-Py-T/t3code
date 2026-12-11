import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";

import { runAtomicReplayRecorderFromArgv } from "../../../packages/provider-atomic/src/server/recordReplay.ts";

const entry = process.argv[1];
const isMain = entry !== undefined && import.meta.url === NodeURL.pathToFileURL(entry).href;

if (isMain) {
  await Effect.runPromise(
    runAtomicReplayRecorderFromArgv(process.argv.slice(2)).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
  );
}
