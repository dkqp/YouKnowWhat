import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const inboxRetentionMs = 30 * 86400000;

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
    CREATE TABLE IF NOT EXISTS reply_spend (
      period TEXT NOT NULL, provider TEXT NOT NULL, micros INTEGER NOT NULL CHECK (micros >= 0),
      PRIMARY KEY (period, provider)
    );
    CREATE TABLE IF NOT EXISTS provider_usage (
      day TEXT NOT NULL, platform TEXT NOT NULL, account TEXT NOT NULL,
      provider TEXT NOT NULL, operation TEXT NOT NULL, model TEXT NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0, cost INTEGER NOT NULL DEFAULT 0, estimated INTEGER NOT NULL DEFAULT 0,
      input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, platform, account, provider, operation, model)
    );
    UPDATE inbox SET status = 'review' WHERE status = 'sending';
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(inbox)').all().map(({ name }) => name));
  if (!columns.has('draft_retry_at')) {
    db.exec('ALTER TABLE inbox ADD COLUMN draft_retry_at INTEGER NOT NULL DEFAULT 0');
  }
  if (!columns.has('source_code')) db.exec('ALTER TABLE inbox ADD COLUMN source_code TEXT');
  if (!columns.has('public_sources')) db.exec('ALTER TABLE inbox ADD COLUMN public_sources TEXT');
  if (!columns.has('actor')) db.exec('ALTER TABLE inbox ADD COLUMN actor TEXT');
  if (!columns.has('event_at')) db.exec('ALTER TABLE inbox ADD COLUMN event_at INTEGER');
  if (!columns.has('publish_error')) db.exec('ALTER TABLE inbox ADD COLUMN publish_error TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS inbox_source_code ON inbox (source_code) WHERE source_code IS NOT NULL');
  const all = db.prepare(`SELECT * FROM inbox WHERE status != 'deleted'
    ORDER BY status = 'ready' DESC,
      CASE WHEN status = 'ready' THEN received END ASC,
      received DESC, rowid DESC LIMIT 80`);
  const pending = db.prepare(`SELECT * FROM inbox WHERE status = 'new' AND draft_retry_at <= ?
    AND platform IN (SELECT value FROM json_each(?)) ORDER BY received, rowid LIMIT ?`);
  const select = db.prepare("SELECT * FROM inbox WHERE id = ? AND status != 'deleted'");
  const insert = db.prepare('INSERT OR IGNORE INTO inbox (id,platform,account,target,comment,prompt,received,actor,event_at) VALUES (?,?,?,?,?,?,?,?,?)');
  const prune = db.prepare("DELETE FROM inbox WHERE status != 'sending' AND received < ?");
  const codeExists = db.prepare('SELECT 1 FROM inbox WHERE source_code = ?');
  const publicReply = db.prepare("SELECT source_code, public_sources FROM inbox WHERE source_code = ? AND status = 'sent' AND received >= ?");
  const recentPublicReplies = db.prepare("SELECT source_code, public_sources FROM inbox WHERE source_code IS NOT NULL AND status = 'sent' AND received >= ? ORDER BY received DESC, rowid DESC LIMIT 12");
  const getValue = db.prepare('SELECT value FROM settings WHERE key = ?');
  const setValue = db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const deleteValue = db.prepare('DELETE FROM settings WHERE key = ?');
  const replySpend = db.prepare('SELECT micros FROM reply_spend WHERE period = ? AND provider = ?');
  const reserveReplySpend = db.prepare(`
    INSERT INTO reply_spend (period, provider, micros) VALUES (?,?,?)
    ON CONFLICT (period, provider) DO UPDATE SET micros = micros + excluded.micros
    WHERE micros + excluded.micros <= ?
  `);
  const adjustReplySpend = db.prepare('UPDATE reply_spend SET micros = micros + ? WHERE period = ? AND provider = ?');
  const recordUsage = db.prepare(`
    INSERT INTO provider_usage (day, platform, account, provider, operation, model, calls, cost, estimated)
    VALUES (?,?,?,?,?,?,1,?,?) ON CONFLICT (day, platform, account, provider, operation, model)
    DO UPDATE SET calls=calls+1, cost=cost+excluded.cost, estimated=estimated+excluded.estimated
  `);
  const finishUsage = db.prepare(`
    UPDATE provider_usage SET cost=cost+?, estimated=estimated+?, input=input+?, output=output+?
    WHERE day=? AND platform=? AND account=? AND provider=? AND operation=? AND model=?
  `);
  const usageRows = db.prepare(`
    SELECT platform, account, provider, operation, model,
      sum(calls) AS calls, sum(cost) AS cost, sum(estimated) AS estimated, sum(input) AS input, sum(output) AS output
    FROM provider_usage WHERE day >= ? || '-01' AND day <= ? || '-31'
    GROUP BY platform, account, provider, operation, model ORDER BY cost DESC, calls DESC
  `);
  const usagePeriods = db.prepare("SELECT DISTINCT substr(day,1,7) AS month FROM provider_usage UNION SELECT period FROM reply_spend ORDER BY month DESC LIMIT 24");

  function ingest(items) {
    db.exec('BEGIN');
    try {
      let count = 0;
      for (const item of items) {
        count += insert.run(item.id, item.platform, item.account, item.target, item.comment ?? null, item.prompt ?? null, Date.now(),
          item.actor ?? null, item.eventAt ?? null).changes;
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
    pending: (now, limit, platforms = ['instagram', 'x', 'xchat']) => pending.all(now, JSON.stringify(platforms), limit),
    cleanup: () => prune.run(Date.now() - inboxRetentionMs),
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
      return db.prepare("UPDATE inbox SET status='deleted', prompt=NULL, draft=NULL, sources=NULL, posted=NULL, comment=NULL, source_code=NULL, public_sources=NULL, actor=NULL, event_at=NULL, publish_error=NULL WHERE id=? AND status!='sending'").run(id).changes;
    },
    claim(id, text, source = null) {
      return db.prepare("UPDATE inbox SET status='sending', draft=?, source_code=?, public_sources=?, publish_error=NULL WHERE id=? AND status='ready'")
        .run(text, source?.code ?? null, source ? JSON.stringify(source.links) : null, id).changes;
    },
    complete(id, posted) {
      db.prepare("UPDATE inbox SET status=?, posted=? WHERE id=? AND status='sending'").run(posted ? 'sent' : 'review', posted, id);
    },
    retainUnsent(id, text, reason) {
      db.prepare("UPDATE inbox SET status='ready', draft=?, source_code=NULL, public_sources=NULL, publish_error=? WHERE id=? AND status='sending'")
        .run(text, reason, id);
    },
    newSourceCode() {
      let code;
      do { code = randomBytes(4).toString('hex').toUpperCase(); } while (codeExists.get(code));
      return code;
    },
    publishedWithLegacySources() {
      return db.prepare("SELECT id, draft, sources FROM inbox WHERE platform='instagram' AND status='sent' AND source_code IS NULL AND sources IS NOT NULL AND draft LIKE '%http%' AND received >= ?")
        .all(Date.now() - inboxRetentionMs);
    },
    attachLegacySources(id, code, links) {
      db.prepare("UPDATE inbox SET source_code=?, public_sources=? WHERE id=? AND status='sent' AND source_code IS NULL")
        .run(code, JSON.stringify(links), id);
    },
    publicReply: (code) => publicReply.get(code, Date.now() - inboxRetentionMs),
    recentPublicReplies: () => recentPublicReplies.all(Date.now() - inboxRetentionMs),
    readCursor(account) {
      const value = getValue.get(`x-cursor:${account}`)?.value;
      return value ? JSON.parse(value) : null;
    },
    saveCursor(account, value) {
      setValue.run(`x-cursor:${account}`, JSON.stringify(value));
    },
    withUsageTransaction(work) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    recordUsage: (...args) => recordUsage.run(...args),
    finishUsage: (...args) => finishUsage.run(...args),
    usageRows: period => usageRows.all(period, period),
    usagePeriods: () => usagePeriods.all().map(({ month }) => month),
    replySpend: (period, provider) => replySpend.get(period, provider)?.micros ?? 0,
    reserveReplySpend: (period, provider, estimate, limit) => reserveReplySpend.run(period, provider, estimate, limit).changes === 1,
    adjustReplySpend: (period, provider, delta) => adjustReplySpend.run(delta, period, provider),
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
    loadAutomation(platform) {
      const saved = getValue.get(`${platform}-automation`)?.value;
      return saved ? JSON.parse(saved) : null;
    },
    saveAutomation(platform, settings) {
      setValue.run(`${platform}-automation`, JSON.stringify(settings));
    },
    optOutOfAutoReply(platform, account, actor) {
      setValue.run(`auto-reply-opt-out:${platform}:${account}:${actor}`, 'true');
    },
    hasOptedOut(platform, account, actor) {
      return Boolean(getValue.get(`auto-reply-opt-out:${platform}:${account}:${actor}`));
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
