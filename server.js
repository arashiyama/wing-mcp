#!/usr/bin/env node
// MCP server for a Behringer WING console. Talks OSC over UDP (port 2223) and
// speaks MCP over stdio. No dependencies.
//
// Environment:
//   WING_HOST      console IP address; found by broadcast when not set
//   WING_WRITE     set to 1 to allow changes for as long as the server runs
//   WING_READONLY  set to 1 to force read-only whatever else is set
//
//   WING_WRITE_MINUTES  how long ~/.wing-write stays valid; default 60
//
// The server is read-only unless WING_WRITE=1 or the file ~/.wing-write exists
// and was created or touched within the last hour. The file is checked on every
// write, so creating or deleting it switches modes without a restart.
// Every write, test note and refused attempt is appended to ~/.wing-audit.log.
const dgram = require("dgram");
const os = require("os");
const readline = require("readline");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const OSC_PORT = 2223, DISCOVERY_PORT = 2222;
const WRITE_FILE = path.join(os.homedir(), ".wing-write");
const AUDIT_FILE = path.join(os.homedir(), ".wing-audit.log");
const WRITE_MINUTES = Number(process.env.WING_WRITE_MINUTES) > 0 ? Number(process.env.WING_WRITE_MINUTES) : 60;
const FORCED_READONLY = process.env.WING_READONLY === "1";
function writeState() {
  if (FORCED_READONLY) return { on: false, why: "forced" };
  if (process.env.WING_WRITE === "1") return { on: true };
  let st; try { st = fs.statSync(WRITE_FILE); } catch { return { on: false, why: "off" }; }
  const left = WRITE_MINUTES - (Date.now() - st.mtimeMs) / 60000;
  return left > 0 ? { on: true, minutes_left: Math.ceil(left) } : { on: false, why: "expired" };
}
// One JSON object per line. A log that cannot be written never blocks the console.
function audit(entry) {
  try { fs.appendFileSync(AUDIT_FILE, JSON.stringify({ time: new Date().toISOString(), ...entry }) + "\n"); } catch {}
}
// Logs a send once its outcome is known, so a failed send is not recorded as sent.
const logged = (entry, promise) => promise.then(r => { audit(entry); return r; }, e => { audit({ ...entry, error: e.message }); throw e; });
const HOW = "This is the user's switch: ask them, do not create or touch the file yourself.";
function needWrite(tool, detail) {
  const w = writeState();
  if (w.on) return;
  audit({ tool, ...detail, refused: w.why });
  throw new Error(w.why === "forced" ? "This server is read-only (WING_READONLY=1)."
    : w.why === "expired" ? `Write access has expired (it lasts ${WRITE_MINUTES} minutes). The user renews it with: touch ~/.wing-write. ${HOW}`
    : `This server is read-only. To allow changes to the console and test notes for ${WRITE_MINUTES} minutes, the user runs: touch ~/.wing-write (and deletes the file to go back to read-only sooner). ${HOW}`);
}
let host = process.env.WING_HOST || null;
let consoleInfo = null;

// ---------- OSC ----------
const pad = b => Buffer.concat([b, Buffer.alloc(4 - (b.length % 4))]);
const oscStr = s => pad(Buffer.from(s, "utf8"));
function encode(addr, value) {
  if (value === undefined) return oscStr(addr);
  return Buffer.concat([oscStr(addr), oscStr(",s"), oscStr(String(value))]);
}
function encodeInt(addr, n) {
  const b = Buffer.alloc(4); b.writeInt32BE(n);
  return Buffer.concat([oscStr(addr), oscStr(",i"), b]);
}
function decode(m) {
  let o = 0;
  const str = () => { const e = m.indexOf(0, o); const s = m.toString("utf8", o, e); o = (e + 4) & ~3; return s; };
  const addr = str();
  if (o >= m.length) return { addr, tags: "", args: [] };
  const tags = str().slice(1), args = [];
  for (const t of tags) {
    if (t === "s") args.push(str());
    else if (t === "i") { args.push(m.readInt32BE(o)); o += 4; }
    else if (t === "f") { args.push(m.readFloatBE(o)); o += 4; }
    else if (t === "b") { const n = m.readInt32BE(o); o += 4 + ((n + 3) & ~3); args.push(null); }
    else throw new Error("unsupported OSC type " + t);
  }
  return { addr, tags, args };
}

