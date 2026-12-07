// boggo db: tunneli, istunto ja komennot valeportaalia ja valetunnelia vasten. Valetunneli noudattaa tunnelipalvelun sopimusta
// boggo-tunneli.v1 (lippu ensimmäisenä tekstikehyksenä, ok vasta kun TCP on auki, binäärikehykset, sulkukoodit), ja sen takana
// on "tietokanta", joka palauttaa saamansa tavut. CLI käyttää oikeaa Noden WebSocketia.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect as tcpConnect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { main } from "../src/cli.js";
import { openTunnel, tunnelUrlOk } from "../src/tunnel.js";

const TOKEN = `boggo_${"t".repeat(43)}`;
const SECRET = "S4lainen/&?=:@";
const CI = { BOGGO_TOKEN: TOKEN, CI: "true" };

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

// --- WebSocket-kehykset (RFC 6455), vain testin palvelinpuolelle ---------------------------------------------
function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}
const closeFrame = (code, reason) => {
  const b = Buffer.alloc(2 + Buffer.byteLength(reason));
  b.writeUInt16BE(code, 0);
  b.write(reason, 2);
  return frame(8, b);
};
function frames(onFrame) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      const mask = buf.subarray(off, off + maskLen);
      const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
      if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      buf = buf.subarray(off + maskLen + len);
      onFrame(opcode, payload);
    }
  };
}

// Valetunneli. verdict(lippu): null = hyväksy, [koodi, syy] = sulje. Kirjaa liput, aliprotokollat ja osoitteet.
async function fakeTunnel({ verdict = (l) => (l === "hyva-lippu" ? null : [4001, "lippu_ei_kelpaa"]) } = {}) {
  const open = new Set();
  const track = (s) => (open.add(s), s.on("close", () => open.delete(s)));
  const database = createTcpServer((s) => (track(s), s.pipe(s)));
  const dbPort = await listen(database);
  const seen = { tickets: [], protocols: [], urls: [], bytes: 0 };
  const http = createHttpServer((_req, res) => res.writeHead(426).end());
  http.on("upgrade", (req, socket) => {
    track(socket);
    seen.urls.push(req.url);
    seen.protocols.push(req.headers["sec-websocket-protocol"]);
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(
      ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "Sec-WebSocket-Protocol: boggo-tunneli.v1", "", ""].join("\r\n"),
    );
    let tcp = null;
    socket.on("error", () => {});
    socket.on("close", () => tcp?.destroy());
    socket.on(
      "data",
      frames((op, payload) => {
        if (op === 8) {
          tcp?.end();
          return socket.end(closeFrame(1000, ""));
        }
        if (op === 9) return socket.write(frame(10, payload));
        if (!tcp) {
          if (op !== 1) return socket.end(closeFrame(4400, "ensimmainen_viesti"));
          const { lippu } = JSON.parse(payload.toString());
          seen.tickets.push(lippu);
          const v = verdict(lippu);
          if (v) return socket.end(closeFrame(...v));
          tcp = tcpConnect(dbPort, "127.0.0.1", () =>
            socket.write(frame(1, Buffer.from(JSON.stringify({ ok: true, vanhenee: Math.floor(Date.now() / 1000) + 3600, toimeton_s: 900 })))),
          );
          tcp.on("data", (d) => {
            for (let i = 0; i < d.length; i += 65536) socket.write(frame(2, d.subarray(i, i + 65536)));
          });
          tcp.on("close", () => socket.end(closeFrame(1000, "tietokanta_sulki")));
          tcp.on("error", () => {});
          return;
        }
        if (op === 2) {
          seen.bytes += payload.length;
          tcp.write(payload);
        } else if (op === 1) socket.end(closeFrame(1003, "teksti"));
      }),
    );
  });
  const port = await listen(http);
  return {
    url: `ws://127.0.0.1:${port}/v1/yhdista`,
    seen,
    close() {
      for (const s of open) s.destroy();
      http.close();
      database.close();
    },
  };
}

// --- Valeportaali -------------------------------------------------------------------------------------------
const DBS = [
  { nimi: "kanta", vmid: 1042, tyyppi: "gobase", tila: "valmis", tunneloitava: true },
  { nimi: "pg", vmid: 1050, tyyppi: "postgresql", tila: "valmis", tunneloitava: true },
  { nimi: "wp", vmid: 1044, tyyppi: "wordpress", tila: "valmis", tunneloitava: false },
];

