# proofbox

proofbox is a CLI that lets any coding agent rent a disposable machine, run an app on it, drive its screen, and bring back proof videos and screenshots.

It only checks work. Writing code stays wherever the agent already works (ADR 0001). The Caller drives the Sandbox from outside, so no agent and no model key ever runs inside it (ADR 0002). Any harness, script, or person can use it.

Words are in `CONTEXT.md`. Decisions are in `docs/adr/`.

## What it does

- Creates a Linux or macOS Sandbox, and the Provider deletes it at its Deadline, even when the Caller crashes (ADR 0003).
- Uploads your Work folder (tracked and new files, minus git-ignored ones). The Sandbox never clones your repo and never gets a GitHub token (ADR 0005).
- Runs a Setup script, then sends Secrets from your Secrets file after setup, so setup and Snapshots never hold them.
- Drives the screen at human pace: screenshot, click, hover, type, key, scroll, drag.
- Records the desktop and builds a Proof video in the Sandbox: Still parts over 4 s cut to 4 s, click rings, step captions, under the Size limit (10 MB by default). It also saves a Proof screenshot at each Step mark (ADR 0006).
- Leaves nothing in your repo. Its own config lives in `~/.config/proofbox/` (ADR 0007).

## Providers

| OS | Provider | Notes |
| --- | --- | --- |
| Linux | `namespace` (default) | Base image in a container on a Namespace host. Snapshots are kept for 14 days after last use. |
| macOS | `namespace` (default) | A real Mac. The Setup script runs on every Mac. |
| Linux | `docker` | Local Docker, no cost. The proofbox CI tests use it. |

Windows is not supported.

To pick a Provider per OS, write `~/.config/proofbox/config`:

```json
{ "linux": "docker", "macos": "namespace" }
```

No file means `namespace` for both. `create --provider <name>` overrides it for one Sandbox.

## Inside a Sandbox

On macOS, the user is `runner`, and sudo needs no password. When a macOS dialog asks for a password (a permission, the Keychain, an installer), type the Login password `runner` with `proofbox type`, the way a person does (ADR 0020). `create` checks that the password still works and fails when it does not. System Events, Terminal, and Finder are already allowed for Apple Events. A command that controls another app (for example `osascript -e 'tell application "Safari" …'`) shows a "sshd-keygen-wrapper wants access to control" dialog once per app and waits about 2 minutes. Run it in the background (`proofbox exec "$id" -- sh -c '… &'`), take a `proofbox screenshot`, and click Allow. A Mac made by a proofbox from before this change cannot be used after you update: delete it and create a new one. A Keeper the old proofbox started keeps its Mac until the Mac is deleted.

On Linux, the user is `app`. It has no password and no sudo.

## Install

Needs Node 24.12 or later, pnpm, and git.

Install the commit you want. Use its full 40-character hash in both places, since pnpm 12 builds a package from git only when `--allow-build` names it by this exact key:

```sh
pnpm add -g --allow-build=proofbox@https://codeload.github.com/linhvu0711/proofbox/tar.gz/<commit> github:linhvu0711/proofbox#<commit>
```

After that, `proofbox update` installs the newest commit on main, and `proofbox update --commit <hash>` the commit you name (a short hash works).

To work on proofbox itself, link a clone instead. `pnpm install` builds `dist/`, fetches the source in `repos/`, and turns on git hooks that build `dist/` again after each `git pull`, rebase, and branch switch in this checkout, and run `pnpm lint` and `pnpm typecheck` before each `git push`, which stops if either fails (Git 2.54 or later):

```sh
git clone https://github.com/linhvu0711/proofbox.git
cd proofbox
pnpm install
pnpm link --global
```

In a linked clone, `git pull` builds `dist/` again by itself. To build by hand, run `pnpm install` and then `pnpm build`: a second `pnpm install` alone builds nothing when the lockfile did not change. `proofbox update` would replace the link with a GitHub install.

