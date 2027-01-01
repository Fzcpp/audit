import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  UST1_GRID_EXT_AUTO_COLUMNS,
  UST1_GRID_EXT_AUTO_ROWS,
  UST1_GRID_EXT_AUTO_FLOW,
  UST1_GRID_EXT_FLAGS,
  UST1_GRID_EXT_PLACEMENT,
  decodeUst1,
  decodeUst1Clearable,
  encodeUst1,
  validateUst1,
} from '../../src/air-contracts/ust1-codec.mjs';

const len = (unit, value, pxTerm = 0) => ({ unit, value, pxTerm });
const axis = (kind, keyword, unit, value, pxTerm = 0) => ({ kind, keyword, unit, value, pxTerm });
const col = (a, b, c, d) => [a, b, c, d];
const trk = (kind, unit, value, extra = {}) => ({
  kind, unit, value, pxTerm: 0, countKind: 0, count: 0, min: null, max: null, fitValue: null, tracks: [], nameIds: [], ...extra,
});

const emptyTables = () => ({
  gradients: [], shadows: [], transforms: [], clipShapes: [], filters: [], backdropFilters: [],
  backgroundLayers: [], gridTracks: [], animations: [], textExtras: [], tableStyles: [], images: [],
});

const MIXED_STRINGS = ['font/sans', 'res/hero.png', 'kf/spin', 'prop/opacity', 'line/start', 'Zlutoucky \u{1F408} \u4E2D\u6587', 'emoji-\u{1F600}-end'];

