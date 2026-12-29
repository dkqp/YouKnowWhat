import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const retention = 30 * 86400000;

export function openStore(path, encryptionKey) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const key = encryptionKey ? Buffer.from(encryptionKey, 'base64url') : null;
  if (key && key.length !== 32) throw new Error('TOKEN_ENCRYPTION_KEY는 base64url 형식의 32바이트 값이어야 합니다.');
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    PRAGMA busy_timeout = 2000;
    CREATE TABLE IF NOT EXISTS inbox (
      id TEXT PRIMARY KEY, platform TEXT NOT NULL, account TEXT NOT NULL, target TEXT NOT NULL,
      comment TEXT, prompt TEXT, draft TEXT, sources TEXT, posted TEXT,
      status TEXT NOT NULL DEFAULT 'new', received INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    UPDATE inbox SET status = 'review' WHERE status = 'sending';
  `);
  if (!db.prepare('PRAGMA table_info(inbox)').all().some(({ name }) => name === 'draft_retry_at')) {
    db.exec('ALTER TABLE inbox ADD COLUMN draft_retry_at INTEGER NOT NULL DEFAULT 0');
  }
  const all = db.prepare(`SELECT * FROM inbox WHERE status != 'deleted'
    ORDER BY status = 'ready' DESC,
      CASE WHEN status = 'ready' THEN received END ASC,
      received DESC, rowid DESC LIMIT 80`);
  const pending = db.prepare("SELECT * FROM inbox WHERE status = 'new' AND draft_retry_at <= ? AND (? IS NULL OR (platform = 'instagram') = ?) ORDER BY received, rowid LIMIT ?");
  const select = db.prepare("SELECT * FROM inbox WHERE id = ? AND status != 'deleted'");
  const insert = db.prepare('INSERT OR IGNORE INTO inbox (id,platform,account,target,comment,prompt,received) VALUES (?,?,?,?,?,?,?)');
  const prune = db.prepare("DELETE FROM inbox WHERE status != 'sending' AND received < ?");
  const getValue = db.prepare('SELECT value FROM settings WHERE key = ?');
  const setValue = db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const deleteValue = db.prepare('DELETE FROM settings WHERE key = ?');

  function ingest(items) {
    db.exec('BEGIN');
    try {
      let count = 0;
      for (const item of items) {
        count += insert.run(item.id, item.platform, item.account, item.target, item.comment ?? null, item.prompt ?? null, Date.now()).changes;
      }
      db.exec('COMMIT');
      return count;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    ingest, all: () => all.all(), get: (id) => select.get(id),
    pending: (now, limit, instagramOnly = null) => {
      const channel = instagramOnly === null ? null : Number(instagramOnly);
      return pending.all(now, channel, channel, limit);
    },
    cleanup: () => prune.run(Date.now() - retention),
    rememberPrompt(id, prompt) {
      db.prepare("UPDATE inbox SET prompt=? WHERE id=? AND status='new'").run(prompt, id);
    },
    deferDraft(id, until) {
      db.prepare("UPDATE inbox SET draft_retry_at=? WHERE id=? AND status='new'").run(until, id);
    },
    saveDraft(id, prompt, draft) {
      return db.prepare("UPDATE inbox SET prompt=?, draft=?, sources=?, draft_retry_at=0, status='ready' WHERE id=? AND status IN ('new','ready')")
        .run(prompt, draft.text, JSON.stringify(draft.sources), id).changes;
    },
    savePrompt(id, prompt) {
      return db.prepare("UPDATE inbox SET prompt=?, status='ready' WHERE id=? AND status IN ('new','ready')").run(prompt, id).changes;
    },
    ignore(id) {
      db.prepare("UPDATE inbox SET status='ignored' WHERE id=? AND status IN ('new','ready')").run(id);
    },
    forget(id) {
      return db.prepare("UPDATE inbox SET status='deleted', prompt=NULL, draft=NULL, sources=NULL, posted=NULL, comment=NULL WHERE id=? AND status!='sending'").run(id).changes;
    },
    claim(id, text) {
      return db.prepare("UPDATE inbox SET status='sending', draft=? WHERE id=? AND status='ready'").run(text, id).changes;
    },
    complete(id, posted) {
      db.prepare("UPDATE inbox SET status=?, posted=? WHERE id=? AND status='sending'").run(posted ? 'sent' : 'review', posted, id);
    },
    readCursor(account) {
      const value = getValue.get(`x-cursor:${account}`)?.value;
      return value ? JSON.parse(value) : null;
    },
    saveCursor(account, value) {
      setValue.run(`x-cursor:${account}`, JSON.stringify(value));
    },
    loadReplySettings() {
      const stored = getValue.get('reply-settings');
      return stored ? JSON.parse(stored.value) : null;
    },
    saveReplySettings(value) {
      if (value === null) deleteValue.run('reply-settings');
      else setValue.run('reply-settings', JSON.stringify(value));
    },
    loadPublishing(platform) {
      const saved = getValue.get(`publish:${platform}`)?.value;
      return saved === undefined ? null : saved === 'true';
    },
    savePublishing(platform, enabled) {
      setValue.run(`publish:${platform}`, String(enabled));
    },
    loadInstagramAutomation() {
      const saved = getValue.get('instagram-automation')?.value;
      return saved ? JSON.parse(saved) : null;
    },
    saveInstagramAutomation(settings) {
      setValue.run('instagram-automation', JSON.stringify(settings));
    },
    canSaveToken: Boolean(key),
    getToken() {
      const value = getValue.get('x-token')?.value;
      if (!key || !value) return null;
      const [iv, tag, encrypted] = value.split('.').map((part) => Buffer.from(part, 'base64url'));
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]));
    },
    saveToken(token) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(token)), cipher.final()]);
      setValue.run('x-token', [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64url')).join('.'));
    },
  };
}
