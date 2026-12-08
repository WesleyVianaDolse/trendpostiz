const { execFile } = require('node:child_process');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { Connection } = require('@temporalio/client');

const exec = promisify(execFile);
const HEALTH_URL = 'http://127.0.0.1:3002/health/status';
const EXPECTED_WORKERS = 32;
const INTERVAL_MS = 60_000;
const TIMEOUT_MS = 5_000;
const STARTUP_GRACE_MS = 150_000;
const COOLDOWN_MS = 300_000;
const HEALTHY_RESET_MS = 300_000;
const FAILURE_LIMIT = 3;
const RESTART_LIMIT = 2;

async function checkHealth(url = HEALTH_URL, timeout = TIMEOUT_MS) {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeout),
      redirect: 'error',
    });
    const body = await response.json();
    if (body?.temporal === 'disconnected') return 'temporal_disconnected';

    const workers = body?.workers;
    if (body?.temporal !== 'connected' || !Array.isArray(workers)) {
      return `invalid_health_response_http_${response.status}`;
    }

    const queues = new Set(workers.map((worker) => worker?.taskQueue));
    const healthy = workers.filter(
      (worker) =>
        typeof worker?.taskQueue === 'string' &&
        worker.taskQueue &&
        worker.running === true &&
        worker.healthy === true
    ).length;
    if (
      response.ok &&
      body.status === 'ok' &&
      queues.has('main') &&
      queues.size === EXPECTED_WORKERS &&
      workers.length === EXPECTED_WORKERS &&
      healthy === EXPECTED_WORKERS
    ) {
      return null;
    }

    return `http_${response.status}_workers_${healthy}_of_${workers.length}_expected_${EXPECTED_WORKERS}`;
  } catch (error) {
    return `health_request_${error.cause?.code ?? error.name}`;
  }
}

async function checkTemporal() {
  let connection;
  try {
    const {
      TEMPORAL_ADDRESS,
      TEMPORAL_TLS,
      TEMPORAL_API_KEY,
      TEMPORAL_NAMESPACE,
    } = process.env;
    connection = Connection.lazy({
      address: TEMPORAL_ADDRESS || 'localhost:7233',
      ...(TEMPORAL_TLS === 'true' ? { tls: true } : {}),
      ...(TEMPORAL_API_KEY ? { apiKey: TEMPORAL_API_KEY } : {}),
    });
    await connection.withDeadline(Date.now() + TIMEOUT_MS, () =>
      connection.workflowService.describeNamespace({
        namespace: TEMPORAL_NAMESPACE || 'default',
      })
    );
    return null;
  } catch (error) {
    return `temporal_probe_${error.code ?? error.name}`;
  } finally {
    await connection?.close().catch(() => {});
  }
}

function pm2(command, timeout) {
  return exec('pm2', [command, 'orchestrator'], {
    timeout,
    killSignal: 'SIGKILL',
  });
}

async function currentPid() {
  const { stdout } = await pm2('pid', TIMEOUT_MS);
  const pid = Number(stdout.trim());
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

async function restartOrchestrator() {
  // Without ps, PM2 can leave the blocked Node child of pnpm alive.
  await exec(
    'ps',
    ['-o', 'pid', '--no-headers', '--ppid', String(process.pid)],
    {
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
    }
  );
  // Once the workers resume polling, eligible pending posts may be published
  // under the existing Temporal workflow rules.
  await pm2('restart', 30_000);
}

async function log(event, detail = {}, alert = false) {
  const record = {
    time: new Date().toISOString(),
    service: 'orchestrator',
    event,
    ...detail,
  };
  console.log(JSON.stringify(record));
  const url = process.env.ORCHESTRATOR_WATCHDOG_WEBHOOK_URL;
  if (!alert || !url) return;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(record),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'error',
    });
    if (response.body) await response.body.cancel();
    if (response.ok) return;
  } catch {
    // Keep the receiver URL and any credentials out of PM2 logs.
  }
  console.error(
    JSON.stringify({
      time: new Date().toISOString(),
      event: 'alert_delivery_failed',
      originalEvent: event,
    })
  );
}

