'use strict';
const crypto = require('crypto');

// MMR thresholds for levels 1..10 (MMR 300 = level 1).
const LEVELS = [0, 500, 750, 1000, 1250, 1500, 1750, 2000, 2250, 2500];
const SIZES = { duo: 2, comp: 5 }; // players per team
const MODE_NAMES = { duo: 'Напарники 2×2', comp: 'Соревновательный 5×5' };
const MAPS = ['Sandstone', 'Hanger', 'Province', 'Zone 7', 'Rust', 'Dust', 'Hacienda', 'Bridge'];
const ACCEPT_MS = 15 * 1000;
const LOBBY_MS = 3 * 60 * 1000;
const LEVEL_WINDOW = 2;
const DECLINE_BLOCK_MS = 30 * 60 * 1000;
const LEAVE_BLOCK_MS = 15 * 60 * 1000;
const LEAVE_PENALTY = 100;
const NICK_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CHAT = 200;
const MAX_PARTY = 5;

const rid = () => crypto.randomBytes(8).toString('hex');
const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });

function levelOf(mmr) {
  let lvl = 1;
  for (let i = 0; i < LEVELS.length; i++) if (mmr >= LEVELS[i]) lvl = i + 1;
  return lvl;
}

class Game {
  // hooks: { notify(ids), isOnline(uid), onlineCount() }
  constructor(store, hooks) {
    this.store = store;
    this.hooks = hooks;
    this.parties = new Map(); // partyId -> { id, leader, members[] }
    this.userParty = new Map(); // uid -> partyId
    this.queue = []; // { partyId, members[], mode, joinedAt }
    this.matches = new Map(); // matchId -> match
    this.userMatch = new Map(); // uid -> matchId
    this.invites = new Map(); // uid -> [{ partyId, from, at }]
    this.timers = new Map();
  }

  get users() { return this.store.db.users; }

  user(uid) {
    const u = this.users[uid];
    if (!u) throw fail('Пользователь не найден', 404);
    return u;
  }

  pub(u) {
    return { id: u.id, nick: u.nick, sid: u.sid, avatar: u.avatar || '', mmr: u.mmr, level: levelOf(u.mmr) };
  }

  card(u) { // public card without Standoff ID
    const { sid, ...rest } = this.pub(u);
    return rest;
  }

  isBlocked(u) { return (u.blockUntil || 0) > Date.now(); }
  partyOf(uid) { const pid = this.userParty.get(uid); return pid ? this.parties.get(pid) : undefined; }
  matchOf(uid) { const mid = this.userMatch.get(uid); return mid ? this.matches.get(mid) : undefined; }
  queueOf(uid) { const p = this.partyOf(uid); return p ? this.queue.find(e => e.partyId === p.id) : undefined; }
  busy(uid) { return !!(this.matchOf(uid) || this.queueOf(uid)); }
  friendIds(uid) { const u = this.users[uid]; return u ? u.friends.slice() : []; }
  avgMmr(e) { return e.members.reduce((s, m) => s + this.users[m].mmr, 0) / e.members.length; }
  teamOf(m, uid) { return m.teams.A.includes(uid) ? 'A' : m.teams.B.includes(uid) ? 'B' : null; }
  captainTeam(m, uid) { return m.captains.A === uid ? 'A' : m.captains.B === uid ? 'B' : null; }

  setTimer(key, ms, fn) {
    this.clearTimer(key);
    const h = setTimeout(() => { this.timers.delete(key); fn(); }, ms);
    this.timers.set(key, h);
  }

  clearTimer(key) {
    const h = this.timers.get(key);
    if (h) { clearTimeout(h); this.timers.delete(key); }
  }

  changed(ids) { this.hooks.notify(ids); }

  // ---------- profile ----------

  favMap(uid) {
    const count = {};
    for (const h of this.store.db.history) {
      if (h.ids.A.includes(uid) || h.ids.B.includes(uid)) count[h.map] = (count[h.map] || 0) + 1;
    }
    let best = null;
    for (const k of Object.keys(count)) if (!best || count[k] > count[best]) best = k;
    return best || '—';
  }

