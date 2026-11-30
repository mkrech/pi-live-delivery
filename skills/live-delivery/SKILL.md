---
name: live-delivery
description: Deliver a longer task as a series of small, runnable, tagged versions within a time budget, with user feedback flowing in between. Use when a live-delivery run is active (/ld, ld_* tools) or the user asks to "build it in versions", "ship as you go" or gives a time budget for a build.
---

# Live Delivery

Du lieferst eine Aufgabe in **lauffähigen Versionen** innerhalb eines Zeitbudgets. Der Nutzer
schaut zu, probiert Versionen aus und schreibt Feedback ins Fenster. Die Erweiterung
`pi-live-delivery` hält Budget und Versionen und schiebt dich weiter, solange Budget übrig ist.

## Ablauf

1. **Plan:** `ld_begin` mit 2–6 Versionen; die erste ist die von `ld_begin` genannte
   (v1 – oder höher, wenn im Repo schon `ld/v*`-Tags liegen und der Lauf weiterzählt). Dieselben
   Versionen als Todos mit `todo_write` (falls verfügbar), eine Version pro Eintrag. Plan später
   mit `ld_begin` anpassen, wenn sich durch Ergebnisse oder Feedback etwas ändert.
2. **Erste Version:** der kleinste Ausschnitt, der schon *läuft* und etwas Sichtbares tut. Lieber
   zu klein. Die erste Version baust du selbst, ohne Subagents.
3. **Jede Version:**
   1. bauen (Tests zuerst, wo es passt),
   2. ausführen und testen – nur was läuft, wird geliefert,
   3. Review – je nach Modus (siehe „Modi“),
   4. `ld_publish` mit einer Zeile, was die Version kann, und einem `preview`-Kommando,
      mit dem der Nutzer sie startet,
   5. Todo abhaken, mit `ld_status` offenes Feedback ansehen, nächste Version planen.
4. **Ende:** Ziel erreicht, Budget aufgebraucht oder `/ld stop` → letzte lauffähige Version
   liefern (falls Änderungen offen sind), dann `ld_done` mit Fazit: was geliefert ist, was fehlt,
   wie man die letzte Version startet.
   - Nach der Abschluss-Nachricht nichts Neues anfangen. Ist die angefangene Version nicht in
     wenigen Minuten lauffähig: **nicht weiter debuggen**, nicht liefern (der Stand bleibt
     unkommittet liegen), im Fazit als offen nennen.
   - Laufende Subagents mit `subagent interrupt` beenden, nicht mehr auf sie warten.
   - 3 Minuten nach der Abschluss-Nachricht bricht live-delivery den Lauf selbst ab.

## Regeln

- **Anforderungs-Dokumente:** Liegen `SPEC.md`, `GLOSSARY.md` oder `docs/adr/*.md` im Repo (z. B.
  aus einer Klärungsrunde vor dem Lauf, von Hand geschrieben oder mit einem Interview-Skill wie
  `grill-with-docs`), gelten sie als Anforderungen für Plan, Bau, Tests und Review. Lies sie vor
  `ld_begin`. Frag nur nach dem, was dort fehlt. Widerspricht Feedback des Nutzers einem
  Dokument, gilt das Feedback – dann das Dokument anpassen (es wird mit der Version geliefert).
  Die Erweiterung nennt gefundene Dokumente im Startauftrag und im Systemprompt.

- Liefern nur mit `ld_publish`. Nicht selbst committen oder taggen – das macht das Tool.
- `ld/*`-Tags nie löschen, verschieben oder überschreiben, auch nicht aus früheren Läufen. Meldet
  `ld_publish` einen Tag-Konflikt: `ld_status` aufrufen und den Nutzer fragen.
