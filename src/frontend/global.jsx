import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Stack, Inline, Heading, Text, Button, Tabs, TabList, Tab, TabPanel, DynamicTable, TextArea, Textfield,
  Select, SectionMessage, Spinner, Lozenge, Code, Label, Box, Strong, Link,
  Modal, ModalHeader, ModalTitle, ModalBody, ModalFooter, ModalTransition,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { ImpactView, ExplainView, ReviewView } from './components';
import { ConnectTab } from './connect';

const TYPE_LABEL = { software: 'software', service_desk: 'service desk', business: 'business' };
const SKILL_URL = 'https://github.com/pavanailabs/data-context/tree/main/skills/data-context';

// Tab positions. Connect only exists for admins, so it is last and its index is never used otherwise.
const TAB_CATALOG = 0;
const TAB_EXPLORE = 1;
const TAB_REVIEW = 2;
const TAB_CONNECT = 3;

const CHANGE_OPTIONS = [
  { label: 'Just explain it (who, why, what depends on it)', value: '' },
  { label: 'Drop it', value: 'drop' },
  { label: 'Rename it', value: 'rename' },
  { label: 'Change its type', value: 'type change' },
  { label: 'Make it NOT NULL', value: 'not null' },
];

// What the SQL box shows while it is empty: the comment conventions the parser understands.
const SQL_PLACEHOLDER = [
  '-- file: 006_add_gift_cards.sql',
  '-- PLAT-123 why the change is needed',
  '-- owner: Checkout team',
  'CREATE TABLE gift_cards (',
  '  id bigint PRIMARY KEY,',
  '  order_id bigint REFERENCES orders (id),',
  '  balance_cents bigint NOT NULL',
  ');',
].join('\n');

/* ------------------------------------------------------------------ */
/* Catalog tab                                                         */
/* ------------------------------------------------------------------ */
const Step = ({ number, title, children }) => (
  <Inline space="space.200" alignBlock="start">
    <Lozenge appearance="inprogress" isBold>{`${number}`}</Lozenge>
    <Stack space="space.075">
      <Text><Strong>{title}</Strong></Text>
      {children}
    </Stack>
  </Inline>
);

const GettingStarted = ({ isAdmin, ciConfigured, onGo }) => (
  <Box padding="space.200" backgroundColor="color.background.neutral">
    <Stack space="space.300">
      <Stack space="space.050">
        <Heading size="medium">Getting started</Heading>
        <Text color="color.text.subtle">No schema yet. Three steps, and the catalog stays current from then on.</Text>
      </Stack>
      <Step number={1} title="Load the demo or paste your migrations">
        <Text color="color.text.subtle">Review a migration before it ships, then add it to the catalog. The demo creates example work items and a sample schema.</Text>
        <Inline><Button appearance="primary" onClick={() => onGo(TAB_REVIEW)}>Open Review &amp; import</Button></Inline>
      </Step>
      <Step number={2} title="Connect your CI so merged migrations keep the catalog current">
        {ciConfigured ? <Inline><Lozenge appearance="success">connected</Lozenge></Inline> : null}
        {isAdmin ? (
          <Inline><Button onClick={() => onGo(TAB_CONNECT)}>Open Connect</Button></Inline>
        ) : (
          <Text color="color.text.subtle">A Jira administrator sets this up on the Connect tab.</Text>
        )}
      </Step>
      <Step number={3} title="Connect your AI editor over MCP and add the open-source skill">
        <Text color="color.text.subtle">
          Claude Code and Cursor can then review a migration and attach it to a work item.
          {isAdmin ? ' The command is on the Connect tab.' : ' A Jira administrator can share the command.'}
        </Text>
        <Inline><Link href={SKILL_URL} openNewTab>data-context skill on GitHub</Link></Inline>
      </Step>
    </Stack>
  </Box>
);

