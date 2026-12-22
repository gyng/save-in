import { PANEL_HOST_ID } from "./source-panel-host.ts";

// Players and media components often render inside a shadow root, which
// selectors, contains(), and closest() all stop at. Only open roots are read:
// a closed one is the page's statement that its content is private.

// A component-heavy page can hold thousands of roots, and each one found is
// also observed. This bounds what one page can make the scan hold on to.
const OPEN_SHADOW_ROOT_LIMIT = 2048;

export const openShadowRootOf = (element: Element): ShadowRoot | null =>
  // Page Sources' own panel is open in test builds and must not list itself.
  element.id === PANEL_HOST_ID ? null : element.shadowRoot;

export const openShadowRoots = (root: ParentNode): ShadowRoot[] => {
  const found: ShadowRoot[] = [];
  const add = (element: Element) => {
    const shadowRoot = openShadowRootOf(element);
    if (shadowRoot && found.length < OPEN_SHADOW_ROOT_LIMIT) found.push(shadowRoot);
  };
  const addUnder = (scope: ParentNode) => {
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) add(node as Element);
  };
  if (root instanceof Element) add(root);
  addUnder(root);
  // Appending while iterating is what reaches roots nested inside other roots.
  for (const shadowRoot of found) addUnder(shadowRoot);
  return found;
};

export const shadowHostOf = (node: Node): Element | null => {
  const root = node.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
};

export const composedContains = (ancestor: Element, element: Element): boolean => {
  for (let node: Element | null = element; node; node = shadowHostOf(node)) {
    if (ancestor.contains(node)) return true;
  }
  return false;
};

export const composedClosest = (element: Element, selector: string): Element | null => {
  for (let node: Element | null = element; node; node = shadowHostOf(node)) {
    const match = node.closest(selector);
    if (match) return match;
  }
  return null;
};

export const composedElementsFromPoint = (x: number, y: number): Element[] => {
  const found = new Set<Element>();
  const addAt = (root: DocumentOrShadowRoot) => {
    if (typeof root.elementsFromPoint !== "function") return;
    for (const element of root.elementsFromPoint(x, y)) {
      // A shadow root's answer also names elements outside it.
      if (found.has(element)) continue;
      const shadowRoot = openShadowRootOf(element);
      found.add(element);
      if (shadowRoot) addAt(shadowRoot);
    }
  };
  addAt(document);
  return [...found];
};