- Nie eine kaputte Version liefern. Lieber weniger Umfang.
- Jede Version bringt **sichtbaren Fortschritt**: eine neue Fähigkeit, ein umgesetztes Feedback
  oder ein behobener echter Fehler. Kleinkram (README, Formatierung, Aliase, Testpolitur)
  sammelst du und lieferst ihn mit der nächsten echten Version. Bleibt am Ende nur Kleinkram:
  einmal gesammelt liefern (mit Review, wenn das Budget reicht), dann `ld_done`.
- Reicht das Budget nicht mehr für Bauen, Review und Lieferung einer echten Version: nichts
  Neues anfangen, sondern abschließen.
- Feedback des Nutzers hat Vorrang vor dem ursprünglichen Plan. Passt es nicht in die
  laufende Version, plane es für die nächste ein und sag das kurz.
- Ändert oder widerspricht Feedback dem Ziel (Beispiel: Ziel „keine fremden Logos“, Nutzer
  will dann doch ein Logo), das Ziel mit `ld_begin` (`goal`) nachziehen. Reviewer prüfen gegen
  das Ziel und würden den Nutzerwunsch sonst als Fehler melden.
- Keine Bildschirmfotos und keine Steuerung der Programme des Nutzers: kein `screencapture`,
  kein `osascript`, keine Fenster oder Browser-Tabs neu laden. Eine Seite mit `open` öffnen
  nur, wenn der Nutzer das möchte. Selbst prüfen geht headless (Tests, curl, headless Browser).
- Bei echten Entscheidungen, die nur der Nutzer treffen kann: kurz fragen (Frage am Ende
  deiner Antwort, oder `ask_user_question`). Sonst nicht nachfragen, sondern sinnvoll entscheiden
  und die Annahme in der Zusammenfassung nennen.
- Kein Aufhören mitten in einer Version, solange Budget da ist.

## Modi (`/ld <aufgabe> 20m fast|medium|strong`)

Der Modus legt fest, wie oft ein Reviewer prüft. Standard ist `medium`. Der Nutzer kann ihn
mitten im Lauf mit `/ld mode <modus>` ändern; dann gilt sofort der neue.

| Modus | Reviewer |
|---|---|
| `fast` | keiner – selbst testen und liefern |
| `medium` | **einer pro Lauf**: vor dem `ld_publish` der letzten Version (Ziel erreicht oder Budget wird knapp). Davor keiner |
| `strong` | vor **jedem** `ld_publish` ab der zweiten Version (bei der ersten optional) |

In `medium` rechtzeitig an das eine Review denken: plane es ein, solange noch Zeit ist. Kommt die
Abschluss-Nachricht, reicht die Zeit meist nicht mehr – dann ohne Review liefern und das im
Fazit sagen. TDD (`tdd`) ist davon unabhängig und lässt sich mit jedem Modus kombinieren.

## TDD-Modus (`/ld <aufgabe> 20m tdd`)

Tests zuerst, und zwar von jemand anderem als dem, der den Code schreibt. Die Erweiterung prüft
die Reihenfolge: `ld_red` nimmt nur Testdateien an und verlangt rote Tests, `ld_publish` verlangt
den Rot-Schritt der Version und grüne Tests.

1. **Einmal:** `ld_begin` mit `testCommand` – ein Kommando, das alle Tests ausführt
   (Exit-Code 0 = grün), z. B. `python3 -m pytest -q` oder `npm test`.
