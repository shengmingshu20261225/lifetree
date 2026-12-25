// GET  /api/sync?since=<ms>   拉取（since 为空=全量）
// POST /api/sync              批量提交（记录级 last-write-wins）
// 约定：正文一律是密文 base64；服务端只做搬运与冲突判定，不看内容
import { ok, fail, methodNotAllowed, readJson, applyCors, handleError } from './_lib/http.js';
import { dbQuery, withUser } from './_lib/db.js';
import { requireAuth, requireLiveUser } from './_lib/auth.js';

const MAX_PER_KIND = 50;
const MAX_TOTAL = 200;
const MAX_BLOB = 96 * 1024;
const B64 = /^[A-Za-z0-9+/=\s]+$/;

const toMs = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
};
const asB64 = (v) => {
  if (typeof v !== 'string' || !v || v.length > MAX_BLOB || !B64.test(v)) return null;
  const buf = Buffer.from(v, 'base64');
  return buf.length ? buf : null;
};
const b64Out = (v) => (v == null ? null : Buffer.from(v).toString('base64'));
const numOrNull = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const strOrNull = (v, max = 64) => (typeof v === 'string' && v.length && v.length <= max ? v : null);

function listOf(body, key) {
  const v = body && body[key];
  if (v == null) return [];
  if (!Array.isArray(v)) throw Object.assign(new Error(key + ' 必须是数组'), { status: 400, code: 'bad_payload' });
  if (v.length > MAX_PER_KIND) throw Object.assign(new Error(key + ' 一次最多 ' + MAX_PER_KIND + ' 条'), { status: 413, code: 'too_many_items' });
  return v;
}

async function handleGet(req, res, uid) {
  const url = new URL(req.url, 'http://local');
  const since = toMs(url.searchParams.get('since')) || 0;
  const tag = "and (extract(epoch from updated_at)*1000) >= $2";

  const [st, rec, dia, dec, tra] = await Promise.all([
    dbQuery('select points, sound, scene, deco_log, opts_enc, sync_on, (extract(epoch from updated_at)*1000)::bigint as updated_at from states where user_id = $1', [uid]),
    dbQuery(`select id, ts, enc, cx, cy, cr, cs, (extract(epoch from updated_at)*1000)::bigint as updated_at from records where user_id = $1 ${tag} order by ts asc`, [uid, since]),
    dbQuery(`select id, ts, state, enc, lx, ly, (extract(epoch from updated_at)*1000)::bigint as updated_at from diaries where user_id = $1 ${tag} order by ts asc`, [uid, since]),
    dbQuery(`select id, type, x, y, s, r, (extract(epoch from updated_at)*1000)::bigint as updated_at from decos where user_id = $1 ${tag}`, [uid, since]),
    dbQuery(`select id, kind, from_table, deleted_at, moved_at, data_enc, (extract(epoch from updated_at)*1000)::bigint as updated_at from trash where user_id = $1 ${tag}`, [uid, since])
  ]);

  const s = st.rows[0];
  return ok(res, {
    serverTime: Date.now(),
    since,
    state: s ? {
      points: s.points,
      sound: s.sound,
      scene: s.scene,
      deco_log: s.deco_log,
      opts_enc: b64Out(s.opts_enc),
      sync_on: s.sync_on,
      updated_at: Number(s.updated_at)
    } : null,
    records: rec.rows.map((r) => ({
      id: r.id, ts: Number(r.ts), enc: b64Out(r.enc),
      cx: numOrNull(r.cx), cy: numOrNull(r.cy), cr: numOrNull(r.cr), cs: numOrNull(r.cs),
      updated_at: Number(r.updated_at)
    })),
    diaries: dia.rows.map((d) => ({
      id: d.id, ts: Number(d.ts), state: d.state, enc: b64Out(d.enc),
      lx: numOrNull(d.lx), ly: numOrNull(d.ly), updated_at: Number(d.updated_at)
    })),
    decos: dec.rows.map((d) => ({
      id: d.id, type: d.type, x: Number(d.x), y: Number(d.y), s: Number(d.s), r: Number(d.r),
      updated_at: Number(d.updated_at)
    })),
    trash: tra.rows.map((t) => ({
      id: t.id, kind: t.kind, from_table: t.from_table, deleted_at: Number(t.deleted_at),
      moved_at: Number(t.moved_at), data_enc: b64Out(t.data_enc), updated_at: Number(t.updated_at)
    }))
  });
}

