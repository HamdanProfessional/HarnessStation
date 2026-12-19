/**
 * Multi-file, exact-text patching for the `apply_patch` tool.
 *
 * The model supplies the exact text it expects to replace, once per change.
 * Every change is validated against the *current* content first; if any file is
 * missing, or a snippet is absent or ambiguous, nothing is written. That
 * all-or-nothing rule is what makes a multi-file edit safer than a sequence of
 * `edit_file` calls that can strand the workspace halfway through.
 */

export interface PatchChange {
  path: string;
  oldText: string;
  newText: string;
}

export interface PatchPlan {
  path: string;
  /** Content to write after every change for this path has been applied. */
  content: string;
}

export interface PatchResult {
  plans: PatchPlan[];
  errors: string[];
}

/** Apply exact-text changes to an in-memory file map. Pure, so it is testable. */
export function planPatches(files: Record<string, string>, changes: PatchChange[]): PatchResult {
  const errors: string[] = [];
  const working = new Map<string, string>(Object.entries(files));
  const touched = new Set<string>();

  for (const [i, change] of changes.entries()) {
    const path = String(change.path ?? "").trim();
    const oldText = String(change.oldText ?? "");
    const newText = String(change.newText ?? "");
    if (!path) {
      errors.push(`Change ${i + 1}: missing path.`);
      continue;
    }
    if (!oldText) {
      errors.push(`Change ${i + 1} (${path}): oldText is empty; use write_file for a new file.`);
      continue;
    }
    const current = working.get(path);
    if (current === undefined) {
      errors.push(`Change ${i + 1} (${path}): file was not read or does not exist.`);
      continue;
    }
    const first = current.indexOf(oldText);
    if (first === -1) {
      errors.push(`Change ${i + 1} (${path}): oldText was not found.`);
      continue;
    }
    if (current.indexOf(oldText, first + oldText.length) !== -1) {
      errors.push(`Change ${i + 1} (${path}): oldText appears more than once; include more context.`);
      continue;
    }
    working.set(path, current.slice(0, first) + newText + current.slice(first + oldText.length));
    touched.add(path);
  }

  const plans = [...touched].map((path) => ({ path, content: working.get(path)! }));
  return { plans, errors };
}
