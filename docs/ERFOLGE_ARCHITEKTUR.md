# Erfolge-Tracking – Gesamtarchitektur

Stand: Teil 1 (Backend). Mod-Dateien und App-Teile folgen im nächsten Schritt;
Ordner, Dateinamen und der API-Vertrag stehen aber hier schon fest.

## 1. Überblick

```
  ┌──────────────────────┐   /opapp link <code>     ┌────────────────────────┐
  │  Minecraft           │ ───────────────────────▶ │  Cloudflare Worker     │
  │  Fabric-Mod "OPAPP"  │   POST /api/link         │  opapp-api             │
  │  (rein passiv,       │ ◀─────────────────────── │  src/achievements.js   │
  │   kein HUD)          │   { token }              │                        │
  │                      │   POST /api/sync         │  Token prüfen,         │
  │  liest /erfolge      │ ───────────────────────▶ │  Eingaben bereinigen,  │
  │  zählt Blöcke        │   Authorization: Bearer  │  UPSERT                │
  └──────────────────────┘                          └──────────┬─────────────┘
                                                               │ Supabase REST
  ┌──────────────────────┐   X-Device-Id            (Secret-Key, umgeht RLS)
  │  Flutter-App OPAPP   │ ───────────────────────▶ ┌──────────▼─────────────┐
  │  device_id lokal     │   POST /api/link/create  │  Supabase (Postgres)   │
  │  Konto-Screen        │   GET  /api/link/status  │  link_codes            │
  │  Erfolge-Tracker     │   GET  /api/achievements │  device_links          │
  │                      │   POST /api/achievements │  achievements_master   │
  │                      │        /manual           │  user_achievements     │
  └──────────────────────┘                          └────────────────────────┘
```

Die App spricht nie direkt mit den Tabellen (RLS sperrt `anon`), sondern immer
über den Worker. Einzige Ausnahme laut RLS: `achievements_master` ist öffentlich
lesbar (reiner Katalog, keine Nutzerdaten).

## 2. Datenfluss

**Verknüpfen**
1. App erzeugt beim ersten Start eine zufällige `device_id` (UUID v4,
   `shared_preferences`) – kein Login.
2. Konto-Screen → `POST /api/link/create {device_id}` → 6-stelliger Code,
   10 Minuten gültig, pro Gerät immer nur ein aktiver Code.
3. Spieler tippt im Spiel `/opapp link 123456`. Die Mod sendet Code + eigenen
   Spielernamen/UUID an `POST /api/link`.
4. Worker löscht den Code atomar (Einmalverwendung), erzeugt einen Token
   (256 Bit), speichert nur dessen SHA-256-Hash in `device_links` und gibt den
   Klartext-Token einmalig zurück. Die Mod legt ihn in `config/opapp.json` ab.
5. App fragt `GET /api/link/status` und zeigt „Verbunden als <Name>“.

**Sync (Auto-Discovery)**
1. Spieler öffnet `/erfolge` (oder `/a`) und klickt eine Kategorie.
2. Die Mod liest passiv Fenstertitel, Item-Namen und Lores (kein Klicken,
   keine Pakete) und schickt die Aufgaben der Seite per `POST /api/sync`.
3. Worker legt unbekannte Aufgaben per UPSERT in `achievements_master` an und
   überschreibt den Stand des Geräts in `user_achievements` (Server-Wahrheit).
4. Zwischen zwei Scans zählt die Mod erkennbare Blöcke lokal im Arbeitsspeicher
   weiter und sendet erst bei Zielwert, Menü schließen oder Ausloggen.

**Anzeigen**
`GET /api/achievements?menu=erfolge` liefert Katalog + eigenen Fortschritt in
einer Liste (Worker verschmilzt `achievements_master` und `user_achievements`).
Manuelles Abhaken: `POST /api/achievements/manual {id, done}`.

## 3. Datenmodell (Supabase, siehe `supabase/0001_erfolge.sql`)

