// AURQIS2 phone relay: pairs one desktop ("home") with its phones and
// forwards JSON frames between them. The relay holds no chat state —
// the desktop is the source of truth — only pairing material: the
// home secret hash, the current pairing code, and the device list.
//
// One Durable Object per home (keyed by the home id). Sockets speak:
//   first frame: {type:"auth", role:"home", secret}
//              | {type:"auth", role:"pair", code, deviceName}
//              | {type:"auth", role:"phone", deviceId, token}
//   home only:   {type:"pair-create"} -> {type:"pair-code", code, expiresAt}
//                {type:"devices"}     -> {type:"device-list", devices}
//                {type:"revoke", deviceId}
//                {type:"disconnect-device", deviceId} (drops the live
//                socket, keeps the pairing; revoke deletes both)
//   relay:       {type:"presence", homeOnline} (to phones)
//                {type:"device-paired", device} (to home)
//   app frames (snapshot / post / approval / changes / sync) are
//   forwarded verbatim; phone frames get {type:"desktop-offline"}
//   back when no home socket is connected.

export interface Env {
  HOMES: DurableObjectNamespace;
}

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_PAIR_ATTEMPTS = 5;

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken(bytes = 32): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomCode(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1000000;
  return String(n).padStart(6, "0");
}

type Device = { name: string; tokenHash: string; pairedAt: number; lastSeen: number };
type PairRecord = { codeHash: string; expiresAt: number; attempts: number };
type SockInfo = { role: "home" | "phone"; deviceId?: string };

