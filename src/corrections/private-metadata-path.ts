import { isAbsolute, relative, resolve, sep } from "node:path";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";

/**
 * Adaptive sidecar files share the correction store's private runtime-home
 * boundary. Refuse path escape and ANY existing symlink on the resolved lexical
 * target chain, including ancestors above the selected home (except exact
 * root-owned Darwin system aliases). Otherwise a home
 * such as /safe/link/profile (where /safe/link is a symlink) could pass a
 * home-down-only check while still redirecting private metadata elsewhere.
 */
export function assertPrivateMetadataPath(home: string, target: string): void {
  const boundary = resolve(home);
  const destination = resolve(target);
  const rel = relative(boundary, destination);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("adaptive metadata path escapes runtime home");
  }

  assertNoSymlinkAncestors(destination, "adaptive metadata");
}
