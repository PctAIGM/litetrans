import { DOMParser, Node, parseHTML } from 'linkedom';

/** 给需要在浏览器环境里跑的模块提供最小的 DOM（linkedom）。 */
export function installDom() {
  if (!globalThis.DOMParser) {
    globalThis.DOMParser = DOMParser;
    globalThis.document = parseHTML('<!doctype html><html><body></body></html>').document;
    globalThis.Node = Node;
  }
}