export class HomeRoom {
  private state: DurableObjectState;
  private env: Env;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("websocket required", { status: 426 });
    }
    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ role: "unauth" } as unknown as SockInfo);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private sockets(role: string): WebSocket[] {
    return this.state.getWebSockets().filter((ws) => {
      try {
        return (ws.deserializeAttachment() as SockInfo | null)?.role === role;
      } catch {
        return false;
      }
    });
  }

  private send(ws: WebSocket, frame: unknown): void {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      /* a dead socket is cleaned up on close */
    }
  }

  private broadcast(role: string, frame: unknown): void {
    for (const ws of this.sockets(role)) this.send(ws, frame);
  }

  private async deviceList(): Promise<{ id: string; name: string; pairedAt: number; lastSeen: number; online: boolean }[]> {
    const devices = (await this.state.storage.get<Record<string, Device>>("devices")) ?? {};
    const online = new Set<string>();
    for (const phone of this.sockets("phone")) {
      const pi = phone.deserializeAttachment() as SockInfo;
      if (pi.deviceId) online.add(pi.deviceId);
    }
    return Object.entries(devices).map(([id, d]) => ({ id, name: d.name, pairedAt: d.pairedAt, lastSeen: d.lastSeen, online: online.has(id) }));
  }

  private async sendDeviceList(): Promise<void> {
    this.broadcast("home", { type: "device-list", devices: await this.deviceList() });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(message) as Record<string, unknown>;
    } catch {
      return;
    }
    const info = ws.deserializeAttachment() as SockInfo | { role: "unauth" };

    if (info.role === "unauth") {
      if (frame.type === "auth") await this.handleAuth(ws, frame);
      else ws.close(4001, "auth required");
      return;
    }

    if (info.role === "home") {
      if (frame.type === "pair-create") {
        const code = randomCode();
        const record: PairRecord = { codeHash: await sha256(code), expiresAt: Date.now() + CODE_TTL_MS, attempts: 0 };
        await this.state.storage.put("pair", record);
        this.send(ws, { type: "pair-code", code, expiresAt: record.expiresAt });
        return;
      }
      if (frame.type === "devices") {
        this.send(ws, { type: "device-list", devices: await this.deviceList() });
        return;
      }
      if (frame.type === "disconnect-device" && typeof frame.deviceId === "string") {
        for (const phone of this.sockets("phone")) {
          const pi = phone.deserializeAttachment() as SockInfo;
          if (pi.deviceId === frame.deviceId) phone.close(4003, "disconnected by desktop");
        }
        await this.sendDeviceList();
        return;
      }
      if (frame.type === "revoke" && typeof frame.deviceId === "string") {
        const devices = (await this.state.storage.get<Record<string, Device>>("devices")) ?? {};
        delete devices[frame.deviceId];
        await this.state.storage.put("devices", devices);
        for (const phone of this.sockets("phone")) {
          const pi = phone.deserializeAttachment() as SockInfo;
          if (pi.deviceId === frame.deviceId) phone.close(4003, "revoked");
        }
        await this.sendDeviceList();
        return;
      }
      // App frames from the desktop go to every phone.
      this.broadcast("phone", frame);
      return;
    }

    // Phone app frames go to the desktop; with no desktop connected the
    // phone is told so immediately (no queuing while the PC is off).
    if (this.sockets("home").length === 0) {
      this.send(ws, { type: "desktop-offline" });
      return;
    }
    this.broadcast("home", frame);
  }

  private async handleAuth(ws: WebSocket, frame: Record<string, unknown>): Promise<void> {
    const fail = (reason: string) => {
      this.send(ws, { type: "auth-error", reason });
      ws.close(4002, reason);
    };

    if (frame.role === "home" && typeof frame.secret === "string") {
      const hash = await sha256(frame.secret);
      const stored = await this.state.storage.get<string>("homeSecretHash");
      if (!stored) {
        // First connection registers the home (the id itself is a
        // high-entropy random value generated by the desktop).
        await this.state.storage.put("homeSecretHash", hash);
      } else if (stored !== hash) {
        fail("bad home secret");
        return;
      }
      ws.serializeAttachment({ role: "home" } satisfies SockInfo);
      this.send(ws, { type: "auth-ok", role: "home" });
      this.send(ws, { type: "device-list", devices: await this.deviceList() });
      this.broadcast("phone", { type: "presence", homeOnline: true });
      return;
    }

    if (frame.role === "pair" && typeof frame.code === "string") {
      const pair = await this.state.storage.get<PairRecord>("pair");
      if (!pair || pair.expiresAt < Date.now()) {
        fail("no active pairing code");
        return;
      }
      if (pair.attempts >= MAX_PAIR_ATTEMPTS) {
        await this.state.storage.delete("pair");
        fail("too many attempts");
        return;
      }
      pair.attempts += 1;
      if (pair.codeHash !== (await sha256(frame.code))) {
        await this.state.storage.put("pair", pair);
        fail("wrong code");
        return;
      }
      await this.state.storage.delete("pair");
      const deviceId = randomToken(9);
      const token = randomToken();
      const devices = (await this.state.storage.get<Record<string, Device>>("devices")) ?? {};
      const device: Device = {
        name: typeof frame.deviceName === "string" && frame.deviceName ? frame.deviceName : "phone",
        tokenHash: await sha256(token),
        pairedAt: Date.now(),
        lastSeen: Date.now(),
      };
      devices[deviceId] = device;
      await this.state.storage.put("devices", devices);
      ws.serializeAttachment({ role: "phone", deviceId } satisfies SockInfo);
      this.send(ws, { type: "auth-ok", role: "phone", deviceId, token });
      this.send(ws, { type: "presence", homeOnline: this.sockets("home").length > 0 });
      this.broadcast("home", { type: "device-paired", device: { id: deviceId, name: device.name } });
      await this.sendDeviceList();
      return;
    }

    if (frame.role === "phone" && typeof frame.deviceId === "string" && typeof frame.token === "string") {
      const devices = (await this.state.storage.get<Record<string, Device>>("devices")) ?? {};
      const device = devices[frame.deviceId];
      if (!device || device.tokenHash !== (await sha256(frame.token))) {
        fail("bad device token");
        return;
      }
      device.lastSeen = Date.now();
      await this.state.storage.put("devices", devices);
      ws.serializeAttachment({ role: "phone", deviceId: frame.deviceId } satisfies SockInfo);
      this.send(ws, { type: "auth-ok", role: "phone", deviceId: frame.deviceId });
      this.send(ws, { type: "presence", homeOnline: this.sockets("home").length > 0 });
      await this.sendDeviceList();
      return;
    }

    fail("unknown auth role");
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const info = ws.deserializeAttachment() as SockInfo | { role: "unauth" } | null;
    if (info?.role === "phone") {
      await this.sendDeviceList();
    }
    if (info?.role === "home") {
      // The closing socket is still listed during the callback; only
      // declare offline when no other home socket remains.
      const others = this.sockets("home").filter((s) => s !== ws);
      if (others.length === 0) this.broadcast("phone", { type: "presence", homeOnline: false });
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname === "/ws") {
      const home = url.searchParams.get("home");
      if (!home || home.length < 8 || home.length > 64) {
        return new Response("home id required", { status: 400 });
      }
      const stub = env.HOMES.getByName(home);
      return stub.fetch(request);
    }
    return new Response("not found", { status: 404 });
  },
};
