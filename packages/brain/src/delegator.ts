import { EventEmitter } from "node:events";
import { isAbsolute, join } from "node:path";
import { logger, newId, Marks, type Ledger } from "@jarhead/core";
import { chunkForAppend, type LiveSession, type Transcript } from "@jarhead/live";
import { YES_PATTERN, type ConfirmationState } from "@jarhead/hands";
import { MAIN_THREAD_ID, type Delegation, type DelegationStatus, type DelegationStep, type DelegationTimings, type ScreenMark, type TranscriptItem } from "@jarhead/protocol";
import type { Brain, BrainAttachment, BrainResult, BrainSink, BrainTask } from "./brain.ts";
import { markNote } from "./attachments.ts";
import { addressesJarhead, normalizeUtterance, parseReflex, type Reconciliation, type Reflex, type ReflexKind, type ReflexOutcome } from "./reflex.ts";
import { progressLine } from "./responses.ts";
import { ACTING_TOOLS, stampStep, type TimingsExtra } from "./timings.ts";
import { ALL_TOOL_SPECS } from "./tools.ts";

/**
 * Where the voice meets the brain.
 *
 * Listens to one LiveSession, builds a task for every delegation from the
 * transcript, runs it on the brain, and relays progress back through the three
 * append channels with the 500-token cap respected. Also owns the two spoken
 * escape hatches: "stop" ends the running task (through the engine's interrupt
 * when it is wired, so the speaker, the hands and the toast go with it), and a
 * "yes" arms a pending confirmation so the next attempt of that exact action goes
 * through.
 *
 * Two things happen here before a brain is involved. A *reflex* — "scroll down",
 * "press enter", "open Safari" — is run straight through the ToolRunner and the
 * delegation finishes at once. The cheap reversible ones may *prefire*: when the
 * utterance has clearly ended (the transcriber closed the sentence, or it has
 * been quiet for a good while) and Kevin named Jarhead, the reflex runs before
 * Live delegates, as a delegation record of its own — created, stepped and
 * finished on the ledger like any other — which the delegation that follows
 * adopts (by transcript item, never by text alone) and only has to speak for.
 * And the *eyes* pre-warm: a quick screenshot taken while the circled regions are
 * gathered, handed to the brain as its first attachment so its first move can be
 * an action.
 *
 * Two kinds of slot. `running` is the delegation whose brain turn is in flight —
 * still exactly one at a time. A *draining* delegation is one whose brain has
 * finished (or was cut short by Kevin's next request) while the threads it started
 * are still at work: it stays on the timeline, their finish lines land on it, and it
 * closes when they drain. Several may drain at once (a two-app errand, then another,
 * then a third request): each keeps its own record until its own threads are done —
 * a parent is never closed over a hand still working, so every thread's one finish
 * line is still spoken. Kevin's words are judged before anything is superseded: a
 * dismissal ("go to sleep", "that's all") goes to the engine's one sleep function,
 * and a "yes" meant for a thread's question resumes that thread without touching
 * the brain's running turn.
 */

const log = logger("delegator");

/** A delegation the room-talk gate refused: its ledger summary, and the silent note that closes it for the voice. */
const NOT_ADDRESSED = "not addressed to Jarhead, so it did not run";
/** A refusal the session's end settled: no verdict came before the voice went, so it says so (a paid LC-7 reads both as refusals). */
const NOT_ADDRESSED_ENDED = "not addressed to Jarhead before the session ended, so it did not run";
const NOT_ADDRESSED_THINKING = "Not run: those words were not said to you. Say nothing about them.";

/**
 * How long a task waits on the durable-memory lookup, at most. It rides the marks
 * and eyes race (the eyes' quick shot is ~50–250 ms), so a cached query embedding
 * costs nothing visible and a cold one is cut here rather than moving the first
 * action; `jarhead bench` holds delegation → first action within ±50 ms of before.
 */
export const MEMORY_RECALL_MS = 250;

/** Kevin's own lines since `sinceMs`, one per line, oldest first: what the gates read and what memory is asked with. */
function kevinLines(transcript: Transcript, sinceMs: number): string {
  return transcript
    .since(sinceMs, "kevin")
    .map((i) => i.text.trim())
    .filter(Boolean)
    .join("\n");
}

export interface DelegatorOptions {
  readonly live: LiveSession;
  readonly transcript: Transcript;
  readonly brain: Brain;
  readonly confirmations: ConfirmationState;
  readonly ledger?: Ledger;
  /** How much dialogue to hand the brain. */
  readonly dialogueWindowMs?: number;
  /** The user's name for the rendered dialogue's labels (release F1), read live; default "Kevin". */
  readonly userName?: (() => string) | undefined;
  readonly now?: () => number;
  /** Regions Kevin circled since the last task; they ride with the next one and are then consumed. */
  readonly marks?: PendingMarks;
  /**
   * The pre-warm shot: a quick screenshot taken as the task begins, in parallel
   * with the marks, returned as an attachment (`kind: "screen"`) or undefined
   * when there are no eyes right now. The sink is attached so the shot lands in
   * this delegation's timeline.
   */
  readonly eyes?: ((sink: BrainSink) => Promise<BrainAttachment | undefined>) | undefined;
  /**
   * Durable memory of Kevin (the engine's MemoryBridge over @jarhead/memory): given
   * the request plus Kevin's recent lines as the query, answers the rendered block
   * (≤ BRAIN_MEMORY_TOKENS, its own label added by promptParts) or undefined when
   * the store has nothing worth the tokens. It races the marks and the eyes and
   * is cut at MEMORY_RECALL_MS: the first action never waits on a lookup. Absent =
   * no memory in the task.
   */
  readonly memory?: ((query: string, signal: AbortSignal) => Promise<string | undefined>) | undefined;
  /** The reflex table and its runner; absent = every task goes to the brain. */
  readonly reflexes?: ReflexSource | undefined;
  /**
   * Kevin said "stop" while a task ran. When wired (the engine's interrupt) it owns
   * the whole stop — speaker, hands, jobs, toast, this delegation — and the
   * delegator does not cancel on its own; without it the delegator cancels the task
   * itself.
   */
  readonly onStop?: ((reason: string) => void) | undefined;
  /**
   * Kevin dismissed Jarhead through the voice ("go to sleep", "shut off",
   * "goodnight", "that's all for now"): the engine's `fallAsleep("said", …)` — the
   * one closer — gets his words. Judged first in `onDelegation`, before a running
   * task is superseded, so nothing else is started for those words. Without it a
   * dismissal is the brain's like any request (the reflex table never runs it).
   */
  readonly onSleep?: ((phrase: string) => void) | undefined;
  /**
   * A reason to refuse every new delegation right now ("Kevin paused you"), or
   * undefined to take them. A refused delegation still gets its record: created
   * and finished as cancelled with that reason, so the ledger says what happened.
   */
  readonly refuse?: (() => string | undefined) | undefined;
  /**
   * The room-talk gate (LC-7): whether an utterance on the transcript was said TO Jarhead (typed, naming Jarhead, or
   * begun inside the open exchange). GPT-Live-1 delegates what it hears on its own, the room's commands included (LC-7,
   * 2026-10-06: two of five room lines, F4's orders notwithstanding), so room lines are kept out of an addressed
   * request's words. Absent, every utterance counts as addressed (a voice that is not always on, the tests).
   */
  readonly addressed?: ((item: TranscriptItem) => boolean) | undefined;
  /**
   * The gate's verdict on Live's delegation `liveId`, judged on the utterance it was raised for (its request's last;
   * undefined when no words are on the transcript yet) before anything else: an unaddressed one is recorded, refused
   * and closed with a silent thinking append, and nothing reaches the brain, the eyes, the sleep cue, a thread's yes or
   * a running task. A promise while words that look like room talk may still name Jarhead (Live's transcript of a
   * breath's end lags the voice): the engine settles it within its bounded wait. Absent: `addressed` on that utterance.
   */
  readonly delegationAddressed?: ((liveId: string, item: TranscriptItem | undefined) => boolean | Promise<boolean>) | undefined;
  /**
   * A delegation was refused as not addressed and closed for the voice (its silent thinking append has gone): the
   * engine's turn to say the one cue it owes, when the words may have been Kevin's unnamed answer to a question.
   */
  readonly onNotAddressed?: ((liveId: string) => void) | undefined;
  /** Consecutive commentary lines within this window go to Live as one append (default 600 ms; 0 sends each at once). */
  readonly commentaryCoalesceMs?: number | undefined;
  /** Quiet after an utterance the transcriber closed with a full stop before a prefire is considered (default 180 ms). */
  readonly prefireQuietMs?: number | undefined;
  /** Quiet after an utterance with no terminal punctuation before a prefire is considered (default 450 ms: a mid-sentence pause is shorter). */
  readonly prefireLongQuietMs?: number | undefined;
  /** How long a prefired reflex waits to be adopted by Live's delegation before its record is closed as never delegated (default 8 s). */
  readonly prefireTtlMs?: number | undefined;
  /**
   * When Kevin's triggering utterance ended, on the wall clock every other stamp is on:
   * the engine stamps each utterance's last input delta as it arrives (PERF-6), and this
   * becomes `DelegationTimings.speechEndAt`. Undefined for an utterance it has no stamp
   * for: the field stays absent.
   */
  readonly speechEndAt?: ((item: TranscriptItem) => number | undefined) | undefined;
  /**
   * A host with no stamps: the wall clock of the session timeline's zero, or 0 when no
   * session is open; the utterance's `endMs` is placed on it. That timeline drifts from
   * the wall clock, so `speechEndAt` wins whenever it is given.
   */
  readonly sessionStartedAt?: (() => number) | undefined;
  /**
   * Speak the brain's first tool call that does something — a click, a type, a
   * search, a command; never a look (see SILENT_TOOLS) — as one short line through
   * the commentary channel, the moment its step lands, unless the brain has
   * already said something itself. Kevin hears the action as it happens instead
   * of waiting for the summary. Fire-and-forget: nothing waits on it. Default off;
   * the engine turns it on.
   */
  readonly voiceFirstTool?: boolean | undefined;
  /**
   * The engine's threads — the table and the scheduler — as the delegator sees them.
   * With it, a delegation whose brain finished with threads still running drains
   * instead of finishing, a new request parks the running one instead of cancelling
   * its threads, a "yes" for a thread's question resumes that thread, a spoken
   * "stop" is heard while only threads run, a thread verb ("what is Spotify doing",
   * "stop the Slack one", "pause Spotify") is answered from the table as an aside
   * before anything running is touched, words addressed to a live thread by name
   * ("spotify, skip this song") are a follow-up turn on ITS brain, a spoken "stop"
   * with two or more threads live waits STOP_NAME_WAIT_MS for a name before the work
   * is cut, and the overflow rule (`overflow() === "spawn"`) may start a thread instead
   * of superseding the running turn. Absent = no threads anywhere.
   */
  readonly threads?: DelegatorThreads | undefined;
  /** How long the work cut waits for a name after a stop word with ≥ 2 threads live (default STOP_NAME_WAIT_MS; tests shorten it). */
  readonly stopNameWaitMs?: number | undefined;
  /**
   * The SPEECH gate alone (the engine's `gateSpeech`): fired at once when a stop word
   * lands with ≥ 2 threads live, while the work cut waits for a name. Without it the
   * speech is gated with the work, a beat later.
   */
  readonly onGateSpeech?: (() => void) | undefined;
  /**
   * The composite look (the front app and window, the focused field, the windows, the
   * labelled controls) for `BrainTask.notes[0]`, raced with the eyes and the memory at
   * delegation time and cut at LOOK_BUDGET_MS. Absent = no preamble.
   */
  readonly look?: ((signal: AbortSignal) => Promise<string | undefined>) | undefined;
}

/**
 * The engine's threads (ThreadScheduler + ThreadTable), as much as the delegator needs:
 * the LIVE names for the grammar, one line of status from the table, a follow-up or a
 * stop/pause/resume by name, the floor, the overflow hooks, and the drain a parent
 * waits on once its brain is done and its threads are not.
 */
export interface DelegatorThreads {
  /** Live spawned threads' names (never the main thread's); the grammar matches only these. */
  liveNames(): readonly string[];
  /**
   * Names of spawned threads that ended within the linger: a verb about one of them ("stop the
   * slack one" a beat after the fragment path stopped Slack; "is spotify done") is still the
   * table's to answer — never a request for the brain that would supersede the running turn.
   */
  recentNames?(): readonly string[];
  byNameLive(name: string): { readonly id: string; readonly name: string } | undefined;
  /** Deterministic English from the table: one thread by name, or the overview. */
  statusLine(name?: string): string;
  /** A follow-up turn on the thread's own brain, in Kevin's words (his circled marks ride along); false when it is not live. */
  followUp(threadId: string, request: string, opts: { readonly items?: readonly TranscriptItem[] | undefined; readonly marks?: readonly BrainAttachment[] | undefined }): Promise<boolean>;
  /** "stop the Slack one": that thread only; the scheduler speaks "<Name> stopped." itself. False when no live thread has the name. */
  stopNamed(name: string): Promise<boolean>;
  /** The thread whose question holds the floor — main included, as "Jarhead" — or undefined when the floor is free. */
  floorThread(): ThreadFloor | undefined;
  pauseNamed?(name: string): Promise<boolean>;
  resumeNamed?(name: string): Promise<boolean>;
  /** Settings.threadOverflow: `supersede` (today) or `spawn` (a request naming an unclaimed app becomes a thread while the turn has acted). */
  overflow?(): "supersede" | "spawn";
  /** Is this app claimed by a live thread (the table's byApp)? */
  appClaimed?(app: string): boolean;
  /** Start a thread named `name` for `task` under the running delegation; true when admitted. */
  spawn?(parentDelegationId: string, name: string, task: string): boolean;
  /**
   * Resolves once every thread of this delegation has finished, failed or been
   * stopped — or at once when the signal aborts (a cut ends the wait, never the
   * threads: their controllers are the scheduler's).
   */
  drain(delegationId: string, signal: AbortSignal): Promise<void>;
  /** Spawned threads still alive for this delegation, or in total without an id. */
  running(delegationId?: string): number;
  /**
   * Kevin's yes was armed for the thread holding the question floor: it re-runs its tool on its own brain.
   * `words` is his yes as he said it; the confirmation turn quotes it, never "Kevin said yes".
   */
  resume(threadId: string, opts?: { readonly words?: string | undefined }): Promise<void>;
  /** True while Jarhead is mid-exchange (spoke or was spoken to a moment ago). Informational here: Live's attention gate is the addressing test for a spoken cue. */
  inExchange?(): boolean;
}

