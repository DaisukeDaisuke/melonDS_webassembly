import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, publicEncrypt, constants } from 'node:crypto';
import { createDq9WfcHandler, httpBytes } from '../dq9-wfc.js';
import { createLanService } from '../lan-services.js';
import { createTcpService } from '../tcp-service.js';
import { createVirtualNetwork } from '../virtual-network.js';
import { apBytes, apSecurity } from '../ap-profile.js';
import { createSsl3Server } from '../dq9/ssl3.js';
import { dlcPath } from '../file-store.js';
import { uploadPath } from '../file-explorer.js';

const form = fields => new TextEncoder().encode(Object.entries(fields)
  .map(([key, value]) => `${key}=${encodeURIComponent(Buffer.from(value).toString('base64').replaceAll('=', '*'))}`).join('&'));
const encoded = value => Buffer.from(value).toString('base64').replaceAll('=', '*');
const u16 = (b, i) => b[i] * 256 + b[i + 1];
const u32 = (b, i) => (b[i] * 0x1000000 + b[i + 1] * 65536 + b[i + 2] * 256 + b[i + 3]) >>> 0;
const put16 = (b, i, n) => { b[i] = n >>> 8; b[i + 1] = n & 255; };
const put32 = (b, i, n) => { put16(b, i, n >>> 16); put16(b, i + 2, n); };

test('ported NAS login/svcloc and DLC responses preserve star-base64 and bytes', async () => {
  const wfc = createDq9WfcHandler({ dlc: { YDQJ: {
    '_list.txt': 'first\rsecond\n', first: Uint8Array.from([0, 255, 1])
  } } });
  const login = await wfc.handle({ port: 443, host: 'nas.nintendowifi.net', path: '/ac',
    body: form({ action: 'login', gamecd: 'YDQJ' }) });
  const body = new TextDecoder().decode(login.body);
  assert.equal(login.status, 200);
  assert.match(body, new RegExp(`returncd=${encoded('001')}`));
  assert.match(body, /challenge=Uk5SMUhMQVM\*/);
  const svc = await wfc.handle({ port: 443, host: 'nas.nintendowifi.net', path: '/ac',
    body: form({ action: 'svcloc', svc: '9000', gamecd: 'YDQJ' }) });
  assert.match(new TextDecoder().decode(svc.body), /svchost=/);
  const base = { port: 443, host: 'dls1.nintendowifi.net', path: '/download', method: 'POST' };
  const count = await wfc.handle({ ...base, body: form({ action: 'count', gamecd: 'YDQJ' }) });
  assert.equal(new TextDecoder().decode(count.body), '2');
  const list = await wfc.handle({ ...base, body: form({ action: 'list', gamecd: 'YDQJ' }) });
  assert.equal(new TextDecoder().decode(list.body), 'first\r\nsecond\r\n');
  const content = await wfc.handle({ ...base, body: form({ action: 'contents', gamecd: 'YDQJ', contents: 'first' }) });
  assert.deepEqual([...content.body], [0, 255, 1]);
  assert.match(new TextDecoder().decode(httpBytes(content).subarray(0, 220)), /Content-Length: 3/);
  const invalid = await wfc.handle({ ...base, body: form({ action: 'contents', gamecd: 'YDQJ', contents: '../first' }) });
  assert.equal(invalid.status, 400);
});

test('four-letter file paths and live UTF-8 DLC provider', async () => {
  assert.equal(dlcPath('ydqj', '_list.txt'), '/YDQJ/_list.txt');
  assert.equal(uploadPath('YDQJ/_list.txt', 'ABCD'), '/YDQJ/_list.txt');
  assert.equal(uploadPath('dlc/YDQJ/file', 'ABCD'), '/YDQJ/file');
  assert.throws(() => dlcPath('A', 'file'), /four-letter/);
  assert.throws(() => uploadPath('YDQJ/sub/file', 'YDQJ'), /Drop files/);
  const live = new Map([['_list.txt', new Blob(['one\ntwo\rthree\r\n'])]]);
  const wfc = createDq9WfcHandler({ getFile: async ({ gamecd, name }) => {
    assert.equal(gamecd, 'YDQJ');
    return live.get(name) || null;
  } });
  const request = action => wfc.handle({ port: 443, host: 'dls1.nintendowifi.net', path: '/download',
    body: form({ action, gamecd: 'YDQJ' }) });
  assert.equal(new TextDecoder().decode((await request('count')).body), '3');
  assert.equal(new TextDecoder().decode((await request('list')).body), 'one\r\ntwo\r\nthree\r\n');
  live.set('_list.txt', new Blob(['changed\n']));
  assert.equal(new TextDecoder().decode((await request('count')).body), '1');
});

