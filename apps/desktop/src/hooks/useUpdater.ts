import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { UpdaterSnapshot } from "../types";

export function useUpdater() {
  const [updaterState, setUpdaterState] = useState<UpdaterSnapshot>({
    currentVersion: "0.1.0",
    configured: false,
    status: "idle",
    availableVersion: null,
    releaseNotes: null,
    releaseDate: null,
    lastCheckedAt: null,
    downloadedBytes: 0,
    totalBytes: null,
    error: null,
  });
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    let unUpdater: (() => void) | undefined;
    void invoke<UpdaterSnapshot>("updater_get_state")
      .then((snap) => {
        if (!disposed && snap) setUpdaterState(snap);
      })
      .catch(() => undefined);
    void listen<UpdaterSnapshot>("updater:status", (ev) => {
      if (!disposed && ev.payload) setUpdaterState(ev.payload);
    })
      .then((u) => {
        if (disposed) u();
        else unUpdater = u;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unUpdater?.();
    };
  }, []);

  const checkForUpdates = async () => {
    try {
      const snap = await invoke<UpdaterSnapshot>("updater_check");
      if (snap) setUpdaterState(snap);
    } catch {
      /* ignore in non-Tauri browser preview */
    }
  };

  const installUpdateAndRestart = async () => {
    setDismissedUpdateVersion(null);
    try {
      const snap = await invoke<UpdaterSnapshot>("updater_install_and_restart");
      if (snap) setUpdaterState(snap);
    } catch (err) {
      setUpdaterState((prev) => ({
        ...prev,
        status: "error",
        error: prev.error || String(err),
      }));
    }
  };

  return {
    updaterState,
    dismissedUpdateVersion,
    setDismissedUpdateVersion,
    checkForUpdates,
    installUpdateAndRestart,
  };
}