function dbPortal(tunnel, { list = DBS, session = {}, oldPortal = false } = {}) {
  const calls = [];
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const p = u.pathname;
    const org = init.headers?.["X-Cli-Organisaatio"];
    calls.push({ method: init.method, path: p, org, body: init.body });
    if (init.headers?.Authorization !== `Bearer ${TOKEN}`) return json(401, { error: "Kirjaudu ensin: boggo login", login: true });
    if (p === "/api/cli/mina")
      return json(200, { kayttaja: { sahkoposti: "don@example.com", nimi: "Don" }, organisaatio: org ?? "boggo", organisaatiot: [{ tunnus: "boggo", nimi: "Boggo Oy", rooli: "owner" }] });
    // Vanha portaali: reitti ei ole CLI-reittien listalla, joten portaalin oma kirjautumistarkistus vastaa.
    if (oldPortal && p.startsWith("/api/cli/tietokannat")) return json(401, { error: "Kirjaudu sisään." });
    if (p === "/api/cli/tietokannat" && init.method === "GET") return json(200, { organisaatio: org ?? "boggo", tietokannat: list });
    const m = /^\/api\/cli\/tietokannat\/(\d+)\/yhteys$/.exec(p);
    if (m && init.method === "POST")
      return json(201, { istunto: "istunto-1", lippu: "hyva-lippu", tunneli: tunnel.url, voimassa_s: 3600, tietokanta: "postgres", kayttaja: "boggo_cli_abc", salasana: SECRET, ...session });
    if (m && init.method === "DELETE") return new Response(null, { status: 204 });
    return json(404, { error: "ei löydy" });
  };
  return { fetch, calls };
}

function sink(onWrite) {
  let text = "";
  return {
    isTTY: false,
    write(s) {
      text += s;
      onWrite?.(text);
      return true;
    },
    get text() {
      return text;
    },
  };
}

async function run(argv, { portal, cwd, env = {}, signal, onErr }) {
  const stdout = sink();
  const stderr = sink(onErr);
  const stdin = new PassThrough();
  stdin.isTTY = false;
  stdin.end();
  const code = await main({
    argv,
    env: { BOGGO_LANG: "fi", BOGGO_URL: "https://portaali.test", BOGGO_NO_BROWSER: "1", ...CI, ...env },
    stdout,
    stderr,
    stdin,
    home: mkdtempSync(join(tmpdir(), "boggo-koti-")),
    cwd: cwd ?? mkdtempSync(join(tmpdir(), "boggo-kansio-")),
    fetch: portal.fetch,
    signal,
  });
  return { code, out: stdout.text, err: stderr.text };
}

// Lapsiprosessi: avaa yhteyden PGHOST:PGPORT, lähettää viestin heti (ennen tunnelin ok:ta) ja odottaa saman takaisin.
// Tarkistaa myös ympäristön. Paluukoodi 0 = kaikki kunnossa.
const CHILD = `
const net = require("node:net");
const e = process.env;
const fail = (n, m) => { console.error(m); process.exit(n); };
if (e.PGHOST !== "127.0.0.1" || !e.PGPORT) fail(2, "host/port");
if (e.PGUSER !== "boggo_cli_abc" || e.PGPASSWORD !== e.ODOTETTU || e.PGDATABASE !== "postgres") fail(3, "pg-muuttujat");
const url = new URL(e.DATABASE_URL);
if (decodeURIComponent(url.password) !== e.ODOTETTU || url.port !== e.PGPORT || url.hostname !== "127.0.0.1") fail(4, "DATABASE_URL");
if (process.argv.slice(1).join(" ") !== "migrate deploy --flag") fail(5, "argumentit: " + process.argv.slice(1).join(" "));
const msg = Buffer.from("SELECT 1; -- " + "x".repeat(200000));
const s = net.connect(Number(e.PGPORT), "127.0.0.1", () => s.write(msg));
let got = Buffer.alloc(0);
s.on("data", (d) => { got = Buffer.concat([got, d]); if (got.length >= msg.length) { s.end(); process.exit(got.equals(msg) ? Number(e.EXIT ?? 0) : 6); } });
s.on("close", () => process.exit(7));
`;