const CatalogTab = ({ catalog, isAdmin, ciConfigured, onPick, onGo }) => {
  if (!catalog) return <GettingStarted isAdmin={isAdmin} ciConfigured={ciConfigured} onGo={onGo} />;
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
        <Strong>{catalog.totalTables}</Strong> {catalog.totalTables === 1 ? 'table' : 'tables'} and <Strong>{catalog.totalViews}</Strong> {catalog.totalViews === 1 ? 'view' : 'views'}, last synced {catalog.updatedAt ? new Date(catalog.updatedAt).toLocaleString() : 'never'}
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
/* Review & import tab                                                 */
/* ------------------------------------------------------------------ */
// Up to this many names are listed in the replace dialog; the rest are summarised as a count.
const NAME_LIST_LIMIT = 40;

const NameList = ({ title, names }) => {
  if (!names.length) return null;
  const shown = names.slice(0, NAME_LIST_LIMIT);
  return (
    <Stack space="space.075">
      <Text><Strong>{title} ({names.length})</Strong></Text>
      <Inline space="space.075" shouldWrap>
        {shown.map((n) => <Code key={n}>{n}</Code>)}
        {names.length > shown.length ? <Text color="color.text.subtle">{`and ${names.length - shown.length} more`}</Text> : null}
      </Inline>
    </Stack>
  );
};

/** Dialog shown before "Replace whole schema" does anything: lists what would disappear. */
const ReplaceDialog = ({ preview, busy, onCancel, onConfirm }) => {
  const removedTables = preview.removedTables || [];
  const removedViews = preview.removedViews || [];
  const nothingRemoved = !removedTables.length && !removedViews.length;
  return (
    <Modal onClose={onCancel}>
      <ModalHeader>
        <ModalTitle appearance="warning">Replace the whole schema?</ModalTitle>
      </ModalHeader>
      <ModalBody>
        <Stack space="space.200">
          <Text>
            The catalog will contain only what you pasted. The migration history of anything not in it is lost, and so are its links to work items.
          </Text>
          {nothingRemoved ? <Text color="color.text.subtle">Nothing is removed: every existing table and view is in the pasted SQL.</Text> : null}
          <NameList title="Tables that will be removed" names={removedTables} />
          <NameList title="Views that will be removed" names={removedViews} />
          <Text color="color.text.subtle">
            {`${preview.keptTables ?? 0} existing ${(preview.keptTables ?? 0) === 1 ? 'table stays' : 'tables stay'}${preview.newTables?.length ? `, ${preview.newTables.length} new ${preview.newTables.length === 1 ? 'table is' : 'tables are'} added` : ''}.`}
          </Text>
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onCancel} isDisabled={busy}>Cancel</Button>
        <Button appearance="danger" onClick={onConfirm} isDisabled={busy}>Replace</Button>
      </ModalFooter>
    </Modal>
  );
};

const ReviewImportTab = ({ isAdmin, hasCatalog, onImported }) => {
  // Text inputs are uncontrolled (defaultValue); we only read what was typed. `fieldKey` remounts them on Clear.
  const [sql, setSql] = useState('');
  const [source, setSource] = useState('');
  const [issueKey, setIssueKey] = useState('');
  const [fieldKey, setFieldKey] = useState(0);
  const [review, setReview] = useState(null);
  const [preview, setPreview] = useState(null);
  const [projects, setProjects] = useState([]);
  const [project, setProject] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  useEffect(() => {
    invoke('listProjects').then((r) => setProjects((r.projects || []).map((p) => ({ label: `${p.name} (${p.key}) · ${TYPE_LABEL[p.type] || p.type}`, value: p.key }))));
  }, []);

  const report = (r, what) => {
    if (r.error) {
      setMsg({ appearance: 'error', text: r.error });
      return false;
    }
    setMsg({
      appearance: 'success',
      text: `${what}: ${r.tables} ${r.tables === 1 ? 'table' : 'tables'}, ${r.views} ${r.views === 1 ? 'view' : 'views'}; understood ${r.statementsUnderstood} of ${r.statementsRead} statements${r.statementsSkipped ? ` (skipped ${r.statementsSkipped}${r.skippedExamples?.length ? `, e.g. “${r.skippedExamples[0]}”` : ''})` : ''}.${r.workItems ? ` Demo work items: ${Object.values(r.workItems).join(', ')}.` : ''}${r.warning ? ` ${r.warning}` : ''}`,
    });
    onImported();
    return true;
  };

  const trimmedKey = issueKey.trim();
  const trimmedSource = source.trim();

  const doReview = async () => {
    setBusy(true); setMsg(null);
    const res = await invoke('review', { sql, issueKey: trimmedKey || undefined });
    if (res.error) { setReview(null); setMsg({ appearance: 'error', text: res.error }); } else setReview(res);
    setBusy(false);
  };

  // Append is the default and the only import a single click can trigger.
  const doAppend = async () => {
    setBusy(true); setMsg(null);
    await report(await invoke('importSql', { sql, mode: 'append', source: trimmedSource || 'Pasted migration', issueKey: trimmedKey || undefined }), 'Appended');
    setBusy(false);
  };

  const doReplacePreview = async () => {
    setBusy(true); setMsg(null);
    const res = await invoke('replacePreview', { sql });
    if (res.error) setMsg({ appearance: 'error', text: res.error });
    else setPreview(res);
    setBusy(false);
  };

  const doReplace = async () => {
    setBusy(true); setMsg(null);
    const ok = await report(await invoke('importSql', { sql, mode: 'replace', source: trimmedSource || 'Pasted schema', issueKey: trimmedKey || undefined }), 'Replaced');
    setBusy(false);
    // On a refusal the dialog stays closed too: the message above explains why.
    setPreview(null);
    if (ok) setReview(null);
  };

  const doDemo = async () => {
    setBusy(true); setMsg(null);
    report(await invoke('loadDemo', { projectKey: project?.value }), 'Demo loaded');
    setBusy(false);
  };

  const doClear = () => {
    setSql(''); setSource(''); setIssueKey('');
    setReview(null); setMsg(null);
    setFieldKey((n) => n + 1);
  };

  const empty = !sql.trim();
  return (
    <Stack space="space.300">
      <Stack space="space.200">
        <Stack space="space.075">
          <Heading size="small">Review a migration, then add it to the catalog</Heading>
          <Text color="color.text.subtle">
            Postgres or MySQL DDL: new migrations, or a whole schema dump. Comments before a statement are kept:
            a Jira key (PLAT-123) links the change to its work item, “-- owner: Checkout team” declares an owner, “-- file: 006_x.sql” names the migration.
          </Text>
        </Stack>
        <Stack space="space.050">
          <Label labelFor="sql">SQL</Label>
          <TextArea key={`sql-${fieldKey}`} id="sql" isMonospaced minimumRows={12} defaultValue="" onChange={(e) => setSql(e.target.value)} placeholder={SQL_PLACEHOLDER} />
        </Stack>
        <Inline space="space.200" shouldWrap>
          <Stack space="space.050">
            <Label labelFor="source">Source (optional)</Label>
            <Textfield key={`source-${fieldKey}`} id="source" defaultValue="" placeholder="e.g. PR 482 or 006_add_gift_cards.sql" onChange={(e) => setSource(e.target.value)} width={320} />
          </Stack>
          <Stack space="space.050">
            <Label labelFor="issueKey">Work item key (optional)</Label>
            <Textfield key={`key-${fieldKey}`} id="issueKey" defaultValue="" placeholder="e.g. PLAT-123" onChange={(e) => setIssueKey(e.target.value)} width={200} />
          </Stack>
        </Inline>
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Button appearance="primary" onClick={doReview} isDisabled={busy || empty}>Review</Button>
          <Button onClick={doAppend} isDisabled={busy || empty}>Append to catalog</Button>
          {isAdmin ? <Button appearance="subtle" onClick={doReplacePreview} isDisabled={busy || empty}>Replace whole schema…</Button> : null}
          <Button appearance="subtle" onClick={doClear} isDisabled={busy}>Clear</Button>
        </Inline>
        <Text size="small" color="color.text.subtle">
          Review checks the migration against the catalog and changes nothing. Append adds it on top of what is already in the catalog.
        </Text>
      </Stack>

      {busy ? <Spinner label="Working" /> : null}
      {msg ? <SectionMessage appearance={msg.appearance}><Text>{msg.text}</Text></SectionMessage> : null}
      {review ? (
        <Stack space="space.150">
          <Heading size="small">Review</Heading>
          <ReviewView review={review} />
        </Stack>
      ) : null}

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

      <ModalTransition>
        {preview ? <ReplaceDialog preview={preview} busy={busy} onCancel={() => setPreview(null)} onConfirm={doReplace} /> : null}
      </ModalTransition>
    </Stack>
  );
};

