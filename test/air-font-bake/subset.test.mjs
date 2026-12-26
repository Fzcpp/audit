import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PYTHON,
  DEFAULT_SUBSET_DROP_TABLES,
  FONT_MODES,
  FONT_POLICY_ERROR,
  FONTTOOLS_SELFTEST_SCRIPT,
  FontPolicyError,
  SUBSET_NAME_IDS,
  SUBSET_REQUIRED_FLAGS,
  buildInstancerCommand,
  buildSelftestCommand,
  buildSubsetCommand,
  checkFontRedistribution,
  fsTypeFlags,
  isOflRedistributableFsType,
  normalizeFontMode,
  resolveFontToolsPython,
  runCommand,
} from '../../tools/air-font-bake/subset.mjs';

test('buildSubsetCommand returns exact pyftsubset argv with M510 mandated flags', () => {
  const argv = buildSubsetCommand({
    python: 'py-fonttools',
    fontPath: 'fonts/NotoSansSC-Regular.ttf',
    textFilePath: 'out/charset.txt',
    outputPath: 'out/subset.ttf',
  });
  assert.deepEqual(argv, [
    'py-fonttools',
    '-m',
    'fontTools.subset',
    'fonts/NotoSansSC-Regular.ttf',
    '--no-flavor',
    '--hinting',
    '--legacy-kern',
    '--notdef-glyph',
    '--name-IDs=0,1,2,4,6,13,14',
    '--name-languages=*',
    '--drop-tables+=DSIG,vhea,vmtx',
    '--text-file=out/charset.txt',
    '--output-file=out/subset.ttf',
  ]);
  assert.equal(argv.every((part) => typeof part === 'string'), true);
  assert.equal(argv.includes('--no-hinting'), false);
  assert.equal(SUBSET_NAME_IDS, '0,1,2,4,6,13,14');
  assert.deepEqual([...DEFAULT_SUBSET_DROP_TABLES], ['DSIG', 'vhea', 'vmtx']);
  for (const flag of SUBSET_REQUIRED_FLAGS) assert.equal(argv.includes(flag), true, flag);

  const defaultPythonArgv = buildSubsetCommand({
    fontPath: 'f.ttf',
    textFilePath: 't.txt',
    outputPath: 'o.ttf',
  });
  assert.equal(defaultPythonArgv[0], resolveFontToolsPython());
});

test('buildSubsetCommand supports TTC font-number and custom dropTables', () => {
  const ttc = buildSubsetCommand({
    python: 'py',
    fontPath: 'fonts/NotoSansCJK.ttc',
    textFilePath: 'chars.txt',
    outputPath: 'subset.ttf',
    fontNumber: 2,
    dropTables: ['DSIG', 'GSUB', 'vhea'],
  });
  assert.deepEqual(ttc, [
    'py',
    '-m',
    'fontTools.subset',
    'fonts/NotoSansCJK.ttc',
    '--font-number=2',
    '--no-flavor',
    '--hinting',
    '--legacy-kern',
    '--notdef-glyph',
    '--name-IDs=0,1,2,4,6,13,14',
    '--name-languages=*',
    '--drop-tables+=DSIG,GSUB,vhea',
    '--text-file=chars.txt',
    '--output-file=subset.ttf',
  ]);

  const zero = buildSubsetCommand({
    python: 'py',
    fontPath: 'a.ttc',
    textFilePath: 'c.txt',
    outputPath: 'o.ttf',
    fontNumber: 0,
    dropTables: 'DSIG, vhea',
  });
  assert.deepEqual(zero.slice(3, 6), ['a.ttc', '--font-number=0', '--no-flavor']);
  assert.equal(zero.includes('--drop-tables+=DSIG,vhea'), true);

  const noDrop = buildSubsetCommand({
    python: 'py',
    fontPath: 'f.ttf',
    textFilePath: 'c.txt',
    outputPath: 'o.ttf',
    dropTables: [],
  });
  assert.equal(noDrop.some((part) => part.startsWith('--drop-tables')), false);
});

