// Remove this bridge once cheerio-select and css-select support domutils 4.
// Their default adapter still expects the node guards re-exported by v3.
export * from 'domutils-v4';
export { hasChildren, isCDATA, isComment, isDocument, isTag, isText } from 'domhandler';