function createWatchdog({
  getPid,
  probeHealth,
  probeTemporal,
  restart,
  report,
  now,
}) {
  let pid;
  let observedAt;
  let unhealthySince;
  let healthySince;
  let failures = 0;
  let outage = false;
  let lastSuppression;
  let lastRestartAt = -Infinity;
  let restartAttempts = 0;

  return async function check() {
    const activePid = await getPid().catch(() => null);
    const time = now();
    if (activePid !== pid) {
      pid = activePid;
      observedAt = time;
      healthySince = undefined;
      failures = 0;
    }

    const problem = await probeHealth();
    if (!problem && pid) {
      if (healthySince === undefined) {
        healthySince = time;
        await report(outage ? 'recovered' : 'healthy', { pid }, outage);
      }
      if (time - healthySince >= HEALTHY_RESET_MS) restartAttempts = 0;
      unhealthySince = undefined;
      outage = false;
      failures = 0;
      lastSuppression = undefined;
      return;
    }

    healthySince = undefined;
    unhealthySince ??= time;
    const reason = problem || 'orchestrator_pid_unavailable';
    const dependency = problem ? await probeTemporal() : null;
    const inGrace = pid && time - observedAt < STARTUP_GRACE_MS;
    failures = !pid || inGrace || dependency ? 0 : failures + 1;
    const detail = {
      pid,
      reason,
      ...(dependency ? { dependency } : {}),
      failures,
    };
    await report('health_failed', detail);

    if (
      !outage &&
      (failures >= FAILURE_LIMIT || time - unhealthySince >= STARTUP_GRACE_MS)
    ) {
      outage = true;
      await report('outage_detected', detail, true);
    }
    const suppression = !pid
      ? 'orchestrator_pid_unavailable'
      : inGrace
      ? 'startup_grace'
      : dependency
      ? 'temporal_unavailable'
      : failures < FAILURE_LIMIT
      ? 'awaiting_consecutive_failures'
      : restartAttempts >= RESTART_LIMIT
      ? 'restart_limit'
      : time - lastRestartAt < COOLDOWN_MS
      ? 'restart_cooldown'
      : null;
    if (suppression) {
      if (suppression !== lastSuppression) {
        await report(
          'restart_suppressed',
          { ...detail, suppression },
          suppression === 'restart_limit'
        );
      }
      lastSuppression = suppression;
      return;
    }

    // Discard the decision if PM2 replaced or stopped the observed process.
    if ((await getPid().catch(() => null)) !== pid) return;
    failures = 0;
    observedAt = now();
    lastRestartAt = observedAt;
    lastSuppression = undefined;
    restartAttempts += 1;
    const attempt = { ...detail, attempt: restartAttempts };
    await report('restart_requested', attempt);
    try {
      await restart();
      await report('restart_accepted', attempt, true);
    } catch (error) {
      await report(
        'restart_failed',
        { ...attempt, error: error.code ?? error.name },
        true
      );
    }
  };
}

async function run() {
  require('dotenv').config({ path: join(__dirname, '..', '.env') });
  const check = createWatchdog({
    getPid: currentPid,
    probeHealth: checkHealth,
    probeTemporal: checkTemporal,
    restart: restartOrchestrator,
    report: log,
    now: () => performance.now(),
  });
  await log('watchdog_started', { expectedWorkers: EXPECTED_WORKERS });
  for (;;) {
    const started = performance.now();
    await check();
    await delay(Math.max(0, INTERVAL_MS - (performance.now() - started)));
  }
}

if (require.main === module) {
  run().catch(async (error) => {
    await log('watchdog_failed', { error: error.code ?? error.name }, true);
    process.exitCode = 1;
  });
}

module.exports = { checkHealth, checkTemporal, createWatchdog };
