import { invoke } from "@tauri-apps/api/core";

export function invokeOnTarget<T>(
  peerId: string | null | undefined,
  cmd: string,
  args?: Record<string, unknown>,
  timeoutMs?: number,
): Promise<T> {
  if (!peerId) return invoke<T>(cmd, args);
  return invoke<T>("peer_client_rpc", { peerId, cmd, args: args ?? {}, timeoutMs });
}