test('buildSubsetCommand rejects missing paths and invalid option values', () => {
  assert.throws(() => buildSubsetCommand({ fontPath: 'f.ttf', textFilePath: 'c.txt' }), TypeError);
  assert.throws(() => buildSubsetCommand({ textFilePath: 'c.txt', outputPath: 'o.ttf' }), TypeError);
  assert.throws(() => buildSubsetCommand({ fontPath: 'f.ttf', outputPath: 'o.ttf' }), TypeError);
  assert.throws(() => buildSubsetCommand({ fontPath: 'f.ttf', textFilePath: 'c.txt', outputPath: 'o.ttf', python: '' }), TypeError);
  assert.throws(() => buildSubsetCommand({ fontPath: '', textFilePath: 'c.txt', outputPath: 'o.ttf' }), TypeError);
  assert.throws(
    () => buildSubsetCommand({ fontPath: 'f.ttf', textFilePath: 'c.txt', outputPath: 'o.ttf', dropTables: ['DS;IG'] }),
    TypeError,
  );
  assert.throws(
    () => buildSubsetCommand({ fontPath: 'f.ttf', textFilePath: 'c.txt', outputPath: 'o.ttf', fontNumber: -1 }),
    RangeError,
  );
  assert.throws(
    () => buildSubsetCommand({ fontPath: 'f.ttf', textFilePath: 'c.txt', outputPath: 'o.ttf', fontNumber: 1.5 }),
    RangeError,
  );
});

test('buildInstancerCommand builds fontTools.varLib.instancer argv pinning wght', () => {
  assert.deepEqual(
    buildInstancerCommand({
      python: 'py',
      fontPath: 'fonts/NotoSansSC-VF.ttf',
      outputPath: 'out/NotoSansSC-wght400.ttf',
      wght: 400,
    }),
    [
      'py',
      '-m',
      'fontTools.varLib.instancer',
      'fonts/NotoSansSC-VF.ttf',
      'wght=400',
      '--output=out/NotoSansSC-wght400.ttf',
    ],
  );
  assert.deepEqual(
    buildInstancerCommand({ python: 'py', fontPath: 'a.ttf', outputPath: 'b.ttf', wght: '500' }).slice(3, 5),
    ['a.ttf', 'wght=500'],
  );
  assert.equal(
    buildInstancerCommand({ python: 'py', fontPath: 'a.ttf', outputPath: 'b.ttf', wght: 400.5 })[4],
    'wght=400.5',
  );
  assert.equal(buildInstancerCommand({ fontPath: 'a.ttf', outputPath: 'b.ttf', wght: 400 })[0], resolveFontToolsPython());
});

test('buildInstancerCommand validates wght, paths and python', () => {
  assert.throws(() => buildInstancerCommand({ python: 'py', fontPath: 'a.ttf', outputPath: 'b.ttf' }), TypeError);
  assert.throws(() => buildInstancerCommand({ python: 'py', fontPath: 'a.ttf', outputPath: 'b.ttf', wght: Number.NaN }), TypeError);
  assert.throws(() => buildInstancerCommand({ python: 'py', fontPath: 'a.ttf', outputPath: 'b.ttf', wght: '' }), TypeError);
  assert.throws(() => buildInstancerCommand({ python: 'py', fontPath: 'a.ttf', outputPath: 'b.ttf', wght: '400 ' + 'x' }), TypeError);
  assert.throws(() => buildInstancerCommand({ python: 'py', fontPath: 'a.ttf', wght: 400 }), TypeError);
  assert.throws(() => buildInstancerCommand({ python: 'py', outputPath: 'b.ttf', wght: 400 }), TypeError);
  assert.throws(() => buildInstancerCommand({ python: 123, fontPath: 'a.ttf', outputPath: 'b.ttf', wght: 400 }), TypeError);
});

test('resolveFontToolsPython follows FONTTOOLS_PYTHON || PYTHON || python precedence', () => {
  assert.equal(resolveFontToolsPython({ FONTTOOLS_PYTHON: '/opt/fonttools/python', PYTHON: '/opt/python3' }), '/opt/fonttools/python');
  assert.equal(resolveFontToolsPython({ PYTHON: 'py3' }), 'py3');
  assert.equal(resolveFontToolsPython({}), DEFAULT_PYTHON);
  assert.equal(DEFAULT_PYTHON, 'python');
  assert.equal(resolveFontToolsPython({ FONTTOOLS_PYTHON: '   ', PYTHON: '' }), 'python');
  assert.equal(resolveFontToolsPython({ FONTTOOLS_PYTHON: '  py-x  ' }), 'py-x');
  assert.equal(resolveFontToolsPython({ FONTTOOLS_PYTHON: '', PYTHON: '  py-env  ' }), 'py-env');
  assert.equal(resolveFontToolsPython(null), 'python');
  assert.equal(resolveFontToolsPython(undefined), resolveFontToolsPython(process.env));
});

