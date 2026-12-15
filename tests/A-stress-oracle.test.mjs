// SPDX-License-Identifier: Apache-2.0
/** @file Checks the state-root stress test's clear-pair and link rules with examples. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PAIR_WINDOW_MS } from '../plugins/agy/scripts/lib/session-links.mjs';
import { SESSION_END_DEADLINE_MS } from '../plugins/agy/scripts/lib/session-records.mjs';
import { checkWriterLinks, isCleanPair } from './fixtures/state/A-stress-harness.mjs';

test('an exact pair links to its logged predecessor', () => {
  const entries = [
    { type: 'start', sessionId: 'a' },
    { type: 'clear', sessionId: 'b', predecessorId: 'a', clean: true },
  ];
  const links = { b: { predecessorId: 'a', endHalfAtMs: 10, startHalfAtMs: 20, clearedAtMs: 10 } };
  assert.deepEqual(checkWriterLinks(entries, (id) => links[id]).violations, []);
});

test('an exact pair needs a link', () => {
  const entries = [
    { type: 'start', sessionId: 'a' },
    { type: 'clear', sessionId: 'b', predecessorId: 'a', clean: true },
  ];
  assert.deepEqual(checkWriterLinks(entries, () => undefined).violations, [{ sessionId: 'b', reason: 'missing link for an exact pair' }]);
});

test('an exact pair rejects a different predecessor from the same writer', () => {
  const entries = [
    { type: 'start', sessionId: 'a' },
    { type: 'droppedEnd', sessionId: 'b' },
    { type: 'clear', sessionId: 'c', predecessorId: 'b', clean: true },
  ];
  const links = { c: { predecessorId: 'a', endHalfAtMs: 10, startHalfAtMs: 20, clearedAtMs: 10 } };
  assert.deepEqual(checkWriterLinks(entries, (id) => links[id]).violations, [{ sessionId: 'c', reason: 'wrong predecessor for an exact pair' }]);
});

test('a relaxed pair can be missing its link', () => {
  const entries = [
    { type: 'start', sessionId: 'a' },
    { type: 'clear', sessionId: 'b', predecessorId: 'a', clean: false },
    { type: 'clear', sessionId: 'c', predecessorId: 'b', clean: true },
  ];
  assert.deepEqual(checkWriterLinks(entries, () => undefined).violations, []);
});

test('a relaxed pair can link to an earlier session of its writer', () => {
  const entries = [
    { type: 'start', sessionId: 'a' },
    { type: 'clear', sessionId: 'b', predecessorId: 'a', clean: false },
    { type: 'clear', sessionId: 'c', predecessorId: 'b', clean: true },
  ];
  const links = { c: { predecessorId: 'a', endHalfAtMs: 10, startHalfAtMs: 30, clearedAtMs: 10 } };
  assert.deepEqual(checkWriterLinks(entries, (id) => links[id]).violations, []);
});

test('a relaxed pair can link to a later session of its writer', () => {
  const entries = [
    { type: 'start', sessionId: 'a' },
    { type: 'clear', sessionId: 'b', predecessorId: 'a', clean: false },
    { type: 'droppedEnd', sessionId: 'c' },
    { type: 'clear', sessionId: 'd', predecessorId: 'c', clean: true },
  ];
  const links = { b: { predecessorId: 'c', endHalfAtMs: 30, startHalfAtMs: 10, clearedAtMs: 10 } };
  assert.deepEqual(checkWriterLinks(entries, (id) => links[id]).violations, []);
});

test('a link cannot name its own session', () => {
  const entries = [
    { type: 'start', sessionId: 'a' },
    { type: 'clear', sessionId: 'b', predecessorId: 'a', clean: false },
  ];
  const links = { b: { predecessorId: 'b', endHalfAtMs: 10, startHalfAtMs: 20, clearedAtMs: 10 } };
  assert.deepEqual(checkWriterLinks(entries, (id) => links[id]).violations, [{ sessionId: 'b', reason: 'link names its own session' }]);
});

test('a link cannot name a session of another writer', () => {
  const entries = [
    { type: 'start', sessionId: 'a' },
    { type: 'clear', sessionId: 'b', predecessorId: 'a', clean: false },
  ];
  const links = { b: { predecessorId: 'other-writer', endHalfAtMs: 10, startHalfAtMs: 20, clearedAtMs: 10 } };
  assert.deepEqual(checkWriterLinks(entries, (id) => links[id]).violations, [{ sessionId: 'b', reason: 'predecessor is outside the writer session history' }]);
});

test('a clean pair needs a new end record with reason clear', () => {
  const facts = { endRun: { durationMs: 10 }, endRecordsBefore: {}, startRecord: { source: 'clear' }, elapsedMs: 20 };
  assert.equal(isCleanPair({ ...facts, endRecordsAfter: {} }), false);
  assert.equal(isCleanPair({ ...facts, endRecordsAfter: { 'end-1.json': { reason: 'unread' } } }), false);
});

test('a clear after a resume is clean when it adds one end record with reason clear', () => {
  const previousEnd = { 'end-1.json': { reason: 'resume' } };
  const facts = {
    endRun: { durationMs: 10 },
    endRecordsBefore: previousEnd,
    endRecordsAfter: { ...previousEnd, 'end-2.json': { reason: 'clear' } },
    startRecord: { source: 'clear' },
    elapsedMs: 20,
  };
  assert.equal(isCleanPair(facts), true);
});

test('a clean pair needs SessionEnd to finish within its deadline', () => {
  const facts = {
    endRun: { durationMs: SESSION_END_DEADLINE_MS },
    endRecordsBefore: {},
    endRecordsAfter: { 'end-1.json': { reason: 'clear' } },
    startRecord: { source: 'clear' },
    elapsedMs: SESSION_END_DEADLINE_MS + 20,
  };
  assert.equal(isCleanPair(facts), false);
});

test('a clean pair needs a start record with source clear', () => {
  const facts = {
    endRun: { durationMs: 10 },
    endRecordsBefore: {},
    endRecordsAfter: { 'end-1.json': { reason: 'clear' } },
    elapsedMs: 20,
  };
  assert.equal(isCleanPair({ ...facts, startRecord: { source: 'unread' } }), false);
  assert.equal(isCleanPair({ ...facts, startRecord: undefined }), false);
});

test('a clean pair needs a nonnegative elapsed time within the pairing window', () => {
  const facts = {
    endRun: { durationMs: 10 },
    endRecordsBefore: {},
    endRecordsAfter: { 'end-1.json': { reason: 'clear' } },
    startRecord: { source: 'clear' },
  };
  assert.equal(isCleanPair({ ...facts, elapsedMs: PAIR_WINDOW_MS + 1 }), false);
  assert.equal(isCleanPair({ ...facts, elapsedMs: -1 }), false);
});

test('a session started by droppedEnd cannot have a link', () => {
  const entries = [
    { type: 'start', sessionId: 'a' },
    { type: 'droppedEnd', sessionId: 'b' },
  ];
  const links = { b: { predecessorId: 'a', endHalfAtMs: 10, startHalfAtMs: 20, clearedAtMs: 10 } };
  assert.deepEqual(checkWriterLinks(entries, (id) => links[id]).violations, [{ sessionId: 'b', reason: 'droppedEnd session has a link' }]);
});

test('a present link records the earlier half time as clearedAtMs', () => {
  const entries = [
    { type: 'start', sessionId: 'a' },
    { type: 'clear', sessionId: 'b', predecessorId: 'a', clean: false },
  ];
  const links = { b: { predecessorId: 'a', endHalfAtMs: 30, startHalfAtMs: 20, clearedAtMs: 30 } };
  assert.deepEqual(checkWriterLinks(entries, (id) => links[id]).violations, [{ sessionId: 'b', reason: 'clearedAtMs differs from the earlier half time' }]);
});