function mixedTables() {
  const zeroLen = len(0, 0, 0);
  const zeroAxis = axis(0, 0, 0, 0, 0);
  const zeroColor = col(0, 0, 0, 0);
  return {
    gradients: [
      {
        kind: 1, angle: len(1, 45, 0), center: { x: len(8, 10, 5), y: len(1, 20, 0) }, end: { x: len(1, 30, 0), y: len(8, 0, 2) },
        shape: 1, sizeKind: 1, sizeX: len(1, 100, 0), sizeY: len(8, 50, 3),
        stops: [
          { offset: len(1, 0, 0), color: col(1, 0, 0, 1) },
          { offset: len(8, 50, 2), color: col(0, 0.5, 1, 0.25) },
        ],
      },
      {
        kind: 2, angle: len(0, 0, 0), center: { x: len(1, 5, 0), y: len(1, 6, 0) }, end: { x: len(1, 7, 0), y: len(1, 8, 0) },
        shape: 2, sizeKind: 3, sizeX: zeroLen, sizeY: zeroLen,
        stops: [{ offset: len(0, 0, 0), color: col(1, 1, 1, 1) }],
      },
    ],
    shadows: [
      { target: 1, layers: [{ offsetX: 1, offsetY: 2, blur: 3, spread: 0, color: col(0, 0, 0, 0.5), inset: false }] },
      {
        target: 3, boxLayers: 1, textLayers: 1, layers: [
          { offsetX: -1, offsetY: -2, blur: 4, spread: 1, color: col(0.1, 0.2, 0.3, 0.4), inset: false },
          { offsetX: 0, offsetY: 0, blur: 0, spread: 0, color: col(1, 1, 1, 0.8), inset: true },
        ],
      },
    ],
    transforms: [
      { matrix: [1, 0, 0, 1, 10.5, -20.25], originX: len(1, 0, 0), originY: len(1, 2, 0), originZ: zeroLen, translatePercentX: 0, translatePercentY: 0, perspective: len(1, 500, 0) },
      { matrix: [2, 0, 0, 2, 0, 0], originX: len(8, 4, 1), originY: len(1, 0, 0), originZ: len(1, 3, 0), translatePercentX: 12.5, translatePercentY: -3.25, translatePercentCrossX: 1.5, translatePercentCrossY: -0.5, perspective: zeroLen },
    ],
    clipShapes: [
      {
        kind: 1, fillRule: 1, points: [
          { x: len(1, 0, 0), y: len(1, 0, 0) }, { x: len(1, 10, 0), y: len(1, 0, 0) }, { x: len(8, 5, 1), y: len(1, 10, 0) },
        ], insetTop: zeroLen, insetRight: zeroLen, insetBottom: zeroLen, insetLeft: zeroLen, roundHorizontal: [], roundVertical: [],
        radius: zeroAxis, radiusX: axis(1, 0, 1, 5, 0), radiusY: axis(2, 3, 0, 0, 0), positionX: zeroAxis, positionY: axis(1, 2, 0, 0, 0),
        refBoxX: 0, refBoxY: 0, refBoxW: 100, refBoxH: 50,
      },
      {
        kind: 2, fillRule: 0, points: [], insetTop: len(1, 1, 0), insetRight: len(1, 2, 0), insetBottom: len(1, 3, 0), insetLeft: len(1, 4, 0),
        roundHorizontal: [len(1, 1, 0), len(1, 2, 0), len(1, 3, 0), len(8, 0, 4)], roundVertical: [len(1, 5, 0), len(1, 6, 0), len(1, 7, 0), len(1, 8, 0)],
        radius: axis(1, 0, 1, 2, 0), radiusX: zeroAxis, radiusY: zeroAxis, positionX: axis(2, 0, 1, 3, 0), positionY: axis(3, 1, 1, -2, 0),
        refBoxX: 1, refBoxY: 2, refBoxW: 10, refBoxH: 5,
      },
    ],
    filters: [
      { steps: [{ kind: 1, value: 0.5, resourceId: 0, shadowRef: 0, offsetX: 0, offsetY: 0, blur: 0, color: col(1, 1, 1, 1) }] },
      {
        steps: [
          { kind: 10, value: 0, resourceId: 2, shadowRef: 0, offsetX: 0, offsetY: 0, blur: 0, color: col(1, 1, 1, 1) },
          { kind: 11, value: 0.5, resourceId: 0, shadowRef: 0, offsetX: 1, offsetY: 2, blur: 2, color: col(0, 0, 0, 0.5) },
        ],
      },
    ],
    backdropFilters: [
      { steps: [{ kind: 5, value: 0.8, resourceId: 0, shadowRef: 0, offsetX: 0, offsetY: 0, blur: 0, color: col(1, 1, 1, 1) }] },
    ],
    backgroundLayers: [
      {
        layers: [{
          kind: 2, color: zeroColor, gradientRef: 1, imageRef: 0, sizeKind: 1, sizeX: len(1, 100, 0), sizeY: len(1, 50, 0),
          positionX: axis(1, 1, 0, 0, 0), positionY: axis(2, 0, 1, 5, 0), repeatX: 1, repeatY: 1, clip: 2, origin: 1, attachment: 1,
        }],
      },
      {
        layers: [
          {
            kind: 1, color: col(0.2, 0.3, 0.4, 0.5), gradientRef: 0, imageRef: 0, sizeKind: 2, sizeX: zeroLen, sizeY: zeroLen,
            positionX: zeroAxis, positionY: zeroAxis, repeatX: 0, repeatY: 0, clip: 0, origin: 0, attachment: 0,
          },
          {
            kind: 3, color: zeroColor, gradientRef: 0, imageRef: 1, sizeKind: 3, sizeX: zeroLen, sizeY: zeroLen,
            positionX: zeroAxis, positionY: zeroAxis, repeatX: 2, repeatY: 2, clip: 1, origin: 2, attachment: 2,
          },
        ],
      },
    ],
    gridTracks: [
      {
        axis: 1, tracks: [
          trk(2, 1, 100),
          trk(8, 0, 0, { countKind: 1, count: 3, tracks: [trk(1, 0, 0)] }),
          trk(9, 0, 0, { nameIds: [5, 6] }),
        ],
      },
      {
        axis: 3, tracks: [trk(1, 0, 0)], columnTracks: [trk(1, 0, 0)], rowTracks: [trk(3, 0, 0)],
        autoFlow: 1, columnStart: { kind: 4, value: 1, name: 5 }, columnEnd: { kind: 2, value: 2, name: 0 }, rowStart: { kind: 3, value: 0, name: 6 }, rowEnd: { kind: 1, value: 3, name: 0 },
        flags: 1, autoColumns: [trk(2, 1, 10)], autoRows: [trk(9, 0, 0, { nameIds: [7] })],
      },
    ],
    animations: [
      {
        entries: [{
          entryKind: 1, keyframesRef: 3, propertyId: 0, duration: 1000, delay: 100, easingKind: 1, easingKeyword: 1,
          bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0, stepsCount: 0, stepsPosition: 0, iterationKind: 0,
          iterationCount: 0, direction: 1, fillMode: 1, playState: 1, easingStops: [],
        }],
      },
      {
        entries: [
          {
            entryKind: 2, keyframesRef: 0, propertyId: 4, duration: 300, delay: 0, easingKind: 2, easingKeyword: 0,
            bezierX1: 0.25, bezierY1: 0.1, bezierX2: 0.25, bezierY2: 1, stepsCount: 0, stepsPosition: 0, iterationKind: 0,
            iterationCount: 0, direction: 2, fillMode: 3, playState: 0, easingStops: [],
          },
          {
            entryKind: 1, keyframesRef: 2, propertyId: 0, duration: 250, delay: 50, easingKind: 3, easingKeyword: 0,
            bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0, stepsCount: 4, stepsPosition: 2, iterationKind: 1,
            iterationCount: 2.5, direction: 3, fillMode: 2, playState: 2, easingStops: [],
          },
          {
            entryKind: 1, keyframesRef: 7, propertyId: 0, duration: 0, delay: 0, easingKind: 4, easingKeyword: 0,
            bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0, stepsCount: 0, stepsPosition: 0, iterationKind: 0,
            iterationCount: 0, direction: 0, fillMode: 0, playState: 0, easingStops: [0, 0, 0.5, 0.75, 1, 1],
          },
        ],
      },
    ],
    textExtras: [
      {
        hasTextStroke: true, textStrokeWidth: 2, textStrokeColor: col(0, 0, 0, 1), hasTextFillColor: true, textFillColor: col(1, 1, 1, 1),
        fontVariantNumericMask: 0, fontFamilyId: 1, fontStyle: 1, whiteSpace: 1, wordBreak: 1, overflowWrap: 1,
        flexBasisKind: 1, flexBasisValue: 10, flexBasisPxTerm: 0,
      },
      {
        hasTextStroke: false, textStrokeWidth: 0, textStrokeColor: zeroColor, hasTextFillColor: false, textFillColor: zeroColor,
        fontVariantNumericMask: 1, fontFamilyId: 6, fontStyle: 2, whiteSpace: 3, wordBreak: 2, overflowWrap: 2,
        flexBasisKind: 3, flexBasisValue: 5, flexBasisPxTerm: 2.5, fontChainId: 3,
      },
    ],
    tableStyles: [
      { tableLayout: 1, borderCollapse: 1, borderSpacingX: len(1, 2, 0), borderSpacingY: len(1, 3, 0), borderSpacingCount: 2, captionSide: 1, emptyCells: 1 },
      { tableLayout: 0, borderCollapse: 0, borderSpacingX: zeroLen, borderSpacingY: zeroLen, borderSpacingCount: 0, captionSide: 0, emptyCells: 0 },
    ],
    images: [
      { resourceId: 2, intrinsicWidth: 100, intrinsicHeight: 50, objectFit: 1, objectPositionX: axis(1, 2, 0, 0, 0), objectPositionY: axis(2, 0, 1, 25, 0) },
      { resourceId: 0, intrinsicWidth: 0, intrinsicHeight: 0, objectFit: 0, objectPositionX: zeroAxis, objectPositionY: axis(3, 3, 8, 0, 4) },
    ],
  };
}