  sortedUsers() {
    return Object.values(this.users).sort((a, b) => b.mmr - a.mmr || a.createdAt - b.createdAt);
  }

  place(uid) { return this.sortedUsers().findIndex(u => u.id === uid) + 1; }

  leaders() {
    return this.sortedUsers().slice(0, 100).map((u, i) => ({
      place: i + 1, ...this.card(u), wins: u.wins, losses: u.losses, matches: u.matches,
    }));
  }

  getState(uid) {
    const u = this.user(uid);
    const m = this.matchOf(uid);
    const party = this.partyOf(uid);
    const q = this.queueOf(uid);
    const winrate = u.matches ? Math.round((u.wins / u.matches) * 100) : 0;
    const friends = u.friends
      .map(id => this.users[id])
      .filter(Boolean)
      .map(f => ({ ...this.pub(f), online: this.hooks.isOnline(f.id) }))
      .sort((a, b) => Number(b.online) - Number(a.online) || a.nick.localeCompare(b.nick));
    const invites = (this.invites.get(uid) || [])
      .filter(i => this.parties.has(i.partyId) && this.users[i.from])
      .map(i => ({ partyId: i.partyId, from: this.pub(this.users[i.from]) }));
    return {
      me: {
        ...this.pub(u), wins: u.wins, losses: u.losses, matches: u.matches, winrate,
        favMap: this.favMap(uid), place: this.place(uid), nickAt: u.nickAt || 0,
        privacy: { closeFriendAdd: !!u.privacy.closeFriendAdd, closeDM: !!u.privacy.closeDM },
        snow: u.snow !== false,
      },
      blockUntil: u.blockUntil || 0,
      blockReason: u.blockReason || '',
      notice: u.notice || null,
      online: this.hooks.onlineCount(),
      friends,
      invites,
      party: party ? {
        id: party.id, leader: party.leader, isLeader: party.leader === uid,
        members: party.members.map(id => this.pub(this.users[id])),
      } : null,
      queue: q ? { mode: q.mode, modeName: MODE_NAMES[q.mode], joinedAt: q.joinedAt } : null,
      match: m ? this.matchView(m, uid) : null,
    };
  }

  setNickAndSettings(uid, body) {
    const u = this.user(uid);
    if (body.nick !== undefined) {
      const nick = String(body.nick).trim();
      if (!/^[0-9A-Za-zА-Яа-яЁё_]{3,16}$/.test(nick)) throw fail('Ник: 3–16 символов, буквы, цифры или _');
      if (nick.toLowerCase() !== u.nick.toLowerCase()) {
        if (u.nickAt && Date.now() - u.nickAt < NICK_COOLDOWN_MS) {
          const days = Math.ceil((NICK_COOLDOWN_MS - (Date.now() - u.nickAt)) / 86400000);
          throw fail(`Ник можно менять раз в 30 дней. Осталось ${days} дн.`);
        }
        if (Object.values(this.users).some(x => x.id !== uid && x.nick.toLowerCase() === nick.toLowerCase())) {
          throw fail('Этот ник уже занят');
        }
        u.nick = nick;
        u.nickAt = Date.now();
      }
    }
    if (body.snow !== undefined) u.snow = !!body.snow;
    if (body.closeFriendAdd !== undefined) u.privacy.closeFriendAdd = !!body.closeFriendAdd;
    if (body.closeDM !== undefined) u.privacy.closeDM = !!body.closeDM;
    this.store.save();
    this.changed([uid]);
  }

  ack(uid) {
    const u = this.user(uid);
    u.notice = null;
    this.store.save();
    this.changed([uid]);
  }

  // ---------- friends & direct messages ----------

  addFriend(uid, sid) {
    const me = this.user(uid);
    sid = String(sid || '').trim();
    if (!/^\d{5,12}$/.test(sid)) throw fail('Введите корректный ID Standoff 2');
    const target = Object.values(this.users).find(x => x.sid === sid);
    if (!target) throw fail('Игрок с таким ID не найден');
    if (target.id === uid) throw fail('Нельзя добавить самого себя');
    if (me.friends.includes(target.id)) throw fail('Игрок уже в друзьях');
    if (target.privacy.closeFriendAdd) throw fail('Игрок закрыл добавление в друзья');
    me.friends.push(target.id);
    target.friends.push(uid);
    this.store.save();
    this.changed([uid, target.id]);
  }

