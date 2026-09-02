#!/usr/bin/env node
/*
 * Summarize perf dumps and CPU profiles from perf/dumps/.
 *
 *   node perf/analyze.mjs dump <file.json> [--frames 15]
 *   node perf/analyze.mjs cpu <file.cpuprofile> [--top 25] [--filter rust|timeline]
 *   node perf/analyze.mjs latest [label]   # newest dump (+ matching cpuprofile) for a label
 *   node perf/analyze.mjs compare <a.json> <b.json>
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const dumps = path.resolve('perf/dumps');

const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const r1 = (n) => Math.round(n * 10) / 10;
const pad = (s, n) => String(s).padEnd(n);
const padl = (s, n) => String(s).padStart(n);

/* ---------- probe dumps ---------- */
const summarizeDump = (file) => {
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  const recs = d.records;
  const frames = recs.filter((r) => r.kind === 'loaf' || r.kind === 'longtask');
  const events = recs.filter((r) => r.kind === 'event');
  const commits = recs.filter((r) => r.kind === 'commit');
  const measures = recs.filter((r) => r.kind === 'measure');
  const span = recs.length ? (recs[recs.length - 1].t - recs[0].t) / 1000 : 0;

  console.log(`\n== ${path.basename(file)} ==`);
  console.log(
    `records ${recs.length}, span ${r1(span)} s, long frames ${frames.length} (${Math.round(
      frames.reduce((a, f) => a + f.dur, 0)
    )} ms total, worst ${Math.round(Math.max(0, ...frames.map((f) => f.dur)))} ms), slow inputs ${
      events.length
    }, commits>4ms ${commits.length}`
  );

  const byName = new Map();
  measures.forEach((m) => {
    const arr = byName.get(m.name) ?? [];
    arr.push(m.dur);
    byName.set(m.name, arr);
  });
  if (byName.size) {
    console.log('\nmeasures            n    p50    p90    max');
    [...byName.entries()].forEach(([name, arr]) => {
      console.log(
        `${pad(name, 18)} ${padl(arr.length, 3)} ${padl(Math.round(pct(arr, 50)), 6)} ${padl(
          Math.round(pct(arr, 90)),
          6
        )} ${padl(Math.round(Math.max(...arr)), 6)}`
      );
    });
  }

  if (commits.length) {
    const byId = new Map();
    commits.forEach((c) => {
      const arr = byId.get(c.name) ?? [];
      arr.push(c.dur);
      byId.set(c.name, arr);
    });
    console.log('\ncommits             n    p50    p90    max   total');
    [...byId.entries()]
      .sort((a, b) => b[1].reduce((x, y) => x + y, 0) - a[1].reduce((x, y) => x + y, 0))
      .forEach(([name, arr]) => {
        console.log(
          `${pad(name, 18)} ${padl(arr.length, 3)} ${padl(Math.round(pct(arr, 50)), 6)} ${padl(
            Math.round(pct(arr, 90)),
            6
          )} ${padl(Math.round(Math.max(...arr)), 6)} ${padl(Math.round(arr.reduce((x, y) => x + y, 0)), 7)}`
        );
      });
  }

  if (events.length) {
    const byEv = new Map();
    events.forEach((e) => {
      const arr = byEv.get(e.name) ?? [];
      arr.push(e.dur);
      byEv.set(e.name, arr);
    });
    console.log('\nslow input events   n    p50    max');
    [...byEv.entries()].forEach(([name, arr]) => {
      console.log(
        `${pad(name, 18)} ${padl(arr.length, 3)} ${padl(Math.round(pct(arr, 50)), 6)} ${padl(
          Math.round(Math.max(...arr)),
          6
        )}`
      );
    });
  }

  const byAttr = new Map();
  frames.forEach((f) => {
    const key = f.attr?.[0]?.replace(/:\d+$/, '') ?? '(none)';
    const cur = byAttr.get(key) ?? { n: 0, ms: 0, block: 0 };
    cur.n += 1;
    cur.ms += f.dur;
    cur.block += f.block ?? 0;
    byAttr.set(key, cur);
  });
  if (byAttr.size) {
    console.log('\nlong frames by top attribution                       n   total  blocking');
    [...byAttr.entries()]
      .sort((a, b) => b[1].ms - a[1].ms)
      .slice(0, 12)
      .forEach(([k, v]) =>
        console.log(`${pad(k.slice(0, 50), 50)} ${padl(v.n, 3)} ${padl(Math.round(v.ms), 7)} ${padl(Math.round(v.block), 9)}`)
      );
  }

  const byCtx = new Map();
  frames.forEach((f) => {
    const key = `${f.ctx.indexer ?? '?'}/${f.ctx.focus ?? '?'}/${f.ctx.enc === undefined ? '-' : f.ctx.enc ? 'enc' : 'plain'}`;
    const cur = byCtx.get(key) ?? { n: 0, ms: 0 };
    cur.n += 1;
    cur.ms += f.dur;
    byCtx.set(key, cur);
  });
  if (byCtx.size) {
    console.log('\nlong frames by context (indexer/focus/enc)   n   total');
    [...byCtx.entries()]
      .sort((a, b) => b[1].ms - a[1].ms)
      .forEach(([k, v]) => console.log(`${pad(k, 42)} ${padl(v.n, 3)} ${padl(Math.round(v.ms), 7)}`));
  }

  const n = Number(flag('frames', '12'));
  if (frames.length) {
    console.log(`\nworst ${n} frames (t s, dur, block, window, attribution)`);
    [...frames]
      .sort((a, b) => b.dur - a.dur)
      .slice(0, n)
      .forEach((f) =>
        console.log(
          `${padl(r1(f.t / 1000), 7)} ${padl(Math.round(f.dur), 5)} ${padl(Math.round(f.block ?? 0), 5)} ${padl(
            f.ctx.window ?? '-',
            4
          )}  ${(f.attr ?? []).slice(0, 3).join(' | ').slice(0, 110)}`
        )
      );
  }
  return { frames, measures, commits, events };
};