function variantTables() {
  const mixed = mixedTables();
  return { ...emptyTables(), shadows: [mixed.shadows[0]], textExtras: [mixed.textExtras[0]] };
}

// Reference outputs captured from the pre-optimization encoder (byte-for-byte golden).
const REF_MIXED = { len: 3424, sha: '79be05254969d0da6b34aa58a404208a4ce2b04830e1222c1a1140270f49f036', b64: 'VVNUMQEAAAABAAAAAQAAAAIAAABYAwAABwAAAAwAAAAHAAAAOgMAAB4AAAAQAAAASAAAAAAAAADFdzSxAAAAAAAAAAABAAAAAAAAAAAAAAACAAAAWAAAAAEAAAABAAAAAAAAAAAAAAACAAAAnwAAAAIAAAABAAAAAAAAAAAAAAACAAAAwgAAAAMAAAABAAAAAAAAAAAAAAACAAAA7gAAAAQAAAABAAAAAAAAAAAAAAACAAAAdAEAAAUAAAABAAAAAAAAAAAAAAABAAAAlwEAAAYAAAABAAAAAAAAAAAAAAACAAAAowEAAAcAAAABAAAAHwAAAAAAAAACAAAA/AEAAAgAAAABAAAAAAAAAAAAAAACAAAAigIAAAkAAAABAAAAAQAAAAAAAAACAAAA3gIAAAoAAAABAAAAAAAAAAAAAAACAAAACAMAAAsAAAABAAAAAAAAAAAAAAACAAAAHgMAAAEAAAABAAAAAAA0QgAAAAAIAAAAAAAgQQAAoEABAAAAAACgQQAAAAABAAAAAADwQQAAAAAIAAAAAAAAAAAAAEABAAAAAQAAAAEAAAAAAMhCAAAAAAgAAAAAAEhCAABAQAIAAAABAAAAAAAAAAAAAAAAAIA/AAAAAAAAAAAAAIA/CAAAAAAASEIAAABAAAAAAAAAAD8AAIA/AACAPgIAAAAAAAAAAAAAAAAAAAABAAAAAACgQAAAAAABAAAAAADAQAAAAAABAAAAAADgQAAAAAABAAAAAAAAQQAAAAACAAAAAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAIA/AACAPwAAgD8AAIA/AQAAAAAAAAAAAAAAAQAAAAAAgD8AAABAAABAQAAAAAAAAAAAAAAAAAAAAAAAAAA/AAAAAAMAAAABAAAAAQAAAAIAAAAAAIC/AAAAwAAAgEAAAIA/zczMPc3MTD6amZk+zczMPgAAAAAAAAAAAAAAAAAAAAAAAAAAAACAPwAAgD8AAIA/zcxMPwEAAAAAAIA/AAAAAAAAAAAAAIA/AAAoQQAAosEBAAAAAAAAAAAAAAABAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAA+kMAAAAAAAAAQAAAAAAAAAAAAAAAQAAAAAAAAAAACAAAAAAAgEAAAIA/AQAAAAAAAAAAAAAAAQAAAAAAQEAAAAAAAABIQQAAUMAAAMA/AAAAvwAAAAAAAAAAAAAAAAEAAAABAAAAAwAAAAEAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAEAAAAAACBBAAAAAAEAAAAAAAAAAAAAAAgAAAAAAKBAAACAPwEAAAAAACBBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAEAAAAAAKBAAAAAAAIAAAADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADIQgAASEICAAAAAAAAAAAAAAABAAAAAACAPwAAAAABAAAAAAAAQAAAAAABAAAAAABAQAAAAAABAAAAAACAQAAAAAAEAAAAAQAAAAAAgD8AAAAAAQAAAAAAAEAAAAAAAQAAAAAAQEAAAAAACAAAAAAAAAAAAIBABAAAAAEAAAAAAKBAAAAAAAEAAAAAAMBAAAAAAAEAAAAAAOBAAAAAAAEAAAAAAABBAAAAAAEAAAAAAAAAAQAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAQAAAAAAQEAAAAAAAwAAAAEAAAABAAAAAAAAwAAAAAAAAIA/AAAAQAAAIEEAAKBAAQAAAAEAAAAAAAA/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAIA/AACAPwAAgD8AAIA/AgAAAAoAAAAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAAAAAIA/AACAPwAAgD8AAIA/CwAAAAAAAD8AAAAAAAAAAAAAgD8AAABAAAAAQAAAAAAAAAAAAAAAAAAAAD8BAAAABQAAAM3MTD8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAgD8AAIA/AACAPwAAgD8BAAAAAgAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAEAAAABAAAAAADIQgAAAAABAAAAAABIQgAAAAABAAAAAQAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAQAAAAAAoEAAAAAAAQAAAAEAAAACAAAAAQAAAAEAAAACAAAAAQAAAM3MTD6amZk+zczMPgAAAD8AAAAAAAAAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAgAAAAEAAAACAAAAAgAAAAEAAAADAAAAAgAAAAEAAAAAAMhCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAAAAAAAAAAAAQAAAAMAAAAAAAAAAAAAAAAAAAABAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAAFAAAABgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMAAAABAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAABAAAAAEAAAAFAAAAAgAAAAIAAAAAAAAAAwAAAAAAAAAGAAAAAQAAAAMAAAAAAAAAAQAAAAEAAAACAAAAAQAAAAAAIEEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAJAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAcAAAABAAAAAQAAAAMAAAAAAAAAAAB6RAAAyEIBAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAEAAAABAAAAAAAAAAMAAAACAAAAAAAAAAQAAAAAAJZDAAAAAAIAAAAAAAAAAACAPs3MzD0AAIA+AACAPwAAAAAAAAAAAAAAAAAAAAACAAAAAwAAAAAAAAAAAAAAAQAAAAIAAAAAAAAAAAB6QwAASEIDAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAgAAAAEAAAAAACBAAwAAAAIAAAACAAAAAAAAAAEAAAAHAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAYAAAAAAAAAAAAAAAAAAD8AAEA/AACAPwAAgD8BAAAAAAAAQAAAAAAAAAAAAAAAAAAAgD8BAAAAAACAPwAAgD8AAIA/AACAPwAAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAAAACBBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAGAAAAAgAAAAMAAAACAAAAAgAAAAMAAAAAAKBAAAAgQAMAAAABAAAAAQAAAAEAAAAAAABAAAAAAAEAAAAAAEBAAAAAAAIAAAABAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAAAAyEIAAEhCAQAAAAEAAAACAAAAAAAAAAAAAAAAAAAAAgAAAAAAAAABAAAAAADIQQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAAAAwAAAAgAAAAAAAAAAACAQAAAAAAJAAAAFQAAABwAAAAoAAAAMgAAAEcAAABVAAAAZm9udC9zYW5zcmVzL2hlcm8ucG5na2Yvc3BpbnByb3Avb3BhY2l0eWxpbmUvc3RhcnRabHV0b3Vja3kg8J+QiCDkuK3mlodlbW9qaS3wn5iALWVuZAAAAA==' };
const REF_MIXED_CANONICAL = { len: 3424, sha: 'f7c73ea91fb6f715427e4ca04e0cbc54a565309fd7ed56cda03ee47841e7f9a1', b64: 'VVNUMQEAAAABAAAAAQAAAAMAAABYAwAABwAAAAwAAAAHAAAAOgMAAB4AAAAQAAAASAAAAAAAAACgc24BAAAAAAAAAAABAAAAAAAAAAAAAAACAAAAWAAAAAEAAAABAAAAAAAAAAAAAAACAAAAnwAAAAIAAAABAAAAAAAAAAAAAAACAAAAwgAAAAMAAAABAAAAAAAAAAAAAAACAAAA7gAAAAQAAAABAAAAAAAAAAAAAAACAAAAdAEAAAUAAAABAAAAAAAAAAAAAAABAAAAlwEAAAYAAAABAAAAAAAAAAAAAAACAAAAowEAAAcAAAABAAAAHwAAAAAAAAACAAAA/AEAAAgAAAABAAAAAAAAAAAAAAACAAAAigIAAAkAAAABAAAAAQAAAAAAAAACAAAA3gIAAAoAAAABAAAAAAAAAAAAAAACAAAACAMAAAsAAAABAAAAAAAAAAAAAAACAAAAHgMAAAEAAAABAAAAAAA0QgAAAAAIAAAAAAAgQQAAoEABAAAAAACgQQAAAAABAAAAAADwQQAAAAAIAAAAAAAAAAAAAEABAAAAAQAAAAEAAAAAAMhCAAAAAAgAAAAAAEhCAABAQAIAAAABAAAAAAAAAAAAAAAAAIA/AAAAAAAAAAAAAIA/CAAAAAAASEIAAABAAAAAAAAAAD8AAIA/AACAPgIAAAAAAAAAAAAAAAAAAAABAAAAAACgQAAAAAABAAAAAADAQAAAAAABAAAAAADgQAAAAAABAAAAAAAAQQAAAAACAAAAAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAIA/AACAPwAAgD8AAIA/AQAAAAAAAAAAAAAAAQAAAAAAgD8AAABAAABAQAAAAAAAAAAAAAAAAAAAAAAAAAA/AAAAAAMAAAABAAAAAQAAAAIAAAAAAIC/AAAAwAAAgEAAAIA/zczMPc3MTD6amZk+zczMPgAAAAAAAAAAAAAAAAAAAAAAAAAAAACAPwAAgD8AAIA/zcxMPwEAAAAAAABAAAAAAAAAAAAAAABAAAAAAAAAAAAIAAAAAACAQAAAgD8BAAAAAAAAAAAAAAABAAAAAABAQAAAAAAAAEhBAABQwAAAwD8AAAC/AAAAAAAAAAAAAAAAAACAPwAAAAAAAAAAAACAPwAAKEEAAKLBAQAAAAAAAAAAAAAAAQAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAPpDAAAAAAEAAAABAAAAAwAAAAEAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAEAAAAAACBBAAAAAAEAAAAAAAAAAAAAAAgAAAAAAKBAAACAPwEAAAAAACBBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAEAAAAAAKBAAAAAAAIAAAADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADIQgAASEICAAAAAAAAAAAAAAABAAAAAACAPwAAAAABAAAAAAAAQAAAAAABAAAAAABAQAAAAAABAAAAAACAQAAAAAAEAAAAAQAAAAAAgD8AAAAAAQAAAAAAAEAAAAAAAQAAAAAAQEAAAAAACAAAAAAAAAAAAIBABAAAAAEAAAAAAKBAAAAAAAEAAAAAAMBAAAAAAAEAAAAAAOBAAAAAAAEAAAAAAABBAAAAAAEAAAAAAAAAAQAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAQAAAAAAQEAAAAAAAwAAAAEAAAABAAAAAAAAwAAAAAAAAIA/AAAAQAAAIEEAAKBAAQAAAAEAAAAAAAA/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAIA/AACAPwAAgD8AAIA/AgAAAAoAAAAAAAAABwAAAAAAAAAAAAAAAAAAAAAAAAAAAIA/AACAPwAAgD8AAIA/CwAAAAAAAD8AAAAAAAAAAAAAgD8AAABAAAAAQAAAAAAAAAAAAAAAAAAAAD8BAAAABQAAAM3MTD8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAgD8AAIA/AACAPwAAgD8BAAAAAgAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAEAAAABAAAAAADIQgAAAAABAAAAAABIQgAAAAABAAAAAQAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAQAAAAAAoEAAAAAAAQAAAAEAAAACAAAAAQAAAAEAAAACAAAAAQAAAM3MTD6amZk+zczMPgAAAD8AAAAAAAAAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAgAAAAEAAAACAAAAAgAAAAEAAAADAAAAAgAAAAEAAAAAAMhCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAAAAAAAAAAAAQAAAAMAAAAAAAAAAAAAAAAAAAABAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAAFAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMAAAABAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAABAAAAAEAAAAFAAAAAgAAAAIAAAAAAAAAAwAAAAAAAAABAAAAAQAAAAMAAAAAAAAAAQAAAAEAAAACAAAAAQAAAAAAIEEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAJAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAIAAAABAAAAAQAAAAQAAAAAAAAAAAB6RAAAyEIBAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAEAAAABAAAAAAAAAAMAAAACAAAAAAAAAAYAAAAAAJZDAAAAAAIAAAAAAAAAAACAPs3MzD0AAIA+AACAPwAAAAAAAAAAAAAAAAAAAAACAAAAAwAAAAAAAAAAAAAAAQAAAAcAAAAAAAAAAAB6QwAASEIDAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAgAAAAEAAAAAACBAAwAAAAIAAAACAAAAAAAAAAEAAAACAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAYAAAAAAAAAAAAAAAAAAD8AAEA/AACAPwAAgD8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAABAAAAAgAAAAMAAAACAAAAAgAAAAMAAAAAAKBAAAAgQAMAAAABAAAAAAAAQAAAAAAAAAAAAAAAAAAAgD8BAAAAAACAPwAAgD8AAIA/AACAPwAAAAADAAAAAQAAAAEAAAABAAAAAQAAAAEAAAAAACBBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAABAAAAAQAAAAAAAEAAAAAAAQAAAAAAQEAAAAAAAgAAAAEAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwAAAAMAAAAIAAAAAAAAAAAAgEAHAAAAAADIQgAASEIBAAAAAQAAAAIAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAEAAAAAAMhBAAAAAAAAAAAVAAAAIwAAACwAAAAzAAAAPQAAAEkAAABVAAAAWmx1dG91Y2t5IPCfkIgg5Lit5paHZW1vamkt8J+YgC1lbmRmb250L3NhbnNrZi9zcGlubGluZS9zdGFydHByb3Avb3BhY2l0eXJlcy9oZXJvLnBuZwAAAA==' };
const REF_VARIANT = { len: 504, sha: '2551460f0a1a49e5807b38a401e90defdd4c11d4b0f9e94ec4090b0c471d3159', b64: 'VVNUMQEAAAABAAAAAQAAAAIAAAB+AAAAAgAAAAwAAAACAAAAegAAAAQAAAAQAAAASAAAAAAAAADV7rDlAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAWAAAAAEAAAABAAAAAAAAAAAAAAABAAAAWAAAAAIAAAABAAAAAAAAAAAAAAAAAAAAZQAAAAMAAAABAAAAAAAAAAAAAAAAAAAAZQAAAAQAAAABAAAAAAAAAAAAAAAAAAAAZQAAAAUAAAABAAAAAAAAAAAAAAAAAAAAZQAAAAYAAAABAAAAAAAAAAAAAAAAAAAAZQAAAAcAAAABAAAABwAAAAAAAAAAAAAAZQAAAAgAAAABAAAAAAAAAAAAAAAAAAAAZQAAAAkAAAABAAAAAQAAAAAAAAABAAAAZQAAAAoAAAABAAAAAAAAAAAAAAAAAAAAegAAAAsAAAABAAAAAAAAAAAAAAAAAAAAegAAAAEAAAAAAAAAAAAAAAEAAAAAAIA/AAAAQAAAQEAAAAAAAAAAAAAAAAAAAAAAAAAAPwAAAAABAAAAAAAAQAAAAAAAAAAAAAAAAAAAgD8BAAAAAACAPwAAgD8AAIA/AACAPwAAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAAAACBBAAAAAAAAAAAAAAAAAQAAAAIAAABhYgAA' };
const REF_EMPTY = { len: 352, sha: '16a0746b7d5100986fe85a87c30f9c762749815f6110d6cd4232a92de3e7421d', b64: 'VVNUMQEAAAABAAAAAQAAAAAAAABYAAAAAAAAAAwAAAAAAAAAAAAAAAAAAAAQAAAASAAAAAAAAAA5eYfIAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAWAAAAAEAAAABAAAAAAAAAAAAAAAAAAAAWAAAAAIAAAABAAAAAAAAAAAAAAAAAAAAWAAAAAMAAAABAAAAAAAAAAAAAAAAAAAAWAAAAAQAAAABAAAAAAAAAAAAAAAAAAAAWAAAAAUAAAABAAAAAAAAAAAAAAAAAAAAWAAAAAYAAAABAAAAAAAAAAAAAAAAAAAAWAAAAAcAAAABAAAABwAAAAAAAAAAAAAAWAAAAAgAAAABAAAAAAAAAAAAAAAAAAAAWAAAAAkAAAABAAAAAQAAAAAAAAAAAAAAWAAAAAoAAAABAAAAAAAAAAAAAAAAAAAAWAAAAAsAAAABAAAAAAAAAAAAAAAAAAAAWAAAAA==' };

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function assertSameAsReference(actual, ref) {
  const expected = Buffer.from(ref.b64, 'base64');
  assert.equal(actual.length, ref.len);
  assert.equal(expected.length, ref.len);
  assert.equal(sha256(actual), ref.sha);
  for (let i = 0; i < expected.length; i += 1) {
    if (actual[i] !== expected[i]) assert.fail(`byte ${i} differs: ${actual[i]} !== ${expected[i]}`);
  }
  assert.deepEqual(Array.from(actual), Array.from(expected));
}

