const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { test } = require('node:test');
const { checkHealth, createWatchdog } = require('./orchestrator-watchdog.cjs');

const workers = Array.from({ length: 32 }, (_, index) => ({
  taskQueue: index === 0 ? 'main' : `queue-${index}`,
  running: true,
  healthy: true,
}));
const healthyBody = { status: 'ok', temporal: 'connected', workers };

test('validates the HTTP contract and bounds the time to read the body', async (t) => {
  let reply;
  const server = createServer((req, res) => reply(res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/health/status`;

  async function probe(status, body) {
    reply = (res) => res.writeHead(status).end(JSON.stringify(body));
    return checkHealth(url);
  }

  assert.equal(await probe(200, healthyBody), null);
  assert.match(
    await probe(200, {
      status: 'ok',
      temporal: 'connected',
      total: 32,
      saudaveis: 32,
    }),
    /invalid_health_response/
  );
  assert.match(
    await probe(200, { ...healthyBody, workers: workers.slice(0, 31) }),
    /31_of_31_expected_32/
  );
  assert.match(
    await probe(200, {
      ...healthyBody,
      workers: [...workers.slice(1), workers[1]],
    }),
    /http_200_workers/
  );
  assert.match(
    await probe(503, {
      ...healthyBody,
      status: 'error',
      workers: [{ ...workers[0], running: false }, ...workers.slice(1)],
    }),
    /31_of_32/
  );
  assert.equal(
    await probe(503, { status: 'error', temporal: 'disconnected' }),
    'temporal_disconnected'
  );

  reply = (res) => res.writeHead(200).write('{');
  assert.equal(await checkHealth(url, 50), 'health_request_TimeoutError');
});

function fixture({ failRestart = false } = {}) {
  let time = 0;
  const state = {
    pid: 10,
    problem: null,
    dependency: null,
    attempts: [],
    reports: [],
    temporalChecks: 0,
  };
  const check = createWatchdog({
    getPid: async () => state.pid,
    probeHealth: async () => state.problem,
    probeTemporal: async () => {
      state.temporalChecks++;
      return state.dependency;
    },
    restart: async () => {
      state.attempts.push(time);
      if (failRestart) throw Object.assign(new Error(), { code: 'EIO' });
      state.pid++;
    },
    report: async (event, detail, alert) =>
      state.reports.push({ event, ...detail, alert }),
    now: () => time,
  });
  state.at = async (...seconds) => {
    for (const second of seconds) {
      time = second * 1_000;
      await check();
    }
  };
  return state;
}

test('grace accommodates slow startup and a healthy process clears isolated failures', async () => {
  const state = fixture();
  state.problem = 'health_request_ECONNREFUSED';
  await state.at(0, 60, 120);
  state.problem = null;
  await state.at(180, 240, 300);
  state.problem = 'health_request_TimeoutError';
  await state.at(360);
  state.problem = null;
  await state.at(420, 480);
  assert.equal(state.temporalChecks, 4);
  assert.deepEqual(state.attempts, []);
  assert.equal(
    state.reports.some((record) => record.alert),
    false
  );
});

test('persistent failure restarts only after three eligible checks and reports recovery', async () => {
  const state = fixture();
  await state.at(0, 60, 120, 180);
  assert.equal(state.temporalChecks, 0);
  state.problem = 'health_request_TimeoutError';
  await state.at(240, 300);
  assert.deepEqual(state.attempts, []);
  await state.at(360);
  state.problem = null;
  await state.at(420);
  assert.deepEqual(state.attempts, [360_000]);
  assert.deepEqual(
    state.reports
      .filter((record) => record.alert)
      .map((record) => record.event),
    ['outage_detected', 'restart_accepted', 'recovered']
  );
});

test('Temporal outage breaks the failure streak and its recovery does not force a restart', async () => {
  const state = fixture();
  await state.at(0, 60, 120, 180);
  state.problem = 'health_request_TimeoutError';
  await state.at(240, 300);
  state.dependency = 'temporal_probe_14';
  await state.at(360, 420, 480);
  state.problem = 'temporal_disconnected';
  await state.at(540);
  state.dependency = null;
  await state.at(600, 660);
  state.problem = null;
  await state.at(720);
  assert.deepEqual(state.attempts, []);
  assert.ok(
    state.reports.some(
      (record) => record.suppression === 'temporal_unavailable'
    )
  );
  assert.ok(
    state.reports.some(
      (record) => record.event === 'outage_detected' && record.alert
    )
  );
});

test('failed PM2 commands count toward the cooldown and limit, rearmed by stable health', async () => {
  const state = fixture({ failRestart: true });
  state.problem = 'http_503_workers_31_of_32_expected_32';
  await state.at(0, 180, 181, 182, 340, 341, 342, 482, 642, 643, 644, 950);
  assert.deepEqual(state.attempts, [182_000, 482_000]);
  assert.equal(
    state.reports.filter((record) => record.event === 'restart_failed').length,
    2
  );
  assert.ok(
    state.reports.some((record) => record.suppression === 'restart_cooldown')
  );
  assert.ok(
    state.reports.some(
      (record) => record.suppression === 'restart_limit' && record.alert
    )
  );

  state.problem = null;
  await state.at(1_000, 1_060, 1_120, 1_180, 1_240, 1_300);
  state.problem = 'health_request_TimeoutError';
  await state.at(1_360, 1_420, 1_480);
  assert.deepEqual(state.attempts, [182_000, 482_000, 1_480_000]);
});

test('a PID change resets startup grace and a stopped process is left to PM2', async () => {
  const state = fixture();
  await state.at(0, 60, 120, 180);
  state.problem = 'health_request_ECONNREFUSED';
  await state.at(240, 300);
  state.pid = 20;
  await state.at(360, 420, 480);
  state.pid = null;
  await state.at(540, 600, 660);
  assert.deepEqual(state.attempts, []);
  assert.ok(
    state.reports.some(
      (record) => record.suppression === 'orchestrator_pid_unavailable'
    )
  );
});
