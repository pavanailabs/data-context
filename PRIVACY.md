# Data Context: Privacy Policy

_Last updated: 18 December 2026_

Data Context ("the app") is a Forge app for Atlassian Jira and Confluence. This policy explains what
data the app handles and where.

## Where the app runs

The app runs entirely on Atlassian's Forge platform ("Runs on Atlassian"). It does not send data to
any server outside Atlassian, it declares no external network access (egress), and the developer has
no access to your site's data.

## What the app stores

The app stores one thing, in Forge storage for your site: the **schema catalog** produced from SQL
that a user of your site imports. The catalog holds table, view, column, index and constraint
definitions, plus the text of SQL comments (for example owner team names, migration file names and
Jira work item keys) and a short list of import events (source label, mode, time, statement count).

The app does **not** store Atlassian account IDs, user profiles, work item contents, comments or
Confluence page contents. Text you put into SQL comments (for example an `-- author:` line) is stored
as part of the catalog, so do not put personal data there that you do not want kept.

## What the app reads

To answer questions, the app reads Jira work items and Confluence search results **live, as the user
who asked**, using the Atlassian REST APIs. This data is used only to build the answer and is not
stored. If a request arrives through Atlassian's MCP server before the user has granted the app
consent, the app may read Jira work items with its own identity. Every such work item is checked
against the asking user's Browse permission first, and items the user cannot see are discarded.

## What the app changes

The app only creates or changes Jira work items when a user clicks **Load demo**. It then creates up
to seven demo work items labelled `data-context-demo`, assigns them to that user and moves the
historical ones to Done.

## Logs

Forge keeps operational logs (action names and timings, error messages) according to Atlassian's
standard retention. The logs do not contain work item or page contents.

## Deleting data

Uninstalling the app removes its Forge storage according to Atlassian's data retention for Forge
apps. An admin can also replace the catalog at any time by importing a new schema.

## Contact

Questions about this policy: see the support contact on the app's installation page.
