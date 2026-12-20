import React, { useEffect, useState } from 'react';
import { Stack, Inline, Heading, Text, Button, SectionMessage, Spinner, Lozenge, Code, CodeBlock, Link, Strong } from '@forge/react';
import { invoke } from '@forge/bridge';
import { relativeTime } from './components';

const SKILL_URL = 'https://github.com/pavanailabs/data-context/tree/main/skills/data-context';

// Snippets never contain a real token: they read DATA_CONTEXT_URL and DATA_CONTEXT_TOKEN from the
// CI secrets. They are built from arrays of lines so `${{ ... }}` is not read as a template literal.
const CURL_SNIPPET = [
  'curl -sS -X POST "$DATA_CONTEXT_URL" \\',
  '  -H "Authorization: Bearer $DATA_CONTEXT_TOKEN" \\',
  '  -H "Content-Type: application/json" \\',
  '  --data @payload.json',
].join('\n');

const PAYLOAD_SNIPPET = [
  '{',
  '  "mode": "propose",',
  '  "files": [',
  '    { "name": "006_add_gift_cards.sql", "sql": "-- PLAT-123 gift cards\\nCREATE TABLE gift_cards (...);" }',
  '  ],',
  '  "branch": "feature/PLAT-123-gift-cards",',
  '  "title": "PLAT-123 Add gift cards"',
  '}',
].join('\n');

const SCRIPT_SNIPPET = [
  '# On a pull request: proposes the changed migrations on the work item named in the branch or PR title',
  './ci/send-migrations.sh',
  '',
  '# After the merge to main: appends them to the catalog',
  './ci/send-migrations.sh --merged',
  '',
  '# Or name the files yourself',
  './ci/send-migrations.sh migrations/006_add_gift_cards.sql',
].join('\n');

const GITHUB_SNIPPET = [
  'name: data-context',
  'on:',
  '  pull_request:',
  '    paths: [\'migrations/**\']',
  '  push:',
  '    branches: [main]',
  '    paths: [\'migrations/**\']',
  'jobs:',
  '  send:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - uses: actions/checkout@v4',
  '        with: { fetch-depth: 0 }',
  '      - name: Propose migrations (pull requests)',
  '        if: github.event_name == \'pull_request\'',
  '        env:',
  '          DATA_CONTEXT_URL: ${{ secrets.DATA_CONTEXT_URL }}',
  '          DATA_CONTEXT_TOKEN: ${{ secrets.DATA_CONTEXT_TOKEN }}',
  '          DATA_CONTEXT_TITLE: ${{ github.event.pull_request.title }}',
  '        run: ./ci/send-migrations.sh',
  '      - name: Append merged migrations (main)',
  '        if: github.event_name == \'push\'',
  '        env:',
  '          DATA_CONTEXT_URL: ${{ secrets.DATA_CONTEXT_URL }}',
  '          DATA_CONTEXT_TOKEN: ${{ secrets.DATA_CONTEXT_TOKEN }}',
  '        run: ./ci/send-migrations.sh --merged',
].join('\n');

const BITBUCKET_SNIPPET = [
  '# Repository variables (secured): DATA_CONTEXT_URL, DATA_CONTEXT_TOKEN',
  'clone:',
  '  depth: full',
  'pipelines:',
  '  pull-requests:',
  '    \'**\':',
  '      - step:',
  '          name: Propose migrations to Data Context',
  '          script:',
  '            - git fetch origin main:refs/remotes/origin/main',
  '            - ./ci/send-migrations.sh',
  '  branches:',
  '    main:',
  '      - step:',
  '          name: Append merged migrations to Data Context',
  '          script:',
  '            - ./ci/send-migrations.sh --merged',
].join('\n');

const Snippet = ({ title, text, language }) => (
  <Stack space="space.050">
    <Text><Strong>{title}</Strong></Text>
    <CodeBlock text={text} language={language || 'bash'} shouldWrapLongLines />
  </Stack>
);

/** Describes the last push the CI webtrigger received. */
const lastPushLine = (p) => {
  const files = `${p.files} file${p.files === 1 ? '' : 's'}`;
  return `Last push: ${[relativeTime(p.at), p.mode, files, p.status].filter(Boolean).join(', ')}`;
};

