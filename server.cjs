const http = require('node:http');
const { randomInt, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const port = Number(process.env.PORT || 8080);
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const codePattern = /^[A-HJ-NP-Z2-9]{6}$/;
const rooms = new Map();
const players = new Map();
const maxRooms = 128;
const reconnectGrace = 20_000;
const presenceTimeout = 9_000;
// Render Hobby bandwidth is shared by the two game services.
const renderGameServices = ['srv-dceru8dg1s2s738h8tfg','srv-dcerm9q9lscs73eqv5q0'];
const outboundAllowance = 5_000_000_000;
const metricsKey = process.env.TANK_RENDER_METRICS_KEY;
const easternDay = new Intl.DateTimeFormat('en-US',{
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
});
let bandwidthSnapshot = {
  month: '2026-12', checkedAt: '2026-12-13T14:22:33Z', usedBytes: 50_477_272
};
let metricsRetryAfter = 0;
let metricsRequest;
const allowedOrigins = new Set((process.env.TOY_ALLOWED_ORIGINS ||
  'https://www.bilibili.com,https://www.bilibilitoy.com').split(',').map(value => value.trim()).filter(Boolean));
const files = new Map([
  ['/', 'index.html'],
  ['/index.html','index.html'],
  ['/toy-config.js','toy-config.js']
].map(([route,file]) => [route,{
  body: readFileSync(join(__dirname,'public',file)),
  type: file.endsWith('.js') ? 'application/javascript' : 'text/html'
}]));

function json(response,status,value) {
  response.writeHead(status,{ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function readBandwidth(startTime, endTime) {
  const queries = renderGameServices.map(async resource => {
    const url = new URL('https://api.render.com/v1/metrics/bandwidth');
    url.search = new URLSearchParams({ resource, startTime, endTime });
    const response = await fetch(url,{
      headers: { Authorization: 'Bearer '+metricsKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(3500),
      redirect: 'error'
    });
    if (!response.ok) throw new Error('Render metrics unavailable');
    const series = await response.json();
    if (!Array.isArray(series)) throw new Error('Invalid Render metrics');
    const unitBytes = { b: 1, bytes: 1, kb: 1000, mb: 1_000_000, gb: 1_000_000_000 };
    let bytes = 0;
    let points = 0;
    for (const { unit,values } of series) {
      const key = String(unit).toLowerCase();
      const multiplier = Object.hasOwn(unitBytes,key) ? unitBytes[key] : 0;
      if (!multiplier || !Array.isArray(values)) throw new Error('Invalid bandwidth series');
      for (const { value } of values) {
        if (!Number.isFinite(value) || value < 0) throw new Error('Invalid bandwidth value');
        bytes += value*multiplier;
        points++;
      }
    }
    return { bytes, points };
  });
  const results = await Promise.all(queries);
  if (!results.some(result => result.points > 0)) throw new Error('No Render bandwidth data');
  return Math.round(results.reduce((sum,result) => sum+result.bytes,0));
}

async function bandwidthStatus() {
  const now = new Date();
  const checkedAt = now.toISOString();
  const month = checkedAt.slice(0,7);
  const day = easternDay.format(now);
  const checkedToday = bandwidthSnapshot.month === month && bandwidthSnapshot.day === day;
  if (metricsKey && !checkedToday && !metricsRequest && now.getTime() >= metricsRetryAfter) {
    const startTime = month+'-01T00:00:00Z';
    metricsRequest = readBandwidth(startTime,checkedAt).then(usedBytes => {
      bandwidthSnapshot = { month, day, checkedAt, usedBytes, refreshed: true };
    }).catch(() => {
      metricsRetryAfter = Date.now()+60_000;
    }).finally(() => { metricsRequest = undefined; });
  }
  await metricsRequest;
  if (bandwidthSnapshot.month !== month) {
    return { limitBytes: outboundAllowance, remainingBytes: null, checkedAt: null };
  }
  return {
    limitBytes: outboundAllowance,
    remainingBytes: Math.max(0,outboundAllowance-bandwidthSnapshot.usedBytes),
    checkedAt: bandwidthSnapshot.checkedAt,
    snapshot: !bandwidthSnapshot.refreshed
  };
}

function allowOrigin(request,response) {
  const origin = request.headers.origin;
  response.setHeader('Vary','Origin');
  if (!origin) return true;
  const host = request.headers.host;
  if (!allowedOrigins.has(origin) && origin !== 'http://'+host && origin !== 'https://'+host) return false;
  response.setHeader('Access-Control-Allow-Origin',origin);
  return true;
}

function event(player,name,data) {
  const stream = player?.stream;
  if (!stream || stream.destroyed) return;
  if (stream.writableLength > 1024*1024) {
    stream.destroy();
    return;
  }
  stream.write('event: '+name+'\ndata: '+JSON.stringify(data)+'\n\n');
}

function roster(room) {
  const ready = room.seats.every(player => Boolean(player?.stream && !player.disconnected));
  const reconnecting = Boolean(!ready && room.seats.every(Boolean) && room.played);
  if (ready) room.played = true;
  for (const player of room.seats) event(player,'roster',{ ready,reconnecting });
}

function markDisconnected(player) {
  if (player.disconnected) return;
  player.disconnected = true;
  clearTimeout(player.expiry);
  player.expiry = setTimeout(() => remove(player),reconnectGrace).unref();
  roster(player.room);
}

function refreshPresence(player) {
  player.lastSeen = Date.now();
  if (player.disconnected && player.stream && !player.stream.destroyed) {
    player.disconnected = false;
    clearTimeout(player.expiry);
    roster(player.room);
  }
}

function remove(player) {
  const { room, seat } = player;
  if (room.seats[seat] !== player) return;
  if (seat === 0) {
    rooms.delete(room.code);
    event(room.seats[1],'closed',null);
  }
  const leaving = seat === 0 ? room.seats.slice() : [player];
  for (const member of leaving) {
    if (!member) continue;
    room.seats[member.seat] = null;
    players.delete(member.token);
    clearTimeout(member.expiry);
    const stream = member.stream;
    member.stream = null;
    stream?.end();
  }
  if (seat === 1) roster(room);
}

function readBody(request,response,limit,callback) {
  let length = 0;
  const chunks = [];
  if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')) {
    request.resume();
    return json(response,415,{ error: 'type' });
  }
  request.on('data',chunk => {
    length += chunk.length;
    if (length <= limit) chunks.push(chunk);
    else if (!response.writableEnded) json(response,413,{ error: 'size' });
  });
  request.on('end',() => {
    if (response.writableEnded) return;
    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    if (!data || typeof data !== 'object' || Array.isArray(data)) return json(response,400,{ error: 'body' });
    callback(data);
  });
}

function createRoom() {
  let code;
  do {
    code = Array.from({length: 6},() => alphabet[randomInt(alphabet.length)]).join('');
  } while (rooms.has(code));
  const room = { code, seats: [null,null] };
  rooms.set(code,room);
  return room;
}

function joinRoom(response,{ code }) {
  if (typeof code !== 'string' || (code && !codePattern.test(code))) return json(response,400,{ error: 'code' });
  if (!code && rooms.size >= maxRooms) return json(response,503,{ error: 'capacity' });
  const room = code ? rooms.get(code) : createRoom();
  if (!room) return json(response,404,{ error: 'missing' });
  const seat = code ? 1 : 0;
  if (room.seats[seat]) return json(response,409,{ error: 'full' });
  const player = { room, seat, token: randomUUID(), stream: null };
  room.seats[seat] = player;
  players.set(player.token,player);
  player.expiry = setTimeout(() => remove(player),10000).unref();
  json(response,200,{ seat, token: player.token, roomCode: room.code });
}

function connectEvents(response,token) {
  const player = players.get(token);
  if (!player) {
    response.writeHead(204);
    response.end();
    return;
  }
  clearTimeout(player.expiry);
  player.stream?.end();
  player.stream = response;
  player.disconnected = false;
  player.lastSeen = Date.now();
  response.writeHead(200,{
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive'
  });
  response.write('retry: 700\n\n');
  roster(player.room);
  response.on('close',() => {
    if (player.stream !== response) return;
    player.stream = null;
    markDisconnected(player);
  });
}

function validFrame(data) {
  if (!data || !['selection','game'].includes(data.screen) ||
      !Array.isArray(data.selection) || data.selection.length !== 2 ||
      !data.selection.every(type => Number.isInteger(type) && type >= 0 && type < 9) ||
      !Array.isArray(data.selectionReady) || data.selectionReady.length !== 2 ||
      !data.selectionReady.every(ready => typeof ready === 'boolean')) return false;
  return data.screen === 'selection' ||
    (Array.isArray(data.tanks) && data.tanks.length === 2 &&
     data.tanks.every(tank => Number.isFinite(tank?.x) && Number.isFinite(tank?.y)) &&
     Array.isArray(data.scores) && data.scores.length === 3 &&
     Number.isFinite(data.supplyTimer) && typeof data.gameOver === 'boolean' &&
     data.visuals && typeof data.visuals === 'object' && !Array.isArray(data.visuals) &&
     Object.entries(data.visuals).every(([key,list]) =>
       ['obstacles','bullets','missiles','missileTrails','missileBlasts','hitEffects','rearSmoke',
        'smokeScreens','debris','muzzleFlashes','trackMarks'].includes(key) && Array.isArray(list)));
}

function relay(response,{ token,kind,data }) {
  const player = players.get(token);
  if (!player) return json(response,403,{ error: 'seat' });
  const peer = player.room.seats[1-player.seat];
  if (kind === 'leave') remove(player);
  else if (kind === 'pulse') refreshPresence(player);
  else if (kind === 'frame' && player.seat === 0 && validFrame(data)) {
    player.room.inGame = data.screen === 'game' && !data.gameOver;
    event(peer,'frame',data);
  }
  else if (kind === 'input' && player.seat === 1 && Number.isInteger(data?.action) &&
      data.action >= 0 && data.action <= 6 && typeof data.down === 'boolean') event(peer,'input',data);
  else if (kind === 'aim-point' && player.seat === 1 && Number.isInteger(data?.x) && Number.isInteger(data?.y) &&
      data.x >= 0 && data.x <= 900 && data.y >= 0 && data.y <= 560) {
    const sensitivity = data.sensitivity ?? 100;
    if (!Number.isInteger(sensitivity) || sensitivity < 50 || sensitivity > 150) {
      return json(response,400,{ error: 'message' });
    }
    event(peer,'aim-point',{ x: data.x, y: data.y, sensitivity });
  }
  else if (kind === 'release' && player.seat === 1) event(peer,'release',null);
  else if (kind === 'rematch' && player.seat === 1) event(peer,'rematch',null);
  else return json(response,400,{ error: 'message' });
  json(response,200,{ ok: true });
}

const server = http.createServer((request,response) => {
  const route = new URL(request.url,'http://localhost');
  const pathname = route.pathname;
  if (request.method === 'GET' && pathname === '/healthz') return json(response,200,{ ok: true });
  if (request.method === 'GET' && files.has(pathname)) {
    const { type, body } = files.get(pathname);
    response.writeHead(200,{
      'Content-Type': type+'; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer'
    });
    return response.end(body);
  }
  if (!['/api/join','/api/relay','/api/events','/api/bandwidth'].includes(pathname)) return json(response,404,{ error: 'not-found' });
  if (!allowOrigin(request,response)) return json(response,403,{ error: 'origin' });
  if (request.method === 'OPTIONS') {
    response.writeHead(204,{
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600'
    });
    return response.end();
  }
  if (request.method === 'POST' && pathname === '/api/join') {
    return readBody(request,response,1024,body => joinRoom(response,body));
  }
  if (request.method === 'POST' && pathname === '/api/relay') {
    return readBody(request,response,512*1024,body => relay(response,body));
  }
  if (request.method === 'GET' && pathname === '/api/events') {
    return connectEvents(response,route.searchParams.get('token'));
  }
  if (request.method === 'GET' && pathname === '/api/bandwidth') {
    return bandwidthStatus().then(status => json(response,200,status));
  }
  json(response,405,{ error: 'method' });
});

setInterval(() => {
  for (const player of players.values()) player.stream?.write(': keepalive\n\n');
},10000).unref();
setInterval(() => {
  const now = Date.now();
  for (const player of players.values()) {
    if (player.room.inGame && player.stream && now-player.lastSeen >= presenceTimeout) markDisconnected(player);
  }
},1000).unref();
server.listen(port,'0.0.0.0',() => console.log('Toy game HTTP backend listening on ' + port));
