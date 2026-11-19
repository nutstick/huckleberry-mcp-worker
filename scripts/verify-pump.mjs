import assert from 'node:assert/strict';
import { build } from 'esbuild';

const built = await build({
  stdin: {
    contents: `
      export { Huckleberry } from './src/huckleberry';
      export { registerPumpTools } from './src/tools/pump';
      export { registerRecordTools } from './src/tools/records';
      export { DELETE_FIELD, Dbl, FirestoreClient, splitFieldPath, escapeFieldPathSegment } from './src/firestore';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});

const {
  Huckleberry,
  registerPumpTools,
  registerRecordTools,
  DELETE_FIELD,
  Dbl,
  FirestoreClient,
  splitFieldPath,
  escapeFieldPathSegment,
} = await import(
  'data:text/javascript;base64,' +
    Buffer.from(built.outputFiles[0].text).toString('base64')
);

// --- 1. Field path parsing & FirestoreClient.updateDoc wire format ----------

assert.deepEqual(splitFieldPath('timer.paused'), ['timer', 'paused']);
assert.deepEqual(
  splitFieldPath('data.`1786799661021-e949`.leftAmount'),
  ['data', '1786799661021-e949', 'leftAmount'],
);
assert.deepEqual(
  splitFieldPath(`data.${escapeFieldPathSegment('a.b`c\\d')}.notes`),
  ['data', 'a.b`c\\d', 'notes'],
);

const wireRequests = [];
globalThis.fetch = async (url, init = {}) => {
  wireRequests.push({
    url: String(url),
    method: init.method ?? 'GET',
    body: init.body ? JSON.parse(init.body) : null,
  });
  return new Response(JSON.stringify({ fields: {} }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

{
  const client = new FirestoreClient('dummy@example.invalid', 'dummy-password');
  client.ensureAuth = async () => {};
  await client.updateDoc('pump/child-1/intervals/batch-doc', {
    lastUpdated: new Dbl(1700000100),
    'data.`1786799661021-e949`.leftAmount': new Dbl(3.5),
    'data.`1786799661021-e949`.notes': DELETE_FIELD,
  });

  assert.equal(wireRequests.length, 1);
  const req = wireRequests[0];
  assert.equal(req.method, 'PATCH');
  const parsedUrl = new URL(req.url);
  assert.deepEqual(parsedUrl.searchParams.getAll('updateMask.fieldPaths'), [
    'lastUpdated',
    'data.`1786799661021-e949`.leftAmount',
    'data.`1786799661021-e949`.notes',
  ]);
  const entryFields =
    req.body.fields.data.mapValue.fields['1786799661021-e949'].mapValue.fields;
  assert.deepEqual(entryFields, { leftAmount: { doubleValue: 3.5 } });
  assert.equal(req.body.fields.lastUpdated.doubleValue, 1700000100);
  assert.equal(
    req.body.fields.data.mapValue.fields['`1786799661021-e949`'],
    undefined,
  );
}

// Reset fetch so unexpected network access fails the remaining tests.
globalThis.fetch = async () => {
  throw new Error('Unexpected network call');
};

// --- 2. Tool registration & mocked Huckleberry store ------------------------

const hb = new Huckleberry('dummy@example.invalid', 'dummy-password', 'UTC');
hb.getChildren = async () => [
  { uid: 'child-1', name: 'Baby', birth_date: '2026-01-01' },
];

const docs = new Map();
const mutations = [];

function unwrap(val) {
  if (val instanceof Dbl) return val.value;
  if (Array.isArray(val)) return val.map(unwrap);
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = unwrap(v);
    return out;
  }
  return val;
}

function applyDottedUpdates(target, updates) {
  for (const [path, value] of Object.entries(updates)) {
    const segs = splitFieldPath(path);
    let cursor = target;
    for (let i = 0; i < segs.length - 1; i++) {
      if (
        !cursor[segs[i]] ||
        typeof cursor[segs[i]] !== 'object'
      ) {
        cursor[segs[i]] = {};
      }
      cursor = cursor[segs[i]];
    }
    const last = segs.at(-1);
    if (value === DELETE_FIELD) {
      delete cursor[last];
    } else {
      cursor[last] = unwrap(value);
    }
  }
}

hb.db.getDoc = async (path) => {
  const doc = docs.get(path);
  return doc ? structuredClone(doc) : null;
};

hb.db.setDoc = async (path, data) => {
  mutations.push({ op: 'setDoc', path, data });
  docs.set(path, unwrap(data));
};

hb.db.updateDoc = async (path, updates) => {
  mutations.push({ op: 'updateDoc', path, updates });
  const existing = docs.get(path) ?? {};
  applyDottedUpdates(existing, updates);
  docs.set(path, existing);
};

hb.db.deleteDoc = async (path) => {
  mutations.push({ op: 'deleteDoc', path });
  docs.delete(path);
};

hb.db.runQuery = async (parentPath, subcollection, filters, orderByField, options = {}) => {
  const prefix = `${parentPath}/${subcollection}/`;
  let rows = [];
  for (const [path, data] of docs.entries()) {
    if (!path.startsWith(prefix)) continue;
    const id = path.slice(prefix.length);
    if (id.includes('/')) continue;
    const row = { __id: id, ...structuredClone(data) };
    let match = true;
    for (const f of filters) {
      const v = row[f.field];
      const fv = unwrap(f.value);
      if (f.op === 'EQUAL' && v !== fv) match = false;
      if (f.op === 'GREATER_THAN_OR_EQUAL' && !(typeof v === 'number' && v >= fv)) match = false;
      if (f.op === 'LESS_THAN' && !(typeof v === 'number' && v < fv)) match = false;
    }
    if (match) rows.push(row);
  }
  if (orderByField) {
    rows = rows.filter((r) => r[orderByField] !== undefined);
    const dir = options.direction === 'DESCENDING' ? -1 : 1;
    rows.sort((a, b) => (Number(a[orderByField]) - Number(b[orderByField])) * dir);
  }
  if (options.limit != null) rows = rows.slice(0, options.limit);
  return rows;
};

const tools = new Map();
const mockServer = {
  registerTool(name, config, handler) {
    assert.equal(config._meta.securitySchemes[0].type, 'oauth2');
    tools.set(name, { schema: config.inputSchema, handler });
  },
};

registerPumpTools(mockServer, hb);
registerRecordTools(mockServer, hb);

async function callTool(name, rawArgs) {
  const tool = tools.get(name);
  assert.ok(tool, `Missing tool ${name}`);
  const parsed = tool.schema.parse(rawArgs);
  const res = await tool.handler(parsed);
  return JSON.parse(res.content[0].text);
}

// --- 3. log_pump ------------------------------------------------------------

// 3a. total_amount splits evenly into leftAmount & rightAmount
const logged1 = await callTool('log_pump', {
  child_uid: 'child-1',
  start_time: '2026-11-19T08:00:00Z',
  duration_minutes: 15,
  total_amount: 5,
  units: 'oz',
  notes: 'Morning pump',
});
assert.equal(logged1.success, true);
assert.equal(logged1.entry_mode, 'total');
assert.equal(logged1.left_amount, 2.5);
assert.equal(logged1.right_amount, 2.5);
assert.equal(logged1.total_amount, 5);
assert.equal(logged1.duration_minutes, 15);
assert.equal(logged1.end_time, '2026-11-19T08:15:00+00:00');
assert.equal(logged1.notes, 'Morning pump');

const stored1 = docs.get(`pump/child-1/intervals/${logged1.interval_id}`);
assert.equal(stored1.entryMode, 'total');
assert.equal(stored1.leftAmount, 2.5);
assert.equal(stored1.rightAmount, 2.5);
assert.equal(stored1.duration, 900);
assert.equal(stored1.units, 'oz');
assert.equal(docs.get('pump/child-1').prefs.lastPump.start, stored1.start);
assert.equal(docs.get('pump/child-1').prefs.lastPump.leftAmount, 2.5);

// 3b. retroactive older log does NOT overwrite prefs.lastPump
const loggedOlder = await callTool('log_pump', {
  child_uid: 'child-1',
  start_time: '2026-11-18T22:00:00Z',
  end_time: '2026-11-18T22:20:00Z',
  left_amount: 60,
  right_amount: 75,
  units: 'ml',
});
assert.equal(loggedOlder.entry_mode, 'leftright');
assert.equal(loggedOlder.left_amount, 60);
assert.equal(loggedOlder.right_amount, 75);
assert.equal(loggedOlder.total_amount, 135);
assert.equal(loggedOlder.duration_minutes, 20);
assert.equal(
  docs.get('pump/child-1').prefs.lastPump.start,
  stored1.start,
  'Older retroactive pump must not overwrite newer prefs.lastPump',
);

// 3c. single side defaults the other side to 0, optional duration omitted
const loggedLeftOnly = await callTool('log_pump', {
  child_uid: 'child-1',
  start_time: '2026-11-19T10:00:00Z',
  left_amount: 3,
});
assert.equal(loggedLeftOnly.entry_mode, 'leftright');
assert.equal(loggedLeftOnly.left_amount, 3);
assert.equal(loggedLeftOnly.right_amount, 0);
assert.equal(loggedLeftOnly.total_amount, 3);
assert.equal(loggedLeftOnly.duration_minutes, null);
assert.equal(loggedLeftOnly.end_time, null);
assert.equal(loggedLeftOnly.units, 'oz');
assert.equal(
  docs.get('pump/child-1').prefs.lastPump.leftAmount,
  3,
  'Newer pump must update prefs.lastPump',
);

// 3d. log_pump validation errors
await assert.rejects(
  callTool('log_pump', { child_uid: 'child-1', total_amount: 4, left_amount: 2 }),
  /not both/,
);
await assert.rejects(
  callTool('log_pump', { child_uid: 'child-1' }),
  /Must provide/,
);
await assert.rejects(
  callTool('log_pump', {
    child_uid: 'child-1',
    start_time: '2026-11-19T10:00:00Z',
    end_time: '2026-11-19T10:10:00Z',
    duration_minutes: 10,
    total_amount: 4,
  }),
  /not both/,
);
await assert.rejects(
  callTool('log_pump', {
    child_uid: 'child-1',
    start_time: '2026-11-19T10:10:00Z',
    end_time: '2026-11-19T10:00:00Z',
    total_amount: 4,
  }),
  /precede/,
);

// --- 4. get_pump_history (regular + multi-entry batch) ----------------------

docs.set('pump/child-1/intervals/batch-doc', {
  multi: true,
  hasMoreRoom: true,
  lastUpdated: 1795000000,
  data: {
    '1795000000000-e949': {
      start: Date.parse('2026-11-19T06:00:00Z') / 1000,
      entryMode: 'leftright',
      leftAmount: 1.5,
      rightAmount: 2.0,
      units: 'oz',
      duration: 600,
      offset: 0,
      end_offset: 0,
      notes: 'Early morning',
    },
  },
});

const history = await callTool('get_pump_history', {
  child_uid: 'child-1',
  start_date: '2026-11-19',
  end_date: '2026-11-19',
});
assert.equal(history.length, 3);
assert.equal(history[0].interval_id, 'batch-doc#1795000000000-e949');
assert.equal(history[0].is_multi_entry, true);
assert.equal(history[0].total_amount, 3.5);
assert.equal(history[0].duration_minutes, 10);
assert.equal(history[1].interval_id, logged1.interval_id);
assert.equal(history[1].is_multi_entry, false);
assert.equal(history[2].interval_id, loggedLeftOnly.interval_id);

// --- 5. update_pump (regular & multi-entry) ---------------------------------

// 5a. Update regular record: partial left_amount preserves rightAmount, clear notes & duration
const updated1 = await callTool('update_pump', {
  child_uid: 'child-1',
  interval_id: logged1.interval_id,
  left_amount: 3.25,
  duration_minutes: null,
  notes: null,
});
assert.equal(updated1.success, true);
assert.equal(updated1.entry_mode, 'leftright');
assert.equal(updated1.left_amount, 3.25);
assert.equal(updated1.right_amount, 2.5);
assert.equal(updated1.total_amount, 5.75);
assert.equal(updated1.duration_minutes, null);
assert.equal(updated1.end_time, null);
assert.equal(updated1.notes, null);
assert.equal(updated1.is_multi_entry, false);

const stored1After = docs.get(`pump/child-1/intervals/${logged1.interval_id}`);
assert.equal(stored1After.entryMode, 'leftright');
assert.equal(stored1After.leftAmount, 3.25);
assert.equal(stored1After.rightAmount, 2.5);
assert.equal('duration' in stored1After, false);
assert.equal('end_offset' in stored1After, false);
assert.equal('notes' in stored1After, false);

// 5b. Update newest record and confirm prefs.lastPump is refreshed
const updatedLatest = await callTool('update_pump', {
  child_uid: 'child-1',
  interval_id: loggedLeftOnly.interval_id,
  total_amount: 6,
  end_time: '2026-11-19T10:15:00Z',
  notes: 'Updated latest',
});
assert.equal(updatedLatest.entry_mode, 'total');
assert.equal(updatedLatest.left_amount, 3);
assert.equal(updatedLatest.right_amount, 3);
assert.equal(updatedLatest.total_amount, 6);
assert.equal(updatedLatest.duration_minutes, 15);
assert.equal(docs.get('pump/child-1').prefs.lastPump.entryMode, 'total');
assert.equal(docs.get('pump/child-1').prefs.lastPump.leftAmount, 3);
assert.equal(docs.get('pump/child-1').prefs.lastPump.rightAmount, 3);
assert.equal(docs.get('pump/child-1').prefs.lastPump.duration, 900);

// 5c. Update multi-entry batch record
const updatedBatch = await callTool('update_pump', {
  child_uid: 'child-1',
  interval_id: 'batch-doc#1795000000000-e949',
  right_amount: 2.75,
  notes: 'Edited batch entry',
});
assert.equal(updatedBatch.is_multi_entry, true);
assert.equal(updatedBatch.left_amount, 1.5);
assert.equal(updatedBatch.right_amount, 2.75);
assert.equal(updatedBatch.total_amount, 4.25);
assert.equal(updatedBatch.notes, 'Edited batch entry');
const batchEntry = docs.get('pump/child-1/intervals/batch-doc').data['1795000000000-e949'];
assert.equal(batchEntry.rightAmount, 2.75);
assert.equal(batchEntry.notes, 'Edited batch entry');

// 5d. Error cases on update_pump
await assert.rejects(
  callTool('update_pump', { child_uid: 'child-1', interval_id: logged1.interval_id }),
  /at least one field/,
);
await assert.rejects(
  callTool('update_pump', {
    child_uid: 'child-1',
    interval_id: 'does-not-exist',
    notes: 'x',
  }),
  /not found/,
);
await assert.rejects(
  callTool('update_pump', {
    child_uid: 'child-1',
    interval_id: 'batch-doc#missing-key',
    notes: 'x',
  }),
  /not found/,
);
await assert.rejects(
  callTool('update_pump', {
    child_uid: 'child-1',
    interval_id: 'batch-doc',
    notes: 'x',
  }),
  /multi-entry container/,
);
assert.equal(
  tools.get('update_pump').schema.safeParse({
    child_uid: 'child-1',
    interval_id: '../escape',
    notes: 'x',
  }).success,
  false,
);

// --- 6. delete_record with type='pump' refreshes prefs.lastPump -------------

await callTool('delete_record', {
  child_uid: 'child-1',
  type: 'pump',
  interval_id: loggedLeftOnly.interval_id,
});
assert.equal(docs.has(`pump/child-1/intervals/${loggedLeftOnly.interval_id}`), false);
assert.equal(
  docs.get('pump/child-1').prefs.lastPump.start,
  stored1After.start,
  'Deleting latest pump must repoint prefs.lastPump at newest surviving pump',
);
assert.equal(docs.get('pump/child-1').prefs.lastPump.leftAmount, 3.25);

console.log(
  'PASS: pump history, log_pump, update_pump (regular + batch), delete_record(pump), prefs.lastPump maintenance, and Firestore backtick field-path encoding all verified. All storage mocked.',
);