const sock = dgram.createSocket("udp4");
const pending = new Map(); // address -> [resolve, ...]
sock.on("message", m => {
  let msg; try { msg = decode(m); } catch { return; }
  const waiters = pending.get(msg.addr);
  if (waiters) { pending.delete(msg.addr); waiters.forEach(w => w(msg)); }
});
sock.on("error", () => {});
const bound = new Promise(r => sock.bind(() => { sock.setBroadcast(true); r(); }));

function discover() {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket("udp4");
    const done = (fn, v) => { clearTimeout(t); try { s.close(); } catch {} fn(v); };
    const t = setTimeout(() => done(reject, new Error("No WING answered on the local network. Set WING_HOST to its IP address.")), 2000);
    s.on("message", m => {
      const p = m.toString().split(",");
      if (p[0] === "WING" && p[1]) done(resolve, p[1]);
    });
    s.bind(() => {
      s.setBroadcast(true);
      const targets = new Set(["255.255.255.255"]);
      for (const list of Object.values(os.networkInterfaces()))
        for (const a of list || [])
          if (a.family === "IPv4" && !a.internal) {
            const ip = a.address.split(".").map(Number), mask = a.netmask.split(".").map(Number);
            targets.add(ip.map((x, i) => (x | (~mask[i] & 255))).join("."));
          }
      for (const b of targets) s.send("WING?", DISCOVERY_PORT, b, () => {});
    });
  });
}

async function ready() {
  await bound;
  if (!host) host = await discover();
}

// Sends one OSC message and waits for the reply to `replyAddr`.
async function ask(addr, value, replyAddr = addr, tries = 3, wait = 350) {
  await ready();
  for (let i = 0; i < tries; i++) {
    const got = await new Promise(resolve => {
      const list = pending.get(replyAddr) || [];
      const timer = setTimeout(() => {
        const l = pending.get(replyAddr);
        if (l) { const k = l.indexOf(fn); if (k >= 0) l.splice(k, 1); if (!l.length) pending.delete(replyAddr); }
        resolve(null);
      }, wait);
      const fn = msg => { clearTimeout(timer); resolve(msg); };
      list.push(fn); pending.set(replyAddr, list);
      sock.send(encode(addr, value), OSC_PORT, host, () => {});
    });
    if (got) return got;
  }
  return null;
}

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

// ---------- reading ----------
const clean = p => { p = String(p).trim().replace(/\/+$/, ""); return p.startsWith("/") ? p : "/" + p; };
const round = x => Math.round(x * 1000) / 1000;

// Returns {node: [children]} for a branch, {value, text} for a parameter, or {error}.
async function read(path) {
  path = path === "/" ? "/" : clean(path);
  const r = await ask(path, undefined, path, path === "/" ? 3 : 2);
  if (!r) return { error: "no reply (the path may not exist)" };
  const { tags, args } = r;
  if (tags.length === 3 && tags[0] === "s" && tags[1] === "f")
  {
    // Integers arrive as a zero-based index plus the text the console shows; prefer what the console shows.
    if (tags[2] === "f") return { value: round(args[2]), text: args[0] };
    const shown = args[0].trim();
    return { value: shown !== "" && !isNaN(shown) ? Number(shown) : shown, index: args[2] };
  }
  if (tags.length > 1 && /^s+$/.test(tags)) return { node: args };
  if (tags === "s") {
    // One string: either a text parameter or a branch with a single child.
    if (/^[\w$]+$/.test(args[0]) && await ask(`${path}/${args[0]}`, undefined, `${path}/${args[0]}`, 1, 200)) return { node: args };
    return { value: args[0] };
  }
  return { value: args.length === 1 ? args[0] : args };
}
const val = async path => { const r = await read(path); return "error" in r ? null : "node" in r ? undefined : r.value; };

async function tree(path, depth, budget) {
  const r = await read(path);
  if (!("node" in r)) return "error" in r ? { $error: r.error } : r.value;
  if (depth <= 0) return { $children: r.node };
  const kids = await pool(r.node, 8, async k => {
    if (budget.left-- <= 0) return "(not read: size limit reached)";
    return tree(path === "/" ? "/" + k : `${path}/${k}`, depth - 1, budget);
  });
  return Object.fromEntries(r.node.map((k, i) => [k, kids[i]]));
}

