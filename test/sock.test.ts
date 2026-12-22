// llm-host/2 socket transport tests (spec 009 T016): framing, reconnect, event buffering, grace, pid file.
// No native addon or GGUF model is involved; the transport is exercised with a plain IpcServer echo handler.
import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { IpcServer } from "../src/ipc.ts";
import { SocketTransport } from "../src/sock.ts";

interface Fixture {
  dir: string;
  path: string;
  transport: SocketTransport;
  ipc: IpcServer;
  readonly idleTimeouts: number;
}

function fixture(graceMs = 300): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "llm-host-sock-"));
  const path = join(dir, "llm-host.sock");
  const state = { idleTimeouts: 0 };
  const transport = new SocketTransport({
    path,
    graceMs,
    onMessage: (message, conn) => void ipc.handle(message, (reply) => transport.sendTo(conn, reply)),
    onIdleTimeout: () => {
      state.idleTimeouts += 1;
    },
  });
  const ipc = new IpcServer(
    (message) => transport.send(message),
    async (method, params) => {
      if (method === "echo") return params;
      if (method === "emit") {
        ipc.event("test.event", params);
        return null;
      }
      throw Object.assign(new Error(`unknown method: ${method}`), { code: "INTERNAL" });
    },
  );
  return {
    dir,
    path,
    transport,
    ipc,
    get idleTimeouts() {
      return state.idleTimeouts;
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class Client {
  lines: unknown[] = [];
  private waiters: Array<() => void> = [];
  private readonly socket;
  private readonly done: Promise<void>;

  constructor(path: string) {
    this.socket = connect(path);
    let pending = "";
    this.socket.setEncoding("utf8");
    this.socket.on("data", (chunk: string) => {
      pending += chunk;
      for (;;) {
        const newline = pending.indexOf("\n");
        if (newline < 0) break;
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line.trim().length === 0) continue;
        this.lines.push(JSON.parse(line));
        for (const wake of this.waiters.splice(0)) wake();
      }
    });
    this.done = new Promise((resolve, reject) => {
      this.socket.once("connect", () => {
        this.socket.write("{\"handshake\":true}\n");
        resolve();
      });
      this.socket.once("error", reject);
    });
    // Refused connections reject done; tests that never await ready() must not trip unhandled rejection.
    this.done.catch(() => undefined);
    this.socket.on("error", () => undefined);
  }

  ready(): Promise<void> {
    return this.done;
  }

  send(message: unknown): void {
    this.socket.write(`${JSON.stringify(message)}\n`);
  }

  async waitFor(predicate: (line: never) => boolean, timeoutMs = 2000): Promise<unknown> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const found = this.lines.find((line) => predicate(line as never));
      if (found !== undefined) return found;
      if (Date.now() > end) throw new Error(`timed out; lines: ${JSON.stringify(this.lines)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 50);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.socket.once("close", resolve);
      this.socket.end();
    });
  }
}

test("request/response roundtrip uses newline-delimited JSON with {id,ok,result}", async () => {
  const { dir, path, transport } = fixture();
  await transport.listen();
  const client = new Client(path);
  await client.ready();
  client.send({ id: 1, method: "echo", params: { hello: "world" } });
  const reply = (await client.waitFor((line: { id?: number }) => line.id === 1)) as { id: number; ok: boolean; result: unknown };
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.result, { hello: "world" });
  await client.close();
  transport.close();
  rmSync(dir, { recursive: true, force: true });
});

test("events emitted with no client are buffered and replayed on connect; heartbeat is not", async () => {
  const { dir, path, transport, ipc } = fixture();
  await transport.listen();
  ipc.event("test.event", { n: 1 });
  ipc.event("heartbeat", { state: "ready", busy: false });
  ipc.event("test.event", { n: 2 });
  const client = new Client(path);
  await client.ready();
  await client.waitFor((line: { event?: string; params?: { n?: number } }) => line.event === "test.event" && line.params?.n === 2);
  const events = client.lines.filter((line) => (line as { event?: string }).event !== undefined) as Array<{ event: string; params: { n: number } }>;
  assert.deepEqual(events.map((e) => [e.event, e.params.n]), [
    ["test.event", 1],
    ["test.event", 2],
  ]);
  await client.close();
  transport.close();
  rmSync(dir, { recursive: true, force: true });
});

test("responses to requests are never buffered while disconnected", async () => {
  const { dir, path, transport } = fixture();
  await transport.listen();
  transport.send({ id: 99, ok: true, result: null });
  const client = new Client(path);
  await client.ready();
  await delay(150);
  assert.equal(client.lines.length, 0);
  await client.close();
  transport.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a second simultaneous client is refused while one is connected", async () => {
  const { dir, path, transport } = fixture();
  await transport.listen();
  const first = new Client(path);
  await first.ready();
  const second = new Client(path);
  await delay(150);
  first.send({ id: 1, method: "echo", params: {} });
  await first.waitFor((line: { id?: number }) => line.id === 1);
  assert.equal(second.lines.length, 0);
  await first.close();
  transport.close();
  rmSync(dir, { recursive: true, force: true });
});

test("no idle timeout before the first client connects", async () => {
  const fx = fixture(100);
  await fx.transport.listen();
  await delay(250);
  assert.equal(fx.idleTimeouts, 0);
  fx.transport.close();
  rmSync(fx.dir, { recursive: true, force: true });
});

test("idle timeout fires after the grace period once a client has connected and left", async () => {
  const fx = fixture(150);
  await fx.transport.listen();
  const client = new Client(fx.path);
  await client.ready();
  await client.close();
  await delay(400);
  assert.equal(fx.idleTimeouts, 1);
  fx.transport.close();
  rmSync(fx.dir, { recursive: true, force: true });
});

test("reconnect within the grace period cancels the idle timeout", async () => {
  const fx = fixture(250);
  await fx.transport.listen();
  const first = new Client(fx.path);
  await first.ready();
  await first.close();
  await delay(100);
  const second = new Client(fx.path);
  await second.ready();
  second.send({ id: 7, method: "echo", params: { again: true } });
  const reply = (await second.waitFor((line: { id?: number }) => line.id === 7)) as { ok: boolean };
  assert.equal(reply.ok, true);
  await delay(300);
  assert.equal(fx.idleTimeouts, 0);
  await second.close();
  fx.transport.close();
  rmSync(fx.dir, { recursive: true, force: true });
});


test("an ack-requesting handshake receives an acknowledgement only when adopted", async () => {
  const { dir, path, transport } = fixture();
  await transport.listen();
  const client = new Client(path);
  await client.ready();
  const second = connect(path);
  second.on("error", () => undefined);
  await new Promise<void>((resolve) => second.once("connect", resolve));
  second.write("{\"handshake\":true,\"ack\":true}\n");
  await delay(150);
  assert.equal(second.destroyed, true);
  await client.close();
  await delay(100);
  const adopted = connect(path);
  adopted.on("error", () => undefined);
  const lines: unknown[] = [];
  let pending = "";
  adopted.setEncoding("utf8");
  adopted.on("data", (chunk: string) => {
    pending += chunk;
    for (;;) {
      const newline = pending.indexOf("\n");
      if (newline < 0) break;
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      if (line) lines.push(JSON.parse(line));
    }
  });
  await new Promise<void>((resolve) => adopted.once("connect", resolve));
  adopted.write("{\"handshake\":true,\"ack\":true}\n");
  const deadline = Date.now() + 1000;
  while (!lines.some((line) => (line as { handshake?: unknown }).handshake === "ok") && Date.now() < deadline) await delay(20);
  assert.equal(lines.some((line) => (line as { handshake?: unknown }).handshake === "ok"), true);
  adopted.destroy();
  transport.close();
  rmSync(dir, { recursive: true, force: true });
});

test("pid file exists while running and socket and pid files are removed on close", async () => {
  const fx = fixture();
  await fx.transport.listen();
  const pid = readFileSync(`${fx.path}.pid`, "utf8").trim();
  assert.equal(pid, String(process.pid));
  assert.equal(existsSync(fx.path), true);
  fx.transport.close();
  assert.equal(existsSync(fx.path), false);
  assert.equal(existsSync(`${fx.path}.pid`), false);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("event buffer is bounded and keeps the newest events", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llm-host-sock-"));
  const path = join(dir, "llm-host.sock");
  const transport = new SocketTransport({ path, graceMs: 1000, onMessage: () => undefined, onIdleTimeout: () => undefined, bufferLimit: 3 });
  await transport.listen();
  for (let n = 0; n < 5; n += 1) transport.send({ event: "test.event", params: { n } });
  const client = new Client(path);
  await client.ready();
  await client.waitFor((line: { params?: { n?: number } }) => line.params?.n === 4);
  const numbers = (client.lines as Array<{ params: { n: number } }>).map((line) => line.params.n);
  assert.deepEqual(numbers, [2, 3, 4]);
  await client.close();
  transport.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a bare liveness probe neither consumes the client slot nor drains buffered events", async () => {
  const { dir, path, transport, ipc } = fixture();
  await transport.listen();
  ipc.event("test.event", { n: 1 });
  const probe = connect(path);
  await new Promise<void>((resolve) => probe.once("connect", resolve));
  probe.end();
  await delay(100);
  const client = new Client(path);
  await client.ready();
  const event = (await client.waitFor((line: { event?: string; params?: { n?: number } }) => line.event === "test.event" && line.params?.n === 1)) as { event: string };
  assert.equal(event.event, "test.event");
  await client.close();
  transport.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a late reply is dropped with its originating connection instead of resolving a new client's request id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llm-host-sock-"));
  const path = join(dir, "llm-host.sock");
  let releaseSlow: ((value: unknown) => void) | null = null;
  const transport = new SocketTransport({
    path,
    graceMs: 1000,
    onMessage: (message, conn) => void ipc.handle(message, (reply) => transport.sendTo(conn, reply)),
    onIdleTimeout: () => undefined,
  });
  const ipc = new IpcServer(
    (message) => transport.send(message),
    async (method, params) => {
      if (method === "slow") return await new Promise((resolve) => { releaseSlow = resolve; });
      if (method === "echo") return params;
      throw new Error(`unknown method: ${method}`);
    },
  );
  await transport.listen();
  const first = new Client(path);
  await first.ready();
  first.send({ id: 1, method: "slow", params: {} });
  await delay(50);
  await first.close();
  const second = new Client(path);
  await second.ready();
  second.send({ id: 1, method: "echo", params: { current: true } });
  const release = releaseSlow as ((value: unknown) => void) | null;
  assert.notEqual(release, null);
  release!({ stale: true });
  const reply = (await second.waitFor((line: { id?: number; result?: { current?: boolean } }) => line.id === 1 && line.result?.current === true)) as { result: { current: boolean } };
  assert.equal(reply.result.current, true);
  await delay(100);
  assert.equal((second.lines as Array<{ result?: { stale?: boolean } }>).some((line) => line.result?.stale === true), false);
  await second.close();
  transport.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a second listener refuses to unlink a live socket path", async () => {
  const fx = fixture();
  await fx.transport.listen();
  const duplicate = new SocketTransport({ path: fx.path, graceMs: 100, onMessage: () => undefined, onIdleTimeout: () => undefined });
  await assert.rejects(duplicate.listen(), /already listens/);
  await delay(150); // let the accepted liveness probe finish closing server-side
  const client = new Client(fx.path);
  await client.ready();
  client.send({ id: 1, method: "echo", params: { alive: true } });
  await client.waitFor((line: { id?: number }) => line.id === 1);
  await client.close();
  fx.transport.close();
  rmSync(fx.dir, { recursive: true, force: true });
});
