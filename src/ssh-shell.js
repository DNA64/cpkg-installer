'use strict';
// A "shell" on the console over SSH. Hakchi2 CE consoles answer on the USB
// network link as root with no password.

const { Client } = require('ssh2');

function connect({ host = '169.254.13.37', port = 22, user = 'root', password = '', timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    conn
      .on('ready', () => resolve(wrap(conn)))
      .on('error', (e) => reject(new Error(`Could not connect to ${user}@${host}:${port}: ${e.message}`)))
      .connect({
        host,
        port,
        username: user,
        readyTimeout: timeout,
        // Try no password first, then the given (usually empty) password.
        authHandler: ['none', { type: 'password', username: user, password }],
        // Older dropbear builds on consoles may only offer these.
        algorithms: {
          kex: { append: ['diffie-hellman-group14-sha1', 'diffie-hellman-group1-sha1'] },
          serverHostKey: { append: ['ssh-rsa', 'ssh-dss'] },
        },
      });
  });
}

function wrap(conn) {
  function exec(cmd, input) {
    return new Promise((resolve, reject) => {
      conn.exec(cmd, (err, stream) => {
        if (err) return reject(err);
        const out = [], errb = [];
        let code = null;
        stream.on('exit', (c) => { code = c; });
        stream.on('data', (d) => out.push(d));
        stream.stderr.on('data', (d) => errb.push(d));
        stream.on('close', (c) =>
          resolve({
            code: code ?? c ?? null,
            stdout: Buffer.concat(out).toString(),
            stderr: Buffer.concat(errb).toString(),
          }),
        );
        if (input) stream.end(input);
        else stream.end();
      });
    });
  }
  return {
    exec: (cmd) => exec(cmd),
    async putTar(dir, buf) {
      // Uncompressed tar through stdin: needs only busybox tar on the console.
      const r = await exec(`mkdir -p '${dir}' && tar -xf - -C '${dir}'`, buf);
      if (r.code !== 0) throw new Error(`Copying files to ${dir} failed: ${r.stderr || r.stdout}`);
    },
    close: () => conn.end(),
  };
}

module.exports = { connect };
