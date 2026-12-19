'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('util');
const { Store } = require('./store');
const { Game } = require('./game');

const scrypt = util.promisify(crypto.scrypt);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const SESSION_MS = 60 * 24 * 60 * 60 * 1000;
const NICK_RE = /^[0-9A-Za-zА-Яа-яЁё_]{3,16}$/;
const SID_RE = /^\d{5,12}$/;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};
const FALLBACK = 'Подключаю к вам Менеджера (Karroll)';
const FAQ = [
  { k: ['ник', 'имя', 'nick', 'смен'], a: 'Ник можно сменить раз в 30 дней: откройте меню (аватар справа вверху) → Настройки → Ник.' },
  { k: ['поиск', 'матч', 'найти', 'играть'], a: 'Выберите режим на вкладке «Поиск» и нажмите «Начать поиск». Поиск доступен после входа в аккаунт.' },
  { k: ['ммр', 'mmr', 'рейтинг', 'очк'], a: 'MMR — рейтинг игрока. Стартовый MMR — 300 (1 уровень). Победа даёт +50…80 MMR, поражение −50…80 MMR.' },
  { k: ['уровень', 'level', 'лвл'], a: 'Уровни от 1 до 10 считаются по MMR. Подбор матча идёт в пределах ±2 уровней.' },
  { k: ['блок', 'заблок', 'бан'], a: 'Второй отказ от матча — блокировка на 30 минут. Выход из лобби перед стартом — −100 MMR и блокировка на 15 минут.' },
  { k: ['друз', 'добав'], a: 'Друзей добавляют по ID Standoff 2 на вкладке «Друзья». Если добавление закрыто в настройках, добавить вас нельзя.' },
  { k: ['снег'], a: 'Снег включается и выключается в Настройках.' },
  { k: ['пожал', 'жалоб', 'репорт', 'отчет'], a: 'Пожаловаться можно на игрока из списка друзей или из карточки игрока в лобби.' },
];

function fail(msg, status = 400) {
  return Object.assign(new Error(msg), { status });
}

function str(v, max = 200) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 6 * 1024 * 1024) {
        reject(fail('Слишком большой запрос', 413));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' ? v : {});
      } catch (e) {
        reject(fail('Некорректный JSON'));
      }
    });
    req.on('error', reject);
  });
}

