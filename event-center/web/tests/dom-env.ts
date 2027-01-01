// Preloaded through bunfig.toml so jsdom globals exist before any DOM-aware module is imported.
// Base UI and React DOM capture environment details at module load time.
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/consumers",
  pretendToBeVisual: true,
});
const window = dom.window;

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

if (!window.Element.prototype.scrollIntoView) {
  window.Element.prototype.scrollIntoView = () => {};
}
if (!("inert" in window.HTMLElement.prototype)) {
  Object.defineProperty(window.HTMLElement.prototype, "inert", {
    get() {
      return this.hasAttribute("inert");
    },
    set(value: boolean) {
      if (value) this.setAttribute("inert", "");
      else this.removeAttribute("inert");
    },
    configurable: true,
  });
}

function setGlobal(key: string, value: unknown) {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

setGlobal("window", window);
setGlobal("document", window.document);
setGlobal("navigator", window.navigator);
setGlobal("HTMLElement", window.HTMLElement);
setGlobal("HTMLButtonElement", window.HTMLButtonElement);
setGlobal("HTMLInputElement", window.HTMLInputElement);
setGlobal("Element", window.Element);
setGlobal("Node", window.Node);
setGlobal("Event", window.Event);
setGlobal("MouseEvent", window.MouseEvent);
setGlobal("KeyboardEvent", window.KeyboardEvent);
setGlobal("MutationObserver", window.MutationObserver);
setGlobal("getComputedStyle", window.getComputedStyle.bind(window));
setGlobal("requestAnimationFrame", window.requestAnimationFrame.bind(window));
setGlobal("cancelAnimationFrame", window.cancelAnimationFrame.bind(window));
setGlobal("ResizeObserver", ResizeObserverStub);
setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
