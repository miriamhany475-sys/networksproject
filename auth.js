// Registration and login.
//
// The client never sends the raw password. It runs PBKDF2 on the password locally and sends
// an "auth key" derived from it (see client-web/js/e2e.js). The server then hashes that auth key
// again with scrypt + a random per-user salt before storing it. Result:
//   * the database never contains the password or anything that can be used to log in directly;
//   * the server never learns the password, so it cannot derive the user's E2E private key,
//     which comes from the same PBKDF2 output through a different HKDF label.
import crypto from 'node:crypto';
import { store } from '../storage/db.js';

const USERNAME_RE = /^[\p{L}\p{N}_.-]{2,20}$/u;
const AUTH_RE = /^[0-9a-f]{64}$/;
const PUBKEY_RE = /^[A-Za-z0-9+/]{43}=$/; // 32 bytes in base64

export class AuthError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function hashAuthKey(authKey, saltB64) {
  return crypto.scryptSync(authKey, Buffer.from(saltB64, 'base64'), 32).toString('base64');
}

function newToken(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  store.createSession(token, userId);
  return token;
}

export function publicUser(u) {
  return { id: u.id, username: u.username, pubkey: u.pubkey || null };
}

export function register({ username, auth, pubkey }) {
  username = String(username || '').trim();
  if (!USERNAME_RE.test(username)) {
    throw new AuthError('bad_username', 'Username must be 2-20 letters, digits, _ . or -');
  }
  if (!AUTH_RE.test(String(auth || ''))) throw new AuthError('bad_auth', 'Malformed auth key');
  if (pubkey != null && !PUBKEY_RE.test(pubkey)) throw new AuthError('bad_pubkey', 'Malformed public key');
  if (store.userByName(username)) throw new AuthError('taken', 'That username is already taken', 409);

  const salt = crypto.randomBytes(16).toString('base64');
  const id = store.createUser(username, hashAuthKey(auth, salt), salt, pubkey);
  const user = store.userById(id);
  return { token: newToken(id), user: publicUser(user) };
}

export function login({ username, auth, pubkey }) {
  const user = store.userByName(String(username || '').trim());
  // Same error for "no such user" and "wrong password" so usernames cannot be probed.
  const fail = () => new AuthError('bad_credentials', 'Wrong username or password', 401);
  if (!user || !AUTH_RE.test(String(auth || ''))) throw fail();

  const expected = Buffer.from(user.pass_hash, 'base64');
  const actual = Buffer.from(hashAuthKey(auth, user.pass_salt), 'base64');
  if (!crypto.timingSafeEqual(expected, actual)) throw fail();

  // Older accounts (or the CLI) may not have uploaded an E2E public key yet.
  if (!user.pubkey && pubkey && PUBKEY_RE.test(pubkey)) store.setPubkey(user.id, pubkey);
  return { token: newToken(user.id), user: publicUser(store.userById(user.id)) };
}

export function userFromToken(token) {
  const u = store.userForToken(token);
  return u ? publicUser(u) : null;
}

export function logout(token) {
  store.deleteSession(token);
}
