import { ANTIGRAVITY_PROVIDER_ID } from "@shared/antigravity";
import * as m from "@shared/i18n/messages.generated";
import { setAntigravityAccountModeForTests } from "@shared/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeAccountCards } from "./claudeAccountCards";

beforeEach(() => setAntigravityAccountModeForTests("one_active"));
afterEach(() => setAntigravityAccountModeForTests(undefined));

type Card = {
  id: string;
  title: string;
  body?: string;
  actions?: { id: string; label?: string; default?: boolean; effect?: unknown }[];
};

function world() {
  const state = {
    accounts: [
      { id: "acct_max", label: "alex@example.com", enabled: true },
      { id: "acct_seat", label: "alex@work.example", enabled: true },
    ],
    terminal: new Set<string>(),
    access: new Set<string>(),
    spent: new Set<string>(),
    waiting: new Map<string, { id: string; title: string; project: string | null }[]>(),
    /** The account with room for one project's work off another, by `from:project`. */
    room: new Map<string, string>(),
    organizations: { acct_max: "Alex's Individual Org" } as Record<string, string>,
    up: new Map<string, Card>(),
    withdrawn: [] as string[],
  };
  const cards = new ClaudeAccountCards({
    accounts: () => state.accounts,
    organization: (id) => state.organizations[id],
    onTerminalLogin: (id) => state.terminal.has(id),
    onAccess: (id) => state.access.has(id),
    spent: (id) => state.spent.has(id),
    waitingOn: (id) => state.waiting.get(id) ?? [],
    roomElsewhere: (from, project) => state.room.get(`${from}:${project}`),
    cards: {
      raiseHostCard: (card) => {
        state.up.set(card.id, card as Card);
      },
      withdrawHostCard: (id) => {
        state.up.delete(id);
        state.withdrawn.push(id);
      },
    },
  });
  return { state, cards };
}

// The captain's claude-folder answer: an account connected before the update
// keeps the Terminal's login until one sign-in the app asks for on a card.
describe("the card asking an older Claude account to sign in once more", () => {
  it("asks once for an account still on the Terminal's login, and withdraws once it has its own folder", () => {
    const { state, cards } = world();
    state.terminal.add("acct_max");
    cards.sync();
    const card = state.up.get("card-claude-own-folder-acct_max");
    expect(card?.title).toBe("Sign in to alex@example.com once more");
    // The approved plan: it names the row's email and organization, so the
    // captain signs in as the same person.
    expect(card?.body).toContain("Sign in as alex@example.com in Alex&#39;s Individual Org");
    expect(card?.actions?.[0]?.effect).toEqual({
      kind: "host",
      op: "restore-account",
      arg: "acct_max",
    });
    // Put away by the captain, it is not raised again while nothing changed.
    state.up.clear();
    cards.sync();
    expect(state.up.size).toBe(0);
    state.terminal.delete("acct_max");
    cards.sync();
    expect(state.withdrawn).toContain("card-claude-own-folder-acct_max");
  });

  // The card is the only way to that sign-in, so a sign-in that leaves the
  // account on the Terminal's login must raise it again.
  it("asks again after a sign-in that left the account on the Terminal's login", () => {
    const { state, cards } = world();
    state.terminal.add("acct_max");
    cards.sync();
    // The card's click answers it; the sign-in it starts is refused.
    state.up.clear();
    cards.signInEnded("acct_max");
    expect(state.up.get("card-claude-own-folder-acct_max")?.title).toBe(
      "Sign in to alex@example.com once more",
    );
    // The next sign-in moves it: the card goes, and is not raised again.
    state.terminal.delete("acct_max");
    cards.signInEnded("acct_max");
    expect(state.up.has("card-claude-own-folder-acct_max")).toBe(false);
    expect(state.withdrawn).toContain("card-claude-own-folder-acct_max");
  });

  it("never asks an account that runs on access set up for Claude Code", () => {
    const { state, cards } = world();
    state.terminal.add("acct_max");
    state.access.add("acct_max");
    cards.sync();
    expect(state.up.size).toBe(0);
  });

  it("asks an Antigravity account on the Terminal's sign-in once, and withdraws once it moves", () => {
    const { state, cards } = world();
    (state.accounts as { id: string; label: string; enabled: boolean; providerId?: string }[]).push(
      {
        id: "acct_agy",
        label: "Antigravity",
        enabled: true,
        providerId: ANTIGRAVITY_PROVIDER_ID,
      },
    );
    state.terminal.add("acct_agy");
    cards.sync();
    const card = state.up.get("card-antigravity-own-folder-acct_agy");
    expect(card?.title).toBe("Sign in to Antigravity once more");
    expect(card?.body).toContain("Each Antigravity account now keeps its own folder");
    expect(card?.actions?.[0]?.effect).toEqual({
      kind: "host",
      op: "restore-account",
      arg: "acct_agy",
    });
    state.terminal.delete("acct_agy");
    cards.sync();
    expect(state.withdrawn).toContain("card-antigravity-own-folder-acct_agy");
  });
});

