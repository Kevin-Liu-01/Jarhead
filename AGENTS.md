# jarhead: agent index

Voice-first computer-use assistant for Kevin's Mac, built on GPT-Live-1
delegation: the voice owns the conversation, a brain of Kevin's choosing owns what
happens, a Swift helper owns the Mac.

## Boot

1. Read `docs/REDESIGN.md` section 4, the hard rules. Open the rest of it when
   the task needs it: section 3 for the shape of v2, sections 5 and 5b for the
   latency budget, section 7 for the package map, and the dated sections from 9
   on for the decision behind a subsystem. `docs/LEARNINGS.md` holds what cost
   real time to learn; read its entries on the Live session, audio, the Swift
   build and CI, permissions, hands or the Console before changing them.
2. `pnpm run doctor` and read what it says before touching anything live.
3. `pnpm run check` must be green before and after your change. Wall-clock
   ceilings in tests carry `RUNNER_SLACK` (×3 under `GITHUB_ACTIONS`, ×1 on a
   Mac) and the `[measure]` lines keep the real numbers; the suite runs four
   files at a time (`--test-concurrency=4`) because the timing asserts were
   written for one Mac, not seventeen workers, and a timing failure under
   `pnpm test` on a busy Mac is re-run alone before it is called a regression.
4. `pnpm test` (and each package's `test` script) loads `scripts/test-preload.mjs`
   into every test process. The fences: a temp `JARHEAD_STATE_DIR` and a temp `HOME`
   (a `.gitconfig` only); every other `JARHEAD_*` variable (but the suite's own
   `JARHEAD_TEST_*` knobs) and every secret key unset, and `JARHEAD_AUTO_WAKE=0` and
   `JARHEAD_NO_AUDIO=1` set; `fetch` off loopback answers a synthetic 401 (throws under
   `JARHEAD_TEST_NET=strict`, as CI runs it) and a WebSocket off loopback is refused;
   `osascript`, `open`, `say`, `afplay`, `shortcuts`, `automator` and `screencapture` run
   a refusing stub, and so do `codex` and `claude` outside the temp dir (a test's own
   fake under `os.tmpdir()` still runs) and any program inside an app under
   `/Applications` or `~/Applications`. Its header says what the fences miss: a
   `node --import tsx` child does not load the preload.

## Rules

- **Nothing on the voice path awaits a tool.** The brain reports through a
  `BrainSink`; the `Delegator` decides what reaches Live. Do not call
  `LiveSession.append*` from a tool.
- **Policy lives in one place:** `packages/core/src/policy.ts` decides
  run/confirm/refuse; the confirmation handshake is `ConfirmationState` in
  `packages/hands`. Every brain goes through `ToolRunner`; do not add a second
  path for "just this tool".
- **Coordinates are global points**, origin top-left of the main display, y
  down. Kevin's second display is *above* the main one: negative y is normal.
  Model coordinates are pixels of the last screenshot; `Screen` maps between.
- **Ledger is append-only.** The Console shows only what was recorded.
- **Protocol first.** App ↔ engine types are `packages/protocol`; the Swift
  mirror is `apps/mac/Sources/Jarhead/Model/Protocol.swift`; the socket frames are
  `packages/daemon/src/wire.ts`. Change the TS first, then the mirror.
- No new npm dependencies without a reason in the PR description. No build
  step for the engine: TypeScript runs through tsx; the app is `swift build`.
- Never commit keys. `~/.jarhead/env` is the only home; the daemon loads no
  `.env` file from the checkout. The app writes it through `config.set-secrets`
  (Setup / Console) and only ever reads back presence and probe results
  (`snapshot.setup`), never a value.
- **Agents link to anything, not to one tool.** The `sessions` connector finds
  the agent sessions on this Mac (Claude Code, Codex, other CLIs on disk or
  running); `claude-code` continues one. Do not add a connector for a specific
  product.
- **Agent statuses are lease-bounded, and `ended` is a word.** `AgentStatus` =
  `working` (a live owner process, a turn-bearing write within 30 s, no closing
  marker) · `idle` (a live owner otherwise) · `blocked` (an open permission
  question) · `done` (archived, or a run that finished and closed) · `ended` (no
  live process, however old; a session with no process is over) · `unknown`
  (the process evidence itself was missing: a degraded `ps`/`lsof`; never "old")
  · `offline` (a run handle closed). `AgentInfo.hint` says why a row reads as it
  does; `detail` carries no relative time (clients format it from `updatedAt`, so
  nothing churns a snapshot a second). Everywhere six statuses are known, seven
  are: `waitSettled` (ended settles), the brain's `agents_list` / `agent_wait`
  text, `jarhead status` (`agents N (3 working · 8 ended)`, an
  `AGENT_STATUSES satisfies Record<AgentStatus, 0>` pin), the Sessions rail. A
  tool call with no result when its session ended reads `interrupted`, no pulse.
  `send()` to an `ended` Codex session still resumes it.
- **Delete; history is git.** Superseded code is removed outright: no alias
  shims, no deprecated fields, no fixtures of retired shapes. The one compatibility
  kept is files under `~/.jarhead` written before 2026-09-13: ledger day files hold
  `worker` rows, `step.worker`, session rows without `language`, `pause` / `resume`
  rows without a session, `"?"` closes and per-session utterance ids (every reader
  skips or tolerates them); and `settings.json` says `workers` (read as `threads`) and
  may carry `replayFinish` (dropped).
- **Gated by policy, not by absence.** The brain can read, write, run, fetch and
  script anything on this Mac; `packages/core/src/policy.ts` decides per call
  (`classifyAction` / `classifyPath` / `classifyAppleScript` / `classifyUrl`):
  run, confirm (the `ConfirmationState` handshake), or refuse (the never list
  and the secret stores: `~/.jarhead/env`, `~/.ssh`, keychains, cookies,
  `.env*`). Add a gate there with a table-driven case in `policy.test.ts`; never
  special-case a tool in the runner. The shell gate is lexical and fails closed:
  strip wrappers (`command`, `exec`, `env`, `sudo`, `then`), read inner shells
  (`bash -c`, `eval`) and one-liner scripts, normalise paths (`~`, `$HOME`,
  `/Users/x`, `/./`, `//`, and `/private/var` ≡ `/var`), and refuse anything
  that *sweeps* a folder holding a secret (a glob in it, a `cd` into it, a
  recursive reader or archiver naming it) whether or not the secret's name
  appears. Egress (a network client carrying a file, `$(…)`, a body or a pipe)
  and environment dumps (`env`, `set`, `ps -E`, `launchctl getenv`, or a one-liner
  that reads `process.env` or `os.environ` whole) confirm.
- **Local brain: read, chat, embed, never pull.** The daemon's requests to a
  local model server (Ollama, LM Studio, llama.cpp) are exactly: `GET /api/version`,
  `GET /api/tags`, `POST /api/show`, `GET /api/ps`, `GET /v1/models`,
  `POST /api/chat`, `POST /api/generate` (body has `keep_alive` and no `prompt`),
  `POST /api/embed`, `POST /v1/chat/completions`, `POST /v1/embeddings`,
  `GET /api/v0/models`, `GET /health`, `GET /props`. Any other path fails the
  `never-writes` test in `packages/brain`. Never `/api/pull`, `/api/create`,
  `/api/delete`, `brew`, `ollama launch`, or starting a server. The row prints the
  command; Kevin runs it (`ProblemRemedy.copy` is text a surface offers to copy,
  never something it executes). The brain itself meets the same gate: in
  `classifyAction`'s destructive-shell table `ollama (pull|rm|create|push|cp|run|launch)` and
  `lms (get|import|rm)` are `confirm`: the model must pass the confirmation
  handshake before it fetches or deletes weights. `auto` never resolves to `local`;
  Kevin picks it. Everything Ollama-side is pinned by fake-server tests, since no
  Ollama is installed on this Mac; see `docs/LOCAL.md`.
- **"Kevin named it" means Kevin's words.** Every gate that asks whether he
  named a folder, a host, a rail or said "apply anyway" reads
  `BrainTask.request` + `BrainTask.kevinDialogue` (his utterances, filled by the
  `Delegator` from `transcript.since(…, "kevin")`), never `dialogue`, which
  carries Jarhead's own lines. Do not pass the rendered dialogue to a gate.
- **Judge the real path.** `classifyPath` takes `realPath` (the runner computes
  it with `realPathOf`, parent-resolved for files that do not exist yet) and
  checks both spellings; `listTree` / `walkSearch` use `lstat` and never follow
  links; `run_shell` refuses a `cwd` inside a secret store or one of the folders
  that hold one. The running checkout (`REPO_ROOT`) is not a scratch folder:
  writes into it by file tool, shell or `agent_start` confirm with "self_edit is
  the way".
- **Jarhead edits itself only through the self-edit loop** (`packages/brain/src/
  selfedit.ts`, docs/REDESIGN.md §10): a worktree under `~/.jarhead/worktrees`,
  a coding agent, `pnpm run typecheck && pnpm test`, a spoken summary, Kevin's
  yes to "apply the change to Jarhead and restart it?", fast-forward into main,
  `engine.requestRestart`. The rails are files as a whole (policy.ts, core's
  index.ts and any new core module, brain.ts, instructions.ts,
  `apps/mac/.../Wake`, selfedit.ts, runner.ts, shell.ts, files.ts, brain's
  index.ts, the automations executor `packages/engine/src/automations/executor.ts`
  (the one place that acts with nobody there, so it never asks, never wakes,
  never deletes), and the notification category
  `apps/mac/.../System/Notifications.swift`, whose two buttons are the island's
  Snooze · Done and never a yes) or, for mostly-ordinary files, changed lines (the
  handshake in toolset.ts, build-mac signing, `permission()` in claude.ts, the
  Codex sandbox flags, `SECRET_KEYS`); a touched rail applies only when Kevin's own words name
  it by whole word or file name. Do not add a hunk-narrowed rail for a
  security-critical file: hunk regexes are dodged by editing the lines around
  them. Bump `SYSTEM_PROMPT_VERSION` when the standing orders change;
  `brain.test.ts` pins the prompt's order, budget (1250 words, v3.5: the automations
  pass moved it from 1100, the name pass reworded the orders without pronouns, and v3.5
  fits the orders to each brain's tool table, 1225 words for the full table; the voice's
  orders are 1449 words under a 1450-word ceiling, `instructions.test.ts`) and tool names.
  The memory pass touched one rail by one optional field (`BrainTask.memory?:
  string` in `brain.ts`, no prompt text, no version bump) because Kevin asked for
  the memory module by name; `# Language` lives in the engine-assembled
  `packages/live/src/language.ts`, not in `instructions.ts`, so no other rail moved.