const STRIPS = { ch: 40, aux: 8, bus: 16, main: 4, mtx: 8, dca: 16 };
const OUT_GROUPS = ["LCL", "AUX", "A", "B", "C", "SC", "USB", "CRD", "MOD", "REC", "AES"];

async function strips(kind, from, to) {
  const max = STRIPS[kind];
  if (!max) throw new Error("kind must be one of " + Object.keys(STRIPS).join(", "));
  from = Math.max(1, from || 1); to = Math.min(max, to || max);
  const ids = []; for (let i = from; i <= to; i++) ids.push(i);
  const hasInput = kind === "ch" || kind === "aux", hasMains = kind === "ch" || kind === "aux" || kind === "bus";
  return pool(ids, 6, async i => {
    const b = `/${kind}/${i}`;
    // A strip with no name of its own shows the name of its source ($name).
    const row = { strip: `${kind} ${i}`, name: (await val(`${b}/name`)) || (await val(`${b}/$name`)) || "", mute: !!(await val(`${b}/mute`)), fader_db: await val(`${b}/fdr`) };
    if (hasInput) row.source = `${await val(`${b}/in/conn/grp`)} ${await val(`${b}/in/conn/in`)}`;
    if (hasMains) {
      const on = await pool([1, 2, 3, 4], 4, m => val(`${b}/main/${m}/on`));
      row.mains = [1, 2, 3, 4].filter((m, k) => on[k]).join(",") || "none";
    }
    return row;
  });
}

async function outputs(group) {
  group = String(group || "USB").toUpperCase();
  if (!OUT_GROUPS.includes(group)) throw new Error("group must be one of " + OUT_GROUPS.join(", "));
  const r = await read(`/io/out/${group}`);
  if (!("node" in r)) throw new Error(`could not read /io/out/${group}`);
  return pool(r.node, 8, async n => ({
    output: `${group} ${n}`,
    source: `${await val(`/io/out/${group}/${n}/grp`)} ${await val(`/io/out/${group}/${n}/in`)}`,
  }));
}

async function info() {
  if (!consoleInfo) {
    const r = await ask("/?", undefined, "/*");
    if (!r) throw new Error(`The WING at ${host} did not answer.`);
    const p = r.args[0].split(",");
    consoleInfo = { ip: p[1], name: p[2], model: p[3], serial: p[4], firmware: p[5] };
  }
  const w = writeState();
  return { ...consoleInfo, read_only: !w.on, ...(w.minutes_left ? { write_minutes_left: w.minutes_left } : {}) };
}

// ---------- AES50 stagebox links ----------
const AES_PORTS = ["A", "B", "C"];
async function aes50(a) {
  const clear = (a.clear || []).map(p => String(p).toUpperCase());
  for (const p of clear) if (!AES_PORTS.includes(p)) throw new Error("clear takes port letters A, B or C");
  if (clear.length) needWrite("wing_aes50", { clear });
  const snapshot = () => pool(AES_PORTS, 3, async p => ({
    port: p,
    device: (await val(`/$stat/${p}/dev`)) || "none",
    status: await val(`/$stat/${p}/stat`),
    corrected_errors: await val(`/$stat/${p}/errorsc`),
    uncorrected_errors: await val(`/$stat/${p}/errorsu`),
    preamp_remote: (await val(`/$stat/rmt_${p.toLowerCase()}`)) || "none",
  }));
  if (!clear.length) return { ports: await snapshot(), clock_locked: !!(await val("/$stat/lock")) };
  const before = await snapshot();
  await ready();
  // The clear control lives in the status section, which wing_set refuses to touch.
  for (const p of clear) await new Promise(r => sock.send(encodeInt(`/$stat/${p}/clrerr`, 1), OSC_PORT, host, r));
  await new Promise(r => setTimeout(r, 300));
  audit({ tool: "wing_aes50", cleared: clear });
  return { cleared: clear, before: before.filter(x => clear.includes(x.port)), ports: await snapshot() };
}

// ---------- levels (macOS only) ----------
// The console's OSC interface carries no meters, so levels are measured on what the WING
// sends this Mac over USB. meter.swift is compiled on first use.

