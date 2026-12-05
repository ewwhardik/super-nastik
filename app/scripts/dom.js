// Just enough DOM to test the renderer in Node.
//
// `ui/markdown.js` builds real nodes rather than HTML strings, which is what makes it safe with
// untrusted text — and it also means the only way to test it is to give it something that
// behaves like a document. This is that: elements, text nodes, fragments, and a serialiser so a
// test can assert on the shape it produced. It is not a browser and does not pretend to be; it
// supports exactly the handful of operations the renderer uses.

const VOID = new Set(["br", "hr", "img", "input", "meta", "link"]);

const escape = (text) => String(text)
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;");

export class Text {
  constructor(data) {
    this.data = String(data);
    this.parent = null;
  }

  get textContent() { return this.data; }
}

export class Fragment {
  constructor() {
    this.childNodes = [];
  }

  appendChild(node) {
    if (node instanceof Fragment) {
      for (const child of node.childNodes.splice(0)) this.childNodes.push(child);
      return node;
    }
    this.childNodes.push(node);
    return node;
  }

  get textContent() { return this.childNodes.map((node) => node.textContent).join(""); }
}

export class Element {
  constructor(name) {
    this.localName = String(name).toLowerCase();
    this.tagName = this.localName.toUpperCase();
    this.childNodes = [];
    this.className = "";
    this.dataset = {};
    this.parent = null;
  }

  appendChild(node) {
    if (node instanceof Fragment) {
      for (const child of node.childNodes.splice(0)) {
        child.parent = this;
        this.childNodes.push(child);
      }
      return node;
    }
    node.parent = this;
    this.childNodes.push(node);
    return node;
  }

  replaceChildren(...nodes) {
    this.childNodes = [];
    for (const node of nodes) this.appendChild(node);
  }

  get children() { return this.childNodes.filter((node) => node instanceof Element); }

  get lastElementChild() {
    const kids = this.children;
    return kids.length ? kids[kids.length - 1] : null;
  }

  get textContent() { return this.childNodes.map((node) => node.textContent).join(""); }

  set textContent(value) {
    this.childNodes = [];
    if (String(value).length) this.appendChild(new Text(value));
  }
}

/**
 * Serialise a node the way a test wants to read it: class, href, rel and data attributes, in
 * that order, and nothing else.
 *
 * @param {Element|Text|Fragment} node
 * @returns {string}
 */
export function html(node) {
  if (node instanceof Text) return escape(node.data);
  if (node instanceof Fragment) return node.childNodes.map(html).join("");
  const attrs = [];
  if (node.className) attrs.push(` class="${escape(node.className)}"`);
  for (const key of ["href", "rel"]) {
    if (node[key]) attrs.push(` ${key}="${escape(node[key])}"`);
  }
  for (const [key, value] of Object.entries(node.dataset)) {
    attrs.push(` data-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}="${escape(value)}"`);
  }
  const open = `<${node.localName}${attrs.join("")}>`;
  if (VOID.has(node.localName)) return open;
  return `${open}${node.childNodes.map(html).join("")}</${node.localName}>`;
}

/** Put a document on the global object, so a module written for a browser can be imported. */
export function install() {
  const document = {
    createElement: (name) => new Element(name),
    createTextNode: (data) => new Text(data),
    createDocumentFragment: () => new Fragment(),
  };
  globalThis.document = document;
  return document;
}

export default { Element, Text, Fragment, html, install };
