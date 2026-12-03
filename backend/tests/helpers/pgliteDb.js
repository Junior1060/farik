// Starts tests/helpers/pgliteServer.mjs (an in-memory PostgreSQL with every Prisma
// migration applied) on a free local port and returns a DATABASE_URL for it. Each test
// file that uses it gets its own empty database, and nothing ever touches a real one.
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startTestDatabase({ timeoutMs = 60000 } = {}) {
  const port = await freePort();
  // stdin stays open: the server shuts itself down when it closes (the test process exited).
  const child = spawn(process.execPath, [path.join(__dirname, 'pgliteServer.mjs'), String(port)], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Test database did not start in ${timeoutMs}ms:\n${output}`)), timeoutMs);
    const onData = (chunk) => {
      output += chunk.toString();
      if (output.includes(`READY ${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Test database exited with code ${code}:\n${output}`));
    });
  });
  child.removeAllListeners('exit');

  const url = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable&connection_limit=1&pool_timeout=20`;
  return {
    url,
    port,
    async stop() {
      if (child.exitCode !== null) return;
      await new Promise((resolve) => {
        child.once('exit', resolve);
        child.kill('SIGTERM');
        setTimeout(resolve, 3000).unref();
      });
    },
  };
}

module.exports = { startTestDatabase };
