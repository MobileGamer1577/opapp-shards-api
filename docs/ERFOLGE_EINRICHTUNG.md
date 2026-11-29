# Erfolge-Tracking – Einrichtung Schritt für Schritt

Reihenfolge einhalten: **A (Supabase) → B (Cloudflare) → C (Mod-Projekt)**.
Teil A und B kannst du sofort machen und testen. Teil C richtet das Mod-Projekt
ein, kopiert die gelieferten Java-Dateien hinein und baut die JAR.

Du arbeitest unter Windows mit VS Code. Alle Befehle unten sind für die
**PowerShell** geschrieben.

---

## Teil A – Supabase

### A1. Tabellen anlegen
1. Supabase-Dashboard öffnen → dein Projekt (dasselbe, in dem die Item-Datenbank liegt).
2. Links **SQL Editor** → **New query**.
3. Den kompletten Inhalt von `supabase/0001_erfolge.sql` einfügen.
4. **Run** klicken. Erwartet: „Success. No rows returned“.
5. Links **Table Editor**: Es müssen vier neue Tabellen da sein:
   `link_codes`, `device_links`, `achievements_master`, `user_achievements`.
   Bei jeder steht oben „RLS enabled“.

Die Datei ist mehrfach ausführbar (`IF NOT EXISTS`), ein zweiter Lauf schadet nicht.

### A2. Secret-Key holen
1. **Project Settings** (Zahnrad) → **API Keys**.
2. Dort gibt es den **Publishable key** (`sb_publishable_…`) – den kennt deine App schon.
3. Zusätzlich brauchst du den **Secret key** (`sb_secret_…`). Gibt es noch keinen:
   **Create new API key** → Secret.
4. Den Secret key kopieren und **nirgends ins Repo, in die App oder in einen
   Chat** einfügen. Er umgeht alle Zugriffsregeln (RLS).

> Hast du in deinem Projekt noch die alten Keys (`anon`/`service_role` als lange
> `eyJ…`-Zeichenfolge), funktioniert auch der `service_role`-Key – der Worker
> erkennt beide Formate.

---

## Teil B – Cloudflare Worker (Repo `opapp-api`)

### B1. Dateien ins Repo kopieren

| Datei aus dem Download | Zielort im Repo `opapp-api` | Aktion |
|---|---|---|
| `src/worker.js` | `src/worker.js` | ersetzen |
| `src/achievements.js` | `src/achievements.js` | **neu** |
| `wrangler.toml` | `wrangler.toml` | ersetzen |
| `supabase/0001_erfolge.sql` | `supabase/0001_erfolge.sql` | **neu** (Ordner `supabase` anlegen) |
| `docs/ERFOLGE_ARCHITEKTUR.md` | `docs/ERFOLGE_ARCHITEKTUR.md` | neu |
| `docs/ERFOLGE_EINRICHTUNG.md` | `docs/ERFOLGE_EINRICHTUNG.md` | neu |
| `RELEASE_NOTES.md` | `RELEASE_NOTES.md` | ersetzen/neu |

In `wrangler.toml` hat sich nur der Block `[vars]` mit `SUPABASE_URL` geändert
(plus Kommentare). `database_id` und KV-`id` sind unverändert.

### B2. Secret setzen
Im Repo-Ordner `opapp-api` im VS-Code-Terminal:

```powershell
npx wrangler secret put SUPABASE_SERVICE_KEY
```

Wrangler fragt nach dem Wert → den Secret key aus A2 einfügen → Enter.
(Beim Einfügen siehst du nichts, das ist normal.)

Alternativ im Browser: Cloudflare-Dashboard → **Workers & Pages** → `opapp-api` →
**Settings** → **Variables and Secrets** → **Add** → Typ **Secret**, Name
`SUPABASE_SERVICE_KEY`.

Übersicht der Variablen:

| Name | Art | Wo gesetzt |
|---|---|---|
| `SUPABASE_URL` | Variable (öffentlich) | `wrangler.toml` → `[vars]` |
| `SUPABASE_SERVICE_KEY` | **Secret** | `npx wrangler secret put` |

Hinweis: Eine Variable aus `wrangler.toml` überschreibt beim Deploy gleichnamige
Variablen aus dem Dashboard. `SUPABASE_URL` also nicht zusätzlich im Dashboard pflegen.

### B3. Deployen
```powershell
npx wrangler deploy
```
Danach `https://opapp-api.px32.workers.dev/health` im Browser öffnen – es muss
wie bisher `"status": "online"` melden (die neuen Routen beeinflussen den
Health-Check nicht).

