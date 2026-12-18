# Data Context

**Who owns this table or column, why did it change, and what breaks if I change it?**

Data Context is a Forge app for Jira (and optionally Confluence). It reads your database schema and
migrations, connects every table, view and column to the Jira work items and Confluence pages that
explain it, and answers those three questions:

- in a **Jira global page** (browse the catalog, explore an asset, assess a change, import SQL),
- in a **work item panel**, so a ticket like "Drop customers.full_name" shows its impact before anyone starts,
- through a **Rovo agent**, "Data Steward", and
- through an **MCP server**, so Claude Code, Cursor and other AI clients get the same answers while
  someone writes the migration.

No external services and no egress: the app runs on Atlassian. Jira and Confluence data is read live
as the calling user and is never copied into storage.

---

## Try it in 3 minutes (judges)

1. **Install** the app with the installation link from the Devpost submission. It installs into
   Jira; connect Confluence as well (offered during install, or later in admin under
   Connected apps → data-context → Connections) if you want documentation links in the answers.
2. Open **Jira → Apps → Data Context → Import**. Pick a *software* project and click **Load demo**.
   This creates 7 demo work items (label `data-context-demo`), assigns them to you, closes the
   historical ones and imports five realistic e-commerce migrations whose comments reference them.
3. **Catalog** tab: 5 tables and a materialized view, with owners.
   **Explore & impact**: enter `payments.amount_cents`, choose *Change its type*, then **Assess impact**.
   Expect **MEDIUM**: the `daily_revenue` view reads the column, a past incident touched it and
   another work item is already changing it.
4. Open the demo work item **"Drop legacy column customers.full_name"**. Click the apps icon next to
   the title (*View app actions*) → **Data impact**: the panel reads it as a *drop* and shows the
   impact. Try the item "Migrate payments.amount_cents from integer to bigint" as well.
5. **Rovo**: open Rovo chat, switch the agent to **Data Steward** and ask
   *"Is it safe to change payments.amount_cents to bigint?"* or *"Why is orders.customer_id NOT NULL?"*.
   The second question surfaces the incident that caused the hotfix migration.
6. **Your own change (2 minutes)**: create a work item in the same project, e.g.
   *"Add a gift_cards table so shoppers can pay with gift cards"*. In **Import**, select **Append**
   (the default, Replace, would replace the demo schema), paste this with `KEY-1` replaced by your
   work item's key, and click **Import**:
   ```sql
   -- file: 006_gift_cards.sql
   -- KEY-1 shoppers can pay with gift cards
   -- owner: Checkout team
   CREATE TABLE gift_cards (
     id            BIGINT PRIMARY KEY,
     order_id      BIGINT REFERENCES orders(id),
     code          VARCHAR(32) NOT NULL UNIQUE,
     balance_cents INTEGER NOT NULL
   );
   ```
   **Catalog** → `gift_cards` → **Explore** → **Explain**: owner *Checkout team*, and the history
   shows migration 006 linked to your work item. Then **Explore & impact** → `orders` + *Rename it* →
   **Assess impact**: three foreign keys now, including `gift_cards(order_id)`, and *Checkout team*
   is on the notify list.
7. **Confluence docs (optional)**: if Confluence is connected, create a page titled
   *"Payments data model"* in any space, with a line such as
   *"payments.amount_cents is an integer in minor units"*. Confluence search takes a minute or two to
   index it. Then repeat step 3: the page is listed under **Docs**.
8. **MCP (optional)**: see below.

On a fresh site, the people listed as owners are you, because Load demo creates its work items as
you. Team owners such as *Payments team* come from the `-- owner:` comments in the migrations.

If the Data Context page stays on a grey loading skeleton, the browser cannot reach Forge's app CDN
(`*.cdn.prod.atlassian-dev.net`); some home-router DNS servers refuse those names. Switching Chrome to
secure DNS (Settings → Privacy and security → Security → Use secure DNS) fixes it.

### Connect an MCP client

External MCP access is off by default, and turning it on is an admin decision:

1. In **admin.atlassian.com → Apps → Sites → your site → Connected apps → data-context →
   View app details**, scroll down the Details page to **Tools → Expose tools to MCP-compatible apps** and click **Enable tools**.
2. Add the server to your client. For Claude Code:
   ```bash
   claude mcp add --transport http data-context https://mcp.atlassian.com/forge/ff05f046-38d0-45e9-a777-640f2c5bb1cc
   ```
   Then run `/mcp` in Claude Code, sign in and pick your site.
3. Ask, for example: *"Use data-context to check what breaks if I rename orders to purchases"*, or
   paste a migration and ask it to `sync-schema` in `append` mode.

