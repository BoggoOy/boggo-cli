// boggo db: tietokantayhteys omalta koneelta tunnelin kautta (portaalin docs/tietokantayhteys-suunnitelma.md, Don 7.12.2026).
//   db ls       organisaation tietokannat
//   db link     yhdistää kansion tietokantaan (useampi sallittu): .boggo/tietokannat.json
//   db tunnel   paikallinen portti tietokantaan, kunnes Ctrl+C (tai voimassaolo loppuu)
//   db run      avaa tunnelin, ajaa komennon (DATABASE_URL ja PG*-muuttujat), sulkee tunnelin
//   db push     GoBase: Supabase CLI:n db push tunnelin kautta
// Jokainen yhteys on portaalin luoma lyhytaikainen istunto (oma tietokantakäyttäjä, Ed25519-lippu tunnelille). Salasana pysyy
// muistissa ja välitetään ohjelmille vain ympäristömuuttujissa; näytetään vain valinnalla --show-password.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ApiError } from "./api.js";
import { done, pickOrg, requireLogin, sameOrg, UserError, warn } from "./commands.js";
import { readDbLink, saveDbLink } from "./link.js";
import { openTunnel, tunnelUrlOk } from "./tunnel.js";

export const DEFAULT_TUNNEL_PORT = 54329;

export async function db(ctx) {
  const [sub, ...rest] = ctx.args.positionals;
  // db run: oma nimi ennen kahta viivaa, ajettava komento niiden jälkeen (passthrough).
  const own = rest.slice(0, rest.length - (ctx.args.passthrough?.length ?? 0));
  switch (sub) {
    case "ls":
      return dbLs(ctx);
    case "link":
      return dbLink(ctx, own[0]);
    case "tunnel":
      return dbTunnel(ctx, own[0]);
    case "run":
      return dbRun(ctx, own[0]);
    case "push":
      return dbPush(ctx, own[0]);
    default:
      throw new UserError(ctx.t.dbUnknownSub(sub));
  }
}

// ---------------------------------------------------------------------------------------------------------
// Portaali

// Vanha portaali (ennen tietokantayhteyttä): tuntematon reitti vastaa 404/405, tai portaalin oma kirjautumistarkistus 401
// "Kirjaudu sisään." ilman CLI:n login-merkintää (reitti ei ole CLI-reittien listalla).
const notSupported = (e) => e instanceof ApiError && (e.status === 404 || e.status === 405 || (e.status === 401 && !e.data?.login));

async function dbList(ctx, org) {
  let data;
  try {
    data = (await ctx.api("GET", "/api/cli/tietokannat", { org })).data;
  } catch (e) {
    if (notSupported(e)) throw new UserError(ctx.t.dbNotSupported);
    throw e;
  }
  sameOrg(ctx, org, data.organisaatio);
  return { org: data.organisaatio ?? org, list: Array.isArray(data.tietokannat) ? data.tietokannat : [] };
}

// Organisaatio: --org, kansion tietokantojen organisaatio, projektin organisaatio tai valinta.
async function dbOrg(ctx) {
  const linked = readDbLink(ctx.cwd);
  if (linked?.portaali && linked.portaali !== ctx.portal) throw new UserError(ctx.t.dbLinkOtherPortal(linked.portaali, ctx.portal));
  if (ctx.args.org) return ctx.args.org;
  if (linked?.organisaatio) return linked.organisaatio;
  return pickOrg(ctx);
}

const SESSION_FIELDS = ["istunto", "lippu", "tunneli", "tietokanta", "kayttaja", "salasana"];

async function openSession(ctx, org, d) {
  const { data } = await ctx.api("POST", `/api/cli/tietokannat/${d.vmid}/yhteys`, { org, body: {} });
  if (SESSION_FIELDS.some((k) => typeof data?.[k] !== "string" || !data[k]) || !tunnelUrlOk(data.tunneli) || !(data.voimassa_s > 0))
    throw new UserError(ctx.t.dbBadSession);
  return data;
}

