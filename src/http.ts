// local-llm/1 HTTP endpoint (spec 004 T024). Loopback-only, bearer auth, OpenAI-compatible subset.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { chmodSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

export interface HttpGenerationRequest {
  alias: string;
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  temperature?: number;
  maxTokens?: number;
  responseFormat?: unknown;
  onToken?: (text: string) => void;
}

export interface HttpGenerationResult {
  content: string;
  stats: { promptTokens: number; genTokens: number; ttftMs: number; tokPerSec: number; reusedTokens: number };
  model: string;
}

export interface HttpHost {
  device(): string;
  contextTokens(): number;
  generateForAlias(request: HttpGenerationRequest): Promise<HttpGenerationResult>;
  aliases(): string[];
}

const ALIASES = ["local-planner", "local-planner-fallback", "local-writer", "local-fast", "local-extract"];

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let data = "";
  for await (const chunk of req) data += String(chunk);
  return data.length > 0 ? JSON.parse(data) : {};
}

function errorPayload(type: string, message: string): { error: { type: string; message: string } } {
  return { error: { type, message } };
}

export async function startHttpServer(host: HttpHost, runtimeDir: string): Promise<{ server: Server; url: string; token: string; close(): Promise<void> }> {
  const token = randomBytes(24).toString("hex");
  const server = createServer((req, res) => {
    void (async () => {
      try {
        if ((req.headers.authorization ?? "") !== `Bearer ${token}`) {
          sendJson(res, 401, errorPayload("unauthorized", "bearer key required"));
          return;
        }
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (req.method === "GET" && url.pathname === "/v1/models") {
          sendJson(res, 200, {
            object: "list",
            data: host.aliases().map((id) => ({ id, object: "model", owned_by: "causerie", capabilities: { tools: false } })),
          });
          return;
        }
        if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
          const body = (await readBody(req)) as {
            model?: string;
            messages?: Array<{ role: "system" | "user" | "assistant"; content: string }>;
            temperature?: number;
            max_tokens?: number;
            response_format?: unknown;
            stream?: boolean;
          };
          if (typeof body.model !== "string" || !host.aliases().includes(body.model)) {
            sendJson(res, 404, errorPayload("model_not_found", "unknown model alias"));
            return;
          }
          if (!Array.isArray(body.messages)) {
            sendJson(res, 400, errorPayload("invalid_request", "messages must be an array"));
            return;
          }
          if (body.stream === true) {
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
            const id = `chatcmpl-${randomBytes(8).toString("hex")}`;
            const writeChunk = (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`);
            try {
              const result = await host.generateForAlias({
                alias: body.model,
                messages: body.messages,
                temperature: body.temperature,
                maxTokens: body.max_tokens,
                responseFormat: body.response_format,
                onToken: (text) => {
                  writeChunk({ id, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
                },
              });
              writeChunk({ id, object: "chat.completion.chunk", model: result.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
              writeChunk({
                id,
                object: "chat.completion.chunk",
                model: result.model,
                choices: [],
                usage: {
                  prompt_tokens: result.stats.promptTokens,
                  completion_tokens: result.stats.genTokens,
                  total_tokens: result.stats.promptTokens + result.stats.genTokens,
                },
              });
              res.write("data: [DONE]\n\n");
              res.end();
            } catch (error) {
              res.end();
            }
            return;
          }
          const timeoutMs = Number(process.env.CAUSERIE_LOCAL_LLM_TIMEOUT_MS ?? 900_000);
          let timer: NodeJS.Timeout | undefined;
          try {
            const result = await Promise.race([
              host.generateForAlias({
                alias: body.model,
                messages: body.messages,
                temperature: body.temperature,
                maxTokens: body.max_tokens,
                responseFormat: body.response_format,
              }),
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(Object.assign(new Error("alias timeout"), { timeout: true })), timeoutMs);
              }),
            ]);
            sendJson(res, 200, {
              id: `chatcmpl-${randomBytes(8).toString("hex")}`,
              object: "chat.completion",
              created: Math.floor(Date.now() / 1000),
              model: result.model,
              choices: [{ index: 0, message: { role: "assistant", content: result.content }, finish_reason: "stop" }],
              usage: {
                prompt_tokens: result.stats.promptTokens,
                completion_tokens: result.stats.genTokens,
                total_tokens: result.stats.promptTokens + result.stats.genTokens,
              },
            });
          } catch (error) {
            if ((error as { timeout?: boolean }).timeout === true) sendJson(res, 504, errorPayload("timeout", "alias timeout"));
            else sendJson(res, 500, errorPayload("internal_error", error instanceof Error ? error.message : String(error)));
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
          return;
        }
        sendJson(res, 404, errorPayload("not_found", "not found"));
      } catch (error) {
        sendJson(res, 500, errorPayload("internal_error", error instanceof Error ? error.message : String(error)));
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("HTTP server has no address");
  const url = `http://127.0.0.1:${address.port}/v1`;
  const handshake = join(runtimeDir, "model.json");
  writeFileSync(
    handshake,
    JSON.stringify({ url, token, pid: process.pid, version: "engine-services/1", device: host.device(), contextTokens: host.contextTokens() }),
    { mode: 0o600 },
  );
  chmodSync(handshake, 0o600);
  return {
    server,
    url,
    token,
    close: async () => {
      rmSync(handshake, { force: true });
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export { ALIASES };
