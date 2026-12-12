import { Effect } from "effect";
import { callerArgv, type Transport } from "../../src/command-checks.ts";
import { makeFakeProvider } from "../../src/fake/fake-provider.ts";
import type { Provider } from "../../src/provider.ts";
import { withCall } from "./connection.ts";
import { nodeFs } from "./node-fs.ts";

// A fake Sandbox that reports itself as a Mac with a desktop, whose exec
// gives each command the answer that answer returns. Its files live in root.
export const fakeMac = (root: string, answer: Transport["call"]): Provider => {
  const base = makeFakeProvider({ fs: nodeFs, root, watch: "none" });
  return {
    ...base,
    offers: {
      ...base.offers,
      macos: {
        sizes: [{ cpu: 4, ramGb: 7 }],
        features: new Set(["desktop", "recording"]),
      },
    },
    connect: (sandbox) =>
      Effect.map(base.connect(sandbox), (connection) =>
        withCall(connection, (argv, options) =>
          answer(callerArgv(argv), options),
        ),
      ),
  };
};
