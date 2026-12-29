'use strict';
// A "shell" that runs on this computer instead of a console. Used to try the
// whole test plan with the ARM opkg binary under qemu-user (Linux only).

const { spawn } = require('child_process');

function run(cmd, input) {
  return new Promise((resolve) => {
    const p = spawn('sh', ['-c', cmd], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('close', (code) =>
      resolve({ code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }),
    );
    p.stdin.end(input);
  });
}

function localShell() {
  return {
    exec: (cmd) => run(cmd),
    async putTar(dir, buf) {
      const r = await run(`mkdir -p '${dir}' && tar -xf - -C '${dir}'`, buf);
      if (r.code !== 0) throw new Error(`tar failed: ${r.stderr}`);
    },
    close() {},
  };
}

module.exports = { localShell };
