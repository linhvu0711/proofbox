import { Effect, Ref } from "effect";
import type {
  InstanceListed,
  NamespaceApi,
} from "../../src/namespace/namespace-api.ts";

// One call the fake got: the method and the arguments it was called with.
export type NamespaceCall = {
  readonly [M in keyof NamespaceApi]: {
    readonly method: M;
    readonly args: Parameters<NamespaceApi[M]>;
  };
}[keyof NamespaceApi];

// The list a Compute API gives for instances: each one in region, or in every
// region when it names none, with every label asked for.
export const listInstances =
  (instances: ReadonlyArray<InstanceListed>): NamespaceApi["list"] =>
  (region, labels) =>
    Effect.succeed(
      instances.filter(
        (instance) =>
          (instance.region === undefined || instance.region === region) &&
          labels.every((label) => instance.labels[label.name] === label.value),
      ),
    );

// An in-process NamespaceApi for Effect tests. Each call goes in `calls`
// first. A method in `answers` answers for itself; with none, `list` gives
// the `instances` in its region with every label asked for, and any other
// method dies, since the test did not expect it.
export const fakeNamespaceApi = Effect.fn("namespaceApi.fakeNamespaceApi")(
  function* (
    options: {
      readonly instances?: ReadonlyArray<InstanceListed>;
      readonly answers?: Partial<NamespaceApi>;
    } = {},
  ) {
    const calls = yield* Ref.make<ReadonlyArray<NamespaceCall>>([]);
    const answers = options.answers ?? {};
    const instances = options.instances ?? [];
    const note = (call: NamespaceCall) =>
      Ref.update(calls, (all) => [...all, call]);
    const unused = Effect.die("unused");
    const api: NamespaceApi = {
      create: (region, req) =>
        note({ method: "create", args: [region, req] }).pipe(
          Effect.zipRight(answers.create?.(region, req) ?? unused),
        ),
      wait: (region, instanceId) =>
        note({ method: "wait", args: [region, instanceId] }).pipe(
          Effect.zipRight(answers.wait?.(region, instanceId) ?? unused),
        ),
      destroy: (region, instanceId) =>
        note({ method: "destroy", args: [region, instanceId] }).pipe(
          Effect.zipRight(answers.destroy?.(region, instanceId) ?? unused),
        ),
      extend: (region, instanceId, seconds) =>
        note({ method: "extend", args: [region, instanceId, seconds] }).pipe(
          Effect.zipRight(
            answers.extend?.(region, instanceId, seconds) ?? unused,
          ),
        ),
      list: (region, labels) =>
        note({ method: "list", args: [region, labels] }).pipe(
          Effect.zipRight(
            answers.list?.(region, labels) ??
              listInstances(instances)(region, labels),
          ),
        ),
      sshConfig: (region, instanceId) =>
        note({ method: "sshConfig", args: [region, instanceId] }).pipe(
          Effect.zipRight(answers.sshConfig?.(region, instanceId) ?? unused),
        ),
      ensureImageExpiry: (repository, digest, hours) =>
        note({
          method: "ensureImageExpiry",
          args: [repository, digest, hours],
        }).pipe(
          Effect.zipRight(
            answers.ensureImageExpiry?.(repository, digest, hours) ?? unused,
          ),
        ),
      checkToken: (token, region) =>
        note({ method: "checkToken", args: [token, region] }).pipe(
          Effect.zipRight(answers.checkToken?.(token, region) ?? unused),
        ),
      makeToken: (tenant, request) =>
        note({ method: "makeToken", args: [tenant, request] }).pipe(
          Effect.zipRight(answers.makeToken?.(tenant, request) ?? unused),
        ),
    };
    return { api, calls };
  },
);

// Answers for an account where each host call works: create makes host
// abc123def4567, and wait, destroy, extend, and ensureImageExpiry end at once.
// A test spreads its own answers over these.
export const hostAnswers: Partial<NamespaceApi> = {
  create: () => Effect.succeed("abc123def4567"),
  wait: () => Effect.void,
  destroy: () => Effect.void,
  extend: () => Effect.void,
  ensureImageExpiry: () => Effect.void,
};

// The calls so far, one line each: the method, then each string and number
// argument, as "destroy us abc123def4567".
export const callLines = Effect.fn("namespaceApi.callLines")(
  (calls: Ref.Ref<ReadonlyArray<NamespaceCall>>) =>
    Effect.map(Ref.get(calls), (all) =>
      all.map((call) => {
        const args: ReadonlyArray<unknown> = call.args;
        return [
          call.method,
          ...args.filter(
            (arg) => typeof arg === "string" || typeof arg === "number",
          ),
        ].join(" ");
      }),
    ),
);
