# Data Context

**Who owns this table or column, why did it change, and what breaks if I change it? Data Context
answers from your migrations and your Jira work items, and reviews the next migration before it merges.**

A Forge app for Jira (Confluence optional). Runs on Atlassian, no egress. MIT licensed.

---

## What it does

Data Context parses your SQL migrations (Postgres and MySQL) into a catalog of tables, views and
columns, and links each change to the Jira work item named in its comments.

- **Owner, why and what breaks.** Owners come from `-- owner:` comments and from who did the work.
  The history of every column names the migration and the work item behind each change. The impact
  check lists foreign keys, views, open work, past incidents and the people to notify.
- **Migration review before merge.** Paste or send a migration and get a verdict that says first
  whether it will run, then the impact. Postgres failures such as `ALTER TYPE` on a column that a view
  reads are caught as blocking errors, each with a fix.
- **Proposals on the ticket.** A reviewed migration is attached to its Jira work item. The panel on
  the ticket shows the SQL and its review, computed for whoever is looking.
- **CI keeps the catalog current.** A small script sends migrations from GitHub Actions or Bitbucket
  Pipelines: proposals on pull requests, appends on merge. The Jira key comes from the branch name.
- **Stale-doc flags.** A Confluence page last edited before a later change to the asset is marked
  "may be out of date", with the reason.

You get these answers on the Data Context page in Jira, in a **Data impact** panel on work items,
from the **Data Steward** Rovo agent, and in AI editors through an MCP server.

---

## Try it (judges, about 5 minutes)

1. **Install** the app with the installation link from the Devpost submission. It installs into Jira.
   Connect Confluence as well (offered during install, or later in admin under Connected apps →
   data-context → Connections) if you want documentation links in the answers.
2. **Load demo.** Open **Jira → Apps → Data Context → Review & import**, pick a *software* project
   under *Try it with demo data* and click **Load demo**. It creates 7 demo work items (label
   `data-context-demo`), assigns them to you, closes the historical ones, imports five e-commerce
   migrations whose comments reference them, and attaches a proposed migration to the item
   *"Migrate payments.amount_cents from integer to bigint"*. The banner reads *Demo loaded: 5 tables,
   1 view; understood 11 of 11 statements*, followed by the new work item keys.
3. **Catalog** tab: five tables (customers, orders, order_items, payments, refunds) and the
   materialized view daily_revenue, with their owners.
4. **Explore & impact**: enter `orders`, choose *Rename it*, then **Assess impact**. It is **HIGH**.
   *Why this score* lists every caller of the old name, the 2 tables whose foreign keys reference it
   (order_items, payments), the view daily_revenue at 0 points (Postgres updates views on a rename),
   and the guest-checkout incident. Open work on your site can add points.
5. Open the demo work item **"Migrate payments.amount_cents from integer to bigint"**. Click the apps
   icon next to the title (*View app actions*) → **Data impact**, or open **Data impact** under *Apps*
   in the details column. The panel shows the proposed migration and its review, headed *Will fail as
   written: Postgres refuses to change payments.amount_cents while daily_revenue reads it. Impact if
   fixed: MEDIUM.* The error quotes Postgres (`cannot alter type of a column used by a view or rule`)
   and gives the fix. Below it is the impact of the change itself: MEDIUM, with the score breakdown,
   the teams to notify, and refunds.amount_cents under *Also affected*.
6. **Review & import the fix.** In **Review & import**, paste the fixed migration below, with `KEY-1`
   replaced by the key of that work item. Click **Review**: *Runs as written, with 2 warnings. Impact:
   MEDIUM.* (the table rewrite holds a lock, and refunds.amount_cents keeps INTEGER). Then click
   **Append to catalog**: *Appended: 5 tables, 1 view; understood 14 of 14 statements.*
   (**Replace whole schema…** would replace the demo schema; it lists what would be removed and asks first.)
   ```sql
   -- file: 006_payments_amount_bigint.sql
   -- KEY-1 daily_revenue reads amount_cents, and Postgres refuses ALTER TYPE while it exists
   DROP MATERIALIZED VIEW daily_revenue;

   -- KEY-1 large B2B invoices overflow 32-bit integers
   ALTER TABLE payments ALTER COLUMN amount_cents TYPE BIGINT;

   -- KEY-1 recreate the revenue view (CREATE populates it)
   CREATE MATERIALIZED VIEW daily_revenue AS
     SELECT date_trunc('day', o.created_at) AS day,
            sum(p.amount_cents) AS revenue_cents
     FROM orders o
     JOIN payments p ON p.order_id = o.id
     WHERE p.status = 'captured'
     GROUP BY 1;
   ```
