export { createTextureManager } from './texture-manager.mjs';
export { createGlyphPageAllocator } from './glyph-page.mjs';
export { createImageRegistry } from './image-registry.mjs';
export { createImageResourceUploader, IMAGE_PAGE_BASE } from './image-resource-uploader.mjs';
export {
  ATLAS_DIRTY_DEFAULTS,
  normalizeDirtyRect,
  coalesceDirtyRects,
  extractTightlyPackedSubRect,
  createAtlasUploadBatcher,
} from './atlas-dirty.mjs';
export {
  createGlyphAtlasUploader,
  createAtlasTextureUploader,
} from './atlas-texture-uploader.mjs';