test('M625 encode output is byte-identical to the pre-optimization reference bytes', () => {
  const mixed = encodeUst1({ tables: mixedTables(), strings: MIXED_STRINGS, styleCount: 7 });
  assert.ok(mixed instanceof Uint8Array);
  assertSameAsReference(mixed, REF_MIXED);

  const canonical = encodeUst1({ tables: mixedTables(), strings: MIXED_STRINGS, styleCount: 7 }, { canonical: true });
  assertSameAsReference(canonical, REF_MIXED_CANONICAL);

  const variant = encodeUst1({ tables: variantTables(), strings: ['a', 'b'], styleCount: 2 });
  assertSameAsReference(variant, REF_VARIANT);

  const empty = encodeUst1({ tables: emptyTables(), strings: [], styleCount: 0 });
  assertSameAsReference(empty, REF_EMPTY);

  const containerInput = encodeUst1(mixedTables(), { strings: MIXED_STRINGS, styleCount: 7 });
  assertSameAsReference(containerInput, REF_MIXED);
});

test('M625 decode(encode(x)) matches expected rows, strings and round-trips back to identical bytes', () => {
  const bytes = encodeUst1({ tables: mixedTables(), strings: MIXED_STRINGS, styleCount: 7 });
  const decoded = decodeUst1(bytes);

  assert.equal(decoded.styleCount, 7);
  assert.deepEqual(decoded.header, {
    magic: 827609941,
    version: 1,
    schemaRev: 1,
    styleSchemaRev: 1,
    flags: 2,
    totalWords: 856,
    styleCount: 7,
    tableCount: 12,
    stringCount: 7,
    stringPoolOffsetWords: 826,
    stringPoolWordCount: 30,
    tableDirOffsetWords: 16,
    tableDirWordCount: 72,
    reserved0: 0,
    checksum32: 2973005765,
    reserved1: 0,
  });
  assert.equal(decoded.directory[7].fieldMaskLo, UST1_GRID_EXT_AUTO_FLOW | UST1_GRID_EXT_PLACEMENT | UST1_GRID_EXT_FLAGS | UST1_GRID_EXT_AUTO_COLUMNS | UST1_GRID_EXT_AUTO_ROWS);
  assert.deepEqual(decoded.strings, MIXED_STRINGS);
  assert.deepEqual(decoded.tables.images, [
    {
      resourceId: 2,
      intrinsicWidth: 100,
      intrinsicHeight: 50,
      objectFit: 1,
      objectPositionX: { kind: 1, keyword: 2, unit: 0, value: 0 },
      objectPositionY: { kind: 2, keyword: 0, unit: 1, value: 25 },
    },
    {
      resourceId: 0,
      intrinsicWidth: 0,
      intrinsicHeight: 0,
      objectFit: 0,
      objectPositionX: { kind: 0, keyword: 0, unit: 0, value: 0 },
      objectPositionY: { kind: 3, keyword: 3, unit: 8, value: 0, pxTerm: 4 },
    },
  ]);
  assert.deepEqual(decoded.tables.textExtras[0], {
    hasTextStroke: true,
    textStrokeWidth: 2,
    textStrokeColor: [0, 0, 0, 1],
    hasTextFillColor: true,
    textFillColor: [1, 1, 1, 1],
    fontVariantNumericMask: 0,
    fontFamilyId: 1,
    fontStyle: 1,
    whiteSpace: 1,
    wordBreak: 1,
    overflowWrap: 1,
    flexBasisKind: 1,
    flexBasisValue: 10,
    flexBasisPxTerm: 0,
  });
  assert.deepEqual(decoded.tables.textExtras[1].fontChainId, 3);
  assert.deepEqual(decoded.tables.transforms[1].originX, { value: 4, unit: 8, pxTerm: 1 });
  assert.deepEqual(decoded.tables.shadows[1].layers[1], {
    offsetX: 0, offsetY: 0, blur: 0, spread: 0, color: [1, 1, 1, 0.800000011920929], inset: true,
  });
  assert.deepEqual(decoded.tables.backgroundLayers[1].layers[1].sizeX, { value: 0, unit: 0 });
  assert.deepEqual(decoded.tables.gridTracks[1].columnStart, { kind: 4, value: 1, name: 5 });
  assert.deepEqual(decoded.tables.gridTracks[0].tracks[2].nameIds, [5, 6]);
  assert.deepEqual(decoded.tables.clipShapes[1].positionY, { kind: 3, keyword: 1, unit: 1, value: -2 });
  assert.equal(validateUst1(bytes).valid, true);
  assert.deepEqual(decodeUst1Clearable(bytes), decoded);

  const reencoded = encodeUst1(decoded, { canonical: false });
  assert.deepEqual(Buffer.from(reencoded), Buffer.from(bytes));

  const canonicalBytes = encodeUst1({ tables: mixedTables(), strings: MIXED_STRINGS, styleCount: 7 }, { canonical: true });
  const canonicalDecoded = decodeUst1(canonicalBytes);
  assert.deepEqual(canonicalDecoded.strings, ['Zlutoucky \u{1F408} \u4E2D\u6587', 'emoji-\u{1F600}-end', 'font/sans', 'kf/spin', 'line/start', 'prop/opacity', 'res/hero.png']);
  assert.deepEqual(canonicalDecoded.tables.gridTracks[0].tracks[2].nameIds, [5, 1]);
  const canonicalReencoded = encodeUst1(canonicalDecoded, { canonical: true });
  assert.deepEqual(Buffer.from(canonicalReencoded), Buffer.from(canonicalBytes));
});