7. **Explore & impact**: enter `payments.amount_cents` and click **Explain**. The history now shows
   *006_payments_amount_bigint.sql · Changed type of payments.amount_cents to BIGINT*, with its reason
   and your work item.
8. **Confluence docs (optional, needs Confluence connected).** Create a page titled
   *"Payments data model"* in any space, with a line such as *"payments.amount_cents is an integer in
   minor units"*. Confluence search takes a minute or two to index it. Then **Explain**
   `payments.amount_cents` again: the page is listed under **Docs**. A page last edited before
   migration 006 was appended is flagged *may be out of date* ("Last edited before
   006_payments_amount_bigint.sql changed payments.amount_cents"), so create it before step 6 if you
   want to see the flag.
9. **CI connector (optional, Jira admin).** Open the **Connect** tab, create a token and copy the
   URL, then send a proposal:
   ```bash
   curl -i -X POST "$DATA_CONTEXT_URL" \
     -H "Authorization: Bearer $DATA_CONTEXT_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"mode":"propose","branch":"KEY-1-demo","files":[{"name":"007_demo.sql","sql":"-- KEY-1 demo\nALTER TABLE refunds ALTER COLUMN amount_cents TYPE BIGINT;\n"}]}'
   ```
   Use your work item's key for `KEY-1`. It returns 202 with `{"status":"accepted"}`, and the proposal
   appears on that work item's **Data impact** panel, marked *via CI*. A wrong token returns 401.
10. **MCP (optional).** Enable the tools and add the server (see below), then ask *"Use data-context:
    what breaks if I rename orders?"* (the same HIGH breakdown as step 4) or paste a migration and ask
    it to review it.

On a fresh site, the people listed as owners are you, because Load demo creates its work items as you.
Team owners such as *Payments team* come from the `-- owner:` comments in the migrations.

If the Data Context page stays on a grey loading skeleton, the browser cannot reach Forge's app CDN
(`*.cdn.prod.atlassian-dev.net`); some home-router DNS servers refuse those names. Switching Chrome to
secure DNS (Settings → Privacy and security → Security → Use secure DNS) fixes it.

---

## How it works

```
 SQL migrations              Jira work items              Confluence pages
      │                      (live, as the user)          (live, as the user)
      ▼                             │                            │
 tolerant parser ──► catalog (Forge KVS)                         │
 tables, views, columns,            │                            │
 FKs, indexes, history              ▼                            │
      ▲                  analysis ◄─────────────────────────────┘
      │                  owners · why · dependents · risk breakdown · review rules
      │                             │
 CI web trigger                     ▼
 (propose / append)      Global page · Work item panel · Rovo agent · MCP server
```

- **Parser** (`src/schema/parser.js`) reads Postgres and MySQL DDL and migrations into a catalog kept
  in Forge storage. Statements it doesn't understand are counted and skipped, never fatal. Comments
  above a statement carry the context: Jira keys (`-- PAY-12 reason`), `-- owner: Payments team`,
  `-- file: 004_payments.sql`.
- **Jira and Confluence are read live, as the user** (`asUser`), and are not copied into storage.
  Work items are found from the keys in migrations plus a text search, then filtered by qualified
  name (`table.column`). Confluence pages need the exact name in the title or excerpt.
- **Risk is scored with an explained breakdown.** Each factor adds points with a reason (foreign
  keys, dependent views, primary keys, irreversible drops, NOT NULL, past incidents, open work), and
  the points add up to the score. Second-order effects are listed too, such as views that read an affected
  view, and same-named columns in related tables that keep the old type. Levels: LOW below 3 points,
  MEDIUM from 3, HIGH from 7. A rename starts at 4 points (every caller of the old name) and a drop
  at 3 (it is irreversible), so neither is ever LOW.
- **Review rules** (`review-migration`) check a whole migration against the catalog, per dialect:
  - Postgres refuses `ALTER COLUMN … TYPE` while a view reads the column (error; drop, alter, recreate).
  - `DROP COLUMN` or `DROP TABLE` that a view or foreign key depends on fails without `CASCADE`, and
    `CASCADE` drops the dependent silently.
  - `ADD COLUMN … NOT NULL` without a default fails on a table that has rows.
  - Warnings for table rewrites and locks: type changes, `SET NOT NULL`, volatile defaults,
    `CREATE INDEX` without `CONCURRENTLY`, foreign keys added without `NOT VALID`, MySQL
    `MODIFY` and `CHANGE`.
  - Renames: views and foreign keys follow in Postgres, but every query, model and report using the
    old name breaks.
- **One set of actions** (`src/actions.js`) backs the Rovo agent and the MCP server, so a developer
  in an editor and a PM in Jira get the same answer.

---

## CI connector

Merged migrations should update the catalog without anyone pasting SQL. The connector is a Forge
**web trigger** that accepts SQL from your pipeline.

1. A Jira admin opens **Data Context → Connect** and creates a token. The token is shown once.
   The app stores only its SHA-256 hash. The tab also shows the trigger URL, whether a token is set
   (**Generate token** or **Rotate token**), the last push (time, mode, file count and status),
   ready-made snippets for curl, the repo script, GitHub Actions and Bitbucket Pipelines, and the MCP
   command for AI editors.
2. Store the URL and token as pipeline secrets named `DATA_CONTEXT_URL` and `DATA_CONTEXT_TOKEN`.
3. Copy [`ci/send-migrations.sh`](ci/send-migrations.sh) into your repository. It needs bash, git,
   python3 and curl.
   ```bash
   ci/send-migrations.sh                 # propose: migration files changed against origin/main
   ci/send-migrations.sh --merged        # append: after the merge
   ci/send-migrations.sh --base main     # compare against another ref
   ci/send-migrations.sh migrations/007_new.sql   # or name the files yourself
   ```
   It sends `{mode, files, branch, title}`. It finds the Jira key in the branch name (from
   `GITHUB_HEAD_REF`, `BITBUCKET_BRANCH` or git), else in the title (`DATA_CONTEXT_TITLE`, else the last
   commit subject, which on a merge names the branch or pull request). Settings:
   `DATA_CONTEXT_GLOB` (default `migrations/*.sql`) and `DATA_CONTEXT_ISSUE_KEY`.
   It prints one line per outcome (accepted, rejected, unauthorized, too large, error) and exits non-zero on failure.
4. Add a pipeline. Ready-made examples:
   [`ci/github-actions.yml`](ci/github-actions.yml) and
   [`ci/bitbucket-pipelines.yml`](ci/bitbucket-pipelines.yml). Both propose on pull requests and
   append on merge to the main branch.

A proposal is stored on the work item and shows in its panel. An append updates the catalog and
clears the proposal. A web trigger can only return fixed responses (202, 400, 401, 413, 500), so
the pipeline never receives Jira data.

---

## MCP and the open-source skill

External MCP access is off by default, and turning it on is an admin decision:

1. In **admin.atlassian.com → Apps → Sites → your site → Connected apps → data-context →
   View app details**, scroll to **Tools → Expose tools to MCP-compatible apps** and click **Enable tools**.
2. Add the server to your client. For Claude Code:
   ```bash
   claude mcp add --transport http data-context https://mcp.atlassian.com/forge/ff05f046-38d0-45e9-a777-640f2c5bb1cc
   ```
   Then run `/mcp`, sign in and pick your site. Any MCP client that supports HTTP servers works.

| Tool | What it does |
|---|---|
| `list-data-assets` | Tables and views with owners, columns and what references them (optional filter) |
| `explain-data-asset` | Definition, owners, history with the work item behind each change, dependents, open work, incidents, docs |
| `assess-change-impact` | Risk level with a breakdown, dependents, conflicting work, incidents, people to notify, recommended steps |
| `find-assets-in-issue` | The tables and columns a work item mentions, each with its impact |
| `review-migration` | Reviews migration SQL before it runs: will it run, what is the impact, what to fix. Changes nothing |
| `propose-migration` | Attaches reviewed SQL to a work item as a proposal |
| `sync-schema` | Imports DDL or migrations: `append` for new migrations, `replace` for a whole schema (Jira admins only) |

The [`skills/data-context`](skills/data-context/SKILL.md) folder is an open-source Agent Skill (a
`SKILL.md` file, MIT licensed). It tells an AI editor to explain and assess before writing a migration,
to follow the comment conventions, to review until there are no errors, to propose when you agree,
and never to replace the whole schema. Copy the folder into your editor's skills directory, for
example `~/.claude/skills/` for Claude Code.

---

## Security & privacy

- **Runs on Atlassian.** The manifest declares no egress, so no data leaves Atlassian. The developer
  has no access to your site's data. See [PRIVACY.md](PRIVACY.md).
- **Reads run as the user** (`asUser`), so people see only what they can already see. When a call from
  an external MCP client arrives before the user has granted consent, only reads fall back to the app
  identity, after a check of the calling user's own Browse permission that fails closed. Writes never fall back.
  Confluence results are dropped rather than read with the app identity.
- **Proposals** check that the calling user can see the work item. The stored proposal holds the SQL
  only; the review is recomputed for each viewer with their own permissions.
- **Replacing the whole schema needs a Jira admin**, checked for the calling user. A non-admin append
  that would remove an existing table or view, or change an owner, is refused. The CI connector and
  the demo loader are exempt.
- **The CI web trigger has static responses.** It returns one of five fixed texts, so no data leaves
  through it. Its token is stored only as a SHA-256 hash.
- Stored data: the schema catalog, proposals and the connector's last-push record, all in Forge
  storage. No account IDs, work item contents or page contents.

Scopes (`manifest.yml`): `read:jira-work`, `write:jira-work`, `search:confluence` and `storage:app`,
the same as v1.0. The CI web trigger and the two new actions needed no new scopes.

---

## Develop

```bash
npm install
npm test              # parser, analysis, service and CI tests (node:test, no extra deps)
forge lint
forge deploy -e development
forge install --site <your-site>.atlassian.net --product jira
```

| Path | Purpose |
|---|---|
| `manifest.yml` | Rovo agent, MCP server, actions, web trigger, Jira global page, issue panel and issue context |
| `src/schema/parser.js` | Tolerant SQL DDL / migration parser that builds the catalog |
| `src/schema/sample.js` | Demo work items and migrations used by **Load demo** |
| `src/analysis.js` | Asset resolution, linking, owners, history, dependencies, risk, migration review |
| `src/atlassian.js` | Jira and Confluence REST helpers (asUser, permission-checked fallback) |
| `src/service.js` | Import, proposal and demo use-cases with permission checks |
| `src/actions.js` | Rovo / MCP action handlers |
| `src/ci.js` | CI web trigger |
| `src/resolvers.js` | Backend for the UI |
| `src/frontend/` | UI Kit global page and issue panel |
| `skills/data-context/` | Open-source Agent Skill |
| `ci/` | CI script and pipeline examples |
| `test/` | `npm test` |

### Feeding it your real schema

Paste a `pg_dump --schema-only` or `mysqldump --no-data` output, or your migration files in order,
into **Import**. Keep it current with the CI connector above. Put the Jira key and owner in the comments
directly above each statement:

```sql
-- file: 004_payments.sql
-- PAY-231 Store card payments separately
-- owner: Payments team
CREATE TABLE payments (...);
```

---

## License

MIT. See [LICENSE](LICENSE).