test('DNS suffix and DHCP answers come from Ethernet packets', () => {
  const lan = createLanService({ domainSuffixes: ['nintendowifi.net'] });
  const name = Uint8Array.from([3, 110, 97, 115, 12, ...Buffer.from('nintendowifi'), 3, 110, 101, 116, 0]);
  const dns = new Uint8Array(12 + name.length + 4);
  put16(dns, 0, 0x1234); put16(dns, 2, 0x100); put16(dns, 4, 1);
  dns.set(name, 12); put16(dns, dns.length - 4, 1); put16(dns, dns.length - 2, 1);
  const frame = new Uint8Array(42 + dns.length);
  put16(frame, 12, 0x0800); frame[14] = 0x45; put16(frame, 16, frame.length - 14);
  frame[23] = 17; frame.set([10, 0, 0, 100], 26); frame.set([10, 0, 0, 1], 30);
  put16(frame, 34, 1024); put16(frame, 36, 53); put16(frame, 38, 8 + dns.length); frame.set(dns, 42);
  const answer = lan(frame);
  assert.equal(u16(answer, 42), 0x1234);
  assert.equal(u16(answer, 48), 1);
  assert.deepEqual([...answer.subarray(-4)], [10, 0, 0, 1]);
  const dhcp = new Uint8Array(42 + 244);
  put16(dhcp, 12, 0x0800); dhcp[14] = 0x45; put16(dhcp, 16, dhcp.length - 14);
  dhcp[23] = 17; dhcp.set([255, 255, 255, 255], 30);
  put16(dhcp, 34, 68); put16(dhcp, 36, 67); put16(dhcp, 38, 8 + 244);
  dhcp[42] = 1; dhcp[43] = 1; dhcp[44] = 6;
  dhcp.set([99, 130, 83, 99, 53, 1, 1, 255], 42 + 236);
  const offer = lan(dhcp);
  assert.equal(u16(offer, 34), 67);
  assert.deepEqual([...offer.subarray(42 + 16, 42 + 20)], [10, 0, 0, 100]);
  assert.equal(offer[42 + 242], 2);
});

test('TCP answers handshake and paces HTTP response by client ACK', async () => {
  const tcp = createTcpService({ address: '10.0.0.1', mac: [2, 77, 68, 83, 0, 1],
    onRequest: async () => httpBytes({ status: 200, headers: {}, body: new TextEncoder().encode('ok') }) });
  function packet(seq, ack, flags, bytes = new Uint8Array()) {
    const b = new Uint8Array(54 + bytes.length);
    b.set([1, 2, 3, 4, 5, 6], 6); put16(b, 12, 0x0800); b[14] = 0x45;
    put16(b, 16, b.length - 14); b[23] = 6;
    b.set([10, 0, 0, 100], 26); b.set([10, 0, 0, 1], 30);
    put16(b, 34, 12345); put16(b, 36, 80);
    put32(b, 38, seq); put32(b, 42, ack); b[46] = 0x50; b[47] = flags;
    put16(b, 48, 8192);
    b.set(bytes, 54);
    return b;
  }
  const synAck = await tcp(packet(100, 0, 2));
  assert.equal(synAck[47], 0x12);
  const serverSeq = u32(synAck, 38);
  assert.equal(u32(synAck, 42), 101);
  assert.equal(await tcp(packet(101, serverSeq + 1, 0x10)), null);
  const request = new TextEncoder().encode('GET / HTTP/1.1\r\nHost: conntest.nintendowifi.net\r\n\r\n');
  const replies = await tcp(packet(101, serverSeq + 1, 0x18, request));
  assert.equal(replies[0][47], 0x10);
  assert.match(new TextDecoder().decode(replies[1].subarray(54)), /HTTP\/1.1 200 OK/);
  const fin = await tcp(packet(101 + request.length, u32(replies[1], 38) + replies[1].length - 54, 0x10));
  assert.equal(fin[0][47] & 1, 1);
});