| Tabelle | Zweck | Wichtige Spalten |
|---|---|---|
| `link_codes` | kurzlebige Codes | `code` (PK), `device_id`, `expires_at` |
| `device_links` | Gerät ↔ Mod | `device_id` (PK), `token_hash` (unique), `mc_name`, `last_sync_at` |
| `achievements_master` | selbstlernender Katalog | `id` (PK), `menu`, `category`, `name`, `goal`, `icon`, `sort_order` |
| `user_achievements` | Fortschritt je Gerät | PK `(device_id, achievement_id)`, `progress`, `done` (0/1), `done_at`, `source` (`mod`/`manual`) |

- Alles nur `text`/`bigint`/`smallint`, Zeitstempel in Unix-Millisekunden.
- `achievements_master.id` = `<menu>:<kategorie-slug>:<name-slug>`, z. B.
  `erfolge:miner:kohlenoob`. Der Worker bildet die ID selbst aus Kategorie und
  Name – die Mod muss sie nicht kennen.
- `icon` (z. B. `coal_ore`) kommt vom Menü-Item; die App kann damit das lokale
  Minecraft-Icon (`assets/icons/minecraft/`) anzeigen.
- `sort_order` = Slot im Menü, damit die App die Stufen in Spiel-Reihenfolge
  zeigt (Kohlenoob → Kohleklopper → Kohlemeister).
- Konfliktregel: Die Mod überschreibt immer (Server-Wahrheit). Manuelles
  Abhaken ändert nur `done`/`source`; ein vorhandener Fortschritt bleibt.

## 4. API-Vertrag

| Methode + Pfad | Auth | Body → Antwort |
|---|---|---|
| `POST /api/link` | – (IP-Bremse) | `{code, mc_uuid?, mc_name?}` → `{ok, token, mc_name}` |
| `POST /api/sync` | `Authorization: Bearer <token>` | siehe unten → `{ok, menu, accepted, rejected}` |
| `POST /api/link/create` | – | `{device_id}` → `{code, expires_at}` |
| `GET /api/link/status` | `X-Device-Id` | → `{linked, mc_name, linked_at, last_sync_at}` |
| `POST /api/link/unlink` | `X-Device-Id` | → `{ok}` (Token sofort ungültig, Fortschritt bleibt) |
| `GET /api/achievements?menu=erfolge` | `X-Device-Id` | → `{menu, achievements:[{id, category, name, goal, icon, sort, progress, done, done_at, source}]}` |
| `POST /api/achievements/manual` | `X-Device-Id` | `{id, done}` → `{ok}` |

Fehler kommen als `{"error":"<code>"}` mit passendem HTTP-Status
(`invalid_token` 401, `too_many_attempts` 429, `code_unknown_or_expired` 404 …).
Bei **401** auf `/api/sync` muss die Mod den Token verwerfen und im Chat auf
`/opapp link` hinweisen.

**`POST /api/sync` – Beispiel**

```json
{
  "menu": "erfolge",
  "client": "opapp-mod/1.0.0",
  "mc_name": "Spielername",
  "entries": [
    { "category": "Miner", "name": "Kohlenoob",
      "goal": 100, "progress": 42, "done": false,
      "icon": "coal_ore", "slot": 10 }
  ]
}
```

Limits: max. 300 Einträge und 64 KB pro Request, Name ≤ 60, Kategorie ≤ 40
Zeichen. Farbcodes (`§x`) entfernt der Worker zusätzlich selbst.

## 5. Modularität für /jobs, /mobdex, /logbuch

- **Worker:** `MENU_HANDLERS` in `src/achievements.js` ordnet `menu` einem
  Handler zu. Neues Menü = ein Handler + ein Eintrag. `/api/sync`, Token und
  Verknüpfung bleiben unverändert. Der Katalog hat bereits die Spalte `menu`.
