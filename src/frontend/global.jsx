import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Stack, Inline, Heading, Text, Button, Tabs, TabList, Tab, TabPanel, DynamicTable, TextArea, Textfield,
  Select, RadioGroup, SectionMessage, Spinner, Lozenge, Code, Label, EmptyState, Box, Strong,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { ImpactView, ExplainView } from './components';

const TYPE_LABEL = { software: 'software', service_desk: 'service desk', business: 'business' };

const CHANGE_OPTIONS = [
  { label: 'Just explain it (who, why, what depends on it)', value: '' },
  { label: 'Drop it', value: 'drop' },
  { label: 'Rename it', value: 'rename' },
  { label: 'Change its type', value: 'type change' },
  { label: 'Make it NOT NULL', value: 'not null' },
];

/* ------------------------------------------------------------------ */
/* Catalog tab                                                         */
/* ------------------------------------------------------------------ */
const CatalogTab = ({ catalog, onPick }) => {
  if (!catalog) {
    return <EmptyState header="No schema imported yet" description="Open the Import tab to paste DDL or migrations, load the demo data set, or sync from Claude Code / Cursor with the sync_schema MCP tool." />;
  }
  const head = { cells: [{ key: 'table', content: 'Table' }, { key: 'owner', content: 'Owner' }, { key: 'cols', content: 'Columns' }, { key: 'refs', content: 'Referenced by' }, { key: 'act', content: '' }] };
  const rows = catalog.tables.map((t) => ({
    key: t.table,
    cells: [
      { key: 'table', content: <Code>{t.table}</Code> },
      { key: 'owner', content: t.owner || '—' },
      { key: 'cols', content: <Text size="small">{t.columns.join(', ')}</Text> },
      { key: 'refs', content: t.referencedBy.length ? t.referencedBy.join(', ') : '—' },
      { key: 'act', content: <Button spacing="compact" onClick={() => onPick(t.table)}>Explore</Button> },
    ],
  }));
  return (
    <Stack space="space.200">
      <Text>
        <Strong>{catalog.totalTables}</Strong> tables and <Strong>{catalog.totalViews}</Strong> views, last synced {catalog.updatedAt ? new Date(catalog.updatedAt).toLocaleString() : 'never'}
        {catalog.sources?.length ? ` from “${catalog.sources[catalog.sources.length - 1].label}”` : ''}.
      </Text>
      <DynamicTable head={head} rows={rows} rowsPerPage={15} />
      {catalog.views.length ? (
        <Stack space="space.075">
          <Heading size="xsmall">Views</Heading>
          {catalog.views.map((v) => (
            <Inline key={v.view} space="space.100" alignBlock="center">
              <Code>{v.view}</Code>
              {v.materialized ? <Lozenge>materialized</Lozenge> : null}
              <Text color="color.text.subtle">reads {v.dependsOn.join(', ')}</Text>
              <Button spacing="compact" onClick={() => onPick(v.view)}>Explore</Button>
            </Inline>
          ))}
        </Stack>
      ) : null}
    </Stack>
  );
};

/* ------------------------------------------------------------------ */
/* Explore tab                                                         */
/* ------------------------------------------------------------------ */
// Inputs are uncontrolled (defaultValue): a controlled value round-trips through the UI Kit bridge on every
// keystroke and drops characters when typing fast or holding Backspace. The key remounts the field when the
// Catalog picks an asset.
const ExploreTab = ({ asset, setAsset, fieldKey }) => {
  const [change, setChange] = useState(CHANGE_OPTIONS[0]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  const run = async () => {
    if (!asset.trim()) return;
    setBusy(true);
    setResult(null);
    const res = change.value
      ? { type: 'impact', data: await invoke('impact', { asset, change: change.value }) }
      : { type: 'explain', data: await invoke('explain', { asset }) };
    setResult(res);
    setBusy(false);
  };

  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="end" shouldWrap>
        <Stack space="space.050">
          <Label labelFor="asset">Table, view or column</Label>
          <Textfield key={`asset-${fieldKey}`} id="asset" defaultValue={asset} placeholder="e.g. payments.amount_cents" onChange={(e) => setAsset(e.target.value)} width={320} />
        </Stack>
        <Stack space="space.050">
          <Label labelFor="change">What do you want to do?</Label>
          <Select inputId="change" options={CHANGE_OPTIONS} value={change} onChange={(v) => setChange(v)} />
        </Stack>
        <Button appearance="primary" onClick={run} isDisabled={busy || !asset.trim()}>{change.value ? 'Assess impact' : 'Explain'}</Button>
      </Inline>
      {busy ? <Spinner label="Reading the schema, Jira and Confluence" /> : null}
      {result?.type === 'impact' ? <ImpactView result={result.data} /> : null}
      {result?.type === 'explain' ? <ExplainView result={result.data} /> : null}
    </Stack>
  );
};