/* ---------- CPU profiles (CDP Profiler.Profile) ---------- */
const shortUrl = (u) => {
  if (!u) return '(native)';
  const clean = u.split('?')[0];
  return clean.slice(clean.lastIndexOf('/') + 1);
};

const summarizeCpu = (file) => {
  const p = JSON.parse(fs.readFileSync(file, 'utf8'));
  const nodes = new Map(p.nodes.map((n) => [n.id, n]));
  const parent = new Map();
  p.nodes.forEach((n) => (n.children ?? []).forEach((c) => parent.set(c, n.id)));
  const self = new Map();
  const total = new Map();
  const keyOf = (n) => `${shortUrl(n.callFrame.url)}#${n.callFrame.functionName || '(anon)'}`;
  let totalMs = 0;
  const filter = flag('filter');
  p.samples.forEach((id, i) => {
    const dt = (p.timeDeltas[i] ?? 0) / 1000;
    totalMs += dt;
    const node = nodes.get(id);
    if (!node) return;
    const k = keyOf(node);
    self.set(k, (self.get(k) ?? 0) + dt);
    const seen = new Set();
    let cur = id;
    while (cur !== undefined) {
      const nn = nodes.get(cur);
      const kk = keyOf(nn);
      if (!seen.has(kk)) {
        seen.add(kk);
        total.set(kk, (total.get(kk) ?? 0) + dt);
      }
      cur = parent.get(cur);
    }
  });
  const idle = self.get('(native)#(idle)') ?? 0;
  const busy = totalMs - idle;
  console.log(`\n== ${path.basename(file)} ==`);
  console.log(`sampled ${Math.round(totalMs)} ms, busy ${Math.round(busy)} ms (${Math.round((100 * busy) / Math.max(1, totalMs))}%)`);
  const top = Number(flag('top', '25'));
  const show = (m, title) => {
    console.log(`\n${title}                                                   ms    %busy`);
    [...m.entries()]
      .filter(([k]) => !/\(idle\)|\(program\)|\(garbage collector\)|\(root\)/.test(k))
      .filter(([k]) => !filter || new RegExp(filter, 'i').test(k))
      .sort((a, b) => b[1] - a[1])
      .slice(0, top)
      .forEach(([k, v]) =>
        console.log(`${pad(k.slice(0, 60), 60)} ${padl(Math.round(v), 6)} ${padl(Math.round((100 * v) / Math.max(1, busy)), 6)}`)
      );
  };
  show(self, 'self time by function');
  show(total, 'inclusive time by function');
  const gc = self.get('(native)#(garbage collector)') ?? 0;
  console.log(`\ngc ${Math.round(gc)} ms`);
};