// Istunnon sulku etuajassa (portaali poistaa tietokantakäyttäjän). Epäonnistuminen ei haittaa: käyttäjä vanhenee itsestään.
async function closeSession(ctx, org, d, session) {
  try {
    await ctx.api("DELETE", `/api/cli/tietokannat/${d.vmid}/yhteys`, { org, body: { istunto: session.istunto } });
  } catch {
    /* vanhenee itsestään */
  }
}

// ---------------------------------------------------------------------------------------------------------
// db ls ja db link

const typeName = (ctx, d) => ctx.t.dbTypes[d.tyyppi] ?? d.tyyppi;

async function dbLs(ctx) {
  requireLogin(ctx);
  const { org, list } = await dbList(ctx, await dbOrg(ctx));
  const linked = new Set((readDbLink(ctx.cwd)?.tietokannat ?? []).map((d) => d.vmid));
  if (ctx.args.json) {
    ctx.raw(JSON.stringify(list.map((d) => ({ ...d, org, yhdistetty: linked.has(d.vmid) })), null, 2));
    return 0;
  }
  if (!list.length) {
    ctx.out(ctx.t.dbNone);
    return 0;
  }
  const { o } = ctx;
  const width = Math.max(...list.map((d) => d.nimi.length)) + 2;
  for (const d of list) {
    const state = (ctx.t.states[d.tila] ?? d.tila ?? "").padEnd(10);
    const notes = [linked.has(d.vmid) ? o.green(ctx.t.dbLinkedMark) : "", d.tunneloitava ? "" : o.dim(ctx.t.dbNoTunnel)].filter(Boolean).join("  ");
    ctx.out(`  ${o.bold(d.nimi.padEnd(width))}${o.dim(typeName(ctx, d).padEnd(12))}${state}${notes}`.trimEnd());
  }
  return 0;
}

async function dbLink(ctx, name) {
  requireLogin(ctx);
  const org = await dbOrg(ctx);
  const { list } = await dbList(ctx, org);
  const usable = list.filter((d) => d.tunneloitava);
  let d;
  if (name) d = findDb(ctx, list, name);
  else {
    if (!usable.length) throw new UserError(ctx.t.dbNone);
    if (!ctx.interactive) throw new UserError(ctx.t.dbNeedName(usable.map((x) => x.nimi)));
    d = usable[await ctx.choose(ctx.t.dbPick, usable.map((x) => `${x.nimi} (${typeName(ctx, x)})`), 0)];
  }
  const old = readDbLink(ctx.cwd);
  const sameOrgLink = old && old.organisaatio === org;
  if (old && !sameOrgLink && old.tietokannat.length) warn(ctx, ctx.t.dbLinkOtherOrg(old.organisaatio));
  const current = sameOrgLink ? old.tietokannat : [];
  if (current.some((x) => x.vmid === d.vmid)) {
    ctx.out(ctx.t.dbAlreadyLinked(d.nimi));
    return 0;
  }
  const tietokannat = [...current, { nimi: d.nimi, vmid: d.vmid }];
  const gitignore = saveDbLink(ctx.cwd, { organisaatio: org, portaali: ctx.portal, tietokannat });
  done(ctx, ctx.t.dbLinked(d.nimi));
  if (tietokannat.length > 1) ctx.out(ctx.t.dbLinkedList(tietokannat.map((x) => x.nimi)));
  if (gitignore) ctx.out(ctx.o.dim(ctx.t.gitignoreAdded));
  return 0;
}

function findDb(ctx, list, name) {
  const d = list.find((x) => x.nimi === name);
  if (!d) throw new UserError(ctx.t.dbNotFound(name));
  if (!d.tunneloitava) throw new UserError(ctx.t.dbNotTunnelable(name));
  return d;
}