- **Secrets never enter a child, and never leave a result.** `scrubbedEnv` /
  `codexEnv` strip `SECRET_KEYS` from every process the brain spawns (shell,
  AppleScript, Codex, Claude Code); `loginShellCommand` unsets them again inside
  `zsh -lc`, because `~/.zprofile` re-exports them; the policy refuses commands
  that name the secret stores or a secret-named variable; and `SecretRedactor`
  (`shell.ts`) strikes every known secret value (env keys, everything in the state
  dir's env file, `~/.jarhead/env` by default, their base64) and every key-shaped
  string from every text result before a model reads it. A brain's own built-in
  tools are switched off. The Claude Code brain runs with `tools: []`, denies its
  built-ins by name (`Read`, `Glob`, `Grep`, `LS`, `WebFetch`, `WebSearch`, `Edit`,
  `Write`, `MultiEdit`, `NotebookEdit`, `Bash`, `Task`, `Agent`, `Skill`,
  `ToolSearch`) and loads no settings sources. Codex runs with `features.shell_tool`,
  `view_image` and `apps` off and its hosted `web_search` set to `"disabled"`. Codex
  0.159.2 reads those three features back false (`codex features list`, no turn). Its
  tool list is rendered only by the opt-in `JARHEAD_CODEX_TOOLS_CHECK` turn, which has
  not been run, so it is unproven that Codex offers none of them (RAIL-4 waits on that
  run). A Codex that runs its own command anyway has its turn stopped and its thread
  retired once the command has started (`codex.ts`, `ownShell`). Each brain is told
  only the tools it can call.

## Commands

```bash
pnpm run doctor · pnpm run typecheck · pnpm test · pnpm run check
pnpm build:mac                # builds, signs, installs /Applications/Jarhead.app IN PLACE (rsync; the bundle directory and its inode never change); build/Jarhead.app is a symlink to it. JARHEAD_INSTALL_HYGIENE=0 skips the Dock/LaunchServices audit, =fix also repairs the Dock
pnpm jarhead dock [--fix]     # one Jarhead: Dock tiles + LaunchServices records for /Applications/Jarhead.app, read-only; --fix drops recent tiles, rebuilds the pin, unregisters stale bundle paths, restarts the Dock only on a change
pnpm jarheadd                 # engine daemon alone; JARHEAD_AUTO_WAKE=0 keeps it quiet
pnpm jarhead status | say "…" | probe "…" | agents | hands | live | doctor | cmd go|pause|resume|stop|interrupt|sleep [cause]|mute|unmute|agent.refresh|request-permission <kind|all>|thread.stop|thread.pause|thread.resume   # thread.* take <id|name>; request-permission puts up the system prompt for one grant (the doctor names it)
pnpm jarhead ledger --speed [--days N] | reflex-miss [--days N]   # where the time went (acting→screenshot share, now: lines, round trips by class, generation gaps; a negative interval is left out and counted); the short commands the grammar missed
pnpm jarhead memory [list] [--state live|forgotten|archived|merged|all] | search "…" | forget <id> | restore <id> | add "…" [--kind k] | run   # over the daemon; forget is a state, nothing is deleted
pnpm jarhead automations [list] [--state s] | add "<when> <chime|say|notify|open> <what>" | snooze|done|skip|pause|resume|run|trash|restore <id|name> | rename <id|name> "<name>"   # over the daemon; add arms the free kinds only (no flag is a yes); trash is Move to Trash, nothing is deleted
pnpm jarhead recipes [list] | add <name> "<cmd>" [--cwd D] [--timeout N] | trash <name> | restore <name>   # the approved shell recipes; add prints the shell gate's word first (run · asks · refused · fronts); trash is Move to Trash (trashedAt), restore undoes it; nothing is deleted
pnpm jarhead bench [--fake-hands] [--no-duck] # the tool path and the ear's 250 ms path (+ read during a type, acting call incl. observation, status reflex, targeted stop); exit 1 when p95 to dispatch > 250 ms with the real helper; spends nothing (no OpenAI request); --no-duck skips the Swift duck probe
pnpm jarhead bench --brain [--runs N] [--effort low] [--observe off] [--compare F] [--no-reflex] [--json --out F] # the five representative commands on the real brain (Codex: Kevin's ChatGPT plan, no dollars; canned hands, no real actions); refuses when Codex is not signed in unless --allow-api-spend
pnpm build:hands              # Swift helper → build/jarhead-hands
apps/mac/Scripts/console-preview.sh [scenario] [out.png]   # Console with fake data (fixtures in apps/mac/Scripts/fixtures)
apps/mac/Scripts/onboarding-preview.sh [step] [out.png]    # Setup window with fake data (welcome … done)
scripts/make-readme-shots.sh [--only console|orb|onboarding] [--skip-build] [--audit]   # every README screenshot into docs/media, then an audit of README.md's image links
apps/mac/Scripts/duck-probe.sh              # the echo guard's machine + the start ladder (V4 check lines, no TCC), then the barge-in duck rounds
apps/mac/Scripts/audio-probe.sh [--json|--test] # AUDIO_PROBE_MODE=aec|recording|asleep|private: the graph's state read back, no session (its own .app for the mic grant; AUDIO_PROBE_DIRECT=1 borrows the terminal's); --test plays a chime ONLY with AUDIO_PROBE_PLAY=1
apps/mac/Scripts/recorder-probe.sh · duck-leak-probe.sh   # V3 recorders beside the graph · V2 other apps' level under the unit; both PLAY SOUND, only with AUDIO_PROBE_PLAY=1, never while Jarhead.app is awake
apps/mac/Scripts/playout-probe.sh [--stall [--legacy]] · snapshot-probe.sh   # the playout cushion rendered offline (--stall: the play queue beside the real AudioStateReader) · the app's receive path against a fake daemon; no device, no window, no sound
apps/mac/Scripts/wake-gate-check.sh · sweep-check.sh · hotkey-check.sh · w3-3-check.sh · single-instance-check.sh   # headless: the wake gate (WG-12) · Ask for everything parks (APP-7) · every hotkey but Go / Pause types nothing (D3, D8) · version skew and the Ledger tab (W3-3) · one Jarhead per state dir
apps/mac/Scripts/earcon-check.sh [--bundle build/stage/Jarhead.app]   # headless and silent: the palette's gate, cues, wire hold and echo rule through a recorder, then every sound file opened and decoded (never played)
packages/hands/native/harness/hands-win/check.sh · run-blocking/check.sh   # Kevin's hands win, decided with no event posted · the 5 s capture bound; both run under pnpm test
node --import tsx scripts/live-check.mts list | <LC-n|name> --dry-run | <LC-n|name> --i-accept-spend --cap-usd 1.00   # the paid GPT-Live-1 checks LC-1..LC-10, each run on Kevin's yes; one $1.00 cap per day across checks, kept in <stateDir>/live-check/spend.ndjson (live.lock: one live check at a time); reports in build/live-check/<day>/; scripts/rejudge.mts <report.json> judges a saved report again for free
pnpm build:banner · pnpm build:media   # docs/media/banner.png (the app's orb on its ink field, 2560×800 so one 8 px cell is 4 CSS px; no longer shown by the README, whose top banners and hero GIFs are the site's: site/scripts/make-cards.sh); media = icon + banner; both wear the blob's `^ ^` (scripts/dither.ts FACE)
```

Test launches of anything that opens a voice session must set
`JARHEAD_AUTO_WAKE=0` unless Kevin asked to talk to it: an open session listens
to his microphone and bills per second.

## Audio

The audio graph (`apps/mac/Sources/Jarhead/Audio/`) is read back, never assumed: every claim ends
in a state a probe prints. `docs/AUDIO.md` is the reader's version; this is the record.

- **One setting**: `settings.audio.recording` (default off), nested like `wake`, merged at load,
  written only by `set-settings` (the Console toggle, the status menu row, ⌃⌥R all send that).
  The ducking level is a constant (`VoiceProcessingPolicy.duckLevel = 10`, `.min`), not a knob.
- **The policy** (`VoiceProcessingPolicy`): `aec` = the unit on, told `duck min advanced, agc on,
  bypass off` inside the same `objcTry` that switches it on, released (`setVoiceProcessingEnabled(false)`)
  at every stop and teardown, following the system default input; `recording` = no unit, the ranked
  microphone, the software echo guard (`EchoGuard`/`EchoGuardModel`: hold the wire while Jarhead is
  audible + tail, zero-fill not drop, +12 dB × 120 ms breaks through after 2 s of learning).
- **The ladder** `startLocked` walks (`VoiceProcessingPolicy.attempts`; `winningRung` remembered,
  reset by `setPolicy`, `setPreferredInputDevice` and a failed walk):

  | policy | rung | voice processing | mainMixer → output | notes |
  |---|---|---|---|---|
  | aec | 1 | on | automatic | refused −10875 on this Mac |
  | aec | 2 | on | input-rate | the one that comes up here |
  | aec | 3 | on | hardware | |
  | aec | 4 | off | hardware | the fallback, ranked mic pinned (`pinDevice`): guard armed, `fallback` in the frame, the doctor fails `voice processing` |
  | aec | 5 | off | hardware | the fallback on the system default mic (the pin refused) |
  | recording | 1 | off | hardware | ranked mic pinned; guard on; the one that comes up here |
  | recording | 2 | off | automatic | ranked mic pinned |
  | recording | 3 | off | hardware | no device set: the system default mic, `ranked mic refused; hearing the system default` |

  (`PrivateRoute.enabled` would add two `private` rungs at the top; it is `false`, probe-only.)
  `StartAttempt.pinDevice` is the plain path's `kAudioOutputUnitProperty_CurrentDevice` set, and it
  is skipped outright when the ranked mic already *is* the system default: on a Mac whose default
  input ≠ default output the engine's I/O is one unit on its own aggregate and the set knocks the
  output side out (−10875 on every wiring). A pinned rung whose set fails throws and the ladder moves
  on. `hears` on the plain path is `activeInputUID` (the AU's `CurrentDevice` reads as the engine's
  `CADefaultDeviceAggregate-<pid>-n` there); `aggregatePresent` in the frame is the **unit's**
  `VPAUAggregateAudioDevice-*` (the Swift read-back also carries `engineAggregatePresent`, a fact, not
  on the wire).
- **The four surfaces** read one frame (`AudioStateReadback` → the `audio-state` wire frame →
  `Snapshot.audioState`): Settings › Audio (`SettingsWords.hears` / `.speaks` / `.recordingRow` with
  the `shares the mic` hint, `recordingOn` while on, `sharedWith(_:)` when another process reads the
  mic; the head's `[recording]` badge is `ConsoleDisclosureWords.recording`), the island (`RecordingWords`
  in `UI/HelpCopy.swift`: the mute box at 0.48 while the guard holds, the 2 × 2 dot, the `record.circle`
  chip while tucked, fed by the `jarhead.dock.audio` notice (`NotchDock.audioNotification`, userInfo
  `recording` · `guardHeld` · `shared`); no new zone, no gesture), the status menu row + ⌃⌥R
  (`HelpCopy.recordingRow`: `Recording` · `Hand back the mic, guard the echo, so apps keep their sound` ·
  `Hotkeys.Action.toggleRecording = 9`; the title never flips, the checkmark is the state), `pnpm
  jarhead status` / `doctor` (group `audio`, `--test-audio`). The cost fuse lives in `AppState`
  (`echoTurns`, `echoFuseTurns = 3`, toast `AppState.heardHimself`): three turns of Jarhead's own
  sentence while `guardOn` send `.mute` and nothing else.
- **The probes** (`apps/mac/Scripts/`): `duck-probe.sh` (V4, no TCC) · `audio-probe.sh` (V1, its own
  `AudioProbe.app`; modes `aec|recording|asleep|private`; `--test` is what the doctor shells to; the
  record in `~/.jarhead/audio-probe.json` by mode) · `recorder-probe.sh` (V3) · `duck-leak-probe.sh`
  (V2, macOS 14.2 process tap) · `playout-probe.sh` (the playout cushion, offline render; `--stall`
  the play queue beside the real `AudioStateReader`) · `snapshot-probe.sh` (the app's receive path
  against a fake daemon). Anything that plays sound needs `AUDIO_PROBE_PLAY=1` and otherwise
  prints its plan (recorder/duck-leak exit 0; `audio-probe.sh --test` prints `{"dryRun":true}` and its
  exit still carries the mode's V1 checks). None connects to the daemon; none opens a session.
- **Playback** (`Audio/Playout.swift`, `BargeInDuck.swift`; docs/AUDIO.md §9): 120 ms of silence
  before the first chunk after a reset (start, flush, restart, dry ≥ 0.5 s); an underrun plays at
  once behind a 5 ms fade-in and raises later resets' target to the longest gap + 40 ms, at most
  200 ms; `wouldBeUnderruns` is the no-cushion count on the same timeline. The HAL reads run on
  `jarhead.audio.state`, never on the play queue (stale-marked, else every 30 s). Only the energy
  gate starts a duck: −6 dB unconfirmed, −20 dB on confirmation (the ear's words or Live's
  transcript of Kevin); unconfirmed, it comes back at 700 ms on a quiet mic, 1.5 s at most.
- **Telemetry**: the `audio-state` frame carries `playout`, `duck` and `output` (optional;
  `lateMaxMs` and `queuedMinMs` per window since the last frame, `lateMaxGraphMs` since the graph
  started); `snapshot.liveAudio` while a session is open (delta size, arrival p99/max, ahead,
  gated frames, the loop's max delay less its 10 ms resolution, the echoed rate); one `audio:`
  line in daemon.log at most every 5 s while it changes (`AUDIO_LINE_EVERY_MS`) and a summary at
  close; one `audio.playout` ledger row at session close. `status` prints `playout`, `duck`,
  `output`, `live`, or the ledger's `last session` block with no app; the doctor adds five
  advisory rows (`playout`, `duck`, `residual echo`, `output level`, `live arrival`). A frame's
  malformed telemetry object is shed and the rest passes (`noteShed`, one debug line a minute).
- **The snapshot path**: past `SNAPSHOT_BACKLOG_BYTES` (64 KB) of a client's socket backlog the
  daemon keeps that client one pending snapshot (the newest) and writes it on drain; speaker
  frames and every other frame keep their order. `EngineClient` decodes snapshots off `net`, one
  decode running and one payload (the newest) waiting, so a speaker frame never waits on a decode.
- **The sounds** (`Audio/Earcons.swift`, `App/EarconCues.swift`; docs/AUDIO.md §10): twelve CAFs in
  `apps/mac/Resources/Sounds` (staged by build-mac before signing), one `AVAudioPlayer` each on the
  default output, never the voice's engine, never `NSSound`. The one gate is `Earcons.play`: nothing while
  `AppState.voiceAudioRuns` (connecting included), a wait for the voice's playout to drain
  (`VoiceOutputClock`, dropped past 2 s), one at a time by priority (a higher sound fades a lower one
  started under 250 ms before it), the same sound once per 1.5 s. `awake` is the one session-edge sound: it
  plays before `updateAudioActivity()` starts the graph and `handleMic` zero-fills the wire until
  `EarconWire.holdUntil` (status: `awake held`). Every edge into a mic phase calls `Earcons.enterVoice()`
  first: the rest fades over 50 ms and the wire is held through it; `EarconWire.cut` never shortens a
  hold. `onLocalSay` holds a frame that lands while connecting (`EarconCues.LocalSayHold`), and the
  engine holds a fire's lines for the opening session (`opening` / `holdForSession`, `releaseHeldFires`).
  WakeGate still names `Pop`/`Glass`; `LocalSpeaker.earcon` maps them (`Earcon.gate`). On `local.say`,
  `ring` (the row's kind, `ringOf`) makes a ring and `sound` only picks the file (`Earcon.named`;
  `Ring.of` reads the name when an older daemon sends no `ring`). The alarm ignores Volume (floor 0.67,
  Hero's −19.5 LUFS, after its ramp). `settings.audio.sounds` (absent = macOS's interface-sounds switch)
  and `soundVolume` (0.7) go through `audioSettingsOf`, which keeps only typed fields; rings sound with
  Sounds off. New moments go in `EarconCues` with a check line, never inside a session.
- **Rails**: `Wake/WakeGate.swift` is never touched; the wake listener gets exactly one property set
  on its own input AU (`kAudioOutputUnitProperty_CurrentDevice` → the ranked mic, `hears <name>
  (ranked)`); the barge-in duck stays detached on the plain path (it would duck Jarhead against
  himself); `set-settings` is the only writer of settings; the ledger is append-only (`audio.guard`
  and `audio.playout` rows); taps are `format: nil`; every raising AVFAudio call sits in `objcTry`; nothing paid, ever,
  from a probe.
