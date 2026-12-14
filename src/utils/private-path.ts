import { lstatSync, readlinkSync, type Stats } from "node:fs";
import { dirname, resolve } from "node:path";

// Darwin installs these root-owned aliases. Accepting only the exact OS mapping
// preserves normal /tmp and /var runtime homes without trusting arbitrary links.
const DARWIN_ROOT_ALIASES: Readonly<Record<string, string>> = {
  "/tmp": "/private/tmp",
  "/var": "/private/var",
  "/etc": "/private/etc",
};
function isSystemAlias(path: string, stat: Stats): boolean {
  const target = DARWIN_ROOT_ALIASES[path];
  if (process.platform !== "darwin" || target === undefined || stat.uid !== 0) return false;
  if (resolve(dirname(path), readlinkSync(path)) !== target) return false;
  const destination = lstatSync(target, { throwIfNoEntry: false });
  return destination !== undefined && destination.isDirectory() && destination.uid === 0;
}

/** Preflight only: callers still own their open/fstat/atomic-write guarantees. */
export function assertNoSymlinkAncestors(path: string, label: string): void {
  const chain: string[] = [];
  for (let entry = resolve(path); ; entry = dirname(entry)) {
    chain.push(entry);
    if (dirname(entry) === entry) break;
  }
  for (const entry of chain.reverse()) {
    // lstat also sees dangling symlinks; existsSync silently follows and misses them.
    const stat = lstatSync(entry, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() && !isSystemAlias(entry, stat)) {
      throw new Error(`${label} refuses symlink: ${entry}`);
    }
  }
}
