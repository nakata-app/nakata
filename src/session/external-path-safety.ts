import { lstatSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

function within(boundary: string, target: string): boolean {
  const rel = relative(boundary, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Revalidate the lexical namespace immediately around an external transcript
 * read. Discovery already rejects symlink dirents, but a descendant parent can
 * be replaced by a symlink after discovery and before open(). Walking the path
 * back through the selected home catches that swap; lexical containment also
 * prevents a crafted target from escaping the expected source root.
 */
export function externalTranscriptPathSafe(home: string, root: string, target: string): boolean {
  const homeBoundary = resolve(home);
  const rootBoundary = resolve(root);
  const destination = resolve(target);
  if (!within(homeBoundary, rootBoundary) || !within(rootBoundary, destination) || destination === rootBoundary) return false;

  let current = dirname(destination);
  while (true) {
    let stats;
    try {
      stats = lstatSync(current);
    } catch {
      return false;
    }
    if (!stats.isDirectory() || stats.isSymbolicLink()) return false;
    if (current === homeBoundary) return true;
    const parent = dirname(current);
    if (parent === current || !within(homeBoundary, parent)) return false;
    current = parent;
  }
}
