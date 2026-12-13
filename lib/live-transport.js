const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

function createTestCertificate(directory) {
  const certFile = path.join(directory, 'cert.pem');
  const keyFile = path.join(directory, 'key.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days', '1',
    '-subj', '/CN=paa-conformance',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:host.docker.internal',
    '-addext', 'basicConstraints=critical,CA:FALSE',
    '-addext', 'extendedKeyUsage=serverAuth',
    '-keyout', keyFile, '-out', certFile
  ], { stdio: 'pipe', timeout: 10000 });
  fs.chmodSync(keyFile, 0o600);
  return { certFile, keyFile };
}

function createLiveRequest(ca, signal) {
  return async (baseUrl, route, options = {}) => {
    const base = new URL(baseUrl);
    const url = new URL(route, base);
    if (url.origin !== base.origin || url.username || url.password) {
      throw new Error('Live request must use the target origin.');
    }
    const client = { 'http:': http, 'https:': https }[url.protocol];
    if (!client) throw new Error('Live request requires HTTP or HTTPS.');
    const headers = new Headers(options.headers);
    if (options.body !== undefined) headers.set('content-length', Buffer.byteLength(options.body));
    return new Promise((resolve, reject) => {
      const request = client.request(url, {
        method: options.method,
        headers: Object.fromEntries(headers),
        signal: options.signal ?? signal,
        // Request-rejection tests leave some servers closing the old connection asynchronously.
        agent: false,
        ...(client === https ? { ca, rejectUnauthorized: true } : {})
      }, response => {
        const chunks = [];
        let size = 0;
        response.on('data', chunk => {
          size += chunk.length;
          if (size > 16 * 1024 * 1024) {
            request.destroy(new Error('Live response exceeded 16 MiB.'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => resolve({
          status: response.statusCode,
          headers: new Headers(response.headers),
          text: Buffer.concat(chunks).toString('utf8')
        }));
      });
      const timer = setTimeout(() => {
        const error = new Error('Live request timed out.');
        error.code = 'PAA_LIVE_TIMEOUT';
        request.destroy(error);
      }, options.timeout ?? 10000);
      request.once('close', () => clearTimeout(timer));
      request.on('error', reject);
      request.end(options.body);
    });
  };
}

module.exports = { createTestCertificate, createLiveRequest };
