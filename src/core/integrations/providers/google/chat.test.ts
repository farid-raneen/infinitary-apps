import { NOTICE_ACCEPTED, PLACE_TOOL_ALWAYS } from "@shared/integrations";
import { afterEach, describe, expect, it } from "vitest";
import {
  type GoogleWorld,
  googleWorld,
  probeArrived,
} from "../../../../../tests/helpers/googleWorld";
import { allowIntegrationReads } from "../../../../../tests/helpers/integrationApprovals";
import { integrationConfirmCard } from "../../../orchestrator/integrationConfirmCard";
import { IntegrationOutcomeUnknown } from "../../binding";
import { CHAT_SCOPES, GOOGLE_SCOPES } from "./client";
import { GOOGLE_DATA_FENCE } from "./googleIntegration";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

async function signedIn(grant: readonly string[] = GOOGLE_SCOPES): Promise<GoogleWorld> {
  const world = await googleWorld(cleanup);
  world.google.knobs.consent.grant = [...grant];
  await world.integrations.signIn("google", NOTICE_ACCEPTED);
  allowIntegrationReads(world.integrations);
  await probeArrived(world);
  return world;
}

function seedChat(world: GoogleWorld) {
  world.google.chat.spaces.set("spaces/eng", {
    conversationId: "spaces/eng",
    displayName: "Engineering",
    conversationType: "NAMED_SPACE",
    lastActiveTimestamp: "2026-10-22T15:30:00Z",
    members: [
      {
        member: {
          userId: "users/1",
          displayName: "Ada Park",
          email: "ada.park@gmail.com",
          userType: "HUMAN",
        },
        role: "MANAGER",
        state: "JOINED",
      },
      {
        member: {
          userId: "users/2",
          displayName: "Lena Ortiz",
          email: "lena@example.com",
          userType: "HUMAN",
        },
        role: "MEMBER",
        state: "INVITED",
      },
    ],
  });
  world.google.chat.spaces.set("spaces/dm-lena", {
    conversationId: "spaces/dm-lena",
    displayName: "Lena Ortiz",
    conversationType: "DIRECT_MESSAGE",
    lastActiveTimestamp: "2026-10-22T15:45:00Z",
    members: [
      {
        member: {
          userId: "users/2",
          displayName: "Lena Ortiz",
          email: "lena@example.com",
          userType: "HUMAN",
        },
        role: "MEMBER",
        state: "JOINED",
      },
    ],
  });
  world.google.chat.messages.push(
    {
      messageId: "spaces/eng/messages/m1",
      conversationId: "spaces/eng",
      threadId: "spaces/eng/threads/t1",
      createTime: "2026-10-22T15:00:00Z",
      plaintextBody: "Deploy checklist ready for review.",
      threadedReply: false,
      sender: {
        userId: "users/2",
        displayName: "Lena Ortiz",
        email: "lena@example.com",
        userType: "HUMAN",
      },
      unread: true,
      mentionsMe: true,
      reactionSummaries: [{ emoji: "👍", count: 2 }],
    },
    {
      messageId: "spaces/eng/messages/m2",
      conversationId: "spaces/eng",
      threadId: "spaces/eng/threads/t2",
      createTime: "2026-10-22T15:30:00Z",
      plaintextBody: "Standup notes posted.",
      threadedReply: false,
      sender: {
        userId: "users/1",
        displayName: "Ada Park",
        email: "ada.park@gmail.com",
        userType: "HUMAN",
      },
    },
  );
}

function unfence(text: string): Record<string, unknown> {
  const match =
    /\[\[google-data fence=[a-f0-9]+ read=[^\]]+\]\]\n([\s\S]*?)\n\[\[\/google-data fence=[a-f0-9]+\]\]/.exec(
      text,
    );
  if (!match?.[1]) throw new Error(`Expected google-data fence in: ${text}`);
  return JSON.parse(match[1]) as Record<string, unknown>;
}