/** Connect tab (admins only): CI pipeline token and snippets, and the MCP setup for AI editors. */
export const ConnectTab = () => {
  const [info, setInfo] = useState(null);
  const [token, setToken] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const load = () => invoke('connectInfo').then(setInfo);
  useEffect(() => { load(); }, []);

  const rotate = async () => {
    setBusy(true); setError(null);
    const r = await invoke('rotateToken');
    if (r.error) setError(r.error);
    else { setToken(r.token); await load(); }
    setBusy(false);
  };

  if (!info) return <Spinner label="Loading" />;
  if (info.error) return <SectionMessage appearance="error"><Text>{info.error}</Text></SectionMessage>;

  return (
    <Stack space="space.400">
      <Stack space="space.200">
        <Stack space="space.050">
          <Heading size="medium">CI pipeline</Heading>
          <Text color="color.text.subtle">
            Send migration files from CI. On a pull request the migration is attached to its Jira work item as a proposal, with a review.
            After the merge it is appended to the catalog, so the catalog stays current.
          </Text>
        </Stack>

        <Stack space="space.050">
          <Text><Strong>Web trigger URL</Strong></Text>
          <CodeBlock text={info.url || 'Not available yet. Deploy the app, then reload this page.'} language="text" shouldWrapLongLines />
        </Stack>

        <Stack space="space.100">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Text><Strong>Token</Strong></Text>
            {info.hasToken ? <Lozenge appearance="success">set</Lozenge> : <Lozenge>not generated</Lozenge>}
            <Button onClick={rotate} isDisabled={busy}>{info.hasToken ? 'Rotate token' : 'Generate token'}</Button>
          </Inline>
          {error ? <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage> : null}
          {token ? (
            <SectionMessage appearance="warning" title="Your new token">
              <Stack space="space.100">
                <Code>{token}</Code>
                <Text>Copy it now; it won't be shown again. Rotating replaces the old token.</Text>
                <Text>Save it, and the URL above, as the CI secrets DATA_CONTEXT_TOKEN and DATA_CONTEXT_URL.</Text>
              </Stack>
            </SectionMessage>
          ) : null}
          {info.lastPush
            ? <Text color="color.text.subtle">{lastPushLine(info.lastPush)}</Text>
            : <Text color="color.text.subtle">No push received yet.</Text>}
        </Stack>

        <Text>Jira keys come from the branch name or the pull request title, for example <Code>feature/PLAT-123-gift-cards</Code>.</Text>

        <Snippet title="Plain curl" text={CURL_SNIPPET} />
        <Snippet title="payload.json" text={PAYLOAD_SNIPPET} language="json" />
        <Stack space="space.050">
          <Snippet title="Repo script (proposes by default; --merged appends)" text={SCRIPT_SNIPPET} />
          <Text size="small" color="color.text.subtle">
            Copy ci/send-migrations.sh from <Link href="https://github.com/pavanailabs/data-context/tree/main/ci" openNewTab>the open-source repo</Link> into yours.
          </Text>
        </Stack>
        <Snippet title="GitHub Actions: propose on pull requests, append on merge to main" text={GITHUB_SNIPPET} language="yaml" />
        <Snippet title="Bitbucket Pipelines: propose on pull requests, append on merge to main" text={BITBUCKET_SNIPPET} language="yaml" />
      </Stack>

      <Stack space="space.200">
        <Stack space="space.050">
          <Heading size="medium">AI editors (MCP)</Heading>
          <Text color="color.text.subtle">
            Let Claude Code, Cursor and other MCP clients review a migration and attach it to a work item before it is merged.
          </Text>
        </Stack>
        <Stack space="space.050">
          <Text><Strong>MCP server URL</Strong></Text>
          <Code>{info.mcpUrl}</Code>
        </Stack>
        <Snippet title="Add it to Claude Code" text={`claude mcp add --transport http data-context ${info.mcpUrl}`} />
        <Text>A Jira administrator enables the Data Context tools once in the app's settings.</Text>
        <Text>
          Add the open-source skill so the editor knows when to review: <Link href={SKILL_URL} openNewTab>data-context skill on GitHub</Link>.
        </Text>
      </Stack>
    </Stack>
  );
};
