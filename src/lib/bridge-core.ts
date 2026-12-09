// Pure, side-effect-light helpers extracted from index.ts so they can be unit
// tested in isolation (index.ts starts an MCP server on import, which makes it
// awkward to test directly). Everything here is deterministic given its inputs
// (or the current platform / filesystem) and has no dependency on the running
// bridge, the MCP server object, or global bridge state.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Build an MCP tool response from a raw bridge result string, flagging AE-side
 * failures as `isError` so the client treats them as errors instead of silently
 * successful output. A result counts as an error when the parsed JSON has
 * `status === "error"`, `success === false`, or any `error` field. Non-JSON
 * output is passed through untouched (never flagged), since we cannot inspect it.
 */
export function bridgeToolResult(raw: string): {
  content: { type: "text"; text: string }[];
  isError?: boolean;
} {
  let parsed: any = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    /* non-JSON: pass through as opaque text */
  }
  const isError =
    !!parsed &&
    (parsed.status === "error" || parsed.success === false || parsed.error !== undefined);

  const response: {
    content: { type: "text"; text: string }[];
    isError?: boolean;
  } = {
    content: [{ type: "text", text: raw }],
  };
  if (isError) response.isError = true;
  return response;
}

/**
 * Write a file atomically: write to a `.tmp` sibling, then rename it over the
 * target so a concurrent reader (the AE panel) never observes a half-written
 * file. `renameSync` is atomic on the same volume; if it ever fails (e.g. the
 * other process briefly holds the target open on Windows) fall back to a direct
 * write, which the reader still guards against with JSON.parse + id-matching.
 */
export function atomicWriteSync(target: string, data: string): void {
  const tmp = target + ".tmp";
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, target);
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    fs.writeFileSync(target, data);
  }
}

/**
 * Normalize a list of candidate paths and return only the ones that exist and
 * are directories, de-duplicated and order-preserving. Used to resolve the set
 * of Adobe preset roots that actually exist on this machine.
 */
export function uniqueExistingDirs(pathsToCheck: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const p of pathsToCheck) {
    if (!p) {
      continue;
    }
    const normalized = path.normalize(p);
    if (seen.has(normalized)) {
      continue;
    }
    if (fs.existsSync(normalized)) {
      try {
        if (fs.statSync(normalized).isDirectory()) {
          seen.add(normalized);
          result.push(normalized);
        }
      } catch {
        /* not readable: skip */
      }
    }
  }

  return result;
}

/**
 * The candidate Adobe / After Effects preset roots for the current platform,
 * BEFORE filtering to the ones that exist. Split out from getDefaultPresetRoots
 * so the platform branching can be unit tested without touching the filesystem.
 * `platform` and `env` are injectable for testing; they default to the live
 * process values.
 */
export function candidatePresetRoots(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const years = ["2026", "2025", "2024"];

  const roots = [
    path.join(home, "Documents", "Adobe"),
    path.join(home, "Documents", "Adobe", "After Effects"),
    path.join(home, "Documents", "Adobe", "After Effects User Presets"),
  ];

  if (platform === "win32") {
    const appData = env.APPDATA || "";
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    if (appData) roots.push(path.join(appData, "Adobe", "After Effects"));
    for (const y of years)
      roots.push(
        path.join(programFiles, "Adobe", `Adobe After Effects ${y}`, "Support Files", "Presets"),
      );
  } else {
    for (const y of years)
      roots.push(path.join("/Applications", `Adobe After Effects ${y}`, "Presets"));
  }

  return roots;
}

/**
 * Resolve the Adobe preset roots that actually exist on this machine. Combines
 * candidatePresetRoots (platform-aware candidates) with uniqueExistingDirs
 * (existence filter).
 */
export function getDefaultPresetRoots(): string[] {
  return uniqueExistingDirs(candidatePresetRoots(os.homedir()));
}

/**
 * Resolve the folder shared between the Node server and the AE panel, WITHOUT
 * creating it (the caller does the mkdir). An explicit `AE_MCP_BRIDGE_DIR`
 * override always wins. Otherwise, on Windows we use `%LOCALAPPDATA%` because
 * Documents is often redirected to OneDrive (Known Folder Move), which would
 * make Node and After Effects resolve different paths and never meet. On other
 * platforms Documents is safe. `platform`, `env`, and `homedir` are injectable
 * for testing.
 */
export function resolveBridgeDir(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homedir: string,
): string {
  const override = env.AE_MCP_BRIDGE_DIR;
  if (override && override.length > 0) {
    return override;
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(homedir, "AppData", "Local");
    return path.join(localAppData, "ae-mcp-bridge");
  }
  return path.join(homedir, "Documents", "ae-mcp-bridge");
}

/**
 * The platform-specific candidate paths for the `aerender` executable, newest
 * After Effects version first, BEFORE filtering to the one that exists. Split
 * out from findAerender so the path construction can be unit tested without a
 * real Adobe install. `platform` and `env` are injectable.
 */