// Kohde: nimi, kansion ainoa tietokanta, tai valinta. CI:ssä ei hiljaista oletusta, jos vaihtoehtoja on useampi tai kansiota
// ei ole yhdistetty (sama sääntö kuin --org: komento ei saa osua väärään tietokantaan).
async function target(ctx, name) {
  requireLogin(ctx);
  const org = await dbOrg(ctx);
  const { list } = await dbList(ctx, org);
  if (name) return { org, d: findDb(ctx, list, name) };
  const usable = list.filter((d) => d.tunneloitava);
  const linked = (readDbLink(ctx.cwd)?.tietokannat ?? []).map((l) => usable.find((d) => d.vmid === l.vmid)).filter(Boolean);
  if (linked.length === 1) return { org, d: linked[0] };
  const options = linked.length ? linked : usable;
  if (!options.length) throw new UserError(ctx.t.dbNone);
  if (!ctx.interactive) throw new UserError(ctx.t.dbNeedName(options.map((d) => d.nimi)));
  return { org, d: options[await ctx.choose(ctx.t.dbPick, options.map((d) => `${d.nimi} (${typeName(ctx, d)})`), 0)] };
}

// Kirjoittava komento tuotantoon: päätteessä nimen kirjoittaminen, CI:ssä --yes.
async function confirmProduction(ctx, d) {
  if (ctx.args.yes) return;
  if (!ctx.interactive) throw new UserError(ctx.t.dbNeedsYes(d.nimi));
  if ((await ctx.ask(ctx.t.dbConfirm(d.nimi))) !== d.nimi) throw new UserError(ctx.t.cancelled);
}

// ---------------------------------------------------------------------------------------------------------
// Tunneli

// Avaa istunnon ja paikallisen portin. Tunnelin virheet kerätään (sama koodi kerran) ja näytetään heti (tunnel) tai lopuksi.
async function connect(ctx, org, d, port, { onProblem } = {}) {
  ctx.err(ctx.t.dbOpening(ctx.c.bold(d.nimi)));
  const session = await openSession(ctx, org, d);
  const problems = new Map();
  const onClose = ({ code, ready }) => {
    const text = tunnelProblem(ctx.t, code, ready);
    if (!text || problems.has(code)) return;
    problems.set(code, text);
    onProblem?.(text);
  };
  let tunnel;
  try {
    tunnel = await openTunnel({ url: session.tunneli, lippu: session.lippu, port, onClose, WebSocketImpl: ctx.io.WebSocket ?? globalThis.WebSocket });
  } catch (e) {
    await closeSession(ctx, org, d, session);
    if (e?.code === "EADDRINUSE" || e?.code === "EACCES") throw new UserError(ctx.t.dbPortInUse(port));
    throw e;
  }
  const close = async () => {
    tunnel.close();
    await closeSession(ctx, org, d, session);
  };
  return { session, port: tunnel.port, problems, close };
}

// Sulkukoodi selkokielisenä; null = tavallinen sulku (ohjelma tai tietokanta sulki yhteyden).
export function tunnelProblem(t, code, ready) {
  if (code === 1000 || (ready && code === 1005)) return null;
  return t.tunnelClosed[code] ?? t.tunnelClosed.other;
}

const enc = encodeURIComponent;

// Yhteysosoite ohjelmille. Salasana ympäristömuuttujiin (PGPASSWORD ja DATABASE_URL), ei komentoriville: komentorivi näkyy muille
// koneen käyttäjille (ps), ympäristö ei.
function connectionEnv(session, port) {
  const host = "127.0.0.1";
  return {
    DATABASE_URL: `postgresql://${enc(session.kayttaja)}:${enc(session.salasana)}@${host}:${port}/${enc(session.tietokanta)}`,
    PGHOST: host,
    PGPORT: String(port),
    PGUSER: session.kayttaja,
    PGPASSWORD: session.salasana,
    PGDATABASE: session.tietokanta,
  };
}