test('checkFontRedistribution allows OFL fsType=0 in distribution mode', () => {
  const res = checkFontRedistribution({ fsType: 0, mode: 'distribution' });
  assert.deepEqual(res, {
    ok: true,
    allowed: true,
    mode: 'distribution',
    fsType: 0,
    fsTypeHex: '0x0000',
    redistributable: true,
    bundleAllowed: true,
    code: 'ok',
    reason: 'ofl-installable-embedding',
    flags: {
      restrictedLicense: false,
      previewAndPrint: false,
      editable: false,
      noSubsetting: false,
      bitmapOnly: false,
    },
  });
  assert.equal(isOflRedistributableFsType(0), true);
  assert.equal(isOflRedistributableFsType(0x8), false);
  assert.equal(checkFontRedistribution({ fsType: '0x0', mode: 'package' }).redistributable, true);
  assert.equal(checkFontRedistribution({ fsType: '0', mode: 'redistribute' }).ok, true);
});

test('checkFontRedistribution rejects any non-OFL fsType in distribution mode with structured error', () => {
  for (const fsType of [0x0002, 0x0004, 0x0008, 0x000c, 0x0104, 0x0200, 0x0208, 0xffff]) {
    assert.throws(
      () => checkFontRedistribution({ fsType, mode: 'distribution' }),
      (err) => {
        assert.ok(err instanceof FontPolicyError);
        assert.equal(err.name, 'FontPolicyError');
        assert.equal(err.code, 'non-ofl-redistribution');
        assert.equal(err.errorCode, FONT_POLICY_ERROR.NON_OFL_REDISTRIBUTION);
        assert.equal(err.mode, 'distribution');
        assert.equal(err.fsType, fsType);
        assert.equal(err.fsTypeHex, `0x${fsType.toString(16).padStart(4, '0')}`);
        assert.equal(err.redistributable, false);
        assert.equal(err.bundleAllowed, false);
        assert.equal(err.flags.editable, (fsType & 0x8) !== 0);
        assert.equal(err.flags.restrictedLicense, (fsType & 0x2) !== 0);
        assert.match(err.message, /fsType/);
        return true;
      },
    );
  }
  // Microsoft YaHei style system font: fsType=0x8 editable embedding -> must never be bundled.
  assert.throws(
    () => checkFontRedistribution({ fsType: 0x0008, mode: 'distribution' }),
    (err) => err instanceof FontPolicyError && err.fsTypeHex === '0x0008' && err.flags.editable === true,
  );
});

test('checkFontRedistribution allows local-pixel-parity mode but always flags non-redistributable', () => {
  const local = checkFontRedistribution({ fsType: 0x8, mode: 'local-pixel-parity' });
  assert.equal(local.ok, true);
  assert.equal(local.allowed, true);
  assert.equal(local.mode, FONT_MODES.LOCAL_PIXEL_PARITY);
  assert.equal(local.fsType, 0x8);
  assert.equal(local.fsTypeHex, '0x0008');
  assert.equal(local.redistributable, false);
  assert.equal(local.bundleAllowed, false);
  assert.equal(local.nonRedistributable, true);
  assert.equal(local.reason, 'local-pixel-parity-non-redistributable');
  assert.equal(local.flags.editable, true);

  const localOfl = checkFontRedistribution({ fsType: 0, mode: 'local-pixel-parity' });
  assert.equal(localOfl.ok, true);
  assert.equal(localOfl.redistributable, false);
  assert.equal(localOfl.bundleAllowed, false);

  assert.equal(normalizeFontMode('local'), FONT_MODES.LOCAL_PIXEL_PARITY);
  assert.equal(normalizeFontMode('pixel-parity'), FONT_MODES.LOCAL_PIXEL_PARITY);
  assert.equal(normalizeFontMode('local-only'), FONT_MODES.LOCAL_PIXEL_PARITY);
  assert.equal(normalizeFontMode('bundled'), FONT_MODES.DISTRIBUTION);
  assert.equal(normalizeFontMode('nope'), null);
});

