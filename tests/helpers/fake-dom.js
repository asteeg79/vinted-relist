// Kleinstmögliches DOM für die Oberflächen-Skripte (popup/, content/) — das Repo hat kein
// jsdom und soll keins bekommen. Nur, was diese Skripte anfassen.
//
// `innerHTML` wird NICHT geparst: jede Zuweisung landet in `doc.htmlWrites`. So kann ein
// Test zeigen, dass fremder Text dort nie ankommt. Die festen Gerüste, die die Skripte per
// innerHTML legen, gibt es deshalb nicht als Knoten; `querySelector` liefert für einen
// Selektor, den es nicht findet, stattdessen immer dasselbe leere Element.
export function createFakeDocument({ autoIds = false } = {}) {
  const htmlWrites = [];
  const byId = new Map();

  class FakeText {
    constructor(data) { this.nodeType = 3; this.data = String(data); }
    get textContent() { return this.data; }
  }

  class FakeElement {
    constructor(tag) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.childNodes = [];
      this.parentElement = null;
      this.className = '';
      this.style = {};
      this.dataset = {};
      this.attributes = {};
      this.listeners = {};
      this.value = '';
      this.hidden = false;
      this._stubs = new Map();
      this.classList = {
        add: c => { if (!this.classList.contains(c)) this.className = (this.className + ' ' + c).trim(); },
        remove: c => { this.className = this.className.split(' ').filter(x => x && x !== c).join(' '); },
        toggle: (c, on = !this.classList.contains(c)) => { on ? this.classList.add(c) : this.classList.remove(c); },
        contains: c => this.className.split(' ').includes(c)
      };
    }
    get id() { return this._id || ''; }
    set id(v) { this._id = v; byId.set(v, this); }
    get textContent() { return this.childNodes.map(n => n.textContent).join(''); }
    set textContent(v) { this.replaceChildren(v == null ? '' : String(v)); }
    set innerHTML(v) { htmlWrites.push(String(v)); this.childNodes = []; this._stubs.clear(); }
    append(...nodes) {
      for (const n of nodes) {
        const node = typeof n === 'string' ? new FakeText(n) : n;
        node.parentElement = this;
        this.childNodes.push(node);
      }
    }
    appendChild(node) { this.append(node); return node; }
    replaceChildren(...nodes) { this.childNodes = []; this.append(...nodes); }
    remove() {
      if (this.parentElement) this.parentElement.childNodes = this.parentElement.childNodes.filter(n => n !== this);
      this.parentElement = null;
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    focus() {}
    /** Alle Element-Nachfahren, in Dokumentreihenfolge. */
    elements() {
      return this.childNodes.filter(n => n.nodeType === 1).flatMap(e => [e, ...e.elements()]);
    }
    querySelector(selector) {
      const cls = selector.startsWith('.') ? selector.slice(1) : null;
      const found = cls && this.elements().find(e => e.classList.contains(cls));
      if (found) return found;
      if (!this._stubs.has(selector)) {
        const stub = new FakeElement('div');
        if (cls) stub.className = cls;
        this._stubs.set(selector, stub);
      }
      return this._stubs.get(selector);
    }
  }

  const doc = {
    htmlWrites,
    readyState: 'complete',
    body: new FakeElement('body'),
    cards: [],
    createElement: tag => new FakeElement(tag),
    getElementById(id) {
      if (!byId.has(id) && autoIds) new FakeElement('div').id = id;
      return byId.get(id) ?? null;
    },
    querySelectorAll: () => doc.cards,
    addEventListener() {}
  };
  return doc;
}