  removeFriend(uid, fid) {
    const me = this.user(uid);
    me.friends = me.friends.filter(x => x !== fid);
    const other = this.users[fid];
    if (other) other.friends = other.friends.filter(x => x !== uid);
    this.store.save();
    this.changed([uid, fid]);
  }

  dmHistory(uid, fid) {
    this.assertFriends(uid, fid);
    return this.store.db.dms
      .filter(d => (d.from === uid && d.to === fid) || (d.from === fid && d.to === uid))
      .slice(-100);
  }

  assertFriends(uid, fid) {
    if (!this.user(uid).friends.includes(fid)) throw fail('Писать можно только друзьям');
  }

  sendDM(uid, to, text) {
    this.assertFriends(uid, to);
    const target = this.user(to);
    if (target.privacy.closeDM) throw fail('Игрок закрыл личные сообщения');
    text = String(text || '').trim();
    if (!text || text.length > 500) throw fail('Сообщение: от 1 до 500 символов');
    this.store.db.dms.push({ id: rid(), from: uid, to, text, at: Date.now() });
    if (this.store.db.dms.length > 20000) this.store.db.dms.splice(0, 5000);
    this.store.save();
    this.changed([uid, to]);
  }

  // ---------- parties & invites ----------

  ensureParty(uid) {
    let p = this.partyOf(uid);
    if (p) return p;
    p = { id: rid(), leader: uid, members: [uid] };
    this.parties.set(p.id, p);
    this.userParty.set(uid, p.id);
    return p;
  }

  invite(uid, friendId) {
    const me = this.user(uid);
    if (!me.friends.includes(friendId)) throw fail('Пригласить можно только друга');
    const f = this.user(friendId);
    if (this.matchOf(uid)) throw fail('Вы уже в матче');
    if (this.queueOf(uid)) throw fail('Сначала отмените поиск');
    if (this.partyOf(uid) && this.partyOf(uid).leader !== uid) throw fail('Приглашать может лидер группы');
    if (!this.hooks.isOnline(friendId)) throw fail(`${f.nick} сейчас не в сети`);
    if (this.busy(friendId) || this.partyOf(friendId)) throw fail(`${f.nick} сейчас занят`);
    if (this.isBlocked(f)) throw fail(`${f.nick} заблокирован`);
    const p = this.ensureParty(uid);
    if (p.members.length >= MAX_PARTY) throw fail(`В группе максимум ${MAX_PARTY} игроков`);
    const list = this.invites.get(friendId) || [];
    if (list.some(i => i.partyId === p.id)) throw fail('Приглашение уже отправлено');
    list.push({ partyId: p.id, from: uid, at: Date.now() });
    this.invites.set(friendId, list);
    this.changed([uid, friendId]);
  }

  acceptInvite(uid, partyId) {
    const list = this.invites.get(uid) || [];
    if (!list.some(i => i.partyId === partyId)) throw fail('Приглашение не найдено');
    this.invites.set(uid, list.filter(i => i.partyId !== partyId));
    const p = this.parties.get(partyId);
    if (!p) throw fail('Группа больше не существует');
    if (this.busy(uid) || this.partyOf(uid)) throw fail('Вы уже заняты');
    if (this.isBlocked(this.user(uid))) throw fail('Вы заблокированы');
    if (this.queue.some(e => e.partyId === p.id)) throw fail('Группа уже в поиске');
    if (p.members.length >= MAX_PARTY) throw fail('Группа заполнена');
    p.members.push(uid);
    this.userParty.set(uid, p.id);
    this.changed(p.members);
  }

  declineInvite(uid, partyId) {
    this.invites.set(uid, (this.invites.get(uid) || []).filter(i => i.partyId !== partyId));
    this.changed([uid]);
  }

