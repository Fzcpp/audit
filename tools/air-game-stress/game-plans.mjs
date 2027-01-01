/**
 * Per-game entry plans for real-game stress runs.
 *
 * Each plan is applied identically to both arms (original DOM and audit
 * rendered-text adapter):
 *   - clickTextRe: regex matched against candidate button/rendered-text items
 *     to locate the start/next button centre;
 *   - entryTextRe: regex that must be ABSENT from visible gameplay text once
 *     gameplay has started (used for enteredGameplay detection);
 *   - menuTitleRe: menu title pattern retained only for reporting
 *     (`menuTitlePresent`), never for the pass/fail decision;
 *   - settleMs: wait after each click before re-observing;
 *   - maxEntryClicks: how many click→settle cycles to try (multi-screen menus).
 */

export const GAME_PLANS = Object.freeze({
  'metro-dash': Object.freeze({
    clickTextRe: '开始奔跑',
    entryTextRe: '开始奔跑',
    menuTitleRe: '开始奔跑',
    settleMs: 2000,
    maxEntryClicks: 2,
  }),
  'clash-royale': Object.freeze({
    clickTextRe: '开始对战',
    entryTextRe: '开始对战',
    menuTitleRe: '开始对战',
    settleMs: 3500,
    maxEntryClicks: 3,
  }),
  'brick-breaker': Object.freeze({
    clickTextRe: '无尽',
    entryTextRe: '闯关',
    menuTitleRe: '闯关|每日',
    settleMs: 1800,
    maxEntryClicks: 2,
  }),
  boxhead: Object.freeze({
    clickTextRe: '开始游戏',
    entryTextRe: '开始游戏',
    menuTitleRe: '开始游戏',
    settleMs: 2500,
    maxEntryClicks: 3,
  }),
});