test('M625 repeated and interleaved encode/decode calls share no stale scratch state', () => {
  const refMixed = Buffer.from(REF_MIXED.b64, 'base64');
  const refVariant = Buffer.from(REF_VARIANT.b64, 'base64');
  const refEmpty = Buffer.from(REF_EMPTY.b64, 'base64');

  for (let round = 0; round < 5; round += 1) {
    const first = encodeUst1({ tables: mixedTables(), strings: MIXED_STRINGS, styleCount: 7 });
    assert.deepEqual(Buffer.from(first), refMixed);
    const variant = encodeUst1({ tables: variantTables(), strings: ['a', 'b'], styleCount: 2 });
    assert.deepEqual(Buffer.from(variant), refVariant);
    const empty = encodeUst1({ tables: emptyTables(), strings: [], styleCount: 0 });
    assert.deepEqual(Buffer.from(empty), refEmpty);
    const second = encodeUst1({ tables: mixedTables(), strings: MIXED_STRINGS, styleCount: 7 });
    assert.deepEqual(Buffer.from(second), refMixed);
    assert.notEqual(first.buffer, second.buffer);
  }

  // Growth past the 256-word row scratch buffer followed by a small encode.
  const wideRow = {
    kind: 1, fillRule: 1,
    points: Array.from({ length: 120 }, (_, i) => ({ x: len(1, i, 0), y: len(1, i + 1, 0) })),
    insetTop: len(0, 0, 0), insetRight: len(0, 0, 0), insetBottom: len(0, 0, 0), insetLeft: len(0, 0, 0),
    roundHorizontal: [], roundVertical: [],
    radius: axis(0, 0, 0, 0, 0), radiusX: axis(0, 0, 0, 0, 0), radiusY: axis(0, 0, 0, 0, 0),
    positionX: axis(0, 0, 0, 0, 0), positionY: axis(0, 0, 0, 0, 0),
    refBoxX: 0, refBoxY: 0, refBoxW: 10, refBoxH: 10,
  };
  const wideTables = { ...emptyTables(), clipShapes: [wideRow] };
  const wide = encodeUst1({ tables: wideTables, strings: [] });
  const wideDecoded = decodeUst1(wide);
  assert.equal(wideDecoded.tables.clipShapes[0].points.length, 120);
  assert.deepEqual(wideDecoded.tables.clipShapes[0].points[119], { x: { value: 119, unit: 1 }, y: { value: 120, unit: 1 } });

  const afterWide = encodeUst1({ tables: mixedTables(), strings: MIXED_STRINGS, styleCount: 7 });
  assert.deepEqual(Buffer.from(afterWide), refMixed);
});