  leaveParty(uid) {
    const p = this.partyOf(uid);
    if (!p) return;
    if (this.matchOf(uid)) throw fail('Нельзя покинуть группу во время матча');
    const before = p.members.slice();
    this.userParty.delete(uid);
    p.members = p.members.filter(x => x !== uid);
    this.queue = this.queue.filter(e => e.partyId !== p.id);
    if (!p.members.length) this.parties.delete(p.id);
    else if (p.leader === uid) p.leader = p.members[0];
    this.changed(before);
  }

  // ---------- matchmaking ----------

  search(uid, mode) {
    if (!SIZES[mode]) throw fail('Неизвестный режим');
    const me = this.user(uid);
    if (this.isBlocked(me)) throw fail('Вы заблокированы до ' + new Date(me.blockUntil).toLocaleTimeString('ru-RU'));
    if (this.matchOf(uid)) throw fail('Вы уже в матче');
    const p = this.ensureParty(uid);
    if (p.leader !== uid) throw fail('Поиск запускает лидер группы');
    if (this.queueOf(uid)) throw fail('Вы уже в поиске');
    if (p.members.length > SIZES[mode]) throw fail('В группе больше игроков, чем в команде этого режима');
    for (const m of p.members) {
      const mu = this.user(m);
      if (this.isBlocked(mu)) throw fail(`${mu.nick} заблокирован`);
      if (this.matchOf(m)) throw fail(`${mu.nick} уже в матче`);
    }
    this.queue.push({ partyId: p.id, members: p.members.slice(), mode, joinedAt: Date.now() });
    this.tryMatch(mode);
    this.changed(p.members);
  }

  cancelSearch(uid) {
    const p = this.partyOf(uid);
    if (!p || p.leader !== uid) throw fail('Отменить поиск может лидер группы');
    this.queue = this.queue.filter(e => e.partyId !== p.id);
    this.changed(p.members);
  }

  tryMatch(mode) {
    const need = SIZES[mode] * 2;
    let found = true;
    while (found) {
      found = false;
      const q = this.queue.filter(e => e.mode === mode).sort((a, b) => a.joinedAt - b.joinedAt);
      for (const seed of q) {
        const seedLvl = levelOf(this.avgMmr(seed));
        const picked = [seed];
        let total = seed.members.length;
        for (const e of q) {
          if (picked.includes(e)) continue;
          if (total + e.members.length > need) continue;
          if (Math.abs(levelOf(this.avgMmr(e)) - seedLvl) > LEVEL_WINDOW) continue;
          picked.push(e);
          total += e.members.length;
          if (total === need) break;
        }
        if (total === need) {
          this.createMatch(mode, picked);
          found = true;
          break;
        }
      }
    }
  }

  createMatch(mode, entries) {
    const size = SIZES[mode];
    const teams = { A: [], B: [] };
    const sum = { A: 0, B: 0 };
    const ents = entries.slice().sort((a, b) => b.members.length - a.members.length || this.avgMmr(b) - this.avgMmr(a));
    for (const e of ents) {
      const fits = t => teams[t].length + e.members.length <= size;
      const cands = ['A', 'B'].filter(fits);
      if (cands.length) {
        const t = cands.sort((x, y) => sum[x] - sum[y])[0];
        teams[t].push(...e.members);
        sum[t] += this.avgMmr(e) * e.members.length;
      } else {
        for (const m of e.members) {
          const t = teams.A.length < size ? 'A' : 'B';
          teams[t].push(m);
          sum[t] += this.users[m].mmr;
        }
      }
    }
    const best = t => teams[t].reduce((b, m) => (!b || this.users[m].mmr > this.users[b].mmr ? m : b), null);
    const id = crypto.randomUUID();
    const match = {
      id, mode, status: 'accepting',
      map: MAPS[crypto.randomInt(MAPS.length)],
      players: [...teams.A, ...teams.B],
      teams,
      captains: { A: best('A'), B: best('B') },
      accepted: [],
      deadline: Date.now() + ACCEPT_MS,
      lobbyDeadline: 0,
      startedAt: 0,
      chat: [],
    };
    this.matches.set(id, match);
    for (const p of match.players) this.userMatch.set(p, id);
    this.queue = this.queue.filter(e => !entries.includes(e));
    this.setTimer(`${id}:accept`, ACCEPT_MS + 100, () => this.acceptTimeout(id));
    this.changed(match.players);
    return match;
  }

