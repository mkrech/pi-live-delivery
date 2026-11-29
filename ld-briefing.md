# Briefing: pi-live-delivery

Ausgangspunkt für `/grill-with-docs`. Fasst zusammen, was vorab besprochen wurde.
Stand: 2026-11-28. Umgebung: pi ≥ 1.5, pier 0.6.1 (Dev-Modus aus `../pier`), herdr-core 0.1.22, Herdr-App, Node ≥ 22.

## Ziel

Eine eigene pi-Erweiterung `pi-live-delivery`, die neben pier läuft. pi arbeitet eine längere
Aufgabe in **lauffähigen Versionen** ab: v1 so klein wie möglich, jede weitere Version auf Basis
der echten Ergebnisse und des Nutzer-Feedbacks. Die Arbeit läuft innerhalb eines **Zeitbudgets**.

Vorbild ist das Konzept von https://github.com/QwenLM/Qwen-Live-Delivery-Plugin (für Codex CLI:
Skill `$ld:go`, MCP-Tools `ld_begin/ld_publish/ld_status/ld_done`, Lifecycle-Hooks, Browser-Workbench).
Übernommen wird nur das Konzept, kein Code.

## Getroffene Entscheidungen (als ADRs festhalten)

1. **git ist Pflicht.** Worktrees (pier `isolate`) und Versions-Tags brauchen git. `/ld` prüft beim
   Start: Repo vorhanden? Mindestens ein Commit (HEAD)? Nicht committete Änderungen? Bietet sonst
   `git init`, ersten Commit bzw. Commit vorhandener Änderungen an. Kein Remote nötig.
2. **Kein Server, kein Dashboard.** Fortschritt zeigen pier (Status-Widget, `/todos`, `/pier-tree`)
   und die Herdr-App (Seitenleiste). Ein Browser-Dashboard oder herdr-Board ist eine spätere Option.
3. **Zustand als JSON + Session.** `pi.appendEntry` (übersteht `/resume`) plus `.ld/plan.json`.
   Zugriff nur über `loadState`/`saveState`, damit später SQLite möglich bleibt.
4. **Keine Rollen, sondern Skill + Auftrag.** pier 0.6.1 hat kein Rollen-System mehr (D146), keine
   Tool-Beschränkung pro Worker. Ein Agent entsteht aus einem Skill und dem `prompt` beim
   `subagent spawn`.
5. **Nur Tools mit Präfix `ld_`.** Kein eigenes Todo-, Subagent- oder Ask-Tool (Konflikt mit pier).
6. **Versionsnummern laufen über Läufe hinweg weiter.** Existieren im Repo schon `ld/v*`-Tags,
   startet ein neuer Lauf bei v(max+1); alte Tags bleiben unangetastet. Sonst würde ein zweiter
   Lauf bei v1 kollidieren, und ein Modell könnte alte Tags löschen, um den Fehler zu „beheben“.

## Bausteine

**Tools**
- `ld_begin(ziel, plan)`: Lauf anlegen, Versionsplan, Budget starten.
- `ld_publish(summary, preview?)`: Commit, Tag `ld/vN`, Diff-Zusammenfassung, optional Vorschau-Kommando.
- `ld_status()`: Restbudget, offenes Feedback, gelieferte Versionen.
- `ld_done(fazit)`: Lauf regulär beenden.

**Befehle**
- `/ld <aufgabe> [20m]`, `/ld budget <dauer>`, `/ld stop`, `/ld status`
- `/ld versions`: Liste; auf Wunsch eine Version im eigenen Worktree auschecken und Vorschau starten.

**Hooks**
- `before_agent_start`: solange ein Lauf aktiv ist, Arbeitsweise + Restbudget in den Prompt.
- `input` / `turn_start`: Feedback in die Warteschlange bzw. in den Kontext.
- `agent_settled`: Budget übrig und kein `ld_done` → Weiter-Nachricht (`pi.sendMessage`);
  Budget um oder `/ld stop` → Aufforderung zum Abschluss.
- `session_start` / `session_shutdown`: Zustand wiederherstellen.

**Skills**
- `live-delivery` (neu): Arbeitsweise des Masters + Vorlagen für Aufträge an die anderen Agents.
- `validate-version` (neu, optional): App starten, Szenarien prüfen, ok/nicht ok melden.

## Agents

