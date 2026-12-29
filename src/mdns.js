'use strict';
// Find consoles the way Hakchi2 CE does: hakchi's tinysvcmdns advertises an
// "_ssh._tcp" service named "hakchi" with TXT records such as
// "type=snes region=usa hwid=...". We ask for that service on every IPv4
// network interface (the console's USB network is usually a 169.254.x.x
// link-local adapter) and collect the answers.

const os = require('os');

function txtToObject(data) {
  const out = {};
  for (const buf of [].concat(data || [])) {
    const s = Buffer.isBuffer(buf) ? buf.toString() : String(buf);
    const i = s.indexOf('=');
    if (i > 0) out[s.slice(0, i)] = s.slice(i + 1);
    else if (s) out[s] = true;
  }
  return out;
}

/**
 * Turn mDNS response records into consoles:
 * [{ name, host, address, port, txt }]
 */
function consolesFromRecords(records) {
  const byName = new Map();
  const addrs = new Map(); // host -> IPv4
  for (const r of records) {
    if (r.type === 'A') addrs.set(r.name.toLowerCase(), r.data);
  }
  for (const r of records) {
    if (r.type === 'PTR' && /^_ssh\._tcp\.local$/i.test(r.name)) {
      if (!byName.has(r.data)) byName.set(r.data, { name: r.data.replace(/\._ssh\._tcp\.local$/i, ''), txt: {} });
    }
  }
  for (const r of records) {
    const c = byName.get(r.name);
    if (!c) continue;
    if (r.type === 'SRV') { c.host = r.data.target; c.port = r.data.port; }
    if (r.type === 'TXT') c.txt = { ...c.txt, ...txtToObject(r.data) };
  }
  return [...byName.values()].map((c) => ({ ...c, address: c.host ? addrs.get(c.host.toLowerCase()) : undefined }));
}

function ipv4Interfaces() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' || a.family === 4) if (!a.internal) out.push({ name, address: a.address });
    }
  }
  return out;
}

/**
 * Ask every interface for hakchi consoles for `timeout` ms.
 * Returns [{ name, host, address, port, txt, iface }], one per console address.
 */
async function discover({ timeout = 3000 } = {}) {
  const mdnsFactory = require('multicast-dns');
  const found = new Map();
  const instances = [];
  const records = [];
  // One listener on the system's default interface, plus one per IPv4
  // interface (Windows only sends multicast on the default route otherwise,
  // and the console's USB network is rarely that).
  for (const iface of [{ name: 'default', address: null }, ...ipv4Interfaces()]) {
    let m;
    try {
      m = mdnsFactory(iface.address ? { interface: iface.address, reuseAddr: true } : { reuseAddr: true });
    } catch {
      continue;
    }
    m.on('error', () => {});
    m.on('warning', () => {});
    m.on('response', (res) => {
      const all = [...(res.answers || []), ...(res.additionals || [])];
      records.push(...all);
      for (const c of consolesFromRecords(records)) {
        if (!c.address) {
          // Ask for the address if the answer didn't include it.
          if (c.host) m.query({ questions: [{ name: c.host, type: 'A' }] }, () => {});
          continue;
        }
        found.set(c.address, { ...c, iface: iface.name });
      }
    });
    instances.push(m);
    const ask = () => m.query({ questions: [{ name: '_ssh._tcp.local', type: 'PTR' }] }, () => {});
    ask();
    setTimeout(ask, Math.min(1000, timeout / 3));
  }
  await new Promise((r) => setTimeout(r, timeout));
  for (const m of instances) try { m.destroy(); } catch {}
  // Only hakchi consoles (they carry a type= TXT record), unless nothing else.
  const list = [...found.values()];
  const consoles = list.filter((c) => c.txt.type);
  return consoles.length ? consoles : list.filter((c) => /hakchi/i.test(c.name));
}

module.exports = { discover, consolesFromRecords, txtToObject };
