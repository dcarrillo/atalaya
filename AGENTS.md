# Atalaya

## Verification

- CI uses pnpm 11 with Node 22 and 24. From the root: `pnpm check && pnpm check:pages`, then `pnpm build:pages`, then both test suites.
- Build the status page before running Worker entrypoint tests: `src/index.test.ts` mocks `status-page/dist/server/index.mjs`, but the artifact still needs to exist. `pnpm check` doesn't build it.
- One-shot Worker suite: `pnpm exec vitest run`; append `src/index.test.ts` for that file alone. `pnpm test` watches locally.
- Status-page tests are separate: `pnpm test:pages`, or `pnpm --filter=atalaya-prod-status-page exec vitest run src/lib/header.test.ts` for one file. `pnpm check:pages` also checks formatting in Worker TS files.

## Worker and status page

- Deploy from the root: `src/index.ts` is the Worker, and `status-page/src/pages/index.astro` is its SSR page. The page imports shared Worker config and status code directly, reads bindings from `cloudflare:workers`, and uses `@worker/types` for types only.
- Keep the dynamic import of `status-page/dist/server/index.mjs` and its `@ts-expect-error`. `ASSETS` serves `status-page/dist/client` with `run_worker_first = true`: auth runs before assets, and an asset 404 falls through to SSR. Preserve private, no-store caching for authenticated SSR responses.
- `status-page/astro.config.mjs` contains adapter workarounds (`fixBuildRollupInput`, Node prerendering, and the `cookie` optimization exclusion). Verify a fresh page build before removing any.
- Relative Worker imports use `.js` specifiers even for `.ts` files. D1 row types use `snake_case`; write types use `camelCase` and map at the SQL boundary.

## Config, deployment, and alert testing

- Edit `wrangler.example.toml` for tracked config changes. The active `wrangler.toml` is ignored and may be a symlink; confirm its targets and bindings before any remote operation.
- The published setup and configuration guides live in the separate `dcarrillo/atalaya-docs` repository.
- In `[vars]`, use `STATUS_PUBLIC = "true"` (a TOML string). Otherwise both `STATUS_USERNAME` and `STATUS_PASSWORD` are needed to enable Basic auth; missing credentials produce a plain `403`. The tracked config disables the `workers.dev` route.
- `MONITORS_CONFIG` is embedded YAML. Both scheduled checks and SSR expand `${ENV_VAR}` before parsing. Email sender `from:` lives next to `to:` in each email alert; the Worker needs the `EMAIL` binding.
- `pnpm deploy` builds SSR and deploys; it skips checks and D1 migrations. Apply migrations separately with `pnpm exec wrangler d1 migrations apply DB --local` for local tests, or explicitly target production with `--remote`.
- For local cron tests, start `pnpm exec wrangler dev --test-scheduled`, then call `curl 'http://localhost:8787/__scheduled?cron=*+*+*+*+*'`. In `src/index.ts`, `0 * * * *` runs aggregation, `15 3 * * *` runs only `type: ssl` monitors, and `* * * * *` runs the rest; unrecognized crons log a warning. Any deployment with SSL monitors must include `"15 3 * * *"` in `[triggers] crons`. Regional checks fall back to local execution if the Durable Object call fails.
- SSL monitors (`src/checks/ssl.ts`) use Domainee's API and pass the port inside the `host` parameter (`?host=example.com:8443`), not as a separate query param. Checks are expiry-only (self-signed/untrusted certs pass while unexpired), provider failures return `null` and are skipped by `executeAllChecks`, and SSL checks bypass regional Durable Objects.
- Alerts fire on status transitions, not every failed check. After a failed send or redeploy while a monitor is down, restore it until it is up before testing another outage. An email history row is successful only if the binding accepted every recipient; partial acceptance is logged separately.
