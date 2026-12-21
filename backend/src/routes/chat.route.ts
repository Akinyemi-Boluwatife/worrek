import { and, eq, isNull } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { document } from "../db/schema";
import {
  requireAuth,
  type AuthVariables,
} from "../middleware/requireAuth.middleware";
import { trustedOrigins } from "../lib/better-auth/options";
import {
  cancelChatSchema,
  ChatError,
  chatInputSchema,
  chatToolResultSchema,
  MAX_REQUEST_BYTES,
} from "../lib/chat/contracts";
import type { DocumentChatStub } from "../lib/chat/engine";

const ALLOWED_ORIGINS = [...trustedOrigins, "http://localhost:3000"];

type ChatEnv = {
  Bindings: CloudflareBindings & {
    DEEPSEEK_API_KEY?: string;
    DEEPSEEK_MODEL?: string;
  };
  Variables: AuthVariables & {
    chatDocument: { id: string; title: string };
  };
};

function defaultGetChatStub(
  documentId: string,
  env: ChatEnv["Bindings"],
): DocumentChatStub {
  return env.DOCUMENT_CHAT.getByName(documentId) as unknown as DocumentChatStub;
}

function logChatRouteError(event: string, error: unknown, turnId?: string) {
  console.error(
    JSON.stringify({
      event,
      turnId,
      errorName: error instanceof Error ? error.name : typeof error,
      errorMessage:
        error instanceof Error ? error.message.slice(0, 200) : undefined,
      reasonCode:
        error instanceof ChatError
          ? error.status
          : typeof error === "object" &&
              error !== null &&
              "code" in error &&
              (typeof error.code === "string" || typeof error.code === "number")
            ? error.code
            : undefined,
    }),
  );
}

async function forwardDoResponse(
  response: Response,
  defaultErrorMessage: string,
): Promise<Response> {
  if (response.ok) {
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "private, no-store");
    if (headers.get("Content-Type")?.includes("text/event-stream")) {
      headers.set("Cache-Control", "private, no-cache, no-transform");
      headers.set("X-Accel-Buffering", "no");
      headers.set("Content-Encoding", "Identity");
    }
    return new Response(response.body, {
      status: response.status,
      headers,
    });
  }
  const text = await response.text().catch(() => "");
  if (text) {
    return new Response(text, {
      status: response.status,
      headers: {
        "Content-Type":
          response.headers.get("Content-Type") ?? "application/json",
        "Cache-Control": "private, no-store",
      },
    });
  }
  return new Response(JSON.stringify({ message: defaultErrorMessage }), {
    status: response.status || 500,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
    },
  });
}

