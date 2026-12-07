# Boggo CLI

Boggo Cloudin (https://cloud.boggo.fi) komentorivityökalu: luo projekti ja julkaise se omalta koneelta.
_Boggo Cloud command-line tool. English below._

```sh
npx boggo login          # kirjaudu selaimella
npx boggo init           # luo projekti tästä kansiosta (tai valitse olemassa oleva)
npx boggo push --prod    # julkaise: https://<name>.boggo.app
```

`boggo push` ilman `--prod` rakentaa julkaisematta, ja `boggo promote` julkaisee sen rakennuksen tuotantoon rakentamatta uudelleen
(24 tunnin ajan). Kaikki samat toiminnot ovat myös portaalissa.

## Asennus

```sh
npm i -g boggo
boggo help
```

Tai ilman asennusta: `npx boggo help`. Vaatii Node.js 24:n tai uudemman (Donin päätös 7.12.2026: tuetut versiot 24 ja 26).

## Komennot

| Komento | Mitä tekee | Tila |
|---|---|---|
| `boggo help [command]` | Kaikki komennot tai yhden komennon ohje (myös `--help`, `-h`) | toimii |
| `boggo --version` | Versio (myös `-v`) | toimii |
| `boggo config language [fi\|en]` | Vaihda kieli | toimii |
| `boggo login`, `logout`, `whoami` | Kirjautuminen selaimella, uloskirjautuminen, kirjautunut käyttäjä | toimii |
| `boggo init` | Luo projekti tästä kansiosta (tunnistaa sovelluksen, kysyy nimen, käytön ja koon) ja kirjoittaa `BOGGO.md`:n | toimii |
| `boggo guide` | Julkaisun säännöt tekoälytyökaluille (Claude, Cursor, Lovable); `boggo guide > BOGGO.md` | toimii, kun Boggo Cloud antaa ohjeen |
| `boggo projects`, `link`, `open` | Projektit, kansion yhdistäminen projektiin, projektin avaus selaimessa | toimii |
| `boggo push` | Rakenna ja tarkista julkaisematta | toimii |
| `boggo push --prod` | Rakenna ja julkaise tuotantoon | toimii |
| `boggo promote [number]` | Julkaise rakennus tuotantoon rakentamatta uudelleen | toimii, kun Boggo Cloud ottaa sen käyttöön |
| `boggo env pull`, `env ls` | Ympäristömuuttujat tiedostoon `.env.local`, muuttujien lista | tulossa |
| `boggo logs` | Sovelluksen lokit | tulossa |
| `boggo db ls`, `db link` | Organisaation tietokannat, kansion yhdistäminen yhteen tai useampaan tietokantaan | toimii, kun Boggo Cloud ottaa sen käyttöön |
| `boggo db tunnel`, `db run -- <command>`, `db push` | Yhteys tietokantaan omalta koneelta, komento tietokantaa vasten (esim. migraatiot), GoBasen `supabase/migrations` | toimii, kun Boggo Cloud ottaa sen käyttöön |

Paketista jäävät pois `.git`, `node_modules`, `.boggo`, `.env`-tiedostot (paitsi esimerkit), kehysten välimuistit (`.next` ym.),
`.gitignoren` ja `.boggoignoren` tiedostot sekä yli 50 Mt:n tiedostot; raja 100 Mt pakattuna. Kirjautumistunnus on tiedostossa
`~/.boggo/tunnus.json` (600); CI:ssä ympäristömuuttuja `BOGGO_TOKEN`. Kansion yhteys on kansiossa `.boggo` (lisätään .gitignoreen).

`boggo projects --json` antaa jokaisesta projektista portaalin kentät sekä `org` (organisaation tunnus) ja `syy`, miksi
projektiin ei voi julkaista komentoriviltä (`null` = voi; `ei_julkaisuputkea`, `boggo_yllapitaa`, `tietokanta`). Jos Boggo Cloud
vastaa eri organisaation tiedoilla kuin `--org` pyysi, komento keskeytyy eikä muuta mitään.

CI:ssä kansiota ei ole yhdistetty (`.boggo` on .gitignoressa), joten anna projekti ja organisaatio:
`BOGGO_TOKEN=… npx boggo push --prod --project kauppa --org yritys`. Jos kuulut useampaan organisaatioon, `--org` on pakollinen
ilman päätettä; oletusorganisaatiota ei valita hiljaa.

`boggo push` päättyy paluukoodiin 0 vain, kun rakennus tai julkaisu onnistui. Jos julkaisu kestää yli 45 minuuttia tai
Boggo Cloudiin ei saada yhteyttä 5 minuuttiin, seuranta loppuu paluukoodiin 1 (julkaisu jatkuu portaalissa).

Tuleva komento kertoo olevansa tulossa ja päättyy paluukoodiin 1. Tuntematon komento: `Tuntematon komento: x. Katso boggo help.`
ja paluukoodi 1.

## Tietokannat

`boggo db` avaa yhteyden organisaation tietokantaan omalta koneelta, esimerkiksi tuotannon migraatioita varten. Tietokannan
porttia ei avata internetiin: CLI kuuntelee omalla koneella (vain `127.0.0.1`), ja liikenne kulkee salattuna (`wss://`) Boggo
Cloudin tunnelin kautta. Jokainen yhteys saa oman tietokantakäyttäjän, joka vanhenee itsestään.

```
boggo db link kanta                          # yhdistä kansio (useampi sallittu)
boggo db push                                # GoBase: supabase/migrations (Supabase CLI)
boggo db run -- npx prisma migrate deploy    # mikä tahansa työkalu, joka lukee DATABASE_URLin
boggo db tunnel kanta                        # psql, TablePlus ym.; Ctrl+C sulkee
```

Salasana annetaan ohjelmille vain ympäristömuuttujissa (`DATABASE_URL`, `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`,
`PGDATABASE`), ei komentoriville. Useimmat työkalut lukevat ne itse: `boggo db run -- psql -f korjaus.sql`. Älä kirjoita
`$DATABASE_URL` komentoon: oma päätteesi korvaa sen tyhjällä ennen kuin `boggo` käynnistyy, ja komentotulkin sisällä
(`sh -c`) salasana päätyisi komentoriville, jonka koneen muut käyttäjät näkevät. `boggo db push` tarvitsee Supabase CLI:n
(versio 3 tai uudempi suositeltu; versio 2 toimii myös). Tuotantoon ajava
komento kysyy päätteessä tietokannan nimen vahvistukseksi; CI:ssä anna `--yes`. Kun kansio on yhdistetty useampaan
tietokantaan, anna nimi.

## Kieli

Suomi ja englanti. Ensimmäisellä käyttökerralla päätteessä työkalu kysyy kielen ja tallentaa sen tiedostoon
`~/.boggo/config.json` (oikeudet 600). Vaihto: `boggo config language`, yhdelle komennolle `--lang fi|en`. Komennot ja valinnat ovat aina englanniksi, vain tekstit ovat suomeksi.

Kieli valitaan tässä järjestyksessä:

1. `--lang fi|en`
2. ympäristömuuttuja `BOGGO_LANG`
3. tallennettu valinta (`~/.boggo/config.json`)
4. kysymys, kun tuloste ja syöte ovat pääte (ei koskaan putkessa, CI:ssä tai kun `BOGGO_LANG` on asetettu)
5. järjestelmän kieli (`LC_ALL`, `LC_MESSAGES`, `LANG`): suomi, jos se on suomi, muuten englanti

Värit vain päätteessä; `NO_COLOR` poistaa ne. Päätteessä `boggo push` näyttää lähetyksen edistymisen ja käynnissä olevan
vaiheen elävänä rivinä; CI:ssä ja putkessa tulostuu tavalliset rivit.

## English

Boggo Cloud command-line tool. Install with `npm i -g boggo` (Node.js 24 or newer) and run `boggo help`. Create and deploy a
project: `boggo login`, then in your project folder `boggo init` and `boggo push --prod` (without `--prod` it only builds; `boggo promote` then deploys that build without rebuilding). Also
`whoami`, `projects`, `link`, `open`, `logout` and `guide` (deployment rules for AI tools; `boggo init` writes them to `BOGGO.md`); `env pull`, `env ls` and `logs` are coming soon. In CI set `BOGGO_TOKEN`; `boggo push`
exits with 0 only when the build or deployment succeeded.

On first use in a terminal, the tool asks for your language and saves it in `~/.boggo/config.json`. Change it with
`boggo config language`, or use `--lang fi|en` for one command. In pipes and CI it never asks: it uses `BOGGO_LANG`, then the
system language (`LANG`), then English. Colors only in a terminal; `NO_COLOR` turns them off. In a terminal `boggo push` shows upload progress and the running step
on a live line; CI and pipes get plain lines.

## Kehitys

```sh
npm test
```

Ei riippuvuuksia. Kaikki tekstit molemmilla kielillä ovat tiedostossa `src/messages.js`.

**Otsakkeet:** CLI:n omat HTTP-otsakkeet eivät saa alkaa `X-Boggo-`. Reunan Caddy poistaa kävijän `X-Boggo-*`-otsakkeet
(tietoturvasääntö), joten sellainen ei koskaan tavoita portaalia. Organisaatio kulkee otsakkeella `X-Cli-Organisaatio`
(Donin päätös 29.11.2026).

## Lisenssi

MIT © Boggo Oy
