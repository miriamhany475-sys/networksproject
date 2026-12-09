// Account keys + symmetric end-to-end encryption, shared by the web app, the native app and the CLI.
// FEATURE: "Symmetric end-to-end encryption to secure messages in transit".
//
// Libraries: @noble/curves (X25519), @noble/hashes (PBKDF2, HKDF, SHA-256), @noble/ciphers (AES-GCM).
// They are audited, standard implementations, no home-made cryptography here.
//
// 1. Login keys (deriveAccountKeys):
//      master  = PBKDF2-SHA256(password, salt = "csen503-chat|v1|" + username, 50 000 iterations)
//      authKey = HKDF(master, "csen503 auth")   → sent to the server instead of the password
//      privKey = HKDF(master, "csen503 x25519") → X25519 private key, NEVER leaves the device
//      pubKey  = X25519(privKey)                → uploaded to the server so others can find it
//    HKDF outputs with different labels are independent, so knowing authKey (the server does)
//    reveals nothing about privKey. Same password on any device → same keys → full history readable.
//
// 2. Per-conversation key (Diffie-Hellman, nothing secret ever travels):
//      shared  = X25519(myPriv, theirPub)  (= X25519(theirPriv, myPub) on the other phone)
//      msgKey  = HKDF(shared, salt = "alice|bob", "csen503 dm v1")  → 256-bit AES key
//
// 3. Each message: AES-256-GCM with a fresh random 96-bit nonce. GCM also authenticates, and the
//    AAD binds the ciphertext to sender/recipient/message id so the server cannot swap or replay it.
//    Group messages carry one ciphertext per member ("per"), each under that member's pair key.
import { x25519 } from '@noble/curves/ed25519.js';
import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { pbkdf2Async } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes, bytesToHex } from '@noble/hashes/utils.js';

export const KDF_ITERATIONS = 50000;
export const ALG = 'X25519+HKDF-SHA256/AES-256-GCM';

// ---- portable helpers (work in browsers, Node and React Native) ----
export function utf8Encode(str) {
  const s = unescape(encodeURIComponent(str));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
export function utf8Decode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return decodeURIComponent(escape(s));
}
export function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromB64(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function pbkdf2(password, salt) {
  const subtle = globalThis.crypto?.subtle;
  if (subtle && (globalThis.isSecureContext ?? true)) {
    // Native and fast when available (https pages, localhost, Node).
    const key = await subtle.importKey('raw', utf8Encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: utf8Encode(salt), iterations: KDF_ITERATIONS }, key, 256);
    return new Uint8Array(bits);
  }
  // Plain-http pages and React Native: same algorithm in pure JS (identical result).
  return pbkdf2Async(sha256, utf8Encode(password), utf8Encode(salt), { c: KDF_ITERATIONS, dkLen: 32, asyncTick: 20 });
}

const label = (s) => utf8Encode(s);

export async function deriveAccountKeys(username, password) {
  const master = await pbkdf2(password, `csen503-chat|v1|${username.trim().toLowerCase()}`);
  const auth = hkdf(sha256, master, undefined, label('csen503 auth'), 32);
  const priv = hkdf(sha256, master, undefined, label('csen503 x25519'), 32);
  const pub = x25519.getPublicKey(priv);
  return { authHex: bytesToHex(auth), priv, pubB64: toB64(pub) };
}

const keyCache = new Map();
/** AES key shared by me and `peer` (derived locally on both sides, never transmitted). */
export function pairKey(myPriv, myName, peerName, peerPubB64) {
  const id = `${myName}|${peerName}|${peerPubB64}`;
  if (keyCache.has(id)) return keyCache.get(id);
  const shared = x25519.getSharedSecret(myPriv, fromB64(peerPubB64));
  const names = [myName.toLowerCase(), peerName.toLowerCase()].sort().join('|');
  const key = hkdf(sha256, shared, label(names), label('csen503 dm v1'), 32);
  keyCache.set(id, key);
  return key;
}

function seal(key, plaintext, aad) {
  const nonce = randomBytes(12);
  const ct = gcm(key, nonce, label(aad)).encrypt(utf8Encode(plaintext));
  return { n: toB64(nonce), ct: toB64(ct) };
}

function open(key, box, aad) {
  const pt = gcm(key, fromB64(box.n), label(aad)).decrypt(fromB64(box.ct));
  return utf8Decode(pt);
}

const dmAad = (from, to, cmid) => `dm|${from.toLowerCase()}|${to.toLowerCase()}|${cmid}`;
const groupAad = (from, gid, cmid, member) => `group|${from.toLowerCase()}|${gid}|${cmid}|${member.toLowerCase()}`;

/** Encrypts a direct message. keys = {priv, username}; peer = {username, pubkey}. */
export function encryptDm(keys, peer, cmid, text) {
  const key = pairKey(keys.priv, keys.username, peer.username, peer.pubkey);
  return { alg: ALG, v: 1, ...seal(key, text, dmAad(keys.username, peer.username, cmid)) };
}

/** Encrypts a group message once per member (members = [{username, pubkey}], me included). */
export function encryptGroup(keys, groupId, members, cmid, text) {
  const per = {};
  for (const m of members) {
    const key = pairKey(keys.priv, keys.username, m.username, m.pubkey);
    per[m.username.toLowerCase()] = seal(key, text, groupAad(keys.username, groupId, cmid, m.username));
  }
  return { alg: ALG, v: 1, per };
}

/**
 * Decrypts a received message object (wire format). lookupPub(username) returns a base64 pubkey.
 * Returns the plaintext or throws.
 */
export function decryptMessage(keys, m, lookupPub) {
  const me = keys.username.toLowerCase();
  const other = m.from.toLowerCase() === me ? (m.to.kind === 'dm' ? m.to.id : m.from) : m.from;
  if (m.to.kind === 'dm') {
    const key = pairKey(keys.priv, keys.username, other, lookupPub(other));
    return open(key, m.enc, dmAad(m.from, m.to.id, m.cmid));
  }
  const box = m.enc.per?.[me];
  if (!box) throw new Error('No copy encrypted for me');
  // The group copy for me was sealed with the pair key (sender, me).
  const key = pairKey(keys.priv, keys.username, m.from, lookupPub(m.from));
  return open(key, box, groupAad(m.from, m.to.id, m.cmid, keys.username));
}

export function randomId(bytes = 12) {
  return toB64(randomBytes(bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
