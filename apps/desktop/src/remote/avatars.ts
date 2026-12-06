import type { AvatarFrame } from "../types";
import type { PeerAgent } from "./types";

function nonEmptyStrings(map: Record<string, string> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!map) return out;
  for (const [key, val] of Object.entries(map)) {
    if (typeof val === "string" && val.trim().length > 0) {
      out[key] = val;
    }
  }
  return out;
}

function inferAdapterPrefix(id: string, candidates: Iterable<string>): string | undefined {
  let best: string | undefined;
  for (const candidate of candidates) {
    if (id === candidate || id.startsWith(`${candidate}-`)) {
      if (!best || candidate.length > best.length) {
        best = candidate;
      }
    }
  }
  return best;
}

/**
 * Resolves the effective icon map for a remote peer:
 *   1. Local bundled adapter icons as baseline (when running with local adapters)
 *   2. Remote peer's synced avatars (ignoring empty strings)
 *   3. Adapter fallback for custom remote agent instances (`ag.adapterId` or prefix)
 */
export function resolveRemoteAvatars(
  localAdapterIcons: Record<string, string> | null | undefined,
  remoteAvatars?: Record<string, string> | null,
  remoteAgents?: readonly Pick<PeerAgent, "id" | "adapterId">[] | null,
): Record<string, string> {
  const out: Record<string, string> = {
    ...nonEmptyStrings(localAdapterIcons),
    ...nonEmptyStrings(remoteAvatars),
  };
  if (remoteAgents && remoteAgents.length > 0) {
    const knownAdapters = Object.keys(out);
    for (const ag of remoteAgents) {
      if (out[ag.id]) continue;
      const adapterKey = ag.adapterId?.trim() || inferAdapterPrefix(ag.id, knownAdapters);
      if (adapterKey && out[adapterKey]) {
        out[ag.id] = out[adapterKey];
      }
    }
  }
  return out;
}

/**
 * Deterministic change signature for host avatar broadcasts. Includes head/tail
 * samples in addition to string length so equal-length replacements still sync.
 */
export function buildHostAvatarsSignature(
  avatars: Record<string, string>,
  frames: Record<string, AvatarFrame>,
  hostOnlineCount: number,
): string {
  const avatarSig = Object.entries(avatars)
    .filter(([, v]) => typeof v === "string" && v.length > 0)
    .map(([k, v]) => `${k}:${v.length}:${v.slice(0, 24)}:${v.slice(-16)}`)
    .sort()
    .join(",");
  return `o:${hostOnlineCount}|a:${avatarSig}|f:${JSON.stringify(frames)}`;
}
