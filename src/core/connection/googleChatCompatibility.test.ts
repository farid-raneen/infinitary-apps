import {
  type IntegrationsView,
  integrationClientViewSchema,
  integrationsViewSchema,
  integrationViewSchema,
} from "@shared/integrations";
import { expect, it } from "vitest";
import { z } from "zod";
import { connectClient } from "../../../tests/helpers/connectionClient";
import { home } from "../../../tests/helpers/connectionHome";
import type { CoreDispatch } from "../dispatcher";

const olderClient = integrationClientViewSchema
  .omit({ withoutChat: true, mcp: true })
  .extend({
    mcp: integrationClientViewSchema.shape.mcp.unwrap().omit({ allOff: true }).strict().optional(),
  })
  .strict();

const olderView = integrationsViewSchema.extend({
  integrations: z.array(
    integrationViewSchema
      .omit({ client: true })
      .extend({ client: olderClient.optional() })
      .strict(),
  ),
});

it("strips Google Chat client fields for an older view without google-chat and keeps them for a current view", async () => {
  const link = "https://console.cloud.google.com/flows/enableapi?apiid=chatmcp.googleapis.com";
  const listed: IntegrationsView = {
    integrations: [
      {
        id: "google",
        kind: "google",
        name: "Google",
        account: "ada@example.com",
        health: "ok",
        paused: false,
        client: {
          kept: true,
          withoutChat: true,
          mcp: {
            refused: "service",
            allOff: ["chat"],
            link,
          },
        },
        actions: [],
      },
    ],
    addable: [],
  };
  const withMixedOff: IntegrationsView = {
    integrations: [
      {
        id: "google",
        kind: "google",
        name: "Google",
        account: "ada@example.com",
        health: "ok",
        paused: false,
        client: {
          kept: true,
          mcp: {
            refused: "service",
            services: ["calendar"],
            off: ["calendar"],
            allOff: ["calendar", "chat"],
            link,
          },
        },
        actions: [],
      },
    ],
    addable: [],
  };
  let currentList: IntegrationsView = listed;
  const at = await home({
    dispatch: (async (channel) => {
      if (channel === "inf:integrations:list") return currentList;
      throw new Error("Unexpected request");
    }) as CoreDispatch,
  });
  const grant = await at.join();
  const baseChanges = ["mcp-command-edit", "integration-sign-in-attempts", "integration-runs-at"];
  const older = await connectClient(grant, { changes: baseChanges });
  const current = await connectClient(grant, { changes: [...baseChanges, "google-chat"] });

  // Chat-only refusal: older view drops withoutChat and omits mcp entirely so it never renders empty off.
  const olderChatOnly = olderView.parse(await older.invoke("inf:integrations:list", []));
  expect(olderChatOnly.integrations[0]?.client).toEqual({ kept: true });
  expect(await current.invoke("inf:integrations:list", [])).toEqual(listed);

  // Mixed refusal pushed over inf:integrations: older view strips allOff but retains off and services.
  currentList = withMixedOff;
  at.events.emit("inf:integrations", withMixedOff);
  const pushedOlder = olderView.parse(
    (await older.push((push) => push.channel === "inf:integrations")).payload,
  );
  expect(pushedOlder.integrations[0]?.client).toEqual({
    kept: true,
    mcp: { refused: "service", services: ["calendar"], off: ["calendar"], link },
  });
  expect((await current.push((push) => push.channel === "inf:integrations")).payload).toEqual(
    withMixedOff,
  );

  await older.close();
  await current.close();
});
