// Boggo-ohje tekoälylle (portaalin /boggo.md, portaalin docs/tekoaly-julkaisu.md): boggo init kirjoittaa sen projektin juureen
// BOGGO.md:ksi ja boggo guide tulostaa sen. Ohje tulee aina portaalista, jotta koot, rajat ja säännöt ovat samat kuin portaalissa.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const GUIDE_FILE = "BOGGO.md";
// Portaalin ohjeen ensimmäinen rivi alkaa tällä (boggo-guide.ts). Vain tällainen tiedosto päivitetään; käyttäjän oma BOGGO.md jää.
export const GUIDE_MARK = "<!-- Boggo-ohje v";
// Tiedostot, joita tekoälytyökalut lukevat projektista (Codex, Cursor ja muut AGENTS.md; Claude CLAUDE.md).
export const AGENT_FILES = ["AGENTS.md", "CLAUDE.md"];

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Ohjeen teksti portaalista ilman kirjautumista. null = portaali ei vielä anna ohjetta (vanha versio) tai vastaus ei ole ohje.
export async function fetchGuide(portal, fetchImpl, timeoutMs = 15_000) {
  const url = new URL(`${portal}/boggo.md`);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) return null;
  const res = await fetchImpl(url, { headers: { Accept: "text/markdown, text/plain" }, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  if (!res.ok) return null;
  const text = await res.text();
  return text.startsWith(GUIDE_MARK) ? text : null;
}

// Kirjoittaa ohjeen kansioon. "luotu" | "paivitetty" | "ennallaan" | "oma" (käyttäjän oma samanniminen tiedosto, ei kosketa).
export function writeGuide(dir, text) {
  const path = join(dir, GUIDE_FILE);
  if (!existsSync(path)) {
    writeFileSync(path, text);
    return "luotu";
  }
  const old = readFileSync(path, "utf8");
  if (!old.startsWith(GUIDE_MARK)) return "oma";
  if (old === text) return "ennallaan";
  writeFileSync(path, text);
  return "paivitetty";
}

// Ensimmäinen tekoälytyökalun ohjetiedosto, joka ei vielä mainitse BOGGO.md:tä; null = ei tarvetta.
export function pointerTarget(dir) {
  for (const name of AGENT_FILES) {
    const path = join(dir, name);
    if (existsSync(path)) return readFileSync(path, "utf8").includes(GUIDE_FILE) ? null : name;
  }
  return null;
}

export function addPointer(dir, name, text) {
  const path = join(dir, name);
  const old = readFileSync(path, "utf8");
  writeFileSync(path, `${old}${old.endsWith("\n") ? "" : "\n"}\n${text}\n`);
}
