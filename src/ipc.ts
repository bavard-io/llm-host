// llm-host/1 IPC framing (spec 004 T023).

export interface IpcRequest {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
}

export type IpcSend = (message: Record<string, unknown>) => void;
export type IpcHandler = (method: string, params: Record<string, unknown>) => Promise<unknown>;

export class IpcServer {
  private readonly send: IpcSend;
  private readonly handler: IpcHandler;

  constructor(send: IpcSend, handler: IpcHandler) {
    this.send = send;
    this.handler = handler;
  }

  async handle(message: unknown, send: IpcSend = this.send): Promise<void> {
    if (typeof message !== "object" || message === null) return;
    const request = message as IpcRequest;
    if (typeof request.method !== "string" || request.id === undefined) return;
    try {
      const result = await this.handler(request.method, request.params ?? {});
      send({ id: request.id, ok: true, result: result ?? null });
    } catch (error) {
      const e = error as { code?: unknown; message?: unknown; hint?: unknown };
      send({
        id: request.id,
        ok: false,
        error: {
          code: typeof e.code === "string" ? e.code : "INTERNAL",
          message: typeof e.message === "string" ? e.message : String(error),
          ...(typeof e.hint === "string" ? { hint: e.hint } : {}),
        },
      });
    }
  }

  event(event: string, params: Record<string, unknown>): void {
    this.send({ event, params });
  }
}

export function typedError(code: string, message: string, hint?: string): Error & { code: string; hint?: string } {
  const error = new Error(message) as Error & { code: string; hint?: string };
  error.code = code;
  if (hint !== undefined) error.hint = hint;
  return error;
}
