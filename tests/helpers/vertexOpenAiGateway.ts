import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { chatFrame } from "./customApiDialect";

/**
 * A Vertex AI / Gemini OpenAI-compatible Chat Completions gateway for Gemini 3+
 * models. Vertex AI returns `extra_content.google.thought_signature` on the
 * assistant's `tool_calls` (and for parallel calls, on the first call of the
 * turn) and refuses any subsequent request that replays an assistant tool turn
 * without its valid `thought_signature` (or Google's documented fallback
 * `skip_thought_signature_validator`).
 */
export type VertexToolCall = {
  id?: string;
  index?: number;
  type?: string;
  function?: { name?: string; arguments?: string };
  extra_content?: {
    google?: { thought_signature?: string; [key: string]: unknown };
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

export type VertexChatMessage = {
  role: string;
  content?: unknown;
  tool_calls?: VertexToolCall[];
  extra_content?: {
    google?: { thought_signature?: string; [key: string]: unknown };
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

export type VertexChatBody = { messages?: VertexChatMessage[]; [key: string]: unknown };

export type VertexReply =
  | { calls: { name: string; args: string }[] }
  | { call: { name: string; args: string } }
  | { text: string };

export type VertexOpenAiGatewayOptions = {
  /** Plain OpenAI-compatible server: sends no extra_content and enforces no signature. */
  noThoughtSignature?: boolean;
  /** Where the gateway places `extra_content.google.thought_signature` on streamed replies. */
  placement?: "tool-call" | "tool-call-split" | "delta-level";
  /** Accepts `skip_thought_signature_validator` for uncaptured turns, as Vertex AI does. */
  allowSkipValidator?: boolean;
  /** Custom signature generator (defaults to realistic base64-like tokens). */
  signatureFor?: (requestId: number) => string;
  /** Reply to requests outside Save's check. */
  reply?: (body: VertexChatBody) => VertexReply;
};

export const VERTEX_CHECK_TEXT = "FIRSTMATE_CUSTOM_API_OK";

export type VertexOpenAiGateway = {
  baseUrl: string;
  requests: { path: string; body: VertexChatBody }[];
  refusals: string[];
  /** Issued `thought_signature` keyed by the `tool_call.id` that received it. */
  issued: Map<string, string>;
  close: () => Promise<void>;
};

export async function startVertexOpenAiGateway(
  options: VertexOpenAiGatewayOptions = {},
): Promise<VertexOpenAiGateway> {
  const requests: VertexOpenAiGateway["requests"] = [];
  const refusals: string[] = [];
  const issued = new Map<string, string>();
  const allowSkip = options.allowSkipValidator ?? true;
  const placement = options.placement ?? "tool-call";
  let n = 0;

  const refuse = (res: ServerResponse, message: string) => {
    refusals.push(message);
    res.writeHead(400, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error: { code: 400, status: "INVALID_ARGUMENT", message },
      }),
    );
  };

  const replayFault = (messages: VertexChatMessage[]): string | undefined => {
    for (const message of messages) {
      if (message.role !== "assistant" || !message.tool_calls?.length) continue;
      const first = message.tool_calls[0];
      const firstSig = first?.extra_content?.google?.thought_signature;
      if (typeof firstSig !== "string" || !firstSig) {
        const name = first?.function?.name ?? "unknown";
        return `Function call is missing a thought_signature in functionCall parts. Additional data, function call \`${name}\`, position 0.`;
      }
      for (const call of message.tool_calls) {
        const sig = call.extra_content?.google?.thought_signature;
        if (allowSkip && sig === "skip_thought_signature_validator") continue;
        const expected = call.id ? issued.get(call.id) : undefined;
        if (expected !== undefined) {
          if (sig !== expected) {
            return `Function call \`${call.function?.name ?? "unknown"}\` thought_signature mismatch.`;
          }
        } else if (sig !== undefined) {
          return `Function call \`${call.function?.name ?? "unknown"}\` carries an unknown thought_signature.`;
        }
      }
    }
    return undefined;
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body: VertexChatBody = raw ? JSON.parse(raw) : {};
      requests.push({ path: req.url ?? "", body });
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "no route" } }));
        return;
      }
      const id = ++n;
      const list = body.messages ?? [];
      if (!options.noThoughtSignature) {
        const fault = replayFault(list);
        if (fault) return refuse(res, fault);
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const frame = (delta: object, finish: string | null = null) =>
        res.write(chatFrame(delta, finish));
      const reply = decide(body, options);
      const calls = "calls" in reply ? reply.calls : "call" in reply ? [reply.call] : undefined;
      if (calls) {
        const signature = options.noThoughtSignature
          ? undefined
          : (options.signatureFor?.(id) ??
            Buffer.from(`vertex-thought-signature-${id}`).toString("base64"));
        const firstCallId = `call_vertex_${id}_0`;
        if (signature) issued.set(firstCallId, signature);
        for (const [index, call] of calls.entries()) {
          const callId = `call_vertex_${id}_${index}`;
          const extra =
            index === 0 && signature
              ? { extra_content: { google: { thought_signature: signature } } }
              : {};
          if (placement === "tool-call-split") {
            const mid = Math.floor(call.args.length / 2);
            frame({
              tool_calls: [
                {
                  index,
                  id: callId,
                  type: "function",
                  function: { name: call.name, arguments: call.args.slice(0, mid) },
                },
              ],
            });
            frame({
              tool_calls: [
                {
                  index,
                  function: { arguments: call.args.slice(mid) },
                  ...extra,
                },
              ],
            });
          } else if (placement === "delta-level") {
            frame({
              ...(index === 0 ? extra : {}),
              tool_calls: [
                {
                  index,
                  id: callId,
                  type: "function",
                  function: { name: call.name, arguments: call.args },
                },
              ],
            });
          } else {
            frame({
              tool_calls: [
                {
                  index,
                  id: callId,
                  type: "function",
                  function: { name: call.name, arguments: call.args },
                  ...extra,
                },
              ],
            });
          }
        }
        frame({}, "tool_calls");
      } else if ("text" in reply) {
        frame({ content: reply.text });
        frame({}, "stop");
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 16,
            total_tokens: 136,
            completion_tokens_details: { reasoning_tokens: 8 },
          },
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
  });

  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    refusals,
    issued,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

function decide(body: VertexChatBody, options: VertexOpenAiGatewayOptions): VertexReply {
  const text = JSON.stringify(body.messages ?? []);
  if (text.includes("synthetic API connection check") || !options.reply) {
    if (text.includes("image_url")) return { text: "47" };
    if (text.includes('"role":"tool"')) return { text: VERTEX_CHECK_TEXT };
    return { call: { name: "firstmate_echo", args: JSON.stringify({ text: VERTEX_CHECK_TEXT }) } };
  }
  return options.reply(body);
}

/** The assistant messages of a request that carry a tool call. */
export function replayedVertexToolTurns(body: VertexChatBody): VertexChatMessage[] {
  return (body.messages ?? []).filter(
    (message) => message.role === "assistant" && (message.tool_calls?.length ?? 0) > 0,
  );
}
