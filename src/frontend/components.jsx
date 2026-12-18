import React from 'react';
import { Stack, Inline, Text, Heading, Lozenge, Link, SectionMessage, Box, Strong, Code, Tag, TagGroup } from '@forge/react';

const RISK_APPEARANCE = { HIGH: 'removed', MEDIUM: 'moved', LOW: 'success' };

export const RiskLozenge = ({ level }) => (
  <Lozenge appearance={RISK_APPEARANCE[level] || 'default'} isBold>
    {level} risk
  </Lozenge>
);

/** One Jira work item as a link with status. */
export const IssueLine = ({ issue }) => (
  <Inline space="space.100" alignBlock="center" shouldWrap>
    {issue.url ? <Link href={issue.url} openNewTab>{issue.key}</Link> : <Strong>{issue.key}</Strong>}
    {issue.summary ? <Text>{issue.summary}</Text> : null}
    {issue.status ? <Lozenge>{issue.status}</Lozenge> : null}
    {issue.assignee ? <Text color="color.text.subtle">· {issue.assignee}</Text> : null}
  </Inline>
);

const Section = ({ title, children }) => (
  <Stack space="space.075">
    <Heading size="xsmall">{title}</Heading>
    {children}
  </Stack>
);

const Owners = ({ owners, notify }) => {
  const items = [owners?.team, ...(owners?.people || []).map((p) => p.name)].filter(Boolean);
  const extra = (notify || []).filter((n) => !items.includes(n));
  if (!items.length && !extra.length) return <Text color="color.text.subtle">No owner declared and nobody has worked on it in Jira yet.</Text>;
  return (
    <TagGroup>
      {items.map((o) => <Tag key={o} text={o} color="blue" />)}
      {extra.map((o) => <Tag key={o} text={`notify: ${o}`} color="grey" />)}
    </TagGroup>
  );
};

const Dependencies = ({ deps }) => {
  const lines = [
    ...deps.referencedBy.map((d) => `${d.table}(${d.columns.join(', ')}) references it${d.onDelete ? ` · ON DELETE ${d.onDelete}` : ''}`),
    ...deps.views.map((v) => `${v.materialized ? 'materialized view' : 'view'} ${v.view} reads it`),
    ...deps.references.map((d) => `references ${d.references}(${d.refColumns.join(', ')})`),
    ...deps.indexes.map((i) => `${i.unique ? 'unique index' : 'index'} ${i.name || ''} (${i.columns.join(', ')})`),
  ];
  if (!lines.length) return <Text color="color.text.subtle">Nothing in the schema depends on it.</Text>;
  return <Stack space="space.050">{lines.map((l) => <Text key={l}>• {l}</Text>)}</Stack>;
};

/** Full rendering of an assess-change-impact result. */
export const ImpactView = ({ result, compact }) => {
  if (result.error) return <SectionMessage appearance="error"><Text>{result.error}</Text></SectionMessage>;
  if (result.candidates) return <SectionMessage appearance="warning" title="Which one did you mean?"><Text>{result.candidates.join(', ')}</Text></SectionMessage>;
  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Code>{result.asset}</Code>
        <RiskLozenge level={result.risk.level} />
        <Text color="color.text.subtle">{result.change}</Text>
      </Inline>
      <Section title="Why">
        <Stack space="space.050">{result.risk.reasons.map((r) => <Text key={r}>• {r}</Text>)}</Stack>
      </Section>
      <Section title="Owners and people to notify">
        <Owners owners={result.owners} notify={result.notify} />
      </Section>
      {result.incidents.length ? (
        <Section title="Past incidents">
          {result.incidents.map((i) => <IssueLine key={i.key} issue={i} />)}
        </Section>
      ) : null}
      {result.openWork.length ? (
        <Section title="Open work that touches it">
          {result.openWork.map((i) => <IssueLine key={i.key} issue={i} />)}
        </Section>
      ) : null}
      {compact ? null : (
        <Section title="Schema dependencies">
          <Dependencies deps={result.dependencies} />
        </Section>
      )}
      {result.recommendedSteps.length ? (
        <Section title="Recommended steps">
          <Stack space="space.050">{result.recommendedSteps.map((s, n) => <Text key={s}>{n + 1}. {s}</Text>)}</Stack>
        </Section>
      ) : null}
      {result.docs?.length ? (
        <Section title="Docs">
          {result.docs.map((d) => <Link key={d.id} href={d.url} openNewTab>{d.title}</Link>)}
        </Section>
      ) : null}
      {result.notes?.length && !compact ? <Text color="color.text.subtlest" size="small">{result.notes.join(' ')}</Text> : null}
    </Stack>
  );
};

/** Full rendering of an explain-data-asset result. */
export const ExplainView = ({ result }) => {
  if (result.error) return <SectionMessage appearance="error"><Text>{result.error}</Text></SectionMessage>;
  if (result.candidates) return <SectionMessage appearance="warning" title="Which one did you mean?"><Text>{result.candidates.join(', ')}</Text></SectionMessage>;
  const d = result.definition;
  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center">
        <Code>{result.asset}</Code>
        <Lozenge appearance="inprogress">{d.kind}</Lozenge>
        {d.type ? <Text>{d.type}{d.nullable === false ? ' NOT NULL' : ''}</Text> : null}
      </Inline>
      {result.note ? <SectionMessage appearance="information"><Text>{result.note}</Text></SectionMessage> : null}
      {d.comment ? <Text><Strong>Comment:</Strong> {d.comment}</Text> : null}
      <Section title="Owners">
        <Owners owners={result.owners} />
      </Section>
      <Section title="Why it looks like this (migration history)">
        {result.whyItChanged.length ? result.whyItChanged.map((h, n) => (
          <Box key={`${n}`} padding="space.050">
            <Stack space="space.025">
              <Text><Strong>{h.migration || 'unknown migration'}</Strong> · {h.change}</Text>
              {h.reason ? <Text color="color.text.subtle">“{h.reason}”</Text> : null}
              {h.workItems.map((i) => <IssueLine key={i.key} issue={i} />)}
            </Stack>
          </Box>
        )) : <Text color="color.text.subtle">No recorded changes.</Text>}
      </Section>
      <Section title="Schema dependencies">
        <Dependencies deps={result.dependencies} />
      </Section>
      {result.incidents.length ? <Section title="Past incidents">{result.incidents.map((i) => <IssueLine key={i.key} issue={i} />)}</Section> : null}
      {result.openWork.length ? <Section title="Open work">{result.openWork.map((i) => <IssueLine key={i.key} issue={i} />)}</Section> : null}
      {result.otherMentions.length ? <Section title="Other work items that mention it">{result.otherMentions.map((i) => <IssueLine key={i.key} issue={i} />)}</Section> : null}
      {result.docs?.length ? <Section title="Docs">{result.docs.map((p) => <Link key={p.id} href={p.url} openNewTab>{p.title}</Link>)}</Section> : null}
    </Stack>
  );
};