function linkedFolder(names = ["kanta"]) {
  const cwd = mkdtempSync(join(tmpdir(), "boggo-kansio-"));
  mkdirSync(join(cwd, ".boggo"));
  const tietokannat = names.map((n) => ({ nimi: n, vmid: DBS.find((d) => d.nimi === n).vmid }));
  writeFileSync(join(cwd, ".boggo", "tietokannat.json"), JSON.stringify({ organisaatio: "boggo", portaali: "https://portaali.test", tietokannat }));
  return cwd;
}

test("db: tunnelin osoite vain wss:// (ws:// vain omalla koneella)", () => {
  assert.equal(tunnelUrlOk("wss://tunneli.cloud.boggo.fi/v1/yhdista"), true);
  assert.equal(tunnelUrlOk("ws://127.0.0.1:9000/v1/yhdista"), true);
  assert.equal(tunnelUrlOk("ws://tunneli.cloud.boggo.fi/v1/yhdista"), false);
  assert.equal(tunnelUrlOk("https://tunneli.cloud.boggo.fi"), false);
  assert.equal(tunnelUrlOk("ei osoite"), false);
});

test("db: tunneli välittää 1 Mt kumpaankin suuntaan, puskuroi ennen ok:ta, lippu vain ensimmäisessä viestissä", async () => {
  const tunnel = await fakeTunnel();
  const closes = [];
  const t = await openTunnel({ url: tunnel.url, lippu: "hyva-lippu", onClose: (c) => closes.push(c) });
  const data = randomBytes(1024 * 1024);
  const back = await new Promise((resolve, reject) => {
    const s = tcpConnect(t.port, "127.0.0.1", () => s.write(data));
    let got = Buffer.alloc(0);
    s.on("data", (d) => {
      got = Buffer.concat([got, d]);
      if (got.length >= data.length) {
        s.end();
        resolve(got);
      }
    });
    s.on("error", reject);
  });
  assert.ok(back.equals(data), "samat tavut takaisin");
  assert.equal(tunnel.seen.bytes, data.length);
  assert.deepEqual(tunnel.seen.tickets, ["hyva-lippu"]);
  assert.deepEqual(tunnel.seen.protocols, ["boggo-tunneli.v1"]);
  assert.deepEqual(tunnel.seen.urls, ["/v1/yhdista"], "lippu ei osoitteessa");
  t.close();
  tunnel.close();
});

