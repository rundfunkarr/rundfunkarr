import {
  MessageChannel,
  type MessagePort,
  Worker,
  receiveMessageOnPort,
} from "node:worker_threads";
import { createLogger } from "@/lib/logger";

const log = createLogger("Rulesets");

const MAX_PATTERN_LENGTH = 4_096;
const MAX_INPUT_LENGTH = 65_536;
const MAX_COOLDOWNS = 128;

/** Time and queue bounds of the regex worker; slow hosts can raise them through the environment. */
export interface RegexLimits {
  executionMs: number;
  queueWaitMs: number;
  maxPending: number;
  cooldownMs: number;
}

export const DEFAULT_REGEX_LIMITS: Readonly<RegexLimits> = {
  executionMs: 100,
  queueWaitMs: 2_000,
  maxPending: 64,
  cooldownMs: 60_000,
};

const LIMIT_VARIABLES: Record<keyof RegexLimits, [variable: string, min: number, max: number]> = {
  executionMs: ["RULESET_REGEX_TIMEOUT_MS", 10, 10_000],
  queueWaitMs: ["RULESET_REGEX_QUEUE_WAIT_MS", 100, 60_000],
  maxPending: ["RULESET_REGEX_MAX_PENDING", 1, 1_024],
  cooldownMs: ["RULESET_REGEX_COOLDOWN_MS", 0, 600_000],
};

/** Reads optional overrides; values outside the allowed range keep the default and log a warning. */
export function regexLimitsFromEnv(
  env: Record<string, string | undefined> = process.env
): RegexLimits {
  const limits: RegexLimits = { ...DEFAULT_REGEX_LIMITS };
  for (const [key, [variable, min, max]] of Object.entries(LIMIT_VARIABLES) as [
    keyof RegexLimits,
    [string, number, number],
  ][]) {
    const raw = env[variable]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    if (Number.isInteger(value) && value >= min && value <= max) limits[key] = value;
    else log.warn(`${variable}=${raw} ignored; allowed: integer from ${min} to ${max}`);
  }
  return limits;
}

type Mode = "test" | "first" | "last";
type Results = { test: boolean; first: string | null; last: string | null };
type Result = Results[Mode];
type ErrorCode = "timeout" | "busy" | "too-large" | "unavailable";

export class RulesetRegexError extends Error {
  constructor(public readonly code: ErrorCode) {
    const messages: Record<ErrorCode, string> = {
      timeout: "Ein regulärer Ausdruck benötigt zu viel Zeit. Bitte vereinfache die Regel.",
      busy: "Die Regelauswertung ist ausgelastet. Bitte versuche es gleich erneut.",
      "too-large": "Der reguläre Ausdruck oder der auszuwertende Text ist zu lang.",
      unavailable: "Die Regelauswertung ist derzeit nicht verfügbar. Bitte versuche es erneut.",
    };
    super(messages[code]);
    this.name = "RulesetRegexError";
  }
}

// The shared executor can outlive this module's class identity during a dev reload.
export function isRulesetRegexError(error: unknown): error is RulesetRegexError {
  return (
    error instanceof Error &&
    error.name === "RulesetRegexError" &&
    "code" in error &&
    ["timeout", "busy", "too-large", "unavailable"].includes(String(error.code))
  );
}

// A self-contained source keeps this worker usable in Next's standalone build.
// Patterns and input are always message data, never interpolated into executable code.
const WORKER_SOURCE = `
const { workerData } = require("node:worker_threads");
const port = workerData.port;
port.on("message", ({ id, mode, pattern, value }) => {
  const started = performance.now();
  try {
    const regex = new RegExp(pattern);
    let result;
    if (mode === "test") {
      result = regex.test(value);
    } else {
      const match = regex.exec(value);
      result = mode === "first"
        ? (match && match.length > 1 ? match[1] ?? null : null)
        : (match ? match[match.length - 1] ?? "" : null);
    }
    port.postMessage({ id, result, ms: performance.now() - started });
  } catch (error) {
    if (error instanceof SyntaxError) {
      port.postMessage({ id, result: mode === "test" ? false : null });
    } else {
      port.postMessage({ id, failed: true });
    }
  }
});
port.postMessage({ ready: true });
`;

interface Job {
  id: number;
  mode: Mode;
  pattern: string;
  value: string;
  resolve: (result: Result) => void;
  reject: (error: RulesetRegexError) => void;
  timer?: ReturnType<typeof setTimeout>;
}

type Reply = { ready?: boolean; id?: number; result?: Result; failed?: boolean; ms?: number };

/** Serial execution bounds CPU use; queue and input limits bound retained data. */
export class RulesetRegexExecutor {
  constructor(private readonly limits: Readonly<RegexLimits> = DEFAULT_REGEX_LIMITS) {}

  private worker?: Worker;
  private port?: MessagePort;
  private ready = false;
  private startupTimer?: ReturnType<typeof setTimeout>;
  private stopping?: Promise<void>;
  private closed = false;
  private nextId = 0;
  private active?: Job;
  private queue: Job[] = [];
  private cooldowns = new Map<string, number>();

