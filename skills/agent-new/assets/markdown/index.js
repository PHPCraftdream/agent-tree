// Markdown document contract: one bounded Ktav metadata block at the top of the file.
export {
  DOCUMENT_ID_PATTERN, MARKDOWN_FORMAT, MARKDOWN_KINDS, MARKDOWN_METADATA_SCHEMA,
  MarkdownDocumentError, serializeMetadataBlock, validateMarkdownMetadata,
} from './metadata.js';
export {
  assignMarkdownId, createMarkdownDocument, parseMarkdownDocument, updateMarkdownMetadata,
} from './document.js';
