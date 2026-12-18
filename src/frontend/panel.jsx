import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Stack, Text, Spinner, SectionMessage, Box, Heading } from '@forge/react';
import { invoke } from '@forge/bridge';
import { ImpactView } from './components';

/**
 * Jira issue panel: shows the tables/columns this work item mentions and the impact of the
 * change it describes, so reviewers see the blast radius before anyone writes the migration.
 */
const Panel = () => {
  const [data, setData] = useState(null);
  useEffect(() => { invoke('issueAssets').then(setData); }, []);

  if (!data) return <Spinner label="Looking for data assets in this work item" />;
  if (data.error) return <SectionMessage appearance="error"><Text>{data.error}</Text></SectionMessage>;
  if (data.noCatalog) return <Text color="color.text.subtle">No schema imported yet. Open Apps → Data Context to import one.</Text>;
  if (!data.results.length) return <Text color="color.text.subtle">This work item does not mention any table, view or column from the imported schema.</Text>;

  const primary = data.results.filter((r) => r.primary);
  const related = data.results.filter((r) => !r.primary);
  const card = (r) => (
    <Box key={r.asset || r.error} padding="space.150" backgroundColor="color.background.neutral.subtle">
      <ImpactView result={r} compact />
    </Box>
  );
  return (
    <Stack space="space.300">
      {data.change && primary.length ? <Text color="color.text.subtle">This work item changes the data below: assessed as a {data.change.replace('_', ' ')} change.</Text> : null}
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
