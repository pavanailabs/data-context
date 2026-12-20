import React from 'react';
import {
  Stack, Inline, Text, Heading, Lozenge, Link, SectionMessage, Box, Strong, Code, CodeBlock, Tag, TagGroup, DynamicTable,
} from '@forge/react';

/*
 * Shared views for the global page and the Jira issue panel.
 * Everything here is plain UI Kit: no HTML elements, no controlled inputs.
 */

// Risk level -> Lozenge appearance ("removed" is the red one, "moved" the amber one).
const RISK_APPEARANCE = { HIGH: 'removed', MEDIUM: 'moved', LOW: 'success' };
// Review finding severity -> Lozenge appearance and label.
const SEVERITY_APPEARANCE = { error: 'removed', warn: 'moved', info: 'default' };
const SEVERITY_LABEL = { error: 'error', warn: 'warning', info: 'note' };

/** "3 minutes ago", "2 days ago". Returns '' for a missing or unparsable timestamp. */
export const relativeTime = (iso) => {
  const then = Date.parse(iso || '');
  if (Number.isNaN(then)) return '';
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  if (days < 14) return `${days} day${days === 1 ? '' : 's'} ago`;
  if (days < 60) return `${Math.round(days / 7)} weeks ago`;
  const months = Math.round(days / 30);
  if (months < 18) return `${months} months ago`;
  return `${Math.round(days / 365)} years ago`;
};