describe("Google Chat on the Google row (SCR-84)", () => {
  it("runs read actions fenced under google-data with 30-day retention and zero leaked tokens", async () => {
    const world = await signedIn();
    seedChat(world);
    const caller = world.integrations.forTask("task-1");

    const spaces = await caller.call(
      "Google",
      "search_chat_conversations",
      { query: "Eng" },
      undefined,
      "Find the engineering space.",
    );
    expect(spaces.refused).toBeUndefined();
    expect(spaces.text).toContain(`[[${GOOGLE_DATA_FENCE} fence=`);
    expect(unfence(spaces.text)).toEqual({
      conversations: [
        {
          id: "spaces/eng",
          name: "Engineering",
          type: "NAMED_SPACE",
          last_active: "2026-10-22T15:30:00Z",
        },
      ],
    });

    const dm = await caller.call(
      "Google",
      "search_chat_conversations",
      { participants: ["lena@example.com"] },
      undefined,
      "Find Lena's DM.",
    );
    expect(unfence(dm.text)).toEqual({
      conversations: [
        {
          id: "spaces/dm-lena",
          name: "Lena Ortiz",
          type: "DIRECT_MESSAGE",
          last_active: "2026-10-22T15:45:00Z",
        },
      ],
    });

    const members = await caller.call(
      "Google",
      "list_chat_memberships",
      { conversation: "spaces/eng", filter: "all" },
      undefined,
      "List space members.",
    );
    expect(unfence(members.text)).toEqual({
      memberships: [
        {
          member: {
            id: "users/1",
            name: "Ada Park",
            email: "ada.park@gmail.com",
            type: "HUMAN",
          },
          role: "MANAGER",
          state: "JOINED",
        },
        {
          member: {
            id: "users/2",
            name: "Lena Ortiz",
            email: "lena@example.com",
            type: "HUMAN",
          },
          role: "MEMBER",
          state: "INVITED",
        },
      ],
    });

    const listed = await caller.call(
      "Google",
      "list_chat_messages",
      { conversation: "spaces/eng", thread: "spaces/eng/threads/t1" },
      undefined,
      "Read thread messages.",
    );
    expect(unfence(listed.text)).toEqual({
      messages: [
        {
          id: "spaces/eng/messages/m1",
          thread: "spaces/eng/threads/t1",
          created: "2026-10-22T15:00:00Z",
          sender: {
            id: "users/2",
            name: "Lena Ortiz",
            email: "lena@example.com",
            type: "HUMAN",
          },
          text: "Deploy checklist ready for review.",
          threaded_reply: false,
          reactions: [{ emoji: "👍", count: 2 }],
        },
      ],
    });

    const searched = await caller.call(
      "Google",
      "search_chat_messages",
      { keywords: ["checklist"], unread: true, mentions_me: true },
      undefined,
      "Find unread mentions.",
    );
    expect(unfence(searched.text)).toMatchObject({
      messages: [{ id: "spaces/eng/messages/m1", text: "Deploy checklist ready for review." }],
    });

    // No issued Google token ever escapes into any answer.
    for (const token of world.google.issued()) {
      expect(spaces.text).not.toContain(token);
      expect(listed.text).not.toContain(token);
      expect(searched.text).not.toContain(token);
    }
  });

  it("refuses Chat actions cleanly when Chat scopes were not granted while Gmail and Calendar keep working", async () => {
    const withoutChat = GOOGLE_SCOPES.filter((scope) => !CHAT_SCOPES.includes(scope));
    const world = await signedIn(withoutChat);
    const row = world.integrations.view().integrations.find((entry) => entry.kind === "google");
    expect(row?.client?.withoutChat).toBe(true);

    const before = world.google.calls("chat").length;
    const caller = world.integrations.forTask("task-1");
    const result = await caller.call(
      "Google",
      "search_chat_conversations",
      { query: "Eng" },
      undefined,
      "Find spaces.",
    );
    expect(result.refused).toBe("refused");
    expect(result.text).toContain("Google Chat was not added");
    expect(world.google.calls("chat")).toHaveLength(before);

    // Gmail still works normally on the same sign-in.
    const mail = await caller.call("Google", "search_mail", { max: 1 }, undefined, "Check mail.");
    expect(mail.refused).toBeUndefined();
  });

  it("enforces space-scoped Allow for this task on send_chat_message and relays Google elicitation", async () => {
    const world = await signedIn();
    seedChat(world);
    const caller = world.integrations.forTask("task-1");
    const asksOf = () =>
      (world.tasks.get("task-1")?.delivery?.writeAsks ?? []).filter(
        (entry) => entry.kind === "integration",
      );

    // First send in spaces/eng waits for captain approval.
    const pending = await caller.call(
      "Google",
      "send_chat_message",
      { conversation: "spaces/eng", text: "Deploying now." },
      undefined,
      "Notify engineering.",
    );
    expect(pending.refused).toBe("refused");
    expect(world.google.chat.sent).toHaveLength(0);

    const askId = asksOf().find((entry) => entry.action === "send_chat_message")?.id;
    expect(askId).toBeTruthy();

    // Captain clicks Allow for this task -> sends to spaces/eng and keeps space-scoped allowance.
    const approved = await world.integrations.sendAsk("task-1", askId ?? "", "task");
    expect(approved.outcome).toEqual({ kind: "ran" });
    expect(world.google.chat.sent).toEqual([
      { conversationId: "spaces/eng", messageText: "Deploying now." },
    ]);

    // A second send in the same space runs at once under the task allowance.
    const second = await caller.call(
      "Google",
      "send_chat_message",
      {
        conversation: "spaces/eng",
        thread: "spaces/eng/threads/t1",
        text: "Finished deploy.",
      },
      undefined,
      "Follow up in engineering.",
    );
    expect(second.refused).toBeUndefined();
    expect(world.google.chat.sent).toHaveLength(2);

    // A send in a DIFFERENT space still asks the captain.
    const other = await caller.call(
      "Google",
      "send_chat_message",
      { conversation: "spaces/dm-lena", text: "Hi Lena." },
      undefined,
      "DM Lena.",
    );
    expect(other.refused).toBe("refused");
    expect(world.google.chat.sent).toHaveLength(2);

    // Google elicitation on mark_chat_read relays Google's question and retries with the pick.
    world.google.knobs.confirm.add("mark_as_read");
    const markPending = await caller.call(
      "Google",
      "mark_chat_read",
      { conversations: ["spaces/eng"] },
      undefined,
      "Mark engineering read.",
    );
    expect(markPending.refused).toBe("refused");
    const confirmAsk = asksOf().find((entry) => entry.action === "mark_chat_read");
    expect(confirmAsk?.confirm?.asker).toBe("Google Chat");
    expect(confirmAsk?.confirm?.tool).toBe("mark_as_read");

    const confirmed = await world.integrations.sendAsk(
      "task-1",
      confirmAsk?.id ?? "",
      "once",
      "ALLOW_ONCE",
    );
    expect(confirmed.outcome).toEqual({ kind: "ran" });
    expect(world.google.chat.markedRead).toEqual([
      { conversationIds: ["spaces/eng"], threadIds: [] },
    ]);
  });

  it("reports IntegrationOutcomeUnknown when the connection drops after send_message leaves", async () => {
    const world = await signedIn();
    world.google.knobs.afterTaking.push("drop");
    const id = world.integrations.view().integrations[0]?.id ?? "";
    await expect(
      world.binding.call(
        id,
        "send_chat_message",
        { conversation: "spaces/eng", text: "Hello?" },
        { kind: "task", taskId: "task-1" },
      ),
    ).rejects.toBeInstanceOf(IntegrationOutcomeUnknown);
  });

  it("reports disabled chatmcp.googleapis.com in client.mcp.allOff with an enable link", async () => {
    const world = await googleWorld(cleanup);
    world.google.knobs.off.add("chat");
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);

    const row = world.integrations.view().integrations.find((entry) => entry.kind === "google");
    expect(row?.client?.mcp?.refused).toBe("service");
    expect(row?.client?.mcp?.allOff).toEqual(["chat"]);
    expect(row?.client?.mcp?.off).toBeUndefined();
    expect(row?.client?.mcp?.link).toContain("apiid=chatmcp.googleapis.com");
  });

  it("rejects a thread belonging to a different conversation in send_chat_message and list_chat_messages", async () => {
    const world = await signedIn();
    seedChat(world);
    const caller = world.integrations.forTask("task-1");

    const badList = await caller.call(
      "Google",
      "list_chat_messages",
      { conversation: "spaces/eng", thread: "spaces/dm-lena/threads/t1" },
      undefined,
      "Read thread.",
    );
    expect(badList.refused).toBe("invalid");
    expect(badList.text).toContain("thread must belong to conversation");

    const badSend = await caller.call(
      "Google",
      "send_chat_message",
      {
        conversation: "spaces/eng",
        thread: "spaces/dm-lena/threads/t1",
        text: "Cross-space attempt.",
      },
      undefined,
      "Send reply.",
    );
    expect(badSend.refused).toBe("invalid");
    expect(badSend.text).toContain("thread must belong to conversation");
    expect(world.google.chat.sent).toHaveLength(0);
  });

  it("enforces combined 10-item cap on mark_chat_read and returns marked: false when all items fail", async () => {
    const world = await signedIn();
    const caller = world.integrations.forTask("task-1");

    const tooMany = await caller.call(
      "Google",
      "mark_chat_read",
      {
        conversations: [
          "spaces/s1",
          "spaces/s2",
          "spaces/s3",
          "spaces/s4",
          "spaces/s5",
          "spaces/s6",
        ],
        threads: [
          "spaces/s1/threads/t1",
          "spaces/s1/threads/t2",
          "spaces/s1/threads/t3",
          "spaces/s1/threads/t4",
          "spaces/s1/threads/t5",
        ],
      },
      undefined,
      "Mark 11 items read.",
    );
    expect(tooMany.refused).toBe("invalid");
    expect(tooMany.text).toContain("at most 10");

    // Partial failure against live 0-based index map: one succeeds, one fails -> marked: true.
    const partial = await caller.call(
      "Google",
      "mark_chat_read",
      { conversations: ["spaces/eng", "spaces/missing"] },
      undefined,
      "Mark two spaces read, one missing.",
    );
    expect(partial.refused).toBeUndefined();
    expect(unfence(partial.text)).toEqual({
      marked: true,
      failed_conversations: [{ id: "spaces/missing", error: "NOT_FOUND" }],
    });

    // Total failure against live 0-based index maps: every conversation and thread fails -> marked: false.
    world.google.knobs.failChatMarkRead = true;
    const failed = await caller.call(
      "Google",
      "mark_chat_read",
      { conversations: ["spaces/missing"], threads: ["spaces/missing/threads/t9"] },
      undefined,
      "Mark missing space and thread read.",
    );
    expect(failed.refused).toBeUndefined();
    expect(unfence(failed.text)).toEqual({
      marked: false,
      failed_conversations: [{ id: "spaces/missing", error: "NOT_FOUND" }],
      failed_threads: [{ id: "spaces/missing/threads/t9", error: "NOT_FOUND" }],
    });
  });

  it("supports space-scoped Always allow here and surfaces placeKept for send_chat_message elicitations", async () => {
    const world = await signedIn();
    seedChat(world);
    const caller = world.integrations.forTask("task-1");
    const asksOf = () =>
      (world.tasks.get("task-1")?.delivery?.writeAsks ?? []).filter(
        (entry) => entry.kind === "integration",
      );

    // Trigger send_chat_message with Google's own elicitation enabled on send_message.
    world.google.knobs.confirm.add("send_message");
    await caller.call(
      "Google",
      "send_chat_message",
      { conversation: "spaces/eng", text: "Release cut." },
      undefined,
      "Announce release.",
    );
    const sendAsk = asksOf().find((entry) => entry.action === "send_chat_message");
    expect(sendAsk).toBeDefined();

    // Captain clicks Always allow here (scoped to spaces/eng); Google then asks its own confirmation.
    const firstStep = await world.integrations.sendAsk("task-1", sendAsk?.id ?? "", "always");
    expect(firstStep.outcome.kind).toBe("refused");

    const confirmAsk = asksOf().find(
      (entry) => entry.action === "send_chat_message" && entry.confirm !== undefined,
    );
    expect(confirmAsk?.confirm?.asker).toBe("Google Chat");
    expect(confirmAsk?.confirm?.tool).toBe("send_message");

    // Confirmation card defaults to ALLOW_TOOL_ALWAYS for send_chat_message under Asks you.
    const card = integrationConfirmCard(
      confirmAsk as Parameters<typeof integrationConfirmCard>[0],
      { id: "task-1", title: "Answer Lena" },
      { actionRule: "ask" },
    );
    const defaultBtn = card.actions.find((action) => action.default);
    expect(defaultBtn?.effect).toMatchObject({ pick: PLACE_TOOL_ALWAYS });

    // Captain picks ALLOW_TOOL_ALWAYS -> message sends and Settings surfaces placeKept on send_chat_message.
    const confirmed = await world.integrations.sendAsk(
      "task-1",
      confirmAsk?.id ?? "",
      "once",
      PLACE_TOOL_ALWAYS,
    );
    expect(confirmed.outcome).toEqual({ kind: "ran" });
    expect(world.google.chat.sent).toHaveLength(1);

    const sendAction = world.integrations
      .view()
      .integrations.find((entry) => entry.kind === "google")
      ?.actions.find((action) => action.name === "send_chat_message");
    expect(sendAction?.placeKept).toMatchObject({ asker: "Google Chat" });

    // Always allow here covers spaces/eng on a second call without asking, while spaces/dm-lena still asks.
    world.google.knobs.confirm.clear();
    const again = await caller.call(
      "Google",
      "send_chat_message",
      { conversation: "spaces/eng", text: "Follow up." },
      undefined,
      "Follow up in engineering.",
    );
    expect(again.refused).toBeUndefined();
    expect(world.google.chat.sent).toHaveLength(2);

    const otherSpace = await caller.call(
      "Google",
      "send_chat_message",
      { conversation: "spaces/dm-lena", text: "Hi Lena." },
      undefined,
      "DM Lena.",
    );
    expect(otherSpace.refused).toBe("refused");
    expect(world.google.chat.sent).toHaveLength(2);
  });
});
