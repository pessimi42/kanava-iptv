'use strict';
/* global window, document */

// Fixed-row-height virtual list: renders only the visible rows so groups with
// tens of thousands of channels stay smooth.
window.VList = class VList {
  constructor(container, { rowHeight, render, onClick }) {
    this.el = container;
    this.rowHeight = rowHeight;
    this.render = render; // (item, index) => html string
    this.onClick = onClick;
    this.items = [];
    this.inner = document.createElement('div');
    this.inner.className = 'vlist-inner';
    this.el.innerHTML = '';
    this.el.appendChild(this.inner);
    this.el.tabIndex = 0;
    this._raf = 0;
    this.el.addEventListener('scroll', () => this.schedule());
    new ResizeObserver(() => this.schedule()).observe(this.el);
    this.el.addEventListener('click', (e) => {
      const row = e.target.closest('[data-i]');
      if (row) this.onClick?.(this.items[+row.dataset.i], +row.dataset.i, e);
    });
  }

  setItems(items, { keepScroll = false } = {}) {
    this.items = items;
    this.inner.style.height = items.length * this.rowHeight + 'px';
    if (!keepScroll) this.el.scrollTop = 0;
    this.draw();
  }

  schedule() {
    cancelAnimationFrame(this._raf);
    this._raf = requestAnimationFrame(() => this.draw());
  }

  refresh() {
    this.draw();
  }

  scrollToIndex(i) {
    const top = i * this.rowHeight;
    const h = this.el.clientHeight;
    if (top < this.el.scrollTop || top + this.rowHeight > this.el.scrollTop + h) {
      this.el.scrollTop = top - h / 2 + this.rowHeight / 2;
    }
  }

  draw() {
    const h = this.el.clientHeight || 600;
    const first = Math.max(0, Math.floor(this.el.scrollTop / this.rowHeight) - 4);
    const last = Math.min(this.items.length, Math.ceil((this.el.scrollTop + h) / this.rowHeight) + 4);
    let html = '';
    for (let i = first; i < last; i++) {
      html += this.render(this.items[i], i).replace('<div ', `<div data-i="${i}" style="top:${i * this.rowHeight}px" `);
    }
    this.inner.innerHTML = html;
    this.visible = [first, last];
  }
};
