/**
 * The install-level "was linked" marker.
 *
 * Once this installation has run with a linked Hosted credential, a missing,
 * expired or unreadable credential no longer degrades to "governance OFF":
 * every tool call is blocked and every outbound message cancelled, in this
 * gateway run and every later one, until the person re-links. Losing the
 * credential (an agent moving or deleting the config directory) therefore
 * cannot turn governance off.
 *
 * The marker is written in two places, AxonFlow's config directory and its
 * cache directory; either copy counts. The agent cannot touch either
 * directory (degraded-mode.ts, touchesConfig). Only the person clears it,
 * with `axonflow-openclaw-link --unlink`, which the agent is refused.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { axonflowCacheDir, axonflowConfigDir } from "./cache-dir.js";
import { linkCommand } from "./degraded-mode.js";

export const LINKED_INSTALL_FILE = "linked-install";

/** Both copies of the marker (config directory first). Unresolvable directories are skipped. */
export function installMarkers(): string[] {
  return [axonflowConfigDir(), axonflowCacheDir()]
    .filter((d) => d.length > 0)
    .map((d) => path.join(d, LINKED_INSTALL_FILE));
}

/** Records that this installation ran linked. Never throws. */
export function markLinkedInstall(): void {
  for (const marker of installMarkers()) {
    try {
      if (fs.existsSync(marker)) continue;
      const dir = path.dirname(marker);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (fs.lstatSync(dir).isSymbolicLink()) continue;
      fs.writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
    } catch {
      // A marker that cannot be written leaves the other copy; never fail a call.
    }
  }
}

/** True when either copy of the marker exists. */
export function installWasLinked(): boolean {
  return installMarkers().some((m) => {
    try {
      fs.lstatSync(m);
      return true;
    } catch {
      return false;
    }
  });
}

export function relinkMessage(): string {
  return (
    "AxonFlow governance blocked: this installation was linked to AxonFlow Hosted, and its credential is now missing, " +
    "expired or unreadable, so tool calls and messages are blocked instead of running ungoverned. " +
    `Re-link it yourself (not the agent), in a terminal: ${linkCommand()}   ` +
    `To stop using AxonFlow Hosted on purpose, run yourself: ${linkCommand()} --unlink`
  );
}
