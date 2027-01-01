import { randomUUID } from "node:crypto";
import { Effect, Ref, Stream } from "effect";
import { collectEvents } from "../command-events.ts";
import {
  type ProviderError,
  UploadFailedError,
  type WorkFileGrewError,
} from "../errors.ts";
import type { HeldSandbox } from "../held-sandbox.ts";
import { KeeperClient } from "../keeper/keeper-client.ts";

// The Sandbox side of one upload. Its input is three texts of known sizes
// (ancestor folders, removed paths, the new hash list), then the archive,
// then the end mark. It prints the symlinks it dropped, or on a failure the
// name of the step that failed.
//
// - The saved list goes first and comes back last, so an upload that stops
//   part way leaves none.
// - `take` reads with dd: `head -c` may read past its count, into the next
//   text.
// - A cut-off archive can look whole to tar, so the list is saved only when
//   the last bytes of the input are the end mark. tar takes the named pipe,
//   since some tails open their input again, which blocks on one.
// - Removal runs before extraction: a path that changed kind (a folder that
//   became a file, or the reverse) blocks tar. -rf also clears folder
//   members of removed paths that the Caller never listed.
const UNPACK = `list=$1; mark=$2; step=sh
trap 'code=$?; rm -f "$list".*; [ "$code" -eq 0 ] || printf %s "$step"; exit "$code"' EXIT
take() {
  got=0
  while [ "$got" -lt "$1" ]; do
    had=$got
    dd bs=$(($1 - got)) count=1 2>/dev/null >> "$2" || return
    got=$(($(wc -c < "$2")))
    [ "$got" -gt "$had" ] || return 1
  done
}
rm -f "$list" "$list".* || exit
: > "$list.links" && : > "$list.remove" && : > "$list.new" || exit
take "$3" "$list.links" && take "$4" "$list.remove" && take "$5" "$list.new" || exit
step=xargs
xargs -0 sh -c 'for dir do if [ -L "$dir" ]; then printf "%s\\0" "$dir"; rm -f -- "$dir" || exit; fi; done' sh < "$list.links" > "$list.dropped" || exit
if [ -s "$list.dropped" ]; then cat "$list.dropped"; cat > /dev/null; exit 0; fi
xargs -0 rm -rf -- < "$list.remove" || exit
step=tar
mkfifo "$list.pipe" || exit
{ tar -x -f - && cat > /dev/null; } < "$list.pipe" &
tee "$list.pipe" | tail -c "\${#mark}" > "$list.end"
wait "$!" || exit
[ "$(tr -d '\\0' < "$list.end")" = "$mark" ] || exit 1
step=mv
mv "$list.new" "$list"`;

// Two zero blocks: a tar archive with no files.
const EMPTY_ARCHIVE = new Uint8Array(1024);

// Runs one upload as one call in the Sandbox: removes `remove`, unpacks
// `archive`, and saves `list`. An ancestor that is a symlink would carry a
// remove or an extract outside the Work folder, so the call drops it, and
// then stops before it changes anything else. It gives the ones it dropped.
export const unpackInSandbox = Effect.fn("unpack.unpackInSandbox")(function* (
  held: HeldSandbox,
  upload: {
    readonly ancestors: ReadonlyArray<string>;
    readonly remove: ReadonlyArray<string>;
    readonly list: string;
    readonly archive:
      | Stream.Stream<
          Uint8Array,
          ProviderError | UploadFailedError | WorkFileGrewError
        >
      | undefined;
  },
) {
  const keeper = yield* KeeperClient;
  const mark = randomUUID();
  const encoder = new TextEncoder();
  const texts = [
    upload.ancestors.join("\0"),
    upload.remove.join("\0"),
    upload.list,
  ].map((text) => encoder.encode(text));
  // An archive that fails here ends the input with no mark. The command
  // then ends by itself with the list gone, so the next upload never
  // meets one that still runs.
  const packError = yield* Ref.make<
    ProviderError | UploadFailedError | WorkFileGrewError | undefined
  >(undefined);
  const archive = (upload.archive ?? Stream.make(EMPTY_ARCHIVE)).pipe(
    Stream.concat(Stream.make(encoder.encode(mark))),
    Stream.catchAll((error) =>
      Stream.drain(Stream.fromEffect(Ref.set(packError, error))),
    ),
  );
  const { exitCode, stdout } = yield* collectEvents(
    yield* keeper.exec(
      held.id,
      [
        "sh",
        "-c",
        UNPACK,
        "sh",
        held.files.hashList,
        mark,
        ...texts.map((text) => String(text.length)),
      ],
      { stdin: Stream.concat(Stream.fromIterable(texts), archive) },
    ),
  );
  const failed = yield* Ref.get(packError);
  if (failed !== undefined) {
    return yield* failed;
  }
  if (exitCode !== 0) {
    return yield* new UploadFailedError({
      id: held.id,
      command: stdout || "sh",
      code: exitCode,
    });
  }
  return stdout.split("\0").filter((link) => link !== "");
});
