# arxiv-mcp-server - Directory Structure

Generated on: 2026-12-27 20:09:42

```text
arxiv-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 1.10.x/
│   ├── 1.2.x/
│   ├── 1.3.x/
│   ├── 1.4.x/
│   ├── 1.5.x/
│   ├── 1.6.x/
│   ├── 1.7.x/
│   ├── 1.8.x/
│   ├── 1.9.x/
│   └── template.md
├── claude-plans/
├── dev-logs/
├── docs/
│   ├── arxiv-mcp-server-research.md
│   ├── design.md
│   └── mirror.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── _mirror-context.ts
│   ├── arxiv-mirror-init.ts
│   ├── arxiv-mirror-refresh.ts
│   ├── arxiv-mirror-verify.ts
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   ├── split-changelog.ts
│   ├── tree.ts
│   └── tsconfig.json
├── skills/
│   └── arxiv-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   ├── import-time-switches.ts
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── categories.resource.ts
│   │   │       ├── index.ts
│   │   │       └── paper.resource.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── arxiv-get-citations.tool.ts
│   │       │   ├── arxiv-get-metadata.tool.ts
│   │       │   ├── arxiv-list-categories.tool.ts
│   │       │   ├── arxiv-read-paper.tool.ts
│   │       │   ├── arxiv-save-paper.tool.ts
│   │       │   ├── arxiv-search-full-text.tool.ts
│   │       │   ├── arxiv-search-papers.tool.ts
│   │       │   └── index.ts
│   │       ├── found-papers.ts
│   │       └── max-results.ts
│   ├── services/
│   │   ├── arxiv/
│   │   │   ├── mirror/
│   │   │   │   ├── author-fold.ts
│   │   │   │   ├── harvester.ts
│   │   │   │   ├── index.ts
│   │   │   │   ├── query.ts
│   │   │   │   ├── reader-worker.ts
│   │   │   │   ├── reader.ts
│   │   │   │   ├── refresh-subprocess.ts
│   │   │   │   ├── runner.ts
│   │   │   │   ├── schema.sql
│   │   │   │   ├── schema.ts
│   │   │   │   ├── store.ts
│   │   │   │   ├── tex2utf.ts
│   │   │   │   ├── types.ts
│   │   │   │   └── url-encoding.ts
│   │   │   ├── arxiv-service.ts
│   │   │   ├── call-deadline.ts
│   │   │   ├── categories.ts
│   │   │   ├── date-window.ts
│   │   │   ├── find-passages.ts
│   │   │   ├── html-body.ts
│   │   │   ├── paper-id.ts
│   │   │   ├── pdf-text-worker.ts
│   │   │   ├── pdf-text.ts
│   │   │   ├── save-file.ts
│   │   │   ├── types.ts
│   │   │   └── version-history.ts
│   │   ├── openalex/
│   │   │   ├── arxiv-hits.ts
│   │   │   ├── citations.ts
│   │   │   ├── full-text-query.ts
│   │   │   ├── openalex-client.ts
│   │   │   ├── published-versions.ts
│   │   │   └── works-window.ts
│   │   └── user-agent.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── corpus/
│   │   ├── empty/
│   │   │   └── arxiv-2411.15218v2/
│   │   │       ├── expected.json
│   │   │       ├── meta.json
│   │   │       └── source.html.gz
│   │   ├── pdf/
│   │   │   └── arxiv-1906.00591v1/
│   │   │       ├── expected.json
│   │   │       ├── meta.json
│   │   │       └── source.pdf
│   │   ├── render/
│   │   │   ├── ar5iv-1906.00591/
│   │   │   │   ├── expected.json
│   │   │   │   ├── meta.json
│   │   │   │   └── source.html.gz
│   │   │   ├── arxiv-2405.03599v3/
│   │   │   │   ├── expected.json
│   │   │   │   ├── meta.json
│   │   │   │   └── source.html.gz
│   │   │   └── arxiv-2409.09856v3/
│   │   │       ├── expected.json
│   │   │       ├── meta.json
│   │   │       └── source.html.gz
│   │   ├── corpus-gate.ts
│   │   ├── corpus.test.ts
│   │   └── README.md
│   ├── fixtures/
│   │   ├── arxiv-api/
│   │   │   ├── 1706.03762+astro-ph_0703001.xml
│   │   │   ├── 1706.03762+astro-ph_0703001v1.xml
│   │   │   ├── 1706.03762+hep-th_9901001.xml
│   │   │   ├── 1706.03762+hep-th_9901001v3.xml
│   │   │   ├── 1706.03762v1.xml
│   │   │   ├── 1706.03762v1+hep-th_9901001.xml
│   │   │   ├── astro-ph_0703001+hep-th_9901001.xml
│   │   │   ├── hep-th_9901001.xml
│   │   │   ├── hep-th_9901001+math_0309136.xml
│   │   │   └── http-500.xml
│   │   ├── arxiv-metadata/
│   │   │   ├── atom.xml.gz
│   │   │   ├── meta.json
│   │   │   └── oai-arxivraw.xml.gz
│   │   └── openalex/
│   │       ├── duplicate-records.json
│   │       ├── published-versions.json
│   │       └── works-pages.json
│   ├── helpers/
│   │   ├── author-shield.ts
│   │   ├── commonmark-text.ts
│   │   ├── fake-timeout-signals.ts
│   │   ├── found-papers-upstream.ts
│   │   ├── pdf-fixture.ts
│   │   ├── pre-v7-fts-statements.ts
│   │   ├── recorded-metrics.ts
│   │   ├── v7-fts-statements.ts
│   │   └── v8-fts-statements.ts
│   ├── mcp-server/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── categories.resource.test.ts
│   │   │       ├── paper.resource.extra.test.ts
│   │   │       └── paper.resource.test.ts
│   │   ├── tools/
│   │   │   └── definitions/
│   │   │       ├── arxiv-get-citations.tool.test.ts
│   │   │       ├── arxiv-get-metadata.tool.test.ts
│   │   │       ├── arxiv-list-categories.tool.test.ts
│   │   │       ├── arxiv-read-paper.tool.test.ts
│   │   │       ├── arxiv-save-paper.tool.test.ts
│   │   │       ├── arxiv-search-full-text.tool.test.ts
│   │   │       ├── arxiv-search-papers.tool.test.ts
│   │   │       ├── input-validation.test.ts
│   │   │       └── security.test.ts
│   │   ├── error-envelope.test.ts
│   │   ├── id-input-boundary.test.ts
│   │   └── rate-limit-recovery.test.ts
│   ├── services/
│   │   ├── arxiv/
│   │   │   ├── mirror/
│   │   │   │   ├── author-fold.test.ts
│   │   │   │   ├── harvester.test.ts
│   │   │   │   ├── migration.test.ts
│   │   │   │   ├── parity.test.ts
│   │   │   │   ├── query.test.ts
│   │   │   │   ├── reader.test.ts
│   │   │   │   ├── refresh-subprocess.test.ts
│   │   │   │   ├── runner.test.ts
│   │   │   │   ├── schema.test.ts
│   │   │   │   ├── store.test.ts
│   │   │   │   ├── tex2utf.test.ts
│   │   │   │   └── url-encoding.test.ts
│   │   │   ├── arxiv-service-errors.test.ts
│   │   │   ├── arxiv-service-mirror.test.ts
│   │   │   ├── arxiv-service.test.ts
│   │   │   ├── categories.test.ts
│   │   │   ├── date-window.test.ts
│   │   │   ├── find-passages.test.ts
│   │   │   ├── paper-id.test.ts
│   │   │   ├── pdf-text.test.ts
│   │   │   ├── save-file.test.ts
│   │   │   ├── types-extra.test.ts
│   │   │   ├── types.test.ts
│   │   │   └── version-history.test.ts
│   │   └── openalex/
│   │       ├── arxiv-hits.test.ts
│   │       ├── citations.test.ts
│   │       ├── full-text-query.test.ts
│   │       ├── openalex-client.test.ts
│   │       ├── published-versions.test.ts
│   │       └── works-window.test.ts
│   └── index.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