- **Mod:** Jedes Menü ist ein `MenuScanner` (Interface). Der
  `ScreenWatcher` prüft pro Tick nur, ob ein Container-Screen offen ist, und
  fragt die registrierten Scanner, ob sie ihn kennen. Neues Menü = neue
  Scanner-Klasse + eine Zeile in `MenuScannerRegistry`.
- **App:** Der Erfolge-Tracker liest über `?menu=` – ein weiteres Menü
  braucht nur einen weiteren Screen, keinen weiteren Endpunkt.

## 6. Geplanter Aufbau der Mod (Paket `de.opapp`)

```
src/main/java/de/opapp/
├─ OpappMod.java                      Einstieg (ClientModInitializer)
├─ config/OpappConfig.java            config/opapp.json (Token, Schalter)
├─ net/OpappApi.java                  HttpClient.sendAsync (nie im Render-Thread)
├─ command/OpappCommand.java          /opapp link <code> | status | unlink | debug
├─ scan/MenuScanner.java              Interface für Menü-Scanner
├─ scan/MenuScannerRegistry.java      Liste der Scanner
├─ scan/ScreenWatcher.java            Tick-basiert, passiv, 0 FPS-Impact
├─ scan/TaskEntry.java                eine gelesene Aufgabe
├─ scan/erfolge/ErfolgeScanner.java   /erfolge + /a
├─ scan/erfolge/TaskLoreParser.java   Lore → Fortschritt/Ziel/Status
├─ track/BlockCounter.java            Hintergrund-Zähler (Speicher)
└─ track/ProgressStore.java           erkannte Aufgaben + Zählerstände
src/main/resources/fabric.mod.json
```

**Lore-Regeln (eigene Umsetzung nach dem Muster von QuestLore):**
1. Zeile mit „Fortschritt“ und `x / y` → laufende Aufgabe (Punkte/Kommas als
   Tausendertrenner werden entfernt).
2. Zeile mit „abgeschlossen“ und `N von M` → vermutlich eine
   **Bereichs-/Kategorie-Zusammenfassung** (in QuestLore als `area` markiert).
   Solche Einträge wandern **nicht** in den Katalog, damit keine Pseudo-Aufgaben
   entstehen.
3. Zeile mit „achievement abgeschlossen“ → erledigte Aufgabe, 1/1.
4. Sonst irgendeine `x / y`-Zeile als Rückfall.

Ich übernehme den dekompilierten Code nicht 1:1, sondern schreibe die Logik neu
(sauberer lesbar, ohne fremde Variablennamen). Das vermeidet Lizenzprobleme mit
dem Quellcode einer anderen Mod.

**Fenstertitel → Kategorie:** Die genaue Titel-Schreibweise von OPSUCHT kenne
ich nicht. Deshalb gilt: Die Mod wertet Container-Screens nur aus, solange eine
„Erfolge-Sitzung“ läuft (gestartet durch `/erfolge` bzw. `/a`, beendet beim
Schließen des Menüs). Der Kategoriename ist der Titel ohne Präfix wie „Erfolge“
und ohne Trennzeichen. Mit `/opapp debug` gibt die Mod Titel, Items und
erkannte Aufgaben im Chat aus – damit lässt sich das beim ersten Test prüfen
und bei Bedarf in einer Zeile nachjustieren.

**Hintergrund-Zähler:** Jede eingelesene Aufgabe bekommt (falls erkennbar) eine
Menge zu zählender Blöcke – zuerst aus dem Menü-Icon (`coal_ore` →
`coal_ore` + `deepslate_coal_ore`), ersatzweise aus Namens-Stichworten
(„Kohle“, „Stein“, „Deepslate“, „Diorit“, „Granit“ …). Gezählt wird mit dem
Client-Event für abgebaute Blöcke, rein im Arbeitsspeicher. Gesendet wird bei
Zielwert, Menü schließen und Ausloggen. Der Zähler ist eine **Schätzung**
(OPSUCHT kann anders zählen, z. B. Custom-Enchants); jeder Scan von `/erfolge`
korrigiert den Stand wieder auf die Server-Wahrheit.