/* ---------- compare two dumps ---------- */
const compare = (a, b) => {
  const load = (f) => JSON.parse(fs.readFileSync(f, 'utf8')).records;
  const stat = (recs) => {
    const frames = recs.filter((r) => r.kind === 'loaf' || r.kind === 'longtask');
    const m = new Map();
    recs
      .filter((r) => r.kind === 'measure')
      .forEach((r) => m.set(r.name, [...(m.get(r.name) ?? []), r.dur]));
    return { frames: frames.length, frameMs: frames.reduce((x, f) => x + f.dur, 0), worst: Math.max(0, ...frames.map((f) => f.dur)), m };
  };
  const A = stat(load(a));
  const B = stat(load(b));
  console.log(`\n${pad('metric', 24)} ${padl('A', 8)} ${padl('B', 8)}   delta`);
  const row = (name, x, y) => console.log(`${pad(name, 24)} ${padl(Math.round(x), 8)} ${padl(Math.round(y), 8)}   ${y - x >= 0 ? '+' : ''}${Math.round(y - x)}`);
  row('long frames', A.frames, B.frames);
  row('long frame ms', A.frameMs, B.frameMs);
  row('worst frame ms', A.worst, B.worst);
  new Set([...A.m.keys(), ...B.m.keys()]).forEach((name) => {
    row(`${name} p50`, pct(A.m.get(name) ?? [0], 50), pct(B.m.get(name) ?? [0], 50));
    row(`${name} p90`, pct(A.m.get(name) ?? [0], 90), pct(B.m.get(name) ?? [0], 90));
  });
};

/* ---------- devtools.timeline traces ---------- */
const summarizeTrace = (file) => {
  const { traceEvents } = JSON.parse(fs.readFileSync(file, 'utf8'));
  // main renderer thread = the one with the most 'X' (complete) events named RunTask
  const byThread = new Map();
  traceEvents.forEach((e) => {
    if (e.ph !== 'X' || !e.dur) return;
    const k = `${e.pid}/${e.tid}`;
    const t = byThread.get(k) ?? { n: 0, byName: new Map(), total: 0 };
    t.n += e.name === 'RunTask' ? 1 : 0;
    if (e.name !== 'RunTask' && e.name !== 'ThreadControllerImpl::RunTask') {
      const cur = t.byName.get(e.name) ?? { n: 0, ms: 0, max: 0 };
      cur.n += 1;
      cur.ms += e.dur / 1000;
      cur.max = Math.max(cur.max, e.dur / 1000);
      t.byName.set(e.name, cur);
    }
    byThread.set(k, t);
  });
  const main = [...byThread.entries()].sort((a, b) => b[1].n - a[1].n)[0];
  if (!main) {
    console.log('no complete events');
    return;
  }
  console.log(`
== ${path.basename(file)} == main thread ${main[0]} (${main[1].n} tasks)`);
  console.log('event name                              n     total    max');
  const skip = /^(MessageLoop|ThreadController|TaskQueue|ScheduledAction|Timer|EventDispatch|v8.|V8.|FunctionCall|ProfileChunk|Profile)$/;
  [...main[1].byName.entries()]
    .filter(([k]) => !skip.test(k))
    .sort((a, b) => b[1].ms - a[1].ms)
    .slice(0, Number(flag('top', '25')))
    .forEach(([k, v]) => console.log(`${pad(k.slice(0, 38), 38)} ${padl(v.n, 5)} ${padl(Math.round(v.ms), 8)} ${padl(Math.round(v.max), 6)}`));
  // frames: count long ones from the frame events if present
  const frames = traceEvents.filter((e) => e.name === 'DrawFrame' || e.name === 'BeginFrame');
  console.log(`frame events: ${frames.length}`);
};

if (cmd === 'dump') summarizeDump(args[1]);
else if (cmd === 'trace') summarizeTrace(args[1]);
else if (cmd === 'cpu') summarizeCpu(args[1]);
else if (cmd === 'compare') compare(args[1], args[2]);
else if (cmd === 'latest') {
  const label = args[1] ?? '';
  const files = fs
    .readdirSync(dumps)
    .filter((f) => f.includes(label))
    .sort();
  const json = files.filter((f) => f.endsWith('.json') && !f.endsWith('.trace.json')).pop();
  const cpu = files.filter((f) => f.endsWith('.cpuprofile')).pop();
  const trace = files.filter((f) => f.endsWith('.trace.json')).pop();
  if (json) summarizeDump(path.join(dumps, json));
  if (cpu) summarizeCpu(path.join(dumps, cpu));
  if (trace) summarizeTrace(path.join(dumps, trace));
} else {
  console.error('usage: analyze.mjs dump|cpu|latest|compare ...');
  process.exit(1);
}