export function aerenderCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const years = ["2026", "2025", "2024", "2023", "2022", "2021"];
  const candidates: string[] = [];
  if (platform === "win32") {
    const pf = env.ProgramFiles || "C:\\Program Files";
    for (const y of years)
      candidates.push(
        path.join(pf, "Adobe", `Adobe After Effects ${y}`, "Support Files", "aerender.exe"),
      );
  } else {
    for (const y of years)
      candidates.push(path.join("/Applications", `Adobe After Effects ${y}`, "aerender"));
  }
  return candidates;
}

/**
 * Return at most the last `maxChars` characters of a string (used to tail a
 * render log). Pure; the file read stays in the caller.
 */
export function tail(s: string, maxChars: number = 4000): string {
  return s.length > maxChars ? s.slice(s.length - maxChars) : s;
}

/**
 * Build the ffmpeg argument list that transcodes any input audio/video file to
 * a 16-bit PCM WAV at `outputPath`, without forcing a sample rate or channel
 * count (ffmpeg keeps the source's own values). Split out from the actual
 * spawnSync call so the exact arguments can be unit tested without invoking a
 * real ffmpeg binary.
 *
 * `-protocol_whitelist file` restricts ffmpeg's input URL layer to plain local
 * files: `inputPath` reaches this function as a caller-supplied string, and
 * without the whitelist ffmpeg would otherwise honor it as `http://`,
 * `concat:`, `subfile:`, etc. if it happened to look like one, fetching a
 * network resource or reading an unintended local file instead of the
 * expected audio file. A normal absolute/relative path (including a Windows
 * drive letter) is unaffected: ffmpeg only treats a URL prefix as a protocol
 * scheme when it is longer than one character, so this never changes
 * behavior for real file paths, only closes off protocol confusion.
 */
export function buildFfmpegConvertArgs(inputPath: string, outputPath: string): string[] {
  return [
    "-y",
    "-protocol_whitelist",
    "file",
    "-i",
    inputPath,
    "-vn",
    "-acodec",
    "pcm_s16le",
    outputPath,
  ];
}

/** Smallest gap between result-file polls, in ms (the fast first checks). */
export const POLL_START_MS = 40;

/**
 * Compute the next result-poll delay with exponential backoff, capped. Starting
 * small (POLL_START_MS) makes quick commands return in tens of ms instead of
 * waiting a fixed interval, while long waits back off to `cap` so the loop never
 * busy-spins. This affects only how often the server CHECKS for a result; it does
 * not change what After Effects renders, so output quality is untouched.
 */
export function nextPollDelay(current: number, cap: number, factor: number = 1.5): number {
  const next = Math.ceil(current * factor);
  return Math.min(Math.max(next, 1), cap);
}

/**
 * Create a monotonic command-id generator. Each call to the returned function
 * yields a unique, strictly increasing id of the form `${now}-${seq}` so the
 * server can match the exact result for a command instead of guessing by
 * command name + freshness (which collides when the same command runs twice in
 * a row). `now` is injectable so tests can assert uniqueness without depending
 * on wall-clock timing.
 */
export function makeCommandIdFactory(now: () => number = () => Date.now()): () => string {
  let seq = 0;
  return () => {
    seq += 1;
    return `${now()}-${seq}`;
  };
}

// ---------------------------------------------------------------------------
// Bridge liveness: pickup acknowledgement, heartbeat and command expiry.
//
// Why: After Effects only runs the panel's scheduled poll when AE is IDLE. During
// a RAM preview, frame rendering, an autosave, an open dialog, or while the user
// is typing/dragging, no command is picked up at all. A fixed 7-8s wait therefore
// "failed" whenever AE was briefly busy, and the abandoned command then ran LATE
// (or was silently overwritten by a retry). The panel now:
//   - writes ae_mcp_ack.json the moment it picks a command up, and
//   - writes ae_mcp_heartbeat.json every couple of seconds while idle,
// and skips any command whose expiresAtMs has passed. The server waits up to the
// PICKUP timeout for the ack, then (once acked) up to the RUN timeout for the
// result, and on failure reports WHICH stage failed instead of a bare timeout.
// ---------------------------------------------------------------------------

/** Default time to wait for AE to pick a command up (AE busy but alive). */
export const DEFAULT_PICKUP_TIMEOUT_MS = 30000;
/** Minimum time a picked-up command is allowed to run before we give up. */
export const MIN_RUN_TIMEOUT_MS = 120000;

/** Read an optional positive integer (ms) from the environment, else fallback. */
export function envMs(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
}

/**
 * Work out the current deadline for a bridge wait. Before the panel acknowledges
 * the command we only wait `pickupTimeoutMs`; once it has picked the command up we
 * know AE is working on it, so we allow `runTimeoutMs` from the moment of pickup
 * (whichever deadline is later wins, so an ack can only ever extend the wait).
 */
export function bridgeWaitDeadline(
  startMs: number,
  pickupTimeoutMs: number,
  runTimeoutMs: number,
  ackSeenAtMs: number | null,
): number {
  const pickupDeadline = startMs + pickupTimeoutMs;
  if (ackSeenAtMs === null) return pickupDeadline;
  return Math.max(pickupDeadline, ackSeenAtMs + runTimeoutMs);
}