async function handlePost(req, res, uid) {
  const body = await readJson(req);
  const records = listOf(body, 'records');
  const diaries = listOf(body, 'diaries');
  const decos = listOf(body, 'decos');
  const trash = listOf(body, 'trash');
  const total = records.length + diaries.length + decos.length + trash.length;
  if (total > MAX_TOTAL) return fail(res, 413, 'too_many_items', '一次最多提交 ' + MAX_TOTAL + ' 条');

  const conflicts = [];
  const applied = { records: 0, diaries: 0, decos: 0, trash: 0, state: 0 };

  /* 先校验再写库，避免写一半失败 */
  const recRows = [], diaRows = [], decRows = [], traRows = [];
  for (const r of records) {
    const enc = asB64(r.enc);
    const ts = toMs(r.ts);
    const up = toMs(r.updated_at) || Date.now();
    if (!strOrNull(r.id, 128) || !enc || !ts) return fail(res, 400, 'bad_record', '记录缺少 id/ts/enc 或密文不合法');
    recRows.push([r.id, ts, enc, numOrNull(r.cx), numOrNull(r.cy), numOrNull(r.cr), numOrNull(r.cs), up]);
  }
  for (const d of diaries) {
    const enc = asB64(d.enc);
    const ts = toMs(d.ts);
    const up = toMs(d.updated_at) || Date.now();
    const state = ['open', 'folded', 'buried'].includes(d.state) ? d.state : 'open';
    if (!strOrNull(d.id, 128) || !enc || !ts) return fail(res, 400, 'bad_diary', '日记缺少 id/ts/enc 或密文不合法');
    diaRows.push([d.id, ts, state, enc, numOrNull(d.lx), numOrNull(d.ly), up]);
  }
  for (const c of decos) {
    const up = toMs(c.updated_at) || Date.now();
    if (!strOrNull(c.id, 128) || !strOrNull(c.type, 32)) return fail(res, 400, 'bad_deco', '装扮缺少 id/type');
    const x = numOrNull(c.x), y = numOrNull(c.y);
    if (x == null || y == null) return fail(res, 400, 'bad_deco', '装扮缺少坐标');
    decRows.push([c.id, c.type, x, y, numOrNull(c.s) ?? 1, numOrNull(c.r) ?? 0, up]);
  }
  for (const t of trash) {
    const data = asB64(t.data_enc);
    const del = toMs(t.deleted_at), mov = toMs(t.moved_at);
    if (!strOrNull(t.id, 128) || !strOrNull(t.kind, 16) || !['record', 'diary'].includes(t.kind) || !data || !del || !mov) {
      return fail(res, 400, 'bad_trash', '回收站条目字段不合法');
    }
    traRows.push([t.id, t.kind, t.from_table === 'diaries' ? 'diaries' : 'records', del, mov, data, toMs(t.updated_at) || Date.now()]);
  }

  await withUser(uid, async ({ query }) => {
    for (const row of recRows) {
      const r = await query(
        `insert into records(id,user_id,ts,enc,cx,cy,cr,cs,updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9/1000.0))
         on conflict (user_id,id) do update
           set ts=excluded.ts, enc=excluded.enc, cx=excluded.cx, cy=excluded.cy,
               cr=excluded.cr, cs=excluded.cs, updated_at=excluded.updated_at
           where records.updated_at <= excluded.updated_at
         returning id`,
        [row[0], uid, ...row.slice(1)]
      );
      if (r.rows.length) applied.records++; else conflicts.push({ table: 'records', id: row[0], winner: 'server' });
    }
    for (const row of diaRows) {
      const r = await query(
        `insert into diaries(id,user_id,ts,state,enc,lx,ly,updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,to_timestamp($8/1000.0))
         on conflict (user_id,id) do update
           set ts=excluded.ts, state=excluded.state, enc=excluded.enc, lx=excluded.lx, ly=excluded.ly, updated_at=excluded.updated_at
           where diaries.updated_at <= excluded.updated_at
         returning id`,
        [row[0], uid, ...row.slice(1)]
      );
      if (r.rows.length) applied.diaries++; else conflicts.push({ table: 'diaries', id: row[0], winner: 'server' });
    }
    for (const row of decRows) {
      const r = await query(
        `insert into decos(id,user_id,type,x,y,s,r,updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,to_timestamp($8/1000.0))
         on conflict (user_id,id) do update
           set type=excluded.type, x=excluded.x, y=excluded.y, s=excluded.s, r=excluded.r, updated_at=excluded.updated_at
           where decos.updated_at <= excluded.updated_at
         returning id`,
        [row[0], uid, ...row.slice(1)]
      );
      if (r.rows.length) applied.decos++; else conflicts.push({ table: 'decos', id: row[0], winner: 'server' });
    }
    for (const row of traRows) {
      const r = await query(
        `insert into trash(id,user_id,kind,from_table,deleted_at,moved_at,data_enc,updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,to_timestamp($8/1000.0))
         on conflict (user_id,id,kind) do update
           set from_table=excluded.from_table, deleted_at=excluded.deleted_at, moved_at=excluded.moved_at,
               data_enc=excluded.data_enc, updated_at=excluded.updated_at
           where trash.updated_at <= excluded.updated_at
         returning id`,
        [row[0], uid, ...row.slice(1)]
      );
      if (r.rows.length) applied.trash++; else conflicts.push({ table: 'trash', id: row[0], winner: 'server' });
    }

    if (body.state && typeof body.state === 'object') {
      const st = body.state;
      const points = Math.max(0, Math.min(1000000, Number(st.points) || 0));
      const sound = st.sound !== false;
      const scene = ['day', 'sunrise', 'sunset'].includes(st.scene) ? st.scene : 'day';
      const decoLog = JSON.stringify(st.deco_log && typeof st.deco_log === 'object' ? st.deco_log : { date: '', pts: 0 });
      const optsEnc = st.opts_enc ? asB64(st.opts_enc) : null;
      const syncOn = st.sync_on !== false;
      const up = toMs(st.updated_at) || Date.now();
      const r = await query(
        `insert into states(user_id,points,sound,scene,deco_log,opts_enc,sync_on,updated_at)
         values ($1,$2,$3,$4,$5::jsonb,$6,$7,to_timestamp($8/1000.0))
         on conflict (user_id) do update
           set points=excluded.points, sound=excluded.sound, scene=excluded.scene, deco_log=excluded.deco_log,
               opts_enc=excluded.opts_enc, sync_on=excluded.sync_on, updated_at=excluded.updated_at
           where states.updated_at <= excluded.updated_at
         returning user_id`,
        [uid, points, sound, scene, decoLog, optsEnc, syncOn, up]
      );
      if (r.rows.length) applied.state = 1; else conflicts.push({ table: 'states', id: uid, winner: 'server' });
    }
  });

  return ok(res, { serverTime: Date.now(), applied, conflicts });
}

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  try {
    const uid = await requireLiveUser(req, dbQuery);
    if (req.method === 'GET') return await handleGet(req, res, uid);
    if (req.method === 'POST') return await handlePost(req, res, uid);
    return methodNotAllowed(res, ['GET', 'POST']);
  } catch (e) {
    if (e && e.code === 'bad_json') return fail(res, 400, 'bad_json', '请求内容不是合法 JSON');
    return handleError(res, e);
  }
}