| Agent | Skill | Wann |
|---|---|---|
| Master | `live-delivery` | plant, verteilt, merged, ruft `ld_publish` auf |
| Builder | `tdd` (mattpocock) | ab v2 für unabhängige Teile, mit `isolate` |
| Reviewer | `code-review` (mattpocock) | vor jedem `ld_publish`, ändert nichts, eigener Worktree |
| Tester (optional) | `validate-version` | vor jedem `ld_publish` |
| Researcher (optional) | `research` (mattpocock) | Fragen zu Bibliotheken/APIs |

Regeln: v1 baut der Master selbst. Höchstens 3 Worker gleichzeitig. Ausdrückliche Anweisungen
des Nutzers haben Vorrang.

## Zusammenspiel mit pier (relevante Fakten)

- `subagent` spawn-Parameter: `description`, `prompt` (vollständige Aufgabe), `run_in_background`,
  `cwd` XOR `isolate`, `tab`, `model`/`effort` (normalerweise weglassen).
- Weitere Aktionen: `wait` (blockiert bis Settlement, liefert Abschlussbericht), `send`, `output`,
  `list`, `interrupt`, `resume`.
- `isolate`: Branch `pier/<slug>` von HEAD, Worktree unter `~/.herdr/worktrees/<repo>/`,
  Settlement mit Diff-Zusammenfassung; Merge mit `git merge --no-ff`.
- Master → Worker über privaten Pipe-Socket; Worker-Ergebnis über herdr-core-Events + Session-Log.
- pier hat eigene Stop-Erinnerungen bei offenen Todos.
- Versionsplan = Todos in `todo_write`.

## Offene Fragen (beim Grillen klären)

- Endgültiger Name; Standardbudget (Vorschlag 20 Minuten).
- Budget: reine Uhrzeit (Vorschlag), Pausen nach `/ld stop` nicht mitgezählt?
- Wie gelangt Feedback zuverlässig an einen Worker (Master leitet per `subagent send` weiter)?
- Tester-Agent ja/nein?
- Wie wird doppeltes Weiterschieben mit pier's Stop-Erinnerungen verhindert?

## Risiken / Spike (Phase 0, mit `prototype`)

- Lässt `agent_settled` + `pi.sendMessage` den Agent zuverlässig weitermachen?
- Kommt Feedback mitten im Lauf an (Steering zwischen Tool-Aufrufen)?
- Verträgt sich das mit pier's Stop-Erinnerungen?
- Nutzt mattpocock `implement-spec` unter pi das `subagent`-Tool von pier?

## Bau-Phasen (Gliederung für `/to-tickets`)

0. Spike
1. Kern: Tools, Zustand, Budget, Weitermach-Logik, `/ld`
2. Versionen: Tags, Diffs, `/ld versions` mit Checkout und Vorschau
3. pier-Integration: Agent-Regeln, Feedback-Weiterleitung, Reviewer vor Publish
4. Feinschliff: Tests mit `node --test`, README, `pi install ./live-delivery`

## Stand 2026-11-28: v0.1.0 gebaut

Direkt nach diesem Briefing umgesetzt (ohne Grill-Runde). Abweichungen und Erkenntnisse:

- **Weitermachen über `agent_before_settle`** statt `agent_settled` + `sendMessage`: pi bietet
  diesen Hook genau dafür (Einträge anhängen + `continue: true`). Er sieht, ob eine andere
  Erweiterung schon weitermacht (`event.continue`) – damit ist das Doppel-Weiterschieben mit pier
  gelöst. pier's Stop-Erinnerung feuert erst nach dem Settle, also nur, wenn wir nicht weitermachen.
- Kein Weiter, wenn die letzte Antwort mit einer Frage endet; Leerlauf-Bremse nach 2 Runden.
- In pier-Workern (`PI_HERDR_SUBAGENT=1`) komplett passiv.
- Skill wird über das pi-Paket-Manifest (`"skills": ["./skills"]`) mitgeliefert und beim Start
  per `/skill:live-delivery` geladen.
- Noch offen: echter Lauf mit Modell (Spike), Tester-Skill, Feedback direkt an Worker.

## Idee für später: Workflow-Erweiterung

Matt Pococks Skills (grill-with-docs, to-spec, to-tickets, implement, tdd, code-review) könnten
eine eigene pi-Erweiterung bekommen, die den Ablauf führt und durchsetzt: Stand des Ablaufs
(`/flow status`), Rückfrage vor Code ohne Spec/Ticket, automatischer Reviewer vor Commit/Merge,
Tickets als pier-Worker mit `isolate`. Getrennt von live-delivery halten. Skills nicht kopieren
(Lizenz prüfen), sondern als Voraussetzung nennen.
