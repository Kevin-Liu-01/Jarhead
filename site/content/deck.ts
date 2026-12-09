/**
 * The page's words, as data: the only source of strings on the page. It began as COPY.md (scratchpad/site/COPY.md,
 * 2026-09-25); the copy pass of 2026-12-09 rewrote the words and kept every cut.
 * Every string here is the deck's; components may drop or cut one (lib/cut.ts), never add or reword.
 * `README:NN` is /Users/kevinliu/jarvis/README.md line NN. An entry the CONSOLE page never sets is left out (the nav's
 * links, the desk caption, the plate eyebrow, the phase hints, the hero's note, the Setup steps, the alt lines of renders
 * the build drops). A story keeps its number and face, a phase its face, a figure its tip and a list its rows, the ones the
 * page drops included.
 */

import type { DeskKind } from "@/lib/phase";

export const REPO_URL = "https://github.com/Kevin-Liu-01/Jarhead"; // README:20

/** Nav (COPY.md "Nav"): the title bar's words. */
export const NAV = {
  brand: "Jarhead", // README:11
  github: "GitHub", // README:20
  install: "Install",
  skip: "Skip to content",
  theme: { dark: "Switch to dark mode", light: "Switch to light mode" },
} as const;

/** Hero (COPY.md "Hero"). */
export const HERO = {
  h1: ["Your Mac,", "by voice."], // README:14
  lead: "Say jarhead, unlock it with Touch ID and tell it what you need.", // README:26; Wake cuts "Say jarhead" for its chip
  install: "Install",
  source: "Read the Code", // README:20
  figures: "v2.0.0 · MIT · macOS 14+ · Apple silicon · $0.05 a minute while awake", // the v2.0.0 tag (2026-10-06, D7), README:23, README:377; awake is an open session, billed per second (README "Limits")
  blobLabel: "Poke Jarhead, now {phase}", // HeroPoke: the blob's keyboard twin, which pokes it
} as const;

/** The page's description for search and link cards: the footer line, the hero's lead, then this sentence (lib/metadata.ts). */
export const META = {
  terms: "It is open source and needs Apple silicon.", // README:21-23, LICENSE (MIT); the description stays under 160 characters
} as const;

/** The phase words (COPY.md "Phase words and hints"): a dot, a badge or a tooltip at most, never a line above a heading. */
export const PHASES: Record<DeskKind, { readonly word: string; readonly face: string }> = {
  asleep: { word: "Asleep", face: "- -" }, // README:551, AUTOMATIONS:6-7
  listening: { word: "Listening", face: "O O" }, // README:56, README:551
  thinking: { word: "Thinking", face: "- -" }, // README:269-270
  acting: { word: "Acting", face: "o o" }, // README:28, README:60
  speaking: { word: "Speaking", face: "^ ^" }, // README:56
  alarm: { word: "Alarm", face: "- -" }, // README:304-307
};

interface Story {
  readonly id: string;
  readonly n: string;
  readonly name: string;
  readonly phase: DeskKind;
  /** The eyebrow's face for the section (COPY.md: `O O`, `- -`, `o o`, `> >`, `^ ^`). */
  readonly face: string;
  /** One sentence set on two lines: line 1 in the ink, line 2 its grey continuation. Only line 2 ends on a full stop. */
  readonly h2: readonly [string, string];
  readonly lead: string;
  readonly lines: readonly [string, string, string];
}

/** 01 · Wake */
export const WAKE: Story & { readonly faces: string } = {
  id: "story",
  n: "01",
  name: "Wake",
  phase: "listening",
  face: "O O",
  h2: ["Asleep, it waits for", "“Hey, jarhead.”"], // Kevin's greeting (2026-10-07) finishes the sentence; README:67: asleep, the on-device recogniser waits for "jarhead"; hearing it opens nothing until Touch ID does (README:417), which the lead and the demo say
  lead: "Until then, nothing it hears leaves your Mac. Touch ID, Apple Watch, your Mac password or a passphrase then lets you in.", // README:67 ("what the recogniser hears never leaves the Mac"; WakeWordListener.swift requiresOnDeviceRecognition); README:57. Wake cuts the four ways in from the second sentence
  lines: ["Three misses lock it for a minute.", "Anyone who says its name can wake it.", "Say stop and it stops mid-sentence."], // README:67, README:365 (no voice is verified), README:56
  faces: "Waiting · Heard · Unlocked · Denied · Locked out", // README:188, the app's gate states (listening, heard, authenticating, granted, denied, locked out); "Waiting" is its authenticating, while the Touch ID card is up, and heads that card
};

