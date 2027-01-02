import test from 'node:test';
import assert from 'node:assert/strict';
import { matchBestFontFace } from '../../src/air-assembly/font-faces.mjs';

const FULL_RANGE = [[0, 0x10ffff]];

function makeFace(family, weight, style, extra) {
  const out = {
    family,
    weight,
    weightMin: weight,
    weightMax: weight,
    weightRange: weight + ' ' + weight,
    style,
    styleAngle: 0,
    unicodeRange: FULL_RANGE,
    stretch: null,
  };
  if (extra) Object.assign(out, extra);
  return out;
}

function cloneFaces(faces) {
  return JSON.parse(JSON.stringify(faces));
}

function indexOfFace(faces, result) {
  for (let index = 0; index < faces.length; index += 1) {
    if (faces[index] === result) return index;
  }
  return -1;
}

test('hotpath memo result equals fresh-array matching across family, weight, style, stretch and codePoint', () => {
  const faces = [
    makeFace('HotMemoA', 400, 'normal'),
    makeFace('HotMemoA', 700, 'normal'),
    makeFace('HotMemoA', 400, 'italic'),
    makeFace('HotMemoA', 400, 'oblique'),
    makeFace('HotMemoB', 500, 'normal'),
    makeFace('HotMemoB', 500, 'italic'),
    makeFace('HotMemoC', 300, 'normal'),
    makeFace('HotMemoC', 900, 'normal'),
  ];
  let checked = 0;
  for (const family of ['HotMemoA', 'hotmemoA', '"HotMemoB"', 'HotMemoMissing', undefined]) {
    for (const weight of [100, 300, 400, 500, 600, 700, 900, 'bold', 'normal', 5000]) {
      for (const style of ['normal', 'italic', 'oblique']) {
        for (const stretch of [undefined, 'condensed', 75]) {
          for (const codePoint of [undefined, 'A', 0x1f600]) {
            const opts = { family, weight, style, stretch, codePoint };
            const first = matchBestFontFace(faces, opts);
            const second = matchBestFontFace(faces, opts);
            assert.equal(second, first, 'repeat call must return the same reference: ' + JSON.stringify(opts));
            const refFaces = cloneFaces(faces);
            const reference = matchBestFontFace(refFaces, opts);
            assert.equal(indexOfFace(faces, first), indexOfFace(refFaces, reference), 'memo/fresh mismatch: ' + JSON.stringify(opts));
            checked += 1;
          }
        }
      }
    }
  }
  assert.equal(checked, 5 * 10 * 3 * 3 * 3);
});

test('codePoint is part of the memo key and unicode coverage filtering is preserved', () => {
  const asciiOnly = makeFace('HotMemoCoverage', 400, 'normal', { unicodeRange: [[0, 0x7f]] });
  const cjkOnly = makeFace('HotMemoCoverage', 400, 'normal', { unicodeRange: [[0x4e00, 0x9fff]] });
  const faces = [asciiOnly, cjkOnly];
  assert.equal(matchBestFontFace(faces, { family: 'HotMemoCoverage', weight: 400, codePoint: 'A' }), asciiOnly);
  assert.equal(matchBestFontFace(faces, { family: 'HotMemoCoverage', weight: 400, codePoint: 0x4e2d }), cjkOnly);
  assert.equal(matchBestFontFace(faces, { family: 'HotMemoCoverage', weight: 400, codePoint: 'A' }), asciiOnly);
  assert.equal(matchBestFontFace(faces, { family: 'HotMemoCoverage', weight: 400 }), asciiOnly);
  const asciiSecond = makeFace('HotMemoCoverage2', 400, 'normal', { unicodeRange: [[0, 0x7f]] });
  const cjkSecond = makeFace('HotMemoCoverage2', 400, 'normal', { unicodeRange: [[0x4e00, 0x9fff]] });
  const faces2 = [cjkSecond, asciiSecond];
  assert.equal(matchBestFontFace(faces2, { family: 'HotMemoCoverage2', weight: 400, codePoint: 0x4e2d }), cjkSecond);
  assert.equal(matchBestFontFace(faces2, { family: 'HotMemoCoverage2', weight: 400, codePoint: 'A' }), asciiSecond);
});

