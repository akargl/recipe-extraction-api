import { execFile } from "node:child_process";

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs: number;
  maxBuffer?: number;
  signal?: AbortSignal;
}

/**
 * Runs a binary directly via execFile (no shell interpolation) with timeout and cancellation enforcement.
 */
export function runCommand(
  binary: string,
  args: readonly string[],
  options: ExecOptions,
): Promise<ExecResult> {
  if (options.signal?.aborted) {
    return Promise.reject(
      options.signal.reason instanceof Error
        ? options.signal.reason
        : new DOMException("The operation was aborted.", "AbortError"),
    );
  }

  return new Promise((resolve, reject) => {
    execFile(
      binary,
      [...args],
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer ?? 20 * 1024 * 1024,
        encoding: "utf8",
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout, stderr, exitCode: 0 });
          return;
        }

        const errWithCode = error as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: NodeJS.Signals | null;
          code?: string | number;
        };

        if (options.signal?.aborted || errWithCode.code === "ABORT_ERR" || error.name === "AbortError") {
          reject(
            options.signal?.reason instanceof Error
              ? options.signal.reason
              : new DOMException("The operation was aborted.", "AbortError"),
          );
          return;
        }

        if (errWithCode.code === "ENOENT") {
          reject(new Error(`Required executable not found on PATH: "${binary}"`));
          return;
        }

        if (errWithCode.killed) {
          reject(
            new Error(
              `Command "${binary}" timed out after ${options.timeoutMs}ms${stderr ? `: ${stderr.trim().slice(0, 300)}` : ""}`,
            ),
          );
          return;
        }

        const exitCode = typeof errWithCode.code === "number" ? errWithCode.code : 1;
        resolve({ stdout: stdout ?? "", stderr: stderr ?? error.message, exitCode });
      },
    );
  });
}