### B4. Backend testen (ohne Mod)
Alles in einer PowerShell-Sitzung nacheinander ausführen:

```powershell
$base = "https://opapp-api.px32.workers.dev"
$dev  = [guid]::NewGuid().ToString()

# 1) App-Seite: Code erzeugen
$c = Invoke-RestMethod -Method Post -Uri "$base/api/link/create" -ContentType "application/json" -Body (@{ device_id = $dev } | ConvertTo-Json)
$c

# 2) Mod-Seite: Code einlösen → Token
$l = Invoke-RestMethod -Method Post -Uri "$base/api/link" -ContentType "application/json" -Body (@{ code = $c.code; mc_name = "TestSpieler" } | ConvertTo-Json)
$l

# 3) Mod-Seite: eine Test-Aufgabe senden
$h = @{ Authorization = "Bearer $($l.token)" }
$body = @{ menu = "erfolge"; entries = @( @{ category = "Test"; name = "Testaufgabe"; goal = 100; progress = 42; done = $false; icon = "coal_ore"; slot = 0 } ) } | ConvertTo-Json -Depth 5
Invoke-RestMethod -Method Post -Uri "$base/api/sync" -Headers $h -ContentType "application/json" -Body $body

# 4) App-Seite: Katalog + Fortschritt lesen
Invoke-RestMethod -Uri "$base/api/achievements?menu=erfolge" -Headers @{ "X-Device-Id" = $dev } | ConvertTo-Json -Depth 5

# 5) App-Seite: Status und Trennen
Invoke-RestMethod -Uri "$base/api/link/status" -Headers @{ "X-Device-Id" = $dev }
Invoke-RestMethod -Method Post -Uri "$base/api/link/unlink" -Headers @{ "X-Device-Id" = $dev }
```

Erwartet: Schritt 1 gibt einen 6-stelligen `code`, Schritt 2 einen `token`,
Schritt 3 `accepted: 1`, Schritt 4 die Aufgabe „Testaufgabe“ mit `progress: 42`.

**Testdaten wieder löschen** (Supabase → SQL Editor):

```sql
delete from public.achievements_master where menu = 'erfolge' and category = 'Test';
delete from public.device_links where mc_name = 'TestSpieler';
```
(Der erste Befehl entfernt über `ON DELETE CASCADE` auch die zugehörigen
Fortschrittszeilen.)

**Fehlersuche**

| Antwort | Ursache |
|---|---|
| `backend_not_configured` (503) | `SUPABASE_SERVICE_KEY` fehlt → B2 wiederholen, danach erneut deployen |
| `db_error` (502) | SQL aus A1 nicht (vollständig) ausgeführt oder falscher Key. Details: `npx wrangler tail` |
| `invalid_device_id` (400) | Geräte-ID ist keine kleingeschriebene UUID |

Live-Logs des Workers: `npx wrangler tail`

---

## Teil C – Mod-Projekt vorbereiten

### C1. Java 21 installieren
1. **Eclipse Temurin 21 (JDK)** von <https://adoptium.net> herunterladen und installieren
   (Option „Set JAVA_HOME“ / „Add to PATH“ aktivieren).
2. Neues PowerShell-Fenster öffnen und prüfen:
   ```powershell
   java -version
   ```
   Es muss „21“ anzeigen.