Then, for the `namespace` Provider, log in first: `proofbox auth login namespace` opens the Namespace login page in your browser and saves a 30-day login (add `--region eu` for Europe; the default is `us`). A token works too: `echo <token> | proofbox auth login namespace --token`, or `PROOFBOX_NAMESPACE_TOKEN`. For CI, make that token while logged in with the browser: `proofbox auth token namespace --name ci --expires 30d` prints it once (at most `1y`). The `docker` Provider needs Docker.

## Example

Run this from your app's folder. The Setup script installs the app's dependencies, and the Secrets file holds its Secrets. Keep both outside the repo (ADR 0007).

```sh
cd ~/code/my-app
id=$(proofbox create --os linux --work . --setup ~/proof/my-app/setup-linux.sh --secrets ~/proof/my-app/app.env)

proofbox exec "$id" -- npm run build
proofbox exec "$id" -- sh -c 'nohup npm start >/tmp/app.log 2>&1 &'
proofbox record start "$id"
proofbox mark "$id" "step 1: open the app"
proofbox click "$id" 640 360
proofbox mark "$id" "step 2: save the post"
proofbox type "$id" "Hello"
proofbox key "$id" ctrl+s
proofbox record stop "$id" --out ~/proof/my-app/proof.mp4   # also saves proof-1.png, proof-2.png there
proofbox delete "$id"
```

The Linux Sandbox user has no sudo, and `$HOME` is the Work folder, so a Setup script installs its tools in a folder of its own, such as `/tmp/pb/bin`. To put them in reach of every later `exec`, it writes `NAME=value` lines to the file at `$PROOFBOX_ENV`, the Setup env, the way a GitHub Actions step writes to `$GITHUB_ENV`:

```sh
mkdir -p /tmp/pb/bin
curl -fsSL https://github.com/pnpm/pnpm/releases/download/v10.18.0/pnpm-linuxstatic-x64 -o /tmp/pb/bin/pnpm
chmod +x /tmp/pb/bin/pnpm
echo "PATH=/tmp/pb/bin:$PATH" >> "$PROOFBOX_ENV"
```

Then `proofbox exec "$id" -- pnpm -v` works with nothing loaded first, and a Sandbox started from the Snapshot gets the same values. The lines follow the Secrets file rules: one `NAME=value` per line, quotes allowed, `#` starts a comment. A bad line fails `create` and names the line. A name in both the Setup env and the Secrets file also fails `create` (ADR 0023).

A Sandbox id has its Provider as a prefix and, for Namespace, its region, for example `ns:us:abc123`. stdout holds only the result (an id, paths, a list). Messages go to stderr. At a terminal, or with FORCE_COLOR=1, stderr shows ✔, ✘, and ! marks in color and one live line per step; NO_COLOR=1 keeps the marks without color. At a dead end, a dim line names the command to run next. A command with nothing else to say prints one ✔ line when it is done. Without a terminal it prints plain proofbox: lines.

## Commands

