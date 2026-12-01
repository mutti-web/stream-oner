'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createContext, runInContext } = require('node:vm');

describe('md-switch checked shim', () => {
  it('maps .checked onto .selected instead of an own property', async () => {
    const code = fs.readFileSync(
      path.join(__dirname, '../src/renderer/shared/ui-helpers.js'),
      'utf8',
    );
    const window = {};
    const sandbox = createContext({
      window,
      document: { querySelectorAll: () => [], getElementById: () => null },
      customElements: {
        define() {},
        get() { return undefined; },
        whenDefined() { return Promise.resolve(); },
      },
      location: { pathname: '/dashboard.html' },
      ShadowRoot: class ShadowRoot {},
    });
    runInContext(code, sandbox);
    const el = {
      selected: false,
      hasAttribute: () => true,
      setAttribute() {},
    };
    window.appUI.patchSwitch(el);
    el.checked = true;
    assert.equal(el.selected, true);
    el.selected = false;
    assert.equal(el.checked, false);
    el.checked = true;
    assert.equal(el.selected, true);
    await Promise.resolve();
    await Promise.resolve();
  });
});
