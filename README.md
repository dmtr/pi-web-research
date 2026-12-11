# pi-web-research

Deep research for [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) that runs **in-process**: it plans subtopics with the session's own model, searches and reads pages through [pi-web-access](https://github.com/nicobailon/pi-web-access)'s provider stack, and writes a cited, fact-checked report.

Unlike the drsh-based `deep_research` (which shells out to a standalone Go binary with its own model keys and its own five search engines), this extension:

- **searches through pi-web-access** — its provider stack with your existing keys and config (providers that need no pi-side login; the standalone core rejects a few pi-login-dependent providers, so smoke-test your configured one)
- **runs on the session's model** — same provider, same auth, virtual models included, no separate login;
- **is plain TypeScript in-process** — debuggable, hackable, cancellable via the tool's own signal.

## Install (local dev)

```bash
cd ~/proj/typescript/pi-web-research
npm install        # pi-web-access + its deps only; host packages come from pi (legacy-peer-deps)
pi install ./       # or add the absolute path to packages in ~/.pi/agent/settings.json
```

Restart pi. The `web_research` tool is registered and active.

The tool name is `web_research`, so it coexists with the `deep_research` tool if you keep `@juanhuttemann/pi-deep-research` installed.

## Use

Ask pi normally — the tool triggers on "research/investigate X across the web", or call it explicitly:

> research the current state of WebGPU in Safari, with sources, in table format

Parameters (all optional except `question`): `mode` (quick | standard | deep | instant), `model` ("provider/id" override), `maxPages`, `numResults`, `domains`, `recencyFilter`, `followUps` (on/off), `factCheck` (on/off).

Every run is archived to `~/.pi/agent/pi-web-research/runs/<id>.json` (plus `index.jsonl`), so past research can be re-read offline.

## Pipeline

1. **Plan** — one model call produces subtopics × queries (JSON, validated, deduplicated; a malformed plan fails loudly, a bad *shape* is rejected before any search).
2. **Search** — all queries go through `createStandaloneWebToolCore().webSearch()`.
3. **Read** — pages are picked round-robin across queries (one broad query cannot crowd out the others), deduplicated by canonical URL, domain-filtered, capped across the whole run, and fetched (`mode: "readable"`, 6k chars/page).
4. **Synthesize** — the model writes a report with `[n]` citations; every non-trivial claim must carry one. The corpus is spread evenly across all pages, so the source list matches exactly what the model saw.
5. **Gap rounds** — standard and deep re-plan up to 2 rounds for what the draft leaves open, fetch up to 3 new pages within the run's page budget, and rewrite *from* the previous draft. A failed gap round keeps the draft and notes it.
6. **Fact-check** — the model picks its load-bearing claims; each is verified against a fresh `sourceCheck` (search + passages). Verdicts are validated (`supported`/`contradicted`/`unverifiable`); a failed check is reported as `check failed`, never turned into a verdict.
7. **Report** — fact-check notes, run notes, and a numbered source list are appended; the run is archived.

Model calls require a successful stop reason (a `length`/`error` stop is a failed run, not a truncated report) and carry a 5-minute deadline composed with the tool's own abort signal.

Depth budgets: instant 1×1 query/3 pages/no extras, quick 2×1/5, standard 3×2/8 + 1 gap round + 3 claims, deep 5×2/12 + 2 gap rounds + 5 claims.

## Development

```bash
npm run typecheck   # tsc --noEmit (host package types pinned in tsconfig paths to the running pi)
npm test            # node --test with jiti
```

The pipeline is testable without pi or network: `runResearch()` accepts an injected web tool core and the LLM context is structural (see `test/pipeline.test.ts`).

## Caveats / not yet built

- No interactive plan review or progress UI beyond tool updates — the report arrives when the run finishes.
- Fact-checking is one search per claim; deep multi-source cross-examination is future work.
- Long runs block the `web_research` tool call; run it and wait (same UX class as `deep_research`).
- The tsconfig pins host-package types to the currently installed pi (`v24.22.3` nvm path); update `paths` when pi moves.

## License

MIT
