import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import type { IncomingMessage, ServerResponse } from "node:http";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

type SchemaKind = "chat_completions" | "responses";

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf-8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

function buildCandidates(baseUrl: string): string[] {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) return [];
  const hasV1 = /\/v1$/i.test(normalized);
  return hasV1 ? [normalized] : [normalized, `${normalized}/v1`];
}

function looksLikeHtml(contentType: string | null, body: string): boolean {
  if (contentType?.toLowerCase().includes("text/html")) return true;
  return /^\s*<!doctype html>|^\s*<html/i.test(body);
}

async function tryChat(baseUrl: string, apiKey: string, model: string, messages: unknown) {
  const url = `${baseUrl}/chat/completions`;
  const upstream = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.35,
      response_format: { type: "json_object" },
    }),
  });
  const rawText = await upstream.text();
  return { schema: "chat_completions" as const, upstream, rawText, url };
}

async function tryResponses(baseUrl: string, apiKey: string, model: string, messages: unknown) {
  const url = `${baseUrl}/responses`;
  const upstream = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      input: messages,
      text: {
        format: {
          type: "json_object",
        },
      },
      temperature: 0.35,
    }),
  });
  const rawText = await upstream.text();
  return { schema: "responses" as const, upstream, rawText, url };
}

async function requestAuto(baseUrl: string, apiKey: string, model: string, messages: unknown) {
  const bases = buildCandidates(baseUrl);
  const tried: string[] = [];
  let lastStatus = 0;
  let lastBody = "";

  for (const b of bases) {
    for (const schema of ["responses", "chat_completions"] as SchemaKind[]) {
      const r = schema === "responses"
        ? await tryResponses(b, apiKey, model, messages)
        : await tryChat(b, apiKey, model, messages);
      tried.push(r.url);
      lastStatus = r.upstream.status;
      lastBody = r.rawText;

      const contentType = r.upstream.headers.get("content-type");
      if (looksLikeHtml(contentType, r.rawText)) {
        return {
          ok: false as const,
          status: 502,
          error:
            "当前 Base URL 返回的是网页，不是 OpenAI 接口。请填写 API 网关地址（通常含 /v1），例如 https://code.hahacode.top/v1",
          detail: r.rawText.slice(0, 260),
          tried,
        };
      }

      if (r.upstream.ok) {
        return {
          ok: true as const,
          schema: r.schema,
          rawText: r.rawText,
          tried,
        };
      }
    }
  }

  return {
    ok: false as const,
    status: lastStatus || 502,
    error: "上游接口调用失败，请检查 Base URL / API Key / Model。",
    detail: lastBody.slice(0, 260),
    tried,
  };
}

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [
    react(),
    {
      name: "dev-openai-compatible-proxy",
      configureServer(server) {
        server.middlewares.use("/__proxy/ai", async (req, res) => {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "Method not allowed" });
            return;
          }

          try {
            const body = (await readJsonBody(req)) as {
              baseUrl?: string;
              apiKey?: string;
              model?: string;
              messages?: unknown;
            };

            const baseUrl = (body.baseUrl ?? "").trim();
            const apiKey = (body.apiKey ?? "").trim();
            const model = (body.model ?? "").trim();

            if (!baseUrl || !apiKey || !model || !body.messages) {
              sendJson(res, 400, { error: "Missing baseUrl/apiKey/model/messages" });
              return;
            }

            const upstream = await requestAuto(baseUrl, apiKey, model, body.messages);
            if (!upstream.ok) {
              sendJson(res, upstream.status, {
                error: upstream.error,
                detail: upstream.detail,
                tried: upstream.tried,
              });
              return;
            }

            sendJson(res, 200, {
              schema: upstream.schema,
              rawText: upstream.rawText,
              tried: upstream.tried,
            });
          } catch (error) {
            sendJson(res, 500, {
              error: `Proxy request failed: ${error instanceof Error ? error.message : String(error)}`,
            });
          }
        });
      },
    },
  ],

  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
}));
