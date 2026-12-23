export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export type LogFields = Record<string, unknown>;
export type LogFn = (message: string, fields?: LogFields) => void;

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const REDACTED = "[redacted]";

export function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (/token(s)?$/.test(lower)) return !lower.endsWith("tokens");
  return (
    lower.includes("secret") ||
    lower.includes("password") ||
    lower.includes("passwd") ||
    lower === "authorization" ||
    lower === "cookie" ||
    lower === "set-cookie" ||
    lower === "api_key" ||
    lower === "apikey"
  );
}

function redactText(text: string, secrets: string[]): string {
  let result = text;
  for (const secret of secrets) {
    result = result.split(secret).join(REDACTED);
  }
  result = result.replace(/(access_token=)[^&\s"']+/gi, `$1${REDACTED}`);
  result = result.replace(/(authorization\s*:\s*bearer\s+)\S+/gi, `$1${REDACTED}`);
  return result;
}

function redactValue(value: unknown, secrets: string[], seen: WeakSet<object>): unknown {
  if (typeof value === "string") return redactText(value, secrets);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message, secrets),
      stack: value.stack ? redactText(value.stack, secrets) : undefined,
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, secrets, seen));
  }

  const output: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    output[key] = isSensitiveKey(key) ? REDACTED : redactValue(inner, secrets, seen);
  }
  return output;
}

export type LoggerOptions = {
  level?: LogLevel;
  secrets?: string[];
  base?: LogFields;
  write?: (line: string, level: LogLevel) => void;
  now?: () => Date;
};

function defaultWrite(line: string, level: LogLevel): void {
  const stream = level === "warn" || level === "error" ? process.stderr : process.stdout;
  stream.write(`${line}\n`);
}

export class Logger {
  private readonly level: LogLevel;
  private readonly secrets: string[];
  private readonly base: LogFields;
  private readonly write: (line: string, level: LogLevel) => void;
  private readonly now: () => Date;

  constructor(options: LoggerOptions = {}) {
    this.level = options.level ?? "info";
    this.secrets = [...(options.secrets ?? [])]
      .filter((secret) => secret.length > 0)
      .sort((a, b) => b.length - a.length);
    this.base = options.base ?? {};
    this.write = options.write ?? defaultWrite;
    this.now = options.now ?? (() => new Date());
  }

  debug(message: string, fields?: LogFields): void {
    this.emit("debug", message, fields);
  }

  info(message: string, fields?: LogFields): void {
    this.emit("info", message, fields);
  }

  warn(message: string, fields?: LogFields): void {
    this.emit("warn", message, fields);
  }

  error(message: string, fields?: LogFields): void {
    this.emit("error", message, fields);
  }

  child(fields: LogFields): Logger {
    return new Logger({
      level: this.level,
      secrets: this.secrets,
      base: { ...this.base, ...fields },
      write: this.write,
      now: this.now,
    });
  }

  private emit(level: LogLevel, message: string, fields?: LogFields): void {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.level]) return;
    const merged = { ...this.base, ...fields };
    const redactedFields = redactValue(merged, this.secrets, new WeakSet<object>()) as LogFields;
    const safeFields: LogFields = {};
    for (const [key, value] of Object.entries(redactedFields)) {
      if (key === "ts" || key === "level" || key === "msg") continue;
      safeFields[key] = value;
    }
    const record = {
      ts: this.now().toISOString(),
      level,
      msg: redactText(message, this.secrets),
      ...safeFields,
    };
    this.write(JSON.stringify(record), level);
  }
}

export function createLogger(options: LoggerOptions = {}): Logger {
  return new Logger(options);
}
