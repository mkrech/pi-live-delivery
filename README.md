# pi-live-delivery

Eine pi-Erweiterung: pi liefert eine längere Aufgabe in **lauffähigen, getaggten Versionen**
innerhalb eines **Zeitbudgets**. Du schaust zu, probierst Versionen aus und schreibst Feedback ins
Fenster. Zusammen mit [pier](https://github.com/July24/pier) bauen Subagents unabhängige Teile
parallel in eigenen Worktrees, und ein Reviewer prüft die Versionen vor der Lieferung.

Konzept nach dem [Qwen Live Delivery Plugin](https://github.com/QwenLM/Qwen-Live-Delivery-Plugin)
(Codex), neu geschrieben für pi. Kein Server, kein Dashboard: Den Fortschritt zeigen pier
(`/todos`, `/pier-tree`), die Herdr-App und die Statuszeile `LD · medium · v2 · 12 Min übrig`.

## Installieren

Voraussetzungen: Node ≥ 22, pi ≥ 1.5, git. Für Subagents: pier in einem herdr-core-Terminal.

### Aus GitHub

pi klont das Repo selbst. Fest auf eine Version (empfohlen):

```sh
pi install git:github.com/mkrech/pi-live-delivery@v0.2.0
```

Immer der aktuelle Stand von `main`:

```sh
pi install git:github.com/mkrech/pi-live-delivery
```

| Variante | Befehl |
|---|---|
| Nur für das aktuelle Projekt (schreibt `.pi/settings.json`) | `pi install -l git:github.com/mkrech/pi-live-delivery@v0.2.0` |
| Einmal ausprobieren, ohne zu installieren | `pi -e git:github.com/mkrech/pi-live-delivery@v0.2.0` |
| Aktualisieren | `pi update --extensions` (ein fester Tag bleibt fest; für eine neue Version den neuen Tag installieren) |
| Prüfen | `pi list`, danach zeigt `/ld status` in pi `pi-live-delivery 0.2.0 (…)` |
| Deinstallieren | `pi remove git:github.com/mkrech/pi-live-delivery@v0.2.0` |

### Aus einem lokalen Checkout

Für die Entwicklung:

```sh
git clone https://github.com/mkrech/pi-live-delivery.git
cd pi-live-delivery
npm install --ignore-scripts      # nur für Tests/Typecheck nötig
pi install ./                      # registriert Erweiterung + Skill
```

Deinstallieren: `pi remove <pfad>/pi-live-delivery`.

Statt für alle Projekte kannst du den lokalen Checkout auch pro Projekt über `.pi/settings.json`
laden (ein Projekt-Eintrag ersetzt einen persönlichen):

```json
{ "packages": ["../pfad/zu/pi-live-delivery"] }
```

## Benutzen

```text
/ld Todo-CLI in Python mit add, list, done 20m
```

| Befehl | Wirkung |
|---|---|
| `/ld <aufgabe> [20m]` | Lauf starten. Prüft git (bietet `git init` und einen Ausgangs-Commit an) |
| `/ld <aufgabe> 20m fast\|medium\|strong` | Modus: `fast` ohne Reviewer, `medium` (Standard) ein Reviewer vor der letzten Version, `strong` Reviewer vor jeder Version |
| `/ld <aufgabe> 20m tdd` | Lauf im TDD-Modus: Tests zuerst (siehe unten); kombinierbar mit jedem Modus, z. B. `strong tdd` |
| `/ld mode <modus>` | Modus mitten im Lauf wechseln; der Agent bekommt die neue Regel sofort |
| `/ld status` | Restbudget, Plan, Versionen, offenes Feedback, geladener Stand der Erweiterung (`pi-live-delivery 0.2.0 (0663bfa)`, `+` = nicht committet) |
| `/ld budget 30m` | Gesamtbudget ändern |
| `/ld stop` | Abschluss anfordern: letzte Version, dann `ld_done` |
| `/ld versions` | gelieferte Versionen |
| `/ld versions 2` | v2 als Worktree neben dem Repo auschecken (`<repo>-ld-v2`) und das Vorschau-Kommando zeigen |
| `/ld board` | Übersicht des Laufs in einem eigenen Fenster neben pi: Ziel, Modus, Restbudget, woran gerade gebaut wird, **alle Versionen** (neueste oben) und offenes Feedback. In herdr-core über `hc run` im selben Tab, im klassischen herdr per Fensterteilung; sonst nennt es das Kommando |

Ein neuer Lauf im selben Repo **zählt weiter**: Gibt es schon die Tags `ld/v1`…`ld/vN`, startet er
bei v(N+1) und lässt die alten Tags unangetastet. Ein zweiter Lauf kollidiert so nie mit dem ersten,
und `/ld versions <n>` checkt auch Versionen aus früheren Läufen aus (Rückgriff auf den Repo-Tag).

Alles, was du während eines Laufs ins Fenster tippst, gilt als **Feedback**. Es fließt in die
nächste Version ein und wird beim nächsten `ld_publish` als erledigt markiert. Reine
Weiter-Nachrichten (`weiter`, `mach weiter`, `ok`, `go on`, …) starten den Agent nur wieder und
zählen nicht als Feedback.

Die Übersicht gibt es auch ohne pi, z. B. in einem beliebigen Terminal:

```sh
node <pfad>/pi-live-delivery/bin/ld-status.ts --watch [projektordner]
```

Sie liest `.ld/state.json`, zeichnet sich bei jeder Änderung neu und zeigt auch beendete Läufe.

## Was die Erweiterung tut

| Teil | Verhalten |
|---|---|
| `ld_begin` | Ziel und Versionsplan festhalten (auch ohne `/ld` aufrufbar, dann mit `goal`/`budget`/`mode`/`tdd`); im TDD-Modus auch `testCommand` |
| `ld_red` | TDD: die neuen Testdateien als Rot-Schritt committen (`ld: vN rot – …`). Nur Testdateien dürfen geändert sein, die Tests müssen fehlschlagen |
| `ld_publish` | `git add -A`, Commit `ld: vN – …`, annotierter Tag `ld/vN`, Diffstat zur Vorversion. Im TDD-Modus: braucht den Rot-Schritt, führt die Tests aus und liefert nur bei grün; geänderte rote Tests nur mit `testChangeReason`, ohne Rot-Schritt nur mit `withoutTest` |
| `ld_status` | Status für den Agent |
| `ld_done` | Lauf mit Fazit beenden |
| Weitermachen | Hook `agent_before_settle`: Solange Budget übrig ist, kommt eine Weiter-Nachricht |
| Abschluss | Budget um oder `/ld stop`: genau eine Abschluss-Nachricht, danach endet der Lauf. Arbeitet der Agent über das Budget hinaus, wird sie nach dem nächsten Tool-Aufruf mitten in die Arbeit eingespielt. Kommt 3 Min nach der Abschluss-Nachricht kein `ld_done`, bricht live-delivery den Agent ab und schließt den Lauf (nicht Geliefertes bleibt unkommittet liegen) |
| Prompt | Während eines Laufs: Ziel, Restbudget, Modus und Arbeitsregeln im Systemprompt |
| Zustand | Session-Einträge (übersteht `/resume`), Kopie in `.ld/state.json` (nie committet) |
| Sperre | Ein Lauf pro Arbeitsstand: `.ld/lock` (Lauf, Session, Prozess, Lebenszeichen). Eine zweite pi-Session im selben Checkout kann keinen Lauf starten, und `ld_publish` liefert nicht, wenn ein anderer Lauf die Sperre hat. Verwaiste Sperren (Prozess beendet oder 10 Min ohne Lebenszeichen) übernimmt `/ld` nach Rückfrage. Für paralleles Arbeiten einen eigenen Worktree nehmen |
| Geladener Stand | pi lädt die Erweiterung nur beim Start. Sind die Dateien seitdem geändert, warnt `/ld status`, und `/ld` fragt vor dem Start nach. Nach Änderungen pi in **allen** Tabs neu starten |
| Session-Name | Beim Start heißt die Session `LD · <Ziel>`, damit `/resume` sie von den Sessions der pier-Worker (Reviewer, Builder) unterscheidet |

Schutzregeln beim Weitermachen:

- kein Weiter nach Abbruch (Esc) oder Fehler,
- kein Weiter, wenn eine andere Erweiterung schon weitermacht (z. B. pier),
- kein Weiter, wenn die letzte Antwort mit einer **Frage an dich** endet,
- nach 2 Weiter-Runden ohne jede Tool-Aktivität pausiert die Schleife (Hinweis in der UI); deine
  nächste Nachricht startet sie wieder,
- in pier-Workern (`PI_HERDR_SUBAGENT=1`) ist die Erweiterung komplett passiv.

## Was wann

| Situation | Einstellung |
|---|---|
| Prototyp, Ausprobieren, Wegwerfcode | `/ld <aufgabe> 20m fast` – kein Reviewer, keine Fragen, viele kleine Versionen |
| Normale Arbeit mit echten Entscheidungen | erst ein Interview, das Anforderungs-Dokumente schreibt (siehe unten), dann `/ld <aufgabe> 20m medium` |
| Logik, auf die man sich verlassen muss, viele Versionen | Interview, dann `/ld <aufgabe> 30m strong` – ein Reviewer vor jeder Version |
| „Tests zuerst“ soll in der git-Geschichte nachweisbar sein | `tdd` dazu, z. B. `/ld <aufgabe> 20m medium tdd` – Test-Schreiber pro Version, `ld_red`, grün vor dem Liefern |

Vergleich der letzten drei Testläufe mit derselben Aufgabe (einer Taschenrechner-CLI):

| | fast | medium + TDD | Grillen + medium |
|---|---|---|---|
| Klären vorher | – | – | 3 Runden, ca. 6 Min, Uhr steht |
| Laufzeit | 3 Min | 18 Min | 15 Min |
| Versionen | 4 | 3 | 3 |
| Fragen während des Laufs | 0 (Modell entscheidet) | 6 | 0 (die Docs decken es ab) |
| Tests | 7 | 67 | 86 |
| Reviewer-Funde behoben | – | – | 4 Blocker |
| Entscheidungen festgehalten | nein | nur im Chat | `GLOSSARY.md` + ADR mit Begründung und Alternativen |
| Aufbau | eine Datei | eine Datei | Paket mit Modulen, `pyproject.toml` |
| Prozent | `200+10%` = 220 | `200+10%` = 220 | durchdacht inkl. Sonderfall `50+(10%)` = 50.1 |

Vorab zu entscheiden lohnt sich, wenn es echte Wahlmöglichkeiten gibt: Die Fragen kommen
zusammenhängend und in der richtigen Reihenfolge statt verstreut über die Versionen, der Lauf wird
nicht unterbrochen, und die Antworten bleiben im Repo für spätere Läufe und Reviewer. Nach einem
Interview ist TDD optional – die Dokumente legen schon fest, was gelten soll. Das beruht auf wenigen
Läufen mit einem Modell (DeepSeek V4.1 Flash), ist also eine Tendenz und keine Messung.

## Anforderungs-Dokumente

Liegen `SPEC.md`, `GLOSSARY.md` oder `docs/adr/*.md` im Repo, nennt live-delivery sie im
Startauftrag, im Systemprompt und in `/ld status`, und der Skill behandelt sie als Anforderungen für
Plan, Bau, Tests und Review: Der Agent fragt nur nach dem, was dort offen bleibt, und dein Feedback
hat Vorrang vor einem Dokument (das dann angepasst wird). Während eines Laufs geschriebene Dokumente
werden beim nächsten Durchgang erkannt.

Wie die Dokumente entstehen, entscheidest du – von Hand oder mit einem Interview-Skill vor dem Lauf,
zum Beispiel Matt Pococks `grill-with-docs` (keine Voraussetzung):

```text
/skill:grill-with-docs Taschenrechner als Python-CLI: Grundrechenarten, Klammern, Prozent, Verlauf – nur klären und dokumentieren, nichts bauen
/ld Taschenrechner nach GLOSSARY.md und docs/adr 20m medium
```

Sag ausdrücklich dazu, dass das Interview nur klären und dokumentieren soll. Sonst nimmt der
Interview-Agent dein letztes „ja“ womöglich als Startsignal und schreibt schon vor dem Lauf Tests
und Code – die landen dann im Ausgangs-Commit des Laufs. Passiert es trotzdem: mit Esc anhalten,
alles außer den Dokumenten entfernen, dann `/ld` starten.

## Modi

| Modus | Reviewer |
|---|---|
| `fast` | keiner – der Agent testet selbst und liefert |
| `medium` | **einer pro Lauf**, vor dem `ld_publish` der letzten Version |
| `strong` | vor **jedem** `ld_publish` ab v2 (bei der ersten Version optional) |

Der Modus ist unabhängig von TDD und lässt sich mitten im Lauf mit `/ld mode <modus>` wechseln.

## TDD-Modus

`/ld Taschenrechner als Python-CLI 20m tdd` – pro Version schreibt ein Test-Schreiber-Subagent
zuerst die Tests (Verhalten von außen, Seiteneffekte umgeleitet). Mehrdeutigkeiten, die das Ergebnis
ändern, kommen als höchstens wenige Fragen an dich, in einer Runde pro Version; Details wie Wortlaut
oder Formatierung entscheidet der Test-Schreiber als Annahme. Der Haupt-Agent ruft `ld_red` auf (nur
Testdateien, Tests rot → eigener Commit), baut bis grün, ohne die Tests zu ändern, und liefert mit
`ld_publish` (das die Tests ausführt). Die git-Geschichte zeigt pro Version erst `ld: vN rot – …`,
dann `ld: vN – …`. Immer nur eine Version zur Zeit: Der Test-Schreiber für die nächste Version
startet erst, wenn die laufende geliefert ist.

## Skill

`skills/live-delivery/SKILL.md` beschreibt die Arbeitsweise: minimale v1, jede Version bauen →
testen → Review (je nach Modus) → `ld_publish`, Builder-Subagents ab v2 mit `isolate`, höchstens 3
Worker, der TDD-Ablauf mit Vorlage für den Test-Schreiber und die Regeln für den Abschluss.
Anpassen ohne Code-Änderung.

## Entwickeln

```sh
npm test           # node --test (Kernlogik, git gegen Wegwerf-Repos, Erweiterung mit Mock-pi)
npm run typecheck  # tsc gegen die pi-Typen
```

| Datei | Inhalt |
|---|---|
| `src/core.ts` | reine Logik: Zustand, Budget, Weiter-Entscheidung, Modi, TDD, Texte |
| `src/git.ts` | git: Repo-Prüfung, Commit, Tag, Worktree, Testlauf, Rot-Commit |
| `bin/ld-status.ts` | Übersicht des Laufs außerhalb von pi (`/ld board`) |
| `src/build-info.ts` | geladener Stand: Version, Commit, Änderungen seit dem Start von pi |
| `src/index.ts` | Verdrahtung mit pi: Befehl, Tools, Hooks |
| `ld-briefing.md` | Vorgeschichte, Entscheidungen, offene Punkte |

## Bewusst nicht drin

Browser-Dashboard / herdr-Board, eigene Feedback-Weiterleitung an einzelne Worker (läuft über den
Master mit `subagent send`), Tester-Skill `validate-version`, SQLite.

## Lizenz

MIT – siehe [LICENSE](LICENSE).