// Injection is used by route tests; production always uses requireAuth and DOCUMENT_CHAT.
export function createChatRoute(
  dependencies: {
    authenticate?: MiddlewareHandler<ChatEnv>;
    getChatStub?: (
      documentId: string,
      env: ChatEnv["Bindings"],
    ) => DocumentChatStub;
  } = {},
) {
  const route = new Hono<ChatEnv>();
  const getStub = dependencies.getChatStub ?? defaultGetChatStub;

  route.onError((error, c) => {
    if (error instanceof ChatError) {
      return c.json({ message: error.message }, error.status);
    }
    logChatRouteError("document_chat_request_failed", error);
    return c.json({ message: "Document chat request failed." }, 500);
  });

  if (dependencies.authenticate) route.use("*", dependencies.authenticate);
  else route.use("*", requireAuth);

  route.use("/:id/*", async (c, next) => {
    const origin = c.req.header("Origin");
    if (
      c.req.method === "POST" &&
      origin &&
      !ALLOWED_ORIGINS.includes(origin)
    ) {
      await c.get("closeDb")();
      return c.json({ message: "Origin is not allowed." }, 403);
    }
    const id = c.req.param("id");
    if (!z.uuid().safeParse(id).success) {
      await c.get("closeDb")();
      return c.json({ message: "Document not found." }, 404);
    }
    const [saved] = await c
      .get("db")
      .select({ id: document.id, title: document.title })
      .from(document)
      .where(
        and(
          eq(document.id, id!),
          eq(document.userId, c.get("user").id),
          isNull(document.deletedAt),
        ),
      )
      .limit(1);
    // Release Hyperdrive/Postgres immediately before waking the Durable Object.
    await c.get("closeDb")();
    if (!saved) return c.json({ message: "Document not found." }, 404);
    c.set("chatDocument", saved);
    c.header("Cache-Control", "private, no-store");
    await next();
  });

  route.get("/:id/chat", async (c) => {
    const before = c.req.query("before");
    const parsed = z.coerce.number().int().positive().safeParse(before);
    if (before !== undefined && !parsed.success) {
      return c.json({ message: "Invalid history cursor." }, 400);
    }
    const stub = getStub(c.get("chatDocument").id, c.env);
    const result = await stub.getHistory(
      before === undefined ? undefined : parsed.data,
    );
    return c.json(result);
  });

  route.post(
    "/:id/chat/*",
    bodyLimit({
      maxSize: MAX_REQUEST_BYTES,
      onError: (c) => c.json({ message: "Chat context is too large." }, 413),
    }),
  );
  route.post(
    "/:id/chat",
    bodyLimit({
      maxSize: MAX_REQUEST_BYTES,
      onError: (c) => c.json({ message: "Chat context is too large." }, 413),
    }),
  );

  for (const [path, doPath, schema] of [
    ["/:id/chat", "/start", chatInputSchema],
    ["/:id/chat/tool-results", "/tool-results", chatToolResultSchema],
  ] as const) {
    route.post(path, async (c) => {
      const parsed = schema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json(
          {
            message: "Invalid chat request.",
            issues: parsed.error.issues.map((i) => ({
              path: i.path,
              message: i.message,
            })),
          },
          400,
        );
      }
      const { id, title } = c.get("chatDocument");
      const stub = getStub(id, c.env);
      const accept = c.req.header("Accept") ?? "text/event-stream";
      const response = await stub.fetch(
        new Request(`http://do${doPath}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: accept,
            "X-Document-Title": encodeURIComponent(title),
          },
          body: JSON.stringify(parsed.data),
          signal: c.req.raw.signal,
        }),
      );
      return forwardDoResponse(response, "Document chat request failed.");
    });
  }

  route.get("/:id/chat/stream", async (c) => {
    const turnId = c.req.query("turnId");
    const afterSeq = c.req.query("afterSeq");
    if (!turnId || !z.uuid().safeParse(turnId).success) {
      return c.json({ message: "Invalid turn ID." }, 400);
    }
    const parsedAfter = z.coerce
      .number()
      .int()
      .nonnegative()
      .safeParse(afterSeq ?? "0");
    if (!parsedAfter.success) {
      return c.json({ message: "Invalid stream cursor." }, 400);
    }
    const stub = getStub(c.get("chatDocument").id, c.env);
    const response = await stub.fetch(
      new Request(
        `http://do/stream?turnId=${encodeURIComponent(turnId)}&afterSeq=${parsedAfter.data}`,
        {
          method: "GET",
          headers: { Accept: "text/event-stream" },
          signal: c.req.raw.signal,
        },
      ),
    );
    return forwardDoResponse(response, "Document chat stream unavailable.");
  });

  route.post("/:id/chat/cancel", async (c) => {
    const rawBody = await c.req.text();
    const body = rawBody
      ? (() => {
          try {
            return JSON.parse(rawBody) as unknown;
          } catch {
            return null;
          }
        })()
      : {};
    if (body === null) {
      return c.json({ message: "Invalid cancel request." }, 400);
    }
    const parsed = cancelChatSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ message: "Invalid cancel request." }, 400);
    }
    const stub = getStub(c.get("chatDocument").id, c.env);
    const result = await stub.cancelActiveTurn(
      parsed.data.reason ?? "Cancelled by user.",
    );
    return c.json(result);
  });

  return route;
}

export const chatRoute = createChatRoute();