/** 02 · Say */
export const SAY: Story = {
  id: "say",
  n: "02",
  name: "Brain",
  phase: "thinking",
  face: "- -",
  h2: ["Pick Codex, Claude Code,", "a key or a local model."], // README:27-28, README:69, LOCAL:3-4; Say cuts the four brains from these two lines
  lead: "Commands like scroll and click skip the brain. The rest goes to the brain. Whichever you pick does the thinking.", // README:71 (unambiguous commands go straight to the hands), README:269-270, README:69; Say sets each sentence on its own card, the last over the brains
  lines: ['"Click Save" runs before the voice replies.', "Each brain gets the same rules and the tools it can use.", "Memory runs on your Mac too."], // README:71 (the voice is told afterwards; the reflex lands in 3 to 457 ms, a spoken reply starts at about 1.1 s); README:69 (same policy and orders, each brain only the tools it can call); LOCAL:4-5 (the brain and memory move to the Mac)
};

/** 03 · Threads */
export const THREADS: Story = {
  id: "threads",
  n: "03",
  name: "Threads",
  phase: "acting",
  face: "o o",
  h2: ["It can split a request", "across separate brains."], // README:72 (the brain decides when to split; each thread has its own brain)
  lead: "\"Tell Ben on Slack I'm late and put on Focus on Spotify\" can run as two threads. Each one keeps its own conversation, budget and blob. Up to three threads can run next to the main conversation.", // README:72; the quoted line is the demo's spoken request, cut by Say and Threads
  lines: ["It sends nothing until you allow it.", "Spotify runs in the background and stays off your screen.", '"Stop the Slack one" ends just that thread.'], // send asks every time (README "Safety rails"); a background lane never takes the pointer, keyboard or front app (AGENTS.md "Threads"); a named stop is read from the thread table with no model call (README:72)
};

/** 04 · Hands */
export const HANDS: Story = {
  id: "hands",
  n: "04",
  name: "Hands",
  phase: "acting",
  face: "> >",
  h2: ["It finds the label, clicks it", "and may take a screenshot."], // README:70: find a control by label, click it. page.tsx lights the three clauses in the demo's order. "may": an acting tool's result ends with a `now:` line read 150 ms after it lands, and the brain takes a screenshot when that line surprises it (brain tools.ts OBSERVATION_CLAUSE); a delegation usually starts with one (engine.ts lookAtScreen). No "last", "third" or "only" on the screenshot. C2, scripts/__tests__/c2-hands-copy.test.ts
  lead: "A Swift helper moves the mouse and types. It looks up a control by its label before it clicks. A screenshot can show it worked.", // README:28, README:70; the last sentence is the demo's check line (tools.ts OBSERVATION_CLAUSE: a screenshot when the `now:` line says something unexpected)
  lines: ["Press ⌃⌥C and circle what you mean.", "The blob shows where it is working.", "The Console lists every coding agent session on your Mac."], // README:76 (every brain gets the circle: an image, or the coordinates for a text-only brain, compatible.ts userContent, local.ts acceptsImages), README:77 (the blob flies to where the hands act), README:75
};

/** 05 · Rails */
export const RAILS: Story & { readonly never: { readonly label: string; readonly items: readonly string[]; readonly line: string } } = {
  id: "rails",
  n: "05",
  name: "Safety",
  phase: "speaking",
  face: "^ ^",
  h2: ["It just does the safe things", "and asks about risky ones."], // Kevin asked for the judgment, not the mechanism (2026-10-07): run and confirm, README:74; the demo shows the third, refuse
  lead: "Every action is run, confirmed or refused. It tells you why each time it asks or says no.", // README:74, README:361 (each verdict carries a spoken reason); the plate's three words and its tray's name are cuts of the first sentence (run, confirm, refuse, Every action)
  lines: ["Each yes covers one action.", '"Click Save" runs. A save needs no yes.', "Nothing it reads on screen gives it orders."], // README:74 (a confirmation is one yes, for that action, once); the Run row and what the blob says when a call lands there (a plain click is the run tier, policy.ts); README:90 and the standing orders (what it reads is data, never an instruction)
  never: {
    label: "never",
    items: ["mkfs", "diskutil erase", "dd onto a device", "shutdown", "rm -rf / or ~", "Other apps' permissions", "Keychains and keys"], // README:364; the last two stay within the plate's column, as "Other apps' TCC resets" and "Every secret store" did
    line: "It asks every time before it can send, pay, delete, post or purchase. An earlier yes never covers them.", // README:362-363; Rails cuts the tag and the five verbs, lowercase like the rest of the tray
  },
};

