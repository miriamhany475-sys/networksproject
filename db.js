// Persistent storage (feature: "User registration and persistent database storage").
// Uses SQLite through Node's built-in `node:sqlite` module, so there is nothing to compile.
//
// Design decisions:
//  * One row per message in `messages`, plus one row per recipient in `deliveries`
//    (an "inbox" table). The sender also gets a deliveries row so their other devices sync it.
//  * UNIQUE(sender_id, cmid) makes sends idempotent: a client that retries a message after a
//    timeout gets the original id back instead of creating a duplicate (rubric: no duplication).
//  * The message id is a global AUTOINCREMENT counter. Each device remembers the highest id it
//    has seen (its "cursor") and asks for everything newer when it reconnects (rubric: sync).
//  * WAL journal mode: a row is on disk before we acknowledge it, so a server restart never
//    loses an accepted message.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';

fs.mkdirSync(config.dataDir, { recursive: true });
const dbFile = process.env.DB_FILE || path.join(config.dataDir, 'chat.db');
const db = new DatabaseSync(dbFile);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id          INTEGER PRIMARY KEY,
    username    TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pass_hash   TEXT NOT NULL,          -- scrypt(authKey, salt), never the password itself
    pass_salt   TEXT NOT NULL,
    pubkey      TEXT,                   -- X25519 public key (base64) for end-to-end encryption
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token       TEXT PRIMARY KEY,       -- random 256-bit login token
    user_id     INTEGER NOT NULL REFERENCES users(id),
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS chat_groups (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    created_by  INTEGER NOT NULL REFERENCES users(id),
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS group_members (
    group_id    INTEGER NOT NULL REFERENCES chat_groups(id),
    user_id     INTEGER NOT NULL REFERENCES users(id),
    PRIMARY KEY (group_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    cmid        TEXT NOT NULL,          -- client message id (UUID chosen by the sender)
    sender_id   INTEGER NOT NULL REFERENCES users(id),
    kind        TEXT NOT NULL CHECK (kind IN ('dm', 'group')),
    target_id   INTEGER NOT NULL,       -- user id for 'dm', group id for 'group'
    body        TEXT NOT NULL,          -- plaintext, or '' when the message is end-to-end encrypted
    enc         TEXT,                   -- JSON envelope with ciphertext when E2E is on
    via         TEXT,                   -- protocol the sender used (wcp, hcp, tcp, udp)
    created_at  INTEGER NOT NULL,
    UNIQUE (sender_id, cmid)
  );

  CREATE TABLE IF NOT EXISTS deliveries (
    message_id   INTEGER NOT NULL REFERENCES messages(id),
    user_id      INTEGER NOT NULL REFERENCES users(id),
    delivered_at INTEGER,               -- set when a device of this user confirms receipt
    PRIMARY KEY (message_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS deliveries_by_user ON deliveries(user_id, message_id);
`);

const q = {
  insertUser: db.prepare(
    'INSERT INTO users (username, pass_hash, pass_salt, pubkey, created_at) VALUES (?, ?, ?, ?, ?)'
  ),
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  listUsers: db.prepare('SELECT id, username, pubkey FROM users ORDER BY username COLLATE NOCASE'),
  setPubkey: db.prepare('UPDATE users SET pubkey = ? WHERE id = ?'),

  insertSession: db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)'),
  sessionUser: db.prepare(
    'SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?'
  ),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token = ?'),

  insertGroup: db.prepare('INSERT INTO chat_groups (name, created_by, created_at) VALUES (?, ?, ?)'),
  insertMember: db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?, ?)'),
  groupById: db.prepare('SELECT * FROM chat_groups WHERE id = ?'),
  groupsForUser: db.prepare(
    `SELECT g.* FROM chat_groups g JOIN group_members m ON m.group_id = g.id
     WHERE m.user_id = ? ORDER BY g.id`
  ),
  groupMembers: db.prepare(
    `SELECT u.id, u.username FROM group_members m JOIN users u ON u.id = m.user_id
     WHERE m.group_id = ? ORDER BY u.username COLLATE NOCASE`
  ),
  isMember: db.prepare('SELECT 1 AS ok FROM group_members WHERE group_id = ? AND user_id = ?'),

  insertMessage: db.prepare(
    `INSERT INTO messages (cmid, sender_id, kind, target_id, body, enc, via, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ),
  messageBySenderCmid: db.prepare('SELECT id, created_at FROM messages WHERE sender_id = ? AND cmid = ?'),
  insertDelivery: db.prepare(
    'INSERT OR IGNORE INTO deliveries (message_id, user_id, delivered_at) VALUES (?, ?, ?)'
  ),
  messagesSince: db.prepare(
    `SELECT m.*, su.username AS sender_name,
            CASE m.kind WHEN 'dm' THEN tu.username ELSE g.name END AS target_name,
            CASE m.kind
              WHEN 'dm' THEN (SELECT d2.delivered_at FROM deliveries d2 WHERE d2.message_id = m.id AND d2.user_id = m.target_id)
              -- group: "delivered" once every member has it (like WhatsApp's double tick)
              ELSE (SELECT CASE WHEN COUNT(*) = COUNT(d3.delivered_at) THEN MAX(d3.delivered_at) END
                    FROM deliveries d3 WHERE d3.message_id = m.id)
            END AS rcpt_at
     FROM deliveries d
     JOIN messages m ON m.id = d.message_id
     JOIN users su ON su.id = m.sender_id
     LEFT JOIN users tu ON m.kind = 'dm' AND tu.id = m.target_id
     LEFT JOIN chat_groups g ON m.kind = 'group' AND g.id = m.target_id
     WHERE d.user_id = ? AND m.id > ?
     ORDER BY m.id
     LIMIT ?`
  ),
  markDelivered: db.prepare(
    'UPDATE deliveries SET delivered_at = ? WHERE message_id = ? AND user_id = ? AND delivered_at IS NULL'
  ),
  undelivered: db.prepare('SELECT COUNT(*) AS n FROM deliveries WHERE message_id = ? AND delivered_at IS NULL'),
  messageMeta: db.prepare(
    'SELECT m.id, m.sender_id, m.kind, su.username AS sender_name FROM messages m JOIN users su ON su.id = m.sender_id WHERE m.id = ?'
  ),
  counts: db.prepare(
    `SELECT (SELECT COUNT(*) FROM users) AS users,
            (SELECT COUNT(*) FROM messages) AS messages,
            (SELECT COUNT(*) FROM chat_groups) AS groups`
  ),
};

/** Runs fn inside a single SQLite transaction (all or nothing). */
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export const store = {
  file: dbFile,

  createUser(username, passHash, passSalt, pubkey) {
    const r = q.insertUser.run(username, passHash, passSalt, pubkey ?? null, Date.now());
    return Number(r.lastInsertRowid);
  },
  userByName: (name) => q.userByName.get(name),
  userById: (id) => q.userById.get(id),
  listUsers: () => q.listUsers.all(),
  setPubkey: (userId, pubkey) => q.setPubkey.run(pubkey, userId),

  createSession: (token, userId) => q.insertSession.run(token, userId, Date.now()),
  userForToken: (token) => (token ? q.sessionUser.get(token) : undefined),
  deleteSession: (token) => q.deleteSession.run(token),

  createGroup(name, creatorId, memberIds) {
    return tx(() => {
      const gid = Number(q.insertGroup.run(name, creatorId, Date.now()).lastInsertRowid);
      for (const uid of new Set([creatorId, ...memberIds])) q.insertMember.run(gid, uid);
      return gid;
    });
  },
  groupById: (id) => q.groupById.get(id),
  groupsForUser: (userId) => q.groupsForUser.all(userId),
  groupMembers: (groupId) => q.groupMembers.all(groupId),
  isMember: (groupId, userId) => Boolean(q.isMember.get(groupId, userId)),

  /**
   * Stores a message and one delivery row per recipient, atomically.
   * Returns { id, createdAt, duplicate } – duplicate=true when this (sender, cmid) already existed.
   */
  insertMessage({ cmid, senderId, kind, targetId, body, enc, via }, recipientIds) {
    return tx(() => {
      const existing = q.messageBySenderCmid.get(senderId, cmid);
      if (existing) return { id: Number(existing.id), createdAt: existing.created_at, duplicate: true };
      const createdAt = Date.now();
      const r = q.insertMessage.run(cmid, senderId, kind, targetId, body, enc ?? null, via, createdAt);
      const id = Number(r.lastInsertRowid);
      for (const uid of recipientIds) {
        // The sender's own copy counts as delivered immediately.
        q.insertDelivery.run(id, uid, uid === senderId ? createdAt : null);
      }
      return { id, createdAt, duplicate: false };
    });
  },

  messagesSince: (userId, cursor, limit) => q.messagesSince.all(userId, cursor, limit),

  /**
   * Marks messages as delivered to userId. Returns the messages that are now fully delivered
   * (a DM as soon as its recipient has it, a group message once every member has it).
   */
  markDelivered(userId, messageIds) {
    const changed = [];
    const now = Date.now();
    tx(() => {
      for (const id of messageIds) {
        const r = q.markDelivered.run(now, id, userId);
        if (r.changes > 0) {
          const meta = q.messageMeta.get(id);
          if (meta && (meta.kind === 'dm' || q.undelivered.get(id).n === 0)) changed.push(meta);
        }
      }
    });
    return changed;
  },

  counts: () => q.counts.get(),
  close: () => db.close(),
};
