export interface RemoteTerminalHandle {
  capture?(options?: { stripAnsi?: boolean }): Promise<{ lines?: readonly string[] }>;
  kill?(): Promise<void>;
}

async function beforeDeadline<T>(request: Promise<T>, deadline: number): Promise<T | undefined> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    void request.catch(() => {});
    return undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((finish) => {
    timer = setTimeout(() => finish(undefined), remaining);
  });
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// The command may already have taken effect. Retry reads on the same terminal,
// never the command, and keep cleanup within the original confirmation budget.
export async function waitForTerminalResult<T>(
  terminal: RemoteTerminalHandle,
  options: {
    timeoutMs: number;
    intervalMs: number;
    unsupported: string;
    read(lines: readonly string[]): T | undefined;
    unconfirmed(lines: readonly string[], captureError: string): string;
  },
): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  let lastLines: readonly string[] = [];
  let captureError = "";
  try {
    if (!terminal.capture) throw new Error(options.unsupported);
    while (Date.now() < deadline) {
      let captured;
      try {
        captured = await beforeDeadline(terminal.capture({ stripAnsi: true }), deadline);
        if (!captured) break;
      } catch (error) {
        captureError = error instanceof Error ? error.message : String(error);
        if (/not found|unknown terminal/i.test(captureError)) break;
      }
      if (captured) {
        captureError = "";
        lastLines = captured.lines ?? [];
        const result = options.read(lastLines);
        if (result !== undefined) return result;
      }
      if (Date.now() + options.intervalMs > deadline) break;
      await new Promise<void>((finish) => setTimeout(finish, options.intervalMs));
    }
    throw new Error(options.unconfirmed(lastLines, captureError));
  } finally {
    if (terminal.kill) {
      try {
        await beforeDeadline(terminal.kill(), Math.min(deadline, Date.now() + 1000));
      } catch {
        // A disconnected terminal cannot invalidate an acknowledgement already read.
      }
    }
  }
}