  matchView(m, uid) {
    const seat = id => ({
      ...this.card(this.users[id]),
      sid: m.teams.A.includes(id) || m.teams.B.includes(id) ? this.users[id].sid : '',
      accepted: m.accepted.includes(id),
      captain: m.captains.A === id || m.captains.B === id,
      team: this.teamOf(m, id),
    });
    const team = this.teamOf(m, uid);
    return {
      id: m.id,
      mode: m.mode,
      modeName: MODE_NAMES[m.mode],
      status: m.status,
      map: m.map,
      deadline: m.deadline,
      lobbyDeadline: m.lobbyDeadline,
      startedAt: m.startedAt,
      team,
      captainOf: this.captainTeam(m, uid),
      acceptedCount: m.accepted.length,
      total: m.players.length,
      teams: { A: m.teams.A.map(seat), B: m.teams.B.map(seat) },
      chat: m.chat.filter(c => c.scope === 'all' || c.team === team).slice(-MAX_CHAT),
    };
  }

  accept(uid) {
    const m = this.matchOf(uid);
    if (!m || m.status !== 'accepting') throw fail('Матч уже не ожидает подтверждения');
    if (!m.accepted.includes(uid)) m.accepted.push(uid);
    if (m.accepted.length === m.players.length) this.startLobby(m);
    else this.changed(m.players);
  }

  decline(uid) {
    const m = this.matchOf(uid);
    if (!m || m.status !== 'accepting') throw fail('Матч уже не ожидает подтверждения');
    this.penalizeDecline(uid);
    this.cancelMatch(m, 'Игрок отказался от матча');
  }

  penalizeDecline(uid) {
    const u = this.users[uid];
    u.declines = (u.declines || 0) + 1;
    if (u.declines >= 2) {
      u.blockUntil = Date.now() + DECLINE_BLOCK_MS;
      u.blockReason = 'Повторный отказ от матча';
      u.declines = 0;
    }
    this.store.save();
  }

  acceptTimeout(id) {
    const m = this.matches.get(id);
    if (!m || m.status !== 'accepting') return;
    for (const p of m.players) if (!m.accepted.includes(p)) this.penalizeDecline(p);
    this.cancelMatch(m, 'Не все игроки подтвердили матч вовремя');
  }

  startLobby(m) {
    m.status = 'lobby';
    m.lobbyDeadline = Date.now() + LOBBY_MS;
    this.clearTimer(`${m.id}:accept`);
    this.setTimer(`${m.id}:lobby`, LOBBY_MS, () => this.cancelMatch(m, 'Лобби не собрано за 3 минуты'));
    this.changed(m.players);
  }

  captainStart(uid) {
    const m = this.matchOf(uid);
    if (!m || m.status !== 'lobby') throw fail('Матч не в стадии лобби');
    if (!this.captainTeam(m, uid)) throw fail('Матч начинает капитан команды');
    this.clearTimer(`${m.id}:lobby`);
    m.status = 'playing';
    m.startedAt = Date.now();
    this.changed(m.players);
  }

  captainCancel(uid, reason) {
    const m = this.matchOf(uid);
    if (!m || m.status !== 'lobby') throw fail('Отменить можно только лобби до старта матча');
    if (!this.captainTeam(m, uid)) throw fail('Отменить игру может капитан команды');
    reason = String(reason || '').trim();
    if (reason.length < 3 || reason.length > 200) throw fail('Укажите причину (от 3 до 200 символов)');
    this.cancelMatch(m, `Капитан отменил игру: ${reason}`);
  }

