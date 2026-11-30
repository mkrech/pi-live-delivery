# pi-live-delivery

pi-Erweiterung: pi liefert eine längere Aufgabe in **lauffähigen, getaggten Versionen**
innerhalb eines **Zeitbudgets**. Du schaust zu, probierst Versionen aus und schreibst Feedback
ins Fenster. Zusammen mit [pier](../pier) bauen Subagents unabhängige Teile parallel in eigenen
Worktrees, und ein Reviewer prüft jede Version vor der Lieferung.

Konzept nach dem [Qwen Live Delivery Plugin](https://github.com/QwenLM/Qwen-Live-Delivery-Plugin)
(Codex), neu geschrieben für pi. Kein Server, kein Dashboard: Fortschritt zeigen pier
(`/todos`, `/pier-tree`), die Herdr-App und die Statuszeile `LD · v2 · 12 Min übrig`.

## Installieren

Voraussetzungen: Node ≥ 22, pi ≥ 1.5, git. Für Subagents: pier im herdr-core-Terminal.

```sh
cd ~/_work/_code/pi-pier-test/live-delivery
npm install --ignore-scripts      # nur für Tests/Typecheck nötig
pi install ./                      # registriert Erweiterung + Skill
```

Deinstallieren: `pi remove <pfad>/live-delivery`.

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
| `/ld status` | Restbudget, Plan, Versionen, offenes Feedback, geladener Stand der Erweiterung (`pi-live-delivery 0.2.0 (2e7cc8f)`, `+` = nicht committet) |
| `/ld budget 30m` | Gesamtbudget ändern |
| `/ld stop` | Abschluss anfordern: letzte Version, dann `ld_done` |
| `/ld versions` | gelieferte Versionen |
| `/ld versions 2` | v2 als Worktree neben dem Repo auschecken (`<repo>-ld-v2`) und Vorschau-Kommando zeigen |

Ein neuer Lauf im selben Repo **zählt weiter**: existieren schon Tags `ld/v1`…`ld/vN`, startet er
bei v(N+1), und die alten Tags bleiben unangetastet. So kollidiert ein zweiter Lauf nicht mit dem
ersten, und `/ld versions <n>` checkt auch Versionen aus früheren Läufen aus (Fallback auf den
Repo-Tag).

Alles, was du während eines Laufs normal ins Fenster tippst, gilt als **Feedback**. Es fließt in
die nächste Version ein und wird beim nächsten `ld_publish` als erledigt markiert.

## Was die Erweiterung tut

| Teil | Verhalten |
|---|---|
| `ld_begin` | Ziel + Versionsplan festhalten (auch ohne `/ld` aufrufbar, dann mit `goal`/`budget`); im TDD-Modus auch `testCommand` |
| `ld_red` | TDD: neue Testdateien als Rot-Schritt committen (`ld: vN rot – …`). Nur Testdateien geändert, Tests müssen fehlschlagen |
| `ld_publish` | `git add -A`, Commit `ld: vN – …`, annotierter Tag `ld/vN`, Diffstat zur Vorversion. Im TDD-Modus: braucht den Rot-Schritt, führt die Tests aus, liefert nur bei grün; geänderte rote Tests nur mit `testChangeReason`, ohne Rot-Schritt nur mit `withoutTest` |
| `ld_status` | Status für den Agent |
| `ld_done` | Lauf beenden mit Fazit |
| Weitermachen | Hook `agent_before_settle`: solange Budget übrig ist, kommt eine Weiter-Nachricht |
| Abschluss | Budget um oder `/ld stop`: genau eine Abschluss-Nachricht, danach endet der Lauf. Arbeitet der Agent über das Budget hinaus, wird sie nach dem nächsten Tool-Aufruf als Steer eingespielt. Kommt 3 Min nach der Abschluss-Nachricht kein `ld_done`, bricht live-delivery den Agent ab und schließt den Lauf (nicht Geliefertes bleibt unkommittet liegen) |
| Prompt | Während eines Laufs: Ziel, Restbudget, Arbeitsweise im Systemprompt |
| Zustand | Session-Einträge (übersteht `/resume`), Kopie in `.ld/state.json` (nie committet) |
| Sperre | Ein Lauf pro Arbeitsstand: `.ld/lock` (Lauf, Session, Prozess, Lebenszeichen). Eine zweite pi-Session im selben Checkout kann keinen Lauf starten und `ld_publish` liefert nicht, wenn ein anderer Lauf die Sperre hat. Verwaiste Sperren (Prozess beendet oder 10 Min ohne Lebenszeichen) übernimmt `/ld` nach Rückfrage. Parallel arbeiten: eigener Worktree |
| Geladener Stand | pi lädt die Erweiterung nur beim Start. Sind die Dateien seitdem geändert, warnt `/ld status`, und `/ld` fragt vor dem Start nach. Nach Änderungen pi in **allen** Tabs neu starten |
| Session-Name | Beim Start heißt die Session `LD · <Ziel>`, damit `/resume` sie von den Sessions der pier-Worker (Reviewer, Builder) unterscheidet |

Schutzregeln beim Weitermachen:

- kein Weiter nach Abbruch (Esc) oder Fehler,
- kein Weiter, wenn eine andere Erweiterung schon weitermacht (z. B. pier),
- kein Weiter, wenn die letzte Antwort mit einer **Frage an dich** endet,
- nach 2 Weiter-Runden ohne jede Tool-Aktivität pausiert die Schleife (Hinweis in der UI);
  deine nächste Nachricht startet sie wieder,
- in pier-Workern (`PI_HERDR_SUBAGENT=1`) ist die Erweiterung komplett passiv.

## TDD-Modus

`/ld Taschenrechner als Python-CLI 20m tdd` – pro Version schreibt ein Test-Schreiber-Subagent
zuerst die Tests (Verhalten von außen, Seiteneffekte umgeleitet, mehrdeutige Anforderungen als
Fragen an dich). Der Haupt-Agent ruft `ld_red` auf (nur Testdateien, Tests rot → eigener Commit),
baut bis grün, ohne die Tests zu ändern, und liefert mit `ld_publish` (Tests werden ausgeführt).
Die git-Geschichte zeigt pro Version erst `ld: vN rot – …`, dann `ld: vN – …`.

## Skill

`skills/live-delivery/SKILL.md` beschreibt die Arbeitsweise: minimale v1, jede Version bauen →
testen → Review-Subagent → `ld_publish`, Builder-Subagents ab v2 mit `isolate`, höchstens 3
Worker. Anpassen ohne Code-Änderung.

## Entwickeln

```sh
npm test           # node --test (Kernlogik, git gegen Wegwerf-Repos, Erweiterung mit Mock-pi)
npm run typecheck  # tsc gegen die pi-Typen
```

| Datei | Inhalt |
|---|---|
| `src/core.ts` | reine Logik: Zustand, Budget, Weiter-Entscheidung, Texte |
| `src/git.ts` | git: Repo-Prüfung, Commit, Tag, Worktree |
| `src/build-info.ts` | geladener Stand: Version, Commit, Änderungen seit dem Start von pi |
| `src/index.ts` | Verdrahtung mit pi: Befehl, Tools, Hooks |
| `ld-briefing.md` | Vorgeschichte, Entscheidungen, offene Punkte |

## Noch nicht drin (bewusst)

Browser-Dashboard / herdr-Board, eigene Feedback-Weiterleitung an einzelne Worker (läuft über
den Master mit `subagent send`), Tester-Skill `validate-version`, SQLite.