test('memo key separates weight, style, stretch and family dimensions', () => {
  const faces = [
    makeFace('HotMemoKey', 400, 'normal'),
    makeFace('HotMemoKey', 700, 'normal'),
    makeFace('HotMemoKey', 400, 'italic'),
  ];
  const r400 = matchBestFontFace(faces, { family: 'HotMemoKey', weight: 400, style: 'normal' });
  const r700 = matchBestFontFace(faces, { family: 'HotMemoKey', weight: 700, style: 'normal' });
  const rItalic = matchBestFontFace(faces, { family: 'HotMemoKey', weight: 400, style: 'italic' });
  const rOblique = matchBestFontFace(faces, { family: 'HotMemoKey', weight: 400, style: 'oblique' });
  assert.equal(r400, faces[0]);
  assert.equal(r700, faces[1]);
  assert.equal(rItalic, faces[2]);
  assert.equal(rOblique, faces[2]);
  assert.equal(matchBestFontFace(faces, { family: 'HotMemoKey', weight: 400, style: 'normal' }), faces[0]);
  assert.equal(matchBestFontFace(faces, { family: 'HotMemoKey', weight: 700 }), faces[1]);
  assert.equal(matchBestFontFace(faces, { family: 'HotMemoKey', weight: 400, style: 'italic' }), faces[2]);
  assert.equal(matchBestFontFace(faces, { family: 'HotMemoKey', weight: 400, stretch: 'condensed' }), faces[0]);
  assert.equal(matchBestFontFace(faces, { family: 'HotMemoKey', weight: 700, stretch: 'expanded' }), faces[1]);
  assert.equal(matchBestFontFace(faces, { family: 'OtherFamilyKey', weight: 400 }), null);
});

test('weight range faces and weight normalization stay identical through the memo', () => {
  const rangeFace = { family: 'HotMemoRange', weightMin: 500, weightMax: 600, style: 'normal', unicodeRange: FULL_RANGE };
  const lightFace = makeFace('HotMemoRange', 300, 'normal');
  const heavyFace = makeFace('HotMemoRange', 900, 'normal');
  const faces = [lightFace, rangeFace, heavyFace];
  for (const weight of [100, 300, 400, 450, 500, 550, 600, 650, 700, 800, 900, 'bold', 'normal']) {
    const first = matchBestFontFace(faces, { family: 'HotMemoRange', weight });
    const refFaces = cloneFaces(faces);
    const reference = matchBestFontFace(refFaces, { family: 'HotMemoRange', weight });
    assert.equal(indexOfFace(faces, first), indexOfFace(refFaces, reference), 'weight ' + weight);
  }
  assert.equal(matchBestFontFace(faces, { family: 'HotMemoRange', weight: 550 }), rangeFace);
  assert.equal(matchBestFontFace(faces, { family: 'HotMemoRange', weight: 550 }), rangeFace);
});

test('memo entries are scoped per faces array and invalidated by array or descriptor changes', () => {
  const arrayA = [makeFace('HotMemoScope', 400, 'normal')];
  const arrayB = [makeFace('HotMemoScope', 400, 'normal')];
  assert.equal(matchBestFontFace(arrayA, { family: 'HotMemoScope', weight: 400 }), arrayA[0]);
  assert.equal(matchBestFontFace(arrayB, { family: 'HotMemoScope', weight: 400 }), arrayB[0]);
  const replacement = makeFace('HotMemoScope', 400, 'normal');
  arrayA[0] = replacement;
  assert.equal(matchBestFontFace(arrayA, { family: 'HotMemoScope', weight: 400 }), replacement);
  const pushFaces = [makeFace('HotMemoPush', 400, 'normal')];
  assert.equal(matchBestFontFace(pushFaces, { family: 'HotMemoPush', weight: 700 }), pushFaces[0]);
  const bold = makeFace('HotMemoPush', 700, 'normal');
  pushFaces.push(bold);
  assert.equal(matchBestFontFace(pushFaces, { family: 'HotMemoPush', weight: 700 }), bold);
  const mutatedFaces = [makeFace('HotMemoMutate', 400, 'normal'), makeFace('HotMemoMutate', 700, 'normal')];
  const picked = matchBestFontFace(mutatedFaces, { family: 'HotMemoMutate', weight: 400 });
  assert.equal(picked, mutatedFaces[0]);
  picked.weight = 900;
  picked.weightMin = 900;
  picked.weightMax = 900;
  picked.weightRange = '900 900';
  assert.equal(matchBestFontFace(mutatedFaces, { family: 'HotMemoMutate', weight: 400 }), mutatedFaces[1]);
  assert.equal(matchBestFontFace(mutatedFaces, { family: 'HotMemoMutate', weight: 900 }), mutatedFaces[0]);
});