/* ------------------------------------------------------------------ */
const App = () => {
  const [state, setState] = useState(null);
  const [tab, setTab] = useState(TAB_CATALOG);
  const [asset, setAsset] = useState('');
  const [picked, setPicked] = useState(0);

  const refresh = () => invoke('getSummary').then(setState);
  useEffect(() => { refresh(); }, []);

  if (!state) return <Spinner label="Loading" />;
  if (state.error) return <SectionMessage appearance="error"><Text>{state.error}</Text></SectionMessage>;

  const catalogPanel = (
    <Box padding="space.200">
      <CatalogTab
        catalog={state.catalog}
        isAdmin={state.isAdmin}
        ciConfigured={state.ciConfigured}
        onPick={(a) => { setAsset(a); setPicked((n) => n + 1); setTab(TAB_EXPLORE); }}
        onGo={setTab}
      />
    </Box>
  );
  const explorePanel = <Box padding="space.200"><ExploreTab asset={asset} setAsset={setAsset} fieldKey={picked} /></Box>;
  const reviewPanel = <Box padding="space.200"><ReviewImportTab isAdmin={state.isAdmin} hasCatalog={!!state.catalog} onImported={refresh} /></Box>;

  return (
    <Stack space="space.200">
      <Stack space="space.050">
        <Text color="color.text.subtle">Who owns each table and column, why it changed, and what breaks if you change it — from your schema, Jira and Confluence.</Text>
      </Stack>
      {/* Two explicit trees: the Connect tab is admin-only, and Tabs should not be given null children. */}
      {state.isAdmin ? (
        <Tabs id="tabs" selected={tab} onChange={setTab}>
          <TabList>
            <Tab>Catalog</Tab>
            <Tab>Explore &amp; impact</Tab>
            <Tab>Review &amp; import</Tab>
            <Tab>Connect</Tab>
          </TabList>
          <TabPanel>{catalogPanel}</TabPanel>
          <TabPanel>{explorePanel}</TabPanel>
          <TabPanel>{reviewPanel}</TabPanel>
          <TabPanel><Box padding="space.200"><ConnectTab /></Box></TabPanel>
        </Tabs>
      ) : (
        <Tabs id="tabs" selected={Math.min(tab, TAB_REVIEW)} onChange={setTab}>
          <TabList>
            <Tab>Catalog</Tab>
            <Tab>Explore &amp; impact</Tab>
            <Tab>Review &amp; import</Tab>
          </TabList>
          <TabPanel>{catalogPanel}</TabPanel>
          <TabPanel>{explorePanel}</TabPanel>
          <TabPanel>{reviewPanel}</TabPanel>
        </Tabs>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