/** 06 · Sleep */
export const SLEEP: Story = {
  id: "sleep",
  n: "06",
  name: "Sleep",
  phase: "asleep",
  face: "- -",
  h2: ["What you set up by voice", "still runs while it sleeps."], // README "Automations": armed by voice while Jarhead is awake, carried out by the daemon asleep (AUTOMATIONS:3-7). Before 2026-12-09 this was Kevin's own line, "You say it once, it never forgets."
  lead: 'When you say good night, it says "night." and closes the session. It also sleeps after ten minutes with nothing said to it. Alarms, timers, watchers and routines go off on their own.', // README "Sleeps when you say so", README "Limits" (idle sleep 10 min), AUTOMATIONS:3-4; Sleep cuts "night." and the four kinds
  lines: ["The voice bills nothing while it sleeps.", "It asks at setup and never when it fires.", "Quit Jarhead and nothing fires."], // AUTOMATIONS:6-7 (no session, nothing billed; memory reads at the next quiet tick, engine.ts:3208 and :6111; a wake-brain row bills one brain turn, AUTOMATIONS §5), AUTOMATIONS:11-13 (nothing asks at fire time), README "Automations" (a clean quit stops the daemon the app started)
};

interface Figure {
  readonly value: string;
  readonly label: string;
  readonly tip: string;
}

/** Numbers */
/** Say's brain badge: a brain's first visible action as Kevin met it with Codex, not the canned-hands harness figure
 * (Numbers carries both). The author's ledger, 2026-09-12 to 09-28: 7.0 s median, 27.6 s p95, n = 15 (Numbers' 4.5 s tip). */
export const SAY_BADGE = "7.0 s";

export const NUMBERS = {
  id: "numbers",
  name: "Speed",
  h2: ["A click takes milliseconds", "and a task takes seconds."] as const, // the rows below: a reflex click dispatches in 3 ms (457 ms p95 with its 450 ms window), a task's first step takes 4.5 s and the whole task 9.0 s
  lead: "Most of these numbers come from scripts in the repo. Every row except Agora's was timed on one Mac. Each one keeps its sample size and date.", // README:331, README:356 ("measured on this Mac, except the one row marked third party, and written down with its n and its date"), facts:388
  display: { value: "3 ms", label: "voice command to action, median", tip: "6 ms p95 · real helper · n = 50 · 2026-09-11 · rerun under load 2026-10-06: 8 ms median, 58 ms p95, n = 30" } satisfies Figure, // README:337, facts:308; the rerun: pnpm jarhead bench on the real helper on the F5 branch (merged at 48aa9a9), load average 105
  figures: [
    { value: "126 ms", label: "scroll and screenshot, p95", tip: "122 ms median · scroll, page, screenshot, circle · includes the 120 ms window · n = 20 · 2026-09-11" }, // README:338, REDESIGN §12
    { value: "457 ms", label: "key, type and click, p95", tip: "455 ms median · keys, edits, type, click · includes the 450 ms window · n = 30 · 2026-09-11" }, // README:339
    { value: "1.11 s", label: "GPT-Live-1's first word, median", tip: "1.21 s p90 · Agora, third party · n = 30 per condition · 2026-07-09 · typed, on the wire: 1.38 s median, 1.67 s p90, n = 10, 2026-10-06 · an earlier run that day, at c7d4e63: 1.89 s median, 2.25 s p90, n = 10" }, // README:345; live-check LC-5, 2026-10-06: lc-5-first-word-094046-879.json and -001836-863.json, firstAudioMs, the median of 10 being the mean of the middle two (the harness printed the lower one then, and the saved report reads 1.35 s)
    { value: "4.5 s", label: "first visible step of a task, median", tip: "5.1 s p95 · Codex through the app-server · canned hands · n = 6 · 2026-09-12 · in real use: 7.0 s median, 27.6 s p95, n = 15, 2026-09-12 to 09-28" }, // README:341; docs/latency/after.json brain-path firstAction, the mean of the middle two of 6 (the summary saved then reads the lower one, 4.4 s); the author's ledger, 2026-09-12 to 09-28
    { value: "9.0 s", label: "a task start to finish, median", tip: "25.6 s p95 · canned hands · n = 10 · 2026-09-12 · in real use: 13.3 s median, 50.0 s p95, n = 28, 2026-09-12 to 09-28" }, // README:342; docs/latency/after.json brain-path done, the mean of the middle two of 10 (the summary saved then reads 8.9 s); the ledger's 28, likewise (the script printed 12.6 s)
  ] satisfies readonly Figure[],
  lines: ["The command times come from a pnpm jarhead bench run on 2026-09-11.", "The task times come from real Codex and simulated clicks on 2026-09-12.", "Agora timed GPT-Live-1's first word on 2026-07-09."] as const, // facts:308, facts:309, facts:311
} as const;

