import { PolicyLocked } from "@shared/managedPolicy";
import {
  admits,
  LOCAL_MACHINE_ID,
  type ModelSession,
  type SessionFactory,
  type SessionSpec,
} from "../session/session";
import {
  ANTIGRAVITY_CONTROL_PROFILE,
  ANTIGRAVITY_CREW_PROFILE,
  ANTIGRAVITY_WORDS,
  AntigravitySession,
  type AntigravitySessionDeps,
} from "./antigravitySession";

export {
  ANTIGRAVITY_CONTROL_PROFILE,
  ANTIGRAVITY_CREW_PROFILE,
  ANTIGRAVITY_MODEL_PROVIDER,
  ANTIGRAVITY_TOOL_ANSWER_WHOLE,
  ANTIGRAVITY_WORDS,
} from "./antigravitySession";

/**
 * The Antigravity backend's `SessionFactory` (INF-3776; Gemini Enterprise
 * First Mate seat on `seatHome`): crewmates on every signed-in account, and
 * the first mate's seat only when `seatHome` is wired and the bound account
 * is Gemini Enterprise / Google Cloud-backed. One-shot roles and consumer
 * First Mate attempts are refused before the program starts.
 */
export function createAntigravitySessionFactory(deps: AntigravitySessionDeps): SessionFactory {
  return {
    backend: "antigravity",
    controlProfile: deps.seatHome ? ANTIGRAVITY_CONTROL_PROFILE : ANTIGRAVITY_CREW_PROFILE,
    async open(spec: SessionSpec): Promise<ModelSession> {
      if (spec.binding.backend !== "antigravity") {
        throw new Error(`The Antigravity backend cannot open a ${spec.binding.backend} session.`);
      }
      if (spec.machine !== LOCAL_MACHINE_ID) {
        throw new Error(`An Antigravity session cannot run on machine ${spec.machine}.`);
      }
      const profile =
        spec.builtins === "none" && deps.seatHome
          ? ANTIGRAVITY_CONTROL_PROFILE
          : ANTIGRAVITY_CREW_PROFILE;
      if (!admits(profile, spec.needs)) {
        throw new Error("An Antigravity session cannot steer the way this session needs.");
      }
      // The program's own tools cannot be fenced (`providerFencesReaders`), so
      // a reader's session is refused before the program starts.
      if (spec.fenced) throw new Error(ANTIGRAVITY_WORDS.noReader);
      // The program loads a working copy's own Antigravity skills itself for
      // a crewmate, whereas the first mate's seat runs in its empty neutral
      // home with `inheritCustomizations: false`.
      if (spec.noRepositorySkills && spec.builtins !== "none")
        throw new PolicyLocked("disableRepositorySkills", ANTIGRAVITY_WORDS.repositorySkillsOff);
      return AntigravitySession.open(spec, deps);
    },
  };
}
