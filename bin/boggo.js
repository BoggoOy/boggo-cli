#!/usr/bin/env node
// Boggo CLI. Ohjelma on kansiossa src/; tämä tiedosto vain käynnistää sen ja asettaa paluukoodin.

// Node 24+ (package.json engines; npm vain varoittaa). Tarkistus ennen ohjelman lataamista, jotta vanha Node saa selvän viestin
// eikä syntaksi- tai puuttuvan ominaisuuden virhettä (esim. WebSocket).
const major = Number(process.versions.node.split(".")[0]);
if (major < 24) {
  process.stderr.write(`Boggo CLI vaatii Node.js 24:n tai uudemman (nyt ${process.versions.node}). / Boggo CLI requires Node.js 24 or newer.\n`);
  process.exit(1);
}
const { main } = await import("../src/cli.js");

// Suljettu putki (esim. boggo help | head -1) ei ole virhe: lopetetaan hiljaa ilman pinoa.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error) => {
    if (error.code !== "EPIPE") throw error;
    process.exit(process.exitCode ?? 0);
  });
}

process.exitCode = await main();