const urlWithoutPassword = (session, port) => `postgresql://${enc(session.kayttaja)}@127.0.0.1:${port}/${enc(session.tietokanta)}`;

function parsePort(ctx) {
  if (ctx.args.port === undefined) return DEFAULT_TUNNEL_PORT;
  const port = Number(ctx.args.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError(ctx.t.dbBadPort);
  return port;
}

// Odottaa Ctrl+C:tä, lopetuspyyntöä (testit: io.signal) tai voimassaolon loppua. true = vanheni.
function waitForStop(ctx, ms) {
  return new Promise((resolve) => {
    const finish = (expired) => {
      clearTimeout(timer);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      ctx.io.signal?.removeEventListener("abort", onSignal);
      resolve(expired);
    };
    const onSignal = () => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    if (ctx.io.signal?.aborted) return finish(false);
    ctx.io.signal?.addEventListener("abort", onSignal, { once: true });
  });
}

async function dbTunnel(ctx, name) {
  const port = parsePort(ctx);
  const { org, d } = await target(ctx, name);
  const tunnel = await connect(ctx, org, d, port, { onProblem: (text) => warn(ctx, text) });
  const { session } = tunnel;
  try {
    ctx.gap();
    done(ctx, ctx.t.dbOpen(d.nimi, Math.round(session.voimassa_s / 60)));
    const { o } = ctx;
    const rows = [
      [ctx.t.dbAddress, `127.0.0.1:${tunnel.port}`],
      [ctx.t.dbDatabase, session.tietokanta],
      [ctx.t.dbUser, session.kayttaja],
      [ctx.t.dbPassword, ctx.args.showPassword ? session.salasana : o.dim(ctx.t.dbPasswordHidden)],
      [ctx.t.dbUrl, ctx.args.showPassword ? connectionEnv(session, tunnel.port).DATABASE_URL : urlWithoutPassword(session, tunnel.port)],
    ];
    const width = Math.max(...rows.map(([k]) => k.length)) + 2;
    for (const [k, v] of rows) ctx.out(`  ${o.dim(k.padEnd(width))}${v}`);
    if (ctx.args.showPassword) warn(ctx, ctx.t.dbShowPasswordWarn);
    ctx.gap();
    ctx.err(ctx.c.dim(ctx.t.dbStop));
    const expired = await waitForStop(ctx, session.voimassa_s * 1000);
    ctx.gap();
    if (expired) warn(ctx, ctx.t.dbExpired);
  } finally {
    await tunnel.close();
  }
  ctx.out(ctx.t.dbClosed);
  return 0;
}

// Ajaa komennon tunnelin auki ollessa. Ctrl+C menee päätteeltä komennolle itselleen; CLI odottaa sen loppumista ja sulkee tunnelin.
// Paluukoodi on komennon oma. fill (vain db push): argumenttien {USER}, {PORT} ja {DB} täytetään istunnon tiedoilla, koska portti
// tiedetään vasta tunnelin auettua. Käyttäjän omiin argumentteihin (db run) ei kosketa.
async function runWithTunnel(ctx, org, d, template, { missing, fill = false, env = {} } = {}) {
  const tunnel = await connect(ctx, org, d, 0);
  const values = { "{USER}": enc(tunnel.session.kayttaja), "{PORT}": String(tunnel.port), "{DB}": enc(tunnel.session.tietokanta) };
  const argv = fill ? template.map((a) => a.replace(/\{(USER|PORT|DB)\}/g, (m) => values[m])) : template;
  const ignore = () => {};
  let code;
  try {
    ctx.err(ctx.t.dbOpen(ctx.c.bold(d.nimi), Math.round(tunnel.session.voimassa_s / 60)));
    ctx.err(ctx.c.dim(ctx.t.dbRunning(argv.join(" "))));
    ctx.gap();
    process.on("SIGINT", ignore);
    code = await new Promise((resolve, reject) => {
      // Windowsissa npx, prisma ym. ovat .cmd-tiedostoja, jotka käynnistyvät vain komentotulkin kautta.
      const child = spawn(argv[0], argv.slice(1), {
        stdio: "inherit",
        cwd: ctx.cwd,
        env: { ...ctx.io.env, ...env, ...connectionEnv(tunnel.session, tunnel.port) },
        shell: process.platform === "win32",
      });
      child.on("error", (e) => reject(e.code === "ENOENT" ? new UserError(missing ?? ctx.t.dbCommandNotFound(argv[0])) : e));
      child.on("exit", (status, signal) => resolve(status ?? (signal ? 1 : 0)));
    });
  } finally {
    process.off("SIGINT", ignore);
    await tunnel.close();
  }
  ctx.gap();
  for (const text of tunnel.problems.values()) warn(ctx, text);
  if (code !== 0) {
    ctx.err(`${ctx.c.red(ctx.c.bold(ctx.t.errorMark))} ${ctx.t.dbCommandFailed(code)}`);
    return code;
  }
  done(ctx, ctx.t.dbCommandDone);
  return 0;
}

async function dbRun(ctx, name) {
  const argv = ctx.args.passthrough ?? [];
  if (!argv.length) throw new UserError(ctx.t.dbRunNeedsCommand);
  const { org, d } = await target(ctx, name);
  await confirmProduction(ctx, d);
  return runWithTunnel(ctx, org, d, argv);
}

// GoBase (Supabase-yhteensopiva): Supabase CLI:n db push kansion supabase/migrations-tiedostoilla. Osoite ilman salasanaa
// komentorivillä; salasana PGPASSWORD-muuttujassa (Supabase CLI lukee sen; testattu 3.3.0:lla tunnelin läpi 7.12.2026).
// Supabase CLI 3: --db-url on vanhentunut (poistuu versiossa 4), tilalle --remote=<osoite>. Versio 3 kysyy lisäksi oman
// vahvistuksensa ja pysähtyy ilman päätettä; koska Boggo on jo vahvistanut kohteen (nimi tai --yes), annetaan SUPABASE_YES=1.
async function dbPush(ctx, name) {
  const { org, d } = await target(ctx, name);
  if (d.tyyppi !== "gobase" && d.tyyppi !== "supabase") throw new UserError(ctx.t.dbPushOnlyGobase(d.nimi));
  if (!existsSync(join(ctx.cwd, "supabase", "migrations"))) throw new UserError(ctx.t.dbNoMigrations);
  const major = supabaseMajor(ctx);
  await confirmProduction(ctx, d);
  const url = "postgresql://{USER}@127.0.0.1:{PORT}/{DB}";
  const argv = [
    "supabase",
    "db",
    "push",
    ...(major !== null && major < 3 ? ["--db-url", url] : [`--remote=${url}`]),
    ...(ctx.args.dryRun ? ["--dry-run"] : []),
  ];
  return runWithTunnel(ctx, org, d, argv, { missing: ctx.t.dbSupabaseMissing, fill: true, env: { SUPABASE_YES: "1" } });
}

// Supabase CLI:n pääversio (supabase --version), ennen istunnon avaamista ja vahvistusta. Puuttuva CLI kerrotaan heti.
// Tuntematon tuloste → null (käytetään uutta muotoa).
function supabaseMajor(ctx) {
  const r = spawnSync("supabase", ["--version"], {
    cwd: ctx.cwd,
    env: ctx.io.env,
    encoding: "utf8",
    timeout: 30_000,
    shell: process.platform === "win32",
  });
  if (r.error?.code === "ENOENT" || (process.platform === "win32" && r.status !== 0 && !r.stdout)) {
    throw new UserError(ctx.t.dbSupabaseMissing);
  }
  const m = /(\d+)\.\d+\.\d+/.exec(`${r.stdout ?? ""}`);
  return m ? Number(m[1]) : null;
}
