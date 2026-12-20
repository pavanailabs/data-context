---
name: data-context
description: Use before writing or changing a database migration, when asked who owns a table or column or why it changed, and when reviewing migrations. Checks owners, history and impact through the Data Context MCP tools, reviews the SQL before it runs, and attaches the migration to its Jira work item.
---

# Data Context

Data Context links database migrations to the Jira work items behind them. It answers who owns a
table or column, why it changed, and what breaks if you change it. It can also review a migration
before it runs and attach it to the ticket. This skill tells you when to call each tool and in what
order.

## Setup (once)

1. Add the MCP server. For Claude Code:
   ```bash
   claude mcp add --transport http data-context https://mcp.atlassian.com/forge/ff05f046-38d0-45e9-a777-640f2c5bb1cc
   ```
   Other MCP clients take the same URL as an HTTP server. Sign in to Atlassian when the client asks
   and pick your site.
2. A site admin enables the app's tools once: admin.atlassian.com → Apps → Sites → your site →
   Connected apps → data-context → View app details → Tools → *Expose tools to MCP-compatible apps* →
   **Enable tools**.
3. Check the connection by calling `list-data-assets`. If it says no schema is imported, ask someone
   to import one in Jira (Apps → Data Context → Review & import), or to press **Load demo** there to
   try it with sample data.

## Tools

| Tool | Call it when |
|---|---|
| `list-data-assets` | You need exact table, view or column names, or a list of what an owner has. Optional `filter`. |
| `explain-data-asset` | Someone asks who owns an asset or why it looks the way it does. Input `asset`, such as `orders` or `payments.amount_cents`. |
| `assess-change-impact` | Before you write any drop, rename, type change or NOT NULL. Inputs `asset` and `change` in plain words. |
| `find-assets-in-issue` | You start from a Jira work item and need to know which tables and columns it touches. Input `issueKey`. |
| `review-migration` | You have written migration SQL and want it checked before it runs. Inputs `sql`, optional `issueKey` and `source`. Changes nothing. |
| `propose-migration` | The user agrees the reviewed migration is right. It attaches the SQL to the work item. Inputs `sql`, `issueKey`, `source`. |
| `sync-schema` | You are told to import SQL. Input `mode`: `append` for new migrations. See the rule below. |

## Workflow for a schema change

1. **Find the target.** If the user gave a Jira key, call `find-assets-in-issue`. Otherwise call
   `explain-data-asset` on the asset. Note the owner and the history.
2. **Assess the impact** with `assess-change-impact`. Read the dependents, open work on the same
   asset, past incidents and the people to notify.
3. **Write the migration** in the repository's migrations folder, following these conventions:
   - Start the file with `-- file: NNN_name.sql`.
   - Put the Jira key and the reason in a comment directly above every statement:
     `-- PLAT-123 large invoices overflow 32-bit integers`.
   - Put `-- owner: Team name` above every new table and view.
   - Do not add `BEGIN` or `COMMIT` if the repository's runner already wraps each file in a transaction.
4. **Review it.** Call `review-migration` with the full file text and the Jira key. Fix every
   error, then call it again. Repeat until there are no errors. Think about each warning and either
   fix it or tell the user why you left it.
5. **Propose it.** When the user agrees, call `propose-migration`. The ticket now shows the SQL and
   its review.
6. **Never call `sync-schema` with `mode: replace`.** Replace overwrites the whole catalog and needs
   a Jira admin. New migrations reach the catalog when they are merged, because the CI connector
   appends them. Use `sync-schema` with `append` only if the user asks for it.

## Presenting results

Lead with the verdict: does the migration run, and what is the impact. Then list the blocking
errors, each with its fix. Then the warnings. Keep it short. Never invent owners, keys or links.
Quote only what the tools returned.

## Worked example

Ticket PLAT-33514: "Migrate payments.amount_cents from integer to bigint".

1. `find-assets-in-issue PLAT-33514` returns `payments.amount_cents`. `assess-change-impact` shows
   that Payments team owns it, that the materialized view `daily_revenue` reads it (so the Data &
   Analytics team needs to know), and that it was involved in a past incident: the revenue dashboard
   double-counted partial refunds.
2. You write the obvious migration:
   ```sql
   -- file: 006_payments_amount_bigint.sql
   -- PLAT-33514 large B2B invoices overflow 32-bit integers
   ALTER TABLE payments ALTER COLUMN amount_cents TYPE BIGINT;
   ```
3. `review-migration` reports a blocking error, headed *Will fail as written: Postgres refuses to
   change payments.amount_cents while daily_revenue reads it. Impact if fixed: MEDIUM.* Postgres
   refuses to change the type of any column a view reads.
4. You fix it by dropping the view, altering the column and recreating the view, each statement
   with its key and reason. Creating a materialized view populates it, so no refresh follows.
   ```sql
   -- PLAT-33514 daily_revenue reads amount_cents, and Postgres refuses ALTER TYPE while it exists
   DROP MATERIALIZED VIEW daily_revenue;

   -- PLAT-33514 large B2B invoices overflow 32-bit integers
   ALTER TABLE payments ALTER COLUMN amount_cents TYPE BIGINT;

   -- PLAT-33514 recreate the revenue view (CREATE populates it)
   CREATE MATERIALIZED VIEW daily_revenue AS
     SELECT date_trunc('day', o.created_at) AS day, sum(p.amount_cents) AS revenue_cents
     FROM orders o JOIN payments p ON p.order_id = o.id
     WHERE p.status = 'captured'
     GROUP BY 1;
   ```
5. `review-migration` again: *Runs as written, with 2 warnings. Impact: MEDIUM.* The warnings: the
   type change rewrites the table under an ACCESS EXCLUSIVE lock, and `refunds.amount_cents` keeps
   INTEGER. You show the user the verdict and the warnings. The user agrees, and you call
   `propose-migration`.
6. The user merges. CI appends the migration, and the history of `payments.amount_cents` now names
   PLAT-33514 as the reason for the change.
