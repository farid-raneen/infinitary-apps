/**
 * Google's Chat MCP server, as the Google stand-in serves it
 * (`googleStandIn.ts`): the six tools the Google row calls
 * (`search_conversations`, `list_memberships`, `list_messages`,
 * `search_messages`, `send_message`, `mark_as_read`), by Google's own names,
 * input fields and answer shapes as `tools/list` on
 * `chatmcp.googleapis.com/mcp/v1` gave them, over the SDK's 2026-07-28 server.
 */

import { randomBytes } from "node:crypto";
import { type CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ApprovalWorld, askingFirst } from "./googleMcpStandIn";

export type StandInChatUser = {
  userId: string;
  displayName: string;
  email?: string;
  userType: "HUMAN" | "APP";
};

export type StandInChatSpace = {
  conversationId: string;
  displayName: string;
  conversationType: "NAMED_SPACE" | "GROUP_CHAT" | "DIRECT_MESSAGE";
  lastActiveTimestamp: string;
  members: {
    member: StandInChatUser;
    role: "MEMBER" | "MANAGER" | "ASSISTANT_MANAGER";
    state: "JOINED" | "INVITED";
  }[];
};

export type StandInChatMessage = {
  messageId: string;
  conversationId: string;
  threadId: string;
  createTime: string;
  plaintextBody: string;
  threadedReply: boolean;
  sender: StandInChatUser;
  unread?: boolean;
  mentionsMe?: boolean;
  hasLink?: boolean;
  attachments?: {
    attachmentId: string;
    filename: string;
    mimeType: string;
    source: "DRIVE_FILE" | "UPLOADED_CONTENT";
    driveFileId?: string;
  }[];
  reactionSummaries?: {
    emoji: string;
    count: number;
  }[];
};

export type ChatWorld = {
  spaces: Map<string, StandInChatSpace>;
  messages: StandInChatMessage[];
  sent: { conversationId: string; threadId?: string; messageText: string }[];
  markedRead: { conversationIds: string[]; threadIds: string[] }[];
  /** When true, mark_as_read returns every requested id in failed*ReadStates. */
  failMarkRead?: () => boolean;
  owner: () => string;
  now: () => number;
  granted: () => string[];
  took: () => void;
  asks?: ApprovalWorld;
};

const SCOPE_MESSAGES = "https://www.googleapis.com/auth/chat.messages";
const SCOPE_SPACES = "https://www.googleapis.com/auth/chat.spaces.readonly";
const SCOPE_MEMBERSHIPS = "https://www.googleapis.com/auth/chat.memberships.readonly";
const SCOPE_READSTATE = "https://www.googleapis.com/auth/chat.users.readstate";

const ok = (body: Record<string, unknown>): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(body) }],
  structuredContent: body,
});

const refused = (message: string): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text: message }],
});

function hasScope(world: ChatWorld, scope: string): boolean {
  return world.granted().includes(scope);
}