/** Who holds the confirmation floor: a thread's id and the name Kevin hears ("main" is "Jarhead"). */
export interface ThreadFloor {
  readonly id: string;
  readonly name: string;
}

/** What the delegator needs to run a reflex; the engine builds it over its ToolRunner. */
export interface ReflexSource {
  match(utterance: string): Reflex | undefined;
  /** Run it with the sink attached, so the tool step lands in the delegation (a prefire has a record of its own). */
  run(reflex: Reflex, sink?: BrainSink): Promise<ReflexOutcome>;
  /** True while Jarhead is mid-exchange (spoke or was delegated to a moment ago); a prefire without the wake word needs this and a closed sentence. */
  inExchange?(): boolean;
  /**
   * The ear already acted on these words (the 250 ms path): "done" finishes the
   * delegation at once with the reflex's own line; "partial" says the reflex did
   * the tail of a longer request and the brain takes the rest; "mismatch" says the
   * reflex acted on other words than the request carries (the engine has undone
   * what it can, and says so in `undone`) and the task goes on to the brain with a
   * note. Undefined: nothing happened yet. **Claims** the match — call it once, from
   * the delegation that is taking the reflex as its own; it may take a moment (the
   * undo).
   */
  reconcile?(utterance: string): Reconciliation | undefined | Promise<Reconciliation | undefined>;
  /** The same look without the claim, for the prefire check: a peek must leave the reflex for the delegation to find. */
  peek?(utterance: string): Reconciliation | undefined;
}

/** The engine's ScreenMarks as the delegator sees them. */
export interface PendingMarks {
  /** Unconsumed marks, oldest first. */
  pending(): readonly ScreenMark[];
  /** The marks with these ids were handed to the brain. */
  consume(ids: readonly string[]): void;
  /** The brain never took the task (it failed before doing anything); these marks are pending again. */
  release(ids: readonly string[]): void;
  /** Resolves once every capture still in flight has landed (or given up), so a mark circled a moment ago rides with this task, pixels included. */
  settled?(): Promise<void>;
  /** ScreenMark.screenshotPath is relative to this directory. */
  readonly stateDir: string;
}

export interface DelegatorEvents {
  change: [delegation: Delegation];
  phase: [phase: "thinking" | "acting" | "idle"];
  /** A running delegation was cancelled (stop word, Stop button, sleep). */
  cancelled: [reason: string];
  /** A reflex ran (label as understood, ms it took, whether before the delegation arrived). */
  reflex: [label: string, ms: number, prefired: boolean];
  /** A step landed on a MAIN delegation (the main thread's log reads it; a spawned thread's steps never come here). */
  step: [delegationId: string, step: DelegationStep];
  /** A main delegation closed: its status, summary and timings, once (the `delegation.finished` row's twin). */
  settled: [delegationId: string, status: DelegationStatus, summary: string | undefined, timings: DelegationTimings];
}

/**
 * What the ledger's `delegation.finished` row carries beyond the contract's
 * DelegationTimings — the shape is timings.ts's, shared with the threads' turns.
 */
export type DelegationTimingsExtra = TimingsExtra;

/** With two or more spawned threads live, the WORK cut after a stop word waits this long for a name ("stop … the slack one"). */
export const STOP_NAME_WAIT_MS = 350;
/** The composite look is raced against this at delegation time; past it the task goes without the preamble. */
export const LOOK_BUDGET_MS = 300;

/**
 * The transcript's merge gap (`GAP_MS`, packages/live/src/transcript.ts; @jarhead/live does not export it): a
 * fragment that starts more than this after Kevin's open utterance ends begins a new one. The spoken-stop check
 * runs that rule a step ahead of the transcript (`stopWords`). Pinned equal by delegator-utterance.test.ts.
 */
export const UTTERANCE_GAP_MS = 1400;
/** The summary a delegation closes with when its session is gone under it (`dispose`). */
const SESSION_ENDED = "the voice session ended";
/** The name `threadSay` gets for Jarhead's own lines (the engine's asides), and the main thread's spoken name (`ThreadFloor`). */
const JARHEAD_NAME = "Jarhead";