test('scripted AP keeps forwarding UDP and TCP after a duplicate SSID is rejected', async () => {
  const udpResponse = Uint8Array.of(0, 255, 128, 65, 13, 10, 0);
  const tcpResponse = Uint8Array.of(71, 69, 84, 0, 255, 128, 13, 10);
  const padded = Uint8Array.of(99, ...udpResponse, 88);
  const replies = [], received = [], operations = [];
  let emit;
  const network = createVirtualNetwork({
    subscribe(listener) { emit = listener; return () => {}; },
    async configureAccessPoint(args) { operations.push(args); },
    async removeAccessPoint(args) { operations.push(args); },
    async injectNetworkFrame(args) { replies.push(args); }
  });
  try {
    const creating = network.createAccessPoint({ instanceId: 0, ssid: 'TestAP', channel: 9,
      network: { address: '192.168.0.200', clientAddress: '192.168.0.176', netmask: '255.255.255.128', dhcp: false },
      udp: { 486: { async handlePacket(packet) { received.push(packet); return new DataView(padded.buffer, 1, udpResponse.length); } } },
      tcp: { 8080: { async handlePacket(data, peer) { received.push({ ...peer, data }); return tcpResponse.buffer; } } } });
    const duplicate = network.createAccessPoint({ instanceId: 0, ssid: apBytes('TestAP'), channel: 1,
      proxy: 'not-a-websocket-url' });
    const [ap] = await Promise.all([creating, assert.rejects(duplicate, /already uses that SSID/)]);
    const other = await network.createAccessPoint({ instanceId: 0, ssid: 'Other' });
    const [created, otherCreated] = operations;
    assert.equal(created.channel, 9);
    const wait = async () => { await network.suspend(); network.resume(); };
    const send = (frame, bssid = created.bssid) => {
      emit({ type: 'wifi-tx', direction: 'TX', instanceId: 0, bssid, payload: frame });
      return wait();
    };
    const frame = (protocol, payload) => {
      const offset = protocol === 17 ? 42 : 54;
      const bytes = new Uint8Array(offset + payload.length);
      put16(bytes, 12, 0x0800); bytes[14] = 0x45; put16(bytes, 16, bytes.length - 14);
      bytes[23] = protocol;
      bytes.set([192, 168, 0, 176], 26); bytes.set([192, 168, 0, 200], 30);
      put16(bytes, 34, 12345); bytes.set(payload, offset);
      return bytes;
    };
    const udp = frame(17, [3, 9]);
    put16(udp, 36, 486); put16(udp, 38, 10);
    await send(udp, otherCreated.bssid);
    assert.equal(replies.length, 0);
    await send(udp);
    assert.deepEqual(received[0], { address: '192.168.0.176', port: 12345, localAddress: '192.168.0.200',
      localPort: 486, destinationAddress: '192.168.0.200', data: Uint8Array.of(3, 9), mac: [0, 0, 0, 0, 0, 0] });
    assert.deepEqual(replies[0].bssid, created.bssid);
    assert.equal(u16(replies[0].data, 34), 486);
    assert.equal(u16(replies[0].data, 36), 12345);
    assert.equal(u16(replies[0].data, 38), 8 + udpResponse.length);
    assert.deepEqual(replies[0].data.subarray(42), udpResponse);
    const tcp = (seq, ack, flags, payload = []) => {
      const bytes = frame(6, payload);
      put16(bytes, 36, 8080); put32(bytes, 38, seq); put32(bytes, 42, ack);
      bytes[46] = 0x50; bytes[47] = flags; put16(bytes, 48, 8192);
      return bytes;
    };
    await send(tcp(100, 0, 2));
    const synAck = replies[1].data;
    assert.equal(synAck[47], 0x12);
    const ack = u32(synAck, 38) + 1;
    await send(tcp(101, ack, 0x18, [4]));
    assert.deepEqual(received[1], { address: '192.168.0.176', port: 12345, localAddress: '192.168.0.200',
      localPort: 8080, data: Uint8Array.of(4) });
    assert.deepEqual(replies.at(-1).data.subarray(54), tcpResponse);
    await send(tcp(101, ack, 0x18, [4]));
    assert.equal(received.length, 2);
    await ap.close();
    await send(udp);
    assert.equal(received.length, 2);
    await other.close();
    assert.deepEqual(operations.slice(2), [{ instanceId: 0, slot: created.slot }, { instanceId: 0, slot: otherCreated.slot }]);
    const reopened = await network.createAccessPoint({ instanceId: 0, ssid: 'TestAP' });
    await reopened.close();
  } finally { await network.close(); }
});

