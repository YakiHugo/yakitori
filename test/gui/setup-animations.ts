// happy-dom does not run CSS transitions. Match the browser's empty animation
// list when no transitions are active; real motion is verified in Playwright.
Element.prototype.getAnimations = () => []

// happy-dom leaves Node.prototype.nodeName returning "" and overrides it on
// subclasses, whereas the DOM spec (and DOMPurify) reads Node.prototype.nodeName.
const nodeNameGetter = Object.getOwnPropertyDescriptor(
  Node.prototype,
  "nodeName",
)?.get
const tagNameGetter = Object.getOwnPropertyDescriptor(
  Element.prototype,
  "tagName",
)?.get
if (
  nodeNameGetter &&
  tagNameGetter &&
  nodeNameGetter.call(document.createElement("div")) === ""
) {
  Object.defineProperty(Node.prototype, "nodeName", {
    configurable: true,
    get(this: Node) {
      switch (this.nodeType) {
        case Node.ELEMENT_NODE:
          return tagNameGetter.call(this)
        case Node.TEXT_NODE:
          return "#text"
        case Node.COMMENT_NODE:
          return "#comment"
        case Node.DOCUMENT_NODE:
          return "#document"
        case Node.DOCUMENT_FRAGMENT_NODE:
          return "#document-fragment"
        default:
          return nodeNameGetter.call(this)
      }
    },
  })
}
