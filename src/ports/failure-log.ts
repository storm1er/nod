import { AsyncLocalStorage } from 'node:async_hooks';

export type FailureLogSink = (
  event: string,
  error: unknown,
  context?: Record<string, unknown>,
) => void;

const failures = new AsyncLocalStorage<FailureLogSink>();

export function withFailureLog<T>(sink: FailureLogSink, run: () => T): T {
  return failures.run(sink, run);
}

function field(value: unknown) {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).slice(0, 64)
    : undefined;
}

function httpStatus(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

const errorCode = /^[A-Z0-9_]{1,64}$/;
const errorName = /^[A-Za-z0-9_]{1,64}$/;

export function boundedNetworkFailure(error: unknown, timedOut = false) {
  const object = (error ?? {}) as { name?: unknown; code?: unknown; cause?: unknown };
  const cause = (object.cause ?? {}) as { code?: unknown };
  const rawName =
    typeof object.name === 'string' && errorName.test(object.name) ? object.name : 'Error';
  const rawCode =
    typeof object.code === 'string' && errorCode.test(object.code)
      ? object.code
      : typeof cause.code === 'string' && errorCode.test(cause.code)
        ? cause.code
        : undefined;
  const reason =
    timedOut || rawName === 'TimeoutError'
      ? 'timeout'
      : error instanceof SyntaxError
        ? 'invalid_json'
        : 'network';
  const name = reason === 'timeout' ? 'TimeoutError' : rawName;
  return {
    error: { name, ...(rawCode ? { code: rawCode } : {}) },
    context: { reason, ...(rawCode ? { code: rawCode } : {}) },
  };
}

export function logFailure(event: string, error: unknown, context?: Record<string, unknown>) {
  try {
    void Promise.resolve(failures.getStore()?.(event, error, context)).catch(() => {});
  } catch {}
  const { name, code, statusCode, status } = (error ?? {}) as Record<string, unknown>;
  console.error(
    JSON.stringify({
      event,
      name: field(name),
      code: field(code),
      statusCode: field(statusCode),
      status: httpStatus(status),
    }),
  );
}

const repeats = new Map<string, { at: number; count: number }>();

export function logRepeatedFailure(
  event: string,
  key: string,
  error: unknown,
  context?: Record<string, unknown>,
) {
  const id = `${event}:${key}`.slice(0, 300);
  const seen = repeats.get(id);
  if (seen && Date.now() - seen.at < 600_000) {
    seen.count += 1;
    return;
  }
  repeats.delete(id);
  repeats.set(id, { at: Date.now(), count: 0 });
  if (repeats.size > 200) repeats.delete(repeats.keys().next().value!);
  logFailure(event, error, { ...context, count: (seen?.count ?? 0) + 1 });
}