test('Wi-Fi TX flood keeps frame order and yields to main-thread timers', async () => {
  const replies = [], handled = [];
  let deliver;
  const network = createVirtualNetwork({
    subscribe(listener) { deliver = listener; return () => {}; },
    async configureAccessPoint() {},
    async removeAccessPoint() {},
    async injectNetworkFrame(args) { replies.push(args.data); return { length: args.data.length }; }
  });
  const ap = await network.createAccessPoint({ instanceId: 0, ssid: 'FloodAP', network: { dhcp: false },
    udp: { 58881: async packet => { handled.push(packet.data[0]); return Uint8Array.of(packet.data[0]); } } });
  try {
    const mkPacket = i => {
      const frame = new Uint8Array(43);
      frame.set([0xff,0xff,0xff,0xff,0xff,0xff], 0);
      frame.set([0, 22, 86, 131, 49, 249], 6);
      frame.set([0x08,0x00,0x45,0x00,0,29,0,0,0,0,64,17], 12);
      frame.set([10,0,0,100], 26);
      frame.set([255,255,255,255], 30);
      frame.set([0xe6,0x01,0xe6,0x01,0,9], 34);
      frame[42] = i;
      return frame;
    };
    const jobs = Array.from({ length: 128 }, (_, i) => deliver({
      type: 'wifi-tx', instanceId: 0, direction: 'TX',
      bssid: ap.bssid.split(':').map(s => parseInt(s, 16)),
      timestamp: String(i), payload: Array.from(mkPacket(i))
    }));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.ok(handled.length < 128, 'the dispatcher should yield before draining the entire burst');
    await Promise.all(jobs);
    assert.deepEqual(handled, Array.from({ length: 128 }, (_, i) => i));
    assert.deepEqual(replies.map(frame => frame[42]), handled);
  } finally { await ap.close(); await network.close(); }
});

