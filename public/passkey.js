// Face ID, fingerprint or screen lock (passkeys): used by the set-up, join and sign-in pages and the Devices window.
const toBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const toText = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const canPasskey = () => !!(window.PublicKeyCredential && navigator.credentials);
const NO_PASSKEY = "This browser can't use Face ID, fingerprint or a screen lock. Try Safari, Chrome or Edge.";

async function passkeyCall(method, url, data) {
  const r = await fetch(url, { method, headers: data ? { "content-type": "application/json" } : {}, body: data ? JSON.stringify(data) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || "Something went wrong. Please try again.");
  return d;
}
// What the phone or browser says when it doesn't work, in plain words.
function passkeyError(e) {
  if (e.name === "NotAllowedError" || e.name === "AbortError") return "It was cancelled or took too long. Please try again.";
  if (e.name === "InvalidStateError") return "This one is already set up. Devices that share a password manager (like iCloud) share it, so you can just sign in there.";
  if (e.name === "NotSupportedError") return "This device can't do it. It needs Face ID, a fingerprint or a screen lock.";
  return e.message;
}
// Signs this device in. Returns the person's id.
async function passkeySignIn() {
  const { options } = await passkeyCall("GET", "/api/passkey/login");
  const c = await navigator.credentials.get({ publicKey: { ...options, challenge: toBytes(options.challenge) } });
  const r = c.response;
  return (await passkeyCall("POST", "/api/passkey/login", { response: {
    id: c.id, rawId: toText(c.rawId), type: c.type, clientExtensionResults: {},
    response: { clientDataJSON: toText(r.clientDataJSON), authenticatorData: toText(r.authenticatorData), signature: toText(r.signature),
      userHandle: r.userHandle ? toText(r.userHandle) : undefined },
  } })).id;
}
// Asks the device to make a passkey for the server's question (o). Returns what the server needs to check it.
async function passkeyMake(o) {
  const c = await navigator.credentials.create({ publicKey: { ...o, challenge: toBytes(o.challenge), user: { ...o.user, id: toBytes(o.user.id) },
    excludeCredentials: (o.excludeCredentials || []).map((x) => ({ ...x, id: toBytes(x.id) })) } });
  const r = c.response, ua = navigator.userAgent;
  const label = c.authenticatorAttachment === "cross-platform" ? "Phone or security key"
    : /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows PC" : "Computer";
  return { label, response: {
    id: c.id, rawId: toText(c.rawId), type: c.type, clientExtensionResults: {}, authenticatorAttachment: c.authenticatorAttachment ?? undefined,
    response: { clientDataJSON: toText(r.clientDataJSON), attestationObject: toText(r.attestationObject), transports: r.getTransports ? r.getTransports() : [] },
  } };
}
// Another device for someone who is signed in (this one, or a phone by QR code).
const passkeyAdd = async () => passkeyCall("POST", "/api/passkey/new", await passkeyMake(await passkeyCall("GET", "/api/passkey/new")));
// First-time set-up (door = "setup") or an invite (door = "join"): signs you in when it's done.
const passkeyEnter = async (door, data) =>
  passkeyCall("POST", `/api/${door}/finish`, { ...data, ...(await passkeyMake(await passkeyCall("POST", `/api/${door}/start`, data))) });
