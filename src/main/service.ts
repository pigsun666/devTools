export interface Service {
  readonly disconnected?: AbortSignal;
  run(action: string, input: Record<string, unknown>, signal: AbortSignal, readOnly: boolean, scriptDestination?: string): Promise<unknown>;
  close(): Promise<void>;
  exportTable?(
    input: Record<string, unknown>, signal: AbortSignal,
    write: (rows: (string | null)[][], typeIds: number[]) => Promise<void>,
  ): Promise<void>;
}
