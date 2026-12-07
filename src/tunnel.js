// Tunneliasiakas (boggo db): paikallinen TCP-portti (vain 127.0.0.1) → wss:// tunnelipalvelu → tietokanta Boggo Cloudin
// sisäverkossa. Tietokannan porttia ei avata internetiin.
//
// Sopimus boggo-tunneli.v1 (tunnelipalvelun PROTOKOLLA.md, 7.12.2026):
// - Jokaiselle paikalliselle TCP-yhteydelle oma WebSocket, aliprotokolla boggo-tunneli.v1, binaryType arraybuffer.
// - Heti avauduttua tekstikehys {"lippu":"…"} (viimeistään 10 s). Lippu ei koskaan osoitteessa eikä otsakkeissa.
// - Palvelin vastaa {"ok":true,"vanhenee":<unix>,"toimeton_s":900}, kun TCP-yhteys tietokantaan on auki, tai sulkee koodilla.
//   Paikallisen yhteyden data puskuroidaan siihen asti.
// - Sen jälkeen binäärikehykset ovat tietokannan tavuja sellaisinaan. Asiakkaan kehys enintään 1 MiB. Tekstikehys = virhe.
// - Kumman tahansa puolen sulkeutuminen sulkee molemmat (ei puolisulkua).
import { createServer } from "node:net";

export const SUBPROTOCOL = "boggo-tunneli.v1";
const MAX_FRAME = 1024 * 1024;
// Ennen ok:ta puskuroidaan enintään tämän verran (tietokannan aloitusviesti on muutama sata tavua).
const MAX_PENDING = 1024 * 1024;
// Lähetysjono: yli tämän paikallisen yhteyden lukeminen pysäytetään, kunnes jono purkautuu (WebSocketissa ei ole drain-tapahtumaa).
const HIGH_WATER = 4 * 1024 * 1024;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Tunnelin osoite portaalilta: vain wss://, paitsi ws:// omalla koneella (kehitys ja testit). Lippu ei saa kulkea salaamatta.
export function tunnelUrlOk(url) {
  try {
    const u = new URL(url);
    return u.protocol === "wss:" || (u.protocol === "ws:" && LOOPBACK.has(u.hostname));
  } catch {
    return false;
  }
}

/**
 * Avaa paikallisen portin. onClose({ code, reason, ready }) jokaisen yhteyden päättyessä: code on WebSocketin sulkukoodi
 * (4001, 4003, 4008, 4010, 4029, 4400, 4502, 1006 …) tai 1000, kun paikallinen ohjelma sulki yhteyden itse.
 * Palauttaa { port, close() }. Portti varattu: hylätään virheellä, jonka code on EADDRINUSE.
 */
export function openTunnel({ url, lippu, port = 0, host = "127.0.0.1", WebSocketImpl = globalThis.WebSocket, onClose = () => {} }) {
  const conns = new Set();
  const server = createServer((socket) => conns.add(connect(socket)));

  function connect(socket) {
    const conn = {};
    const pending = [];
    let pendingBytes = 0;
    let ready = false;
    let done = false;
    let drainTimer = null;
    let ws = null;

    conn.finish = (code, reason = "") => {
      if (done) return;
      done = true;
      conns.delete(conn);
      clearInterval(drainTimer);
      // end() kirjoittaa jo vastaanotetut tavut loppuun ennen sulkua; destroy varmistaa, ettei yhteys jää roikkumaan.
      socket.end();
      setTimeout(() => socket.destroy(), 2000).unref?.();
      try {
        if (ws && ws.readyState <= 1) ws.close(1000);
      } catch {
        /* jo suljettu */
      }
      onClose({ code, reason, ready });
    };

    const send = (chunk) => {
      for (let i = 0; i < chunk.length; i += MAX_FRAME) ws.send(chunk.subarray(i, i + MAX_FRAME));
      if (ws.bufferedAmount > HIGH_WATER && !drainTimer) {
        socket.pause();
        drainTimer = setInterval(() => {
          if (ws.bufferedAmount > HIGH_WATER / 2) return;
          clearInterval(drainTimer);
          drainTimer = null;
          socket.resume();
        }, 20);
      }
    };

    socket.on("data", (chunk) => {
      if (ready) return send(chunk);
      pending.push(chunk);
      pendingBytes += chunk.length;
      if (pendingBytes > MAX_PENDING) conn.finish(4400, "liikaa_ennen_ok");
    });
    socket.on("close", () => conn.finish(1000, "asiakas_sulki"));
    socket.on("error", () => conn.finish(1000, "asiakas_sulki"));

    try {
      ws = new WebSocketImpl(url, SUBPROTOCOL);
    } catch {
      conn.finish(1006, "");
      return conn;
    }
    ws.binaryType = "arraybuffer";
    ws.addEventListener("open", () => ws.send(JSON.stringify({ lippu })));
    ws.addEventListener("message", (event) => {
      if (done) return;
      if (!ready) {
        let reply = null;
        if (typeof event.data === "string") {
          try {
            reply = JSON.parse(event.data);
          } catch {
            /* ei JSONia */
          }
        }
        if (reply?.ok !== true) return conn.finish(4400, "vastaus");
        ready = true;
        for (const chunk of pending.splice(0)) send(chunk);
        pendingBytes = 0;
        return;
      }
      if (typeof event.data === "string") return conn.finish(1003, "teksti");
      socket.write(Buffer.from(event.data));
    });
    ws.addEventListener("close", (event) => conn.finish(event.code, event.reason));
    // error-tapahtumaa seuraa aina close (1006, jos kättely ei onnistunut, esim. IP-osoitteen esto HTTP 429:llä).
    ws.addEventListener("error", () => {});
    return conn;
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve({
        port: server.address().port,
        close() {
          server.close();
          for (const conn of [...conns]) conn.finish(1000, "tunneli_suljettu");
        },
      });
    });
  });
}
