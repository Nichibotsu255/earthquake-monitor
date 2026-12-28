'use strict';
const {DatabaseSync} = require('node:sqlite');
const {mkdirSync} = require('node:fs');
const {dirname} = require('node:path');
const {createHash} = require('node:crypto');
const {deflateRawSync,inflateRawSync} = require('node:zlib');
const {DAY,USGS_REFRESH,CN_REFRESH,REQUEST_TIMEOUT,availableAt} = require('../src/catalog.js');

const periods = {JMA:60_000,CENC:CN_REFRESH,USGS:USGS_REFRESH};
const sources = Object.keys(periods);
const maxSilence = source => 2*periods[source]+REQUEST_TIMEOUT;
const schema = `
  CREATE TABLE IF NOT EXISTS reports(
    sequence INTEGER PRIMARY KEY,
    source TEXT NOT NULL,
    external_id TEXT NOT NULL,
    origin INTEGER NOT NULL,
    issued INTEGER,
    received INTEGER NOT NULL,
    available INTEGER NOT NULL,
    channel TEXT NOT NULL,
    observations INTEGER NOT NULL,
    digest BLOB NOT NULL,
    payload BLOB NOT NULL,
    UNIQUE(source,external_id,digest)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS reports_origin ON reports(origin,available);
  CREATE TABLE IF NOT EXISTS feeds(
    source TEXT PRIMARY KEY,
    started INTEGER NOT NULL,
    lastTry INTEGER,
    lastOk INTEGER,
    lastReport INTEGER,
    lastError TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    total INTEGER NOT NULL DEFAULT 0,
    observations INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE IF NOT EXISTS gaps(
    source TEXT NOT NULL,
    start INTEGER NOT NULL,
    end INTEGER,
    reason TEXT NOT NULL,
    PRIMARY KEY(source,start)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS gaps_open ON gaps(source) WHERE end IS NULL;
  PRAGMA user_version = 1;`;

function checkSource(source) {
  if (!sources.includes(source)) throw new TypeError('Unknown source');
}

class Archive {
  constructor(filename,now=Date.now()) {
    if (filename !== ':memory:') mkdirSync(dirname(filename),{recursive:true,mode:0o700});
    const db = this.db = new DatabaseSync(filename);
    try {
      if (db.prepare('PRAGMA user_version').get().user_version > 1) throw new Error('Unsupported database version');
      db.exec('PRAGMA busy_timeout=4000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
      db.exec(schema);
      const init = db.prepare('INSERT OR IGNORE INTO feeds(source,started) VALUES(?,?)');
      for (const src of sources) init.run(src,now);
      this.insert = db.prepare(`INSERT INTO reports
        (source,external_id,origin,issued,received,available,channel,observations,digest,payload)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source,external_id,digest) DO NOTHING`);
      this.seen = db.prepare('SELECT 1 FROM reports WHERE source=? AND external_id=? AND digest=?');
      this.getFeed = db.prepare('SELECT * FROM feeds WHERE source=?');
      this.startGap = db.prepare('INSERT OR IGNORE INTO gaps(source,start,reason) VALUES(?,?,?)');
      this.endGap = db.prepare('UPDATE gaps SET end=? WHERE source=? AND end IS NULL AND start<=?');
      this.note = db.prepare(`UPDATE feeds SET lastTry=?,lastOk=?,lastError=NULL,failures=0 WHERE source=?`);
      this.failed = db.prepare('UPDATE feeds SET lastTry=?,lastError=?,failures=failures+1 WHERE source=?');
      this.tally = db.prepare(`UPDATE feeds SET lastReport=?,total=total+?,observations=observations+? WHERE source=?`);
    } catch (err) { db.close(); throw err; }
  }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.db.exec('COMMIT');
      return value;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // Deduplicate normalized content, not the arrival time or the feed's row
  // number. Different values under the same ID remain separate revisions.
  ingest(source,rows,now,channel='poll') {
    checkSource(source);
    if (!Number.isSafeInteger(now)) throw new TypeError('Invalid observation time');
    return this.transaction(() => {
      let added = 0, observations = 0;
      for (const row of rows) {
        const {receivedAt,sequence,channel:oldChannel,historical,versionKey,...body} = row;
        if (body.src !== source || typeof body.id !== 'string' || !body.id ||
            !Number.isSafeInteger(body.ts) || !Array.isArray(body.points ?? []))
          throw new Error('Invalid report');
        const text = JSON.stringify(body);
        const digest = createHash('sha256').update(text).digest();
        if (this.seen.get(source,body.id,digest)) continue;
        const count = body.points?.length || 0;
        const changed = this.insert.run(source,body.id,body.ts,body.issuedAt ?? null,
          now,availableAt({...body,receivedAt:now}),channel,count,digest,deflateRawSync(text)).changes;
        added += changed;
        observations += count*changed;
      }
      if (added) this.tally.run(now,added,observations,source);
      // A single pushed bulletin cannot certify the completeness of a poll.
      if (channel !== 'push') {
        const state = this.getFeed.get(source);
        const previous = state.lastOk ?? state.started;
        if (now-previous > maxSilence(source)) this.startGap.run(source,previous,'idle');
        this.endGap.run(now,source,now);
        this.note.run(now,now,source);
      }
      return added;
    });
  }

  failure(source,now,message) {
    checkSource(source);
    this.transaction(() => {
      const feed = this.getFeed.get(source);
      this.startGap.run(source,feed.lastOk ?? feed.started,'fetch');
      this.failed.run(now,message.slice(0,120),source);
    });
  }

  status(now=Date.now()) {
    const feeds = sources.map(source => {
      const f = this.getFeed.get(source);
      return {...f,period:periods[source],stale:!f.lastOk || !!f.lastError || now-f.lastOk>maxSilence(source)};
    });
    return {now,started:Math.min(...feeds.map(f => f.started)),feeds};
  }

  // Include the previous day so the first frame has its full context. Once
  // an ID is in range include its corrections, even if its origin moved.
  range(from,to,now=Date.now()) {
    if (![from,to].every(Number.isSafeInteger) || from<0 || to<from || to>now || to-from>DAY)
      throw new RangeError('Invalid history range');
    const status = this.status(now);
    const gaps = this.db.prepare(`SELECT source,start,end,reason FROM gaps
      WHERE start<=? AND (end IS NULL OR end>=?) ORDER BY start`).all(to,from);
    for (const f of status.feeds) {
      const start = f.lastOk ?? f.started;
      if (start<=to && now-start>maxSilence(f.source) && !gaps.some(g=>g.source===f.source && g.end===null))
        gaps.push({source:f.source,start,end:null,reason:'idle'});
    }
    const query = this.db.prepare(`WITH relevant AS (
      SELECT DISTINCT source,external_id FROM reports WHERE origin BETWEEN ? AND ? AND available<=?
    )
    SELECT sequence,received,channel,payload FROM relevant JOIN reports USING(source,external_id)
    WHERE available<=? ORDER BY available,sequence LIMIT 15001`);
    const rows = [];
    let size = 0;
    for (const row of query.iterate(from-DAY,to,to,to)) {
      const bytes = inflateRawSync(row.payload);
      size += bytes.length;
      if (rows.length>=15000 || size>32*1024*1024) throw new RangeError('History window too large');
      rows.push({...JSON.parse(bytes),receivedAt:row.received,sequence:row.sequence,channel:row.channel});
    }
    return {from,to,rows,gaps,status};
  }

  close() { this.db.close(); }
}
module.exports = {Archive,periods,sources};