## 7. Geplante App-Änderungen

| Datei | Änderung |
|---|---|
| `lib/core/api_constants.dart` | Erfolge-Endpunkte |
| `lib/core/app_router.dart` | Routen `account`, `achievements`; Route `commands` entfällt |
| `lib/screens/settings_screen.dart` | „Konto“ → `AppRoutes.account` statt Platzhalter |
| `lib/screens/help_screen.dart` | „Server Commands“ + „Restriktionen“ raus, Karte „Erfolge“ rein |
| `lib/screens/account_screen.dart` (neu) | „Minecraft verbinden (OPAPP Mod)“ |
| `lib/screens/achievements_screen.dart` (neu) | Kategorien, Fortschrittsbalken, manuelles Abhaken |
| `lib/data/models/achievement.dart` (neu) | Modell |
| `lib/data/repositories/device_id_repository.dart` (neu) | `device_id` erzeugen/speichern |
| `lib/data/repositories/link_repository.dart` (neu) | Code erzeugen, Status, Trennen |
| `lib/data/repositories/achievement_repository.dart` (neu) | laden + manuell abhaken |
| zu löschen | `commands_screen.dart`, `help/command_model.dart`, `help/commands_data.dart` |

## 8. Entscheidungen, die über deine Vorgabe hinausgehen

1. **Vierte Tabelle `device_links`.** Du hattest drei Tabellen genannt. Der
   Token braucht aber einen Platz, und „Trennen“/Status brauchen eine Zeile pro
   Gerät. Alternative wäre, die Token-Spalten in `link_codes` zu quetschen –
   das macht Aufräumen und Trennen unnötig kompliziert.
2. **Zusätzliche Endpunkte** (`/api/link/create`, `/status`, `/unlink`,
   `/api/achievements`, `/manual`). Die App hat nur den öffentlichen Key und
   darf deshalb nicht direkt in die Tabellen schreiben – ohne diese Routen
   könnte sie keinen Code erzeugen.
3. **Supabase statt D1 im Worker.** Dein Worker nutzt bisher D1 und KV.
   Erfolge liegen bewusst in Supabase (wie von dir gewünscht) und belasten
   damit das D1-Tageslimit nicht.
4. **Neuer Secret `SUPABASE_SERVICE_KEY`** im Worker (siehe Einrichtung).
5. **Brute-Force-Bremse** für `/api/link`: max. 10 Fehlversuche pro IP und
   10 Minuten, gezählt in der bestehenden `HEALTH_KV` (nur Fehlversuche
   schreiben, das KV-Limit bleibt unberührt).

## 9. Bekannte Grenzen

- **`device_id` ist das Geheimnis der App.** Wer sie kennt, kann Fortschritt
  lesen/ändern. Sie verlässt das Gerät nie außer als Header zum Worker; die
  Daten sind unkritisch (Spielfortschritt).
- **Katalog-Vergiftung:** Jeder verknüpfte Nutzer könnte Quatsch-Aufgaben
  melden. Gegenmaßnahmen: Längen-/Wertebereichs-Prüfung, Limit pro Request,
  Verknüpfung nur per Code. Falls das zum Problem wird, kann der Worker später
  Aufgaben erst ab 2 unabhängigen Meldungen anzeigen.
- **Code-Raten:** 1 Mio. mögliche Codes, 10 Minuten Gültigkeit, 10 Versuche je
  IP – bei vielen wechselnden IPs theoretisch möglich, praktisch unrealistisch.
- **Zähler ungenau:** siehe oben, Scan von `/erfolge` korrigiert.
- Die Mod sendet nur, wenn ein Token vorhanden ist; ohne Verknüpfung passiert
  nichts (kein Netzwerkverkehr).
