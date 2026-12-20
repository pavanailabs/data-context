# Data Context: Privacy Policy

_Last updated: 20 December 2026_

Data Context ("the app") is a Forge app for Atlassian Jira and Confluence. This policy explains what
data the app handles and where.

## Where the app runs

The app runs entirely on Atlassian's Forge platform ("Runs on Atlassian"). It does not send data to
any server outside Atlassian, it declares no external network access (egress), and the developer has
no access to your site's data.

## What the app stores

The app stores the following in Forge storage for your site:

- The **schema catalog** produced from SQL that a user of your site imports. It holds table, view,
  column, index and constraint definitions, plus the text of SQL comments (for example owner team
  names, migration file names and Jira work item keys), the time of each change imported later, and a
  short list of import events (source label, mode, time, statement count).
- **Proposals.** When a migration is proposed for a Jira work item (from the app, from the Rovo agent
  or MCP, or from CI), the app stores its SQL text and file names against that work item key. It does
  not store the review: the review is recomputed each time someone views the proposal, with that
  viewer's permissions. A proposal is removed when CI appends the merged migration, or when the demo
  is reloaded.
- **CI connector data**, if a Jira admin creates a token: only a SHA-256 hash of the token (the token
  itself is shown once and never stored) and a record of the last push: time, mode, number of files
  and status.

Branch names and pull request titles sent by CI are used only to find Jira keys. They are not stored.

The app does **not** store Atlassian account IDs, user profiles, work item contents, comments or
Confluence page contents. Text you put into SQL comments (for example an `-- author:` line) is stored
as part of the catalog, and the SQL of a proposal is stored as written, so do not put personal data
or secrets there that you do not want kept.

## The CI web trigger

The connector is a Forge web trigger. It accepts a request only with a valid token. Its responses
are fixed, predefined texts (accepted, bad request, unauthorized, too large, error) that contain no
data from your site, so nothing leaves Atlassian through it.

## What the app reads

To answer questions, the app reads Jira work items and Confluence search results **live, as the user
who asked**, using the Atlassian REST APIs. This data is used only to build the answer and is not
stored. If a request arrives through Atlassian's MCP server before the user has granted the app
consent, the app may read Jira work items with its own identity. Every such work item is checked
against the asking user's Browse permission first, and items the user cannot see are discarded.

## What the app changes

The app only creates or changes Jira work items when a user clicks **Load demo**. It then creates up
to seven demo work items labelled `data-context-demo`, assigns them to that user and moves the
historical ones to Done. Load demo also stores a sample proposal on one of them.

Before the app stores a proposal that a person submits, it checks that this person can see the work item.

## Logs

Forge keeps operational logs (action names and timings, error messages) according to Atlassian's
standard retention. The logs do not contain work item or page contents.

## Deleting data

Uninstalling the app removes its Forge storage according to Atlassian's data retention for Forge
apps. An admin can also replace the catalog at any time by importing a new schema.

## Contact

Questions about this policy: see the support contact on the app's installation page.
