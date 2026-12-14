/** Collapse only runs of settled successful shell calls in Signature.
 * Keep failed/running commands visible so a group cannot hide a problem.
 * Return exclusive index ranges; no tool data or details are discarded. */
export function signatureShellGroups(entries, minimum = 2) {
  const groups = [];
  for (let i = 0; i < entries.length;) {
    const e = entries[i];
    const shell = (e?.name === "Bash" || e?.name === "Shell")
      && e.status === "done" && e.isError !== true;
    if (!shell) { i++; continue; }
    let end = i + 1;
    while (end < entries.length) {
      const next = entries[end];
      if (!((next?.name === "Bash" || next?.name === "Shell")
        && next.status === "done" && next.isError !== true)) break;
      end++;
    }
    if (end - i >= minimum) groups.push({ start: i, end });
    i = end;
  }
  return groups;
}
