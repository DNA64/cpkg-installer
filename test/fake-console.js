'use strict';
// A stand-in for a Hakchi2 CE console's SSH server, for tests on Linux.
// It accepts root with no password, runs each command with sh on this computer,
// and starts the ARM opkg binary under qemu-arm (as the real console would run it natively).

const { Server, utils } = require('ssh2');
const { spawn } = require('child_process');

function startFakeConsole() {
  const hostKey = utils.generateKeyPairSync('ed25519').private;
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    client
      .on('authentication', (ctx) => (ctx.username === 'root' ? ctx.accept() : ctx.reject()))
      .on('ready', () => {
        client.on('session', (accept) => {
          const session = accept();
          session.on('exec', (acceptExec, _reject, info) => {
            const stream = acceptExec();
            const cmd = info.command.replace(/'([^']*\/bin\/opkg)' -f /g, "qemu-arm '$1' -f ");
            const p = spawn('sh', ['-c', cmd]);
            stream.pipe(p.stdin);
            p.stdout.pipe(stream, { end: false });
            p.stderr.pipe(stream.stderr, { end: false });
            p.on('close', (code) => {
              stream.exit(code ?? 0);
              stream.end();
            });
          });
        });
      })
      .on('error', () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => server.close() }));
  });
}

module.exports = { startFakeConsole };
