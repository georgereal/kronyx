/**
 * The profile registry as its own module — index.ts and profiles.ts both
 * import from here, so registration order never depends on import hoisting.
 */

import type { BehaviorProfile } from "./index";

const profiles: BehaviorProfile[] = [];

export function registerBehaviorProfile(profile: BehaviorProfile): void {
	profiles.push(profile);
}

export function registeredProfiles(): readonly BehaviorProfile[] {
	return profiles;
}
