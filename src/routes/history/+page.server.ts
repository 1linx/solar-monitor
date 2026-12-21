import type { PageServerLoad } from './$types';
import { getDb } from '#lib/server/db.ts';
import { arrayInfo, serverConfig } from '#lib/server/config.ts';
import {
  EARLIEST,
  PRESETS,
  parseLocal,
  pastEvents,
  periodReport,
  presetRange,
  toLocal,
  type Preset,
} from '#lib/server/history.ts';

/**
 * The period comes from the query string, so a link or bookmark reopens it:
 *   ?event=<code>                 an Octoplus event you took part in
 *   ?preset=yesterday             one of PRESETS
 *   ?from=…T…&to=…T…              London wall-clock times (datetime-local inputs)
 * With none of these, it shows today.
 */
export const load: PageServerLoad = ({ url }) => {
  const db = getDb();
  const now = Date.now();
  const events = pastEvents(db, now);
  const q = url.searchParams;

  let from = NaN, to = NaN;
  let error: string | null = null;
  let selected: { kind: 'event'; code: string } | { kind: 'preset'; preset: Preset } | { kind: 'custom' } = { kind: 'preset', preset: 'today' };

  const event = q.get('event');
  const preset = q.get('preset');
  if (event) {
    const e = events.find((x) => x.code === event);
    if (e) {
      ({ from, to } = e);
      selected = { kind: 'event', code: e.code };
    } else error = 'That event isn’t in the list any more.';
  } else if (q.has('from') || q.has('to')) {
    from = parseLocal(q.get('from'));
    to = parseLocal(q.get('to'));
    selected = { kind: 'custom' };
    if (!Number.isFinite(from) || !Number.isFinite(to)) error = 'Enter a start and end date and time.';
    else if (to <= from) error = 'The end needs to be after the start.';
    else if (from >= now) error = 'That period hasn’t started yet.';
    else if (from < EARLIEST) error = 'That’s before any data was recorded.';
  } else if (preset && preset in PRESETS) {
    ({ from, to } = presetRange(preset as Preset, now));
    selected = { kind: 'preset', preset: preset as Preset };
  }
  if (!Number.isFinite(from) || !Number.isFinite(to) || error) {
    if (!error || selected.kind !== 'custom') ({ from, to } = presetRange('today', now));
  }

  const report = error && selected.kind === 'custom' ? null : periodReport(db, from, to, now);
  const k1 = serverConfig.pv1Array === 'B' ? 'B' : 'A';
  const k2 = k1 === 'A' ? 'B' : 'A';
  return {
    now,
    error,
    selected,
    presets: Object.entries(PRESETS).map(([key, label]) => ({ key, label })),
    events: events.map((e) => ({ code: e.code, title: e.title })),
    fromLocal: Number.isFinite(from) ? toLocal(from) : (q.get('from') ?? ''),
    toLocal: Number.isFinite(to) ? toLocal(to) : (q.get('to') ?? ''),
    report,
    arrays: { pv1: arrayInfo(k1).label, pv2: arrayInfo(k2).label },
    batteryKwh: serverConfig.batteryKwh,
  };
};