const exec = (cmd, args, timeout) => new Promise((resolve, reject) =>
  execFile(cmd, args, { timeout }, (err, stdout, stderr) => err && !stdout ? reject(new Error((stderr || err.message).trim().split("\n").pop())) : resolve(stdout)));
// Runs one of the Swift helpers (meter, pitch, midi), compiling it first if needed, and parses its JSON.
async function helper(name, args, timeout = 20000) {
  if (process.platform !== "darwin") throw new Error("This tool needs macOS.");
  const src = path.join(__dirname, name + ".swift"), bin = path.join(__dirname, "bin", "wing-" + name);
  if (!fs.existsSync(bin) || fs.statSync(bin).mtimeMs < fs.statSync(src).mtimeMs) {
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    await exec("swiftc", ["-O", src, "-o", bin], 180000).catch(e => { throw new Error(`Could not build the ${name} helper (needs the Xcode command-line tools): ` + e.message); });
  }
  const r = JSON.parse(await exec(bin, args.map(String), timeout), (k, v) => typeof v === "number" ? Math.round(v * 1000) / 1000 : v);
  if (r.error) throw new Error(r.error + (r.destinations ? " Destinations: " + r.destinations.join(", ") : "") + (r.sources ? " Sources: " + r.sources.join(", ") : ""));
  return r;
}
async function levels(a) {
  const seconds = Math.min(10, Math.max(0.2, a.seconds || 2));
  const r = await helper("meter", [a.device || "WING", seconds]);
  let rows = r.levels;
  if (a.inputs && a.inputs.length) {
    const have = new Map(rows.map(x => [x.input, x]));
    rows = a.inputs.map(i => have.get(i) || { input: i, peak_dbfs: null, note: i > r.channels ? "no such input" : "digital silence" });
  }
  const out = { device: r.device, input_channels: r.channels, seconds: r.seconds, levels: rows };
  if (!a.inputs || !a.inputs.length) out.silent_inputs = r.channels - r.levels.length;
  if (!r.levels.length) out.note = "Every input is digital silence. Either nothing is routed to USB on the console, or macOS has refused this program microphone access (System Settings > Privacy & Security > Microphone).";
  return out;
}