| Command | What it does |
| --- | --- |
| `auth login <provider>` | Log in to a Provider. Namespace opens its login page in the browser; `--token` reads a token from stdin; `--region us\|eu` sets where new Sandboxes go. |
| `auth status [--json]` | Show each Provider's login. It includes the account, region, expiry, and where it comes from. `--json` prints one line: an array with one item per Provider, `{"provider":…,"login":…}`, where `login` is `not-needed`, `none`, `ok`, `expired`, or `rejected`, plus `from`, `account`, `region`, `expires`, `env`, and `tokenEnd` when known. |
| `auth logout <provider>` | Delete this machine's Sandboxes on a Provider, then remove its login. Prints their ids. Waits first for a create still running here. Sandboxes and Unfinished Sandboxes started elsewhere keep running, and logout names them. Exits 125 when a region could not be checked or a delete failed. |
| `auth token <provider>` | Make a token for CI from the browser login and print it once. Flags: `--name <name>`, `--expires 30d` (at most `1y`). |
| `create --os linux\|macos` | Create a Sandbox and print its Sandbox id. Flags: `--provider docker\|namespace`, `--work <folder>`, `--setup <file>` (its `$PROOFBOX_ENV` lines reach every `exec`), `--secrets <file>`, `--size 4x8`, `--idle 15m`, `--max-life 3h`, `--max-size 500MB` (the most the Work folder upload may send). |
| `upload <id> <folder>` | Send the Work folder to a Sandbox again; only changed and new files go. Deleted files are removed. `--max-size` as on `create`. |
| `exec <id> -- <command>...` | Run a command in a Sandbox and pass its exit code through. A command that is not there exits `127`. `exec` has no time limit: a command can run, and stay quiet, as long as it needs. Ctrl-C stops a stuck one. |
| `screenshot <id> --out <file>` | Save a PNG of the Sandbox screen. It is at the size the Caller clicks in: 1440 x 900 on Linux, 1280 x 800 on a Mac. A spot at x, y in the PNG is `click <id> x y`; `hover`, `scroll`, and `drag` take the same positions. |
| `click <id> <x> <y>` | Click at a spot on the Sandbox screen. `--button left\|middle\|right`. `--double` double clicks, as on an app icon in Finder. |
| `hover <id> <x> <y>` | Move the pointer to a spot on the Sandbox screen and leave it there, so a tooltip shows and stays. It presses nothing. |
| `type <id> <text>` | Type text on the Sandbox screen. |
| `key <id> <keys>` | Press keys on the Sandbox screen. For example `ctrl+s` or `Return`. |
| `scroll <id> <x> <y> <up\|down\|left\|right> [steps]` | Scroll at a spot on the Sandbox screen. |
| `drag <id> <x1> <y1> <x2> <y2>` | Drag from one spot on the Sandbox screen to another. |
| `mark <id> <label>` | Set a Step mark, or a Wait mark with --wait, during a Recording. |
| `mark <id> <label> --wait` | Set a Step mark, or a Wait mark with --wait, during a Recording. The Still part it falls in, or the next one in its step, keeps its "» N s later" label with the reason after it. It starts no step (ADR 0018). |
| `record start <id>` | Start a Recording of the Sandbox screen. |
| `record stop <id> --out <file> [--json]` | End the Recording and download its Proof video, or discard it. Also builds and downloads a Proof screenshot per Step mark. Each Proof screenshot is at the size the Caller clicks in, as `screenshot` gives. `--max-size 10MB` sets the Size limit. `--json` prints `{"video":…,"screenshots":[{"step":1,"label":…,"path":…}]}`; each label is the text given to `mark`, cut to at most 60 characters when longer, never inside an emoji. |
| `record stop <id> --discard [--json]` | End the Recording and download its Proof video, or discard it. With `--discard` there is no Proof video, so a failed run never becomes proof (ADR 0013). `--json` prints `{"discarded":true,"raw":…}`. |
| `live <id> [--json]` | Print the address and password of a Sandbox's Live view. A person can watch and control the screen. `--json` prints `{"address":…,"password":…}` once, then stays open until Ctrl-C. |
| `list [--json]` | List your Sandboxes. Names each Unfinished Sandbox on stderr, with the `delete` command for it. `--json` prints one line of JSON: an array of `{id, os, base, deadline, maxLife}`, `base` only when set. |
| `delete <id>` | Delete a Sandbox. |
| `update [--commit <hash>]` | Install proofbox from GitHub: the newest commit on main, or the commit `--commit` names, as a short or full hash. Prints the short hash it installed. Needs pnpm and git. |

`proofbox <command> --help` describes each argument and option, with its format, default, and an example.

Pixel actions take `--pace human\|fast` (human by default) and `--screenshot <file>` to save the screen after the action, at the same size as `screenshot`. During a Recording, each Pixel action also takes `--mark <label>`: it sets the Step mark and does the action in one call, so `proofbox click <id> 640 360 --mark 'step 3: Click Save'` does what `mark` then `click` do, with one round trip. The label follows the rules of `mark`, and with no Recording the action is refused and does not run. `click` (also with `--double`), `hover`, `scroll`, and `drag` take `--glide` and `--settle`; `type` takes `--letter`, `--type-max`, and `--settle`; and `key` takes `--settle`. Each overrides that part of `--pace`. With `--pace human` the defaults are `--glide 400ms`, `--letter 100ms`, `--type-max 10s`, `--settle 700ms`.