for (const [suite, algorithm, macLength, padLength] of [[5, 'sha1', 20, 40], [4, 'md5', 16, 48]]) {
test(`SSLv3 RSA/RC4-${algorithm} handshake decrypts an HTTP request on the private LAN`, async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const server = createSsl3Server({
    certificatePem: '-----BEGIN CERTIFICATE-----\nMAA=\n-----END CERTIFICATE-----',
    chainPem: '-----BEGIN CERTIFICATE-----\nMAE=\n-----END CERTIFICATE-----',
    privateKeyPem: privateKey.export({ type: suite === 5 ? 'pkcs8' : 'pkcs1', format: 'pem' }),
    onRequest: async request => httpBytes({ status: 200, headers: {}, body: request.body })
  });
  const session = server();
  const cat = (...chunks) => Buffer.concat(chunks.map(chunk => Buffer.from(chunk)));
  const hash = (algorithm, ...chunks) => createHash(algorithm).update(cat(...chunks)).digest();
  const hshake = (type, body) => cat([type, body.length >>> 16, body.length >>> 8 & 255, body.length & 255], body);
  const rec = (type, body) => cat([type, 3, 0, body.length >>> 8, body.length & 255], body);
  const random = Buffer.alloc(32, 1);
  const hello = hshake(1, cat([3, 0], random, [0, 0, 2, 0, suite, 1, 0]));
  const flight = Buffer.from((await session.receive(rec(22, hello))).bytes);
  const messages = [];
  for (let i = 0; i < flight.length;) {
    const length = u16(flight, i + 3);
    messages.push(flight.subarray(i + 5, i + 5 + length)); i += 5 + length;
  }
  assert.equal(messages.length, 3);
  assert.equal(messages[1][0], 11);
  assert.equal(messages[1][6], 10); // Two length-prefixed DER certificates.
  assert.deepEqual([...messages[1].subarray(7, 12)], [0, 0, 2, 0x30, 0]);
  assert.deepEqual([...messages[1].subarray(12, 17)], [0, 0, 2, 0x30, 1]);
  const serverRandom = messages[0].subarray(6, 38);
  const premaster = cat([3, 0], Buffer.alloc(46, 3));
  const encrypted = publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_PADDING }, premaster);
  const cke = hshake(16, cat([encrypted.length >>> 8, encrypted.length & 255], encrypted));
  await session.receive(rec(22, cke));
  await session.receive(rec(20, [1]));
  function prf(secret, seed, count) {
    const blocks = [];
    for (let i = 1; blocks.length * 16 < count; i++) {
      const letters = Buffer.alloc(i, 64 + i);
      blocks.push(hash('md5', secret, hash('sha1', letters, secret, seed)));
    }
    return cat(...blocks).subarray(0, count);
  }
  const master = prf(premaster, cat(random, serverRandom), 48);
  const keys = prf(master, cat(serverRandom, random), macLength * 2 + 32);
  const clientMac = keys.subarray(0, macLength), clientKey = keys.subarray(macLength * 2, macLength * 2 + 16);
  function finished(transcript, sender) {
    return cat(...[['md5', 48], ['sha1', 40]].map(([algo, size]) =>
      hash(algo, master, Buffer.alloc(size, 0x5c),
        hash(algo, transcript, Buffer.from(sender), master, Buffer.alloc(size, 0x36)))));
  }
  function rc4(key) {
    const s = Array.from({ length: 256 }, (_, i) => i);
    let j = 0, a = 0, b = 0;
    for (let i = 0; i < 256; i++) { j = (j + s[i] + key[i % key.length]) & 255; [s[i], s[j]] = [s[j], s[i]]; }
    return input => Buffer.from(Array.from(input, byte => {
      a = (a + 1) & 255; b = (b + s[a]) & 255; [s[a], s[b]] = [s[b], s[a]];
      return byte ^ s[(s[a] + s[b]) & 255];
    }));
  }
  const cipher = rc4(clientKey);
  function clientRecord(type, body, serial) {
    const seq = Buffer.alloc(8); seq.writeBigUInt64BE(BigInt(serial));
    const mac = hash(algorithm, clientMac, Buffer.alloc(padLength, 0x5c),
      hash(algorithm, clientMac, Buffer.alloc(padLength, 0x36), seq,
        [type], [body.length >>> 8, body.length & 255], body));
    return rec(type, cipher(cat(body, mac)));
  }
  const transcript = cat(hello, ...messages, cke);
  const clientFinished = hshake(20, finished(transcript, 'CLNT'));
  const serverFinished = (await session.receive(clientRecord(22, clientFinished, 0))).bytes;
  assert.equal(serverFinished[0], 20);
  assert.equal(serverFinished[6], 22);
  const serverCipher = rc4(keys.subarray(macLength * 2 + 16, macLength * 2 + 32));
  const serverMac = keys.subarray(macLength, macLength * 2);
  function serverPayload(record, serial) {
    const length = u16(record, 3);
    const decrypted = serverCipher(record.subarray(5, 5 + length));
    const payload = decrypted.subarray(0, decrypted.length - macLength);
    const seq = Buffer.alloc(8); seq.writeBigUInt64BE(BigInt(serial));
    assert.deepEqual(decrypted.subarray(-macLength), hash(algorithm, serverMac, Buffer.alloc(padLength, 0x5c),
      hash(algorithm, serverMac, Buffer.alloc(padLength, 0x36), seq,
        [record[0]], [payload.length >>> 8, payload.length & 255], payload)));
    return payload;
  }
  assert.deepEqual(serverPayload(serverFinished.subarray(6), 0),
    hshake(20, finished(cat(transcript, clientFinished), 'SRVR')));
  const body = Buffer.from('hello');
  const request = cat(Buffer.from(`POST / HTTP/1.1\r\nHost: nas.nintendowifi.net\r\nContent-Length: ${body.length}\r\n\r\n`), body);
  const result = (await session.receive(clientRecord(23, request, 1)));
  assert.equal(result.close, true);
  assert.equal(result.bytes[0], 23);
  const response = serverPayload(result.bytes, 1);
  assert.match(response.toString(), /HTTP\/1.1 200 OK\r\n/);
  assert.equal(response.subarray(-body.length).toString(), 'hello');
});
}


test('AP profiles forward byte arrays and binary views without frontend length policies', async () => {
  const operations = [];
  const network = createVirtualNetwork({
    subscribe() { return () => {}; },
    async configureAccessPoint(args) { operations.push(args); },
    async removeAccessPoint() {},
    async injectNetworkFrame() {}
  });
  const ssid = Uint8Array.from({ length: 40 }, (_, i) => (i * 13) & 255);
  const backing = Uint8Array.from({ length: 301 }, (_, i) => (i * 17) & 255);
  const key = new DataView(backing.buffer, 1, 299);
  try {
    await network.createAccessPoint({ instanceId: 0, ssid, key, security: 'open' });
    await network.createAccessPoint({ instanceId: 0, ssid: new ArrayBuffer(0), key: [0, 255, 128], security: 'wep104' });
    assert.deepEqual(apBytes(operations[0].ssid), ssid);
    assert.deepEqual(apBytes(operations[0].key), backing.subarray(1, 300));
    assert.equal(apSecurity(operations[0].security), 0);
    assert.equal(apBytes(operations[1].ssid).length, 0);
    assert.deepEqual(apBytes(operations[1].key), Uint8Array.of(0, 255, 128));
    assert.equal(apSecurity(operations[1].security), 2);
    assert.deepEqual(apBytes('é'), Uint8Array.of(0xc3, 0xa9));
  } finally { await network.close(); }
});
