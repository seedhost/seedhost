/* Static dashboard layouts live in the document. Runtime values are always assigned as text. */
'use strict';
(() => {
  function fragment(id) {
    return document.getElementById(id).content.cloneNode(true);
  }

  function svg(name, attributes) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    return node;
  }

  function icon(id, className = 'icon') {
    const node = svg('svg', { class: className, 'aria-hidden': 'true' });
    node.append(svg('use', { href: `#${id}` }));
    return node;
  }

  window.seedDom = Object.freeze({ fragment, svg, icon });
})();