// The captain's claude-midtask answer: work whose account ran out waits for
// the reset, and the app offers the move on a card.
describe("the card offering to move waiting Claude work", () => {
  it("offers the move to the account with room, naming the work, and goes when the account serves again", () => {
    const { state, cards } = world();
    state.accounts.push({ id: "acct_pro", label: "alex+pro@example.com", enabled: true });
    state.spent.add("acct_max");
    state.waiting.set("acct_max", [
      { id: "t-fix-the-login-timeout", title: "Fix the login timeout", project: "site" },
    ]);
    state.room.set("acct_max:site", "acct_pro");
    cards.sync();
    const card = state.up.get("card-claude-switch-acct_max");
    expect(card?.title).toBe("Move waiting Claude work to alex+pro@example.com?");
    expect(card?.body).toContain("Fix the login timeout");
    expect(card?.actions?.map((action) => action.id)).toEqual(["move", "keep-waiting"]);
    expect(card?.actions?.[0]?.effect).toEqual({
      kind: "host",
      op: "switch-claude-account",
      arg: "acct_max:acct_pro:t-fix-the-login-timeout",
    });
    // Put away by the captain, it is not raised again while the work still waits.
    state.up.clear();
    cards.sync();
    expect(state.up.size).toBe(0);
    state.spent.delete("acct_max");
    cards.sync();
    expect(state.withdrawn).toContain("card-claude-switch-acct_max");
  });

  // The captain's ask (docs/subscriptions-tab.md, "Use on"): no click
  // crosses a limit, so the card's Move names the work it shows, and an
  // offer whose account or work changed is raised again or withdrawn.
  it("raises the card again when the work it offers changes, and withdraws it once no account has room", () => {
    const { state, cards } = world();
    state.accounts.push({ id: "acct_pro", label: "alex+pro@example.com", enabled: true });
    state.spent.add("acct_max");
    state.waiting.set("acct_max", [
      { id: "t-login", title: "Fix the login timeout", project: "site" },
    ]);
    state.room.set("acct_max:site", "acct_pro");
    cards.sync();
    const arg = () => state.up.get("card-claude-switch-acct_max")?.actions?.[0]?.effect;
    expect(arg()).toMatchObject({ arg: "acct_max:acct_pro:t-login" });

    state.waiting.set("acct_max", [
      { id: "t-login", title: "Fix the login timeout", project: "site" },
      { id: "t-footer", title: "Update the footer", project: "site" },
    ]);
    cards.sync();
    expect(arg()).toMatchObject({ arg: "acct_max:acct_pro:t-login,t-footer" });
    expect(state.up.get("card-claude-switch-acct_max")?.body).toContain("Update the footer");

    state.room.delete("acct_max:site");
    cards.sync();
    expect(state.up.has("card-claude-switch-acct_max")).toBe(false);
    expect(state.withdrawn).toEqual(["card-claude-switch-acct_max"]);
  });

  // The captain's ask (docs/subscriptions-tab.md, "Use on"): each task's
  // project reads its own room, so the card offers the account that takes
  // the most of the work and names only the work it takes.
  it("offers the account that takes the most waiting work, naming only that work", () => {
    const { state, cards } = world();
    state.accounts.push({ id: "acct_pro", label: "alex+pro@example.com", enabled: true });
    state.spent.add("acct_max");
    state.waiting.set("acct_max", [
      { id: "t-fix-the-login-timeout", title: "Fix the login timeout", project: "acme" },
      { id: "t-write-the-release-notes", title: "Write the release notes", project: "site" },
      { id: "t-update-the-footer", title: "Update the footer", project: "site" },
    ]);
    state.room.set("acct_max:acme", "acct_seat");
    state.room.set("acct_max:site", "acct_pro");
    cards.sync();
    const card = state.up.get("card-claude-switch-acct_max");
    expect(card?.title).toBe("Move waiting Claude work to alex+pro@example.com?");
    expect(card?.body).toContain("Write the release notes");
    expect(card?.body).toContain("Update the footer");
    expect(card?.body).not.toContain("Fix the login timeout");
  });

  it("offers nothing while no other account has room, or nothing waits", () => {
    const { state, cards } = world();
    state.spent.add("acct_max");
    state.waiting.set("acct_max", [
      { id: "t-fix-the-login-timeout", title: "Fix the login timeout", project: "site" },
    ]);
    cards.sync();
    expect(state.up.size).toBe(0);
    state.waiting.clear();
    state.room.set("acct_max:site", "acct_seat");
    cards.sync();
    expect(state.up.size).toBe(0);
  });

  // INF-9071 part 1: generalized one-active switch card for Antigravity across
  // healthy (no card), spent, paused, and paused-to-removed transitions.
  it("raises accurate Make active switch cards for spent, paused, and removed one-active accounts, and none while neither spent nor paused", () => {
    const up = new Map<string, Card>();
    const withdrawn: string[] = [];
    const spent = new Set<string>();
    let accounts = [
      { id: "acct_ag1", label: "Personal", enabled: true, providerId: ANTIGRAVITY_PROVIDER_ID },
      { id: "acct_ag2", label: "Work", enabled: true, providerId: ANTIGRAVITY_PROVIDER_ID },
    ];
    let removedWaiting: {
      from: string;
      providerId: string;
      tasks: { id: string; title: string; project: string | null }[];
    }[] = [];
    const cards = new ClaudeAccountCards({
      accounts: () => accounts,
      organization: () => undefined,
      onTerminalLogin: () => false,
      onAccess: () => false,
      spent: (id) => spent.has(id),
      waitingOn: (id) =>
        id === "acct_ag1"
          ? [{ id: "t-build", title: "Build the settings view", project: "site" }]
          : [],
      roomElsewhere: (from) => (from === "acct_ag1" ? "acct_ag2" : undefined),
      removedWaiting: () => removedWaiting,
      cards: {
        raiseHostCard: (card) => {
          up.set(card.id, card);
        },
        withdrawHostCard: (id) => {
          up.delete(id);
          withdrawn.push(id);
        },
      },
    });
    // Enabled, unspent active account: no switch card.
    cards.sync();
    expect(up.size).toBe(0);

    // Spent active account (no_headroom): raises "Make Work the active Antigravity account?".
    spent.add("acct_ag1");
    cards.sync();
    const spentCard = up.get("card-claude-switch-acct_ag1");
    expect(spentCard?.title).toBe("Make Work the active Antigravity account?");
    expect(spentCard?.body).toContain("ran out of allowance");
    expect(spentCard?.body).toContain("Build the settings view");
    expect(spentCard?.body).toContain("start a new conversation");
    expect(spentCard?.actions?.map((a) => [a.id, a.label, a.default ?? false])).toEqual([
      ["move", "Make Work active", true],
      ["keep-waiting", "Keep waiting", false],
    ]);

    // Once active account serves again, card withdraws.
    spent.delete("acct_ag1");
    cards.sync();
    expect(up.size).toBe(0);
    expect(withdrawn).toEqual(["card-claude-switch-acct_ag1"]);

    // Paused active account: raises card with paused wording (not "ran out of allowance").
    accounts = [
      { id: "acct_ag1", label: "Personal", enabled: false, providerId: ANTIGRAVITY_PROVIDER_ID },
      { id: "acct_ag2", label: "Work", enabled: true, providerId: ANTIGRAVITY_PROVIDER_ID },
    ];
    cards.sync();
    const pausedCard = up.get("card-claude-switch-acct_ag1");
    expect(pausedCard?.title).toBe("Make Work the active Antigravity account?");
    expect(pausedCard?.body).toContain("Personal is paused, so this work is waiting:");
    expect(pausedCard?.body).not.toContain("ran out of allowance");

    // Removed active account with the SAME waiting task: reason change in offerKey
    // re-raises the card with removed wording in place of the paused wording.
    accounts = [
      { id: "acct_ag2", label: "Work", enabled: true, providerId: ANTIGRAVITY_PROVIDER_ID },
    ];
    removedWaiting = [
      {
        from: "acct_ag1",
        providerId: ANTIGRAVITY_PROVIDER_ID,
        tasks: [{ id: "t-build", title: "Build the settings view", project: "site" }],
      },
    ];
    cards.sync();
    const removedCard = up.get("card-claude-switch-acct_ag1");
    expect(removedCard?.title).toBe("Make Work the active Antigravity account?");
    expect(removedCard?.body).toContain(
      "The active Antigravity account was removed, so this work is waiting:",
    );
    expect(removedCard?.body).not.toContain("is paused");
  });

  // INF-9078 captain choice (resumed-none-active): whenever work waits on a
  // one-active provider with no active account (e.g. after pausing and resuming
  // the only account), raise the switch card offering any account with room,
  // including the resumed one, and withdraw once an account is active again.
  it("raises a Make active card when work waits with no active one-active account, including a resumed sole account", () => {
    const up = new Map<string, Card>();
    const withdrawn: [string, string][] = [];
    let activeId: string | undefined;
    let enabled = false;
    const cards = new ClaudeAccountCards({
      accounts: () => [
        { id: "acct_ag1", label: "Personal", enabled, providerId: ANTIGRAVITY_PROVIDER_ID },
      ],
      organization: () => undefined,
      onTerminalLogin: () => false,
      onAccess: () => false,
      spent: () => false,
      activeAccount: () => activeId,
      waitingOn: (id) =>
        id === "acct_ag1"
          ? [{ id: "t-build", title: "Build the settings view", project: "site" }]
          : [],
      roomElsewhere: (from, _project, opts) => {
        if (!enabled) return undefined;
        return opts?.includeSelf || from !== "acct_ag1" ? "acct_ag1" : undefined;
      },
      cards: {
        raiseHostCard: (card) => {
          up.set(card.id, card);
        },
        withdrawHostCard: (id, reason) => {
          up.delete(id);
          withdrawn.push([id, reason]);
        },
      },
    });
    // While paused and sole account, no account has room -> no card.
    cards.sync();
    expect(up.size).toBe(0);

    // Captain resumes the sole account (still none active): one per-provider card offers Personal itself,
    // and its room line says waiting work carries on there (never "Moved tasks start a new conversation").
    enabled = true;
    cards.sync();
    expect(up.size).toBe(1);
    const card = up.get(`card-claude-switch-${ANTIGRAVITY_PROVIDER_ID}`);
    expect(card?.title).toBe("Make Personal the active Antigravity account?");
    expect(card?.body).toContain("No Antigravity account is active, so this work is waiting:");
    expect(card?.body).toContain("Build the settings view");
    expect(card?.body).toContain("Waiting work carries on there.");
    expect(card?.body).not.toContain("start a new conversation");
    expect(card?.actions?.map((a) => [a.id, a.label, a.default ?? false])).toEqual([
      ["move", "Make Personal active", true],
      ["keep-waiting", "Keep waiting", false],
    ]);

    // Once Personal becomes active again, the card withdraws with "Nothing waits on it now."
    activeId = "acct_ag1";
    cards.sync();
    expect(up.size).toBe(0);
    expect(withdrawn).toEqual([
      [`card-claude-switch-${ANTIGRAVITY_PROVIDER_ID}`, m.cardClaudeSwitchNothingWaits()],
    ]);
  });
});