/* ------------------------------------------------------------------ */
/* Import tab                                                          */
/* ------------------------------------------------------------------ */
const ImportTab = ({ isAdmin, hasCatalog, onImported }) => {
  const [sql, setSql] = useState('');
  const [mode, setMode] = useState('replace');
  const [projects, setProjects] = useState([]);
  const [project, setProject] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  useEffect(() => {
    invoke('listProjects').then((r) => setProjects((r.projects || []).map((p) => ({ label: `${p.name} (${p.key}) · ${TYPE_LABEL[p.type] || p.type}`, value: p.key }))));
  }, []);

  const report = (r, what) => {
    if (r.error) setMsg({ appearance: 'error', text: r.error });
    else {
      setMsg({
        appearance: 'success',
        text: `${what}: ${r.tables} tables, ${r.views} views; understood ${r.statementsUnderstood} of ${r.statementsRead} statements${r.statementsSkipped ? ` (skipped ${r.statementsSkipped}${r.skippedExamples?.length ? `, e.g. “${r.skippedExamples[0]}”` : ''})` : ''}.${r.workItems ? ` Demo work items: ${Object.values(r.workItems).join(', ')}.` : ''}${r.warning ? ` ${r.warning}` : ''}`,
      });
      onImported();
    }
  };

  const doImport = async () => {
    setBusy(true); setMsg(null);
    report(await invoke('importSql', { sql, mode, source: mode === 'append' ? 'Pasted migration' : 'Pasted schema' }), 'Imported');
    setBusy(false);
  };
  const doDemo = async () => {
    setBusy(true); setMsg(null);
    report(await invoke('loadDemo', { projectKey: project?.value }), 'Demo loaded');
    setBusy(false);
  };

  const replaceBlocked = mode === 'replace' && hasCatalog && !isAdmin;
  return (
    <Stack space="space.300">
      {msg ? <SectionMessage appearance={msg.appearance}><Text>{msg.text}</Text></SectionMessage> : null}
      <Stack space="space.100">
        <Heading size="small">Paste a schema or migrations</Heading>
        <Text color="color.text.subtle">
          Postgres or MySQL DDL: a schema dump, or migration files in order. Comments before a statement are kept:
          Jira keys (PAY-123) link the change to its work item, “-- owner: Payments team” declares an owner, “-- file: 004_x.sql” names the migration.
        </Text>
        <TextArea isMonospaced minimumRows={12} defaultValue="" onChange={(e) => setSql(e.target.value)} placeholder={'-- file: 007_add_discounts.sql\n-- PAY-42 discounts for annual plans\n-- owner: Payments team\nALTER TABLE orders ADD COLUMN discount_cents integer;'} />
        <RadioGroup
          name="mode"
          value={mode}
          onChange={(e) => setMode(e.target.value)}
          options={[
            { label: 'Replace: this is the whole schema', value: 'replace' },
            { label: 'Append: these are new migrations on top of what is imported', value: 'append' },
          ]}
        />
        {replaceBlocked ? <Text color="color.text.warning">Only Jira administrators can replace the whole schema; you can append migrations.</Text> : null}
        <Inline><Button appearance="primary" onClick={doImport} isDisabled={busy || !sql.trim() || replaceBlocked}>Import</Button></Inline>
      </Stack>
      <Box padding="space.200" backgroundColor="color.background.neutral">
        <Stack space="space.100">
          <Heading size="small">Try it with demo data</Heading>
          <Text>
            Creates 7 example work items (stories, incidents) in the project you choose and imports an e-commerce schema whose migrations reference them,
            so every feature can be tried in a minute. Running it again reuses the same work items.
          </Text>
          <Inline space="space.100" alignBlock="center">
            <Box xcss={{ width: '320px' }}>
              <Select options={projects} value={project} onChange={setProject} placeholder="Choose a project" />
            </Box>
            <Button onClick={doDemo} isDisabled={busy || !project || (hasCatalog && !isAdmin)}>Load demo</Button>
          </Inline>
        </Stack>
      </Box>
      {busy ? <Spinner label="Working" /> : null}
    </Stack>
  );
};

/* ------------------------------------------------------------------ */
const App = () => {
  const [state, setState] = useState(null);
  const [tab, setTab] = useState(0);
  const [asset, setAsset] = useState('');
  const [picked, setPicked] = useState(0);

  const refresh = () => invoke('getSummary').then(setState);
  useEffect(() => { refresh(); }, []);

  if (!state) return <Spinner label="Loading" />;
  if (state.error) return <SectionMessage appearance="error"><Text>{state.error}</Text></SectionMessage>;

  return (
    <Stack space="space.200">
      <Stack space="space.050">
        <Text color="color.text.subtle">Who owns each table and column, why it changed, and what breaks if you change it — from your schema, Jira and Confluence.</Text>
      </Stack>
      <Tabs id="tabs" selected={tab} onChange={setTab}>
        <TabList>
          <Tab>Catalog</Tab>
          <Tab>Explore &amp; impact</Tab>
          <Tab>Import</Tab>
        </TabList>
        <TabPanel>
          <Box padding="space.200"><CatalogTab catalog={state.catalog} onPick={(a) => { setAsset(a); setPicked((n) => n + 1); setTab(1); }} /></Box>
        </TabPanel>
        <TabPanel>
          <Box padding="space.200"><ExploreTab asset={asset} setAsset={setAsset} fieldKey={picked} /></Box>
        </TabPanel>
        <TabPanel>
          <Box padding="space.200"><ImportTab isAdmin={state.isAdmin} hasCatalog={!!state.catalog} onImported={refresh} /></Box>
        </TabPanel>
      </Tabs>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
