import { execFileSync, spawn } from 'node:child_process';

const projectRoot = process.cwd();
const API_PORT = 3001;

function runCompose(args) {
  return execFileSync('docker', ['compose', ...args], {
    cwd: projectRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function fetchStatus(path) {
  const res = await fetch(`http://127.0.0.1:${API_PORT}${path}`);
  const body = await res.json();
  return { status: res.status, body };
}

async function waitForReady(expectedStatus, timeoutMs = 20000) {
  const start = Date.now();
  let lastResult = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const result = await fetchStatus('/ready');
      lastResult = result;
      if (result.status === expectedStatus) {
        return result;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(
    `Timed out waiting for /ready status ${expectedStatus}. Last result: ${JSON.stringify(lastResult)}`,
  );
}

async function waitForContainerHealthy(serviceName, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const out = runCompose(['ps', '--format', 'json', serviceName]);
    if (out.includes('"Health":"healthy"') || out.includes('"healthy"')) {
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for ${serviceName} to become healthy`);
}

// Verify Compose containers belong exclusively to tomato-live
const psOut = runCompose(['ps']);
if (!psOut.includes('tomato-live-postgres') || !psOut.includes('tomato-live-redis')) {
  throw new Error('Expected tomato-live-postgres and tomato-live-redis containers to be running');
}

const serverProc = spawn(process.execPath, ['dist/server.js'], {
  cwd: projectRoot,
  env: { ...process.env, NODE_ENV: 'production', PORT: String(API_PORT), LOG_LEVEL: 'info' },
  stdio: ['ignore', 'pipe', 'pipe'],
});

try {
  const initialReady = await waitForReady(200);
  const initialHealth = await fetchStatus('/health');
  console.log('1. Initial /health:', initialHealth.status, JSON.stringify(initialHealth.body));
  console.log('2. Initial /ready:', initialReady.status, JSON.stringify(initialReady.body));

  // Redis outage test
  console.log('3. Stopping tomato-live-redis...');
  runCompose(['stop', 'redis']);
  const redisDownReady = await waitForReady(503);
  const redisDownHealth = await fetchStatus('/health');
  console.log(
    '4. /ready during Redis outage:',
    redisDownReady.status,
    JSON.stringify(redisDownReady.body),
  );
  console.log(
    '5. /health during Redis outage:',
    redisDownHealth.status,
    JSON.stringify(redisDownHealth.body),
  );

  // Redis recovery test
  console.log('6. Restarting tomato-live-redis...');
  runCompose(['start', 'redis']);
  await waitForContainerHealthy('redis');
  const redisRecoveredReady = await waitForReady(200);
  console.log(
    '7. /ready after Redis recovery:',
    redisRecoveredReady.status,
    JSON.stringify(redisRecoveredReady.body),
  );

  // PostgreSQL outage test
  console.log('8. Stopping tomato-live-postgres...');
  runCompose(['stop', 'postgres']);
  const pgDownReady = await waitForReady(503);
  const pgDownHealth = await fetchStatus('/health');
  console.log(
    '9. /ready during PostgreSQL outage:',
    pgDownReady.status,
    JSON.stringify(pgDownReady.body),
  );
  console.log(
    '10. /health during PostgreSQL outage:',
    pgDownHealth.status,
    JSON.stringify(pgDownHealth.body),
  );

  // PostgreSQL recovery test
  console.log('11. Restarting tomato-live-postgres...');
  runCompose(['start', 'postgres']);
  await waitForContainerHealthy('postgres');
  const pgRecoveredReady = await waitForReady(200);
  console.log(
    '12. /ready after PostgreSQL recovery:',
    pgRecoveredReady.status,
    JSON.stringify(pgRecoveredReady.body),
  );
} finally {
  // Always ensure both Tomato Live services are restored
  try {
    runCompose(['start', 'postgres', 'redis']);
  } catch {
    // best-effort restore
  }
  serverProc.kill();
  await new Promise((r) => {
    serverProc.once('exit', r);
    setTimeout(r, 3000);
  });
}
