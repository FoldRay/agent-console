export class ServiceError extends Error {
  readonly exitCode: number; readonly details: unknown;
  constructor(code: string, exitCode = 6, details?: unknown) { super(code); this.exitCode = exitCode; this.details = details; }
}
