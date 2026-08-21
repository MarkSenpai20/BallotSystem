'use strict';
/**
 * normalize.js — canonical keys.
 *
 * Duplicate accounts are usually not fraud, they are formatting: "2025-0001"
 * vs "20250001", "Cruz@..." vs "cruz@...". Every uniqueness check in the system
 * runs on these normalised keys, never on raw input.
 */

/** Student number -> uppercase alphanumerics only. "2025-0001" === "20250001" */
function studentKey(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

/** Email -> trimmed lowercase. */
function emailKey(value) {
  return String(value || '').trim().toLowerCase();
}

/** Name -> lowercase single-spaced, punctuation stripped. "Dela Cruz, Juan" ~ "dela cruz juan" */
function nameKey(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{Letter}\p{Number}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Position title key. */
function titleKey(value) {
  return nameKey(value);
}

/** Collapse whitespace, keep the user's capitalisation. */
function clean(value, max = 200) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Multi-line text (descriptions) — keeps newlines, trims runs. */
function cleanText(value, max = 2000) {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

module.exports = { studentKey, emailKey, nameKey, titleKey, clean, cleanText };
