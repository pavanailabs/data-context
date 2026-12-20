import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Stack, Text, Spinner, SectionMessage, Box, Heading, CodeBlock } from '@forge/react';
import { invoke } from '@forge/bridge';
import { ImpactView, ReviewView, relativeTime } from './components';

// How a proposal reached the app, in words a reader recognises.
const VIA_LABEL = { ci: 'CI', agent: 'AI agent', demo: 'demo', ui: 'Data Context page' };

/** A migration someone attached to this work item, with its review (recomputed for the viewer). */
const Proposal = ({ proposal }) => {
  const meta = [
    proposal.source,
    proposal.via ? `via ${VIA_LABEL[proposal.via] || proposal.via}` : null,
    relativeTime(proposal.at),
  ].filter(Boolean).join(' · ');
  return (
    <Box padding="space.200" backgroundColor="color.background.neutral">
      <Stack space="space.150">
        <Stack space="space.050">
          <Heading size="small">Proposed migration</Heading>
          {meta ? <Text size="small" color="color.text.subtle">{meta}</Text> : null}
        </Stack>
        {proposal.review ? <ReviewView review={proposal.review} compact /> : null}
        {proposal.sql ? <CodeBlock text={proposal.sql} language="sql" shouldWrapLongLines /> : null}
      </Stack>
    </Box>
  );
};

/**
 * Jira issue panel: shows the migration proposed for this work item (if any), the tables/columns the
 * work item mentions, and the impact of the change it describes, so reviewers see the blast radius
 * before the migration is merged.
 */
const Panel = () => {
  const [data, setData] = useState(null);
  useEffect(() => { invoke('issueAssets').then(setData); }, []);

  if (!data) return <Spinner label="Looking for data assets in this work item" />;
  if (data.error) return <SectionMessage appearance="error"><Text>{data.error}</Text></SectionMessage>;

  const proposal = data.proposal || null;
  const results = data.results || [];
  if (!proposal && data.noCatalog) return <Text color="color.text.subtle">No schema imported yet. Open Apps → Data Context to import one.</Text>;
  if (!proposal && !results.length) return <Text color="color.text.subtle">This work item does not mention any table, view or column from the imported schema.</Text>;

  const primary = results.filter((r) => r.primary);
  const related = results.filter((r) => !r.primary);
  const card = (r, n) => (
    <Box key={r.asset || `error-${n}`} padding="space.150" backgroundColor="color.background.neutral.subtle">
      <ImpactView result={r} compact />
    </Box>
  );
  return (
    <Stack space="space.300">
      {proposal ? <Proposal proposal={proposal} /> : null}
      {data.changeLabel && primary.length ? (
        <Text color="color.text.subtle">This work item changes the data below, assessed as {data.changeLabel}.</Text>
      ) : null}
      {primary.map(card)}
      {related.length ? (
        <Stack space="space.150">
          {primary.length ? <Heading size="xsmall">Also mentioned</Heading> : null}
          {related.map(card)}
        </Stack>
      ) : null}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <Panel />
  </React.StrictMode>
);
