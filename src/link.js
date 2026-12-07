// Kansion yhteys projektiin (.boggo/projekti.json: organisaatio, projekti, vmid, portaali) ja tietokantoihin
// (.boggo/tietokannat.json). Kansio .boggo lisätään .gitignoreen.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const file = (dir) => join(dir, ".boggo", "projekti.json");

export function readLink(dir) {
  try {
    const v = JSON.parse(readFileSync(file(dir), "utf8"));
    return v && typeof v.projekti === "string" && Number.isInteger(v.vmid) ? v : null;
  } catch {
    return null;
  }
}

// Tallentaa yhteyden ja lisää .boggo-kansion .gitignoreen (jos repossa on .gitignore tai .git). true = .gitignore päivitettiin.
export function saveLink(dir, link) {
  return writeBoggo(dir, "projekti.json", link);
}

// Kansion tietokannat (boggo db link): .boggo/tietokannat.json { organisaatio, portaali, tietokannat: [{ nimi, vmid }] }.
// Erillään projektista, koska kansio (esim. migraatioiden repo) voi olla yhdistetty tietokantaan ilman projektia.
const dbFile = (dir) => join(dir, ".boggo", "tietokannat.json");

export function readDbLink(dir) {
  try {
    const v = JSON.parse(readFileSync(dbFile(dir), "utf8"));
    if (!v || !Array.isArray(v.tietokannat)) return null;
    return { ...v, tietokannat: v.tietokannat.filter((d) => typeof d?.nimi === "string" && Number.isInteger(d?.vmid)) };
  } catch {
    return null;
  }
}

export function saveDbLink(dir, link) {
  return writeBoggo(dir, "tietokannat.json", link);
}

function writeBoggo(dir, name, value) {
  mkdirSync(join(dir, ".boggo"), { recursive: true });
  writeFileSync(join(dir, ".boggo", name), JSON.stringify(value, null, 2) + "\n");
  writeFileSync(
    join(dir, ".boggo", "README.txt"),
    "Boggo CLI: tämä kansio yhdistää projektin tai tietokannan Boggo Cloudiin (boggo link, boggo db link). Ei kuulu versionhallintaan.\n",
  );
  let text = null;
  try {
    text = readFileSync(join(dir, ".gitignore"), "utf8");
  } catch {
    /* ei .gitignorea */
  }
  if (text !== null && text.split(/\r?\n/).some((l) => /^\/?\.boggo\/?$/.test(l.trim()))) return false;
  if (text === null) {
    try {
      readFileSync(join(dir, ".git", "HEAD"));
    } catch {
      return false;
    }
  }
  appendFileSync(join(dir, ".gitignore"), `${text && !text.endsWith("\n") ? "\n" : ""}.boggo\n`);
  return true;
}

// Projektin nimiehdotus kansion nimestä: pienet kirjaimet, numerot ja väliviivat (portaali tarkistaa lopullisesti).
export function suggestName(dir) {
  const name = basename(dir)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30)
    .replace(/-+$/, "");
  return /^[a-z]/.test(name) ? name : `sovellus${name ? `-${name}` : ""}`.slice(0, 30);
}