test("db: tunnelin sulkukoodi välittyy (4001 lippu ei kelpaa), paikallinen yhteys suljetaan", async () => {
  const tunnel = await fakeTunnel();
  const closes = [];
  const t = await openTunnel({ url: tunnel.url, lippu: "huono", onClose: (c) => closes.push(c) });
  await new Promise((resolve) => {
    const s = tcpConnect(t.port, "127.0.0.1", () => s.write("SELECT 1"));
    s.on("close", resolve);
    s.on("error", () => {});
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(closes.map((c) => [c.code, c.ready]), [[4001, false]]);
  t.close();
  tunnel.close();
});

test("db run: tunneli auki komennon ajan, salasana vain ympäristössä, istunto suljetaan, paluukoodi komennolta", async () => {
  const tunnel = await fakeTunnel();
  const portal = dbPortal(tunnel);
  const cwd = linkedFolder();
  const argv = ["db", "run", "--yes", "--", process.execPath, "-e", CHILD, "migrate", "deploy", "--flag"];
  // Odotettu salasana ympäristössä, ei skriptissä: CLI tulostaa ajettavan komennon.
  const ok = await run(argv, { portal, cwd, env: { ODOTETTU: SECRET } });
  assert.equal(ok.code, 0, ok.err);
  assert.ok(ok.out.includes("Komento valmis."), ok.out);
  assert.ok(!(ok.out + ok.err).includes(SECRET), "salasana ei tulosteessa");
  assert.deepEqual(tunnel.seen.tickets, ["hyva-lippu"]);
  const post = portal.calls.find((c) => c.method === "POST");
  assert.equal(post.path, "/api/cli/tietokannat/1042/yhteys");
  assert.equal(post.org, "boggo");
  const del = portal.calls.find((c) => c.method === "DELETE");
  assert.deepEqual(JSON.parse(del.body), { istunto: "istunto-1" });

  // Komennon oma paluukoodi.
  const failed = await run(argv, { portal, cwd, env: { ODOTETTU: SECRET, EXIT: "7" } });
  assert.equal(failed.code, 7);
  assert.ok(failed.err.includes("Komento päättyi paluukoodiin 7."), failed.err);
  tunnel.close();
});

test("db run: tuotannon vahvistus, komento puuttuu, komentoa ei löydy, tunnelin virhe näytetään", async () => {
  const tunnel = await fakeTunnel({ verdict: () => [4029, "liikaa_yhteyksia"] });
  const portal = dbPortal(tunnel);
  const cwd = linkedFolder();

  const noYes = await run(["db", "run", "--", process.execPath, "-e", "1"], { portal, cwd });
  assert.equal(noYes.code, 1);
  assert.ok(noYes.err.includes("anna vahvistus valinnalla --yes"), noYes.err);
  assert.ok(!portal.calls.some((c) => c.method === "POST"), "ei istuntoa ilman vahvistusta");

  const noCmd = await run(["db", "run", "--yes"], { portal, cwd });
  assert.equal(noCmd.code, 1);
  assert.ok(noCmd.err.includes("Anna ajettava komento kahden viivan jälkeen"), noCmd.err);

  const missing = await run(["db", "run", "--yes", "--", "ei-tallaista-ohjelmaa-xyz"], { portal, cwd, env: { PATH: mkdtempSync(join(tmpdir(), "tyhja-")) } });
  assert.equal(missing.code, 1);
  assert.ok(missing.err.includes("Komentoa ei-tallaista-ohjelmaa-xyz ei löydy"), missing.err);
  assert.ok(portal.calls.some((c) => c.method === "DELETE"), "istunto suljetaan myös virheessä");

  // Tunneli hylkää (4029): komento näkee suljetun yhteyden, CLI kertoo syyn.
  const script = `const s=require("node:net").connect(Number(process.env.PGPORT),"127.0.0.1",()=>s.write("x"));s.on("close",()=>process.exit(1));s.on("error",()=>{})`;
  const refused = await run(["db", "run", "--yes", "--", process.execPath, "-e", script], { portal, cwd });
  assert.equal(refused.code, 1);
  assert.ok(refused.err.includes("Liian monta yhteyttä"), refused.err);
  tunnel.close();
});

test("db: tietokannan valinta – nimi, kansion ainoa, CI:ssä ei hiljaista oletusta", async () => {
  const tunnel = await fakeTunnel();
  const portal = dbPortal(tunnel);
  const cmd = ["--yes", "--", process.execPath, "-e", "process.exit(0)"];

  const two = await run(["db", "run", ...cmd], { portal, cwd: linkedFolder(["kanta", "pg"]) });
  assert.equal(two.code, 1);
  assert.ok(two.err.includes("Anna tietokanta (kanta, pg)"), two.err);

  const none = await run(["db", "run", ...cmd], { portal });
  assert.equal(none.code, 1);
  assert.ok(none.err.includes("Anna tietokanta (kanta, pg)"), "ei yhdistetty: ei oletusta CI:ssä");

  const named = await run(["db", "run", "pg", ...cmd], { portal, cwd: linkedFolder(["kanta", "pg"]) });
  assert.equal(named.code, 0, named.err);
  assert.equal(portal.calls.findLast((c) => c.method === "POST").path, "/api/cli/tietokannat/1050/yhteys");

  const wp = await run(["db", "run", "wp", ...cmd], { portal });
  assert.equal(wp.code, 1);
  assert.ok(wp.err.includes("Tietokantaan wp ei voi avata yhteyttä koneelta."), wp.err);

  const unknown = await run(["db", "run", "olematon", ...cmd], { portal });
  assert.ok(unknown.err.includes("Tietokantaa olematon ei löydy"), unknown.err);
  tunnel.close();
});

test("db link ja db ls: useampi tietokanta, .gitignore, JSON", async () => {
  const tunnel = await fakeTunnel();
  const portal = dbPortal(tunnel);
  const cwd = mkdtempSync(join(tmpdir(), "boggo-kansio-"));
  writeFileSync(join(cwd, ".gitignore"), "node_modules\n");

  const first = await run(["db", "link", "kanta"], { portal, cwd });
  assert.equal(first.code, 0, first.err);
  assert.ok(first.out.includes("Kansio yhdistetty tietokantaan kanta."));
  const second = await run(["db", "link", "pg"], { portal, cwd });
  assert.ok(second.out.includes("Kansion tietokannat: kanta, pg"), second.out);
  const again = await run(["db", "link", "pg"], { portal, cwd });
  assert.ok(again.out.includes("Kansio on jo yhdistetty tietokantaan pg."));
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, ".boggo", "tietokannat.json"), "utf8")), {
    organisaatio: "boggo",
    portaali: "https://portaali.test",
    tietokannat: [
      { nimi: "kanta", vmid: 1042 },
      { nimi: "pg", vmid: 1050 },
    ],
  });
  assert.ok(readFileSync(join(cwd, ".gitignore"), "utf8").includes(".boggo"));

  const wp = await run(["db", "link", "wp"], { portal, cwd });
  assert.equal(wp.code, 1, "WordPressiin ei tunnelia");

  const json = await run(["db", "ls", "--json"], { portal, cwd });
  assert.deepEqual(
    JSON.parse(json.out).map((d) => [d.nimi, d.org, d.yhdistetty, d.tunneloitava]),
    [
      ["kanta", "boggo", true, true],
      ["pg", "boggo", true, true],
      ["wp", "boggo", false, false],
    ],
  );
  const table = await run(["db", "ls"], { portal, cwd });
  assert.match(table.out, /kanta .*GoBase .*valmis .*yhdistetty/);
  assert.match(table.out, /wp .*WordPress .*ei yhteyttä koneelta/);
  tunnel.close();
});

