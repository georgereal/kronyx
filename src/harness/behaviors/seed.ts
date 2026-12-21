/**
 * The bundled seed of behavior profiles: the same `rules/default.json` the cloud store is seeded
 * from. Used when a run has no rule set loaded (offline, backend down, unit tests). It is data
 * compiled through the same path as a published set, never a code fallback.
 */
import seed from "../../../rules/default.json";
import { compileBehaviorProfile, parseBehaviorProfiles, type CompiledBehaviorProfile } from "./profileConfig";

export const SEED_BEHAVIOR_PROFILES: readonly CompiledBehaviorProfile[] = parseBehaviorProfiles(seed.behaviorProfiles).map(compileBehaviorProfile);
