import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { HttpError, matches, readBody } from './http.mjs';

const derive = promisify(scrypt);
const cookieName = '__Host-ykw-admin';
const lifetime = 8 * 60 * 60 * 1000;
const usernameValid = username => typeof username === 'string' && /^[a-z][a-z0-9._-]{2,39}$/.test(username);
const passwordValid = password => typeof password === 'string' && Buffer.byteLength(password) <= 256 && [...password].length >= 16;
const digest = token => createHash('sha256').update(token).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const cookie = (token, age) => `${cookieName}=${token}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;

async function passwordHash(password, salt) {
  return derive(password, salt, 32, { N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 });
}

export function createOperatorAuth(path) {
  const initialPath = path + '.initial';
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 2000;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS admin (
      singleton INTEGER PRIMARY KEY CHECK (singleton=1),
      username TEXT NOT NULL, salt TEXT NOT NULL, verifier BLOB NOT NULL, revision TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_session (digest TEXT PRIMARY KEY, revision TEXT NOT NULL, expires INTEGER NOT NULL);
  `);
  const user = db.prepare('SELECT username, salt, verifier, revision FROM admin WHERE singleton=1');
  const lookup = db.prepare(`
    SELECT admin.username FROM admin_session JOIN admin ON admin.revision=admin_session.revision
    WHERE admin_session.digest=? AND expires>?
  `);
  const dummySalt = secret();
  const dummyVerifier = randomBytes(32);
  const windowMs = 5 * 60000;
  let attempts = [];
  let inFlight = false;

  const getToken = req => req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const session = req => {
    const token = getToken(req);
    return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? lookup.get(digest(token), Date.now()) : null;
  };

  async function verify(username, password) {
    if (!passwordValid(password) || typeof username !== 'string' || username.length > 40) throw new HttpError(401, '아이디 또는 비밀번호를 확인해 주세요.');
    const now = Date.now();
    attempts = attempts.filter(at => at > now - windowMs);
    if (attempts.length >= 10 || inFlight) throw new HttpError(429, '잠시 후 다시 시도해 주세요.');
    attempts.push(now);
    inFlight = true;
    try {
      const registered = user.get();
      const guess = await passwordHash(password, registered?.salt ?? dummySalt);
      const valid = timingSafeEqual(guess, registered?.verifier ?? dummyVerifier);
      if (!valid || !registered || !matches(username, registered.username)) throw new HttpError(401, '아이디 또는 비밀번호를 확인해 주세요.');
      attempts = [];
      return registered;
    } finally {
      inFlight = false;
    }
  }

  async function login(req, res) {
    if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') throw new HttpError(415, '로그인 폼을 사용해 주세요.');
    const form = new URLSearchParams((await readBody(req)).toString());
    const registered = await verify(form.get('username'), form.get('password'));
    const token = secret();
    const now = Date.now();
    db.prepare('DELETE FROM admin_session WHERE expires<=?').run(now);
    db.prepare('INSERT INTO admin_session VALUES (?,?,?)').run(digest(token), registered.revision, now + lifetime);
    res.setHeader('Set-Cookie', cookie(token, lifetime / 1000));
  }

  function logout(req, res) {
    const token = getToken(req);
    if (token) db.prepare('DELETE FROM admin_session WHERE digest=?').run(digest(token));
    res.setHeader('Set-Cookie', cookie('', 0));
  }

  async function change({ currentPassword, newPassword, newUsername }) {
    const current = user.get();
    if (!usernameValid(newUsername)) throw new HttpError(400, '아이디는 영문 소문자로 시작하고 3~40자의 영문·숫자·점·밑줄·하이픈을 사용해 주세요.');
    const changingPassword = newPassword !== '';
    if (changingPassword && (!passwordValid(newPassword) || currentPassword === newPassword)) {
      throw new HttpError(400, '새 비밀번호는 현재 비밀번호와 다르게 16자 이상 입력해 주세요.');
    }
    if (!changingPassword && newUsername === current?.username) throw new HttpError(400, '변경할 아이디나 비밀번호를 입력해 주세요.');
    const registered = await verify(current?.username, currentPassword);
    const salt = changingPassword ? secret() : registered.salt;
    const verifier = changingPassword ? await passwordHash(newPassword, salt) : registered.verifier;
    const updated = db.prepare('UPDATE admin SET username=?, salt=?, verifier=?, revision=? WHERE singleton=1 AND revision=?')
      .run(newUsername, salt, verifier, secret(), registered.revision).changes;
    if (!updated) throw new HttpError(409, '로그인 정보가 이미 변경됐습니다. 다시 로그인해 주세요.');
    if (changingPassword && existsSync(initialPath)) unlinkSync(initialPath);
  }

  async function initialize(username = 'admin') {
    if (!usernameValid(username)) throw new Error('Invalid admin username');
    if (user.get()) return false;
    const password = secret();
    const salt = secret();
    const verifier = await passwordHash(password, salt);
    writeFileSync(initialPath, password, { flag: 'wx', mode: 0o600 });
    try {
      db.prepare('INSERT INTO admin VALUES (1,?,?,?,?)').run(username, salt, verifier, secret());
    } catch (error) {
      unlinkSync(initialPath);
      throw error;
    }
    return true;
  }

  function claimInitial() {
    if (!existsSync(initialPath)) throw new HttpError(404, '받을 수 있는 초기 비밀번호가 없습니다.');
    const password = readFileSync(initialPath, 'utf8');
    unlinkSync(initialPath);
    return { username: user.get().username, password };
  }

  return {
    login, session, logout, change, initialize, claimInitial,
    username: () => user.get()?.username ?? null,
    initialAvailable: () => existsSync(initialPath),
    close: () => db.close(),
  };
}

export function adminPage(error = '') {
  // Only fixed server error messages are passed in.
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>관리자 로그인 · You know what?</title><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/operator.css"></head>
<body class="console login-page"><main class="console-card login-card">
  <div class="card-head"><div><p>You know what?</p><h1>관리자 로그인</h1></div><a href="/">공개 페이지</a></div>
  <form class="card-body" method="post" action="/admin/login">
    <label class="setting-field">아이디<input name="username" autocomplete="username" required maxlength="40"></label>
    <label class="setting-field">비밀번호<input type="password" name="password" autocomplete="current-password" required maxlength="256"></label>
    ${error ? `<p class="console-message" role="alert">${error}</p>` : ''}
    <button class="primary" type="submit">로그인</button>
  </form>
</main></body></html>`;
}