  evaluate<M extends Mode>(mode: M, pattern: string, value: string): Promise<Results[M]> {
    if (this.closed) return Promise.reject(new RulesetRegexError("unavailable"));
    if (pattern.length > MAX_PATTERN_LENGTH || value.length > MAX_INPUT_LENGTH)
      return Promise.reject(new RulesetRegexError("too-large"));
    if (this.isCoolingDown(pattern)) return Promise.reject(new RulesetRegexError("timeout"));
    if (this.queue.length + Number(Boolean(this.active)) >= this.limits.maxPending)
      return Promise.reject(new RulesetRegexError("busy"));

    return new Promise<Results[M]>((resolve, reject) => {
      const job: Job = {
        id: ++this.nextId,
        mode,
        pattern,
        value,
        resolve: (result) => resolve(result as Results[M]),
        reject,
      };
      job.timer = setTimeout(() => {
        this.queue = this.queue.filter((pending) => pending !== job);
        reject(new RulesetRegexError("busy"));
      }, this.limits.queueWaitMs);
      this.queue.push(job);
      this.drain();
    });
  }

  private isCoolingDown(pattern: string): boolean {
    const until = this.cooldowns.get(pattern);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.cooldowns.delete(pattern);
    return false;
  }

  private start(): void {
    try {
      // Replies use their own port so an expired timer can still collect one that already arrived.
      const { port1: port, port2 } = new MessageChannel();
      const worker = new Worker(WORKER_SOURCE, {
        eval: true,
        workerData: { port: port2 },
        transferList: [port2],
        execArgv: [],
        env: {},
        resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 4 },
      });
      this.worker = worker;
      this.port = port;
      this.startupTimer = setTimeout(() => this.stop("unavailable"), this.limits.queueWaitMs);
      port.on("message", (message: Reply) => {
        if (this.port === port) this.receive(message);
      });
      worker.on("error", () => {
        if (this.worker === worker) this.stop("unavailable");
      });
      worker.on("exit", () => {
        if (this.worker === worker) this.stop("unavailable");
      });
    } catch {
      this.stop("unavailable");
    }
  }

  private receive(message: Reply): void {
    if (message.ready) {
      clearTimeout(this.startupTimer);
      this.ready = true;
      this.drain();
      return;
    }
    const job = this.active;
    if (!job || message.id !== job.id) return;
    if (message.failed) {
      this.stop("unavailable");
      return;
    }
    clearTimeout(job.timer);
    this.active = undefined;
    // A blocked main thread may delay the reply, but the expression itself must stay within the limit.
    if ((message.ms ?? 0) > this.limits.executionMs) {
      this.coolDown(job.pattern);
      job.reject(new RulesetRegexError("timeout"));
    } else {
      job.resolve(message.result as Result);
    }
    this.drain();
  }

  private coolDown(pattern: string): void {
    this.cooldowns.set(pattern, Date.now() + this.limits.cooldownMs);
    if (this.cooldowns.size > MAX_COOLDOWNS)
      this.cooldowns.delete(this.cooldowns.keys().next().value!);
  }

  private drain(): void {
    if (this.closed || this.stopping || this.active) return;
    if (!this.queue.length) {
      this.worker?.unref();
      this.port?.unref();
      return;
    }
    if (!this.worker) {
      this.start();
      return;
    }
    if (!this.ready) return;
    const job = this.queue.shift()!;
    clearTimeout(job.timer);
    // An earlier job may have timed out with this same pattern while it was queued.
    if (this.isCoolingDown(job.pattern)) {
      job.reject(new RulesetRegexError("timeout"));
      this.drain();
      return;
    }
    this.active = job;
    this.worker.ref();
    const port = this.port!;
    port.ref();
    job.timer = setTimeout(() => {
      // A blocked main thread can run this timer before it dispatches a reply that already arrived.
      const reply = receiveMessageOnPort(port);
      if (reply) this.receive(reply.message);
      if (this.active === job) this.stop("timeout");
    }, this.limits.executionMs);
    try {
      port.postMessage({
        id: job.id,
        mode: job.mode,
        pattern: job.pattern,
        value: job.value,
      });
    } catch {
      this.stop("unavailable");
    }
  }

  private stop(code: ErrorCode): void {
    const worker = this.worker;
    this.worker = undefined;
    this.port?.close();
    this.port = undefined;
    this.ready = false;
    clearTimeout(this.startupTimer);
    if (this.active) {
      const job = this.active;
      this.active = undefined;
      clearTimeout(job.timer);
      if (code === "timeout") this.coolDown(job.pattern);
      job.reject(new RulesetRegexError(code));
    }
    if (code !== "timeout") {
      for (const job of this.queue) {
        clearTimeout(job.timer);
        job.reject(new RulesetRegexError(code));
      }
      this.queue = [];
    }
    if (worker) {
      // Do not start a replacement until the runaway worker has actually exited.
      this.stopping = worker.terminate().then(
        () => undefined,
        () => undefined
      );
      void this.stopping.then(() => {
        this.stopping = undefined;
        this.drain();
      });
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stop("unavailable");
    await this.stopping;
  }
}

// Share one worker across routes and development reloads instead of one per request.
const globalForRegex = globalThis as typeof globalThis & { rulesetRegex?: RulesetRegexExecutor };
const executor = (globalForRegex.rulesetRegex ??= new RulesetRegexExecutor(regexLimitsFromEnv()));
export const runRulesetRegex = <M extends Mode>(mode: M, pattern: string, value: string) =>
  executor.evaluate(mode, pattern, value);