function createApp(opts = {}) {
  const dataDir = opts.dataDir || process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  const adminToken = opts.adminToken !== undefined ? opts.adminToken : (process.env.ADMIN_TOKEN || '');
  const store = new Store(dataDir);
  const db = store.db;
  const conns = new Map(); // uid -> Set(res)

  const notify = ids => {
    for (const id of new Set(ids)) {
      const set = conns.get(id);
      if (set) for (const res of set) res.write('event: changed\ndata: 1\n\n');
    }
  };
  const game = new Game(store, {
    notify,
    isOnline: id => (conns.get(id) || new Set()).size > 0,
    onlineCount: () => conns.size,
  });

  function authUser(req, urlToken) {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : urlToken;
    if (!token) return null;
    const s = db.sessions[token];
    if (!s) return null;
    if (Date.now() - s.created > SESSION_MS) {
      delete db.sessions[token];
      store.save();
      return null;
    }
    if (!db.users[s.uid]) return null;
    return { token, uid: s.uid };
  }

  function newSession(uid) {
    const token = crypto.randomBytes(32).toString('hex');
    db.sessions[token] = { uid, created: Date.now() };
    store.save();
    return token;
  }

  function nickTaken(nick) {
    return Object.values(db.users).some(u => u.nick.toLowerCase() === nick.toLowerCase());
  }

  async function hashPassword(pass, salt) {
    return (await scrypt(pass, salt, 32)).toString('hex');
  }

  function faqReply(text) {
    const t = text.toLowerCase();
    for (const item of FAQ) if (item.k.some(k => t.includes(k))) return item.a;
    return null;
  }

  function openSSE(req, res, uid) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    let set = conns.get(uid);
    const first = !set;
    if (!set) { set = new Set(); conns.set(uid, set); }
    set.add(res);
    if (first) notify(game.friendIds(uid));
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ping);
      set.delete(res);
      if (!set.size) {
        conns.delete(uid);
        notify(game.friendIds(uid));
      }
    });
  }

  const requireUser = ctx => ctx.uid;

  const routes = {
    'POST /api/register': {
      auth: false,
      fn: async ({ body }) => {
        const nick = str(body.nick, 16);
        const sid = str(body.sid, 12);
        const pass = typeof body.password === 'string' ? body.password : '';
        if (!NICK_RE.test(nick)) throw fail('Ник: 3–16 символов, буквы, цифры или _');
        if (!SID_RE.test(sid)) throw fail('ID Standoff 2: от 5 до 12 цифр');
        if (pass.length < 4 || pass.length > 100) throw fail('Пароль: минимум 4 символа');
        if (nickTaken(nick)) throw fail('Этот ник уже занят');
        if (Object.values(db.users).some(u => u.sid === sid)) throw fail('Аккаунт с этим ID уже зарегистрирован');
        const avatar = body.avatar ? store.saveUpload(body.avatar) : '';
        const salt = crypto.randomBytes(16).toString('hex');
        const id = crypto.randomBytes(8).toString('hex');
        db.users[id] = {
          id, nick, sid, avatar, salt, passHash: await hashPassword(pass, salt),
          mmr: 300, wins: 0, losses: 0, matches: 0,
          friends: [], privacy: { closeFriendAdd: false, closeDM: false }, snow: true,
          nickAt: 0, declines: 0, blockUntil: 0, blockReason: '', notice: null,
          createdAt: Date.now(),
        };
        const token = newSession(id);
        store.save();
        return { token };
      },
    },
    'POST /api/login': {
      auth: false,
      fn: async ({ body }) => {
        const nick = str(body.nick, 16).toLowerCase();
        const pass = typeof body.password === 'string' ? body.password : '';
        const u = Object.values(db.users).find(x => x.nick.toLowerCase() === nick);
        if (!u) throw fail('Неверный ник или пароль', 401);
        const hash = await hashPassword(pass, u.salt);
        const ok = crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(u.passHash, 'hex'));
        if (!ok) throw fail('Неверный ник или пароль', 401);
        return { token: newSession(u.id) };
      },
    },
    'POST /api/logout': {
      fn: ({ token }) => {
        delete db.sessions[token];
        store.save();
      },
    },
    'GET /api/state': { fn: ({ uid }) => game.getState(uid) },
    'GET /api/leaders': { auth: false, fn: () => ({ leaders: game.leaders() }) },
    'POST /api/me/settings': { fn: ({ uid, body }) => game.setNickAndSettings(uid, body) },
    'POST /api/ack': { fn: ({ uid }) => game.ack(uid) },
    'POST /api/friends/add': { fn: ({ uid, body }) => game.addFriend(uid, str(body.sid, 12)) },
    'POST /api/friends/remove': { fn: ({ uid, body }) => game.removeFriend(uid, str(body.id, 40)) },
    'GET /api/dm': {
      fn: ({ uid, url }) => ({ messages: game.dmHistory(uid, url.searchParams.get('with') || '') }),
    },
    'POST /api/dm': { fn: ({ uid, body }) => game.sendDM(uid, str(body.to, 40), body.text) },
    'POST /api/invite': { fn: ({ uid, body }) => game.invite(uid, str(body.friendId, 40)) },
    'POST /api/invite/accept': { fn: ({ uid, body }) => game.acceptInvite(uid, str(body.partyId, 40)) },
    'POST /api/invite/decline': { fn: ({ uid, body }) => game.declineInvite(uid, str(body.partyId, 40)) },
    'POST /api/party/leave': { fn: ({ uid }) => game.leaveParty(uid) },
    'POST /api/search': { fn: ({ uid, body }) => game.search(uid, str(body.mode, 10)) },
    'POST /api/search/cancel': { fn: ({ uid }) => game.cancelSearch(uid) },
    'POST /api/match/accept': { fn: ({ uid }) => game.accept(uid) },
    'POST /api/match/decline': { fn: ({ uid }) => game.decline(uid) },
    'POST /api/match/start': { fn: ({ uid }) => game.captainStart(uid) },
    'POST /api/match/cancel': { fn: ({ uid, body }) => game.captainCancel(uid, body.reason) },
    'POST /api/match/leave': { fn: ({ uid }) => game.leaveLobby(uid) },
    'POST /api/match/chat': { fn: ({ uid, body }) => game.postChat(uid, body.scope, body.text) },
    'POST /api/match/result': { fn: ({ uid, body }) => ({ match: game.submitResult(uid, body) }) },
    'POST /api/report': {
      fn: ({ uid, body }) => {
        const target = str(body.userId, 40);
        if (!db.users[target]) throw fail('Игрок не найден', 404);
        if (target === uid) throw fail('Нельзя пожаловаться на себя');
        const reason = str(body.reason, 60);
        if (!reason) throw fail('Укажите причину жалобы');
        db.reports.push({ id: crypto.randomBytes(8).toString('hex'), from: uid, target, reason, text: str(body.text, 500), at: Date.now() });
        store.save();
      },
    },
    'GET /api/support': {
      fn: ({ uid }) => ({ messages: db.support[uid] || [] }),
    },
    'POST /api/support': {
      fn: ({ uid, body }) => {
        const text = str(body.text, 500);
        if (!text) throw fail('Введите сообщение');
        const list = db.support[uid] || (db.support[uid] = []);
        const now = Date.now();
        list.push({ id: crypto.randomBytes(6).toString('hex'), from: 'user', text, at: now });
        const answer = faqReply(text);
        list.push({
          id: crypto.randomBytes(6).toString('hex'), from: 'support', at: now + 1,
          text: answer || FALLBACK,
        });
        if (list.length > 300) list.splice(0, list.length - 300);
        store.save();
      },
    },
    'GET /api/admin/reports': {
      auth: false,
      fn: ({ req }) => {
        const given = String(req.headers['x-admin-token'] || '');
        const a = Buffer.from(given), b = Buffer.from(adminToken);
        if (!adminToken || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          throw fail('Доступ запрещён', 403);
        }
        return {
          reports: db.reports.map(r => ({
            ...r,
            fromNick: db.users[r.from] ? db.users[r.from].nick : '?',
            targetNick: db.users[r.target] ? db.users[r.target].nick : '?',
            targetSid: db.users[r.target] ? db.users[r.target].sid : '?',
          })),
        };
      },
    },
  };

  function serveStatic(req, res, p) {
    let rel = decodeURIComponent(p);
    let base = PUBLIC_DIR;
    if (rel === '/') rel = '/index.html';
    if (rel.startsWith('/uploads/')) {
      base = store.uploadDir;
      rel = rel.slice('/uploads/'.length);
    }
    const file = path.normalize(path.join(base, rel));
    if (!file.startsWith(base + path.sep)) return sendJson(res, 404, { error: 'Не найдено' });
    fs.readFile(file, (err, data) => {
      if (err) return sendJson(res, 404, { error: 'Не найдено' });
      const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': type,
        'Cache-Control': base === store.uploadDir ? 'public, max-age=86400' : 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(data);
    });
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (!p.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Метод не разрешён' });
      return serveStatic(req, res, p);
    }
    if (req.method === 'GET' && p === '/api/events') {
      const auth = authUser(req, url.searchParams.get('token'));
      if (!auth) return sendJson(res, 401, { error: 'Войдите в аккаунт' });
      return openSSE(req, res, auth.uid);
    }
    const route = routes[`${req.method} ${p}`];
    if (!route) return sendJson(res, 404, { error: 'Не найдено' });
    const body = req.method === 'POST' ? await readBody(req) : {};
    const auth = route.auth === false ? null : authUser(req, null);
    if (route.auth !== false && !auth) return sendJson(res, 401, { error: 'Войдите в аккаунт' });
    const out = await route.fn({
      body, req, url, uid: auth ? auth.uid : null, token: auth ? auth.token : null,
    });
    sendJson(res, 200, out === undefined ? { ok: true } : out);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(err => {
      const status = err.status || 500;
      if (status === 500) console.error(err);
      if (!res.headersSent) {
        sendJson(res, status, { error: status === 500 ? 'Внутренняя ошибка сервера' : err.message });
      }
    });
  });

  // Keep matchmaking queues/matches in memory; users, sessions and history are persisted.
  const flush = () => { try { store.flush(); } catch (e) { console.error(e); } };
  return { server, store, game, flush };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const app = createApp();
  app.server.listen(port, () => {
    console.log(`LEDOKOL server on http://localhost:${port}`);
  });
  const shutdown = () => { app.flush(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createApp, FALLBACK };
