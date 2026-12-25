// Public entry for the unified fragment pipeline (browser-safe).
export { createFragmentPipeline, collectLiveDomSlots } from './pipeline.mjs';
export { createDomAdapter, serializeDomChildren, snapshotDomNode, treesDeepEqual } from './dom-adapter.mjs';
export { createFragmentPipeline as default } from './pipeline.mjs';