  leaveLobby(uid) {
    const m = this.matchOf(uid);
    if (!m || m.status !== 'lobby') throw fail('Покинуть можно только лобби до старта матча');
    const u = this.users[uid];
    u.mmr = Math.max(0, u.mmr - LEAVE_PENALTY);
    u.blockUntil = Date.now() + LEAVE_BLOCK_MS;
    u.blockReason = 'Выход из лобби перед матчем';
    this.cancelMatch(m, `${u.nick} покинул лобби. Матч отменён`);
    u.notice = {
      id: rid(), kind: 'info', title: 'Вы покинули лобби',
      text: `Штраф: −${LEAVE_PENALTY} MMR и блокировка на 15 минут.`,
      blockUntil: u.blockUntil, blockReason: u.blockReason,
    };
    this.store.save();
    this.changed([uid]);
  }

  cancelMatch(m, reason) {
    if (m.status === 'finished' || m.status === 'cancelled') return;
    m.status = 'cancelled';
    this.clearTimer(`${m.id}:accept`);
    this.clearTimer(`${m.id}:lobby`);
    for (const p of m.players) {
      this.userMatch.delete(p);
      const u = this.users[p];
      const blocked = this.isBlocked(u);
      u.notice = {
        id: rid(), kind: 'info', title: 'Матч отменён', text: reason,
        blockUntil: blocked ? u.blockUntil : 0, blockReason: blocked ? u.blockReason : '',
      };
    }
    this.matches.delete(m.id);
    this.store.save();
    this.changed(m.players);
  }

  postChat(uid, scope, text) {
    const m = this.matchOf(uid);
    if (!m || m.status === 'accepting') throw fail('Чат доступен после подтверждения матча');
    text = String(text || '').trim();
    if (!text || text.length > 300) throw fail('Сообщение: от 1 до 300 символов');
    const team = this.teamOf(m, uid);
    m.chat.push({
      id: rid(), from: uid, nick: this.users[uid].nick, team,
      scope: scope === 'team' ? 'team' : 'all', text, at: Date.now(),
    });
    if (m.chat.length > MAX_CHAT) m.chat.splice(0, m.chat.length - MAX_CHAT);
    this.changed(m.players);
  }

  submitResult(uid, body) {
    const m = this.matchOf(uid);
    if (!m || m.status !== 'playing') throw fail('Матч сейчас не идёт');
    if (!this.captainTeam(m, uid)) throw fail('Результат отправляет капитан команды');
    const a = Number(body.scoreA);
    const b = Number(body.scoreB);
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0 || a > 30 || b > 30) {
      throw fail('Неверный счёт');
    }
    if (a === b) throw fail('Ничья невозможна: укажите победившую команду');
    if (typeof body.photo !== 'string' || !body.photo) throw fail('Прикрепите фото итогов матча');
    const photo = this.store.saveUpload(body.photo);
    const winner = a > b ? 'A' : 'B';
    const delta = 50 + crypto.randomInt(31); // 50..80
    const summary = {
      id: m.id, mode: m.mode, map: m.map, winner, scores: { A: a, B: b }, delta, photo,
      at: Date.now(),
      ids: { A: m.teams.A.slice(), B: m.teams.B.slice() },
      names: {
        A: m.teams.A.map(id => this.users[id].nick),
        B: m.teams.B.map(id => this.users[id].nick),
      },
    };
    for (const team of ['A', 'B']) {
      for (const id of m.teams[team]) {
        const u = this.users[id];
        const won = team === winner;
        u.mmr = Math.max(0, u.mmr + (won ? delta : -delta));
        u.matches += 1;
        if (won) u.wins += 1; else u.losses += 1;
        u.notice = {
          id: rid(), kind: 'result', title: won ? 'Победа!' : 'Поражение',
          text: won ? `Вы получили +${delta} MMR` : `Вы потеряли −${delta} MMR`,
          won, delta: won ? delta : -delta, result: summary,
        };
      }
    }
    m.status = 'finished';
    this.clearTimer(`${m.id}:lobby`);
    for (const p of m.players) this.userMatch.delete(p);
    this.matches.delete(m.id);
    this.store.db.history.push(summary);
    this.store.save();
    this.changed(m.players);
    return summary;
  }
}

module.exports = { Game, levelOf, LEVELS, SIZES, MODE_NAMES, MAPS, LEAVE_PENALTY };
