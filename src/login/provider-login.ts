import type { FileSystem } from "@effect/platform";
import { Clock, Config, Context, Effect, Option, Redacted } from "effect";
import {
  LoginExpiredError,
  NotLoggedInError,
  type ProviderError,
  type ProviderUnavailableError,
} from "../errors.ts";
import { changeLogins, readLogins, type SavedLogin } from "./logins-file.ts";

const envTokenName = (provider: string) =>
  `PROOFBOX_${provider.toUpperCase()}_TOKEN`;

const envRegionName = (provider: string) =>
  `PROOFBOX_${provider.toUpperCase()}_REGION`;

const envToken = (provider: string) =>
  Config.option(Config.redacted(envTokenName(provider)));

const envRegion = (provider: string) =>
  Config.option(Config.string(envRegionName(provider)));

// A command run inside it acts with the saved login only, never the env
// token: logout and `auth token` use it. It reaches each login call the
// Provider makes for that command.
class SavedLoginOnly extends Context.Reference<SavedLoginOnly>()(
  "proofbox/SavedLoginOnly",
  { defaultValue: () => false },
) {}

export const savedLoginOnly = Effect.fn("providerLogin.savedLoginOnly")(
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, SavedLoginOnly, true),
);

// The login a command acts with, where it came from, and whether a saved
// one is past its time.
export type Login =
  | {
      readonly source: "env";
      readonly env: string;
      readonly token: Redacted.Redacted<string>;
      readonly region: Option.Option<string>;
    }
  | {
      readonly source: "saved";
      readonly state: "ok";
      readonly saved: SavedLogin;
      readonly region: Option.Option<string>;
    }
  | {
      readonly source: "saved";
      readonly state: "expired";
      readonly expiresAt: Date;
      readonly saved: SavedLogin;
      readonly region: Option.Option<string>;
    };

// The env token wins over the saved login; a saved login past its
// expiresAt is an expired one. None when the Provider has neither.
export const findLogin = Effect.fn("providerLogin.findLogin")(function* (
  provider: string,
) {
  if (!(yield* SavedLoginOnly)) {
    // A redacted string can never fail to load, so `option` yields None
    // for a missing variable and anything else is a defect.
    const env = yield* Effect.orDie(envToken(provider));
    if (Option.isSome(env)) {
      return Option.some<Login>({
        source: "env",
        env: envTokenName(provider),
        token: env.value,
        region: yield* Effect.orDie(envRegion(provider)),
      });
    }
  }
  const logins = yield* readLogins;
  const saved = logins[provider];
  if (saved === undefined) {
    return Option.none<Login>();
  }
  const region = Option.fromNullable(saved.region);
  const now = yield* Clock.currentTimeMillis;
  if (saved.expiresAt !== undefined && saved.expiresAt.getTime() <= now) {
    return Option.some<Login>({
      source: "saved",
      state: "expired",
      expiresAt: saved.expiresAt,
      saved,
      region,
    });
  }
  return Option.some<Login>({ source: "saved", state: "ok", saved, region });
});

// The token and region a Provider acts with. A browser login holds a
// session, which `trade` turns into that token.
export const loginFor = Effect.fn("providerLogin.loginFor")(function* (
  provider: string,
  trade?: (
    session: Redacted.Redacted<string>,
  ) => Effect.Effect<
    Redacted.Redacted<string>,
    ProviderError | ProviderUnavailableError | LoginExpiredError,
    FileSystem.FileSystem
  >,
) {
  const found = yield* findLogin(provider);
  if (Option.isNone(found)) {
    return yield* new NotLoggedInError({ provider });
  }
  const login = found.value;
  if (login.source === "env") {
    return { token: login.token, region: login.region };
  }
  if (login.state === "expired") {
    return yield* new LoginExpiredError({ provider });
  }
  const saved = login.saved;
  if (saved.way === "browser") {
    // A browser slot is no token yet; without a trade it logs in nowhere.
    if (trade === undefined) {
      return yield* new NotLoggedInError({ provider });
    }
    return { token: yield* trade(saved.session), region: login.region };
  }
  return { token: saved.token, region: login.region };
});

// The browser session a command that acts as the person needs, such as
// `auth token`. The env token never counts, since it cannot make tokens.
export const savedBrowserSession = Effect.fn(
  "providerLogin.savedBrowserSession",
)(function* (provider: string) {
  const found = yield* savedLoginOnly(findLogin(provider));
  if (
    Option.isNone(found) ||
    found.value.source === "env" ||
    found.value.saved.way !== "browser"
  ) {
    return yield* new NotLoggedInError({ provider });
  }
  if (found.value.state === "expired") {
    return yield* new LoginExpiredError({ provider });
  }
  return found.value.saved.session;
});

// A saved login's name in the replaced note: its account, or the
// token's last four when it has none.
const nameOf = (login: SavedLogin) =>
  login.account ??
  (login.way === "token"
    ? `token …${Redacted.value(login.token).slice(-4)}`
    : "the old login");

// Saves the Provider's login in its slot, and returns the name of the
// login it replaced, if any.
export const saveLogin = Effect.fn("providerLogin.saveLogin")(function* (
  provider: string,
  login: SavedLogin,
) {
  const before = yield* changeLogins((logins) => ({
    ...logins,
    [provider]: login,
  }));
  return Option.map(Option.fromNullable(before[provider]), (previous) =>
    nameOf(previous),
  );
});