| Tool | What it returns |
|---|---|
| `list-data-assets` | Tables and views, with owners, columns and what references them (optional filter) |
| `explain-data-asset` | Definition, owners, migration history with the work item behind each change, FKs, views, indexes, open work, past incidents and docs |
| `assess-change-impact` | Risk level (LOW / MEDIUM / HIGH) with reasons, dependents, conflicting open work, past incidents, people to notify and recommended migration steps |
| `find-assets-in-issue` | The tables and columns a Jira work item mentions, each with its impact |
| `sync-schema` | Imports DDL or migrations: `append` for new migrations (any user) or `replace` for the whole schema (Jira admins only) |

---

## How it works

```
 SQL (DDL / migrations)          Jira work items             Confluence pages
          │                          (live, as user)            (live, as user)
          ▼                                 │                          │
  tolerant parser ──► catalog (Forge KVS) ──┼──► analysis ◄────────────┘
  tables, columns, FKs, views,              │     • owners (declared + who did the work)
  indexes, history with issue keys          │     • why it changed (migration → work item)
                                            │     • dependents (FKs, views, indexes)
                                            │     • open work and past incidents
                                            ▼     • risk score with reasons and steps
           Global page · Work item panel · Rovo agent · MCP server
```

- **Parser** (`src/schema/parser.js`) handles Postgres and MySQL DDL and migrations: CREATE, ALTER
  (add, drop, rename, change type, constraints), CREATE INDEX, views and materialized views,
  COMMENT ON, and MySQL `CHANGE`/`MODIFY`/`RENAME TABLE`. It copes with quoted identifiers,
  `$$` bodies and comments. Statements it doesn't understand are counted and skipped, never fatal.
  Leading comments carry the context: Jira keys (`-- PAY-12`), `-- owner: Payments team`,
  `-- file: 004_payments.sql`, `-- author:`.
- **History**: every change records the migration file and the work items named in its comments, so
  "why is this column NOT NULL?" resolves to the incident that caused it.
- **Linking**: work items are found from the keys in migrations plus a JQL text search, then
  filtered precisely: a qualified `table.column` mention, or a distinctive column name next to its
  table. Confluence pages must contain the exact name in the title or excerpt, and plain words also need a schema word
  such as "table" or "column", so a page about the refunds policy doesn't count as documentation for the `refunds` table.
- **Risk** is additive and explained: inbound foreign keys and dependent views (weighted by change
  kind), primary keys, irreversibility of drops, NOT NULL on nullable columns, past incidents (capped)
  and open conflicting work (capped). HIGH ≥ 7, MEDIUM ≥ 3.
- **The agent and the MCP server share the same five actions** (`src/actions.js`), so a developer in
  their editor and a PM in Jira get the same answer.

### Security and privacy

- Jira and Confluence are read **as the calling user** (`asUser`), so people only see what they
  already can.
- Calls from external MCP clients sometimes arrive before the user has granted the app consent.
  Only *reads* then fall back to the app identity, and every work item read that way is checked
  against **the calling user's own Browse permission** (`POST /rest/api/3/permissions/check`) before
  it is returned. If the check fails, nothing is returned. Writes never fall back, and Confluence
  results are dropped rather than read with the app identity.
- Replacing the whole schema requires a Jira administrator. Admin status is always checked for the
  calling user, never for the app.
- Stored data is limited to the parsed schema catalog, in Forge storage. No account IDs, work item
  contents or page contents are stored. The app has no egress.

Scopes: `read:jira-work`, `write:jira-work` (demo loader only), `search:confluence`, `storage:app`.

---

## Develop

```bash
npm install
npm test              # parser, analysis and permission tests (node:test, no extra deps)
forge lint
forge deploy -e development
forge install --site <your-site>.atlassian.net --product jira
```

Project layout:

| Path | Purpose |
|---|---|
| `manifest.yml` | Rovo agent, MCP server, 5 actions, Jira global page, issue panel and issue context |
| `src/schema/parser.js` | Tolerant SQL DDL / migration parser that builds the catalog |
| `src/schema/sample.js` | Demo work items and migrations used by **Load demo** |
| `src/analysis.js` | Asset resolution, linking, owners, history, dependencies, risk |
| `src/atlassian.js` | Jira and Confluence REST helpers (asUser, permission-checked fallback) |
| `src/service.js` | Import and demo use-cases with permission checks |
| `src/actions.js` | Rovo / MCP action handlers |
| `src/resolvers.js` | Backend for the UI |
| `src/frontend/` | UI Kit global page and issue panel |
| `test/` | `npm test` |

### Feeding it your real schema

Paste a `pg_dump --schema-only` or `mysqldump --no-data` output, or your migration files in order,
into **Import**. To keep it current, call `sync-schema` in `append` mode from CI or from your AI
client whenever a migration is merged. Put the Jira key and owner in the migration's leading
comment:

```sql
-- PAY-231 Store card payments separately
-- owner: Payments team
-- file: 004_payments.sql
CREATE TABLE payments (...);
```
