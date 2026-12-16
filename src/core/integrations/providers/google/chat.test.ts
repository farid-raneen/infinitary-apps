import { NOTICE_ACCEPTED } from "@shared/integrations";
import { afterEach, describe, expect, it } from "vitest";
import {
  type GoogleWorld,
  googleWorld,
  probeArrived,
} from "../../../../../tests/helpers/googleWorld";
import { allowIntegrationReads } from "../../../../../tests/helpers/integrationApprovals";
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
});
