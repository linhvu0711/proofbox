import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { FileSystem } from "@effect/platform";
import { extractClaims } from "@namespacelabs/sdk/auth";
import { Clock, Duration, Effect, Option, Redacted, Schema } from "effect";
import { ProviderError, platformReason } from "../errors.ts";
import { runtimeDir } from "../keeper/paths.ts";
import { loginFor } from "../login/provider-login.ts";
import type { LoginFiles } from "../provider.ts";
import { issueTenantToken } from "./namespace-signin.ts";

const TokenExpiry = Schema.Struct({ exp: Schema.Number });

// A tenant token lasts about an hour: mint one per session, reuse it
// for the rest of the process, and keep it in the runtime dir so later
// processes reuse it while its `exp` claim is more than five minutes
// out. `list` calls for its two regions at once, so the in-flight
// trade is single-flight per file — else each caller would mint its own.
const issued = new Map<string, string>();
const locks = new Map<string, Effect.Semaphore>();
const lockFor = (path: string) => {
  const lock = locks.get(path);
  if (lock !== undefined) {
    return lock;
  }
  const made = Effect.unsafeMakeSemaphore(1);
  locks.set(path, made);
  return made;
};

// A token another process left counts while its `exp` claim is further out
// than this.
const STORED_MARGIN = Duration.minutes(5);

// A token counts while its `exp` claim is further out than `margin`: five
// minutes for the copy another process left, the claim itself for the one
// this process minted — a fresh mint is the newest there is.
const alive = (token: string, now: number, margin: number) =>
  Option.exists(
    Schema.decodeUnknownOption(TokenExpiry)(extractClaims(token)),
    (claims) => claims.exp * 1000 - now > margin,
  );

// Older versions kept a bearer-token file per token, and the session trade
// keeps a tenant-token file per session, in the runtime dir; those die with
// the login.
export const NAMESPACE_LOGIN_FILES: LoginFiles = {
  what: "the cached Namespace tokens",
  names: /^ns-(?:token|tenant)-[0-9a-f]{16}\.json$/,
};

export const tenantTokenFor = Effect.fn("namespaceLogin.tenantTokenFor")(
  function* (session: Redacted.Redacted<string>) {
    const fs = yield* FileSystem.FileSystem;
    const fail = (reason: string) =>
      new ProviderError({ provider: "namespace", reason });
    const text = Redacted.value(session);
    const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
    const dir = yield* runtimeDir("ns");
    const path = join(dir, `ns-tenant-${hash}.json`);
    return yield* lockFor(path).withPermits(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const memoed = issued.get(path);
        if (memoed !== undefined && alive(memoed, now, 0)) {
          return Redacted.make(memoed);
        }
        const stored = yield* fs.readFileString(path).pipe(
          Effect.map((file) => file.trim()),
          Effect.orElseSucceed(() => undefined),
        );
        if (
          stored !== undefined &&
          alive(stored, now, Duration.toMillis(STORED_MARGIN))
        ) {
          issued.set(path, stored);
          return Redacted.make(stored);
        }
        const token = yield* issueTenantToken(text);
        yield* fs
          .writeFileString(path, token, { mode: 0o600 })
          .pipe(Effect.mapError((error) => fail(platformReason(error))));
        issued.set(path, token);
        // Keep only this session's tenant token file in the runtime dir.
        yield* fs.readDirectory(dir).pipe(
          Effect.flatMap((entries) =>
            Effect.forEach(
              entries.filter(
                (entry) =>
                  /^ns-tenant-[0-9a-f]{16}\.json$/.test(entry) &&
                  entry !== basename(path),
              ),
              (entry) => fs.remove(join(dir, entry), { force: true }),
            ),
          ),
          Effect.ignore,
        );
        return Redacted.make(token);
      }),
    );
  },
);

// The saved Namespace login the Compute calls run on: a browser session
// traded for a short tenant token. It reads the logins file with `fs`,
// handed in when the login is built.
export const makeNamespaceLogin = Effect.fn(
  "namespaceLogin.makeNamespaceLogin",
)(function* (fs: FileSystem.FileSystem) {
  return yield* loginFor("namespace", tenantTokenFor).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
  );
});
