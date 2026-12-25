'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

require('../src/renderer/shared/avatar-constants.js');
const AC = global.AvatarConstants;
const slotCfg = require('../src/main/avatar-slot-config.js');

describe('AvatarConstants.resolveAudioBodyGain', () => {
  it('defaults to 1', () => {
    assert.equal(AC.resolveAudioBodyGain(null), 1);
    assert.equal(AC.resolveAudioBodyGain({}), 1);
  });

  it('clamps audioBodyGain to 0..2', () => {
    assert.equal(AC.resolveAudioBodyGain({ audioBodyGain: -1 }), 0);
    assert.equal(AC.resolveAudioBodyGain({ audioBodyGain: 3 }), 2);
    assert.equal(AC.resolveAudioBodyGain({ audioBodyGain: 0.5 }), 0.5);
  });

  it('applies selfVoiceMode as extra ×0.1 without changing mouth path', () => {
    assert.equal(AC.resolveAudioBodyGain({ audioBodyGain: 1, selfVoiceMode: true }), 0.1);
    assert.equal(AC.resolveAudioBodyGain({ audioBodyGain: 2, selfVoiceMode: true }), 0.2);
  });
});

describe('avatar-slot-config muse refine keys', () => {
  it('defaultSlot keeps non-breaking defaults', () => {
    const d = slotCfg.defaultSlot();
    assert.equal(d.audioBodyGain, 1);
    assert.equal(d.selfVoiceMode, false);
    assert.equal(d.hairTipBias, 0);
  });

  it('slotToOverlay / slotToFormFlat round-trip new keys', () => {
    const slot = slotCfg.deepMerge(slotCfg.defaultSlot(), {
      audioBodyGain: 0.4,
      selfVoiceMode: true,
      hairTipBias: 0.7,
    });
    const overlay = slotCfg.slotToOverlay('p1', slot, 'http://127.0.0.1', () => false);
    assert.equal(overlay.audioBodyGain, 0.4);
    assert.equal(overlay.selfVoiceMode, true);
    assert.equal(overlay.hairTipBias, 0.7);

    const flat = slotCfg.slotToFormFlat('p1', slot);
    assert.equal(flat.p1_audioBodyGain, 0.4);
    assert.equal(flat.p1_selfVoiceMode, true);
    assert.equal(flat.p1_hairTipBias, 0.7);

    const fromForm = slotCfg.slotFromFormPayload('p1', {
      p1_audioBodyGain: '0.25',
      p1_selfVoiceMode: true,
      p1_hairTipBias: '0.5',
    });
    assert.equal(fromForm.audioBodyGain, 0.25);
    assert.equal(fromForm.selfVoiceMode, true);
    assert.equal(fromForm.hairTipBias, 0.5);
  });
});