test('tampering with the returned face reference never corrupts stored entries', () => {
  const faces = [makeFace('HotMemoTamper', 400, 'normal'), makeFace('HotMemoTamper', 700, 'normal')];
  const first = matchBestFontFace(faces, { family: 'HotMemoTamper', weight: 400 });
  assert.equal(first, faces[0]);
  first.customFlag = 'tampered';
  const second = matchBestFontFace(faces, { family: 'HotMemoTamper', weight: 400 });
  assert.equal(second, faces[0]);
  assert.equal(second.customFlag, 'tampered');
  assert.equal(second.family, 'HotMemoTamper');
  const refFaces = cloneFaces(faces);
  const reference = matchBestFontFace(refFaces, { family: 'HotMemoTamper', weight: 400 });
  assert.equal(indexOfFace(faces, first), indexOfFace(refFaces, reference));
});

test('throwing options and face getters fail closed with typed errors and are never memoized', () => {
  const good = makeFace('HotMemoHostile', 400, 'normal');
  const faceCause = new Error('boom face weight');
  let goodReads = 0;
  const spiedGood = {
    family: 'HotMemoHostile',
    get weight() { goodReads += 1; return 400; },
    weightMin: 400,
    weightMax: 400,
    style: 'normal',
    unicodeRange: FULL_RANGE,
  };
  const hostileFace = {
    family: 'HotMemoHostile',
    get weight() { throw faceCause; },
    style: 'normal',
    unicodeRange: FULL_RANGE,
  };
  const faces = [hostileFace, spiedGood];
  const opts = { family: 'HotMemoHostile', weight: 400 };
  for (let i = 0; i < 2; i += 1) {
    assert.throws(() => matchBestFontFace(faces, opts), (err) => {
      assert.equal(err.code, 'AIR_ASSEMBLY_INVALID_OPTIONS');
      assert.equal(err.cause, faceCause);
      return true;
    });
  }
  assert.equal(goodReads, 0, 'sibling fallback face weight never read after hostile failure');

  const optionCause = new Error('boom option weight');
  const hostileOptions = { family: 'HotMemoHostile', get weight() { throw optionCause; } };
  assert.throws(() => matchBestFontFace([good], hostileOptions), (err) => {
    assert.equal(err.code, 'AIR_ASSEMBLY_INVALID_OPTIONS');
    assert.equal(err.cause, optionCause);
    return true;
  });
  assert.equal(matchBestFontFace(null, opts), null);
  assert.equal(matchBestFontFace([], opts), null);
});

test('bounded memo keeps returning correct results after exceeding its entry limit', () => {
  const faces = [makeFace('HotMemoBounded', 400, 'normal'), makeFace('HotMemoBounded', 700, 'normal')];
  assert.equal(matchBestFontFace(faces, { family: 'HotMemoBounded', weight: 400 }), faces[0]);
  for (let index = 0; index < 400; index += 1) {
    const cp = 0x41 + (index % 26);
    const picked = matchBestFontFace(faces, { family: 'HotMemoBounded', weight: 700, codePoint: cp });
    assert.equal(picked, faces[1]);
  }
  assert.equal(matchBestFontFace(faces, { family: 'HotMemoBounded', weight: 400 }), faces[0]);
  assert.equal(matchBestFontFace(faces, { family: 'HotMemoBounded', weight: 700 }), faces[1]);
});