test('M625 error messages remain stable through the optimized paths', () => {
  const mixed = mixedTables();
  assert.throws(
    () => encodeUst1({ tables: { ...mixed, gradients: [mixed.gradients[0], mixed.gradients[0]] }, strings: MIXED_STRINGS, styleCount: 7 }),
    { name: 'RangeError', message: 'encodeUst1: table gradients row 1 duplicates an earlier row' },
  );
  assert.throws(
    () => encodeUst1({ tables: emptyTables(), strings: ['\uD800'] }),
    { name: 'RangeError', message: 'encodeUst1: strings[0] contains a lone UTF-16 surrogate and cannot be encoded as UTF-8' },
  );
  const bytes = encodeUst1({ tables: mixedTables(), strings: MIXED_STRINGS, styleCount: 7 });
  assert.throws(
    () => decodeUst1(bytes.slice(0, bytes.length - 4)),
    { name: 'RangeError', message: 'decodeUst1: header totalWords 856 does not match actual 855' },
  );
  const corrupted = bytes.slice();
  corrupted[100] ^= 0x5a;
  assert.throws(
    () => decodeUst1(corrupted),
    { name: 'RangeError', message: 'decodeUst1: checksum mismatch: declared 0xb13477c5, computed 0x0c065b5b' },
  );
  const nonCanonicalOrder = encodeUst1({ tables: { ...mixedTables(), textExtras: [...mixedTables().textExtras].reverse() }, strings: MIXED_STRINGS, styleCount: 7 }, { canonical: false });
  assert.equal(validateUst1(nonCanonicalOrder).valid, true);
});