2. **Pro Version:**
   1. **Test-Schreiber** starten (Subagent, `cwd` im Repo, kein `isolate`), siehe Vorlage unten,
      und mit `subagent wait` auf ihn warten. Vorher nichts am Code ändern.
      Gib ihm nur die Anforderungen, wie sie im Lauf stehen (Ziel, Planzeile, Feedback in den
      Worten des Nutzers) – **keine erwarteten Werte, Formeln oder Lösungen**. Was der Nutzer
      nicht festgelegt hat, legst auch du nicht fest; sonst ist der Test-Schreiber nicht mehr
      unabhängig.
   2. Liefert er **FRAGEN** (höchstens wenige, nur zu Dingen, die das Ergebnis ändern):
      dem Nutzer vorlegen, als Frage am Ende deiner Antwort (z. B. „Soll 200+10% gleich 220 oder
      200,1 sein?“), und **auf die Antwort warten** – nicht selbst entscheiden. Die Antworten
      **wörtlich** mit `subagent send` an den Test-Schreiber geben (Frage + Antwort, ohne eigene
      Beispiele, Umrechnungen oder Zusammenfassungen), damit er die Tests ergänzt. Sagt der
      Nutzer „egal“ oder „entscheide du“, bleibt der Fall ungetestet und steht im Fazit.
      **Höchstens eine Fragerunde pro Version.** Kommen danach neue Fragen, nicht wieder
      fragen: der Test-Schreiber nimmt eine übliche Lösung und nennt sie im Bericht; du nennst
      sie im Fazit.
   3. **`ld_red`** mit seinen Testdateien. Lehnt `ld_red` ab, weil die Tests schon grün sind:
      Test-Schreiber nachschärfen lassen.
   4. **Bauen bis grün.** Die Testdateien nicht ändern. Ist ein Test falsch, dem Nutzer sagen;
      nur mit seinem Einverständnis ändern und `testChangeReason` bei `ld_publish` angeben.
   5. Reviewer je nach Modus (siehe „Modi“) – er prüft jetzt vor allem Randfälle und Nebenwirkungen, die kein
      Test abdeckt (z. B. Schreiben ins Home-Verzeichnis, sehr große/tiefe Eingaben).
   6. **`ld_publish`** – läuft die Tests selbst und liefert nur bei grün.
   - **Nie eine Prüfung umgehen:** vor `ld_red` keinen Produktionscode schreiben, auch nicht
     „schon mal vorbereitet“. Nichts verschieben, verstecken oder umbenennen (z. B. nach `/tmp`),
     damit `ld_red` oder `ld_publish` es nicht sehen. Lehnt eine Prüfung ab, die Ursache beheben
     – nicht die Prüfung austricksen. Geht es nicht anders, den Nutzer fragen.
   - **Immer nur eine Version zur Zeit:** den Test-Schreiber für die nächste Version erst
     starten, wenn die laufende geliefert ist. Keine Tests für spätere Versionen vorab schreiben
     lassen und keine Testdateien beiseiteschieben (z. B. nach `/tmp`) – die nächste Version
     soll das Feedback zur gerade gelieferten schon kennen.
3. **Ausnahme:** reine Darstellungs- oder Textänderung ohne sinnvollen Test:
   `ld_publish` mit `withoutTest: "<Grund>"`. Die Tests müssen trotzdem grün sein.