`--json` on `list`, `auth status`, `record stop`, and `live` prints one line of JSON on stdout. On a failure stdout stays empty, the error goes to stderr, and proofbox exits 125.

A screenshot shows what the app draws, not what a field holds. Chromium can draw a ligature pair such as `//` or `::` wrong when a ligature font (JetBrains Mono, Fira Code) is used and the pair is typed at human pace: `https://x.com` shows as `https: /x.com` while the field holds the right text. Before you report a typing bug, check the value the app got (a saved row, the request, the DOM).

A proofbox failure exits `125` with one line on stderr, for example `Sandbox docker:abc123 is gone. Make a new one: proofbox create`; at a terminal the line starts with ✘. A screen command, `mark`, `record`, or a download that gets no answer gives up after 2 minutes plus its own pace or Recording time, and exits `125`; a screenshot or a download tries once more first. The Keeper writes one line per command, and one each time it opens its link again (`link reopen`), to `<runtime folder>/<provider>-<name>.log` (`$TMPDIR/proofbox-<uid>/` unless `PROOFBOX_RUNTIME_DIR` is set): the program, bytes, exit code, time, and how it ended, never the arguments or the input. It keeps one older file, `.log.1`, and stays after `delete`. A command that ran out of memory exits `122` with `Sandbox ran out of memory (4x8). Try --size 8x16.`

On Namespace, a missing local OS record makes proofbox read the host's OS label before it opens a link. If that lookup fails, the command exits `125` without opening a link, rather than guessing Linux. An existing local OS record needs no lookup. A Linux Sandbox made by a proofbox from before this change cannot be used after you update: delete it and create a new one.

## Safety

- A Sandbox is deleted by the Provider at its Deadline: 5 minutes idle on macOS, 15 on Linux, and never later than the Max life of 3 hours.
- User code can never read the Namespace workload token (ADR 0009). `create` checks this and refuses the Sandbox when the check fails.
- proofbox does not cap how many Sandboxes run at once. The Provider's limit does, and proofbox reports it in plain words (ADR 0008).

## Not in scope

Windows, mobile, the accessibility tree, and an MCP server.

## Develop

```sh
pnpm test             # fake Provider, no cloud
pnpm test:docker      # needs Docker
pnpm test:namespace   # needs PROOFBOX_NAMESPACE_TOKEN (make one with `proofbox auth token namespace --name dev --expires 1d`); uses real Namespace minutes
pnpm test:times <run id>  # refresh test/times.json from a CI run's shard reports
pnpm lint && pnpm typecheck
```

Read `CODING_STANDARDS.md` before you change code.

<!-- embed-source:start -->
## Embedded library source

`repos/` holds a full copy of some dependencies' source, so coding agents can read the real implementation and tests instead of guessing from docs. `docs/idioms/` holds short notes that quote the idioms this project uses, with a path into `repos/` above each snippet. `CLAUDE.md` tells agents to start there.

| lib | version | fetched from |
| --- | --- | --- |
| effect | 3.22.2 | https://github.com/Effect-TS/effect.git at tag `effect@3.22.2` |

Rules:

- Never import from `repos/`. Import from the installed package.
- Never edit files under `repos/`. They are replaced wholesale on the next fetch.
- Lint, type-check, and tests skip `repos/`.

`repos/` is not in git. `pnpm install` in a git checkout runs `scripts/sync-repos.sh`, which reads the table in `repos/README.md` and does a shallow clone of each pinned tag. It skips a folder with no `.git`, such as a GitHub install. Run the script by hand if the folder is missing. Set `EMBED_SOURCE_SKIP=1` to skip the fetch.

After bumping a package, change its tag in `repos/README.md`, run `scripts/sync-repos.sh`, and change the version in this table, in the `CLAUDE.md` table, and in the first line of each `docs/idioms/effect-*.md` file.
<!-- embed-source:end -->
