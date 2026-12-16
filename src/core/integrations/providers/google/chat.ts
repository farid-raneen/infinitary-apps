import { z } from "zod";
import type { IntegrationActionSpec, IntegrationAnswer } from "../../binding";
import { chatSpaceScope } from "../../scopes";
import { answer } from "./drive";
import type { GoogleTool } from "./mcp";

/**
 * Google Chat on the Google row (docs/integrations.md, "Google"): six actions
 * through Google Chat's MCP server (`https://chatmcp.googleapis.com/mcp/v1`)
 * as the person's own sign-in. The binding hands every call through a
 * `GoogleTool`, which applies the sign-in, renews it, relays Google's
 * confirmation questions and reads Google's refusals, so nothing here sees a
 * key. Every answer is fenced under `google-data` and kept for 30 days by
 * `IntegrationsService`.
 */

// i18n-exempt: served to the crew, which stays English
const conversationIdSchema = z
  .string()
  .regex(/^spaces\/[A-Za-z0-9_-]{1,128}$/, "a Google Chat conversation id, such as spaces/AAAA");
// i18n-exempt: served to the crew, which stays English
const threadIdSchema = z
  .string()
  .regex(
    /^spaces\/[A-Za-z0-9_-]{1,128}\/threads\/[A-Za-z0-9_-]{1,128}$/,
    "a Google Chat thread id, such as spaces/AAAA/threads/BBBB",
  );
const instantSchema = z.iso.datetime({ offset: true });
const pageTokenSchema = z.string().min(1).max(1024);

type ChatUser = {
  userId?: string;
  displayName?: string;
  email?: string;
  userType?: string;
};

type ChatAttachment = {
  attachmentId?: string;
  filename?: string;
  mimeType?: string;
  source?: string;
  driveFileId?: string;
};

type ChatReaction = {
  emoji?: string;
  count?: number;
};

type ChatMessage = {
  messageId?: string;
  threadId?: string;
  createTime?: string;
  plaintextBody?: string;
  threadedReply?: boolean;
  sender?: ChatUser;
  attachments?: ChatAttachment[];
  reactionSummaries?: ChatReaction[];
};

type ChatConversation = {
  conversationId?: string;
  displayName?: string;
  conversationType?: string;
  lastActiveTimestamp?: string;
};

type ChatMembership = {
  member?: ChatUser;
  role?: string;
  state?: string;
};

const CONVERSATION_TYPES = {
  space: "NAMED_SPACE",
  group: "GROUP_CHAT",
  dm: "DIRECT_MESSAGE",
} as const;

const MEMBERSHIP_FILTERS = {
  joined: "JOINED_ONLY",
  all: "JOINED_AND_INVITED",
} as const;