export function chatMcpServer(world: ChatWorld): McpServer {
  const server = askingFirst(
    new McpServer({ name: "google-chat-mcp-stand-in", version: "1.0.0" }),
    world.asks,
  );

  server.registerTool(
    "search_conversations",
    {
      inputSchema: z.strictObject({
        spaceNameQuery: z.string().optional(),
        participants: z.array(z.string()).optional(),
        pageSize: z.number().int().optional(),
        pageToken: z.string().optional(),
      }),
    },
    async (args) => {
      if (!hasScope(world, SCOPE_SPACES))
        return refused("Request had insufficient authentication scopes.");
      let list = [...world.spaces.values()];
      if (args.participants && args.participants.length > 0) {
        const wanted = args.participants.map((email) => email.toLowerCase());
        list = list.filter(
          (space) =>
            space.conversationType !== "NAMED_SPACE" &&
            wanted.every((email) =>
              space.members.some((m) => m.member.email?.toLowerCase() === email),
            ),
        );
      } else if (args.spaceNameQuery) {
        const needle = args.spaceNameQuery.toLowerCase();
        list = list.filter(
          (space) =>
            space.conversationType === "NAMED_SPACE" &&
            space.displayName.toLowerCase().includes(needle),
        );
      }
      const start = args.pageToken ? Number(args.pageToken) || 0 : 0;
      const size = Math.min(args.pageSize ?? 20, 1000);
      const slice = list.slice(start, start + size);
      const next = start + size < list.length ? String(start + size) : undefined;
      return ok({
        conversations: slice.map((space) => ({
          conversationId: space.conversationId,
          displayName: space.displayName,
          conversationType: space.conversationType,
          lastActiveTimestamp: space.lastActiveTimestamp,
        })),
        ...(next ? { nextPageToken: next } : {}),
      });
    },
  );

  server.registerTool(
    "list_memberships",
    {
      inputSchema: z.strictObject({
        conversationId: z.string(),
        membershipFilter: z.string().optional(),
        pageSize: z.number().int().optional(),
        pageToken: z.string().optional(),
      }),
    },
    async (args) => {
      if (!hasScope(world, SCOPE_MEMBERSHIPS))
        return refused("Request had insufficient authentication scopes.");
      const space = world.spaces.get(args.conversationId);
      if (!space) return refused(`Conversation ${args.conversationId} not found.`);
      const members =
        args.membershipFilter === "JOINED_AND_INVITED"
          ? space.members
          : space.members.filter((m) => m.state === "JOINED");
      const start = args.pageToken ? Number(args.pageToken) || 0 : 0;
      const size = Math.min(args.pageSize ?? 20, 50);
      const slice = members.slice(start, start + size);
      const next = start + size < members.length ? String(start + size) : undefined;
      return ok({
        memberships: slice,
        ...(next ? { nextPageToken: next } : {}),
      });
    },
  );

  server.registerTool(
    "list_messages",
    {
      inputSchema: z.strictObject({
        conversationId: z.string(),
        threadId: z.string().optional(),
        startTime: z.string().optional(),
        endTime: z.string().optional(),
        pageSize: z.number().int().optional(),
        pageToken: z.string().optional(),
      }),
    },
    async (args) => {
      if (!hasScope(world, SCOPE_MESSAGES))
        return refused("Request had insufficient authentication scopes.");
      let list = world.messages.filter((m) => m.conversationId === args.conversationId);
      if (args.threadId) list = list.filter((m) => m.threadId === args.threadId);
      if (args.startTime) {
        const after = Date.parse(args.startTime);
        list = list.filter((m) => Date.parse(m.createTime) > after);
      }
      if (args.endTime) {
        const before = Date.parse(args.endTime);
        list = list.filter((m) => Date.parse(m.createTime) < before);
      }
      const start = args.pageToken ? Number(args.pageToken) || 0 : 0;
      const size = Math.min(args.pageSize ?? 20, 50);
      const slice = list.slice(start, start + size);
      const next = start + size < list.length ? String(start + size) : undefined;
      return ok({
        messages: slice,
        ...(next ? { nextPageToken: next } : {}),
      });
    },
  );

  server.registerTool(
    "search_messages",
    {
      inputSchema: z.strictObject({
        searchParameters: z.record(z.string(), z.unknown()),
        pageSize: z.number().int().optional(),
        pageToken: z.string().optional(),
      }),
    },
    async (args) => {
      if (!hasScope(world, SCOPE_MESSAGES))
        return refused("Request had insufficient authentication scopes.");
      const p = args.searchParameters as {
        conversationId?: string;
        keywords?: string[];
        sender?: string;
        isUnread?: boolean;
        mentionsMe?: boolean;
        hasAttachment?: boolean;
        hasLink?: boolean;
      };
      let list = [...world.messages];
      if (p.conversationId) list = list.filter((m) => m.conversationId === p.conversationId);
      const keywords = p.keywords;
      if (keywords && keywords.length > 0) {
        list = list.filter((m) =>
          keywords.every((kw) => m.plaintextBody.toLowerCase().includes(kw.toLowerCase())),
        );
      }
      if (p.sender) {
        const needle = p.sender.toLowerCase();
        list = list.filter(
          (m) =>
            m.sender.email?.toLowerCase() === needle || m.sender.userId.toLowerCase() === needle,
        );
      }
      if (p.isUnread !== undefined) list = list.filter((m) => Boolean(m.unread) === p.isUnread);
      if (p.mentionsMe !== undefined)
        list = list.filter((m) => Boolean(m.mentionsMe) === p.mentionsMe);
      if (p.hasAttachment !== undefined)
        list = list.filter((m) => Boolean(m.attachments?.length) === p.hasAttachment);
      if (p.hasLink !== undefined) list = list.filter((m) => Boolean(m.hasLink) === p.hasLink);
      const start = args.pageToken ? Number(args.pageToken) || 0 : 0;
      const size = Math.min(args.pageSize ?? 25, 100);
      const slice = list.slice(start, start + size);
      const next = start + size < list.length ? String(start + size) : undefined;
      return ok({
        messages: slice,
        ...(next ? { nextPageToken: next } : {}),
      });
    },
  );

  server.registerTool(
    "send_message",
    {
      inputSchema: z.strictObject({
        conversationId: z.string(),
        messageText: z.string(),
        threadId: z.string().optional(),
      }),
    },
    async (args) => {
      if (!hasScope(world, SCOPE_MESSAGES))
        return refused("Request had insufficient authentication scopes.");
      const id = randomBytes(4).toString("hex");
      const threadId = args.threadId ?? `${args.conversationId}/threads/t-${id}`;
      const created: StandInChatMessage = {
        messageId: `${args.conversationId}/messages/m-${id}`,
        conversationId: args.conversationId,
        threadId,
        createTime: new Date(world.now()).toISOString(),
        plaintextBody: args.messageText,
        threadedReply: args.threadId !== undefined,
        sender: {
          userId: "users/me",
          displayName: "Ada Park",
          email: world.owner(),
          userType: "HUMAN",
        },
      };
      world.messages.push(created);
      world.sent.push({
        conversationId: args.conversationId,
        ...(args.threadId ? { threadId: args.threadId } : {}),
        messageText: args.messageText,
      });
      world.took();
      return ok({ message: created });
    },
  );

  server.registerTool(
    "mark_as_read",
    {
      inputSchema: z.strictObject({
        conversationIds: z.array(z.string()).optional(),
        threadIds: z.array(z.string()).optional(),
      }),
    },
    async (args) => {
      if (!hasScope(world, SCOPE_READSTATE))
        return refused("Request had insufficient authentication scopes.");
      const convIds = args.conversationIds ?? [];
      const threadIds = args.threadIds ?? [];
      const failAll = Boolean(world.failMarkRead?.());
      const failedConversationReadStates: Record<string, string> = {};
      const failedThreadReadStates: Record<string, string> = {};
      convIds.forEach((id, index) => {
        if (failAll || id.includes("missing"))
          failedConversationReadStates[String(index)] = "NOT_FOUND";
      });
      threadIds.forEach((id, index) => {
        if (failAll || id.includes("missing")) failedThreadReadStates[String(index)] = "NOT_FOUND";
      });
      const succeededConvs = convIds.filter(
        (_, index) => !(String(index) in failedConversationReadStates),
      );
      const succeededThreads = threadIds.filter(
        (_, index) => !(String(index) in failedThreadReadStates),
      );
      if (succeededConvs.length > 0 || succeededThreads.length > 0) {
        world.markedRead.push({
          conversationIds: succeededConvs,
          threadIds: succeededThreads,
        });
        world.took();
      }
      return ok({ failedConversationReadStates, failedThreadReadStates });
    },
  );

  return server;
}
