# Ops Board — Massachusetts job discovery (spec v1.0)

## What changed
| Area | Where |
|---|---|
| Owner profile + default preferences (one source) | `profile.js` (served to the browser at `/shared/profile.js`) |
| Matching engine (same code server + browser) | `match.js` (`/shared/match.js`), tests in `test/match.test.js` |
| One record per opening, freshness, link checks, source quality | `catalog.js` |
| Normalized location (city, state, ZIP, arrangement, in MA, remote open to MA) | `geo.js` → `normalizeLocation` |
| Network lanes A–E, statewide search, security, AI analysis | `server.js`, `sources.js`, `feeds.js` |
| Dashboard | `index.html` |

## Lanes
Top by default: Network Engineering (`netqeng`), Network Operations / NOC (`noc`), Network Infrastructure (`infra`), Telecom & VoIP (`voip`), Network Administration (`netadmin`). All other lanes are kept as lower priority. A job can sit in several lanes; it is still one record with one id.

## Coverage
Adzuna: `where=Massachusetts` with title-only queries (13 calls per top-lane refresh, every 6 h; page 2 when a statewide page is full). Jooble, JSearch, USAJOBS: "Massachusetts". The Muse: Boston, Cambridge, Waltham, Burlington, Framingham, Quincy, Worcester, Lowell, Springfield, Pittsfield, New Bedford, Fall River, Hyannis, plus other New England cities. Workday: 12 employers, network/infrastructure/NOC/telecom terms added.

## Matching
Technical skills 30 · Experience 25 · Responsibilities 20 · Location 10 · Salary 10 · Arrangement 5 (editable in ☰ Advanced → Settings). Deterministic. Missing salary = neutral (0.6). Hourly × 2080. Outside MA, remote not open to MA, or a location conflict = not eligible for primary results. Help desk titles capped at 45%. A required certification or degree he doesn't hold caps the category at Good. Categories: Strong ≥78, Good ≥64, Possible ≥50, Weak ≥36, else Not suitable.

## New environment variables (all optional)
`OPS_ACCESS_TOKEN`, `AI_DAILY_CALLS` (200), `VERIFY_DAILY_LIMIT` (300), `ADZUNA_AREA_MODE=radius` to revert to the Boston radius. `ALLOWED_ORIGIN` now means "extra origins"; unset = same-origin only.

## Tests
`npm test` (matching) · `node test/mock-server.js` starts the server with every outside API faked, for end-to-end checks.

## Deploy / rollback
Deploy: merge `feature/massachusetts-job-discovery` into `main`; Railway redeploys. First load after deploy: Adzuna re-fetches the five top lanes (≈13–20 calls).
Rollback: `git revert -m 1 <merge commit>` on `main` (or redeploy the previous Railway deployment). Browser data is untouched either way; old settings are kept in `board-settings-backup-v1`.