const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || `${one}s`)}`;

// A suggested fix is shown in a code block when it reads like SQL rather than advice.
const SQL_START = /^\s*(ALTER|DROP|CREATE|UPDATE|INSERT|DELETE|BEGIN|COMMIT|SET|REFRESH|COMMENT|WITH|SELECT|LOCK)\b/i;
// Only real multi-line SQL is shown as code; a one-line fix is prose even when it starts with
// "Drop …" or quotes a statement, and reads better as text.
const looksLikeSql = (text) => typeof text === 'string' && text.trim().includes('\n') && SQL_START.test(text) && text.includes(';');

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

export const Section = ({ title, children }) => (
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
  const d = deps || {};
  const lines = [
    ...(d.referencedBy || []).map((x) => `${x.table}(${x.columns.join(', ')}) references it${x.onDelete ? ` · ON DELETE ${x.onDelete}` : ''}`),
    ...(d.views || []).map((v) => `${v.materialized ? 'materialized view' : 'view'} ${v.view} reads it`),
    ...(d.references || []).map((x) => `references ${x.references}(${x.refColumns.join(', ')})`),
    ...(d.indexes || []).map((i) => `${i.unique ? 'unique index' : 'index'} ${i.name || ''} (${i.columns.join(', ')})`),
  ];
  if (!lines.length) return <Text color="color.text.subtle">Nothing in the schema depends on it.</Text>;
  return <Stack space="space.050">{lines.map((l, n) => <Text key={`${n}-${l}`}>• {l}</Text>)}</Stack>;
};

/** A Confluence page link, flagged when it was last edited before the data it describes changed. */
const DocLine = ({ doc }) => (
  <Stack space="space.025">
    <Inline space="space.100" alignBlock="center" shouldWrap>
      <Link href={doc.url} openNewTab>{doc.title}</Link>
      {doc.stale ? <Lozenge appearance="moved">may be out of date</Lozenge> : null}
    </Inline>
    {doc.stale && doc.staleReason ? <Text size="small" color="color.text.subtle">{doc.staleReason}</Text> : null}
  </Stack>
);

/** "Why this score": a table on the full page, stacked lines in the narrow panel. */
const ScoreBreakdown = ({ risk, compact }) => {
  const breakdown = risk.breakdown || [];
  // Old responses have no breakdown: fall back to the plain reasons.
  if (!breakdown.length) {
    return <Stack space="space.050">{(risk.reasons || []).map((r, n) => <Text key={`${n}-${r}`}>• {r}</Text>)}</Stack>;
  }
  const fmt = (p) => (p > 0 ? `+${p}` : `${p}`);
  if (compact) {
    return (
      <Stack space="space.075">
        {breakdown.map((b, n) => (
          <Stack key={`${n}-${b.factor}`} space="space.025">
            <Text><Strong>{b.factor}</Strong> · {fmt(b.points)}</Text>
            {b.detail ? <Text size="small" color="color.text.subtle">{b.detail}</Text> : null}
          </Stack>
        ))}
        <Text size="small" color="color.text.subtle">Score {risk.score}</Text>
      </Stack>
    );
  }
  const head = {
    cells: [
      { key: 'factor', content: 'Factor' },
      { key: 'points', content: 'Points' },
      { key: 'detail', content: 'Detail' },
    ],
  };
  const rows = breakdown.map((b, n) => ({
    key: `factor-${n}`,
    cells: [
      { key: 'factor', content: b.factor },
      { key: 'points', content: fmt(b.points) },
      { key: 'detail', content: b.detail || '' },
    ],
  }));
  rows.push({
    key: 'total',
    cells: [
      { key: 'factor', content: <Strong>Total</Strong> },
      { key: 'points', content: <Strong>{`${risk.score}`}</Strong> },
      { key: 'detail', content: '' },
    ],
  });
  return <DynamicTable head={head} rows={rows} />;
};

/** Full rendering of an assess-change-impact result. */
export const ImpactView = ({ result, compact }) => {
  if (result.error) return <SectionMessage appearance="error"><Text>{result.error}</Text></SectionMessage>;
  if (result.candidates) return <SectionMessage appearance="warning" title="Which one did you mean?"><Text>{result.candidates.join(', ')}</Text></SectionMessage>;
  const risk = result.risk || { level: 'LOW', score: 0, reasons: [] };
  const incidents = result.incidents || [];
  const openWork = result.openWork || [];
  const also = result.alsoAffected || [];
  const steps = result.recommendedSteps || [];
  // `summary` is new; derive the same numbers for responses that predate it.
  const s = result.summary || {
    level: risk.level, score: risk.score, notify: (result.notify || []).length, openWork: openWork.length, incidents: incidents.length,
  };
  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Code>{result.asset}</Code>
        <Text color="color.text.subtle">{result.change}</Text>
      </Inline>
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <RiskLozenge level={s.level} />
        <Text color="color.text.subtle">
          {`score ${s.score} · ${s.notify} to notify · ${plural(s.openWork, 'open work item')} · ${plural(s.incidents, 'incident')}`}
        </Text>
      </Inline>
      <Section title="Why this score">
        <ScoreBreakdown risk={risk} compact={compact} />
      </Section>
      <Section title="Owners and people to notify">
        <Owners owners={result.owners} notify={result.notify} />
      </Section>
      {also.length ? (
        <Section title="Also affected">
          {also.map((a, n) => (
            <Stack key={`${n}-${a.object}`} space="space.025">
              <Inline space="space.100" alignBlock="center" shouldWrap>
                <Code>{a.object}</Code>
                {a.owner ? <Text size="small" color="color.text.subtle">owner: {a.owner}</Text> : null}
              </Inline>
              <Text>{a.how}</Text>
            </Stack>
          ))}
        </Section>
      ) : null}
      {incidents.length ? (
        <Section title="Past incidents">
          {incidents.map((i) => <IssueLine key={i.key} issue={i} />)}
        </Section>
      ) : null}
      {openWork.length ? (
        <Section title="Open work that touches it">
          {openWork.map((i) => <IssueLine key={i.key} issue={i} />)}
        </Section>
      ) : null}
      {compact ? null : (
        <Section title="Schema dependencies">
          <Dependencies deps={result.dependencies} />
        </Section>
      )}
      {steps.length ? (
        <Section title="Recommended steps">
          <Stack space="space.050">{steps.map((st, n) => <Text key={`${n}-${st}`}>{n + 1}. {st}</Text>)}</Stack>
        </Section>
      ) : null}
      {result.docs?.length ? (
        <Section title="Docs">
          {result.docs.map((d) => <DocLine key={d.id} doc={d} />)}
        </Section>
      ) : null}
      {result.notes?.length && !compact ? <Text color="color.text.subtlest" size="small">{result.notes.join(' ')}</Text> : null}
    </Stack>
  );
};

/** One finding from a migration review: severity, what is wrong, and how to fix it. */
const Finding = ({ finding, compact }) => {
  const fixIsSql = looksLikeSql(finding.fix);
  const label = (
    <Lozenge appearance={SEVERITY_APPEARANCE[finding.severity] || 'default'}>{SEVERITY_LABEL[finding.severity] || finding.severity}</Lozenge>
  );
  return (
    <Stack space="space.075">
      {/* Label above the text: side by side, a long text squeezes the label to "n…". */}
      <Stack space="space.050">
        <Inline>{label}</Inline>
        <Text>{finding.text}</Text>
      </Stack>
      {finding.fix && !(fixIsSql && !compact) ? <Text color="color.text.subtle"><Strong>Fix:</Strong> {finding.fix}</Text> : null}
      {finding.fix && fixIsSql && !compact ? (
        <Stack space="space.050">
          <Text color="color.text.subtle"><Strong>Fix:</Strong></Text>
          <CodeBlock text={finding.fix} language="sql" shouldWrapLongLines />
        </Stack>
      ) : null}
    </Stack>
  );
};

/** Rendering of a migration review (resolver `review`, action review-migration, or a stored proposal). */
export const ReviewView = ({ review, compact }) => {
  if (!review) return null;
  if (review.error) return <SectionMessage appearance="error"><Text>{review.error}</Text></SectionMessage>;
  const v = review.verdict || { level: 'LOW', blocking: false, errors: 0, warnings: 0, headline: 'Review finished.' };
  const appearance = v.blocking ? 'error' : (v.warnings > 0 ? 'warning' : 'success');
  const shown = compact ? ['error', 'warn'] : ['error', 'warn', 'info'];

  // In the panel, only statements that have something worth reading are listed.
  const statements = (review.statements || [])
    .map((st) => ({ ...st, shownFindings: (st.findings || []).filter((f) => shown.includes(f.severity)) }))
    .filter((st) => (compact ? st.shownFindings.length > 0 : true));

  const implementsList = review.implements || [];
  const conflicts = review.conflicts || [];
  const incidents = review.incidents || [];
  const notify = review.notify || [];

  return (
    <Stack space="space.200">
      <SectionMessage appearance={appearance} title={v.headline}>
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <RiskLozenge level={v.level} />
          <Text color="color.text.subtle">
            {`${plural(v.errors, 'error')} · ${plural(v.warnings, 'warning')}${review.dialect ? ` · ${review.dialect === 'mysql' ? 'MySQL' : 'Postgres'}` : ''}`}
          </Text>
        </Inline>
      </SectionMessage>

      {statements.map((st) => (
        <Stack key={`st-${st.index}`} space="space.100">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            {st.file ? <Code>{st.file}</Code> : null}
            <Text><Strong>{st.change || 'Statement'}</Strong></Text>
            {st.risk ? <RiskLozenge level={st.risk.level} /> : null}
          </Inline>
          {st.shownFindings.length ? (
            <Stack space="space.150">
              {st.shownFindings.map((f, n) => <Finding key={`${st.index}-${n}-${f.code}`} finding={f} compact={compact} />)}
            </Stack>
          ) : <Text color="color.text.subtle">No findings.</Text>}
        </Stack>
      ))}
      {compact && !statements.length ? <Text color="color.text.subtle">No errors or warnings in the statements.</Text> : null}

      {!compact && implementsList.length ? (
        <Section title="Implements">
          {implementsList.map((i) => <IssueLine key={i.key} issue={i} />)}
        </Section>
      ) : null}
      {conflicts.length ? (
        <Section title="Conflicts with open work">
          {conflicts.map((c) => (
            <Stack key={`${c.key}-${c.asset}`} space="space.025">
              <IssueLine issue={c} />
              {c.asset ? <Text size="small" color="color.text.subtle">also touches {c.asset}</Text> : null}
            </Stack>
          ))}
        </Section>
      ) : null}
      {!compact && incidents.length ? (
        <Section title="Past incidents">
          {incidents.map((i) => (
            <Stack key={`${i.key}-${i.asset}`} space="space.025">
              <IssueLine issue={i} />
              {i.asset ? <Text size="small" color="color.text.subtle">on {i.asset}</Text> : null}
            </Stack>
          ))}
        </Section>
      ) : null}
      {notify.length ? (
        <Section title="Notify">
          <TagGroup>{notify.map((n) => <Tag key={n} text={n} color="grey" />)}</TagGroup>
        </Section>
      ) : null}
    </Stack>
  );
};

/** Full rendering of an explain-data-asset result. */
export const ExplainView = ({ result }) => {
  if (result.error) return <SectionMessage appearance="error"><Text>{result.error}</Text></SectionMessage>;
  if (result.candidates) return <SectionMessage appearance="warning" title="Which one did you mean?"><Text>{result.candidates.join(', ')}</Text></SectionMessage>;
  const d = result.definition;
  const history = result.whyItChanged || [];
  const incidents = result.incidents || [];
  const openWork = result.openWork || [];
  const others = result.otherMentions || [];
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
        {history.length ? history.map((h, n) => (
          <Box key={`${n}`} padding="space.050">
            <Stack space="space.025">
              <Text><Strong>{h.migration || 'unknown migration'}</Strong> · {h.change}</Text>
              {h.reason ? <Text color="color.text.subtle">“{h.reason}”</Text> : null}
              {(h.workItems || []).map((i) => <IssueLine key={i.key} issue={i} />)}
            </Stack>
          </Box>
        )) : <Text color="color.text.subtle">No recorded changes.</Text>}
      </Section>
      <Section title="Schema dependencies">
        <Dependencies deps={result.dependencies} />
      </Section>
      {incidents.length ? <Section title="Past incidents">{incidents.map((i) => <IssueLine key={i.key} issue={i} />)}</Section> : null}
      {openWork.length ? <Section title="Open work">{openWork.map((i) => <IssueLine key={i.key} issue={i} />)}</Section> : null}
      {others.length ? <Section title="Other work items that mention it">{others.map((i) => <IssueLine key={i.key} issue={i} />)}</Section> : null}
      {result.docs?.length ? <Section title="Docs">{result.docs.map((p) => <DocLine key={p.id} doc={p} />)}</Section> : null}
    </Stack>
  );
};