export interface BridgeHeartbeat {
  t?: number; // epoch ms of the panel's last idle poll (or the HTML panel's tick)
  autoRun?: boolean;
  bridgeVersion?: string | null;
  // Written only by the HTML (CEP) panel, which keeps ticking even while AE is
  // blocked, so it can say WHAT is blocking a command:
  host?: "cep";
  inFlight?: { commandId?: string; command?: string; since?: number } | null;
  lastError?: { commandId?: string; message?: string; t?: number } | null;
}

/**
 * Build a human-readable explanation of a bridge timeout from what the panel last
 * reported. `heartbeat` is the parsed heartbeat file (null if absent/unreadable);
 * `acked` says whether the panel ever picked THIS command up.
 */
export function describeBridgeTimeout(opts: {
  command?: string;
  commandId?: string;
  nowMs: number;
  waitedMs: number;
  acked: boolean;
  ackAtMs: number | null;
  heartbeat: BridgeHeartbeat | null;
}): { stage: string; error: string; hint: string } {
  const cmd = opts.command ? `'${opts.command}'` : "command";
  const secs = (ms: number) => `${Math.round(ms / 100) / 10}s`;

  if (opts.acked) {
    const ranFor = opts.ackAtMs !== null ? opts.nowMs - opts.ackAtMs : opts.waitedMs;
    return {
      stage: "running",
      error: `After Effects picked up ${cmd} but it has not finished after ${secs(ranFor)}.`,
      hint: "AE is still working on it (heavy comp, render or large project). It may still complete: check the project before retrying, and use a larger timeoutMs for heavy operations.",
    };
  }

  const hb = opts.heartbeat;
  if (!hb || typeof hb.t !== "number") {
    return {
      stage: "no-heartbeat",
      error: `After Effects never picked up ${cmd} (waited ${secs(opts.waitedMs)}), and the panel has never written a heartbeat.`,
      hint: "Either the MCP Bridge panel is not open, or an OLD panel build is loaded. Run `npm run install-bridge`, restart After Effects and open Window > mcp-bridge-auto.jsx.",
    };
  }

  const age = opts.nowMs - hb.t;

  if (hb.host === "cep") {
    if (age > 8000) {
      return {
        stage: "html-panel-closed",
        error: `After Effects never picked up ${cmd}: the MCP Bridge HTML panel has not checked in for ${secs(age)}.`,
        hint: "The MCP Bridge panel (Window > Extensions > MCP Bridge) is closed, or After Effects is not running / has crashed. Reopen it.",
      };
    }
    if (opts.commandId && hb.lastError && hb.lastError.commandId === opts.commandId) {
      return {
        stage: "ae-refused-dialog-open",
        error: hb.lastError.message || `After Effects refused to run ${cmd} (a dialog was probably open).`,
        hint: "A dialog is open in After Effects (Composition Settings, Save As, a warning...). AE may also show 'Cannot run a script while a modal dialog is waiting for response' - click OK, close the dialog, then retry.",
      };
    }
    if (opts.commandId && hb.inFlight && hb.inFlight.commandId === opts.commandId) {
      const waited = typeof hb.inFlight.since === "number" ? opts.nowMs - hb.inFlight.since : opts.waitedMs;
      return {
        stage: "waiting-on-ae",
        error: `The bridge handed ${cmd} to After Effects ${secs(waited)} ago, but AE has not started it.`,
        hint: "AE is blocked: most likely a dialog is open, or it is busy rendering / playing a RAM preview. Close the dialog or stop the preview; the command will be skipped if it starts too late.",
      };
    }
  }

  if (hb.autoRun === false) {
    return {
      stage: "auto-run-off",
      error: `After Effects never picked up ${cmd}: 'Auto-run commands' is switched OFF in the bridge panel.`,
      hint: "Tick 'Auto-run commands' in the MCP Bridge panel.",
    };
  }
  // The panel heartbeats every ~2s while idle, so anything older than ~5s means
  // AE has not been idle (or the panel is gone).
  if (age > 5000) {
    return {
      stage: "ae-busy-or-panel-closed",
      error: `After Effects never picked up ${cmd} (waited ${secs(opts.waitedMs)}). The panel's last idle poll was ${secs(age)} ago, so AE has not been idle since.`,
      hint: "AE is busy (RAM preview playing, rendering, autosaving, a dialog open, or a field being edited) or the panel was closed. The command has expired and will NOT run late. Free up AE (stop preview, close dialogs) and retry.",
    };
  }
  return {
    stage: "not-picked-up",
    error: `After Effects never picked up ${cmd} (waited ${secs(opts.waitedMs)}) although the panel polled ${secs(age)} ago.`,
    hint: "The panel is alive but did not read the command. Check the bridge folder is the same on both sides (AE_MCP_BRIDGE_DIR) and look at the panel's Command Log for errors.",
  };
}