### C2. Entwicklungsumgebung
Empfohlen: **IntelliJ IDEA Community** (kostenlos, <https://www.jetbrains.com/idea/download>).
Fabric-Projekte laufen dort mit den fertigen Gradle-Einstellungen am
reibungslosesten. Dein VS Code bleibt für App und Worker.

### C3. Fabric-Template erzeugen
1. <https://fabricmc.net/develop/template/> öffnen (offizieller Template-Generator).
2. Einstellungen:
   - **Mod Name:** `OPAPP`  (Mod-ID wird daraus `opapp`)
   - **Package Name:** `de.opapp`
   - **Minecraft Version:** `1.21.11`
   - **Language:** Java
   - Unter **Advanced Options**: *Split client and common sources* **aus**,
     *Data Generation* **aus**, *Kotlin* **aus**.
3. **Generate** → ZIP herunterladen → in einen **eigenen Ordner außerhalb deiner
   Flutter-/Worker-Repos** entpacken, z. B. `C:\dev\opapp-mod`.
   (Ein eigenes Git-Repo `opapp-mod` ist sinnvoll.)

Die Versionen in `gradle.properties` stellt der Generator selbst ein – nimm
immer seine Werte. Zur Orientierung (Stand meiner Recherche): Fabric Loader
0.18.x, Fabric API `0.141.1+1.21.11`, Fabric Loom 1.14, Java 21. Sollten bei dir
andere, neuere Nummern stehen, ist das richtig so.

### C4. Projekt öffnen
1. IntelliJ → **Open** → Ordner `opapp-mod`.
2. Warten, bis Gradle fertig synchronisiert hat. Beim **ersten Mal dauert das
   mehrere Minuten** (Minecraft und Mappings werden geladen).
3. Prüfen: Oben rechts muss als Projekt-SDK Java 21 eingestellt sein
   (File → Project Structure → SDK).

### C5. Beispieldateien entfernen und `gradle.properties` anpassen
Der Generator legt Beispielcode an. Löschen:
- `src/main/java/de/opapp/mixin/` (kompletter Ordner, falls vorhanden)
- `src/main/resources/opapp.mixins.json` (falls vorhanden)
- die vom Generator erzeugte Beispiel-Hauptklasse in `src/main/java/de/opapp/`

In `gradle.properties` diese Zeilen setzen (Rest nicht anfassen):

```properties
mod_version=1.0.0
maven_group=de.opapp
archives_base_name=opapp
```

### C6. Wohin jede Mod-Datei kommt
Alle Dateien liegen im Download unter `opapp-mod/…` – der Pfad dort entspricht
1:1 dem Pfad in deinem Mod-Projekt. `build.gradle`, `settings.gradle` und der
Gradle-Wrapper bleiben **unverändert vom Generator** (nicht ersetzen, damit die
Versionen zusammenpassen).

```
opapp-mod/
├─ gradle.properties                              (nur die Zeilen aus C5 ändern)
└─ src/main/
   ├─ resources/
   │  └─ fabric.mod.json                          ← ersetzen
   └─ java/de/opapp/
      ├─ OpappMod.java
      ├─ config/OpappConfig.java
      ├─ net/OpappApi.java
      ├─ command/OpappCommand.java
      ├─ scan/MenuScanner.java
      ├─ scan/MenuScannerRegistry.java
      ├─ scan/ScreenWatcher.java
      ├─ scan/TaskEntry.java
      ├─ scan/erfolge/ErfolgeScanner.java
      ├─ scan/erfolge/TaskLoreParser.java
      ├─ track/BlockCounter.java
      └─ track/ProgressStore.java
```

Ordner, die es noch nicht gibt (z. B. `config`, `net`, `scan/erfolge`), legst du in
IntelliJ per Rechtsklick auf `de.opapp` → **New → Package** an
(`de.opapp.config`, `de.opapp.net`, …).

### C7. Mod bauen (wenn alle Dateien liegen)
Im Terminal im Ordner `opapp-mod` (IntelliJ: Reiter **Terminal** unten):

```powershell
.\gradlew build
```
(Unter Linux/macOS/Git-Bash: `./gradlew build`.)

Die fertige Datei liegt danach hier:

```
opapp-mod\build\libs\opapp-1.0.0.jar
```
Die Datei mit `-sources` im Namen ignorierst du.

### C8. Mod installieren und testen
1. **Fabric Loader** für 1.21.11 mit dem Installer von <https://fabricmc.net/use/installer/> installieren
   (Minecraft-Launcher-Profil „fabric-loader-1.21.11“ entsteht).
2. **Fabric API** für 1.21.11 von Modrinth laden (<https://modrinth.com/mod/fabric-api>).
3. Beide JARs – `opapp-1.0.0.jar` und die Fabric-API-JAR – nach
   `%appdata%\.minecraft\mods` kopieren.
4. Mit dem Fabric-Profil starten, OPSUCHT beitreten.
5. Im Chat testen:
   ```
   /opapp link 123456
   ```
   (den Code aus dem Konto-Screen der App; bis der Screen fertig ist, kannst du
   einen Code mit Schritt B4 erzeugen).
6. `/erfolge` öffnen, eine Kategorie anklicken, danach `/opapp debug` – damit
   prüfen wir gemeinsam, ob Titel und Lores wie erwartet erkannt werden.

Entwicklungs-Testlauf direkt aus dem Projekt (ohne JAR kopieren):
```powershell
.\gradlew runClient
```

---

## Teil D – App (folgt)
Konto-Screen, Menü-Aufräumen und Erfolge-Tracker in der Flutter-App kommen mit
den Mod-Dateien. Dort ist nur zu tun: Dateien ersetzen/anlegen, die drei
Command-/Restriktions-Dateien löschen und `flutter pub get` ausführen
(es kommt **kein** neues Paket hinzu).
