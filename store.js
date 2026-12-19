'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const EMPTY = () => ({ users: {}, sessions: {}, history: [], dms: [], reports: [], support: {} });

// Persistent storage: one JSON file with atomic writes (tmp file + rename).
class Store {
  constructor(dir) {
    this.dir = dir;
    this.uploadDir = path.join(dir, 'uploads');
    this.file = path.join(dir, 'db.json');
    fs.mkdirSync(this.uploadDir, { recursive: true });
    let loaded = null;
    try {
      loaded = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) {
      loaded = null;
    }
    this.db = Object.assign(EMPTY(), loaded || {});
    this._timer = null;
  }

  save() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush();
    }, 150);
  }

  flush() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.db));
    fs.renameSync(tmp, this.file);
  }

  // Accepts a data:image/... base64 URL, stores it on disk and returns its public URL.
  saveUpload(dataUrl) {
    const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
    if (!m) throw Object.assign(new Error('Неверный формат изображения'), { status: 400 });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 4 * 1024 * 1024) {
      throw Object.assign(new Error('Изображение слишком большое (максимум 4 МБ)'), { status: 400 });
    }
    const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
    const name = crypto.randomBytes(12).toString('hex') + '.' + ext;
    fs.writeFileSync(path.join(this.uploadDir, name), buf);
    return '/uploads/' + name;
  }
}

module.exports = { Store };