test('checkFontRedistribution rejects invalid fsType and unknown modes with structured errors', () => {
  for (const fsType of [-1, 0x10000, 1.5, 'abc', undefined, null]) {
    assert.throws(
      () => checkFontRedistribution({ fsType, mode: 'distribution' }),
      (err) => {
        assert.ok(err instanceof FontPolicyError);
        assert.equal(err.code, 'invalid-fs-type');
        assert.equal(err.errorCode, FONT_POLICY_ERROR.INVALID_FS_TYPE);
        return true;
      },
    );
  }
  for (const mode of [undefined, null, 'cdn', 'public']) {
    assert.throws(
      () => checkFontRedistribution({ fsType: 0, mode }),
      (err) => {
        assert.ok(err instanceof FontPolicyError);
        assert.equal(err.code, 'unknown-mode');
        assert.equal(err.errorCode, FONT_POLICY_ERROR.UNKNOWN_MODE);
        assert.equal(err.fsType, 0);
        return true;
      },
    );
  }
  assert.deepEqual(fsTypeFlags(0x0104), {
    restrictedLicense: false,
    previewAndPrint: true,
    editable: false,
    noSubsetting: true,
    bitmapOnly: false,
  });
});

test('runCommand executes injected sync runner and normalizes the result', () => {
  const calls = [];
  const argv = ['py', '-m', 'fontTools.subset', 'f.ttf'];
  const res = runCommand(argv, {
    cwd: 'out',
    runner: (command, context) => {
      calls.push({ command, context });
      return { status: 0, stdout: 'done\n', stderr: '' };
    },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].command, argv);
  assert.equal(calls[0].context.cwd, 'out');
  assert.notEqual(calls[0].command, argv);
  assert.deepEqual(res, {
    command: argv,
    ok: true,
    exitCode: 0,
    signal: null,
    stdout: 'done\n',
    stderr: '',
    error: null,
  });

  const failed = runCommand(argv, {
    runner: () => ({ status: 2, stdout: '', stderr: 'bad flags', signal: 'SIGTERM' }),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.exitCode, 2);
  assert.equal(failed.signal, 'SIGTERM');
  assert.equal(failed.stderr, 'bad flags');

  const thrown = runCommand(argv, {
    runner: () => {
      throw new Error('spawn ENOENT');
    },
  });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.exitCode, null);
  assert.equal(thrown.error.message, 'spawn ENOENT');

  // 异步 runner 返回 Promise，结果同样规范化。
  return runCommand(argv, {
    runner: async (command) => ({ exitCode: command[0] === 'py' ? 0 : 1, stdout: 'async' }),
  }).then((asyncRes) => {
    assert.equal(asyncRes.ok, true);
    assert.equal(asyncRes.exitCode, 0);
    assert.equal(asyncRes.stdout, 'async');
  });
});

test('runCommand validates argv arrays and rejects shell strings', () => {
  assert.throws(() => runCommand([]), TypeError);
  assert.throws(() => runCommand('python -m fontTools.subset f.ttf'), TypeError);
  assert.throws(() => runCommand(['python', 42]), TypeError);
  assert.throws(() => runCommand(['python', '']), TypeError);
  assert.throws(() => runCommand(null), TypeError);
});

test('buildSelftestCommand imports fontTools and asserts version', () => {
  const argv = buildSelftestCommand({ python: 'py' });
  assert.equal(argv.length, 3);
  assert.deepEqual(argv.slice(0, 2), ['py', '-c']);
  assert.equal(argv[2], FONTTOOLS_SELFTEST_SCRIPT);
  assert.match(argv[2], /import fontTools/);
  assert.match(argv[2], /from fontTools import version/);
  assert.match(argv[2], /assert version/);
  assert.match(argv[2], /print\(version\)/);
  assert.equal(buildSelftestCommand({}).length, 3);
  assert.equal(buildSelftestCommand({})[0], resolveFontToolsPython());
  assert.throws(() => buildSelftestCommand({ python: '' }), TypeError);
});

test('all command builders emit argv arrays containing no shell metacharacter strings', () => {
  const argvList = [
    buildSubsetCommand({ python: 'py', fontPath: 'fonts/a b.ttf', textFilePath: 'chars.txt', outputPath: 'out.ttf', fontNumber: 1 }),
    buildInstancerCommand({ python: 'py', fontPath: 'fonts/vf.ttf', outputPath: 'out.ttf', wght: 400 }),
    buildSelftestCommand({ python: 'py' }),
  ];
  for (const argv of argvList) {
    assert.ok(Array.isArray(argv));
    for (const part of argv) {
      assert.equal(typeof part, 'string');
      assert.equal(part.length > 0, true);
      assert.equal(/&&|\|\||\n|\r|\$\(|`/.test(part), false, `shell metacharacter in ${part}`);
    }
    // 路径含空格时仍是单个 argv 元素，不拆成 shell 字符串
    if (argv.includes('fonts/a b.ttf')) assert.equal(argv.some((p) => p === 'a' || p === 'b.ttf'), false);
  }
});
