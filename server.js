#!/usr/bin/env node
// MCP server for a Behringer WING console. Talks OSC over UDP (port 2223) and
// speaks MCP over stdio. No dependencies.
//
// Environment:
//   WING_HOST      console IP address; found by broadcast when not set
//   WING_READONLY  set to 1 to refuse every change
const dgram = require("dgram");
const os = require("os");
const readline = require("readline");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const OSC_PORT = 2223, DISCOVERY_PORT = 2222;
const READONLY = process.env.WING_READONLY === "1";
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
  return { ...consoleInfo, read_only: READONLY };
}

// ---------- AES50 stagebox links ----------
const AES_PORTS = ["A", "B", "C"];
async function aes50(a) {
  const clear = (a.clear || []).map(p => String(p).toUpperCase());
  for (const p of clear) if (!AES_PORTS.includes(p)) throw new Error("clear takes port letters A, B or C");
  if (clear.length && READONLY) throw new Error("This server was started read-only (WING_READONLY=1).");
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
  return { cleared: clear, before: before.filter(x => clear.includes(x.port)), ports: await snapshot() };
}

// ---------- levels (macOS only) ----------
// The console's OSC interface carries no meters, so levels are measured on what the WING
// sends this Mac over USB. meter.swift is compiled on first use.
const METER_SRC = path.join(__dirname, "meter.swift"), METER_BIN = path.join(__dirname, "bin", "wing-meter");
const exec = (cmd, args, timeout) => new Promise((resolve, reject) =>
  execFile(cmd, args, { timeout }, (err, stdout, stderr) => err && !stdout ? reject(new Error((stderr || err.message).trim().split("\n").pop())) : resolve(stdout)));
async function levels(a) {
  if (process.platform !== "darwin") throw new Error("Level metering needs macOS with the WING connected by USB.");
  const stale = !fs.existsSync(METER_BIN) || fs.statSync(METER_BIN).mtimeMs < fs.statSync(METER_SRC).mtimeMs;
  if (stale) {
    fs.mkdirSync(path.dirname(METER_BIN), { recursive: true });
    await exec("swiftc", ["-O", METER_SRC, "-o", METER_BIN], 120000).catch(e => { throw new Error("Could not build the meter (needs the Xcode command-line tools): " + e.message); });
  }
  const seconds = Math.min(10, Math.max(0.2, a.seconds || 2));
  const r = JSON.parse(await exec(METER_BIN, [a.device || "WING", String(seconds)], 20000));
  if (r.error) throw new Error(r.error);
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

// ---------- writing ----------
async function setMany(changes) {
  if (READONLY) throw new Error("This server was started read-only (WING_READONLY=1).");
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
      serverInfo: { name: "wing", version: "1.0.0" },
      instructions: "Controls a Behringer WING mixing console over the network. Read before you write: use wing_strips and wing_outputs for an overview, wing_get and wing_tree for detail. wing_set changes the live console at once; confirm with the user before changes that affect what is heard." });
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
