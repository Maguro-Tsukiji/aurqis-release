// Web Push for this phone. The browser keeps one subscription bound to one
// sender key, so the phone makes that key and gives it to each paired desktop.
import { tr } from "./i18n.ts";
import type { MultiHostManager } from "./hosts.ts";

const KEY = "aurqis2-mobile-push";

export interface PushPrefs {
  senderPrivate: string;
  senderPublic: string;
  waiting: boolean;
  finished: boolean;
}

export function readPushPrefs(): PushPrefs | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<PushPrefs> | null;
    if (!v || typeof v.senderPrivate !== "string" || typeof v.senderPublic !== "string") return null;
    return { senderPrivate: v.senderPrivate, senderPublic: v.senderPublic, waiting: v.waiting === true, finished: v.finished === true };
  } catch { return null; }
}

const savePrefs = (p: PushPrefs | null) => {
  if (p) localStorage.setItem(KEY, JSON.stringify(p));
  else localStorage.removeItem(KEY);
};

/** Why notifications cannot be used here, or null when they can. */
export function pushBlocker(): string | null {
  if (!window.isSecureContext) return tr("https で開いたときだけ使えます");
  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) {
    return Notification.permission === "denied" ? tr("ブラウザの設定で通知が拒否されています") : null;
  }
  const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return apple ? tr("共有メニューから「ホーム画面に追加」し、そのアイコンから開くと使えます") : tr("このブラウザは通知に対応していません");
}

export const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export async function createSenderKey(): Promise<{ senderPrivate: string; senderPublic: string }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const point = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { senderPrivate: jwk.d ?? "", senderPublic: toBase64Url(point) };
}

async function subscription(prefs: PushPrefs): Promise<PushSubscription> {
  const registration = await navigator.serviceWorker.ready;
  const key = fromBase64Url(prefs.senderPublic);
  const existing = await registration.pushManager.getSubscription();
  if (existing) {
    const bound = existing.options.applicationServerKey;
    if (bound && toBase64Url(new Uint8Array(bound)) === prefs.senderPublic) return existing;
    await existing.unsubscribe();
  }
  return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
}

async function frameFor(prefs: PushPrefs): Promise<Record<string, unknown>> {
  const { endpoint, keys } = (await subscription(prefs)).toJSON();
  return {
    type: "push.subscribe",
    target: { endpoint, p256dh: keys?.p256dh, auth: keys?.auth, ...prefs },
  };
}

const broadcast = (manager: MultiHostManager, frame: Record<string, unknown>) =>
  manager.getSnapshot().hosts.filter((h) => manager.send(h.id, frame)).length;

/** Must run from a tap: browsers only ask for permission then. Returns how many desktops were reached. */
export async function enablePush(manager: MultiHostManager): Promise<number> {
  if (await Notification.requestPermission() !== "granted") throw new Error(tr("通知が許可されませんでした"));
  const prefs = { ...(await createSenderKey()), waiting: true, finished: true };
  const frame = await frameFor(prefs);
  savePrefs(prefs);
  return broadcast(manager, { ...frame, test: true, testText: tr("この端末に通知が届くようになりました") });
}

export async function updatePush(manager: MultiHostManager, change: Partial<Pick<PushPrefs, "waiting" | "finished">>): Promise<void> {
  const prefs = readPushPrefs();
  if (!prefs) return;
  const next = { ...prefs, ...change };
  savePrefs(next);
  broadcast(manager, await frameFor(next));
}

export async function disablePush(manager: MultiHostManager): Promise<void> {
  savePrefs(null);
  broadcast(manager, { type: "push.unsubscribe" });
  // Desktops that are offline now find the subscription gone when they next send.
  await (await (await navigator.serviceWorker.ready).pushManager.getSubscription())?.unsubscribe();
}

/** A removed desktop may be offline, so it is shut out by replacing the key and the subscription. */
export async function rotatePush(manager: MultiHostManager): Promise<void> {
  const prefs = readPushPrefs();
  if (!prefs) return;
  const next = { ...prefs, ...(await createSenderKey()) };
  const frame = await frameFor(next);
  savePrefs(next);
  broadcast(manager, frame);
}

/** Desktops learn the current subscription each time they connect. */
export function startPushSync(manager: MultiHostManager): () => void {
  return manager.onAuthed((hostId) => {
    const prefs = readPushPrefs();
    if (!prefs || pushBlocker() || Notification.permission !== "granted") return;
    void frameFor(prefs).then((frame) => manager.send(hostId, frame)).catch(() => undefined);
  });
}

export interface OpenRequest { hostId: string; chatId: string }

/** The thread named by a tapped notification that started the app. */
export function takeOpenRequest(): OpenRequest | null {
  const params = new URLSearchParams(location.hash.replace(/^#/, ""));
  const hostId = params.get("open"), chatId = params.get("chat");
  if (!hostId || !chatId) return null;
  history.replaceState(null, "", location.pathname + location.search);
  return { hostId, chatId };
}