test("db tunnel: osoite ilman salasanaa, --show-password näyttää, Ctrl+C (signal) sulkee istunnon; varattu portti", async () => {
  const tunnel = await fakeTunnel();
  const portal = dbPortal(tunnel);
  const cwd = linkedFolder();
  const probe = createTcpServer();
  const free = await listen(probe);
  probe.close();

  const stop = new AbortController();
  const r = await run(["db", "tunnel", "--port", String(free + 1)], {
    portal,
    cwd,
    signal: stop.signal,
    onErr: (text) => text.includes("Ctrl+C") && stop.abort(),
  });
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.includes(`127.0.0.1:${free + 1}`), r.out);
  assert.ok(r.out.includes("piilotettu (näytä: --show-password)"), r.out);
  assert.ok(r.out.includes(`postgresql://boggo_cli_abc@127.0.0.1:${free + 1}/postgres`), r.out);
  assert.ok(!(r.out + r.err).includes(SECRET), "salasana piilossa");
  assert.ok(r.out.includes("Yhteys suljettu."));
  assert.ok(portal.calls.some((c) => c.method === "DELETE"));

  const stop2 = new AbortController();
  const shown = await run(["db", "tunnel", "--port", String(free + 2), "--show-password"], {
    portal,
    cwd,
    signal: stop2.signal,
    onErr: (text) => text.includes("Ctrl+C") && stop2.abort(),
  });
  assert.ok(shown.out.includes(SECRET), "salasana näytetään pyydettäessä");
  assert.ok(shown.out.includes(`postgresql://boggo_cli_abc:${encodeURIComponent(SECRET)}@127.0.0.1:${free + 2}/postgres`), shown.out);
  assert.ok(shown.err.includes("Salasana näkyy päätteessä"));

  const busy = createTcpServer();
  const busyPort = await listen(busy);
  const taken = await run(["db", "tunnel", "--port", String(busyPort)], { portal, cwd });
  assert.equal(taken.code, 1);
  assert.ok(taken.err.includes(`Portti ${busyPort} on jo käytössä`), taken.err);
  busy.close();

  const bad = await run(["db", "tunnel", "--port", "70000"], { portal, cwd });
  assert.ok(bad.err.includes("Portin pitää olla numero 1–65535."));
  tunnel.close();
});

