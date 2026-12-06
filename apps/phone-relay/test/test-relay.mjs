// Integration test for the phone relay: a fake desktop and a fake
// phone exercise pairing, forwarding, presence, revocation and the
// offline rule against a running relay (wrangler dev or deployed).
// Usage: node test-relay.mjs <ws-base-url>   e.g. ws://127.0.0.1:8791
const base = process.argv[2] || "ws://127.0.0.1:8791";
const homeId = "testhome-" + Math.random().toString(36).slice(2, 10);
const secret = "secret-" + Math.random().toString(36).slice(2, 14);

let failures = 0;
function check(name, cond) {
  console.log((cond ? "PASS" : "FAIL") + " " + name);
  if (!cond) failures += 1;
}

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base}/ws?home=${homeId}`);
    const queue = [];
    const waiters = [];
    ws.onmessage = (ev) => {
      const frame = JSON.parse(ev.data);
      const i = waiters.findIndex((w) => w.pred(frame));
      if (i >= 0) { const [w] = waiters.splice(i, 1); w.resolve(frame); }
      else queue.push(frame);
    };
    ws.onopen = () => resolve({
      ws,
      send: (f) => ws.send(JSON.stringify(f)),
      next: (pred, ms = 4000) => {
        const i = queue.findIndex(pred);
        if (i >= 0) { const [f] = queue.splice(i, 1); return Promise.resolve(f); }
        return new Promise((res, rej) => {
          const w = { pred, resolve: res };
          waiters.push(w);
          setTimeout(() => rej(new Error("timeout waiting for frame")), ms);
        });
      },
      close: () => ws.close(),
    });
    ws.onerror = (e) => reject(new Error("ws error " + (e.message || "")));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // Home connects and registers (first auth sets the secret).
  const home = await connect();
  home.send({ type: "auth", role: "home", secret });
  const homeOk = await home.next((f) => f.type === "auth-ok");
  check("home auth-ok", homeOk.role === "home");
  const dl0 = await home.next((f) => f.type === "device-list");
  check("home gets empty device list", Array.isArray(dl0.devices) && dl0.devices.length === 0);

  // Wrong secret is refused.
  const impostor = await connect();
  impostor.send({ type: "auth", role: "home", secret: "wrong" });
  const impErr = await impostor.next((f) => f.type === "auth-error");
  check("wrong home secret refused", !!impErr);
  impostor.close();

  // Pairing: wrong code first (attempt counted), then the right code.
  home.send({ type: "pair-create" });
  const pairCode = await home.next((f) => f.type === "pair-code");
  check("pair code issued", /^\d{6}$/.test(pairCode.code));
  const badPhone = await connect();
  badPhone.send({ type: "auth", role: "pair", code: "000000" === pairCode.code ? "111111" : "000000", deviceName: "bad" });
  const badErr = await badPhone.next((f) => f.type === "auth-error");
  check("wrong pair code refused", !!badErr);
  badPhone.close();

  const phone = await connect();
  phone.send({ type: "auth", role: "pair", code: pairCode.code, deviceName: "test-phone" });
  const phoneOk = await phone.next((f) => f.type === "auth-ok");
  check("phone paired, token issued", phoneOk.role === "phone" && !!phoneOk.token && !!phoneOk.deviceId);
  const presence = await phone.next((f) => f.type === "presence");
  check("phone sees home online", presence.homeOnline === true);
  const pairedNote = await home.next((f) => f.type === "device-paired");
  check("home notified of pairing", pairedNote.device?.name === "test-phone");

  // Code is one-time: reuse fails.
  const reuse = await connect();
  reuse.send({ type: "auth", role: "pair", code: pairCode.code, deviceName: "reuse" });
  const reuseErr = await reuse.next((f) => f.type === "auth-error");
  check("pair code is one-time", !!reuseErr);
  reuse.close();

  // App frames flow both ways.
  phone.send({ type: "post", chatId: "c1", text: "hello from phone" });
  const gotPost = await home.next((f) => f.type === "post");
  check("post forwarded phone->home", gotPost.text === "hello from phone");
  home.send({ type: "snapshot", chats: [1, 2, 3] });
  const gotSnap = await phone.next((f) => f.type === "snapshot");
  check("snapshot forwarded home->phone", Array.isArray(gotSnap.chats));

  // Reconnect with the device token.
  phone.close();
  await sleep(200);
  const phone2 = await connect();
  phone2.send({ type: "auth", role: "phone", deviceId: phoneOk.deviceId, token: phoneOk.token });
  const reOk = await phone2.next((f) => f.type === "auth-ok");
  check("phone reconnects with token", reOk.role === "phone");

  // Offline rule: home leaves, phone posts get desktop-offline.
  home.close();
  await sleep(300);
  const offNote = await phone2.next((f) => f.type === "presence" && f.homeOnline === false).catch(() => null);
  check("phone told home went offline", offNote && offNote.homeOnline === false);
  phone2.send({ type: "post", chatId: "c1", text: "anyone there?" });
  const off = await phone2.next((f) => f.type === "desktop-offline");
  check("post while offline is refused, not queued", !!off);
  phone2.close();

  // Revocation: home returns, revokes, token dies.
  const home2 = await connect();
  home2.send({ type: "auth", role: "home", secret });
  await home2.next((f) => f.type === "auth-ok");
  home2.send({ type: "revoke", deviceId: phoneOk.deviceId });
  const dl1 = await home2.next((f) => f.type === "device-list" && f.devices.length === 0, 6000).catch(() => null);
  check("device list empty after revoke", !!dl1);
  const zombie = await connect();
  zombie.send({ type: "auth", role: "phone", deviceId: phoneOk.deviceId, token: phoneOk.token });
  const zErr = await zombie.next((f) => f.type === "auth-error");
  check("revoked token no longer auths", !!zErr);
  zombie.close();
  home2.close();

  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error("ERROR", e); process.exit(2); });