// ---------- MIDI over the network (RTP-MIDI, as spoken by iConnectivity routers and macOS) ----------
const dns = require("dns");
const sleep = ms => new Promise(r => setTimeout(r, ms));
function browse(seconds) {
  // dns-sd never exits by itself, so run it for a fixed time and read what it printed.
  return new Promise(resolve => {
    const p = execFile("dns-sd", ["-B", "_apple-midi._udp", "local."], () => {});
    let text = ""; p.stdout.on("data", d => text += d);
    setTimeout(() => { p.kill(); resolve([...new Set(text.split("\n").filter(l => / Add /.test(l)).map(l => l.split("_apple-midi._udp.")[1]?.trim()).filter(Boolean))]); }, seconds * 1000);
  });
}
function locate(name) {
  return new Promise(resolve => {
    const p = execFile("dns-sd", ["-L", name, "_apple-midi._udp", "local."], () => {});
    let text = ""; p.stdout.on("data", d => text += d);
    setTimeout(() => { p.kill(); const m = text.match(/can be reached at (.+?):(\d+)/); resolve(m ? { host: m[1].replace(/\\032/g, " ").replace(/\.$/, ""), port: +m[2] } : null); }, 1500);
  });
}
async function rtpSessions() {
  const names = await browse(2.5);
  const found = await pool(names, 12, async name => {
    const at = await locate(name);
    if (!at) return { name, error: "could not be located" };
    const address = await new Promise(r => dns.lookup(at.host, { family: 4 }, (e, a) => r(e ? null : a)));
    return { name, host: at.host, address, port: at.port };
  });
  return found.sort((a, b) => (a.host || "").localeCompare(b.host || "") || (a.port || 0) - (b.port || 0));
}
// Joins one session, runs fn(send) and leaves again. Returns what the far end sent meanwhile.
async function rtpJoin(hostName, port, fn, listenMs = 0) {
  const ctl = dgram.createSocket("udp4"), dat = dgram.createSocket("udp4");
  const ssrc = (Math.random() * 0xffffffff) >>> 0, token = (Math.random() * 0xffffffff) >>> 0;
  const now = () => process.hrtime.bigint() / 100000n;
  const cmd = c => { const b = Buffer.alloc(16); b.writeUInt16BE(0xffff, 0); b.write(c, 2); b.writeUInt32BE(2, 4); b.writeUInt32BE(token, 8); b.writeUInt32BE(ssrc, 12); return b; };
  const invite = Buffer.concat([cmd("IN"), Buffer.from("wing-mcp\0")]);
  const sync = (count, t1, t2) => { const b = Buffer.alloc(36); b.writeUInt16BE(0xffff, 0); b.write("CK", 2); b.writeUInt32BE(ssrc, 4); b[8] = count; b.writeBigUInt64BE(t1, 12); b.writeBigUInt64BE(t2, 20); b.writeBigUInt64BE(count === 2 ? now() : 0n, 28); return b; };
  let okC = false, okD = false, refused = false, seq = 1; const heard = [];
  const onMsg = isCtl => m => {
    if (m.length >= 4 && m.readUInt16BE(0) === 0xffff) {
      const c = m.toString("ascii", 2, 4);
      if (c === "OK") { if (isCtl) { okC = true; dat.send(invite, port + 1, hostName); } else { okD = true; dat.send(sync(0, now(), 0n), port + 1, hostName); } }
      else if (c === "NO") refused = true;
      else if (c === "CK" && m.length >= 36) { if (m[8] === 1) dat.send(sync(2, m.readBigUInt64BE(12), m.readBigUInt64BE(20)), port + 1, hostName); else if (m[8] === 0) (isCtl ? ctl : dat).send(sync(1, m.readBigUInt64BE(12), now()), isCtl ? port : port + 1, hostName); }
      return;
    }
    if ((m[0] & 0xc0) === 0x80 && m.length > 13) { let o = 12, len = m[o] & 0x0f; if (m[o] & 0x80) { len = ((m[o] & 0x0f) << 8) | m[o + 1]; o++; } o++; if (heard.length < 40) heard.push(m.subarray(o, o + len).toString("hex").replace(/(..)(?=.)/g, "$1 ").toUpperCase()); }
  };
  ctl.on("message", onMsg(true)); dat.on("message", onMsg(false)); ctl.on("error", () => {}); dat.on("error", () => {});
  const send = bytes => { const h = Buffer.alloc(12); h[0] = 0x80; h[1] = 0x61; h.writeUInt16BE(seq++ & 0xffff, 2); h.writeUInt32BE(Number(now() & 0xffffffffn), 4); h.writeUInt32BE(ssrc, 8); dat.send(Buffer.concat([h, Buffer.from([bytes.length]), Buffer.from(bytes)]), port + 1, hostName); };
  try {
    await new Promise((res, rej) => { ctl.once("error", rej); ctl.bind(0, res); });
    await new Promise((res, rej) => { dat.once("error", rej); dat.bind(ctl.address().port + 1, res); });
    ctl.send(invite, port, hostName);
    for (let i = 0; i < 20 && !okD && !refused; i++) await sleep(50);
    if (!okD) throw new Error(refused ? "The session refused the connection." : `No RTP-MIDI session answered at ${hostName}:${port}.`);
    const result = fn ? await fn(send) : {};
    if (listenMs) await sleep(listenMs);
    ctl.send(cmd("BY"), port, hostName); await sleep(80);
    return { ...result, heard_from_session: heard };
  } finally { try { ctl.close(); } catch {} try { dat.close(); } catch {} }
}
function checkNote(a) {
  const note = a.note ?? 60, velocity = a.velocity ?? 80, ms = Math.min(10000, Math.max(20, a.milliseconds ?? 500));
  if (!(note >= 0 && note <= 127) || !(velocity >= 1 && velocity <= 127)) throw new Error("note must be 0-127 and velocity 1-127");
  const chs = a.channel === undefined || a.channel === "all" ? [...Array(16).keys()] : [Number(a.channel) - 1];
  if (chs.some(c => !(c >= 0 && c <= 15))) throw new Error("channel must be 1-16 or \"all\"");
  return { note, velocity, ms, chs };
}
async function rtpSend(a) {
  if (a.action === "listen") return rtpJoin(a.host, a.port, null, Math.min(15, Math.max(0.5, a.seconds || 3)) * 1000);
  if (a.action === "panic") return logged({ tool: "rtpmidi_send", action: "panic", host: a.host, port: a.port }, rtpJoin(a.host, a.port, async send => {
    for (let ch = 0; ch < 16; ch++) { send([0xb0 | ch, 123, 0]); await sleep(3); send([0xb0 | ch, 64, 0]); await sleep(3); send([0xe0 | ch, 0, 0x40]); await sleep(3); }
    return { sent: "all-notes-off, sustain off and pitch-bend centre on all 16 channels" };
  }, 300));
  if (a.action === "note") {
    needWrite("rtpmidi_send", { action: "note", host: a.host, port: a.port });
    const { note, velocity, ms, chs } = checkNote(a);
    return logged({ tool: "rtpmidi_send", action: "note", host: a.host, port: a.port, channel: chs.length === 16 ? "all" : chs[0] + 1, note, velocity }, rtpJoin(a.host, a.port, async send => {
      for (const ch of chs) { send([0x90 | ch, note, velocity]); await sleep(2); }
      await sleep(ms);
      for (const ch of chs) { send([0x80 | ch, note, 0]); await sleep(2); }
      return { sent: `note ${note} at velocity ${velocity} for ${ms} ms on channel ${chs.length === 16 ? "1-16" : chs[0] + 1}` };
    }, 200));
  }
  throw new Error("action must be panic, note or listen");
}
async function midiSend(a) {
  if (a.action === "panic") return logged({ tool: "midi_send", action: "panic", destination: a.destination }, helper("midi", ["panic", a.destination]));
  if (a.action === "note") {
    needWrite("midi_send", { action: "note", destination: a.destination });
    const { note, velocity, ms, chs } = checkNote({ ...a, channel: a.channel ?? 1 });
    if (chs.length !== 1) throw new Error("give one channel, 1-16");
    return logged({ tool: "midi_send", action: "note", destination: a.destination, channel: chs[0] + 1, note, velocity },
      helper("midi", ["note", a.destination, chs[0] + 1, note, velocity, ms], ms + 15000));
  }
  throw new Error("action must be panic or note");
}