test("db push: GoBase ja supabase/migrations, salasana ei komentorivillä, Supabase CLI puuttuu", async () => {
  const tunnel = await fakeTunnel();
  const portal = dbPortal(tunnel);
  const cwd = linkedFolder();

  const noDir = await run(["db", "push", "--yes"], { portal, cwd });
  assert.equal(noDir.code, 1);
  assert.ok(noDir.err.includes("Kansiossa ei ole supabase/migrations-kansiota"), noDir.err);

  mkdirSync(join(cwd, "supabase", "migrations"), { recursive: true });
  const pg = await run(["db", "push", "pg", "--yes"], { portal, cwd });
  assert.equal(pg.code, 1);
  assert.ok(pg.err.includes("boggo db push on GoBase-tietokannoille, ja pg on PostgreSQL"), pg.err);

  const empty = mkdtempSync(join(tmpdir(), "tyhja-"));
  const missing = await run(["db", "push", "--yes"], { portal, cwd, env: { PATH: empty } });
  assert.equal(missing.code, 1);
  assert.ok(missing.err.includes("Supabase CLI puuttuu"), missing.err);

  // Vale-supabase: --version kertoo version (VALE_VERSIO); push tarkistaa argumentit (osoite ilman salasanaa, --dry-run),
  // PGPASSWORDin ja SUPABASE_YES=1:n. Versio 3: --remote=<osoite>, versio 2: --db-url <osoite>.
  const bin = mkdtempSync(join(tmpdir(), "bin-"));
  const fake = join(bin, "supabase");
  writeFileSync(
    fake,
    `#!${process.execPath}
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log(process.env.VALE_VERSIO); process.exit(0); }
const url = /^postgresql:\\/\\/boggo_cli_abc@127\\.0\\.0\\.1:\\d+\\/postgres$/;
const v3 = !process.env.VALE_VERSIO.startsWith("2.");
if (a.slice(0, 2).join(" ") !== "db push") process.exit(11);
if (v3 ? !(a[2].startsWith("--remote=") && url.test(a[2].slice(9))) : !(a[2] === "--db-url" && url.test(a[3]))) process.exit(12);
if (a[v3 ? 3 : 4] !== "--dry-run" || a.length !== (v3 ? 4 : 5)) process.exit(13);
if (process.env.PGPASSWORD !== ${JSON.stringify(SECRET)}) process.exit(14);
if (a.join(" ").includes(${JSON.stringify(SECRET)})) process.exit(15);
if (process.env.SUPABASE_YES !== "1") process.exit(16);
`,
  );
  chmodSync(fake, 0o755);
  for (const VALE_VERSIO of ["3.3.0", "2.40.7"]) {
    const ok = await run(["db", "push", "--yes", "--dry-run"], { portal, cwd, env: { PATH: bin, VALE_VERSIO } });
    assert.equal(ok.code, 0, `${VALE_VERSIO}: ${ok.err}`);
    assert.ok(ok.err.includes(VALE_VERSIO.startsWith("3") ? "--remote=postgresql://" : "--db-url postgresql://"), ok.err);
  }
  assert.ok(existsSync(fake));
  tunnel.close();
});

test("db: vanha portaali (ei tietokantayhteyttä) ja tuntematon alikomento", async () => {
  const tunnel = await fakeTunnel();
  const old = await run(["db", "ls"], { portal: dbPortal(tunnel, { oldPortal: true }) });
  assert.equal(old.code, 1);
  assert.ok(old.err.includes("Boggo Cloud ei vielä tue tietokantayhteyttä komentoriviltä."), old.err);

  const unknown = await run(["db", "kopioi"], { portal: dbPortal(tunnel) });
  assert.equal(unknown.code, 1);
  assert.ok(unknown.err.includes("Tuntematon komento: boggo db kopioi"), unknown.err);

  const help = await run(["db"], { portal: dbPortal(tunnel) });
  assert.equal(help.code, 0);
  assert.ok(help.out.includes("boggo db <ls|link|tunnel|run|push>"));

  // Huono vastaus istunnon avaukseen (esim. http:// tunneli): ei yhteyttä.
  const bad = await run(["db", "run", "kanta", "--yes", "--", process.execPath, "-e", "1"], {
    portal: dbPortal(tunnel, { session: { tunneli: "ws://tunneli.example.com/v1/yhdista" } }),
  });
  assert.equal(bad.code, 1);
  assert.ok(bad.err.includes("vastaus yhteyden avaukseen ei kelpaa"), bad.err);
  tunnel.close();
});
