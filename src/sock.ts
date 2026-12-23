// llm-host/2 unix socket transport (spec 009 T016): newline-delimited JSON over a unix domain socket,
// used when CAUSERIE_LLM_HOST_SOCK is set. One client at a time; events emitted while no client is
// connected are buffered (heartbeat noise excluded) and replayed on the next connect.
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";

export interface SocketTransportOptions {
  path: string;
  onMessage: (message: unknown, conn: Socket) => void;
  onIdleTimeout: () => void;
  graceMs: number;
  bufferLimit?: number;
}

export class SocketTransport {
  private readonly path: string;
  private readonly onMessage: (message: unknown, conn: Socket) => void;
  private readonly onIdleTimeout: () => void;
  private readonly graceMs: number;
  private readonly bufferLimit: number;
  private server: Server | null = null;
  private client: Socket | null = null;
  private candidate: Socket | null = null;
  private candidateTimer: ReturnType<typeof setTimeout> | null = null;
  private everConnected = false;
  private buffer: string[] = [];
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(options: SocketTransportOptions) {
    this.path = options.path;
    this.onMessage = options.onMessage;
    this.onIdleTimeout = options.onIdleTimeout;
    this.graceMs = options.graceMs;
    this.bufferLimit = options.bufferLimit ?? 256;
  }

  private pidFileAlive(): boolean {
    try {
      const pid = Number(readFileSync(this.pidFile(), "utf8").trim());
      if (!Number.isInteger(pid) || pid <= 0) return false;
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  private static async accepting(path: string): Promise<boolean> {
    return new Promise((resolve) => {
      const conn = createConnection(path);
      let settled = false;
      const done = (value: boolean) => {
        if (settled) return;
        settled = true;
        conn.destroy();
        resolve(value);
      };
      const timer = setTimeout(() => done(false), 150);
      timer.unref();
      conn.once("connect", () => {
        clearTimeout(timer);
        done(true);
      });
      conn.once("error", () => {
        clearTimeout(timer);
        done(false);
      });
    });
  }

  async listen(): Promise<void> {
    if (existsSync(this.path)) {
      // A live engine owns this path. Never unlink it: doing so would orphan the engine and strand
      // the model/generation it is still serving. A bare connect probe is safe because the server
      // does not adopt a connection until it sends a valid JSON handshake line.
      if (await SocketTransport.accepting(this.path) || this.pidFileAlive()) {
        throw new Error(`another llm-host engine already listens on ${this.path}`);
      }
      try {
        unlinkSync(this.path);
      } catch {
        // Another process may have cleaned it; listen() below reports any real conflict.
      }
    }
    return new Promise((resolveListen, reject) => {
      const server = createServer((conn) => this.accept(conn));
      server.once("error", reject);
      server.listen(this.path, () => {
        try {
          chmodSync(this.path, 0o600);
        } catch {
          // Best effort; the runtime directory is already user-private.
        }
        writeFileSync(this.pidFile(), `${process.pid}\n`, { mode: 0o600 });
        this.server = server;
        resolveListen();
      });
    });
  }

  pidFile(): string {
    return `${this.path}.pid`;
  }

  private accept(conn: Socket): void {
    if (this.client !== null || this.candidate !== null || this.closed) {
      conn.destroy();
      return;
    }
    // The connection is only a candidate until its first valid JSON object arrives. This keeps a
    // bare liveness probe from consuming the single client slot or draining the replay buffer.
    this.candidate = conn;
    this.candidateTimer = setTimeout(() => {
      if (this.candidate === conn) {
        this.candidate = null;
        conn.destroy();
      }
    }, 1000);
    this.candidateTimer.unref();
    conn.setEncoding("utf8");
    let pending = "";
    conn.on("data", (chunk: string) => {
      pending += chunk;
      for (;;) {
        const newline = pending.indexOf("\n");
        if (newline < 0) break;
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (line.length === 0) continue;
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          continue; // malformed lines are dropped; the framing stays aligned on newlines
        }
        if (typeof message !== "object" || message === null) continue;
        if (this.client !== conn) {
          if (this.candidate !== conn) continue;
          this.client = conn;
          this.candidate = null;
          if (this.candidateTimer !== null) {
            clearTimeout(this.candidateTimer);
            this.candidateTimer = null;
          }
          this.everConnected = true;
          this.cancelGrace();
          if ((message as { ack?: unknown }).ack === true) conn.write("{\"handshake\":\"ok\"}\n");
          // Replay buffered events only after the client proves it is a protocol peer.
          const replay = this.buffer;
          this.buffer = [];
          for (const replayLine of replay) conn.write(replayLine);
        }
        if ((message as { handshake?: unknown }).handshake === true) continue;
        this.onMessage(message, conn);
      }
    });
    conn.on("error", () => undefined);
    conn.on("close", () => {
      if (this.candidate === conn) {
        this.candidate = null;
        if (this.candidateTimer !== null) {
          clearTimeout(this.candidateTimer);
          this.candidateTimer = null;
        }
      }
      if (this.client !== conn) return;
      this.client = null;
      this.startGrace();
    });
  }

  sendTo(conn: Socket, message: Record<string, unknown>): void {
    if (this.closed || conn.destroyed || !conn.writable) return;
    conn.write(`${JSON.stringify(message)}\n`);
  }

  send(message: Record<string, unknown>): void {
    if (this.closed) return;
    const line = `${JSON.stringify(message)}\n`;
    if (this.client !== null) {
      this.client.write(line);
      return;
    }
    const event = typeof message.event === "string" ? message.event : null;
    if (event === null || event === "heartbeat") return; // responses and heartbeat noise are never buffered
    this.buffer.push(line);
    if (this.buffer.length > this.bufferLimit) this.buffer.splice(0, this.buffer.length - this.bufferLimit);
  }

  private cancelGrace(): void {
    if (this.graceTimer !== null) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
  }

  private startGrace(): void {
    if (!this.everConnected || this.closed || this.graceTimer !== null) return;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      if (this.client === null) this.onIdleTimeout();
    }, this.graceMs);
    this.graceTimer.unref();
  }

  cleanupFiles(): void {
    for (const file of [this.path, this.pidFile()]) {
      try {
        if (existsSync(file)) unlinkSync(file);
      } catch {
        // Best effort on exit.
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelGrace();
    this.candidate?.destroy();
    this.candidate = null;
    this.client?.destroy();
    this.client = null;
    this.server?.close();
    this.server = null;
    this.cleanupFiles();
  }
}