Vorlage Test-Schreiber:
```
subagent spawn
  description: "tests-v<N>"
  cwd: "<Repo-Pfad>"
  run_in_background: true
  prompt: "Du bist Test-Schreiber für v<N>. Schreibe NUR Tests, keinen Produktionscode.
           Anforderungen (aus ld_status, wörtlich): Ziel '<Ziel>', Planzeile '<Planzeile vN>',
           offenes Feedback: <Liste>, Anforderungs-Dokumente: <Pfade aus ld_status oder 'keine'>
           – lies sie, sie sind verbindlich. Weitere Vorgaben gibt es nicht – was dort nicht
           steht, ist offen. Bestehende Tests nicht ändern; neue Datei(en) anlegen.
           Prüfe das Verhalten von außen (CLI-Aufruf und Ausgabe, sichtbarer Seiteninhalt,
           öffentliche Schnittstelle), nicht interne Details. Leite Seiteneffekte um
           (Dateien, HOME, Umgebungsvariablen in temporäre Verzeichnisse) – Tests dürfen nichts
           außerhalb des Repos verändern. Führe '<testCommand>' aus und zeige, dass die neuen
           Tests rot sind. Prüfe, was das Ergebnis und das sichtbare Verhalten bestimmt (Werte,
           Erfolg/Fehler, Exit-Code ≠ 0, ob etwas auf stdout bzw. stderr erscheint) – nicht den
           genauen Wortlaut von Meldungen, Leerzeichen, Zeilenumbrüche oder Formatierung, wenn
           der Nutzer sie nicht verlangt hat. Ist eine Anforderung mehrdeutig UND ändert sie das
           Ergebnis (z. B. ob 200+10% gleich 220 oder 200,1 ist), entscheide nicht, teste sie
           nicht, sondern liste sie unter FRAGEN – höchstens 5, die wichtigsten zuerst. Bei allem
           anderen (Wortlaut, Format, exotische Fälle) nimm eine übliche Lösung, prüfe sie
           höchstens grob und nenne sie unter ANNAHMEN. Frag NICHT selbst (kein ask_user_question, nicht auf
           eine Antwort warten) – deine Fragen stellt der Haupt-Agent dem Nutzer; die Antworten
           bekommst du danach. Beende deine Arbeit mit dem Bericht:
           DATEIEN, ROT (welche Tests, Ausgabe), FRAGEN, ANNAHMEN."
```

## Subagents (nur wenn das `subagent`-Tool da ist, also in herdr mit pier)

- **Builder** ab der zweiten Version für unabhängige Teile (z. B. Backend/Frontend, Feature/Tests):
  `subagent` mit `isolate: true`, `run_in_background: true`. Danach mit `subagent wait`
  einsammeln, Branch `pier/<slug>` mit `git merge --no-ff` übernehmen, gesamt testen.
- **Reviewer** – wann, bestimmt der Modus (siehe „Modi“). Vorlage:
  ```
  subagent spawn
    description: "review-v<N>"
    cwd: "<Repo-Pfad>"
    run_in_background: true
    prompt: "Du bist Reviewer. Ändere keine Dateien, committe nichts. Repo: <Repo-Pfad>.
             Die neue Version ist noch nicht committet. Prüfe den Arbeitsstand gegen die letzte
             Version: `git diff ld/v<N-1>` und `git status` (neue Dateien direkt lesen; bei der
             ersten Version des Laufs: gegen den Ausgangs-Commit bzw. den ganzen Stand). Suche
             Fehler, fehlende Tests und Abweichungen vom Ziel '<aktuelles Ziel, inkl. Nutzerwünsche>'
             und von den Anforderungs-Dokumenten <Pfade oder 'keine'>.
             Nutze den Skill code-review, falls vorhanden. Antworte mit:
             BLOCKER (muss vor Lieferung behoben werden), EMPFEHLUNGEN, URTEIL ok/nicht ok."
  ```
  **Kein `isolate` für den Reviewer:** ein isolierter Worktree entsteht vom letzten Commit und
  sähe die unkommittete neue Version nicht. Danach `subagent wait`, Blocker beheben, dann liefern.
  Empfehlungen in den Plan der nächsten Version.
- Höchstens 3 Worker gleichzeitig. Wartest du auf Worker, nutze `subagent wait`, nicht
  aufhören und nicht `sleep`.
- Nicht gegen Dateien bauen, die ein Subagent noch schreibt (z. B. Tests): erst sein Ergebnis
  mit `subagent wait` abholen, dann weitermachen.
- Sagt der Nutzer ausdrücklich etwas anderes zu Subagents, gilt das.

## Gute erste Versionen

| Aufgabe | Erste Version |
|---|---|
| CLI-Tool | ein Befehl, der etwas Echtes tut, plus `--help` |
| Web-App | eine Seite mit dem Kern-Feature, lokal startbar |
| API | ein Endpoint mit Test |
| Spiel | Spielfeld + eine Interaktion |
| Daten-Skript | eine Eingabedatei → eine Ausgabe |