export const CHAT_ACTIONS: readonly IntegrationActionSpec[] = [
  {
    name: "search_chat_conversations",
    // i18n-exempt: action label shown beside Google's other English action labels
    label: "Search Google Chat spaces",
    effect: "reads",
    // i18n-exempt: served to the crew, which stays English
    description:
      "Search the captain's Google Chat spaces, group chats and direct messages. query matches space display names; participants is a list of email addresses (excluding the captain) to find 1:1 DMs or group chats. max is at most 1000; page continues from an answer's next_page. Returns conversation ids (spaces/{space}), names, types and last active times.",
    input: z.strictObject({
      query: z.string().min(1).max(256).optional(),
      participants: z.array(z.email()).min(1).max(50).optional(),
      max: z.number().int().min(1).max(1000).optional(),
      page: pageTokenSchema.optional(),
    }),
  },
  {
    name: "list_chat_memberships",
    // i18n-exempt: action label shown beside Google's other English action labels
    label: "List Google Chat members",
    effect: "reads",
    // i18n-exempt: served to the crew, which stays English
    description:
      "List members of one Google Chat conversation by its conversation id (spaces/{space}). filter is joined (default) or all (joined and invited); max is at most 50; page continues from an answer's next_page.",
    input: z.strictObject({
      conversation: conversationIdSchema,
      filter: z.enum(["joined", "all"]).optional(),
      max: z.number().int().min(1).max(50).optional(),
      page: pageTokenSchema.optional(),
    }),
  },
  {
    name: "list_chat_messages",
    // i18n-exempt: action label shown beside Google's other English action labels
    label: "List Google Chat messages",
    effect: "reads",
    // i18n-exempt: served to the crew, which stays English
    description:
      "List messages in one Google Chat conversation (spaces/{space}), optionally narrowed to one thread (spaces/{space}/threads/{thread}) or an RFC 3339 time window (from, to). max is at most 50; page continues from an answer's next_page.",
    input: z
      .strictObject({
        conversation: conversationIdSchema,
        thread: threadIdSchema.optional(),
        from: instantSchema.optional(),
        to: instantSchema.optional(),
        max: z.number().int().min(1).max(50).optional(),
        page: pageTokenSchema.optional(),
      })
      .refine((v) => !v.from || !v.to || Date.parse(v.to) > Date.parse(v.from), {
        // i18n-exempt: served to the crew, which stays English
        message: "to must be after from",
      })
      .refine((v) => !v.thread || v.thread.startsWith(`${v.conversation}/threads/`), {
        path: ["thread"],
        // i18n-exempt: served to the crew, which stays English
        message: "thread must belong to conversation",
      }),
  },
  {
    name: "search_chat_messages",
    // i18n-exempt: action label shown beside Google's other English action labels
    label: "Search Google Chat messages",
    effect: "reads",
    // i18n-exempt: served to the crew, which stays English
    description:
      "Search messages across the captain's Google Chat conversations. Filter by conversation, keywords, sender (email or users/{id}), spaces (display names), types (space, group, dm), RFC 3339 from/to times, unread, mentions_me, has_attachment or has_link. max is at most 100; page continues from an answer's next_page.",
    input: z
      .strictObject({
        conversation: conversationIdSchema.optional(),
        keywords: z.array(z.string().min(1).max(256)).min(1).max(20).optional(),
        sender: z.string().min(1).max(256).optional(),
        spaces: z.array(z.string().min(1).max(256)).min(1).max(10).optional(),
        types: z
          .array(z.enum(["space", "group", "dm"]))
          .min(1)
          .max(3)
          .optional(),
        from: instantSchema.optional(),
        to: instantSchema.optional(),
        unread: z.boolean().optional(),
        mentions_me: z.boolean().optional(),
        has_attachment: z.boolean().optional(),
        has_link: z.boolean().optional(),
        max: z.number().int().min(1).max(100).optional(),
        page: pageTokenSchema.optional(),
      })
      .refine((v) => !v.from || !v.to || Date.parse(v.to) > Date.parse(v.from), {
        // i18n-exempt: served to the crew, which stays English
        message: "to must be after from",
      }),
  },
  {
    name: "send_chat_message",
    // i18n-exempt: action label shown beside Google's other English action labels
    label: "Send a Google Chat message",
    effect: "sends",
    placeTool: "send_message",
    scope: chatSpaceScope,
    // i18n-exempt: served to the crew, which stays English
    description:
      "Send a message to one Google Chat conversation (spaces/{space}), or reply in a thread (spaces/{space}/threads/{thread}). text supports Google Chat Markdown. Its approval state controls whether the host asks before sending, and Allow for this task or Always allow here covers only this space.",
    input: z
      .strictObject({
        conversation: conversationIdSchema,
        text: z.string().min(1).max(32_000),
        thread: threadIdSchema.optional(),
      })
      .refine((v) => !v.thread || v.thread.startsWith(`${v.conversation}/threads/`), {
        path: ["thread"],
        // i18n-exempt: served to the crew, which stays English
        message: "thread must belong to conversation",
      }),
  },
  {
    name: "mark_chat_read",
    // i18n-exempt: action label shown beside Google's other English action labels
    label: "Mark Google Chat as read",
    effect: "changes",
    // i18n-exempt: served to the crew, which stays English
    description:
      "Mark up to 10 Google Chat conversations (spaces/{space}) or threads (spaces/{space}/threads/{thread}) as read for the captain. Name at least one conversation or thread.",
    input: z
      .strictObject({
        conversations: z.array(conversationIdSchema).min(1).max(10).optional(),
        threads: z.array(threadIdSchema).min(1).max(10).optional(),
      })
      .refine((v) => (v.conversations?.length ?? 0) + (v.threads?.length ?? 0) > 0, {
        // i18n-exempt: served to the crew, which stays English
        message: "name at least one conversation or thread",
      })
      .refine((v) => (v.conversations?.length ?? 0) + (v.threads?.length ?? 0) <= 10, {
        // i18n-exempt: served to the crew, which stays English
        message: "mark at most 10 conversations and threads together",
      }),
  },
];

