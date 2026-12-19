'use strict';
// Smoke test: boots the server on a temp data dir and plays a full match
// (4 players -> duo queue -> accept -> lobby -> start -> result) over HTTP + SSE.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { createApp } = require('../server/server');

const PNG = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg-bytes-for-test').toString('base64');

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledokol-test-'));
  const app = createApp({ dataDir, adminToken: 'test-admin' });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  async function call(method, url, token, body) {
    const r = await fetch(base + url, {
      method,
      headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, data };
  }

  const names = ['alpha', 'bravo', 'charlie', 'delta'];
  const users = [];
  for (let i = 0; i < names.length; i++) {
    const r = await call('POST', '/api/register', null, { nick: names[i], sid: String(10000000 + i), password: 'pass1234' });
    assert.strictEqual(r.status, 200, 'register ' + names[i]);
    users.push({ nick: names[i], token: r.data.token });
  }

  // Validation and auth
  assert.strictEqual((await call('POST', '/api/register', null, { nick: 'alpha', sid: '99999999', password: 'pass1234' })).status, 400, 'duplicate nick');
  assert.strictEqual((await call('POST', '/api/login', null, { nick: 'alpha', password: 'wrong' })).status, 401, 'bad password');
  assert.strictEqual((await call('GET', '/api/state', null)).status, 401, 'state needs auth');
  assert.strictEqual((await call('POST', '/api/search', users[0].token, { mode: 'duo' })).status, 200, 'search');

  // Queue entries: 4 single players should form a duo match
  for (let i = 1; i < 4; i++) {
    assert.strictEqual((await call('POST', '/api/search', users[i].token, { mode: 'duo' })).status, 200, 'search ' + i);
  }
  for (const u of users) {
    const s = (await call('GET', '/api/state', u.token)).data;
    assert.ok(s.match && s.match.status === 'accepting', 'match created for ' + u.nick);
    assert.strictEqual(s.match.total, 4);
  }

  // Everyone accepts -> lobby
  for (const u of users) assert.strictEqual((await call('POST', '/api/match/accept', u.token)).status, 200);
  const lobbyState = (await call('GET', '/api/state', users[0].token)).data;
  assert.strictEqual(lobbyState.match.status, 'lobby');
  const captainA = lobbyState.match.teams.A.find(p => p.captain);
  const captainB = lobbyState.match.teams.B.find(p => p.captain);
  assert.ok(captainA && captainB, 'both team captains exist');
  assert.strictEqual(lobbyState.match.teams.A.length, 2);
  assert.strictEqual(lobbyState.match.teams.B.length, 2);

  // Chat
  const capAtok = users.find(u => u.nick === captainA.nick).token;
  assert.strictEqual((await call('POST', '/api/match/chat', capAtok, { scope: 'all', text: 'привет' })).status, 200);

  // Captain starts, captain submits result
  const capA = users.find(u => u.nick === captainA.nick);
  assert.strictEqual((await call('POST', '/api/match/start', capA.token)).status, 200);
  const mmrBefore = {};
  for (const u of users) mmrBefore[u.nick] = (await call('GET', '/api/state', u.token)).data.me.mmr;
  const res = await call('POST', '/api/match/result', capA.token, { scoreA: 13, scoreB: 7, photo: PNG });
  assert.strictEqual(res.status, 200, 'result: ' + JSON.stringify(res.data));
  const delta = res.data.match.delta;
  assert.ok(delta >= 50 && delta <= 80, 'delta 50..80');
  for (const u of users) {
    const s = (await call('GET', '/api/state', u.token)).data;
    assert.strictEqual(s.match, null, 'match cleared');
    const won = res.data.match.ids.A.includes((await call('GET', '/api/state', u.token)).data.me.id);
    const expected = mmrBefore[u.nick] + (won ? delta : -delta);
    assert.strictEqual(s.me.mmr, expected, 'mmr updated for ' + u.nick);
    assert.strictEqual(s.me.matches, 1);
  }

  // Leaderboard and reports and support
  const leaders = (await call('GET', '/api/leaders', null)).data.leaders;
  assert.strictEqual(leaders.length, 4);
  assert.strictEqual((await call('POST', '/api/report', users[1].token, { userId: (await call('GET', '/api/state', users[0].token)).data.me.id, reason: 'Читы' })).status, 200);
  const adminOk = await fetch(base + '/api/admin/reports', { headers: { 'x-admin-token': 'test-admin' } });
  assert.strictEqual(adminOk.status, 200);
  assert.strictEqual((await call('GET', '/api/admin/reports', null)).status, 403, 'admin needs token');
  const sup = await call('POST', '/api/support', users[0].token, { text: 'странный вопрос про космос' });
  assert.strictEqual(sup.status, 200);
  const supMsgs = (await call('GET', '/api/support', users[0].token)).data.messages;
  assert.strictEqual(supMsgs[supMsgs.length - 1].text, 'Подключаю к вам Менеджера (Karroll)');

  // Friends and DM
  const bravoSid = (await call('GET', '/api/state', users[1].token)).data.me.sid;
  assert.strictEqual((await call('POST', '/api/friends/add', users[0].token, { sid: bravoSid })).status, 200);
  assert.strictEqual((await call('POST', '/api/dm', users[0].token, { to: (await call('GET', '/api/state', users[1].token)).data.me.id, text: 'hi' })).status, 200);
  assert.strictEqual((await call('POST', '/api/dm', users[2].token, { to: (await call('GET', '/api/state', users[1].token)).data.me.id, text: 'x' })).status, 400, 'DM only to friends');

  // Two declines -> 30 minute block for the decliner
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 4; i++) {
      assert.strictEqual((await call('POST', '/api/search', users[i].token, { mode: 'duo' })).status, 200, 'requeue ' + i);
    }
    const st = (await call('GET', '/api/state', users[3].token)).data;
    assert.ok(st.match && st.match.status === 'accepting', 'accepting round ' + round);
    assert.strictEqual((await call('POST', '/api/match/decline', users[3].token)).status, 200);
  }
  const blocked = (await call('GET', '/api/state', users[3].token)).data;
  assert.ok(blocked.blockUntil > Date.now() + 29 * 60 * 1000, 'blocked for ~30 minutes');
  assert.strictEqual((await call('POST', '/api/search', users[3].token, { mode: 'duo' })).status, 400, 'blocked user cannot search');
  assert.strictEqual(blocked.notice.kind, 'info');

  app.flush();
  app.server.close();
  console.log('smoke test passed');
}

main().catch(err => {
  console.error('smoke test FAILED:', err);
  process.exit(1);
});