// ---------- writing ----------
async function setMany(changes) {
  needWrite("wing_set", { paths: changes.map(c => c.path) });
  const out = [];
  for (const c of changes) {
    const path = clean(c.path);
    if (path.split("/").some(s => s.startsWith("$"))) { out.push({ path, error: "status values (names starting with $) cannot be set" }); continue; }
    const before = await read(path);
    if ("error" in before) { out.push({ path, error: before.error }); continue; }
    if ("node" in before) { out.push({ path, error: "this is a branch, not a parameter; children: " + before.node.join(", ") }); continue; }
    await ready();
    await new Promise(r => sock.send(encode(path, c.value), OSC_PORT, host, r));
    await new Promise(r => setTimeout(r, 60));
    const after = await read(path);
    out.push({ path, before: before.value, requested: c.value, now: "error" in after ? "(could not read back)" : after.value });
  }
  for (const o of out) audit({ tool: "wing_set", ...o });
  return out;
}

// ---------- MCP ----------
const TOOLS = [
  { name: "wing_info", description: "Identify the WING console this server is connected to: name, model, IP address, firmware.",
    inputSchema: { type: "object", properties: {} }, run: () => info() },
  { name: "wing_get", description: "Read one or more WING parameters or branches by OSC path, e.g. /ch/1/fdr, /main/1/mute, /io/out/USB/1/grp. A branch returns the names of its children; a parameter returns its value. Start at / to explore.",
    inputSchema: { type: "object", properties: { paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 200 } }, required: ["paths"] },
    run: async a => Object.fromEntries(await pool(a.paths, 8, async p => [p, await read(p)])) },
  { name: "wing_tree", description: "Read a whole branch of the WING's settings as nested JSON, e.g. /ch/1/eq or /io/out/USB. Keep depth small on big branches; reads stop after 600 values.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, depth: { type: "integer", minimum: 1, maximum: 6, default: 2 } }, required: ["path"] },
    run: a => tree(a.path === "/" ? "/" : clean(a.path), a.depth || 2, { left: 600 }) },
  { name: "wing_strips", description: "Summarise mixer strips: name, mute, fader level in dB, input source (channels and aux) and which of the four mains each feeds. kind is ch (1-40), aux (1-8), bus (1-16), main (1-4), mtx (1-8) or dca (1-16).",
    inputSchema: { type: "object", properties: { kind: { type: "string", enum: Object.keys(STRIPS) }, from: { type: "integer" }, to: { type: "integer" } }, required: ["kind"] },
    run: a => strips(a.kind, a.from, a.to) },
  { name: "wing_outputs", description: "Show what is routed to each output of a group. group is USB (to the computer), LCL (local XLR), AUX, A/B/C (AES50), SC, CRD, MOD, REC or AES. Each row gives the source group and number.",
    inputSchema: { type: "object", properties: { group: { type: "string", enum: OUT_GROUPS, default: "USB" } } },
    run: a => outputs(a.group) },
  { name: "wing_pitch", description: "Analyse the pitch of what arrives at this Mac on one of the WING's USB inputs: peak level plus the strongest frequencies, each with its nearest musical note and how many cents off it is. Use it to identify a stuck tone, hum or whine, or to check an oscillator's tuning. An evenly spaced series of frequencies is one pitched sound and its overtones. macOS only.",
    inputSchema: { type: "object", properties: { input: { type: "integer", minimum: 1, maximum: 48 }, seconds: { type: "number", minimum: 1.5, maximum: 10, default: 2 }, device: { type: "string", default: "WING" } }, required: ["input"] },
    run: a => helper("pitch", [a.device || "WING", a.input, a.seconds || 2]) },
  { name: "midi_ports", description: "List the MIDI sources and destinations this Mac can see (USB devices, virtual ports and network sessions). Names from here are what midi_listen and midi_send take. macOS only.",
    inputSchema: { type: "object", properties: {} }, run: () => helper("midi", ["ports"]) },
  { name: "midi_listen", description: "Listen to MIDI arriving at this Mac for a few seconds and summarise it: a count of each kind of message per source, plus the first messages as raw hex (clock and active-sensing are counted but not listed). Use it to find a device sending stray notes, controllers or junk data. It only hears what reaches the Mac, not traffic a hardware MIDI router passes between other devices. macOS only.",
    inputSchema: { type: "object", properties: { seconds: { type: "number", minimum: 0.5, maximum: 30, default: 5 }, source: { type: "string", description: "Exact source name from midi_ports; omit to listen to all." } } },
    run: a => helper("midi", ["listen", a.seconds || 5, ...(a.source ? [a.source] : [])], 45000) },
  { name: "midi_send", description: "Send MIDI from this Mac to one destination from midi_ports. action panic sends all-notes-off, sustain off and pitch-bend centre on all 16 channels, to silence stuck notes. action note plays one test note (default middle C, velocity 80, half a second) on one channel; it makes real sound on whatever instrument is listening, so tell the user first. macOS only.",
    inputSchema: { type: "object", properties: { destination: { type: "string" }, action: { type: "string", enum: ["panic", "note"] }, channel: { type: "integer", minimum: 1, maximum: 16 }, note: { type: "integer", minimum: 0, maximum: 127 }, velocity: { type: "integer", minimum: 1, maximum: 127 }, milliseconds: { type: "integer", minimum: 20, maximum: 10000 } }, required: ["destination", "action"] },
    run: a => midiSend(a) },
  { name: "rtpmidi_sessions", description: "Find network MIDI (RTP-MIDI) sessions advertised on the local network, such as the ports of an iConnectivity mioXL or another Mac, with the address and port of each. Use the address and port with rtpmidi_send. macOS only.",
    inputSchema: { type: "object", properties: {} }, run: () => rtpSessions() },
  { name: "rtpmidi_send", description: "Join one network MIDI session directly (address and port from rtpmidi_sessions), act, and leave. This reaches instruments behind a hardware MIDI router that this Mac's own MIDI ports do not reach. action panic sends all-notes-off, sustain off and pitch-bend centre on all channels. action note plays one test note on one channel or on \"all\"; it makes real sound on any instrument routed from that session, so tell the user first. action listen sends nothing and reports what the session sends back. Pair note with wing_levels to map which session and channel drives which instrument.",
    inputSchema: { type: "object", properties: { host: { type: "string" }, port: { type: "integer" }, action: { type: "string", enum: ["panic", "note", "listen"] }, channel: { type: ["integer", "string"] }, note: { type: "integer", minimum: 0, maximum: 127 }, velocity: { type: "integer", minimum: 1, maximum: 127 }, milliseconds: { type: "integer", minimum: 20, maximum: 10000 }, seconds: { type: "number" } }, required: ["host", "port", "action"] },
    run: a => rtpSend(a) },
  { name: "wing_aes50", description: "Show the health of the three AES50 stagebox links (ports A, B, C): connected device, link status, and the corrected and uncorrected error counts. Corrected errors were repaired and are inaudible; uncorrected errors are lost audio (clicks or dropouts) and usually mean a bad or unshielded cable. A few errors logged at plug-in are normal; counts that keep rising are not. Pass clear with port letters to reset those ports' counters, which changes nothing else on the console.",
    inputSchema: { type: "object", properties: { clear: { type: "array", items: { type: "string", enum: ["A", "B", "C"] } } } },
    run: a => aes50(a) },
  { name: "wing_levels", description: "Measure the audio level actually arriving at this Mac on the WING's USB inputs (the console's USB outputs 1-48), in dBFS, over a short listening window. Use it to check whether a source is reaching the computer. Inputs at exact digital silence have nothing routed to them; around -60 dBFS or lower is idle noise. Give inputs to report specific channels, otherwise every non-silent input is listed. macOS only.",
    inputSchema: { type: "object", properties: { seconds: { type: "number", minimum: 0.2, maximum: 10, default: 2 }, inputs: { type: "array", items: { type: "integer", minimum: 1, maximum: 48 } }, device: { type: "string", default: "WING" } } },
    run: a => levels(a) },
  { name: "wing_set", description: "Change WING parameters. This acts on the live console immediately and can change what people hear: faders, mutes and routing take effect at once. Each change is a path and a value written as the console displays it (fader in dB such as -10, mute 0 or 1, names as text, routing group names such as USB or MAIN). Returns the value before and after each change.",
    inputSchema: { type: "object", properties: { changes: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", properties: { path: { type: "string" }, value: { type: ["string", "number"] } }, required: ["path", "value"] } } }, required: ["changes"] },
    run: a => setMany(a.changes) },
];

const send = o => process.stdout.write(JSON.stringify(o) + "\n");
async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notification
  const ok = result => send({ jsonrpc: "2.0", id, result });
  if (method === "initialize")
    return ok({ protocolVersion: params?.protocolVersion || "2024-11-05", capabilities: { tools: {} },
      serverInfo: { name: "wing", version: "2.0.0" },
      instructions: "Controls a Behringer WING mixing console over the network. Read before you write: use wing_strips and wing_outputs for an overview, wing_get and wing_tree for detail. wing_set changes the live console at once; confirm with the user before changes that affect what is heard. wing_levels and wing_pitch measure audio arriving at this Mac; the midi_ and rtpmidi_ tools inspect and send MIDI, and their test notes make real sound, so say so before sending one."
        + " The server is read-only unless the user has enabled writes: wing_info reports read_only. When read-only, wing_set, clearing AES50 counters and test notes are refused; all-notes-off (panic) still works. Enabling writes is the user's decision, made by creating the file ~/.wing-write, and it expires after a while; never create, touch or delete that file yourself. Writes, test notes and refused attempts are logged to ~/.wing-audit.log." });
  if (method === "ping") return ok({});
  if (method === "tools/list") return ok({ tools: TOOLS.map(({ run, ...t }) => t) });
  if (method === "tools/call") {
    const tool = TOOLS.find(t => t.name === params?.name);
    if (!tool) return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown tool: " + params?.name } });
    try { return ok({ content: [{ type: "text", text: JSON.stringify(await tool.run(params.arguments || {}), null, 1) }] }); }
    catch (e) { return ok({ content: [{ type: "text", text: "Error: " + e.message }], isError: true }); }
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
}
let busy = 0, closed = false;
const maybeExit = () => { if (closed && !busy) process.exit(0); };
readline.createInterface({ input: process.stdin }).on("line", async line => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  busy++; try { await handle(msg); } finally { busy--; maybeExit(); }
}).on("close", () => { closed = true; maybeExit(); });