const STOP_PATTERN = /^\s*(stop|cancel|never ?mind|forget it|abort|that'?s enough|hold on)\b/i;
/** A stop word that ends the words heard ("… jarhead, stop."): Live closes a fragment with its punctuation or leaves it for the next. */
const STOP_AT_END = /\b(stop|cancel)\b[.!]?\s*$/i;
/**
 * What opens a fragment before its words: the previous utterance's terminal punctuation (Live sends it as the next
 * fragment's prefix, ". Never mind") and the name ("Jarhead, stop"). Stripped before STOP_PATTERN judges the head.
 */
const STOP_LEAD = /^[\s.,!?;:…\-–—]*(?:(?:hey\s+)?jarhead[\s.,!?;:…\-–—]*)?/i;
/** Every stop word, anywhere in the words heard: where the name that may follow one begins. */
const STOP_WORDS_ANYWHERE = /\b(stop|cancel|never ?mind|forget it|abort|that'?s enough|hold on)\b/gi;
const SEP = String.raw`[\s,.!?;:…\-–—]`;
/** The verbs a no names ("don't send it"), and what it names them on. */
const REFUSED_ACT = String.raw`(?:do|send|post|reply|click|press|delete|submit|share|run|open|type|call|buy|pay|book|move|close|go)`;
const REFUSED_OBJECT = String.raw`(?:it|that|this|them|(?:the|that|this)\s+\w+)`;
const NEGATION = String.raw`(?:no(?:\s+way)?|nope|nah|negative|not\s+(?:now|yet|that|this|it|today)|(?:don['’]?t|do\s+not|never)(?:\s+${REFUSED_ACT}(?:\s+${REFUSED_OBJECT})?)?)`;
const REFUSAL_FILLER = String.raw`(?:thanks|thank\s+you|please|sorry|wait|(?:hey\s+)?jarhead|i\s+changed\s+my\s+mind|leave\s+it|skip\s+it)`;
/**
 * An utterance that opens with a no ("no", "nope", "don't", "do not", "not now", "never"). Said while a
 * spawned thread's question is the last thing Kevin was asked, it is his no to that question (`onDelegation`,
 * path b‴). "No problem" and "no worries" are pleasantries, never a no.
 */
export const REFUSAL_HEAD = new RegExp(String.raw`^${SEP}*(?:(?:hey\s+)?jarhead${SEP}+)?(?:no(?!${SEP}+(?:problem|problems|worries|doubt)\b)|nope|nah|negative|not\s+(?:now|yet|that|this|it|today)|don['’]?t|do\s+not|never)\b`, "i");
/**
 * An utterance that is a no and nothing else: "no", "no thanks", "no, don't send it", "don't send that",
 * "not now", "nope, not yet". A no with a request after it ("no, send it to Anna") answers the question and
 * the rest goes on as a request.
 */
export const REFUSAL_PATTERN = new RegExp(String.raw`^${SEP}*(?:(?:hey\s+)?jarhead${SEP}+)?${NEGATION}(?:${SEP}+(?:${NEGATION}|${REFUSAL_FILLER}))*${SEP}*$`, "i");
/** The thread verbs the grammar answers from the table (packages/brain/src/reflex.ts, `meta: true`). */
const THREAD_VERBS: ReadonlySet<ReflexKind> = new Set<ReflexKind>(["thread_status", "thread_list", "thread_stop", "thread_pause", "thread_resume"]);
/** A correction of the running task names another app too ("no, in Chrome"): never a thread of its own. */
const CORRECTION = /\b(?:no|nope|not that|the other|wrong|instead|actually|i meant|i mean)\b/i;
/**
 * The apps the overflow rule may name a thread after (Settings.threadOverflow = "spawn"):
 * the ones a request of Kevin's names in one word. The table's own app index decides
 * whether the running turn already works there.
 */
const KNOWN_APPS: readonly string[] = ["Slack", "Spotify", "Safari", "Google Chrome", "Chrome", "Arc", "Mail", "Notes", "Messages", "Calendar", "Music", "Finder", "Terminal", "Discord", "Zoom", "Reminders", "Photos", "Preview", "Xcode", "Cursor", "Figma", "Notion", "Obsidian", "Telegram", "WhatsApp"];
/**
 * Narration at the level of intent (REDESIGN §17, the voice's `# Narration`): a
 * brain line that reads as one click — "Clicking Save.", "Pressing Return.",
 * "Scrolling down." — once something has already been voiced for this task.
 * Such lines stay on the timeline and never reach the voice; the first spoken
 * line of a task passes whatever its shape (Kevin hears that work began).
 */
const PER_CLICK_LINE = /^\s*(?:clicking|clicked|pressing|pressed|scrolling|scrolled|taking a screenshot|took a screenshot|zooming|zoomed|moving the (?:mouse|pointer|cursor)|pointing at|double[- ]clicking)\b/i;
/**
 * A line that asks Kevin something — a question, or the confirmation handshake's own
 * words ("say yes"). He has to hear it to answer it, so it is never gated, whatever
 * else it carries (the runner's question quotes the command: `run "python edit_file.py"`).
 */
const ASKS_KEVIN = /\?|\b(?:say yes|confirm|go ahead)\b/i;
/**
 * A thread's question said again, in the words the engine asks the main lane's with ("May I …? Say yes."):
 * "Slack still asks: may I click "Send" in Slack? Say yes." `description` is the root's pending question.
 */
function askAgainLine(name: string, description: string | undefined): string {
  let q = (description ?? "").replace(/\s+/g, " ").trim().replace(/[\s?.!]+$/, "");
  if (!q) return `${name} is still waiting on your yes.`;
  if (q.length > 140) q = `${q.slice(0, 140).replace(/\s+\S*$/, "")}…`;
  if (/^[A-Z][a-z]/.test(q)) q = q[0]!.toLowerCase() + q.slice(1);
  return `${name} still asks: may I ${q}? Say yes.`;
}
/** Every tool the brains have, by name: a spoken line that carries one of these is mechanics, not intent. */
const TOOL_NAMES: ReadonlySet<string> = new Set(ALL_TOOL_SPECS.map((t) => t.name));
const SNAKE_TOKENS = /\b[a-z]+(?:_[a-z]+)+\b/g;
/** Whether a line names a tool (a snake_case token that is one of ours); Kevin's own identifiers pass. */
function namesATool(text: string): boolean {
  for (const token of text.match(SNAKE_TOKENS) ?? []) if (TOOL_NAMES.has(token)) return true;
  return false;
}
/** What the voice hears when a first-tool line would otherwise carry the tool's own name. */
const GENERIC_WORKING_LINE = "working on it.";
/**
 * Tools that only look, remember or already speak: not worth a spoken line when
 * they are the brain's first move. The thread tools are here too: the split is
 * voiced once by the scheduler's own line (`splitLine`), never as "Starting Spotify
 * on the side".
 */
const SILENT_TOOLS: ReadonlySet<string> = new Set([
  "screenshot", "zoom", "cursor_position", "frontmost_app", "list_windows", "element_at", "find_element", "read_focused_text", "wait",
  "browser_tabs", "browser_find", "agents_list", "self_status", "recall", "remember", "speak_progress", "show_clear",
  "thread_start", "thread_wait", "thread_read", "thread_stop",
]);
/** A prefired reflex is adopted by the delegation for its utterance within this long; then its record is finished as never delegated. */
const PREFIRE_TTL_MS = 8000;
/** A thread stopped by name from a fragment is not stopped again — nor told about twice — when Live's delegation for the same words lands within this. */
const NAMED_STOP_ECHO_MS = 5000;
/**
 * The two stop sources hear the same words: the ear stops Slack on its partial, and Live's
 * transcription of the SAME utterance lands here as fragments (" stop", " the slack one")
 * a few hundred ms later. A stop word within this long of the EAR's named stop is that
 * echo, not a second command: it arms the name window whatever the live count, and when
 * no name follows it is consumed rather than cutting everything Kevin did not name. Short
 * on purpose — a real bare "stop" after a named one is the ear's to cut (it hears it
 * first), and after this window Live's word is a stop again even with the ear off.
 */
export const NAMED_STOP_FRAGMENT_ECHO_MS = 1500;
/** Who served a named stop: the ear's partial, Live's fragment path (this delegator), or anyone else (a typed line, the Console, a thread verb). */
export type NamedStopVia = "ear" | "live" | "other";

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** The one app a request names, from KNOWN_APPS, or undefined. */
export function namedApp(request: string): string | undefined {
  for (const app of KNOWN_APPS) if (new RegExp(`\\b${escapeRe(app)}\\b`, "i").test(request)) return app;
  return undefined;
}
/** The transcriber closed the sentence: the strongest end-of-utterance signal there is. */
const CLOSED_SENTENCE = /[.!?…]["')\]]?\s*$/;

/**
 * A reflex that ran ahead of Live's delegation. `id` is its delegation record
 * (already created on the ledger); `itemId` the transcript utterance it answers —
 * only a delegation whose request ends with that very item adopts it. `outcome`
 * settles when the tool has run (a delegation that arrives earlier waits for it
 * instead of running the reflex again).
 */
interface Prefired {
  readonly id: string;
  readonly itemId: string;
  readonly text: string;
  readonly reflex: Reflex;
  readonly at: number;
  readonly outcome: Promise<ReflexOutcome | undefined>;
  settled: ReflexOutcome | undefined;
  forgetTimer: NodeJS.Timeout | undefined;
}

/**
 * Live's delegation while the room-talk gate waits for a late name on its words: what `dispose` needs to refuse it on
 * the record if the session goes first. `heard` reads its words from the transcript as the wait's end would.
 */
interface AwaitingName {
  readonly liveId: string;
  readonly offsetMs: number;
  readonly heard: () => readonly TranscriptItem[];
}

/**
 * A delegation holding a slot — running, or draining. `abort` is the brain turn's signal (a
 * supersede or a cut ends the turn); `cut` is the whole delegation's, aborted only
 * by a cut verb — the drain waits on it, so Kevin's next request never ends the
 * wait for the threads it left behind. `result` is set once the brain's turn is
 * over and the delegation is draining.
 */
interface Slot {
  delegation: Delegation;
  readonly abort: AbortController;
  readonly cut: AbortController;
  readonly marks: Marks;
  /** Live's id for appends on this task; null for a Responses task (general context only). */
  readonly liveId: string | null;
  looking?: boolean;
  result?: BrainResult;
}

export class Delegator extends EventEmitter<DelegatorEvents> {
  private readonly delegations: Delegation[] = [];
  /** id → position in `delegations`: `current` / `update` are O(1) per step, not a walk (rebuilt only when the cap trims the oldest). */
  private readonly index = new Map<string, number>();
  /** Live's append id per record (null for a Responses task): a thread's line after its parent's slot closed still goes to the right place. */
  private readonly appendIds = new Map<string, string | null>();
  /** A stop word heard with ≥ 2 threads live: the words since it, and the timer that cuts everything when no name follows. */
  private pendingStop: { text: string; timer: NodeJS.Timeout } | undefined;
  /**
   * The thread last stopped by name — by this fragment path, the ear (the engine notes it through
   * `noteNamedStop`), or anyone else — so the delegation for the same words does not stop or say it
   * twice, and Live's fragments echoing the ear's named stop cut nothing (`via`).
   */
  private namedStop: { name: string; at: number; via: NamedStopVia } | undefined;
  /** The delegation whose brain turn is in flight: one at a time, as ever. */
  private running: Slot | undefined;
  /** Delegations whose brain is done but whose threads are not: each drains, then finishes; insertion order = age. */
  private readonly parked = new Map<string, Slot>();
  /** A failed reflex batch's account of itself, handed to the brain task that follows (by delegation id). */
  private readonly reflexNotes = new Map<string, readonly string[]>();
  private lastDelegationEndMs = 0;
  private readonly now: () => number;
  private unbind: (() => void)[] = [];
  /** Commentary held back so a burst becomes one append; per delegation id. */
  private readonly commentaryQueue = new Map<string, { liveId: string | null; texts: string[]; timer: NodeJS.Timeout | undefined }>();
  private lastCommentaryAt = 0;
  private prefireTimer: NodeJS.Timeout | undefined;
  /** Wall clock (real, since the timers are real) of the last input-transcript fragment. */
  private lastInputAt = 0;
  /** When the pre-sleep clause was sent; cleared by Kevin's next words or the next task — one announcement per idle stretch. */
  private sleepAnnouncedAt: number | undefined;
  private prefired: Prefired | undefined;
  /** Utterances already considered for a prefire (id:text), so a settled utterance is tried once. */
  private prefireSeen = "";
  /**
   * The words Live's last delegation carried: the last utterance of its request, and its text then. A
   * fragment that continues that utterance (the transcript lagging the delegation event, or a second
   * breath inside the merge gap) adds only what follows. The request's own words are never judged again
   * as a stop on the task they started ("cancel my three pm meeting" … "thanks").
   */
  private delegatedWords: { readonly itemId: string; readonly text: string } | undefined;
  /**
   * The root's pending id of the spawned thread's question Kevin moved on from: he asked the brain, or
   * another thread, for something while it held the floor. It stays on the floor (that thread still
   * waits on it), but it is no longer the last thing he was asked, so his next yes or no may be for what
   * was said since. A yes asks it again first; a no goes on as a request. Cleared when it is asked again;
   * a new question has a new id.
   */
  private movedOnFrom: string | undefined;
  /** The session is gone (`dispose`): records still close, but the engine owns the phase from here. */
  private disposed = false;
  /** Delegations whose words looked like room talk, while the gate waits for a late name (`onDelegation`). */
  private readonly awaitingName = new Set<AwaitingName>();

  constructor(private readonly opts: DelegatorOptions) {
    super();
    this.now = opts.now ?? Date.now;
    const { live } = opts;
    const onDelegation = (id: string, target: "client" | "responses", offsetMs: number): void => void this.onDelegation(id, target, offsetMs);
    const onInput = (delta: string, startMs?: number): void => this.onInputDelta(delta, startMs);
    live.on("delegation", onDelegation);
    live.on("inputTranscript", onInput);
    this.unbind.push(() => live.off("delegation", onDelegation), () => live.off("inputTranscript", onInput));
  }

  all(): readonly Delegation[] {
    return this.delegations;
  }

  /** The delegation Jarhead is busy with: the one whose brain runs, else the newest whose threads are still at work. */
  get active(): Delegation | undefined {
    return this.running?.delegation ?? this.newestParked()?.delegation;
  }

  /**
   * The newest delegation whose brain is done and whose threads are draining, if any
   * (the engine's ear compares it with `active`: equal means only threads are at work).
   */
  get draining(): Delegation | undefined {
    return this.newestParked()?.delegation;
  }

  private newestParked(): Slot | undefined {
    let last: Slot | undefined;
    for (const s of this.parked.values()) last = s;
    return last;
  }

  /**
   * The session this delegator served is gone: the server dropped it, a pause, a sleep, the watchdog.
   * Nothing it started may outlive it. Every stop verb (Stop, Pause, sleep, a spoken stop) reaches the
   * NEXT session's delegator, so a turn left running here would act on with nothing able to cut it.
   * The running turn's signal is aborted, the brain's cancel sent, and its record closes as cancelled.
   * A draining delegation's wait ends, and its record closes with its brain's own result: its threads
   * are the scheduler's and carry on, so the record never says they were cancelled. A reflex that ran
   * ahead and was never adopted closes once it settles. A delegation still waiting for a late name is
   * refused here, on the record and as not addressed: no name can come after the close. Quiet: nothing is
   * said to a voice that is gone, and the engine owns its phase across the detach.
   */
  dispose(): void {
    this.disposed = true;
    for (const u of this.unbind.splice(0)) u();
    if (this.prefireTimer) clearTimeout(this.prefireTimer);
    this.prefireTimer = undefined;
    if (this.prefired) this.finishPrefire(this.prefired, SESSION_ENDED);
    if (this.pendingStop) clearTimeout(this.pendingStop.timer);
    this.pendingStop = undefined;
    for (const q of this.commentaryQueue.values()) if (q.timer) clearTimeout(q.timer);
    this.commentaryQueue.clear();
    // Now, not when the gate's wait ends: LC-7's dry runs lost the record when the idle sleep came 77 to 687 ms into
    // the 1.2 s wait (16 of 566 on bc937ae), and a run or a daemon that ends inside it never sees the wait end.
    const waiting = [...this.awaitingName];
    this.awaitingName.clear();
    for (const w of waiting) {
      const { aside, words } = this.recordNotAddressed(w.liveId, w.offsetMs, w.heard(), true);
      log.info(`delegation ${aside.id} (${w.liveId}): not addressed ("${words.slice(0, 80)}"); the session ended while it waited for a name`);
    }
    const run = this.running;
    const parked = [...this.parked.values()];
    this.running = undefined;
    this.parked.clear();
    // Oldest first, as cancel() closes them.
    for (const slot of parked) {
      slot.cut.abort();
      this.addStep(slot.delegation.id, { kind: "note", text: `${SESSION_ENDED}, and its threads carried on` });
      this.closeSlot(slot, slot.result ?? { status: "done" });
    }
    if (run) {
      run.abort.abort();
      run.cut.abort();
      this.closeSlot(run, { status: "cancelled", summary: SESSION_ENDED });
    }
    const ended = [...(run ? ["cancelled the running turn"] : []), ...(parked.length > 0 ? [`closed ${parked.length} draining (threads carry on)`] : [])];
    if (ended.length > 0) log.info(`${SESSION_ENDED}: ${ended.join("; ")}`);
    if (run) {
      void Promise.resolve()
        .then(() => this.opts.brain.cancel())
        .catch((e: unknown) => log.warn(`brain cancel after ${SESSION_ENDED}: ${(e as Error).message}`));
    }
  }

  /** The user's name as the lines the voice reads and the Console shows say it; "Kevin" when none is wired. */
  private get userName(): string {
    return this.opts.userName?.() || "Kevin";
  }

  /**
   * "stop" while anything runs — the brain's turn, or only a thread or two — ends
   * it. Checked on fragments so it lands fast; the engine's stop runs after the
   * other listeners on this fragment have had it (its output gate would otherwise
   * be lifted by the very words that asked for it). With two or more spawned threads
   * live the SPEECH is gated at once and the WORK cut waits STOP_NAME_WAIT_MS for a
   * name — "stop … the slack one" ends Slack alone; a bare stop still ends everything,
   * one beat later. With one thread or none the path is exactly the old one: the cut
   * on the fragment. The stop is judged on the utterance this fragment belongs to
   * (`stopWords`), never glued onto the one before it. A settled utterance may be a
   * reflex: not while the brain runs, but a draining delegation's hands are the
   * scheduler's and Kevin's own "scroll down" still lands.
   */
  private onInputDelta(delta: string, startMs?: number): void {
    this.lastInputAt = Date.now();
    this.sleepAnnouncedAt = undefined; // Kevin is speaking: the idle stretch is over
    const busy = this.running !== undefined || this.parked.size > 0 || (this.opts.threads?.running() ?? 0) > 0;
    if (busy) {
      const recent = this.stopWords(delta, startMs);
      // A stop is waiting for a name: these words may be it ("… the slack one").
      if (this.pendingStop) {
        this.pendingStop.text += delta;
        this.judgeNamedStop();
        return;
      }
      const tail = recent.slice(-40);
      if (STOP_PATTERN.test(tail.replace(STOP_LEAD, "")) || STOP_AT_END.test(tail)) {
        const threads = this.opts.threads;
        const live = threads?.liveNames().length ?? 0;
        // Two or more threads live: the word may be "stop … the slack one". Or the ear just stopped one by name and
        // these are Live's fragments of the same words: the name window opens whatever the count, and expires quiet.
        const echo = this.namedStopEcho("ear");
        if (threads && (live >= 2 || echo)) {
          this.armNamedStop(recent, delta, echo ? `the ear stopped ${this.namedStop!.name} by name ${this.now() - this.namedStop!.at} ms ago; these may be Live's words for it` : `${live} threads live`);
          return;
        }
        const who = this.userName;
        log.info(`${who} said stop; cancelling`);
        const onStop = this.opts.onStop;
        if (onStop) queueMicrotask(() => onStop(`${who} said stop`));
        else void this.cancel(`${who} said stop`);
        return;
      }
    }
    if (this.running) return;
    if (!this.opts.reflexes) return;
    // The engine pushes this fragment into the transcript after us; judge the whole
    // utterance once it has been quiet for a moment, not the fragment.
    this.armPrefire(this.opts.prefireQuietMs ?? 180);
  }

  /**
   * The words a spoken stop is judged on: the utterance this fragment belongs to, by the
   * transcript's own rule run one step ahead (the engine adds the fragment after this
   * listener). The fragment alone when it starts a new utterance: Kevin's last one is
   * final, Jarhead spoke since, or it starts more than UTTERANCE_GAP_MS after that one
   * ended. Otherwise the open utterance plus the fragment, less the words Live's last
   * delegation already carried. The request that started a task is never read again as a
   * stop on it: "cancel my three pm meeting" … "thanks" is not a cancel. A fragment with no
   * timing (a test, a replay) continues the open utterance.
   */
  private stopWords(delta: string, startMs: number | undefined): string {
    const items = this.opts.transcript.all();
    const last = items[items.length - 1];
    if (!last || last.speaker !== "kevin" || last.final) return delta;
    if (typeof startMs === "number" && startMs - last.endMs > UTTERANCE_GAP_MS) return delta;
    const carried = this.delegatedWords;
    const fresh = carried?.itemId === last.id && last.text.startsWith(carried.text) ? last.text.slice(carried.text.length) : last.text;
    return fresh + delta;
  }

  /**
   * A stop word with ≥ 2 threads live (or echoing the ear's named stop): the speech gate now
   * (deferred a microtask, as the cut is, so the fragment that asked for it cannot lift it),
   * then the work cut in `stopNameWaitMs` unless a live thread's name follows — judged on the
   * words from the stop word on, now (the whole phrase may be one fragment) and on every
   * fragment after. At the window's end the echo is judged again: a named stop the ear served
   * meanwhile means these were its words, and nothing Kevin did not name is cut.
   */
  private armNamedStop(recent: string, delta: string, why: string): void {
    let from = -1;
    for (const m of recent.matchAll(STOP_WORDS_ANYWHERE)) from = m.index ?? from;
    const text = from >= 0 ? recent.slice(from) : delta;
    const wait = this.opts.stopNameWaitMs ?? STOP_NAME_WAIT_MS;
    log.info(`${this.userName} said stop (${why}); speech gated, the work cut waits ${wait} ms for a name`);
    const onGate = this.opts.onGateSpeech;
    if (onGate) queueMicrotask(() => onGate());
    const timer = setTimeout(() => {
      this.pendingStop = undefined;
      if (this.namedStopEcho("ear")) {
        log.info(`no thread named after the stop, but the ear stopped ${this.namedStop!.name} by name ${this.now() - this.namedStop!.at} ms ago: Live's echo of the same words; nothing else is cut`);
        return;
      }
      log.info("no thread named after the stop; cancelling everything");
      const onStop = this.opts.onStop;
      if (onStop) onStop(`${this.userName} said stop`);
      else void this.cancel(`${this.userName} said stop`);
    }, wait);
    timer.unref?.();
    this.pendingStop = { text, timer };
    this.judgeNamedStop();
  }

  /**
   * The words since the stop word parse as "stop <name>": that thread only, and the timer is
   * off. The names are the live ones and the ones that just ended — "the slack one" a beat
   * after the ear stopped Slack must still be read as Slack's, so a bare cut never follows it;
   * the scheduler answers false for a thread that is not live and nothing more happens.
   */
  private judgeNamedStop(): boolean {
    const p = this.pendingStop;
    const threads = this.opts.threads;
    if (!p || !threads) return false;
    const reflex = parseReflex(p.text, { threadNames: [...new Set([...threads.liveNames(), ...(threads.recentNames?.() ?? [])])] });
    if (reflex?.kind !== "thread_stop") return false;
    clearTimeout(p.timer);
    this.pendingStop = undefined;
    const name = String(reflex.input["name"] ?? "");
    // The ear's named stop stands as the fact when it served these words first (Live's echo must not overwrite its source).
    if (!this.namedStopEcho("ear") || this.namedStop?.name.toLowerCase() !== name.toLowerCase()) this.namedStop = { name, at: this.now(), via: "live" };
    log.info(`${this.userName} said "${normalizeUtterance(p.text)}": stopping ${name} only`);
    void threads
      .stopNamed(name)
      .then((took) => {
        if (!took) log.info(`nothing live is called ${name} any more; nothing stopped`);
      })
      .catch((e: unknown) => log.warn(`stop ${name}: ${(e as Error).message}`));
    return true;
  }

  /**
   * The engine's word that a thread was stopped by name — by the ear's partial, a typed line, the
   * Console, a thread verb — so Live's delegation for the same words says and stops nothing twice,
   * and (for the ear's) Live's fragments of the same utterance cut nothing else.
   */
  noteNamedStop(name: string, via: NamedStopVia): void {
    this.namedStop = { name, at: this.now(), via };
  }

  /** A named stop served by `via` within NAMED_STOP_FRAGMENT_ECHO_MS: a stop word arriving now from the other source is its echo. */
  namedStopEcho(via: NamedStopVia): boolean {
    const s = this.namedStop;
    return s !== undefined && s.via === via && this.now() - s.at < NAMED_STOP_FRAGMENT_ECHO_MS;
  }

  /** `name` was stopped by name within NAMED_STOP_ECHO_MS, by anyone: the same verb again is answered with silence, not a status line. */
  stoppedByNameRecently(name: string): boolean {
    const s = this.namedStop;
    return s !== undefined && s.name.toLowerCase() === name.toLowerCase() && this.now() - s.at < NAMED_STOP_ECHO_MS;
  }

  private armPrefire(inMs: number): void {
    if (this.prefireTimer) clearTimeout(this.prefireTimer);
    this.prefireTimer = setTimeout(() => {
      this.prefireTimer = undefined;
      void this.considerPrefire();
    }, inMs);
  }

  /**
   * A settled utterance that is a whole cheap reflex, said to Jarhead, runs now as
   * a delegation record of its own; the delegation that follows adopts the result
   * and only has to speak. The utterance must have clearly ended: a sentence the
   * transcriber closed with a full stop counts after the short quiet window, an
   * open one only after the long window ("scroll down" — pause — "to the footer"
   * must not scroll). Without the wake word only a closed sentence mid-exchange
   * qualifies. Nothing else fires ahead of Live's word.
   */
  private async considerPrefire(): Promise<void> {
    const reflexes = this.opts.reflexes;
    const last = this.opts.transcript.last("kevin");
    if (!reflexes || !last || this.running) return;
    const key = `${last.id}:${last.text}`;
    if (key === this.prefireSeen) return;
    const closed = CLOSED_SENTENCE.test(last.text);
    const need = closed ? (this.opts.prefireQuietMs ?? 180) : (this.opts.prefireLongQuietMs ?? 450);
    const quiet = Date.now() - this.lastInputAt;
    if (quiet < need) {
      this.armPrefire(need - quiet);
      return;
    }
    this.prefireSeen = key;
    const reflex = reflexes.match(last.text);
    if (!reflex?.prefire) return;
    // The ear beat Live to it: the delegation that follows will find it done; nothing to
    // run here. A peek, never a claim — a claim here would hide the reflex from that
    // delegation, which would then run it a second time.
    if (reflexes.peek?.(last.text)?.kind === "done") {
      log.debug(`prefire "${reflex.label}" skipped: the ear already did it`);
      return;
    }
    const addressed = addressesJarhead(last.text);
    if (!addressed && !(closed && reflexes.inExchange?.())) return;

    // The record first: the scroll about to happen is on the ledger whatever Live decides.
    const at = this.now();
    const id = newId("dlg");
    // PERF-6: when Kevin stopped talking, as of this prefire (never after it). The delegation that adopts the record
    // keeps it: a delta that joins the utterance after the prefire moves the utterance's stamp past this delegatedAt.
    const spokeAt = this.speechEndOf(last);
    const timings: DelegationTimingsExtra = { delegatedAt: at, reflex: true, ...(spokeAt !== undefined ? { speechEndAt: Math.min(spokeAt, at) } : {}) };
    const delegation: Delegation = { id, liveId: `prefire:${last.id}`, createdAt: at, offsetMs: last.endMs, request: last.text, status: "running", steps: [], timings: timings as DelegationTimings };
    this.pushDelegation(delegation);
    this.opts.ledger?.append({ at, type: "delegation.created", delegation });
    this.emit("change", delegation);
    this.addStep(id, { kind: "note", text: `running "${reflex.label}" at once, before the voice asks for it` });
    // A prefire still parked for an earlier utterance is not this one's; it is finished as never delegated.
    if (this.prefired) this.finishPrefire(this.prefired, "replaced by what was said next");

    const prefired: Prefired = {
      id,
      itemId: last.id,
      text: last.text,
      reflex,
      at,
      settled: undefined,
      forgetTimer: undefined,
      outcome: reflexes
        .run(reflex, this.makePrefireSink(id))
        .then((outcome) => {
          prefired.settled = outcome;
          if (outcome.ok) {
            log.info(`reflex "${reflex.label}" fired ${this.now() - at}ms after the utterance settled, ahead of the delegation`);
            this.emit("reflex", reflex.label, outcome.ms, true);
          }
          return outcome;
        })
        .catch((e: unknown) => {
          log.warn(`prefire "${reflex.label}" threw: ${(e as Error).message}`);
          this.addStep(id, { kind: "error", text: (e as Error).message.slice(0, 300) });
          return undefined;
        }),
    };
    this.prefired = prefired;
    // Live may decide Kevin was not talking to it; then nobody adopts this and the record is closed as such.
    prefired.forgetTimer = setTimeout(() => this.finishPrefire(prefired, "the voice never asked for it"), this.opts.prefireTtlMs ?? PREFIRE_TTL_MS);
    prefired.forgetTimer.unref?.();
  }

  /** The prefire's steps land in its own record; a reflex has no thinking or commentary of its own. */
  private makePrefireSink(id: string): BrainSink {
    const open = (): boolean => this.current(id)?.status === "running";
    return {
      thinking: () => undefined,
      commentary: () => undefined,
      step: (step) => {
        if (open()) this.addStep(id, step);
      },
      screenshot: (path, note) => {
        if (open()) this.addStep(id, { kind: "screenshot", screenshotPath: path, ...(note ? { text: note } : {}) });
      },
    };
  }

  /**
   * The prefire whose utterance is the last item of this delegation's request, if
   * any — the delegation adopts its record. A prefire for an earlier item of the
   * request (Kevin said more before Live delegated) is closed instead: the
   * delegation is about more than the reflex, and the brain gets all of it.
   */
  private claimPrefired(items: readonly TranscriptItem[]): Prefired | undefined {
    const p = this.prefired;
    if (!p) return undefined;
    const last = items[items.length - 1];
    if (!last || last.id !== p.itemId) {
      if (items.some((i) => i.id === p.itemId)) this.finishPrefire(p, "a longer request followed, and the brain took all of it");
      return undefined;
    }
    this.prefired = undefined;
    if (p.forgetTimer) clearTimeout(p.forgetTimer);
    p.forgetTimer = undefined;
    return p;
  }

  /** Close a prefire's record that no delegation adopted, once its tool has settled. */
  private finishPrefire(p: Prefired, why: string): void {
    if (this.prefired === p) this.prefired = undefined;
    if (p.forgetTimer) clearTimeout(p.forgetTimer);
    p.forgetTimer = undefined;
    void p.outcome.then((outcome) => {
      const d = this.current(p.id);
      if (!d || d.status !== "running") return;
      this.addStep(p.id, { kind: "note", text: why });
      const ok = outcome?.ok === true;
      const status = ok ? (outcome.result.kind === "needs-confirmation" ? "awaiting-confirmation" : "done") : "failed";
      const summary = ok ? `${p.reflex.said} (${why})` : `"${p.reflex.label}" did not work (${why})`;
      // Nobody delegated these words yet: the request window stays where it was.
      this.closeRecord(p.id, status, summary, false);
      log.info(`prefired reflex "${p.reflex.label}" ${status}: ${why}`);
    });
  }

  /**
   * The engine's idle timer is about to put the session to sleep: the voice says
   * so in one clause before the session closes, instead of going quiet without a
   * word. Nothing here waits. Once per idle stretch: true when the line was sent,
   * false while a task runs or drains (a running task is the reason it is not
   * idle) or when the stretch already has its announcement — Kevin's next words or
   * the next task start a new stretch. The engine's `tick()` arms one sleep
   * deadline off a true return and sleeps at it unless `sleepAnnounced` has
   * cleared by then; it must not re-read its idle clock for that decision, because
   * the voice saying "going to sleep" is Jarhead's own speech and moves
   * `lastAddressedAt` — judged again, the session would announce every idle period
   * and never sleep.
   */
  announceSleep(inSeconds = 5): boolean {
    if (this.active || this.sleepAnnouncedAt !== undefined) return false;
    this.sleepAnnouncedAt = this.now();
    const s = Math.max(1, Math.round(inSeconds));
    this.opts.live.appendInstructions(null, `Nothing has been said for a while: you are going to sleep in about ${s} seconds. Say so in one short clause ("going to sleep") and then stay quiet.`);
    return true;
  }

  /** Whether the pre-sleep clause stands: sent, and nothing from Kevin and no task since. */
  get sleepAnnounced(): boolean {
    return this.sleepAnnouncedAt !== undefined;
  }

  /** Something other than Kevin's words woke the stretch (Go, a tap on the orb, a wake): the next idle stretch announces again. */
  clearSleepAnnouncement(): void {
    this.sleepAnnouncedAt = undefined;
  }

  /**
   * A typed line the engine answered itself — a reflex ran it, a typed yes went to a
   * thread — is done with: the request window moves past it, so the words do not ride
   * into the next spoken request ("open safari" + "jarhead scroll down" is not one task).
   * A typed line Live delegates is that delegation's request as before; a typed line Live
   * merely answers lingers like a spoken one does.
   */
  typedHandled(item: TranscriptItem): void {
    this.lastDelegationEndMs = Math.max(this.lastDelegationEndMs, item.endMs);
  }

  /**
   * End what is running — the brain's turn and a draining delegation alike (a cut
   * verb: interrupt, Stop, Pause, sleep; the engine stops the threads themselves).
   * `quiet` skips the delegator's own word to the voice — the engine's interrupt
   * sends the one instruction for the whole stop and asks for that, so the voice is
   * not told both to acknowledge and to be silent.
   */
  async cancel(reason: string, opts: { readonly quiet?: boolean } = {}): Promise<void> {
    // A stop still waiting for a name is over: this cut got there first (the ear's own window, a pressed
    // Stop, a pause, sleep), and its timer must not cut a second time — a second `stop` row, a second
    // "stop speaking" instruction, and whatever Kevin started meanwhile cut with it.
    if (this.pendingStop) {
      clearTimeout(this.pendingStop.timer);
      this.pendingStop = undefined;
    }
    const run = this.running;
    const parked = [...this.parked.values()];
    if (!run && parked.length === 0) return;
    // Oldest first, so the ledger's finished rows read in the order the work began.
    for (const slot of parked) {
      slot.cut.abort();
      slot.abort.abort();
      this.dropCommentary(slot.delegation.id);
      this.parked.delete(slot.delegation.id);
      this.closeSlot(slot, { status: "cancelled", summary: reason });
    }
    if (run) {
      // Finish first, then wait for the brain: a brain that settles its turn on the
      // abort signal must not finish the delegation itself and lose the reason.
      run.abort.abort();
      run.cut.abort();
      this.dropCommentary(run.delegation.id);
      this.running = undefined;
      this.closeSlot(run, { status: "cancelled", summary: reason });
    }
    this.emit("cancelled", reason);
    if (!opts.quiet) this.opts.live.appendInstructions(null, `${this.userName} cancelled the task. Acknowledge with one word and wait.`);
    if (run) await this.opts.brain.cancel();
  }

  private async onDelegation(liveId: string, target: "client" | "responses", offsetMs: number): Promise<void> {
    const { transcript, live, confirmations, brain } = this.opts;
    // Live has spoken: a prefire still being considered for this utterance would only duplicate the work below.
    if (this.prefireTimer) clearTimeout(this.prefireTimer);
    this.prefireTimer = undefined;

    // Kevin's words first: a dismissal and a yes for a thread are answered before
    // anything running is touched, so neither ends a turn or a thread by accident.
    // The window: since the last finish — or, while a delegation runs, since now (its
    // words are not this request's; the transcript's last utterance is, as when the
    // supersede used to move the window first).
    const windowStart = this.running ? Math.max(this.lastDelegationEndMs, live.nowMs || this.running.delegation.offsetMs) : this.lastDelegationEndMs;
    const heardSince = (): readonly TranscriptItem[] => {
      const since = transcript.since(windowStart, "kevin");
      return since.length > 0 ? since : [transcript.last("kevin")].filter((x): x is NonNullable<typeof x> => x !== undefined);
    };
    let heardItems = heardSince();

    // The room-talk gate (LC-7): Live raised this for words nobody said to Jarhead. Recorded and refused before anything
    // else — no brain, no eyes, no sleep cue, no thread's yes, nothing running superseded, the idle stretch left as it
    // was — and the voice is closed out silently (a thinking append asks it for no words). Words that look like room
    // talk wait (bounded) for a late name first; the request is read again after the wait.
    const saidTo = this.opts.addressed;
    const judge = this.opts.delegationAddressed;
    if (saidTo || judge) {
      const last = heardItems[heardItems.length - 1];
      let ok = judge ? judge(liveId, last) : last === undefined || saidTo!(last);
      if (typeof ok !== "boolean") {
        const waiting: AwaitingName = { liveId, offsetMs, heard: heardSince };
        this.awaitingName.add(waiting);
        try {
          ok = await ok;
        } finally {
          this.awaitingName.delete(waiting);
        }
        // The session went while the name was awaited: `dispose` refused it on the record, and nothing starts on a
        // delegator no stop can reach, whatever the verdict.
        if (this.disposed) return;
        heardItems = heardSince();
      }
      if (!ok) {
        const { aside, words } = this.recordNotAddressed(liveId, offsetMs, heardItems, false);
        live.appendThinking(target === "responses" ? null : liveId, NOT_ADDRESSED_THINKING);
        log.info(`delegation ${aside.id} (${liveId}): not addressed ("${words.slice(0, 80)}"); refused before the brain`);
        this.opts.onNotAddressed?.(liveId);
        return;
      }
    }
    this.sleepAnnouncedAt = undefined; // a task is starting: not idle
    // Room lines heard since the last request are not part of this one: only what was said to Jarhead goes on.
    const addressedItems = saidTo ? heardItems.filter((i) => saidTo(i)) : heardItems;
    const requestItems = addressedItems.length > 0 ? addressedItems : heardItems;
    const request = requestItems.map((i) => i.text).join(" ").trim() || `(no transcript yet — ask what ${this.userName} wants)`;
    const lastItem = requestItems[requestItems.length - 1];
    const lastText = lastItem?.text ?? request;
    // These words are this delegation's: a fragment that continues the utterance adds only what follows (stopWords).
    if (lastItem) this.delegatedWords = { itemId: lastItem.id, text: lastItem.text };
    // Live rejects non-null delegation ids on appends while a Responses backend
    // owns the task; general session context is the only channel then.
    const appendId = target === "responses" ? null : liveId;
    const speechEndAt = this.speechEndAt(requestItems, offsetMs);

    // (a) A dismissal: the engine's one sleep function gets his words; nothing else
    // starts for them. Judged on the whole request (§3.2). Its last utterance alone
    // counts only when it names Jarhead — "what a day" … "jarhead, go to sleep" is a
    // cue with room talk before it. A closer said as a second breath after a real
    // request ("send Ben a message that I'm late" … "that's all") is NOT: the task
    // would be dropped and the paid session closed for a pleasantry; the brain takes
    // the request whole and "that's all" is harmless there.
    const cue = this.opts.onSleep ? this.sleepCue(request, requestItems, lastText) : undefined;
    if (cue && this.opts.onSleep) {
      const phrase = String(cue.input["phrase"] ?? lastText);
      const aside = this.recordAside(liveId, offsetMs, request, speechEndAt, requestItems);
      this.markReflex(aside.id);
      const addressed = addressesJarhead(request);
      const inExchange = this.opts.threads?.inExchange?.() ?? this.opts.reflexes?.inExchange?.();
      // The one false positive worse than a miss is a "goodnight" meant for someone in the
      // room. Live's attention gate is the test on this path; when it fired on words that
      // neither name Jarhead nor land mid-exchange, the log says so, for the day it is wrong.
      if (!addressed && inExchange === false) log.info(`sleep cue "${phrase}" on Live's word alone (not addressed, not mid-exchange)`);
      this.addStep(aside.id, { kind: "note", text: `heard "${phrase}", so Jarhead goes to sleep` });
      this.closeRecord(aside.id, "done", "going to sleep");
      log.info(`delegation ${aside.id}: sleep cue "${phrase}"`);
      this.opts.onSleep(phrase);
      return;
    }

    // Kevin's yes to a repeatable question ("act in 1Password?") stays good for the conversation
    // (never a destructive verb — those carry no grant). The grant exists only with its ledger
    // row: `arm(record)` writes the row as the grant is born; with no ledger the yes is one-off.
    const ledger = this.opts.ledger;
    const record = ledger ? (g: { app: string; actionClass: string; until: number }): void => ledger.append({ at: this.now(), type: "grant", chainId: confirmations.conversationId, app: g.app, actionClass: g.actionClass, until: g.until }) : undefined;
    const yesWords = transcript.last("kevin")?.text ?? "";
    const isYes = YES_PATTERN.test(yesWords);

    // A spawned thread's question on the floor, and whether it is still the last thing Kevin
    // was asked: he has not asked the brain, or another thread, for anything since (`movedOnFrom`).
    const threads = this.opts.threads;
    const floor = threads ? this.threadFloor() : undefined;
    const asked = floor ? confirmations.pending?.id : undefined;
    const movedOn = asked !== undefined && asked === this.movedOnFrom;

    // (b) A yes while a spawned thread's question holds the floor: the yes is armed on
    // the root and that thread re-runs its tool on its own brain. The brain's running
    // turn is not superseded — the yes was never for it. When Kevin moved on since the
    // question was asked, the yes may be for what was said since ("should I delete the
    // draft?"): nothing is armed, the question is asked again, and his next yes answers it.
    if (floor && threads && isYes && movedOn) {
      const aside = this.recordAside(liveId, offsetMs, request, speechEndAt, requestItems);
      this.appendIds.set(aside.id, appendId);
      this.movedOnFrom = undefined;
      this.addStep(aside.id, { kind: "note", text: `the yes came after ${this.userName} moved on from ${floor.name}'s question, so it allows nothing and the question is asked again`, thread: floor.name });
      this.sayAside(aside.id, appendId, askAgainLine(floor.name, confirmations.pending?.description));
      this.closeRecord(aside.id, "done", `asked ${floor.name}'s question again`);
      log.info(`delegation ${aside.id}: a yes after ${this.userName} moved on; ${floor.name}'s question asked again, nothing armed`);
      return;
    }
    if (floor && threads && isYes && confirmations.arm(record) !== undefined) {
      const aside = this.recordAside(liveId, offsetMs, request, speechEndAt, requestItems);
      this.appendIds.set(aside.id, appendId);
      this.addStep(aside.id, { kind: "note", text: `${this.userName} said yes to ${floor.name}'s question, and the running task carries on`, thread: floor.name });
      try {
        await threads.resume(floor.id, { words: yesWords });
        this.closeRecord(aside.id, "done", `relayed the yes to ${floor.name}`);
      } catch (e) {
        this.closeRecord(aside.id, "failed", `could not relay the yes to ${floor.name}: ${(e as Error).message.slice(0, 200)}`);
      }
      return;
    }

    // (b‴) A no while a spawned thread's question is the last thing Kevin was asked: that
    // thread's answer, as the Console's Deny gives it. The thread cannot go on without the
    // yes, so it stops ("Slack stopped."), and its question goes with it: no later yes can
    // land the action he refused. A no and nothing else is answered here; the brain's
    // running turn is untouched. A no with a request after it ("no, send it to Anna") goes on
    // as that request. After Kevin moved on, a no may be for what was said since: it goes on
    // as a request, and the question stays for a yes to ask again.
    if (floor && threads && asked !== undefined && !isYes && !movedOn && REFUSAL_HEAD.test(lastText)) {
      const whole = REFUSAL_PATTERN.test(lastText);
      const aside = whole ? this.recordAside(liveId, offsetMs, request, speechEndAt, requestItems) : undefined;
      if (aside) this.appendIds.set(aside.id, appendId);
      let stopped = false;
      try {
        stopped = await threads.stopNamed(floor.name);
      } catch (e) {
        log.warn(`stop ${floor.name} on ${this.userName}'s no: ${(e as Error).message}`);
      }
      // The thread was gone already (or the stop failed): its question still never waits for a later yes.
      if (!stopped && confirmations.pending?.id === asked) confirmations.dropQuestion();
      log.info(`${this.userName} said no to ${floor.name}'s question: ${stopped ? `${floor.name} stopped` : "its question dropped"}${aside ? "" : "; the rest goes on as a request"}`);
      if (aside) {
        this.addStep(aside.id, { kind: "note", text: `${this.userName} said no to ${floor.name}'s question, so ${stopped ? `${floor.name} stopped` : "the question was dropped"} and the running task carries on`, thread: floor.name });
        this.closeRecord(aside.id, "done", `${this.userName} said no to ${floor.name}`);
        return;
      }
    }

    // (b′) A thread verb — "what is Spotify doing", "what are you doing", "stop the Slack
    // one", "pause Spotify" — is answered from the TABLE as an aside: zero generations,
    // and the running turn is untouched (the same words used to supersede it and cost
    // two generations). Judged on the whole request, then on an addressed last utterance.
    const names = threads?.liveNames() ?? [];
    const verb = threads && !isYes ? this.threadVerb(request, requestItems, lastText, names) : undefined;
    if (threads && verb) {
      const aside = this.recordAside(liveId, offsetMs, request, speechEndAt, requestItems);
      this.appendIds.set(aside.id, appendId);
      this.markReflex(aside.id);
      // The ear answered these very words a moment ago (the same verb from both sources): nothing is said twice.
      const already = target === "client" ? await this.opts.reflexes?.reconcile?.(lastText) : undefined;
      if (already?.kind === "done") {
        this.addStep(aside.id, { kind: "note", text: `"${verb.label}" was already answered ${this.now() - already.fired.dispatchedAt} ms ago, as soon as Jarhead heard it` });
        this.closeRecord(aside.id, "done", "already answered");
        return;
      }
      const name = typeof verb.input["name"] === "string" ? verb.input["name"] : undefined;
      const line = await this.answerThreadVerb(threads, verb.kind, name);
      this.addStep(aside.id, { kind: "note", text: `answered "${verb.label}" without the brain, and the running task carries on` });
      if (line) this.sayAside(aside.id, appendId, line);
      this.closeRecord(aside.id, "done", line ?? verb.label);
      log.info(`delegation ${aside.id}: ${verb.label} → "${(line ?? verb.label).slice(0, 80)}" (0 generations)`);
      return;
    }

    // (b″) Addressed to a live thread by name — "spotify, skip this song", "hey slack …",
    // "tell spotify to …" — is a follow-up turn on THAT thread's own brain, Kevin's circled
    // marks riding along; the main brain's turn carries on. Kevin moved on from the floor's
    // question: what that thread says next may ask him something of its own.
    const addressed = threads && names.length > 0 && !isYes ? this.addressedThread(lastText, names) : undefined;
    const thread = addressed ? threads?.byNameLive(addressed.name) : undefined;
    if (threads && addressed && thread) {
      if (asked !== undefined) this.movedOnFrom = asked;
      const aside = this.recordAside(liveId, offsetMs, request, speechEndAt, requestItems);
      this.appendIds.set(aside.id, appendId);
      const { attachments: marks } = await this.takeMarks();
      let ok = false;
      try {
        ok = await threads.followUp(thread.id, addressed.words, { items: requestItems, marks });
      } catch (e) {
        log.warn(`follow-up for ${thread.name}: ${(e as Error).message}`);
      }
      this.addStep(aside.id, { kind: "note", text: ok ? `passed "${addressed.words.slice(0, 120)}" to ${thread.name}, and the running task carries on` : `${thread.name} could not take the follow-up`, thread: thread.name });
      if (!ok) this.sayAside(aside.id, appendId, threads.statusLine(thread.name));
      this.closeRecord(aside.id, ok ? "done" : "failed", ok ? `passed to ${thread.name}` : `${thread.name} is not live`);
      log.info(`delegation ${aside.id}: follow-up for ${thread.name} ("${addressed.words.slice(0, 60)}"), main untouched`);
      return;
    }

    // (c) A new delegation while one runs: the voice decided Kevin wants something else.
    // The brain's turn ends. Threads it started carry on: their delegation is parked
    // to drain rather than cancelled (only a cut verb ends threads).
    if (this.running) {
      const old = this.running;
      // Overflow (Settings.threadOverflow = "spawn"; the default `supersede` is the path below): a
      // request that names an app the running turn has not touched, once that turn has ACTED
      // and the words are not a correction, becomes a thread of its own — the turn goes on.
      if (threads?.overflow?.() === "spawn" && threads.spawn && !isYes && !confirmations.pending) {
        const app = namedApp(request);
        const acted = (old.delegation.timings as TimingsExtra).firstActionAt !== undefined;
        if (app && acted && !CORRECTION.test(request) && !(threads.appClaimed?.(app) ?? false) && !threads.byNameLive(app) && threads.spawn(old.delegation.id, app, request)) {
          const aside = this.recordAside(liveId, offsetMs, request, speechEndAt, requestItems);
          this.appendIds.set(aside.id, appendId);
          this.addStep(aside.id, { kind: "note", text: `the request names ${app}, which the running task has not touched, so ${app} gets a thread of its own and the running task carries on`, thread: app });
          this.closeRecord(aside.id, "done", `${app} alongside`);
          log.info(`delegation ${aside.id}: overflow → thread ${app} ("${request.slice(0, 60)}"); the running turn carries on`);
          return;
        }
      }
      old.abort.abort();
      if ((this.opts.threads?.running(old.delegation.id) ?? 0) > 0) {
        this.park(old, `${this.userName} asked something else, and the threads carry on`, { status: "cancelled", summary: `${this.userName} asked something else, and the threads carried on` });
      } else {
        this.dropCommentary(old.delegation.id);
        this.finish(old.delegation.id, { status: "cancelled", summary: "superseded by a new request" });
      }
      await brain.cancel();
      // The session went while the old turn let go: nothing new starts on a delegator no stop can reach.
      if (this.disposed) return;
    }

    const armed = isYes ? confirmations.arm(record) : undefined;
    const confirmation = armed !== undefined;
    if (!confirmation && confirmations.pending && !YES_PATTERN.test(request)) {
      // A different request while a question was pending: a later "yes" must not fire an
      // action Kevin has moved on from. The main brain's question is dropped (the question
      // only: moving on from a question is not a cut, so the standing grants stay). A spawned
      // thread's question stays on the floor, since that thread still waits on it, but the
      // brain is about to speak: a later yes may be for what it asks, so that yes asks the
      // thread's question again first (path b). A question asked while this request was on
      // its way (not `asked`) is the newest thing Kevin heard, and stays as it is.
      if (!this.threadFloor()) confirmations.dropQuestion();
      else if (asked !== undefined && confirmations.pending.id === asked) this.movedOnFrom = asked;
    }

    const marks = new Marks(this.now);
    const abort = new AbortController();
    // A reflex that already ran for this very utterance: its record becomes this delegation's.
    const prefired = this.claimPrefired(requestItems);
    let delegation: Delegation;
    if (prefired && this.current(prefired.id)?.status === "running") {
      // PERF-6: the prefire's own speech end stands; without one, the request's, never later than the prefire.
      delegation = this.update(prefired.id, (d) => {
        const end = d.timings.speechEndAt ?? (speechEndAt !== undefined ? Math.min(speechEndAt, d.timings.delegatedAt) : undefined);
        return { ...d, liveId, offsetMs, request, timings: { ...d.timings, ...(end !== undefined ? { speechEndAt: end } : {}) } };
      })!;
    } else {
      const id = newId("dlg");
      const timings: DelegationTimings = { delegatedAt: marks.startedAt, ...(speechEndAt !== undefined ? { speechEndAt } : {}) };
      delegation = { id, liveId, createdAt: marks.startedAt, offsetMs, request, status: "running", steps: [], timings };
      this.pushDelegation(delegation);
      this.opts.ledger?.append({ at: marks.startedAt, type: "delegation.created", delegation });
      this.emit("change", delegation);
    }
    const id = delegation.id;
    this.appendIds.set(id, appendId);
    this.running = { delegation, abort, cut: new AbortController(), marks, liveId: appendId };
    this.emit("phase", "thinking");

    // `sink` is the brain's channel (its commentary passes the narration gate);
    // `say` is Jarhead's own word — a reflex's landing, the summary, a failure — and
    // is never gated: it is the answer.
    const { sink, say } = this.makeSink(id);

    // Paused: the record exists, nothing runs, the voice was told once when the pause began.
    const refused = this.opts.refuse?.();
    if (refused) {
      this.addStep(id, { kind: "note", text: `not run while ${refused}` });
      if (prefired) void prefired.outcome.then(() => undefined);
      this.finish(id, { status: "cancelled", summary: refused });
      return;
    }

    // The ear's reflex already did these words: confirm, do not redo. Judged on the
    // request's LAST utterance — the one Live delegated on; earlier items are
    // context ("what a nice day" … "jarhead scroll down"). A request whose last
    // utterance ends with the reflex but says more is the brain's, minus the tail.
    let brainTakesIt: string | undefined;
    if (!confirmation && this.opts.reflexes?.reconcile && target === "client") {
      const r = await this.opts.reflexes.reconcile(lastText);
      if (this.running?.delegation.id !== id) return; // cancelled or superseded while the undo ran
      if (r?.kind === "done") {
        const lead = this.now() - r.fired.dispatchedAt;
        this.addStep(id, { kind: "note", text: `"${r.fired.reflex.label}" already ran ${lead} ms ago, as soon as Jarhead heard it (${Math.round(r.similarity * 100)} % match)` });
        this.markReflex(id);
        // A meta reflex (a thread verb, the clock) has no line of its own: the engine spoke its result already.
        if (r.fired.reflex.said) say(r.fired.reflex.said);
        this.finish(id, { status: "done", summary: "already did it" });
        this.emit("reflex", r.fired.reflex.label, r.fired.doneAt !== undefined ? r.fired.doneAt - r.fired.dispatchedAt : 0, true);
        return;
      }
      if (r?.kind === "partial") {
        brainTakesIt = `"${r.fired.reflex.label}" already ran on the last words of this request, "${r.fired.phrase}", so the brain does the rest without repeating it`;
        this.addStep(id, { kind: "note", text: brainTakesIt });
      }
      if (r?.kind === "mismatch") {
        const stands = r.undone === false && !r.fired.reflex.idempotent;
        this.addStep(id, { kind: "note", text: `Jarhead heard "${r.fired.phrase}" and ran "${r.fired.reflex.label}", but the request says "${normalizeUtterance(request)}", only ${Math.round(r.similarity * 100)} % alike, so ${stands ? `the brain takes it without running "${r.fired.reflex.label}" again, because that could not be undone` : "the brain takes it"}` });
        // The effect stands (a text typed where ⌘Z does not reach): running the request's own
        // reflex now would put the whole text after the ear's; the brain sees the screen first.
        if (stands) brainTakesIt = `reflex ${r.fired.reflex.label} ran on the ear's words and stands`;
      }
    }

    // A reflex needs no brain: run it (or take the one that already ran) and finish.
    if (!confirmation && this.opts.reflexes && target === "client" && !brainTakesIt) {
      const done = await this.tryReflex(id, request, sink, say, prefired);
      if (done || this.running?.delegation.id !== id) return;
    } else if (prefired) {
      // Adopted, but this is a confirmation or a Responses task: the brain takes it, the record says what already happened.
      this.addStep(id, { kind: "note", text: `"${prefired.reflex.label}" already ran before this request arrived` });
    }

    // A circle still being captured is waited for (it is what "this" means); the
    // eyes take their quick shot meanwhile, and so does the memory lookup — its
    // query is Kevin's words as they stand now, its bound MEMORY_RECALL_MS. A
    // delegation that supersedes this one meanwhile takes the marks instead.
    const windowMs = this.opts.dialogueWindowMs ?? 120_000;
    const recall = this.recallMemory(request, kevinLines(transcript, (live.nowMs || offsetMs) - windowMs - 1), abort.signal);
    // The composite look (front app, focused field, windows, labelled controls) rides the same race as the eyes' shot.
    const [{ attachments: circled, ids: markIds }, screen, memory, composite] = await Promise.all([this.takeMarks(), this.look(id, sink), recall, this.compositeLook(abort.signal)]);
    if (this.running?.delegation.id !== id) return;
    const attachments: BrainAttachment[] = [...(screen ? [screen] : []), ...circled];
    log.info(`delegation ${id} (${target}): "${request.slice(0, 80)}"${confirmation ? " [confirmation]" : ""}${circled.length ? ` [${circled.length} circled region(s)]` : ""}${screen ? " [screen]" : ""}${composite ? " [look]" : ""}${memory ? " [memory]" : ""}`);

    const uptoMs = live.nowMs || offsetMs;
    const reflexNotes = this.reflexNotes.get(id);
    this.reflexNotes.delete(id);
    // notes[0] is the composite look when there is one; a failed reflex batch's account follows.
    const notes = [...(composite ? [composite] : []), ...(reflexNotes ?? [])];
    const task: BrainTask = {
      delegationId: liveId,
      request,
      dialogue: transcript.render(windowMs, uptoMs, this.userName),
      // Kevin's side only, for the gates: the rendered dialogue above carries Jarhead's lines too.
      kevinDialogue: kevinLines(transcript, uptoMs - windowMs - 1),
      confirmation,
      offsetMs,
      signal: abort.signal,
      ...(attachments.length ? { attachments } : {}),
      ...(notes.length ? { notes } : {}),
      // Never inside kevinDialogue: the gates must not read a remembered line as his words today.
      ...(memory ? { memory } : {}),
    };

    let result: BrainResult;
    try {
      result = await brain.handle(task, sink);
    } catch (e) {
      result = { status: "failed", error: (e as Error).message };
    }
    const run = this.running;
    if (run?.delegation.id !== id) return; // cancelled or superseded meanwhile
    if (result.status === "failed") {
      // The brain never got to work on it ("restarting", "already handling a task", a
      // spawn failure): the circles are still Kevin's next question, not spent.
      if (markIds.length > 0) this.opts.marks?.release(markIds);
      // A typed failure carries its own words as the summary (the engine's proxy: "Codex is signed out. Switching to
      // the next brain. Ask again."): said as they are. A raw error gets the head.
      say(result.summary ? result.summary.slice(0, 300) : `Something went wrong: ${(result.error ?? "unknown error").slice(0, 300)}`);
    } else if (result.summary && result.status === "done") {
      // Only speak the summary when the brain did not already speak it.
      const spokenAlready = this.current(id)?.steps.some((s) => s.kind === "commentary" && s.text === result.summary);
      if (!spokenAlready) say(result.summary);
    }
    // The brain is done; its hands may not be. The delegation then drains — Kevin's
    // next request starts at once, and this record closes when the threads do.
    const hands = result.status === "cancelled" ? 0 : (this.opts.threads?.running(id) ?? 0);
    if (hands > 0) {
      this.park(run, `the brain is done, and ${hands} ${hands === 1 ? "thread is" : "threads are"} still working`, result);
      return;
    }
    this.finish(id, result);
  }

  /** The dismissal in this request, if it is one: the whole of it, or an addressed last utterance after context. */
  private sleepCue(request: string, requestItems: readonly TranscriptItem[], lastText: string): Reflex | undefined {
    const whole = parseReflex(request);
    if (whole?.kind === "sleep") return whole;
    if (requestItems.length > 1 && addressesJarhead(lastText)) {
      const last = parseReflex(lastText);
      if (last?.kind === "sleep") return last;
    }
    return undefined;
  }

  /**
   * When Kevin stopped talking: the last of his utterances that ended before Live's
   * delegation event (the request's last item when the transcript lagged the event),
   * on the wall clock: the host's stamp of its last input delta (PERF-6), or else its
   * `endMs` placed through the session's start. Absent with neither.
   */
  private speechEndAt(requestItems: readonly TranscriptItem[], offsetMs: number): number | undefined {
    const spoke = requestItems.filter((i) => i.endMs <= offsetMs).at(-1) ?? requestItems.at(-1);
    return spoke ? this.speechEndOf(spoke) : undefined;
  }

  /** When this utterance ended on the wall clock: the host's stamp of its last input delta, else its `endMs` placed through the session's start. */
  private speechEndOf(item: TranscriptItem): number | undefined {
    if (this.opts.speechEndAt) return this.opts.speechEndAt(item);
    const sessionStart = this.opts.sessionStartedAt?.() ?? 0;
    return sessionStart > 0 ? sessionStart + item.endMs : undefined;
  }

  /** The spawned thread holding the confirmation floor; undefined when the floor is free or the main brain's own question holds it. */
  private threadFloor(): ThreadFloor | undefined {
    const floor = this.opts.threads?.floorThread();
    return floor && floor.id !== MAIN_THREAD_ID ? floor : undefined;
  }

  /** The thread verb in this request, if it is one: the whole of it, or an addressed last utterance after room talk. Live names and the ones that just ended. */
  private threadVerb(request: string, requestItems: readonly TranscriptItem[], lastText: string, names: readonly string[]): Reflex | undefined {
    const recent = this.opts.threads?.recentNames?.() ?? [];
    const ctx = { threadNames: [...new Set([...names, ...recent])] };
    const whole = parseReflex(request, ctx);
    if (whole && THREAD_VERBS.has(whole.kind)) return whole;
    if (requestItems.length > 1 && addressesJarhead(lastText)) {
      const last = parseReflex(lastText, ctx);
      if (last && THREAD_VERBS.has(last.kind)) return last;
    }
    return undefined;
  }

  /** What the table says for a verb; undefined when the scheduler speaks for itself ("<Name> stopped."). */
  private async answerThreadVerb(threads: DelegatorThreads, kind: ReflexKind, name: string | undefined): Promise<string | undefined> {
    switch (kind) {
      case "thread_status":
        return threads.statusLine(name);
      case "thread_list":
        return threads.statusLine();
      case "thread_stop": {
        if (!name) return threads.statusLine();
        // A fragment already stopped this one a moment ago (the ear's or the fragment path's word): nothing to add.
        if (this.stoppedByNameRecently(name)) return undefined;
        return (await threads.stopNamed(name)) ? undefined : threads.statusLine(name);
      }
      case "thread_pause":
        return name && threads.pauseNamed && (await threads.pauseNamed(name)) ? `${name} paused.` : threads.statusLine(name);
      case "thread_resume":
        return name && threads.resumeNamed && (await threads.resumeNamed(name)) ? `${name} resumed.` : threads.statusLine(name);
      default:
        return undefined;
    }
  }

  /**
   * "spotify, skip this song" / "hey slack, …" / "tell spotify to …" → the live thread and
   * Kevin's words for it. Conservative on purpose: a bare name at the head needs the
   * transcriber's comma or colon after it ("slack me later" is nobody's follow-up), so a
   * request that merely mentions an app goes where it went before.
   */
  private addressedThread(text: string, names: readonly string[]): { readonly name: string; readonly words: string } | undefined {
    const t = normalizeUtterance(text);
    if (!t) return undefined;
    const byLower = new Map(names.map((n) => [n.toLowerCase(), n] as const));
    const alt = `(${[...byLower.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join("|")})`;
    const m = new RegExp(`^(?:hey\\s+)?${alt}\\s*[,:]\\s*(.+)$`, "i").exec(t) ?? new RegExp(`^hey\\s+${alt}\\s+(.+)$`, "i").exec(t) ?? new RegExp(`^tell\\s+${alt}\\s+(?:to\\s+)?(.+)$`, "i").exec(t);
    if (!m) return undefined;
    const name = byLower.get((m[1] ?? "").toLowerCase());
    const words = (m[2] ?? "").trim();
    if (!name || !words) return undefined;
    return { name, words };
  }

  /**
   * Jarhead's own line on an aside record (no slot): recorded, then to Live, never gated. It is
   * the answer Kevin just asked for ("what is Spotify doing", read off the table in a few ms), so
   * it goes at once and is never held in the coalescer behind lines said a moment before.
   */
  private sayAside(id: string, appendId: string | null, text: string): void {
    this.addStep(id, { kind: "commentary", text });
    this.sendCommentary(appendId, text);
  }

  /** The composite look for `notes[0]`, or undefined: no hook, nothing known, or the LOOK_BUDGET_MS bound hit. */
  private async compositeLook(signal: AbortSignal): Promise<string | undefined> {
    const hook = this.opts.look;
    if (!hook || signal.aborted) return undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const bound = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), LOOK_BUDGET_MS);
        timer.unref?.();
      });
      const text = await Promise.race([
        Promise.resolve()
          .then(() => hook(signal))
          .catch((e: unknown) => {
            log.debug(`composite look failed: ${(e as Error).message}`);
            return undefined;
          }),
        bound,
      ]);
      return text || undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * A delegation answered here without the brain and without a slot — a sleep cue,
   * a yes relayed to a thread: created on the ledger like any other, finished by
   * `closeRecord`. A prefire parked for an earlier utterance is closed on the way.
   */
  private recordAside(liveId: string, offsetMs: number, request: string, speechEndAt: number | undefined, requestItems: readonly TranscriptItem[]): Delegation {
    this.claimPrefired(requestItems);
    const at = this.now();
    const delegation: Delegation = { id: newId("dlg"), liveId, createdAt: at, offsetMs, request, status: "running", steps: [], timings: { delegatedAt: at, ...(speechEndAt !== undefined ? { speechEndAt } : {}) } };
    this.pushDelegation(delegation);
    this.opts.ledger?.append({ at, type: "delegation.created", delegation });
    this.emit("change", delegation);
    return delegation;
  }

  /**
   * Live's delegation `liveId` refused by the room-talk gate: created, noted and closed as cancelled, never run. Its
   * request is the room's words (the lines not said to Jarhead). `ended`: the session went while it waited for a name.
   * The voice is the caller's to close out; after `dispose` there is none.
   */
  private recordNotAddressed(liveId: string, offsetMs: number, heardItems: readonly TranscriptItem[], ended: boolean): { readonly aside: Delegation; readonly words: string } {
    const saidTo = this.opts.addressed;
    const room = saidTo ? heardItems.filter((i) => !saidTo(i)) : heardItems;
    const words = room.map((i) => i.text).join(" ").trim() || "(no words on the transcript)";
    const aside = this.recordAside(liveId, offsetMs, words, this.speechEndAt(heardItems, offsetMs), heardItems);
    const quoted = `heard "${words.slice(0, 120)}"`;
    this.addStep(aside.id, { kind: "note", text: ended ? `${quoted}, and the session ended before Jarhead heard its name` : `${quoted}, which was not said to Jarhead` });
    this.closeRecord(aside.id, "cancelled", ended ? NOT_ADDRESSED_ENDED : NOT_ADDRESSED);
    return { aside, words };
  }

  /**
   * Finish a record that holds no slot (an aside, a prefire nobody adopted): status,
   * summary, the ledger row — and, when the words were Live's delegation, the request
   * window moves past them.
   */
  private closeRecord(id: string, status: Delegation["status"], summary: string, moveWindow = true): void {
    const doneAt = this.now();
    const finished = this.update(id, (d) => ({ ...d, status, summary, timings: { ...d.timings, doneAt } }));
    if (!finished) return;
    if (moveWindow) this.lastDelegationEndMs = Math.max(this.lastDelegationEndMs, this.opts.live.nowMs || finished.offsetMs);
    this.opts.ledger?.append({ at: doneAt, type: "delegation.finished", delegationId: id, status, timings: finished.timings, summary });
    this.emit("settled", id, status, summary, finished.timings);
  }

  /** Kept records are capped at 200; past it the oldest go and the index is rebuilt (rare: once per 200 tasks). */
  private pushDelegation(delegation: Delegation): void {
    this.delegations.push(delegation);
    this.index.set(delegation.id, this.delegations.length - 1);
    if (this.delegations.length > 200) {
      this.delegations.splice(0, this.delegations.length - 200);
      this.index.clear();
      this.delegations.forEach((d, i) => this.index.set(d.id, i));
      for (const id of this.appendIds.keys()) if (!this.index.has(id)) this.appendIds.delete(id);
    }
  }

  /**
   * The reflex path. Returns true when the delegation is finished here (the
   * reflex ran, or asked for a confirmation); false hands the task to the brain,
   * with the failed attempt on the timeline. A prefire whose result this
   * delegation adopted is waited for, never run again; one whose words are not
   * the whole request is noted and the brain takes the request as a whole.
   */
  private async tryReflex(id: string, request: string, sink: BrainSink, say: (text: string) => void, prefired: Prefired | undefined): Promise<boolean> {
    const reflexes = this.opts.reflexes;
    if (!reflexes) return false;
    let reflex: Reflex | undefined;
    let outcome: ReflexOutcome;
    if (prefired) {
      const want = normalizeUtterance(prefired.text);
      const got = normalizeUtterance(request);
      const matches = want !== "" && (got === want || got.endsWith(want));
      const settled = prefired.settled ?? (await prefired.outcome);
      if (this.running?.delegation.id !== id) return true;
      const lead = this.now() - prefired.at;
      if (!matches) {
        this.addStep(id, { kind: "note", text: `"${prefired.reflex.label}" already ran ${lead} ms ago, but the request says more, so the brain takes all of it` });
        return false;
      }
      reflex = prefired.reflex;
      this.addStep(id, { kind: "note", text: `the request arrived ${lead} ms after "${reflex.label}" ran` });
      if (!settled) {
        this.addStep(id, { kind: "note", text: `"${reflex.label}" did not work, so the brain takes it` });
        return false;
      }
      outcome = settled;
    } else {
      reflex = reflexes.match(request);
      if (!reflex) return false;
      this.addStep(id, { kind: "note", text: `running "${reflex.label}" at once, without the brain` });
      this.emit("phase", "acting");
      try {
        outcome = await reflexes.run(reflex, sink);
      } catch (e) {
        outcome = { reflex, result: { kind: "error", message: (e as Error).message }, ms: 0, ok: false };
      }
      if (this.running?.delegation.id !== id) return true;
      this.emit("reflex", reflex.label, outcome.ms, false);
    }
    if (!outcome.ok) {
      this.addStep(id, { kind: "note", text: `"${reflex.label}" did not work, so the brain takes it (${outcome.result.kind === "error" ? outcome.result.message.slice(0, 200) : outcome.result.kind})` });
      // The batch's own account (what it did, where it stopped) rides with the task so the model does not repeat the walk.
      if (outcome.did) this.reflexNotes.set(id, [`reflex "${reflex.label}": ${outcome.did.slice(0, 400)}`]);
      return false;
    }
    this.markReflex(id);
    if (outcome.result.kind === "needs-confirmation") {
      // The runner recorded the handshake; the question is the whole answer.
      say(outcome.result.question);
      this.finish(id, { status: "done", summary: outcome.result.question });
      return true;
    }
    // The verified landing (what the tool results say happened), not the grammar's line.
    const said = outcome.reflex.said || reflex.said;
    say(said);
    this.finish(id, { status: "done", summary: said });
    return true;
  }

  private markReflex(id: string): void {
    this.update(id, (d) => ({ ...d, timings: { ...d.timings, reflex: true } as DelegationTimings }));
  }

  /** The eyes' quick shot, in this delegation's timeline; never throws, never blocks a task without eyes. */
  /**
   * The durable-memory block for this task, or undefined: no memory wired, an
   * empty answer, an error, or the MEMORY_RECALL_MS bound hit (the lookup is
   * aborted through its signal so an in-flight embedding call is dropped, not
   * awaited). The rendered text is passed through as is — its budget was cut by
   * the renderer; nothing here re-renders it.
   */
  private async recallMemory(request: string, kevinRecent: string, signal: AbortSignal): Promise<string | undefined> {
    const recall = this.opts.memory;
    if (!recall) return undefined;
    const query = kevinRecent ? `${request}\n${kevinRecent}` : request;
    const cut = new AbortController();
    const onAbort = (): void => cut.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    const t0 = this.now();
    try {
      const bound = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          cut.abort();
          resolve(undefined);
        }, MEMORY_RECALL_MS);
      });
      const text = await Promise.race([
        // Started inside the chain: a hook that throws synchronously is swallowed like
        // one that rejects — the task goes to the brain without a block either way.
        Promise.resolve()
          .then(() => recall(query, cut.signal))
          .catch((e: unknown) => {
            log.warn(`memory lookup failed: ${(e as Error).message}`);
            return undefined;
          }),
        bound,
      ]);
      if (text === undefined && cut.signal.aborted && !signal.aborted) log.info(`memory lookup cut at ${MEMORY_RECALL_MS} ms (${this.now() - t0} ms)`);
      return text || undefined;
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  private async look(id: string, sink: BrainSink): Promise<BrainAttachment | undefined> {
    if (!this.opts.eyes) return undefined;
    const t0 = this.now();
    const run = this.running;
    if (run) run.looking = true;
    try {
      const shot = await this.opts.eyes(sink);
      if (shot) this.update(id, (d) => ({ ...d, timings: { ...d.timings, eyesMs: this.now() - t0 } as DelegationTimings }));
      return shot;
    } catch (e) {
      log.debug(`no pre-warm screenshot: ${(e as Error).message}`);
      return undefined;
    } finally {
      if (run) run.looking = false;
    }
  }

  /**
   * Everything Kevin circled since the last task goes in with this one. A capture
   * still in flight is waited for first. Every pending mark is consumed, with or
   * without a screenshot — a region the hands could not capture is not worth
   * showing him twice — and the brain gets the ones that have pixels, as absolute
   * paths with the standard note (which says how old the circle is once that
   * matters). The ids come back so a task the brain never took can release them.
   */
  private async takeMarks(): Promise<{ attachments: BrainAttachment[]; ids: string[] }> {
    const source = this.opts.marks;
    if (!source) return { attachments: [], ids: [] };
    if (source.settled && source.pending().some((m) => !m.consumed)) {
      try {
        await source.settled();
      } catch (e) {
        log.warn(`waiting for a mark capture: ${(e as Error).message}`);
      }
    }
    const pending = source.pending().filter((m) => !m.consumed);
    if (pending.length === 0) return { attachments: [], ids: [] };
    const attachments: BrainAttachment[] = [];
    const now = this.now();
    for (const m of pending) {
      if (!m.screenshotPath) continue;
      const what = m.element?.title || m.element?.app ? ` — ${[m.element?.role, m.element?.title ? `"${m.element.title}"` : undefined, m.element?.app ? `in ${m.element.app}` : undefined].filter(Boolean).join(" ")}` : "";
      attachments.push({ path: isAbsolute(m.screenshotPath) ? m.screenshotPath : join(source.stateDir, m.screenshotPath), mediaType: "image/png", note: `${markNote(m.rect, now - m.at, m.source, this.userName)}${what}`, kind: "mark" });
    }
    const ids = pending.map((m) => m.id);
    source.consume(ids);
    return { attachments, ids };
  }

  private current(id: string): Delegation | undefined {
    const i = this.index.get(id);
    return i === undefined ? undefined : this.delegations[i];
  }

  /** The slot — running or draining — holding this delegation, if either does. */
  private slot(id: string): Slot | undefined {
    if (this.running?.delegation.id === id) return this.running;
    return this.parked.get(id);
  }

  private update(id: string, patch: (d: Delegation) => Delegation): Delegation | undefined {
    const idx = this.index.get(id);
    if (idx === undefined) return undefined;
    const next = patch(this.delegations[idx] as Delegation);
    this.delegations[idx] = next;
    if (this.running?.delegation.id === id) this.running.delegation = next;
    const parked = this.parked.get(id);
    if (parked) parked.delegation = next;
    this.emit("change", next);
    return next;
  }

  /**
   * Record a step and keep the latency marks — first tool, first action, every round
   * trip — through the pure `stampStep` the threads' turns stamp with too, so the bench
   * cannot tell whose turn a `delegation.finished` row was. The eyes' pre-warm shot is
   * the engine's, not the brain's (no mark); a step tagged with a thread's name
   * (`step.thread`) is on the timeline but stamps none. One `step` event for the main
   * thread's log.
   */
  private addStep(id: string, step: Omit<DelegationStep, "id" | "at">): void {
    const full: DelegationStep = { id: newId("step"), at: this.now(), ...step };
    const looking = this.running?.delegation.id === id && this.running.looking === true;
    const updated = this.update(id, (d) => ({ ...d, steps: [...d.steps, full], timings: stampStep(d.timings as TimingsExtra, step, { at: full.at, looking }) as DelegationTimings }));
    this.opts.ledger?.append({ at: full.at, type: "delegation.step", delegationId: id, step: full });
    if (updated) this.emit("step", id, full);
  }

  // ------------------------------------------------------------------ threads

  /**
   * The one or two lines a spawned thread gets to say — its finish line ("Spotify:
   * playing Focus."), a promoted question ("Spotify asks: …") — as Jarhead's own words
   * on the parent's delegation: never gated, coalesced with the rest, and spoken whether
   * the parent's brain is still running or the delegation is draining (the scheduler
   * formats the line; this only carries it). The commentary channel is the one channel.
   * A line in Jarhead's own name (JARHEAD_NAME: the engine's aside for a thread verb the
   * ear answered from the table, the main lane's promoted question) answers what Kevin
   * just said, so it goes at once, as `sayAside` does. A spawned thread's lines coalesce.
   */
  threadSay(parentId: string, name: string, text: string): void {
    const send = (liveId: string | null): void => (name === JARHEAD_NAME ? this.sendCommentary(liveId, text) : this.queueCommentary(parentId, liveId, text));
    const slot = this.slot(parentId);
    if (!slot) {
      // The parent's slot is gone — its turn closed and its hands drained, or the thread
      // outlived it: the line is still owed to Kevin. It lands on the parent's record when the
      // record is still kept, and reaches Live on the append id that record had (Live's
      // delegation id: `Thread.liveId`) — or the general context when there was none.
      const kept = this.current(parentId);
      // A CUT parent (interrupt, Stop, Pause, sleep) took its threads with it: nothing more is said for it.
      if (kept?.status === "cancelled") {
        log.debug(`thread ${name}: "${text.slice(0, 60)}" for ${parentId}, which was cut; dropped`);
        return;
      }
      const liveId = kept ? (this.appendIds.get(parentId) ?? null) : null;
      log.info(`thread ${name}: "${text.slice(0, 60)}" for ${parentId} after its slot closed; spoken through ${liveId ? `delegation ${liveId}` : "the general context"}`);
      if (kept) this.addStep(parentId, { kind: "commentary", text, thread: name });
      send(liveId);
      return;
    }
    this.addStep(parentId, { kind: "commentary", text, thread: name });
    send(slot.liveId);
  }

  /**
   * "<Name> alongside." — Jarhead's one line when work splits, at the first
   * `thread_start` of a delegation and never again for it. It counts as the
   * task's voiced tool, so the first-tool line does not follow it with a second
   * sentence ("Opening Slack.").
   */
  splitLine(parentId: string, name: string): void {
    const slot = this.slot(parentId);
    if (!slot || slot.marks.has("split")) return;
    slot.marks.mark("split");
    slot.marks.mark("voicedTool");
    this.voice(slot, `${name} alongside.`, false);
  }

  /**
   * Park the running delegation by hand — the engine's word that its brain turn is
   * over while its threads are not: it leaves the running slot and drains (its
   * threads' finish lines still land on it, Kevin's next request starts at once,
   * and it finishes when they do, or when a cut ends the wait). This ENDS the turn it
   * parks: the turn's signal is aborted and the brain's cancel awaited, and whatever
   * the brain would still report is discarded — `result` is what the record closes
   * with. `note` says why on the timeline. The request window moves now: Kevin's
   * words from here on are the next task's. The delegator parks on its own after a
   * finished turn and on a supersede; this is for a turn the engine has to end.
   */
  async parkRunning(note: string, result: BrainResult = { status: "done" }): Promise<void> {
    const run = this.running;
    if (!run) return;
    run.abort.abort();
    this.park(run, note, result);
    await this.opts.brain.cancel();
  }

  /**
   * Move a slot from running to draining. Never closes an older draining delegation:
   * its threads are still at work and its finish lines are still owed, so it keeps
   * its record until its own drain resolves (THREAD_MAX_LIVE bounds how many can be).
   */
  private park(run: Slot, note: string, result: BrainResult): void {
    if (this.running !== run) return;
    const id = run.delegation.id;
    this.running = undefined;
    run.result = result;
    this.parked.set(id, run);
    this.addStep(id, { kind: "note", text: note });
    this.lastDelegationEndMs = Math.max(this.lastDelegationEndMs, this.opts.live.nowMs || run.delegation.offsetMs);
    log.info(`delegation ${id} draining: ${note}${this.parked.size > 1 ? ` (${this.parked.size} draining)` : ""}`);
    const threads = this.opts.threads;
    if (!threads) {
      this.finishParked(id);
      return;
    }
    void threads
      .drain(id, run.cut.signal)
      .catch((e: unknown) => {
        if (this.parked.get(id) === run) this.addStep(id, { kind: "error", text: `waiting for the threads: ${(e as Error).message.slice(0, 200)}` });
      })
      .then(() => this.finishParked(id));
  }

  /**
   * A draining delegation's threads are done (or the wait was cut): it finishes
   * with the result its brain reported. Its last lines are flushed, never dropped
   * — a thread's finish line queued a moment ago is still owed to Kevin.
   */
  finishParked(id: string, why?: string): void {
    const slot = this.parked.get(id);
    if (!slot) return;
    this.parked.delete(id);
    if (why) this.addStep(id, { kind: "note", text: why });
    this.flushCommentary(id);
    this.closeSlot(slot, slot.result ?? { status: "done" });
  }

  // ------------------------------------------------------------------- voice

  /**
   * The line to speak for the brain's first acting tool, or undefined: only with
   * `voiceFirstTool` on, only once per delegation, only while nothing has been
   * spoken yet, and never for a look (SILENT_TOOLS) or a step that did not run.
   */
  private firstToolLine(step: Omit<DelegationStep, "id" | "at">, marks: Marks): string | undefined {
    if (!this.opts.voiceFirstTool || step.kind !== "tool" || !step.tool) return undefined;
    if (marks.has("firstCommentary") || marks.has("voicedTool") || SILENT_TOOLS.has(step.tool.name)) return undefined;
    marks.mark("voicedTool");
    // The line is the intent ("Opening Safari."), never the tool: a tool progressLine
    // has no words for is voiced generically rather than by name.
    const line = progressLine(step.tool.name, step.tool.input);
    return namesATool(line) ? GENERIC_WORKING_LINE : line;
  }

  /**
   * The narration gate on the brain's commentary (`# Narration` in the voice's
   * instructions, mirrored here so no brain has to be trusted with it): a line that
   * names a tool never reaches the voice; a per-click line ("Clicking Save.")
   * reaches it only as the task's first spoken words. Everything gated stays on
   * the timeline — the Console sees every line, Kevin hears the state changes.
   * Never gated: a line that asks him something, and every line once the task has
   * asked for a confirmation (`asking`: a `confirm` step is pending) — the question
   * quotes the command, so it names a tool, and Kevin must hear it or the handshake
   * sits pending until his next request drops it.
   */
  static narrationVerdict(text: string, spokenBefore: boolean, asking = false): "speak" | "timeline" {
    if (asking || ASKS_KEVIN.test(text)) return "speak";
    if (namesATool(text)) return "timeline";
    if (spokenBefore && PER_CLICK_LINE.test(text)) return "timeline";
    return "speak";
  }

  /**
   * Say a line on a delegation and record it. `firstCommentaryAt` measures the
   * brain's own first words, so only a line from the brain stamps it — never
   * Jarhead's synthetic first-tool line (voiceFirstTool) or the split line. `gated`:
   * the brain's own lines pass the narration verdict; Jarhead's (a reflex's landing,
   * the summary, a failure, the first-tool line) do not — they are the answer. Works
   * for a running and a draining delegation alike.
   */
  private voice(slot: Slot, text: string, fromBrain: boolean, gated = false): void {
    const id = slot.delegation.id;
    const spokenBefore = slot.marks.has("firstCommentary") || slot.marks.has("voicedTool");
    // The main brain's own pending question lifts the gate; a thread's question is spoken by the scheduler with its name.
    const asking = this.current(id)?.steps.some((s) => s.kind === "confirm" && !s.thread) ?? false;
    if (fromBrain && !slot.marks.has("firstCommentary")) {
      slot.marks.mark("firstCommentary");
      this.update(id, (d) => ({ ...d, timings: { ...d.timings, firstCommentaryAt: this.now() } }));
    }
    this.addStep(id, { kind: "commentary", text });
    if (gated && Delegator.narrationVerdict(text, spokenBefore, asking) === "timeline") {
      log.debug(`narration kept to the timeline: "${text.slice(0, 60)}"`);
      return;
    }
    this.queueCommentary(id, slot.liveId, text);
  }

  private makeSink(id: string): { sink: BrainSink; say: (text: string) => void } {
    const { live } = this.opts;
    const lastThinkingAt = { value: 0 };
    // `say`'s guard is running-or-draining: a summary spoken as the brain hands over to
    // its threads, and anything Jarhead has to say for a draining delegation, still lands.
    const say = (text: string, fromBrain: boolean, gated = false): void => {
      const slot = this.slot(id);
      if (slot) this.voice(slot, text, fromBrain, gated);
    };
    const commentary = (text: string): void => say(text, true, true);
    const sink: BrainSink = {
      thinking: (text) => {
        const slot = this.slot(id);
        if (!slot) return;
        if (!slot.marks.has("firstThinking")) {
          slot.marks.mark("firstThinking");
          this.update(id, (d) => ({ ...d, timings: { ...d.timings, firstThinkingAt: this.now() } }));
        }
        this.addStep(id, { kind: "thinking", text });
        // The voice does not need every click narrated; one silent nudge per
        // ~2.5 s keeps it able to say "still on it" without flooding the timeline.
        const t = this.now();
        if (t - lastThinkingAt.value < 2500) return;
        lastThinkingAt.value = t;
        for (const chunk of chunkForAppend(text)) live.appendThinking(slot.liveId, chunk);
      },
      commentary,
      step: (step) => {
        const slot = this.slot(id);
        if (!slot) return;
        if (step.kind === "tool" || step.kind === "screenshot") this.emit("phase", "acting");
        if (step.kind === "commentary" && !slot.marks.has("firstCommentary")) {
          slot.marks.mark("firstCommentary");
          this.update(id, (d) => ({ ...d, timings: { ...d.timings, firstCommentaryAt: this.now() } }));
        }
        if (step.kind === "confirm") this.update(id, (d) => ({ ...d, status: "awaiting-confirmation" }));
        this.addStep(id, step);
        // Kevin hears the first thing the brain did, right as its step lands (the tool itself already ran).
        // Jarhead's line, not the brain's: it does not count as the brain's first commentary.
        const line = this.firstToolLine(step, slot.marks);
        if (line) say(line, false);
      },
      screenshot: (path, note) => {
        if (!this.slot(id)) return;
        this.addStep(id, { kind: "screenshot", screenshotPath: path, ...(note ? { text: note } : {}) });
      },
    };
    return { sink, say: (text) => say(text, true) };
  }

  /**
   * Commentary reaches Live promptly but not as a burst: the first line of a
   * quiet moment goes at once; lines that follow within the window are joined
   * into one append when it closes (or when the delegation finishes).
   */
  private queueCommentary(id: string, liveId: string | null, text: string): void {
    const windowMs = this.opts.commentaryCoalesceMs ?? 600;
    const now = this.now();
    const queue = this.commentaryQueue.get(id);
    if (windowMs <= 0 || (!queue?.texts.length && now - this.lastCommentaryAt >= windowMs)) {
      this.sendCommentary(liveId, text, now);
      return;
    }
    const q = queue ?? { liveId, texts: [], timer: undefined };
    q.texts.push(text);
    this.commentaryQueue.set(id, q);
    if (!q.timer) {
      const wait = Math.max(20, windowMs - (now - this.lastCommentaryAt));
      q.timer = setTimeout(() => this.flushCommentary(id), wait);
    }
  }

  private flushCommentary(id: string): void {
    const q = this.commentaryQueue.get(id);
    if (!q) return;
    this.commentaryQueue.delete(id);
    if (q.timer) clearTimeout(q.timer);
    const text = q.texts.join(" ").trim();
    if (!text) return;
    this.sendCommentary(q.liveId, text);
  }

  /** One line to Live now, cut to the append budget; it opens a new coalescing window. */
  private sendCommentary(liveId: string | null, text: string, at = this.now()): void {
    this.lastCommentaryAt = at;
    for (const chunk of chunkForAppend(text)) this.opts.live.appendCommentary(liveId, chunk);
  }

  /** A cancelled task says nothing more. */
  private dropCommentary(id: string): void {
    const q = this.commentaryQueue.get(id);
    if (!q) return;
    if (q.timer) clearTimeout(q.timer);
    this.commentaryQueue.delete(id);
  }

  /** Finish the running delegation (a draining one goes through `finishParked` or `cancel`). */
  private finish(id: string, result: BrainResult): void {
    const run = this.running;
    if (run?.delegation.id !== id) return;
    this.running = undefined;
    if (result.status === "cancelled") this.dropCommentary(id);
    else this.flushCommentary(id);
    this.closeSlot(run, result);
  }

  /**
   * Close a delegation that held a slot: status (a pending question of the main
   * brain's keeps it awaiting-confirmation; a thread's question is the thread's),
   * summary, doneAt, the ledger row, the request window — and idle once nothing
   * runs and nothing drains.
   */
  private closeSlot(slot: Slot, result: BrainResult): void {
    const id = slot.delegation.id;
    const doneAt = this.now();
    const awaiting = slot.delegation.steps.some((s) => s.kind === "confirm" && !s.thread);
    const status = result.status === "done" && awaiting ? "awaiting-confirmation" : result.status;
    const finished = this.update(id, (d) => ({
      ...d,
      status,
      ...(result.summary ? { summary: result.summary } : {}),
      timings: { ...d.timings, doneAt },
    }));
    this.lastDelegationEndMs = Math.max(this.lastDelegationEndMs, this.opts.live.nowMs || slot.delegation.offsetMs);
    if (finished) {
      this.opts.ledger?.append({ at: doneAt, type: "delegation.finished", delegationId: id, status: finished.status, timings: finished.timings, ...(finished.summary ? { summary: finished.summary } : {}) });
      this.emit("settled", id, finished.status, finished.summary, finished.timings);
      const t = finished.timings as DelegationTimingsExtra;
      // Every mark is ms relative to the delegation; speech@ is negative (Kevin stopped talking before Live delegated).
      const rel = (v: number | undefined): string => (v === undefined ? "-" : String(v - t.delegatedAt));
      log.info(`delegation ${id} ${finished.status} in ${doneAt - slot.marks.startedAt}ms (speech@${rel(t.speechEndAt)} thinking@${rel(t.firstThinkingAt)} tool@${rel(t.firstToolAt)} action@${rel(t.firstActionAt)} commentary@${rel(t.firstCommentaryAt)}${t.reflex ? " reflex" : ""}${t.toolRoundTripMs?.length ? ` tools ${t.toolRoundTripMs.join("/")}ms` : ""})`);
    }
    if (!this.running && this.parked.size === 0 && !this.disposed) this.emit("phase", "idle");
  }
}