function userOf(user: ChatUser | undefined) {
  if (!user) return undefined;
  return {
    ...(user.userId ? { id: user.userId } : {}),
    ...(user.displayName ? { name: user.displayName } : {}),
    ...(user.email ? { email: user.email } : {}),
    ...(user.userType ? { type: user.userType } : {}),
  };
}

function messageOf(message: ChatMessage) {
  const attachments = (message.attachments ?? []).map((item) => ({
    ...(item.attachmentId ? { id: item.attachmentId } : {}),
    ...(item.filename ? { name: item.filename } : {}),
    ...(item.mimeType ? { type: item.mimeType } : {}),
    ...(item.source ? { source: item.source } : {}),
    ...(item.driveFileId ? { drive_file_id: item.driveFileId } : {}),
  }));
  const reactions = (message.reactionSummaries ?? []).map((item) => ({
    emoji: item.emoji ?? "",
    count: item.count ?? 0,
  }));
  return {
    ...(message.messageId ? { id: message.messageId } : {}),
    ...(message.threadId ? { thread: message.threadId } : {}),
    ...(message.createTime ? { created: message.createTime } : {}),
    ...(message.sender ? { sender: userOf(message.sender) } : {}),
    ...(message.plaintextBody !== undefined ? { text: message.plaintextBody } : {}),
    ...(message.threadedReply !== undefined ? { threaded_reply: message.threadedReply } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(reactions.length > 0 ? { reactions } : {}),
  };
}

function conversationOf(conversation: ChatConversation) {
  return {
    ...(conversation.conversationId ? { id: conversation.conversationId } : {}),
    ...(conversation.displayName ? { name: conversation.displayName } : {}),
    ...(conversation.conversationType ? { type: conversation.conversationType } : {}),
    ...(conversation.lastActiveTimestamp ? { last_active: conversation.lastActiveTimestamp } : {}),
  };
}

function membershipOf(membership: ChatMembership) {
  return {
    ...(membership.member ? { member: userOf(membership.member) } : {}),
    ...(membership.role ? { role: membership.role } : {}),
    ...(membership.state ? { state: membership.state } : {}),
  };
}

function failedReadStatesOf(
  raw: unknown,
  ids: readonly string[] | undefined,
): { id: string; error: string }[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.entries(raw as Record<string, unknown>).map(([index, error]) => {
    const i = Number(index);
    const id = Number.isInteger(i) && i >= 0 && ids && i < ids.length ? ids[i] : index;
    return { id, error: typeof error === "string" ? error : String(error) };
  });
}

/** Run one Google Chat action whose input already passed its schema. */
export async function runChatAction(
  chat: GoogleTool,
  action: string,
  input: unknown,
): Promise<IntegrationAnswer> {
  switch (action) {
    case "search_chat_conversations": {
      const v = input as {
        query?: string;
        participants?: string[];
        max?: number;
        page?: string;
      };
      const body = await chat("search_conversations", {
        ...(v.query !== undefined ? { spaceNameQuery: v.query } : {}),
        ...(v.participants !== undefined ? { participants: v.participants } : {}),
        ...(v.max !== undefined ? { pageSize: v.max } : {}),
        ...(v.page !== undefined ? { pageToken: v.page } : {}),
      });
      const conversations = ((body.conversations as ChatConversation[] | undefined) ?? []).map(
        conversationOf,
      );
      return answer({
        conversations,
        ...(typeof body.nextPageToken === "string" && body.nextPageToken
          ? { next_page: body.nextPageToken }
          : {}),
      });
    }
    case "list_chat_memberships": {
      const v = input as {
        conversation: string;
        filter?: keyof typeof MEMBERSHIP_FILTERS;
        max?: number;
        page?: string;
      };
      const body = await chat("list_memberships", {
        conversationId: v.conversation,
        ...(v.filter !== undefined ? { membershipFilter: MEMBERSHIP_FILTERS[v.filter] } : {}),
        ...(v.max !== undefined ? { pageSize: v.max } : {}),
        ...(v.page !== undefined ? { pageToken: v.page } : {}),
      });
      const memberships = ((body.memberships as ChatMembership[] | undefined) ?? []).map(
        membershipOf,
      );
      return answer({
        memberships,
        ...(typeof body.nextPageToken === "string" && body.nextPageToken
          ? { next_page: body.nextPageToken }
          : {}),
      });
    }
    case "list_chat_messages": {
      const v = input as {
        conversation: string;
        thread?: string;
        from?: string;
        to?: string;
        max?: number;
        page?: string;
      };
      const body = await chat("list_messages", {
        conversationId: v.conversation,
        ...(v.thread !== undefined ? { threadId: v.thread } : {}),
        ...(v.from !== undefined ? { startTime: v.from } : {}),
        ...(v.to !== undefined ? { endTime: v.to } : {}),
        ...(v.max !== undefined ? { pageSize: v.max } : {}),
        ...(v.page !== undefined ? { pageToken: v.page } : {}),
      });
      const messages = ((body.messages as ChatMessage[] | undefined) ?? []).map(messageOf);
      return answer({
        messages,
        ...(typeof body.nextPageToken === "string" && body.nextPageToken
          ? { next_page: body.nextPageToken }
          : {}),
      });
    }
    case "search_chat_messages": {
      const v = input as {
        conversation?: string;
        keywords?: string[];
        sender?: string;
        spaces?: string[];
        types?: (keyof typeof CONVERSATION_TYPES)[];
        from?: string;
        to?: string;
        unread?: boolean;
        mentions_me?: boolean;
        has_attachment?: boolean;
        has_link?: boolean;
        max?: number;
        page?: string;
      };
      const searchParameters: Record<string, unknown> = {
        ...(v.conversation !== undefined ? { conversationId: v.conversation } : {}),
        ...(v.keywords !== undefined ? { keywords: v.keywords } : {}),
        ...(v.sender !== undefined ? { sender: v.sender } : {}),
        ...(v.spaces !== undefined ? { spaceDisplayNames: v.spaces } : {}),
        ...(v.types !== undefined
          ? { conversationTypes: v.types.map((t) => CONVERSATION_TYPES[t]) }
          : {}),
        ...(v.from !== undefined ? { startTime: v.from } : {}),
        ...(v.to !== undefined ? { endTime: v.to } : {}),
        ...(v.unread !== undefined ? { isUnread: v.unread } : {}),
        ...(v.mentions_me !== undefined ? { mentionsMe: v.mentions_me } : {}),
        ...(v.has_attachment !== undefined ? { hasAttachment: v.has_attachment } : {}),
        ...(v.has_link !== undefined ? { hasLink: v.has_link } : {}),
      };
      const body = await chat("search_messages", {
        searchParameters,
        ...(v.max !== undefined ? { pageSize: v.max } : {}),
        ...(v.page !== undefined ? { pageToken: v.page } : {}),
      });
      const messages = ((body.messages as ChatMessage[] | undefined) ?? []).map(messageOf);
      return answer({
        messages,
        ...(typeof body.nextPageToken === "string" && body.nextPageToken
          ? { next_page: body.nextPageToken }
          : {}),
      });
    }
    case "send_chat_message": {
      const v = input as { conversation: string; text: string; thread?: string };
      const body = await chat(
        "send_message",
        {
          conversationId: v.conversation,
          messageText: v.text,
          ...(v.thread !== undefined ? { threadId: v.thread } : {}),
        },
        true,
      );
      const sent = (body.message as ChatMessage | undefined) ?? {};
      return answer(messageOf(sent));
    }
    case "mark_chat_read": {
      const v = input as { conversations?: string[]; threads?: string[] };
      const body = await chat(
        "mark_as_read",
        {
          ...(v.conversations !== undefined ? { conversationIds: v.conversations } : {}),
          ...(v.threads !== undefined ? { threadIds: v.threads } : {}),
        },
        true,
      );
      const failedConversations = failedReadStatesOf(
        body.failedConversationReadStates,
        v.conversations,
      );
      const failedThreads = failedReadStatesOf(body.failedThreadReadStates, v.threads);
      const total = (v.conversations?.length ?? 0) + (v.threads?.length ?? 0);
      const failed = failedConversations.length + failedThreads.length;
      return answer({
        marked: failed < total,
        ...(failedConversations.length > 0 ? { failed_conversations: failedConversations } : {}),
        ...(failedThreads.length > 0 ? { failed_threads: failedThreads } : {}),
      });
    }
    default:
      throw new Error(`Google Chat has no action ${action}.`);
  }
}
