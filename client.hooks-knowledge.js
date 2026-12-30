/**
 * AI for Memory — panel knowledge hook.
 *
 * A package-local chunk of client.js. State and callbacks are injected
 * through create(deps); this chunk returns only its own hooks.
 */
/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.hooks-knowledge.js',
  factory() {
    return {
      create(/** @type {import('./client.types').PanelHookDeps} */ deps) {
        const { React } = deps;

function useKnowledgeState() {
      const [knowledgeCategory, setKnowledgeCategory] = React.useState('all');
      const [knowledgeSource, setKnowledgeSource] = React.useState('all');
      const [knowledgeStatus, setKnowledgeStatus] = React.useState('all');
      const [knowledgeSort, setKnowledgeSort] = React.useState('updated');
      const [knowledgePage, setKnowledgePage] = React.useState(0);
      const [selectedKnowledge, setSelectedKnowledge] = React.useState(() => new Set());
      const [knowledgeBusy, setKnowledgeBusy] = React.useState('');
      const [verifyingId, setVerifyingId] = React.useState('');
      const [knowledgeEditingId, setKnowledgeEditingId] = React.useState('');
      const [knowledgeDraft, setKnowledgeDraft] = React.useState('');
      const [relationBusy, setRelationBusy] = React.useState('');
      const [relationMethod, setRelationMethod] = React.useState('lexical');
      const [relationCandidates, setRelationCandidates] = React.useState(/** @type {any[]} */ ([]));
      const [relatedRows, setRelatedRows] = React.useState(/** @type {any[]} */ ([]));
      const [relatedInput, setRelatedInput] = React.useState('');
      const [relationFrom, setRelationFrom] = React.useState('');
      const [relationTo, setRelationTo] = React.useState('');
      const [relationType, setRelationType] = React.useState('related_to');
      const [relationWeight, setRelationWeight] = React.useState('0.5');
      const [relationEvidence, setRelationEvidence] = React.useState('');
    return {
      knowledgeCategory,
      setKnowledgeCategory,
      knowledgeSource,
      setKnowledgeSource,
      knowledgeStatus,
      setKnowledgeStatus,
      knowledgeSort,
      setKnowledgeSort,
      knowledgePage,
      setKnowledgePage,
      selectedKnowledge,
      setSelectedKnowledge,
      knowledgeBusy,
      setKnowledgeBusy,
      verifyingId,
      setVerifyingId,
      knowledgeEditingId,
      setKnowledgeEditingId,
      knowledgeDraft,
      setKnowledgeDraft,
      relationBusy,
      setRelationBusy,
      relationMethod,
      setRelationMethod,
      relationCandidates,
      setRelationCandidates,
      relatedRows,
      setRelatedRows,
      relatedInput,
      setRelatedInput,
      relationFrom,
      setRelationFrom,
      relationTo,
      setRelationTo,
      relationType,
      setRelationType,
      relationWeight,
      setRelationWeight,
      relationEvidence,
      setRelationEvidence,
    };
  }

        return { useKnowledgeState };
      },
    };
  },
});
