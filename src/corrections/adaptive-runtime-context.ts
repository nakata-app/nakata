interface AdaptiveRuntimeContextEntry {
  cwd: string;
  projectId: string;
}

const contexts = new Map<string, AdaptiveRuntimeContextEntry>();
const MAX_CONTEXTS = 128;

/**
 * Process-local bridge from trusted runtime attestation to detached adaptive
 * learning. It stores only runtime identity metadata and is never persisted.
 */
export function rememberAdaptiveRuntimeContext(sessionId: string, cwd: string, projectId: string): void {
  const id = sessionId.trim();
  const directory = cwd.trim();
  const project = projectId.trim();
  if (!id || !directory || !project) return;
  contexts.delete(id);
  contexts.set(id, { cwd: directory, projectId: project });
  while (contexts.size > MAX_CONTEXTS) {
    const oldest = contexts.keys().next().value as string | undefined;
    if (!oldest) break;
    contexts.delete(oldest);
  }
}

/** Return cwd only when the session/project pair matches the trusted runtime entry. */
export function adaptiveRuntimeCwd(sessionId: string, projectId?: string): string | undefined {
  const entry = contexts.get(sessionId.trim());
  if (!entry) return undefined;
  if (projectId?.trim() && entry.projectId !== projectId.trim()) return undefined;
  return entry.cwd;
}