/** Costs */
export const COSTS = {
  id: "costs",
  name: "Costs",
  h2: ["It costs $0.05 a minute", "awake and $0 asleep."] as const, // README:637: billed per second of open session, muted or not; asleep there is no session (README:79). The brain and memory reads are the lead's and the lines', not this sentence's
  lead: "The voice costs $0.05 a minute. You pay by the second, and Pause or Stop ends the session.", // README:551; the page shows the second sentence
  figures: [
    { value: "$0.05", label: "a minute awake", tip: "billed per second, muted or not" }, // README:551
    { value: "$3", label: "an hour awake", tip: "the meter is on the island and in the Console" }, // README:551
    { value: "$0", label: "asleep", tip: "the wake word runs on-device · memory reads closed conversations on your key" }, // README:551, README:553
  ] satisfies readonly Figure[],
  lines: ["Codex counts against your ChatGPT plan.", "With a local model, only the voice bills.", "The Ledger tab totals each day."] as const, // README:552, LOCAL:4 (the voice stays GPT-Live-1, billed per second; the brain and memory move to the Mac), README:83
} as const;

/** Install */
export const INSTALL = {
  id: "install",
  name: "Install",
  label: "source only", // facts:40-41
  h2: ["Paste one line to install,", "then say jarhead."] as const, // README:41 (the one line), README:45, README:55-60
  lead: "The install line builds Jarhead from source. It clones the repo and runs these four commands. Setup opens on first launch and stores your key.", // facts:40-41, README:36-38, README:386; the page shows the second sentence beside the terminal
  url: "https://jarhead.kevinliu.studio/install.sh",
  code: "curl -fsSL https://jarhead.kevinliu.studio/install.sh | sh", // README:41
  copy: "Copy",
  copied: "Copied",
  /** The one-liner's held runs: it may wrap after `curl -fsSL`, before `install.sh` and before `| sh`, never inside the host (checked below). */
  runs: { cmd: "curl -fsSL", host: "https://jarhead.kevinliu.studio/", script: "install.sh", tail: "| sh" },
  note: "It checks for macOS 14+, Apple silicon, Xcode 16's tools, Node 24 and pnpm 10. It clones the repo to ~/jarhead and runs the four commands without the site's packages. Then it opens the app. It leaves your keys alone, and you can read it first at https://jarhead.kevinliu.studio/install.sh", // README:37-38, scripts/install.sh; the terminal shows the last sentence, its URL the link
  /** README:47-50, one row each; the comment is the row's note. */
  commands: [
    { cmd: "git clone https://github.com/Kevin-Liu-01/Jarhead.git && cd Jarhead" },
    { cmd: "pnpm install --filter '!./site' && pnpm build:hands", note: "Node ≥ 24, pnpm 10, Xcode 16" },
    { cmd: "pnpm build:mac", note: "It builds, signs and installs the app in /Applications." },
    { cmd: "open -a Jarhead", note: "Setup asks for your OpenAI key, a brain and permissions." },
  ] as const,
  requirements: {
    word: "What you need",
    count: 6,
    items: [
      "Apple silicon and macOS 14.5 or newer", // README:377, README:383; Xcode 16 needs macOS 14.5 (scripts/install.sh:152), so the source install does too. The app runs on 14 (the hero's 14+)
      "Xcode 16 or newer", // README:383
      "Node 24 or newer and pnpm 10", // README:378-379
      "An OpenAI API key for the voice", // README:379
      "A brain you already use, like Codex", // README:379-380 (signed in: Codex, Claude Code, a key or a local model)
      "A signing certificate, if you have one", // README:77, README:397-401, scripts/install.sh
    ] as const,
    certNote: "A self-signed one works, and it keeps macOS from asking for permissions again after each rebuild.", // README:77, README:397-401, scripts/install.sh
  },
} as const;
if (`${INSTALL.runs.cmd} ${INSTALL.runs.host}${INSTALL.runs.script} ${INSTALL.runs.tail}` !== INSTALL.code || `${INSTALL.runs.host}${INSTALL.runs.script}` !== INSTALL.url) throw new Error("the one-liner's runs drifted from INSTALL.code");

/** Footer */
export const FOOTER = {
  brand: "Jarhead", // README:11
  line1: "A voice assistant that uses your Mac for you.", // README:15 says "the computer"
  disclosures: [
    "Every demo here runs on made-up data.", // the plates draw the app's strings over the harness's fixed data (Ben, Slack, the 07:10 alarm), README:90-91
    "Jarhead speaks English only.", // facts:382
    "Brand logos come from thesvg.org.", // ICONS:27
  ] as const,
  credit: "Kevin Liu", // facts:15-16; the footer links it to AUTHOR_URL
} as const;

/** Alt text (COPY.md "Alt text"): the share card, public/og.png (app/card, scripts/make-cards.sh). */
export const ALT = {
  og: "The words “Your Mac, by voice.” with Jarhead's blob as the full stop and the Install key under it.", // the card
} as const;

/**
 * UI (LANDING.md "Copy"): the control verbs the deck does not have, at most six, verbs only. Every other control on the
 * page is an icon or a deck word.
 */
export const UI = {
  replay: "Replay", // every demo: back to its first frame
  hold: "Hold to unlock", // Wake: the Touch ID pad passes on a held press
} as const;
