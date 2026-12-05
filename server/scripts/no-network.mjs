/**
 * Preload that stops a test from reaching anything but this machine.
 *
 *   node --import ./scripts/no-network.mjs scripts/spend.mjs
 *   NODE_OPTIONS=--import=/abs/path/no-network.mjs npm test   (children too)
 *
 * TCP and TLS connections to anywhere but loopback, DNS lookups of anything
 * but localhost, and UDP sends are refused with an error, and each attempt is
 * reported on stderr and, if NO_NETWORK_LOG names a file, appended to it.
 *
 * A stub that misses one call into the Cloud Storage or Vertex client would
 * otherwise send a real request, with whatever credentials the machine has.
 * scripts/test.mjs preloads this for every test and fails the run if anything
 * was blocked.
 */
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|::1|::ffff:127(?:\.\d{1,3}){3}|0\.0\.0\.0|::)$/i;
const isLoopback = (host) => host === undefined || host === null || host === '' || LOOPBACK.test(String(host).replace(/^\[|\]$/g, ''));

/** How many attempts were blocked in this process, for a script to check. */
const COUNT = Symbol.for('no-network.blocked');
globalThis[COUNT] = 0;

function report(what) {
  globalThis[COUNT]++;
  const line = `[no-network] BLOCKED ${what} (pid ${process.pid})`;
  try {
    process.stderr.write(`${line}\n`);
  } catch {}
  if (process.env.NO_NETWORK_LOG) {
    try {
      fs.appendFileSync(process.env.NO_NETWORK_LOG, `${line}\n`);
    } catch {}
  }
}

// A code no part of the server knows, so a leaked model call is neither
// retried (ENETUNREACH would be) nor taken as never sent: it fails at once.
const blocked = (what) =>
  Object.assign(new Error(`network access blocked in tests: ${what}`), { code: 'ENETBLOCKED' });

/* Every TCP connection, TLS included, goes through Socket#connect. */
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  let options = args[0];
  if (Array.isArray(options)) options = options[0];
  let host;
  let port;
  let ipc = false;
  if (options && typeof options === 'object') {
    if (options.path) ipc = true;
    host = options.host;
    port = options.port;
  } else if (typeof options === 'string' && !/^\d+$/.test(options)) {
    ipc = true;
  } else {
    port = options;
    host = typeof args[1] === 'string' ? args[1] : undefined;
  }
  if (!ipc && !isLoopback(host)) {
    const what = `connect ${host}:${port}`;
    report(what);
    process.nextTick(() => this.destroy(blocked(what)));
    return this;
  }
  return connect.apply(this, args);
};

/* Lookups, both the callback and promise forms, and the c-ares resolvers. */
const lookup = dns.lookup;
dns.lookup = function (hostname, ...rest) {
  if (isLoopback(hostname)) return lookup.call(this, hostname, ...rest);
  const what = `dns.lookup ${hostname}`;
  report(what);
  const callback = rest.find((a) => typeof a === 'function');
  if (callback) process.nextTick(() => callback(blocked(what)));
  return undefined;
};
const lookupPromise = dns.promises.lookup;
dns.promises.lookup = async function (hostname, ...rest) {
  if (isLoopback(hostname)) return lookupPromise.call(this, hostname, ...rest);
  const what = `dns.promises.lookup ${hostname}`;
  report(what);
  throw blocked(what);
};
for (const target of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const name of Object.keys(target)) {
    if (!/^resolve|^reverse$/.test(name) || typeof target[name] !== 'function') continue;
    target[name] = function (hostname, ...rest) {
      const what = `dns.${name} ${hostname}`;
      report(what);
      const callback = rest.find((a) => typeof a === 'function');
      if (callback) {
        process.nextTick(() => callback(blocked(what)));
        return undefined;
      }
      return Promise.reject(blocked(what));
    };
  }
}

/* UDP. */
const send = dgram.Socket.prototype.send;
dgram.Socket.prototype.send = function (...args) {
  const host = args.find((a, i) => i > 0 && typeof a === 'string');
  if (isLoopback(host)) return send.apply(this, args);
  const what = `udp send ${host}`;
  report(what);
  const callback = args.find((a) => typeof a === 'function');
  if (callback) process.nextTick(() => callback(blocked(what)));
  return undefined;
};
